import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { herdsmanDataRoot } from "./storage.ts";

const selector = "PI_HERDSMAN_ATTENTION_TRACE_OWNER";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function attentionTraceEnabled(ownerSessionId: string): boolean {
  return process.env[selector] === ownerSessionId && uuid.test(ownerSessionId);
}

export function attentionTraceLaunchEnv(ownerSessionId: string): string[] {
  return attentionTraceEnabled(ownerSessionId) ? [selector + "=" + ownerSessionId] : [];
}

type TraceState = {
  ownerSessionId: string;
  runId?: string;
  activeRequestId?: string;
  lastActivityAt?: number;
  activityPhase?: "assistant";
};

export type ScanDecision =
  | "owner_busy"
  | "target_not_projected"
  | "delivery_guard"
  | "batch_wait"
  | "not_stale"
  | "competing_attention"
  | "reminder_not_due"
  | "candidate_changed"
  | "inspection_budget"
  | "inspection_changed"
  | "inspection_not_working"
  | "fan_in_budget"
  | "final_rejected"
  | "admission_blocked"
  | "eligible";

export type ScanOutcome =
  | "completed"
  | "no_owned_active_target"
  | "mailbox_issues"
  | "owner_busy"
  | "delivery_guard"
  | "cancelled"
  | "mailbox_error"
  | "inventory_error"
  | "projection_error"
  | "revalidation_error"
  | "scan_error";

type TraceEvent =
  | { event: "scan"; outcome: ScanDecision; scanId?: number }
  | { event: "scan_run"; outcome: "start" | ScanOutcome; scanId: number }
  | { event: "activity"; outcome: "published" | "failed"; activityAt: number; assistant: boolean }
  | {
      event: "attention_send";
      outcome: "start" | "return" | "throw";
      attemptId: string;
      triggerAttemptId: string;
      condition: "stale" | "batch_trigger";
      trigger: boolean;
      retry: boolean;
    }
  | {
      event: "attention_receipt";
      outcome: "received" | "missing" | "obsolete";
      attemptId: string;
      triggerAttemptId: string;
      triggerReceived: boolean;
    }
  | {
      event: "interrupt";
      outcome:
        | "accepted"
        | "abort_threw"
        | "settled"
        | "settlement_persisted"
        | "continuation_persisted"
        | "dispatch_return"
        | "dispatch_throw"
        | "continued";
      attemptId: string;
    };

const limits = { activity: 128, scan: 128, boundary: 256, scan_run: 256 };
const counts = { activity: 0, scan: 0, boundary: 0, scan_run: 0 };
const sampled = new Map<string, number>();
let descriptor: number | undefined;
let failed = false;

let scanSequence = 0;

export function startAttentionScan(ownerSessionId: string) {
  if (!attentionTraceEnabled(ownerSessionId) || failed || scanSequence >= limits.scan_run / 2)
    return;
  const scanId = ++scanSequence;
  traceAttention({ ownerSessionId }, { event: "scan_run", outcome: "start", scanId });
  return {
    scanId,
    finish: (outcome: ScanOutcome) =>
      traceAttention({ ownerSessionId }, { event: "scan_run", outcome, scanId }),
  };
}

export function traceAttention(state: TraceState, detail: TraceEvent): void {
  if (failed || !attentionTraceEnabled(state.ownerSessionId)) return;
  const group =
    detail.event === "scan_run" ||
    detail.event === "activity" ||
    (detail.event === "scan" && detail.outcome !== "eligible")
      ? detail.event
      : "boundary";
  if (counts[group] >= limits[group]) return;
  const { ownerSessionId, runId, activeRequestId } = state;
  const attemptId = "attemptId" in detail ? detail.attemptId : undefined;
  if (
    (detail.event !== "scan_run" && (runId === undefined || !uuid.test(runId))) ||
    (activeRequestId !== undefined && !uuid.test(activeRequestId)) ||
    (attemptId !== undefined && !uuid.test(attemptId)) ||
    ("triggerAttemptId" in detail && !uuid.test(detail.triggerAttemptId))
  )
    return;
  try {
    const at = Date.now();
    const sampleKey =
      group === "boundary" || group === "scan_run"
        ? undefined
        : JSON.stringify([
            runId,
            activeRequestId,
            detail.outcome,
            detail.event === "activity" && detail.assistant,
          ]);
    if (sampleKey && at - (sampled.get(sampleKey) ?? -Infinity) < 30_000) return;
    // Project fields explicitly; never serialize a state, error, or message.
    const record =
      JSON.stringify({
        at,
        ownerSessionId,
        runId: runId ?? null,
        assignmentId: activeRequestId ?? null,
        attemptId: attemptId ?? null,
        event: detail.event,
        outcome: detail.outcome,
        ...("scanId" in detail ? { scanId: detail.scanId } : {}),
        ...(detail.event === "scan"
          ? { activityAt: state.lastActivityAt, assistant: state.activityPhase === "assistant" }
          : {}),
        ...(detail.event === "activity"
          ? { activityAt: detail.activityAt, assistant: detail.assistant }
          : {}),
        ...(detail.event === "attention_receipt" ||
        (detail.event === "attention_send" && detail.condition === "stale")
          ? {
              activityAt: state.lastActivityAt,
              activityPhase: state.activityPhase ?? "ordinary",
            }
          : {}),
        ...(detail.event === "attention_send"
          ? {
              condition: detail.condition,
              triggerAttemptId: detail.triggerAttemptId,
              trigger: detail.trigger,
              retry: detail.retry,
            }
          : {}),
        ...(detail.event === "attention_receipt"
          ? {
              condition: "stale",
              triggerAttemptId: detail.triggerAttemptId,
              triggerReceived: detail.triggerReceived,
            }
          : {}),
      }) + "\n";
    if (Buffer.byteLength(record) > 512) return;
    if (descriptor === undefined) {
      const directory = join(herdsmanDataRoot(), "attention-traces");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (
        !stat.isDirectory() ||
        (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
        (process.getuid && stat.uid !== process.getuid())
      ) {
        failed = true;
        return;
      }
      descriptor = openSync(
        join(directory, ownerSessionId + "-" + process.pid + "-" + randomUUID() + ".jsonl"),
        "wx",
        0o600,
      );
    }
    writeFileSync(descriptor, record);
    counts[group]++;
    if (sampleKey) sampled.set(sampleKey, at);
  } catch {
    failed = true;
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        /* diagnostic only */
      }
      descriptor = undefined;
    }
  }
}
