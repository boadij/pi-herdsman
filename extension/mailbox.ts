import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  chmodSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  watch,
  type FSWatcher,
  writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { isRuntimeBuild, type RuntimeBuild } from "./compatibility.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "./lock.ts";
import {
  herdsmanDataRoot,
  isResultBinding,
  isRequiredEvidence,
  type ResultBinding,
  type RequiredEvidence,
} from "./storage.ts";

export interface ManagedAgentState {
  version: 5;
  build?: RuntimeBuild;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  terminalId?: string;
  launchShellPid?: number;
  piSessionId: string;
  rootSessionId?: string;
  piSessionFile?: string;
  agentDefinition?: string;
  cwd: string;
  activeRequestId?: string;
  projectAssignmentId?: string;
  pendingAskId?: string;
  lastActivityAt?: number;
  completedRequestId?: string;
  resultError?: ResultPersistenceError;
  pendingInterrupt?: {
    requestId: string;
    assignmentRequestId: string;
    acceptedAt: number;
    settledAt?: number;
  };
  lastAck?: {
    requestId: string;
    accepted: boolean;
    code?: "busy" | "idle" | "invalid" | "identity" | "delivery" | "ambiguous" | "incompatible";
    message?: string;
    acknowledgedAt: number;
  };
  // Core settles against the original task acknowledgement even after steering.
  steeringAck?: ManagedAgentState["lastAck"];
  updatedAt: number;
}
type ManagedAgentLaunchIdentity = Pick<
  ManagedAgentState,
  "runId" | "ownerSessionId" | "workspaceId" | "agentLabel" | "paneId"
>;

export function sameAgentLaunch(
  left: ManagedAgentLaunchIdentity,
  right: ManagedAgentLaunchIdentity,
): boolean {
  return (
    left.runId === right.runId &&
    left.ownerSessionId === right.ownerSessionId &&
    left.workspaceId === right.workspaceId &&
    left.agentLabel === right.agentLabel &&
    left.paneId === right.paneId
  );
}

// Reserve the whole Core namespace so malformed records cannot grant legacy authority.
export function isFreshTerminalScope(workspaceId: string): boolean {
  return workspaceId.startsWith("core-");
}

export function freshTerminalRootSessionId(workspaceId: string): string | undefined {
  const match = /^core-[a-f0-9]{32}-([a-f0-9-]{36})$/u.exec(workspaceId);
  return match && UUID.test(match[1]!) ? match[1] : undefined;
}

export type ManagedAgentReadyOutcome = Extract<ManagedAgentStartupOutcome, { status: "ready" }>;
export type ManagedAgentStartupEvidence = Pick<ManagedAgentReadyOutcome, "execution">;

export type ManagedAgentStartupOutcome = ManagedAgentLaunchIdentity & {
  version: 5;
  build: RuntimeBuild;
} & (
    | { status: "ready"; execution?: unknown }
    | { status: "failed"; error: string; stage: ManagedAgentStartupStage }
  );
export type ManagedAgentStartupStage =
  | "definition"
  | "bootstrap"
  | "mailbox_state"
  | "controller_recovery"
  | "model_restore"
  | "request_observer"
  | "metadata";
export interface ResultPersistenceError {
  code: "write_failure";
  message: string;
  requestId: string;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  originalStatus: "completed" | "failed";
  attempts: number;
  failedAt: number;
  retrySafe: false;
  cleanupSafe: true;
  nextAction: string;
}
export interface RequestRecord {
  version: 5;
  build?: RuntimeBuild;
  runId: string;
  requestId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  kind: "task" | "steer" | "interrupt" | "reply";
  askId?: string;
  text: string;
  resultBindings?: ResultBinding[];
  requiredEvidence?: RequiredEvidence[];
  inheritedEvidence?: RequiredEvidence[];
  localEvidence?: RequiredEvidence[];
  currentEvidenceIds?: string[];
  projectAssignmentId?: string;
  evidenceAssignmentId?: string;
  taskEvidenceId?: string;
  createdAt: number;
}
export interface AskRecord {
  version: 5;
  askId: string;
  requestId: string;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  piSessionId: string;
  question: string;
  resultBindings?: ResultBinding[];
  createdAt: number;
}
/**
 * Version 5 defines the durable handoff contract: record interpretation,
 * evidence bindings, receipt identity, and settlement prerequisites must stay
 * compatible across builds. Breaking those semantics requires a version bump.
 * This does not imply interoperability with every historical v5 executable.
 */
export interface OwnerMessageRecord {
  version: 5;
  messageId: string;
  requestId: string;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  piSessionId: string;
  text: string;
  resultBindings?: readonly ResultBinding[];
  createdAt: number;
}
export interface ResultRecord {
  version: 5;
  runId: string;
  requestId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  rootSessionId?: string;
  status: "completed" | "failed";
  text?: string;
  error?: {
    code: "empty_result" | "execution_error" | "result_too_large" | "write_failure" | "aborted";
    message: string;
  };
  resultBindings?: ResultBinding[];
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
  completedAt: number;
}

export interface ManagedAgentBootstrapRecord {
  version: 5;
  build: RuntimeBuild;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  childSessionId?: string;
  participants: Array<{ id: string; payload: string }>;
}
export const MANAGED_AGENT_BOOTSTRAP_LIMIT_BYTES = 64 * 1024;
const BOOTSTRAP_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREFIX = "__PI_HERDSMAN_AGENT_V5__:";
/** Fixed protocol safety ceiling; configuration only limits new submissions. */
export const MAILBOX_PROTOCOL_LIMIT_BYTES = 1024 * 1024;
export function mailboxRecordBytes(record: RequestRecord | AskRecord | OwnerMessageRecord): number {
  return Buffer.byteLength(JSON.stringify(record), "utf8");
}
export class MailboxClaimOccupiedError extends Error {
  readonly code = "MAILBOX_CLAIM_OCCUPIED";
}
const LIMITS = {
  bootstrap: MANAGED_AGENT_BOOTSTRAP_LIMIT_BYTES,
  startup: 2 * 1024,
  state: 64 * 1024,
  request: MAILBOX_PROTOCOL_LIMIT_BYTES,
  ask: MAILBOX_PROTOCOL_LIMIT_BYTES,
  ownerMessage: MAILBOX_PROTOCOL_LIMIT_BYTES,
  result: 4 * 1024 * 1024,
};
const root = join(herdsmanDataRoot(), "runtime", "mailboxes-v5");

export function observeMailbox(
  directory: string,
  relevant: (filename: string) => boolean,
  reconcile: () => void,
  onError: (error: unknown) => void,
): () => void {
  let watcher: FSWatcher | undefined;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let stopped = false;
  let errorReported = false;

  const schedule = () => {
    if (stopped || scheduled) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (stopped) return;
      try {
        reconcile();
      } catch (error) {
        onError(error);
      }
    });
  };

  const attach = () => {
    if (stopped || watcher) return;
    try {
      const next = watch(directory, { persistent: false }, (_event, filename) => {
        const name = filename?.toString();
        if (!name || relevant(name)) schedule();
      });
      next.on("error", (error) => {
        next.close();
        if (watcher === next) watcher = undefined;
        if (!stopped && !errorReported) {
          errorReported = true;
          onError(error);
        }
      });
      watcher = next;
    } catch (error) {
      if (!errorReported) {
        errorReported = true;
        onError(error);
      }
    }
  };

  attach();
  const timer = setInterval(() => {
    attach();
    schedule();
  }, 1_000);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
    if (scheduled) clearImmediate(scheduled);
    watcher?.close();
    watcher = undefined;
  };
}

// Calls `onNew` when a mailbox gains a state.json after this observer starts,
// whoever launched that agent. A controller watches only the mailboxes of the
// agents it launched, so without this a status view learns of a descendant two
// or more levels down only on its next periodic refresh. State that exists at
// start is not reported, so a caller that has already read a snapshot must
// refresh once itself to cover the gap. It reuses `observeMailbox` on the mailbox root: the
// watch sees a new mailbox directory at once, and that observer's one-second
// reconcile finds the state.json published into it moments later (a
// non-recursive watch cannot, and recursive watches are not portable). Each
// reconcile costs one directory listing plus one existence check per mailbox.
export function observeNewAgentStates(
  onNew: () => void,
  onError: (error: unknown) => void,
): () => void {
  let known = new Set<string>();
  const scan = (): Set<string> => {
    const present = new Set<string>();
    let names: string[] = [];
    try {
      names = readdirSync(root);
    } catch (error) {
      // No mailbox has ever been created: nothing is published yet.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const name of names)
      if (MAILBOX_DIRECTORY.test(name) && existsSync(file(join(root, name), "state.json")))
        present.add(name);
    return present;
  };
  try {
    known = scan();
  } catch (error) {
    onError(error);
  }
  return observeMailbox(
    root,
    (name) => MAILBOX_DIRECTORY.test(name),
    () => {
      const previous = known;
      known = scan();
      if ([...known].some((name) => !previous.has(name))) onNew();
    },
    (error) => {
      // The root does not exist until the first mailbox is created.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") onError(error);
    },
  );
}

export function agentMailboxPath(workspaceId: string, agentLabel: string): string {
  return join(
    root,
    createHash("sha256").update(`${workspaceId}\0${agentLabel}`).digest("hex").slice(0, 32),
  );
}
export type ManagedAgentStateIssue = {
  path: string;
  diagnostic: string;
};

const MAILBOX_DIRECTORY = /^[0-9a-f]{32}$/;
const DIAGNOSTIC_LIMIT = 256;
const ISSUE_LIMIT = 64;

function boundedDiagnostic(error: unknown): string {
  const text = String(error).replace(/\s+/g, " ").trim();
  return text.length > DIAGNOSTIC_LIMIT ? `${text.slice(0, DIAGNOSTIC_LIMIT - 1)}…` : text;
}

export function scanAgentStates(): {
  states: Array<{ path: string; state: ManagedAgentState }>;
  issues: ManagedAgentStateIssue[];
} {
  if (!existsSync(root)) return { states: [], issues: [] };
  const states: Array<{ path: string; state: ManagedAgentState }> = [];
  const issues: ManagedAgentStateIssue[] = [];
  const entries: Array<{
    name: string;
    path: string;
    directory: boolean;
    mtimeMs: number;
    statError?: unknown;
  }> = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    try {
      const info = statSync(path);
      entries.push({
        name,
        path,
        directory: info.isDirectory(),
        mtimeMs: info.mtimeMs,
      });
    } catch (error) {
      entries.push({
        name,
        path,
        directory: false,
        mtimeMs: Number.NEGATIVE_INFINITY,
        statError: error,
      });
    }
  }
  // Prefer recently touched mailboxes so the bounded issue list reports
  // current failures instead of hiding them behind stale diagnostics.
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { name, path, directory, statError } of entries) {
    try {
      if (statError !== undefined) throw statError;
      if (!directory) continue;
      const state = readAgentState(path);
      if (state) states.push({ path, state });
    } catch (error) {
      // Only hash-named directories can be current mailbox paths. Other
      // disposable directories are omitted without projecting an identity.
      if (MAILBOX_DIRECTORY.test(name) && issues.length < ISSUE_LIMIT)
        issues.push({
          path,
          diagnostic: `Mailbox state unavailable: ${boundedDiagnostic(error)}`,
        });
    }
  }
  return { states, issues };
}

export function listAgentStates(): Array<{
  path: string;
  state: ManagedAgentState;
}> {
  return scanAgentStates().states;
}

export function listAgentStateIssues(): ManagedAgentStateIssue[] {
  return scanAgentStates().issues;
}
function ensure(path: string): void {
  makeDirectoryDurable(path);
  chmodSync(path, 0o700);
}
function validate(
  value: unknown,
  kind: keyof typeof LIMITS,
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 5)
    throw new Error("Invalid mailbox protocol version or record");
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > LIMITS[kind])
    throw new Error("Mailbox record is too large");
  const v = value as Record<string, any>;
  if (typeof v.workspaceId === "string" && isFreshTerminalScope(v.workspaceId)) {
    const rootSessionId = freshTerminalRootSessionId(v.workspaceId);
    if (!rootSessionId || (kind === "state" && v.rootSessionId !== rootSessionId))
      throw new Error("Invalid fresh terminal root scope");
  }
  if (kind === "startup") {
    const allowed = [
      "version",
      "build",
      "runId",
      "ownerSessionId",
      "workspaceId",
      "agentLabel",
      "paneId",
      "status",
      "error",
      "stage",
      "execution",
    ];
    if (Object.keys(v).some((key) => !allowed.includes(key)))
      throw new Error("Unknown mailbox field");
    if (!isRuntimeBuild(v.build)) throw new Error("Invalid runtime build identity");
    for (const field of ["runId", "ownerSessionId", "workspaceId", "agentLabel", "paneId"])
      if (typeof v[field] !== "string" || !v[field].trim())
        throw new Error(`Invalid mailbox field: ${field}`);
    if (!UUID.test(v.runId)) throw new Error("Invalid mailbox UUID");
    if (
      v.status === "ready"
        ? "error" in v ||
          "stage" in v ||
          (isFreshTerminalScope(v.workspaceId) ? v.execution == null : "execution" in v)
        : v.status !== "failed" ||
          "execution" in v ||
          typeof v.error !== "string" ||
          !v.error.trim() ||
          v.error.length > 256 ||
          /[\r\n]/.test(v.error) ||
          ![
            "definition",
            "bootstrap",
            "mailbox_state",
            "controller_recovery",
            "model_restore",
            "request_observer",
            "metadata",
          ].includes(v.stage)
    )
      throw new Error("Invalid startup outcome");
    return;
  }
  if (kind === "bootstrap") {
    const allowed = [
      "version",
      "build",
      "runId",
      "ownerSessionId",
      "workspaceId",
      "agentLabel",
      "childSessionId",
      "participants",
    ];
    if (Object.keys(v).some((key) => !allowed.includes(key)))
      throw new Error("Unknown mailbox field");
    if (!isRuntimeBuild(v.build)) throw new Error("Invalid runtime build identity");
    for (const field of ["runId", "ownerSessionId", "workspaceId", "agentLabel"])
      if (typeof v[field] !== "string" || !(v[field] as string).trim())
        throw new Error(`Invalid mailbox field: ${field}`);
    if (!UUID.test(v.runId as string)) throw new Error("Invalid mailbox UUID");
    if (v.childSessionId !== undefined && !UUID.test(v.childSessionId))
      throw new Error("Invalid bootstrap child session UUID");
    if (!Array.isArray(v.participants) || !v.participants.length)
      throw new Error("Invalid bootstrap participants");
    const ids = new Set<string>();
    for (const participant of v.participants) {
      if (
        !participant ||
        typeof participant !== "object" ||
        Object.keys(participant).some((key) => !["id", "payload"].includes(key)) ||
        typeof participant.id !== "string" ||
        !BOOTSTRAP_ID.test(participant.id) ||
        ids.has(participant.id) ||
        typeof participant.payload !== "string"
      )
        throw new Error("Invalid or duplicate bootstrap participant");
      ids.add(participant.id);
    }
    return;
  }
  const allowed =
    kind === "state"
      ? [
          "version",
          "build",
          "runId",
          "ownerSessionId",
          "workspaceId",
          "agentLabel",
          "paneId",
          "terminalId",
          "launchShellPid",
          "piSessionId",
          "rootSessionId",
          "piSessionFile",
          "agentDefinition",
          "cwd",
          "activeRequestId",
          "projectAssignmentId",
          "pendingAskId",
          "lastActivityAt",
          "completedRequestId",
          "resultError",
          "lastAck",
          "steeringAck",
          "pendingInterrupt",
          "updatedAt",
        ]
      : kind === "request"
        ? [
            "version",
            "build",
            "runId",
            "requestId",
            "ownerSessionId",
            "workspaceId",
            "agentLabel",
            "paneId",
            "kind",
            "askId",
            "text",
            "resultBindings",
            "requiredEvidence",
            "inheritedEvidence",
            "localEvidence",
            "currentEvidenceIds",
            "projectAssignmentId",
            "evidenceAssignmentId",
            "taskEvidenceId",
            "createdAt",
          ]
        : kind === "ownerMessage"
          ? [
              "version",
              "messageId",
              "requestId",
              "runId",
              "ownerSessionId",
              "workspaceId",
              "agentLabel",
              "paneId",
              "piSessionId",
              "text",
              "resultBindings",
              "createdAt",
            ]
          : kind === "ask"
            ? [
                "version",
                "askId",
                "requestId",
                "runId",
                "ownerSessionId",
                "workspaceId",
                "agentLabel",
                "paneId",
                "piSessionId",
                "question",
                "resultBindings",
                "createdAt",
              ]
            : [
                "version",
                "runId",
                "requestId",
                "ownerSessionId",
                "workspaceId",
                "agentLabel",
                "paneId",
                "rootSessionId",
                "status",
                "text",
                "error",
                "resultBindings",
                "contextUsage",
                "completedAt",
              ];
  if (Object.keys(v).some((key) => !allowed.includes(key)))
    throw new Error("Unknown mailbox field");
  if ((kind === "state" || kind === "request") && v.build !== undefined && !isRuntimeBuild(v.build))
    throw new Error("Invalid runtime build identity");
  const required =
    kind === "state"
      ? ["runId", "ownerSessionId", "workspaceId", "agentLabel", "paneId", "piSessionId", "cwd"]
      : kind === "ownerMessage"
        ? [
            "messageId",
            "requestId",
            "runId",
            "ownerSessionId",
            "workspaceId",
            "agentLabel",
            "paneId",
            "piSessionId",
          ]
        : kind === "ask"
          ? [
              "askId",
              "requestId",
              "runId",
              "ownerSessionId",
              "workspaceId",
              "agentLabel",
              "paneId",
              "piSessionId",
            ]
          : ["runId", "requestId", "ownerSessionId", "workspaceId", "agentLabel", "paneId"];
  for (const field of required)
    if (typeof v[field] !== "string" || !(v[field] as string).trim())
      throw new Error(`Invalid mailbox field: ${field}`);
  if (
    !UUID.test(v.runId) ||
    (kind !== "state" && !UUID.test(v.requestId)) ||
    (kind === "ask" && !UUID.test(v.askId)) ||
    (kind === "ownerMessage" && !UUID.test(v.messageId))
  )
    throw new Error("Invalid mailbox UUID");
  const finite = (field: string) => {
    if (typeof v[field] !== "number" || !Number.isFinite(v[field]) || v[field] < 0)
      throw new Error(`Invalid mailbox timestamp: ${field}`);
  };
  if (kind === "state") {
    finite("updatedAt");
    if (isFreshTerminalScope(v.workspaceId) && ("terminalId" in v || "launchShellPid" in v))
      throw new Error("Fresh terminal state cannot carry legacy launch identity");
    if ((v.terminalId === undefined) !== (v.launchShellPid === undefined))
      throw new Error("Launch terminal identity fields must be paired");
    if (
      v.terminalId !== undefined &&
      (typeof v.terminalId !== "string" || !v.terminalId.trim() || v.terminalId.length > 512)
    )
      throw new Error("Invalid mailbox terminal identity");
    if (
      v.launchShellPid !== undefined &&
      (typeof v.launchShellPid !== "number" ||
        !Number.isInteger(v.launchShellPid) ||
        !Number.isFinite(v.launchShellPid) ||
        v.launchShellPid <= 0)
    )
      throw new Error("Invalid mailbox launch shell PID");
    if (
      v.rootSessionId !== undefined &&
      (typeof v.rootSessionId !== "string" ||
        !v.rootSessionId.trim() ||
        v.rootSessionId.length > 512)
    )
      throw new Error("Invalid mailbox root session identity");
    if (
      v.lastActivityAt !== undefined &&
      (typeof v.lastActivityAt !== "number" ||
        !Number.isInteger(v.lastActivityAt) ||
        !Number.isFinite(v.lastActivityAt) ||
        v.lastActivityAt < 0)
    )
      throw new Error("Invalid mailbox timestamp: lastActivityAt");
    for (const field of ["activeRequestId", "completedRequestId"])
      if (v[field] !== undefined && (!UUID.test(v[field]) || typeof v[field] !== "string"))
        throw new Error(`Invalid ${field}`);
    if (v.pendingAskId !== undefined && !UUID.test(v.pendingAskId as string))
      throw new Error("Invalid pendingAskId");
    if (v.pendingAskId !== undefined && !v.activeRequestId)
      throw new Error("pendingAskId requires activeRequestId");
    if (v.pendingAskId !== undefined && v.completedRequestId !== undefined)
      throw new Error("pendingAskId cannot coexist with completedRequestId");
    if (v.activeRequestId && v.completedRequestId && v.activeRequestId === v.completedRequestId)
      throw new Error("Active and completed request IDs must differ");
    if (v.resultError !== undefined) {
      if (v.activeRequestId !== undefined || v.completedRequestId !== undefined)
        throw new Error("Result persistence error cannot coexist with an assignment");
      const error = v.resultError as Record<string, unknown>;
      const errorKeys = [
        "code",
        "message",
        "requestId",
        "runId",
        "ownerSessionId",
        "workspaceId",
        "agentLabel",
        "paneId",
        "originalStatus",
        "attempts",
        "failedAt",
        "retrySafe",
        "cleanupSafe",
        "nextAction",
      ];
      if (
        Object.keys(error).some((key) => !errorKeys.includes(key)) ||
        error.code !== "write_failure" ||
        typeof error.message !== "string" ||
        !error.message.trim() ||
        !UUID.test(error.requestId as string) ||
        error.runId !== v.runId ||
        error.ownerSessionId !== v.ownerSessionId ||
        error.workspaceId !== v.workspaceId ||
        error.agentLabel !== v.agentLabel ||
        error.paneId !== v.paneId ||
        (error.originalStatus !== "completed" && error.originalStatus !== "failed") ||
        typeof error.attempts !== "number" ||
        !Number.isInteger(error.attempts) ||
        error.attempts < 1 ||
        error.retrySafe !== false ||
        error.cleanupSafe !== true ||
        typeof error.nextAction !== "string" ||
        !error.nextAction.trim()
      )
        throw new Error("Invalid result persistence error");
      if (
        typeof error.failedAt !== "number" ||
        !Number.isFinite(error.failedAt) ||
        error.failedAt < 0
      )
        throw new Error("Invalid result persistence error timestamp");
    }
    if (
      v.piSessionFile !== undefined &&
      (typeof v.piSessionFile !== "string" || !v.piSessionFile.trim())
    )
      throw new Error("Invalid piSessionFile");
    if (
      v.agentDefinition !== undefined &&
      (typeof v.agentDefinition !== "string" || !v.agentDefinition.trim())
    )
      throw new Error("Invalid agentDefinition");
    if (v.pendingInterrupt !== undefined) {
      const marker = v.pendingInterrupt as NonNullable<ManagedAgentState["pendingInterrupt"]>;
      if (
        !marker ||
        typeof marker !== "object" ||
        Object.keys(marker).some(
          (key) => !["requestId", "assignmentRequestId", "acceptedAt", "settledAt"].includes(key),
        ) ||
        typeof marker.requestId !== "string" ||
        marker.requestId.length !== 36 ||
        !UUID.test(marker.requestId) ||
        typeof marker.assignmentRequestId !== "string" ||
        marker.assignmentRequestId.length !== 36 ||
        !v.activeRequestId ||
        marker.assignmentRequestId !== v.activeRequestId ||
        marker.requestId === marker.assignmentRequestId ||
        !Number.isInteger(marker.acceptedAt) ||
        marker.acceptedAt < 0 ||
        (marker.settledAt !== undefined &&
          (!Number.isInteger(marker.settledAt) || marker.settledAt < marker.acceptedAt))
      )
        throw new Error("Invalid pending interrupt");
    }
    if (v.steeringAck !== undefined && !isFreshTerminalScope(v.workspaceId as string))
      throw new Error("Steering acknowledgement requires Core scope");
    for (const value of [v.lastAck, v.steeringAck]) {
      if (value === undefined) continue;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid acknowledgement");
      const ack = value as Record<string, unknown>;
      const ackKeys = ["requestId", "accepted", "code", "message", "acknowledgedAt"];
      if (
        Object.keys(ack).some((key) => !ackKeys.includes(key)) ||
        !UUID.test(ack.requestId as string) ||
        typeof ack.accepted !== "boolean" ||
        typeof ack.acknowledgedAt !== "number" ||
        !Number.isFinite(ack.acknowledgedAt) ||
        ack.acknowledgedAt < 0
      )
        throw new Error("Invalid acknowledgement");
      const codes = [
        "busy",
        "idle",
        "invalid",
        "identity",
        "delivery",
        "ambiguous",
        "incompatible",
      ];
      if (ack.accepted && ack.code !== undefined)
        throw new Error("Accepted acknowledgement cannot have an error code");
      if (!ack.accepted && !codes.includes(ack.code as string))
        throw new Error("Rejected acknowledgement requires an error code");
      if (ack.message !== undefined && (typeof ack.message !== "string" || !ack.message.trim()))
        throw new Error("Invalid acknowledgement message");
    }
  } else if (kind === "request") {
    if (v.kind !== "task" && v.kind !== "steer" && v.kind !== "interrupt" && v.kind !== "reply")
      throw new Error("Invalid request kind");
    if (
      (v.kind === "reply" && (typeof v.askId !== "string" || !UUID.test(v.askId))) ||
      (v.kind !== "reply" && v.askId !== undefined)
    )
      throw new Error("Invalid reply ask ID");
    if (typeof v.text !== "string" || !v.text.trim()) throw new Error("Invalid request text");
    if (
      v.resultBindings !== undefined &&
      (!Array.isArray(v.resultBindings) || !v.resultBindings.every(isResultBinding))
    )
      throw new Error("Invalid request result bindings");
    if (
      v.requiredEvidence !== undefined &&
      (v.kind !== "task" ||
        !Array.isArray(v.requiredEvidence) ||
        !v.requiredEvidence.every(isRequiredEvidence) ||
        new Set(v.requiredEvidence.map((entry: RequiredEvidence) => entry.id)).size !==
          v.requiredEvidence.length)
    )
      throw new Error("Invalid request required evidence");
    if (v.inheritedEvidence !== undefined || v.localEvidence !== undefined) {
      const inherited = v.inheritedEvidence;
      const local = v.localEvidence;
      if (
        v.kind !== "task" ||
        !Array.isArray(inherited) ||
        !inherited.every(isRequiredEvidence) ||
        !Array.isArray(local) ||
        !local.every(isRequiredEvidence)
      )
        throw new Error("Invalid request evidence split");
      const split = [...inherited, ...local] as RequiredEvidence[];
      if (
        new Set(split.map((entry) => entry.id)).size !== split.length ||
        v.evidenceAssignmentId === undefined ||
        !Array.isArray(v.requiredEvidence) ||
        JSON.stringify(v.requiredEvidence) !== JSON.stringify(split)
      )
        throw new Error("Inconsistent request evidence assignment");
    }
    if (
      v.currentEvidenceIds !== undefined &&
      (v.kind !== "task" ||
        !Array.isArray(v.currentEvidenceIds) ||
        new Set(v.currentEvidenceIds).size !== v.currentEvidenceIds.length ||
        !v.currentEvidenceIds.every(
          (id: unknown) =>
            typeof id === "string" &&
            (
              (v.inheritedEvidence as RequiredEvidence[] | undefined) ??
              (v.requiredEvidence as RequiredEvidence[] | undefined)
            )?.some((item) => item.id === id),
        ))
    )
      throw new Error("Invalid request current evidence selection");
    const hasProjectAssignmentId = v.projectAssignmentId !== undefined;
    const hasEvidenceAssignmentId = v.evidenceAssignmentId !== undefined;
    if (
      (hasProjectAssignmentId || hasEvidenceAssignmentId) &&
      (v.kind !== "task" || (hasProjectAssignmentId && !hasEvidenceAssignmentId))
    )
      throw new Error("Invalid request evidence assignment identity");
    if (v.taskEvidenceId !== undefined) {
      const task = (v.localEvidence as RequiredEvidence[] | undefined)?.filter(
        (item) => item.id === v.taskEvidenceId,
      );
      if (
        v.kind !== "task" ||
        typeof v.taskEvidenceId !== "string" ||
        !UUID.test(v.taskEvidenceId) ||
        task?.length !== 1 ||
        "result" in task[0]! ||
        task[0]!.sourceAssignmentId !== v.evidenceAssignmentId
      )
        throw new Error("Invalid request task evidence identity");
    }
    if (
      (hasProjectAssignmentId &&
        (typeof v.projectAssignmentId !== "string" || !UUID.test(v.projectAssignmentId))) ||
      (hasEvidenceAssignmentId &&
        (typeof v.evidenceAssignmentId !== "string" || !UUID.test(v.evidenceAssignmentId)))
    )
      throw new Error("Invalid request evidence assignment identity");
    finite("createdAt");
  } else if (kind === "ownerMessage") {
    if (typeof v.text !== "string" || !v.text.trim()) throw new Error("Invalid owner message text");
    if (
      v.resultBindings !== undefined &&
      (!Array.isArray(v.resultBindings) || !v.resultBindings.every(isResultBinding))
    )
      throw new Error("Invalid owner message result bindings");
    finite("createdAt");
  } else if (kind === "ask") {
    if (typeof v.question !== "string" || !v.question.trim())
      throw new Error("Invalid ask question");
    if (
      v.resultBindings !== undefined &&
      (!Array.isArray(v.resultBindings) || !v.resultBindings.every(isResultBinding))
    )
      throw new Error("Invalid ask result bindings");
    finite("createdAt");
  } else {
    if (
      v.rootSessionId !== undefined &&
      (typeof v.rootSessionId !== "string" ||
        !v.rootSessionId.trim() ||
        v.rootSessionId.length > 512)
    )
      throw new Error("Invalid mailbox root session identity");
    if (v.status !== "completed" && v.status !== "failed") throw new Error("Invalid result status");
    finite("completedAt");
    if (
      v.resultBindings !== undefined &&
      (!Array.isArray(v.resultBindings) ||
        !v.resultBindings.every(isResultBinding) ||
        new Set(v.resultBindings.map((binding: ResultBinding) => binding.ref)).size !==
          v.resultBindings.length)
    )
      throw new Error("Invalid or conflicting result bindings");
    if (
      v.status === "completed" &&
      (typeof v.text !== "string" || !v.text.trim() || v.error !== undefined)
    )
      throw new Error("Invalid completed result");
    if (v.status === "failed") {
      const error = v.error as Record<string, unknown> | undefined;
      const codes = [
        "empty_result",
        "execution_error",
        "result_too_large",
        "write_failure",
        "aborted",
      ];
      if (
        !error ||
        Object.keys(error).some((key) => !["code", "message"].includes(key)) ||
        !codes.includes(error.code as string) ||
        typeof error.message !== "string" ||
        !error.message.trim()
      )
        throw new Error("Invalid failed result");
      if (v.text !== undefined) throw new Error("Failed result cannot contain text");
      if (v.resultBindings !== undefined)
        throw new Error("Failed result cannot contain result bindings");
    }
    if (v.contextUsage !== undefined) {
      const usage = v.contextUsage as Record<string, unknown>;
      if (
        Object.keys(usage).length !== 3 ||
        Object.keys(usage).some((key) => !["tokens", "contextWindow", "percent"].includes(key)) ||
        (usage.tokens !== null &&
          (typeof usage.tokens !== "number" ||
            !Number.isFinite(usage.tokens) ||
            usage.tokens < 0)) ||
        typeof usage.contextWindow !== "number" ||
        !Number.isFinite(usage.contextWindow) ||
        usage.contextWindow <= 0 ||
        (usage.percent !== null &&
          (typeof usage.percent !== "number" ||
            !Number.isFinite(usage.percent) ||
            usage.percent < 0 ||
            usage.percent > 100))
      )
        throw new Error("Invalid context usage");
    }
  }
}
function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const directoryFd = openSync(directory, "r");
  try {
    fsyncSync(directoryFd);
  } finally {
    try {
      closeSync(directoryFd);
    } catch {
      // Cleanup must not replace the persistence outcome.
    }
  }
}
// Directories whose entries, up to the anchor, were synced successfully by this process.
const durableDirectories = new Set<string>();
/**
 * Create `directory` and persist the entries of every directory that may have been created
 * (each ancestor up to the Herdsman agent directory, or just the newly created chain outside it).
 * A failed sync throws without recording the directory, so a retry syncs again even though the
 * directories now exist. A directory this call actually created is always synced.
 */
function makeDirectoryDurable(directory: string): void {
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (created === undefined && durableDirectories.has(directory)) return;
  const dataRoot = herdsmanDataRoot();
  const anchor = directory.startsWith(`${dataRoot}${sep}`)
    ? dirname(dataRoot)
    : dirname(created ?? directory);
  for (let current = dirname(directory); ; current = dirname(current)) {
    syncDirectory(current);
    if (current === anchor || dirname(current) === current) break;
  }
  durableDirectories.add(directory);
}
function atomic(
  path: string,
  value: unknown,
  kind: keyof typeof LIMITS,
  createDirectory = true,
): void {
  validate(value, kind);
  if (createDirectory) makeDirectoryDurable(dirname(path));
  chmodSync(dirname(path), 0o700);
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    const bytes = Buffer.from(JSON.stringify(value), "utf8");
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
function read<T>(path: string, kind: keyof typeof LIMITS): T | undefined {
  try {
    if (statSync(path).size > LIMITS[kind]) throw new Error("Mailbox record is too large");
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function file(path: string, name: string): string {
  return join(path, name);
}
function assertFileId(requestId: string): void {
  if (!UUID.test(requestId) || requestId.length !== 36) throw new Error("Invalid request ID");
}
export function claimAgentMailbox(
  path: string,
  hooks: { afterStaleOwnerRemoved?: () => void } = {},
): () => void {
  ensure(root);
  ensure(path);
  try {
    return claimProcessLock(file(path, ".starting"), {
      name: "mailbox startup claim",
      occupiedMessage: "Mailbox startup is in progress",
      afterStaleOwnerRemoved: hooks.afterStaleOwnerRemoved,
    });
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError)
      throw new MailboxClaimOccupiedError(error.message);
    throw error;
  }
}
export function resetAgentMailbox(path: string): void {
  ensure(root);
  ensure(path);
  for (const name of [
    "state.json",
    "startup.json",
    "ask.json",
    "bootstrap.json",
    ...readdirSync(path).filter((x: string) => /^(request|result|owner-message)-.*\.json$/.test(x)),
  ]) {
    try {
      unlinkSync(file(path, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}
export function writeAgentStartupOutcome(path: string, outcome: ManagedAgentStartupOutcome): void {
  atomic(file(path, "startup.json"), outcome, "startup", false);
}
export function readAgentStartupOutcome(path: string): ManagedAgentStartupOutcome | undefined {
  const outcome = read<ManagedAgentStartupOutcome>(file(path, "startup.json"), "startup");
  if (outcome) validate(outcome, "startup");
  return outcome;
}
export function writeAgentBootstrap(path: string, record: ManagedAgentBootstrapRecord): void {
  atomic(file(path, "bootstrap.json"), record, "bootstrap");
}
export function readAgentBootstrap(path: string): ManagedAgentBootstrapRecord | undefined {
  const value = read<ManagedAgentBootstrapRecord>(file(path, "bootstrap.json"), "bootstrap");
  if (value) validate(value, "bootstrap");
  return value;
}
export function removeAgentBootstrap(path: string): void {
  try {
    unlinkSync(file(path, "bootstrap.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export function removeAgentMailbox(path: string): void {
  let names: string[];
  try {
    names = readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (name === ".starting" || name === "state.json") continue;
    try {
      unlinkSync(file(path, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (names.includes("state.json")) {
    try {
      unlinkSync(file(path, "state.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    rmdirSync(path);
  } catch {
    // State removal is the logical cleanup commit point; pruning is best effort.
  }
}
export function writeAgentState(path: string, state: ManagedAgentState): void {
  if (!state.build) throw new Error("Managed agent build identity is required");
  atomic(file(path, "state.json"), state, "state");
}
export function agentStatePath(path: string): string {
  return file(path, "state.json");
}
export function readAgentState(path: string): ManagedAgentState | undefined {
  const v = read<ManagedAgentState>(file(path, "state.json"), "state");
  if (v) validate(v, "state");
  return v;
}
export function writeRequest(path: string, request: RequestRecord): void {
  if (!request.build) throw new Error("Request build identity is required");
  assertFileId(request.requestId);
  atomic(file(path, `request-${request.requestId}.json`), request, "request");
}
export function readRequest(path: string, requestId: string): RequestRecord | undefined {
  assertFileId(requestId);
  const v = read<RequestRecord>(file(path, `request-${requestId}.json`), "request");
  if (v) validate(v, "request");
  if (v && v.requestId !== requestId) throw new Error("Request filename identity mismatch");
  return v;
}
export function readUnacknowledgedRequest(
  path: string,
  state?: Pick<
    ManagedAgentState,
    | "runId"
    | "ownerSessionId"
    | "workspaceId"
    | "agentLabel"
    | "paneId"
    | "lastAck"
    | "steeringAck"
    | "pendingInterrupt"
  >,
): RequestRecord | undefined {
  let names: string[];
  try {
    names = readdirSync(path).filter((name) => /^request-.*\.json$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let pending: RequestRecord | undefined;
  for (const name of names) {
    const requestId = name.slice("request-".length, -".json".length);
    const request = readRequest(path, requestId);
    if (!request) continue;
    if (
      state &&
      (request.runId !== state.runId ||
        request.ownerSessionId !== state.ownerSessionId ||
        request.workspaceId !== state.workspaceId ||
        request.agentLabel !== state.agentLabel ||
        request.paneId !== state.paneId)
    )
      throw new Error("Request identity did not match agent state");
    if (state?.pendingInterrupt?.requestId === request.requestId) {
      if (request.kind !== "interrupt") throw new Error("Retained request is not an interrupt");
      continue;
    }
    if (
      state?.lastAck?.requestId === request.requestId ||
      (request.kind === "steer" && state?.steeringAck?.requestId === request.requestId)
    )
      continue;
    if (pending) throw new Error("Multiple unacknowledged requests found");
    pending = request;
  }
  return pending;
}
export function unacknowledgedRequestExists(
  path: string,
  state?: Parameters<typeof readUnacknowledgedRequest>[1],
): boolean {
  try {
    return readUnacknowledgedRequest(path, state) !== undefined;
  } catch {
    return true;
  }
}
export function removeRequest(path: string, requestId: string): void {
  assertFileId(requestId);
  try {
    unlinkSync(file(path, `request-${requestId}.json`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function writeAsk(path: string, ask: AskRecord): void {
  assertFileId(ask.askId);
  atomic(file(path, "ask.json"), ask, "ask");
}
export function readAsk(path: string): AskRecord | undefined {
  const v = read<AskRecord>(file(path, "ask.json"), "ask");
  if (v) validate(v, "ask");
  return v;
}
export function readPendingAsk(path: string, state: ManagedAgentState): AskRecord | undefined {
  if (!state.pendingAskId) return undefined;
  const ask = readAsk(path);
  if (!ask) throw new Error("Pending owner ask artifact is missing");
  if (
    ask.askId !== state.pendingAskId ||
    !state.activeRequestId ||
    ask.requestId !== state.activeRequestId ||
    ask.runId !== state.runId ||
    ask.ownerSessionId !== state.ownerSessionId ||
    ask.workspaceId !== state.workspaceId ||
    ask.agentLabel !== state.agentLabel ||
    ask.paneId !== state.paneId ||
    ask.piSessionId !== state.piSessionId
  )
    throw new Error("Pending owner ask identity did not match agent state");
  return ask;
}
export function removeAsk(path: string): void {
  try {
    unlinkSync(file(path, "ask.json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function writeOwnerMessage(path: string, message: OwnerMessageRecord): void {
  assertFileId(message.messageId);
  atomic(file(path, `owner-message-${message.messageId}.json`), message, "ownerMessage");
}
export function readOwnerMessages(path: string): OwnerMessageRecord[] {
  return readdirSync(path)
    .filter((name) => name.startsWith("owner-message-"))
    .map((name) => {
      if (!/^owner-message-[0-9a-f-]+\.json$/iu.test(name))
        throw new Error(`Malformed owner message filename: ${name}`);
      const record = read<OwnerMessageRecord>(file(path, name), "ownerMessage");
      if (!record) throw new Error("Owner message disappeared while reading");
      validate(record, "ownerMessage");
      if (name !== `owner-message-${record.messageId}.json`)
        throw new Error("Owner message filename identity mismatch");
      return record;
    })
    .sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId));
}
export function removeOwnerMessage(path: string, messageId: string): void {
  assertFileId(messageId);
  try {
    unlinkSync(file(path, `owner-message-${messageId}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export function writeResult(path: string, result: ResultRecord): void {
  assertFileId(result.requestId);
  atomic(file(path, `result-${result.requestId}.json`), result, "result");
}
export function readResult(path: string, requestId: string): ResultRecord | undefined {
  assertFileId(requestId);
  const v = read<ResultRecord>(file(path, `result-${requestId}.json`), "result");
  if (v) validate(v, "result");
  if (v && v.requestId !== requestId) throw new Error("Result filename identity mismatch");
  return v;
}
export function removeResult(path: string, requestId: string): void {
  assertFileId(requestId);
  try {
    unlinkSync(file(path, `result-${requestId}.json`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function controlMarker(requestId: string): string {
  if (!UUID.test(requestId)) throw new Error("Invalid request ID");
  return `${PREFIX}${requestId}`;
}
export function parseControlMarker(text: string): string | undefined {
  if (!text.startsWith(PREFIX)) return undefined;
  const id = text.slice(PREFIX.length);
  return UUID.test(id) && id.length === 36 ? id : undefined;
}
function waitForMailbox<T>(
  readMatching: () => T | undefined,
  options: { timeoutMs: number; signal?: AbortSignal },
  description: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    let abortListener: (() => void) | undefined;
    const finish = (error?: Error, state?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(interval);
      if (abortListener && options.signal)
        options.signal.removeEventListener("abort", abortListener);
      if (error) reject(error);
      else resolve(state!);
    };
    const check = () => {
      try {
        const state = readMatching();
        if (state) finish(undefined, state);
      } catch (e) {
        finish(e as Error);
      }
    };
    const timer = setTimeout(
      () => finish(new DOMException(`Timed out waiting for ${description}`, "TimeoutError")),
      options.timeoutMs,
    );
    const interval = setInterval(check, 250);
    if (options.signal?.aborted) {
      finish(new DOMException("Aborted", "AbortError"));
      return;
    }
    abortListener = () => finish(new DOMException("Aborted", "AbortError"));
    options.signal?.addEventListener("abort", abortListener, { once: true });
    check();
  });
}
export function waitForState(
  path: string,
  predicate: (state: ManagedAgentState) => boolean,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ManagedAgentState> {
  return waitForMailbox(
    () => {
      const state = readAgentState(path);
      return state && predicate(state) ? state : undefined;
    },
    options,
    "agent state",
  );
}
export function waitForStartupOutcome(
  path: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ManagedAgentStartupOutcome> {
  return waitForMailbox(() => readAgentStartupOutcome(path), options, "agent startup outcome");
}
