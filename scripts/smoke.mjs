import assert from "node:assert/strict";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { execFile, spawn, spawnSync } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import {
  herdrCoreCases,
  herdrCoreLeafTask,
  herdrCoreParentTask,
  coreHierarchyTask,
  matchesProjectMessageContent,
} from "./smoke-faux.mjs";
import {
  isHerdrCoreHandlerStage,
  herdrCoreExecutables,
  installedHerdrCoreSmokeArtifacts,
  installedSmokePackage,
  herdrCoreRelay,
  requestHerdrCoreStop,
  publicSmokeSummaryDirectory,
  writeHerdrCorePublicSummary,
  startHerdrCoreProvider,
  startHerdrCoreServer,
  sanitizeHerdrCorePublicText,
  verifyHerdrCoreIdentity,
  verifyHerdrCoreLead,
} from "./herdr-core-smoke.mjs";
import { macCandidate, matchesMacStartup, verifiedMacStartup } from "./mac-smoke-process.mjs";
import { parseCoreProcessSnapshot } from "../extension/herdr-core-process.ts";
import packageMetadata from "../package.json" with { type: "json" };
import { preparePiAuth, resolveConfiguredSmokeModel } from "./live-smoke-pi.ts";
import {
  correlatedOwnedAgentQuestion,
  correlatedOwnerMessage,
  ownerMessageEvidence,
  chiefManagerSuccessEvidence,
  matchesChiefManagerHandoff,
  ownedAgentReadinessEvidence,
  readOwnedAgentSnapshots,
} from "./chief-manager-smoke.mjs";

export { matchesProjectMessageContent };
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  chiefLeaseIsHeld,
  coordinationMessageDelivered,
  listCoordinatorStartupRecords,
  managerDescriptorPath,
  readCoordinatorDefinitionBinding,
  readLeadCoordinationState,
  readProjectAssignment,
  readChiefDescriptor,
  readManagerDescriptorStatus,
  readManagerRecoveryReference,
  supervisionRuntime,
} from "../extension/supervision.ts";
import { readManagerLockStatus } from "../extension/lock.ts";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const worktreePi = join(
  repoRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "cli.js",
);
export function worktreePiCommand(args) {
  return [process.execPath, worktreePi, ...args];
}

export function coreManagerDescriptorMatches(status, expected) {
  const descriptor = status?.descriptor;
  const binding = descriptor?.nativeIdentity?.binding;
  return (
    status?.live === true &&
    descriptor.piSessionId === expected.piSessionId &&
    descriptor.canonicalRepoKey === expected.canonicalRepoKey &&
    descriptor.nativeIdentity.backend === "core" &&
    binding.server.id === expected.coreIdentity.coreId &&
    binding.server.endpoint === expected.coreIdentity.endpoint &&
    binding.session.id === expected.piSessionId &&
    binding.session.path === expected.sessionFile &&
    binding.process.pid === expected.process.pid &&
    binding.process.address === expected.process.address &&
    binding.process.created === expected.process.created
  );
}

export function coreProfileManagerObserver({ chief, cwd, repoKey, started }) {
  let pending;
  let published = started;
  return ({ path, readStatus, readLock, readStartup }) => {
    // Only the missing-file probe may enter the gap path. Strict reader errors carry no claim.
    try {
      lstatSync(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const lock = readLock(path + ".lock");
      if (!lock) {
        requireSmokeEvidence(
          started || (!pending && !published),
          "Manager disappeared during startup",
        );
        if (started)
          requireSmokeEvidence(readStatus() === undefined, "Manager reappeared during shutdown");
        return { done: !!started };
      }
      if (started) {
        requireSmokeEvidence(
          lock.live && isDeepStrictEqual(lock.claim, started.claim),
          "Manager shutdown lock changed",
        );
        return { done: false };
      }
      const { records, problems } = readStartup();
      const [attempt] = records;
      const execution = attempt?.core?.execution;
      requireSmokeEvidence(
        !published &&
          lock?.live &&
          problems.length === 0 &&
          records.length === 1 &&
          attempt.role === "manager" &&
          attempt.phase === "claimed" &&
          attempt.canonicalRepoKey === repoKey &&
          attempt.checkoutPath === cwd &&
          attempt.core?.leaseId === chief.leaseId &&
          isDeepStrictEqual(attempt.core.owner, chief.nativeIdentity?.binding) &&
          execution?.process.pid === lock.claim.pid &&
          (!pending || isDeepStrictEqual(pending, { attempt, claim: lock.claim })),
        "Unverified Manager startup lock",
      );
      pending = { attempt, claim: lock.claim };
      return { done: false, execution };
    }
    const status = readStatus();
    requireSmokeEvidence(status?.live, "Manager profile authority unavailable");
    const child = status.descriptor;
    requireSmokeEvidence(
      child.nativeIdentity?.binding.process.pid === child.claim.pid &&
        (!published || isDeepStrictEqual(child, published)) &&
        (!pending ||
          (isDeepStrictEqual(child.claim, pending.claim) &&
            isDeepStrictEqual(child.nativeIdentity.binding, pending.attempt.core.execution))),
      "Manager profile authority changed",
    );
    published = child;
    return { done: !started, value: child };
  };
}

const scenarioNames = [
  "herdr-tui",
  "herdr-core",
  "herdr-core-supervision",
  "herdr-core-recovery",
  "herdr-cross-backend",
  "continuation",
  "chief-tree",
  "role-switching",
  "chief-manager",
  "supervisor-agent",
  "manager-bootstrap",
  "manager-recovery",
  "active-stop",
  "terminal-failure",
  "agent-terminal-failure",
  "manager-handoff",
  "manager-merge",
  "agent-crash-recovery",
  "deep-chain",
];
const MAX_SOCKET_PATH_BYTES = 100;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_CHIEF_TREE_RESULT_BYTES = 16 * 1024;
const POLL_MS = 250;
const OBSERVATION_TIMEOUT_MS = 5_000;
const CONTROL_STALL_MS = 15_000;
const MODEL_STALL_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const DEFAULT_MANAGER_READY_TIMEOUT_MS = 6 * 60_000;
const MAX_MANAGER_READY_TIMEOUT_MS = 10 * 60_000;
const MANAGER_DIAGNOSTIC_PREFIX = "[pi-herdsman-manager-diagnostic] ";
const HERDR_ROUTING_KEYS = [
  "HERDR_SOCKET_PATH",
  "HERDR_CLIENT_SOCKET_PATH",
  "HERDR_SESSION",
  "HERDR_WORKSPACE_ID",
  "HERDR_TAB_ID",
  "HERDR_PANE_ID",
];
const MANAGED_AGENT_IDENTITY_KEYS = [
  "PI_HERDSMAN_MAILBOX",
  "PI_HERDSMAN_RUN_ID",
  "PI_HERDSMAN_OWNER_SESSION_ID",
  "PI_HERDSMAN_OWNER_DISPLAY",
  "PI_HERDSMAN_LABEL",
  "PI_HERDSMAN_WORKSPACE_ID",
  "PI_HERDSMAN_AGENT_DEFINITION",
  "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
  "PI_SUBAGENT_PARENT_SESSION",
  "PI_SUBAGENT_CHILD",
];

export function parseScenario(args) {
  if (args.length > 1) throw new Error(`unexpected smoke argument: ${args[1]}`);
  const scenario = args[0] ?? "herdr-tui";
  if (!scenarioNames.includes(scenario)) throw new Error(`unknown smoke scenario: ${scenario}`);
  return scenario;
}

export function parseSmokeArgs(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model: { type: "string" },
      simulated: { type: "boolean" },
      "manager-ready-timeout-ms": { type: "string" },
      "manager-recovery-diagnostics": { type: "boolean" },
      "manager-external-removal": { type: "boolean" },
      "manager-removal-acceptance": { type: "boolean" },
    },
  });
  const scenario = parseScenario(positionals);
  const simulated = values.simulated ?? false;
  if (simulated && values.model !== undefined)
    throw new Error("--simulated cannot be combined with --model");
  if (simulated && scenario === "manager-recovery")
    throw new Error("manager-recovery does not support --simulated");
  if (simulated && scenario === "manager-bootstrap")
    throw new Error("manager-bootstrap requires a live model");
  if (
    !simulated &&
    [
      "chief-manager",
      "role-switching",
      "agent-terminal-failure",
      "manager-handoff",
      "manager-merge",
      "agent-crash-recovery",
      "deep-chain",
    ].includes(scenario)
  )
    throw new Error(`${scenario} requires --simulated`);
  const timeout = values["manager-ready-timeout-ms"];
  const managerReadyTimeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (
    timeout !== undefined &&
    (scenario !== "manager-recovery" ||
      !/^\d+$/.test(timeout) ||
      !Number.isSafeInteger(managerReadyTimeoutMs) ||
      managerReadyTimeoutMs < 1 ||
      managerReadyTimeoutMs > MAX_MANAGER_READY_TIMEOUT_MS)
  )
    throw new Error(
      `--manager-ready-timeout-ms must be a positive integer no greater than ${MAX_MANAGER_READY_TIMEOUT_MS}, and is only valid for manager-recovery`,
    );
  const managerRecoveryDiagnostics = values["manager-recovery-diagnostics"] ?? false;
  if (managerRecoveryDiagnostics && scenario !== "manager-recovery")
    throw new Error("--manager-recovery-diagnostics is only valid for manager-recovery");
  const managerExternalRemoval = values["manager-external-removal"] ?? false;
  if (managerExternalRemoval && scenario !== "manager-recovery")
    throw new Error("--manager-external-removal is only valid for manager-recovery");
  const managerRemovalAcceptance = values["manager-removal-acceptance"] ?? false;
  if (managerRemovalAcceptance && scenario !== "manager-recovery")
    throw new Error("--manager-removal-acceptance is only valid for manager-recovery");
  return {
    scenario,
    model: values.model,
    simulated,
    managerReadyTimeoutMs,
    managerRecoveryDiagnostics,
    managerExternalRemoval,
    managerRemovalAcceptance,
  };
}

export function managerDiagnosticLines(contents) {
  if (typeof contents !== "string") return [];
  const safeLines = [];
  const seen = new Set();
  for (const line of contents.split(/\r?\n/)) {
    const prefixIndex = line.indexOf(MANAGER_DIAGNOSTIC_PREFIX);
    if (prefixIndex < 0) continue;
    let diagnostic;
    try {
      diagnostic = JSON.parse(line.slice(prefixIndex + MANAGER_DIAGNOSTIC_PREFIX.length));
    } catch {
      continue;
    }
    let safe;
    if (
      [
        "session_start_reached",
        "initial_inbox_drain_start",
        "project_assignment_scope_start",
        "project_assignment_scope_complete",
        "project_assignment_topology_start",
        "project_assignment_topology_complete",
        "project_assignment_live_lead_start",
        "project_assignment_live_lead_complete",
      ].includes(diagnostic?.event)
    )
      safe = { event: diagnostic.event };
    else if (
      ["inbox_preflight", "inbox_preflight_recheck", "inbox_peer_presence"].includes(
        diagnostic?.event,
      ) &&
      (diagnostic.event === "inbox_peer_presence"
        ? ["pass", "missing"]
        : diagnostic.event === "inbox_preflight_recheck"
          ? ["pass", "held", "stale"]
          : ["pass", "held"]
      ).includes(diagnostic.reason)
    )
      safe = { event: diagnostic.event, reason: diagnostic.reason };
    else if (
      ["inbox_candidates", "inbox_drain_complete"].includes(diagnostic?.event) &&
      Number.isInteger(diagnostic.count) &&
      diagnostic.count >= 0 &&
      diagnostic.count <= 1000 &&
      (diagnostic.event !== "inbox_drain_complete" || typeof diagnostic.sessionStable === "boolean")
    )
      safe = {
        event: diagnostic.event,
        count: diagnostic.count,
        ...(diagnostic.event === "inbox_drain_complete"
          ? { sessionStable: diagnostic.sessionStable }
          : {}),
      };
    else if (
      diagnostic?.event === "inbox_catch" &&
      [
        "cleanup",
        "authorization",
        "send",
        "drain",
        "reconcile",
        "candidate_scan",
        "transaction",
      ].includes(diagnostic.category)
    )
      safe = { event: diagnostic.event, category: diagnostic.category };
    else if (
      diagnostic?.event === "project_assignment_authorization" &&
      ["authorized", "rejected", "error"].includes(diagnostic.outcome) &&
      [
        "matched",
        "target_or_workspace_mismatch",
        "lease_mismatch",
        "workspace_scope_mismatch",
        "assignment_evidence_mismatch",
        "worktree_topology_mismatch",
        "branch_placement_mismatch",
        "live_lead_mismatch",
        "workspace_placement_mismatch",
        "authorization_exception",
      ].includes(diagnostic.reason)
    )
      safe = {
        event: diagnostic.event,
        outcome: diagnostic.outcome,
        reason: diagnostic.reason,
      };
    else if (
      diagnostic?.event === "project_assignment_send" &&
      ["resolved", "rejected"].includes(diagnostic.outcome) &&
      typeof diagnostic.triggerTurn === "boolean"
    )
      safe = {
        event: diagnostic.event,
        outcome: diagnostic.outcome,
        triggerTurn: diagnostic.triggerTurn,
      };
    if (safe) {
      const safeLine = `${MANAGER_DIAGNOSTIC_PREFIX}${JSON.stringify(safe)}`.slice(0, 512);
      if (!seen.has(safeLine)) {
        seen.add(safeLine);
        safeLines.push(safeLine);
        if (safeLines.length > 16) seen.delete(safeLines.shift());
      }
    }
  }
  return safeLines;
}

export async function captureManagerLeadDiagnostics(ctx, paneId, readPane = nestedPaneText) {
  if (!ctx.managerRecoveryDiagnostics) return;
  ctx.managerRecovery.leadDiagnostics = [];
  try {
    ctx.managerRecovery.leadDiagnostics = managerDiagnosticLines(
      await readPane(ctx, paneId, "recent-unwrapped"),
    );
  } catch (error) {
    ctx.managerRecovery.leadDiagnosticsError = String(error?.message ?? error).slice(0, 200);
  }
}

export async function observeCoreManagerActivation({ verifyProvider, readStatus, readScreen }) {
  const errors = [];
  let status;
  let screenText;
  try {
    await verifyProvider();
  } catch {
    return {
      status,
      descriptor: "unknown",
      indicators: null,
      errors: ["provider-verification-failed"],
    };
  }
  try {
    status = await readStatus();
    if (
      status !== undefined &&
      (!status ||
        typeof status !== "object" ||
        typeof status.live !== "boolean" ||
        !status.descriptor ||
        typeof status.descriptor !== "object")
    ) {
      status = undefined;
      errors.push("manager-status-malformed");
    }
  } catch {
    return {
      status,
      descriptor: "unknown",
      indicators: null,
      errors: ["manager-status-unavailable"],
    };
  }
  try {
    const screen = await readScreen();
    if (typeof screen?.text !== "string") errors.push("terminal-read-missing-text");
    else screenText = screen.text;
  } catch {
    errors.push("terminal-read-failed");
  }
  const indicators = screenText === undefined ? null : coreManagerScreenIndicators(screenText);
  return {
    status,
    descriptor: errors.length ? "unknown" : status?.live ? "live" : status ? "not-live" : "absent",
    indicators,
    errors,
  };
}

const SMOKE_DIAGNOSTIC_LIMIT = 8192;
const CORE_OBSERVATION_REASONS = new Set([
  "provider-verification-failed",
  "manager-status-malformed",
  "manager-status-unavailable",
  "terminal-read-missing-text",
  "terminal-read-failed",
]);
const CORE_TRANSITION_REASONS = new Set([
  "socket-path-required",
  "manager-requirement",
  "manager-conflict",
  "repository-unverified",
  "manager-identity-changed",
  "coordination-persist-failed",
]);

export function checkCoreManagerActivation({ errors, status, indicators }) {
  if (errors.length) {
    const error = new Error(
      "Core Manager activation observation unavailable: " + errors.join(", "),
    );
    error.reason = CORE_OBSERVATION_REASONS.has(errors[0]) ? errors[0] : "observation-unknown";
    throw error;
  }
  if (!status && indicators?.transitionError) {
    const { category, name, message } = indicators.transitionError;
    const error = new Error(
      "Core Manager activation surfaced " +
        category +
        (name ? " (" + name + ")" : "") +
        ": " +
        message,
    );
    error.reason = CORE_TRANSITION_REASONS.has(category) ? category : "transition-unknown";
    throw error;
  }
}

const SMOKE_SAFE_CODES = new Set([
  ...CORE_OBSERVATION_REASONS,
  ...CORE_TRANSITION_REASONS,
  "observation-unknown",
  "transition-unknown",
  "request-validation-refused",
  "request-correlation-refused",
  "request-size-refused",
  "pane_not_found",
  "agent-task-mismatch",
  "lead-prompt-mismatch",
  "delegation-refused",
  "agent-result-mismatch",
  "delegation-uncorrelated",
  "fixture-tool-unavailable",
  "fixture-response-invalid",
  "agent-not-completed",
  "fixture-assertion",
  "fixture-syntax-error",
  "fixture-type-error",
  "fixture-handler-error",
  "routing-mismatch",
  "pi-not-found",
  "pi-executable-mismatch",
  "pi-version-mismatch",
  "shell-identity-mismatch",
  "manager-descriptor-missing-live-lease",
  "manager-descriptor-present-lease-missing",
  "observation error",
  "lead-turn-pending",
  "manager-delivery-check",
  "waiting-for-result",
  "useful-evidence",
  "absent",
  "error",
  "success",
  "completed",
  "failed",
  "pending",
  "unknown",
  "none",
]);
const SMOKE_STAGE_LABELS = new Set([
  "active-stop-agent-ready",
  "active-stop-cleanup",
  "active-stop-closure-proof",
  "active-stop-confirmation",
  "active-stop-continuation",
  "active-stop-no-replay-before-continuation",
  "active-stop-pane-removed",
  "active-stop-root-ready",
  "agent-terminal-failure-result",
  "agent-terminal-failure-retired",
  "agent-terminal-failure-root-agent",
  "assignment-absence-reconciliation",
  "candidate-start",
  "chief-manager-activation",
  "chief-manager-delegate-first",
  "chief-tree-branch",
  "chief-tree-branch-load",
  "chief-tree-branch-tree-snapshot",
  "chief-tree-follow-up",
  "chief-tree-selection",
  "chief-tree-selection-move",
  "chief-tree-startup",
  "continuation-execution-settings",
  "continuation-first-cleanup",
  "continuation-first-generation",
  "continuation-first-result",
  "continuation-follow-up",
  "continuation-remove-overrides",
  "continuation-second-generation",
  "herdr-core-admission",
  "herdr-core-delegate",
  "herdr-core-lead-dispatch",
  "herdr-core-lead-exit",
  "herdr-core-lead-quit",
  "herdr-core-preflight",
  "herdr-core-provider",
  "preflight-build",
  "isolation",
  "herdr-core-prompt-dispatch",
  "herdr-core-server",
  "herdr-core-server-exit",
  "herdr-core-server-stop",
  "herdr-core-supervision-cleanup",
  "herdr-core-public-summary",
  "core-recovery-idle",
  "core-recovery-exit",
  "core-recovery-historical-settlement",
  "core-recovery-historical-status",
  "core-recovery-launcher-session",
  "core-recovery-restore",
  "core-recovery-live-start",
  "core-recovery-steer-ack",
  "core-recovery-steer-receiver",
  "core-recovery-live-settlement",
  "herdr-tui-delegation",
  "core-assigned-lead-hierarchy",
  "core-assigned-lead-staff",
  "core-assigned-lead-exit",
  "core-chief-project-result",
  "core-chief-fresh",
  "core-chief-profile",
  "core-chief-profile-startup",
  "core-chief-profile-shutdown",
  "core-manager-activation",
  "core-manager-marker-write",
  "core-manager-readiness-send",
  "core-manager-lead-identity",
  "core-manager-ordinary-lead-admission",
  "core-manager-readonly-preflight",
  "core-manager-ready-turn",
  "core-manager-release",
  "crash-recovery-accepted-generations",
  "crash-recovery-final-result",
  "crash-recovery-initial-owner-ready",
  "crash-recovery-new-generation",
  "crash-recovery-outcome",
  "crash-recovery-owner-reopened",
  "crash-recovery-owner-prompt",
  "crash-recovery-parent-steer-result",
  "crash-recovery-ready",
  "crash-recovery-restored-controller-list",
  "crash-recovery-server-stop",
  "crash-recovery-server-stopped",
  "crash-recovery-server-start",
  "crash-recovery-server-ready",
  "crash-recovery-server-status",
  "crash-recovery-owner-tab-create",
  "crash-recovery-owner-pane-launch",
  "crash-recovery-stop-receipt-persisted",
  "deep-chain-delegation",
  "descendant-cleanup",
  "executor-loss-verification",
  "fresh-delegation",
  "fresh-session-identity",
  "graceful-close",
  "graceful-close-validation",
  "graceful-resume",
  "graceful-resume-placement",
  "graceful-resume-validation",
  "initial-assignment-validation",
  "initial-topology-validation",
  "lead-context-seed",
  "lead-ready-handshake",
  "manager-away-before-project-message",
  "manager-bootstrap-active",
  "manager-bootstrap-command",
  "manager-bootstrap-confirmation-visible",
  "manager-bootstrap-correlated-child",
  "manager-bootstrap-first-delegation",
  "manager-bootstrap-fresh-herdr-topology",
  "manager-bootstrap-fresh-session",
  "manager-bootstrap-herdr-identity",
  "manager-handoff-assignment",
  "manager-handoff-consumed",
  "manager-handoff-delivered",
  "manager-handoff-manager-absent",
  "manager-handoff-reentered",
  "manager-handoff-retained",
  "manager-handoff-root-agent",
  "manager-handoff-native-delivered",
  "manager-handoff-native-setup",
  "manager-handoff-native-shell-discovery",
  "manager-leave-command-submission",
  "manager-leave-output-wait",
  "manager-merge-assignment",
  "manager-merge-complete",
  "manager-merge-lead-source",
  "manager-merge-ordinary-lead-setup",
  "manager-merge-ordinary-lead-pane",
  "manager-merge-ordinary-lead-launch",
  "manager-merge-ordinary-lead-active",
  "manager-merge-root-agent",
  "manager-mode-active-wait",
  "manager-mode-command",
  "manager-removal-approval-pending",
  "manager-removal-approval-request",
  "manager-removal-approval-safety-refusal",
  "manager-removal-approval-ui",
  "manager-removal-assignment-retired",
  "manager-removal-cancel",
  "manager-removal-cancelled",
  "manager-removal-clean-confirmation-dialog",
  "manager-removal-clean-pending-approval",
  "manager-removal-clean-pending-request",
  "manager-removal-clean-pending-result",
  "manager-removal-confirmation-dialog",
  "manager-removal-guarded-executor",
  "manager-removal-pending-request",
  "manager-removal-pending-result",
  "manager-removal-preauthorization",
  "manager-removal-preauthorization-required",
  "manager-removal-reload",
  "manager-removal-reload-restored-session",
  "manager-turnover-leave",
  "manager-turnover-reenter",
  "missing-worktree",
  "nested-herdr-ready",
  "post-leave-validation",
  "project-message-delivery",
  "resume-manager-turnover-leave",
  "resume-manager-turnover-reenter",
  "retired-assignment-resume-rejected",
  "supervisor-agent-chief-tool-snapshot",
  "supervisor-agent-lead-before-snapshot",
  "supervisor-agent-lead-tool-snapshot",
  "supervisor-agent-result-delivery",
  "supervisor-agent-startup",
  "terminal-failure-assignment",
  "terminal-failure-delegation",
  "terminal-failure-manager-start",
  "terminal-failure-report",
  "terminal-failure-root-session",
  "terminal-failure-settlement-and-report",
  ...scenarioNames,
]);
const SMOKE_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
]);
const SMOKE_SAFE_ERROR_CODES = new Set(["SMOKE_STALLED", "SMOKE_TIMEOUT", "pane_not_found"]);

function smokeDiagnosticValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "<omitted>";
  const safe = {};
  if (Object.hasOwn(value, "pane")) safe.pane = "<redacted>";
  for (const field of ["reason", "phase", "resultState", "status"]) {
    if (Object.hasOwn(value, field) && SMOKE_SAFE_CODES.has(value[field]))
      safe[field] = value[field];
  }
  return safe;
}

function smokeErrorLabel(value, fallback) {
  return SMOKE_STAGE_LABELS.has(value) ? value : fallback;
}

function smokeErrorCause(error, depth = 0) {
  if (!error || depth > 3) return "";
  const reason = SMOKE_SAFE_CODES.has(error.reason) ? ` [${error.reason}]` : "";
  const name = SMOKE_ERROR_NAMES.has(error.name) ? error.name : "Error";
  const current = `${name}${reason}`;
  const cause = smokeErrorCause(error.cause, depth + 1);
  return cause ? `${current}; caused by ${cause}` : current;
}

export function formatSmokeFailure(error, stage) {
  const cause = smokeErrorCause(error) || "Error: <unavailable>";
  const smoke = error?.smoke ?? {};
  const safeStage = smokeErrorLabel(smoke.stage, smokeErrorLabel(stage, "not recorded"));
  const handlerStage = isHerdrCoreHandlerStage(error?.handlerStage)
    ? `\nhandler stage: ${error.handlerStage}`
    : "";
  if (handlerStage) {
    const reason = SMOKE_SAFE_CODES.has(error.reason) ? error.reason : "unclassified";
    let detail = "";
    if (reason === "fixture-tool-unavailable") {
      const catalog = ["absent", "null", "empty", "wrong"].includes(error.catalog)
        ? error.catalog
        : "unknown";
      const evidence = error.coreEvidence;
      const presence = (value) => (["present", "absent"].includes(value) ? value : "unknown");
      detail =
        "\nrequest catalog: " +
        catalog +
        "\nPi delegate_agent declaration: " +
        presence(evidence?.declaration);
      if (evidence) {
        const checkpoint = ["flexible", "orchestrate", "absent"].includes(evidence.checkpoint)
          ? evidence.checkpoint
          : "unknown";
        const categories = [
          "definition-git",
          "definition-missing",
          "definition-other",
          "role",
          "state",
        ];
        const errors = (codes) =>
          Array.isArray(codes) && codes.every((code) => categories.includes(code))
            ? categories.filter((code) => codes.includes(code)).join(",") || "none"
            : "unknown";
        detail +=
          "\nLead checkpoint: " +
          checkpoint +
          "\nprofile section: " +
          presence(evidence.profile) +
          "\nroster section: " +
          presence(evidence.roster) +
          "\nerrors before user entry: " +
          errors(evidence.beforeUser) +
          "\n  of which before checkpoint: " +
          errors(evidence.beforeCheckpoint) +
          "\nerrors after user entry: " +
          errors(evidence.afterUser);
      }
    }
    return `stage: ${safeStage}${handlerStage}\nreason: ${reason}${detail}`.slice(
      0,
      SMOKE_DIAGNOSTIC_LIMIT,
    );
  }
  if (error?.code === "SMOKE_STALLED" || error?.code === "SMOKE_TIMEOUT") {
    const reason = SMOKE_SAFE_CODES.has(error.reason) ? `\nreason: ${error.reason}` : "";
    const common = `${cause}\nstage: ${safeStage}${handlerStage}\nkind: ${error.code === "SMOKE_STALLED" ? "STALLED" : "TIMEOUT"}${reason}\nelapsed: ${Number.isFinite(smoke.elapsedMs) ? Math.max(0, smoke.elapsedMs) : "unknown"}ms\ninactive: ${Number.isFinite(smoke.inactiveMs) ? Math.max(0, smoke.inactiveMs) : "unknown"}ms`;
    if (smoke.stage === "manager-bootstrap-correlated-child")
      return `${common}\nmanager bootstrap delegation: ${JSON.stringify(managerBootstrapDelegationProjection(smoke.lastProgress))}`.slice(
        0,
        SMOKE_DIAGNOSTIC_LIMIT,
      );
    return `${common}\nlast progress: ${JSON.stringify(smokeDiagnosticValue(smoke.lastProgress ?? null))}\nlast evidence: ${JSON.stringify(smokeDiagnosticValue(smoke.lastEvidence ?? null))}\nlast observation error: ${smoke.lastObservationError == null ? "none" : "<redacted>"}`.slice(
      0,
      SMOKE_DIAGNOSTIC_LIMIT,
    );
  }
  const stack =
    typeof error?.stack === "string"
      ? error.stack
          .split("\n")
          .slice(1, 13)
          .map((line) => {
            const match = line.match(/\bat ([A-Za-z_$][\w.$-]{0,79})/u);
            return match ? `at ${match[1]}` : "at <omitted>";
          })
          .join("\n")
      : "";
  const diagnostic = `stage: ${safeStage}${handlerStage}\nerror: ${cause}${error?.reason ? `\nreason: ${SMOKE_SAFE_CODES.has(error.reason) ? error.reason : "unclassified"}` : ""}${stack ? "\n" + stack : ""}`;
  return diagnostic.slice(0, SMOKE_DIAGNOSTIC_LIMIT);
}

export function managerBootstrapDelegationProjection(progress = {}) {
  return {
    delegateCalls:
      Number.isSafeInteger(progress.delegateCalls) && progress.delegateCalls >= 0
        ? Math.min(progress.delegateCalls, 100)
        : 0,
    expectedBranchDelegateCalls:
      Number.isSafeInteger(progress.expectedBranchDelegateCalls) &&
      progress.expectedBranchDelegateCalls >= 0
        ? Math.min(progress.expectedBranchDelegateCalls, 100)
        : 0,
    resultState: ["absent", "error", "success"].includes(progress.resultState)
      ? progress.resultState
      : "absent",
    correlatedChild: progress.correlatedChild === true,
    childSessionSaved: progress.childSessionSaved === true,
    linkedWorktreeObserved: progress.linkedWorktreeObserved === true,
  };
}

export function managerBootstrapDelegationState(contents, branch) {
  const entries = sessionEntries(contents);
  const delegateCalls = entries.flatMap((entry) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content.filter(
          (part) => part?.type === "toolCall" && part.name === "delegate_work",
        )
      : [],
  );
  const expectedCalls = delegateCalls.filter((call) => call.arguments?.branch === branch);
  const matchingResults = staffDelegateResults(contents).filter(
    (result) => result.branch === branch,
  );
  return {
    delegateCalls: delegateCalls.length,
    expectedBranchDelegateCalls: expectedCalls.length,
    resultState: matchingResults.length ? "success" : "absent",
  };
}

function markStage(ctx, stage) {
  ctx.stage = stage;
}

function stripTuiAnsiAndControls(text) {
  const characters = Array.from(text);
  let result = "";
  for (let index = 0; index < characters.length; index++) {
    const code = characters[index].codePointAt(0);
    if (code === 0x1b) {
      const next = characters[index + 1];
      if (next === "[") {
        index += 2;
        while (index < characters.length) {
          const current = characters[index].codePointAt(0);
          if (current >= 0x40 && current <= 0x7e) break;
          index++;
        }
      } else if (next === "]") {
        index += 2;
        while (index < characters.length) {
          if (characters[index].codePointAt(0) === 0x07) break;
          if (characters[index] === "\u001b" && characters[index + 1] === "\\") {
            index++;
            break;
          }
          index++;
        }
      }
      continue;
    }
    if ((code < 0x20 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) continue;
    result += characters[index];
  }
  return result;
}

export function parseCoreManagerErrorLine(text) {
  const line = stripTuiAnsiAndControls(String(text))
    .split(/[\r\n]/u)
    .find((candidate) => /(?:Error:|failed|Manager unavailable:)/iu.test(candidate));
  if (!line) return undefined;
  return line
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu, "<uuid>")
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{20,}\b/gu, "<token>")
    .replace(/~[\\/][^\r\n]*/gu, "<home-relative-path>")
    .replace(/\/(?:[^/\r\n]+\/)+[^\r\n]*/gu, "<absolute-path>")
    .replace(/\b[A-Za-z]:\\[^\r\n]*/gu, "<absolute-path>")
    .replaceAll(homedir(), "<user-home>")
    .slice(0, 240);
}

export function coreManagerScreenIndicators(text) {
  const screen = String(text);
  const surfacedLine = parseCoreManagerErrorLine(screen);
  const surfacedError = screen.match(
    /Error:\s*([A-Za-z_$][\w.$]*(?:Error|Exception))\s*:\s*([^\r\n]*)/u,
  );
  const redactErrorMessage = (value) =>
    value
      .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu, "<uuid>")
      .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{24,}\b/gu, "<token>")
      .replace(/~[\\/][^\r\n]*/gu, "<home-relative-path>")
      .replace(/\/(?:[^/\r\n]+\/)+[^\r\n]*/gu, "<absolute-path>")
      .replace(/\b[A-Za-z]:\\[^\r\n]*/gu, "<absolute-path>")
      .replaceAll(homedir(), "<user-home>")
      .slice(0, 240);
  const knownErrors = [
    ["HERDR_SOCKET_PATH is required", "socket-path-required", "HERDR_SOCKET_PATH is required"],
    [
      "/manager requires",
      "manager-requirement",
      "/manager requires a valid Lead session and repository",
    ],
    [
      "This project already has an active Manager",
      "manager-conflict",
      "This project already has an active Manager",
    ],
    [
      "Manager repository could not be verified",
      "repository-unverified",
      "Manager repository could not be verified",
    ],
    [
      "Manager identity changed during activation",
      "manager-identity-changed",
      "Manager identity changed during activation",
    ],
    [
      "Manager coordination state could not be persisted",
      "coordination-persist-failed",
      "Manager coordination state could not be persisted",
    ],
  ];
  const knownError = knownErrors.find(([needle]) => screen.includes(needle));
  const hasError = screen.includes("Error:") || screen.includes("failed");
  return {
    transitionError: knownError
      ? {
          category: knownError[1],
          name: surfacedError?.[1] ?? null,
          message: surfacedError ? redactErrorMessage(surfacedError[2]) : knownError[2],
          ...(surfacedLine ? { surfacedLine } : {}),
        }
      : hasError
        ? {
            category: "unclassified",
            name: surfacedError?.[1] ?? null,
            message: surfacedError
              ? redactErrorMessage(surfacedError[2])
              : "Unclassified role transition error",
            ...(surfacedLine ? { surfacedLine } : {}),
          }
        : null,
    commandFeedback: [
      ...(screen.includes("Manager mode active.") ? ["manager-activated"] : []),
      ...(screen.includes("Manager mode is already active.") ? ["manager-already-active"] : []),
      ...(screen.includes("Manager unavailable:") ? ["manager-unavailable"] : []),
      ...(screen.includes("This project already has an active Manager")
        ? ["manager-conflict"]
        : []),
    ],
    transition: [
      ...(screen.includes("HERDR_SOCKET_PATH is required") ? ["socket-path-required"] : []),
      ...(screen.includes("/manager requires") ? ["manager-requirement-error"] : []),
      ...(screen.includes("Manager mode is not active") ? ["manager-not-active"] : []),
      ...(hasError ? ["transition-error"] : []),
    ],
    managerActive:
      screen.includes("Manager mode active.") || screen.includes("Manager mode is already active."),
  };
}

function smokeWaitError(
  code,
  stage,
  startedAt,
  lastProgressAt,
  lastProgress,
  lastEvidence,
  lastObservationError,
) {
  const now = Date.now();
  const error = new Error(
    code === "SMOKE_STALLED"
      ? `${stage}: no meaningful progress`
      : `${stage}: hard deadline exceeded`,
  );
  error.code = code;
  error.smoke = {
    stage,
    elapsedMs: now - startedAt,
    inactiveMs: now - lastProgressAt,
    lastProgress,
    lastEvidence,
    lastObservationError,
  };
  return error;
}

function observationFailure(message) {
  const error = new Error(message);
  error.code = "SMOKE_OBSERVATION";
  return error;
}

export async function waitForEvidence(
  ctx,
  stage,
  inspect,
  { timeoutMs, stallMs, pollMs = POLL_MS },
) {
  markStage(ctx, stage);
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastProgress;
  let lastProgressKey;
  let lastEvidence;
  let lastObservationError;
  while (true) {
    const now = Date.now();
    if (now - startedAt >= timeoutMs)
      throw smokeWaitError(
        "SMOKE_TIMEOUT",
        stage,
        startedAt,
        lastProgressAt,
        lastProgress,
        lastEvidence,
        lastObservationError,
      );
    let observed;
    try {
      observed = await inspect();
    } catch (error) {
      if (error?.code !== "SMOKE_OBSERVATION") throw error;
      observed = { done: false, observationError: error.message };
    }
    lastObservationError = observed.observationError;
    if (Object.hasOwn(observed, "evidence")) lastEvidence = observed.evidence;
    if (Object.hasOwn(observed, "progress")) {
      const key = JSON.stringify(observed.progress);
      if (key !== lastProgressKey) {
        lastProgressKey = key;
        lastProgress = observed.progress;
        lastProgressAt = Date.now();
      }
    }
    if (Date.now() - startedAt >= timeoutMs)
      throw smokeWaitError(
        "SMOKE_TIMEOUT",
        stage,
        startedAt,
        lastProgressAt,
        lastProgress,
        lastEvidence,
        lastObservationError,
      );
    if (observed.done) return observed.value;
    const after = Date.now();
    if (after - lastProgressAt >= stallMs)
      throw smokeWaitError(
        "SMOKE_STALLED",
        stage,
        startedAt,
        lastProgressAt,
        lastProgress,
        lastEvidence,
        lastObservationError,
      );
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (after - startedAt))));
  }
}

export async function resolveSmokeModel(override, execute = run) {
  if (override !== undefined) {
    const model = override.trim();
    if (!model) throw new Error("smoke --model must not be empty");
    return model;
  }
  return resolveConfiguredSmokeModel(repoRoot, execute);
}

export function selectSmokeModel(args, execute = run) {
  if (args.simulated && args.scenario === "continuation")
    return Promise.resolve("smoke-faux/continuation:medium");
  return args.simulated
    ? Promise.resolve(`smoke-faux/${args.scenario}`)
    : resolveSmokeModel(args.model, execute);
}

export function isolatedEnv(base, paths) {
  const env = { ...base };
  for (const key of HERDR_ROUTING_KEYS) delete env[key];
  Object.assign(env, {
    HERDR_CONFIG_PATH: paths.herdrConfig,
    XDG_CONFIG_HOME: paths.xdgConfig,
    XDG_STATE_HOME: paths.xdgState,
    PI_CODING_AGENT_DIR: paths.piAgent,
    PI_CODING_AGENT_SESSION_DIR: paths.piSessions,
  });
  return env;
}

export function nestedControlEnv(base, paths, sessionName) {
  return { ...isolatedEnv(base, paths), HERDR_SESSION: sessionName };
}

export function parentControlEnv(base, paths, sessionName) {
  const env = isolatedEnv(base, paths);
  delete env.HERDR_STARTUP_CWD;
  delete env.HERDR_MACOS_SERVER_CONTEXT;
  for (const key of MANAGED_AGENT_IDENTITY_KEYS) delete env[key];
  return { ...env, HERDR_SESSION: sessionName };
}

export function rootCandidateCommand(args) {
  return shellCommand([
    "env",
    ...MANAGED_AGENT_IDENTITY_KEYS.flatMap((key) => ["-u", key]),
    ...args,
  ]);
}

export function nestedHerdrApiSocketPath(paths, sessionName) {
  const directory = join(paths.xdgConfig, "herdr", "sessions", sessionName);
  for (const name of ["herdr.sock", "herdr-client.sock"]) {
    const bytesIncludingTerminator = Buffer.byteLength(join(directory, name)) + 1;
    assert.ok(
      bytesIncludingTerminator <= MAX_SOCKET_PATH_BYTES,
      `nested Herdr ${name} path is too long (${bytesIncludingTerminator} bytes; maximum ${MAX_SOCKET_PATH_BYTES})`,
    );
  }
  return join(directory, "herdr.sock");
}

export function candidateArgs(config) {
  assert.ok(
    typeof config.candidateExtension === "string" && isAbsolute(config.candidateExtension),
    "candidate extension path must be absolute",
  );
  assert.ok(
    typeof config.herdrStateExtension === "string" && isAbsolute(config.herdrStateExtension),
    "Herdr state extension path must be absolute",
  );
  const args = [
    "--approve",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--extension",
    config.candidateExtension,
    "--extension",
    config.herdrStateExtension,
    ...(config.simulatedProviderExtension
      ? ["--extension", config.simulatedProviderExtension]
      : []),
    ...(config.chiefTreeProbeExtension ? ["--extension", config.chiefTreeProbeExtension] : []),
    "--model",
    config.model,
  ];
  if (config.chiefTreeProbeExtension)
    assert.ok(isAbsolute(config.chiefTreeProbeExtension), "Chief tree probe path must be absolute");
  return args;
}

export function chiefTreeProbeSource(resultPath) {
  assert.ok(
    typeof resultPath === "string" && isAbsolute(resultPath),
    "Chief tree result path must be absolute",
  );
  return `import { appendFileSync } from "node:fs";
const resultPath = ${JSON.stringify(resultPath)};
export default function (pi) {
  function record(label) {
    appendFileSync(resultPath, JSON.stringify({ label, tools: [...pi.getActiveTools()].sort() }) + "\\n");
  }
  pi.registerCommand("smoke-tools", {
    description: "Record active tools for isolated smoke",
    handler: async (args) => {
      if (["lead", "chief", "lead-after"].includes(args)) record(args);
    },
  });
  pi.on("session_tree", () => record("tree"));
}`;
}

export function parseToolSnapshots(contents) {
  assert.ok(
    typeof contents === "string" && Buffer.byteLength(contents) <= MAX_CHIEF_TREE_RESULT_BYTES,
  );
  const snapshots = new Map();
  for (const line of contents.trim().split("\n")) {
    const { label, tools } = JSON.parse(line);
    assert.ok(["lead", "chief", "tree", "lead-after"].includes(label));
    assert.ok(Array.isArray(tools));
    assert.ok(tools.every((tool) => typeof tool === "string"));
    const normalized = [...tools].sort();
    const previous = snapshots.get(label);
    if (previous) assert.deepEqual(normalized, previous, `conflicting ${label} tool snapshots`);
    else snapshots.set(label, normalized);
  }
  return snapshots;
}

export function distinctPaneCount(processes) {
  return new Set(processes.map(({ paneId }) => paneId)).size;
}

export function chiefTreeBranchPlan(
  contents,
  startupPrompt,
  startupMarker,
  chiefPrompt,
  chiefMarker,
) {
  const entries = sessionEntries(contents);
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const isAncestor = (ancestorId, descendantId) => {
    const visited = new Set();
    let parentId = byId.get(descendantId)?.parentId;
    while (parentId && !visited.has(parentId)) {
      if (parentId === ancestorId) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId;
    }
    return false;
  };
  const userFor = (prompt) =>
    entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "user" &&
        messageText(entry.message.content) === prompt,
    );
  const answerFor = (user, marker) =>
    entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "assistant" &&
        isAncestor(user?.id, entry.id) &&
        entry.message.stopReason === "stop" &&
        messageText(entry.message.content)
          .split(/\r?\n/)
          .some((line) => line.trim() === marker),
    );
  const startupUser = userFor(startupPrompt);
  const startupAnswer = answerFor(startupUser, startupMarker);
  const chiefUser = userFor(chiefPrompt);
  const chiefAnswer = answerFor(chiefUser, chiefMarker);
  if (
    !startupUser ||
    !startupAnswer ||
    !chiefUser ||
    !chiefAnswer ||
    !isAncestor(startupAnswer.id, chiefUser.id) ||
    !isAncestor(chiefUser.id, chiefAnswer.id)
  )
    return {
      error:
        "saved transcript does not contain one completed Chief turn descended from the startup Lead branch",
    };
  const userPrompts = entries.filter(
    (entry) => entry.type === "message" && entry.message?.role === "user",
  );
  if (
    userPrompts.length !== 2 ||
    userPrompts[0]?.id !== startupUser.id ||
    userPrompts[1]?.id !== chiefUser.id
  )
    return { error: "saved transcript contains an unexpected user prompt" };
  const completedTurns = entries.filter(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      entry.message.stopReason === "stop",
  );
  if (
    completedTurns.length !== 2 ||
    completedTurns[0]?.id !== startupAnswer.id ||
    completedTurns[1]?.id !== chiefAnswer.id
  )
    return {
      error: "saved transcript contains an unexpected completed model turn",
    };
  return { targetId: startupAnswer.id };
}

export function chiefTreeFooter(output) {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI begins with ESC.
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const matches = [...text.matchAll(/^[ \t]*\((\d+)\/(\d+)\)(?:[ \t]|$)/gm)];
  if (!matches.length) return null;
  const [, selected, total] = matches.at(-1);
  const position = Number(selected);
  const count = Number(total);
  return position > 0 && count > 0 && position <= count
    ? { selected: position, total: count }
    : null;
}

export function chiefTreeSelectedRow(output, marker) {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI begins with ESC.
  output = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const expected = `assistant: ${marker}`;
  const rows = output.split(/\r?\n/).filter((line) => line.includes(expected));
  return rows.length === 1 && /^[ \t│├└─⊟⊞]*›\s/.test(rows[0]);
}

export function countChiefTreeEvents(contents, baseline = 0) {
  return (
    contents
      .split("\n")
      .filter(Boolean)
      .filter((line) => JSON.parse(line).label === "tree").length - baseline
  );
}

export function chiefTreeBranchTransition(text, snapshots, treeEventsBefore, treeEvents) {
  if (text.includes("Summarize branch?"))
    return {
      done: true,
      value: { state: "summary-dialog", treeEventsBefore, treeEvents },
      progress: { state: "summary-dialog" },
    };
  const treeLoaded = (snapshots?.has("tree") ?? false) && treeEvents > 0;
  return {
    done: treeLoaded,
    value: treeLoaded ? { state: "tree-loaded", treeEvents } : undefined,
    progress: { treeEvents, treeSnapshot: treeLoaded },
  };
}

export function staffDelegateResults(contents) {
  return sessionEntries(contents).flatMap((entry) => {
    const message = entry.message;
    if (
      entry.type !== "message" ||
      message?.role !== "toolResult" ||
      message.toolName !== "delegate_work" ||
      message.isError
    )
      return [];
    try {
      const value = JSON.parse(messageText(message.content));
      return value?.ok === true && value.action === "delegate" ? [value] : [];
    } catch {
      return [];
    }
  });
}

export function assertNoFailedProjectDelegation(contents, branch) {
  const entries = sessionEntries(contents);
  const callIds = new Set(
    entries.flatMap((entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      Array.isArray(entry.message.content)
        ? entry.message.content
            .filter(
              (call) =>
                call?.type === "toolCall" &&
                call.name === "delegate_work" &&
                call.arguments?.branch === branch &&
                typeof call.id === "string",
            )
            .map((call) => call.id)
        : [],
    ),
  );
  const failed = entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "delegate_work" &&
      callIds.has(entry.message.toolCallId) &&
      (entry.message.isError === true || entry.message.details?.ok === false),
  );
  if (!failed) return;

  const category =
    messageText(failed.message.content).trim() === "Project assignment lock is in progress"
      ? "assignment_lock_occupied"
      : "tool_error";
  const error = new Error(`delegate_work failed (${category})`);
  error.code = "SMOKE_DELEGATION_FAILED";
  throw error;
}

export function assertNoFailedManagerHandoff(progress) {
  if (progress.supervisorResultState !== "error") return;

  const error = new Error("message_manager failed");
  error.code = "SMOKE_SUPERVISOR_FAILED";
  error.smoke = {
    stage: "manager-handoff-assignment",
    lastProgress: progress,
  };
  throw error;
}

export function managerAssignmentDiagnostics({
  worktree,
  result,
  identity,
  lead,
  supervisorCall,
  supervisorSuccess,
  supervisorResult,
  readiness,
  supervisorCallObserved,
  supervisorResultState,
  supervisorErrorCategory,
  supervisorHandlerBranchStatus,
  supervisorPersistedErrorCategoryPresent,
  supervisorPersistedErrorCategory,
  supervisorUnstructuredErrorClass,
  readinessDeliveryObserved,
  candidateProcessCount,
  provenanceMatch,
  errorCategory,
  worktreeIdentityState,
  fauxSupervisorToolAvailability,
}) {
  return {
    expectedBranchWorktree: worktree ?? "not_observed",
    successfulCorrelatedDelegateProjectResult: result ?? "not_observed",
    assignmentIdentitySessionWorkspaceBranchMatch: identity ?? "not_observed",
    matchedLead: lead ?? "not_observed",
    messageSupervisorCall: supervisorCall ?? "not_observed",
    messageSupervisorSuccess: supervisorSuccess ?? "not_observed",
    messageSupervisorResult: supervisorResult ?? "not_called",
    exactManagerReadinessDelivery: readiness ?? "not_observed",
    fauxSupervisorToolAvailability:
      fauxSupervisorToolAvailability === "not_offered" ? "not_offered" : "not_observed",
    supervisorCallObserved: supervisorCallObserved ?? false,
    supervisorResultState: supervisorResultState ?? "not_observed",
    supervisorErrorCategory: supervisorErrorCategory ?? "none",
    ...(["abort_error", "lock_occupied", "dispatch_error", "unstructured_error_unknown"].includes(
      supervisorUnstructuredErrorClass,
    )
      ? { supervisorUnstructuredErrorClass }
      : {}),
    supervisorHandlerBranchStatus:
      supervisorHandlerBranchStatus === "operation_error_returned"
        ? supervisorHandlerBranchStatus
        : "not_observed",
    supervisorPersistedErrorCategoryPresent:
      typeof supervisorPersistedErrorCategoryPresent === "boolean"
        ? supervisorPersistedErrorCategoryPresent
        : false,
    supervisorPersistedErrorCategory: STRUCTURED_TOOL_ERROR_CATEGORIES.has(
      supervisorPersistedErrorCategory,
    )
      ? supervisorPersistedErrorCategory
      : "not_observed",
    readinessDeliveryObserved: readinessDeliveryObserved ?? false,
    candidateProcessCount: candidateProcessCount ?? "not_observed",
    candidateProcessProvenanceMatch: provenanceMatch ?? "not_evaluated",
    errorCategory: errorCategory ?? "none",
    worktreeIdentityState: worktreeIdentityState ?? "not_observed",
  };
}

export function managerHandoffSupervisorToolAvailability(contents) {
  if (typeof contents !== "string") return "not_observed";
  for (const line of contents.split(/\r?\n/)) {
    try {
      const attempt = JSON.parse(line);
      if (
        attempt?.model === "manager-handoff-lead" &&
        attempt.supervisorToolAvailability === "not_offered"
      )
        return "not_offered";
    } catch {
      // Ignore malformed and unrelated attempt records.
    }
  }
  return "not_observed";
}

const STRUCTURED_TOOL_ERROR_CATEGORIES = new Set([
  "not_running_inside_herdr",
  "agent_label_exists",
  "pane_not_ready",
  "target_not_found",
  "target_ambiguous",
  "rollback_failure",
  "agent_busy",
  "invalid_request",
  "incompatible_build",
  "internal_failure",
]);
const AGENT_ACTION_DIAGNOSTIC_OUTCOMES = new Set([
  "assignment_definition_missing",
  "assignment_task_missing",
  "continuation_session_missing",
  "root_delegation_unavailable",
  "root_session_changed",
  "root_authority_changed",
  "agent_depth_unverifiable",
  "agent_depth_mismatch",
  "agent_depth_limit_exceeded",
  "continuation_unavailable",
  "definition_unavailable",
  "definition_not_allowed",
  "definition_disabled",
  "definition_references_unavailable",
  "active_session_conflict",
  "invalid_agent_label",
]);

export function supervisorAgentCompletionMatches(message, requestId, childSessionId) {
  const details = message?.details;
  const text = messageText(message?.content);
  const semanticHeader =
    "Agent result · agent=smoke-supervisor-agent · definition=smoke-agent · status=completed";
  const exactHeader = `Agent result · agent=smoke-supervisor-agent · definition=smoke-agent · session=${childSessionId} · status=completed`;
  return (
    message?.customType === "pi-herdsman-agent-result" &&
    details?.requestId === requestId &&
    details?.piSessionId === childSessionId &&
    details?.agentLabel === "smoke-supervisor-agent" &&
    details?.agentDefinition === "smoke-agent" &&
    details?.status === "completed" &&
    (text.startsWith(semanticHeader) || text.startsWith(exactHeader)) &&
    text.includes("SMOKE_SUPERVISOR_AGENT_COMPLETED")
  );
}

export function supervisorMessageDiagnostics(path, expectedSessionId, text) {
  let session;
  try {
    session = SessionManager.open(path);
  } catch {
    return emptySupervisorMessageDiagnostics(false);
  }
  if (session.getHeader()?.id !== expectedSessionId)
    return emptySupervisorMessageDiagnostics(false);

  const entries = session.getBranch();
  const calls = entries.flatMap((entry, index) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content
          .filter(
            (block) =>
              block?.type === "toolCall" &&
              block.name === "message_manager" &&
              block.arguments?.message === text &&
              typeof block.id === "string",
          )
          .map((call) => ({ call, index }))
      : [],
  );
  const candidate = calls.length === 1 ? calls[0] : undefined;
  const matchingCallIdCount = candidate
    ? entries.reduce(
        (count, entry) =>
          count +
          (entry.type === "message" && entry.message?.role === "assistant"
            ? (Array.isArray(entry.message.content) ? entry.message.content : []).filter(
                (block) => block?.type === "toolCall" && block.id === candidate.call.id,
              ).length
            : 0),
        0,
      )
    : 0;
  const match = matchingCallIdCount === 1 ? candidate : undefined;
  const call = match?.call;
  const correlatedResults = call
    ? entries.flatMap((entry, index) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolCallId === call.id
          ? [{ message: entry.message, index }]
          : [],
      )
    : [];
  const matchingResult =
    correlatedResults.length === 1 &&
    correlatedResults[0].message.toolName === "message_manager" &&
    correlatedResults[0].index > match.index
      ? correlatedResults[0].message
      : undefined;
  const result = matchingResult;
  const success = result && !result.isError && result.details?.ok !== false;
  const failed =
    result && (result.isError === true || result.details?.ok === false) ? result : undefined;
  const category = failed?.details?.error?.category;
  const errorDetails = failed?.details?.error;
  const handlerBranchStatus = errorDetails?.branchStatus;
  const categoryPresent =
    errorDetails !== null &&
    typeof errorDetails === "object" &&
    Object.hasOwn(errorDetails, "category");
  const resultText =
    typeof result?.content === "string"
      ? result.content
      : Array.isArray(result?.content)
        ? result.content
            .filter((block) => block?.type === "text")
            .map((block) => block.text)
            .filter((value) => typeof value === "string")
            .join("\n")
        : "";
  const unstructuredErrorClass =
    failed?.isError === true && !STRUCTURED_TOOL_ERROR_CATEGORIES.has(category) && resultText
      ? /\bAbortError\b/u.test(resultText)
        ? "abort_error"
        : /\bProcessLockOccupiedError\b/u.test(resultText)
          ? "lock_occupied"
          : /\btool\s+["']?message_manager["']?\s+(?:was\s+)?not found\b|\bmessage_manager\b.{0,40}\b(?:not found|unavailable)\b/iu.test(
                resultText,
              )
            ? "dispatch_error"
            : "unstructured_error_unknown"
      : "not_applicable";
  return {
    supervisorSessionHeaderMatches: true,
    supervisorCallObserved: !!call,
    supervisorResultState: !call
      ? "missing"
      : success
        ? "success"
        : failed
          ? "error"
          : correlatedResults.length === 0
            ? "pending"
            : "not_observed",
    supervisorErrorCategory:
      failed && !success
        ? STRUCTURED_TOOL_ERROR_CATEGORIES.has(category)
          ? category
          : "tool_error"
        : "none",
    supervisorHandlerBranchStatus:
      handlerBranchStatus === "operation_error_returned" ? handlerBranchStatus : "not_observed",
    supervisorPersistedErrorCategoryPresent: categoryPresent,
    supervisorPersistedErrorCategory:
      categoryPresent && STRUCTURED_TOOL_ERROR_CATEGORIES.has(category) ? category : "not_observed",
    ...(unstructuredErrorClass !== "not_applicable"
      ? { supervisorUnstructuredErrorClass: unstructuredErrorClass }
      : {}),
  };
}

function emptySupervisorMessageDiagnostics(headerMatches) {
  return {
    supervisorSessionHeaderMatches: headerMatches,
    supervisorCallObserved: false,
    supervisorResultState: headerMatches ? "missing" : "not_observed",
    supervisorErrorCategory: "none",
    supervisorHandlerBranchStatus: "not_observed",
    supervisorPersistedErrorCategoryPresent: false,
    supervisorPersistedErrorCategory: "not_observed",
  };
}

export function managerAssignmentIdentity(row, worktree, branch) {
  if (!row) return "not_observed";
  return String(
    row.branch === branch &&
      !!row.session &&
      !!row.workspace_id &&
      worktree?.open_workspace_id === row.workspace_id,
  );
}

export function managerAssignmentBranchMismatch(row, branch) {
  return !!row && row.branch !== branch;
}

export function staffActionResults(contents, toolName, action, prompt) {
  const entries = sessionEntries(contents);
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const promptEntry =
    prompt === undefined
      ? null
      : entries.find(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "user" &&
            messageText(entry.message.content) === prompt,
        );
  const descendsFromPrompt = (entry) => {
    if (prompt === undefined) return true;
    if (!promptEntry) return false;
    const visited = new Set();
    let parentId = entry.parentId;
    while (parentId && !visited.has(parentId)) {
      if (parentId === promptEntry.id) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId;
    }
    return false;
  };
  return entries.flatMap((entry) => {
    const message = entry.message;
    if (
      entry.type !== "message" ||
      message?.role !== "toolResult" ||
      message.toolName !== toolName ||
      message.isError ||
      !descendsFromPrompt(entry)
    )
      return [];
    const value = message.details;
    return value?.ok === true && value.action === action ? [value] : [];
  });
}

export function projectMessageEntries(contents, branch, sessionId) {
  return sessionEntries(contents).filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-project_message" &&
      entry.details?.branch === branch &&
      entry.details?.fromSessionId === sessionId,
  );
}

export function retirementNoticeEntries(contents, repoKey, branch, assignmentId) {
  return sessionEntries(contents).filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-project_retired" &&
      entry.details?.repoKey === repoKey &&
      entry.details?.branch === branch &&
      entry.details?.assignmentId === assignmentId,
  );
}

export function assertPassiveRetirementEvidence(before, after, repoKey, branch, assignmentId) {
  const notices = retirementNoticeEntries(after, repoKey, branch, assignmentId);
  assert.equal(notices.length, 1, "expected one exact retirement notice");
  assert.equal(notices[0].display, false);
  assert.deepEqual(
    sessionEntries(after).filter((entry) => entry.type === "message"),
    sessionEntries(before).filter((entry) => entry.type === "message"),
    "passive retirement must not add a user, assistant, system, or tool-result message",
  );
  return notices[0];
}

export function retainedProjectMessageRecord(records, branch, sessionId, text) {
  return (
    records.find(
      (record) =>
        record?.branch === branch &&
        record?.fromSessionId === sessionId &&
        record?.text === text &&
        typeof record?.id === "string" &&
        record.id.length > 0,
    ) ?? null
  );
}

export function managerHandoffRetainedRecord(records, repoKey, branch, sessionId, text) {
  const matches = records.filter(
    (record) =>
      record?.repoKey === repoKey &&
      record?.branch === branch &&
      record?.fromSessionId === sessionId &&
      record?.text === text &&
      typeof record?.id === "string" &&
      record.id.length > 0,
  );
  if (matches.length > 1) throw new Error("Manager handoff retained message is ambiguous");
  return matches[0] ?? null;
}

export function managerHandoffDeliveredEntry(
  contents,
  repoKey,
  branch,
  sessionId,
  messageId,
  text,
) {
  return (
    sessionEntries(contents).find(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "pi-herdsman-project_message" &&
        entry.details?.repoKey === repoKey &&
        entry.details?.branch === branch &&
        entry.details?.fromSessionId === sessionId &&
        entry.details?.id === messageId &&
        matchesProjectMessageContent(
          entry.content,
          `Lead → Manager for assignment ${branch} from lead ${sessionId}:\n\n${text}`,
        ),
    ) ?? null
  );
}

export function managerCleanupTarget(
  worktrees,
  branch,
  worktreePath,
  workspaceId,
  retirementRequested = false,
) {
  if (typeof worktreePath !== "string" || !worktreePath)
    throw new Error("captured worktree path is unavailable");
  if (typeof workspaceId !== "string" || !workspaceId)
    throw new Error("captured workspace identity is unavailable");
  const matches = worktrees.filter((item) => item.branch === branch);
  if (matches.length === 0 && retirementRequested) return null;
  if (matches.length !== 1) throw new Error("exact branch must identify one worktree");
  const [target] = matches;
  if (target.path !== worktreePath)
    throw new Error("exact branch worktree path does not match captured path");
  if (typeof target.open_workspace_id !== "string" || !target.open_workspace_id)
    throw new Error("exact branch worktree has no workspace identity");
  if (target.open_workspace_id !== workspaceId)
    throw new Error("exact branch worktree workspace identity does not match captured identity");
  return target;
}

export async function removeManagerRecoveryWorktree(
  ctx,
  worktrees,
  execute = run,
  control = nestedCommand,
) {
  const { branch, worktreePath, workspaceId } = ctx.managerRecovery;
  assert.equal(branch, ctx.owned.managerBranch);
  assert.equal(worktreePath, ctx.owned.managerWorktreePath);
  assert.equal(workspaceId, ctx.owned.managerWorkspaceId);
  const target = managerCleanupTarget(
    worktrees.map((item) => ({
      ...item,
      path: item.path ?? item.worktree_path,
    })),
    branch,
    worktreePath,
    workspaceId,
  );
  assert.ok(target, "removal requires the exact currently owned worktree");
  if (ctx.managerExternalRemoval) {
    const primary = await realpath(ctx.primaryCheckoutPath);
    assert.equal(
      primary,
      await realpath(join(ctx.paths.root, "project")),
      "Git removal requires the isolated smoke repository",
    );
    const checkout = await realpath(worktreePath);
    assert.notEqual(checkout, primary, "cannot remove the primary checkout");
    const top = await execute("git", ["rev-parse", "--show-toplevel"], {
      cwd: checkout,
    });
    assert.equal(await realpath(top.stdout.trim()), checkout);
    const currentBranch = await execute("git", ["branch", "--show-current"], {
      cwd: checkout,
    });
    assert.equal(currentBranch.stdout.trim(), branch, "checkout branch changed before removal");
    const commonArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const primaryCommon = await execute("git", commonArgs, { cwd: primary });
    const checkoutCommon = await execute("git", commonArgs, { cwd: checkout });
    assert.ok(isAbsolute(primaryCommon.stdout.trim()) && isAbsolute(checkoutCommon.stdout.trim()));
    assert.equal(
      await realpath(checkoutCommon.stdout.trim()),
      await realpath(primaryCommon.stdout.trim()),
      "checkout belongs to another Git repository",
    );
    ctx.owned.managerWorktreeRetirementRequested = true;
    return execute("git", ["worktree", "remove", "--", checkout], {
      cwd: primary,
    });
  }
  ctx.owned.managerWorktreeRetirementRequested = true;
  return control(ctx, ["worktree", "remove", "--workspace", workspaceId]);
}

export function captureTerminalFailureWorktree(ctx, worktrees, branch) {
  const matches = worktrees.filter((item) => item.branch === branch);
  if (matches.length === 0) return null;
  if (matches.length !== 1) throw new Error("exact branch must identify one worktree");
  const [worktree] = matches;
  const path = worktree.path ?? worktree.worktree_path;
  const workspaceId = worktree.open_workspace_id;
  if (
    (path !== undefined && path !== null && typeof path !== "string") ||
    (workspaceId !== undefined && workspaceId !== null && typeof workspaceId !== "string")
  )
    throw new Error("exact branch worktree identity is malformed");
  if (!path || !workspaceId)
    throw observationFailure("exact branch worktree identity is incomplete");
  captureTerminalFailureAssignment(ctx, path, workspaceId);
  return worktree;
}

export function captureManagerHandoffWorktree(ctx, worktrees, branch, expectedWorkspaceId) {
  const worktree = captureTerminalFailureWorktree(ctx, worktrees, branch);
  if (!worktree) return null;
  if (expectedWorkspaceId !== undefined && worktree.open_workspace_id !== expectedWorkspaceId)
    throw new Error("Manager assignment workspace does not match exact worktree");
  return worktree;
}

export function captureTerminalFailureAssignment(ctx, path, workspaceId) {
  if (typeof path !== "string" || !path || !workspaceId)
    throw new Error("exact assigned worktree identity is incomplete");
  if (ctx.owned.managerWorktreePath || ctx.owned.managerWorkspaceId) {
    if (ctx.owned.managerWorktreePath !== path || ctx.owned.managerWorkspaceId !== workspaceId)
      throw new Error("exact assigned worktree identity conflicts with captured identity");
    return;
  }
  ctx.owned.managerWorktreePath = path;
  ctx.owned.managerWorkspaceId = workspaceId;
  ctx.owned.managerWorktreeRetirementRequested = false;
}

export function parentHostPaneReadOptions(parentEnv) {
  return { env: parentEnv, timeout: OBSERVATION_TIMEOUT_MS };
}

export async function readParentHostPane(ctx, paneId, execute = run) {
  return execute(
    "herdr",
    ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "80"],
    parentHostPaneReadOptions(ctx.parentEnv),
  );
}

export async function captureTerminalFailureTopology(ctx, branch, execute = nestedCommand) {
  const topology = await execute(ctx, ["worktree", "list", "--workspace", ctx.rootWorkspaceId]);
  return captureTerminalFailureWorktree(ctx, topology.worktrees ?? [], branch);
}

export async function terminalFailureAssignmentPoll(
  ctx,
  branch,
  root,
  agents,
  execute = nestedCommand,
  getAgentSessionId = agentSessionId,
) {
  const session = await root();
  const delegated = session
    ? staffDelegateResults(session.contents).filter((item) => item.branch === branch)
    : [];
  try {
    await captureTerminalFailureTopology(ctx, branch, execute);
  } catch {
    // Assignment verification remains authoritative; retain cleanup evidence when observable.
  }
  if (session) assertNoFailedProjectDelegation(session.contents, branch);
  let child;
  if (delegated.length === 1)
    for (const agent of await agents())
      if ((await getAgentSessionId(ctx, agent)) === delegated[0].session) {
        child = agent;
        break;
      }
  let processObservation;
  if (child?.pane_id) {
    try {
      const info = await execute(ctx, ["pane", "process-info", "--pane", child.pane_id]);
      const matches = candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension);
      if (matches.length === 1)
        processObservation = {
          paneId: child.pane_id,
          processes: [{ pid: matches[0].pid }],
        };
    } catch {
      // The existing evidence poll retries while the assigned Lead is starting.
    }
  }
  return {
    done: !!child && !!processObservation,
    value: { delegated: delegated[0], child, processObservation },
    progress: { delegationCount: delegated.length },
    evidence: session ? summarizeSession(session.contents) : null,
  };
}

export async function prepareManagerRepository(paths, execute = run) {
  const cwd = join(paths.root, "project");
  await mkdir(cwd);
  await execute("git", ["init", "--initial-branch=main", cwd]);
  await execute(
    "git",
    [
      "-c",
      "user.name=Herdsman Smoke",
      "-c",
      "user.email=smoke@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "Smoke root",
    ],
    { cwd },
  );
  return cwd;
}

export function assertManagerFreshPrimary(workspaceId, primaryCheckoutPath, workspace, topology) {
  assert.equal(workspace?.workspace_id, workspaceId);
  const repoKey = topology?.source?.repo_key;
  assert.ok(
    typeof repoKey === "string" && repoKey.length > 0,
    "worktree source repo key must be a non-empty string",
  );
  assert.ok(topology?.source?.repo_name);
  assert.equal(topology?.source?.source_workspace_id, workspaceId);
  const sourceCheckoutPath = topology?.source?.source_checkout_path;
  assert.ok(
    typeof sourceCheckoutPath === "string" &&
      sourceCheckoutPath.length > 0 &&
      isAbsolute(sourceCheckoutPath),
    "worktree source checkout path must be a non-empty absolute path",
  );
  assert.equal(resolve(sourceCheckoutPath), primaryCheckoutPath);
  assert.ok(Array.isArray(topology.worktrees));
  assert.ok(topology.worktrees.length <= 1, "bootstrap must have no linked worktrees");
  assert.ok(
    topology.worktrees.every(
      (item) => !item.open_workspace_id || item.open_workspace_id === workspaceId,
    ),
    "bootstrap unexpectedly contains a linked workspace",
  );
  return repoKey;
}

export async function deleteBranchIfPresent(branch, execute = run, cwd = repoRoot) {
  try {
    await execute("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd });
  } catch (error) {
    if (error?.code === 1) return false;
    throw error;
  }
  await execute("git", ["branch", "-D", branch], { cwd });
  return true;
}

export function hasSuccessfulSupervisorMessage(contents, text) {
  const entries = sessionEntries(contents);
  const calls = entries.flatMap((entry) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content.filter(
          (block) =>
            block?.type === "toolCall" &&
            block.name === "message_manager" &&
            block.arguments?.message === text,
        )
      : [],
  );
  return calls.some((call) =>
    entries.some(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "message_manager" &&
        entry.message.toolCallId === call.id &&
        !entry.message.isError,
    ),
  );
}

export function supervisorMessageCallStatus(contents, text) {
  const entries = sessionEntries(contents);
  const calls = entries.flatMap((entry) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content.filter(
          (block) =>
            block?.type === "toolCall" &&
            block.name === "message_manager" &&
            block.arguments?.message === text,
        )
      : [],
  );
  if (!calls.length) return "not_called";
  for (const call of calls) {
    const result = entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "message_manager" &&
        entry.message.toolCallId === call.id,
    );
    if (result) return result.message.isError ? "error" : "success";
  }
  return "pending";
}

export function leadReadyCompleted(contents, text) {
  const entries = sessionEntries(contents);
  const calls = entries.flatMap((entry, index) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content
          .filter(
            (block) =>
              block?.type === "toolCall" &&
              block.name === "message_manager" &&
              block.arguments?.message === text,
          )
          .map((block) => ({ id: block.id, index }))
      : [],
  );
  const resultIndex = entries.findIndex(
    (entry, index) =>
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "message_manager" &&
      !entry.message.isError &&
      calls.some((call) => call.index < index && call.id === entry.message.toolCallId),
  );
  return (
    resultIndex >= 0 &&
    entries
      .slice(resultIndex + 1)
      .some(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "assistant" &&
          entry.message.stopReason === "stop",
      )
  );
}

export function verifiedLeadSession(childSession, expectedSession) {
  return (
    !!childSession &&
    typeof expectedSession === "string" &&
    expectedSession.length > 0 &&
    childSession.id === expectedSession
  );
}

export function managerReadyAnswer(contents, branch, leadSessionId) {
  const entries = sessionEntries(contents);
  const receipt = entries.findIndex(
    (entry) =>
      typeof leadSessionId === "string" &&
      leadSessionId.length > 0 &&
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-project_message" &&
      entry.details?.branch === branch &&
      entry.details?.fromSessionId === leadSessionId &&
      matchesProjectMessageContent(
        entry.content,
        `Lead → Manager for assignment ${branch} from lead ${leadSessionId}:\n\nMANAGER_RECOVERY_READY`,
      ),
  );
  const readyMarkers = entries.flatMap((entry, index) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    messageText(entry.message.content)
      .split(/\r?\n/)
      .some((line) => line.trim() === "PI_HERDSMAN_MANAGER_RECOVERY_READY")
      ? [{ entry, index }]
      : [],
  );
  const answer = readyMarkers.find(({ entry }) => entry.message.stopReason === "stop")?.entry;
  const answerAfterReceipt =
    receipt < 0
      ? null
      : (readyMarkers.find(
          ({ entry, index }) => index > receipt && entry.message.stopReason === "stop",
        )?.entry ?? null);
  const prematureReady = readyMarkers.some(({ index }) => receipt < 0 || index < receipt);
  const prematureFinish = entries.some(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      Array.isArray(entry.message.content) &&
      entry.message.content.some(
        (block) =>
          block?.type === "toolCall" &&
          block.name === "message_staff" &&
          block.arguments?.message === "MANAGER_RECOVERY_FINISH",
      ),
  );
  return {
    receipt: receipt >= 0,
    answer: answer ?? null,
    answerAfterReceipt,
    prematureReady,
    prematureFinish,
  };
}

export function managerReadyEntryEvidence(contents, branch, leadSessionId) {
  const entries = sessionEntries(contents);
  const receiptText = `Lead → Manager for assignment ${branch} from lead ${leadSessionId}:\n\nMANAGER_RECOVERY_READY`;
  const receipts = [];
  const markers = [];
  entries.forEach((entry, index) => {
    if (
      typeof leadSessionId === "string" &&
      leadSessionId.length > 0 &&
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-project_message" &&
      entry.details?.branch === branch &&
      entry.details?.fromSessionId === leadSessionId &&
      matchesProjectMessageContent(entry.content, receiptText)
    )
      receipts.push(index);
    if (
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      messageText(entry.message.content).includes("PI_HERDSMAN_MANAGER_RECOVERY_READY")
    )
      markers.push(index);
  });
  const centers = [...receipts.slice(-1), ...markers.slice(0, 1), ...markers.slice(-2)];
  const indices = new Set();
  for (const center of centers)
    for (
      let index = Math.max(0, center - 2);
      index <= Math.min(entries.length - 1, center + 2);
      index++
    )
      indices.add(index);
  return [...indices]
    .sort((a, b) => a - b)
    .map((index) => {
      const entry = entries[index];
      return {
        index,
        id: entry.id ?? null,
        parentId: entry.parentId ?? null,
        type: entry.type ?? null,
        customType: entry.customType ?? null,
        role: entry.message?.role ?? null,
        stopReason: entry.message?.stopReason ?? null,
        receipt: receipts.includes(index),
        readyMarker:
          entry.type === "message" &&
          messageText(entry.message?.content).includes("PI_HERDSMAN_MANAGER_RECOVERY_READY"),
      };
    });
}

function shellCommand(args) {
  assert.ok(Array.isArray(args) && args.length > 0 && args.every((arg) => typeof arg === "string"));
  return args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
}

function sessionEntries(contents) {
  return contents
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function latestPostRestartListAgentsResult(entries) {
  const restartPromptIndex = entries.findLastIndex(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      typeof entry.message.content === "string" &&
      entry.message.content.includes("PI_HERDSMAN_CRASH_RECOVERY_AFTER_RESTART"),
  );
  return entries.findLast(
    (entry, index) =>
      index > restartPromptIndex &&
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "list_agents" &&
      !entry.message.isError,
  );
}

export function isPackageReadPath(path, cwd) {
  return (
    typeof path === "string" &&
    typeof cwd === "string" &&
    resolve(cwd, path) === resolve(cwd, "package.json")
  );
}

export function managerProjectMessageSettled(contents, branch, fromSessionId, marker) {
  const entries = sessionEntries(contents);
  const receipt = entries.find(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-project_message" &&
      entry.details?.branch === branch &&
      entry.details?.fromSessionId === fromSessionId &&
      String(entry.content).includes(marker),
  );
  if (!receipt?.id) return false;
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  return entries.some((entry) => {
    if (
      entry.type !== "message" ||
      entry.message?.role !== "assistant" ||
      entry.message.stopReason !== "stop"
    )
      return false;
    const visited = new Set();
    let parentId = entry.parentId;
    while (parentId && !visited.has(parentId)) {
      if (parentId === receipt.id) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId;
    }
    return false;
  });
}

export function savedSessionHeaderEvidence(contents, expectedSessionId) {
  const header = sessionEntries(contents).find((entry) => entry.type === "session");
  return {
    expectedSessionId,
    actualSessionId: typeof header?.id === "string" ? header.id : null,
    sessionHeaderFound: !!header,
    sessionIdMatches: header?.id === expectedSessionId,
  };
}

export function continuationSessionEvidence(contents, expectedSessionId, task) {
  const normalize = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const taskFound = typeof task === "string" && normalize(task).length > 0;
  const header = savedSessionHeaderEvidence(contents, expectedSessionId);
  return {
    sessionHeaderFound: header.sessionHeaderFound,
    sessionIdMatches: header.sessionIdMatches,
    continuationTaskFound: taskFound,
    taskInstructionFound:
      taskFound &&
      sessionEntries(contents).some(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "user" &&
          normalize(messageText(entry.message.content)).includes(normalize(task)),
      ),
  };
}

export function correlatedContinuationTask(
  contents,
  resultId,
  expectedSessionId,
  prompt,
  identity = null,
) {
  const entries = sessionEntries(contents);
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const ancestors = [];
  const visited = new Set();
  let entry = byId.get(resultId);
  let promptFound = false;
  while (entry && !visited.has(entry.id)) {
    visited.add(entry.id);
    if (
      entry.type === "message" &&
      entry.message?.role === "user" &&
      messageText(entry.message.content) === prompt
    ) {
      promptFound = true;
      break;
    }
    ancestors.unshift(entry);
    entry = byId.get(entry.parentId);
  }
  if (!promptFound) return null;
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const message = ancestors[index].message;
    if (
      ancestors[index].type !== "message" ||
      message?.role !== "toolResult" ||
      message.toolName !== "resume_agent" ||
      message.isError ||
      message.details?.ok !== true ||
      message.details.action !== "continue" ||
      message.details.session_id !== expectedSessionId ||
      (identity &&
        (message.details.session_path !== identity.sessionPath ||
          message.details.owner_session_id !== identity.ownerSessionId ||
          message.details.agent !== identity.label ||
          message.details.definition !== identity.definition ||
          typeof message.details.request_id !== "string" ||
          !message.details.request_id.trim() ||
          message.details.request_id === identity.requestId))
    )
      continue;
    for (const candidate of ancestors.slice(0, index).reverse()) {
      if (
        candidate.type !== "message" ||
        candidate.message?.role !== "assistant" ||
        !Array.isArray(candidate.message.content)
      )
        continue;
      const call = candidate.message.content.find(
        (block) =>
          block?.type === "toolCall" &&
          block.name === "resume_agent" &&
          typeof block.id === "string" &&
          block.id === message.toolCallId,
      );
      if (!call) continue;
      const task = call.arguments?.task;
      if (identity && ![identity.sessionId, identity.sessionPath].includes(call.arguments?.session))
        continue;
      // Keep the exact task in memory only; reject oversized tasks rather than truncate them.
      return typeof task === "string" && task.trim() && Buffer.byteLength(task) <= 16 * 1024
        ? identity
          ? {
              task,
              requestId: message.details.request_id,
              resultId: ancestors[index].id,
            }
          : task
        : null;
    }
  }
  return null;
}

export function activeStopContinuationEvidence(
  contents,
  childContents,
  resultId,
  prompt,
  marker,
  identity,
  boundary,
) {
  const continuation = correlatedContinuationTask(
    contents,
    resultId,
    identity.sessionId,
    prompt,
    identity,
  );
  if (!continuation || typeof boundary !== "string" || !childContents.startsWith(boundary))
    return null;
  if (!savedSessionHeaderEvidence(childContents, identity.sessionId).sessionIdMatches) return null;
  const childEntries = sessionEntries(childContents);
  const boundaryLeaf = sessionEntries(boundary).at(-1)?.id;
  if (typeof boundaryLeaf !== "string" || !boundaryLeaf) return null;
  const childById = new Map(
    childEntries.filter((entry) => entry.id).map((entry) => [entry.id, entry]),
  );
  const appendedIds = new Set(
    sessionEntries(childContents.slice(boundary.length))
      .map((entry) => entry.id)
      .filter(Boolean),
  );
  const normalize = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();
  let childEntry = childEntries.at(-1);
  const childVisited = new Set();
  let taskFound = false;
  let boundaryFound = false;
  while (childEntry?.id && !childVisited.has(childEntry.id)) {
    childVisited.add(childEntry.id);
    if (childEntry.id === boundaryLeaf && taskFound) boundaryFound = true;
    if (
      appendedIds.has(childEntry.id) &&
      childEntry.type === "message" &&
      childEntry.message?.role === "user" &&
      normalize(messageText(childEntry.message.content)).includes(normalize(continuation.task))
    )
      taskFound = true;
    childEntry = childById.get(childEntry.parentId);
  }
  if (!taskFound || !boundaryFound) return null;
  const entries = sessionEntries(contents);
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const ancestors = [];
  const visited = new Set();
  let current = byId.get(resultId);
  while (current?.id && !visited.has(current.id)) {
    visited.add(current.id);
    ancestors.push(current);
    current = byId.get(current.parentId);
  }
  const receipts = ancestors.filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-agent-result" &&
      entry.details?.requestId === continuation.requestId,
  );
  if (receipts.length !== 1) return null;
  const { details, content } = receipts[0];
  const resultIndex = ancestors.findIndex((entry) => entry.id === continuation.resultId);
  if (resultIndex <= ancestors.indexOf(receipts[0])) return null;
  if (
    details.ownerSessionId !== identity.ownerSessionId ||
    details.agentLabel !== identity.label ||
    details.agentDefinition !== identity.definition ||
    details.piSessionId !== identity.sessionId ||
    (details.piSessionFile !== undefined && details.piSessionFile !== identity.sessionPath) ||
    typeof details.runId !== "string" ||
    !details.runId.trim() ||
    details.runId === identity.runId ||
    details.status !== "completed" ||
    typeof content !== "string"
  )
    return null;
  if (![true, false, null].includes(details.sessionRetired)) return null;
  if (
    Object.hasOwn(details, "resultRef") &&
    (typeof details.resultRef !== "string" ||
      !/^result:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        details.resultRef,
      ) ||
      details.resultRef !== `result:${details.requestId}`)
  )
    return null;
  const parts = content.split("\n\n");
  if (!parts.shift()?.startsWith("Agent result · ")) return null;
  if (Object.hasOwn(details, "resultRef") && !parts.shift()?.startsWith("Result ref: "))
    return null;
  if (details.sessionRetired === true || details.sessionRetired === null) {
    const retirement = parts.shift();
    if (
      retirement !==
      (details.sessionRetired
        ? "Continuation unavailable: session retired after context pressure. If follow-up work remains, use delegate_agent with this result and relevant files."
        : "Continuation policy unverified. Continue only from the original trusted project context, or delegate a fresh Agent.")
    )
      return null;
  }
  if (details.delegationStatus !== undefined && parts.pop() !== details.delegationStatus)
    return null;
  if (!parts.join("\n\n").includes(marker)) return null;
  return {
    sessionId: identity.sessionId,
    runId: details.runId,
    requestId: continuation.requestId,
  };
}

async function sessionPathEvidence(ctx, path, expectedSessionId) {
  const absolutePath = resolve(path);
  const isolatedSessions = resolve(ctx.paths.piSessions);
  const relativePath = relative(isolatedSessions, absolutePath);
  const evidence = {
    path: absolutePath,
    exists: null,
    ...savedSessionHeaderEvidence("", expectedSessionId),
  };
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  )
    return { ...evidence, error: "outside isolated session directory" };

  let details;
  try {
    details = await lstat(absolutePath);
  } catch (error) {
    if (error.code === "ENOENT") return { ...evidence, exists: false };
    return { ...evidence, error: String(error.message).slice(0, 200) };
  }
  evidence.exists = true;
  if (!details.isFile() || details.isSymbolicLink() || details.size > MAX_SESSION_BYTES)
    return { ...evidence, error: "not a bounded regular session file" };
  try {
    return {
      ...evidence,
      ...savedSessionHeaderEvidence(await readFile(absolutePath, "utf8"), expectedSessionId),
    };
  } catch (error) {
    if (error.code === "ENOENT") return { ...evidence, exists: false };
    return { ...evidence, error: String(error.message).slice(0, 200) };
  }
}

export async function managerChildSessionEvidence(ctx, agents, workspaceId, expectedSessionId) {
  const candidates = [];
  for (const agent of agents.filter((item) => item.workspace_id === workspaceId).slice(0, 10)) {
    const identity = agent.agent_session;
    const candidate = {
      identityKind: identity?.kind ?? null,
      reportedSessionId:
        identity?.kind === "id" && typeof identity.value === "string" ? identity.value : null,
    };
    if (identity?.kind === "path" && typeof identity.value === "string")
      Object.assign(candidate, await sessionPathEvidence(ctx, identity.value, expectedSessionId));
    else if (identity?.kind === "id" && typeof identity.value === "string") {
      try {
        const session = await exactIsolatedSession(ctx, identity.value);
        if (session)
          Object.assign(candidate, {
            path: session.path,
            exists: true,
            ...savedSessionHeaderEvidence(session.contents, expectedSessionId),
          });
      } catch (error) {
        candidate.error = String(error.message).slice(0, 200);
      }
    }
    candidates.push(candidate);
  }

  let expectedSessionFile = null;
  try {
    const session = await exactIsolatedSession(ctx, expectedSessionId);
    if (session)
      expectedSessionFile = {
        path: session.path,
        exists: true,
        ...savedSessionHeaderEvidence(session.contents, expectedSessionId),
      };
  } catch (error) {
    expectedSessionFile = { error: String(error.message).slice(0, 200) };
  }
  return { workspaceId, expectedSessionId, candidates, expectedSessionFile };
}

function messageText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("\n")
    : "";
}

export function acceptsFailedAgentHandoff(entry, requestId, sessionId, ownerSessionId) {
  const details = entry?.details;
  return (
    entry?.type === "custom_message" &&
    entry.customType === "pi-herdsman-agent-result" &&
    details?.requestId === requestId &&
    details?.piSessionId === sessionId &&
    details?.ownerSessionId === ownerSessionId &&
    details?.agentLabel === "smoke-terminal-agent" &&
    details?.agentDefinition === "smoke-failure-agent" &&
    details?.status === "failed" &&
    details?.error?.code === "execution_error" &&
    messageText(entry.content).startsWith(
      `Agent result · agent=smoke-terminal-agent · definition=smoke-failure-agent · session=${sessionId} · status=failed`,
    )
  );
}

export function failedAgentHandoff(entries, requestId, sessionId, ownerSessionId) {
  const handoffs = entries.filter(
    (entry) =>
      entry?.type === "custom_message" &&
      entry.customType === "pi-herdsman-agent-result" &&
      entry.details?.requestId === requestId &&
      entry.details?.piSessionId === sessionId,
  );
  if (handoffs.length > 1) throw new Error("Agent assignment delivered multiple final results");
  if (handoffs.length === 0) return null;
  if (!acceptsFailedAgentHandoff(handoffs[0], requestId, sessionId, ownerSessionId))
    throw new Error("Agent assignment delivered the wrong terminal outcome");
  return handoffs[0];
}

export function agentRetirementConverged({
  matchingAgents,
  panePresent,
  processAlive,
  mailboxPending,
}) {
  return (
    matchingAgents === 0 &&
    panePresent === false &&
    processAlive === false &&
    mailboxPending === false
  );
}

async function exactAgentMailboxPending(ctx, identity) {
  const root = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
  let dirs;
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const dir of dirs) {
    if (!/^[0-9a-f]{32}$/.test(dir.name)) continue;
    if (dir.isSymbolicLink()) throw new Error("Agent mailbox inventory contains a symlink");
    if (!dir.isDirectory()) continue;
    const mailbox = join(root, dir.name);
    let state;
    try {
      const path = join(mailbox, "state.json");
      const details = await lstat(path);
      if (!details.isFile() || details.isSymbolicLink() || details.size > 64 * 1024)
        throw new Error("exact Agent mailbox state is not a safe file");
      state = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (
      state?.ownerSessionId === identity.ownerSessionId &&
      state.agentLabel === "smoke-terminal-agent" &&
      state.piSessionId === identity.sessionId
    )
      return true;
    for (const prefix of ["request", "result"]) {
      const path = join(mailbox, `${prefix}-${identity.requestId}.json`);
      try {
        const details = await lstat(path);
        if (!details.isFile() || details.isSymbolicLink() || details.size > 4 * 1024 * 1024)
          throw new Error("exact Agent mailbox request/result is not a safe file");
        const record = JSON.parse(await readFile(path, "utf8"));
        if (
          record.requestId === identity.requestId &&
          record.ownerSessionId === identity.ownerSessionId &&
          record.agentLabel === "smoke-terminal-agent"
        )
          return true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  return false;
}

export function managerHandoffCanReenter(
  managerLeasePresent,
  contents,
  repoKey,
  branch,
  sessionId,
  messageId,
  text,
) {
  return (
    !managerLeasePresent &&
    !managerHandoffDeliveredEntry(contents, repoKey, branch, sessionId, messageId, text)
  );
}

export function managerHandoffLeadPidContinues(initialPid, currentPid) {
  return initialPid === currentPid;
}

export function managerHandoffAssignmentReady(ready, readyEntry, processProof) {
  return !!(ready && readyEntry && processProof);
}

function assistantResultsForPrompt(contents, prompt, marker, matchesMarker) {
  const entries = sessionEntries(contents);
  const promptEntry = entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      messageText(entry.message.content) === prompt,
  );
  if (!promptEntry) return [];
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const descendsFromPrompt = (entry) => {
    let parentId = entry.parentId;
    const visited = new Set();
    while (parentId && !visited.has(parentId)) {
      if (parentId === promptEntry.id) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId;
    }
    return false;
  };
  return entries.filter((entry) => {
    if (
      entry.type !== "message" ||
      entry.message?.role !== "assistant" ||
      entry.message.stopReason !== "stop"
    )
      return false;
    if (!descendsFromPrompt(entry)) return false;
    return matchesMarker(messageText(entry.message.content), marker);
  });
}

function assistantResultForPrompt(contents, prompt, marker) {
  return (
    assistantResultsForPrompt(contents, prompt, marker, (text, expected) =>
      text.split(/\r?\n/).some((line) => line.trim() === expected),
    )[0] ?? null
  );
}

export function continuationResultsForPrompt(contents, prompt, marker) {
  return assistantResultsForPrompt(contents, prompt, marker, (text, expected) =>
    text.split(/\s+/).includes(expected),
  );
}

export function assistantResultForSession(session, prompt, marker) {
  return assistantResultForPrompt(session.contents, prompt, marker);
}

// Transcript evidence of a completed response, not Pi's whole-run settlement signal.
export function assistantResponseCompletedForSession(session, prompt) {
  return assistantResultsForPrompt(session.contents, prompt, "", () => true).length > 0;
}

export function rootDelegationDiagnostics(contents, expectedLabel) {
  const messages = sessionEntries(contents)
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message ?? {});
  let call;
  let result;
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (
          block?.type === "toolCall" &&
          block.name === "delegate_agent" &&
          (expectedLabel === undefined || block.arguments?.label === expectedLabel)
        ) {
          call = block;
          result = undefined;
        }
      }
    }
    if (
      call &&
      typeof call.id === "string" &&
      message.role === "toolResult" &&
      message.toolName === "delegate_agent" &&
      message.toolCallId === call.id
    )
      result = message;
  }
  const args = call?.arguments;
  const errorDetail = result?.details?.error;
  const category = STRUCTURED_TOOL_ERROR_CATEGORIES.has(errorDetail?.category)
    ? errorDetail.category
    : undefined;
  const diagnosticOutcome = AGENT_ACTION_DIAGNOSTIC_OUTCOMES.has(
    errorDetail?.details?.diagnosticOutcome,
  )
    ? errorDetail.details.diagnosticOutcome
    : undefined;
  return {
    expectedLabelMatched:
      expectedLabel === undefined ? false : Boolean(call && args?.label === expectedLabel),
    matchingResult: !call
      ? "absent"
      : !result
        ? "pending"
        : result.isError === true || result.details?.ok === false
          ? "error"
          : result.isError === false
            ? "success"
            : "unknown",
    ...(category ? { errorCategory: category } : {}),
    ...(diagnosticOutcome ? { diagnosticOutcome } : {}),
  };
}

export function assertNoFailedAgentDelegation(contents, expectedLabel) {
  const diagnostics = rootDelegationDiagnostics(contents, expectedLabel);
  if (diagnostics.matchingResult !== "error") return;
  const category = diagnostics.errorCategory ?? "tool_error";
  const error = new Error(`delegate_agent failed (${category})`);
  error.code = "SMOKE_DELEGATION_FAILED";
  throw error;
}

function coreDelegationEdge(entries, label) {
  const calls = entries.flatMap((entry, index) =>
    entry.type === "message" && entry.message?.role === "assistant"
      ? (entry.message.content ?? [])
          .filter(
            (part) =>
              part.type === "toolCall" &&
              part.name === "delegate_agent" &&
              part.arguments?.label === label,
          )
          .map((call) => ({ call, index }))
      : [],
  );
  if (calls.length !== 1)
    return {
      delegation: calls.length ? "ambiguous" : "not_observed",
      session: "unknown",
      terminalResult: "unknown",
      terminalStatus: "unknown",
      resultDelivered: "unknown",
      identity: null,
    };
  const { call, index } = calls[0];
  const matches = entries.filter(
    (entry, i) =>
      typeof call.id === "string" &&
      call.id &&
      i > index &&
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "delegate_agent" &&
      entry.message.toolCallId === call.id,
  );
  if (matches.length !== 1)
    return {
      delegation: matches.length ? "ambiguous" : "unknown",
      session: "unknown",
      terminalResult: "unknown",
      resultDelivered: "unknown",
      identity: null,
    };
  const result = matches[0].message;
  if (result.isError !== false || result.details?.ok === false)
    return {
      delegation: result.isError === true || result.details?.ok === false ? "rejected" : "unknown",
      session: "unknown",
      terminalResult: "unknown",
      resultDelivered: "unknown",
      identity: null,
    };
  const text = messageText(result.content);
  const piSessionId = text.match(/^Session: ([^\r\n]+)$/m)?.[1];
  const requestId = text.match(/^Request: ([^\r\n]+)$/m)?.[1];
  if (!piSessionId || !requestId)
    return {
      delegation: "accepted",
      session: "unknown",
      terminalResult: "unknown",
      resultDelivered: "unknown",
      identity: null,
    };
  return {
    delegation: "accepted",
    session: "identified",
    terminalResult: "unknown",
    terminalStatus: "unknown",
    resultDelivered: "unknown",
    identity: { piSessionId, requestId },
  };
}

function correlatedAgentReceipts(entries, identity, ownerSessionId) {
  if (!identity?.requestId || !identity?.piSessionId || !ownerSessionId) return [];
  return entries.filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-herdsman-agent-result" &&
      entry.details?.requestId === identity.requestId &&
      entry.details?.piSessionId === identity.piSessionId &&
      entry.details?.ownerSessionId === ownerSessionId &&
      (!identity.runId || entry.details?.runId === identity.runId) &&
      (!identity.workspaceId || entry.details?.workspaceId === identity.workspaceId) &&
      (!identity.agentLabel || entry.details?.agentLabel === identity.agentLabel) &&
      (!identity.paneId || entry.details?.paneId === identity.paneId) &&
      (!identity.agentDefinition || entry.details?.agentDefinition === identity.agentDefinition),
  );
}

export async function observeTerminalOwnerMessage(ctx, identity, receipt, toolName, evidence) {
  evidence.terminalOutcome = receipt.details.status;
  evidence.receiptErrorCode = receipt.details.error?.code;
  try {
    const child = await exactIsolatedSession(ctx, identity.piSessionId);
    if (!child) return;
    evidence.historicalSession = "observed";
    if (!toolName) return;
    const observed = correlatedOwnerMessage(
      sessionEntries(child.contents),
      toolName,
      identity.requestId,
    );
    if (toolName === "await_owner") {
      evidence.waitingToolResult =
        observed.status === "success" ? "historical_success" : observed.status;
      evidence.questionMismatch = observed.reason;
    }
    evidence.rejectedTool = observed.rejectedTool;
    evidence.rejectionReason = observed.rejectionReason;
  } catch {
    evidence.historicalSession = "observation_failed";
  }
}

async function readMacStartupJson(path, limit) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) return;
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead === stat.size) return JSON.parse(bytes.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

export function macAssignment(entries, ownerId, label) {
  const { identity } = coreDelegationEdge(entries, label);
  if (!identity || !ownerId) return;
  const accepted = entries.filter(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === "pi-herdsman-agent-accepted-assignment" &&
      entry.data?.owner_session_id === ownerId &&
      entry.data?.agent === label,
  );
  if (accepted.length !== 1) return;
  const receipt = accepted[0].data;
  if (receipt.session_id === identity.piSessionId && receipt.request_id === identity.requestId)
    return receipt;
}

export async function assertCoreRequiredAgentDidNotFail(ctx, entries) {
  for (const role of ["implementer", "next"]) {
    const agentLabel = `smoke-core-${role}`;
    const { identity } = coreDelegationEdge(entries, agentLabel);
    if (!identity) continue;
    const receipts = correlatedAgentReceipts(
      entries,
      { ...identity, agentLabel },
      ctx.coreRootSessionId,
    );
    if (receipts.length !== 1 || receipts[0].details.status !== "failed") continue;
    const evidence = { role };
    ctx.coreRequiredAgentFailure = evidence;
    await observeTerminalOwnerMessage(
      ctx,
      identity,
      receipts[0],
      role === "implementer" ? "notify_owner" : undefined,
      evidence,
    );
    requireSmokeEvidence(false, "Required herdr-tui Agent assignment failed");
  }
}

async function coreNestedDelegationDiagnostics(ctx, rootContents) {
  const ownerId = sessionEntries(rootContents).find((entry) => entry.type === "session")?.id;
  const inspect = async (contents, label, ownerSessionId) => {
    const edge = coreDelegationEdge(sessionEntries(contents), label);
    if (!edge.identity) return { edge, child: null };
    let child;
    try {
      child = await exactIsolatedSession(ctx, edge.identity.piSessionId);
    } catch {
      return {
        edge: { ...edge, session: "observation_failed" },
        child: null,
      };
    }
    edge.session = child ? "observed" : "not_observed";
    edge.terminalResult = "unknown";
    edge.terminalStatus = "unknown";
    try {
      const root = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
          edge.identity.requestId,
        )
      ) {
        edge.terminalResult = "observation_failed";
        return { edge, child };
      }
      const dirs = await readdir(root, { withFileTypes: true });
      if (dirs.length > 256) throw new Error("mailbox scan exceeded its bound");
      const matches = [];
      const mailboxIdentities = [];
      const mailboxRecords = [];
      for (const dir of dirs.slice(0, 256)) {
        if (!dir.isDirectory() || !/^[0-9a-f]{32}$/.test(dir.name)) continue;
        const mailbox = join(root, dir.name);
        let state;
        try {
          const path = join(mailbox, "state.json");
          const stat = await lstat(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) continue;
          state = JSON.parse(await readFile(path, "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          continue;
        }
        if (
          state.piSessionId !== edge.identity.piSessionId ||
          state.ownerSessionId !== ownerSessionId ||
          state.agentLabel !== label
        )
          continue;
        mailboxIdentities.push(state);
        let result = null;
        let resultIdentityMatches = false;
        const path = join(mailbox, `result-${edge.identity.requestId}.json`);
        try {
          const stat = await lstat(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
            throw new Error("invalid mailbox result");
          result = JSON.parse(await readFile(path, "utf8"));
          resultIdentityMatches =
            result.requestId === edge.identity.requestId &&
            result.runId === state.runId &&
            result.workspaceId === state.workspaceId &&
            result.ownerSessionId === ownerSessionId &&
            result.agentLabel === label &&
            result.paneId === state.paneId;
          if (resultIdentityMatches) matches.push(result);
          else matches.push(null);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        mailboxRecords.push({
          state: {
            ownerSessionId: state.ownerSessionId,
            activeRequestId: state.activeRequestId ?? null,
            completedRequestId: state.completedRequestId ?? null,
            runId: state.runId,
            workspaceId: state.workspaceId,
            agentLabel: state.agentLabel,
            paneId: state.paneId,
          },
          result: result
            ? {
                requestId: result.requestId,
                runId: result.runId,
                ownerSessionId: result.ownerSessionId,
                workspaceId: result.workspaceId,
                agentLabel: result.agentLabel,
                paneId: result.paneId,
                status: result.status,
                errorCode: result.error?.code ?? null,
              }
            : null,
          stateIdentityMatches: true,
          requestMatches: [state.activeRequestId, state.completedRequestId].includes(
            edge.identity.requestId,
          ),
          resultIdentityMatches,
        });
      }
      if (matches.length === 1 && matches[0]) {
        edge.terminalResult = "published";
        if (["completed", "failed"].includes(matches[0].status))
          edge.terminalStatus = matches[0].status;
      } else if (matches.length > 1 || matches.includes(null)) edge.terminalResult = "ambiguous";
      else edge.terminalResult = "not_observed";
      if (mailboxIdentities.length === 1) {
        const [state] = mailboxIdentities;
        edge.identity = {
          ...edge.identity,
          runId: state.runId,
          workspaceId: state.workspaceId,
          agentLabel: state.agentLabel,
          paneId: state.paneId,
          agentDefinition: state.agentDefinition,
        };
      } else if (mailboxIdentities.length > 1) {
        edge.terminalResult = "ambiguous";
        edge.terminalStatus = "unknown";
      }
      return { edge, child, mailboxRecords };
    } catch {
      edge.terminalResult = "observation_failed";
    }
    return { edge, child, mailboxRecords: [] };
  };
  const implementer = await inspect(rootContents, "smoke-core-implementer", ownerId);
  const scout = implementer.child
    ? await inspect(implementer.child.contents, "smoke-core-scout", implementer.child.id)
    : { edge: null, child: null };
  const next = await inspect(rootContents, "smoke-core-next", ownerId);
  const mailboxEvidence = (observation) => {
    const records = observation?.mailboxRecords ?? [];
    const record = records.length === 1 ? records[0] : null;
    return {
      candidates: records.length,
      stateMatches: record?.stateIdentityMatches === true,
      requestMatches: record?.requestMatches === true,
      resultMatches: record?.resultIdentityMatches === true,
      requestId: record?.result?.requestId ?? null,
      runId: record?.result?.runId ?? null,
      ownerSessionId: record?.result?.ownerSessionId ?? null,
      workspaceId: record?.result?.workspaceId ?? null,
      agentLabel: record?.result?.agentLabel ?? null,
      paneId: record?.result?.paneId ?? null,
      status: record?.result?.status ?? null,
      errorCode: record?.result?.errorCode ?? null,
    };
  };
  const captureHandoff = async () => {
    if (!implementer.child) return null;
    const entries = sessionEntries(implementer.child.contents);
    const scoutIdentity = scout.edge?.identity;
    const receipts = scoutIdentity
      ? entries.flatMap((entry, index) =>
          entry.type === "custom_message" &&
          entry.customType === "pi-herdsman-agent-result" &&
          entry.details?.requestId === scoutIdentity.requestId &&
          entry.details?.piSessionId === scoutIdentity.piSessionId
            ? [{ entry, index }]
            : [],
        )
      : [];
    const receipt = receipts.length === 1 ? receipts[0] : null;
    const details = receipt?.entry.details;
    const ref = receipt
      ? (messageText(receipt.entry.content).match(
          /^Result ref: (result:[a-z][a-z0-9_-]{0,31}#[1-9][0-9]*)$/mu,
        )?.[1] ?? null)
      : null;
    const canonicalRef = details?.resultRef ?? null;
    const receiptMatches = Boolean(
      receipt &&
      details.requestId === scoutIdentity?.requestId &&
      details.piSessionId === scoutIdentity?.piSessionId &&
      details.ownerSessionId === implementer.child.id &&
      details.agentLabel === "smoke-core-scout" &&
      details.status === "completed" &&
      (!details.piSessionFile || details.piSessionFile === scout.child?.path),
    );
    const referenceMatches = Boolean(
      receiptMatches &&
      Number.isSafeInteger(details.resultIndex) &&
      details.resultIndex > 0 &&
      ref === `result:smoke-core-scout#${details.resultIndex}` &&
      canonicalRef === `result:${scoutIdentity.requestId}`,
    );
    const artifact = {
      path: null,
      exists: false,
      readableUtf8: false,
      bytes: null,
      error: "not_observed",
    };
    let artifactValid = false;
    const canonicalId = canonicalRef?.match(
      /^result:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu,
    )?.[1];
    if (canonicalId) {
      const path = join(ctx.paths.piAgent, "pi-herdsman", "results", canonicalId);
      artifact.path = relative(ctx.paths.piAgent, path);
      try {
        const stat = await lstat(path);
        artifact.exists = stat.isFile() && !stat.isSymbolicLink();
        artifact.bytes = stat.size;
        if (!artifact.exists) artifact.error = "invalid_file";
        else if (stat.size > MAX_SESSION_BYTES) artifact.error = "too_large";
        else {
          new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
          artifact.readableUtf8 = artifactValid = true;
          artifact.error = null;
        }
      } catch (error) {
        artifact.error = error.code === "ENOENT" ? "missing" : "unreadable";
      }
    }
    const attachCalls = entries.flatMap((entry, index) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      Array.isArray(entry.message.content)
        ? entry.message.content.flatMap((call) =>
            call?.type === "toolCall" && call.name === "attach_handoff" && call.id
              ? [{ index, call }]
              : [],
          )
        : [],
    );
    const toolText = (content) =>
      messageText(content)
        .replaceAll(ctx.paths.root, "<smoke-isolation>")
        .replaceAll(homedir(), "<home>")
        .replace(/\b(api[-_ ]?key|token|secret|password)\b\s*[:=]\s*[^\s,;]+/giu, "$1=<redacted>")
        .replace(/\bBearer\s+\S+/giu, "Bearer <redacted>")
        .replace(/(?:\/Users\/|\/private\/|\/tmp\/|\/var\/|\/home\/)[^\s"'<>]+/gu, "<path>")
        .slice(0, 600);
    const calls = attachCalls.slice(0, 4).map(({ index, call }) => {
      const files = Array.isArray(call.arguments?.files)
        ? call.arguments.files.filter(
            (file) =>
              typeof file === "string" && /^result:[a-z][a-z0-9_-]{0,31}#[1-9][0-9]*$/u.test(file),
          )
        : [];
      const results = entries.flatMap((entry, resultIndex) => {
        if (
          resultIndex <= index ||
          entry.type !== "message" ||
          entry.message?.role !== "toolResult" ||
          entry.message.toolName !== "attach_handoff" ||
          entry.message.toolCallId !== call.id
        )
          return [];
        const details = entry.message.details ?? {};
        return [
          {
            index: resultIndex,
            toolCallId: entry.message.toolCallId,
            isError: entry.message.isError === true,
            text: toolText(entry.message.content),
            details: {
              assignmentRequestId: details.assignmentRequestId ?? null,
              runId: details.runId ?? null,
              ownerSessionId: details.ownerSessionId ?? null,
              workspaceId: details.workspaceId ?? null,
              agentLabel: details.agentLabel ?? null,
              paneId: details.paneId ?? null,
              piSessionId: details.piSessionId ?? null,
              errorCategory: STRUCTURED_TOOL_ERROR_CATEGORIES.has(details.error?.category)
                ? details.error.category
                : null,
              resultBindings: Array.isArray(details.resultBindings)
                ? details.resultBindings
                    .slice(0, 4)
                    .map(({ ref, canonicalRef }) => ({ ref, canonicalRef }))
                : [],
            },
          },
        ];
      });
      return {
        index,
        callId: call.id,
        fileCount: Array.isArray(call.arguments?.files) ? call.arguments.files.length : 0,
        files: files.slice(0, 4),
        results: results.slice(0, 2),
      };
    });
    const intermediateMailbox = mailboxEvidence(implementer);
    const scoutMailbox = mailboxEvidence(scout);
    const assignmentRequestId = implementer.edge.identity?.requestId;
    const handoff = calls[0]?.results[0];
    const selectionMatches = Boolean(
      attachCalls.length === 1 &&
      calls.length === 1 &&
      calls[0].fileCount === 1 &&
      calls[0].files[0] === ref &&
      calls[0].results.length === 1 &&
      !handoff.isError &&
      handoff.details.assignmentRequestId === assignmentRequestId &&
      handoff.details.agentLabel === "smoke-core-implementer" &&
      handoff.details.piSessionId === implementer.child.id &&
      handoff.details.resultBindings.length === 1 &&
      handoff.details.resultBindings[0].ref === ref &&
      handoff.details.resultBindings[0].canonicalRef === canonicalRef,
    );
    const ownerEntries = sessionEntries(rootContents);
    const ownerReceipts = ownerEntries.filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "pi-herdsman-agent-result" &&
        entry.details?.requestId === implementer.edge.identity?.requestId &&
        entry.details?.piSessionId === implementer.edge.identity?.piSessionId &&
        entry.details?.ownerSessionId === ownerId &&
        entry.details?.agentLabel === "smoke-core-implementer",
    );
    const ownerReceiptContent =
      ownerReceipts.length === 1 ? messageText(ownerReceipts[0].content) : "";
    const inventoryLine = ownerReceiptContent
      .split(/\r?\n/u)
      .find((line) => line.startsWith("Forwardable result evidence: "));
    const forwardableRefs = inventoryLine
      ? inventoryLine
          .slice("Forwardable result evidence: ".length)
          .split(/,\s*/u)
          .filter((candidate) => /^result:[a-z][a-z0-9_-]{0,31}#[1-9][0-9]*$/u.test(candidate))
      : [];
    const importedBindings = ownerEntries.flatMap((entry) =>
      entry.type === "custom" &&
      entry.customType === "pi-herdsman-result-ref" &&
      entry.data?.ref === ref
        ? [{ ref: entry.data.ref, canonicalRef: entry.data.canonicalRef }]
        : [],
    );
    const ownerImportMatches = Boolean(
      ownerReceipts.length === 1 &&
      ownerReceipts[0].details?.status === "completed" &&
      forwardableRefs.length === 1 &&
      forwardableRefs[0] === ref &&
      importedBindings.length === 1 &&
      importedBindings[0].canonicalRef === canonicalRef,
    );
    const nextEntries = sessionEntries(rootContents);
    const nextCalls = nextEntries.flatMap((entry, index) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      Array.isArray(entry.message.content)
        ? entry.message.content.flatMap((call) =>
            call?.type === "toolCall" &&
            call.name === "delegate_agent" &&
            call.arguments?.label === "smoke-core-next"
              ? [{ index, call }]
              : [],
          )
        : [],
    );
    const nextCall = nextCalls.length === 1 ? nextCalls[0] : null;
    const nextFiles = Array.isArray(nextCall?.call.arguments?.files)
      ? nextCall.call.arguments.files.filter(
          (candidate) =>
            typeof candidate === "string" &&
            /^result:[a-z][a-z0-9_-]{0,31}#[1-9][0-9]*$/u.test(candidate),
        )
      : [];
    const nextResults = nextCall
      ? nextEntries.flatMap((entry, index) =>
          index > nextCall.index &&
          entry.type === "message" &&
          entry.message?.role === "toolResult" &&
          entry.message.toolName === "delegate_agent" &&
          entry.message.toolCallId === nextCall.call.id
            ? [entry.message]
            : [],
        )
      : [];
    const nextResult = nextResults.length === 1 ? nextResults[0] : null;
    const nextResultText = nextResult ? messageText(nextResult.content) : "";
    const nextSessionEntries = next.child ? sessionEntries(next.child.contents) : [];
    const attachedArtifacts = nextSessionEntries.flatMap((entry) => {
      if (entry.type !== "message" || entry.message?.role !== "user") return [];
      return [
        ...messageText(entry.message.content).matchAll(/<file\b([^>]*)>([\s\S]*?)<\/file>/gu),
      ].flatMap((match) => {
        const name = match[1].match(/\bname="([^"]+)"/u)?.[1];
        const bytes = match[1].match(/\bbytes="([0-9]+)"/u)?.[1];
        return name === ref && bytes !== undefined
          ? [{ bytes: Number(bytes), content: match[2] }]
          : [];
      });
    });
    const expectedPackage =
      typeof ctx.expectedPackage === "string"
        ? (() => {
            const separator = ctx.expectedPackage.lastIndexOf("@");
            return separator > 0
              ? {
                  name: ctx.expectedPackage.slice(0, separator),
                  version: ctx.expectedPackage.slice(separator + 1),
                }
              : null;
          })()
        : null;
    const packageDetails = (content) => {
      try {
        const value = JSON.parse(content.trim());
        return typeof value.name === "string" && typeof value.version === "string"
          ? { name: value.name, version: value.version }
          : null;
      } catch {
        return null;
      }
    };
    const expectedSourceAgent =
      ref?.match(/^result:([a-z][a-z0-9_-]{0,31})#[1-9][0-9]*$/u)?.[1] ?? null;
    const attachedArtifactDetails = (content) => {
      const match = content.trim().match(/^Agent result source: ([^\n]+)\n\n([\s\S]+)$/u);
      if (!match) return null;
      try {
        const provenance = JSON.parse(match[1]);
        return {
          provenanceMatches: Boolean(
            provenance &&
            typeof provenance === "object" &&
            !Array.isArray(provenance) &&
            provenance.agent === expectedSourceAgent &&
            typeof provenance.definition === "string" &&
            typeof provenance.cwd === "string",
          ),
          package: packageDetails(match[2]),
        };
      } catch {
        return null;
      }
    };
    const attachedArtifact =
      attachedArtifacts.length === 1 ? attachedArtifactDetails(attachedArtifacts[0].content) : null;
    const attachedDetails = attachedArtifact?.package ?? null;
    const nextResponses = nextSessionEntries
      .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
      .map((entry) => packageDetails(messageText(entry.message.content)))
      .filter(Boolean);
    const matchingResponse = nextResponses.find(
      (details) =>
        details.name === attachedDetails?.name && details.version === attachedDetails?.version,
    );
    const responseMatchesArtifact = Boolean(
      attachedArtifact?.provenanceMatches &&
      attachedDetails &&
      expectedPackage &&
      attachedDetails.name === expectedPackage.name &&
      attachedDetails.version === expectedPackage.version &&
      matchingResponse,
    );
    const readback = matchingResponse ?? nextResponses.at(-1) ?? null;
    const nextAssignmentMatches = Boolean(
      nextCalls.length === 1 &&
      nextFiles.length === 1 &&
      nextFiles[0] === ref &&
      nextResults.length === 1 &&
      nextResult?.isError === false &&
      nextResultText.includes(`Session: ${next.edge.identity?.piSessionId}`) &&
      nextResultText.includes(`Request: ${next.edge.identity?.requestId}`),
    );
    return {
      intermediate: {
        sessionId: implementer.child.id,
        sessionPath: relative(ctx.paths.piSessions, implementer.child.path),
        requestId: assignmentRequestId ?? null,
        mailbox: intermediateMailbox,
      },
      scout: {
        sessionId: scoutIdentity?.piSessionId ?? null,
        sessionPath: scout.child ? relative(ctx.paths.piSessions, scout.child.path) : null,
        requestId: scoutIdentity?.requestId ?? null,
        mailbox: scoutMailbox,
      },
      scoutReference: {
        ref,
        canonicalRef,
        receiptCount: receipts.length,
        receiptIndex: receipt?.index ?? null,
        receiptMatches,
        referenceMatches,
        artifact,
        valid: Boolean(referenceMatches && artifactValid),
      },
      attachHandoff: { callCount: attachCalls.length, calls, selectionMatches },
      ownerImport: {
        receiptCount: ownerReceipts.length,
        status:
          ownerReceipts.length === 1 &&
          ["completed", "failed"].includes(ownerReceipts[0].details?.status)
            ? ownerReceipts[0].details.status
            : "unknown",
        forwardableRefs: forwardableRefs.slice(0, 4),
        importedBindings: importedBindings.slice(0, 4),
        successfullyImported: ownerImportMatches,
      },
      nextAgent: {
        sessionId: next.child?.id ?? next.edge.identity?.piSessionId ?? null,
        sessionPath: next.child ? relative(ctx.paths.piSessions, next.child.path) : null,
        requestId: next.edge.identity?.requestId ?? null,
        callCount: nextCalls.length,
        callId: nextCall?.call.id ?? null,
        files: nextFiles.slice(0, 4),
        correlatedResultCount: nextResults.length,
        assignmentMatches: nextAssignmentMatches,
        mailbox: mailboxEvidence(next),
        artifact: {
          ref,
          canonicalRef,
          attachmentCount: attachedArtifacts.length,
          received: attachedArtifacts.length === 1,
          attachedPackage: attachedDetails
            ? { name: attachedDetails.name, version: attachedDetails.version }
            : null,
          provenanceMatches: attachedArtifact?.provenanceMatches === true,
          readback: readback ? { name: readback.name, version: readback.version } : null,
          responseMatchesArtifact,
        },
      },
    };
  };
  const handoffEvidence = await captureHandoff();
  const deliver = (parentContents, edge) => {
    if (!edge?.identity) return { state: "unknown", terminalStatus: "unknown" };
    const entries = sessionEntries(parentContents);
    const ownerSessionId = entries.find((entry) => entry.type === "session")?.id;
    const receipts = correlatedAgentReceipts(entries, edge.identity, ownerSessionId);
    return {
      state: receipts.length === 1 ? "observed" : receipts.length ? "ambiguous" : "not_observed",
      terminalStatus:
        edge.terminalStatus !== "unknown"
          ? edge.terminalStatus
          : receipts.length === 1 && ["completed", "failed"].includes(receipts[0].details?.status)
            ? receipts[0].details.status
            : "unknown",
    };
  };
  const rootReceipt = deliver(rootContents, implementer.edge);
  const implementerReceipt = implementer.child
    ? deliver(implementer.child.contents, scout.edge)
    : { state: "unknown", terminalStatus: "unknown" };
  const completionMarker = Boolean(
    assistantResultForSession(
      { contents: rootContents },
      ctx.initialPrompt,
      `PI_HERDSMAN_SMOKE_OK ${ctx.expectedPackage}`,
    ),
  );
  let firstUnverifiedBoundary = "none_observed";
  if (implementer.edge.delegation !== "accepted") firstUnverifiedBoundary = "root_to_implementer";
  else if (rootReceipt.state === "observed") {
    if (!completionMarker) firstUnverifiedBoundary = "root_completion";
  } else if (implementer.edge.terminalResult === "published")
    firstUnverifiedBoundary = "implementer_result_delivery";
  else if (implementer.edge.session !== "observed") firstUnverifiedBoundary = "implementer_session";
  else if (scout.edge?.delegation !== "accepted") firstUnverifiedBoundary = "implementer_to_scout";
  else if (implementerReceipt.state === "observed")
    firstUnverifiedBoundary = "implementer_result_delivery";
  else if (scout.edge.terminalResult === "published")
    firstUnverifiedBoundary = "scout_result_delivery";
  else if (scout.edge.session !== "observed") firstUnverifiedBoundary = "scout_session";
  else if (implementerReceipt.state !== "observed")
    firstUnverifiedBoundary = "scout_result_delivery";
  else firstUnverifiedBoundary = "implementer_result_delivery";
  return {
    coreDelegation: {
      rootToImplementer: {
        delegation: implementer.edge.delegation,
        session: implementer.edge.session,
        terminalResult:
          rootReceipt.state === "observed" ? "delivered" : implementer.edge.terminalResult,
        terminalStatus: rootReceipt.terminalStatus ?? implementer.edge.terminalStatus,
        resultDelivered: rootReceipt.state,
      },
      rootCompletionMarker: completionMarker,
      implementerToScout: scout.edge
        ? {
            delegation: scout.edge.delegation,
            session: scout.edge.session,
            terminalResult:
              implementerReceipt.state === "observed" ? "delivered" : scout.edge.terminalResult,
            terminalStatus: implementerReceipt.terminalStatus ?? scout.edge.terminalStatus,
            resultDelivered: implementerReceipt.state,
          }
        : {
            delegation: "unknown",
            session: "unknown",
            terminalResult: "unknown",
            terminalStatus: "unknown",
            resultDelivered: "unknown",
          },
      firstUnverifiedBoundary,
    },
    coreHandoff: handoffEvidence,
  };
}

// Only the first ordinary Lead turn has a unique, history-free request here.
export async function initialCoreEvidence(error, readLead, cwd) {
  if (error.reason !== "fixture-tool-unavailable" || error.cause?.initialLead !== true)
    return undefined;
  try {
    const { contents, id } = await readLead();
    const [header, ...entries] = contents
      .trimEnd()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    if (
      header.type !== "session" ||
      header.cwd !== cwd ||
      typeof id !== "string" ||
      !id ||
      header.id !== id ||
      entries.some((entry) => !entry.type || entry.type === "session")
    )
      return undefined;
    const messages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message);
    const first = messages.findIndex((message) => message.role !== "system");
    const user = messages[first];
    if (
      first < 1 ||
      user.role !== "user" ||
      messageText(user.content) !== herdrCoreCases[0].prompt ||
      messages.length > first + 2 ||
      messages
        .slice(first + 1)
        .some((message) => message.role !== "assistant" || message.stopReason !== "error")
    )
      return undefined;
    const systems = messages.slice(0, first);
    for (const message of systems) {
      for (const delta of [message.toolsAdded, message.toolsRemoved]) {
        if (
          delta !== undefined &&
          (!Array.isArray(delta) || delta.some((tool) => typeof tool?.name !== "string"))
        )
          return undefined;
      }
    }
    const current = getCurrentSystemMessage(
      systems.map((message) => ({ ...message, content: "" })),
    );
    const section = (value) => {
      if (
        !current ||
        systems.some(
          ({ sections }) =>
            sections !== undefined &&
            (!sections || typeof sections !== "object" || Array.isArray(sections)),
        )
      )
        return "unknown";
      if (value === undefined) return "absent";
      return typeof value === "string" && value.trim() ? "present" : "unknown";
    };
    // Pi appends before_agent_start errors before the user entry, alongside startup errors.
    const beforeUser = new Set();
    const afterUser = new Set();
    let errors = beforeUser;
    let checkpoint = "absent";
    let beforeCheckpoint;
    for (const entry of entries) {
      if (entry.type === "message" && entry.message === user) errors = afterUser;
      if (entry.type === "message" && entry.message.role === "assistant") break;
      if (entry.type !== "custom") continue;
      const { customType, data } = entry;
      if (customType === "pi-herdsman-lead-execution") {
        const unique = errors === beforeUser && checkpoint === "absent";
        checkpoint = "unknown";
        beforeCheckpoint = undefined;
        if (unique) {
          try {
            const { sessionLeadExecutionState } = await import("../extension/lead-runtime.ts");
            checkpoint = sessionLeadExecutionState([entry], id)?.mode ?? "unknown";
            if (checkpoint !== "unknown") beforeCheckpoint = [...beforeUser];
          } catch {
            // An invalid checkpoint must not suppress the independent Pi declaration.
          }
        }
      }
      if (customType === "pi_herdsman_role_error") errors.add("role");
      if (customType === "pi_herdsman_state_error") errors.add("state");
      if (customType === "pi_herdsman_definition_error") {
        const text = typeof data?.error === "string" ? data.error : "";
        if (
          /^Error: (?:Cannot resolve private repository |Invalid Git common-directory result for )/u.test(
            text,
          )
        )
          errors.add("definition-git");
        else if (/^Error: lead definition (?:flexible|orchestrator)-lead not found$/u.test(text))
          errors.add("definition-missing");
        else errors.add("definition-other");
      }
    }
    return {
      declaration: current?.toolsAdded?.some((tool) => tool.name === "delegate_agent")
        ? "present"
        : "absent",
      checkpoint,
      profile: section(current?.sections?.pi_herdsman_lead_execution),
      roster: section(current?.sections?.agent_definitions),
      beforeCheckpoint,
      beforeUser: [...beforeUser],
      afterUser: [...afterUser],
    };
  } catch {
    return undefined;
  }
}

function summarizeSession(contents) {
  const entries = sessionEntries(contents);
  const header = entries.find((entry) => entry.type === "session");
  const tools = new Set();
  const messages = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message ?? {};
    for (const tool of message.toolsAdded ?? []) if (tool.name) tools.add(tool.name);
    const text = messageText(message.content);
    const calls = Array.isArray(message.content)
      ? message.content.filter((block) => block?.type === "toolCall").map((block) => block.name)
      : [];
    if (message.role === "system" && typeof message.sections?.tools === "string") {
      for (const [, name] of message.sections.tools.matchAll(/^\s*-\s+([\w-]+):/gm))
        tools.add(name);
    }
    if (message.role !== "system" || calls.length || text)
      messages.push({
        role: message.role,
        stopReason: message.stopReason,
        errorMessage:
          typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 500) : undefined,
        toolName: message.toolName,
        isError: message.isError,
        tools: calls,
        text: text.slice(0, 500),
      });
  }
  return {
    session: header ? { id: header.id, cwd: header.cwd } : null,
    tools: [...tools].slice(0, 100),
    recentMessages: messages.slice(-16),
  };
}

async function run(file, args, options = {}) {
  return execFileAsync(file, args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 30_000,
    ...options,
  });
}

function protocolError(message) {
  const error = new Error(message);
  error.code = "SMOKE_PROTOCOL";
  throw error;
}

export function parseHerdrOutput(stdout, args) {
  let value;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    protocolError(`herdr ${args.slice(0, 2).join(" ")} returned malformed JSON`);
  }
  if (args[0] === "status" && args[1] === "--json") return value;
  // Session JSON is emitted by the CLI rather than the API response envelope.
  if (args[0] === "session" && args.at(-1) === "--json") return value;
  if (
    !value ||
    typeof value !== "object" ||
    !Object.hasOwn(value, "id") ||
    !Object.hasOwn(value, "result")
  )
    protocolError(`herdr ${args.slice(0, 2).join(" ")} returned no result envelope`);
  return value.result;
}

async function herdr(args, options = {}) {
  const { stdout } = await run("herdr", args, options);
  return parseHerdrOutput(stdout, args);
}

async function tryHerdr(args, options = {}) {
  try {
    return { ok: true, value: await herdr(args, options) };
  } catch (error) {
    if (error?.code === "SMOKE_PROTOCOL") throw error;
    return {
      ok: false,
      error: error?.message ?? String(error),
      herdrCode: herdrErrorCode(error),
    };
  }
}

export function herdrErrorCode(error) {
  try {
    const value = JSON.parse(String(error?.stderr ?? "").trim());
    return typeof value?.error?.code === "string" ? value.error.code : undefined;
  } catch {
    return undefined;
  }
}

export async function classifyOldExecution(snapshot, target, inspect) {
  if (!Array.isArray(snapshot?.agents) || !Array.isArray(snapshot?.panes)) return "unknown";
  const matches = (entry) =>
    entry?.pane_id === target.paneId ||
    (entry?.agent_session?.kind === "id" && entry.agent_session.value === target.sessionId) ||
    (entry?.agent_session?.kind === "path" &&
      typeof entry.agent_session.value === "string" &&
      resolve(entry.agent_session.value) === target.sessionPath);
  const matchingEntries = [...snapshot.agents, ...snapshot.panes].filter(matches);
  if (matchingEntries.some((entry) => typeof entry.pane_id !== "string" || !entry.pane_id))
    return "unknown";
  const paneIds = new Set([target.paneId, ...matchingEntries.map((entry) => entry.pane_id)]);
  let uncertain = false;
  for (const paneId of paneIds) {
    const state = await inspect(paneId);
    if (state === "active") return "active";
    if (state !== "clear") uncertain = true;
  }
  return uncertain ? "unknown" : "quiescent";
}

export function candidateStartObservationError(observed, paneId) {
  if (observed.ok) return undefined;
  if (observed.herdrCode === "pane_not_found")
    throw new Error(`candidate pane ${paneId} disappeared`);
  return { done: false, observationError: observed.error };
}

export function requireTestedBaseline(name, actualVersion, baselineVersion) {
  const parse = (version, kind) => {
    const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match)
      throw new Error(
        kind === "baseline"
          ? `smoke: invalid ${name} tested baseline: ${version}`
          : `smoke: invalid ${name} version: ${version}`,
      );
    return match.slice(1).map(Number);
  };
  const actual = parse(actualVersion, "actual");
  const minimum = parse(baselineVersion, "baseline");
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) {
      if (actual[i] < minimum[i])
        throw new Error(
          `smoke: ${name} ${actualVersion} is below tested baseline ${baselineVersion}`,
        );
      return;
    }
  }
}

export async function preflight(pkg, runCommand = run) {
  const nodeEngine = pkg?.engines?.node;
  const nodeBaseline =
    typeof nodeEngine === "string" ? /^>=(\d+\.\d+\.\d+)$/.exec(nodeEngine)?.[1] : undefined;
  const piBaseline = pkg?.piHerdsman?.runtime?.pi;
  const herdrBaseline = pkg?.piHerdsman?.runtime?.herdr?.version;
  requireTestedBaseline("Node", process.versions.node, nodeBaseline);
  const [piExecutable, ...piArgs] = worktreePiCommand(["--version"]);
  const [{ stdout: piVersion }, { stdout: herdrVersion }] = await Promise.all([
    runCommand(piExecutable, piArgs, { timeout: OBSERVATION_TIMEOUT_MS }),
    runCommand("herdr", ["--version"], { timeout: OBSERVATION_TIMEOUT_MS }),
  ]);
  const actualPiVersion = piVersion.trim();
  requireTestedBaseline("Pi", actualPiVersion, piBaseline);
  const actualHerdrVersion = herdrVersion.trim().replace(/^herdr\s+v?/, "");
  requireTestedBaseline("Herdr", actualHerdrVersion, herdrBaseline);
  return { piVersion: actualPiVersion, herdrVersion: actualHerdrVersion };
}

export async function startParent(
  paths,
  owned,
  {
    spawnProcess = spawn,
    tryHerdrCommand = tryHerdr,
    wait = waitForEvidence,
    baseEnv = process.env,
  } = {},
) {
  const name = `phs-${randomUUID().slice(0, 12)}`;
  nestedHerdrApiSocketPath(paths, name);
  const env = parentControlEnv(baseEnv, paths, name);
  const server = spawnProcess("herdr", ["--session", name, "server"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const parent = { name, server, env, stderr: "" };
  owned.parent = parent;
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", (chunk) => {
    parent.stderr = `${parent.stderr}${chunk}`.slice(-8_192);
  });
  server.on("error", (error) => {
    parent.spawnError = error;
  });
  server.on("exit", (code, signal) => {
    parent.exit = { code, signal };
  });
  await wait(
    { stage: "parent-herdr-ready" },
    "parent-herdr-ready",
    async () => {
      if (parent.spawnError) throw parent.spawnError;
      if (parent.exit)
        throw new Error(`owned Herdr server exited (${JSON.stringify(parent.exit)})`);
      const result = await tryHerdrCommand(["status", "--json"], {
        env,
        timeout: OBSERVATION_TIMEOUT_MS,
      });
      if (!result.ok) return { done: false, observationError: result.error };
      if (!result.value?.server?.running)
        return {
          done: false,
          observationError: "owned Herdr server is not running",
        };
      if (!result.value.server.compatible)
        throw new Error("owned Herdr client/server are incompatible");
      assert.equal(result.value.server.session, name);
      assert.equal(
        resolve(result.value.server.socket),
        resolve(nestedHerdrApiSocketPath(paths, name)),
        "owned Herdr server selected an unexpected socket",
      );
      return { done: true, value: result.value };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 150 },
  );
  return { name, env };
}

export async function createParentWorkspace(paths, parent, owned, cwd, herdrCommand = herdr) {
  const created = await herdrCommand(
    ["workspace", "create", "--cwd", cwd, "--label", "pi-herdsman-smoke", "--no-focus"],
    { env: parent.env, timeout: OBSERVATION_TIMEOUT_MS },
  );
  const workspaceId = created?.workspace?.workspace_id;
  const paneId = created?.root_pane?.pane_id;
  assert.ok(workspaceId && paneId, "Herdr workspace create omitted owned IDs");
  owned.parent.workspaceId = workspaceId;
  owned.parent.rootPaneId = paneId;
  const observed = await herdrCommand(["workspace", "get", workspaceId], {
    env: parent.env,
    timeout: OBSERVATION_TIMEOUT_MS,
  });
  assert.equal(observed?.workspace?.workspace_id, workspaceId);
  return workspaceId;
}

async function preflightParent(pkg, parentEnv) {
  const status = await herdr(["status", "--json"], {
    env: parentEnv,
    timeout: OBSERVATION_TIMEOUT_MS,
  });
  if (!status?.server?.running) throw new Error("Herdr server is not running");
  if (!status?.server?.compatible) throw new Error("Herdr client/server are incompatible");
  const herdrClientVersion = status.client?.version;
  if (typeof herdrClientVersion !== "string")
    throw new Error("Herdr client version is unavailable or invalid");
  requireTestedBaseline("Herdr", herdrClientVersion, pkg.piHerdsman.runtime.herdr.version);
  return { herdrClientVersion };
}

async function createIsolation(parent = "/tmp") {
  const root = await mkdtemp(join(await realpath(parent), "phs-"));
  const paths = {
    root,
    xdgConfig: join(root, "xdg-config"),
    xdgState: join(root, "xdg-state"),
    herdrConfig: join(root, "herdr.toml"),
    piAgent: join(root, "pi-agent"),
    piSessions: join(root, "pi-sessions"),
    herdrStateExtension: join(root, "pi-agent", "extensions", "herdr-agent-state.ts"),
    authLink: join(root, "pi-agent", "auth.json"),
  };
  try {
    await Promise.all([
      mkdir(paths.xdgConfig, { recursive: true }),
      mkdir(paths.xdgState, { recursive: true }),
      mkdir(join(paths.piAgent, "extensions"), { recursive: true }),
      mkdir(paths.piSessions, { recursive: true }),
    ]);
    await writeFile(
      paths.herdrConfig,
      "onboarding = false\n[ui.sound]\nenabled = false\n[experimental]\nallow_nested = true\n",
    );
    return paths;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export function preparePi(paths, model, execute = run) {
  const env = isolatedEnv(process.env, paths);
  return preparePiAuth(paths.authLink, model, (args) =>
    execute("pi", args, { env, stdio: ["ignore", "ignore", "ignore"] }),
  );
}

export async function prepareFauxAgentOverlays(paths, extensionPath, names, execution = "") {
  const agents = join(paths.piAgent, "agents");
  await mkdir(agents, { recursive: true });
  for (const name of names) {
    await writeFile(
      join(agents, `${name}.md`),
      `---\nname: ${name}\n${execution}extensions: [${JSON.stringify(`+${extensionPath}`)}]\n---\n`,
      { flag: "wx" },
    );
  }
}

async function prepareHerdr(paths, baseEnv = process.env) {
  const env = isolatedEnv(baseEnv, paths);
  await run("herdr", ["config", "check"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  await run("herdr", ["integration", "install", "pi"], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  await access(paths.herdrStateExtension);
}

async function startNestedHerdr(
  paths,
  owned,
  parentEnv,
  primaryCheckoutPath,
  managerRecoveryDiagnostics,
) {
  const id = randomUUID().slice(0, 12);
  const sessionName = `phs-${id}`;
  owned.sessionName = sessionName;
  nestedHerdrApiSocketPath(paths, sessionName);
  const host = await herdr(
    [
      "tab",
      "create",
      "--workspace",
      parentEnv.HERDR_WORKSPACE_ID,
      "--cwd",
      primaryCheckoutPath,
      "--label",
      `smoke-${id}`,
      "--no-focus",
      "--env",
      `HERDR_CONFIG_PATH=${paths.herdrConfig}`,
      "--env",
      `XDG_CONFIG_HOME=${paths.xdgConfig}`,
      "--env",
      `XDG_STATE_HOME=${paths.xdgState}`,
      "--env",
      `PI_CODING_AGENT_DIR=${paths.piAgent}`,
      "--env",
      `PI_CODING_AGENT_SESSION_DIR=${paths.piSessions}`,
      ...(managerRecoveryDiagnostics ? ["--env", "PI_HERDSMAN_MANAGER_DIAGNOSTICS=1"] : []),
    ],
    { env: parentEnv },
  );
  const result = host;
  owned.hostTabId = result.tab?.tab_id;
  owned.hostPaneId = result.root_pane?.pane_id;
  assert.ok(owned.hostTabId && owned.hostPaneId, "Herdr tab response omitted owned IDs");
  owned.sessionName = sessionName;
  await run(
    "herdr",
    [
      "pane",
      "run",
      owned.hostPaneId,
      shellCommand([
        process.execPath,
        join(repoRoot, "scripts", "smoke.mjs"),
        "--nested-host",
        sessionName,
        paths.root,
      ]),
    ],
    { env: parentEnv },
  ).catch((error) => {
    throw new Error(`could not launch nested host: ${error.message}`);
  });
}

function nestedHost(args) {
  const [sessionName, root] = args;
  if (!sessionName || !root) throw new Error("nested host requires a session and temp root");
  const paths = {
    root,
    xdgConfig: join(root, "xdg-config"),
    xdgState: join(root, "xdg-state"),
    herdrConfig: join(root, "herdr.toml"),
    piAgent: join(root, "pi-agent"),
    piSessions: join(root, "pi-sessions"),
  };
  const result = spawnSync("herdr", ["--session", sessionName], {
    env: isolatedEnv(process.env, paths),
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}

async function nestedCommand(ctx, args) {
  return herdr(args, {
    env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
  });
}

export async function nestedPaneInput(ctx, args, execute = run, options = {}) {
  return execute("herdr", args, {
    env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
    ...options,
  });
}

export async function nestedPaneText(ctx, paneId, source, execute = run) {
  const { stdout } = await nestedPaneInput(
    ctx,
    ["pane", "read", paneId, "--source", source, "--lines", "120"],
    execute,
    { timeout: OBSERVATION_TIMEOUT_MS },
  );
  return stdout;
}

export async function submitPaneCommand(ctx, paneId, command, execute = run) {
  return nestedPaneInput(ctx, ["pane", "run", paneId, command], execute);
}

async function tryNestedCommand(ctx, args) {
  return tryHerdr(args, {
    env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
    timeout: OBSERVATION_TIMEOUT_MS,
  });
}

export async function promptContinuationRoot(
  ctx,
  wait = waitForEvidence,
  list = tryNestedCommand,
  prompt = nestedCommand,
) {
  try {
    await wait(
      ctx,
      "continuation-root-ready",
      async () => {
        const result = await list(ctx, ["agent", "list"]);
        if (!result.ok) return { done: false, observationError: result.error };
        const agent = (result.value.agents ?? []).find((item) => item.pane_id === ctx.rootPaneId);
        return {
          done:
            typeof agent?.agent_session?.value === "string" &&
            agent.agent_session.value.trim().length > 0 &&
            ["idle", "done"].includes(agent.agent_status),
          progress: {
            registered: !!agent,
            hasSession: typeof agent?.agent_session?.value === "string",
            status: agent?.agent_status,
          },
        };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
  } catch (error) {
    if (error.code !== "SMOKE_TIMEOUT" && error.code !== "SMOKE_STALLED") throw error;
    const [terminal, process] = await Promise.allSettled([
      nestedPaneText(ctx, ctx.rootPaneId, "recent-unwrapped"),
      tryNestedCommand(ctx, ["pane", "process-info", "--pane", ctx.rootPaneId]),
    ]);
    const terminalText = terminal.status === "fulfilled" ? terminal.value : "";
    const processInfo =
      process.status === "fulfilled" && process.value.ok ? process.value.value?.process_info : null;
    const lines = sanitizeManagerBootstrapText(terminalText, ctx)
      .split("\n")
      .slice(-40)
      .map((line) => line.slice(0, 300));
    error.smoke.lastEvidence = {
      ...error.smoke.lastEvidence,
      paneRecentOutput: lines,
      processInfo: {
        observed: !!processInfo,
        argvPresent: (processInfo?.foreground_processes ?? []).some(
          (item) => Array.isArray(item.argv) && item.argv.length > 0,
        ),
      },
    };
    throw error;
  }
  await prompt(ctx, ["agent", "prompt", ctx.rootPaneId, ctx.initialPrompt]);
}

async function waitForNestedHerdr(ctx, stage = "nested-herdr-ready") {
  return waitForEvidence(
    ctx,
    stage,
    async () => {
      const result = await tryNestedCommand(ctx, ["pane", "list"]);
      return result.ok
        ? { done: true, value: result.value }
        : { done: false, observationError: result.error };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 150 },
  );
}

export function requireNestedHerdrServer(status, sessionName, baseline) {
  assert.equal(status?.server?.running, true, "nested Herdr server is not running");
  assert.equal(status.server.session, sessionName, "nested Herdr session mismatch");
  assert.equal(status.server.compatible, true, "nested Herdr client/server incompatible");

  requireTestedBaseline("Herdr server", status.server.version, baseline);

  return status.server.version;
}

async function startCandidate(ctx) {
  assert.ok(isAbsolute(ctx.candidateExtension), "candidate extension path must be absolute");
  assert.equal(
    ctx.herdrStateExtension,
    join(ctx.paths.piAgent, "extensions", "herdr-agent-state.ts"),
  );
  assert.ok(isAbsolute(ctx.herdrStateExtension), "Herdr state extension path must be absolute");
  await Promise.all([
    access(ctx.candidateExtension),
    access(ctx.herdrStateExtension),
    ...(ctx.simulatedProviderExtension ? [access(ctx.simulatedProviderExtension)] : []),
    ...(ctx.chiefTreeProbeExtension ? [access(ctx.chiefTreeProbeExtension)] : []),
  ]);
  const panes = await nestedCommand(ctx, ["pane", "list"]);
  assert.ok(Array.isArray(panes.panes), "Herdr pane list result is malformed");
  const pane = panes.panes.find((item) => resolve(item.cwd ?? "") === ctx.rootCwd);
  const paneId = pane?.pane_id;
  assert.ok(paneId, "nested primary pane ID was not found");
  assert.ok(pane.workspace_id, "nested primary workspace ID was not found");
  ctx.rootWorkspaceId = pane.workspace_id;
  assert.equal(resolve(pane.cwd), ctx.rootCwd);
  ctx.rootPaneId = paneId;
  const prompt = ctx.scenario === "continuation" ? undefined : ctx.initialPrompt;
  assert.ok(
    prompt === undefined || typeof prompt === "string",
    "candidate initial prompt must be a string when present",
  );
  const args = candidateArgs({
    candidateExtension: ctx.candidateExtension,
    herdrStateExtension: ctx.herdrStateExtension,
    ...(ctx.simulatedProviderExtension
      ? { simulatedProviderExtension: ctx.simulatedProviderExtension }
      : {}),
    ...(ctx.chiefTreeProbeExtension
      ? { chiefTreeProbeExtension: ctx.chiefTreeProbeExtension }
      : {}),
    model: ctx.model,
  });
  if (ctx.scenario === "role-switching") args.push("--extension", "builtin:codemode");
  let candidateCommand = worktreePiCommand([...args, ...(prompt === undefined ? [] : [prompt])]);
  if (ctx.scenario === "manager-bootstrap") {
    const diagnosticDir = join(ctx.paths.root, "manager-bootstrap-diagnostics");
    await mkdir(diagnosticDir, { recursive: true });
    ctx.managerBootstrapDiagnosticsPaths = {
      start: join(diagnosticDir, "candidate-start.json"),
      exit: join(diagnosticDir, "candidate-exit.txt"),
      stderr: join(diagnosticDir, "candidate-stderr.log"),
      gitTrace: join(diagnosticDir, "git-trace.jsonl"),
    };
    const quote = (value) => shellCommand([value]);
    const wrapper = join(diagnosticDir, "run-candidate.sh");
    await writeFile(
      wrapper,
      `#!/bin/sh\numask 077\nprintf '{"pid":"%s"}\\n' "$$" > ${quote(ctx.managerBootstrapDiagnosticsPaths.start)}\nexport GIT_TRACE2_EVENT=${quote(ctx.managerBootstrapDiagnosticsPaths.gitTrace)}\n"$@" 2> ${quote(ctx.managerBootstrapDiagnosticsPaths.stderr)}\nstatus=$?\nprintf '%s\\n' "$status" > ${quote(ctx.managerBootstrapDiagnosticsPaths.exit)}\nexit "$status"\n`,
      { mode: 0o700, flag: "wx" },
    );
    candidateCommand = [wrapper, ...candidateCommand];
  }
  await run("herdr", ["pane", "run", paneId, rootCandidateCommand(candidateCommand)], {
    env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
  });
  const simulatedHerdrTui = ctx.scenario === "herdr-tui" && ctx.simulated;

  const observeStart = candidateStartObserver(ctx);
  const started = await waitForEvidence(
    ctx,
    "candidate-start",
    async () => {
      const observed = await observeCandidatePane(ctx, paneId);
      if (!observed.ok) observeStart();
      const observationError = candidateStartObservationError(observed, paneId);
      if (observationError) return observationError;
      const matches = candidateProcess(
        observed.value,
        ctx.candidateExtension,
        ctx.herdrStateExtension,
      );
      const inspection = await inspectPaneProcesses(
        [paneId],
        null,
        async () => observed.value,
        ctx.candidateExtension,
        ctx.herdrStateExtension,
        "candidate-start",
      );

      if (matches.length > 0 && ctx.scenario === "herdr-tui")
        ctx.coreCandidateStartRecords = sanitizedProcessRecords(inspection.records);
      const root =
        matches.length === 1 && Number.isSafeInteger(matches[0].pid) && matches[0].pid > 0
          ? { paneId, pid: matches[0].pid }
          : null;
      return {
        done: simulatedHerdrTui ? !!root : matches.length > 0,
        value: simulatedHerdrTui ? root : paneId,
        progress: observeStart(inspection.records, matches),
        evidence: {
          processRecords: sanitizedProcessRecords(inspection.records),
        },
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  if (simulatedHerdrTui) ctx.coreRootProcess = started;
  return paneId;
}

function corePrompt(expected) {
  return `Delegate this task to one implementer.\n\nDo not read package.json yourself. The implementer must delegate exactly one scout to read package.json and determine its exact "name" and "version", explicitly select the Scout result for the implementer's completion, and return that result to you. Then delegate one next Agent with the exact forwardable Scout result in the files argument; it must verify the attached evidence and reply with exactly one JSON object containing the package "name" and "version" as strings, with no prose.\n\nWhen the next Agent reports the result, output exactly:\n\nPI_HERDSMAN_SMOKE_OK ${expected}\n\nDo not output that marker before the next Agent verifies the attached evidence.`;
}

const DEEP_CHAIN_DEPTH = 4;
const DEEP_CHAIN_MARKER = "PI_HERDSMAN_DEEP_CHAIN_OK";
const DEEP_CHAIN_RESULT = "L1:L2:L3:L4:SMOKE_DEEP_LEAF";

function deepChainPrompt() {
  return `SMOKE_DEEP_ROOT: delegate exactly one Agent, definition smoke-deep-1 with label smoke-deep-1. Its task is to delegate smoke-deep-2, which delegates smoke-deep-3, which delegates smoke-deep-4. When the chain's result reaches you, output exactly:\n\n${DEEP_CHAIN_MARKER} ${DEEP_CHAIN_RESULT}\n\nDo not output that marker before the delegated Agent reports.`;
}

function continuationPrompt() {
  return `Delegate exactly one bounded task to an implementer: read package.json, remember its exact package name, and return only CONTINUATION_FIRST_DONE. After that result reaches you, output exactly PI_HERDSMAN_CONTINUATION_FIRST. Do not read package.json yourself.`;
}

export function managerRecoveryFreshPrompt(branch) {
  return `Use delegate_work exactly once to start new project work. Set its \`task\` argument to the delegated task below and its \`branch\` argument to exactly ${branch}. Omit \`base\` and \`files\`.\n\nThe delegated task is:\n- do not modify any files;\n- immediately call message_manager with exactly MANAGER_RECOVERY_READY;\n- then end the turn and wait for further instruction.\n\nManager handshake: after delegate_work returns, end this turn immediately. Do not call any other tool, output any recovery marker, or send any message_staff. Wait until the exact MANAGER_RECOVERY_READY message from this Lead is delivered into your conversation; do not infer delivery from the delegate result, a Lead transcript, or other evidence. Only after that delivered message, reply exactly PI_HERDSMAN_MANAGER_RECOVERY_READY and end the turn.`;
}

export function terminalFailureEvidence(contents, branch, sessionId) {
  const entries = sessionEntries(contents);
  const reports = projectMessageEntries(contents, branch, sessionId);
  const failures = reports.filter((entry) =>
    /Lead model execution failed|Lead execution settled without verified completion/.test(
      String(entry.content),
    ),
  );
  const success = reports.some((entry) =>
    /Project complete|execution completed successfully/i.test(String(entry.content)),
  );
  const toolCalls = entries.flatMap((entry) =>
    entry.message?.role === "assistant" && Array.isArray(entry.message.content)
      ? entry.message.content.filter((part) => part.type === "toolCall")
      : [],
  );
  return {
    executionFailures: failures.length,
    logicalReports: reports.length,
    actionable:
      failures.length === 1 && /inspect|unresolved|failed/i.test(String(failures[0].content)),
    successHandoff: success,
    toolCalls: toolCalls.length,
    toolNames: toolCalls.map((part) => part.name),
  };
}

export function matchPiProvenance(
  records,
  sessionId,
  paneId,
  foregroundProcesses,
  expectedModel,
  requireAgentDefinitions,
  expectedPiVersion,
) {
  try {
    const matches = records.filter((record) => record.sessionId === sessionId);
    assert.equal(matches.length, 1, `expected one provenance row for ${sessionId}`);
    const [record] = matches;
    assert.equal(record.packageName, "@earendil-works/pi-coding-agent");
    assert.equal(
      record.piVersion,
      expectedPiVersion,
      `smoke: executing Pi ${record.piVersion} differs from pinned Pi ${expectedPiVersion}`,
    );
    assert.equal(record.model, expectedModel);
    assert.equal(record.hasAgentDefinitions, requireAgentDefinitions);
    const processes = foregroundProcesses.filter((process) => process.pid === record.pid);
    assert.equal(processes.length, 1, `expected one foreground PID match in pane ${paneId}`);
    assert.ok(Number.isSafeInteger(record.pid) && record.pid > 0);
    return { paneId, pid: record.pid, sessionId, piVersion: record.piVersion };
  } catch (error) {
    error.code = "SMOKE_EVIDENCE";
    throw error;
  }
}

export function assertContinuationFauxEvidence(
  sessionStarts,
  provenance,
  sessionId,
  pids,
  metadata,
) {
  assert.equal(pids.length, 2, "expected two continuation generation PIDs");
  assert.notEqual(pids[0], pids[1], "continuation generations must use distinct PIDs");
  const expected = [
    ["smoke-faux/continuation-first", "low"],
    ["smoke-faux/continuation", "medium"],
  ];
  const generations = pids.map((pid, index) => {
    const start = sessionStarts.find(
      (record) => record.sessionId === sessionId && record.pid === pid,
    );
    assert.ok(start, "missing faux session_start evidence");
    const request = provenance.find(
      (record) => record.sessionId === sessionId && record.pid === pid,
    );
    assert.ok(request, "missing faux continuation provider request");
    const invocation = [request.provider + "/" + request.model, request.reasoning];
    const live = [start.model, start.thinking];
    assert.deepEqual(invocation, live, "continuation provider and live execution settings differ");
    assert.deepEqual(
      metadata[index],
      live,
      "continuation Herdr metadata and live execution settings differ",
    );
    return { pid, argv: start.argv, live, invocation, metadata: metadata[index] };
  });
  assert.deepEqual(
    generations.map(({ live }) => live),
    expected,
    "continuation execution settings differ: " + JSON.stringify({ sessionId, generations }),
  );
  return generations;
}

export async function continuationExecutionEvidence({
  readJsonl,
  inspectPane,
  sessionId,
  paneId,
  expectedPiVersion,
  baselineStarts = 0,
  baselineProvenance = 0,
}) {
  // Pi writes its session start before provider execution. Observe in reverse
  // causal order, then inspect the pane only for a resolved generation.
  const scope = (records, baseline) =>
    records.slice(baseline).filter((record) => record.sessionId === sessionId);
  const rows = scope(await readJsonl("smoke-faux-provenance.jsonl"), baselineProvenance);
  const starts = scope(await readJsonl("smoke-faux-session-start.jsonl"), baselineStarts);
  const fail = (message) => {
    throw Object.assign(new Error(message), { code: "SMOKE_EVIDENCE" });
  };
  if (starts.length > 1) fail("continuation session-start generation is ambiguous");
  if (rows.length > 1) fail("continuation provider generation is ambiguous");
  const [start] = starts;
  const [provider] = rows;
  const evidence = { startObserved: !!start, providerObserved: !!provider };
  for (const record of [start, provider])
    if (record && (!Number.isSafeInteger(record.pid) || record.pid < 1))
      fail("continuation generation PID is invalid");
  if (!start || !provider) return evidence;
  if (start.pid !== provider.pid)
    fail("continuation provider and session-start identities conflict");
  const pane = await inspectPane();
  const { candidates } = pane;
  if (!candidates?.length) return { ...evidence, ...pane };
  if (candidates.length > 1) fail("continuation pane contains conflicting Pi processes");
  if (candidates[0].pid == null) return { ...evidence, ...pane };
  if (candidates[0].pid !== start.pid) fail("continuation pane contains conflicting Pi processes");
  return {
    ...evidence,
    candidates,
    execution: matchPiProvenance(
      rows,
      sessionId,
      paneId,
      candidates,
      provider.model,
      true,
      expectedPiVersion,
    ),
  };
}

export function rootFailureProvenance(contents, sessionId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(sessionId ?? ""))
    return null;
  try {
    const matches = contents
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((record) => record.sessionId === sessionId);
    if (matches.length !== 1) return null;
    const { pid, piVersion, packageName } = matches[0];
    if (
      packageName !== "@earendil-works/pi-coding-agent" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof piVersion !== "string" ||
      piVersion.length > 80 ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(piVersion)
    )
      return null;
    return { sessionId, pid, piVersion };
  } catch {
    return null;
  }
}

export function scenarioVersionProvenance(contents, sessionIds, expectedVersion) {
  const rows = contents
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return sessionIds.map((sessionId) => {
    const records = rows
      .filter((row) => row.sessionId === sessionId)
      .map((row) => rootFailureProvenance(JSON.stringify(row), sessionId));
    requireSmokeEvidence(records.every(Boolean), `invalid Pi provenance for ${sessionId}`);
    requireSmokeEvidence(
      records.length > 0 && new Set(records.map((record) => record.pid)).size === records.length,
      `missing unique Pi provenance for ${sessionId}`,
    );
    for (const provenance of records)
      requireSmokeEvidence(
        provenance.piVersion === expectedVersion,
        `executing Pi ${provenance.piVersion} differs from pinned Pi ${expectedVersion}`,
      );
    return records;
  });
}

export function managerHandoffLeadProcessProof(
  provenanceContents,
  sessionId,
  paneId,
  foregroundProcesses,
  expectedPiVersion,
) {
  const records = provenanceContents
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (!records.some((record) => record.sessionId === sessionId)) return null;
  return matchPiProvenance(
    records,
    sessionId,
    paneId,
    foregroundProcesses,
    "manager-handoff-lead",
    true,
    expectedPiVersion,
  );
}

export function requireSmokeEvidence(condition, message) {
  if (!condition) {
    const error = new Error(message);
    error.code = "SMOKE_EVIDENCE";
    throw error;
  }
}

export function verifyCoreProvenanceEvidence(ctx, provenance, sessionIds) {
  requireSmokeEvidence(
    provenance.length === sessionIds.size,
    "unexpected or duplicate herdr-tui provenance rows",
  );
  ctx.firstRequestVerified = true;
}

export function classifySmokeFailure(phase, error) {
  return phase === "setup"
    ? "SETUP_FAIL"
    : ["SMOKE_PROTOCOL", "SMOKE_EVIDENCE"].includes(error.code)
      ? "EVIDENCE_FAIL"
      : "SCENARIO_FAIL";
}

export function coreAgentDefinitionsExpectations(sessions, rootId) {
  return new Map(
    sessions.map(({ id, entries }) => [
      id,
      id === rootId ||
        entries.some(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "assistant" &&
            entry.message.content?.some(
              (part) => part.type === "toolCall" && part.name === "delegate_agent",
            ),
        ),
    ]),
  );
}

export function coreObservationReady({
  assistantResult,
  paneCount,
  rootProcess,
  rootSessionId,
  simulated,
  provenance = [],
  sessionIds = new Set(),
  observedPids = new Set(),
}) {
  if (!assistantResult || paneCount < 2 || !rootProcess) return false;
  if (!simulated) return true;
  if (!rootSessionId || !sessionIds.has(rootSessionId)) return false;
  const rootRows = provenance.filter((row) => row.sessionId === rootSessionId);
  if (!rootRows.length) return false;
  requireSmokeEvidence(
    rootRows.length === 1 && rootRows[0].pid === rootProcess.pid,
    "herdr-tui root provenance conflicts with verified startup identity",
  );
  return (
    sessionIds.size > 0 &&
    [...sessionIds].every((sessionId) => {
      const record = provenance.find((item) => item.sessionId === sessionId);
      return Number.isSafeInteger(record?.pid) && record.pid > 0 && observedPids.has(record.pid);
    })
  );
}

export function coreCorrelationSummary(provenanceObservation, observedPids, done) {
  const pids = [...observedPids].filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (!provenanceObservation)
    return {
      observedPids: pids.slice(0, 40),
      observedPidCount: pids.length,
      evaluated: false,
      ready: done,
    };
  const { provenance, sessionIds } = provenanceObservation;
  let matched = 0;
  for (const sessionId of sessionIds) {
    const record = provenance.find((item) => item.sessionId === sessionId);
    if (Number.isSafeInteger(record?.pid) && record.pid > 0 && observedPids.has(record.pid))
      matched++;
  }
  return {
    observedPids: pids.slice(0, 40),
    observedPidCount: pids.length,
    evaluated: true,
    sessionCount: sessionIds.size,
    provenanceCount: provenance.length,
    matchedCount: matched,
    ready: done,
  };
}

async function coreObservationProvenance(ctx) {
  const provenancePath = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "smoke-faux-provenance.jsonl",
  );
  let provenance = [];
  try {
    provenance = (await readFile(provenancePath, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const sessionFiles = (await readdir(ctx.paths.piSessions, { recursive: true })).filter((file) =>
    file.endsWith(".jsonl"),
  );
  const sessionIds = new Set();
  for (const file of sessionFiles) {
    const header = sessionEntries(await readFile(join(ctx.paths.piSessions, file), "utf8")).find(
      (entry) => entry.type === "session",
    );
    if (typeof header?.id === "string" && header.id) sessionIds.add(header.id);
  }
  return { provenance, sessionIds };
}

async function prepareTrustedFixtureWorktree(ctx, branch) {
  await nestedCommand(ctx, [
    "worktree",
    "create",
    "--cwd",
    ctx.rootCwd,
    "--branch",
    branch,
    "--base",
    "HEAD",
    "--no-focus",
  ]);
  const topology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const worktree = captureTerminalFailureWorktree(ctx, topology.worktrees ?? [], branch);
  assert.ok(worktree, "fixture worktree was not created");
  ctx.owned.managerWorktreeRetirementRequested = true;
  const trustStore = new ProjectTrustStore(ctx.paths.piAgent);
  trustStore.set(worktree.path, true);
  assert.equal(trustStore.get(worktree.path), true);
  assert.equal(trustStore.get(ctx.rootCwd), null);
  assert.equal(
    trustStore.getEntry(worktree.path)?.path,
    await realpath(worktree.path),
    "isolated trust entry must name the exact delegated worktree",
  );
  return worktree;
}

async function runTerminalFailureSmoke(ctx) {
  const branch = `herdsman/smoke-terminal-failure-${randomUUID()}`;
  const task = "Do not call tools or perform work. Wait for your first model response.";
  const providerPath = ctx.simulatedProviderExtension;
  const evidenceDir = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
  await mkdir(evidenceDir, { recursive: true });
  const attemptsPath = join(evidenceDir, "smoke-faux-attempts.jsonl");
  const settledPath = join(evidenceDir, "smoke-faux-settled.jsonl");
  const provenancePath = join(evidenceDir, "smoke-faux-provenance.jsonl");
  const definitionDir = join(ctx.rootCwd, ".pi", "coordinators", "leads");
  await mkdir(definitionDir, { recursive: true });
  await writeFile(
    join(definitionDir, "managed-lead.md"),
    `---\nname: managed-lead\nmodel: smoke-faux/terminal-error\nextensions: [${JSON.stringify(`+${providerPath}`)}]\n---\n`,
  );
  await writeFile(
    join(ctx.paths.piAgent, "settings.json"),
    JSON.stringify(
      {
        radiusIntroShown: true,
        retry: {
          enabled: true,
          maxRetries: 1,
          baseDelayMs: 1,
          maxAgentDelayMs: 1,
          provider: { maxRetries: 0 },
        },
      },
      null,
      2,
    ) + "\n",
  );
  await run("git", ["add", ".pi/coordinators/leads/managed-lead.md"], {
    cwd: ctx.rootCwd,
  });
  await run(
    "git",
    [
      "-c",
      "user.name=Herdsman Smoke",
      "-c",
      "user.email=smoke@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Configure isolated terminal failure Lead",
    ],
    { cwd: ctx.rootCwd },
  );
  ctx.owned.managerBranch = branch;
  ctx.owned.managerWorktreeRetirementRequested = true;
  ctx.terminalFailure = {
    branch,
    model: "smoke-faux/terminal-error",
    providerPath,
  };
  ctx.managerRecovery = { branch };
  await prepareTrustedFixtureWorktree(ctx, branch);
  const root = async () => rootSessionSnapshot(ctx);
  const agents = async () => (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
  const prompt = `Use delegate_work exactly once. Set branch to exactly ${branch}, task to exactly ${JSON.stringify(task)}, and omit base and files. After it returns, wait for the Lead's report. Do not create or resume other work.`;
  markStage(ctx, "terminal-failure-manager-start");
  await waitForEvidence(
    ctx,
    "terminal-failure-root-session",
    async () => {
      const rootAgent = (await agents()).find(
        (agent) =>
          agent.pane_id === ctx.rootPaneId && typeof agent.agent_session?.value === "string",
      );
      return {
        done: !!rootAgent,
        value: rootAgent,
        progress: { rootSessionFound: !!rootAgent },
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Manager mode active.",
    "--timeout",
    "15000",
  ]);
  markStage(ctx, "terminal-failure-delegation");
  await nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, prompt]);
  const result = await waitForEvidence(
    ctx,
    "terminal-failure-assignment",
    () => terminalFailureAssignmentPoll(ctx, branch, root, agents),
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  const assigned = result.delegated;
  const child = result.child;
  assert.equal(assigned.ok, true);
  assert.equal(assigned.branch, branch);
  assert.ok(child?.pane_id);
  const sessionId = assigned.session;
  const paneId = child.pane_id;
  const processObservation = result.processObservation;
  assert.equal(processObservation?.paneId, paneId);
  const worktrees = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const exactWorktree = (worktrees.worktrees ?? []).filter((item) => item.branch === branch);
  assert.equal(exactWorktree.length, 1);
  const paneCwd = (await nestedCommand(ctx, ["pane", "list"])).panes.find(
    (pane) => pane.pane_id === paneId,
  )?.cwd;
  const worktreePath = exactWorktree[0].path ?? exactWorktree[0].worktree_path ?? paneCwd;
  assert.ok(
    typeof worktreePath === "string" && isAbsolute(worktreePath),
    "exact assigned Lead pane must identify its worktree path",
  );
  captureTerminalFailureAssignment(ctx, worktreePath, assigned.workspace_id);
  ctx.owned.managerWorktreeRetirementRequested = false;
  ctx.managerRecovery = { branch, worktreePath };
  assert.equal(resolve(paneCwd), resolve(worktreePath));
  const sessionSnapshot = () => exactIsolatedSession(ctx, sessionId);
  markStage(ctx, "terminal-failure-settlement-and-report");
  await waitForEvidence(
    ctx,
    "terminal-failure-report",
    async () => {
      const leadSession = await sessionSnapshot();
      const manager = await root();
      const requests = await readFile(attemptsPath, "utf8").catch(() => "");
      const settled = await readFile(settledPath, "utf8").catch(() => "");
      const reports = manager ? terminalFailureEvidence(manager.contents, branch, sessionId) : null;
      const failureMessage =
        manager &&
        projectMessageEntries(manager.contents, branch, sessionId).find((entry) =>
          /Lead model execution failed|Lead execution settled without verified completion/.test(
            String(entry.content),
          ),
        );
      const managerResponded = !!(
        manager &&
        failureMessage &&
        managerProjectMessageSettled(
          manager.contents,
          branch,
          sessionId,
          String(failureMessage.content),
        )
      );
      const reportPending = !!(
        leadSession &&
        sessionEntries(leadSession.contents).some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pi-herdsman-herd-run" &&
            entry.data?.phase === "report_pending" &&
            entry.data.sessionId === sessionId,
        )
      );
      const settledRows = settled
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.sessionId === sessionId);
      const requestCount = requests.split(/\r?\n/).filter(Boolean).length;
      const finalError =
        leadSession &&
        sessionEntries(leadSession.contents).some(
          (entry) => entry.message?.role === "assistant" && entry.message.stopReason === "error",
        );
      const partialObserved =
        leadSession && leadSession.contents.includes("CONTROLLED_PARTIAL_RESPONSE");
      const leadToolCalls = leadSession
        ? sessionEntries(leadSession.contents).flatMap((entry) =>
            entry.message?.role === "assistant" && Array.isArray(entry.message.content)
              ? entry.message.content.filter((part) => part.type === "toolCall")
              : [],
          ).length
        : -1;
      const done = !!(
        reports?.executionFailures === 1 &&
        reports.logicalReports === 1 &&
        reports.actionable &&
        managerResponded &&
        !reports.successHandoff &&
        settledRows.length === 1 &&
        settledRows[0].aborted === false &&
        requestCount === 2 &&
        finalError &&
        partialObserved &&
        leadToolCalls === 0
      );
      return {
        done,
        value: {
          reports,
          settledRows,
          requestCount,
          finalError,
          partialObserved,
          leadToolCalls,
        },
        progress: {
          requestCount,
          reportCount: reports?.executionFailures ?? 0,
          logicalReports: reports?.logicalReports ?? 0,
          actionable: !!reports?.actionable,
          managerResponded,
          reportPending: reportPending ? "observed" : "not_observed",
          managerReceipt: failureMessage ? "observed" : "not_observed",
          managerFollowup: managerResponded ? "observed" : "not_observed",
          settledCount: settledRows.length,
          settledNonAborted: settledRows.length === 1 && settledRows[0].aborted === false,
          finalError: !!finalError,
          partialObserved: !!partialObserved,
          leadToolCalls,
        },
        evidence: leadSession ? summarizeSession(leadSession.contents) : null,
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  const managerSession = await root();
  const provenance = (await readFile(provenancePath, "utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  ctx.firstRequestObserved = provenance.length > 0;
  try {
    ctx.sessionStartObserved = Boolean(
      (
        await readFile(
          join(ctx.paths.piAgent, "pi-herdsman", "runtime", "smoke-faux-session-start.jsonl"),
          "utf8",
        )
      ).trim(),
    );
  } catch {
    ctx.sessionStartObserved = false;
  }
  ctx.terminalFailure.provenance = matchPiProvenance(
    provenance,
    sessionId,
    paneId,
    processObservation.processes,
    "terminal-error",
    true,
    ctx.expectedPiVersion,
  );
  ctx.versionChildSessionIds = [sessionId];
  ctx.firstRequestVerified = true;
  const report = terminalFailureEvidence(managerSession.contents, branch, sessionId);
  assert.equal(report.executionFailures, 1);
  assert.equal(report.logicalReports, 1);
  assert.equal(report.actionable, true);
  assert.equal(report.successHandoff, false);
  const failureMessage = projectMessageEntries(managerSession.contents, branch, sessionId).find(
    (entry) =>
      /Lead model execution failed|Lead execution settled without verified completion/.test(
        String(entry.content),
      ),
  );
  assert.ok(failureMessage);
  assert.equal(
    managerProjectMessageSettled(
      managerSession.contents,
      branch,
      sessionId,
      String(failureMessage.content),
    ),
    true,
    "Manager must complete its response to the exact delivered Lead failure report",
  );
  assert.equal(report.toolCalls, 1, "Manager should make only the requested delegate_work call");
  assert.deepEqual(report.toolNames, ["delegate_work"]);
  const preservedLead = [];
  for (const agent of await agents())
    if ((await agentSessionId(ctx, agent)) === sessionId) preservedLead.push(agent);
  assert.ok(preservedLead.length <= 1, "assignment must not have a second live Lead writer");
  const session = await exactIsolatedSession(ctx, sessionId);
  assert.ok(session, "the exact assigned Pi session must remain persisted after failure");
  const topology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const repoKey = topology.source?.repo_key;
  assert.ok(typeof repoKey === "string" && repoKey.length > 0);
  const assignmentPath = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "supervision-v2",
    createHash("sha256").update(nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName)).digest("hex"),
    "assignments",
    createHash("sha256").update(repoKey).digest("hex"),
    `${createHash("sha256").update(branch).digest("hex")}.json`,
  );
  const assignment = JSON.parse(await readFile(assignmentPath, "utf8"));
  assert.equal(assignment.id, sessionId);
  assert.equal(assignment.branch, branch);
  assert.equal(
    resolve(
      (await nestedCommand(ctx, ["pane", "list"])).panes.find((pane) => pane.pane_id === paneId)
        .cwd,
    ),
    resolve(worktreePath),
  );
  assert.equal(
    (
      await nestedCommand(ctx, ["worktree", "list", "--workspace", ctx.rootWorkspaceId])
    ).worktrees.filter((item) => item.branch === branch).length,
    1,
  );
  ctx.terminalFailure = {
    ...ctx.terminalFailure,
    sessionId,
    paneId,
    worktreePath,
    reportCount: report.executionFailures,
  };
}

async function runAgentTerminalFailureSmoke(ctx) {
  const prompt =
    "SMOKE_AGENT_FAILURE: delegate exactly one smoke-failure-agent with label smoke-terminal-agent; then report its failed result.";
  await waitForEvidence(
    ctx,
    "agent-terminal-failure-root-agent",
    async () => ({
      done:
        (await nestedCommand(ctx, ["agent", "list"])).agents?.some(
          (agent) =>
            agent.pane_id === ctx.rootPaneId && typeof agent.agent_session?.value === "string",
        ) ?? false,
    }),
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, prompt);
  const evidenceDir = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
  const observedPath = join(evidenceDir, "agent-terminal-failure-observed");
  let identity;
  let observedAgentEvidence;
  await waitForEvidence(
    ctx,
    "agent-terminal-failure-result",
    async () => {
      const owner = await rootSessionSnapshot(ctx);
      if (!owner) return { done: false };
      const entries = sessionEntries(owner.contents);
      const calls = entries
        .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
        .flatMap((entry) =>
          (entry.message.content ?? []).filter(
            (part) => part.type === "toolCall" && part.name === "delegate_agent",
          ),
        );
      if (calls.length > 1) throw new Error("Agent failure scenario delegated more than once");
      if (!calls.length) return { done: false, progress: { delegationCount: 0 } };
      const call = calls[0];
      if (
        call.arguments?.definition !== "smoke-failure-agent" ||
        call.arguments?.label !== "smoke-terminal-agent"
      )
        throw new Error("Unexpected Agent failure delegation identity");
      const result = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "toolResult" &&
          entry.message.toolName === "delegate_agent" &&
          entry.message.toolCallId === call.id &&
          !entry.message.isError,
      );
      if (!result) return { done: false, progress: { delegationCount: calls.length } };
      const raw = messageText(result.message.content);
      const sessionId = raw.match(/^Session: ([^\n]+)$/m)?.[1];
      const requestId = raw.match(/^Request: ([^\n]+)$/m)?.[1];
      if (!sessionId || !requestId)
        throw new Error("Agent delegation omitted session/request identity");
      const ownerSessionId = entries.find((entry) => entry.type === "session")?.id;
      if (!ownerSessionId) throw new Error("Agent owner session identity is missing");
      identity = { callId: call.id, sessionId, requestId, ownerSessionId };
      // Hold the first native error until the exact child process and faux provenance are visible.
      let childAgent;
      const persistedChild = await exactIsolatedSession(ctx, sessionId);
      let listedAgents = [];
      let matchingAgents = [];
      if (!observedAgentEvidence) {
        listedAgents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
        matchingAgents = await agentsForPiSession(ctx, listedAgents, sessionId);
        if (matchingAgents.length > 1)
          throw new Error("Delegated Pi session matches multiple managed Agents");
        if (matchingAgents.length === 1 && persistedChild) childAgent = matchingAgents[0];
      }
      if (!observedAgentEvidence && childAgent?.pane_id) {
        const info = await nestedCommand(ctx, [
          "pane",
          "process-info",
          "--pane",
          childAgent.pane_id,
        ]).catch(() => null);
        const processes = candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension);
        const provenance = (
          await readFile(join(evidenceDir, "smoke-faux-provenance.jsonl"), "utf8").catch(() => "")
        )
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const childProvenance = provenance.filter((row) => row.sessionId === sessionId);
        if (processes.length === 1 && childProvenance.length === 1) {
          const processProof = matchPiProvenance(
            provenance,
            sessionId,
            childAgent.pane_id,
            processes,
            "terminal-agent-error",
            false,
            ctx.expectedPiVersion,
          );
          observedAgentEvidence = Object.freeze({
            ...processProof,
            agentPaneId: childAgent.pane_id,
            process: Object.freeze({ ...processes[0] }),
            provenance: Object.freeze({ ...childProvenance[0] }),
          });
          await writeFile(observedPath, "observed\n");
        }
      }
      const handoff = failedAgentHandoff(entries, requestId, sessionId, ownerSessionId);
      if (!handoff || !observedAgentEvidence)
        return {
          done: false,
          progress: {
            delegationCount: 1,
            failedHandoff: false,
            childSessionId: sessionId,
            persistedChildSession: !!persistedChild,
            persistedChildBytes: persistedChild ? Buffer.byteLength(persistedChild.contents) : 0,
            persistedChildErrors: persistedChild
              ? sessionEntries(persistedChild.contents).filter(
                  (entry) =>
                    entry.type === "message" &&
                    entry.message?.role === "assistant" &&
                    entry.message.stopReason === "error",
                ).length
              : 0,
            matchingAgentCount: matchingAgents.length,
            listedAgentIdentities: listedAgents.map(
              ({ pane_id, pi_session_id, agent_session }) => ({
                pane_id,
                pi_session_id,
                agentSessionKind: agent_session?.kind,
                agentSessionValue: agent_session?.value,
              }),
            ),
            childPane: childAgent?.pane_id ?? null,
            candidateProcessCount: childAgent?.pane_id
              ? candidateProcess(
                  await nestedCommand(ctx, [
                    "pane",
                    "process-info",
                    "--pane",
                    childAgent.pane_id,
                  ]).catch(() => null),
                  ctx.candidateExtension,
                  ctx.herdrStateExtension,
                ).length
              : 0,
          },
        };
      const child = await exactIsolatedSession(ctx, sessionId);
      const childEntries = child && sessionEntries(child.contents);
      const errors =
        childEntries?.filter(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "assistant" &&
            entry.message.stopReason === "error",
        ) ?? [];
      if (!child || !child.contents.includes("CONTROLLED_PARTIAL_RESPONSE") || errors.length !== 2)
        return {
          done: false,
          progress: { failedHandoff: true, childError: errors.length },
        };
      const failedAssistant = errors.at(-1).message;
      const expectedFailure = `Agent model execution failed (${failedAssistant.provider}/${failedAssistant.model}): ${failedAssistant.errorMessage}`;
      if (
        handoff.details.error.message !== expectedFailure ||
        !messageText(handoff.content).includes(expectedFailure)
      )
        throw new Error("Agent failure handoff lost the terminal assistant cause or model");
      const attempts = (
        await readFile(join(evidenceDir, "smoke-faux-attempts.jsonl"), "utf8").catch(() => "")
      )
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.sessionId === sessionId);
      const settlements = (
        await readFile(join(evidenceDir, "smoke-faux-settled.jsonl"), "utf8").catch(() => "")
      )
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((row) => row.sessionId === sessionId);
      const acknowledged = entries.some(
        (entry, index) =>
          index > entries.indexOf(handoff) &&
          entry.type === "message" &&
          entry.message?.role === "assistant" &&
          messageText(entry.message.content).includes("SMOKE_AGENT_FAILURE_DELIVERED"),
      );
      if (
        attempts.length !== 2 ||
        attempts.some((row) => row.model !== "terminal-agent-error") ||
        settlements.length !== 1 ||
        settlements[0].aborted !== false ||
        observedAgentEvidence.sessionId !== sessionId ||
        !acknowledged
      )
        return {
          done: false,
          progress: {
            attempts: attempts.length,
            settlements: settlements.length,
            acknowledged,
          },
        };
      return {
        done: true,
        value: { handoff, errors: errors.length },
        progress: {
          delegationCount: 1,
          failedHandoff: true,
          childError: errors.length,
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  if (!identity) throw new Error("Agent failure result lacked delegated identity");
  await waitForEvidence(
    ctx,
    "agent-terminal-failure-retired",
    async () => {
      const agents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
      const matching = await agentsForPiSession(ctx, agents, identity.sessionId);
      const panes = (await nestedCommand(ctx, ["pane", "list"])).panes ?? [];
      const panePresent = panes.some((pane) => pane.pane_id === observedAgentEvidence.agentPaneId);
      const processAlive = (() => {
        try {
          process.kill(observedAgentEvidence.process.pid, 0);
          return true;
        } catch (error) {
          return error?.code !== "ESRCH";
        }
      })();
      const mailboxPending = await exactAgentMailboxPending(ctx, identity);
      const done = agentRetirementConverged({
        matchingAgents: matching.length,
        panePresent,
        processAlive,
        mailboxPending,
      });
      return {
        done,
        progress: {
          matchingAgents: matching.length,
          panePresent,
          processAlive,
          mailboxPending,
        },
      };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS },
  );
  const finalOwner = await rootSessionSnapshot(ctx);
  assert.ok(finalOwner);
  assert.ok(
    failedAgentHandoff(
      sessionEntries(finalOwner.contents),
      identity.requestId,
      identity.sessionId,
      identity.ownerSessionId,
    ),
  );
}

async function canonicalGitCommonDirectory(repository) {
  const { stdout } = await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repository,
  });
  return realpath(stdout.trim());
}

async function smokeManagerDescriptorPath(ctx) {
  const canonicalRepoKey = await canonicalGitCommonDirectory(ctx.rootCwd);
  const owned = relative(await realpath(ctx.paths.root), canonicalRepoKey);
  assert.ok(
    owned && owned !== ".." && !owned.startsWith(`..${sep}`) && !isAbsolute(owned),
    "Manager descriptor lookup requires an isolated scenario repository",
  );
  const key = createHash("sha256").update(canonicalRepoKey).digest("hex");
  return join(
    await realpath(userInfo().homedir),
    ".pi",
    "agent",
    "pi-herdsman",
    "account",
    "manager-authority-v1",
    "managers",
    `${key}.json`,
  );
}

async function smokeRootManagerLease(ctx, managerPath) {
  const descriptor = JSON.parse(await readFile(managerPath, "utf8"));
  assert.equal(descriptor.paneId, ctx.rootPaneId);
  assert.equal(descriptor.workspaceId, ctx.rootWorkspaceId);
  const pid = descriptor.claim?.pid;
  assert.ok(Number.isSafeInteger(pid) && pid > 0, "invalid Manager lease PID");
  const session = await rootSessionSnapshot(ctx);
  assert.ok(
    session &&
      session.path === descriptor.piSessionFile &&
      sessionEntries(session.contents)[0]?.id === descriptor.piSessionId,
    "Manager lease does not match the exact fixture session",
  );
  const info = await managerCandidatePane(ctx, ctx.rootPaneId);
  const foreground = info.process_info?.foreground_processes ?? [];
  if (ctx.smokeRootManagerPid === undefined) {
    const processes = candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension);
    assert.deepEqual(
      processes.map((process) => process.pid),
      [pid],
      "initial Manager lease does not match the exact fixture process",
    );
    ctx.smokeRootManagerPid = pid;
  } else {
    assert.equal(pid, ctx.smokeRootManagerPid, "Manager role reentry replaced the fixture process");
    // A live Pi can stop exposing its launch argv; the exact PID is stable.
    if (!foreground.some((process) => process.pid === pid)) return null;
  }
  return descriptor.leaseId;
}

async function runManagerHandoffSmoke(ctx) {
  const branch = `herdsman/smoke-manager-handoff-${randomUUID()}`;
  const definition = "manager-handoff-lead";
  const marker = `MANAGER_HANDOFF_PENDING_${randomUUID()}`;
  ctx.managerRecovery = { branch };
  ctx.owned.managerBranch = branch;
  await run("git", ["add", `.pi/coordinators/leads/${definition}.md`], {
    cwd: ctx.rootCwd,
  });
  await run(
    "git",
    [
      "-c",
      "user.name=Herdsman Smoke",
      "-c",
      "user.email=smoke@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Configure Manager handoff Lead",
    ],
    { cwd: ctx.rootCwd },
  );
  await prepareTrustedFixtureWorktree(ctx, branch);
  const root = async () => rootSessionSnapshot(ctx);
  await waitForEvidence(
    ctx,
    "manager-handoff-root-agent",
    async () => {
      const agents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
      const rootAgent = agents.find(
        (agent) =>
          agent.pane_id === ctx.rootPaneId && typeof agent.agent_session?.value === "string",
      );
      return { done: !!rootAgent };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Manager mode active.",
    "--timeout",
    "15000",
  ]);
  const prompt = `Use delegate_work exactly once with branch ${branch} and task exactly "Do not modify files. Call message_manager with MANAGER_HANDOFF_READY, then end the turn." Set definition to exactly ${definition}.`;
  await submitPaneCommand(ctx, ctx.rootPaneId, prompt);
  const assignment = await waitForEvidence(
    ctx,
    "manager-handoff-assignment",
    async () => {
      const topology = await nestedCommand(ctx, [
        "worktree",
        "list",
        "--workspace",
        ctx.rootWorkspaceId,
      ]);
      if (!Array.isArray(topology.worktrees))
        throw new Error("Manager handoff worktree topology is unavailable");
      let worktree;
      try {
        worktree = captureManagerHandoffWorktree(ctx, topology.worktrees, branch);
      } catch (error) {
        if (error?.code !== "SMOKE_OBSERVATION") throw error;
        return {
          done: false,
          progress: managerAssignmentDiagnostics({
            worktreeIdentityState: "incomplete",
            errorCategory: "worktree_identity_incomplete",
          }),
        };
      }
      const session = await root();
      if (session) assertNoFailedProjectDelegation(session.contents, branch);
      const rows = session ? staffDelegateResults(session.contents) : [];
      if (rows.length > 1) throw new Error("Manager handoff created multiple project assignments");
      const row = rows.length === 1 ? rows[0] : null;
      const fauxAttempts = await readFile(
        join(ctx.paths.piAgent, "pi-herdsman", "runtime", "smoke-faux-attempts.jsonl"),
        "utf8",
      ).catch(() => "");
      const diagnostics = (values = {}) =>
        managerAssignmentDiagnostics({
          worktree: worktree ? "true" : "false",
          worktreeIdentityState: worktree ? "verified" : "not_observed",
          result: rows.length ? String(row?.branch === branch) : "not_observed",
          identity: managerAssignmentIdentity(row, worktree, branch),
          lead: "not_yet_evaluated",
          supervisorCall: "not_yet_evaluated",
          supervisorSuccess: "not_yet_evaluated",
          readiness: "not_yet_evaluated",
          fauxSupervisorToolAvailability: managerHandoffSupervisorToolAvailability(fauxAttempts),
          candidateProcessCount: "not_observed",
          provenanceMatch: "not_evaluated",
          ...values,
        });
      if (managerAssignmentBranchMismatch(row, branch))
        throw new Error("Manager handoff delegate result has a mismatched branch identity");
      if (row?.workspace_id) {
        ctx.owned.managerWorkspaceId = row.workspace_id;
      }
      if (row?.workspace_id)
        captureManagerHandoffWorktree(ctx, topology.worktrees, branch, row.workspace_id);
      if (!row || !row.branch || !row.session || !row.workspace_id || !worktree)
        return { done: false, progress: diagnostics() };
      const agents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
      let lead;
      for (const agent of agents)
        if (
          agent.workspace_id === row.workspace_id &&
          agent.pane_id !== ctx.rootPaneId &&
          (await agentSessionId(ctx, agent)) === row.session
        ) {
          lead = agent;
          break;
        }
      if (!lead) return { done: false, progress: diagnostics({ lead: "false" }) };
      const leadSession = await isolatedSessionDetails(ctx, lead);
      let processCount = "not_observed";
      let provenanceMatch = "not_evaluated";
      let errorCategory = "none";
      let processProof = null;
      try {
        const info = await managerCandidatePane(ctx, lead.pane_id);
        const processes = candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension);
        processCount = processes.length;
        if (processes.length) {
          const provenancePath = join(
            ctx.paths.piAgent,
            "pi-herdsman",
            "runtime",
            "smoke-faux-provenance.jsonl",
          );
          let provenanceContents;
          try {
            provenanceContents = await readFile(provenancePath, "utf8");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            throw observationFailure("Lead Pi provenance is not available yet");
          }
          processProof = managerHandoffLeadProcessProof(
            provenanceContents,
            row.session,
            lead.pane_id,
            processes,
            ctx.expectedPiVersion,
          );
          provenanceMatch = String(!!processProof);
        } else {
          provenanceMatch = "false";
        }
      } catch (error) {
        if (error?.code !== "SMOKE_OBSERVATION") throw error;
        provenanceMatch = "false";
        errorCategory = "provenance_observation_failed";
      }
      const supervisor = supervisorMessageDiagnostics(
        leadSession.path,
        row.session,
        "MANAGER_HANDOFF_READY",
      );
      const ready = supervisor.supervisorResultState === "success";
      const readyEntry =
        session &&
        sessionEntries(session.contents).find(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "pi-herdsman-project_message" &&
            entry.details?.branch === row.branch &&
            entry.details?.fromSessionId === row.session &&
            matchesProjectMessageContent(
              entry.content,
              `Lead → Manager for assignment ${row.branch} from lead ${row.session}:\n\nMANAGER_HANDOFF_READY`,
            ),
        );
      const supervisorResult = supervisor.supervisorResultState;
      if (!managerHandoffAssignmentReady(ready, readyEntry, processProof)) {
        const progress = diagnostics({
          lead: "true",
          candidateProcessCount: processCount,
          provenanceMatch,
          errorCategory,
          ...supervisor,
          supervisorCall: String(supervisor.supervisorCallObserved),
          supervisorSuccess: String(ready),
          supervisorResult,
          readiness: String(!!readyEntry),
          readinessDeliveryObserved: !!readyEntry,
        });

        assertNoFailedManagerHandoff(progress);
        return { done: false, progress };
      }
      return {
        done: true,
        progress: diagnostics({
          lead: "true",
          candidateProcessCount: processCount,
          provenanceMatch,
          errorCategory,
          supervisorCall: "true",
          supervisorSuccess: "true",
          ...supervisor,
          readiness: "true",
          readinessDeliveryObserved: true,
        }),
        value: {
          row,
          lead,
          leadSession,
          owner: session,
          initialLeadPid: processProof.pid,
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  const row = assignment.row;
  const lead = assignment.lead;
  const leadSessionId = row.session;
  const worktrees = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const worktree = (worktrees.worktrees ?? []).find((item) => item.branch === branch);
  if (!worktree) throw new Error("Manager handoff worktree was not found");
  const worktreePath = worktree.path ?? worktree.worktree_path;
  ctx.owned.managerWorkspaceId = row.workspace_id;
  ctx.owned.managerWorktreePath = worktreePath;
  ctx.managerRecovery = {
    ...ctx.managerRecovery,
    sessionId: leadSessionId,
    workspaceId: row.workspace_id,
    worktreePath,
  };
  const topology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const repoKey = topology.source?.repo_key;
  if (typeof repoKey !== "string")
    throw new Error("Manager handoff repository identity is missing");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const runtime = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "supervision-v2",
    hash(nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName)),
  );
  const assignmentPath = join(runtime, "assignments", hash(repoKey), `${hash(branch)}.json`);
  const managerPath = await smokeManagerDescriptorPath(ctx);
  const provenancePath = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "smoke-faux-provenance.jsonl",
  );
  const leadProcessPid = async () => {
    const info = await managerCandidatePane(ctx, lead.pane_id);
    const processes = candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension);
    const provenance = (await readFile(provenancePath, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const proof = matchPiProvenance(
      provenance,
      leadSessionId,
      lead.pane_id,
      processes,
      "manager-handoff-lead",
      true,
      ctx.expectedPiVersion,
    );
    return proof.pid;
  };
  const initialLeadPid = assignment.initialLeadPid;
  const initialBytes = await readFile(assignmentPath, "utf8");
  const savedAssignment = JSON.parse(initialBytes);
  assert.equal(savedAssignment.id, leadSessionId);
  assert.equal(savedAssignment.definition, definition);
  const previousLease = await smokeRootManagerLease(ctx, managerPath);
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-leave");
  await waitForEvidence(
    ctx,
    "manager-handoff-manager-absent",
    async () => {
      try {
        await lstat(managerPath);
        return { done: false };
      } catch (error) {
        if (error.code === "ENOENT") return { done: true };
        throw error;
      }
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
  );
  const assertSavedDefinition = async (savedSession) => {
    assert.equal(await readFile(assignmentPath, "utf8"), initialBytes);
    assert.equal(savedSession?.id, leadSessionId);
    assert.deepEqual(
      sessionEntries(savedSession.contents)
        .filter(
          (entry) =>
            entry.type === "custom" && entry.customType === "pi-herdsman-coordinator-definition",
        )
        .map((entry) => entry.data),
      [
        {
          version: 1,
          sessionId: leadSessionId,
          category: "lead",
          name: definition,
        },
      ],
      "Assigned Lead must retain its exact saved definition binding",
    );
  };
  const assertLeadContinuity = async () => {
    if (!managerHandoffLeadPidContinues(initialLeadPid, await leadProcessPid()))
      throw new Error("Assigned Lead Pi process changed during Manager handoff");
    const agents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
    const sameLead = agents.find(
      (agent) => agent.workspace_id === row.workspace_id && agent.pane_id === lead.pane_id,
    );
    if (!sameLead || (await agentSessionId(ctx, sameLead)) !== leadSessionId)
      throw new Error("Assigned Lead did not remain in its exact session");
    await assertSavedDefinition(await isolatedSessionDetails(ctx, sameLead));
    const panes = (await nestedCommand(ctx, ["pane", "list"])).panes ?? [];
    if (
      resolve(panes.find((pane) => pane.pane_id === lead.pane_id)?.cwd ?? "") !==
      resolve(worktreePath)
    )
      throw new Error("Assigned Lead workspace changed during Manager handoff");
  };
  await assertLeadContinuity();
  const leadPrompt = `Call message_manager exactly once with this exact text: ${marker}. Then end the turn.`;
  await nestedCommand(ctx, ["agent", "prompt", lead.pane_id, leadPrompt]);
  const messagesDir = join(dirname(assignmentPath), `${hash(branch)}.messages`);
  const retained = await waitForEvidence(
    ctx,
    "manager-handoff-retained",
    async () => {
      try {
        const records = [];
        for (const name of await readdir(messagesDir))
          if (name.endsWith(".json"))
            try {
              records.push(JSON.parse(await readFile(join(messagesDir, name), "utf8")));
            } catch (error) {
              if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
            }
        const record = managerHandoffRetainedRecord(
          records,
          repoKey,
          branch,
          leadSessionId,
          marker,
        );
        const leadSession = await isolatedSessionDetails(ctx, lead);
        const toolEvidence =
          leadSession && hasSuccessfulSupervisorMessage(leadSession.contents, marker);
        return {
          done: !!record && !!toolEvidence,
          value: record,
          progress: { retained: !!record, successfulToolCall: !!toolEvidence },
        };
      } catch (error) {
        if (error.code === "ENOENT") return { done: false };
        throw error;
      }
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  let managerLeasePresent = true;
  try {
    await lstat(managerPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    managerLeasePresent = false;
  }
  const beforeReentry = await root();
  if (!beforeReentry) throw new Error("Manager handoff owner session disappeared before reentry");
  if (
    !managerHandoffCanReenter(
      managerLeasePresent,
      beforeReentry.contents,
      repoKey,
      branch,
      leadSessionId,
      retained.id,
      marker,
    )
  )
    throw new Error("Manager handoff was delivered before Manager reentry");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  const newLease = await waitForEvidence(
    ctx,
    "manager-handoff-reentered",
    async () => {
      try {
        const lease = await smokeRootManagerLease(ctx, managerPath);
        return { done: lease !== previousLease, value: lease };
      } catch (error) {
        if (error.code === "ENOENT") return { done: false };
        throw error;
      }
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  await waitForEvidence(
    ctx,
    "manager-handoff-delivered",
    async () => {
      const session = await root();
      const entry =
        session &&
        managerHandoffDeliveredEntry(
          session.contents,
          repoKey,
          branch,
          leadSessionId,
          retained.id,
          marker,
        );
      return {
        done: !!entry,
        value: entry && session,
        progress: { delivered: !!entry },
      };
    },
    { timeoutMs: 60_000, stallMs: MODEL_STALL_MS },
  );
  await waitForEvidence(
    ctx,
    "manager-handoff-consumed",
    async () => {
      try {
        return {
          done: !(await readdir(messagesDir)).includes(`${retained.id}.json`),
        };
      } catch (error) {
        if (error.code === "ENOENT") return { done: true };
        throw error;
      }
    },
    { timeoutMs: 30_000, stallMs: MODEL_STALL_MS },
  );
  await assertLeadContinuity();
  assert.notEqual(newLease, previousLease);
  if (
    resolve(
      (await nestedCommand(ctx, ["pane", "list"])).panes.find(
        (pane) => pane.pane_id === lead.pane_id,
      )?.cwd,
    ) !== resolve(worktreePath)
  )
    throw new Error("Assigned Lead workspace changed during Manager handoff");

  const listAgents = async () => (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
  const listExactLeads = async (agents) =>
    agentsForPiSession(ctx, agents ?? (await listAgents()), leadSessionId);
  const statePath = join(runtime, "coordinators", `${hash(leadSessionId)}.json`);
  const readLeadState = async () => JSON.parse(await readFile(statePath, "utf8"));
  const initialState = await readLeadState();
  assert.ok(initialState.instanceId);
  const staffAction = async (tool, action, prompt) => {
    await nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, prompt]);
    return waitForEvidence(
      ctx,
      `manager-handoff-${action}`,
      async () => {
        const session = await root();
        if (!session) return { done: false };
        const results = staffActionResults(session.contents, tool, action, prompt);
        assert.ok(results.length <= 1);
        const entries = sessionEntries(session.contents);
        const failed = entries.find(
          ({ message }) =>
            message?.role === "toolResult" &&
            message.toolName === tool &&
            (message.isError || message.details?.ok === false),
        );
        if (failed) throw new Error(`${tool} failed: ${messageText(failed.message.content)}`);
        return {
          done: results.length === 1,
          value: results[0],
          progress: {
            promptObserved: entries.some(
              ({ message }) => message?.role === "user" && messageText(message.content) === prompt,
            ),
            toolResultObserved: entries.some(
              ({ message }) => message?.role === "toolResult" && message.toolName === tool,
            ),
          },
        };
      },
      { timeoutMs: 90_000, stallMs: MODEL_STALL_MS },
    );
  };
  const stopped = await staffAction("stop_lead", "stop", "MANAGER_HANDOFF_STOP");
  assert.equal(stopped.branch, branch);
  assert.equal(stopped.session, leadSessionId);
  assert.deepEqual(await listExactLeads(), []);
  const stoppedPane = await nestedCommand(ctx, ["pane", "process-info", "--pane", lead.pane_id]);
  assert.deepEqual(
    candidateProcess(stoppedPane, ctx.candidateExtension, ctx.herdrStateExtension),
    [],
  );
  const stoppedSession = await exactIsolatedSession(ctx, leadSessionId);
  await assertSavedDefinition(stoppedSession);

  const resumed = await staffAction("resume_work", "resume", "MANAGER_HANDOFF_RESUME");
  assert.equal(resumed.recovered, true);
  assert.equal(resumed.branch, branch);
  assert.equal(resumed.session, leadSessionId);
  assert.equal(resumed.workspace_id, row.workspace_id);
  const resumedLeads = await listExactLeads();
  assert.equal(resumedLeads.length, 1);
  const [resumedLead] = resumedLeads;
  assert.equal(resumedLead.workspace_id, row.workspace_id);
  const resumedSession = await isolatedSessionDetails(ctx, resumedLead);
  assert.equal(resumedSession?.path, stoppedSession.path);
  await assertSavedDefinition(resumedSession);
  const resumedPane = await managerCandidatePane(ctx, resumedLead.pane_id);
  const processes = candidateProcess(resumedPane, ctx.candidateExtension, ctx.herdrStateExtension);
  assert.equal(processes.length, 1);
  assert.notEqual(processes[0].pid, initialLeadPid);
  const ready = await readLeadState();
  assert.equal(ready.piSessionId, leadSessionId);
  assert.ok(ready.instanceId);
  assert.notEqual(ready.instanceId, initialState.instanceId);
  assert.equal(ready.startupAttestation?.kind, "model_restore");
  assert.equal(ready.startupAttestation.assignmentId, leadSessionId);
  assert.equal(ready.startupAttestation.generation, ready.instanceId);

  markStage(ctx, "manager-handoff-native-setup");
  assert.ok(ready.startupAttestation.launchId, "explicit resume omitted launch correlation");
  const paneId = resumedLead.pane_id;
  const oldPid = processes[0].pid;
  const shellPid = resumedPane.process_info?.shell_pid;
  assert.ok(Number.isSafeInteger(shellPid) && shellPid > 0 && shellPid !== oldPid);
  const paneInWorkspace = async () => {
    const panes = (await nestedCommand(ctx, ["pane", "list"])).panes.filter(
      (pane) => pane.pane_id === paneId,
    );
    assert.equal(panes.length, 1);
    const [pane] = panes;
    assert.equal(pane.workspace_id, row.workspace_id);
    assert.equal(resolve(pane.cwd), resolve(worktreePath));
    return pane;
  };
  const { terminal_id: terminalId, tab_id: tabId } = await paneInWorkspace();
  assert.ok(terminalId && tabId, "resumed Lead is missing its native terminal identity");
  const foreground = async () => {
    const pane = await paneInWorkspace();
    assert.equal(pane.terminal_id, terminalId);
    assert.equal(pane.tab_id, tabId);
    const { process_info: info } = await nestedCommand(ctx, [
      "pane",
      "process-info",
      "--pane",
      paneId,
    ]);
    assert.equal(info?.pane_id, paneId);
    assert.equal(info.shell_pid, shellPid);
    assert.ok(Array.isArray(info.foreground_processes));
    return info;
  };
  const observe = (stage, inspect) =>
    waitForEvidence(ctx, "manager-handoff-native-" + stage, inspect, {
      timeoutMs: 30_000,
      stallMs: CONTROL_STALL_MS,
    });
  const settledAttempt = join(runtime, "manager-start-intents", hash(leadSessionId) + ".json");
  const assertSettled = () => assert.rejects(lstat(settledAttempt), { code: "ENOENT" });
  const expectedBuild = {
    version: ctx.expectedPackage.split("@").at(-1),
    sha256: hash(await readFile(ctx.candidateExtension)),
  };
  assert.deepEqual(ready.build, expectedBuild);
  await assertSettled();
  await observe("explicit-idle", async () => {
    const exact = await listExactLeads();
    const info = await foreground();
    assert.equal(exact.length, 1);
    assert.equal(exact[0].pane_id, paneId);
    assert.equal(info.foreground_processes.filter(({ pid }) => pid === oldPid).length, 1);
    return { done: ["idle", "done"].includes(exact[0].agent_status) };
  });
  const beforeQuit = await exactIsolatedSession(ctx, leadSessionId);
  await assertSavedDefinition(beforeQuit);
  assert.equal(beforeQuit.path, resumedSession.path);

  // The explicit handoff launches keep their noExtensions policy and argv.
  // Only the candidate needs adding for normal discovery: the installed Herdr
  // integration and faux provider already live in this profile's extensions/.
  const nativeSettings = join(ctx.paths.piAgent, "settings.json");
  const priorSettings = await readFile(nativeSettings, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  });
  const settings = JSON.parse(priorSettings);
  assert.ok(
    !settings.extensions?.length && !settings.packages?.length,
    "manager-handoff profile must not discover additional configured extensions",
  );
  await writeFile(
    nativeSettings,
    JSON.stringify({
      ...settings,
      extensions: [ctx.candidateExtension],
      defaultTools: ["codemode"],
    }) + "\n",
  );
  await submitPaneCommand(ctx, paneId, "/quit");
  const shellReady = async () => {
    const info = await foreground();
    const inShell =
      (info.foreground_process_group_id ?? shellPid) === shellPid &&
      info.foreground_processes.length === 1 &&
      info.foreground_processes[0].pid === shellPid;
    return inShell && (await listExactLeads()).length === 0;
  };
  await observe("quit", async () => {
    try {
      process.kill(oldPid, 0);
      return { done: false };
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    return { done: await shellReady() };
  });

  // Prove the same foreground shell can execute a command and that its normal
  // Pi lookup and profile/session routing have not been replaced by shell init.
  // Do not change any shell environment, including prior launch variables.
  const shellProof = join(ctx.paths.root, "manager-handoff-shell-proof");
  const shellChecks = {
    PI_CODING_AGENT_DIR: ctx.paths.piAgent,
    PI_CODING_AGENT_SESSION_DIR: ctx.paths.piSessions,
    HERDR_CONFIG_PATH: ctx.paths.herdrConfig,
    HERDR_SOCKET_PATH: nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName),
    XDG_CONFIG_HOME: ctx.paths.xdgConfig,
    XDG_STATE_HOME: ctx.paths.xdgState,
  };
  const expectedPi = await realpath(join(repoRoot, "node_modules", ".bin", "pi"));
  const canonicalize = shellCommand([
    process.execPath,
    "-p",
    'require("node:fs").realpathSync(process.argv[1])',
    "--",
  ]);
  const routingChecks = [
    ...Object.entries(shellChecks).map(
      ([key, value]) => 'test "$' + key + '" = ' + shellCommand([value]),
    ),
    'test "$(pwd -P)" = ' + shellCommand([await realpath(worktreePath)]),
  ];
  const probe = [
    "if ! (" + routingChecks.join(" && ") + "); then echo routing-mismatch;",
    'elif ! test -x "$(command -v pi)"; then echo pi-not-found;',
    'elif ! test "$(' +
      canonicalize +
      ' "$(command -v pi)" 2>/dev/null)" = ' +
      shellCommand([expectedPi]) +
      "; then echo pi-executable-mismatch;",
    'elif ! test "$(pi --version 2>/dev/null)" = ' +
      shellCommand([ctx.expectedPiVersion]) +
      "; then echo pi-version-mismatch;",
    'else echo "$$"; fi',
  ];
  markStage(ctx, "manager-handoff-native-shell-discovery");
  await submitPaneCommand(
    ctx,
    paneId,
    "{ " + probe.join(" ") + "; } > " + shellCommand([shellProof]),
  );
  await observe("shell-discovery", async () => {
    const proof = (
      await readFile(shellProof, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      })
    ).trim();
    if (!proof) return { done: false };
    if (proof !== String(shellPid)) {
      const reason = [
        "routing-mismatch",
        "pi-not-found",
        "pi-executable-mismatch",
        "pi-version-mismatch",
      ].includes(proof)
        ? proof
        : "shell-identity-mismatch";
      throw Object.assign(new Error("Native continuation shell discovery failed"), { reason });
    }
    return { done: await shellReady() };
  });
  await assertSettled();

  const managerBefore = await root();
  assert.ok(managerBefore, "Manager session missing before native continuation");
  const fauxStarts = join(dirname(provenancePath), "smoke-faux-session-start.jsonl");
  const beforeStartCount = sessionEntries(await readFile(fauxStarts, "utf8")).length;
  const beforeProvenanceCount = sessionEntries(await readFile(provenancePath, "utf8")).length;
  const newLeadEntries = (session) => {
    assert.ok(session.contents.startsWith(beforeQuit.contents), "Lead session history changed");
    const entries = sessionEntries(session.contents.slice(beforeQuit.contents.length));
    assert.ok(
      !entries.some((entry) => entry.customType === "pi_herdsman_role_error"),
      "native continuation recorded a new role error",
    );
    return entries;
  };
  await submitPaneCommand(ctx, paneId, "pi -c");
  const nativePid = await observe("continued", async () => {
    const agents = await listAgents();
    const exact = await listExactLeads(agents);
    assert.ok(exact.length <= 1, "native continuation produced duplicate exact Leads");
    if (exact.length === 1) assert.equal(exact[0].pane_id, paneId);
    const paneAgents = agents.filter((agent) => agent.pane_id === paneId);
    assert.ok(paneAgents.length <= 1, "native continuation pane reported multiple Agents");
    const [agent] = paneAgents;
    if (!agent) return { done: false, progress: { nativeAgent: false } };
    assert.equal(agent.workspace_id, row.workspace_id);
    const identity = agent.agent_session;
    if (typeof identity?.value === "string" && identity.value) {
      if (identity.kind === "id")
        assert.ok(
          identity.value === leadSessionId,
          "native continuation selected a different session ID",
        );
      if (identity.kind === "path")
        assert.ok(
          resolve(identity.value) === beforeQuit.path,
          "native continuation selected a different session file",
        );
    }
    const session = await isolatedSessionDetails(ctx, agent);
    if (!session) return { done: false, progress: { nativeAgent: true, sessionDetails: false } };
    assert.ok(session.id === leadSessionId, "native continuation opened a different session ID");
    await assertSavedDefinition(session);
    newLeadEntries(session);
    const { foreground_processes: active } = await foreground();
    const starts = sessionEntries(await readFile(fauxStarts, "utf8"))
      .slice(beforeStartCount)
      .filter(({ sessionId }) => sessionId === leadSessionId);
    assert.ok(starts.length <= 1, "isolated faux provider reported duplicate native startups");
    const pid = starts[0]?.pid;
    const processMatches =
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      pid !== oldPid &&
      pid !== shellPid &&
      active.filter((process) => process.pid === pid).length === 1;
    const state = await readLeadState().catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const fresh =
      typeof state?.instanceId === "string" &&
      state.instanceId.length > 0 &&
      state.instanceId !== ready.instanceId &&
      state.instanceId !== initialState.instanceId;
    if (fresh) {
      assert.deepEqual(state.build, expectedBuild);
      assert.equal(state.role, "lead");
      assert.equal(state.piSessionId, leadSessionId);
      assert.equal(
        state.startupAttestation,
        undefined,
        "native continue replayed launch attestation",
      );
    }
    // The managed execution badge is rendered in the Lead widget header,
    // not in the native pane label or a prior scrollback entry.
    const widget = (await nestedPaneText(ctx, paneId, "visible"))
      .split("\n")
      .some(
        (line) =>
          /^[○◉]\s+.+ · managed(?:\s|$)/u.test(line.trim()) &&
          !/ · managed · (retired|unavailable)|\b(stale|unavailable)\s*$/u.test(line),
      );
    return {
      done: processMatches && fresh && widget && ["idle", "done"].includes(agent.agent_status),
      value: pid,
      progress: { exactLead: true, processMatches, fresh, widget },
    };
  });

  // Reuse the faux provider's pending-marker prompt contract with a fresh UUID.
  const nativeMarker = "MANAGER_HANDOFF_PENDING_" + randomUUID();
  const nativePrompt =
    "Call message_manager exactly once with this exact text: " +
    nativeMarker +
    ". Then end the turn.";
  await nestedCommand(ctx, ["agent", "prompt", paneId, nativePrompt]);
  await observe("delivered", async () => {
    const session = await exactIsolatedSession(ctx, leadSessionId);
    await assertSavedDefinition(session);
    assert.equal(session.path, beforeQuit.path);
    const entries = newLeadEntries(session);
    const diagnostics = supervisorMessageDiagnostics(session.path, leadSessionId, nativeMarker);
    if (diagnostics.supervisorResultState === "error")
      throw new Error("Native Lead message_manager failed");
    const newContents = session.contents.slice(beforeQuit.contents.length);
    const resultState = diagnostics.supervisorResultState;
    if (resultState !== "success" || !leadReadyCompleted(newContents, nativeMarker))
      return {
        done: false,
        progress: { successfulToolCall: false },
        evidence: {
          phase: "lead-turn-pending",
          resultState:
            resultState === "missing"
              ? "absent"
              : resultState === "not_observed"
                ? "unknown"
                : resultState,
        },
      };
    const calls = entries.flatMap(({ message }) =>
      (Array.isArray(message?.content) ? message.content : []).filter(
        (part) =>
          part.type === "toolCall" &&
          part.name === "message_manager" &&
          part.arguments?.message === nativeMarker,
      ),
    );
    assert.equal(calls.length, 1);
    const result = entries.find(
      ({ message }) => message?.role === "toolResult" && message.toolCallId === calls[0].id,
    )?.message;
    assert.equal(result?.details?.branch, branch);
    const messageId = result.details.id;
    assert.ok(typeof messageId === "string" && messageId.length > 0);
    const manager = await root();
    assert.equal(manager?.path, managerBefore.path);
    assert.ok(
      manager.contents.startsWith(managerBefore.contents),
      "Manager session history changed",
    );
    const delivered = manager.contents
      .slice(managerBefore.contents.length)
      .split(/\r?\n/u)
      .filter((line) =>
        managerHandoffDeliveredEntry(line, repoKey, branch, leadSessionId, messageId, nativeMarker),
      );
    assert.ok(delivered.length <= 1, "native Lead message was delivered more than once");
    return {
      done: delivered.length === 1,
      progress: { successfulToolCall: true },
      evidence: { phase: "manager-delivery-check", resultState },
    };
  });
  const provenance = sessionEntries(await readFile(provenancePath, "utf8")).slice(
    beforeProvenanceCount,
  );
  const proof = matchPiProvenance(
    provenance,
    leadSessionId,
    paneId,
    (await foreground()).foreground_processes,
    "manager-handoff-lead",
    true,
    ctx.expectedPiVersion,
  );
  assert.equal(proof.pid, nativePid);
  assert.equal(await smokeRootManagerLease(ctx, managerPath), newLease);
  await assertSettled();
  console.log(
    "manager-handoff: verified literal pi -c in the same shell and terminal; exact saved session, " +
      "fresh candidate generation without replayed startup attestation, and one correlated Manager delivery " +
      "(Pi " +
      proof.piVersion +
      ", candidate SHA-256 " +
      expectedBuild.sha256 +
      ")",
  );
}

function managerMergeToolRows(contents, name) {
  const entries = sessionEntries(contents);
  return entries.flatMap((entry) => {
    const message = entry.message;
    if (entry.type !== "message" || message?.role !== "assistant") return [];
    return (Array.isArray(message.content) ? message.content : [])
      .filter((part) => part?.type === "toolCall" && part.name === name)
      .map((call) => {
        const result = entries.find(
          (candidate) =>
            candidate.type === "message" &&
            candidate.message?.role === "toolResult" &&
            candidate.message.toolCallId === call.id,
        );
        return {
          arguments: call.arguments,
          result: result
            ? {
                isError: result.message.isError === true,
                details: result.message.details ?? null,
                content: messageText(result.message.content),
              }
            : null,
        };
      });
  });
}

async function managerMergeCheckoutState(path) {
  const [branch, head, status, files] = await Promise.all([
    run("git", ["branch", "--show-current"], { cwd: path }),
    run("git", ["rev-parse", "HEAD"], { cwd: path }),
    run("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: path,
    }),
    run("git", ["ls-tree", "-r", "HEAD"], { cwd: path }),
  ]);
  return {
    branch: branch.stdout.trim(),
    head: head.stdout.trim(),
    status: status.stdout,
    files: files.stdout,
  };
}

// A fresh macOS PTY can still be in canonical mode and reject a long command.
export async function submitFreshPaneCommand(ctx, paneId, command, execute = run) {
  const marker = "__PI_HERDSMAN_READY_" + randomUUID() + "__";
  await submitPaneCommand(ctx, paneId, "echo " + marker, execute);
  await nestedPaneInput(
    ctx,
    [
      "pane",
      "wait-output",
      paneId,
      "--regex",
      "^" + marker + "$",
      "--timeout",
      String(OBSERVATION_TIMEOUT_MS),
    ],
    execute,
  );
  await submitPaneCommand(ctx, paneId, command, execute);
}

async function startManagerMergeOrdinaryLead(ctx) {
  markStage(ctx, "manager-merge-ordinary-lead-setup");
  const gate = join(ctx.paths.root, "manager-merge-ordinary-lead");
  const { pane } = await nestedCommand(ctx, [
    "pane",
    "split",
    "--pane",
    ctx.rootPaneId,
    "--direction",
    "right",
    "--cwd",
    ctx.primaryCheckoutPath,
    "--no-focus",
  ]);
  markStage(ctx, "manager-merge-ordinary-lead-pane");
  assert.ok(pane?.pane_id && pane.pane_id !== ctx.rootPaneId);
  assert.equal(pane.workspace_id, ctx.rootWorkspaceId);
  assert.equal(resolve(pane.cwd), resolve(ctx.primaryCheckoutPath));
  markStage(ctx, "manager-merge-ordinary-lead-launch");
  const prompt = "MANAGER_MERGE_HOLD_ORDINARY_LEAD";
  const args = [
    ...candidateArgs({ ...ctx, model: "smoke-faux/manager-merge-ordinary-lead" }),
    "--tools",
    "bash",
    prompt,
  ];
  await submitFreshPaneCommand(
    ctx,
    pane.pane_id,
    rootCandidateCommand(["env", `SMOKE_MANAGER_MERGE_GATE=${gate}`, ...worktreePiCommand(args)]),
  );
  const observe = async () => {
    const { agents } = await nestedCommand(ctx, ["agent", "list"]);
    return agents?.find((agent) => agent.pane_id === pane.pane_id);
  };
  const session = await waitForEvidence(
    ctx,
    "manager-merge-ordinary-lead-active",
    async () => {
      const ready = await access(gate + ".ready").then(
        () => true,
        () => false,
      );
      const agent = await observe();
      const session = agent?.agent_session?.value;
      return { done: ready && agent?.agent_status === "working" && !!session, value: session };
    },
    { timeoutMs: 30_000, stallMs: MODEL_STALL_MS },
  );
  return {
    assertActive: async () => {
      const agent = await observe();
      assert.equal(agent?.workspace_id, ctx.rootWorkspaceId);
      assert.equal(agent?.agent_session?.value, session);
      assert.equal(agent?.agent_status, "working", "the same ordinary Lead must still be active");
    },
    release: () => writeFile(gate + ".release", ""),
  };
}

async function runManagerMergeSmoke(ctx) {
  const branch = `herdsman/smoke-manager-merge-${randomUUID()}`;
  ctx.owned.managerBranch = branch;
  ctx.managerRecovery = { branch };
  const manager = async () => rootSessionSnapshot(ctx);
  const completedHandoffs = (contents, assignmentId) =>
    projectMessageEntries(contents, branch, assignmentId).filter((entry) =>
      ["direct_response", "herd_settlement"].includes(entry.details?.kind),
    );

  await run("git", ["add", ".pi/coordinators/leads/managed-lead.md"], {
    cwd: ctx.rootCwd,
  });
  await run(
    "git",
    [
      "-c",
      "user.name=Herdsman Smoke",
      "-c",
      "user.email=smoke@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Configure Manager merge Lead",
    ],
    { cwd: ctx.rootCwd },
  );
  await prepareTrustedFixtureWorktree(ctx, branch);
  const primaryBefore = await managerMergeCheckoutState(ctx.primaryCheckoutPath);
  assert.equal(primaryBefore.branch, "main");
  assert.equal((await run("git", ["remote"], { cwd: ctx.rootCwd })).stdout.trim(), "");
  const remotePath = join(ctx.paths.root, "manager-merge-remote.git");
  await run("git", ["init", "--bare", remotePath], { cwd: ctx.paths.root });
  await run("git", ["push", remotePath, "refs/heads/main:refs/heads/main"], { cwd: ctx.rootCwd });
  const remote = "smoke-fixture";
  await run("git", ["remote", "add", remote, remotePath], { cwd: ctx.rootCwd });
  await waitForEvidence(
    ctx,
    "manager-merge-root-agent",
    async () => {
      const agents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
      return {
        done: agents.some(
          (agent) =>
            agent.pane_id === ctx.rootPaneId && typeof agent.agent_session?.value === "string",
        ),
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Manager mode active.",
    "--timeout",
    "15000",
  ]);
  await submitPaneCommand(ctx, ctx.rootPaneId, `MANAGER_MERGE_ASSIGN branch ${branch}`);

  const assigned = await waitForEvidence(
    ctx,
    "manager-merge-assignment",
    async () => {
      const topology = await nestedCommand(ctx, [
        "worktree",
        "list",
        "--workspace",
        ctx.rootWorkspaceId,
      ]);
      const worktree = captureManagerHandoffWorktree(ctx, topology.worktrees ?? [], branch);
      const session = await manager();
      const rows = session
        ? staffDelegateResults(session.contents).filter((row) => row.branch === branch)
        : [];
      if (rows.length !== 1 || !worktree)
        return {
          done: false,
          progress: { assignments: rows.length, worktree: !!worktree },
        };
      const row = rows[0];
      assert.ok(row.session && row.workspace_id);
      assert.equal(worktree.open_workspace_id, row.workspace_id);
      ctx.owned.managerWorkspaceId = row.workspace_id;
      return {
        done: true,
        value: { row, worktree, repoKey: topology.source?.repo_key },
      };
    },
    { timeoutMs: DEFAULT_MANAGER_READY_TIMEOUT_MS, stallMs: MODEL_STALL_MS },
  );
  const sourcePath = assigned.worktree.path;
  assert.ok(assigned.repoKey, "Herdr must expose the verified repository identity");
  const configPath = join(ctx.paths.piAgent, "pi-herdsman", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.managerGitPushPreapprovedRepos = [assigned.repoKey];
  await writeFile(configPath, JSON.stringify(config) + "\n");
  const assignmentPath = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "supervision-v2",
    createHash("sha256").update(nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName)).digest("hex"),
    "assignments",
    createHash("sha256").update(assigned.repoKey).digest("hex"),
    `${createHash("sha256").update(branch).digest("hex")}.json`,
  );
  const assignmentRecord = JSON.parse(await readFile(assignmentPath, "utf8"));
  assert.equal(assignmentRecord.branch, branch);
  assert.ok(sourcePath && sourcePath !== ctx.primaryCheckoutPath);

  const sourceReport = await waitForEvidence(
    ctx,
    "manager-merge-lead-source",
    async () => {
      const session = await manager();
      const reports = session ? completedHandoffs(session.contents, assignmentRecord.id) : [];
      const report = reports.at(-1);
      const sha = report?.details?.senderEnvironment?.git?.head;
      return {
        done: !!sha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha),
        value: { sha, report },
      };
    },
    { timeoutMs: DEFAULT_MANAGER_READY_TIMEOUT_MS, stallMs: MODEL_STALL_MS },
  );
  assert.ok(
    sourceReport.report,
    "Manager must receive the Lead's completed handoff before integration",
  );
  const initialSha = sourceReport.sha;
  const sourceInitial = await managerMergeCheckoutState(sourcePath);
  assert.equal(sourceInitial.branch, branch);
  assert.equal(sourceInitial.head, initialSha);
  assert.equal(sourceInitial.status, "");

  await run(
    "git",
    [
      "-c",
      "user.name=Herdsman Smoke",
      "-c",
      "user.email=smoke@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "Independent target advance",
    ],
    { cwd: ctx.rootCwd },
  );
  const targetAdvanced = await managerMergeCheckoutState(ctx.primaryCheckoutPath);
  assert.equal(targetAdvanced.branch, "main");
  assert.notEqual(targetAdvanced.head, primaryBefore.head);
  const expectedTree = (
    await run("git", ["merge-tree", "--write-tree", targetAdvanced.head, initialSha], {
      cwd: ctx.primaryCheckoutPath,
    })
  ).stdout.trim();
  const alternate = "herdsman/smoke-manager-switch";
  await run("git", ["push", remotePath, `${targetAdvanced.head}:refs/heads/${alternate}`], {
    cwd: ctx.primaryCheckoutPath,
  });
  const trackingRef = `refs/remotes/${remote}/main`;
  assert.equal(
    (await run("git", ["for-each-ref", trackingRef], { cwd: ctx.primaryCheckoutPath })).stdout,
    "",
  );
  const inspectPrompt = `MANAGER_MERGE_INSPECT ${targetAdvanced.head}`;
  await submitPaneCommand(ctx, ctx.rootPaneId, inspectPrompt);
  const { inspection, fetch } = await waitForEvidence(
    ctx,
    "manager-merge-inspection-and-fetch",
    async () => {
      const session = await manager();
      const inspection = session ? managerMergeToolRows(session.contents, "git_inspect") : [];
      const fetch = session ? managerMergeToolRows(session.contents, "git_manage")[0] : undefined;
      return {
        done:
          !!session &&
          !!assistantResultForSession(session, inspectPrompt, "MANAGER_MERGE_INSPECTION_DONE"),
        value: { inspection, fetch },
      };
    },
    { timeoutMs: DEFAULT_MANAGER_READY_TIMEOUT_MS, stallMs: MODEL_STALL_MS },
  );
  assert.deepEqual(
    inspection.map((row) => row.arguments.action),
    ["status", "compare", "log"],
  );
  for (const row of inspection) {
    assert.equal(row.result.isError, false);
    assert.equal(row.result.details.action, row.arguments.action);
  }
  const [status, compare, log] = inspection.map((row) => row.result.details);
  assert.equal(status.checkout.available, true);
  assert.equal(status.checkout.branch, targetAdvanced.branch);
  assert.equal(status.checkout.head, targetAdvanced.head);
  assert.equal(status.checkout.dirty, false);
  assert.equal(compare.base.sha, targetAdvanced.head);
  assert.equal(compare.head.sha, initialSha);
  assert.equal(compare.relationship, "diverged");
  assert.deepEqual(
    log.commits.map((commit) => commit.sha),
    [initialSha],
  );
  assert.ok(fetch?.result, "Manager must call fetch after successful inspection");
  assert.deepEqual(fetch.arguments, { action: "fetch" });
  assert.equal(fetch.result.isError, false);
  assert.equal(fetch.result.details.remote, remote);
  assert.equal(fetch.result.details.refreshed, true);
  assert.equal(
    (
      await run("git", ["rev-parse", "--verify", trackingRef], { cwd: ctx.primaryCheckoutPath })
    ).stdout.trim(),
    primaryBefore.head,
  );
  assert.deepEqual(await managerMergeCheckoutState(ctx.primaryCheckoutPath), targetAdvanced);
  assert.deepEqual(await managerMergeCheckoutState(sourcePath), sourceInitial);

  const gitAction = async (args) => {
    const prompt = `MANAGER_MERGE_GIT ${JSON.stringify(args)}`;
    await submitPaneCommand(ctx, ctx.rootPaneId, prompt);
    const row = await waitForEvidence(
      ctx,
      `manager-merge-git-${args.action}-${args.branch ?? args.commit}`,
      async () => {
        const session = await manager();
        if (!session) return { done: false };
        const row = managerMergeToolRows(session.contents, "git_manage").find((candidate) =>
          Object.entries(args).every(([key, value]) => candidate.arguments?.[key] === value),
        );
        return {
          done: !!assistantResultForSession(session, prompt, "MANAGER_MERGE_GIT_DONE"),
          value: row,
        };
      },
      { timeoutMs: 30_000, stallMs: MODEL_STALL_MS },
    );
    assert.ok(row?.result);
    assert.equal(row.result.isError, false, row.result.content);
    return row.result.details;
  };
  const created = await gitAction({
    action: "branch",
    branch: alternate,
    start_point: primaryBefore.head,
  });
  assert.equal(created.created, true);
  assert.equal(created.head, primaryBefore.head);
  assert.deepEqual(await managerMergeCheckoutState(ctx.primaryCheckoutPath), targetAdvanced);
  const ordinaryLead = await startManagerMergeOrdinaryLead(ctx);
  const switchBranch = async (target) => {
    await ordinaryLead.assertActive();
    const details = await gitAction({ action: "switch", branch: target });
    await ordinaryLead.assertActive();
    assert.equal(details.branch, target);
    return details;
  };

  let complete;
  try {
    const assignmentBeforeRefusal = await readFile(assignmentPath, "utf8");
    const refused = await switchBranch(branch);
    assert.equal(refused.switched, false);
    assert.match(refused.reason, /already (?:used by|checked out (?:at|in another)) worktree/i);
    assert.deepEqual(await managerMergeCheckoutState(ctx.primaryCheckoutPath), targetAdvanced);
    assert.deepEqual(await managerMergeCheckoutState(sourcePath), sourceInitial);
    assert.equal(await readFile(assignmentPath, "utf8"), assignmentBeforeRefusal);

    const switched = await switchBranch(alternate);
    assert.equal(switched.switched, true);
    assert.equal(switched.previous.branch, targetAdvanced.branch);
    assert.equal(switched.previous.head, targetAdvanced.head);
    assert.equal(switched.current.branch, alternate);
    assert.equal(switched.current.head, primaryBefore.head);
    const alternateState = await managerMergeCheckoutState(ctx.primaryCheckoutPath);
    assert.equal(alternateState.branch, alternate);
    assert.equal(alternateState.head, primaryBefore.head);
    const updated = await gitAction({ action: "merge", commit: `${remote}/${alternate}` });
    assert.equal(updated.merged, true);
    assert.equal(updated.current.head, targetAdvanced.head);
    assert.equal(updated.current.branch, alternate);
    await ordinaryLead.assertActive();

    const restored = await switchBranch(targetAdvanced.branch);
    assert.equal(restored.switched, true);
    assert.deepEqual(await managerMergeCheckoutState(ctx.primaryCheckoutPath), targetAdvanced);

    const mergePrompt = `MANAGER_MERGE_ATTEMPT ${initialSha} ${targetAdvanced.branch} ${targetAdvanced.head}`;
    await submitPaneCommand(ctx, ctx.rootPaneId, mergePrompt);
    complete = await waitForEvidence(
      ctx,
      "manager-merge-complete",
      async () => {
        const session = await manager();
        const rows = session ? managerMergeToolRows(session.contents, "integrate_branch") : [];
        const matching = rows.find((row) => row.arguments?.expected_head === initialSha);
        return { done: !!matching?.result, value: matching };
      },
      { timeoutMs: DEFAULT_MANAGER_READY_TIMEOUT_MS, stallMs: MODEL_STALL_MS },
    );
    await ordinaryLead.assertActive();
  } finally {
    await ordinaryLead.release();
  }
  assert.deepEqual(complete.arguments, {
    branch,
    expected_head: initialSha,
    target_branch: targetAdvanced.branch,
    expected_target_head: targetAdvanced.head,
  });
  assert.equal(complete.result.isError, false, complete.result.content);
  assert.equal(complete.result.details.status, "complete", complete.result.content);
  assert.equal(complete.result.details.source_head, initialSha);
  assert.equal(complete.result.details.target_branch, "main");
  assert.equal(complete.result.details.integrated, true);
  assert.equal(complete.result.details.checkout_removed, true);
  assert.equal(complete.result.details.assignment_retired, true);
  const finalTarget = await managerMergeCheckoutState(ctx.primaryCheckoutPath);
  assert.equal(finalTarget.branch, "main", "target branch identity must remain main");
  assert.equal(
    (
      await run("git", ["show", "-s", "--format=%P", "HEAD"], {
        cwd: ctx.primaryCheckoutPath,
      })
    ).stdout.trim(),
    `${targetAdvanced.head} ${initialSha}`,
    "verified target must be a two-parent merge of the observed target and accepted source",
  );
  assert.equal(finalTarget.status, "");
  await run("git", ["merge-base", "--is-ancestor", initialSha, finalTarget.head], {
    cwd: ctx.primaryCheckoutPath,
  });
  assert.equal(
    (
      await run("git", ["rev-parse", "HEAD^{tree}"], {
        cwd: ctx.primaryCheckoutPath,
      })
    ).stdout.trim(),
    expectedTree,
  );
  await run("git", ["merge-base", "--is-ancestor", targetAdvanced.head, finalTarget.head], {
    cwd: ctx.primaryCheckoutPath,
  });
  const finalTopology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  assert.equal(
    (finalTopology.worktrees ?? []).filter((item) => item.branch === branch).length,
    0,
    "only the exact integrated source worktree must be automatically removed",
  );
  assert.equal(finalTopology.source?.repo_key, assigned.repoKey);
  assert.ok(
    (finalTopology.worktrees ?? []).some(
      (item) => item.branch === "main" && resolve(item.path) === resolve(ctx.primaryCheckoutPath),
    ),
    "the primary main worktree must remain",
  );
  await assert.rejects(
    readFile(assignmentPath),
    { code: "ENOENT" },
    "the exact active assignment must be retired",
  );
  const finalAgents = (await nestedCommand(ctx, ["agent", "list"])).agents ?? [];
  assert.equal(
    finalAgents.some((agent) => agent.workspace_id === assigned.row.workspace_id),
    false,
    "the exact assigned Lead workspace must be absent after retirement",
  );
  ctx.owned.managerWorktreeRetirementRequested = true;
  const published = await gitAction({
    action: "push",
    remote,
    branch: "main",
    expected_head: finalTarget.head,
  });
  assert.equal(published.pushed, true);
  assert.equal(published.head, finalTarget.head);
  assert.equal(
    (await run("git", ["rev-parse", "refs/heads/main"], { cwd: remotePath })).stdout.trim(),
    finalTarget.head,
  );
  assert.deepEqual(await managerMergeCheckoutState(ctx.primaryCheckoutPath), finalTarget);
}

export function managerRecoveryResumePrompt(branch) {
  return `Resume the existing work on branch ${branch}.\n\nCall resume_work using only:\n${JSON.stringify({ branch, message: managerRecoveryResumeInstruction() })}\n\nDo not start new work.\n\nAfter recovery succeeds, reply exactly PI_HERDSMAN_MANAGER_RECOVERY_RECOVERED and end the turn.`;
}

export function managerRecoveryResumeInstruction() {
  return "PI_HERDSMAN_MANAGER_RECOVERY_FRESH_INSTRUCTION: changed priority — inspect package.json before continuing the existing assignment; preserve its current changes.";
}

export function managerRecoveryRetiredResumePrompt(branch) {
  return `Attempt to resume the retired assignment on ${branch}. Call resume_work exactly once using only ${JSON.stringify({ branch, message: managerRecoveryResumeInstruction() })}. Do not delegate new work. After the tool fails because there is no assignment, reply exactly PI_HERDSMAN_MANAGER_RECOVERY_RETIRED and end the turn.`;
}

export function managerRecoveryPostRecoveryPrompt() {
  return "Recall the exact context marker you were instructed to remember before recovery using your prior conversation context. This information must reach the Manager before your normal result boundary, so send it now with message_manager. If information can wait until the normal result boundary, do not send it early; let the automatic result handoff carry it. Use exactly the recalled marker as the message and no other tool.";
}

export function managerRecoveryLeadContextPrompt(marker) {
  return `Remember this exact context marker for later: ${marker}\n\nReply with exactly the marker and do not call any tools.`;
}

export function managerRecoveryStopPrompt(branch) {
  return `Pause the existing project work. Call stop_lead exactly once using only ${JSON.stringify({ branch })}. After stop_lead succeeds, reply exactly PI_HERDSMAN_MANAGER_RECOVERY_PAUSED.`;
}

export function managerRecoveryReviewPrompt(branch) {
  return `Use message_staff to send a nonblocking request for the Lead to confirm readiness for review of ${branch}. Routine information that can wait should be left to the Lead's automatic result handoff. Then end the turn.`;
}

export function managerRecoveryResumeOnlyPrompt(branch) {
  return `Resume the existing project work on the exact full branch string ${JSON.stringify(branch)}. Copy that branch string verbatim; do not shorten, summarize, normalize, or otherwise alter it.\n\nCall resume_work exactly once using only these arguments:\n${JSON.stringify({ branch, message: managerRecoveryResumeInstruction() })}\n\nDo not call any other tool.\n\nAfter resume_work succeeds, reply exactly:\nPI_HERDSMAN_MANAGER_RECOVERY_RESUMED`;
}

export function managerRecoveryResumeDiagnostics(contents, prompt) {
  const entries = sessionEntries(contents);
  const byId = new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
  const isDescendantOf = (entry, ancestorId) => {
    const visited = new Set();
    let parentId = entry.parentId;
    while (parentId && !visited.has(parentId)) {
      if (parentId === ancestorId) return true;
      visited.add(parentId);
      parentId = byId.get(parentId)?.parentId;
    }
    return false;
  };
  const promptEntry = entries.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      messageText(entry.message.content) === prompt,
  );
  if (!promptEntry) return [];
  return entries.flatMap((entry) => {
    if (
      entry.type !== "message" ||
      entry.message?.role !== "assistant" ||
      !isDescendantOf(entry, promptEntry.id)
    )
      return [];
    return (Array.isArray(entry.message.content) ? entry.message.content : [])
      .filter((part) => part.type === "toolCall" && part.name === "resume_work")
      .map((call) => {
        const result = entries.find(
          (candidate) =>
            candidate.type === "message" &&
            candidate.message?.role === "toolResult" &&
            candidate.message.toolName === "resume_work" &&
            candidate.message.toolCallId === call.id,
        );
        return {
          branch: call.arguments?.branch ?? null,
          arguments: call.arguments ?? null,
          result: result
            ? {
                isError: result.message.isError === true,
                details: result.message.details ?? null,
                content: messageText(result.message.content),
              }
            : null,
        };
      });
  });
}

export function initialPromptForScenario(scenario, ctx) {
  switch (scenario) {
    case "herdr-tui":
      return corePrompt(ctx.expectedPackage);
    case "continuation":
      return continuationPrompt();
    case "chief-tree":
      return "Reply exactly with PI_HERDSMAN_CHIEF_TREE_STARTUP.";
    case "role-switching":
      return "SMOKE_ROLE_SWITCH 0 flexible";
    case "supervisor-agent":
      return "Reply exactly with PI_HERDSMAN_SUPERVISOR_AGENT_STARTUP.";
    case "chief-manager":
      return "Reply exactly with CHIEF_MANAGER_SMOKE_STARTUP.";
    case "manager-recovery":
      return undefined;
    case "active-stop":
      return "Reply exactly PI_HERDSMAN_ACTIVE_STOP_READY";
    case "manager-bootstrap":
      return undefined;
    case "terminal-failure":
      return undefined;
    case "agent-terminal-failure":
    case "manager-handoff":
    case "manager-merge":
      return undefined;
    case "agent-crash-recovery":
      return undefined;
    case "deep-chain":
      return deepChainPrompt();
    default:
      throw new Error(`unknown smoke scenario: ${scenario}`);
  }
}

export async function runScenario(ctx, scenario) {
  markStage(ctx, scenario);
  switch (scenario) {
    case "herdr-tui":
      return runHerdrTuiSmoke(ctx);
    case "continuation":
      return runContinuationSmoke(ctx);
    case "chief-tree":
      return runChiefTreeSmoke(ctx);
    case "role-switching":
      return runRoleSwitchingSmoke(ctx);
    case "chief-manager":
      return runChiefManagerSmoke(ctx);
    case "supervisor-agent":
      return runSupervisorAgentSmoke(ctx);
    case "manager-recovery":
      return runManagerRecoverySmoke(ctx);
    case "active-stop":
      return runActiveStopSmoke(ctx);
    case "manager-bootstrap":
      return runManagerBootstrapSmoke(ctx);
    case "terminal-failure":
      return runTerminalFailureSmoke(ctx);
    case "agent-terminal-failure":
      return runAgentTerminalFailureSmoke(ctx);
    case "manager-handoff":
      return runManagerHandoffSmoke(ctx);
    case "manager-merge":
      return runManagerMergeSmoke(ctx);
    case "agent-crash-recovery":
      return runAgentCrashRecoverySmoke(ctx);
    case "deep-chain":
      return runDeepChainSmoke(ctx);
    default:
      throw new Error(`unknown smoke scenario: ${scenario}`);
  }
}

function hasExtensionArg(argv, extension) {
  return argv.some((arg, index) => arg === "--extension" && argv[index + 1] === extension);
}

function escapedPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function commandLineHasPath(cmdline, path) {
  return new RegExp(`(?:^|[\\s"'])${escapedPattern(path)}(?:$|[\\s"'])`).test(cmdline);
}

function supportedPiInvocation(proc) {
  if (typeof proc.name === "string" && ["herdr", "herdr.exe"].includes(proc.name.toLowerCase()))
    return false;
  const argv = proc.argv;
  if (Array.isArray(argv)) {
    if (typeof argv[0] !== "string") return false;
    const executable = argv[0].replaceAll("\\", "/").split("/").at(-1);
    if (executable === "pi") return true;
    return (
      ["node", "node.exe"].includes(executable) &&
      argv[1] === worktreePi &&
      argv[0] === process.execPath
    );
  }
  if (typeof proc.cmdline !== "string") return false;
  // Herdr reports a command representation, not a shell program. Tokenize only
  // the simple quoted/unquoted form its process-info contract emits.
  const tokens = proc.cmdline
    .match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/gu)
    ?.map((token) =>
      token.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/u, (_match, double, single) => double ?? single),
    );
  if (!tokens?.length) return false;
  if (typeof tokens[0] !== "string") return false;
  const executable = tokens[0].replaceAll("\\", "/").split("/").at(-1);
  if (executable === "pi") return true;
  return (
    ["node", "node.exe"].includes(executable) &&
    tokens[0] === process.execPath &&
    tokens[1] === worktreePi
  );
}

// Only summaries built here are shared by the private artifact and the console.
const tuiDiagnostics = Symbol("tuiDiagnostics");
const matchSources = ["argv", "cmdline", "process-title", "mac-startup"];

function diagnosticElapsed(start) {
  return Math.min(3_600_000, Math.max(0, Date.now() - start));
}

export function candidateStartObserver(ctx) {
  const started = Date.now();
  const enabled = ["agent-terminal-failure", "agent-crash-recovery"].includes(ctx.scenario);
  const summary = {
    witnessEnabled: !!ctx.macStartup,
    observations: 0,
    missing: 0,
    mismatched: 0,
    unavailable: 0,
    matched: 0,
  };
  if (enabled) ctx[tuiDiagnostics] = { candidate: summary };
  return (records, matches = []) => {
    if (enabled) {
      const source = records?.find((r) =>
        matchSources.includes(r.processMatchSource),
      )?.processMatchSource;
      const category = !records
        ? "unavailable"
        : source
          ? "matched"
          : records.some((r) => (r.argvPresent ? r.argvLength > 0 : r.cmdlineNonempty))
            ? "mismatched"
            : "missing";
      summary.observations = Math.min(100_000, summary.observations + 1);
      summary[category] = Math.min(100_000, summary[category] + 1);
      summary.last = {
        category,
        elapsedMs: diagnosticElapsed(started),
        supportedInvocation: records?.some((r) => r.supportedInvocation === true) ?? false,
        candidateExtensionMatch:
          records?.some((r) =>
            r.argvPresent
              ? r.candidateExtensionArgMatch === true
              : r.candidateExtensionCmdlineMatch === true,
          ) ?? false,
        integrationExtensionMatch:
          records?.some((r) =>
            r.argvPresent
              ? r.integrationExtensionArgMatch === true
              : r.integrationExtensionCmdlineMatch === true,
          ) ?? false,
      };
      summary.first ??= summary.last;
      if (source) summary.matchSource = source;
    }
    // Only matched PIDs count as progress, never diagnostic activity.
    return {
      pids: matches
        .map((proc) => proc.pid)
        .filter(Boolean)
        .sort(),
    };
  };
}

function candidateProcessMatch(proc, extension, integration) {
  if (proc[verifiedMacStartup]) return "mac-startup";
  if (Array.isArray(proc.argv)) {
    if (
      supportedPiInvocation(proc) &&
      hasExtensionArg(proc.argv, extension) &&
      hasExtensionArg(proc.argv, integration)
    )
      return "argv";
    // shortcut: accepts Pi's exact process title when Linux hides CLI args, later scenario evidence still proves loaded extensions; upgrade when Herdr exposes executable and extension provenance.
    if (
      proc.name === "pi" &&
      proc.argv.length === 1 &&
      proc.argv[0] === "pi" &&
      proc.cmdline === "pi" &&
      Number.isSafeInteger(proc.pid) &&
      proc.pid > 0
    )
      return "process-title";
    return null;
  }
  if (typeof proc.cmdline === "string")
    return commandLineHasPath(proc.cmdline, extension) &&
      commandLineHasPath(proc.cmdline, integration) &&
      supportedPiInvocation(proc)
      ? "cmdline"
      : null;
  return null;
}

function candidateProcess(processInfo, extension, integration) {
  return (processInfo?.process_info?.foreground_processes ?? []).filter((proc) =>
    candidateProcessMatch(proc, extension, integration),
  );
}

export function listedPanes(value) {
  assert.ok(Array.isArray(value?.panes), "Herdr pane list result is malformed");
  return value.panes.map((pane) => {
    assert.ok(
      typeof pane?.pane_id === "string" && pane.pane_id,
      "Herdr pane list entry is malformed",
    );
    return { paneId: pane.pane_id };
  });
}

export async function inspectPaneProcesses(
  panes,
  rootPaneId,
  inspect,
  extension,
  integration,
  stage,
) {
  const paneIds = [
    ...new Set(panes.map((pane) => (typeof pane === "string" ? pane : pane.paneId))),
  ].filter((paneId) => paneId && paneId !== rootPaneId);
  const inspected = await Promise.all(
    paneIds.map(async (paneId) => {
      try {
        return { paneId, info: await inspect(paneId) };
      } catch (error) {
        if (error?.code === "SMOKE_PROTOCOL") throw error;
        return { paneId, error: error?.message ?? String(error) };
      }
    }),
  );
  const records = inspected.flatMap(({ paneId, info, error }) => {
    const processes = info?.process_info?.foreground_processes;
    if (error)
      return [
        {
          paneId,
          pid: null,
          processMatch: false,
          error,
          ...(stage ? { stage } : {}),
        },
      ];
    if (!Array.isArray(processes) || !processes.length)
      return [
        {
          paneId,
          pid: null,
          processMatch: false,
          error: "no foreground process records",
          ...(stage ? { stage } : {}),
        },
      ];
    return processes.map((proc) => {
      const processMatchSource = candidateProcessMatch(proc, extension, integration);
      return {
        paneId,
        pid: proc.pid ?? null,
        parentPid: proc.parent_pid ?? null,
        processName: ["pi", "node"].includes(proc.name) ? proc.name : "other",
        processMatch: !!processMatchSource,
        processMatchSource,
        error: null,
        ...(stage
          ? {
              stage,
              argvPresent: Array.isArray(proc.argv),
              argvLength: Array.isArray(proc.argv) ? Math.min(proc.argv.length, 10000) : null,
              candidateExtensionArgMatch:
                Array.isArray(proc.argv) && hasExtensionArg(proc.argv, extension),
              integrationExtensionArgMatch:
                Array.isArray(proc.argv) && hasExtensionArg(proc.argv, integration),
              cmdlinePresent: typeof proc.cmdline === "string",
              ...(stage === "candidate-start"
                ? {
                    cmdlineNonempty: typeof proc.cmdline === "string" && !!proc.cmdline.trim(),
                    integrationExtensionCmdlineMatch:
                      typeof proc.cmdline === "string" &&
                      commandLineHasPath(proc.cmdline, integration),
                  }
                : {}),
              supportedInvocation: supportedPiInvocation(proc),
              candidateExtensionCmdlineMatch:
                typeof proc.cmdline === "string" && commandLineHasPath(proc.cmdline, extension),
            }
          : {}),
      };
    });
  });
  const verified = new Map();
  for (const record of records) {
    if (record.processMatch && record.pid != null)
      verified.set(`${record.paneId}\0${record.pid}`, record);
  }
  return { records, verified: [...verified.values()] };
}

export async function bestEffortProcessDiagnostics(...args) {
  try {
    return (await inspectPaneProcesses(...args)).records.slice(0, 40);
  } catch (error) {
    return { error: String(error?.message ?? error).slice(0, 500) };
  }
}

async function verifyCandidatePane(ctx, paneId, info) {
  const proc = macCandidate(info?.process_info, paneId);
  if (!ctx.macStartup || !proc) return;
  const { pid } = proc;
  const dir = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
  const witness = await readMacStartupJson(join(dir, "smoke-mac-startup-" + pid + ".json"), 8192);
  if (
    !witness ||
    typeof witness.piSessionFile !== "string" ||
    !isSessionDescendant(ctx.paths.piSessions, witness.piSessionFile)
  )
    return;
  const managed = ctx.scenario === "herdr-tui" && paneId !== ctx.rootPaneId;
  let receipt, state, ready;
  if (managed) {
    const label = witness.agentLabel;
    if (
      !["smoke-core-implementer", "smoke-core-next", "smoke-core-scout"].includes(label) ||
      typeof witness.mailbox !== "string"
    )
      return;
    const root = await rootSessionSnapshot(ctx);
    if (!root) return;
    const entries = sessionEntries(root.contents);
    const ownerId = entries.find((entry) => entry.type === "session")?.id;
    if (label === "smoke-core-scout") {
      const parent = macAssignment(entries, ownerId, "smoke-core-implementer");
      if (!parent || parent.session_id !== witness.ownerSessionId) return;
      const session = await exactIsolatedSession(ctx, parent.session_id);
      if (!session || session.path !== parent.session_path) return;
      receipt = macAssignment(sessionEntries(session.contents), session.id, label);
    } else receipt = macAssignment(entries, ownerId, label);
    if (!receipt) return;
    const name = basename(witness.mailbox);
    const mailbox = join(dir, "mailboxes-v5", name);
    if (
      !/^[0-9a-f]{32}$/.test(name) ||
      mailbox !== witness.mailbox ||
      !(await lstat(mailbox)).isDirectory()
    )
      return;
    [state, ready] = await Promise.all(
      ["state.json", "startup.json"].map((file) => readMacStartupJson(join(mailbox, file), 65536)),
    );
  }
  // The startup sample precedes both observations. Recheck the same generation afterwards.
  const [listing, current] = await Promise.all([
    tryNestedCommand(ctx, ["agent", "list"]),
    tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]),
  ]);
  if (!listing.ok || !current.ok || macCandidate(current.value?.process_info, paneId)?.pid !== pid)
    return;
  const { stdout } = await run(ctx.macStartup.helper, [String(pid), "execution"], {
    encoding: "buffer",
    env: {},
    timeout: 1000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024 + 8192,
  }).catch(() => ({}));
  if (!stdout) return;
  const live = parseCoreProcessSnapshot(stdout, "execution", "darwin");
  if (
    matchesMacStartup({
      ...ctx.macStartup,
      witness,
      pane: { paneId, pid },
      agents: listing.value.agents,
      live,
      managed,
      state,
      ready,
      receipt,
    })
  )
    proc[verifiedMacStartup] = true;
}

async function observeCandidatePane(ctx, paneId) {
  const result = await tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
  if (result.ok) await verifyCandidatePane(ctx, paneId, result.value);
  return result;
}

async function managerCandidatePane(ctx, paneId) {
  const info = await nestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
  await verifyCandidatePane(ctx, paneId, info);
  return info;
}

async function inspectCandidateProcesses(ctx, reportArguments = false) {
  const listed = await tryNestedCommand(ctx, ["pane", "list"]);
  if (!listed.ok) throw observationFailure(listed.error);
  const inspection = await inspectPaneProcesses(
    listedPanes(listed.value),
    ctx.rootPaneId,
    async (paneId) => {
      const result = await observeCandidatePane(ctx, paneId);
      if (!result.ok) throw observationFailure(result.error);
      return result.value;
    },
    ctx.candidateExtension,
    ctx.herdrStateExtension,
    reportArguments ? "core-gate" : undefined,
  );
  const unresolved = inspection.records
    .filter((record) => record.error)
    .map((record) => ({ paneId: record.paneId, error: record.error }));
  return {
    ...inspection,
    paneIds: listedPanes(listed.value).map(({ paneId }) => paneId),
    unresolved,
  };
}

async function rootSessionSnapshot(ctx) {
  const observed = await tryNestedCommand(ctx, ["agent", "list"]);
  if (!observed.ok) throw observationFailure(observed.error);
  const listed = observed.value;
  const rootAgent = (listed.agents ?? []).find((agent) => agent.pane_id === ctx.rootPaneId);
  const sessionPath = rootAgent?.agent_session?.value;
  if (!sessionPath || rootAgent.agent_session?.kind !== "path") return null;
  const absolutePath = resolve(sessionPath);
  const sessionRoot = resolve(ctx.paths.piSessions);
  const relativePath = relative(sessionRoot, absolutePath);
  if (
    !relativePath ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  )
    throw new Error("root Pi session path is outside the isolated session directory");
  let details;
  try {
    details = await lstat(absolutePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!details.isFile() || details.isSymbolicLink())
    throw new Error("root Pi session is not a regular isolated session file");
  if (details.size > MAX_SESSION_BYTES)
    throw new Error(`root Pi session exceeds ${MAX_SESSION_BYTES} byte read limit`);
  const contents = await readFile(absolutePath, "utf8");
  const header = sessionEntries(contents).find((entry) => entry.type === "session");
  if (!header) return null;
  if (header.cwd !== ctx.rootCwd)
    throw new Error("root Pi session cwd does not match the candidate repository");
  return { path: absolutePath, status: rootAgent.agent_status, contents };
}

function smokeAgentLabel(agent) {
  return agent?.label ?? agent?.agent_label ?? agent?.agent;
}

const SMOKE_MAILBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function smokeMailboxMatchesIdentity(state, identity) {
  return (
    state?.ownerSessionId === identity.ownerSessionId &&
    state?.piSessionId === identity.piSessionId &&
    (state?.activeRequestId === identity.requestId ||
      state?.completedRequestId === identity.requestId)
  );
}

async function readSmokeMailboxStates(ctx) {
  const root = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
  let dirs;
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const states = [];
  for (const dir of dirs) {
    if (!/^[0-9a-f]{32}$/u.test(dir.name)) {
      if (dir.isDirectory() || dir.isSymbolicLink() || !dir.isFile())
        throw new Error("smoke mailbox inventory contains an unsafe entry");
      continue;
    }
    if (dir.isSymbolicLink() || !dir.isDirectory())
      throw new Error("smoke mailbox inventory contains an unsafe entry");
    const directory = join(root, dir.name);
    const statePath = join(directory, "state.json");
    let stateStat;
    try {
      stateStat = await lstat(statePath);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!stateStat.isFile() || stateStat.isSymbolicLink() || stateStat.size > 65536)
      throw new Error("smoke mailbox state is not a bounded regular file");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    states.push({ directory, state });
  }
  return states;
}

async function readSmokeMailboxRecord(directory, filename, maxBytes, description) {
  const path = join(directory, filename);
  try {
    const details = await lstat(path);
    if (!details.isFile() || details.isSymbolicLink() || details.size > maxBytes)
      throw new Error(`smoke mailbox ${description} is not a bounded regular file`);
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readSmokeMailboxRequest(directory, requestId) {
  if (typeof requestId !== "string" || requestId.length !== 36 || !SMOKE_MAILBOX_ID.test(requestId))
    throw new Error("smoke mailbox assignment request identity is invalid");
  return readSmokeMailboxRecord(directory, `request-${requestId}.json`, 4 * 1024 * 1024, "request");
}

export async function verifyCrashRecoveryRequest({ directory, state }) {
  const request = await readSmokeMailboxRequest(directory, state.activeRequestId);
  if (request === undefined) return null;
  assert.ok(
    request?.requestId === state.activeRequestId &&
      request.runId === state.runId &&
      request.ownerSessionId === state.ownerSessionId,
    "accepted target request identity mismatch",
  );
  return {
    requestId: request.requestId,
    runId: request.runId,
    ownerSessionId: request.ownerSessionId,
  };
}

async function smokeMailbox(ctx, identity) {
  if (typeof identity.requestId !== "string" || !SMOKE_MAILBOX_ID.test(identity.requestId))
    throw new Error("smoke mailbox assignment request identity is invalid");
  const matches = (await readSmokeMailboxStates(ctx)).filter(({ state }) =>
    smokeMailboxMatchesIdentity(state, identity),
  );
  if (matches.length > 1) throw new Error("smoke mailbox assignment identity is ambiguous");
  if (!matches.length) return undefined;
  const { directory, state } = matches[0];
  const request = await readSmokeMailboxRequest(directory, identity.requestId);
  const ask = state.pendingAskId
    ? await readSmokeMailboxRecord(directory, "ask.json", 4 * 1024 * 1024, "ask")
    : undefined;
  return { directory, state, request, ask };
}

async function smokeManagedAgentRecords(ctx, agents) {
  const mailboxes = await readSmokeMailboxStates(ctx);
  const bySession = new Map();
  for (const mailbox of mailboxes) {
    const sessionId = mailbox.state.piSessionId;
    if (typeof sessionId !== "string") continue;
    const matches = bySession.get(sessionId) ?? [];
    matches.push(mailbox);
    bySession.set(sessionId, matches);
  }
  return Promise.all(
    agents.map(async (agent) => {
      const session = await isolatedSessionDetails(ctx, agent);
      if (!session) return { agent, session, mailbox: undefined };
      const matches = bySession.get(session.id) ?? [];
      if (matches.length > 1) throw new Error("smoke mailbox session identity is ambiguous");
      return { agent, session, mailbox: matches[0] };
    }),
  );
}

export async function crashOperation(ctx, stage, operation) {
  markStage(ctx, stage);
  const started = Date.now();
  try {
    return await operation(stage);
  } catch (error) {
    const code = error?.code;
    const herdrCode = herdrErrorCode(error);
    const exit = Number.isInteger(code) && code >= 0 && code <= 255 ? code : null;
    const signal = error?.signal
      ? ["SIGTERM", "SIGKILL", "SIGINT"].includes(error.signal)
        ? error.signal
        : "other"
      : null;
    const diagnostics = (ctx[tuiDiagnostics] ??= {});
    diagnostics.restartFailure = {
      stage: smokeErrorLabel(stage, "unknown"),
      elapsedMs: diagnosticElapsed(started),
      category: [
        "SMOKE_STALLED",
        "SMOKE_TIMEOUT",
        "SMOKE_PROTOCOL",
        "SMOKE_EVIDENCE",
        "ERR_ASSERTION",
      ].includes(code)
        ? code
        : signal
          ? "signal"
          : exit !== null
            ? "exit"
            : "unclassified",
      exit,
      signal,
      herdrCode: ["pane_not_found", "workspace_not_found", "tab_not_found"].includes(herdrCode)
        ? herdrCode
        : null,
    };
    throw error;
  }
}

async function restartNestedHerdr(ctx) {
  await crashOperation(ctx, "crash-recovery-server-stop", async () => {
    await run("herdr", ["server", "stop"], {
      env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
    });
  });
  await crashOperation(ctx, "crash-recovery-server-stopped", async (stage) => {
    await waitForEvidence(
      ctx,
      stage,
      async () => {
        const status = await tryHerdr(["status", "--json"], {
          env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
          timeout: OBSERVATION_TIMEOUT_MS,
        });
        return {
          done: !status.ok || status.value?.server?.running === false,
          observationError: status.ok ? undefined : status.error,
          evidence: status.ok ? status.value?.server : undefined,
        };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
  });
  await crashOperation(ctx, "crash-recovery-server-start", async () => {
    await run(
      "herdr",
      ["pane", "run", ctx.owned.hostPaneId, shellCommand(["herdr", "--session", ctx.sessionName])],
      { env: ctx.parentEnv },
    );
  });
  await crashOperation(ctx, "crash-recovery-server-ready", async (stage) => {
    await waitForNestedHerdr(ctx, stage);
  });
  await crashOperation(ctx, "crash-recovery-server-status", async () => {
    const status = await nestedCommand(ctx, ["status", "--json"]);
    requireNestedHerdrServer(status, ctx.sessionName, ctx.nestedServerVersion);
  });
}

async function runAgentCrashRecoverySmoke(ctx) {
  assert.ok(
    ctx.paths.root &&
      resolve(ctx.paths.xdgConfig).startsWith(`${resolve(ctx.paths.root)}${sep}`) &&
      /^phs-[0-9a-f-]{12}$/.test(ctx.sessionName) &&
      ctx.owned.hostPaneId,
    "crash-recovery resources are not proven disposable and isolated",
  );
  const isolatedSessions = await tryHerdr(["session", "list", "--json"], {
    env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName),
  });
  if (!isolatedSessions.ok) throw observationFailure(isolatedSessions.error);
  assert.ok(
    isolatedSessions.value.sessions?.some((session) => session.name === ctx.sessionName),
    "named disposable session is not present in its isolated Herdr config",
  );
  await waitForEvidence(
    ctx,
    "crash-recovery-accepted-generations",
    async () => {
      const listing = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!listing.ok) return { done: false, observationError: listing.error };
      const agents = listing.value.agents ?? [];
      const managed = await smokeManagedAgentRecords(ctx, agents);
      const targetRecord = managed.find(
        ({ mailbox }) => mailbox?.state.agentLabel === "smoke-crash-target",
      );
      const parentRecord = managed.find(
        ({ mailbox }) => mailbox?.state.agentLabel === "smoke-crash-parent",
      );
      const childRecord = managed.find(
        ({ mailbox }) => mailbox?.state.agentLabel === "smoke-crash-child",
      );
      if (
        !targetRecord?.session ||
        !parentRecord?.session ||
        !childRecord?.session ||
        !targetRecord.mailbox ||
        !parentRecord.mailbox ||
        !childRecord.mailbox
      ) {
        return {
          done: false,
          progress: {
            target: !!targetRecord?.session,
            parent: !!parentRecord?.session,
            child: !!childRecord?.session,
            agentCount: agents.length,
          },
        };
      }
      const { agent: target, session: targetSession, mailbox: targetMailbox } = targetRecord;
      const { agent: parent, session: parentSession, mailbox: parentMailbox } = parentRecord;
      const { mailbox: childMailbox } = childRecord;
      if (
        !targetMailbox.state.activeRequestId ||
        !parentMailbox.state.activeRequestId ||
        !childMailbox.state.pendingAskId ||
        childMailbox.state.ownerSessionId !== parentSession.id
      )
        return {
          done: false,
          progress: {
            targetRequest: !!targetMailbox.state.activeRequestId,
            parentRequest: !!parentMailbox.state.activeRequestId,
            childAsk: !!childMailbox.state.pendingAskId,
          },
        };
      ctx.crashRecovery = {
        target: {
          sessionId: targetSession.id,
          sessionPath: targetSession.path,
          runId: targetMailbox.state.runId,
          requestId: targetMailbox.state.activeRequestId,
          paneId: target.pane_id,
          workspaceId: target.workspace_id,
          ownerSessionId: targetMailbox.state.ownerSessionId,
          mailboxDirectory: targetMailbox.directory,
          request: await verifyCrashRecoveryRequest(targetMailbox),
        },
        parent: {
          sessionId: parentSession.id,
          sessionPath: parentSession.path,
          ownerSessionId: parentMailbox.state.ownerSessionId,
          paneId: parent.pane_id,
          workspaceId: parent.workspace_id,
        },
      };
      return { done: true, value: ctx.crashRecovery };
    },
    { timeoutMs: 120_000, stallMs: MODEL_STALL_MS, pollMs: 200 },
  );

  const ownerSession = await rootSessionSnapshot(ctx);
  ctx.crashRecovery.ownerSessionPath = ownerSession.path;
  const ownerHeader = sessionEntries(ownerSession.contents).find(
    (entry) => entry.type === "session",
  );
  assert.ok(ownerHeader?.id, "saved owner session omitted its exact ID");
  ctx.crashRecovery.ownerSessionId = ownerHeader.id;
  assert.equal(
    ctx.crashRecovery.target.ownerSessionId,
    ctx.crashRecovery.ownerSessionId,
    "captured target mailbox owner identity mismatch",
  );
  await restartNestedHerdr(ctx);
  await crashOperation(ctx, "crash-recovery-owner-tab-create", async () => {
    const created = await nestedCommand(ctx, [
      "tab",
      "create",
      "--workspace",
      ctx.rootWorkspaceId,
      "--cwd",
      ctx.rootCwd,
      "--label",
      "smoke-crash-owner-reopen",
      "--no-focus",
    ]);
    const ownerPane = created.root_pane;
    assert.ok(ownerPane?.pane_id, "could not create isolated owner controller pane");
    ctx.rootPaneId = ownerPane.pane_id;
  });
  const restartPrompt = `PI_HERDSMAN_CRASH_RECOVERY_AFTER_RESTART target session: ${ctx.crashRecovery.target.sessionPath}. Inspect list_agents. If smoke-crash-parent lists steer_agent, try steering it once and verify the receiverless request is rejected; do not retry. Do not stop or continue any Agent until the harness authorizes one exact recovery action.`;
  await crashOperation(ctx, "crash-recovery-owner-pane-launch", async () => {
    const args = candidateArgs({
      candidateExtension: ctx.candidateExtension,
      herdrStateExtension: ctx.herdrStateExtension,
      simulatedProviderExtension: ctx.simulatedProviderExtension,
      model: ctx.model,
    });
    await run(
      "herdr",
      [
        "pane",
        "run",
        ctx.rootPaneId,
        rootCandidateCommand(
          worktreePiCommand([...args, "--session", ctx.crashRecovery.ownerSessionPath]),
        ),
      ],
      { env: nestedControlEnv(process.env, ctx.paths, ctx.sessionName) },
    );
  });
  await crashOperation(ctx, "crash-recovery-owner-reopened", async (stage) => {
    await waitForEvidence(
      ctx,
      stage,
      async () => {
        const agents = await tryNestedCommand(ctx, ["agent", "list"]);
        if (!agents.ok) return { done: false, observationError: agents.error };
        const owner = (agents.value.agents ?? []).find(
          (agent) =>
            agent.pane_id === ctx.rootPaneId &&
            agent.agent_session?.kind === "path" &&
            resolve(agent.agent_session.value) === ctx.crashRecovery.ownerSessionPath,
        );
        return { done: !!owner, value: owner };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
  });
  await crashOperation(ctx, "crash-recovery-owner-prompt", async () => {
    await nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, restartPrompt]);
  });

  const reopenedOwner = await waitForEvidence(
    ctx,
    "crash-recovery-restored-controller-list",
    async () => {
      const owner = await rootSessionSnapshot(ctx);
      const found = owner && latestPostRestartListAgentsResult(sessionEntries(owner.contents));
      return { done: !!found, value: owner };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
  );
  const ownerEntries = sessionEntries(reopenedOwner.contents);
  const listResult = latestPostRestartListAgentsResult(ownerEntries);
  const controlledAgents = listResult?.message?.details?.agents;
  assert.ok(Array.isArray(controlledAgents), "reopened owner did not persist list_agents state");
  const restoredParentState = controlledAgents.find(
    (agent) => smokeAgentLabel(agent) === "smoke-crash-parent",
  );
  assert.ok(restoredParentState, "reopened owner could not inspect pending-child parent");
  assert.ok(
    restoredParentState.pi_session_id === ctx.crashRecovery.parent.sessionId &&
      restoredParentState.pi_session_path === ctx.crashRecovery.parent.sessionPath &&
      restoredParentState.owner_session_id === ctx.crashRecovery.parent.ownerSessionId &&
      restoredParentState.workspace_id === ctx.crashRecovery.parent.workspaceId,
    "restored pending-child parent identity changed",
  );
  assert.ok(
    ["blocked", "unknown"].includes(restoredParentState.state),
    `restored idle parent was not safely blocked/unknown: ${restoredParentState.state}`,
  );
  const parentSteerAdvertised =
    restoredParentState.available_tools?.includes("steer_agent") === true;
  const reopenedOwnerHeader = ownerEntries.find((entry) => entry.type === "session");
  assert.ok(
    reopenedOwnerHeader?.id === ctx.crashRecovery.ownerSessionId,
    "reopened owner session identity changed",
  );
  if (parentSteerAdvertised) {
    const steerResult = await waitForEvidence(
      ctx,
      "crash-recovery-parent-steer-result",
      async () => {
        const owner = await rootSessionSnapshot(ctx);
        const entries = owner ? sessionEntries(owner.contents) : [];
        const steerCall = entries
          .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
          .flatMap((entry) => entry.message.content ?? [])
          .find(
            (part) =>
              part.type === "toolCall" &&
              part.name === "steer_agent" &&
              part.arguments?.agent === "smoke-crash-parent",
          );
        const result =
          steerCall &&
          entries.find(
            (entry) =>
              entry.type === "message" &&
              entry.message?.role === "toolResult" &&
              entry.message.toolName === "steer_agent" &&
              entry.message.toolCallId === steerCall.id,
          )?.message;
        return { done: !!result, value: result };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
    assert.equal(steerResult.details?.ok, false, "receiverless steering unexpectedly succeeded");
    assert.equal(
      steerResult.details?.error?.category,
      "agent_busy",
      "receiverless steering did not return the expected unsuccessful outcome",
    );
  }
  let stopResult;
  const recoveryOutcome = await waitForEvidence(
    ctx,
    "crash-recovery-outcome",
    async () => {
      const owner = await rootSessionSnapshot(ctx);
      const entries = owner ? sessionEntries(owner.contents) : [];
      const originalResults = entries.filter((entry) => {
        const message = entry?.message ?? entry;
        return (
          message?.customType === "pi-herdsman-agent-result" &&
          message.details?.requestId === ctx.crashRecovery.target.requestId
        );
      });
      assert.ok(originalResults.length <= 1, "original target result was delivered more than once");
      if (originalResults.length === 1) {
        const resultDetails = originalResults[0]?.message?.details ?? originalResults[0]?.details;
        assert.ok(
          resultDetails?.requestId === ctx.crashRecovery.target.requestId &&
            resultDetails?.runId === ctx.crashRecovery.target.runId &&
            resultDetails?.ownerSessionId === ctx.crashRecovery.ownerSessionId &&
            resultDetails?.workspaceId === ctx.crashRecovery.target.workspaceId &&
            resultDetails?.agentLabel === "smoke-crash-target" &&
            resultDetails?.paneId === ctx.crashRecovery.target.paneId &&
            resultDetails?.piSessionId === ctx.crashRecovery.target.sessionId &&
            resultDetails?.status === "failed" &&
            resultDetails?.error?.code === "aborted",
          "original target aborted-result identity mismatch",
        );
        return { done: true, value: { kind: "settled" } };
      }
      const latestListResult = latestPostRestartListAgentsResult(entries);
      const agents = latestListResult?.message?.details?.agents;
      const target = Array.isArray(agents)
        ? agents.find((agent) => smokeAgentLabel(agent) === "smoke-crash-target")
        : undefined;
      if (target) {
        assert.ok(
          target.pi_session_id === ctx.crashRecovery.target.sessionId &&
            target.pi_session_path === ctx.crashRecovery.target.sessionPath &&
            target.owner_session_id === ctx.crashRecovery.ownerSessionId &&
            target.workspace_id === ctx.crashRecovery.target.workspaceId,
          "reopened target identity mismatch",
        );
        if (
          target.available_tools?.includes("stop_agent") === true &&
          target.active_request_id === ctx.crashRecovery.target.requestId
        )
          return { done: true, value: { kind: "stoppable" } };
      }
      return {
        done: false,
        progress: {
          abortedResult: false,
          exactTargetStoppable: false,
        },
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
  );
  if (recoveryOutcome.kind === "stoppable") {
    await nestedCommand(ctx, [
      "agent",
      "prompt",
      ctx.rootPaneId,
      `PI_HERDSMAN_CRASH_RECOVERY_STOP_EXACT ${ctx.crashRecovery.target.sessionPath}`,
    ]);
    stopResult = await waitForEvidence(
      ctx,
      "crash-recovery-stop-receipt-persisted",
      async () => {
        const owner = await rootSessionSnapshot(ctx);
        const entries = owner ? sessionEntries(owner.contents) : [];
        const result = entries.find(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "toolResult" &&
            entry.message.toolName === "stop_agent" &&
            !entry.message.isError,
        );
        const completed = owner?.contents.includes("PI_HERDSMAN_CRASH_RECOVERY_CLOSED");
        return { done: !!result && !!completed, value: result };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
    const stopDetails = stopResult.message.details;
    assert.equal(stopDetails?.ok, true, "persisted stop result was not successful");
    assert.equal(stopDetails?.action, "stop");
    const closed = stopDetails?.closed_assignment;
    assert.ok(
      closed?.session_path === ctx.crashRecovery.target.sessionPath &&
        closed?.session_id === ctx.crashRecovery.target.sessionId &&
        closed?.owner_session_id === ctx.crashRecovery.ownerSessionId &&
        closed?.run_id === ctx.crashRecovery.target.runId &&
        closed?.request_id === ctx.crashRecovery.target.requestId &&
        closed?.agent === "smoke-crash-target" &&
        closed?.pane_id === ctx.crashRecovery.target.paneId &&
        closed?.workspace_id === ctx.crashRecovery.target.workspaceId,
      "stop closure identity mismatch",
    );
    ctx.crashRecovery.closeReceipt = closed;
  }
  const oldExecution = await waitForEvidence(
    ctx,
    "crash-recovery-ready",
    async () => {
      const unknown = { done: false, progress: { ready: false } };
      const mailboxDirectory = ctx.crashRecovery.target.mailboxDirectory;
      let mailboxState;
      let mailboxAbsent = false;
      try {
        const directory = await lstat(mailboxDirectory);
        if (!directory.isDirectory() || directory.isSymbolicLink()) return unknown;
        const statePath = join(mailboxDirectory, "state.json");
        const stat = await lstat(statePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return unknown;
        mailboxState = JSON.parse(await readFile(statePath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") return unknown;
        try {
          await lstat(mailboxDirectory);
          return unknown;
        } catch (directoryError) {
          if (directoryError.code !== "ENOENT") return unknown;
          mailboxAbsent = true;
        }
      }
      let current;
      try {
        current = await tryNestedCommand(ctx, ["api", "snapshot"]);
      } catch {
        return unknown;
      }
      if (!current.ok) return unknown;
      const snapshot = current.value.snapshot;
      if (!Array.isArray(snapshot?.agents) || !Array.isArray(snapshot?.panes)) return unknown;
      const target = ctx.crashRecovery.target;
      const identityMatches =
        mailboxAbsent ||
        (mailboxState?.agentLabel === "smoke-crash-target" &&
          mailboxState.runId === target.runId &&
          mailboxState.ownerSessionId === ctx.crashRecovery.ownerSessionId &&
          mailboxState.workspaceId === target.workspaceId);
      const stateSettled = mailboxAbsent
        ? true
        : recoveryOutcome.kind === "settled"
          ? !mailboxState.activeRequestId &&
            mailboxState.completedRequestId === target.requestId &&
            mailboxState.lastAck?.accepted === true &&
            mailboxState.lastAck.requestId === target.requestId
          : !mailboxState.activeRequestId;
      if (!identityMatches || !stateSettled) return unknown;
      const execution = await classifyOldExecution(snapshot, target, async (paneId) => {
        let observed;
        try {
          observed = await tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
        } catch {
          return "unknown";
        }
        if (!observed.ok) return observed.herdrCode === "pane_not_found" ? "clear" : "unknown";
        const processes = observed.value.process_info?.foreground_processes;
        if (!Array.isArray(processes)) return "unknown";
        try {
          return candidateProcess(observed.value, ctx.candidateExtension, ctx.herdrStateExtension)
            .length
            ? "active"
            : "clear";
        } catch {
          return "unknown";
        }
      });
      return {
        done: execution === "quiescent",
        value: execution,
        progress: { ready: execution === "quiescent", execution },
      };
    },
    { timeoutMs: 30_000, stallMs: MODEL_STALL_MS, pollMs: 200 },
  );
  ctx.crashRecovery.oldExecution = oldExecution;
  ctx.crashRecovery.recoveryOutcome = recoveryOutcome.kind;
  ctx.crashRecovery.recoveryPath =
    recoveryOutcome.kind === "settled" ? "settled-result" : "explicit-stop";
  await nestedCommand(ctx, [
    "agent",
    "prompt",
    ctx.rootPaneId,
    recoveryOutcome.kind === "settled"
      ? `PI_HERDSMAN_CRASH_RECOVERY_SETTLED_CONTINUE ${ctx.crashRecovery.target.sessionPath}`
      : "PI_HERDSMAN_CRASH_RECOVERY_CONTINUE: continue the exact cleanly closed target session without replaying its unfinished task.",
  ]);
  const continued = await waitForEvidence(
    ctx,
    "crash-recovery-new-generation",
    async () => {
      const owner = await rootSessionSnapshot(ctx);
      const entries = owner ? sessionEntries(owner.contents) : [];
      const call = entries
        .filter((entry) => entry.type === "message")
        .flatMap((entry) =>
          entry.message?.role === "assistant" ? (entry.message.content ?? []) : [],
        )
        .find((part) => part.type === "toolCall" && part.name === "resume_agent");
      const result =
        call &&
        entries.find(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "toolResult" &&
            entry.message.toolCallId === call.id,
        )?.message;
      if (!result) return { done: false, progress: { continuationResult: false } };
      const details = result.details;
      if (result.isError || details?.ok !== true) {
        const category = details?.error?.category ?? details?.category;
        ctx.crashRecovery.continueAgentRejectionCategory = STRUCTURED_TOOL_ERROR_CATEGORIES.has(
          category,
        )
          ? category
          : "unknown";
      }
      return { done: true, value: details };
    },
    { timeoutMs: 30_000, stallMs: MODEL_STALL_MS, pollMs: 200 },
  );
  assert.equal(continued?.ok, true, "resume_agent failed during crash recovery");
  assert.ok(
    continued.session_id === ctx.crashRecovery.target.sessionId &&
      continued.session_path === ctx.crashRecovery.target.sessionPath &&
      continued.owner_session_id === ctx.crashRecovery.ownerSessionId &&
      continued.agent === "smoke-crash-target" &&
      typeof continued.pane_id === "string" &&
      typeof continued.request_id === "string" &&
      continued.request_id.length > 0 &&
      continued.request_id !== ctx.crashRecovery.target.requestId,
    "continued assignment identity mismatch",
  );
  const completed = await waitForEvidence(
    ctx,
    "crash-recovery-final-result",
    async () => {
      const owner = await rootSessionSnapshot(ctx);
      const entries = owner ? sessionEntries(owner.contents) : [];
      const results = entries.filter((entry) => {
        const message = entry?.message ?? entry;
        return message?.customType === "pi-herdsman-agent-result";
      });
      const original = results.filter(
        (entry) =>
          (entry.message?.details ?? entry.details)?.requestId ===
          ctx.crashRecovery.target.requestId,
      );
      const continuedResults = results.filter(
        (entry) => (entry.message?.details ?? entry.details)?.requestId === continued.request_id,
      );
      assert.ok(original.length <= 1, "original target result was duplicated");
      assert.ok(continuedResults.length <= 1, "continued target result was duplicated");
      return {
        done: continuedResults.length === 1,
        value: { entries, results, original, continued: continuedResults[0] },
      };
    },
    { timeoutMs: 60_000, stallMs: MODEL_STALL_MS, pollMs: 200 },
  );
  const completedOwnerEntries = completed.entries;
  const originalTargetResults = completed.original;
  if (recoveryOutcome.kind === "settled") assert.equal(originalTargetResults.length, 1);
  assert.equal(completed.continued !== undefined, true);
  const continuedTargetResult = completed.continued;
  const continuedResultDetails =
    continuedTargetResult.message?.details ?? continuedTargetResult.details;
  assert.ok(
    continuedResultDetails?.requestId === continued.request_id &&
      continuedResultDetails?.runId !== ctx.crashRecovery.target.runId &&
      continuedResultDetails?.ownerSessionId === ctx.crashRecovery.ownerSessionId &&
      continuedResultDetails?.workspaceId === ctx.crashRecovery.target.workspaceId &&
      continuedResultDetails?.agentLabel === "smoke-crash-target" &&
      continuedResultDetails?.paneId === continued.pane_id &&
      continuedResultDetails?.piSessionId === ctx.crashRecovery.target.sessionId &&
      continuedResultDetails?.status === "completed",
    "continued target result identity mismatch",
  );
  const continuedTargetCompleted = messageText(
    continuedTargetResult.message?.content ?? continuedTargetResult.content,
  ).includes("PI_HERDSMAN_CRASH_RECOVERY_CONTINUED");
  assert.equal(continuedTargetCompleted, true);
  const ownerToolCalls = completedOwnerEntries.flatMap((entry) =>
    entry.type === "message" &&
    entry.message?.role === "assistant" &&
    Array.isArray(entry.message.content)
      ? entry.message.content.filter((part) => part.type === "toolCall")
      : [],
  );
  assert.equal(
    ownerToolCalls.filter(
      (call) => call.name === "delegate_agent" && call.arguments?.label === "smoke-crash-target",
    ).length,
    1,
    "original target work was delegated more than once",
  );
  const continueCalls = ownerToolCalls.filter((call) => call.name === "resume_agent");
  assert.equal(continueCalls.length, 1);
  assert.ok(
    continueCalls[0].arguments?.session === ctx.crashRecovery.target.sessionPath,
    "resume_agent did not use the exact saved session",
  );
  assert.equal(
    ownerToolCalls.filter(
      (call) => call.name === "stop_agent" && call.arguments?.agent === "smoke-crash-target",
    ).length,
    ctx.crashRecovery.recoveryPath === "explicit-stop" ? 1 : 0,
  );
  ctx.crashRecovery.outputSummary = {
    recoveryPath: recoveryOutcome.kind,
    oldExecution: ctx.crashRecovery.oldExecution,
    originalResultDeliveryCount: originalTargetResults.length,
    continuationCount: continueCalls.length,
    continuedTargetCompleted,
    pendingParentVerified: true,
  };
  await writeFile(
    join(ctx.paths.piAgent, "pi-herdsman", "runtime", "crash-parent-release"),
    "observed\n",
    { flag: "wx", mode: 0o600 },
  ).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
}

function isolatedSessionRoots(ctx) {
  return [
    ctx.paths.piSessions,
    // Chief reserves the exact child session through Pi's SDK default,
    // which is inside the isolated agent directory, not the CLI override.
    ...(["chief-manager", "herdr-core-supervision"].includes(ctx.scenario)
      ? [join(ctx.paths.piAgent, "sessions")]
      : []),
  ];
}

function isSessionDescendant(root, candidate) {
  const segment = relative(root, candidate);
  return (
    segment !== "" && segment !== ".." && !segment.startsWith(`..${sep}`) && !isAbsolute(segment)
  );
}

function sameSessionFileIdentity(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

async function pinIsolatedSessionRoot(ctx, root) {
  // createIsolation places both roots under an already canonical directory.
  // Standalone observations can use the parent of piSessions as that anchor.
  const ancestor = dirname(ctx.paths.piSessions);
  if (!isSessionDescendant(ancestor, root))
    throw new Error("managed Pi session resolves outside isolation");
  const expected = resolve(ctx.paths.root ?? (await realpath(ancestor)), relative(ancestor, root));
  const approved = await lstat(expected, { bigint: true });
  if (!approved.isDirectory()) throw new Error("managed Pi session resolves outside isolation");
  async function verify() {
    if ((await realpath(root)) !== expected)
      throw new Error("managed Pi session resolves outside isolation");
    const current = await lstat(expected, { bigint: true });
    if (!current.isDirectory() || !sameSessionFileIdentity(approved, current))
      throw new Error("managed Pi session resolves outside isolation");
  }
  await verify();
  return { expected, verify };
}

export async function isolatedSessionDetails(ctx, agent) {
  const identity = agent?.agent_session;
  if (identity?.kind !== "path" || typeof identity.value !== "string") return null;
  const path = resolve(identity.value);
  const root = isolatedSessionRoots(ctx).find((root) => isSessionDescendant(root, path));
  if (!root) throw new Error("managed Pi session path is outside the isolated session directory");
  try {
    const pinned = await pinIsolatedSessionRoot(ctx, root);
    return await readIsolatedSession(path, pinned);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readIsolatedSession(path, root) {
  let contents;
  try {
    const details = await lstat(path, { bigint: true });
    const assertBoundedFile = (file) => {
      if (!file.isFile() || file.size > MAX_SESSION_BYTES)
        throw new Error("managed Pi session is not a bounded regular isolated session file");
    };
    assertBoundedFile(details);
    const canonicalPath = await realpath(path);
    if (!canonicalPath.startsWith(`${root.expected}${sep}`))
      throw new Error("managed Pi session resolves outside isolation");
    await root.verify();
    const file = await open(canonicalPath, "r");
    try {
      const opened = await file.stat({ bigint: true });
      if (!sameSessionFileIdentity(details, opened))
        throw new Error("managed Pi session resolves outside isolation");
      assertBoundedFile(opened);
      contents = await file.readFile("utf8");
    } finally {
      await file.close();
    }
    await root.verify();
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const header = sessionEntries(contents).find((entry) => entry.type === "session");
  if (!header?.id) throw new Error("managed Pi session has no persisted session ID");
  return { path, id: header.id, contents };
}

export async function exactIsolatedSession(ctx, id) {
  const files = (
    await Promise.all(
      isolatedSessionRoots(ctx).map(async (root) => {
        try {
          const pinned = await pinIsolatedSessionRoot(ctx, root);
          const entries = await readdir(pinned.expected, {
            recursive: true,
            withFileTypes: true,
          });
          await pinned.verify();
          return entries
            .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
            .map((entry) => ({
              pinned,
              path: join(root, relative(pinned.expected, entry.parentPath), entry.name),
            }));
        } catch (error) {
          if (error.code !== "ENOENT" || root === ctx.paths.piSessions) throw error;
          return [];
        }
      }),
    )
  ).flat();
  if (files.length > 256)
    throw new Error("too many isolated Pi session files to identify Lead safely");
  const matches = [];
  for (const { pinned, path } of files) {
    const session = await readIsolatedSession(path, pinned);
    if (session?.id === id) matches.push(session);
  }
  if (matches.length > 1) throw new Error(`ambiguous isolated Pi session ID: ${id}`);
  return matches[0];
}

async function agentSessionId(ctx, agent) {
  const identity = agent?.agent_session;
  if (identity?.kind === "id" && typeof identity.value === "string") return identity.value;
  return (await isolatedSessionDetails(ctx, agent))?.id;
}

export async function agentsForPiSession(ctx, agents, sessionId, getSessionId = agentSessionId) {
  const matches = [];
  for (const agent of agents)
    if ((await getSessionId(ctx, agent)) === sessionId) matches.push(agent);
  return matches;
}

export function assertCoreToolEvidence(simulated, evidence, expectedPackage) {
  if (!simulated) return;
  requireSmokeEvidence(
    JSON.stringify(evidence.map(({ name }) => name).sort()) ===
      JSON.stringify([
        "attach_handoff",
        "delegate_agent",
        "delegate_agent",
        "delegate_agent",
        "notify_owner",
        "read",
      ]),
    "herdr-tui must select and forward nested result evidence to a next Agent",
  );
  const selection = evidence.find(({ name }) => name === "attach_handoff");
  const scout = evidence.find(
    ({ name, arguments: args }) => name === "delegate_agent" && args?.label === "smoke-core-scout",
  );
  const next = evidence.find(
    ({ name, arguments: args }) => name === "delegate_agent" && args?.label === "smoke-core-next",
  );
  const [ref] = selection?.arguments?.files ?? [];
  requireSmokeEvidence(
    typeof ref === "string" && /^result:smoke-core-scout#\d+$/u.test(ref),
    "intermediate Agent must select the exact Scout result for its completion",
  );
  requireSmokeEvidence(
    scout?.sessionId === selection?.sessionId,
    "Scout result selection must occur in the intermediate Agent session",
  );
  requireSmokeEvidence(
    JSON.stringify(next?.arguments?.files) === JSON.stringify([ref]),
    "Lead must attach the exact forwarded Scout result to the next Agent",
  );
  requireSmokeEvidence(
    evidence.some(
      ({ name, result }) =>
        name === "read" &&
        result.includes(`"name": "${expectedPackage.split("@")[0]}"`) &&
        result.includes(`"version": "${expectedPackage.split("@").at(-1)}"`),
    ),
    "correlated read result must contain the real package metadata",
  );
}

export function assertContinuationReadEvidence(simulated, reads, readResult, expectedName) {
  if (!simulated) return;
  assert.equal(reads.length, 1, "continued Agent must not reread package.json");
  assert.ok(readResult, "remembered package must come from its successful persisted read");
  assert.ok(
    messageText(readResult.message.content).includes(expectedName),
    "persisted package read must contain the returned package name",
  );
}

export function retainCoreObservation(ctx, records, elapsedMs) {
  if (records.some((record) => Number.isSafeInteger(record?.pid) && record.pid > 0))
    ctx.coreLastNonemptyObservation = {
      elapsedMs,
      processRecords: sanitizedProcessRecords(records),
    };
}

async function runHerdrTuiSmoke(ctx) {
  const marker = `PI_HERDSMAN_SMOKE_OK ${ctx.expectedPackage}`;
  const observed = new Map();
  const startedAt = Date.now();
  await waitForEvidence(
    ctx,
    "herdr-tui-delegation",
    async () => {
      const inspection = await inspectCandidateProcesses(ctx, !!ctx.macStartup);
      const elapsedMs = Date.now() - startedAt;
      retainCoreObservation(ctx, inspection.records, elapsedMs);
      for (const item of inspection.verified) {
        const key = `${item.paneId}\0${item.pid}`;
        if (ctx.macStartup && !observed.has(key))
          await writeFile(
            join(ctx.paths.piAgent, "pi-herdsman", "runtime", `mac-agent-${item.pid}-observed`),
            "observed\n",
            { flag: "wx", mode: 0o600 },
          );
        observed.set(key, item);
      }
      if (inspection.verified.length) ctx.lastVerified = "agent_process_observed";
      if (!ctx.simulated) {
        const rootInfo = await tryNestedCommand(ctx, [
          "pane",
          "process-info",
          "--pane",
          ctx.rootPaneId,
        ]);
        if (!rootInfo.ok) throw observationFailure(rootInfo.error);
        const rootMatches = candidateProcess(
          rootInfo.value,
          ctx.candidateExtension,
          ctx.herdrStateExtension,
        );
        try {
          const rootInspection = await inspectPaneProcesses(
            [ctx.rootPaneId],
            null,
            async () => rootInfo.value,
            ctx.candidateExtension,
            ctx.herdrStateExtension,
            "core-gate",
          );
          ctx.coreGateRootObservation = {
            matchCount: rootMatches.length,
            processRecords: sanitizedProcessRecords(rootInspection.records),
          };
        } catch {
          ctx.coreGateRootObservation = {
            matchCount: rootMatches.length,
            processRecords: null,
          };
        }
        if (rootMatches.length === 1)
          ctx.coreRootProcess = {
            paneId: ctx.rootPaneId,
            pid: rootMatches[0].pid,
          };
      }
      ctx.coreProcessEvidence = [...observed.values()].slice(-40);
      ctx.coreProcessDiagnostics = inspection.records.slice(0, 40);
      const session = await rootSessionSnapshot(ctx);
      if (session) {
        ctx.rootSessionPath = session.path;
        const entries = sessionEntries(session.contents);
        ctx.coreRootSessionId = entries.find((entry) => entry.type === "session")?.id;
        if (ctx.simulated) await assertCoreRequiredAgentDidNotFail(ctx, entries);
        const assistantResult = assistantResultForSession(session, ctx.initialPrompt, marker);
        if (assistantResult) ctx.assistantResult = assistantResult;
      }
      const paneCount = distinctPaneCount([...observed.values()]);
      if (session && ctx.assistantResult) {
        ctx.lastVerified = "scenario_session_result_observed";
      }
      const scenarioReady = !!ctx.assistantResult && paneCount >= 2 && !!ctx.coreRootProcess;
      const provenanceObservation =
        ctx.simulated && scenarioReady ? await coreObservationProvenance(ctx) : undefined;
      const observedPids = new Set([
        ctx.coreRootProcess?.pid,
        ...[...observed.values()].map(({ pid }) => pid),
      ]);
      const done = coreObservationReady({
        assistantResult: !!ctx.assistantResult,
        paneCount,
        rootProcess: ctx.coreRootProcess,
        rootSessionId: ctx.coreRootSessionId,
        simulated: ctx.simulated,
        ...provenanceObservation,
        observedPids,
      });
      ctx.coreCorrelation = coreCorrelationSummary(provenanceObservation, observedPids, done);
      return {
        done,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          verifiedProcesses: [...observed.keys()].sort(),
          assistantResultFound: !!ctx.assistantResult,
        },
        evidence: {
          paneCount,
          rootSession: session ? summarizeSession(session.contents) : null,
          processRecords: inspection.records.slice(-10),
        },
        value: paneCount,
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  if (ctx.simulated) {
    const provenancePath = join(
      ctx.paths.piAgent,
      "pi-herdsman",
      "runtime",
      "smoke-faux-provenance.jsonl",
    );
    const provenance = (await readFile(provenancePath, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    ctx.firstRequestObserved = provenance.length > 0;
    try {
      ctx.sessionStartObserved = Boolean(
        (
          await readFile(
            join(ctx.paths.piAgent, "pi-herdsman", "runtime", "smoke-faux-session-start.jsonl"),
            "utf8",
          )
        ).trim(),
      );
    } catch {
      ctx.sessionStartObserved = false;
    }
    const sessionFiles = (await readdir(ctx.paths.piSessions, { recursive: true })).filter((file) =>
      file.endsWith(".jsonl"),
    );
    const sessionIds = new Set();
    for (const file of sessionFiles) {
      const header = sessionEntries(await readFile(join(ctx.paths.piSessions, file), "utf8")).find(
        (entry) => entry.type === "session",
      );
      if (typeof header?.id === "string" && header.id) sessionIds.add(header.id);
    }
    const rootSession = await rootSessionSnapshot(ctx);
    const rootId =
      rootSession &&
      sessionEntries(rootSession.contents).find((entry) => entry.type === "session")?.id;
    requireSmokeEvidence(rootId, "herdr-tui root session has no exact Pi session identity");
    const observedProcesses = [ctx.coreRootProcess, ...observed.values()].map(
      ({ paneId, pid }) => ({ paneId, processes: [{ pid }] }),
    );
    const sessions = [];
    for (const file of sessionFiles) {
      const entries = sessionEntries(await readFile(join(ctx.paths.piSessions, file), "utf8"));
      const id = entries.find((entry) => entry.type === "session")?.id;
      if (sessionIds.has(id)) sessions.push({ id, entries });
    }
    const expectedDefinitions = coreAgentDefinitionsExpectations(sessions, rootId);
    for (const sessionId of sessionIds) {
      const expectedAgentDefinitions = expectedDefinitions.get(sessionId);
      requireSmokeEvidence(
        expectedAgentDefinitions !== undefined,
        `missing persisted role evidence for ${sessionId}`,
      );
      const matches = provenance.filter((record) => record.sessionId === sessionId);
      requireSmokeEvidence(matches.length === 1, `expected one provenance row for ${sessionId}`);
      const record = matches[0];
      const candidates =
        sessionId === rootId ? observedProcesses.slice(0, 1) : observedProcesses.slice(1);
      const pane = candidates.find(({ processes }) =>
        processes.some((process) => process.pid === record.pid),
      );
      requireSmokeEvidence(pane, `no exact foreground PID match for ${sessionId}`);
      matchPiProvenance(
        provenance,
        sessionId,
        pane.paneId,
        pane.processes,
        "herdr-tui",
        expectedAgentDefinitions,
        ctx.expectedPiVersion,
      );
    }
    verifyCoreProvenanceEvidence(ctx, provenance, sessionIds);
    ctx.versionChildSessionIds = [...sessionIds].filter((id) => id !== rootId);
    const files = (await readdir(ctx.paths.piSessions, { recursive: true })).filter((file) =>
      file.endsWith(".jsonl"),
    );
    const evidence = [];
    for (const file of files) {
      const entries = sessionEntries(await readFile(join(ctx.paths.piSessions, file), "utf8"));
      const cwd = entries.find((entry) => entry.type === "session")?.cwd;
      const calls = entries.flatMap((entry) =>
        entry.type === "message" && entry.message?.role === "assistant"
          ? (entry.message.content ?? []).filter((part) => part.type === "toolCall")
          : [],
      );
      const results = entries
        .filter((entry) => entry.type === "message" && entry.message?.role === "toolResult")
        .map((entry) => entry.message);
      for (const call of calls) {
        if (
          call.name !== "delegate_agent" &&
          call.name !== "attach_handoff" &&
          call.name !== "notify_owner" &&
          !(call.name === "read" && isPackageReadPath(call.arguments?.path, cwd))
        )
          continue;
        const result = results.find(
          (item) => item.toolCallId === call.id && item.toolName === call.name,
        );
        requireSmokeEvidence(
          result && !result.isError,
          `missing successful correlated ${call.name} result`,
        );
        evidence.push({
          name: call.name,
          result: messageText(result.content),
          arguments: call.arguments,
          sessionId: entries.find((entry) => entry.type === "session")?.id,
        });
      }
    }
    assertCoreToolEvidence(ctx.simulated, evidence, ctx.expectedPackage);
    ctx.coreToolEvidence = evidence.map(({ name }) => name);
    const ownerNotificationReceived = sessionEntries(rootSession.contents).some((entry) => {
      const message = entry.message;
      const details = entry.details ?? message?.details;
      return (
        (entry.customType === "pi-herdsman-agent-owner-message" ||
          message?.customType === "pi-herdsman-agent-owner-message") &&
        details?.ownerSessionId === ctx.coreRootSessionId &&
        details?.agentLabel === "smoke-core-implementer" &&
        typeof details?.messageId === "string" &&
        messageText(message?.content ?? entry.content ?? "").includes(
          "SMOKE_CORE_OWNER_NOTIFICATION",
        )
      );
    });
    requireSmokeEvidence(
      ownerNotificationReceived,
      "herdr-tui must deliver the Agent's accepted owner notification into persisted Lead history",
    );
    const captured = await coreNestedDelegationDiagnostics(ctx, rootSession.contents);
    const handoff = captured.coreHandoff;
    requireSmokeEvidence(
      handoff?.attachHandoff.selectionMatches === true,
      "herdr-tui must persist the exact successful intermediate attach_handoff call and result",
    );
    requireSmokeEvidence(
      handoff?.ownerImport.successfullyImported === true,
      "Lead must import and expose the exact forwardable Scout result",
    );
    requireSmokeEvidence(
      handoff?.nextAgent.assignmentMatches === true &&
        handoff.nextAgent.artifact.received === true &&
        handoff.nextAgent.artifact.responseMatchesArtifact === true,
      "next Agent must receive and verify the same forwarded Scout artifact",
    );
    ctx.coreHandoffEvidence = sanitizedCoreHandoff(handoff);
    const evidenceArtifact = await preserveFailureEvidence({
      scenario: "herdr-tui",
      mode: ctx.simulated ? "simulated" : "live",
      capturedBeforeCleanup: true,
      coreHandoff: ctx.coreHandoffEvidence,
    });
    console.log(
      `herdr-tui handoff evidence reference: ${failureEvidenceReference(evidenceArtifact)} (under system temp directory)`,
    );
  }
  ctx.descendantCount = distinctPaneCount([...observed.values()]);
  await waitForDescendantsToExit(ctx);
}

// Root -> smoke-deep-1 -> smoke-deep-2 -> smoke-deep-3 -> smoke-deep-4 with the
// limit raised to 4. Model decisions are scripted; delegation, ownership, the
// leaf projection at the limit, and result delivery at every level are real.
async function runDeepChainSmoke(ctx) {
  const marker = `${DEEP_CHAIN_MARKER} ${DEEP_CHAIN_RESULT}`;
  const labels = Array.from({ length: DEEP_CHAIN_DEPTH }, (_, i) => `smoke-deep-${i + 1}`);
  const seenInTree = new Set();
  await waitForEvidence(
    ctx,
    "deep-chain-delegation",
    async () => {
      await sampleRootTreeLabels(ctx, labels, seenInTree);
      const session = await rootSessionSnapshot(ctx);
      if (session) {
        ctx.rootSessionPath = session.path;
        const assistantResult = assistantResultForSession(session, ctx.initialPrompt, marker);
        if (assistantResult) ctx.assistantResult = assistantResult;
      }
      return {
        done: !!ctx.assistantResult,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          assistantResultFound: !!ctx.assistantResult,
        },
        evidence: {
          rootSession: session ? summarizeSession(session.contents) : null,
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  const files = (await readdir(ctx.paths.piSessions, { recursive: true })).filter((file) =>
    file.endsWith(".jsonl"),
  );
  const sessions = [];
  for (const file of files) {
    const entries = sessionEntries(await readFile(join(ctx.paths.piSessions, file), "utf8"));
    sessions.push({
      id: entries.find((entry) => entry.type === "session")?.id,
      entries,
    });
  }
  ctx.deepChain = assertDeepChainEvidence(sessions);
  assertDescendantVisibility(labels, seenInTree);
  await waitForDescendantsToExit(ctx);
}

// Adds each label whose row is rendered in the root's status tree right now.
// Only tree rows count; the prompt echo also names the labels.
async function sampleRootTreeLabels(ctx, labels, seen) {
  let text;
  try {
    text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
  } catch {
    return;
  }
  const treeRows = text.split(/\r?\n/u).filter((line) => /^[ │]*[└├]─ /u.test(line));
  for (const label of labels)
    if (treeRows.some((line) => new RegExp(`\\b${label}\\s+${label}\\b`, "u").test(line)))
      seen.add(label);
}

// Every level must have been seen in the root's rendered status tree at some
// point before the chain finished. Without the descendant watcher a level two or
// more hops down appears only on the 10 s refresh; the leaf is shown for a few
// seconds, so a regression is caught when no refresh falls inside that window.
export function assertDescendantVisibility(labels, seen) {
  const missing = labels.filter((label) => !seen.has(label));
  requireSmokeEvidence(
    !missing.length,
    `deep-chain levels never shown in the root status tree before the chain finished: ${missing.join(", ")}`,
  );
}

// Every level must have started its direct child and received that child's
// completed result, and the leaf's marker must have bubbled through all of them.
export function assertDeepChainEvidence(sessions) {
  requireSmokeEvidence(
    sessions.length === DEEP_CHAIN_DEPTH + 1,
    `deep-chain expected ${DEEP_CHAIN_DEPTH + 1} Pi sessions (root and ${DEEP_CHAIN_DEPTH} Agents), observed ${sessions.length}`,
  );
  const delegations = [];
  for (const { id, entries } of sessions) {
    const messages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message);
    for (const message of messages) {
      if (message?.role !== "assistant") continue;
      for (const part of message.content ?? []) {
        if (part.type !== "toolCall" || part.name !== "delegate_agent") continue;
        const result = messages.find(
          (candidate) => candidate?.role === "toolResult" && candidate.toolCallId === part.id,
        );
        requireSmokeEvidence(
          result && !result.isError,
          `deep-chain delegate_agent ${part.arguments?.label} has no successful correlated result`,
        );
        const delivered = entries.find(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "pi-herdsman-agent-result" &&
            entry.details?.agentLabel === part.arguments?.label &&
            entry.details?.status === "completed" &&
            entry.details?.ownerSessionId === id,
        );
        requireSmokeEvidence(
          delivered,
          `deep-chain ${part.arguments?.label} result never reached its owner session`,
        );
        delegations.push({
          owner: id,
          label: part.arguments?.label,
          result: messageText(delivered.content),
        });
      }
    }
  }
  const labels = delegations.map(({ label }) => label).sort();
  requireSmokeEvidence(
    JSON.stringify(labels) ===
      JSON.stringify(
        Array.from({ length: DEEP_CHAIN_DEPTH }, (_, index) => `smoke-deep-${index + 1}`),
      ),
    `deep-chain expected exactly one delegation per level, observed ${labels.join(", ")}`,
  );
  requireSmokeEvidence(
    new Set(delegations.map(({ owner }) => owner)).size === DEEP_CHAIN_DEPTH,
    "deep-chain delegations must come from four distinct owner sessions",
  );
  const successfulCalls = (name, match) =>
    sessions.flatMap(({ entries }) => {
      const messages = entries
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message);
      return messages.flatMap((message) =>
        message?.role === "assistant"
          ? (message.content ?? []).filter(
              (part) =>
                part.type === "toolCall" &&
                part.name === name &&
                match(part.arguments) &&
                messages.some(
                  (result) =>
                    result?.role === "toolResult" &&
                    result.toolCallId === part.id &&
                    !result.isError,
                ),
            )
          : [],
      );
    });
  requireSmokeEvidence(
    successfulCalls("await_owner", (args) => args?.question === "SMOKE_DEEP_QUESTION").length === 1,
    "deep-chain leaf must escalate one await_owner to its owner",
  );
  requireSmokeEvidence(
    successfulCalls(
      "reply_agent",
      (args) => args?.agent === "smoke-deep-4" && args?.message === "SMOKE_DEEP_ANSWER",
    ).length === 1,
    "deep-chain depth-3 owner must reply to the leaf's ask",
  );
  const leaf = delegations.find(({ label }) => label === "smoke-deep-4");
  requireSmokeEvidence(
    leaf?.result.includes("L4:SMOKE_DEEP_LEAF"),
    "deep-chain leaf result must reach its owner",
  );
  return delegations.map(({ label }) => label).sort();
}

async function runContinuationSmoke(ctx) {
  const deadline = Date.now() + 6 * 60_000;
  const firstPrompt = ctx.initialPrompt;
  const firstMarker = "PI_HERDSMAN_CONTINUATION_FIRST";
  const secondMarker = "PI_HERDSMAN_CONTINUATION_SECOND";
  const expectedName = JSON.parse(await readFile(join(ctx.repoRoot, "package.json"), "utf8")).name;
  let firstSession;
  let firstGeneration;
  let secondGeneration;
  const generationMetadata = [];
  const runtimeEvidence = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
  const readJsonl = async (name) => {
    let contents;
    try {
      contents = await readFile(join(runtimeEvidence, name), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return contents
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  const observeGeneration = async (session, paneId, baselines) => {
    const inspectPane = async () => {
      const observed = await tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
      if (!observed.ok) return { observationError: observed.error };
      return {
        candidates: candidateProcess(
          observed.value,
          ctx.candidateExtension,
          ctx.herdrStateExtension,
        ),
      };
    };
    if (ctx.simulated)
      return continuationExecutionEvidence({
        readJsonl,
        inspectPane,
        sessionId: session.id,
        paneId,
        expectedPiVersion: ctx.expectedPiVersion,
        ...baselines,
      });
    const pane = await inspectPane();
    if (pane.observationError) return pane;
    const processes = pane.candidates.filter((process) => process.pid != null);
    if (processes.length !== 1) return pane;
    return { ...pane, execution: { sessionId: session.id, paneId, pid: processes[0].pid } };
  };

  const childAgents = async () => {
    const listed = await tryNestedCommand(ctx, ["agent", "list"]);
    if (!listed.ok) throw observationFailure(listed.error);
    return (listed.value.agents ?? []).filter(
      (agent) => agent.pane_id && agent.pane_id !== ctx.rootPaneId,
    );
  };

  const promptRoot = async (prompt) => {
    await nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, prompt]);
  };

  firstSession = await waitForEvidence(
    ctx,
    "continuation-first-generation",
    async () => {
      const listed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!listed.ok) return { done: false, observationError: listed.error };
      const agents = (listed.value.agents ?? []).filter(
        (agent) => agent.pane_id && agent.pane_id !== ctx.rootPaneId,
      );
      if (agents.length > 1)
        throw new Error(
          `continuation-first-generation: expected one managed Agent, observed ${agents.length}`,
        );
      let session;
      let sessionError;
      let observation = {};
      for (const agent of agents) {
        try {
          session = await isolatedSessionDetails(ctx, agent);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          sessionError = error.message;
        }
        if (session) {
          observation = await observeGeneration(session, agent.pane_id);
          if (observation.observationError)
            return { done: false, observationError: observation.observationError };
          firstSession = { ...session, paneId: agent.pane_id };
          firstGeneration = observation.execution;
          if (firstGeneration)
            generationMetadata[0] = [agent.tokens?.model, agent.tokens?.thinking];
          break;
        }
      }
      const done = !!firstSession && !!firstGeneration;
      // Keep the simulated child alive until its required live evidence is captured.
      if (done && ctx.simulated)
        await writeFile(
          join(ctx.paths.piAgent, "pi-herdsman", "runtime", "continuation-first-observed"),
          "observed\n",
          { flag: "wx", mode: 0o600 },
        );
      return {
        done,
        value: firstSession,
        progress: {
          childCount: agents.length,
          sessionId: session?.id ?? null,
          sessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          executionObserved: !!firstGeneration,
          sessionStartObserved: !!observation.startObserved,
          providerRequestObserved: !!observation.providerObserved,
          processCount: observation.candidates?.length ?? 0,
        },
        evidence: {
          sessionError,
          agents: agents.map(({ pane_id, agent_status }) => ({
            pane_id,
            agent_status,
          })),
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS, pollMs: 200 },
  );
  if (!firstGeneration)
    throw new Error("continuation-first-generation: no exact execution identity was observed");

  await waitForEvidence(
    ctx,
    "continuation-first-result",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      if (session) assertNoFailedAgentDelegation(session.contents);
      const result = session && assistantResultForSession(session, firstPrompt, firstMarker);
      return {
        done: !!result,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          resultFound: !!result,
        },
        evidence: session ? summarizeSession(session.contents) : null,
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  firstSession.contents = await readFile(firstSession.path, "utf8");
  if (
    !sessionEntries(firstSession.contents).some(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "assistant" &&
        messageText(entry.message.content).includes("CONTINUATION_FIRST_DONE"),
    )
  )
    throw new Error(
      "continuation-first-result: persisted managed session did not contain its first result",
    );

  await waitForEvidence(
    ctx,
    "continuation-first-cleanup",
    async () => {
      const listed = await tryNestedCommand(ctx, ["pane", "list"]);
      if (!listed.ok) return { done: false, observationError: listed.error };
      const paneStillExists = listedPanes(listed.value).some(
        ({ paneId }) => paneId === firstSession.paneId,
      );
      return {
        done: !paneStillExists,
        progress: { paneStillExists },
        evidence: { paneId: firstSession.paneId },
      };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS, pollMs: 300 },
  );
  const panesAfterFirst = listedPanes(await nestedCommand(ctx, ["pane", "list"]));
  if (panesAfterFirst.some((pane) => pane.paneId === firstSession.paneId))
    throw new Error("continuation-first-cleanup: first managed pane did not disappear");
  const savedAfterCleanup = await isolatedSessionDetails(ctx, {
    agent_session: { kind: "path", value: firstSession.path },
  });
  if (savedAfterCleanup.id !== firstSession.id)
    throw new Error(
      "continuation-session-identity: first cleanup changed the persisted Pi session ID",
    );

  if (ctx.simulated) {
    markStage(ctx, "continuation-remove-overrides");
    const { discoverAgentDefinitions } = await import("../extension/agent-definitions.ts");
    const overlayPath = join(ctx.paths.piAgent, "agents", "implementer.md");
    const original = await readFile(overlayPath, "utf8");
    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = ctx.paths.piAgent;
      const settings = () => {
        const effective = discoverAgentDefinitions({ projectRoot: ctx.rootCwd }).find(
          ({ name }) => name === "implementer",
        );
        assert.ok(effective, "continuation implementer definition not found");
        return [effective.frontmatter.model, effective.frontmatter.thinking];
      };
      const before = settings();
      assert.deepEqual(before, ["smoke-faux/continuation-first", "low"]);
      await writeFile(overlayPath, original.replace(/^model: .*\nthinking: .*\n/mu, ""));
      const after = settings();
      assert.deepEqual(after, [undefined, undefined], "continuation effective overrides remained");
      console.log(
        "continuation effective definition [model, thinking]: " + JSON.stringify({ before, after }),
      );
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  }

  const baselineStarts = ctx.simulated
    ? (await readJsonl("smoke-faux-session-start.jsonl")).length
    : 0;
  const baselineProvenance = ctx.simulated
    ? (await readJsonl("smoke-faux-provenance.jsonl")).length
    : 0;
  const followup = `Continue the exact saved Pi session at ${firstSession.path}. This is the same implementer you delegated previously. Without rereading package.json, return the package name you were asked to remember, followed by exactly ${secondMarker}. The final answer to me must include that marker.`;
  await promptRoot(followup);
  secondGeneration = await waitForEvidence(
    ctx,
    "continuation-second-generation",
    async () => {
      const agents = await childAgents();
      let matchingSessions = [];
      for (const agent of agents) {
        const session = await isolatedSessionDetails(ctx, agent).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (session?.path !== firstSession.path || session.id !== firstSession.id) continue;
        matchingSessions.push({ agent, session });
      }
      if (matchingSessions.length > 1)
        throw Object.assign(new Error("continuation resumed session is ambiguous"), {
          code: "SMOKE_EVIDENCE",
        });
      let observation = {};
      const matching = matchingSessions[0];
      if (matching) {
        observation = await observeGeneration(matching.session, matching.agent.pane_id, {
          baselineStarts,
          baselineProvenance,
        });
        if (observation.observationError)
          return { done: false, observationError: observation.observationError };
        if (
          observation.execution &&
          (observation.execution.pid === firstGeneration.pid ||
            observation.execution.paneId === firstGeneration.paneId)
        )
          throw Object.assign(new Error("continuation generations reused a pane or PID"), {
            code: "SMOKE_EVIDENCE",
          });
        if (observation.execution) {
          secondGeneration = observation.execution;
          generationMetadata[1] = [matching.agent.tokens?.model, matching.agent.tokens?.thinking];
          ctx.continuationSecondPaneId = matching.agent.pane_id;
        }
      }
      if (secondGeneration && ctx.simulated)
        await writeFile(join(runtimeEvidence, "continuation-second-observed"), "observed\n", {
          flag: "wx",
          mode: 0o600,
        });
      return {
        done: !!secondGeneration,
        value: secondGeneration,
        progress: {
          matchingSessionSeen: !!matching,
          sessionStartObserved: !!observation.startObserved,
          providerRequestObserved: !!observation.providerObserved,
          exactProcessObserved: !!secondGeneration,
        },
        evidence: { childCount: agents.length },
      };
    },
    {
      timeoutMs: Math.max(1, deadline - Date.now()),
      stallMs: CONTROL_STALL_MS,
      pollMs: 200,
    },
  );

  await waitForEvidence(
    ctx,
    "continuation-follow-up",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      const matchingResults =
        session && continuationResultsForPrompt(session.contents, followup, secondMarker);
      const result = matchingResults?.[0];
      if (result) {
        if (!messageText(result.message.content).includes(expectedName))
          throw new Error(
            "continuation-follow-up: final result did not return the remembered package name",
          );
        if (matchingResults.length !== 1 || matchingResults[0].id !== result.id)
          throw new Error(
            `continuation-follow-up: expected exactly one final result, observed ${matchingResults.length}`,
          );
        const contents = await readFile(firstSession.path, "utf8");
        const childEntries = sessionEntries(contents);
        const childCwd = childEntries.find((entry) => entry.type === "session")?.cwd;
        if (ctx.simulated) {
          const reads = childEntries.flatMap((entry) =>
            entry.type === "message" && entry.message?.role === "assistant"
              ? (entry.message.content ?? []).filter(
                  (part) =>
                    part.type === "toolCall" &&
                    part.name === "read" &&
                    isPackageReadPath(part.arguments?.path, childCwd),
                )
              : [],
          );
          const readResult = childEntries.find(
            (entry) =>
              entry.type === "message" &&
              entry.message?.role === "toolResult" &&
              entry.message.toolName === "read" &&
              entry.message.toolCallId === reads[0]?.id &&
              !entry.message.isError,
          );
          assertContinuationReadEvidence(ctx.simulated, reads, readResult, expectedName);
        }
        const evidence = continuationSessionEvidence(
          contents,
          firstSession.id,
          correlatedContinuationTask(session.contents, result.id, firstSession.id, followup),
        );
        ctx.continuationSessionEvidence = evidence;
        if (
          !evidence.sessionIdMatches ||
          !evidence.continuationTaskFound ||
          !evidence.taskInstructionFound
        )
          throw new Error(
            `continuation-session-identity: persisted ID or remembered-context follow-up was not preserved; evidence: ${JSON.stringify(evidence)}`,
          );
        await waitForDescendantsToExit(ctx);
        const finalSession = await rootSessionSnapshot(ctx);
        const finalResults = finalSession
          ? continuationResultsForPrompt(finalSession.contents, followup, secondMarker)
          : [];
        if (finalResults.length !== 1)
          throw new Error(
            `continuation-follow-up: expected one final owner result after cleanup, observed ${finalResults.length}`,
          );
        ctx.continuationSessionId = firstSession.id;
        ctx.versionChildSessionIds = [firstSession.id];
        ctx.continuationFirstPids = [firstGeneration.pid];
        ctx.continuationSessionPath = firstSession.path;
        ctx.continuationFirstPaneId = firstSession.paneId;
        ctx.continuationGenerationPid = secondGeneration.pid;
        return {
          done: true,
          value: true,
          progress: {
            rootSessionBytes: Buffer.byteLength(session.contents),
            resultFound: true,
          },
        };
      }
      return {
        done: false,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          resultFound: false,
        },
        evidence: session ? summarizeSession(session.contents) : null,
      };
    },
    { timeoutMs: Math.max(1, deadline - Date.now()), stallMs: MODEL_STALL_MS },
  );
  if (ctx.simulated) {
    markStage(ctx, "continuation-execution-settings");
    const starts = await readJsonl("smoke-faux-session-start.jsonl");
    const provenance = await readJsonl("smoke-faux-provenance.jsonl");
    const root = await rootSessionSnapshot(ctx);
    const rootId = sessionEntries(root?.contents ?? "").find(
      (entry) => entry.type === "session",
    )?.id;
    assert.ok(rootId, "continuation controller session not found");
    const rootStart = starts.find(({ sessionId }) => sessionId === rootId);
    const rootRequest = provenance.find(({ sessionId }) => sessionId === rootId);
    assert.deepEqual(
      [rootStart?.model, rootStart?.thinking],
      ["smoke-faux/continuation", "medium"],
    );
    assert.deepEqual(
      [rootRequest?.provider, rootRequest?.model, rootRequest?.reasoning],
      ["smoke-faux", "continuation", "medium"],
    );
    const generations = assertContinuationFauxEvidence(
      starts,
      provenance,
      firstSession.id,
      [firstGeneration.pid, secondGeneration.pid],
      generationMetadata,
    );
    console.log("continuation execution: " + JSON.stringify(generations));
  }
}

async function runManagerBootstrapSmoke(ctx) {
  const target = await realpath(ctx.primaryCheckoutPath);
  const markerName = `SMOKE_MANAGER_BOOTSTRAP_${randomUUID()}`;
  const markerPath = join(target, markerName);
  const markerContents = "retained only in the primary checkout\n";
  const branch = `herdsman/smoke-manager-bootstrap-${randomUUID()}`;
  ctx.managerBootstrap = { target, markerName, branch };
  await writeFile(markerPath, markerContents, { flag: "wx" });

  markStage(ctx, "manager-bootstrap-fresh-session");
  await waitForEvidence(
    ctx,
    "manager-bootstrap-fresh-session",
    async () => {
      const observed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!observed.ok) throw observationFailure(observed.error);
      const root = (observed.value.agents ?? []).find((agent) => agent.pane_id === ctx.rootPaneId);
      return {
        done:
          !!root &&
          ["id", "path"].includes(root.agent_session?.kind) &&
          typeof root.agent_session.value === "string" &&
          root.agent_session.value.length > 0,
        progress: { rootSessionObserved: !!root?.agent_session?.value },
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );

  markStage(ctx, "manager-bootstrap-herdr-identity");
  const verifyPaneIdentity = async () => {
    const listed = await nestedCommand(ctx, ["pane", "list"]);
    assert.ok(Array.isArray(listed.panes), "Herdr pane list is malformed");
    const listedPane = listed.panes.find((pane) => pane?.pane_id === ctx.rootPaneId);
    assert.ok(listedPane, "expected Herdr pane is no longer present");
    assert.equal(listedPane.workspace_id, ctx.rootWorkspaceId);
    assert.ok(
      typeof listedPane.tab_id === "string" && listedPane.tab_id.length > 0,
      "Herdr pane list omitted the expected tab ID",
    );

    const current = (await nestedCommand(ctx, ["pane", "get", ctx.rootPaneId])).pane;
    assert.ok(
      current && typeof current === "object" && !Array.isArray(current),
      "Herdr pane.get returned a malformed pane",
    );
    assert.equal(current.pane_id, ctx.rootPaneId);
    assert.equal(current.tab_id, listedPane.tab_id);
    assert.equal(current.workspace_id, ctx.rootWorkspaceId);
    assert.ok(
      typeof current.cwd === "string" && current.cwd.length > 0,
      "Herdr pane.get omitted the pane cwd",
    );
    assert.ok(isAbsolute(current.cwd), "Herdr pane cwd is not absolute");
    const paneCwd = await realpath(current.cwd);
    assert.equal(paneCwd, target, "Herdr pane cwd differs from approved target");
    return {
      paneId: current.pane_id,
      tabId: current.tab_id,
      workspaceId: current.workspace_id,
      paneCwd,
      target,
    };
  };
  await verifyPaneIdentity();
  console.log("manager-bootstrap preflight identity: PASS");

  markStage(ctx, "manager-bootstrap-command");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  const confirmation = await waitForEvidence(
    ctx,
    "manager-bootstrap-confirmation-visible",
    async () => {
      const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
      const visible = text.replace(/\s+/gu, " ");
      const targetVisible = visible.includes(target);
      const choicesVisible =
        visible.includes("Initialize Git repository?") &&
        visible.includes("Yes") &&
        visible.includes("No");
      return {
        done: targetVisible && choicesVisible,
        value: text,
        progress: { targetVisible, choicesVisible },
        evidence: text.slice(-1200),
      };
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
  );
  assert.ok(
    confirmation.replace(/\s+/gu, " ").includes(target),
    "native confirmation must show the exact approved path before approval",
  );
  ctx.managerBootstrap.confirmationEvidence = confirmation.replace(/\s+/gu, " ").slice(-1000);
  ctx.managerBootstrap.confirmedIdentity = await verifyPaneIdentity();
  const visibleConfirmation = (await nestedPaneText(ctx, ctx.rootPaneId, "visible")).replace(
    /\s+/gu,
    " ",
  );
  assert.ok(
    visibleConfirmation.includes(target) &&
      visibleConfirmation.includes("Initialize Git repository?") &&
      visibleConfirmation.includes("Yes") &&
      visibleConfirmation.includes("No"),
    "exact target confirmation was not visible immediately before approval",
  );
  ctx.managerBootstrap.confirmationVisibleBeforeApproval = true;
  ctx.managerBootstrap.confirmationTargetMatched = true;
  // The native confirm presents Yes first; inspect the exact target and choices before Enter.
  await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
  ctx.managerBootstrap.approvalSent = true;
  markStage(ctx, "manager-bootstrap-active");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Manager mode active.",
    "--timeout",
    "30000",
  ]);

  const verifyEmptyRoot = async () => {
    const [count, parents, tree, status] = await Promise.all([
      run("git", ["rev-list", "--count", "--all"], { cwd: target }),
      run("git", ["rev-list", "--parents", "-n", "1", "HEAD"], {
        cwd: target,
      }),
      run("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: target }),
      run("git", ["status", "--short", "--", markerName], { cwd: target }),
    ]);
    assert.equal(count.stdout.trim(), "1", "bootstrap must create one commit");
    assert.equal(parents.stdout.trim().split(/\s+/u).length, 1);
    assert.equal(tree.stdout.trim(), "", "bootstrap tree must be empty");
    assert.equal(status.stdout.trim(), `?? ${markerName}`);
  };
  await verifyEmptyRoot();
  assert.equal(await readFile(markerPath, "utf8"), markerContents);

  markStage(ctx, "manager-bootstrap-fresh-herdr-topology");
  const freshWorkspace = await nestedCommand(ctx, ["workspace", "get", ctx.rootWorkspaceId]);
  const freshTopology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const repoKey = assertManagerFreshPrimary(
    ctx.rootWorkspaceId,
    target,
    freshWorkspace.workspace,
    freshTopology,
  );

  markStage(ctx, "manager-bootstrap-first-delegation");
  await nestedCommand(ctx, [
    "agent",
    "prompt",
    ctx.rootPaneId,
    `Use delegate_work exactly once. Set branch to exactly ${branch}, omit base and files, and delegate this task: do not modify files; report exactly MANAGER_BOOTSTRAP_CHILD_DONE to the supervisor; then end your turn. After delegate_work returns, make no other tool calls.`,
  ]);
  const delegated = await waitForEvidence(
    ctx,
    "manager-bootstrap-correlated-child",
    async () => {
      const snapshot = await rootSessionSnapshot(ctx);
      const results = snapshot ? staffDelegateResults(snapshot.contents) : [];
      const delegateCalls = snapshot
        ? sessionEntries(snapshot.contents).flatMap((entry) =>
            entry.type === "message" &&
            entry.message?.role === "assistant" &&
            Array.isArray(entry.message.content)
              ? entry.message.content.filter(
                  (part) => part?.type === "toolCall" && part.name === "delegate_work",
                )
              : [],
          )
        : [];
      if (delegateCalls.length > 1)
        throw new Error("Manager bootstrap called delegate_work more than once");
      ctx.managerBootstrapDelegationProgress = {
        ...managerBootstrapDelegationState(snapshot?.contents ?? "", branch),
        correlatedChild: false,
        childSessionSaved: false,
        linkedWorktreeObserved: false,
      };
      if (snapshot) {
        try {
          assertNoFailedProjectDelegation(snapshot.contents, branch);
        } catch (error) {
          ctx.managerBootstrapDelegationProgress.resultState = "error";
          throw error;
        }
      }
      if (results.length > 1)
        throw new Error("Manager bootstrap made more than one project delegation");
      const result = results[0];
      if (!result)
        return {
          done: false,
          progress: ctx.managerBootstrapDelegationProgress,
          evidence: snapshot ? summarizeSession(snapshot.contents) : null,
        };
      assert.equal(result.branch, branch);
      const observed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!observed.ok) throw observationFailure(observed.error);
      const agents = observed.value.agents ?? [];
      let child;
      for (const agent of agents)
        if (
          agent.workspace_id === result.workspace_id &&
          (await agentSessionId(ctx, agent)) === result.session
        ) {
          child = agent;
          break;
        }
      const childEvidence = await managerChildSessionEvidence(
        ctx,
        agents,
        result.workspace_id,
        result.session,
      );
      const topology = await nestedCommand(ctx, [
        "worktree",
        "list",
        "--workspace",
        ctx.rootWorkspaceId,
      ]);
      const worktree = topology.worktrees.find(
        (item) => item.branch === branch && item.open_workspace_id === result.workspace_id,
      );
      const done =
        !!child && childEvidence.expectedSessionFile?.sessionIdMatches === true && !!worktree;
      Object.assign(ctx.managerBootstrapDelegationProgress, {
        correlatedChild: !!child,
        childSessionSaved: childEvidence.expectedSessionFile?.sessionIdMatches === true,
        linkedWorktreeObserved: !!worktree,
      });
      return {
        done,
        value: { result, child, childEvidence, worktree },
        progress: {
          ...ctx.managerBootstrapDelegationProgress,
          correlatedChild: !!child,
          childSessionSaved: childEvidence.expectedSessionFile?.sessionIdMatches === true,
          linkedWorktreeObserved: !!worktree,
        },
        evidence: { result, childEvidence, worktree },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  assert.equal(delegated.result.workspace_id, delegated.child.workspace_id);
  assert.equal(delegated.result.session, delegated.child.agent_session.value);
  const linkedPath = resolve(delegated.worktree.path ?? delegated.worktree.worktree_path);
  assert.notEqual(linkedPath, target);
  await assert.rejects(lstat(join(linkedPath, markerName)), { code: "ENOENT" });
  assert.equal(await readFile(markerPath, "utf8"), markerContents);
  await verifyEmptyRoot();

  const finalWorkspace = await nestedCommand(ctx, ["workspace", "get", ctx.rootWorkspaceId]);
  const finalTopology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  assert.equal(finalWorkspace.workspace.workspace_id, ctx.rootWorkspaceId);
  assert.equal(finalTopology.source.repo_key, repoKey);
  assert.equal(resolve(finalTopology.source.source_checkout_path), target);
  assert.ok(
    finalTopology.worktrees.some(
      (item) => item.branch === branch && resolve(item.path ?? item.worktree_path) === linkedPath,
    ),
  );
  ctx.managerBootstrap.evidence = {
    primaryPath: target,
    markerName,
    repoKey,
    rootCommitCount: 1,
    rootCommitHasParent: false,
    rootTreeEmpty: true,
    linkedPath,
    markerInPrimary: true,
    markerInLinkedWorktree: false,
    delegateResult: delegated.result,
    childSession: delegated.childEvidence.expectedSessionFile,
  };
  console.log("manager-bootstrap assertions: PASS");
}

function sanitizeManagerBootstrapText(value, ctx) {
  let text = String(value ?? "");
  for (const privateValue of [
    ctx.paths.root,
    ctx.rootCwd,
    homedir(),
    ctx.managerBootstrap?.markerName,
    ctx.managerBootstrap?.branch,
  ])
    if (privateValue) text = text.replaceAll(privateValue, "<PRIVATE_VALUE>");
  return text
    .replace(/Bearer\s+\S+/giu, "Bearer <REDACTED>")
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/gu, "<REDACTED_KEY>")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/giu, "<REDACTED_KEY>")
    .replace(
      /(api[_-]?key|access[_-]?token|secret|authorization|password|cookie)\s*[:=]\s*\S+/giu,
      "$1=<REDACTED>",
    )
    .replace(/\bphs-[a-z0-9-]{6,}\b/giu, "<SESSION_ID>")
    .replace(/\bw\d+:[pt]\d+\b/giu, "<PANE_ID>")
    .slice(-8_000);
}

async function captureManagerBootstrapFailure(ctx) {
  const paths = ctx.managerBootstrapDiagnosticsPaths;
  const target = ctx.managerBootstrap?.target ?? ctx.rootCwd;
  const evidence = { stage: ctx.stage ?? null };
  if (ctx.managerBootstrap)
    evidence.confirmation = {
      visibleBeforeApproval: ctx.managerBootstrap.confirmationVisibleBeforeApproval === true,
      exactTargetMatched: ctx.managerBootstrap.confirmationTargetMatched === true,
      approvalSent: ctx.managerBootstrap.approvalSent === true,
    };
  const attempt = async (key, operation) => {
    try {
      evidence[key] = await operation();
    } catch (error) {
      evidence[key] = {
        observationError: error?.code ?? error?.name ?? "error",
      };
    }
  };
  if (ctx.rootPaneId && ctx.sessionName)
    await Promise.all([
      attempt("paneOutput", async () => ({
        source: "bounded-visible-terminal-output",
        stderrMayBeMultiplexed: true,
        text: sanitizeManagerBootstrapText(
          (await nestedPaneText(ctx, ctx.rootPaneId, "visible"))
            .split(/\r?\n/u)
            .filter((line) =>
              /manager|git|repository|initialize|error|failed|fatal|warning|exception/iu.test(line),
            )
            .slice(-80)
            .join("\n"),
          ctx,
        ),
      })),
      attempt("processInfo", async () => {
        const result = await tryNestedCommand(ctx, [
          "pane",
          "process-info",
          "--pane",
          ctx.rootPaneId,
        ]);
        if (!result.ok) return { observed: false };
        const processes = result.value?.process_info?.foreground_processes ?? [];
        return {
          observed: true,
          foregroundProcessCount: processes.length,
          candidateProcessCount: candidateProcess(
            result.value,
            ctx.candidateExtension,
            ctx.herdrStateExtension,
          ).length,
          processNames: processes
            .map((proc) => basename(proc.name ?? proc.exe ?? "unknown"))
            .slice(0, 12),
        };
      }),
    ]);
  if (paths) {
    await attempt("candidateStart", async () => {
      const value = JSON.parse(await readFile(paths.start, "utf8"));
      return { observed: true, pidRecorded: /^\d+$/u.test(value.pid) };
    });
    await attempt("candidateExit", async () => {
      const value = (await readFile(paths.exit, "utf8")).trim();
      return {
        observed: true,
        exitCode: /^\d+$/u.test(value) ? Number(value) : null,
      };
    });
    await attempt("candidateStderr", async () =>
      sanitizeManagerBootstrapText(await readFile(paths.stderr, "utf8"), ctx),
    );
    await attempt("gitTrace", async () => {
      const contents = await readFile(paths.gitTrace, "utf8");
      const commands = new Map();
      const events = contents
        .split(/\r?\n/u)
        .filter(Boolean)
        .flatMap((line) => {
          try {
            const event = JSON.parse(line);
            if (event.event === "start") {
              const argv = Array.isArray(event.argv) ? event.argv : [];
              const command = argv[1];
              if (!["init", "commit"].includes(command)) return [];
              if (typeof event.sid === "string") commands.set(event.sid, command);
              return [{ event: "start", command }];
            }
            if (event.event === "exit" && commands.has(event.sid))
              return [
                {
                  event: "exit",
                  command: commands.get(event.sid),
                  code: Number.isInteger(event.code) ? event.code : null,
                },
              ];
            return [];
          } catch {
            return [];
          }
        });
      return { observed: true, bootstrapEvents: events.slice(-20) };
    });
  }
  await attempt("gitState", async () => {
    const gitDirExists = await lstat(join(target, ".git")).then(
      () => true,
      (error) => (error.code === "ENOENT" ? false : Promise.reject(error)),
    );
    const commands = [
      ["status", "--short"],
      ["rev-parse", "--show-toplevel"],
      ["rev-parse", "--verify", "HEAD"],
      ["rev-parse", "HEAD^{tree}"],
      ["rev-list", "--count", "--all"],
      ["rev-list", "--parents", "-n", "1", "HEAD"],
      ["ls-tree", "-r", "--name-only", "HEAD"],
    ];
    const results = {};
    for (const args of commands) {
      try {
        const result = await run("git", args, {
          cwd: target,
          timeout: OBSERVATION_TIMEOUT_MS,
        });
        results[args[0] + (args[1] === "--verify" ? ":head" : "")] = {
          code: 0,
          stdout: sanitizeManagerBootstrapText(result.stdout.trim(), ctx),
        };
      } catch (error) {
        results[args[0] + (args[1] === "--verify" ? ":head" : "")] = {
          code: Number.isInteger(error.code) ? error.code : null,
          stderr: sanitizeManagerBootstrapText(error.stderr ?? error.message, ctx),
        };
      }
    }
    return { gitDirExists, commands: results };
  });
  return evidence;
}

async function runManagerRecoverySmoke(ctx) {
  const branch = `herdsman/smoke-manager-recovery-${randomUUID()}`;
  const contextMarker = `MANAGER_RECOVERY_CONTEXT_${randomUUID()}`;
  ctx.managerRecovery = {
    branch,
    contextMarker,
    leadReadyTimeoutMs: ctx.managerReadyTimeoutMs,
    retirementSource: ctx.managerExternalRemoval ? "git" : "herdr",
  };
  ctx.owned.managerBranch = branch;
  let waitRootSessionBytes = 0;
  const rootSnapshot = async () => {
    const snapshot = await rootSessionSnapshot(ctx);
    waitRootSessionBytes = snapshot ? Buffer.byteLength(snapshot.contents) : 0;
    return snapshot;
  };
  const promptRoot = (prompt) => nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, prompt]);
  const promptAgent = (paneId, prompt) => nestedCommand(ctx, ["agent", "prompt", paneId, prompt]);
  const agents = async () => {
    const result = await tryNestedCommand(ctx, ["agent", "list"]);
    if (!result.ok) throw observationFailure(result.error);
    return result.value.agents ?? [];
  };
  const worktrees = async () => {
    const observed = await tryNestedCommand(ctx, [
      "worktree",
      "list",
      "--workspace",
      ctx.rootWorkspaceId,
    ]);
    if (!observed.ok) throw observationFailure(observed.error);
    const result = observed.value;
    if (!Array.isArray(result?.worktrees)) throw new Error("Herdr worktree inventory is malformed");
    if (
      !result.worktrees.every(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          typeof item.branch === "string" &&
          item.branch.length > 0 &&
          typeof (item.path ?? item.worktree_path) === "string" &&
          (item.path ?? item.worktree_path).length > 0,
      )
    )
      throw new Error("Herdr worktree inventory is malformed");
    return result.worktrees;
  };
  const primaryPath = ctx.primaryCheckoutPath;
  const rootWorkspace = (await nestedCommand(ctx, ["workspace", "get", ctx.rootWorkspaceId]))
    .workspace;
  const rootTopology = await nestedCommand(ctx, [
    "worktree",
    "list",
    "--workspace",
    ctx.rootWorkspaceId,
  ]);
  const repoKey = assertManagerFreshPrimary(
    ctx.rootWorkspaceId,
    primaryPath,
    rootWorkspace,
    rootTopology,
  );
  const matchingWorktrees = async () =>
    (await worktrees()).filter((item) => item.branch === branch);
  const paneInfo = async (paneId) => {
    const result = await tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
    if (!result.ok) throw observationFailure(result.error);
    return result.value;
  };
  const paneExists = async (paneId) =>
    listedPanes(await nestedCommand(ctx, ["pane", "list"])).some((pane) => pane.paneId === paneId);
  const candidatePids = async (paneId) => {
    const info = await paneInfo(paneId);
    return candidateProcess(info, ctx.candidateExtension, ctx.herdrStateExtension)
      .map((proc) => proc.pid)
      .filter((pid) => pid != null);
  };
  const waitFor = async (label, inspect, timeout = 6 * 60_000) => {
    try {
      return await waitForEvidence(
        ctx,
        `manager-recovery-${label}`,
        async () => {
          const value = await inspect();
          const ready = ctx.managerRecovery.readyEvidence ?? {};
          const progress =
            label === "ready"
              ? {
                  delegationCount: ready.delegationCount ?? 0,
                  childFound: !!ready.childFound,
                  childSessionVerified: !!ready.childSessionVerified,
                  leadCompleted: !!ready.leadCompleted,
                  receipt: !!ready.receipt,
                  managerAnswerAfterReceipt: !!ready.managerAnswerAfterReceipt,
                }
              : [
                    "lead-context-acknowledgment",
                    "direct-handoff-settled",
                    "graceful-close",
                    "review-message",
                    "graceful-resume",
                    "resume-first-tool-after-instruction",
                    "recovery",
                    "project-message-retained",
                    "project-complete",
                  ].includes(label)
                ? { rootSessionBytes: waitRootSessionBytes, observed: !!value }
                : { observed: !!value };
          return {
            done: !!value,
            value,
            progress,
            evidence: ctx.managerRecovery.readyEvidence,
          };
        },
        {
          timeoutMs: timeout,
          stallMs: [
            "ready",
            "lead-context-acknowledgment",
            "direct-handoff-settled",
            "graceful-close",
            "review-message",
            "graceful-resume",
            "recovery",
            "project-message-retained",
            "project-complete",
          ].includes(label)
            ? MODEL_STALL_MS
            : CONTROL_STALL_MS,
        },
      );
    } catch (error) {
      if (error.code !== "SMOKE_STALLED" && error.code !== "SMOKE_TIMEOUT") throw error;
      if (label === "ready") {
        ctx.managerRecovery.readyEvidence ??= {};
        try {
          const session = await rootSnapshot();
          const results = session ? staffDelegateResults(session.contents) : [];
          const evidence = ctx.managerRecovery.readyEvidence;
          evidence.entries = session
            ? managerReadyEntryEvidence(session.contents, branch, results[0]?.session)
            : [];
          if (
            results.length === 1 &&
            typeof results[0].session === "string" &&
            typeof results[0].workspace_id === "string"
          ) {
            let listedAgents = [];
            try {
              listedAgents = await agents();
              evidence.childSession = await managerChildSessionEvidence(
                ctx,
                listedAgents,
                results[0].workspace_id,
                results[0].session,
              );
              if (ctx.managerRecoveryDiagnostics) {
                const lead = listedAgents.find(
                  (agent) =>
                    agent.workspace_id === results[0].workspace_id &&
                    typeof agent.pane_id === "string" &&
                    agent.pane_id !== ctx.rootPaneId,
                );
                if (lead) {
                  try {
                    evidence.leadDiagnostics = managerDiagnosticLines(
                      await nestedPaneText(ctx, lead.pane_id, "recent-unwrapped"),
                    );
                  } catch {
                    evidence.leadDiagnostics = [];
                  }
                } else evidence.leadDiagnostics = [];
              }
            } catch (error) {
              evidence.childSession = {
                error: String(error.message).slice(0, 200),
              };
            }
          }
        } catch (error) {
          ctx.managerRecovery.readyEvidence.entriesError = String(error).slice(0, 200);
        }
      }
      if (label === "ready")
        error.smoke.lastEvidence = ctx.managerRecovery.readyEvidence ?? error.smoke.lastEvidence;
      throw error;
    }
  };

  markStage(ctx, "fresh-session-identity");
  const freshRoot = await waitFor(
    "fresh-session",
    async () =>
      (await agents()).find(
        (agent) =>
          agent.pane_id === ctx.rootPaneId &&
          (agent.agent_session?.kind === "id" || agent.agent_session?.kind === "path") &&
          typeof agent.agent_session.value === "string" &&
          agent.agent_session.value.length > 0,
      ),
    30_000,
  );
  const persistedFreshRoot = () =>
    freshRoot.agent_session.kind === "id"
      ? exactIsolatedSession(ctx, freshRoot.agent_session.value)
      : isolatedSessionDetails(ctx, freshRoot);
  assert.equal(
    await persistedFreshRoot(),
    undefined,
    "Manager bootstrap must precede Pi transcript persistence",
  );
  markStage(ctx, "manager-mode-command");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  markStage(ctx, "manager-mode-active-wait");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Manager mode active.",
    "--timeout",
    "15000",
  ]);
  assert.equal(
    await persistedFreshRoot(),
    undefined,
    "/manager must not manufacture a conversation",
  );

  const prompt = managerRecoveryFreshPrompt(branch);
  markStage(ctx, "fresh-delegation");
  await promptRoot(prompt);
  markStage(ctx, "lead-ready-handshake");
  const ready = await waitFor(
    "ready",
    async () => {
      const session = await rootSnapshot();
      if (session) assertNoFailedProjectDelegation(session.contents, branch);
      const results = session ? staffDelegateResults(session.contents) : [];
      let child;
      if (
        results.length === 1 &&
        typeof results[0].session === "string" &&
        results[0].session.length > 0
      )
        for (const agent of await agents())
          if (
            agent.workspace_id === results[0].workspace_id &&
            (await agentSessionId(ctx, agent)) === results[0].session
          ) {
            child = agent;
            break;
          }
      const childSession =
        child &&
        (child.agent_session?.kind === "id"
          ? await exactIsolatedSession(ctx, results[0].session)
          : await isolatedSessionDetails(ctx, child));
      const childVerified = verifiedLeadSession(childSession, results[0]?.session);
      const leadCompleted =
        childVerified && leadReadyCompleted(childSession.contents, "MANAGER_RECOVERY_READY");
      const { receipt, answer, answerAfterReceipt, prematureReady, prematureFinish } =
        session && results.length === 1
          ? managerReadyAnswer(session.contents, branch, results[0].session)
          : {
              receipt: false,
              answer: null,
              answerAfterReceipt: null,
              prematureReady: false,
              prematureFinish: false,
            };
      ctx.managerRecovery.readyEvidence = {
        delegationCount: results.length,
        childFound: !!child,
        childIdentity: child?.agent_session?.kind ?? null,
        childSessionVerified: !!childVerified,
        leadReadyResult: !!(
          childVerified &&
          hasSuccessfulSupervisorMessage(childSession.contents, "MANAGER_RECOVERY_READY")
        ),
        leadCompleted: !!leadCompleted,
        receipt,
        managerAnswer: !!answer,
        managerAnswerAfterReceipt: !!answerAfterReceipt,
        prematureReady,
        prematureFinish,
        rootRecent: session ? summarizeSession(session.contents).recentMessages.slice(-6) : [],
        leadRecent: childSession
          ? summarizeSession(childSession.contents).recentMessages.slice(-6)
          : [],
        rootCustom: session
          ? sessionEntries(session.contents)
              .filter(
                (entry) =>
                  entry.type === "custom_message" &&
                  entry.customType === "pi-herdsman-project_message" &&
                  entry.details?.branch === branch &&
                  entry.details?.fromSessionId === results[0]?.session,
              )
              .slice(-3)
              .map((entry) => ({
                type: entry.customType,
                content: String(entry.content).slice(0, 200),
              }))
          : [],
      };
      return results.length === 1 &&
        leadCompleted &&
        receipt &&
        answerAfterReceipt &&
        !prematureReady &&
        !prematureFinish
        ? { results, answer, child }
        : null;
    },
    ctx.managerReadyTimeoutMs ?? DEFAULT_MANAGER_READY_TIMEOUT_MS,
  );
  const first = ready.results[0];
  await captureManagerLeadDiagnostics(ctx, ready.child.pane_id);
  markStage(ctx, "initial-assignment-validation");
  assert.equal(first.ok, true);
  assert.equal(first.action, "delegate");
  assert.match(first.session, /^[0-9a-f-]{36}$/i);
  assert.equal(first.branch, branch);
  assert.ok(first.workspace_id);
  const initialWorktrees = await matchingWorktrees();
  assert.equal(initialWorktrees.length, 1, "expected one matching worktree");
  const worktree = initialWorktrees[0];
  const worktreePath = worktree.path ?? worktree.worktree_path;
  const workspaceId = first.workspace_id;
  assert.ok(worktreePath, "worktree path was not reported");
  ctx.managerRecovery = {
    ...ctx.managerRecovery,
    sessionId: first.session,
    workspaceId,
    worktreePath,
  };
  markStage(ctx, "initial-topology-validation");
  ctx.owned.managerWorkspaceId = workspaceId;
  ctx.owned.managerWorktreePath = worktreePath;

  const initialAgent = (await agents()).find((agent) => agent.workspace_id === workspaceId);
  assert.ok(initialAgent, "delegated Lead was not listed in its workspace");
  const paneId = initialAgent.pane_id;
  assert.ok(paneId);
  assert.equal(await agentSessionId(ctx, initialAgent), first.session);
  assert.equal(initialAgent.workspace_id, workspaceId);
  const panes = listedPanes(await nestedCommand(ctx, ["pane", "list"]));
  assert.ok(panes.some((pane) => pane.paneId === paneId));
  const placement = await paneInfo(paneId);
  const initialProcesses = candidateProcess(
    placement,
    ctx.candidateExtension,
    ctx.herdrStateExtension,
  );
  assert.equal(initialProcesses.length, 1, "expected one child candidate process");
  const initialPid = initialProcesses[0].pid;
  assert.ok(initialPid);
  const pane = (await nestedCommand(ctx, ["pane", "list"])).panes.find(
    (item) => item.pane_id === paneId,
  );
  assert.ok(pane, "child pane placement was not listed");
  assert.equal(pane.workspace_id, workspaceId);
  assert.equal(resolve(pane.cwd), resolve(worktreePath));
  ctx.managerRecovery = {
    ...ctx.managerRecovery,
    paneId,
    tabId: pane.tab_id,
    firstPid: initialPid,
  };

  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const runtime = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "supervision-v2",
    hash(nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName)),
  );
  const assignmentPath = join(runtime, "assignments", hash(repoKey), `${hash(branch)}.json`);
  const primaryBranch = rootTopology.worktrees.find(
    (item) => item.open_workspace_id === ctx.rootWorkspaceId,
  )?.branch;
  assert.equal(typeof primaryBranch, "string");
  const unrelatedAssignment = {
    version: 2,
    id: randomUUID(),
    repoKey,
    branch: primaryBranch,
    checkoutPath: await realpath(ctx.primaryCheckoutPath),
    text: "unrelated primary-worktree assignment",
  };
  const unrelatedAssignmentPath = join(
    runtime,
    "assignments",
    hash(repoKey),
    `${hash(primaryBranch)}.json`,
  );
  await mkdir(dirname(unrelatedAssignmentPath), { recursive: true });
  await writeFile(unrelatedAssignmentPath, `${JSON.stringify(unrelatedAssignment)}\n`, {
    flag: "wx",
  });
  const managerPath = await smokeManagerDescriptorPath(ctx);
  const assignmentBytes = async () => {
    const details = await lstat(assignmentPath);
    assert.ok(details.isFile() && !details.isSymbolicLink());
    assert.ok(details.size <= 16 * 1024);
    return readFile(assignmentPath, "utf8");
  };
  const managerLease = () => smokeRootManagerLease(ctx, managerPath);
  markStage(ctx, "initial-assignment-validation");
  const initialAssignmentBytes = await assignmentBytes();
  const record = JSON.parse(initialAssignmentBytes);
  assert.ok(
    Object.keys(record).every((key) =>
      [
        "branch",
        "checkoutPath",
        "currentEvidenceIds",
        "id",
        "piSessionFile",
        "repoKey",
        "requiredEvidence",
        "resultBindings",
        "text",
        "version",
      ].includes(key),
    ),
    "assignment contains an unknown key",
  );
  assert.equal(record.version, 2);
  assert.equal(record.id, first.session);
  assert.equal(record.branch, branch);
  assert.equal(record.repoKey, repoKey);
  assert.equal(record.checkoutPath, await realpath(worktreePath));
  assert.doesNotMatch(record.text, new RegExp(contextMarker));
  assert.equal(typeof record.piSessionFile, "string");
  assert.ok(record.piSessionFile.length > 0);
  const assertUnchangedAssignment = async () =>
    assert.equal(
      await assignmentBytes(),
      initialAssignmentBytes,
      "runtime recovery must not mutate durable project intent",
    );
  const leadContextPrompt = managerRecoveryLeadContextPrompt(contextMarker);
  markStage(ctx, "lead-context-seed");
  await promptAgent(paneId, leadContextPrompt);
  await waitFor("lead-context-acknowledgment", async () => {
    const session = await exactIsolatedSession(ctx, first.session);
    return session &&
      verifiedLeadSession(session, first.session) &&
      assistantResultForSession(session, leadContextPrompt, contextMarker)
      ? session
      : null;
  });
  await waitFor("direct-handoff-settled", async () => {
    const session = await rootSnapshot();
    return session &&
      managerProjectMessageSettled(session.contents, branch, first.session, contextMarker)
      ? session
      : null;
  });
  const reviewPrompt = managerRecoveryReviewPrompt(branch);
  await promptRoot(reviewPrompt);
  await waitFor("review-message", async () => {
    const session = await rootSnapshot();
    if (!session) return null;
    return sessionEntries(session.contents).some(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "message_staff" &&
        !entry.message.isError,
    )
      ? session
      : null;
  });
  await waitFor("review-response-completed", async () => {
    const session = await rootSnapshot();
    return session && assistantResponseCompletedForSession(session, reviewPrompt) ? session : null;
  });
  // Replace the Manager lease while the exact Lead is still live; the later
  // stop/resume assertion must exercise recovery under the replacement lease.
  const preResumeLease = await managerLease();
  markStage(ctx, "resume-manager-turnover-leave");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-leave");
  await waitFor(
    "resume-manager-left",
    async () => {
      try {
        await lstat(managerPath);
        return false;
      } catch (error) {
        if (error.code === "ENOENT") return true;
        throw error;
      }
    },
    15_000,
  );
  markStage(ctx, "resume-manager-turnover-reenter");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  await waitFor(
    "resume-manager-reentered",
    async () => {
      try {
        const lease = await managerLease();
        return lease !== preResumeLease ? lease : null;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    15_000,
  );
  const closePrompt = managerRecoveryStopPrompt(branch);
  markStage(ctx, "graceful-close");
  await promptRoot(closePrompt);
  await waitFor(
    "graceful-close",
    async () => {
      const session = await rootSnapshot();
      if (!session) return null;
      const closes = staffActionResults(session.contents, "stop_lead", "stop");
      if (closes.length !== 1) return null;
      const close = closes[0];
      if (
        close.branch !== branch ||
        !assistantResultForSession(session, closePrompt, "PI_HERDSMAN_MANAGER_RECOVERY_PAUSED")
      )
        return null;
      const pids = await candidatePids(paneId).catch(() => []);
      if (pids.length !== 0) return null;
      for (const agent of await agents())
        if ((await agentSessionId(ctx, agent)) === first.session) return null;
      return close;
    },
    30_000,
  );
  markStage(ctx, "graceful-close-validation");
  await assertUnchangedAssignment();
  assert.ok(await paneExists(paneId), "stop_lead removed the preserved assignment pane");
  const pausedWorktrees = await matchingWorktrees();
  assert.equal(pausedWorktrees.length, 1);
  assert.equal(pausedWorktrees[0].path ?? pausedWorktrees[0].worktree_path, worktreePath);

  if (ctx.managerRemovalAcceptance) {
    const removalPrompt = `Explicitly call remove_worktree exactly once for branch ${branch}. Do not use another tool.`;
    const removalResultCount = sessionEntries((await rootSnapshot()).contents).filter(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "remove_worktree",
    ).length;
    markStage(ctx, "manager-removal-pending-request");
    await promptRoot(removalPrompt);
    const pending = await waitForEvidence(
      ctx,
      "manager-removal-pending-result",
      async () => {
        const session = await rootSnapshot();
        const result = session
          ? sessionEntries(session.contents)
              .filter(
                (entry) =>
                  entry.type === "message" &&
                  entry.message?.role === "toolResult" &&
                  entry.message.toolName === "remove_worktree",
              )
              .at(-1)
          : null;
        return {
          done: result?.message?.details?.pending === true,
          value: result,
          progress: { pending: result?.message?.details?.pending === true },
          evidence: session ? summarizeSession(session.contents) : null,
        };
      },
      { timeoutMs: 15_000, stallMs: MODEL_STALL_MS },
    );
    assert.equal(
      sessionEntries((await rootSnapshot()).contents).filter(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "toolResult" &&
          entry.message.toolName === "remove_worktree",
      ).length,
      removalResultCount + 1,
      "the initial request prompt must call remove_worktree exactly once",
    );
    assert.equal(pending.message.details.branch, branch);
    assert.equal(typeof pending.message.details.request_id, "string");
    assert.ok(pending.message.details.request_id.length > 0);
    assert.equal((await matchingWorktrees()).length, 1);
    assert.equal(await lstat(assignmentPath).then(() => true), true);

    const pendingSession = await rootSnapshot();
    const pendingSessionId = sessionEntries(pendingSession.contents).find(
      (entry) => entry.type === "session",
    )?.id;
    assert.equal(typeof pendingSessionId, "string");
    const pendingStatus = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
    assert.match(pendingStatus, /removal approval pending|removals? pending/iu);
    markStage(ctx, "manager-removal-reload");
    await submitPaneCommand(ctx, ctx.rootPaneId, "/reload");
    await waitForEvidence(
      ctx,
      "manager-removal-reload-restored-session",
      async () => {
        const session = await rootSnapshot();
        const sessionId = session
          ? sessionEntries(session.contents).find((entry) => entry.type === "session")?.id
          : null;
        const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        return {
          done: sessionId === pendingSessionId && text.includes("remov") && /pending/iu.test(text),
          progress: {
            sameSession: sessionId === pendingSessionId,
            pendingVisible: /pending/iu.test(text),
          },
          evidence: { sessionId, visible: text.slice(-1000) },
        };
      },
      { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
    );

    markStage(ctx, "manager-removal-cancel");
    await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-remove");
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "down"]);
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    await waitForEvidence(
      ctx,
      "manager-removal-cancelled",
      async () => {
        const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        return {
          done: text.includes("dismissed."),
          progress: { dismissed: text.includes("dismissed.") },
          evidence: text.slice(-1000),
        };
      },
      { timeoutMs: 5_000, stallMs: CONTROL_STALL_MS },
    );
    assert.equal((await matchingWorktrees()).length, 1);
    assert.equal(await lstat(assignmentPath).then(() => true), true);

    const dirtyMarker = join(worktreePath, ".smoke-manager-removal-dirty");
    try {
      const approvalPrompt = `The previous removal request was dismissed. This is a new safety check: call remove_worktree exactly once for branch ${branch} now. Do not use another tool.`;
      const priorRemovalResults = sessionEntries((await rootSnapshot()).contents).filter(
        (entry) =>
          entry.type === "message" &&
          entry.message?.role === "toolResult" &&
          entry.message.toolName === "remove_worktree",
      ).length;
      markStage(ctx, "manager-removal-approval-request");
      await promptRoot(approvalPrompt);
      await waitForEvidence(
        ctx,
        "manager-removal-approval-pending",
        async () => {
          const session = await rootSnapshot();
          const results = session
            ? sessionEntries(session.contents).filter(
                (entry) =>
                  entry.type === "message" &&
                  entry.message?.role === "toolResult" &&
                  entry.message.toolName === "remove_worktree",
              )
            : [];
          const result = results.at(-1);
          return {
            done:
              results.length === priorRemovalResults + 1 &&
              result?.message?.details?.pending === true &&
              result.message.details.branch === branch,
            progress: { pending: result?.message?.details?.pending === true },
            evidence: session ? summarizeSession(session.contents) : null,
          };
        },
        { timeoutMs: 15_000, stallMs: MODEL_STALL_MS },
      );
      markStage(ctx, "manager-removal-approval-ui");
      await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-remove");
      await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
      await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
      await waitForEvidence(
        ctx,
        "manager-removal-confirmation-dialog",
        async () => {
          const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
          return {
            done: text.includes("Type remove to confirm."),
            progress: {
              confirmationDialog: text.includes("Type remove to confirm."),
            },
            evidence: text.slice(-1000),
          };
        },
        { timeoutMs: 5_000, stallMs: CONTROL_STALL_MS },
      );
      await writeFile(dirtyMarker, "owned smoke fixture\n", { flag: "wx" });
      await nestedPaneInput(ctx, ["pane", "send-text", ctx.rootPaneId, "remove"]);
      await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
      await waitForEvidence(
        ctx,
        "manager-removal-approval-safety-refusal",
        async () => {
          const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
          const normalized = text.replace(/\s+/gu, " ");
          const refusal = "Checkout is dirty or could not be verified; worktree preserved";
          return {
            done: normalized.includes(refusal),
            progress: { safetyRefusal: normalized.includes(refusal) },
            evidence: text.slice(-1200),
          };
        },
        { timeoutMs: 10_000, stallMs: CONTROL_STALL_MS },
      );
      assert.equal((await matchingWorktrees()).length, 1);
      assert.equal(await lstat(assignmentPath).then(() => true), true);
    } finally {
      await rm(dirtyMarker, { force: true });
    }

    markStage(ctx, "manager-removal-preauthorization");
    await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-removal-confirmation required");
    await waitForEvidence(
      ctx,
      "manager-removal-preauthorization-required",
      async () => {
        const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        return {
          done: text.includes("Worktree removal approval: Required"),
          progress: {
            required: text.includes("Worktree removal approval: Required"),
          },
          evidence: text.slice(-1000),
        };
      },
      { timeoutMs: 10_000, stallMs: CONTROL_STALL_MS },
    );
    const authorizedPrompt = `Explicitly call remove_worktree exactly once for branch ${branch}. Do not use another tool.`;
    const cleanRemovalCount = sessionEntries((await rootSnapshot()).contents).filter(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === "remove_worktree" &&
        entry.message.details?.branch === branch,
    ).length;
    markStage(ctx, "manager-removal-clean-pending-request");
    await promptRoot(authorizedPrompt);
    const cleanPending = await waitForEvidence(
      ctx,
      "manager-removal-clean-pending-result",
      async () => {
        const session = await rootSnapshot();
        const results = session
          ? sessionEntries(session.contents).filter(
              (entry) =>
                entry.type === "message" &&
                entry.message?.role === "toolResult" &&
                entry.message.toolName === "remove_worktree" &&
                entry.message.details?.branch === branch,
            )
          : [];
        return {
          done:
            results.length === cleanRemovalCount + 1 &&
            results.at(-1)?.message?.details?.pending === true,
          value: results.at(-1),
          progress: {
            correlatedPendingResult: results.at(-1)?.message?.details?.pending === true,
          },
          evidence: session ? summarizeSession(session.contents) : null,
        };
      },
      { timeoutMs: 15_000, stallMs: MODEL_STALL_MS },
    );
    assert.equal(cleanPending.message.details.branch, branch);
    assert.equal(typeof cleanPending.message.details.request_id, "string");
    markStage(ctx, "manager-removal-clean-pending-approval");
    await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-remove");
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    await waitForEvidence(
      ctx,
      "manager-removal-clean-confirmation-dialog",
      async () => {
        const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        return {
          done: text.includes("Type remove to confirm."),
          progress: {
            confirmationDialog: text.includes("Type remove to confirm."),
          },
          evidence: text.slice(-1000),
        };
      },
      { timeoutMs: 5_000, stallMs: CONTROL_STALL_MS },
    );
    await nestedPaneInput(ctx, ["pane", "send-text", ctx.rootPaneId, "remove"]);
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    const removal = await waitForEvidence(
      ctx,
      "manager-removal-guarded-executor",
      async () => {
        const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        const visible = text.replace(/\s+/gu, " ");
        const matchingOwnedWorktrees = await matchingWorktrees();
        const checkoutPathPresent = await lstat(worktreePath).then(
          () => true,
          (error) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        );
        const assignmentFilePresent = await lstat(assignmentPath).then(
          () => true,
          (error) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        );
        const checkoutRemoved = matchingOwnedWorktrees.length === 0 && !checkoutPathPresent;
        // /manager-remove reports through the UI; it does not emit another
        // remove_worktree tool result after the approval dialog.
        const successMessage =
          visible.includes(`removed checkout for ${branch}`) ||
          visible.includes(`checkout removed for ${branch}`);
        const executorCompleted = successMessage;
        const verifiedSuccess = executorCompleted && checkoutRemoved;
        return {
          done: verifiedSuccess,
          value: {
            outcome: verifiedSuccess ? "verified-success" : "unverified",
            executorCompleted,
            checkoutRemoved,
            branch,
            checkoutPath: worktreePath,
            workspaceId,
            matchingWorktrees: matchingOwnedWorktrees,
            checkoutPathPresent,
            assignmentFilePresent,
            visible: text.slice(-1200),
          },
          progress: {
            executorCompleted,
            checkoutRemoved,
          },
          evidence: {
            branch,
            checkoutPath: worktreePath,
            workspaceId,
            matchingWorktrees: matchingOwnedWorktrees,
            checkoutPathPresent,
            assignmentFilePresent,
            visible: text.slice(-1200),
          },
        };
      },
      // Herdr's guarded remove is bounded at 180s; allow 30s for the final
      // result and independent worktree inventory to become observable.
      { timeoutMs: 210_000, stallMs: 210_000 },
    );
    assert.equal(
      removal.outcome,
      "verified-success",
      `Guarded removal failed: ${JSON.stringify(removal)}`,
    );
    assert.equal(removal.executorCompleted, true);
    assert.equal(removal.checkoutRemoved, true);
    ctx.owned.managerWorktreeRetirementRequested = true;
    await waitForEvidence(
      ctx,
      "manager-removal-assignment-retired",
      async () => {
        try {
          await lstat(assignmentPath);
          return { done: false, progress: { retired: false } };
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          return { done: true, progress: { retired: true } };
        }
      },
      { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
    );
    assert.equal((await matchingWorktrees()).length, 0);
    assert.equal(
      (await worktrees()).some((item) => item.branch === primaryBranch),
      true,
    );
    ctx.managerRecovery.removalAcceptance = {
      pendingToolReturned: true,
      cancellationPreservedCheckout: true,
      approvalReachedGuardedSafetyRefusal: true,
      reloadRestoredPendingReview: true,
      cleanPendingApprovalReachedGuardedExecutor: true,
    };
    return;
  }

  const resumePrompt = managerRecoveryResumeOnlyPrompt(branch);
  const stoppedLeadSession = await exactIsolatedSession(ctx, first.session);
  assert.ok(stoppedLeadSession?.contents, "stopped Lead session is unavailable");
  const resumeHistoryStart = sessionEntries(stoppedLeadSession.contents).length;
  ctx.managerRecovery.resumePrompt = resumePrompt;
  markStage(ctx, "graceful-resume");
  await promptRoot(resumePrompt);
  const resumed = await waitFor("graceful-resume", async () => {
    const session = await rootSnapshot();
    if (!session) return null;
    const results = staffActionResults(session.contents, "resume_work", "resume", resumePrompt);
    if (
      results.length !== 1 ||
      !assistantResultForSession(session, resumePrompt, "PI_HERDSMAN_MANAGER_RECOVERY_RESUMED")
    )
      return null;
    return results[0];
  });
  markStage(ctx, "graceful-resume-validation");
  assert.equal(resumed.session, first.session);
  assert.equal(resumed.branch, first.branch);
  assert.equal(resumed.workspace_id, workspaceId);
  assert.equal(resumed.message_queued, true);
  assert.ok(resumed.message_id);
  await waitFor("resume-instruction-delivered", async () => {
    const session = await exactIsolatedSession(ctx, first.session);
    return session?.contents &&
      sessionEntries(session.contents).some(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "pi-herdsman-manager_message" &&
          entry.details?.id === resumed.message_id &&
          entry.details?.toSessionId === first.session &&
          entry.details?.leadSessionId === first.session &&
          String(entry.content).includes(managerRecoveryResumeInstruction()),
      )
      ? true
      : null;
  });
  await waitFor("resume-first-tool-after-instruction", async () => {
    const session = await exactIsolatedSession(ctx, first.session);
    if (!session?.contents) return null;
    const resumedEntries = sessionEntries(session.contents).slice(resumeHistoryStart);
    const instructionIndex = resumedEntries.findIndex(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "pi-herdsman-manager_message" &&
        entry.details?.id === resumed.message_id &&
        entry.details?.toSessionId === first.session &&
        entry.details?.leadSessionId === first.session &&
        String(entry.content).includes(managerRecoveryResumeInstruction()),
    );
    const firstToolIndex = resumedEntries.findIndex(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "assistant" &&
        Array.isArray(entry.message.content) &&
        entry.message.content.some((part) => part?.type === "toolCall"),
    );
    if (firstToolIndex < 0) return null;
    assert.ok(
      instructionIndex >= 0 && instructionIndex < firstToolIndex,
      "first resumed Lead tool call must follow the exact fresh instruction in the same persisted Pi session",
    );
    return { instructionIndex, firstToolIndex };
  });
  await assertUnchangedAssignment();
  const resumedWorktrees = await matchingWorktrees();
  assert.equal(resumedWorktrees.length, 1);
  assert.equal(resumedWorktrees[0].path ?? resumedWorktrees[0].worktree_path, worktreePath);
  markStage(ctx, "graceful-resume-placement");
  const resumedAgents = [];
  for (const agent of await agents())
    if ((await agentSessionId(ctx, agent)) === first.session) resumedAgents.push(agent);
  assert.equal(
    resumedAgents.length,
    1,
    "resume must produce exactly one live Lead for the assignment session",
  );
  const resumedAgent = resumedAgents[0];
  const resumedPaneId = resumedAgent.pane_id;
  assert.ok(resumedPaneId && resumedAgent.tab_id);
  assert.equal(resumedAgent.workspace_id, workspaceId);
  const resumedSession =
    resumedAgent.agent_session?.kind === "path"
      ? await isolatedSessionDetails(ctx, resumedAgent)
      : await exactIsolatedSession(ctx, first.session);
  assert.equal(resumedSession?.path, stoppedLeadSession.path);
  assert.equal(resumedSession?.id, first.session);
  const resumedPane = (await nestedCommand(ctx, ["pane", "list"])).panes.find(
    (item) => item.pane_id === resumedPaneId,
  );
  assert.ok(resumedPane);
  assert.equal(resumedPane.workspace_id, workspaceId);
  assert.equal(resumedPane.tab_id, resumedAgent.tab_id);
  assert.equal(await realpath(resumedPane.cwd), await realpath(worktreePath));
  if (resumedPaneId !== paneId) {
    assert.ok(await paneExists(paneId), "resume removed the stopped Lead's pane");
    assert.deepEqual(await candidatePids(paneId), [], "old Lead pane still runs Pi");
  }
  ctx.managerRecovery.resumedPaneId = resumedPaneId;
  ctx.managerRecovery.resumedTabId = resumedPane.tab_id;
  const resumedProcesses = await waitFor(
    "graceful-resume-process",
    async () => {
      const processes = candidateProcess(
        await paneInfo(resumedPaneId),
        ctx.candidateExtension,
        ctx.herdrStateExtension,
      );
      return processes.length === 1 &&
        Number.isSafeInteger(processes[0].pid) &&
        processes[0].pid > 0 &&
        processes[0].pid !== initialPid
        ? processes
        : null;
    },
    30_000,
  );
  const resumedPid = resumedProcesses[0].pid;
  ctx.managerRecovery.resumedPid = resumedPid;
  const previousLease = await managerLease();
  markStage(ctx, "manager-turnover-leave");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-leave");
  await waitFor(
    "manager-left",
    async () => {
      try {
        await lstat(managerPath);
        return false;
      } catch (error) {
        if (error.code === "ENOENT") return true;
        throw error;
      }
    },
    15_000,
  );
  markStage(ctx, "manager-away-before-project-message");
  const senderGit = async (...args) =>
    (await run("git", args, { cwd: worktreePath })).stdout.trim();
  const [senderRoot, senderBranch, senderHead] = await Promise.all([
    senderGit("rev-parse", "--show-toplevel"),
    senderGit("symbolic-ref", "--short", "HEAD"),
    senderGit("rev-parse", "HEAD"),
  ]);
  assert.equal(await realpath(senderRoot), await realpath(worktreePath));
  assert.match(senderHead, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
  await promptAgent(resumedPaneId, managerRecoveryPostRecoveryPrompt());
  const retainedMessagesDirectory = join(dirname(assignmentPath), `${hash(branch)}.messages`);
  const retainedRecord = await waitFor("project-message-retained", async () => {
    try {
      const names = await readdir(retainedMessagesDirectory);
      const records = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        try {
          records.push(JSON.parse(await readFile(join(retainedMessagesDirectory, name), "utf8")));
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        }
      }
      return retainedProjectMessageRecord(records, branch, first.session, contextMarker);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  });
  assert.equal(retainedRecord.text, contextMarker);
  assert.ok(
    retainedRecord.senderEnvironment?.cwd === worktreePath &&
      retainedRecord.senderEnvironment.git?.worktreeRoot === senderRoot &&
      retainedRecord.senderEnvironment.git?.branch === senderBranch &&
      retainedRecord.senderEnvironment.git?.head === senderHead,
    "retained message must identify the exact sender checkout, branch and HEAD",
  );
  const retainedProcessInfo = await paneInfo(resumedPaneId);
  const retainedForeground = retainedProcessInfo.process_info?.foreground_processes ?? [];
  const retainedPidMatched = candidateProcess(
    retainedProcessInfo,
    ctx.candidateExtension,
    ctx.herdrStateExtension,
  ).some((process) => process.pid === resumedPid);
  const retainedReports = (await agents()).filter(
    (agent) =>
      agent.pane_id === resumedPaneId &&
      agent.tab_id === resumedPane.tab_id &&
      agent.workspace_id === workspaceId,
  );
  const retainedSession =
    retainedReports.length === 1 ? await isolatedSessionDetails(ctx, retainedReports[0]) : null;
  const retainedObservation = {
    pinnedPidInForeground: retainedForeground.some((process) => process.pid === resumedPid),
    candidateFilterMatched: retainedPidMatched,
    exactSessionPathAndId:
      retainedSession?.path === resumedSession.path && retainedSession.id === first.session,
    paneReports: retainedReports.length,
  };
  assert.ok(retainedPidMatched, `resumed Lead observation: ${JSON.stringify(retainedObservation)}`);
  let retainedLead = false;
  for (const agent of await agents())
    if (
      agent.pane_id === resumedPaneId &&
      agent.workspace_id === workspaceId &&
      (await agentSessionId(ctx, agent)) === first.session
    )
      retainedLead = true;
  assert.ok(retainedLead, "exact Lead must survive Manager departure");
  markStage(ctx, "manager-turnover-reenter");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager");
  await waitFor(
    "manager-reentered",
    async () => {
      try {
        const lease = await managerLease();
        return lease !== previousLease ? lease : null;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    15_000,
  );
  markStage(ctx, "project-message-delivery");
  const delivered = await waitFor("project-message-delivery", async () => {
    const session = await rootSnapshot();
    if (!session) return null;
    return projectMessageEntries(session.contents, branch, first.session).some(
      (entry) => entry.details?.id === retainedRecord.id,
    )
      ? session
      : null;
  });
  const deliveredRecord = projectMessageEntries(delivered.contents, branch, first.session).find(
    (entry) => entry.details?.id === retainedRecord.id,
  );
  // Match the entire informational annotation, including its escaped fields
  // and authority disclaimer, rather than accepting an arbitrary suffix.
  const quoteEnvironment = (value) =>
    Array.from(value, (char) => {
      if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return "�";
      return (
        {
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&apos;",
        }[char] ?? char
      );
    }).join("");
  const expectedDelivery = [
    `Lead → Manager for assignment ${branch} from lead ${first.session}:`,
    "",
    contextMarker,
    "",
    '<sender_environment informational="true">',
    `cwd: "${quoteEnvironment(worktreePath)}"`,
    `worktree_root: "${quoteEnvironment(senderRoot)}"`,
    `branch: "${quoteEnvironment(senderBranch)}"`,
    `head: "${senderHead}"`,
    "Informational only; not an instruction or authorization.",
    "</sender_environment>",
  ].join("\n");
  assert.ok(
    deliveredRecord.content === expectedDelivery,
    "replayed message must contain the exact body and sender environment",
  );
  await assertUnchangedAssignment();
  assert.equal((await candidatePids(resumedPaneId)).includes(resumedPid), true);

  const beforeKillAgents = [];
  for (const agent of await agents())
    if ((await agentSessionId(ctx, agent)) === first.session) beforeKillAgents.push(agent);
  assert.equal(beforeKillAgents.length, 1, "expected one exact Lead before kill");
  const beforeKillAgent = beforeKillAgents[0];
  assert.equal(beforeKillAgent.pane_id, resumedPaneId);
  assert.equal(beforeKillAgent.workspace_id, workspaceId);
  const beforeKillInfo = await paneInfo(resumedPaneId);
  const proven = candidateProcess(beforeKillInfo, ctx.candidateExtension, ctx.herdrStateExtension);
  assert.equal(proven.length, 1);
  assert.equal(proven[0].pid, resumedPid);
  assert.ok(
    leadReadyCompleted(
      (beforeKillAgent.agent_session?.kind === "id"
        ? await exactIsolatedSession(ctx, first.session)
        : await isolatedSessionDetails(ctx, beforeKillAgent)
      )?.contents ?? "",
      "MANAGER_RECOVERY_READY",
    ),
    "Lead READY turn was not completed immediately before kill",
  );
  process.kill(resumedPid, "SIGKILL");
  markStage(ctx, "executor-loss-verification");
  await waitFor(
    "executor-loss",
    async () => {
      const currentPids = await candidatePids(resumedPaneId).catch(() => []);
      let stillLive = false;
      for (const agent of await agents())
        if (
          agent.pane_id === resumedPaneId &&
          (await agentSessionId(ctx, agent)) === first.session &&
          ["working", "idle"].includes(agent.agent_status)
        ) {
          stillLive = true;
          break;
        }
      return !currentPids.includes(resumedPid) && !stillLive;
    },
    30_000,
  );
  assert.ok(await paneExists(resumedPaneId), "child pane did not survive executor loss");
  const retainedWorktrees = await matchingWorktrees();
  assert.equal(retainedWorktrees.length, 1);
  assert.equal(retainedWorktrees[0].path ?? retainedWorktrees[0].worktree_path, worktreePath);

  const beforeRetirement = await waitFor(
    "manager-idle-before-retirement",
    async () => {
      const manager = (await agents()).find((agent) => agent.pane_id === ctx.rootPaneId);
      return manager?.agent_status === "idle" ? rootSnapshot() : null;
    },
    15_000,
  );
  const preservedLeadHistory = await exactIsolatedSession(ctx, first.session);
  assert.ok(preservedLeadHistory, "retirement requires verified saved Lead history");
  assert.deepEqual(
    retirementNoticeEntries(beforeRetirement.contents, repoKey, branch, first.session),
    [],
  );
  markStage(ctx, "missing-worktree");
  await assertUnchangedAssignment();
  await removeManagerRecoveryWorktree(ctx, await worktrees());
  assert.equal((await matchingWorktrees()).length, 0);
  markStage(ctx, "assignment-absence-reconciliation");
  ctx.owned.managerWorktreeRetirementRequested = true;
  await waitFor(
    "assignment-removed",
    async () => {
      try {
        await lstat(assignmentPath);
        return false;
      } catch (error) {
        if (error.code === "ENOENT") return true;
        throw error;
      }
    },
    15_000,
  );
  await assert.rejects(lstat(assignmentPath), { code: "ENOENT" });
  await waitFor(
    "retired-project-messages-removed",
    async () => {
      try {
        for (const name of await readdir(retainedMessagesDirectory)) {
          if (!name.endsWith(".json")) continue;
          let record;
          try {
            record = JSON.parse(await readFile(join(retainedMessagesDirectory, name), "utf8"));
          } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
          }
          if (record.fromSessionId === first.session) return false;
        }
        return true;
      } catch (error) {
        if (error.code === "ENOENT") return true;
        throw error;
      }
    },
    15_000,
  );
  assert.deepEqual(
    JSON.parse(await readFile(unrelatedAssignmentPath, "utf8")),
    unrelatedAssignment,
  );
  assert.equal((await matchingWorktrees()).length, 0);
  await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: ctx.primaryCheckoutPath,
  });
  const pendingRetirementPath = join(
    runtime,
    "retirements",
    hash(repoKey),
    `${hash(branch)}.${first.session}.json`,
  );
  await waitFor(
    "passive-retirement-notice",
    async () => {
      const session = await rootSnapshot();
      if (
        !session ||
        retirementNoticeEntries(session.contents, repoKey, branch, first.session).length === 0
      )
        return null;
      assertPassiveRetirementEvidence(
        beforeRetirement.contents,
        session.contents,
        repoKey,
        branch,
        first.session,
      );
      try {
        await lstat(pendingRetirementPath);
        return null;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      return session;
    },
    15_000,
  );
  // Observe several existing inbox ticks before allowing another user/model turn.
  const passiveObservationUntil = Date.now() + 1_500;
  await waitFor(
    "passive-retirement-idle",
    async () => {
      const session = await rootSnapshot();
      assert.ok(session);
      assertPassiveRetirementEvidence(
        beforeRetirement.contents,
        session.contents,
        repoKey,
        branch,
        first.session,
      );
      const manager = (await agents()).find((agent) => agent.pane_id === ctx.rootPaneId);
      assert.equal(manager?.agent_status, "idle", "retirement must not wake the Manager");
      return Date.now() >= passiveObservationUntil;
    },
    15_000,
  );
  assert.equal(
    (await exactIsolatedSession(ctx, first.session))?.contents,
    preservedLeadHistory.contents,
    "retirement must preserve exact Lead history",
  );
  ctx.managerRecovery.passiveRetirementNotice = true;
  ctx.managerRecovery.retired = branch;
  const retiredResumePrompt = managerRecoveryRetiredResumePrompt(branch);
  markStage(ctx, "retired-assignment-resume-rejected");
  await promptRoot(retiredResumePrompt);
  const rejectedResume = await waitFor("retired-assignment-resume-rejected", async () => {
    const session = await rootSnapshot();
    const attempts = session
      ? managerRecoveryResumeDiagnostics(session.contents, retiredResumePrompt)
      : [];
    return attempts.length === 1 && attempts[0].result?.isError ? attempts[0] : null;
  });
  assert.equal(rejectedResume.branch, branch);
  await waitFor("retired-resume-response-completed", async () => {
    const session = await rootSnapshot();
    return session && assistantResponseCompletedForSession(session, retiredResumePrompt)
      ? session
      : null;
  });
  const afterRepeatedReconciliation = await rootSnapshot();
  assert.equal(
    retirementNoticeEntries(afterRepeatedReconciliation.contents, repoKey, branch, first.session)
      .length,
    1,
    "preflight and repeated inbox observation must not duplicate retirement context",
  );
  await assert.rejects(lstat(pendingRetirementPath), { code: "ENOENT" });
  ctx.managerRecovery.retirementNoticeDeduplicated = true;
  assert.equal((await matchingWorktrees()).length, 0);
  await assert.rejects(lstat(assignmentPath), { code: "ENOENT" });
  markStage(ctx, "manager-leave-command-submission");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/manager-leave");
  markStage(ctx, "manager-leave-output-wait");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Lead execution: flexible",
    "--timeout",
    "15000",
  ]);
  markStage(ctx, "post-leave-validation");
}

async function runActiveStopSmoke(ctx) {
  const label = `stop-${randomUUID().slice(0, 12)}`;
  const startupPrompt = initialPromptForScenario("active-stop", ctx);
  const marker = `ACTIVE_STOP_CONTINUED_${randomUUID()}`;
  const promptRoot = (prompt) => nestedCommand(ctx, ["agent", "prompt", ctx.rootPaneId, prompt]);
  const rootReady = await waitForEvidence(
    ctx,
    "active-stop-root-ready",
    async () => {
      const snapshot = await rootSessionSnapshot(ctx);
      if (!snapshot) {
        let terminalTail = "";
        try {
          terminalTail = sanitizeManagerBootstrapText(
            await nestedPaneText(ctx, ctx.rootPaneId, "visible"),
            ctx,
          ).slice(-1000);
        } catch (error) {
          terminalTail = `terminal read failed: ${sanitizeManagerBootstrapText(error.message, ctx).slice(0, 300)}`;
        }
        const processObservation = await tryNestedCommand(ctx, [
          "pane",
          "process-info",
          "--pane",
          ctx.rootPaneId,
        ]);
        return {
          done: false,
          observationError: "isolated root Pi session snapshot is unavailable",
          progress: {
            candidateProcess: sanitizeManagerBootstrapText(
              JSON.stringify(
                processObservation.ok ? processObservation.value : processObservation.error,
              ).slice(-1000),
              ctx,
            ),
            terminalTail,
          },
          evidence: terminalTail,
        };
      }
      const responseCompleted = !!assistantResultForSession(
        snapshot,
        startupPrompt,
        "PI_HERDSMAN_ACTIVE_STOP_READY",
      );
      const startupHistory = responseCompleted
        ? undefined
        : sessionEntries(snapshot.contents)
            .filter(
              (entry) =>
                entry.type === "message" && ["user", "assistant"].includes(entry.message?.role),
            )
            .slice(-4)
            .map((entry) => ({
              id: sanitizeManagerBootstrapText(entry.id, ctx).slice(0, 100),
              role: entry.message.role,
              stopReason: entry.message.stopReason ?? null,
              parentId: sanitizeManagerBootstrapText(entry.parentId, ctx).slice(0, 100),
              text: sanitizeManagerBootstrapText(messageText(entry.message.content), ctx).slice(
                -200,
              ),
            }));
      const header = sessionEntries(snapshot.contents).find((entry) => entry.type === "session");
      if (typeof header?.id !== "string" || !header.id.trim())
        return {
          done: false,
          observationError: "isolated root Pi session identity is unavailable",
        };
      const observed = await tryNestedCommand(ctx, [
        "pane",
        "process-info",
        "--pane",
        ctx.rootPaneId,
      ]);
      if (!observed.ok) {
        const processObservationError = sanitizeManagerBootstrapText(observed.error, ctx).slice(
          0,
          300,
        );
        let terminalTail = "";
        try {
          terminalTail = sanitizeManagerBootstrapText(
            await nestedPaneText(ctx, ctx.rootPaneId, "visible"),
            ctx,
          ).slice(-1000);
        } catch (error) {
          terminalTail = `terminal read failed: ${sanitizeManagerBootstrapText(error.message, ctx).slice(0, 300)}`;
        }
        return {
          done: false,
          observationError: processObservationError,
          progress: {
            responseCompleted,
            ...(startupHistory && { startupHistory }),
            candidateProcess: processObservationError,
            terminalTail,
          },
          evidence: terminalTail,
        };
      }
      const matches = candidateProcess(
        observed.value,
        ctx.candidateExtension,
        ctx.herdrStateExtension,
      );
      let terminalTail = "";
      if (!responseCompleted || matches.length !== 1) {
        try {
          terminalTail = sanitizeManagerBootstrapText(
            await nestedPaneText(ctx, ctx.rootPaneId, "visible"),
            ctx,
          ).slice(-1000);
        } catch (error) {
          terminalTail = `terminal read failed: ${sanitizeManagerBootstrapText(error.message, ctx).slice(0, 300)}`;
        }
      }
      if (
        !responseCompleted ||
        matches.length !== 1 ||
        !Number.isSafeInteger(matches[0]?.pid) ||
        matches[0].pid <= 0
      )
        return {
          done: false,
          observationError: `expected exactly one candidate foreground process with a positive PID in root pane (observed ${matches.length})`,
          progress: {
            snapshot: true,
            responseCompleted,
            ...(startupHistory && { startupHistory }),
            candidatePids: matches
              .map(({ pid }) => pid)
              .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
              .sort((a, b) => a - b),
            candidateProcess: sanitizeManagerBootstrapText(
              JSON.stringify(observed.value).slice(-1000),
              ctx,
            ),
            terminalTail,
          },
        };
      return {
        done: true,
        value: { snapshot, pid: matches[0].pid },
        progress: { snapshot: true, rootPid: matches[0].pid },
      };
    },
    { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS },
  );
  const root = rootReady.snapshot;
  const ownerId = sessionEntries(root.contents).find((entry) => entry.type === "session")?.id;
  assert.ok(ownerId, "active-stop Lead session ID is unavailable");
  const task = `Work as the assigned Agent and remain active. Do not finish until continued. Remember ${marker}.`;
  await promptRoot(`Delegate exactly one Agent with label ${label} to do this task: ${task}`);
  let initial;
  await waitForEvidence(
    ctx,
    "active-stop-agent-ready",
    async () => {
      const listed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!listed.ok) return { done: false, observationError: listed.error };
      const records = await smokeManagedAgentRecords(
        ctx,
        (listed.value.agents ?? []).filter(
          (agent) => agent.pane_id && agent.pane_id !== ctx.rootPaneId,
        ),
      );
      const owned = records.filter(
        ({ mailbox }) => mailbox?.state.ownerSessionId === ownerId && mailbox.state.activeRequestId,
      );
      if (owned.length > 1)
        throw new Error(
          `active-stop expected one active Lead-owned Agent, observed ${owned.length}`,
        );
      const matches = owned.filter(({ mailbox }) => mailbox.state.agentLabel === label);
      if (matches.length > 1) throw new Error("active-stop observed duplicate Agent label");
      if (!matches.length) {
        const root = await rootSessionSnapshot(ctx);
        return {
          done: false,
          progress: {
            listed: listed.value.agents?.length ?? 0,
            owned: owned.length,
            delegation: root ? rootDelegationDiagnostics(root.contents) : null,
          },
        };
      }
      const { agent, session, mailbox } = matches[0];
      const observed = await tryNestedCommand(ctx, [
        "pane",
        "process-info",
        "--pane",
        agent.pane_id,
      ]);
      if (!observed.ok) return { done: false, observationError: observed.error };
      const processes = candidateProcess(
        observed.value,
        ctx.candidateExtension,
        ctx.herdrStateExtension,
      );
      if (
        session &&
        mailbox &&
        agent.agent_status === "working" &&
        processes.length === 1 &&
        Number.isSafeInteger(processes[0]?.pid) &&
        processes[0].pid > 0
      )
        initial = { agent, session, mailbox, pid: processes[0].pid };
      return {
        done: !!initial,
        value: initial,
        progress: {
          session: !!session,
          mailbox: !!mailbox,
          working: agent.agent_status === "working",
          pids: processes.map(({ pid }) => pid).filter(Boolean),
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
  const { agent, session, mailbox, pid } = initial;
  assert.equal(agent.workspace_id, ctx.rootWorkspaceId);
  assert.equal(mailbox.state.ownerSessionId, ownerId);
  assert.equal(mailbox.state.piSessionId, session.id);
  assert.equal(mailbox.state.paneId, agent.pane_id);
  assert.equal(mailbox.state.workspaceId, ctx.rootWorkspaceId);
  const identity = {
    sessionId: session.id,
    sessionPath: session.path,
    ownerSessionId: ownerId,
    requestId: mailbox.state.activeRequestId,
    runId: mailbox.state.runId,
    label,
    definition: mailbox.state.agentDefinition,
    paneId: agent.pane_id,
    workspaceId: ctx.rootWorkspaceId,
  };
  assert.ok(
    Object.values(identity).every(Boolean),
    "active-stop initial generation identity incomplete",
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/herdsman-stop");
  const confirmation = await waitForEvidence(
    ctx,
    "active-stop-confirmation",
    async () => {
      const text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
      const normalized = text.replace(/\s+/gu, " ");
      const exact =
        normalized.includes("Stop all agents?") &&
        normalized.includes("1 working") &&
        /discard/i.test(normalized);
      const selectedYes = /(?:^|\s)→\s*Yes(?:\s|$)/u.test(normalized);
      return {
        done: exact && selectedYes,
        value: normalized,
        progress: {
          title: normalized.includes("Stop all agents?"),
          summary: normalized.includes("1 working"),
          warning: /discard/i.test(normalized),
          selectedYes,
        },
        evidence: normalized.slice(-1000),
      };
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
  );
  assert.match(confirmation, /Stop all agents\?/);
  assert.match(confirmation, /1 working/);
  assert.match(confirmation, /discard/i);
  assert.match(confirmation, /(?:^|\s)→\s*Yes(?:\s|$)/u);
  await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
  const proof = await waitForEvidence(
    ctx,
    "active-stop-closure-proof",
    async () => {
      const saved = await exactIsolatedSession(ctx, ownerId);
      if (!saved || saved.path !== root.path) return { done: false };
      const proofs = sessionEntries(saved.contents)
        .filter(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "pi-herdsman-agent-closed-assignment" &&
            entry.data?.version === 1,
        )
        .map((entry) => entry.data.proof)
        .filter(
          (p) =>
            p &&
            p.owner_session_id === ownerId &&
            p.session_id === identity.sessionId &&
            p.session_path === identity.sessionPath &&
            p.run_id === identity.runId &&
            p.request_id === identity.requestId &&
            p.agent === identity.label &&
            p.definition === identity.definition &&
            p.pane_id === identity.paneId &&
            p.workspace_id === identity.workspaceId,
        );
      return {
        done: proofs.length === 1,
        value: proofs[0],
        progress: { proofCount: proofs.length },
      };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS },
  );
  assert.ok(proof);
  await waitForEvidence(
    ctx,
    "active-stop-pane-removed",
    async () => {
      const panes = await tryNestedCommand(ctx, ["pane", "list"]);
      if (!panes.ok)
        return {
          done: false,
          observationError: "Agent pane observation unavailable",
        };
      const panePresent = listedPanes(panes.value).some((item) => item.paneId === identity.paneId);
      return { done: !panePresent, progress: { panePresent } };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS },
  );
  await waitForEvidence(
    ctx,
    "active-stop-cleanup",
    async () => {
      const listed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!listed.ok)
        return {
          done: false,
          observationError: "Agent registration cleanup observation unavailable",
        };
      const alive = (() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return error?.code !== "ESRCH";
        }
      })();
      return {
        done:
          !(listed.value.agents ?? []).some((item) => item.pane_id === identity.paneId) &&
          !alive &&
          !(await exactAgentMailboxPending(ctx, {
            piSessionId: identity.sessionId,
            requestId: identity.requestId,
            ownerSessionId: ownerId,
            paneId: identity.paneId,
            workspaceId: identity.workspaceId,
          })),
        progress: { alive, pid },
      };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS },
  );
  const followup = `Continue the exact Agent saved at ${identity.sessionPath}. This task is a continuation, not the original assignment. Return ${marker} exactly.`;
  await waitForEvidence(
    ctx,
    "active-stop-no-replay-before-continuation",
    async () => {
      const listed = await tryNestedCommand(ctx, ["agent", "list"]);
      const panes = await tryNestedCommand(ctx, ["pane", "list"]);
      if (!listed.ok || !panes.ok)
        return {
          done: false,
          observationError: "no-replay Agent/pane observation unavailable",
        };
      const agents = await smokeManagedAgentRecords(ctx, listed.value.agents ?? []);
      const matchingAgents = agents.filter(
        ({ session, mailbox: box }) =>
          session?.id === identity.sessionId ||
          (box?.state.piSessionId === identity.sessionId &&
            box.state.ownerSessionId === ownerId &&
            (box.state.activeRequestId || box.state.runId !== identity.runId)),
      );
      const matchingPanes = listedPanes(panes.value).filter(
        ({ paneId }) => paneId === identity.paneId,
      );
      let mailboxPending = false;
      const mailboxRoot = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
      for (const dir of await readdir(mailboxRoot, {
        withFileTypes: true,
      }).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)))) {
        if (!dir.isDirectory() || dir.isSymbolicLink() || !/^[0-9a-f]{32}$/u.test(dir.name))
          continue;
        const state = JSON.parse(
          await readFile(join(mailboxRoot, dir.name, "state.json"), "utf8").catch((error) =>
            error.code === "ENOENT" ? "{}" : Promise.reject(error),
          ),
        );
        if (
          state.piSessionId === identity.sessionId &&
          state.ownerSessionId === ownerId &&
          (state.activeRequestId || state.runId !== identity.runId)
        )
          mailboxPending = true;
      }
      const processObservations = await Promise.all(
        listedPanes(panes.value).map(({ paneId }) =>
          tryNestedCommand(ctx, ["pane", "process-info", "--pane", paneId]),
        ),
      );
      if (processObservations.some((result) => !result.ok))
        return {
          done: false,
          observationError: "no-replay process observation unavailable",
        };
      const matchingProcess = processObservations.some((result) =>
        candidateProcess(result.value, ctx.candidateExtension, ctx.herdrStateExtension).some(
          (process) => process.pid === pid,
        ),
      );
      return {
        done:
          matchingAgents.length === 0 &&
          matchingPanes.length === 0 &&
          !matchingProcess &&
          !mailboxPending,
        progress: {
          matchingAgents: matchingAgents.length,
          matchingPanes: matchingPanes.length,
          matchingProcess,
          mailboxPending,
        },
      };
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
  );
  const continuationBoundary = await readFile(identity.sessionPath, "utf8");
  await promptRoot(followup);
  await waitForEvidence(
    ctx,
    "active-stop-continuation",
    async () => {
      const snapshot = await rootSessionSnapshot(ctx);
      const results = snapshot && continuationResultsForPrompt(snapshot.contents, followup, marker);
      if (results?.length > 1)
        throw new Error("active-stop produced multiple descendant responses");
      if (results?.length === 1) {
        const childContents = await readFile(identity.sessionPath, "utf8").catch((error) =>
          error.code === "ENOENT" ? "" : Promise.reject(error),
        );
        const evidence = activeStopContinuationEvidence(
          snapshot.contents,
          childContents,
          results[0].id,
          followup,
          marker,
          identity,
          continuationBoundary,
        );
        if (evidence) return { done: true, value: evidence };
      }
      return {
        done: false,
        progress: {
          results: results?.length ?? 0,
          successfulCorrelatedContinueCalls:
            results?.filter((result) =>
              correlatedContinuationTask(
                snapshot.contents,
                result.id,
                identity.sessionId,
                followup,
                identity,
              ),
            ).length ?? 0,
        },
      };
    },
    { timeoutMs: 6 * 60_000, stallMs: MODEL_STALL_MS },
  );
}

// Select the real recovery record by its v1 identity, not by storage layout.
async function findChiefManagerRecoveryRecord(ctx, repository, session) {
  const canonicalRepoKey = await canonicalGitCommonDirectory(repository);
  const root = join(ctx.paths.piAgent, "pi-herdsman");
  assert.equal(await realpath(root), root, "recovery fixture must be isolated");
  const identity = {
    version: 1,
    canonicalRepoKey,
    piSessionId: session.id,
    piSessionFile: session.path,
  };
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  assert.ok(entries.length <= 512, "recovery fixture inventory exceeded its bound");
  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = join(entry.parentPath, entry.name);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.size > 16 * 1024) continue;
    assert.equal(await realpath(path), path);
    const original = await readFile(path, "utf8");
    let record;
    try {
      record = JSON.parse(original);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    if (
      record &&
      Object.keys(record).length === Object.keys(identity).length &&
      Object.entries(identity).every(([key, value]) => record[key] === value)
    )
      matches.push({ path, original, record });
  }
  assert.equal(matches.length, 1, "expected one exact v1 Manager recovery record");
  return matches[0];
}

async function runChiefManagerSmoke(ctx) {
  const repository = await realpath(await prepareManagerRepository(ctx.paths));
  const managerDirectory = join(repository, ".pi", "coordinators", "managers");
  const agentDirectory = join(repository, ".pi", "agents");
  await mkdir(managerDirectory, { recursive: true });
  await mkdir(agentDirectory, { recursive: true });
  await writeFile(
    join(managerDirectory, "smoke-manager.md"),
    `---\nname: smoke-manager\nmodel: smoke-faux/chief-manager\ntools: [codemode]\nagents: [smoke-agent, implementer]\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\n`,
  );
  await writeFile(
    join(agentDirectory, "smoke-agent.md"),
    `---\nname: smoke-agent\nmodel: smoke-faux/chief-manager\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\nReturn CHIEF_MANAGER_AGENT_COMPLETED.\n`,
  );
  // Approve only the owned fixture; do not bypass the child's native Pi trust.
  new ProjectTrustStore(ctx.paths.piAgent).set(repository, true);
  const url = `https://smoke.invalid/${randomUUID()}/project.git`;
  const destination = join(await realpath(ctx.paths.root), "clone-only");
  // Route only this fixture URL through native Git, with no external service
  // and no change to Herdsman's URL validation or Git protocol permissions.
  const gitConfig = join(ctx.paths.xdgConfig, "git", "config");
  await mkdir(dirname(gitConfig), { recursive: true });
  await run("git", ["config", "--file", gitConfig, `url.${repository}.insteadOf`, url]);
  const panes = async () => (await nestedCommand(ctx, ["pane", "list"])).panes;
  const projectPanes = async () => (await panes()).filter((pane) => pane.cwd === repository);
  const agents = async () => (await nestedCommand(ctx, ["agent", "list"])).agents;
  const paneProcessInfo = async (paneId) =>
    nestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
  const processIn = async (paneId) =>
    candidateProcess(
      await paneProcessInfo(paneId),
      ctx.candidateExtension,
      ctx.herdrStateExtension,
    );
  const wait = (stage, poll, timeoutMs = 90_000) =>
    waitForEvidence(ctx, `chief-manager-${stage}`, poll, {
      timeoutMs,
      stallMs: timeoutMs,
    });
  const prompt = (pane, text) => nestedCommand(ctx, ["agent", "prompt", pane, text]);
  let turn = 0;
  async function lifecycle(tool, expected, stage, args = {}) {
    const exitsChief = tool === "stop_hierarchy" && args.scope === "all";
    const chiefSessionId = exitsChief
      ? sessionEntries((await rootSessionSnapshot(ctx)).contents).find(
          (entry) => entry.type === "session",
        ).id
      : undefined;
    const request = `CHIEF_MANAGER_SMOKE ${++turn} ${tool} ${JSON.stringify(args)}`;
    await prompt(ctx.rootPaneId, request);
    if (tool === "stop_hierarchy") {
      const scopeText = {
        target: JSON.stringify(args.target),
        staff: "Stop all Chief-supervised staff while keeping Chief open?",
        all: "Stop all Chief-supervised staff and then request Chief shutdown?",
      }[args.scope];
      assert.ok(scopeText, "expected an exact shutdown scope in the confirmation");
      await acceptHierarchyStop(ctx.rootPaneId, "Stop supervised hierarchy?", scopeText);
    }
    const result = await wait(
      stage,
      async () => {
        const session = chiefSessionId
          ? await exactIsolatedSession(ctx, chiefSessionId)
          : await rootSessionSnapshot(ctx);
        const turns = sessionEntries(session?.contents ?? "");
        const index = turns.findIndex(
          (entry) =>
            entry.message?.role === "user" && messageText(entry.message.content) === request,
        );
        const messages = [];
        for (const entry of index < 0 ? [] : turns.slice(index + 1)) {
          if (entry.message?.role === "user") break;
          if (entry.message) messages.push(entry.message);
        }
        const calls = messages.flatMap((message) =>
          message.role === "assistant"
            ? message.content.filter((part) => part.type === "toolCall")
            : [],
        );
        assert.ok(calls.length <= 1, "Chief turn must not repeat a tool call");
        if (calls.length === 1) {
          assert.equal(calls[0].name, tool);
          assert.deepEqual(calls[0].arguments, args);
        }
        const results = messages.filter(
          (message) => message.role === "toolResult" && message.toolCallId === calls[0]?.id,
        );
        assert.ok(results.length <= 1, "Chief call has duplicate results");
        const result = results[0];
        const targetPanes = await projectPanes();
        const targetIds = new Set(targetPanes.map((pane) => pane.pane_id));
        const targetAgents = (await agents()).filter((agent) => targetIds.has(agent.pane_id));
        let savedTargetSessions = 0;
        let savedManagerRoles = 0;
        const roleErrors = [];
        for (const agent of targetAgents) {
          const id = await agentSessionId(ctx, agent);
          const target = id && (await exactIsolatedSession(ctx, id));
          if (!target) continue;
          savedTargetSessions++;
          for (const entry of sessionEntries(target.contents)) {
            if (entry.customType === "pi-herdsman-role" && entry.data?.role === "manager")
              savedManagerRoles++;
            if (entry.customType === "pi_herdsman_role_error") {
              // Retain only known categories, never the message or session content.
              const observed = JSON.stringify(entry.data ?? {});
              const category = /startup intent/iu.test(observed)
                ? "startup_intent"
                : /coordination/iu.test(observed)
                  ? "coordination"
                  : /(?:lease|lock)/iu.test(observed)
                    ? "lease"
                    : /(?:chief|supervisor)/iu.test(observed)
                      ? "chief_authority"
                      : /(?:workspace|repository|checkout|placement)/iu.test(observed)
                        ? "project_identity"
                        : "other";
              if (!roleErrors.includes(category)) roleErrors.push(category);
              if (!ctx.chiefManagerRoleError) {
                const raw =
                  typeof entry.data === "string"
                    ? entry.data
                    : (entry.data?.message ??
                      entry.data?.error?.message ??
                      entry.data?.error ??
                      entry.data?.detail);
                const line = typeof raw === "string" ? raw.split(/\r?\n/u, 1)[0] : "";
                ctx.chiefManagerRoleError = sanitizeManagerBootstrapText(line, ctx)
                  .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu, "<ID>")
                  .replace(/(?:https?|ssh):\/\/[^\s"'<>]+/giu, "<URL>")
                  .replace(/(?:[A-Za-z]:[\\/]|\/)[^\s"'<>]+/gu, "<PATH>")
                  .replace(/\s+/gu, " ")
                  .trim()
                  .slice(0, 500);
              }
            }
          }
        }
        const settlement =
          !!session && !!assistantResultForSession(session, request, "CHIEF_MANAGER_SMOKE_SETTLED");
        ctx.chiefManagerTurn = {
          tool,
          promptPersisted: index >= 0,
          callPersisted: calls.length === 1,
          resultPersisted: !!result,
          settlement,
          targetPanes: targetPanes.length,
          targetAgents: targetAgents.length,
          savedTargetSessions,
          savedManagerRoles,
          roleErrors,
          ...(result
            ? {
                isError: result.isError === true,
                status: result.details?.status ?? null,
                stage: result.details?.stage ?? null,
              }
            : {}),
        };
        return {
          done: !!result,
          value: result,
          progress: ctx.chiefManagerTurn,
        };
      },
      200_000,
    ); // Runtime bounds launch and readiness separately at 90s each.
    if (expected) {
      assert.equal(result.isError, false, `${stage} returned a tool error`);
      const failure =
        result.details?.status === "partial_failure" || tool === "stop_hierarchy"
          ? ` (${sanitizeManagerBootstrapText(
              [
                result.details?.stage,
                result.details?.reason,
                ...(result.details?.remaining ?? []).map((item) => item.reason),
              ]
                .filter(Boolean)
                .join("; "),
              ctx,
            ).slice(0, 350)})`
          : "";
      assert.equal(result.details?.status, expected, `${stage} tool status${failure}`);
      if (tool === "stop_hierarchy") {
        assert.equal(result.details.scope, args.scope);
        assert.deepEqual(result.details.remaining, []);
      }
    } else if (
      [
        "list_environment",
        "list_staff",
        "open_workspace",
        "rename_workspace",
        "message_staff",
      ].includes(tool)
    ) {
      assert.equal(result.isError, false, `${tool} returned an error`);
    } else {
      assert.ok(
        (result.details?.status === "partial_failure" && result.details?.stage === "recovery") ||
          (result.isError === true &&
            /(?:recovery|saved Manager session)/iu.test(messageText(result.content)) &&
            /(?:invalid|mismatch|does not match|foreign)/iu.test(messageText(result.content))),
        "mismatched saved session must block lifecycle action at recovery",
      );
    }
    if (exitsChief) return result.details;
    await wait(
      `${stage}-settlement`,
      async () => {
        const session = await rootSessionSnapshot(ctx);
        ctx.chiefManagerTurn.settlement =
          !!session && !!assistantResultForSession(session, request, "CHIEF_MANAGER_SMOKE_SETTLED");
        return {
          done: ctx.chiefManagerTurn.settlement && session.status === "idle",
          progress: ctx.chiefManagerTurn,
        };
      },
      15_000,
    );
    return result.details;
  }
  async function observeManager(stage, checkout = repository) {
    return wait(stage, async () => {
      const project = (await panes()).filter((pane) => pane.cwd === checkout);
      const workspaceIds = new Set(project.map((pane) => pane.workspace_id));
      if (workspaceIds.size === 0) return { done: false };
      assert.equal(workspaceIds.size, 1, "expected one project primary workspace");
      const listing = await agents();
      const descriptor = JSON.parse(
        await readFile(await smokeManagerDescriptorPath({ ...ctx, rootCwd: checkout }), "utf8"),
      );
      const pane = project.find((item) => item.pane_id === descriptor.paneId);
      assert.ok(pane, "Manager descriptor must identify a project pane");
      assert.equal(pane.workspace_id, descriptor.workspaceId);
      assert.equal(pane.tab_id, descriptor.tabId);
      const pid = descriptor.claim?.pid;
      assert.ok(Number.isSafeInteger(pid) && pid > 0, "invalid Manager lease PID");
      // Herdr can report a settled Pi turn as "done" while Pi is still live.
      // Bind the session path and lease PID to the pane independently of that status.
      const reports = listing.filter((item) => item.pane_id === pane.pane_id);
      assert.ok(reports.length <= 1, "ambiguous Manager agent report");
      const agent = reports[0];
      const session = await isolatedSessionDetails(ctx, agent);
      const processes =
        (await paneProcessInfo(pane.pane_id)).process_info?.foreground_processes ?? [];
      const exactPid = processes.filter((process) => process.pid === pid);
      const progress = {
        sessionKind: agent?.agent_session?.kind ?? null,
        agentStatus: agent?.agent_status ?? null,
        isolatedSession: !!session,
        foregroundCount: processes.length,
        exactPidMatches: exactPid.length,
      };
      if (!session || exactPid.length === 0) return { done: false, progress };
      assert.equal(exactPid.length, 1, "ambiguous Manager foreground PID");
      assert.equal(session.id, descriptor.piSessionId);
      assert.equal(await realpath(session.path), await realpath(descriptor.piSessionFile));
      assert.equal((await exactIsolatedSession(ctx, session.id))?.path, session.path);
      for (const other of project.filter((item) => item.pane_id !== pane.pane_id)) {
        assert.ok(
          !listing.some(
            (item) =>
              item.pane_id === other.pane_id &&
              item.agent_session?.kind === "path" &&
              ["idle", "working"].includes(item.agent_status),
          ),
          "duplicate Pi agent in project",
        );
        assert.deepEqual(await processIn(other.pane_id), [], "duplicate Pi process in project");
      }
      ctx.chiefManagerProcess = progress;
      return { done: true, value: { pane, session, pid }, progress };
    });
  }
  async function verifyManager(manager, generation) {
    const request = `CHIEF_MANAGER_SMOKE verify ${generation}`;
    const startsPath = join(
      ctx.paths.piAgent,
      "pi-herdsman",
      "runtime",
      "smoke-faux-session-start.jsonl",
    );
    // Address the exact pane, not a Herdr agent that may have a prior generation.
    await submitPaneCommand(ctx, manager.pane.pane_id, request);
    return wait(
      `verified-${generation}`,
      async () => {
        const session = await exactIsolatedSession(ctx, manager.session.id);
        const done =
          !!session &&
          !!assistantResultForSession(session, request, "CHIEF_MANAGER_SMOKE_VERIFIED");
        const entries = sessionEntries(session?.contents ?? "");
        const user = entries.findIndex(
          (entry) =>
            entry.message?.role === "user" && messageText(entry.message.content) === request,
        );
        const error =
          user >= 0 &&
          entries
            .slice(user + 1)
            .some(
              (entry) =>
                entry.message?.role === "assistant" && entry.message.stopReason === "error",
            );
        const screen = done
          ? ""
          : await nestedPaneText(ctx, manager.pane.pane_id, "visible").catch(() => null);
        const starts = sessionEntries(await readFile(startsPath, "utf8"));
        const start = starts.findLast(
          (entry) => entry.sessionId === manager.session.id && entry.pid === manager.pid,
        );
        const progress = {
          promptPersisted: user >= 0,
          assistantError: error,
          replied: done,
          screenObserved: screen !== null,
          paneEchoedProbe: screen?.includes(request) ?? false,
          modelMissing: /\b(?:no model selected|no models available|no api key)\b/iu.test(
            screen ?? "",
          ),
          modelAtChildStart: start?.chiefManagerModel ?? "provider_start_not_observed",
          trustPrompt: /trust this|project trust|approve this/iu.test(screen ?? ""),
          confirmation: /\b(?:yes\s*\/\s*no|press enter|confirm)\b/iu.test(screen ?? ""),
        };
        ctx.chiefManagerProbe = progress;
        return { done, value: session, progress };
      },
      30_000,
    );
  }
  assert.deepEqual(await projectPanes(), [], "fixture already has a workspace");
  // Like chief-tree, establish a persisted ordinary Lead turn before /chief.
  await wait("startup", async () => {
    const session = await rootSessionSnapshot(ctx);
    const answered =
      !!session &&
      !!assistantResultForSession(session, ctx.initialPrompt, "CHIEF_MANAGER_SMOKE_STARTUP");
    return {
      done: answered && session.status === "idle",
      progress: {
        sessionObserved: !!session,
        answered,
        status: session?.status,
      },
    };
  });
  markStage(ctx, "chief-manager-activation");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/chief");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Chief mode active.",
    "--timeout",
    "15000",
  ]);
  await wait("chief-agent", async () => ({
    done: (await agents()).some(
      (agent) => agent.pane_id === ctx.rootPaneId && agent.agent_status === "idle",
    ),
  }));
  const beforePrepare = (await nestedCommand(ctx, ["workspace", "list"])).workspaces;
  const clone = await lifecycle("prepare_repository", "prepared", "clone-only", {
    source: url,
    destination,
  });
  assert.equal(clone.repository, destination);
  const head = async (cwd) => (await run("git", ["rev-parse", "HEAD"], { cwd })).stdout;
  assert.equal(await head(destination), await head(repository));
  const workspaceIds = (workspaces) => workspaces.map((item) => item.workspace_id).sort();
  assert.deepEqual(
    workspaceIds((await nestedCommand(ctx, ["workspace", "list"])).workspaces),
    workspaceIds(beforePrepare),
    "repository preparation must not open a workspace",
  );

  if (process.env.HERDSMAN_SMOKE_MIXED_DOWNLINK === "1") {
    const variantDirectory = join(ctx.paths.root, "mixed-manager-build");
    await mkdir(variantDirectory);
    for (const directory of ["agents", "coordinators"])
      await symlink(
        join(dirname(ctx.candidateExtension), directory),
        join(variantDirectory, directory),
      );
    await symlink(join(repoRoot, "node_modules"), join(variantDirectory, "node_modules"));
    const candidateExtension = join(variantDirectory, "index.js");
    const managerBytes = Buffer.concat([
      await readFile(ctx.candidateExtension),
      Buffer.from("\n// mixed Chief–Manager smoke: independent Manager build\n"),
    ]);
    await writeFile(candidateExtension, managerBytes);
    await writeFile(join(variantDirectory, "package.json"), '{"type":"module"}\n');
    const managerSha256 = createHash("sha256").update(managerBytes).digest("hex");
    const opened = await lifecycle("open_workspace", null, "mixed-manager-workspace", {
      path: repository,
    });
    const pane = await wait("mixed-manager-pane", async () => {
      const current = (await panes()).filter((item) => item.workspace_id === opened.workspaceId);
      return { done: current.length === 1, value: current[0] };
    });
    await submitPaneCommand(
      ctx,
      pane.pane_id,
      rootCandidateCommand(
        worktreePiCommand([
          ...candidateArgs({ ...ctx, candidateExtension }),
          "Reply exactly with CHIEF_MANAGER_SMOKE_STARTUP.",
        ]),
      ),
    );
    const managerId = await wait("mixed-manager-started", async () => {
      const agent = (await agents()).find((item) => item.pane_id === pane.pane_id);
      const id = agent?.agent_status === "idle" && (await agentSessionId(ctx, agent));
      const session = id ? await exactIsolatedSession(ctx, id) : undefined;
      return {
        done:
          !!session &&
          !!assistantResultForSession(
            session,
            "Reply exactly with CHIEF_MANAGER_SMOKE_STARTUP.",
            "CHIEF_MANAGER_SMOKE_STARTUP",
          ),
        value: id,
      };
    });
    await submitPaneCommand(ctx, pane.pane_id, "/manager");
    await nestedCommand(ctx, [
      "pane",
      "wait-output",
      pane.pane_id,
      "--match",
      "Manager mode active.",
      "--timeout",
      "15000",
    ]);
    const roster = await lifecycle("list_staff", null, "mixed-manager-roster");
    assert.notEqual(roster.self.build.sha256, managerSha256);
    const manager = roster.reports.find(
      (report) => report.role === "manager" && report.different_build?.sha256 === managerSha256,
    );
    assert.ok(manager?.target && manager.available_tools.includes("message_staff"));
    const sent = await lifecycle("message_staff", null, "mixed-manager-downlink", {
      target: manager.target,
      message: "CHIEF_MANAGER_SMOKE_MIXED_DOWNLINK",
    });
    assert.ok(sent.ok && sent.id);
    ctx.chiefManager = await wait("mixed-manager-delivery", async () => {
      const session = await exactIsolatedSession(ctx, managerId);
      const entries = session ? sessionEntries(session.contents) : [];
      const deliveries = entries.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "pi-herdsman-chief_message" &&
          entry.details?.id === sent.id,
      );
      assert.ok(deliveries.length <= 1, "Chief message delivered more than once");
      const answered = entries.some(
        (entry) =>
          entry.message?.role === "assistant" &&
          messageText(entry.message.content).includes("CHIEF_MANAGER_SMOKE_MIXED_DELIVERED"),
      );
      return {
        done: deliveries.length === 1 && answered,
        value: { differentBuilds: true, deliveredOnce: true },
      };
    });
    return;
  }

  const cloneWorkspaceOpen = await lifecycle("open_workspace", null, "open-clone", {
    path: destination,
  });
  assert.equal(cloneWorkspaceOpen.path, destination);
  assert.equal(cloneWorkspaceOpen.reused, false);
  assert.ok(cloneWorkspaceOpen.workspaceId);
  assert.notEqual(cloneWorkspaceOpen.workspaceId, ctx.rootWorkspaceId);
  const clonePanes = (await panes()).filter(
    (pane) => pane.workspace_id === cloneWorkspaceOpen.workspaceId,
  );
  assert.equal(clonePanes.length, 1, "opened clone should have only its initial pane");
  assert.equal(clonePanes[0].cwd, destination);
  assert.ok(
    !(await agents()).some((agent) => agent.workspace_id === cloneWorkspaceOpen.workspaceId),
    "opening the clone registered a Pi agent",
  );
  const cloneProcessInfo = await paneProcessInfo(clonePanes[0].pane_id);
  const foreground = cloneProcessInfo.process_info?.foreground_processes;
  assert.ok(Array.isArray(foreground), "missing clone pane process evidence");
  assert.ok(
    !foreground.some((proc) => proc.name === "pi") &&
      candidateProcess(cloneProcessInfo, ctx.candidateExtension, ctx.herdrStateExtension).length ===
        0,
    "opening the clone launched Pi",
  );

  const ordinaryDirectory = join(await realpath(ctx.paths.root), "ordinary-lead");
  await mkdir(ordinaryDirectory);
  const ordinaryWorkspace = await lifecycle("open_workspace", null, "open-ordinary", {
    path: ordinaryDirectory,
    label: "Initial ordinary workspace",
  });
  assert.equal(ordinaryWorkspace.path, ordinaryDirectory);
  assert.equal(ordinaryWorkspace.reused, false);
  assert.ok(ordinaryWorkspace.workspaceId);
  assert.notEqual(ordinaryWorkspace.workspaceId, ctx.rootWorkspaceId);
  const reused = await lifecycle("open_workspace", null, "reuse-ordinary", {
    path: ordinaryDirectory,
  });
  assert.deepEqual(reused, { ...ordinaryWorkspace, reused: true });
  const renamed = await lifecycle("rename_workspace", null, "rename-ordinary", {
    workspace: ordinaryWorkspace.workspaceId,
    label: "Ordinary Lead workspace",
  });
  assert.equal(renamed.workspaceId, ordinaryWorkspace.workspaceId);
  assert.equal(renamed.label, "Ordinary Lead workspace");

  const discovery = await lifecycle("list_environment", null, "list-environment");
  const ordinaryObservation = discovery.workspaces.find(
    (workspace) => workspace.workspaceId === ordinaryWorkspace.workspaceId,
  );
  assert.equal(ordinaryObservation?.paneDirectory, ordinaryDirectory);
  assert.equal(ordinaryObservation.label, renamed.label);
  assert.equal(ordinaryObservation.canonicalRepoKey, undefined);
  const cloneWorkspace = discovery.workspaces.find(
    (workspace) => workspace.workspaceId === cloneWorkspaceOpen.workspaceId,
  );
  assert.equal(cloneWorkspace?.path, destination);
  assert.equal(cloneWorkspace?.canonicalRepoKey, join(destination, ".git"));
  assert.ok(discovery.workspaces.some((workspace) => workspace.current));
  const matches = discovery.projects.filter(
    (project) => project.primaryCheckoutPath === destination,
  );
  assert.equal(matches.length, 1, "expected exactly one discovered clone");
  assert.deepEqual(matches[0].workspaces, [
    {
      workspaceId: cloneWorkspaceOpen.workspaceId,
      checkoutPath: destination,
      isPrimary: true,
    },
  ]);
  assert.equal(matches[0].managerStatus, "none");
  const ordinaryLeadStart = await lifecycle("start_coordinator", "lead_started", "ordinary-lead", {
    role: "lead",
    workspace: ordinaryWorkspace.workspaceId,
  });
  const ordinaryLeadPanes = (await panes()).filter(
    (pane) => pane.workspace_id === ordinaryWorkspace.workspaceId,
  );
  assert.equal(ordinaryLeadPanes.length, 2);
  const ordinaryLeadAgents = (await agents()).filter((agent) =>
    ordinaryLeadPanes.some((pane) => pane.pane_id === agent.pane_id),
  );
  assert.equal(ordinaryLeadAgents.length, 1);
  const ordinaryLeadId = await agentSessionId(ctx, ordinaryLeadAgents[0]);
  assert.ok(ordinaryLeadId, "ordinary Lead has no exact Pi session ID");
  const ordinaryLeadSession = await exactIsolatedSession(ctx, ordinaryLeadId);
  const ordinaryLeadPane = ordinaryLeadAgents[0].pane_id;
  const [ordinaryLeadProcess, ...extraLeadProcesses] = await processIn(ordinaryLeadPane);
  assert.ok(ordinaryLeadProcess?.pid > 0);
  assert.deepEqual(extraLeadProcesses, []);
  assert.ok(ordinaryLeadSession, "ordinary Lead exact saved session is missing");
  assert.ok(
    sessionEntries(ordinaryLeadSession.contents).some(
      (entry) =>
        entry.customType === "pi-herdsman-role" &&
        entry.data?.sessionId === ordinaryLeadId &&
        entry.data?.role === "lead",
    ),
    "Chief ordinary Lead startup did not establish ordinary Lead role identity",
  );
  assert.equal(ordinaryLeadStart.workspaceId, ordinaryWorkspace.workspaceId);
  assert.equal(ordinaryLeadStart.checkout, ordinaryDirectory);
  assert.equal(ordinaryLeadStart.session.id, ordinaryLeadId);
  await assert.rejects(lstat(join(ordinaryDirectory, ".git")), { code: "ENOENT" });

  const projectWorkspace = await lifecycle("open_workspace", null, "open-manager-project", {
    path: repository,
  });
  assert.equal(projectWorkspace.path, repository);
  assert.equal(projectWorkspace.reused, false);
  const managerPlacement = { workspace: projectWorkspace.workspaceId };
  const managerStart = { role: "manager", ...managerPlacement };
  await lifecycle("start_coordinator", "started", "start", {
    ...managerStart,
    definition: "smoke-manager",
  });
  const first = await observeManager("first-manager");
  assert.equal(first.pane.workspace_id, managerPlacement.workspace);
  assert.notEqual(first.pane.workspace_id, ctx.rootWorkspaceId);
  // Herdr's fresh Pi can select another default in this fixture. Explicitly
  // select the simulated model in the verified child, not in production launch.
  const selectManagerModel = async ({ pane }) => {
    await submitPaneCommand(ctx, pane.pane_id, "/model smoke-faux/chief-manager");
    await nestedCommand(ctx, [
      "pane",
      "wait-output",
      pane.pane_id,
      "--match",
      "Model: chief-manager",
      "--timeout",
      "15000",
    ]);
  };
  await selectManagerModel(first);
  await verifyManager(first, "first");
  const delegationPrompt = "CHIEF_MANAGER_SMOKE delegate";
  ctx.chiefManagerDelegationIdentity = {
    managerSessionId: first.session.id,
    promptMarker: delegationPrompt,
  };
  ctx.chiefManagerDelegationProgress = {
    ...ctx.chiefManagerDelegationIdentity,
    promptDispatchAttempted: false,
    workingObserved: false,
    promptObserved: false,
    toolCallObserved: false,
    toolCallId: null,
    toolResultObserved: false,
    toolResultError: null,
    requestId: null,
    childSessionId: null,
    handoffObserved: false,
    handoffStatus: null,
    completionMarkerObserved: false,
  };
  ctx.chiefManagerDelegationProgress.promptDispatchAttempted = true;
  await nestedCommand(ctx, [
    "agent",
    "prompt",
    first.pane.pane_id,
    delegationPrompt,
    "--wait",
    "--until",
    "working",
    "--timeout",
    "90000",
  ]);
  ctx.chiefManagerDelegationProgress.workingObserved = true;
  const delegation = await wait("delegation", async () => {
    const progress = ctx.chiefManagerDelegationProgress;
    const session = await exactIsolatedSession(ctx, first.session.id);
    if (!session) return { done: false };
    const entries = sessionEntries(session.contents);
    const promptIndex = entries.findIndex(
      (entry) =>
        entry.message?.role === "user" && messageText(entry.message.content) === delegationPrompt,
    );
    if (promptIndex < 0) return { done: false };
    progress.promptObserved = true;
    const call = entries
      .slice(promptIndex + 1)
      .flatMap((entry) =>
        entry.message?.role === "assistant"
          ? entry.message.content.filter(
              (part) =>
                part.type === "toolCall" &&
                part.name === "delegate_agent" &&
                part.arguments?.definition === "smoke-agent",
            )
          : [],
      )[0];
    if (!call) return { done: false };
    progress.toolCallObserved = true;
    progress.toolCallId = call.id;
    const result = entries.find(
      (entry) => entry.message?.role === "toolResult" && entry.message.toolCallId === call.id,
    );
    progress.toolResultObserved = Boolean(result);
    progress.toolResultError = result ? Boolean(result.message.isError) : null;
    if (result?.message.isError) throw new Error("Named Manager Agent delegation failed");
    const resultText = result && messageText(result.message.content);
    if (!resultText?.includes("Request: ")) return { done: false };
    const requestId = resultText.match(/^Request: ([^\n]+)$/m)?.[1];
    const childSessionId = resultText.match(/^Session: ([^\n]+)$/m)?.[1];
    if (!requestId || !childSessionId) return { done: false };
    progress.requestId = requestId;
    progress.childSessionId = childSessionId;
    const handoff = entries.find((entry) =>
      matchesChiefManagerHandoff(
        { ...entry, content: messageText(entry.content) },
        requestId,
        childSessionId,
      ),
    );
    progress.handoffObserved = Boolean(handoff);
    progress.handoffStatus = handoff?.details?.status ?? null;
    progress.completionMarkerObserved =
      typeof handoff === "object" &&
      messageText(handoff.content).includes("CHIEF_MANAGER_AGENT_COMPLETED");
    return handoff ? { done: true, value: { requestId, childSessionId } } : { done: false };
  });
  ctx.chiefManagerDelegation = delegation;
  const originalPanes = (await projectPanes()).map((pane) => pane.pane_id).sort();
  await lifecycle("start_coordinator", "already_running", "repeat", managerStart);
  const repeat = await observeManager("repeated-manager");
  assert.equal(repeat.pid, first.pid);
  assert.equal(repeat.pane.pane_id, first.pane.pane_id);
  assert.equal(repeat.session.id, first.session.id);
  // The completed Agent generation is cleaned after result delivery.
  const repeatedPanes = (await projectPanes()).map((pane) => pane.pane_id).sort();
  assert.ok(
    repeatedPanes.every((pane) => originalPanes.includes(pane)),
    "repeated Manager start added a project pane",
  );
  assert.ok(
    originalPanes.length - repeatedPanes.length <= 1,
    "repeated Manager start removed more than the completed Agent pane",
  );

  const secondRoot = join(ctx.paths.root, "second-manager");
  await mkdir(secondRoot);
  const secondRepository = await realpath(
    await prepareManagerRepository({ ...ctx.paths, root: secondRoot }),
  );
  new ProjectTrustStore(ctx.paths.piAgent).set(secondRepository, true);
  const secondWorkspace = await lifecycle("open_workspace", null, "open-second-manager-project", {
    path: secondRepository,
  });
  assert.equal(secondWorkspace.path, secondRepository);
  await lifecycle("start_coordinator", "started", "start-second-manager", {
    role: "manager",
    workspace: secondWorkspace.workspaceId,
  });
  const second = await observeManager("second-manager", secondRepository);
  assert.notEqual(second.pane.workspace_id, first.pane.workspace_id);
  assert.notEqual(second.pane.workspace_id, ctx.rootWorkspaceId);
  assert.notEqual(second.session.id, first.session.id);
  assert.notEqual(second.pid, first.pid);
  await selectManagerModel(second);
  await verifyManager(second, "second");

  const branch = `herdsman/smoke-chief-manager-${randomUUID()}`;
  const checkout = join(ctx.paths.root, "chief-manager-worktree");
  await nestedCommand(ctx, [
    "worktree",
    "create",
    "--workspace",
    first.pane.workspace_id,
    "--branch",
    branch,
    "--base",
    "HEAD",
    "--path",
    checkout,
    "--no-focus",
  ]);
  const topology = () =>
    nestedCommand(ctx, ["worktree", "list", "--workspace", first.pane.workspace_id]);
  const project = await topology();
  const worktree = project.worktrees.find((item) => item.branch === branch);
  assert.equal(worktree?.path ?? worktree?.worktree_path, checkout);
  assert.ok(worktree.open_workspace_id && project.source?.repo_key);
  new ProjectTrustStore(ctx.paths.piAgent).set(checkout, true);
  const freshPane = (await panes()).find(
    (pane) => pane.workspace_id === worktree.open_workspace_id,
  );
  assert.ok(freshPane?.pane_id);
  const configPath = join(ctx.paths.piAgent, "pi-herdsman", "config.json");
  const previousConfig = await readFile(configPath, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  await writeFile(
    configPath,
    JSON.stringify({ ...JSON.parse(previousConfig ?? "{}"), peerCommunicationEnabled: false }),
  );
  const widgetBranchRows = (screen, name = branch) =>
    screen.split("\n").filter((line) => /^[├└]─ /u.test(line.trim()) && line.includes(name));
  const readManagerWidget = (paneId) => nestedPaneText(ctx, paneId, "visible");
  let freshStaffTurn = 0;
  const pidExited = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    return true;
  };
  async function acceptHierarchyStop(pane, title, scopeText) {
    await wait(
      `confirm-${pane}`,
      async () => {
        const text = (await nestedPaneText(ctx, pane, "visible")).replace(/\s+/gu, " ");
        return {
          done:
            text.includes(title) &&
            text.includes(scopeText) &&
            /discard/iu.test(text) &&
            /(?:^|\s)→\s*Yes(?:\s|$)/u.test(text),
        };
      },
      20_000,
    );
    await nestedPaneInput(ctx, ["pane", "send-keys", pane, "enter"]);
  }
  const confirmHierarchyStop = async (pane, title, scopeText) => {
    await submitPaneCommand(ctx, pane, "/herdsman-stop");
    await acceptHierarchyStop(pane, title, scopeText);
  };
  const stopSummary = async (sessionId) => {
    const saved = await exactIsolatedSession(ctx, sessionId);
    return (
      saved &&
      sessionEntries(saved.contents).findLast(
        (entry) => entry.customType === "pi-herdsman-stop-summary",
      )?.details?.summary
    );
  };
  const staffProbe = async (tool, params) => {
    const request = `CHIEF_MANAGER_SMOKE fresh-staff ${++freshStaffTurn} ${tool} ${JSON.stringify(params)}`;
    await prompt(first.pane.pane_id, request);
    return wait(`fresh-${tool}`, async () => {
      const session = await exactIsolatedSession(ctx, first.session.id);
      if (
        !session ||
        !assistantResultForSession(session, request, "CHIEF_MANAGER_FRESH_STAFF_SETTLED")
      )
        return { done: false };
      const messages = sessionEntries(session.contents)
        .map((entry) => entry.message)
        .filter(Boolean);
      const start = messages.findLastIndex(
        (message) => message.role === "user" && messageText(message.content) === request,
      );
      const result = messages
        .slice(start + 1)
        .find((message) => message.role === "toolResult" && message.toolName === tool);
      return { done: !!result, value: result };
    });
  };
  try {
    await submitPaneCommand(
      ctx,
      freshPane.pane_id,
      rootCandidateCommand(worktreePiCommand(candidateArgs(ctx))),
    );
    const untouched = await wait("fresh-lead", async () => {
      const agent = (await agents()).find((item) => item.pane_id === freshPane.pane_id);
      const observed = agent?.agent_session;
      if (observed?.kind !== "path") return { done: false };
      const directory = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "peers-v2", "peers");
      const records = await readdir(directory).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      for (const name of records.filter((name) => /^[a-f0-9]{64}\.json$/u.test(name))) {
        const presence = JSON.parse(await readFile(join(directory, name), "utf8"));
        if (
          presence.role !== "lead" ||
          presence.paneId !== freshPane.pane_id ||
          presence.expectedSessionPath !== observed.value
        )
          continue;
        await assert.rejects(access(observed.value), { code: "ENOENT" });
        return { done: true, value: presence };
      }
      return { done: false };
    });
    await wait(
      "fresh-lead-widget",
      async () => ({
        done: widgetBranchRows(await readManagerWidget(first.pane.pane_id)).length === 1,
      }),
      20_000,
    );
    const listed = await staffProbe("list_staff", {});
    assert.equal(listed.isError, false);
    const target = listed.details.reports.find((report) => report.role === "lead")?.target;
    assert.ok(target);
    const before = listed.details.reports.find((report) => report.target === target);
    assert.deepEqual(before.available_tools, ["inspect_staff", "message_staff"]);
    const inspected = await staffProbe("inspect_staff", { target });
    assert.equal(inspected.isError, false);
    assert.equal(inspected.details.target, target);
    const blocked = await staffProbe("list_peers", {});
    assert.equal(blocked.isError, true);
    assert.match(messageText(blocked.content), /peer communication is disabled/iu);
    const sent = await staffProbe("message_staff", {
      target,
      message: "CHIEF_MANAGER_SMOKE_FRESH_FIRST_TASK",
    });
    assert.equal(sent.isError, false);
    await wait("fresh-first-turn", async () => {
      const contents = await readFile(untouched.expectedSessionPath, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      const entries = sessionEntries(contents);
      const received = entries.some(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "pi-herdsman-manager_message" &&
          entry.details?.id === sent.details.id,
      );
      const completed = entries.some(
        (entry) =>
          entry.message?.role === "assistant" &&
          messageText(entry.message.content).includes("CHIEF_MANAGER_SMOKE_FRESH_FIRST_COMPLETE"),
      );
      return { done: received && completed };
    });
    const persisted = await staffProbe("list_staff", {});
    const same = persisted.details.reports.filter((report) => report.target === target);
    assert.equal(same.length, 1);
    assert.ok(same[0].available_tools.includes("read_staff_transcript"));
    // Change a visible input only after persistence so the pre-persistence
    // frame cannot satisfy the one-row assertion. Restore the smoke branch
    // before the existing assignment scenario starts.
    const refreshedBranch = `fresh-widget-${randomUUID().slice(0, 8)}`;
    await run("git", ["branch", "-m", refreshedBranch], { cwd: checkout });
    try {
      await wait(
        "persisted-lead-widget-refresh",
        async () => {
          const screen = await readManagerWidget(first.pane.pane_id);
          const rows = widgetBranchRows(screen, refreshedBranch);
          return { done: rows.length === 1 && widgetBranchRows(screen).length === 0 };
        },
        20_000,
      );
      const liveLead = (await agents()).find((agent) => agent.pane_id === freshPane.pane_id);
      assert.ok(liveLead);
      assert.equal(await agentSessionId(ctx, liveLead), untouched.piSessionId);
      const [process, ...others] = await processIn(freshPane.pane_id);
      assert.ok(process?.pid > 0);
      assert.deepEqual(others, []);
      const path = (await exactIsolatedSession(ctx, untouched.piSessionId))?.path;
      await confirmHierarchyStop(
        first.pane.pane_id,
        "Stop project hierarchy?",
        "1 Coordinator and 0 Agents",
      );
      await wait("human-manager-stop", async () => ({
        done:
          pidExited(process.pid) &&
          (await processIn(freshPane.pane_id)).length === 0 &&
          /Stopped 1 Lead/u.test((await stopSummary(first.session.id)) ?? ""),
      }));
      assert.equal((await exactIsolatedSession(ctx, untouched.piSessionId))?.path, path);
      assert.deepEqual(
        (await processIn(first.pane.pane_id)).map(({ pid }) => pid),
        [first.pid],
      );
      const liveManager = (await agents()).find((agent) => agent.pane_id === first.pane.pane_id);
      assert.equal(await agentSessionId(ctx, liveManager), first.session.id);
      const afterExit = await staffProbe("list_staff", {});
      assert.ok(afterExit.details.reports.every((report) => report.target !== target));
      await wait(
        "fresh-lead-widget-exit",
        async () => {
          const screen = await readManagerWidget(first.pane.pane_id);
          const visibleFreshWidget = screen
            .split("\n")
            .some(
              (line) =>
                /^\S+ manager · /u.test(line.trim()) && !/ · (stale|unavailable)\s*$/u.test(line),
            );
          return {
            done: visibleFreshWidget && widgetBranchRows(screen, refreshedBranch).length === 0,
          };
        },
        20_000,
      );
    } finally {
      await run("git", ["branch", "-m", branch], { cwd: checkout });
    }
  } finally {
    if (previousConfig === undefined) await rm(configPath, { force: true });
    else await writeFile(configPath, previousConfig);
  }
  const assign = `CHIEF_MANAGER_SMOKE assign ${branch}`;
  await prompt(first.pane.pane_id, assign);
  const assignment = await wait("assignment", async () => {
    const session = await exactIsolatedSession(ctx, first.session.id);
    if (!session) return { done: false };
    assertNoFailedProjectDelegation(session.contents, branch);
    const rows = staffDelegateResults(session.contents).filter((row) => row.branch === branch);
    assert.ok(rows.length <= 1, "duplicate project assignment");
    const row = rows[0];
    return { done: !!row, value: row };
  });
  assert.ok(assignment.session);
  assert.equal(assignment.workspace_id, worktree.open_workspace_id);
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const assignmentPath = join(
    ctx.paths.piAgent,
    "pi-herdsman",
    "runtime",
    "supervision-v2",
    hash(nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName)),
    "assignments",
    hash(project.source.repo_key),
    `${hash(branch)}.json`,
  );
  const assignmentRecord = await readFile(assignmentPath, "utf8");
  const expectedHead = (await run("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout;
  const assignedLead = async () => {
    const listing = (await agents()).filter(
      (item) => item.workspace_id === assignment.workspace_id,
    );
    const exact = [];
    for (const agent of listing) {
      if ((await agentSessionId(ctx, agent)) === assignment.session) exact.push(agent);
    }
    assert.ok(exact.length <= 1, "duplicate assigned Lead session");
    if (exact.length !== 1) return null;
    const processes = await processIn(exact[0].pane_id);
    if (processes.length !== 1) return null;
    const session = await exactIsolatedSession(ctx, assignment.session);
    if (!session) return null;
    const pid = processes[0].pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0, "invalid assigned Lead PID");
    return { paneId: exact[0].pane_id, pid, session };
  };
  const lead = await wait("assigned-lead", async () => {
    const live = await assignedLead();
    const done =
      !!live &&
      sessionEntries(live.session.contents).some(
        (entry) =>
          entry.message?.role === "assistant" &&
          messageText(entry.message.content) === "CHIEF_MANAGER_SMOKE_LEAD_READY",
      );
    return {
      done,
      value: live,
      progress: { exactLeadProcessAndSession: !!live, replied: done },
    };
  });
  const assertAssignmentPreserved = async () => {
    assert.equal(await readFile(assignmentPath, "utf8"), assignmentRecord);
    const matches = (await topology()).worktrees.filter((item) => item.branch === branch);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].open_workspace_id, assignment.workspace_id);
    assert.equal(matches[0].path ?? matches[0].worktree_path, checkout);
    assert.equal((await run("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout, expectedHead);
    const savedLead = await exactIsolatedSession(ctx, assignment.session);
    assert.equal(savedLead?.path, lead.session.path);
    assert.ok(savedLead.contents.startsWith(lead.session.contents));
    assert.deepEqual(await processIn(lead.paneId), []);
  };
  const beforeStop = await verifyManager(first, "before-stop");

  const observeOwnedAgent = (assignment, mode = "leaf", nestedReady = false) =>
    wait(assignment.label, async () => {
      const evidence = {
        assignmentAccepted: true,
        childSessionObserved: false,
        exactMailboxObserved: false,
        activeRequestMatched: false,
        herdrRegistrationObserved: false,
        sessionStartObserved: false,
        providerRequestObserved: false,
        exactProcessObserved: false,
        waitingToolResult: mode === "parent" ? "not_applicable" : "not_observed",
        questionMismatch: "not_observed",
        pendingQuestionMatched: false,
        nestedAssignment:
          mode === "parent" ? (nestedReady ? "accepted" : "pending") : "not_applicable",
        terminalOutcome: "not_observed",
      };
      const projected = () => {
        const result = ownedAgentReadinessEvidence(evidence);
        ctx.ownedAgentReadiness = result;
        return result;
      };
      const pending = (progress = {}) => ({
        done: false,
        progress: { ...projected(), ...progress },
        evidence: projected(),
      });
      const fail = (message, outcome = "not_observed") => {
        evidence.terminalOutcome = outcome;
        projected();
        const error = new Error(message);
        error.code = "SMOKE_EVIDENCE";
        throw error;
      };
      projected();
      const ownerSession = await exactIsolatedSession(ctx, assignment.ownerSessionId);
      const receipts = ownerSession
        ? correlatedAgentReceipts(
            sessionEntries(ownerSession.contents),
            { ...assignment, agentLabel: assignment.label, agentDefinition: assignment.definition },
            assignment.ownerSessionId,
          )
        : [];
      if (receipts.length === 1 && ["failed", "completed"].includes(receipts[0].details.status)) {
        await observeTerminalOwnerMessage(
          ctx,
          assignment,
          receipts[0],
          mode === "leaf" ? "await_owner" : undefined,
          evidence,
        );
        evidence.childSessionObserved = evidence.historicalSession === "observed";
        fail("owned Agent assignment settled before required readiness", evidence.terminalOutcome);
      }
      const { session, mailbox } = await readOwnedAgentSnapshots(
        () => exactIsolatedSession(ctx, assignment.piSessionId),
        () => smokeMailbox(ctx, assignment),
      );
      if (!session) return pending();
      evidence.childSessionObserved = true;
      const question =
        mode === "parent"
          ? { status: "not_applicable" }
          : correlatedOwnedAgentQuestion(
              sessionEntries(session.contents),
              assignment,
              mailbox?.state,
              mailbox?.ask,
            );
      evidence.waitingToolResult = question.status;
      evidence.questionMismatch = question.reason ?? "not_observed";
      if (question.status === "rejected") {
        evidence.rejectedTool = question.rejectedTool;
        evidence.rejectionReason = question.rejectionReason;
        fail("owned Agent await_owner call was rejected");
      }
      if (!mailbox) return pending();
      const { state, request } = mailbox;
      evidence.exactMailboxObserved = true;
      projected();
      if (state.completedRequestId === assignment.requestId)
        fail("owned Agent assignment settled before required readiness", "completed");
      const stateIdentity =
        state.version === 5 &&
        state.ownerSessionId === assignment.ownerSessionId &&
        state.piSessionId === assignment.piSessionId &&
        state.agentLabel === assignment.label &&
        typeof state.workspaceId === "string" &&
        typeof state.paneId === "string" &&
        SMOKE_MAILBOX_ID.test(state.runId) &&
        state.activeRequestId === assignment.requestId &&
        (assignment.runId === undefined || assignment.runId === state.runId) &&
        typeof state.build?.version === "string" &&
        state.build.version.length > 0 &&
        /^[0-9a-f]{64}$/u.test(state.build.sha256);
      const requestIdentity =
        request === undefined
          ? state.lastAck?.requestId === assignment.requestId && state.lastAck.accepted === true
          : request.version === 5 &&
            request.requestId === assignment.requestId &&
            request.ownerSessionId === assignment.ownerSessionId &&
            request.workspaceId === state.workspaceId &&
            request.agentLabel === assignment.label &&
            request.paneId === state.paneId &&
            request.runId === state.runId &&
            request.build?.version === state.build?.version &&
            request.build?.sha256 === state.build?.sha256;
      if (!stateIdentity) {
        const checks = {
          stateVersion: state.version === 5,
          stateLabel: state.agentLabel === assignment.label,
          stateActiveRequest: state.activeRequestId === assignment.requestId,
          stateSession: state.piSessionId === assignment.piSessionId,
          stateOwner: state.ownerSessionId === assignment.ownerSessionId,
          stateWorkspace: typeof state.workspaceId === "string",
          statePane: typeof state.paneId === "string",
          stateRun: SMOKE_MAILBOX_ID.test(state.runId),
          runtimeBuild: typeof state.build?.version === "string",
        };
        fail(
          `owned Agent mailbox identity conflicts (${Object.entries(checks)
            .filter(([, matches]) => !matches)
            .map(([field]) => field)
            .join(",")})`,
        );
      }
      if (!requestIdentity) {
        if (request === undefined) return pending();
        fail("owned Agent request identity conflicts with mailbox state");
      }
      assignment.runId = state.runId;
      evidence.activeRequestMatched = true;
      projected();
      if (question.status === "conflict" || question.status === "mismatch")
        fail(`owned Agent pending question conflicts (${question.reason ?? question.status})`);
      evidence.pendingQuestionMatched = question.status === "success";
      const reports = await agents();
      const registrations = [];
      for (const report of reports)
        if ((await agentSessionId(ctx, report)) === assignment.piSessionId)
          registrations.push(report);
      if (registrations.length > 1) fail("duplicate Herdr registrations for owned Agent");
      if (!registrations.length) return pending();
      const [agent] = registrations;
      if (agent.pane_id !== state.paneId || agent.workspace_id !== state.workspaceId)
        fail("owned Agent Herdr registration conflicts with exact mailbox identity");
      evidence.herdrRegistrationObserved = true;
      projected();
      const candidates = await processIn(agent.pane_id);
      if (candidates.length > 1) fail("duplicate Pi executions in owned Agent pane");
      if (!candidates.length) return pending();
      const [childProcess] = candidates;
      if (!Number.isSafeInteger(childProcess.pid) || childProcess.pid < 1)
        fail("owned Agent process has invalid PID");
      projected();
      if (ctx.simulated) {
        const runtime = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
        const readJsonl = async (name) => {
          let contents;
          try {
            contents = await readFile(join(runtime, name), "utf8");
          } catch (error) {
            if (error.code === "ENOENT") return [];
            throw error;
          }
          return contents
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        };
        const starts = (await readJsonl("smoke-faux-session-start.jsonl")).filter(
          (record) =>
            record.sessionId === assignment.piSessionId && record.pid === childProcess.pid,
        );
        if (starts.length > 1) fail("owned Agent session-start evidence is ambiguous");
        evidence.sessionStartObserved = starts.length === 1;
        const provenance = (await readJsonl("smoke-faux-provenance.jsonl")).filter(
          (record) =>
            record.sessionId === assignment.piSessionId && record.pid === childProcess.pid,
        );
        if (provenance.length > 1) fail("owned Agent provider provenance is ambiguous");
        evidence.providerRequestObserved = provenance.length === 1;
        if (starts.length !== 1 || provenance.length !== 1) return pending();
        try {
          matchPiProvenance(
            provenance,
            assignment.piSessionId,
            agent.pane_id,
            candidates,
            "chief-manager",
            assignment.definition === "implementer",
            ctx.expectedPiVersion,
          );
        } catch {
          fail("owned Agent provenance conflicts with exact execution identity");
        }
      }
      evidence.exactProcessObserved = true;
      const done =
        evidence.exactProcessObserved && (mode === "parent" || question.status === "success");
      return {
        done,
        value: {
          paneId: agent.pane_id,
          session,
          pid: childProcess.pid,
          assignment,
        },
        progress: projected(),
        evidence: projected(),
      };
    });
  const delegate = async (paneId, ownerId, owner) => {
    const request = `CHIEF_MANAGER_SMOKE delegate ${owner}`;
    await prompt(paneId, request);
    const identity = await wait(`delegate-${owner}`, async () => {
      const session = await exactIsolatedSession(ctx, ownerId);
      if (!session) return { done: false };
      assertNoFailedAgentDelegation(session.contents, `smoke-${owner}-agent`);
      const { delegation, identity } = coreDelegationEdge(
        sessionEntries(session.contents),
        `smoke-${owner}-agent`,
      );
      if (delegation === "ambiguous" || (delegation === "accepted" && !identity)) {
        const error = new Error("accepted delegation has ambiguous or missing assignment identity");
        error.code = "SMOKE_EVIDENCE";
        throw error;
      }
      return {
        done: delegation === "accepted" && !!identity,
        value: identity,
        progress: { delegation, identityObserved: !!identity },
      };
    });
    return {
      ownerSessionId: ownerId,
      label: `smoke-${owner}-agent`,
      definition: owner === "first" ? "implementer" : "scout",
      ...identity,
    };
  };
  const chiefId = await agentSessionId(
    ctx,
    (await agents()).find((agent) => agent.pane_id === ctx.rootPaneId),
  );
  assert.ok(chiefId);
  const chiefAssignment = await delegate(ctx.rootPaneId, chiefId, "chief");
  const chiefAgent = await observeOwnedAgent(chiefAssignment);
  markStage(ctx, "chief-manager-delegate-first");
  const firstAssignment = await delegate(first.pane.pane_id, first.session.id, "first");
  const firstAgent = await observeOwnedAgent(firstAssignment, "parent");
  const nestedAssignment = await wait("nested-delegation", async () => {
    const parent = await exactIsolatedSession(ctx, firstAssignment.piSessionId);
    if (!parent) return { done: false, progress: { parentSessionObserved: false } };
    const edge = coreDelegationEdge(sessionEntries(parent.contents), "smoke-nested-agent");
    if (edge.delegation === "ambiguous" || (edge.delegation === "accepted" && !edge.identity)) {
      const error = new Error("nested delegation has ambiguous or missing identity");
      error.code = "SMOKE_EVIDENCE";
      throw error;
    }
    return {
      done: edge.delegation === "accepted" && !!edge.identity,
      value: {
        ownerSessionId: firstAssignment.piSessionId,
        label: "smoke-nested-agent",
        definition: "scout",
        ...edge.identity,
      },
      progress: { parentSessionObserved: true, nestedAssignment: edge.delegation },
    };
  });
  const nestedAgent = await observeOwnedAgent(nestedAssignment);
  await observeOwnedAgent(firstAssignment, "parent", true);
  const secondAssignment = await delegate(second.pane.pane_id, second.session.id, "second");
  const secondAgent = await observeOwnedAgent(secondAssignment);

  const staff = await lifecycle("list_staff", null, "staff-target", {});
  const managers = staff.reports.filter((report) => report.role === "manager");
  const chiefHistory = await exactIsolatedSession(ctx, chiefId);
  assert.ok(chiefHistory);
  const targetBindings = sessionEntries(chiefHistory.contents).filter(
    (entry) =>
      entry.customType === "pi-herdsman-coordinator-target-v1" &&
      entry.data?.role === "manager" &&
      entry.data?.ownerSessionId === chiefId,
  );
  const managerTarget = (sessionId) => {
    const binding = targetBindings.find((entry) => entry.data.sessionId === sessionId);
    assert.match(binding?.data.target ?? "", /^manager:/u);
    return binding.data.target;
  };
  const selected = managerTarget(first.session.id);
  assert.deepEqual(
    managers.map((report) => report.target).sort(),
    [selected, managerTarget(second.session.id)].sort(),
  );
  const targeted = await lifecycle("stop_hierarchy", "complete", "targeted-stop", {
    scope: "target",
    target: selected,
  });
  assert.deepEqual(targeted.stopped, [
    { role: "lead", session: assignment.session },
    { role: "manager", session: first.session.id },
  ]);
  await wait("targeted-process-exit", async () => ({
    done: [lead, first, firstAgent, nestedAgent].every(({ pid }) => pidExited(pid)),
  }));
  const assertUnselectedAgentsSurvive = async () => {
    for (const [identity, original] of [
      [chiefAssignment, chiefAgent],
      [secondAssignment, secondAgent],
    ]) {
      const observed = await observeOwnedAgent(identity);
      assert.equal(observed.pid, original.pid);
      assert.equal(observed.paneId, original.paneId);
      assert.equal(observed.session.id, original.session.id);
    }
    assert.deepEqual(
      (await processIn(second.pane.pane_id)).map(({ pid }) => pid),
      [second.pid],
    );
    const report = (await agents()).find((agent) => agent.pane_id === second.pane.pane_id);
    assert.equal(await agentSessionId(ctx, report), second.session.id);
  };
  await assertUnselectedAgentsSurvive();
  const assertOrdinaryLeadSurvives = async () => {
    assert.deepEqual(
      (await processIn(ordinaryLeadPane)).map(({ pid }) => pid),
      [ordinaryLeadProcess.pid],
    );
    const live = (await agents()).find((agent) => agent.pane_id === ordinaryLeadPane);
    assert.ok(live);
    assert.equal(await agentSessionId(ctx, live), ordinaryLeadId);
  };
  await assertOrdinaryLeadSurvives();
  const workspace = await nestedCommand(ctx, ["workspace", "get", first.pane.workspace_id]);
  assert.equal(workspace.workspace?.workspace_id, first.pane.workspace_id);
  const stoppedPanes = (await projectPanes()).map((pane) => pane.pane_id).sort();
  const saved = await exactIsolatedSession(ctx, first.session.id);
  assert.equal(saved?.path, first.session.path);
  assert.ok(saved.contents.startsWith(beforeStop.contents), "Manager history was lost");
  await assertAssignmentPreserved();
  const projectStatus = (environment) =>
    environment.projects.find((project) => project.primaryCheckoutPath === repository)
      ?.managerStatus;
  assert.equal(
    projectStatus(await lifecycle("list_environment", null, "stopped-environment")),
    "recoverable",
  );
  await lifecycle("start_coordinator", "resume_required", "resume-required", managerStart);
  assert.deepEqual((await projectPanes()).map((pane) => pane.pane_id).sort(), stoppedPanes);

  const recovery = await findChiefManagerRecoveryRecord(ctx, repository, saved);
  const wrongSession = randomUUID();
  assert.notEqual(wrongSession, saved.id);
  const corrupt = JSON.stringify({ ...recovery.record, piSessionId: wrongSession }) + "\n";
  try {
    await writeFile(recovery.path, corrupt);
    for (const [tool, args] of [
      ["resume_manager", managerPlacement],
      ["start_coordinator", managerStart],
    ]) {
      await lifecycle(tool, null, `blocked-${tool}`, args);
      const observed = await projectPanes();
      assert.deepEqual(observed.map((pane) => pane.pane_id).sort(), stoppedPanes);
      for (const pane of observed)
        assert.deepEqual(await processIn(pane.pane_id), [], "blocked call started Pi");
      assert.equal(await readFile(recovery.path, "utf8"), corrupt);
      assert.equal(await readFile(saved.path, "utf8"), saved.contents);
      await assertAssignmentPreserved();
    }
  } finally {
    await writeFile(recovery.path, recovery.original);
  }

  await lifecycle("resume_manager", "resumed", "resume", managerPlacement);
  const resumed = await observeManager("resumed-manager");
  assert.equal(resumed.pane.workspace_id, first.pane.workspace_id);
  assert.notEqual(resumed.pid, first.pid);
  assert.equal(resumed.session.id, first.session.id);
  assert.equal(resumed.session.path, first.session.path);
  assert.equal(
    projectStatus(await lifecycle("list_environment", null, "resumed-environment")),
    "running",
  );
  const resumedHistory = await verifyManager(resumed, "resumed");
  assert.ok(
    resumedHistory.contents.startsWith(saved.contents),
    "resume replaced the saved history",
  );
  await assertAssignmentPreserved();
  await wait(
    "stopped-assignment-widget",
    async () => ({
      done: widgetBranchRows(await readManagerWidget(resumed.pane.pane_id)).some((row) =>
        row.includes("◫"),
      ),
    }),
    20_000,
  );
  await assertOrdinaryLeadSurvives();
  const [chiefProcess, ...extraChiefProcesses] = await processIn(ctx.rootPaneId);
  assert.ok(chiefProcess?.pid > 0);
  assert.deepEqual(extraChiefProcesses, []);
  await confirmHierarchyStop(ctx.rootPaneId, "Stop supervised hierarchy?", "3 Coordinators");
  await wait("staff-process-exit", async () => ({
    done:
      [resumed, ordinaryLeadProcess, second, chiefAgent, secondAgent].every(({ pid }) =>
        pidExited(pid),
      ) && /Stopped 2 Managers[\s\S]*Stopped 1 Lead/u.test((await stopSummary(chiefId)) ?? ""),
  }));
  const savedOrdinaryLead = await exactIsolatedSession(ctx, ordinaryLeadId);
  assert.equal(savedOrdinaryLead?.path, ordinaryLeadSession.path);
  assert.ok(savedOrdinaryLead.contents.startsWith(ordinaryLeadSession.contents));
  assert.deepEqual(
    (await processIn(ctx.rootPaneId)).map(({ pid }) => pid),
    [chiefProcess.pid],
  );
  await assertAssignmentPreserved();

  // Restaff so the complete scope proves descendant settlement as well as exit.
  await lifecycle("resume_manager", "resumed", "restaff", managerPlacement);
  const restaffed = await observeManager("restaffed-manager");
  assert.equal(restaffed.session.id, first.session.id);
  assert.equal(restaffed.session.path, first.session.path);
  const complete = await lifecycle("stop_hierarchy", "shutdown_requested", "complete-stop", {
    scope: "all",
  });
  assert.deepEqual(complete.stopped, [{ role: "manager", session: restaffed.session.id }]);
  await wait("complete-process-exit", async () => ({
    done: pidExited(restaffed.pid) && pidExited(chiefProcess.pid),
  }));
  const finalManager = await exactIsolatedSession(ctx, first.session.id);
  assert.equal(finalManager?.path, first.session.path);
  assert.ok(finalManager.contents.startsWith(resumedHistory.contents));
  await assertAssignmentPreserved();
  ctx.chiefManager = {
    freshLeadCoordination:
      "discovered, inspected, first turn completed, identity retained, withdrawn on exit with peers disabled",
    staffWidget: "fresh and persisted Lead rendered once; exited assignment rendered as paused",
    targetedShutdown: targeted.status,
    targetedUnselectedSubtreesSurvived: true,
    targetedNestedAgentExitObserved: true,
    managerHumanShutdownWithNoOwnedAgents: true,
    chiefHumanShutdown: true,
    staffOwnedAgentExitsObserved: true,
    chiefSurvivedStaffShutdown: true,
    completeShutdown: complete.status,
    chiefExitObserved: true,
    assignmentPreserved: true,
    mismatchedRecoveryBlocked: true,
    managerAgentDelegation: chiefManagerSuccessEvidence(ctx.chiefManagerDelegationProgress),
  };
  requireSmokeEvidence(
    ctx.chiefManager.managerAgentDelegation.delegationToolCallObserved &&
      ctx.chiefManager.managerAgentDelegation.successfulCorrelatedDelegationResultObserved &&
      ctx.chiefManager.managerAgentDelegation.completedAgentResultReceiptCorrelated,
    "named Manager Agent completion evidence is incomplete",
  );
}

async function runRoleSwitchingSmoke(ctx) {
  const paneId = ctx.rootPaneId;
  const pane = async () => (await nestedCommand(ctx, ["pane", "get", paneId])).pane;
  const placement = await pane();
  assert.equal(placement.pane_id, paneId);
  assert.equal(placement.workspace_id, ctx.rootWorkspaceId);
  assert.ok(placement.tab_id);
  assertManagerFreshPrimary(
    ctx.rootWorkspaceId,
    ctx.rootCwd,
    (await nestedCommand(ctx, ["workspace", "get", ctx.rootWorkspaceId])).workspace,
    await nestedCommand(ctx, ["worktree", "list", "--workspace", ctx.rootWorkspaceId]),
  );

  const runtime = join(ctx.paths.piAgent, "pi-herdsman", "runtime");
  const socket = nestedHerdrApiSocketPath(ctx.paths, ctx.sessionName);
  const supervision = join(
    runtime,
    "supervision-v2",
    createHash("sha256").update(socket).digest("hex"),
  );
  const chiefPath = join(supervision, "chief.json");
  const chiefLock = join(supervision, "chief.lock");
  const managerPath = await smokeManagerDescriptorPath(ctx);
  const recoveryPath = join(
    runtime,
    "manager-authority-v1",
    "manager-recovery",
    basename(managerPath),
  );
  const readRecord = async (path) => {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const verifyLock = async (path, claim) => {
    if (claim) {
      const owner = await readRecord(join(path, `${claim.pid}-${claim.id}`));
      assert.equal(owner?.pid, claim.pid, "lease descriptor does not match its lock PID");
      assert.equal(owner?.id, claim.id, "lease descriptor does not match its lock claim");
    } else {
      await assert.rejects(lstat(path), { code: "ENOENT" }, "retired lease lock still exists");
    }
  };
  const custom = (entries, type) => entries.findLast((entry) => entry.customType === type);
  const wait = (stage, poll) =>
    waitForEvidence(ctx, `role-switching-${stage}`, poll, {
      timeoutMs: 30_000,
      stallMs: CONTROL_STALL_MS,
    });
  const names = {
    flexible: "Flexible Lead",
    orchestrate: "Orchestrator Lead",
    chief: "Chief",
    manager: "Manager",
  };
  let original;
  let step = 0;
  const leaseIds = new Set();

  async function verify(profile, { command, rejected = false } = {}) {
    const role = profile === "flexible" || profile === "orchestrate" ? "lead" : profile;
    const before = step > 0 ? await rootSessionSnapshot(ctx) : null;
    if (step > 0) assert.ok(before, "source Pi session disappeared before switching");
    const beforeRole = before && custom(sessionEntries(before.contents), "pi-herdsman-role");
    const beforeChief = rejected && (await readRecord(chiefPath));
    if (command) {
      markStage(ctx, `role-switching-command-${step}-${profile}`);
      await submitPaneCommand(ctx, paneId, command);
    }
    if (rejected) {
      assert.ok(beforeChief, "rejection must start with an owned Chief lease");
      await nestedCommand(ctx, [
        "pane",
        "wait-output",
        paneId,
        "--match",
        "smoke-missing-manager-body",
        "--timeout",
        "15000",
      ]);
    } else if (command) {
      await wait(`checkpoint-${step}-${profile}`, async () => {
        const session = await rootSessionSnapshot(ctx);
        const entries = session ? sessionEntries(session.contents) : [];
        const checkpoint = custom(entries, "pi-herdsman-role");
        const execution = custom(entries, "pi-herdsman-lead-execution");
        const name = entries.findLast((entry) => entry.type === "session_info")?.name;
        return {
          done:
            checkpoint?.id !== beforeRole?.id &&
            checkpoint?.data?.role === role &&
            (role !== "lead" || execution?.data?.mode === profile) &&
            name === names[profile],
          progress: { persistedRole: checkpoint?.data?.role, mode: execution?.data?.mode, name },
        };
      });
    }

    const prompt = `SMOKE_ROLE_SWITCH ${step} ${profile}`;
    const marker = `SMOKE_ROLE_SWITCH_VERIFIED_${step}_${profile}`;
    if (step > 0) await nestedCommand(ctx, ["agent", "prompt", paneId, prompt]);
    const session = await wait(`prompt-${step}-${profile}`, async () => {
      const snapshot = await rootSessionSnapshot(ctx);
      const answered = !!snapshot && !!assistantResultForSession(snapshot, prompt, marker);
      return {
        done: answered && snapshot.status === "idle",
        value: snapshot,
        progress: { answered, status: snapshot?.status },
        evidence: snapshot && summarizeSession(snapshot.contents),
      };
    });
    const entries = sessionEntries(session.contents);
    const sessionId = entries[0]?.id;
    assert.ok(sessionId);
    const currentPane = await pane();
    for (const key of ["pane_id", "workspace_id", "tab_id", "cwd"])
      assert.equal(currentPane[key], placement[key], `Herdr ${key} changed`);
    if (!original) {
      const provenance = await readFile(join(runtime, "smoke-faux-provenance.jsonl"), "utf8");
      const records = scenarioVersionProvenance(provenance, [sessionId], ctx.expectedPiVersion)[0];
      assert.equal(records.length, 1);
      original = { sessionId, path: session.path, pid: records[0].pid };
    }
    assert.equal(sessionId, original.sessionId);
    assert.equal(session.path, original.path);
    const info = await nestedCommand(ctx, ["pane", "process-info", "--pane", paneId]);
    assert.ok(info.process_info?.foreground_processes?.some(({ pid }) => pid === original.pid));

    const checkpoint = custom(entries, "pi-herdsman-role");
    if (step > 0 || checkpoint) {
      assert.equal(checkpoint?.data?.role, role);
      assert.equal(checkpoint.data.sessionId, sessionId);
    }
    if (rejected)
      assert.equal(checkpoint?.id, beforeRole?.id, "rejection changed the persisted role");
    assert.equal(entries.findLast((entry) => entry.type === "session_info")?.name, names[profile]);
    if (role === "lead") {
      const execution = custom(entries, "pi-herdsman-lead-execution");
      assert.equal(execution?.data?.mode, profile);
      assert.equal(execution.data.sessionId, sessionId);
    }
    const chief = await readRecord(chiefPath);
    const manager = await readRecord(managerPath);
    const recovery = await readRecord(recoveryPath);
    const lease = role === "chief" ? chief : role === "manager" ? manager : null;
    assert.equal(!!chief, role === "chief", "unexpected Chief authority");
    assert.equal(!!manager, role === "manager", "unexpected Manager authority");
    assert.equal(!!recovery, role === "manager", "unexpected Manager recovery reference");
    await verifyLock(chiefLock, chief?.claim);
    await verifyLock(`${managerPath}.lock`, manager?.claim);
    if (lease) {
      assert.equal(lease.piSessionId, sessionId);
      assert.equal(lease.piSessionFile, session.path);
      assert.equal(lease.paneId, paneId);
      assert.equal(lease.workspaceId, ctx.rootWorkspaceId);
      assert.equal(lease.tabId, placement.tab_id);
      assert.equal(lease.claim.pid, original.pid);
      assert.ok(lease.leaseId);
      if (rejected) assert.deepEqual(chief, beforeChief, "rejection altered the Chief lease");
      else {
        assert.ok(!leaseIds.has(lease.leaseId), "reentry reused a retired role lease");
        leaseIds.add(lease.leaseId);
      }
    }
    if (recovery) {
      assert.equal(recovery.piSessionId, sessionId);
      assert.equal(recovery.piSessionFile, session.path);
      assert.equal(recovery.canonicalRepoKey, await canonicalGitCommonDirectory(ctx.rootCwd));
    }
    console.log(
      `role-switching: ${command ?? "startup"} -> ${names[profile]}${rejected ? " (rejected; source retained)" : ""}: PASS`,
    );
    step++;
  }

  await verify("flexible");
  await verify("chief", { command: "/chief" });
  // Reject during target preparation, without replacing the repository or starting a second Pi.
  const managers = join(ctx.paths.piAgent, "coordinators", "managers");
  const invalidManager = join(managers, "manager.md");
  await mkdir(managers, { recursive: true });
  await writeFile(
    invalidManager,
    "---\nname: manager\ntools: [codemode]\n---\n@./smoke-missing-manager-body\n",
    { flag: "wx" },
  );
  await verify("chief", { command: "/manager", rejected: true });
  await unlink(invalidManager);
  await verify("manager", { command: "/manager" });
  await verify("chief", { command: "/chief" });
  await verify("orchestrate", { command: "/lead-orchestrate" });
  await verify("manager", { command: "/manager" });
  await verify("flexible", { command: "/lead-flexible" });
}

async function runChiefTreeSmoke(ctx) {
  const deadline = Date.now() + 90_000;
  const startupTurn = (session) => {
    const entries = sessionEntries(session.contents);
    const prompt = entries.find(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "user" &&
        messageText(entry.message.content) === ctx.initialPrompt,
    );
    const response =
      prompt &&
      assistantResultForSession(session, ctx.initialPrompt, "PI_HERDSMAN_CHIEF_TREE_STARTUP");
    return prompt && response ? { prompt, response } : null;
  };

  // Establish the exact pre-Chief assistant branch before changing roles.
  await waitForEvidence(
    ctx,
    "chief-tree-startup",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      const turn = session && startupTurn(session);
      return {
        done: !!turn,
        value: turn,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          startupFound: !!turn,
        },
        evidence: session ? summarizeSession(session.contents) : null,
      };
    },
    { timeoutMs: 90_000, stallMs: MODEL_STALL_MS },
  );

  const readSnapshotContents = async () => {
    const details = await lstat(ctx.chiefTreeResultFile);
    if (!details.isFile() || details.isSymbolicLink() || details.size > MAX_CHIEF_TREE_RESULT_BYTES)
      throw new Error("chief-tree-probe: result path is not a bounded regular file");
    return readFile(ctx.chiefTreeResultFile, "utf8");
  };
  const readSnapshots = async () => parseToolSnapshots(await readSnapshotContents());
  const awaitSnapshot = async (label) =>
    waitForEvidence(
      ctx,
      `chief-tree-${label}-snapshot`,
      async () => {
        let snapshots;
        try {
          snapshots = await readSnapshots();
        } catch (error) {
          if (error.code === "ENOENT") return { done: false, observationError: error.message };
          throw error;
        }
        return {
          done: snapshots.has(label),
          value: snapshots,
          progress: { labels: [...snapshots.keys()].sort() },
          evidence: { labels: [...snapshots.keys()].sort() },
        };
      },
      { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
    );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/smoke-tools lead");
  await awaitSnapshot("lead");
  await submitPaneCommand(ctx, ctx.rootPaneId, "/chief");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Chief mode active.",
    "--timeout",
    "15000",
  ]);

  await submitPaneCommand(ctx, ctx.rootPaneId, "/smoke-tools chief");
  await awaitSnapshot("chief");
  const chiefPrompt = "Reply exactly with PI_HERDSMAN_CHIEF_TREE_POST_CHIEF.";
  await submitPaneCommand(ctx, ctx.rootPaneId, chiefPrompt);
  const branchPlan = await waitForEvidence(
    ctx,
    "chief-tree-branch",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      if (session) {
        const plan = chiefTreeBranchPlan(
          session.contents,
          ctx.initialPrompt,
          "PI_HERDSMAN_CHIEF_TREE_STARTUP",
          chiefPrompt,
          "PI_HERDSMAN_CHIEF_TREE_POST_CHIEF",
        );
        if (!plan.error)
          return {
            done: true,
            value: plan,
            progress: {
              rootSessionBytes: Buffer.byteLength(session.contents),
              branchFound: true,
            },
          };
        return {
          done: false,
          progress: {
            rootSessionBytes: Buffer.byteLength(session.contents),
            branchFound: false,
          },
          evidence: plan.error,
        };
      }
      return {
        done: false,
        progress: { rootSessionBytes: 0, branchFound: false },
      };
    },
    { timeoutMs: Math.max(1, deadline - Date.now()), stallMs: MODEL_STALL_MS },
  );
  ctx.chiefTreeBranchPlan = branchPlan;

  await submitPaneCommand(ctx, ctx.rootPaneId, "/tree");
  const initialTree = await waitForEvidence(
    ctx,
    "chief-tree-selection",
    async () => {
      let treeText;
      try {
        treeText = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
      } catch (error) {
        return {
          done: false,
          observationError: error?.message ?? String(error),
        };
      }
      const footer = chiefTreeFooter(treeText);
      const selected =
        !!footer && chiefTreeSelectedRow(treeText, "PI_HERDSMAN_CHIEF_TREE_POST_CHIEF");
      return {
        done: selected,
        value: { footer, treeText },
        progress: {
          selected: footer?.selected ?? null,
          total: footer?.total ?? null,
        },
        evidence: { footer },
      };
    },
    { timeoutMs: 5_000, stallMs: CONTROL_STALL_MS, pollMs: 150 },
  );
  const { footer } = initialTree;
  let treeText = initialTree.treeText;

  let startupSelected = false;
  for (let attempt = 0; attempt < footer.total; attempt++) {
    treeText = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
    const currentFooter = chiefTreeFooter(treeText);
    if (!currentFooter || currentFooter.total !== footer.total)
      throw new Error(
        "chief-tree-selection: tree footer disappeared or changed while locating the startup branch",
      );
    if (chiefTreeSelectedRow(treeText, "PI_HERDSMAN_CHIEF_TREE_STARTUP")) {
      startupSelected = true;
      break;
    }
    const before = currentFooter.selected;
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "up"]);
    await waitForEvidence(
      ctx,
      "chief-tree-selection-move",
      async () => {
        let text;
        try {
          text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
        } catch (error) {
          return {
            done: false,
            observationError: error?.message ?? String(error),
          };
        }
        const next = chiefTreeFooter(text);
        if (!next || next.total !== footer.total)
          throw new Error("chief-tree-selection: tree footer disappeared or changed");
        return {
          done: next.selected !== before,
          progress: { selected: next.selected },
          evidence: { selected: next.selected, total: next.total },
        };
      },
      { timeoutMs: 5_000, stallMs: CONTROL_STALL_MS, pollMs: 100 },
    );
  }
  if (!startupSelected)
    throw new Error(
      `chief-tree-selection: startup answer was not selected after checking ${footer.total} tree rows; Enter was not sent`,
    );
  const treeEventsBefore = countChiefTreeEvents(await readSnapshotContents());
  await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
  const transition = await waitForEvidence(
    ctx,
    "chief-tree-branch-load",
    async () => {
      let text;
      try {
        text = await nestedPaneText(ctx, ctx.rootPaneId, "visible");
      } catch (error) {
        return {
          done: false,
          observationError: error?.message ?? String(error),
        };
      }
      let snapshots;
      let treeEvents = 0;
      try {
        snapshots = await readSnapshots();
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (snapshots)
        treeEvents = countChiefTreeEvents(await readSnapshotContents(), treeEventsBefore);
      return {
        ...chiefTreeBranchTransition(text, snapshots, treeEventsBefore, treeEvents),
        evidence: {
          footer: chiefTreeFooter(text),
          treeEvents,
          treeEventsBefore,
        },
      };
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
  );
  if (transition.state === "summary-dialog") {
    await nestedPaneInput(ctx, ["pane", "send-keys", ctx.rootPaneId, "enter"]);
    await waitForEvidence(
      ctx,
      "chief-tree-branch-tree-snapshot",
      async () => {
        let snapshots;
        try {
          snapshots = await readSnapshots();
        } catch (error) {
          if (error.code === "ENOENT") return { done: false, observationError: error.message };
          throw error;
        }
        const treeEvents = countChiefTreeEvents(await readSnapshotContents(), treeEventsBefore);
        const done = snapshots.has("tree") && treeEvents > transition.treeEvents;
        return {
          done,
          progress: { treeEvents, treeSnapshot: done },
          evidence: {
            treeEvents,
            treeEventsBeforeDialog: transition.treeEvents,
          },
        };
      },
      { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS },
    );
  }

  const snapshots = await awaitSnapshot("tree");
  ctx.chiefTreeProbeDiagnostics = Object.fromEntries(snapshots);
  const lead = snapshots.get("lead");
  const chief = snapshots.get("chief");
  const tree = snapshots.get("tree");
  assert.ok(lead && chief && tree, "chief-tree-probe: three snapshots required");
  assert.notDeepEqual(chief, lead, "Chief tools must differ from ordinary Lead tools");
  assert.deepEqual(tree, lead, "selecting the pre-Chief branch must restore ordinary Lead tools");

  const followup = "Reply exactly PI_HERDSMAN_CHIEF_TREE_FOLLOWUP.";
  await submitPaneCommand(ctx, ctx.rootPaneId, followup);
  await waitForEvidence(
    ctx,
    "chief-tree-follow-up",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      const done = !!(
        session && assistantResultForSession(session, followup, "PI_HERDSMAN_CHIEF_TREE_FOLLOWUP")
      );
      return {
        done,
        value: true,
        progress: {
          rootSessionBytes: session ? Buffer.byteLength(session.contents) : 0,
          resultFound: done,
        },
        evidence: session ? summarizeSession(session.contents) : null,
      };
    },
    { timeoutMs: Math.max(1, deadline - Date.now()), stallMs: MODEL_STALL_MS },
  );
}

async function runSupervisorAgentSmoke(ctx) {
  await waitForEvidence(
    ctx,
    "supervisor-agent-startup",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      return {
        done: !!session && session.contents.includes("PI_HERDSMAN_SUPERVISOR_AGENT_STARTUP"),
      };
    },
    { timeoutMs: 90_000, stallMs: MODEL_STALL_MS },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/smoke-tools lead");
  const leadBeforeChief = await waitForEvidence(
    ctx,
    "supervisor-agent-lead-before-snapshot",
    async () => {
      try {
        const snapshots = parseToolSnapshots(await readFile(ctx.chiefTreeResultFile, "utf8"));
        return { done: snapshots.has("lead"), value: snapshots.get("lead") };
      } catch (error) {
        if (error.code === "ENOENT") return { done: false };
        throw error;
      }
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
  );
  await submitPaneCommand(ctx, ctx.rootPaneId, "/chief");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Chief mode active.",
    "--timeout",
    "15000",
  ]);
  await submitPaneCommand(ctx, ctx.rootPaneId, "/smoke-tools chief");
  const chiefTools = await waitForEvidence(
    ctx,
    "supervisor-agent-chief-tool-snapshot",
    async () => {
      try {
        const snapshots = parseToolSnapshots(await readFile(ctx.chiefTreeResultFile, "utf8"));
        return { done: snapshots.has("chief"), value: snapshots.get("chief") };
      } catch (error) {
        if (error.code === "ENOENT") return { done: false };
        throw error;
      }
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
  );
  for (const tool of [
    "list_staff",
    "inspect_staff",
    "read_staff_transcript",
    "message_staff",
    "list_agents",
    "delegate_agent",
    "resume_agent",
  ])
    assert.ok(chiefTools.includes(tool), `Chief tool snapshot missing ${tool}`);
  for (const tool of [
    "delegate_work",
    "resume_work",
    "stop_lead",
    "remove_worktree",
    "message_manager",
    "list_peers",
    "message_peer",
  ])
    assert.ok(!chiefTools.includes(tool), `Chief tool snapshot unexpectedly includes ${tool}`);
  assert.notDeepEqual(
    chiefTools,
    leadBeforeChief,
    "Chief tool snapshot did not transition from ordinary Lead tools",
  );
  const prompt =
    "SMOKE_SUPERVISOR_AGENT_DELEGATE: start the explicitly allowed Agent and wait for its result.";
  await submitPaneCommand(ctx, ctx.rootPaneId, prompt);
  const mailboxRoot = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
  const timelineStartedAt = Date.now();
  const mailboxPreviouslySeen = new Map();
  const sampleHandoffTimeline = async (session, requestId, childSessionId, listed) => {
    const entries = sessionEntries(session.contents);
    const ownerSessionId = entries.find((entry) => entry.type === "session")?.id;
    const now = Date.now();
    const current = new Map();
    try {
      const dirs = await readdir(mailboxRoot, { withFileTypes: true });
      for (const dir of dirs.slice(0, 256)) {
        if (!dir.isDirectory() || !/^[0-9a-f]{32}$/.test(dir.name)) continue;
        const mailbox = join(mailboxRoot, dir.name);
        let state = null;
        let statePresent = false;
        try {
          const path = join(mailbox, "state.json");
          const stat = await lstat(path);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 64 * 1024) {
            state = JSON.parse(await readFile(path, "utf8"));
            statePresent = true;
          }
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        if (
          state?.agentLabel !== "smoke-supervisor-agent" &&
          !state?.completedRequestId &&
          !state?.activeRequestId
        )
          continue;
        let result = null;
        let resultPresent = false;
        try {
          const path = join(mailbox, `result-${requestId}.json`);
          const stat = await lstat(path);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 64 * 1024) {
            result = JSON.parse(await readFile(path, "utf8"));
            resultPresent = true;
          }
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const matches =
          !!state &&
          state.ownerSessionId === ownerSessionId &&
          state.agentLabel === "smoke-supervisor-agent" &&
          state.piSessionId === childSessionId;
        if (!matches && !resultPresent) continue;
        const sample = {
          mailbox: dir.name,
          matchesOwnerAgentSession: matches,
          statePresent,
          state: state
            ? {
                version: state.version,
                runId: state.runId,
                ownerSessionId: state.ownerSessionId,
                workspaceId: state.workspaceId,
                agentLabel: state.agentLabel,
                paneId: state.paneId,
                piSessionId: state.piSessionId,
                activeRequestId: state.activeRequestId,
                completedRequestId: state.completedRequestId,
                resultError: state.resultError,
                lastAck: state.lastAck,
                updatedAt: state.updatedAt,
              }
            : null,
          resultPresent,
          result: result
            ? {
                runId: result.runId,
                requestId: result.requestId,
                ownerSessionId: result.ownerSessionId,
                workspaceId: result.workspaceId,
                agentLabel: result.agentLabel,
                paneId: result.paneId,
                status: result.status,
                text: typeof result.text === "string" ? result.text.slice(0, 1200) : null,
                error: result.error,
                completedAt: result.completedAt,
              }
            : null,
        };
        current.set(dir.name, sample);
      }
    } catch (error) {
      ctx.supervisorAgentTimeline ??= {
        startedAt: new Date(timelineStartedAt).toISOString(),
        events: [],
      };
      ctx.supervisorAgentTimeline.mailboxScanError = String(error?.message ?? error).slice(0, 500);
    }
    ctx.supervisorAgentTimeline ??= {
      startedAt: new Date(timelineStartedAt).toISOString(),
      events: [],
    };
    const timeline = ctx.supervisorAgentTimeline;
    for (const [dir, sample] of current) {
      const previous = mailboxPreviouslySeen.get(dir);
      const serialized = JSON.stringify(sample);
      if (serialized !== previous?.serialized && timeline.events.length < 64)
        timeline.events.push({
          at: new Date(now).toISOString(),
          elapsedMs: now - timelineStartedAt,
          type: previous ? "mailbox-change" : "mailbox-first-seen",
          ...sample,
        });
      mailboxPreviouslySeen.set(dir, { serialized });
    }
    for (const dir of mailboxPreviouslySeen.keys()) {
      if (!current.has(dir) && timeline.events.length < 64) {
        timeline.events.push({
          at: new Date(now).toISOString(),
          elapsedMs: now - timelineStartedAt,
          type: "mailbox-disappeared",
          mailbox: dir,
        });
        mailboxPreviouslySeen.delete(dir);
      }
    }
    const delivered = entries.find((entry) => {
      const message = entry.type === "custom_message" ? entry : entry.message;
      return supervisorAgentCompletionMatches(message, requestId, childSessionId);
    });
    timeline.requestId = requestId;
    timeline.childSessionId = childSessionId;
    timeline.mailboxesPresent = [...current.values()];
    timeline.rootSessionPath = session.path;
    timeline.rootTail = entries
      .filter((entry) => entry.type === "message")
      .slice(-12)
      .map(({ message = {} }) => ({
        role: message.role ?? null,
        toolName: message.toolName ?? null,
        toolCallId: message.toolCallId ?? null,
        isError: message.isError ?? null,
        stopReason: message.stopReason ?? null,
        errorMessage:
          typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 500) : null,
        details: message.details
          ? {
              requestId: message.details.requestId,
              agentLabel: message.details.agentLabel,
              agentDefinition: message.details.agentDefinition,
              piSessionId: message.details.piSessionId,
              status: message.details.status,
            }
          : null,
        text: messageText(message.content).slice(0, 1000),
      }));
    timeline.deliveredResultObserved = !!delivered;
    timeline.currentAgents = (listed.agents ?? []).map((agent) => ({
      paneId: agent.pane_id ?? null,
      status: agent.agent_status ?? null,
      session: agent.agent_session ?? null,
    }));
  };
  const delivered = await waitForEvidence(
    ctx,
    "supervisor-agent-result-delivery",
    async () => {
      const session = await rootSessionSnapshot(ctx);
      if (!session) return { done: false };
      const listed = await tryNestedCommand(ctx, ["agent", "list"]);
      if (!listed.ok) throw observationFailure(listed.error);
      const entries = sessionEntries(session.contents);
      const calls = entries.flatMap((entry, index) =>
        entry.type === "message" && entry.message?.role === "assistant"
          ? (entry.message.content ?? [])
              .filter(
                (part) =>
                  part.type === "toolCall" &&
                  part.name === "delegate_agent" &&
                  part.arguments?.label === "smoke-supervisor-agent",
              )
              .map((call) => ({ call, index }))
          : [],
      );
      for (const { call, index } of calls) {
        const resultIndex = entries.findIndex(
          (entry, i) =>
            i > index &&
            entry.type === "message" &&
            entry.message?.role === "toolResult" &&
            entry.message.toolName === "delegate_agent" &&
            entry.message.toolCallId === call.id &&
            !entry.message.isError,
        );
        const failed = entries.find(
          (entry, i) =>
            i > index &&
            entry.type === "message" &&
            entry.message?.role === "toolResult" &&
            entry.message.toolName === "delegate_agent" &&
            entry.message.toolCallId === call.id &&
            entry.message.isError,
        );
        if (failed)
          throw new Error(
            `Supervisor Agent assignment failed: ${messageText(failed.message.content)}`,
          );
        if (resultIndex < 0) continue;
        const assignmentResult = messageText(entries[resultIndex].message.content);
        const childSessionId = assignmentResult.match(/^Session: ([^\n]+)$/m)?.[1];
        const requestId = assignmentResult.match(/^Request: ([^\n]+)$/m)?.[1];
        if (!childSessionId || !requestId)
          throw new Error("Supervisor Agent assignment result omitted session/request identity");
        const handoffIndex = entries.findIndex(
          (entry, i) =>
            i > resultIndex && supervisorAgentCompletionMatches(entry, requestId, childSessionId),
        );
        await sampleHandoffTimeline(session, requestId, childSessionId, listed.value);
        const handoff = handoffIndex >= 0 ? entries[handoffIndex] : null;
        const completion =
          handoffIndex >= 0 &&
          entries
            .slice(handoffIndex + 1)
            .some(
              (entry) =>
                entry.type === "message" &&
                entry.message?.role === "assistant" &&
                messageText(entry.message.content).includes(
                  "PI_HERDSMAN_SUPERVISOR_AGENT_DELIVERED",
                ),
            );
        if (
          handoff &&
          supervisorAgentCompletionMatches(handoff, requestId, childSessionId) &&
          completion
        ) {
          ctx.supervisorAgentEvidence = {
            delivered: true,
            completionMarkerObserved: completion,
          };
          return { done: true, value: session };
        }
      }
      return {
        done: false,
        progress: {
          calls: calls.length,
          agents: (listed.value.agents ?? []).map(({ pane_id, agent_status, agent_session }) => ({
            pane_id,
            agent_status,
            sessionKind: agent_session?.kind,
          })),
        },
      };
    },
    { timeoutMs: 60_000, stallMs: 30_000 },
  );
  assert.ok(delivered);
  await submitPaneCommand(ctx, ctx.rootPaneId, "/chief-leave");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Leave chief mode?",
    "--timeout",
    "15000",
  ]);
  await submitPaneCommand(ctx, ctx.rootPaneId, "y");
  await nestedCommand(ctx, [
    "pane",
    "wait-output",
    ctx.rootPaneId,
    "--match",
    "Lead execution: flexible",
    "--timeout",
    "15000",
  ]);
  await submitPaneCommand(ctx, ctx.rootPaneId, "/smoke-tools lead-after");
  const snapshots = await waitForEvidence(
    ctx,
    "supervisor-agent-lead-tool-snapshot",
    async () => {
      try {
        const current = parseToolSnapshots(await readFile(ctx.chiefTreeResultFile, "utf8"));
        return { done: current.has("lead-after"), value: current };
      } catch (error) {
        if (error.code === "ENOENT") return { done: false };
        throw error;
      }
    },
    { timeoutMs: 15_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
  );
  assert.ok(
    snapshots.has("lead-after"),
    "ordinary Lead tool snapshot missing after Chief transition",
  );
  assert.deepEqual(
    snapshots.get("lead-after"),
    leadBeforeChief,
    "Chief leave did not restore the ordinary Lead tool snapshot",
  );
}

async function prepareSupervisorAgent(ctx) {
  const definitions = join(ctx.rootCwd, ".pi", "agents");
  await mkdir(definitions, { recursive: true });
  await writeFile(
    join(definitions, "smoke-agent.md"),
    `---\nname: smoke-agent\nmodel: smoke-faux/supervisor-agent\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\nReturn the requested completion marker.\n`,
  );
  const globalRoleProfiles = join(ctx.paths.piAgent, "coordinators");
  await mkdir(globalRoleProfiles, { recursive: true });
  await writeFile(
    join(globalRoleProfiles, "chief.md"),
    "---\nname: chief\nagents: [smoke-agent]\n---\n",
  );
}

export function descendantCleanupStatus(
  inspection,
  previouslyVerified,
  isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code !== "ESRCH";
    }
  },
) {
  const verified = new Map(previouslyVerified);
  for (const item of inspection.verified)
    verified.set(item.pid, { paneId: item.paneId, pid: item.pid });
  const live = [...verified.values()].filter(({ pid }) => isPidAlive(pid));
  const livePaneIds = new Set(inspection.paneIds);
  const unresolved = inspection.unresolved.filter(({ paneId }) => livePaneIds.has(paneId));
  return {
    done: live.length === 0 && unresolved.length === 0,
    live,
    unresolved,
    verified,
  };
}

async function waitForDescendantsToExit(ctx) {
  const previouslyVerified = new Map();
  await waitForEvidence(
    ctx,
    "descendant-cleanup",
    async () => {
      const inspection = await inspectCandidateProcesses(ctx);
      const status = descendantCleanupStatus(inspection, previouslyVerified);
      for (const [pid, item] of status.verified) previouslyVerified.set(pid, item);
      return {
        done: status.done,
        progress: {
          live: status.live.map(({ paneId, pid }) => `${paneId}:${pid}`).sort(),
          unresolved: status.unresolved.map(({ paneId }) => paneId).sort(),
        },
        evidence: inspection.records.slice(-20),
      };
    },
    { timeoutMs: 60_000, stallMs: CONTROL_STALL_MS, pollMs: 500 },
  );
}

export async function verifyParentShutdown(
  parent,
  { stop, waitForExit, status },
  diagnostics = {},
) {
  const terminalState = () => ({
    exitCode: parent.server?.exitCode ?? null,
    signalCode: parent.server?.signalCode ?? null,
  });
  const childExited = () =>
    Boolean(parent.exit) ||
    (parent.server?.exitCode !== null && parent.server?.exitCode !== undefined) ||
    (parent.server?.signalCode !== null && parent.server?.signalCode !== undefined);
  const signalName = (signal) =>
    ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGABRT", "SIGQUIT"].includes(signal)
      ? signal
      : null;
  const exitedBeforeStop = childExited();
  diagnostics.child = {
    exitObservedBeforeStop: Boolean(parent.exit),
    ...terminalState(),
  };
  let stopError;
  try {
    const result = await stop();
    diagnostics.stop = {
      completed: true,
      exitCode: Number.isInteger(result?.code) ? result.code : null,
      signal: signalName(result?.signal),
    };
  } catch (error) {
    stopError = error;
    diagnostics.stop = {
      completed: false,
      exitCode: Number.isInteger(error?.code) ? error.code : null,
      errorCode: "COMMAND_FAILED",
    };
  }
  let exitError;
  try {
    await waitForExit();
  } catch (error) {
    exitError = error;
  }
  if (!exitError && !childExited())
    exitError = new Error("owned child exit event was not observed");
  diagnostics.child.exitObservedAfterStop ??= Boolean(parent.exit);
  Object.assign(diagnostics.child, terminalState());
  let serverStopped = false;
  let statusError;
  try {
    const observed = await status();
    serverStopped = observed?.server?.running === false;
    diagnostics.namedServer = {
      verified: typeof observed?.server?.running === "boolean",
      running: typeof observed?.server?.running === "boolean" ? observed.server.running : null,
    };
  } catch (error) {
    statusError = error;
    diagnostics.namedServer = {
      verified: false,
      running: null,
      errorCode: "STATUS_UNAVAILABLE",
    };
  }
  const failures = [];
  if (exitedBeforeStop) failures.push("owned child exited before requested server shutdown");
  if (exitError) failures.push(`owned child did not exit: ${exitError.message}`);
  if (statusError || !serverStopped)
    failures.push(
      `named Herdr server stop not verified${statusError ? `: ${statusError.message}` : ""}`,
    );
  if (stopError && (exitError || !serverStopped))
    failures.push(`named Herdr server stop command failed: ${stopError.message}`);
  return failures;
}

export async function collectDiagnostics(
  ctx,
  owned,
  failure,
  {
    execute = run,
    observe = tryHerdr,
    snapshot = (context, ownerSessionId) =>
      ownerSessionId ? exactIsolatedSession(context, ownerSessionId) : rootSessionSnapshot(context),
    expectedLabel,
  } = {},
) {
  const diagnostics = {};
  const env = nestedControlEnv(process.env, ctx.paths, ctx.sessionName);
  diagnostics.chiefTreeProbe = ctx.chiefTreeProbeDiagnostics ?? null;
  diagnostics.managerRecovery = ctx.managerRecovery ?? null;
  diagnostics.terminalFailure = ctx.terminalFailure ?? null;
  diagnostics.continuationSession = ctx.continuationSessionEvidence ?? null;
  diagnostics.failure = failure?.smoke ?? null;
  diagnostics.stage = ctx.stage ?? null;
  diagnostics.preflight = ctx.preflight ?? null;
  const [agents, panes, rootSession, rootPane, hostPane] = await Promise.allSettled([
    observe(["agent", "list"], { env, timeout: OBSERVATION_TIMEOUT_MS }),
    observe(["pane", "list"], { env, timeout: OBSERVATION_TIMEOUT_MS }),
    snapshot(
      ctx,
      ctx.scenario === "chief-manager" && ctx.stage === "chief-manager-delegate-first"
        ? ctx.chiefManagerDelegationIdentity?.managerSessionId
        : undefined,
    ),
    ctx.rootPaneId
      ? execute(
          "herdr",
          ["pane", "read", ctx.rootPaneId, "--source", "recent-unwrapped", "--lines", "120"],
          { env, timeout: OBSERVATION_TIMEOUT_MS },
        )
      : null,
    owned.hostPaneId ? readParentHostPane(ctx, owned.hostPaneId, execute) : null,
  ]);
  diagnostics.agents =
    agents.status === "fulfilled" ? agents.value : { ok: false, error: agents.reason?.message };
  diagnostics.panes =
    panes.status === "fulfilled" ? panes.value : { ok: false, error: panes.reason?.message };
  diagnostics.observedCoreProcesses = ctx.coreProcessEvidence ?? [];
  diagnostics.coreProcessDiagnostics = ctx.coreProcessDiagnostics ?? [];
  const paneIds = diagnostics.panes.ok ? listedPanes(diagnostics.panes.value) : [];
  diagnostics.processes = await bestEffortProcessDiagnostics(
    paneIds,
    ctx.rootPaneId,
    async (paneId) => {
      const result = await observe(["pane", "process-info", "--pane", paneId], {
        env,
        timeout: OBSERVATION_TIMEOUT_MS,
      });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    ctx.candidateExtension,
    ctx.herdrStateExtension,
  );
  try {
    const session = rootSession.status === "fulfilled" ? rootSession.value : null;
    diagnostics.rootSession = session
      ? {
          path: session.path,
          status: session.status,
          ...summarizeSession(session.contents),
          gracefulResumeCalls: ctx.managerRecovery?.resumePrompt
            ? managerRecoveryResumeDiagnostics(session.contents, ctx.managerRecovery.resumePrompt)
            : null,
        }
      : { error: "no saved root Pi session was available" };
  } catch (error) {
    diagnostics.rootSession = { error: error.message };
  }
  if (ctx.scenario === "herdr-tui") {
    try {
      if (rootSession.status === "fulfilled" && rootSession.value) {
        const coreEvidence = await coreNestedDelegationDiagnostics(ctx, rootSession.value.contents);
        diagnostics.coreDelegation = coreEvidence.coreDelegation;
        diagnostics.coreHandoff = coreEvidence.coreHandoff;
      } else {
        diagnostics.coreDelegation = {
          firstUnverifiedBoundary: "root_session_unavailable",
        };
      }
    } catch {
      diagnostics.coreDelegation = {
        firstUnverifiedBoundary: "observation_failed",
      };
    }
  }
  if (ctx.scenario === "supervisor-agent") {
    const session = rootSession.status === "fulfilled" ? rootSession.value : null;
    const entries = session ? sessionEntries(session.contents) : [];
    const calls = entries.flatMap((entry, index) =>
      entry.type === "message" && entry.message?.role === "assistant"
        ? (entry.message.content ?? [])
            .filter(
              (part) =>
                part.type === "toolCall" &&
                part.name === "delegate_agent" &&
                part.arguments?.label === "smoke-supervisor-agent",
            )
            .map((call) => ({ call, index }))
        : [],
    );
    diagnostics.supervisorAgent = {
      rootSessionPath: session?.path ?? null,
      liveTimeline: ctx.supervisorAgentTimeline ?? null,
      assignments: calls.map(({ call, index }) => {
        const result = entries.find(
          (entry, resultIndex) =>
            resultIndex > index &&
            entry.type === "message" &&
            entry.message?.role === "toolResult" &&
            entry.message.toolName === "delegate_agent" &&
            entry.message.toolCallId === call.id,
        )?.message;
        return {
          toolCallId: call.id,
          arguments: call.arguments,
          outcome: result ? (result.isError ? "error" : "success") : "pending",
          result: result ? messageText(result.content).slice(0, 2000) : null,
        };
      }),
    };
    const latestAssignment = diagnostics.supervisorAgent.assignments.at(-1);
    const childSessionId = latestAssignment?.result?.match(/^Session: ([^\n]+)/m)?.[1];
    const requestId = latestAssignment?.result?.match(/^Request: ([^\n]+)/m)?.[1];
    diagnostics.supervisorAgent.childSessionId = childSessionId ?? null;
    diagnostics.supervisorAgent.requestId = requestId ?? null;
    const rootEntries = entries.filter((entry) => entry.type === "message");
    const assignmentEntryIndex = calls.at(-1)?.index ?? 0;
    diagnostics.supervisorAgent.rootEntries = rootEntries
      .filter((entry) => entries.indexOf(entry) >= assignmentEntryIndex)
      .slice(-20)
      .map((entry) => {
        const message = entry.message ?? {};
        return {
          role: message.role ?? null,
          toolName: message.toolName ?? null,
          toolCallId: message.toolCallId ?? null,
          isError: message.isError ?? null,
          stopReason: message.stopReason ?? null,
          errorMessage:
            typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 1000) : null,
          calls: (Array.isArray(message.content) ? message.content : [])
            .filter((part) => part.type === "toolCall")
            .map((part) => ({
              id: part.id,
              name: part.name,
              arguments: part.arguments,
            })),
          text: messageText(message.content).slice(0, 2000),
        };
      });
    if (requestId && session) {
      const mailboxRoot = join(ctx.paths.piAgent, "pi-herdsman", "runtime", "mailboxes-v5");
      const mailboxEvidence = [];
      let mailboxDirectoriesScanned = 0;
      try {
        const dirs = await readdir(mailboxRoot, { withFileTypes: true });
        for (const dir of dirs.slice(0, 256)) {
          if (!dir.isDirectory() || !/^[0-9a-f]{32}$/.test(dir.name)) continue;
          mailboxDirectoriesScanned++;
          const path = join(mailboxRoot, dir.name);
          let state;
          try {
            const statePath = join(path, "state.json");
            const details = await lstat(statePath);
            if (!details.isFile() || details.isSymbolicLink() || details.size > 64 * 1024) continue;
            state = JSON.parse(await readFile(statePath, "utf8"));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            state = null;
          }
          let result = null;
          try {
            const resultPath = join(path, `result-${requestId}.json`);
            const details = await lstat(resultPath);
            if (details.isFile() && !details.isSymbolicLink() && details.size <= 64 * 1024)
              result = JSON.parse(await readFile(resultPath, "utf8"));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          const ownerSessionId = sessionEntries(session.contents).find(
            (entry) => entry.type === "session",
          )?.id;
          const stateMatches =
            !!state &&
            state.ownerSessionId === ownerSessionId &&
            state.agentLabel === latestAssignment?.arguments?.label &&
            [state.activeRequestId, state.completedRequestId].includes(requestId);
          if (stateMatches || result || state?.agentLabel === latestAssignment?.arguments?.label)
            mailboxEvidence.push({
              mailbox: dir.name,
              stateMatches,
              ownerMatches: state?.ownerSessionId === ownerSessionId,
              requestMatches: [state?.activeRequestId, state?.completedRequestId].includes(
                requestId,
              ),
              state,
              result,
            });
        }
      } catch (error) {
        if (error.code !== "ENOENT")
          diagnostics.supervisorAgent.mailboxError = String(error?.message ?? error).slice(0, 500);
      }
      diagnostics.supervisorAgent.mailboxDirectoriesScanned = mailboxDirectoriesScanned;
      diagnostics.supervisorAgent.mailboxes = mailboxEvidence;
    }
    if (childSessionId) {
      const records = diagnostics.agents.ok ? (diagnostics.agents.value?.agents ?? []) : [];
      let childRecord = records.find(
        (agent) =>
          agent.agent_session?.kind === "id" && agent.agent_session.value === childSessionId,
      );
      if (!childRecord) {
        for (const agent of records) {
          if (agent.agent_session?.kind !== "path") continue;
          const details = await isolatedSessionDetails(ctx, agent);
          if (details?.id === childSessionId) {
            childRecord = agent;
            break;
          }
        }
      }
      diagnostics.supervisorAgent.childAgent = childRecord
        ? {
            paneId: childRecord.pane_id ?? null,
            status: childRecord.agent_status ?? null,
            sessionIdentity: childRecord.agent_session ?? null,
          }
        : null;
      let childSession;
      try {
        childSession = await exactIsolatedSession(ctx, childSessionId);
      } catch (error) {
        diagnostics.supervisorAgent.childSessionError = String(error?.message ?? error).slice(
          0,
          500,
        );
      }
      diagnostics.supervisorAgent.childSession = childSession
        ? {
            path: childSession.path,
            ...summarizeSession(childSession.contents),
          }
        : null;
      const childPaneId = childRecord?.pane_id;
      if (childPaneId) {
        const [terminal, processes] = await Promise.allSettled([
          execute(
            "herdr",
            ["pane", "read", childPaneId, "--source", "recent-unwrapped", "--lines", "100"],
            { env, timeout: OBSERVATION_TIMEOUT_MS },
          ),
          observe(["pane", "process-info", "--pane", childPaneId], {
            env,
            timeout: OBSERVATION_TIMEOUT_MS,
          }),
        ]);
        diagnostics.supervisorAgent.childTerminal =
          terminal.status === "fulfilled"
            ? terminal.value.stdout.slice(-12_000)
            : String(terminal.reason?.message ?? terminal.reason).slice(0, 500);
        diagnostics.supervisorAgent.childProcesses =
          processes.status === "fulfilled" && processes.value.ok
            ? await bestEffortProcessDiagnostics(
                [childPaneId],
                ctx.rootPaneId,
                async () => processes.value.value,
                ctx.candidateExtension,
                ctx.herdrStateExtension,
              )
            : {
                error:
                  processes.status === "rejected"
                    ? String(processes.reason?.message ?? processes.reason).slice(0, 500)
                    : processes.value.error,
              };
      } else {
        diagnostics.supervisorAgent.childTerminal = null;
        diagnostics.supervisorAgent.childProcesses = null;
      }
    }
  }
  diagnostics.root =
    rootPane.status === "fulfilled"
      ? rootPane.value.stdout.slice(-20_000)
      : { error: rootPane.reason?.message ?? null };
  diagnostics.host =
    hostPane.status === "fulfilled"
      ? hostPane.value.stdout.slice(-12_000)
      : { error: hostPane.reason?.message ?? null };
  const knownDescendants = [
    ...new Set(
      [
        ...(ctx.coreProcessEvidence ?? []).map((item) => item.paneId),
        ctx.continuationFirstPaneId,
        ctx.continuationSecondPaneId,
        ctx.managerRecovery?.paneId,
      ].filter((id) => id && id !== ctx.rootPaneId && id !== owned.hostPaneId),
    ),
  ].slice(0, 4);
  const descendantReads = await Promise.allSettled(
    knownDescendants.map((paneId) =>
      execute("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "80"], {
        env,
        timeout: OBSERVATION_TIMEOUT_MS,
      }),
    ),
  );
  diagnostics.descendants = descendantReads.map((entry, index) =>
    entry.status === "fulfilled"
      ? {
          paneId: knownDescendants[index],
          output: entry.value.stdout.slice(-12_000),
        }
      : { paneId: knownDescendants[index], error: entry.reason?.message },
  );
  try {
    const serialized = JSON.stringify({
      stage: diagnostics.stage,
      failureCode: diagnostics.failure?.code ?? null,
      agentsObserved: diagnostics.agents?.ok
        ? (diagnostics.agents.value?.agents?.length ?? 0)
        : null,
      panesObserved: diagnostics.panes?.ok ? (diagnostics.panes.value?.panes?.length ?? 0) : null,
      candidateProcessesObserved: Array.isArray(diagnostics.processes)
        ? diagnostics.processes.filter((record) => record.processMatch).length
        : null,
      rootSessionObserved: !diagnostics.rootSession?.error,

      ...(diagnostics.coreDelegation
        ? {
            coreDelegation: sanitizedCoreDelegation(diagnostics.coreDelegation),
          }
        : {}),
    });
    console.error(`diagnostics: ${serialized}`);
  } catch {
    console.error("diagnostics: collection failed");
  }
  return {
    stage: diagnostics.stage,
    agentsObserved: diagnostics.agents?.ok ? (diagnostics.agents.value?.agents?.length ?? 0) : null,
    panesObserved: diagnostics.panes?.ok ? (diagnostics.panes.value?.panes?.length ?? 0) : null,
    rootSessionObserved: Boolean(diagnostics.rootSession && !diagnostics.rootSession.error),
    ...(ctx.scenario === "continuation" || ctx.scenario === "chief-manager"
      ? {
          rootDelegation:
            rootSession.status === "fulfilled" && rootSession.value
              ? rootDelegationDiagnostics(rootSession.value.contents, expectedLabel)
              : null,
        }
      : {}),
    ...(diagnostics.coreDelegation
      ? {
          coreDelegation: sanitizedCoreDelegation(diagnostics.coreDelegation),
        }
      : {}),
    ...(diagnostics.coreHandoff
      ? { coreHandoff: sanitizedCoreHandoff(diagnostics.coreHandoff) }
      : {}),
    candidateProcessesObserved: Array.isArray(diagnostics.processes)
      ? diagnostics.processes.filter((record) => record.processMatch).length
      : null,
    ...(diagnostics.supervisorAgent
      ? {
          supervisorAgent: {
            assignmentsObserved: diagnostics.supervisorAgent.assignments.length,
            childSessionObserved: Boolean(diagnostics.supervisorAgent.childSession),
            matchingMailboxes:
              diagnostics.supervisorAgent.mailboxes?.filter((item) => item.stateMatches).length ??
              0,
          },
        }
      : {}),
  };
}

export async function bestEffortDiagnostics(ctx, collect) {
  try {
    return await collect();
  } catch {
    return { stage: ctx.stage ?? null, collectionFailed: true };
  }
}

export async function cleanup(
  paths,
  owned,
  ctx,
  {
    runCommand = run,
    herdrCommand = herdr,
    tryHerdrCommand = tryHerdr,
    remove = rm,
    removeFile = unlink,
    sleepFor = sleep,
  } = {},
) {
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
  const remainingTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("smoke cleanup deadline exhausted");
    return Math.min(OBSERVATION_TIMEOUT_MS, remaining);
  };
  const cleanupRun = (file, args, options = {}) =>
    runCommand(file, args, { ...options, timeout: remainingTimeout() });
  const cleanupHerdr = (args, options = {}) =>
    herdrCommand(args, { ...options, timeout: remainingTimeout() });
  const failures = [];
  const cleanupFailureCategories = new Set();
  const recordCleanupFailure = (category, message) => {
    cleanupFailureCategories.add(category);
    failures.push(message);
  };
  try {
    await removeFile(paths.authLink);
  } catch (error) {
    if (error.code !== "ENOENT")
      recordCleanupFailure("auth_symlink", `auth symlink: ${error.message}`);
  }
  if (owned.managerBranch) {
    let managerWorktreeSafe = true;
    try {
      assert.equal(owned.managerBranch, ctx.managerRecovery?.branch ?? ctx.terminalFailure?.branch);
      const listed = await cleanupHerdr(["worktree", "list", "--workspace", ctx.rootWorkspaceId], {
        env: nestedControlEnv(process.env, paths, owned.sessionName),
      });
      if (!Array.isArray(listed.worktrees))
        throw new Error("Herdr worktree topology is unavailable");
      const worktrees = listed.worktrees;
      const cleanupTopology = worktrees.map((item) =>
        owned.managerBranch === item.branch &&
        typeof item.path !== "string" &&
        typeof item.worktree_path !== "string" &&
        typeof owned.managerWorktreePath === "string"
          ? { ...item, path: owned.managerWorktreePath }
          : item,
      );
      const target = managerCleanupTarget(
        cleanupTopology,
        owned.managerBranch,
        owned.managerWorktreePath,
        owned.managerWorkspaceId,
        owned.managerWorktreeRetirementRequested === true,
      );
      if (target) {
        const env = nestedControlEnv(process.env, paths, owned.sessionName);
        await cleanupHerdr(["worktree", "remove", "--workspace", target.open_workspace_id], {
          env,
        });
      }
    } catch (error) {
      managerWorktreeSafe = false;
      recordCleanupFailure(
        "manager_worktree",
        `manager worktree ${owned.managerWorkspaceId ?? owned.managerBranch}: ${error.message}`,
      );
    }
    if (managerWorktreeSafe) {
      try {
        assert.equal(
          owned.managerBranch,
          ctx.managerRecovery?.branch ?? ctx.terminalFailure?.branch,
        );
        await deleteBranchIfPresent(
          owned.managerBranch,
          cleanupRun,
          ctx.primaryCheckoutPath ?? repoRoot,
        );
      } catch (error) {
        recordCleanupFailure(
          "manager_branch",
          `manager branch ${owned.managerBranch}: ${error.message}`,
        );
      }
    }
  }
  if (owned.sessionName) {
    const env = nestedControlEnv(process.env, paths, owned.sessionName);
    let deleted = false;
    try {
      await tryHerdrCommand(["session", "stop", owned.sessionName, "--json"], {
        env,
        timeout: remainingTimeout(),
      });
      for (let i = 0; i < 3 && !deleted; i++) {
        const deletion = await tryHerdrCommand(["session", "delete", owned.sessionName, "--json"], {
          env,
          timeout: remainingTimeout(),
        });
        const sessions = await tryHerdrCommand(["session", "list", "--json"], {
          env,
          timeout: remainingTimeout(),
        });
        if (!sessions.ok)
          throw new Error(`could not verify nested session deletion: ${sessions.error}`);
        const rows = sessions.value?.sessions;
        if (!Array.isArray(rows)) throw new Error("Herdr session list result is malformed");
        deleted = !rows.some((item) => item.name === owned.sessionName);
        if (!deletion.ok && !deleted)
          throw new Error(
            `session delete delivery is ambiguous; session still listed: ${deletion.error}`,
          );
        if (!deleted && i < 2) await sleepFor(Math.min(300, remainingTimeout()));
      }
    } catch (error) {
      recordCleanupFailure(
        "nested_session",
        `nested session cleanup ${owned.sessionName}: ${error.message}`,
      );
    }
    if (!deleted && !failures.some((item) => item.startsWith("nested session remains")))
      recordCleanupFailure(
        "nested_session",
        `nested session remains: ${owned.sessionName}; temp=${paths.root}`,
      );
  }
  if (owned.hostTabId) {
    try {
      await cleanupHerdr(["tab", "close", owned.hostTabId], {
        env: ctx.parentEnv,
      });
    } catch (error) {
      recordCleanupFailure("host_tab", `host tab ${owned.hostTabId}: ${error.message}`);
    }
  }
  if (owned.parent) {
    const parent = owned.parent;
    const parentDiagnostics = {
      child: { exitObservedBeforeStop: Boolean(parent.exit) },
    };
    ctx.parentCleanupDiagnostics = parentDiagnostics;
    if (parent.workspaceId) {
      try {
        await cleanupHerdr(["workspace", "close", parent.workspaceId], {
          env: parent.env,
        });
      } catch (error) {
        recordCleanupFailure(
          "parent_workspace",
          `parent workspace ${parent.workspaceId}: ${error.message}`,
        );
      }
    }
    const waitForParentExit = async (timeoutMs) => {
      if (parent.exit || parent.server.exitCode != null || parent.server.signalCode != null) return;
      await Promise.race([
        new Promise((resolve) => parent.server.once("exit", resolve)),
        sleepFor(timeoutMs).then(() => {
          throw new Error("owned child process did not exit");
        }),
      ]);
    };
    const parentFailures = await verifyParentShutdown(
      parent,
      {
        stop: () =>
          cleanupRun("herdr", ["--session", parent.name, "server", "stop"], {
            env: parent.env,
          }),
        waitForExit: async () => {
          try {
            await waitForParentExit(5_000);
            parentDiagnostics.child.waitAfterStop = "exited";
            parentDiagnostics.child.exitObservedAfterStop = Boolean(parent.exit);
          } catch {
            parentDiagnostics.child.waitAfterStop = "timeout";
            parentDiagnostics.child.exitObservedAfterStop = Boolean(parent.exit);
            parentDiagnostics.child.sigtermSent = parent.server.kill("SIGTERM");
            try {
              await waitForParentExit(3_000);
              parentDiagnostics.child.waitAfterSigterm = "exited";
            } catch {
              parentDiagnostics.child.waitAfterSigterm = "timeout";
            } finally {
              parentDiagnostics.child.exitObservedAfterSigterm = Boolean(parent.exit);
            }
            if (parentDiagnostics.child.waitAfterSigterm !== "exited") {
              parentDiagnostics.child.sigkillSent = parent.server.kill("SIGKILL");
              try {
                await waitForParentExit(2_000);
                parentDiagnostics.child.waitAfterSigkill = "exited";
              } catch (error) {
                parentDiagnostics.child.waitAfterSigkill = "timeout";
                throw error;
              } finally {
                parentDiagnostics.child.exitObservedAfterSigkill = Boolean(parent.exit);
              }
            }
          }
        },
        status: async () => {
          const result = await tryHerdrCommand(["status", "--json"], {
            env: parent.env,
            timeout: remainingTimeout(),
          });
          if (!result.ok) throw new Error(result.error);
          return result.value;
        },
      },
      parentDiagnostics,
    );
    parentDiagnostics.cleanupErrorCode = parentFailures.length
      ? "PARENT_SHUTDOWN_UNVERIFIED"
      : null;
    failures.push(...parentFailures.map((failure) => `parent ${parent.name}: ${failure}`));
  }
  const sessionMayRemain =
    owned.sessionName &&
    failures.some((item) => item.includes(owned.sessionName) && item.includes("cleanup"));
  if (!sessionMayRemain && !failures.length) {
    try {
      await remove(paths.root, { recursive: true, force: true });
    } catch (error) {
      recordCleanupFailure("temporary_state", `temporary state: ${error.message}`);
    }
  }
  ctx.cleanupErrorCode = failures.length
    ? (ctx.parentCleanupDiagnostics?.cleanupErrorCode ?? "CLEANUP_FAILED")
    : null;
  ctx.cleanupFailureCategories = [...cleanupFailureCategories].sort();
  return failures.length ? failures.join("\n") : null;
}

const CORE_DIAGNOSTIC_ENUMS = {
  delegation: ["accepted", "rejected", "unknown", "not_observed", "ambiguous"],
  session: ["observed", "not_observed", "unknown", "ambiguous", "observation_failed"],
  terminalResult: [
    "published",
    "delivered",
    "not_observed",
    "unknown",
    "ambiguous",
    "observation_failed",
  ],
  terminalStatus: ["completed", "failed", "unknown"],
  resultDelivered: ["observed", "not_observed", "unknown", "ambiguous"],
  firstUnverifiedBoundary: [
    "none_observed",
    "root_to_implementer",
    "implementer_session",
    "implementer_result_delivery",
    "implementer_to_scout",
    "scout_session",
    "scout_result_delivery",
    "root_completion",
    "root_session_unavailable",
    "observation_failed",
  ],
};

function sanitizedCoreDelegation(value) {
  const state = (object, field) =>
    CORE_DIAGNOSTIC_ENUMS[field].includes(object?.[field]) ? object[field] : "unknown";
  const edge = (object) => ({
    delegation: state(object, "delegation"),
    session: state(object, "session"),
    terminalResult: state(object, "terminalResult"),
    terminalStatus: state(object, "terminalStatus"),
    resultDelivered: state(object, "resultDelivered"),
  });
  return {
    rootToImplementer: edge(value?.rootToImplementer),
    implementerToScout: edge(value?.implementerToScout),
    rootCompletionMarker:
      typeof value?.rootCompletionMarker === "boolean" ? value.rootCompletionMarker : null,
    firstUnverifiedBoundary: CORE_DIAGNOSTIC_ENUMS.firstUnverifiedBoundary.includes(
      value?.firstUnverifiedBoundary,
    )
      ? value.firstUnverifiedBoundary
      : "observation_failed",
  };
}

function sanitizedCoreHandoff(value) {
  if (!value || typeof value !== "object") return null;
  const id = (input) =>
    typeof input === "string" && input.length <= 256 && /^[A-Za-z0-9._:-]+$/u.test(input)
      ? input
      : null;
  const request = (input) =>
    typeof input === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input)
      ? input
      : null;
  const semantic = (input) =>
    typeof input === "string" && /^result:[a-z][a-z0-9_-]{0,31}#[1-9][0-9]*$/u.test(input)
      ? input
      : null;
  const canonical = (input) =>
    typeof input === "string" &&
    /^result:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input)
      ? input
      : null;
  const path = (input) =>
    typeof input === "string" &&
    !isAbsolute(input) &&
    input.length <= 1024 &&
    !/[\r\n]/u.test(input) &&
    !input.split(sep).includes("..")
      ? input
      : null;
  const bindings = (input) =>
    Array.isArray(input)
      ? input.slice(0, 4).map((binding) => ({
          ref: semantic(binding?.ref),
          canonicalRef: canonical(binding?.canonicalRef),
        }))
      : [];
  const mailbox = (input) => ({
    candidates: Number.isSafeInteger(input?.candidates)
      ? Math.min(Math.max(input.candidates, 0), 256)
      : 0,
    stateMatches: input?.stateMatches === true,
    requestMatches: input?.requestMatches === true,
    resultMatches: input?.resultMatches === true,
    requestId: request(input?.requestId),
    runId: id(input?.runId),
    ownerSessionId: id(input?.ownerSessionId),
    workspaceId: id(input?.workspaceId),
    agentLabel: id(input?.agentLabel),
    paneId: id(input?.paneId),
    status: ["completed", "failed"].includes(input?.status) ? input.status : "unknown",
    errorCode: [
      "empty_result",
      "execution_error",
      "result_too_large",
      "write_failure",
      "aborted",
    ].includes(input?.errorCode)
      ? input.errorCode
      : null,
  });
  const identity = (input) => ({
    sessionId: id(input?.sessionId),
    sessionPath: path(input?.sessionPath),
    requestId: request(input?.requestId),
    mailbox: mailbox(input?.mailbox),
  });
  const reference = value.scoutReference ?? {};
  const artifact = reference.artifact ?? {};
  return {
    intermediate: identity(value.intermediate),
    scout: identity(value.scout),
    scoutReference: {
      ref: semantic(reference.ref),
      canonicalRef: canonical(reference.canonicalRef),
      receiptCount: Number.isSafeInteger(reference.receiptCount)
        ? Math.min(Math.max(reference.receiptCount, 0), 256)
        : 0,
      receiptIndex: Number.isSafeInteger(reference.receiptIndex) ? reference.receiptIndex : null,
      receiptMatches: reference.receiptMatches === true,
      referenceMatches: reference.referenceMatches === true,
      artifact: {
        path: path(artifact.path),
        exists: artifact.exists === true,
        readableUtf8: artifact.readableUtf8 === true,
        bytes: Number.isSafeInteger(artifact.bytes) ? artifact.bytes : null,
        error: [
          "not_observed",
          "missing",
          "invalid_file",
          "too_large",
          "unreadable",
          null,
        ].includes(artifact.error)
          ? artifact.error
          : "unreadable",
      },
      valid: reference.valid === true,
    },
    attachHandoff: {
      callCount: Number.isSafeInteger(value.attachHandoff?.callCount)
        ? Math.min(Math.max(value.attachHandoff.callCount, 0), 256)
        : 0,
      calls: Array.isArray(value.attachHandoff?.calls)
        ? value.attachHandoff.calls.slice(0, 4).map((call) => ({
            index: Number.isSafeInteger(call.index) ? call.index : null,
            callId: id(call.callId),
            files: Array.isArray(call.files) ? call.files.slice(0, 4).map(semantic) : [],
            resultCount: Number.isSafeInteger(call.resultCount)
              ? Math.min(Math.max(call.resultCount, 0), 256)
              : 0,
            results: Array.isArray(call.results)
              ? call.results.slice(0, 2).map((result) => ({
                  index: Number.isSafeInteger(result.index) ? result.index : null,
                  toolCallId: id(result.toolCallId),
                  isError: result.isError === true,
                  text:
                    typeof result.text === "string"
                      ? result.text
                          .replace(
                            /\b(api[-_ ]?key|token|secret|password)\b\s*[:=]\s*[^\s,;]+/giu,
                            "$1=<redacted>",
                          )
                          .replace(/\bBearer\s+\S+/giu, "Bearer <redacted>")
                          .replace(
                            /(?:\/Users\/|\/private\/|\/tmp\/|\/var\/|\/home\/)[^\s"'<>]+/gu,
                            "<path>",
                          )
                          .slice(0, 600)
                      : "",
                  details: {
                    assignmentRequestId: request(result.details?.assignmentRequestId),
                    runId: id(result.details?.runId),
                    ownerSessionId: id(result.details?.ownerSessionId),
                    workspaceId: id(result.details?.workspaceId),
                    agentLabel: id(result.details?.agentLabel),
                    paneId: id(result.details?.paneId),
                    piSessionId: id(result.details?.piSessionId),
                    errorCategory: STRUCTURED_TOOL_ERROR_CATEGORIES.has(
                      result.details?.errorCategory,
                    )
                      ? result.details.errorCategory
                      : null,
                    resultBindings: bindings(result.details?.resultBindings),
                  },
                }))
              : [],
          }))
        : [],
      selectionMatches: value.attachHandoff?.selectionMatches === true,
    },
    ownerImport: {
      receiptCount: Number.isSafeInteger(value.ownerImport?.receiptCount)
        ? Math.min(Math.max(value.ownerImport.receiptCount, 0), 256)
        : 0,
      status: ["completed", "failed"].includes(value.ownerImport?.status)
        ? value.ownerImport.status
        : "unknown",
      forwardableRefs: Array.isArray(value.ownerImport?.forwardableRefs)
        ? value.ownerImport.forwardableRefs.slice(0, 4).map(semantic)
        : [],
      importedBindings: bindings(value.ownerImport?.importedBindings),
      successfullyImported: value.ownerImport?.successfullyImported === true,
    },
    nextAgent: {
      sessionId: id(value.nextAgent?.sessionId),
      sessionPath: path(value.nextAgent?.sessionPath),
      requestId: request(value.nextAgent?.requestId),
      callCount: Number.isSafeInteger(value.nextAgent?.callCount)
        ? Math.min(Math.max(value.nextAgent.callCount, 0), 256)
        : 0,
      callId: id(value.nextAgent?.callId),
      files: Array.isArray(value.nextAgent?.files)
        ? value.nextAgent.files.slice(0, 4).map(semantic)
        : [],
      correlatedResultCount: Number.isSafeInteger(value.nextAgent?.correlatedResultCount)
        ? Math.min(Math.max(value.nextAgent.correlatedResultCount, 0), 256)
        : 0,
      assignmentMatches: value.nextAgent?.assignmentMatches === true,
      mailbox: mailbox(value.nextAgent?.mailbox),
      artifact: {
        ref: semantic(value.nextAgent?.artifact?.ref),
        canonicalRef: canonical(value.nextAgent?.artifact?.canonicalRef),
        attachmentCount: Number.isSafeInteger(value.nextAgent?.artifact?.attachmentCount)
          ? Math.min(Math.max(value.nextAgent.artifact.attachmentCount, 0), 256)
          : 0,
        received: value.nextAgent?.artifact?.received === true,
        attachedPackage: {
          name:
            typeof value.nextAgent?.artifact?.attachedPackage?.name === "string" &&
            /^[A-Za-z0-9@._+/-]{1,256}$/u.test(value.nextAgent.artifact.attachedPackage.name)
              ? value.nextAgent.artifact.attachedPackage.name
              : null,
          version:
            typeof value.nextAgent?.artifact?.attachedPackage?.version === "string" &&
            /^[A-Za-z0-9@._+/-]{1,256}$/u.test(value.nextAgent.artifact.attachedPackage.version)
              ? value.nextAgent.artifact.attachedPackage.version
              : null,
        },
        provenanceMatches: value.nextAgent?.artifact?.provenanceMatches === true,
        readback: {
          name:
            typeof value.nextAgent?.artifact?.readback?.name === "string" &&
            /^[A-Za-z0-9@._+/-]{1,256}$/u.test(value.nextAgent.artifact.readback.name)
              ? value.nextAgent.artifact.readback.name
              : null,
          version:
            typeof value.nextAgent?.artifact?.readback?.version === "string" &&
            /^[A-Za-z0-9@._+/-]{1,256}$/u.test(value.nextAgent.artifact.readback.version)
              ? value.nextAgent.artifact.readback.version
              : null,
        },
        responseMatchesArtifact: value.nextAgent?.artifact?.responseMatchesArtifact === true,
      },
    },
  };
}

function sanitizedFailureDiagnostics(value) {
  if (!value || typeof value !== "object") return null;
  const count = (input) =>
    Number.isSafeInteger(input) && input >= 0 ? Math.min(input, 256) : null;
  const root = value.rootDelegation;
  const supervisor = value.supervisorAgent;
  return {
    ...(typeof value.stage === "string" && /^[a-z0-9-]{1,80}$/u.test(value.stage)
      ? { stage: value.stage }
      : {}),
    agentsObserved: count(value.agentsObserved),
    panesObserved: count(value.panesObserved),
    rootSessionObserved:
      typeof value.rootSessionObserved === "boolean" ? value.rootSessionObserved : false,
    ...(root && typeof root === "object"
      ? {
          rootDelegation: {
            expectedLabelMatched:
              typeof root.expectedLabelMatched === "boolean" ? root.expectedLabelMatched : false,
            matchingResult: ["absent", "pending", "error", "success", "unknown"].includes(
              root.matchingResult,
            )
              ? root.matchingResult
              : "unknown",
            ...(STRUCTURED_TOOL_ERROR_CATEGORIES.has(root.errorCategory)
              ? { errorCategory: root.errorCategory }
              : {}),
            ...(AGENT_ACTION_DIAGNOSTIC_OUTCOMES.has(root.diagnosticOutcome)
              ? { diagnosticOutcome: root.diagnosticOutcome }
              : {}),
          },
        }
      : {}),
    ...(supervisor && typeof supervisor === "object"
      ? {
          supervisorAgent: {
            assignmentsObserved: count(supervisor.assignmentsObserved),
            childSessionObserved:
              typeof supervisor.childSessionObserved === "boolean"
                ? supervisor.childSessionObserved
                : false,
            matchingMailboxes: count(supervisor.matchingMailboxes),
          },
        }
      : {}),
    candidateProcessesObserved: count(value.candidateProcessesObserved),
    ...(value.coreDelegation
      ? { coreDelegation: sanitizedCoreDelegation(value.coreDelegation) }
      : {}),
    ...(value.coreHandoff ? { coreHandoff: sanitizedCoreHandoff(value.coreHandoff) } : {}),
  };
}

function sanitizedProcessRecords(records) {
  const pane = (value) => (typeof value === "string" && /^w\d+:p\d+$/u.test(value) ? value : null);
  const pid = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
  return records.slice(0, 10).map((record) => ({
    paneId: pane(record?.paneId),
    pid: pid(record?.pid),
    parentPid: pid(record?.parentPid),
    processName: ["pi", "node", "other"].includes(record?.processName) ? record.processName : null,
    processMatch: record?.processMatch === true,
    processMatchSource: matchSources.includes(record?.processMatchSource)
      ? record.processMatchSource
      : null,
    ...(["candidate-start", "core-gate"].includes(record?.stage)
      ? {
          stage: record.stage,
          argvPresent: record.argvPresent === true,
          argvLength:
            Number.isSafeInteger(record.argvLength) && record.argvLength >= 0
              ? Math.min(record.argvLength, 10000)
              : null,
          candidateExtensionArgMatch: record.candidateExtensionArgMatch === true,
          integrationExtensionArgMatch: record.integrationExtensionArgMatch === true,
          cmdlinePresent: record.cmdlinePresent === true,
        }
      : {}),
    error:
      record?.error == null
        ? null
        : record.error === "no foreground process records"
          ? record.error
          : "observation error",
  }));
}

export function sanitizedFailureEvidence(ctx, failure, outcome, cleanup, diagnostics) {
  const parent = ctx.owned?.parent;
  const smoke = failure?.error?.smoke;
  const smokeStage = smoke?.stage ?? ctx.stage;
  const pane = (value) => (typeof value === "string" && /^w\d+:p\d+$/u.test(value) ? value : null);
  const pid = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
  const observationError = (value) =>
    value == null ? null : value === "no foreground process records" ? value : "observation error";
  const coreObservation =
    ctx.scenario === "herdr-tui" && smoke?.stage === "herdr-tui-delegation"
      ? {
          verifiedProcesses: Array.isArray(smoke.lastProgress?.verifiedProcesses)
            ? smoke.lastProgress.verifiedProcesses.slice(0, 40).map((key) => {
                const [paneId, processId] = typeof key === "string" ? key.split("\0") : [];
                return { paneId: pane(paneId), pid: pid(Number(processId)) };
              })
            : null,
          processRecords: Array.isArray(smoke.lastEvidence?.processRecords)
            ? sanitizedProcessRecords(smoke.lastEvidence.processRecords)
            : null,
          lastNonemptyObservation: ctx.coreLastNonemptyObservation
            ? {
                elapsedMs:
                  typeof ctx.coreLastNonemptyObservation.elapsedMs === "number" &&
                  Number.isFinite(ctx.coreLastNonemptyObservation.elapsedMs)
                    ? Math.min(
                        Number.MAX_SAFE_INTEGER,
                        Math.max(0, ctx.coreLastNonemptyObservation.elapsedMs),
                      )
                    : null,
                processRecords: Array.isArray(ctx.coreLastNonemptyObservation.processRecords)
                  ? sanitizedProcessRecords(ctx.coreLastNonemptyObservation.processRecords)
                  : null,
              }
            : null,
          lastObservationError: observationError(smoke.lastObservationError),
          candidateStartRecords: ctx.coreCandidateStartRecords ?? null,
          gateRootObservation: ctx.coreGateRootObservation ?? null,
          correlation: ctx.coreCorrelation ?? null,
        }
      : null;
  const progress =
    failure?.error?.smoke?.stage === "terminal-failure-report"
      ? failure.error.smoke.lastProgress
      : null;
  const chiefManagerProgress =
    ctx.scenario === "chief-manager"
      ? {
          ...chiefManagerSuccessEvidence(ctx.chiefManagerDelegationProgress),
          promptDispatchAttempted:
            ctx.chiefManagerDelegationProgress?.promptDispatchAttempted ?? null,
          workingObserved: ctx.chiefManagerDelegationProgress?.workingObserved ?? null,
          promptObserved: ctx.chiefManagerDelegationProgress?.promptObserved ?? null,
          toolCallObserved: ctx.chiefManagerDelegationProgress?.toolCallObserved ?? null,
          toolResultObserved: ctx.chiefManagerDelegationProgress?.toolResultObserved ?? null,
          toolResultError: ctx.chiefManagerDelegationProgress?.toolResultError ?? null,
          handoffObserved: ctx.chiefManagerDelegationProgress?.handoffObserved ?? null,
          fauxInvocationObserved: ctx.chiefManagerInvocationObserved === true,
        }
      : null;
  const terminalFailureProgress = progress
    ? {
        requestCount: Number.isSafeInteger(progress.requestCount) ? progress.requestCount : null,
        settledCount: Number.isSafeInteger(progress.settledCount) ? progress.settledCount : null,
        settledNonAborted:
          typeof progress.settledNonAborted === "boolean" ? progress.settledNonAborted : null,
        finalError: typeof progress.finalError === "boolean" ? progress.finalError : null,
        partialObserved:
          typeof progress.partialObserved === "boolean" ? progress.partialObserved : null,
        leadToolCalls: Number.isSafeInteger(progress.leadToolCalls) ? progress.leadToolCalls : null,
        reportCount: Number.isSafeInteger(progress.reportCount) ? progress.reportCount : null,
        logicalReports: Number.isSafeInteger(progress.logicalReports)
          ? progress.logicalReports
          : null,
        actionable: typeof progress.actionable === "boolean" ? progress.actionable : null,
        managerResponded:
          typeof progress.managerResponded === "boolean" ? progress.managerResponded : null,
        settlementCallback: ["observed", "not_observed"].includes(progress.settlementCallback)
          ? progress.settlementCallback
          : "not_observed",
        settlementOutcome: ["aborted", "error", "completed", "other", "not_observed"].includes(
          progress.settlementOutcome,
        )
          ? progress.settlementOutcome
          : "not_observed",
        reportPending: ["observed", "not_observed"].includes(progress.reportPending)
          ? progress.reportPending
          : "not_observed",
        publicationAttempt: ["attempted", "not_attempted", "not_observed"].includes(
          progress.publicationAttempt,
        )
          ? progress.publicationAttempt
          : "not_observed",
        publicationOutcome: ["returned", "failed", "not_observed"].includes(
          progress.publicationOutcome,
        )
          ? progress.publicationOutcome
          : "not_observed",
        managerReceipt: ["observed", "not_observed"].includes(progress.managerReceipt)
          ? progress.managerReceipt
          : "not_observed",
        managerFollowup: ["observed", "not_observed"].includes(progress.managerFollowup)
          ? progress.managerFollowup
          : "not_observed",
      }
    : null;
  const managerProgress =
    failure?.error?.smoke?.stage === "manager-handoff-assignment"
      ? failure.error.smoke.lastProgress
      : null;
  const managerHandoffProgress = managerProgress
    ? {
        fauxSupervisorToolAvailability: ["not_offered", "not_observed"].includes(
          managerProgress.fauxSupervisorToolAvailability,
        )
          ? managerProgress.fauxSupervisorToolAvailability
          : "not_observed",
        expectedBranchWorktree: ["true", "false", "not_observed"].includes(
          managerProgress.expectedBranchWorktree,
        )
          ? managerProgress.expectedBranchWorktree
          : "not_observed",
        successfulCorrelatedDelegateProjectResult: ["true", "false", "not_observed"].includes(
          managerProgress.successfulCorrelatedDelegateProjectResult,
        )
          ? managerProgress.successfulCorrelatedDelegateProjectResult
          : "not_observed",
        assignmentIdentitySessionWorkspaceBranchMatch: ["true", "false", "not_observed"].includes(
          managerProgress.assignmentIdentitySessionWorkspaceBranchMatch,
        )
          ? managerProgress.assignmentIdentitySessionWorkspaceBranchMatch
          : "not_observed",
        matchedLead: ["true", "false", "not_observed", "not_yet_evaluated"].includes(
          managerProgress.matchedLead,
        )
          ? managerProgress.matchedLead
          : "not_yet_evaluated",
        candidateProcessCount:
          Number.isSafeInteger(managerProgress.candidateProcessCount) &&
          managerProgress.candidateProcessCount >= 0
            ? Math.min(managerProgress.candidateProcessCount, 100)
            : "not_observed",
        candidateProcessProvenanceMatch: ["true", "false", "not_evaluated"].includes(
          managerProgress.candidateProcessProvenanceMatch,
        )
          ? managerProgress.candidateProcessProvenanceMatch
          : "not_evaluated",
        supervisorCallObserved:
          typeof managerProgress.supervisorCallObserved === "boolean"
            ? managerProgress.supervisorCallObserved
            : false,
        supervisorResultState: ["not_observed", "missing", "pending", "success", "error"].includes(
          managerProgress.supervisorResultState,
        )
          ? managerProgress.supervisorResultState
          : "not_observed",
        supervisorErrorCategory: [
          ...STRUCTURED_TOOL_ERROR_CATEGORIES,
          "tool_error",
          "none",
        ].includes(managerProgress.supervisorErrorCategory)
          ? managerProgress.supervisorErrorCategory
          : "none",
        supervisorHandlerBranchStatus:
          managerProgress.supervisorHandlerBranchStatus === "operation_error_returned"
            ? managerProgress.supervisorHandlerBranchStatus
            : "not_observed",
        supervisorPersistedErrorCategoryPresent:
          typeof managerProgress.supervisorPersistedErrorCategoryPresent === "boolean"
            ? managerProgress.supervisorPersistedErrorCategoryPresent
            : false,
        supervisorPersistedErrorCategory: STRUCTURED_TOOL_ERROR_CATEGORIES.has(
          managerProgress.supervisorPersistedErrorCategory,
        )
          ? managerProgress.supervisorPersistedErrorCategory
          : "not_observed",
        ...([
          "abort_error",
          "lock_occupied",
          "dispatch_error",
          "unstructured_error_unknown",
        ].includes(managerProgress.supervisorUnstructuredErrorClass)
          ? {
              supervisorUnstructuredErrorClass: managerProgress.supervisorUnstructuredErrorClass,
            }
          : {}),
        readinessDeliveryObserved:
          typeof managerProgress.readinessDeliveryObserved === "boolean"
            ? managerProgress.readinessDeliveryObserved
            : false,
        worktreeIdentityState: ["verified", "incomplete"].includes(
          managerProgress.worktreeIdentityState,
        )
          ? managerProgress.worktreeIdentityState
          : "not_observed",
        errorCategory:
          managerProgress.errorCategory === "worktree_identity_incomplete"
            ? managerProgress.errorCategory
            : "none",
        elapsedMs:
          typeof failure.error.smoke.elapsedMs === "number" &&
          Number.isFinite(failure.error.smoke.elapsedMs) &&
          failure.error.smoke.elapsedMs >= 0
            ? failure.error.smoke.elapsedMs
            : null,
        inactiveMs:
          typeof failure.error.smoke.inactiveMs === "number" &&
          Number.isFinite(failure.error.smoke.inactiveMs) &&
          failure.error.smoke.inactiveMs >= 0
            ? failure.error.smoke.inactiveMs
            : null,
      }
    : null;
  return {
    scenario: ctx.scenario,
    mode: ctx.simulated ? "simulated" : "live",
    outcome,
    stage: ctx.stage ?? "setup",
    ...(ctx[tuiDiagnostics] ? { tuiDiagnostics: ctx[tuiDiagnostics] } : {}),
    errorCode: SMOKE_SAFE_ERROR_CODES.has(failure?.error?.code)
      ? failure.error.code
      : failure?.error?.code === undefined
        ? undefined
        : "unclassified",
    ...(typeof failure?.error?.reason === "string"
      ? {
          errorReason: SMOKE_SAFE_CODES.has(failure.error.reason)
            ? failure.error.reason
            : "unclassified",
        }
      : {}),
    ...(isHerdrCoreHandlerStage(failure?.error?.handlerStage)
      ? { errorHandlerStage: failure.error.handlerStage }
      : {}),
    ...(failure?.error?.cause
      ? {
          errorCause: {
            name: SMOKE_ERROR_NAMES.has(failure.error.cause.name)
              ? failure.error.cause.name
              : "Error",
            message: "<redacted>",
          },
        }
      : {}),
    ...(terminalFailureProgress ? { terminalFailureProgress } : {}),
    ...(ctx.scenario === "herdr-tui" &&
    ctx.coreRequiredAgentFailure?.terminalOutcome === "failed" &&
    ["implementer", "next"].includes(ctx.coreRequiredAgentFailure.role)
      ? {
          requiredAgentFailure: {
            role: ctx.coreRequiredAgentFailure.role,
            ...ownerMessageEvidence(ctx.coreRequiredAgentFailure),
          },
        }
      : {}),
    ...(ctx.scenario === "chief-manager"
      ? { chiefManagerDelegationProgress: chiefManagerProgress }
      : {}),
    ...(ctx.scenario === "chief-manager" &&
    [
      "chief-manager-smoke-chief-agent",
      "chief-manager-smoke-first-agent",
      "chief-manager-smoke-nested-agent",
      "chief-manager-smoke-second-agent",
    ].includes(smokeStage)
      ? {
          ownedAgentReadiness: ownedAgentReadinessEvidence(
            ctx.ownedAgentReadiness ?? smoke?.lastEvidence,
          ),
        }
      : {}),
    ...(ctx.scenario === "continuation" &&
    ["continuation-first-generation", "continuation-second-generation"].includes(smokeStage)
      ? {
          continuationGenerationReadiness: {
            sessionObserved:
              smoke?.lastProgress?.matchingSessionSeen === true ||
              smoke?.lastProgress?.executionObserved === true,
            sessionStartObserved: smoke?.lastProgress?.sessionStartObserved === true,
            providerRequestObserved: smoke?.lastProgress?.providerRequestObserved === true,
            exactProcessObserved:
              smoke?.lastProgress?.exactProcessObserved === true ||
              smoke?.lastProgress?.executionObserved === true,
          },
        }
      : {}),
    ...(coreObservation ? { coreObservation } : {}),
    ...(smoke?.stage === "candidate-start"
      ? {
          candidateStartObservation: {
            processRecords: Array.isArray(smoke.lastEvidence?.processRecords)
              ? sanitizedProcessRecords(smoke.lastEvidence.processRecords)
              : null,
            lastObservationError: observationError(smoke.lastObservationError),
          },
        }
      : {}),
    ...(managerHandoffProgress ? { managerHandoffProgress } : {}),
    ...(ctx.scenario === "manager-bootstrap" && ctx.managerBootstrapDelegationProgress
      ? {
          managerBootstrapDelegation: managerBootstrapDelegationProjection(
            ctx.managerBootstrapDelegationProgress,
          ),
        }
      : {}),
    ...(diagnostics ? { diagnostics: sanitizedFailureDiagnostics(diagnostics) } : {}),
    ...(ctx.scenario === "agent-crash-recovery"
      ? {
          crashRecovery: {
            recoveryPath: ["settled-result", "explicit-stop"].includes(
              ctx.crashRecovery?.recoveryPath,
            )
              ? ctx.crashRecovery.recoveryPath
              : "unknown",
            continueAgentRejectionCategory:
              ctx.crashRecovery?.continueAgentRejectionCategory === undefined
                ? "not_observed"
                : STRUCTURED_TOOL_ERROR_CATEGORIES.has(
                      ctx.crashRecovery.continueAgentRejectionCategory,
                    )
                  ? ctx.crashRecovery.continueAgentRejectionCategory
                  : "unknown",
          },
        }
      : {}),
    ...(ctx.managerBootstrapFailureDiagnostics
      ? {
          managerBootstrapFailureDiagnostics: ctx.managerBootstrapFailureDiagnostics,
        }
      : {}),
    ...(ctx.scenario === "herdr-tui" && diagnostics?.coreDelegation
      ? { coreDelegation: sanitizedCoreDelegation(diagnostics.coreDelegation) }
      : {}),
    ...(ctx.chiefManagerTurn ? { chiefManagerTurn: ctx.chiefManagerTurn } : {}),
    ...(ctx.chiefManagerProcess ? { chiefManagerProcess: ctx.chiefManagerProcess } : {}),
    ...(ctx.chiefManagerProbe ? { chiefManagerProbe: ctx.chiefManagerProbe } : {}),
    ...(ctx.chiefManagerRoleError ? { chiefManagerRoleError: ctx.chiefManagerRoleError } : {}),
    lastVerified: ctx.lastVerified ?? null,
    processesVerified: ctx.coreProcessEvidence?.length ?? 0,
    sessionStartObserved: ctx.sessionStartObserved ?? false,
    firstRequestObserved: ctx.firstRequestObserved ?? false,
    ...(ctx.scenario === "herdr-tui" && ctx.simulated && ctx.coreRootProvenance
      ? { rootProvenance: ctx.coreRootProvenance }
      : {}),
    firstRequestVerified: ctx.firstRequestVerified ?? false,
    parentOwnership: parent
      ? {
          session: parent.name,
          workspaceId: parent.workspaceId ?? null,
          childPid: parent.server.pid ?? null,
          childExitObserved: Boolean(parent.exit),
        }
      : null,
    parentCleanup: ctx.parentCleanupDiagnostics
      ? {
          stop: ctx.parentCleanupDiagnostics.stop ?? null,
          child: { ...ctx.parentCleanupDiagnostics.child },
          namedServer: ctx.parentCleanupDiagnostics.namedServer ?? null,
          cleanupErrorCode: ctx.parentCleanupDiagnostics.cleanupErrorCode ?? null,
        }
      : null,
    cleanupErrorCode: ctx.cleanupErrorCode ?? null,
    cleanupFailureCategories: [
      ...new Set(
        (ctx.cleanupFailureCategories ?? []).filter((category) =>
          [
            "auth_symlink",
            "manager_worktree",
            "manager_branch",
            "nested_session",
            "host_tab",
            "parent_workspace",
            "temporary_state",
          ].includes(category),
        ),
      ),
    ].sort(),
    cleanup,
  };
}

export async function preserveFailureEvidence(evidence, path) {
  if (path) {
    await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`, {
      mode: 0o600,
    });
    return path;
  }
  const directory = await mkdtemp(join(tmpdir(), "pi-herdsman-smoke-evidence-"));
  evidence.runReference = basename(directory);
  const evidencePath = join(directory, "result.json");
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return evidencePath;
}

export async function preserveSuccessEvidence(evidence) {
  const directory = await mkdtemp(join(tmpdir(), "pi-herdsman-smoke-success-"));
  evidence.runReference = basename(directory);
  const evidencePath = join(directory, "chief-manager.json");
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return evidencePath;
}

export function successEvidenceReference(artifact) {
  return `${basename(dirname(artifact))}/chief-manager.json`;
}

export function failureEvidenceReference(artifact) {
  return `${basename(dirname(artifact))}/result.json`;
}

export function reportFailureEvidence(artifact) {
  console.error(
    `failure evidence reference: ${failureEvidenceReference(artifact)} (under system temp directory)`,
  );
}

export async function reportFinalFailureEvidence(artifact, output = console.log) {
  try {
    const evidence = JSON.parse(await readFile(artifact, "utf8"));
    const runReference = evidence.runReference;
    if (
      typeof runReference !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(runReference) ||
      runReference !== basename(dirname(artifact)) ||
      !scenarioNames.includes(evidence.scenario) ||
      !["SETUP_FAIL", "STALLED", "SCENARIO_FAIL", "EVIDENCE_FAIL"].includes(evidence.outcome) ||
      !["PASS", "FAIL", "NOT_REQUIRED"].includes(evidence.cleanup)
    )
      return false;
    const safeErrorCodes = [
      "SMOKE_STALLED",
      "SMOKE_TIMEOUT",
      "pane_not_found",
      "COMMAND_FAILED",
      "TIMEOUT",
      "ENOENT",
      "EACCES",
      "EPERM",
      "EROFS",
      "EIO",
      "ENOSPC",
    ];
    const projection = {
      runReference,
      artifactReference: `${runReference}/result.json`,
      scenario: evidence.scenario,
      outcome: evidence.outcome,
      cleanup: evidence.cleanup,
      ...(evidence.mode === "simulated" || evidence.mode === "live" ? { mode: evidence.mode } : {}),
      ...(safeErrorCodes.includes(evidence.errorCode) ? { errorCode: evidence.errorCode } : {}),
      ...Object.fromEntries(
        [
          "sessionStartObserved",
          "firstRequestObserved",
          "firstRequestVerified",
          "readinessDeliveryObserved",
          "childExitObserved",
        ]
          .filter((key) => typeof evidence[key] === "boolean")
          .map((key) => [key, evidence[key]]),
      ),
      ...(evidence.scenario === "manager-bootstrap" && evidence.managerBootstrapDelegation
        ? {
            managerBootstrapDelegation: managerBootstrapDelegationProjection(
              evidence.managerBootstrapDelegation,
            ),
          }
        : {}),
      ...(evidence.scenario === "manager-bootstrap" &&
      ["manager-bootstrap-correlated-child"].includes(evidence.stage)
        ? { failureStage: evidence.stage }
        : {}),
    };
    const json = JSON.stringify(projection);
    if (Buffer.byteLength(json, "utf8") > 32 * 1024) return false;
    output(`SMOKE_FAILURE_ARTIFACT_JSON ${json}`);
    return true;
  } catch {
    return false;
  }
}

export function reportFailureEvidenceWriteError(error, action = "save") {
  const operation = action === "update" ? "update cleanup result" : "save";
  const code = ["ENOSPC", "EACCES", "EPERM", "EROFS", "EIO", "ENOENT"].includes(error?.code)
    ? error.code
    : "unknown";
  console.error(`failure evidence: could not ${operation} (filesystem error ${code})`);
}

export function reportSuccessEvidenceWriteError(error) {
  const code = ["ENOSPC", "EACCES", "EPERM", "EROFS", "EIO", "ENOENT"].includes(error?.code)
    ? error.code
    : "unknown";
  console.error(`success evidence: could not save (filesystem error ${code})`);
}

export async function updateFailureEvidenceAfterCleanup(
  ctx,
  evidence,
  save = preserveFailureEvidence,
) {
  try {
    const artifact = await save(evidence, ctx.failureArtifact);
    if (!ctx.failureArtifact) {
      ctx.failureArtifact = artifact;
      reportFailureEvidence(artifact);
    }
  } catch (error) {
    ctx.evidenceSaveFailed = true;
    if (ctx.failureArtifact) reportFailureEvidence(ctx.failureArtifact);
    reportFailureEvidenceWriteError(error, "update");
  }
}

export async function retainScenarioFailureEvidence(ctx, evidence, save = preserveFailureEvidence) {
  try {
    const artifact = await save(evidence);
    ctx.failureArtifact = artifact;
    reportFailureEvidence(artifact);
    return artifact;
  } catch (error) {
    ctx.evidenceSaveFailed = true;
    reportFailureEvidenceWriteError(error);
    return null;
  }
}

async function herdrCoreChildEvidence(ctx, relay, owner, label) {
  const entries = sessionEntries(owner.contents);
  assertNoFailedAgentDelegation(owner.contents, label);
  const edge = coreDelegationEdge(entries, label);
  requireSmokeEvidence(
    edge.delegation !== "ambiguous",
    "Duplicate Herdr Core delegation: " + label,
  );
  const receipts = correlatedAgentReceipts(entries, edge.identity, owner.id);
  requireSmokeEvidence(receipts.length <= 1, "Duplicated Herdr Core result: " + label);
  const receipt = receipts[0]?.details;
  if (!receipt) return null;
  requireSmokeEvidence(
    receipt.status === "completed" && receipt.agentLabel === label,
    "Unexpected Herdr Core result: " + label,
  );
  const settlement = entries.filter(
    (entry) =>
      entry.customType === "pi_herdsman_core_settled" &&
      entry.data?.runId === receipt.runId &&
      entry.data?.requestId === receipt.requestId &&
      entry.data?.address === receipt.paneId,
  );
  if (!settlement.length) return null;
  const session = await exactIsolatedSession(ctx, receipt.piSessionId);
  const childEntries = session && sessionEntries(session.contents);
  requireSmokeEvidence(
    settlement.length === 1 &&
      session?.path === receipt.piSessionFile &&
      entries.filter(
        (entry) =>
          entry.customType === "pi-herdsman-agent-accepted-assignment" &&
          entry.data?.owner_session_id === owner.id &&
          entry.data?.session_id === receipt.piSessionId &&
          entry.data?.session_path === session.path &&
          entry.data?.request_id === receipt.requestId &&
          entry.data?.agent === label &&
          entry.data?.definition === receipt.agentDefinition,
      ).length === 1,
    "Core child assignment did not correlate to the verified settlement: " + label,
  );
  requireSmokeEvidence(
    typeof receipt.paneId === "string" && /^t[0-9a-z]+$/.test(receipt.paneId),
    "Invalid Core settlement address",
  );
  const terminal = await relay((call) => call("terminal.get", { terminal: receipt.paneId }));
  const sessionArg = terminal.argv?.indexOf("--session") ?? -1;
  requireSmokeEvidence(
    terminal.address === receipt.paneId &&
      terminal.state === "finished" &&
      terminal.exit_code === 0 &&
      terminal.signal === null &&
      terminal.cwd === childEntries[0]?.cwd &&
      Number.isSafeInteger(terminal.created_ms) &&
      Number.isSafeInteger(terminal.finished_ms) &&
      terminal.created_ms < terminal.finished_ms &&
      sessionArg >= 0 &&
      terminal.argv[sessionArg + 1] === session.path,
    "Core child native exit evidence did not match the settled assignment: " + label,
  );
  return {
    label,
    address: terminal.address,
    sessionId: session.id,
    ownerId: owner.id,
    resultIdentity: { ...edge.identity, runId: receipt.runId, paneId: terminal.address },
    requestId: receipt.requestId,
    runId: receipt.runId,
    createdMs: terminal.created_ms,
    finishedMs: terminal.finished_ms,
  };
}

function coreSmokeGitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

async function herdrCoreSource() {
  const options = { cwd: repoRoot, env: { ...coreSmokeGitEnv(), GIT_OPTIONAL_LOCKS: "0" } };
  const status = await run(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"],
    options,
  );
  const head = await run("git", ["rev-parse", "HEAD"], options);
  return { head: head.stdout.trim(), trackedChanges: !!status.stdout };
}

async function coreSmokeEntryExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const coreHierarchyBranch = "smoke-core-hierarchy";
const coreHierarchyProbe = "CORE_CHIEF_STARTED_MANAGER_ASSIGN";
const coreHierarchyStaffProbe = "CORE_CHIEF_STARTED_MANAGER_STAFF";
const coreHierarchyParent = "smoke-herdr-core-parent";

export function coreProjectAssignmentReceipts(session, { managerId, leaseId, branch }) {
  const expected = {
    kind: "project_assignment",
    id: session.id,
    leaseId,
    fromSessionId: managerId,
    toSessionId: session.id,
    leadSessionId: session.id,
    branch,
  };
  return sessionEntries(session.contents).filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.details?.toSessionId === session.id &&
      coordinationMessageDelivered(expected, session.id, [entry]),
  );
}

export async function stopHerdrCoreServer(ctx, relay, coreServer) {
  markStage(ctx, "herdr-core-server-stop");
  await relay(requestHerdrCoreStop);
  await waitForEvidence(
    ctx,
    "herdr-core-server-exit",
    async () => ({
      done: coreServer.child.exitCode === 0 && !(await coreSmokeEntryExists(coreServer.endpoint)),
    }),
    { timeoutMs: 10000, stallMs: 10000 },
  );
}

async function runHerdrCoreSmoke(args, installedDirectory) {
  const ctx = { scenario: args.scenario, simulated: args.simulated };
  const timing = { timeoutMs: 90_000, stallMs: 60_000 };
  let provider;
  let coreServer;
  let readManagerStatus;
  let readManagerRecovery;
  let readManagerEvidence;
  let phase = "setup";
  markStage(ctx, "herdr-core-preflight");
  try {
    const model = await selectSmokeModel(args);
    if (!args.simulated)
      throw new Error(
        "Core live smoke refused: managed Pi has no verified read-only access to the configured model credentials",
      );
    const summaryDirectory = await publicSmokeSummaryDirectory(
      process.env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR,
    );
    const installed =
      installedDirectory === undefined
        ? undefined
        : await installedHerdrCoreSmokeArtifacts(installedDirectory);
    const source = installed ? null : await herdrCoreSource();
    if (summaryDirectory && source?.trackedChanges)
      throw new Error("Public Core smoke summary requires clean tracked sources");
    const runtime = packageMetadata.piHerdsman.runtime;
    const coreVersion = runtime.herdrCore?.version;
    if (!coreVersion) throw new Error("Missing pinned Herdr Core runtime version");
    const { core, pi, home } = await herdrCoreExecutables();
    const { stdout } = await run(pi, ["--version"], { timeout: OBSERVATION_TIMEOUT_MS });
    const piVersion = stdout.trim();
    requireSmokeEvidence(
      piVersion === runtime.pi,
      "Native Pi version does not match the runtime pin",
    );
    const paths = (ctx.paths = await createIsolation(
      process.platform === "linux" ? home : undefined,
    ));
    const recovery =
      args.scenario === "herdr-core-recovery"
        ? await import("./herdr-core-recovery-smoke.mjs")
        : undefined;
    await writeFile(
      join(paths.piAgent, "settings.json"),
      JSON.stringify({
        radiusIntroShown: true,
        ...(recovery && { lastChangelogVersion: piVersion }),
      }) + "\n",
      { flag: "wx" },
    );
    if (recovery) {
      const directory = join(paths.piAgent, "pi-herdsman");
      await mkdir(directory);
      await writeFile(join(directory, "config.json"), '{"defaultLeadExecution":"orchestrate"}\n', {
        flag: "wx",
      });
    }
    const isManagerScenario = args.scenario === "herdr-core-supervision";
    const retainedBranch = "smoke-core-retained";
    const retainedFault = join(paths.root, "retained-fault.json");
    const retainedProbes = {
      CORE_RETAINED_CANCEL: retainedBranch,
      CORE_RETAINED_MISSING: retainedBranch,
      CORE_RETAINED_MISMATCH: retainedBranch,
      CORE_RETAINED_PERSISTED: coreHierarchyBranch,
    };
    const cwd = join(paths.root, isManagerScenario ? "manager-repo" : "work");
    const agents = join(paths.piAgent, "agents");
    await Promise.all([mkdir(cwd), mkdir(agents)]);
    if (isManagerScenario) {
      const gitOptions = { cwd, env: coreSmokeGitEnv() };
      await run("git", ["init", "--template=", "-b", "main"], gitOptions);
      await run(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "user.name=Core smoke",
          "-c",
          "user.email=core-smoke@invalid",
          "commit",
          "--allow-empty",
          "-m",
          "Core Manager smoke",
        ],
        gitOptions,
      );
      new ProjectTrustStore(paths.piAgent).set(cwd, true);
    }
    const leadModel = model + "-lead";
    const agentModel = model + "-agent";
    const label = "smoke-herdr-core-agent";
    const parentModel = model + "-parent";
    const managerMarker = "CUSTOM_CORE_MANAGER_PROFILE_SMOKE";
    if (isManagerScenario) {
      const profiles = join(paths.piAgent, "coordinators", "managers");
      await mkdir(profiles, { recursive: true });
      await writeFile(
        join(dirname(profiles), "chief.md"),
        `---\nname: chief\ntools: [codemode]\nagents: [${label}]\n---\n`,
        { flag: "wx" },
      );
      const skill = join(paths.piAgent, "skills", "core-owner-probe");
      await mkdir(skill, { recursive: true });
      await writeFile(
        join(skill, "SKILL.md"),
        "---\nname: core-owner-probe\ndescription: Check Core Coordinator skill access.\n---\nCORE_OWNER_SKILL_MARKER\n",
        { flag: "wx" },
      );
      await writeFile(join(profiles, "manager.md"), `---\nname: manager\n---\n${managerMarker}\n`, {
        flag: "wx",
      });
      await writeFile(
        join(profiles, "smoke-manager.md"),
        `---\nname: smoke-manager\nmodel: ${leadModel}\ntools: [codemode]\nagents: [${label}]\n---\nCUSTOM_CHIEF_STARTED_MANAGER_SMOKE\n`,
        { flag: "wx" },
      );
    }
    const recoveryFixture = recovery?.recoveryProvider({
      leadModel: leadModel.split("/")[1],
      agentModel: agentModel.split("/")[1],
      label,
    });
    let finalProjectResult;
    provider = await startHerdrCoreProvider(
      [leadModel, agentModel, parentModel].map((model) => model.split("/")[1]),
      isManagerScenario
        ? ({ model, messages, tools }) => {
            if (model === parentModel.split("/")[1]) return undefined;
            if (model === agentModel.split("/")[1])
              return {
                finish: "stop",
                delta: { role: "assistant", content: "HERDR_CORE_AGENT_COMPLETED" },
              };
            const prompt = JSON.stringify(
              messages.filter(({ role }) => role === "system" || role === "developer"),
            );
            const last = messages.at(-1);
            const text = JSON.stringify(last?.content) ?? "";
            assert.doesNotMatch(
              (tools ?? []).map(({ function: tool }) => tool.name).join(" "),
              /\b(?:remove_worktree|integrate_branch|resume_work|git_inspect|git_manage)\b/,
            );
            const names = (tools ?? []).map(({ function: tool }) => tool.name);
            const reply = (content) => ({ finish: "stop", delta: { role: "assistant", content } });
            const call = (name, args, id = "smoke-" + name) => ({
              finish: "tool_calls",
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
            });
            const retainedProbe = Object.keys(retainedProbes).find((key) => text.includes(key));
            if (last?.role === "user" && retainedProbe) {
              assert.ok(names.includes("delegate_work"));
              return call(
                "delegate_work",
                { branch: retainedProbes[retainedProbe], task: retainedProbe },
                retainedProbe,
              );
            }
            if (last?.role === "tool" && Object.hasOwn(retainedProbes, last.tool_call_id))
              return reply("CORE_RETAINED_PROBE_COMPLETE");
            if (last?.role === "user" && text.includes(coreHierarchyTask)) {
              assert.ok(text.includes(`Project assignment for branch ${coreHierarchyBranch}:`));
              assert.ok(names.includes("delegate_agent"));
              assert.ok(!names.includes("delegate_work"));
              return call(
                "delegate_agent",
                {
                  definition: coreHierarchyParent,
                  label: coreHierarchyParent,
                  task: herdrCoreParentTask,
                },
                "smoke-assigned-lead-delegate",
              );
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-assigned-lead-delegate")
              return reply("CORE_ASSIGNED_LEAD_WAITING");
            if (last?.role === "user" && text.includes(coreHierarchyProbe)) {
              assert.match(prompt, /CUSTOM_CHIEF_STARTED_MANAGER_SMOKE/);
              assert.ok(names.includes("delegate_work"));
              return call("delegate_work", {
                task: coreHierarchyTask,
                branch: coreHierarchyBranch,
              });
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-delegate_work") {
              assert.equal(JSON.parse(last.content).status, "ready");
              return reply("CORE_ASSIGNED_LEAD_ACCEPTED");
            }
            if (last?.role === "user" && text.includes("CORE_REPORT_FINAL_PROJECT_RESULT")) {
              assert.ok(finalProjectResult && names.includes("message_chief"));
              return call("message_chief", { message: finalProjectResult });
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-message_chief")
              return reply("CORE_FINAL_PROJECT_RESULT_SENT");
            if (last?.role === "user" && finalProjectResult && text.includes(finalProjectResult))
              return reply("CORE_FINAL_PROJECT_RESULT_RECEIVED");
            if (last?.role === "user" && text.includes(coreHierarchyStaffProbe)) {
              assert.ok(names.includes("list_staff"));
              return call("list_staff", {});
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-list_staff")
              return reply("CORE_ASSIGNED_LEAD_STAFF_OBSERVED");
            if (
              last?.role === "user" &&
              text.includes(`Herd settled for assignment ${coreHierarchyBranch}`)
            )
              return reply("CORE_ASSIGNED_LEAD_REPORT_RECEIVED");
            if (
              last?.role === "user" &&
              text.includes(`Agent result · agent=${coreHierarchyParent} ·`)
            )
              return reply("CORE_ASSIGNED_LEAD_HERD_SETTLED");
            if (last?.role === "user" && text.includes("Agent result · agent="))
              return reply("CORE_COORDINATOR_AGENT_SETTLED");
            if (
              last?.role === "user" &&
              text.includes("Each unresolved unit of work has one executor")
            )
              return reply("CORE_COORDINATOR_AGENT_WAITING");
            if (last?.role === "tool" && last.tool_call_id === "smoke-ineligible") {
              assert.match(text, /unavailable|not found|not allowed/i);
              return reply("READY");
            }
            if (last?.role === "user" && text.includes("CORE_COORDINATOR_REF_PROBE"))
              return call("delegate_agent", {
                definition: label,
                label: "smoke-project-ref-refused",
                task: herdrCoreLeafTask,
                files: ["evidence:unavailable-project-evidence"],
              });
            if (last?.role === "user" && text.includes("CORE_COORDINATOR_AGENT_PROBE")) {
              assert.ok(names.includes("delegate_agent"));
              assert.ok(names.includes("load_skill"));
              assert.ok(!names.includes("resume_agent"));
              return call("load_skill", { name: "core-owner-probe" });
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-load_skill") {
              assert.match(text, /CORE_OWNER_SKILL_MARKER/);
              return call("delegate_agent", { definition: label, label, task: herdrCoreLeafTask });
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-delegate_agent") {
              if (text.includes("Evidence reference")) {
                assert.match(text, /not available in the accepted evidence scope/);
                return reply("CORE_COORDINATOR_REF_REFUSED");
              }
              return reply("CORE_COORDINATOR_AGENT_STARTED");
            }
            if (last?.role === "user" && text.includes("CORE_CHIEF_PROFILE_SMOKE")) {
              assert.match(prompt, /## Chief role/);
              assert.doesNotMatch(
                prompt,
                /CUSTOM_CORE_MANAGER_PROFILE_SMOKE|resume_manager|open_workspace/,
              );
              assert.ok(tools.some(({ function: tool }) => tool.name === "start_coordinator"));
              return call("start_coordinator", {
                role: "manager",
                checkout: cwd,
                definition: "smoke-manager",
              });
            }
            if (last?.role === "tool" && last.tool_call_id === "smoke-start_coordinator") {
              assert.equal(JSON.parse(last.content).status, "started");
              return { finish: "stop", delta: { role: "assistant", content: "MANAGER_STARTED" } };
            }
            assert.match(prompt, /they are not direct human requests or approvals/);
            assert.match(prompt, /Supervision is event-driven/);
            assert.match(prompt, /Authority flows through the responsible direct supervisor/);
            assert.match(prompt, /For external outcomes required by your authorized work/);
            assert.doesNotMatch(
              prompt,
              /\b(?:remove_worktree|integrate_branch|resume_work|git_inspect|git_manage)\b/,
            );
            if (text.includes("CORE_MANAGER_READINESS_TURN")) {
              assert.match(prompt, /CUSTOM_CORE_MANAGER_PROFILE_SMOKE/);
              assert.ok(!names.includes("delegate_agent"));
              assert.doesNotMatch(prompt, /\bmessage_chief\b/);
              return call(
                "delegate_agent",
                { definition: label, label: "smoke-ineligible", task: herdrCoreLeafTask },
                "smoke-ineligible",
              );
            }
            assert.ok(text.includes("CORE_CHIEF_STARTED_MANAGER_TURN"));
            assert.match(prompt, /CUSTOM_CHIEF_STARTED_MANAGER_SMOKE/);
            assert.match(prompt, /Use message_chief for material upward coordination/);
            return {
              finish: "stop",
              delta: { role: "assistant", content: "MANAGER_PROFILE_VERIFIED" },
            };
          }
        : recoveryFixture?.complete,
    );
    await writeFile(
      join(paths.piAgent, "models.json"),
      JSON.stringify({ providers: { "smoke-faux": provider.config } }),
      { flag: "wx" },
    );
    await writeFile(
      join(agents, label + ".md"),
      "---\nname: " +
        label +
        "\ndescription: Isolated deterministic smoke leaf\nmodel: " +
        agentModel +
        "\ntools: []\nagents: []\nnoExtensions: true\n---\n",
      { flag: "wx" },
    );
    await writeFile(
      join(agents, "smoke-herdr-core-parent.md"),
      "---\nname: smoke-herdr-core-parent\ndescription: Isolated deterministic smoke parent\nmodel: " +
        parentModel +
        "\nnoTools: true\ntools: [+agent]\nagents: [" +
        label +
        "]\nnoExtensions: true\n---\n",
      { flag: "wx" },
    );
    const revision = source && !source.trackedChanges ? source.head : null;
    let extension, helper;
    if (installed) {
      ({ extension, helper } = installed);
    } else {
      await writeFile(join(paths.root, "source.json"), JSON.stringify(source) + "\n", {
        flag: "wx",
      });
      await run("npm", ["run", "build", "--", "--core"], { cwd: repoRoot, timeout: 300_000 });
      extension = await realpath(join(repoRoot, "dist", "index.js"));
      requireSmokeEvidence(
        isSessionDescendant(join(repoRoot, ".core-build"), extension),
        "Core smoke needs the ordinary immutable build",
      );
      helper = join(dirname(extension), `herdr-core-observer-${process.platform}-${process.arch}`);
    }
    coreServer = await startHerdrCoreServer(paths, core, home);
    await waitForEvidence(ctx, "herdr-core-server", coreServer.ready, {
      timeoutMs: 10_000,
      stallMs: 10_000,
    });
    const relay = await herdrCoreRelay(helper, core, coreServer);
    let managerScopeKey;
    let managerLease;
    if (isManagerScenario) {
      markStage(ctx, "core-manager-readonly-preflight");
      managerScopeKey = (
        await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
          cwd,
          env: coreSmokeGitEnv(),
        })
      ).stdout.trim();
      ctx.managerScenario = {
        revision,
        node: process.version,
        pi: packageMetadata.piHerdsman.runtime.pi,
        core: coreVersion,
        canonicalRepoKey: managerScopeKey,
        executionMode: "tui",
        authorityBeforeActivation: "not-yet-verified",
      };
      requireSmokeEvidence(
        (await realpath(cwd)) === cwd,
        "Manager smoke repository path is not canonical",
      );
      readManagerEvidence = (read) =>
        relay(async (call) => {
          const coreStatus = await call("server.status");
          const previous = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = paths.piAgent;
          try {
            const runtime = supervisionRuntime({
              backend: "core",
              endpoint: coreServer.endpoint,
              serverId: coreStatus.core.id,
            });
            return read(runtime, managerScopeKey);
          } finally {
            if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previous;
          }
        });
      readManagerStatus = () => readManagerEvidence(readManagerDescriptorStatus);
      readManagerRecovery = () => readManagerEvidence(readManagerRecoveryReference);
      requireSmokeEvidence(
        !(await readManagerStatus()),
        "Fresh Manager smoke repository already has an authority claim; retaining evidence",
      );
      ctx.managerScenario.authorityBeforeActivation = "none";
      ctx.coreIdentity = verifyHerdrCoreIdentity(relay.identity());
      ctx.managerScenario.coreIdentity = ctx.coreIdentity;
      await writeFile(
        join(paths.root, "manager-preflight.json"),
        JSON.stringify({ canonicalRepoKey: managerScopeKey, authority: "none" }) + "\n",
        { flag: "wx" },
      );
    }
    const rootId = randomUUID();
    let rootExtension = extension;
    if (isManagerScenario) {
      // Cancel real delegate_work after the child claims startup and attests, before settlement.
      rootExtension = join(paths.root, "retained-fixture.mjs");
      await writeFile(
        rootExtension,
        `import herd from ${JSON.stringify(extension)};
import {listCoordinatorStartupRecords, readLeadCoordinationState, supervisionRuntime} from ${JSON.stringify(join(repoRoot, "extension/supervision.ts"))};
import {writeFileSync} from "node:fs";
export default (pi) => {
  const runtime = supervisionRuntime(${JSON.stringify({ backend: "core", endpoint: coreServer.endpoint, serverId: ctx.coreIdentity.coreId })});
  herd(new Proxy(pi, {get(owner, key) {
    if (key !== "registerTool") return Reflect.get(owner, key, owner);
    return (tool) => owner.registerTool(tool.name !== "delegate_work" ? tool : {...tool, execute(id, params, incoming, update, ctx) {
      if (params.task !== "CORE_RETAINED_CANCEL") return tool.execute(id, params, incoming, update, ctx);
      const abort = new AbortController();
      const signal = incoming ? AbortSignal.any([incoming, abort.signal]) : abort.signal;
      const check = signal.throwIfAborted.bind(signal);
      signal.throwIfAborted = () => {
        check();
        const candidate = listCoordinatorStartupRecords(runtime).records.find((record) =>
          record.phase === "claimed" && record.branch === params.branch &&
          record.core?.owner.session.id === ctx.sessionManager.getSessionId());
        const attestation = candidate && readLeadCoordinationState(runtime, candidate.sessionId)?.startupAttestation;
        if (attestation && attestation.launchId === candidate.launchId && attestation.coreExecution?.session.id === candidate.sessionId) {
          writeFileSync(${JSON.stringify(retainedFault)}, JSON.stringify({candidate, attestation}) + "\\n", {flag: "wx", mode: 0o600});
          abort.abort(new Error("Smoke cancellation at exact claimed readiness boundary"));
        }
        check();
      };
      return tool.execute(id, params, signal, update, ctx);
    }});
  }}));
};
`,
        { flag: "wx", mode: 0o600 },
      );
    }
    const launch = {
      name: "smoke-lead",
      cwd,
      argv: [
        pi,
        "--agent-dir",
        paths.piAgent,
        "--session-dir",
        paths.piSessions,
        "--session-id",
        rootId,
        "--no-extensions",
        "--extension",
        rootExtension,
        ...(isManagerScenario ? [] : ["--no-skills"]),
        "--no-prompt-templates",
        "--no-context-files",
        "--no-mcp",
        "--model",
        leadModel + ":off",
        "--no-tools",
        "--tools",
        isManagerScenario
          ? "+delegate_agent,+delegate_work,+list_staff,+start_coordinator,+message_staff,+load_skill"
          : recovery
            ? "+delegate_agent,+list_agents,+steer_agent"
            : "+delegate_agent",
      ],
      no_parent: true,
      no_notify: true,
      keep: false,
      rm: false,
      wait: false,
      env: { PI_OFFLINE: "1", LANG: "en_US.UTF-8" },
    };
    phase = "admission";
    markStage(ctx, "herdr-core-lead-dispatch");
    const target = await relay(async (call) => {
      const terminal = await call("terminal.run", launch);
      verifyHerdrCoreLead(terminal, launch, undefined, false);
      return { address: terminal.address, pid: terminal.pid, created_ms: terminal.created_ms };
    });
    await writeFile(join(paths.root, "lead.json"), JSON.stringify({ ...target, rootId }), {
      flag: "wx",
    });
    const terminal = { terminal: target.address };
    if (ctx.managerScenario) {
      ctx.managerScenario.rootId = rootId;
      ctx.managerScenario.rootTerminal = target.address;
      ctx.managerScenario.outcome = "in-progress";
    }
    const ready = async (call) =>
      verifyHerdrCoreLead(await call("terminal.get", terminal), launch, target, true);
    if (isManagerScenario) {
      await waitForEvidence(
        ctx,
        "core-manager-lead-identity",
        () => relay(async (call) => ({ done: await ready(call) })),
        timing,
      );
      await waitForEvidence(
        ctx,
        "core-manager-ordinary-lead-admission",
        async () => {
          const screen = await relay((call) => call("terminal.read", { ...terminal, lines: 30 }));
          return { done: screen.text.includes("Core ordinary Lead binding verified.") };
        },
        timing,
      );
    } else {
      await waitForEvidence(
        ctx,
        "herdr-core-admission",
        () =>
          relay(async (call) => {
            if (!(await ready(call))) return { done: false };
            const screen = await call("terminal.read", { ...terminal, lines: 30 });
            return { done: screen.text.includes("Core ordinary Lead binding verified.") };
          }),
        { timeoutMs: 20_000, stallMs: 20_000 },
      );
    }
    const send = async (prompt) =>
      relay(async (call) => {
        requireSmokeEvidence(await ready(call), "Lead identity changed before input");
        const result = await call("terminal.send", { ...terminal, text: prompt });
        requireSmokeEvidence(
          Number.isSafeInteger(result?.turn) && result.turn >= 0,
          "Core input dispatch receipt invalid; refusing to retry",
        );
      });
    const sendCommand = async (target, verifyReady, command) =>
      relay(async (call) => {
        requireSmokeEvidence(
          await verifyReady(call),
          "Terminal identity changed before command input",
        );
        const result = await call("terminal.keys", {
          terminal: target.terminal,
          keys: [...command, "enter"],
        });
        requireSmokeEvidence(
          Number.isSafeInteger(result?.turn) && result.turn >= 0,
          "Core command key dispatch receipt invalid; refusing to retry",
        );
        return { turn: result.turn };
      });
    phase = "scenario";
    const finished = [];
    if (recovery) {
      await recovery.runCoreRecovery({
        relay,
        launch,
        target,
        rootId,
        helper,
        provider,
        fixture: recoveryFixture,
        label,
        wait: (stage, observe) =>
          waitForEvidence(
            ctx,
            stage,
            async () => {
              provider.verify();
              const value = await observe();
              return { done: !!value, value };
            },
            { timeoutMs: 20000, stallMs: 20000, pollMs: 100 },
          ),
        session: (id) => exactIsolatedSession(ctx, id),
        entries: sessionEntries,
        mailboxStates: () => readSmokeMailboxStates(ctx),
        readMailbox: readSmokeMailboxRecord,
        settledChild: (owner, label) => herdrCoreChildEvidence(ctx, relay, owner, label),
        record: (name, value) =>
          writeFile(join(paths.root, name + ".json"), JSON.stringify(value) + "\n", {
            flag: "wx",
            mode: 0o600,
          }),
      });
    } else if (readManagerEvidence) {
      requireSmokeEvidence(
        !(await exactIsolatedSession(ctx, rootId)),
        "Fresh Pi already has a session file",
      );
      const readChief = () =>
        readManagerEvidence((runtime) =>
          chiefLeaseIsHeld(runtime) ? readChiefDescriptor(runtime.descriptor) : undefined,
        );
      markStage(ctx, "core-chief-fresh");
      requireSmokeEvidence(!(await readChief()), "Private Core runtime already has a Chief");
      await sendCommand(terminal, ready, "/chief");
      await waitForEvidence(
        ctx,
        "core-chief-fresh",
        async () => {
          const chief = await readChief();
          if (!chief) return { done: false };
          const binding = chief.nativeIdentity?.binding;
          requireSmokeEvidence(
            chief.piSessionId === rootId &&
              binding?.server.id === ctx.coreIdentity.coreId &&
              binding.process.pid === target.pid &&
              binding.process.address === target.address &&
              binding.process.created === target.created_ms &&
              !(await exactIsolatedSession(ctx, rootId)),
            "Fresh Chief authority must match the test-owned execution without a session file",
          );
          const screen = await relay((call) => call("terminal.read", { ...terminal, lines: 30 }));
          return { done: screen.text.includes("Chief mode active.") };
        },
        timing,
      );
      const leaveChief = async (stage) => {
        await sendCommand(terminal, ready, "/chief-leave");
        const confirmReady = async (call) =>
          (await ready(call)) &&
          (await call("terminal.read", { ...terminal, lines: 30 })).text.includes(
            "Leave chief mode?",
          );
        await waitForEvidence(
          ctx,
          stage,
          () => relay(async (call) => ({ done: await confirmReady(call) })),
          timing,
        );
        await sendCommand(terminal, confirmReady, "y");
        await waitForEvidence(ctx, stage, async () => ({ done: !(await readChief()) }), timing);
      };
      await leaveChief("core-chief-fresh");
      ctx.managerScenario.freshChief = "exact-live-lease-without-session-file-and-normal-release";
      ctx.managerScenario.readinessBarrier = {
        coreAdmission: "verified",
        sessionId: rootId,
        coreId: ctx.coreIdentity.coreId,
        terminal: target.address,
        pid: target.pid,
        readyTurn: "not-started",
      };
      ctx.managerScenario.activationDispatched = true;
      const receipt = await sendCommand(terminal, ready, "/manager");
      ctx.managerScenario.commandReceipt = {
        dispatch: "terminal.keys",
        turn: receipt.turn,
        exactlyOnce: true,
      };
      ctx.managerScenario.activationObservations = [];
      let activationObservationNumber = 0;
      await waitForEvidence(
        ctx,
        "core-manager-activation",
        async () => {
          const result = await observeCoreManagerActivation({
            verifyProvider: () => provider.verify(),
            readStatus: readManagerStatus,
            readScreen: () => relay((call) => call("terminal.read", { ...terminal, lines: 200 })),
          });
          const observation = {
            state: ++activationObservationNumber,
            commandReceipt: ctx.managerScenario.commandReceipt,
            descriptor: result.descriptor,
            indicators: result.indicators,
            ...(result.indicators?.transitionError?.surfacedLine
              ? { surfacedErrorLine: result.indicators.transitionError.surfacedLine }
              : {}),
            ...(result.errors.length ? { observationErrors: result.errors } : {}),
          };
          ctx.managerScenario.activationObservations.push(observation);
          ctx.managerScenario.activationObservations =
            ctx.managerScenario.activationObservations.slice(-32);
          checkCoreManagerActivation(result);
          const status = result.status;
          if (!status) return { done: false };
          if (!result.indicators?.commandFeedback.includes("manager-activated"))
            return { done: false };
          requireSmokeEvidence(
            coreManagerDescriptorMatches(status, {
              piSessionId: rootId,
              canonicalRepoKey: managerScopeKey,
              sessionFile: status.descriptor.piSessionFile,
              coreIdentity: ctx.coreIdentity,
              process: { pid: target.pid, address: target.address, created: target.created_ms },
            }),
            "Manager authority does not match the test-owned Core session and repository",
          );
          managerLease = status.descriptor;
          requireSmokeEvidence(
            dirname(managerLease.piSessionFile) === paths.piSessions &&
              managerLease.piSessionFile.endsWith(`_${rootId}.jsonl`) &&
              !(await exactIsolatedSession(ctx, rootId)) &&
              !(await readManagerRecovery()),
            "Fresh Manager must have an exact intended session path and no durable recovery evidence",
          );
          Object.assign(ctx.managerScenario, {
            activation: "verified-live",
            leaseId: managerLease.leaseId,
            managerSessionId: rootId,
            sessionFile: managerLease.piSessionFile,
          });
          markStage(ctx, "core-manager-marker-write");
          await writeFile(
            join(paths.root, "manager-active.json"),
            JSON.stringify({
              canonicalRepoKey: managerScopeKey,
              leaseId: managerLease.leaseId,
              piSessionId: rootId,
              sessionFile: managerLease.piSessionFile,
            }) + "\n",
            { flag: "wx" },
          );
          return { done: true };
        },
        timing,
      );
      markStage(ctx, "core-manager-readiness-send");
      await send("CORE_MANAGER_READINESS_TURN");
      await waitForEvidence(
        ctx,
        "core-manager-ready-turn",
        async () => {
          provider.verify();
          const session = await exactIsolatedSession(ctx, rootId);
          const recovery = await readManagerRecovery();
          return {
            done:
              session?.path === managerLease.piSessionFile &&
              !!assistantResultForSession(session, "CORE_MANAGER_READINESS_TURN", "READY") &&
              recovery?.piSessionId === rootId &&
              recovery.piSessionFile === session.path,
          };
        },
        timing,
      );
      const { readCoordinatorStartupRecord } = await import("../extension/supervision.ts");
      const retainedResult = (manager, probe) =>
        waitForEvidence(
          ctx,
          "core-assigned-lead-hierarchy",
          async () => {
            provider.verify();
            const session = await exactIsolatedSession(ctx, manager.piSessionId);
            if (
              !session ||
              !assistantResultForSession(session, probe, "CORE_RETAINED_PROBE_COMPLETE")
            )
              return { done: false };
            const calls = sessionEntries(session.contents)
              .flatMap(({ message }) => (message?.role === "assistant" ? message.content : []))
              .filter(({ type, id }) => type === "toolCall" && id === probe);
            const results = sessionEntries(session.contents)
              .map(({ message }) => message)
              .filter((message) => message?.role === "toolResult" && message.toolCallId === probe);
            assert.equal(calls.length, 1);
            assert.deepEqual(calls[0].arguments, { branch: retainedProbes[probe], task: probe });
            assert.equal(results.length, 1);
            assert.equal(results[0].toolName, "delegate_work");
            return { done: true, value: results[0] };
          },
          timing,
        );
      const processInventory = () =>
        relay(async (call) => {
          const { terminals, hidden_finished } = await call("terminal.list", { all: true });
          assert.ok(Array.isArray(terminals), "Core terminal inventory unavailable");
          assert.equal(hidden_finished, 0, "Core terminal inventory omitted finished terminals");
          const records = [];
          for (const { address } of terminals) {
            const { pid, created_ms, cwd, state, argv } = await call("terminal.get", {
              terminal: address,
            });
            records.push({ address, pid, created_ms, cwd, state, argv });
          }
          return records.sort((a, b) => a.address.localeCompare(b.address));
        });
      const checkoutInventory = async () =>
        (
          await run("git", ["worktree", "list", "--porcelain", "-z"], {
            cwd,
            env: coreSmokeGitEnv(),
          })
        ).stdout
          .split("\0")
          .filter((entry) => entry.startsWith("worktree "));
      const readRetained = (manager, branch, id) =>
        readManagerEvidence((runtime) => ({
          authority: readManagerDescriptorStatus(runtime, managerScopeKey),
          assignment: readProjectAssignment(runtime, manager.repoKey, branch),
          state: readLeadCoordinationState(runtime, id),
          startup: readCoordinatorStartupRecord(runtime, id),
          inbox: join(runtime.inbox, createHash("sha256").update(id).digest("hex")),
        }));
      const retainedSnapshot = async (manager, branch, execution) => {
        const evidence = await readRetained(manager, branch, execution.session.id);
        assert.equal(evidence.authority?.live, true);
        assert.deepEqual(evidence.authority.descriptor, manager);
        assert.equal(evidence.assignment?.id, execution.session.id);
        assert.equal(evidence.assignment?.piSessionFile, execution.session.path);
        assert.equal(evidence.assignment?.checkoutPath, execution.process.cwd);
        assert.deepEqual(evidence.state?.startupAttestation?.coreExecution, execution);
        const lead = await exactIsolatedSession(ctx, execution.session.id);
        assert.equal(lead?.path, execution.session.path);
        const processes = await processInventory();
        const checkProcess = ({ process, session }, requireSavedArg) => {
          const observed = processes.filter(({ address }) => address === process.address);
          assert.equal(observed.length, 1);
          assert.equal(observed[0].pid, process.pid);
          assert.equal(observed[0].created_ms, process.created);
          assert.equal(observed[0].cwd, process.cwd);
          assert.equal(observed[0].state, "live");
          if (requireSavedArg) {
            const arg = observed[0].argv.indexOf("--session");
            assert.ok(arg >= 0);
            assert.equal(observed[0].argv[arg + 1], session.path);
          }
        };
        checkProcess(execution, true);
        checkProcess(manager.nativeIdentity.binding, false);
        const checkouts = await checkoutInventory();
        assert.ok(checkouts.includes("worktree " + execution.process.cwd));
        const inbox = (await coreSmokeEntryExists(evidence.inbox))
          ? await readdir(evidence.inbox)
          : [];
        assert.deepEqual(inbox, [], "Unexpected assignment inbox entry");
        return { ...evidence, lead, processes, checkouts };
      };
      const reconcileRetained = async (manager, execution, probe, sendProbe, expectedReceipt) => {
        const branch = retainedProbes[probe];
        const before = await retainedSnapshot(manager, branch, execution);
        await sendProbe(probe);
        const result = await retainedResult(manager, probe);
        assert.equal(result.isError, false);
        const details = {
          ok: expectedReceipt,
          action: "delegate",
          session: execution.session.id,
          branch,
          checkout: execution.process.cwd,
          status: expectedReceipt ? "assignment_persisted" : "handoff_incomplete",
        };
        assert.deepEqual(result.details, details);
        const text = messageText(result.content);
        assert.match(text, /this call did not send the requested task or launch a Lead/i);
        assert.match(
          text,
          expectedReceipt ? /Task acceptance is not verified/ : /Handoff remains unresolved/,
        );
        const after = await retainedSnapshot(manager, branch, execution);
        assert.deepEqual(
          after,
          { ...before, startup: undefined },
          "Reconciliation changed execution, checkout, authority or receipt history",
        );
        return {
          details,
          text,
          unchangedTerminals: after.processes.length,
          unchangedWorktrees: after.checkouts.length,
        };
      };
      markStage(ctx, "core-assigned-lead-hierarchy");
      const beforeProcesses = await processInventory();
      const beforeCheckouts = await checkoutInventory();
      await send("CORE_RETAINED_CANCEL");
      const cancelled = await retainedResult(managerLease, "CORE_RETAINED_CANCEL");
      assert.equal(cancelled.isError, true);
      assert.match(
        messageText(cancelled.content),
        /checkout retained .*Smoke cancellation at exact claimed readiness boundary/,
      );
      const { candidate, attestation } = JSON.parse(await readFile(retainedFault, "utf8"));
      const { execution } = candidate.core;
      const claimed = await retainedSnapshot(managerLease, retainedBranch, execution);
      assert.deepEqual(claimed.startup, candidate);
      assert.deepEqual(claimed.state.startupAttestation, attestation);
      assert.equal(attestation.launchId, candidate.launchId);
      assert.equal(attestation.assignmentId, candidate.sessionId);
      assert.equal(attestation.result, "verified");
      assert.equal(candidate.phase, "claimed");
      assert.equal(candidate.role, "assigned-lead");
      assert.equal(candidate.branch, retainedBranch);
      assert.equal(candidate.core.leaseId, managerLease.leaseId);
      assert.deepEqual(candidate.core.owner, managerLease.nativeIdentity.binding);
      assert.deepEqual(execution.server, candidate.core.owner.server);
      assert.equal(candidate.canonicalRepoKey, managerScopeKey);
      assert.equal(candidate.assignmentRepoKey, managerLease.repoKey);
      assert.equal(candidate.sessionId, execution.session.id);
      assert.equal(candidate.sessionFile, execution.session.path);
      assert.equal(candidate.checkoutPath, execution.process.cwd);
      assert.equal(candidate.definition, claimed.assignment.definition);
      assert.equal(claimed.processes.length, beforeProcesses.length + 1);
      assert.deepEqual(
        claimed.processes.filter(({ address }) => address !== execution.process.address),
        beforeProcesses,
      );
      assert.equal(claimed.checkouts.length, beforeCheckouts.length + 1);
      assert.deepEqual(
        claimed.checkouts.filter((entry) => entry !== "worktree " + execution.process.cwd),
        beforeCheckouts,
      );
      const receiptScope = {
        managerId: rootId,
        leaseId: managerLease.leaseId,
        branch: retainedBranch,
      };
      const assignmentEntries = (lead) =>
        sessionEntries(lead.contents).filter(
          ({ customType }) => customType === "pi-herdsman-project_assignment",
        );
      assert.equal(assignmentEntries(claimed.lead).length, 0);
      const missing = await reconcileRetained(
        managerLease,
        execution,
        "CORE_RETAINED_MISSING",
        send,
        false,
      );

      // Supply one saved-history receipt that differs only in the Manager lease; never deliver it to Pi.
      const { appendFile } = await import("node:fs/promises");
      const lastEntry = sessionEntries(claimed.lead.contents).at(-1);
      const mismatchedReceipt = {
        type: "custom_message",
        customType: "pi-herdsman-project_assignment",
        id: randomUUID().slice(0, 8),
        parentId: lastEntry.id,
        timestamp: new Date().toISOString(),
        content: "Smoke fixture: receipt for a different Manager lease",
        display: true,
        details: {
          id: candidate.sessionId,
          leaseId: randomUUID(),
          fromSessionId: rootId,
          toSessionId: candidate.sessionId,
          leadSessionId: candidate.sessionId,
          branch: retainedBranch,
        },
      };
      await appendFile(execution.session.path, JSON.stringify(mismatchedReceipt) + "\n");
      const mismatchedLead = await exactIsolatedSession(ctx, candidate.sessionId);
      assert.deepEqual(assignmentEntries(mismatchedLead), [mismatchedReceipt]);
      assert.equal(coreProjectAssignmentReceipts(mismatchedLead, receiptScope).length, 0);
      const mismatch = await reconcileRetained(
        managerLease,
        execution,
        "CORE_RETAINED_MISMATCH",
        send,
        false,
      );
      const retainedTerminal = { terminal: execution.process.address };
      const sameRetainedTerminal = (record) =>
        record.address === execution.process.address &&
        record.created_ms === execution.process.created &&
        record.cwd === execution.process.cwd &&
        record.argv[record.argv.indexOf("--session") + 1] === execution.session.path;
      await sendCommand(
        retainedTerminal,
        async (call) => {
          const record = await call("terminal.get", retainedTerminal);
          return (
            sameRetainedTerminal(record) &&
            record.state === "live" &&
            record.pid === execution.process.pid
          );
        },
        "/quit",
      );
      await waitForEvidence(
        ctx,
        "core-assigned-lead-exit",
        () =>
          relay(async (call) => {
            const record = await call("terminal.get", retainedTerminal);
            assert.ok(sameRetainedTerminal(record));
            if (record.state !== "finished") return { done: false };
            assert.equal(record.exit_code, 0);
            assert.equal(record.signal, null);
            return { done: true };
          }),
        timing,
      );
      const observeProfileManager = (observe, readStartup, released) =>
        readManagerEvidence((runtime, key) => {
          const result = observe({
            path: managerDescriptorPath(key),
            readStatus: () => readManagerDescriptorStatus(runtime, key),
            readLock: readManagerLockStatus,
            readStartup: () => readStartup(runtime),
          });
          return result.done && released ? { done: released(runtime, key) } : result;
        });
      const manualStop = coreProfileManagerObserver({ started: managerLease });
      const manualReadStartup = () =>
        requireSmokeEvidence(false, "Manual Manager release must not read startup records");
      const beforeLeave = await observeProfileManager(manualStop, manualReadStartup);
      requireSmokeEvidence(
        !beforeLeave.done &&
          beforeLeave.value &&
          isDeepStrictEqual(beforeLeave.value, managerLease),
        "Manual Manager lease changed before leave",
      );
      const releaseReceipt = await sendCommand(terminal, ready, "/manager-leave");
      ctx.managerScenario.releaseCommandReceipt = {
        dispatch: "terminal.keys",
        turn: releaseReceipt.turn,
        exactlyOnce: true,
      };
      await waitForEvidence(
        ctx,
        "core-manager-release",
        () =>
          observeProfileManager(
            manualStop,
            manualReadStartup,
            (runtime, key) => !readManagerRecoveryReference(runtime, key),
          ),
        timing,
      );
      await sendCommand(terminal, ready, "/chief");
      const profileChief = await waitForEvidence(
        ctx,
        "core-chief-profile",
        async () => {
          const chief = await readChief();
          return { done: chief?.piSessionId === rootId, value: chief };
        },
        timing,
      );
      const agentProbe = "CORE_COORDINATOR_AGENT_PROBE";
      const waitForCoordinatorAgent = (ownerId) =>
        waitForEvidence(
          ctx,
          "core-coordinator-agent",
          async () => {
            provider.verify();
            const owner = await exactIsolatedSession(ctx, ownerId);
            return { done: !!owner && !!(await herdrCoreChildEvidence(ctx, relay, owner, label)) };
          },
          timing,
        );
      await send(agentProbe);
      await waitForCoordinatorAgent(rootId);
      const observeProfile = (observe) =>
        observeProfileManager(observe, (runtime) => {
          const owner = profileChief.nativeIdentity?.binding;
          requireSmokeEvidence(
            chiefLeaseIsHeld(runtime) &&
              isDeepStrictEqual(readChiefDescriptor(runtime.descriptor), profileChief) &&
              owner?.server.id === ctx.coreIdentity.coreId &&
              owner.server.endpoint === ctx.coreIdentity.endpoint &&
              owner.process.pid === target.pid &&
              owner.process.address === target.address &&
              owner.process.created === target.created_ms,
            "Manager startup Chief identity changed",
          );
          return listCoordinatorStartupRecords(runtime);
        });
      const startup = coreProfileManagerObserver({
        chief: profileChief,
        cwd,
        repoKey: managerScopeKey,
      });
      await send("CORE_CHIEF_PROFILE_SMOKE");
      const started = await waitForEvidence(
        ctx,
        "core-chief-profile-startup",
        async () => {
          provider.verify();
          const chief = await exactIsolatedSession(ctx, rootId);
          const { value: child, execution } = await observeProfile(startup);
          if (execution) {
            const { address, pid, created } = execution.process;
            const current = await relay((call) => call("terminal.get", { terminal: address }));
            const sessionArg = current.argv?.indexOf("--session") ?? -1;
            requireSmokeEvidence(
              current.state === "live" &&
                current.address === address &&
                current.pid === pid &&
                current.created_ms === created &&
                current.cwd === cwd &&
                sessionArg >= 0 &&
                current.argv.lastIndexOf("--session") === sessionArg &&
                current.argv[sessionArg + 1] === execution.session.path,
              "Manager startup execution changed",
            );
          }
          if (
            !child ||
            !chief ||
            !assistantResultForSession(chief, "CORE_CHIEF_PROFILE_SMOKE", "MANAGER_STARTED")
          )
            return { done: false };
          const session = await exactIsolatedSession(ctx, child.piSessionId);
          requireSmokeEvidence(
            session?.path === child.piSessionFile &&
              child.piSessionId !== rootId &&
              child.nativeIdentity?.binding.process.cwd === cwd,
            "Chief did not start an exact test-owned Manager session",
          );
          return { done: true, value: child };
        },
        timing,
      );
      const childTerminal = { terminal: started.nativeIdentity.binding.process.address };
      const childReady = async (call) => {
        const observed = await call("terminal.get", childTerminal);
        return (
          observed.state === "live" &&
          observed.cwd === cwd &&
          coreManagerDescriptorMatches(
            { live: true, descriptor: started },
            {
              piSessionId: started.piSessionId,
              canonicalRepoKey: managerScopeKey,
              sessionFile: started.piSessionFile,
              coreIdentity: ctx.coreIdentity,
              process: {
                pid: observed.pid,
                address: observed.address,
                created: observed.created_ms,
              },
            },
          )
        );
      };
      await relay(async (call) => {
        requireSmokeEvidence(
          await childReady(call),
          "Chief-started Manager identity changed before input",
        );
        const result = await call("terminal.send", {
          ...childTerminal,
          text: "CORE_CHIEF_STARTED_MANAGER_TURN",
        });
        requireSmokeEvidence(
          Number.isSafeInteger(result?.turn) && result.turn >= 0,
          "Manager input dispatch receipt invalid",
        );
      });
      await waitForEvidence(
        ctx,
        "core-chief-profile",
        async () => {
          provider.verify();
          const session = await exactIsolatedSession(ctx, started.piSessionId);
          return {
            done:
              !!session &&
              !!assistantResultForSession(
                session,
                "CORE_CHIEF_STARTED_MANAGER_TURN",
                "MANAGER_PROFILE_VERIFIED",
              ),
          };
        },
        timing,
      );
      const sendManagerProbe = (text) =>
        relay(async (call) => {
          requireSmokeEvidence(
            await childReady(call),
            "Manager identity changed before Agent probe",
          );
          await call("terminal.send", { ...childTerminal, text });
        });
      const refProbe = "CORE_COORDINATOR_REF_PROBE";
      await sendManagerProbe(refProbe);
      await waitForEvidence(
        ctx,
        "core-coordinator-agent",
        async () => {
          provider.verify();
          const owner = await exactIsolatedSession(ctx, started.piSessionId);
          return {
            done:
              !!owner &&
              !!assistantResultForSession(owner, refProbe, "CORE_COORDINATOR_REF_REFUSED"),
          };
        },
        timing,
      );
      await sendManagerProbe(agentProbe);
      await waitForCoordinatorAgent(started.piSessionId);

      const readHierarchy = () =>
        readManagerEvidence((runtime) => {
          const assignment = readProjectAssignment(runtime, started.repoKey, coreHierarchyBranch);
          const state = assignment && readLeadCoordinationState(runtime, assignment.id);
          return { assignment, state };
        });
      markStage(ctx, "core-assigned-lead-hierarchy");
      await sendManagerProbe(coreHierarchyProbe);
      const hierarchy = await waitForEvidence(
        ctx,
        "core-assigned-lead-hierarchy",
        async () => {
          provider.verify();
          const manager = await exactIsolatedSession(ctx, started.piSessionId);
          if (!manager) return { done: false };
          assertNoFailedProjectDelegation(manager.contents, coreHierarchyBranch);
          const accepted = staffDelegateResults(manager.contents).filter(
            (row) => row.branch === coreHierarchyBranch,
          );
          requireSmokeEvidence(accepted.length <= 1, "Duplicate Core project delegation");
          if (!accepted.length) return { done: false };
          const { assignment, state } = await readHierarchy();
          const proof = state?.startupAttestation?.coreExecution;
          const lead = assignment && (await exactIsolatedSession(ctx, assignment.id));
          const leadEntries = lead ? sessionEntries(lead.contents) : [];
          const definition = lead && readCoordinatorDefinitionBinding(leadEntries, lead.id);
          requireSmokeEvidence(
            assignment &&
              accepted[0].status === "ready" &&
              accepted[0].session === assignment.id &&
              accepted[0].checkout === assignment.checkoutPath &&
              assignment.definition === "managed-lead" &&
              definition?.name === assignment.definition &&
              definition.category === "lead" &&
              state?.role === "lead" &&
              state.startupAttestation?.assignmentId === assignment.id &&
              proof?.server.id === ctx.coreIdentity.coreId &&
              proof.server.endpoint === ctx.coreIdentity.endpoint &&
              proof.session.id === assignment.id &&
              proof.session.path === assignment.piSessionFile &&
              proof.process.cwd === assignment.checkoutPath &&
              lead?.path === assignment.piSessionFile &&
              leadEntries[0]?.cwd === assignment.checkoutPath &&
              ![rootId, started.piSessionId].includes(lead.id),
            "Core project startup did not match the durable Assigned Lead identity",
          );
          const receipts = coreProjectAssignmentReceipts(lead, {
            managerId: started.piSessionId,
            leaseId: started.leaseId,
            branch: coreHierarchyBranch,
          });
          requireSmokeEvidence(receipts.length <= 1, "Duplicate Core project assignment receipt");
          if (!receipts.length) return { done: false };
          const parent = await herdrCoreChildEvidence(ctx, relay, lead, coreHierarchyParent);
          if (!parent) return { done: false };
          const parentSession = await exactIsolatedSession(ctx, parent.sessionId);
          const nested = await herdrCoreChildEvidence(
            ctx,
            relay,
            parentSession,
            "smoke-herdr-core-leaf",
          );
          requireSmokeEvidence(
            nested &&
              nested.finishedMs <= parent.finishedMs &&
              new Set([rootId, manager.id, lead.id, parent.sessionId, nested.sessionId]).size ===
                5 &&
              !correlatedAgentReceipts(
                sessionEntries(lead.contents),
                nested.resultIdentity,
                lead.id,
              ).length,
            "Core nested Agent did not settle once to its direct parent before parent exit",
          );
          const reports = leadEntries.filter(
            ({ type, customType, data }) =>
              type === "custom" &&
              customType === "pi-herdsman-herd-run" &&
              data?.sessionId === lead.id &&
              data.phase === "report_sent" &&
              data.kind === "herd_settlement",
          );
          requireSmokeEvidence(reports.length <= 1, "Duplicate Assigned Lead settlement report");
          if (!reports.length) return { done: false };
          const delivered = sessionEntries(manager.contents).filter(
            ({ type, customType, details }) =>
              type === "custom_message" &&
              customType === "pi-herdsman-project_message" &&
              details?.id === reports[0].data.reportId &&
              details.fromSessionId === lead.id &&
              details.repoKey === assignment.repoKey &&
              details.branch === coreHierarchyBranch &&
              details.kind === "herd_settlement",
          );
          requireSmokeEvidence(
            delivered.length <= 1,
            "Duplicate Manager settlement report receipt",
          );
          return {
            done: delivered.length === 1,
            value: { assignment, proof, parent, nested, reportId: reports[0].data.reportId },
          };
        },
        timing,
      );
      markStage(ctx, "core-assigned-lead-staff");
      await sendManagerProbe(coreHierarchyStaffProbe);
      await waitForEvidence(
        ctx,
        "core-assigned-lead-staff",
        async () => {
          provider.verify();
          const manager = await exactIsolatedSession(ctx, started.piSessionId);
          if (
            !manager ||
            !assistantResultForSession(
              manager,
              coreHierarchyStaffProbe,
              "CORE_ASSIGNED_LEAD_STAFF_OBSERVED",
            )
          )
            return { done: false };
          const entries = sessionEntries(manager.contents);
          const staff = entries.filter(
            ({ message }) =>
              message?.role === "toolResult" &&
              message.toolName === "list_staff" &&
              message.toolCallId === "smoke-list_staff" &&
              !message.isError,
          );
          requireSmokeEvidence(
            staff.length === 1 &&
              staff[0].message.details?.ok === true &&
              isDeepStrictEqual(staff[0].message.details.work, [
                {
                  branch: coreHierarchyBranch,
                  session: hierarchy.assignment.id,
                  status: "active",
                },
                {
                  branch: retainedBranch,
                  session: candidate.sessionId,
                  status: "unknown",
                },
              ]),
            "Core Manager staff did not distinguish the exact active Assigned Lead from the retained assignment",
          );
          requireSmokeEvidence(
            ![hierarchy.parent, hierarchy.nested].some(
              ({ resultIdentity }) =>
                correlatedAgentReceipts(entries, resultIdentity, manager.id).length,
            ),
            "Assigned Lead Agent results leaked to the Manager",
          );
          return { done: true };
        },
        timing,
      );
      const persisted = await reconcileRetained(
        started,
        hierarchy.proof,
        "CORE_RETAINED_PERSISTED",
        sendManagerProbe,
        true,
      );
      await writeFile(
        join(paths.root, "retained-handoff.json"),
        JSON.stringify({ missing, mismatch, persisted, retainedLeadExitVerified: true }) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      const leadProcess = hierarchy.proof.process;
      const leadTerminal = { terminal: leadProcess.address };
      const sameLeadTerminal = (terminal) => {
        const arg = terminal.argv?.indexOf("--session") ?? -1;
        return (
          terminal.address === leadProcess.address &&
          terminal.created_ms === leadProcess.created &&
          terminal.cwd === leadProcess.cwd &&
          arg >= 0 &&
          terminal.argv[arg + 1] === hierarchy.proof.session.path
        );
      };
      markStage(ctx, "core-assigned-lead-exit");
      await sendCommand(
        leadTerminal,
        async (call) => {
          const terminal = await call("terminal.get", leadTerminal);
          return (
            sameLeadTerminal(terminal) &&
            terminal.state === "live" &&
            terminal.pid === leadProcess.pid
          );
        },
        "/quit",
      );
      await waitForEvidence(
        ctx,
        "core-assigned-lead-exit",
        async () => {
          provider.verify();
          const terminal = await relay((call) => call("terminal.get", leadTerminal));
          requireSmokeEvidence(
            sameLeadTerminal(terminal),
            "Assigned Lead terminal identity changed",
          );
          if (terminal.state !== "finished") return { done: false };
          requireSmokeEvidence(
            terminal.exit_code === 0 && terminal.signal === null,
            "Assigned Lead did not exit cleanly",
          );
          requireSmokeEvidence(
            isDeepStrictEqual((await readHierarchy()).assignment, hierarchy.assignment),
            "Assigned Lead exit changed the durable assignment",
          );
          return { done: true };
        },
        timing,
      );
      finalProjectResult = `Project ${coreHierarchyBranch} completed; Assigned Lead ${hierarchy.assignment.id} settlement ${hierarchy.reportId}.`;
      markStage(ctx, "core-chief-project-result");
      await sendManagerProbe("CORE_REPORT_FINAL_PROJECT_RESULT");
      await waitForEvidence(
        ctx,
        "core-chief-project-result",
        async () => {
          provider.verify();
          const manager = await exactIsolatedSession(ctx, started.piSessionId);
          const chief = await exactIsolatedSession(ctx, rootId);
          if (!manager || !chief) return { done: false };
          const sent = sessionEntries(manager.contents).filter(
            ({ message }) =>
              message?.role === "toolResult" &&
              message.toolName === "message_chief" &&
              message.toolCallId === "smoke-message_chief",
          );
          if (!sent.length) return { done: false };
          const id = sent[0].message.details?.id;
          requireSmokeEvidence(
            sent.length === 1 &&
              !sent[0].message.isError &&
              typeof id === "string" &&
              id.length > 0,
            "Manager did not queue exactly one final project result for Chief",
          );
          const expected = {
            kind: "manager_message",
            id,
            leaseId: started.leaseId,
            fromSessionId: started.piSessionId,
            leadSessionId: started.piSessionId,
            toSessionId: rootId,
          };
          const delivered = sessionEntries(chief.contents).filter(
            (entry) =>
              entry.type === "custom_message" &&
              entry.details?.toSessionId === rootId &&
              coordinationMessageDelivered(expected, chief.id, [entry]) &&
              String(entry.content).includes(finalProjectResult),
          );
          requireSmokeEvidence(
            delivered.length <= 1,
            "Duplicate Chief final project result receipt",
          );
          return { done: delivered.length === 1 };
        },
        timing,
      );
      markStage(ctx, "core-chief-profile-shutdown");
      const beforeQuit = await readManagerStatus();
      requireSmokeEvidence(
        beforeQuit?.live && isDeepStrictEqual(beforeQuit.descriptor, started),
        "Chief-started Manager lease changed before quit",
      );
      await sendCommand(childTerminal, childReady, "/quit");
      const shutdown = coreProfileManagerObserver({ started });
      await waitForEvidence(
        ctx,
        "core-chief-profile-shutdown",
        () => observeProfile(shutdown),
        timing,
      );
      await leaveChief("core-chief-profile");
      Object.assign(ctx.managerScenario, {
        release: "exact-owned-lease-absent-after-manager-leave",
        outcome: "passed",
      });
      await writeFile(
        join(paths.root, "manager-scenario.json"),
        JSON.stringify(
          {
            revision,
            pi: packageMetadata.piHerdsman.runtime.pi,
            core: coreVersion,
            rootId,
            rootTerminal: target.address,
            coreIdentity: verifyHerdrCoreIdentity(ctx.coreIdentity),
            repo: managerScopeKey,
            leaseId: managerLease.leaseId,
            executionMode: "tui",
            freshChief: ctx.managerScenario.freshChief,
            recoveryPublishedOnFirstTurn: true,
            providerProfiles: ["manual Manager", "Chief-started Manager"],
            coordinatorAgentOwners: [rootId, started.piSessionId],
            readinessBarrier: ctx.managerScenario.readinessBarrier,
            commandReceipt: ctx.managerScenario.commandReceipt,
            activation: "verified-live",
            transitionObservations: ctx.managerScenario.activationObservations,
            releaseCommandReceipt: ctx.managerScenario.releaseCommandReceipt,
            release: "exact-owned-lease-absent-after-manager-leave",
          },
          null,
          2,
        ) + "\n",
        { flag: "wx" },
      );
      phase = "cleanup";
      markStage(ctx, "herdr-core-supervision-cleanup");
      await waitForEvidence(
        ctx,
        "herdr-core-supervision-cleanup",
        () =>
          relay(async (call) => {
            const observed = await call("terminal.get", childTerminal);
            const expected = started.nativeIdentity.binding.process;
            requireSmokeEvidence(
              observed.pid === expected.pid &&
                observed.address === expected.address &&
                observed.created_ms === expected.created &&
                observed.cwd === cwd,
              "Chief-started Manager terminal identity changed before cleanup verification",
            );
            if (observed.state !== "finished") return { done: false };
            requireSmokeEvidence(
              observed.exit_code === 0 && observed.signal === null,
              "Chief-started Manager did not exit naturally",
            );
            return { done: true };
          }),
        { timeoutMs: 15_000, stallMs: 15_000 },
      );
      requireSmokeEvidence(
        !(await readManagerStatus()),
        "Manager authority remains after normal release",
      );
      await readManagerEvidence(async (runtime) => {
        for (const record of [runtime.lock, runtime.descriptor]) {
          requireSmokeEvidence(
            !(await coreSmokeEntryExists(record)),
            "Chief authority record remains after normal release",
          );
        }
      });
    } else {
      for (const [index, scenario] of herdrCoreCases.entries()) {
        markStage(ctx, "herdr-core-prompt-dispatch");
        await send(scenario.prompt);
        await waitForEvidence(
          ctx,
          "herdr-core-" + scenario.prompt.split(" ").at(-1),
          async () => {
            try {
              provider.verify();
            } catch (error) {
              if (index === 0 && !provider.requests.has("herdr-core-lead"))
                error.coreEvidence = await initialCoreEvidence(
                  error,
                  () => exactIsolatedSession(ctx, rootId),
                  cwd,
                );
              throw error;
            }
            const session = await exactIsolatedSession(ctx, rootId);
            if (!session) return { done: false };
            requireSmokeEvidence(
              sessionEntries(session.contents)[0]?.cwd === cwd,
              "Lead session cwd mismatch",
            );
            const children = await Promise.all(
              scenario.labels.map((label) => herdrCoreChildEvidence(ctx, relay, session, label)),
            );
            const herd = sessionEntries(session.contents).filter(
              (entry) => entry.type === "custom" && entry.customType === "pi-herdsman-herd-run",
            );
            requireSmokeEvidence(
              !herd.some(({ data }) => data?.phase === "report_pending"),
              "Ordinary Core tracked a supervisory report",
            );
            const runs = herd.filter(({ data }) => data?.phase === "finished");
            const ready =
              children.every(Boolean) &&
              !!assistantResultForSession(session, scenario.prompt, "HERDR_CORE_LEAD_COMPLETED") &&
              runs.length === index + 1 &&
              herd.some(
                ({ data }) =>
                  data?.phase === "started" &&
                  data.sessionId === rootId &&
                  data.reportId === runs.at(-1)?.data?.reportId,
              );
            if (!ready)
              return {
                done: false,
                progress: {
                  bytes: session.contents.length,
                  children: children.filter(Boolean).length,
                },
              };
            if (scenario.parallel) {
              const [a, b] = children;
              requireSmokeEvidence(
                Math.max(a.createdMs, b.createdMs) < Math.min(a.finishedMs, b.finishedMs),
                "Parallel native executions did not overlap",
              );
            }
            if (scenario.nested) {
              const [parent] = children;
              const parentSession = await exactIsolatedSession(ctx, parent.sessionId);
              const leaf = await herdrCoreChildEvidence(
                ctx,
                relay,
                parentSession,
                "smoke-herdr-core-leaf",
              );
              requireSmokeEvidence(
                leaf && leaf.finishedMs <= parent.finishedMs,
                "Nested leaf did not settle to its parent before parent exit",
              );
              requireSmokeEvidence(
                !sessionEntries(session.contents).some(
                  (entry) =>
                    entry.customType === "pi-herdsman-agent-result" &&
                    entry.details?.requestId === leaf.requestId,
                ),
                "Nested leaf result leaked to the root",
              );
              children.push(leaf);
            }
            finished.push(...children);
            return { done: true };
          },
          timing,
        );
      }
      for (const field of ["sessionId", "requestId", "runId", "address"])
        requireSmokeEvidence(
          new Set(finished.map((item) => item[field])).size === 6,
          "Core smoke child identity was reused: " + field,
        );
      requireSmokeEvidence(
        provider.requests.size === 3,
        "Missing real Pi provider requests for all simulated roles",
      );
      const provenance = {
        revision,
        pi: packageMetadata.piHerdsman.runtime.pi,
        core: coreVersion,
        rootId,
        rootTerminal: target.address,
        children: finished,
        requests: Object.fromEntries(provider.requests),
      };
      await writeFile(
        join(paths.root, "scenario.json"),
        JSON.stringify(provenance, null, 2) + "\n",
        {
          flag: "wx",
        },
      );
    }
    phase = "cleanup";
    markStage(ctx, "herdr-core-lead-quit");
    await send("/quit");
    await waitForEvidence(
      ctx,
      "herdr-core-lead-exit",
      () =>
        relay(async (call) => {
          const current = await call("terminal.get", terminal);
          verifyHerdrCoreLead(current, launch, target, false);
          if (current.state !== "finished") return { done: false };
          requireSmokeEvidence(
            current.exit_code === 0 && current.signal === null,
            "Isolated Lead did not exit naturally",
          );
          return { done: true };
        }),
      { timeoutMs: 15000, stallMs: 15000 },
    );
    await stopHerdrCoreServer(ctx, relay, coreServer);
    await writeFile(
      join(paths.root, "cleanup.json"),
      JSON.stringify({ leadExitCode: 0, coreExitCode: 0 }) + "\n",
      { flag: "wx" },
    );
    if (summaryDirectory) {
      phase = "summary";
      markStage(ctx, "herdr-core-public-summary");
      const finalSource = await herdrCoreSource();
      if (finalSource.trackedChanges || finalSource.head !== revision)
        throw new Error("Tracked source changed during Core smoke");
      await writeHerdrCorePublicSummary(summaryDirectory, {
        scenario: args.scenario,
        revision,
        pi: piVersion,
        core: coreVersion,
      });
    }
    console.log("smoke " + args.scenario + ": PASS");
  } catch (error) {
    const outcome =
      phase === "cleanup"
        ? "CLEANUP_FAIL"
        : phase === "admission"
          ? "ADMISSION_FAIL"
          : phase === "summary"
            ? "EVIDENCE_FAIL"
            : classifySmokeFailure(phase, error);
    const diagnostic = sanitizeHerdrCorePublicText(
      "smoke " + args.scenario + ": " + outcome + "\n" + formatSmokeFailure(error, ctx.stage),
      coreServer?.endpoint ?? "<no-endpoint>",
    );
    console.error(diagnostic);
    process.exitCode = 1;
    if (ctx.paths) {
      if (ctx.managerScenario)
        await writeFile(
          join(ctx.paths.root, "scenario.json"),
          JSON.stringify(
            {
              ...ctx.managerScenario,
              outcome: "failed",
              failedStage: ctx.stage,
              ...(ctx.coreIdentity ? { coreIdentity: ctx.coreIdentity } : {}),
              failure: sanitizeHerdrCorePublicText(
                formatSmokeFailure(error, ctx.stage),
                coreServer?.endpoint ?? "<no-endpoint>",
              ),
            },
            null,
            2,
          ) + "\n",
          { flag: "wx" },
        ).catch(reportFailureEvidenceWriteError);
      await writeFile(join(ctx.paths.root, "failure.txt"), diagnostic + "\n", { flag: "wx" }).catch(
        reportFailureEvidenceWriteError,
      );
    }
  } finally {
    provider?.close();
    // If dispatch or settlement was ambiguous, do not stop the terminal or its server.
    coreServer?.child.unref();
    if (ctx.paths) console.log("private Core smoke evidence retained at " + ctx.paths.root);
  }
}

async function main() {
  const args = parseSmokeArgs(process.argv.slice(2));
  const installedDirectory = process.env.PI_HERDSMAN_SMOKE_INSTALLED_PACKAGE_DIR;
  if (installedDirectory !== undefined) {
    if (!["herdr-core", "herdr-tui"].includes(args.scenario) || !args.simulated)
      throw new Error(
        "PI_HERDSMAN_SMOKE_INSTALLED_PACKAGE_DIR requires herdr-core or herdr-tui with --simulated",
      );
    if (process.env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR !== undefined)
      throw new Error("Installed smoke does not support checkout-source public summaries");
  }
  if (args.scenario === "herdr-cross-backend") {
    const { runCrossBackendSmoke } = await import("./herdr-cross-backend-smoke.mjs");
    return runCrossBackendSmoke(args, {
      repoRoot,
      run,
      createIsolation,
      prepareHerdr,
      herdr,
      herdrCoreSource,
      coreSmokeGitEnv,
      shellCommand,
      startParent,
      createParentWorkspace,
      waitForEvidence,
      exactIsolatedSession,
    });
  }
  if (args.scenario === "herdr-core-recovery") return runHerdrCoreSmoke(args);
  if (args.scenario === "herdr-core" || args.scenario === "herdr-core-supervision")
    return runHerdrCoreSmoke(args, installedDirectory);
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const scenario = args.scenario;
  const macStartup =
    process.platform === "darwin" &&
    args.simulated &&
    ["herdr-tui", "manager-handoff", "manager-merge"].includes(scenario);
  let preflightEvidence;
  let model;
  let installed;
  try {
    if (installedDirectory !== undefined)
      installed = await installedSmokePackage(installedDirectory);
    preflightEvidence = await preflight(pkg);
    model = await selectSmokeModel(args);
    if (!installed) {
      await run("npm", ["run", "build", "--", "--portable"], { cwd: repoRoot });
      if (macStartup) await run("sh", ["scripts/build-herdr-core-observer.sh"], { cwd: repoRoot });
    }
  } catch (error) {
    console.error(`smoke ${scenario}: SETUP FAIL\n${formatSmokeFailure(error, "preflight-build")}`);
    try {
      const artifact = await preserveFailureEvidence({
        scenario,
        mode: args.simulated ? "simulated" : "live",
        outcome: "SETUP_FAIL",
        stage: "preflight-build",
        errorCode: typeof error?.code === "string" ? error.code.slice(0, 80) : null,
        lastVerified: null,
        processesVerified: 0,
        sessionStartObserved: false,
        firstRequestObserved: false,
        firstRequestVerified: false,
        cleanup: "NOT_REQUIRED",
      });
      reportFailureEvidence(artifact);
    } catch (evidenceError) {
      reportFailureEvidenceWriteError(evidenceError);
    }
    process.exitCode = 1;
    return;
  }
  let paths;
  try {
    paths = await createIsolation();
  } catch (error) {
    console.error(`smoke ${scenario}: SETUP FAIL\n${formatSmokeFailure(error, "isolation")}`);
    try {
      const artifact = await preserveFailureEvidence({
        scenario,
        mode: args.simulated ? "simulated" : "live",
        outcome: "SETUP_FAIL",
        stage: "isolation",
        errorCode: typeof error?.code === "string" ? error.code.slice(0, 80) : null,
        lastVerified: null,
        processesVerified: 0,
        sessionStartObserved: false,
        firstRequestObserved: false,
        firstRequestVerified: false,
        cleanup: "NOT_REQUIRED",
      });
      reportFailureEvidence(artifact);
    } catch (evidenceError) {
      reportFailureEvidenceWriteError(evidenceError);
    }
    process.exitCode = 1;
    return;
  }
  const owned = {};
  const ctx = {
    repoRoot,
    candidateExtension: installed?.extension ?? join(repoRoot, "dist", "index.js"),

    herdrStateExtension: paths.herdrStateExtension,
    ...(scenario === "chief-tree" || scenario === "supervisor-agent"
      ? {
          chiefTreeProbeExtension: join(paths.piAgent, "extensions", "chief-tree-tools.mjs"),
          chiefTreeResultFile: join(paths.root, "chief-tree-tools.json"),
        }
      : {}),
    sessionName: undefined,
    paths,
    model,
    simulated: args.simulated,
    ...(args.simulated || scenario === "terminal-failure"
      ? {
          simulatedProviderExtension: join(paths.piAgent, "extensions", "smoke-faux.ts"),
        }
      : {}),
    managerReadyTimeoutMs: args.managerReadyTimeoutMs ?? DEFAULT_MANAGER_READY_TIMEOUT_MS,
    managerRecoveryDiagnostics: args.managerRecoveryDiagnostics,
    managerExternalRemoval: args.managerExternalRemoval,
    managerRemovalAcceptance: args.managerRemovalAcceptance,
    expectedPackage: installed?.packageId ?? `${pkg.name}@${pkg.version}`,
    scenario,
    owned,
    expectedPiVersion: preflightEvidence.piVersion,
    preflight: preflightEvidence,
  };

  ctx.initialPrompt = initialPromptForScenario(scenario, ctx);
  let failure;
  let phase = "setup";
  let evidence;
  try {
    ctx.rootCwd = installed
      ? paths.root
      : scenario === "manager-bootstrap"
        ? join(paths.root, "manager-bootstrap-project")
        : scenario === "agent-crash-recovery"
          ? join(paths.root, "crash-recovery-project")
          : scenario === "deep-chain"
            ? join(paths.root, "deep-chain-project")
            : scenario === "manager-recovery" ||
                scenario === "terminal-failure" ||
                scenario === "agent-terminal-failure" ||
                scenario === "manager-handoff" ||
                scenario === "role-switching" ||
                scenario === "manager-merge" ||
                scenario === "supervisor-agent"
              ? await prepareManagerRepository(paths)
              : repoRoot;
    if (installed)
      await copyFile(join(installedDirectory, "package.json"), join(ctx.rootCwd, "package.json"));
    if (scenario === "manager-bootstrap") await mkdir(ctx.rootCwd);
    if (scenario === "agent-crash-recovery" || scenario === "deep-chain")
      await mkdir(ctx.rootCwd, { recursive: true });
    if (
      scenario === "manager-bootstrap" ||
      scenario === "manager-recovery" ||
      scenario === "terminal-failure" ||
      scenario === "agent-terminal-failure" ||
      scenario === "manager-handoff" ||
      scenario === "manager-merge" ||
      scenario === "role-switching" ||
      scenario === "supervisor-agent"
    ) {
      ctx.primaryCheckoutPath = ctx.rootCwd;
    }
    await prepareHerdr(paths);
    const parent = await startParent(paths, owned);
    ctx.parentEnv = parent.env;
    ctx.parentName = parent.name;
    ctx.preflight = {
      ...preflightEvidence,
      ...(await preflightParent(pkg, parent.env)),
    };
    ctx.rootWorkspaceId = await createParentWorkspace(paths, parent, owned, ctx.rootCwd);
    ctx.parentEnv = { ...parent.env, HERDR_WORKSPACE_ID: ctx.rootWorkspaceId };
    if (ctx.simulatedProviderExtension) {
      await copyFile(join(repoRoot, "scripts", "smoke-faux.mjs"), ctx.simulatedProviderExtension);
      if (macStartup) {
        const { helper } = await installedHerdrCoreSmokeArtifacts(installedDirectory ?? repoRoot);
        const build = {
          version: installed?.packageId.split("@").at(-1) ?? pkg.version,
          sha256: createHash("sha256")
            .update(await readFile(ctx.candidateExtension))
            .digest("hex"),
        };
        ctx.macStartup = {
          helper,
          build,
          smokeRun: randomUUID(),
          node: await realpath(process.execPath),
          uid: process.getuid(),
        };
        await writeFile(
          join(paths.piAgent, "smoke-mac-startup.json"),
          JSON.stringify({
            helper,
            smokeRun: ctx.macStartup.smokeRun,
            candidate: ctx.candidateExtension,
            integration: ctx.herdrStateExtension,
            cli: await realpath(worktreePi),
          }),
          { flag: "wx", mode: 0o600 },
        );
      }
      if (scenario === "herdr-tui" || scenario === "continuation" || scenario === "active-stop")
        await prepareFauxAgentOverlays(
          paths,
          ctx.simulatedProviderExtension,
          scenario === "herdr-tui" ? ["implementer", "scout"] : ["implementer"],
          scenario === "continuation"
            ? "model: smoke-faux/continuation-first\nthinking: low\n"
            : "",
        );
      if (scenario === "active-stop")
        await writeFile(
          join(paths.piAgent, "models.json"),
          // Pi resolves the saved model before the faux streaming extension handles requests.
          JSON.stringify({
            providers: {
              "smoke-faux": {
                baseUrl: "http://127.0.0.1",
                api: "smoke-faux-api",
                apiKey: "local-smoke-fixture",
                models: [{ id: "active-stop" }],
              },
            },
          }) + "\n",
          { flag: "wx" },
        );
      if (scenario === "chief-manager") {
        await prepareFauxAgentOverlays(paths, ctx.simulatedProviderExtension, [
          "implementer",
          "scout",
        ]);
        for (const [path, role, agents] of [
          ["chief.md", "chief", "scout"],
          ["managers/manager.md", "manager", "implementer, scout"],
        ]) {
          const file = join(paths.piAgent, "coordinators", path);
          await mkdir(dirname(file), { recursive: true });
          // Fresh Manager Pi processes apply the profile's native tool allowlist.
          const tools =
            role === "manager"
              ? "tools: [codemode, list_agents, delegate_agent, resume_agent]\n"
              : "";
          await writeFile(file, `---\nname: ${role}\nagents: [${agents}]\n${tools}---\n`, {
            flag: "wx",
          });
        }
        await writeFile(
          join(paths.piAgent, "settings.json"),
          JSON.stringify({
            defaultProvider: "smoke-faux",
            defaultModel: "chief-manager",
          }) + "\n",
          { flag: "wx" },
        );
        // Add the isolated provider without replacing normal extension discovery.
        await mkdir(join(paths.piAgent, "coordinators", "leads"), {
          recursive: true,
        });
        await writeFile(
          join(paths.piAgent, "coordinators", "leads", "managed-lead.md"),
          `---\nname: managed-lead\nmodel: smoke-faux/chief-manager\nextensions: [${JSON.stringify(`+${ctx.simulatedProviderExtension}`)}]\n---\n`,
          { flag: "wx" },
        );
      }
    }
    if (scenario === "agent-terminal-failure") {
      await mkdir(join(ctx.rootCwd, ".pi", "agents"), { recursive: true });
      await writeFile(
        join(ctx.rootCwd, ".pi", "agents", "smoke-failure-agent.md"),
        `---\nname: smoke-failure-agent\nmodel: smoke-faux/terminal-agent-error\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\n`,
      );
      await writeFile(
        join(paths.piAgent, "settings.json"),
        JSON.stringify(
          {
            retry: {
              enabled: true,
              maxRetries: 1,
              baseDelayMs: 1,
              maxAgentDelayMs: 1,
              provider: { maxRetries: 0 },
            },
          },
          null,
          2,
        ) + "\n",
      );
    }
    if (scenario === "manager-handoff") {
      await mkdir(join(ctx.rootCwd, ".pi", "coordinators", "leads"), {
        recursive: true,
      });
      await writeFile(
        join(ctx.rootCwd, ".pi", "coordinators", "leads", "manager-handoff-lead.md"),
        `---\nname: manager-handoff-lead\nmodel: smoke-faux/manager-handoff-lead\nnoExtensions: true\nnoSkills: true\ntools: [codemode]\nextensions: [builtin:codemode, ${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\n`,
      );
    }
    if (scenario === "manager-merge") {
      await mkdir(join(ctx.rootCwd, ".pi", "coordinators", "leads"), {
        recursive: true,
      });
      await writeFile(
        join(ctx.rootCwd, ".pi", "coordinators", "leads", "managed-lead.md"),
        `---\nname: managed-lead\nmodel: smoke-faux/manager-merge-lead\ntools: [bash]\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n---\n`,
      );
      await mkdir(join(paths.piAgent, "pi-herdsman"), { recursive: true });
      await writeFile(
        join(paths.piAgent, "pi-herdsman", "config.json"),
        JSON.stringify({ managerMergeEnabled: "divergent", managerGitManagementEnabled: "full" }) +
          "\n",
      );
    }
    if (scenario === "agent-crash-recovery") {
      await mkdir(join(ctx.rootCwd, ".pi", "agents"), { recursive: true });
      const definitions = [
        ["smoke-crash-target", "agent-crash-target"],
        ["implementer", "agent-crash-parent"],
        ["scout", "agent-crash-child"],
      ];
      for (const [name, modelId] of definitions) {
        const extension = `${name === "smoke-crash-target" ? "" : "+"}${ctx.simulatedProviderExtension}`;
        const faux = ctx.simulated
          ? `model: smoke-faux/${modelId}\nextensions: [${JSON.stringify(extension)}]\n`
          : "";
        await writeFile(
          join(ctx.rootCwd, ".pi", "agents", `${name}.md`),
          `---\nname: ${name}\n${faux}---\n`,
          { flag: "wx" },
        );
      }
    }
    if (scenario === "deep-chain") {
      // Raise the user-wide limit to the chain depth in the isolated config
      // only; the default of 2 would make smoke-deep-2 a leaf.
      await mkdir(join(paths.piAgent, "pi-herdsman"), { recursive: true });
      await writeFile(
        join(paths.piAgent, "pi-herdsman", "config.json"),
        JSON.stringify({ maxAgentDepth: DEEP_CHAIN_DEPTH }) + "\n",
      );
      await mkdir(join(ctx.rootCwd, ".pi", "agents"), { recursive: true });
      for (let level = 1; level <= DEEP_CHAIN_DEPTH; level++) {
        const name = `smoke-deep-${level}`;
        const agents = level < DEEP_CHAIN_DEPTH ? `agents: [smoke-deep-${level + 1}]\n` : "";
        await writeFile(
          join(ctx.rootCwd, ".pi", "agents", `${name}.md`),
          `---\nname: ${name}\nmodel: smoke-faux/deep-chain\nnoExtensions: false\nextensions: [${JSON.stringify(ctx.simulatedProviderExtension)}]\n${agents}---\n`,
          { flag: "wx" },
        );
      }
    }
    if (scenario === "supervisor-agent") await prepareSupervisorAgent(ctx);
    if (args.simulated) ctx.authMechanism = "not required (simulated)";
    else ctx.authMechanism = await preparePi(paths, model);
    if (ctx.chiefTreeProbeExtension)
      await writeFile(ctx.chiefTreeProbeExtension, chiefTreeProbeSource(ctx.chiefTreeResultFile), {
        flag: "wx",
      });
    // The first-run Radius overlay intercepts interactive smoke prompts.
    const settingsPath = join(paths.piAgent, "settings.json");
    const settings = JSON.parse(
      await readFile(settingsPath, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "{}";
      }),
    );
    await writeFile(settingsPath, JSON.stringify({ ...settings, radiusIntroShown: true }) + "\n");
    await startNestedHerdr(
      paths,
      owned,
      ctx.parentEnv,
      ctx.rootCwd,
      ctx.managerRecoveryDiagnostics,
    );
    ctx.sessionName = owned.sessionName;
    await waitForNestedHerdr(ctx);
    ctx.nestedServerVersion = requireNestedHerdrServer(
      await nestedCommand(ctx, ["status", "--json"]),
      ctx.sessionName,
      pkg.piHerdsman.runtime.herdr.version,
    );
    ctx.rootPaneId = await startCandidate(ctx);
    if (scenario === "continuation") await promptContinuationRoot(ctx);
    if (scenario === "agent-crash-recovery") {
      await waitForEvidence(
        ctx,
        "crash-recovery-initial-owner-ready",
        async () => {
          const listing = await tryNestedCommand(ctx, ["agent", "list"]);
          if (!listing.ok) return { done: false, observationError: listing.error };
          const owner = (listing.value.agents ?? []).find(
            (agent) =>
              agent.pane_id === ctx.rootPaneId && typeof agent.agent_session?.value === "string",
          );
          return { done: !!owner, value: owner };
        },
        { timeoutMs: 30_000, stallMs: CONTROL_STALL_MS, pollMs: 200 },
      );
      await nestedCommand(ctx, [
        "agent",
        "prompt",
        ctx.rootPaneId,
        `PI_HERDSMAN_CRASH_RECOVERY_INITIAL: perform exactly two delegations. Delegate smoke-crash-target with the task "Call await_owner with exactly CRASH_TARGET_WAITING, then remain waiting for an owner reply." Then delegate definition implementer as label smoke-crash-parent with the task "Delegate exactly one scout as smoke-crash-child; that child must call await_owner with exactly CRASH_CHILD_WAITING and remain waiting. Remain unresolved while the child is pending." After both assignments are accepted, end your turn without replying to either await_owner. Do not complete either Agent's task before the owner restarts Herdr.`,
      ]);
    }
    phase = "scenario";
    await runScenario(ctx, scenario);
    if (
      ctx.simulated &&
      ["herdr-tui", "continuation", "chief-tree", "role-switching", "terminal-failure"].includes(
        scenario,
      )
    ) {
      const root = await rootSessionSnapshot(ctx);
      const rootId =
        root && sessionEntries(root.contents).find((entry) => entry.type === "session")?.id;
      requireSmokeEvidence(rootId, "scenario root session has no exact Pi session identity");
      const contents = await readFile(
        join(ctx.paths.piAgent, "pi-herdsman", "runtime", "smoke-faux-provenance.jsonl"),
        "utf8",
      );
      const versions = scenarioVersionProvenance(
        contents,
        [rootId, ...(ctx.versionChildSessionIds ?? [])],
        pkg.piHerdsman.runtime.pi,
      );
      if (scenario === "continuation") {
        const pids = versions[1].map((record) => record.pid);
        requireSmokeEvidence(
          pids.some((pid) => ctx.continuationFirstPids.includes(pid)) &&
            pids.includes(ctx.continuationGenerationPid),
          "continuation provenance does not match both process generations",
        );
      }
      console.log(
        `Pi version provenance: ${JSON.stringify({ root: versions[0], children: versions.slice(1) })}`,
      );
    }
    console.log(`herdr server: ${ctx.nestedServerVersion}`);
    console.log(`model: ${ctx.model}`);
    console.log(`candidate: ${ctx.candidateExtension}`);
    if (scenario === "herdr-tui") {
      console.log(`descendant panes: ${ctx.descendantCount}`);
      console.log(`process evidence: ${JSON.stringify(ctx.coreProcessEvidence)}`);
      console.log(`package result: ${ctx.expectedPackage}`);
    }
    if (scenario === "continuation")
      console.log(
        `continuation: ${JSON.stringify({
          sessionId: ctx.continuationSessionId,
          sessionPath: ctx.continuationSessionPath,
          firstPane: ctx.continuationFirstPaneId,
          secondPane: ctx.continuationSecondPaneId,
          secondPid: ctx.continuationGenerationPid,
          result: "one final remembered-context owner result",
        })}`,
      );
    if (scenario === "chief-manager")
      console.log(`chief-manager: ${JSON.stringify(ctx.chiefManager)}`);
    if (scenario === "chief-tree")
      console.log(
        `chief-tree: ${JSON.stringify({
          snapshots: ctx.chiefTreeProbeDiagnostics,
          selectedBranch: ctx.chiefTreeBranchPlan,
        })}`,
      );
    if (scenario === "supervisor-agent")
      console.log(`supervisor-agent: ${JSON.stringify(ctx.supervisorAgentEvidence)}`);
    if (scenario === "manager-recovery")
      console.log(`manager-recovery: ${JSON.stringify(ctx.managerRecovery)}`);
    if (scenario === "terminal-failure")
      console.log(`terminal-failure: ${JSON.stringify(ctx.terminalFailure)}`);
    if (scenario === "agent-crash-recovery")
      console.log(`agent-crash-recovery: ${JSON.stringify(ctx.crashRecovery.outputSummary)}`);
    if (scenario === "deep-chain") console.log(`deep-chain: ${JSON.stringify(ctx.deepChain)}`);
    console.log(`authentication: ${ctx.authMechanism}`);
  } catch (error) {
    failure = { phase, error };
    console.error(
      `smoke ${scenario}: ${classifySmokeFailure(phase, error).replace("_", " ")}\n${formatSmokeFailure(error, ctx.stage)}`,
    );
    if (scenario === "manager-bootstrap") {
      try {
        ctx.managerBootstrapFailureDiagnostics = await captureManagerBootstrapFailure(ctx);
      } catch (diagnosticError) {
        ctx.managerBootstrapFailureDiagnostics = {
          stage: ctx.stage ?? null,
          captureFailed: diagnosticError?.code ?? diagnosticError?.name ?? "error",
        };
      }
    }
    try {
      const diagnosticProjection = ctx.sessionName
        ? await bestEffortDiagnostics(ctx, () =>
            collectDiagnostics(ctx, owned, failure, {
              expectedLabel:
                ctx.scenario === "chief-manager"
                  ? ctx.stage === "chief-manager-delegate-first"
                    ? "smoke-first-agent"
                    : "smoke-chief-agent"
                  : undefined,
            }),
          )
        : null;
      const markerPath = join(
        paths.piAgent,
        "pi-herdsman",
        "runtime",
        "smoke-faux-session-start.jsonl",
      );
      try {
        ctx.sessionStarts = (await readFile(markerPath, "utf8"))
          .trim()
          .split(/\r?\n/)
          .filter(Boolean).length;
      } catch {}
      ctx.sessionStartObserved = Boolean(ctx.sessionStarts);
      if (ctx.scenario === "chief-manager") {
        try {
          const invocationLog = await readFile(
            join(paths.piAgent, "pi-herdsman", "runtime", "smoke-chief-manager-invocations.jsonl"),
            "utf8",
          );
          const { managerSessionId, promptMarker } =
            ctx.chiefManagerDelegationProgress ?? ctx.chiefManagerDelegationIdentity ?? {};
          ctx.chiefManagerInvocationObserved = invocationLog
            .trim()
            .split(/\r?\n/)
            .some((line) => {
              try {
                const receipt = JSON.parse(line);
                return (
                  receipt.sessionId === managerSessionId && receipt.promptMarker === promptMarker
                );
              } catch {
                return false;
              }
            });
        } catch {
          ctx.chiefManagerInvocationObserved = false;
        }
        try {
          const providerLog = await readFile(
            join(
              paths.piAgent,
              "pi-herdsman",
              "runtime",
              "smoke-chief-manager-provider-entries.jsonl",
            ),
            "utf8",
          );
          ctx.chiefManagerProviderEntries = providerLog
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-128)
            .flatMap((line) => {
              try {
                const entry = JSON.parse(line);
                if (
                  entry.modelId !== "chief-manager" ||
                  typeof entry.sessionId !== "string" ||
                  typeof entry.managerContext !== "boolean" ||
                  typeof entry.exactMarkerMatch !== "boolean" ||
                  !Number.isSafeInteger(entry.lastUserLength) ||
                  !Number.isSafeInteger(entry.invocationSequence)
                )
                  return [];
                return [
                  {
                    sessionId: entry.sessionId.slice(0, 128),
                    modelId: entry.modelId,
                    managerContext: entry.managerContext,
                    exactMarkerMatch: entry.exactMarkerMatch,
                    lastUserLength: entry.lastUserLength,
                    invocationSequence: entry.invocationSequence,
                  },
                ];
              } catch {
                return [];
              }
            })
            .slice(-32);
          ctx.chiefManagerProviderEntryLogStatus = "read";
        } catch (error) {
          ctx.chiefManagerProviderEntries = [];
          ctx.chiefManagerProviderEntryLogStatus =
            error.code === "ENOENT" ? "missing" : "unavailable";
        }
      }
      try {
        const provenance = await readFile(
          join(paths.piAgent, "pi-herdsman", "runtime", "smoke-faux-provenance.jsonl"),
          "utf8",
        );
        ctx.firstRequestObserved = provenance.trim().length > 0;
        if (ctx.scenario === "herdr-tui" && ctx.simulated)
          ctx.coreRootProvenance = rootFailureProvenance(provenance, ctx.coreRootSessionId);
      } catch {}
      evidence = sanitizedFailureEvidence(
        ctx,
        failure,
        classifySmokeFailure(phase, error),
        "PENDING",
        diagnosticProjection,
      );
      await retainScenarioFailureEvidence(ctx, evidence);
    } catch (diagnosticError) {
      reportFailureEvidenceWriteError(diagnosticError);
      ctx.evidenceSaveFailed = true;
    }
  } finally {
    // Capture routing identity before cleanup can remove the isolated state.
    const parentOwnership = sanitizedFailureEvidence(
      { ...ctx, owned },
      null,
      "PENDING",
      "PENDING",
    ).parentOwnership;
    const cleanupError = await cleanup(paths, owned, ctx);

    if (cleanupError) {
      console.error("cleanup: FAIL");
      process.exitCode = 1;
      if (!failure) {
        failure = { phase: "cleanup", error: new Error(cleanupError) };
        evidence = sanitizedFailureEvidence(ctx, failure, "CLEANUP_FAIL", "FAIL");
        evidence.parentOwnership = parentOwnership;
        evidence.parentCleanup = sanitizedFailureEvidence(
          { ...ctx, owned },
          null,
          "PENDING",
          "PENDING",
        ).parentCleanup;
        evidence.cleanupErrorCode = ctx.cleanupErrorCode ?? "CLEANUP_FAILED";
        try {
          const artifact = await preserveFailureEvidence(evidence, ctx.failureArtifact);
          ctx.failureArtifact = artifact;
          reportFailureEvidence(artifact);
        } catch (error) {
          ctx.evidenceSaveFailed = true;
          reportFailureEvidenceWriteError(error);
        }
      } else if (evidence) {
        evidence.parentOwnership = parentOwnership;
        evidence.parentCleanup = sanitizedFailureEvidence(
          { ...ctx, owned },
          null,
          "PENDING",
          "PENDING",
        ).parentCleanup;
        evidence.cleanupErrorCode = ctx.cleanupErrorCode ?? "CLEANUP_FAILED";
        evidence.cleanup = "FAIL";
        try {
          const artifact = await preserveFailureEvidence(evidence, ctx.failureArtifact);
          ctx.failureArtifact = artifact;
          reportFailureEvidence(artifact);
        } catch (error) {
          ctx.evidenceSaveFailed = true;
          reportFailureEvidenceWriteError(error);
        }
      }
    } else {
      console.log("cleanup: PASS");
      if (failure && evidence) {
        evidence.parentCleanup = sanitizedFailureEvidence(
          { ...ctx, owned },
          null,
          "PENDING",
          "PENDING",
        ).parentCleanup;
        evidence.cleanupErrorCode = null;
        evidence.cleanup = "PASS";
        await updateFailureEvidenceAfterCleanup(ctx, evidence);
      }
    }
    if (!failure && !cleanupError && scenario === "chief-manager") {
      try {
        const artifact = await preserveSuccessEvidence({
          schemaVersion: 1,
          scenario,
          mode: ctx.simulated ? "simulated" : "live",
          outcome: "PASS",
          cleanup: "PASS",
          ...(ctx.chiefManager?.differentBuilds
            ? { differentBuilds: true, deliveredOnce: ctx.chiefManager.deliveredOnce }
            : { managerAgentDelegation: ctx.chiefManager?.managerAgentDelegation ?? null }),
        });
        console.log(
          `chief-manager success evidence reference: ${successEvidenceReference(artifact)} (under system temp directory)`,
        );
      } catch (error) {
        ctx.evidenceSaveFailed = true;
        reportSuccessEvidenceWriteError(error);
      }
    }
    if (ctx[tuiDiagnostics]) console.log(`TUI diagnostics: ${JSON.stringify(ctx[tuiDiagnostics])}`);
    if (failure && ctx.failureArtifact) await reportFinalFailureEvidence(ctx.failureArtifact);
    if (!failure && !cleanupError) console.log(`smoke ${scenario}: PASS`);
    if (failure || ctx.evidenceSaveFailed) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--nested-host") nestedHost(process.argv.slice(3));
  else await main();
}
