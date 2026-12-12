import type { ExecResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { basename, isAbsolute, join, resolve, toNamespacedPath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { claimProcessLock, ProcessLockOccupiedError } from "./lock.ts";
import { requireCurrentLaunchArtifact, type RuntimeBuild } from "./compatibility.ts";
import { fail, OperationError } from "./errors.ts";
import { herdsmanTempRoot } from "./storage.ts";
import type { PreparedAgentInvocation, TerminalExecution } from "./terminal-backend.ts";

const HERDR_VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-preview(?:\.[0-9A-Za-z-]+)?)?$/;

export function parseHerdrVersion(value: string): RegExpMatchArray | undefined {
  const match = value.match(HERDR_VERSION_PATTERN);
  return match?.[0] === value ? match : undefined;
}

function settingRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function validateHerdrStatus(status: unknown): void {
  const value = settingRecord(status);
  const client = settingRecord(value.client);
  const server = settingRecord(value.server);
  const clientVersion = typeof client.version === "string" ? client.version : undefined;
  const clientMatch = clientVersion ? parseHerdrVersion(clientVersion) : undefined;
  const supported = (match: RegExpMatchArray | undefined): boolean =>
    !!match &&
    (Number(match[1]) > 0 ||
      Number(match[2]) > 9 ||
      (Number(match[2]) === 9 && Number(match[3]) >= 1));

  if (!supported(clientMatch) || server.running !== true || server.compatible !== true) {
    fail(
      "invalid_request",
      "Herdr status is unavailable or incompatible; Herdr >=0.9.1 with a running compatible server is required",
      "preflight",
    );
  }
}

export type HerdrRecord = Record<string, any>;
export type HerdrSessionSnapshot = {
  panes: HerdrRecord[];
  agents: HerdrRecord[];
  workspaces: HerdrRecord[];
};
type CoordinatorObservation = {
  piSessionId: string;
  piSessionFile?: string;
  paneId: string;
  tabId?: string;
  workspaceId: string;
};

export function matchesCoordinatorObservation(
  agent: HerdrRecord | undefined,
  identity: CoordinatorObservation,
): boolean {
  if (
    agent?.workspace_id !== identity.workspaceId ||
    agent?.pane_id !== identity.paneId ||
    agent?.tab_id !== identity.tabId
  )
    return false;
  const expected = { id: identity.piSessionId, path: identity.piSessionFile };
  try {
    if (!matchesExpectedSession(agent?.agent_session, expected)) return false;
    // If both native identity sources are independently available, do not
    // ignore a conflicting saved header just because Herdr reports the ID.
    if (expected.path && sessionIdentity(agent?.agent_session)?.kind === "id") {
      const savedId = readPiSessionHeaderId(expected.path);
      if (savedId !== undefined && savedId !== expected.id) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Count native identity matches before checking physical placement. */
export function uniqueCoordinatorObservation(
  inventory: readonly HerdrRecord[],
  identity: CoordinatorObservation,
): boolean {
  const expected = { id: identity.piSessionId, path: identity.piSessionFile };
  try {
    const matches = inventory.filter((agent) =>
      matchesExpectedSession(agent.agent_session, expected),
    );
    return matches.length === 1 && matchesCoordinatorObservation(matches[0], identity);
  } catch {
    return false;
  }
}

export async function verifiedHerdrAgent(
  descriptor: CoordinatorObservation,
  options: {
    listAgents(): Promise<HerdrRecord[]>;
    getAgent(paneId: string): Promise<HerdrRecord | undefined>;
    expectedSession(id: string, path?: string): unknown;
    isPiAgent(agent: HerdrRecord | undefined): boolean;
    matchesExpectedSession(session: unknown, expected: unknown): boolean;
  },
): Promise<HerdrRecord | undefined> {
  const inventory = await options.listAgents();
  const expected = options.expectedSession(descriptor.piSessionId, descriptor.piSessionFile);
  const matches = inventory.filter(
    (agent) =>
      options.isPiAgent(agent) && options.matchesExpectedSession(agent.agent_session, expected),
  );
  const agent = matches[0];
  if (
    matches.length !== 1 ||
    !agent ||
    typeof agent.pane_id !== "string" ||
    typeof agent.tab_id !== "string" ||
    typeof agent.workspace_id !== "string" ||
    agent.pane_id !== descriptor.paneId ||
    agent.tab_id !== descriptor.tabId ||
    agent.workspace_id !== descriptor.workspaceId ||
    !matchesCoordinatorObservation(agent, descriptor)
  )
    return undefined;
  try {
    const alias = await options.getAgent(descriptor.paneId);
    return options.isPiAgent(alias) &&
      (!alias?.pane_id || alias.pane_id === descriptor.paneId) &&
      (!alias?.tab_id || alias.tab_id === descriptor.tabId) &&
      (!alias?.workspace_id || alias.workspace_id === descriptor.workspaceId) &&
      matchesCoordinatorObservation(
        {
          pane_id: descriptor.paneId,
          tab_id: descriptor.tabId,
          workspace_id: descriptor.workspaceId,
          agent_session: alias?.agent_session,
        },
        descriptor,
      )
      ? agent
      : undefined;
  } catch {
    return undefined;
  }
}
export type HerdrContext = {
  workspaceId: string;
  tabId?: string;
  paneId?: string;
};
export type PaneProcess = Readonly<{
  pane_id?: string;
  shell_pid: number;
  foreground_process_group_id?: number;
  foreground_processes?: readonly Readonly<{
    pid?: number;
    argv0?: string;
    cmdline?: string;
    state?: string;
  }>[];
}>;
const foregroundProcessesComplete: unique symbol = Symbol();
type PaneProcessWithCompleteness = PaneProcess & {
  [foregroundProcessesComplete]?: boolean;
};
export type ExpectedSession = {
  id?: string;
  path?: string;
};
export type StartedHerdrAgent = {
  herdrAgent: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  terminalId: string;
  cwd: string;
  createdTab: boolean;
  launchMayHaveStarted: boolean;
  shellProcess?: PaneProcess;
  sessionReference?: ExpectedSession;
  agent?: HerdrRecord;
};

export class HerdrStartFailure extends Error {
  readonly cause: unknown;
  readonly stage: string;
  readonly attempt: StartedHerdrAgent;
  readonly retryAttempted: boolean;

  constructor(cause: unknown, stage: string, attempt: StartedHerdrAgent, retryAttempted = false) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
    this.stage = stage;
    this.attempt = attempt;
    this.retryAttempted = retryAttempted;
  }
}

const SETTLE_TIMEOUT = 30_000;
const HERDR_CALL_TIMEOUT = 30_000;
const START_DIAGNOSTIC_TIMEOUT = 2_000;
const FRESH_PANE_BUSY_RETRY_TIMEOUT = 2_000;
const HERDR_START_TIMEOUT_MIN = 3_001;
const HERDR_START_TIMEOUT_MAX = 300_000;
export const STARTUP_TIMEOUT_MIN = HERDR_START_TIMEOUT_MIN + START_DIAGNOSTIC_TIMEOUT;
export const STARTUP_TIMEOUT_MAX = HERDR_START_TIMEOUT_MAX;
const STARTUP_TIMEOUT_DEFAULT = HERDR_START_TIMEOUT_MAX + START_DIAGNOSTIC_TIMEOUT;
const RAW_DIAGNOSTIC_BYTES = 8 * 1024;
const INSPECTION_LINES = 80;
const INSPECTION_OUTPUT_BYTES = 16 * 1024;
const MAX_FOREGROUND_PROCESSES = 8;
const MAX_PROCESS_ARGV0_BYTES = 256;
const MAX_PROCESS_CMDLINE_BYTES = 4 * 1024;
const POLL_INTERVAL = 75;
const INITIAL_RATIO = 0.65;
const AGENT_SPLIT_RATIO = 0.5;
const HERDR_EVENT_SUBSCRIPTIONS = [
  { type: "workspace.created" },
  { type: "workspace.updated" },
  { type: "workspace.metadata_updated" },
  { type: "workspace.renamed" },
  { type: "pane.created" },
  { type: "pane.closed" },
  { type: "pane.exited" },
  { type: "pane.moved" },
  { type: "pane.updated" },
  { type: "pane.agent_detected" },
  { type: "pane.agent_status_changed" },
  { type: "tab.created" },
  { type: "tab.closed" },
  { type: "tab.renamed" },
  { type: "workspace.closed" },
  { type: "worktree.created" },
  { type: "worktree.opened" },
  { type: "worktree.removed" },
] as const;
const HERDR_EVENT_SUBSCRIPTION_ID = "pi-herdsman:events";
const HERDR_EVENT_RECONNECT_MS = 1_000;
const PRESENTATION_MIN_INTERVAL_MS = 2_000;
const LIFECYCLE_EVENTS = new Set([
  "workspace_created",
  "workspace_closed",
  "pane_created",
  "pane_closed",
  "pane_exited",
  "pane_moved",
  "tab_created",
  "tab_closed",
  "worktree_created",
  "worktree_opened",
  "worktree_removed",
]);
const PRESENTATION_EVENTS = new Set([
  "workspace_updated",
  "workspace_metadata_updated",
  "workspace_renamed",
  "pane_updated",
  "pane_agent_detected",
  "pane_agent_status_changed",
  "tab_renamed",
]);
const MAX_EVENT_BUFFER_BYTES = 1024 * 1024;

export function requireHerdrPiIntegration(agentDir: string): string {
  const path = join(agentDir, "extensions", "herdr-agent-state.ts");
  try {
    if (statSync(path).isFile()) {
      accessSync(path, constants.R_OK);
      return path;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const nextAction = `Run herdr integration install pi with PI_CODING_AGENT_DIR set to ${agentDir}, then retry.`;
      fail(
        "invalid_request",
        `Required Herdr Pi integration is missing: ${path}. ${nextAction}`,
        "preflight",
        { nextAction },
      );
    }
    fail(
      "invalid_request",
      `Unable to access required Herdr Pi integration at ${path}: ${String(error)}`,
      "preflight",
    );
  }
  fail(
    "invalid_request",
    `Required Herdr Pi integration is not a regular file: ${path}`,
    "preflight",
  );
}

function error(operation: string, message: string, details?: unknown): never {
  throw new OperationError({
    category: "internal_failure",
    message,
    operation,
    rollbackOccurred: false,
    retryAttempted: false,
    ...(details && typeof details === "object"
      ? { details: details as Record<string, unknown> }
      : {}),
  });
}

function boundedUtf8Tail(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return { text: value, truncated: false };
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return {
    text: bytes.subarray(start).toString(),
    truncated: true,
  };
}

function boundedDiagnostic(value: string): string {
  return boundedUtf8Tail(value.trim(), RAW_DIAGNOSTIC_BYTES).text;
}

function boundedInspectionOutput(value: string): {
  text: string;
  truncated: boolean;
} {
  // Pi bounds captured subprocess output. This additionally bounds
  // the successful inspection evidence to its last 80 lines / 16 KiB.
  return boundedUtf8Tail(
    value.trim().split(/\r?\n/).slice(-INSPECTION_LINES).join("\n"),
    INSPECTION_OUTPUT_BYTES,
  );
}

export type AgentInspectionTarget = {
  workspaceId: string;
  paneId: string;
  piSessionId: string;
  piSessionFile?: string;
};
export type AgentInspectionValidator = (agent: HerdrRecord) => boolean | Promise<boolean>;

export type AgentInspection = {
  identity: AgentInspectionTarget & { agent: HerdrRecord };
  capturedAt: number;
  recentOutputTruncated: boolean;
  recentOutput?: string;
  process?: PaneProcess;
};

export type RemovedHerdrWorktree = Readonly<{
  repoKey: string;
  branch: string;
}>;

function removedHerdrWorktree(message: any): RemovedHerdrWorktree | undefined {
  if (message?.event !== "worktree_removed" || message?.data?.type !== "worktree_removed") return;

  const data = message.data;
  const workspace = data.workspace;
  const membership = workspace?.worktree;
  const worktree = data.worktree;

  if (
    typeof data.workspace_id !== "string" ||
    data.workspace_id !== workspace?.workspace_id ||
    membership?.is_linked_worktree !== true ||
    worktree?.is_linked_worktree !== true ||
    typeof membership.repo_key !== "string" ||
    !membership.repo_key ||
    typeof membership.checkout_path !== "string" ||
    membership.checkout_path !== worktree?.path ||
    typeof worktree?.branch !== "string" ||
    !worktree.branch
  )
    return;

  return { repoKey: membership.repo_key, branch: worktree.branch };
}

export async function inspectHerdrAgent(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: AgentInspectionTarget,
  signal?: AbortSignal,
  validate?: AgentInspectionValidator,
): Promise<AgentInspection> {
  const beforeResult = await runHerdr(pi, ctx, ["agent", "get", target.paneId], {
    signal,
  });
  const before = beforeResult?.agent;
  if (
    before?.workspace_id !== target.workspaceId ||
    before?.pane_id !== target.paneId ||
    !matchesExpectedSession(before?.agent_session, {
      id: target.piSessionId,
      path: target.piSessionFile,
    }) ||
    (validate && !(await validate(before)))
  )
    throw new Error("Inspection target identity did not match");
  // Keep inspection passive. Explicit --lines can make Herdr page an
  // alternate-screen transcript and reject an active agent with agent_not_idle.
  // Herdsman's local bound below still caps evidence at 80 lines / 16 KiB.
  const outputResult = await pi.exec(
    "herdr",
    ["agent", "read", target.paneId, "--source", "recent-unwrapped", "--format", "text"],
    { cwd: ctx.cwd, signal, timeout: 30_000 },
  );
  if (outputResult.code !== 0 || outputResult.killed)
    throwHerdrFailure("herdr agent read", outputResult);
  let process: PaneProcess | undefined;
  try {
    process = await paneProcess(pi, ctx, target.paneId, signal);
  } catch {
    // Process evidence is advisory; terminal identity remains authoritative.
  }
  const afterResult = await runHerdr(pi, ctx, ["agent", "get", target.paneId], {
    signal,
  });
  const after = afterResult?.agent;
  if (
    after?.workspace_id !== target.workspaceId ||
    after?.pane_id !== target.paneId ||
    !matchesExpectedSession(after?.agent_session, {
      id: target.piSessionId,
      path: target.piSessionFile,
    }) ||
    (validate && !(await validate(after)))
  )
    throw new Error("Inspection target changed during capture");
  const inspectionOutput = boundedInspectionOutput(String(outputResult.stdout ?? ""));
  return Object.freeze({
    identity: Object.freeze({ ...target, agent: after }),
    capturedAt: Date.now(),
    recentOutputTruncated: inspectionOutput.truncated,
    ...(inspectionOutput.text ? { recentOutput: inspectionOutput.text } : {}),
    ...(process ? { process } : {}),
  });
}

function parseJson(value: string): any | undefined {
  if (!value?.trim()) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function structuredHerdrError(value: any): any | undefined {
  return [value?.error, value?.result?.error, value].find(
    (candidate) =>
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.message === "string" &&
      candidate.message,
  );
}

type HerdrExecResult = Pick<ExecResult, "stdout" | "stderr" | "code"> &
  Partial<Pick<ExecResult, "killed" | "truncated">>;

type HerdrExecAPI = {
  exec(
    command: string,
    args: string[],
    options?: Parameters<ExtensionAPI["exec"]>[2],
  ): Promise<HerdrExecResult>;
};

function throwHerdrFailure(operation: string, result: HerdrExecResult): never {
  const stdout = String(result.stdout ?? "");
  const stderr = String(result.stderr ?? "");
  const stdoutDiagnostic = boundedDiagnostic(stdout);
  const stderrDiagnostic = boundedDiagnostic(stderr);
  const value = result.truncated
    ? undefined
    : (structuredHerdrError(parseJson(stdout)) ?? structuredHerdrError(parseJson(stderr)));
  const structuredMessage =
    typeof value?.message === "string" ? boundedDiagnostic(value.message) : "";

  error(
    operation,
    result.truncated
      ? "Herdr command output exceeded Pi's subprocess capture limit"
      : structuredMessage ||
          stderrDiagnostic ||
          stdoutDiagnostic ||
          (result.killed ? "Herdr command was killed" : `exit ${result.code}`),
    {
      ...(value?.details && typeof value.details === "object" ? value.details : {}),
      ...(typeof value?.code === "string" && value.code ? { herdrCode: value.code } : {}),
      exitCode: result.code,
      killed: result.killed === true,
      ...(result.truncated ? { truncated: true } : {}),
      ...(stdoutDiagnostic ? { stdout: stdoutDiagnostic } : {}),
      ...(stderrDiagnostic ? { stderr: stderrDiagnostic } : {}),
    },
  );
}

export async function runHerdr(
  pi: HerdrExecAPI,
  ctx: ExtensionContext,
  args: string[],
  options: {
    signal?: AbortSignal;
    timeout?: number;
    noResult?: boolean;
  } = {},
): Promise<any> {
  const result = await pi.exec("herdr", args, {
    cwd: ctx.cwd,
    signal: options.signal,
    timeout: options.timeout ?? HERDR_CALL_TIMEOUT,
  });
  const operation = `herdr ${args.slice(0, 2).join(" ") || "command"}`;
  if (result.code !== 0 || result.killed) throwHerdrFailure(operation, result);
  if (options.noResult) return undefined;
  const stdout = String(result.stdout ?? "");
  const stderr = String(result.stderr ?? "");
  const stdoutJson = parseJson(stdout);
  if (stdoutJson === undefined) {
    const classification = stdout.trim() || stderr.trim() ? "malformed" : "empty";
    const raw = {
      classification,
      stdout: boundedDiagnostic(stdout),
      stderr: boundedDiagnostic(stderr),
    };
    error(
      operation,
      classification === "empty"
        ? "Herdr returned empty output"
        : `Herdr returned malformed JSON: ${raw.stderr || raw.stdout}`,
      { result: raw },
    );
  }
  if (args.length === 2 && args[0] === "status" && args[1] === "--json") return stdoutJson;
  if (
    stdoutJson === null ||
    typeof stdoutJson !== "object" ||
    !Object.prototype.hasOwnProperty.call(stdoutJson, "id") ||
    !Object.prototype.hasOwnProperty.call(stdoutJson, "result")
  )
    error(
      operation,
      "Herdr returned successful JSON without a result envelope (own id and result are required)",
      {
        result: {
          classification: "missing_result_envelope",
          stdout: boundedDiagnostic(stdout),
          stderr: boundedDiagnostic(stderr),
        },
      },
    );
  return stdoutJson.result;
}

export type WorktreeGroupScope = Readonly<{
  repoKey: string;
  repoName: string;
  primaryWorkspaceId: string;
  workspaceIds: readonly string[];
}>;

export function sameDirectory(left: string, right: string): boolean {
  try {
    const leftPath = realpathSync.native(left);
    const rightPath = realpathSync.native(right);
    const leftStat = statSync(leftPath, { bigint: true });
    const rightStat = statSync(rightPath, { bigint: true });
    if (!leftStat.isDirectory() || !rightStat.isDirectory()) return false;
    if (leftStat.dev !== 0n && rightStat.dev !== 0n && leftStat.ino !== 0n && rightStat.ino !== 0n)
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    return leftPath === rightPath;
  } catch {
    return false;
  }
}

/** Compare persisted checkout paths even after the directory has been removed. */
export function sameAssignmentCheckoutPath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return (
    a === b ||
    (process.platform === "win32" && toNamespacedPath(a) === toNamespacedPath(b)) ||
    sameDirectory(a, b)
  );
}

/** Resolve an assignment only from its persisted physical checkout provenance. */
export function resolveAssignmentCheckout<T extends HerdrRecord>(
  assignment: { checkoutPath?: string },
  worktrees: readonly T[],
  sessionCwd?: string,
):
  | { status: "matched"; worktree: T; path: string }
  | {
      status: "unknown" | "conflict";
      reason: string;
    } {
  const recorded = assignment.checkoutPath;
  if (recorded && sessionCwd && !sameDirectory(recorded, sessionCwd))
    return { status: "conflict", reason: "checkout provenance disagrees" };
  const path = recorded ?? sessionCwd;
  if (!path) return { status: "unknown", reason: "checkout provenance unavailable" };
  const matches = worktrees.filter(
    (item) =>
      item.is_linked_worktree === true &&
      typeof item.path === "string" &&
      sameDirectory(item.path, path),
  );
  if (matches.length !== 1)
    return {
      status: matches.length ? "conflict" : "unknown",
      reason: "assigned checkout placement is not uniquely verified",
    };
  return { status: "matched", worktree: matches[0]!, path };
}

async function gitPath(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  argument: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await pi.exec("git", ["rev-parse", "--path-format=absolute", argument], {
    cwd,
    signal,
    timeout: 10_000,
  });
  const path = String(result.stdout ?? "").trim();
  if (
    result.code !== 0 ||
    result.killed ||
    result.truncated ||
    result.stderr?.trim() ||
    !isAbsolute(path)
  )
    throw new Error("Git local repository identity is unavailable");
  return realpathSync.native(path);
}

export function gitCommonDirectory(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  return gitPath(pi, cwd, "--git-common-dir", signal);
}

export async function gitRepositoryScope(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  const [checkoutPath, gitDir, commonDir] = await Promise.all([
    gitPath(pi, cwd, "--show-toplevel", signal),
    gitPath(pi, cwd, "--git-dir", signal),
    gitCommonDirectory(pi, cwd, signal),
  ]);
  const isPrimary = sameDirectory(gitDir, commonDir);
  return { checkoutPath, canonicalRepoKey: commonDir, isPrimary };
}

export async function gitManagerRepositoryScope(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  const scope = await gitRepositoryScope(pi, cwd, signal);
  if (!scope.isPrimary) throw new Error("Manager activation requires the primary checkout");
  return { ...scope, repoKey: scope.canonicalRepoKey, repoName: basename(scope.checkoutPath) };
}

export async function localRepositoryScope(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workspaceId: string,
  signal?: AbortSignal,
  knownTopology?: HerdrRecord,
  deadline?: number,
) {
  const listed =
    knownTopology ??
    (await runHerdr(pi, ctx, ["worktree", "list", "--cwd", ctx.cwd], {
      signal,
      timeout:
        deadline === undefined ? undefined : startupCallTimeout(deadline, HERDR_CALL_TIMEOUT),
    }));
  const workspace = (
    await runHerdr(pi, ctx, ["workspace", "get", workspaceId], {
      signal,
      timeout:
        deadline === undefined ? undefined : startupCallTimeout(deadline, HERDR_CALL_TIMEOUT),
    })
  )?.workspace;
  const source = listed?.source;
  if (
    workspace?.workspace_id !== workspaceId ||
    typeof source?.repo_key !== "string" ||
    !isAbsolute(source.repo_key) ||
    typeof source?.repo_name !== "string" ||
    !source.repo_name ||
    !Array.isArray(listed?.worktrees)
  )
    throw new Error("Herdr local repository identity is unavailable");
  const {
    checkoutPath,
    canonicalRepoKey: commonDir,
    isPrimary,
  } = await gitRepositoryScope(pi, ctx.cwd, signal);
  if (!sameDirectory(commonDir, source.repo_key))
    throw new Error("Herdr repository does not match the current checkout");
  const membership = workspace.worktree;
  if (
    membership != null &&
    (typeof membership.repo_key !== "string" ||
      typeof membership.checkout_path !== "string" ||
      typeof membership.is_linked_worktree !== "boolean" ||
      !sameDirectory(membership.repo_key, commonDir) ||
      !sameDirectory(membership.checkout_path, checkoutPath) ||
      membership.is_linked_worktree !== !isPrimary)
  )
    throw new Error("Herdr workspace association does not match the current checkout");
  return {
    repoKey: source.repo_key as string,
    repoName: source.repo_name as string,
    canonicalRepoKey: commonDir,
    checkoutPath,
    isPrimary,
  };
}

export async function worktreeGroupScope(
  pi: HerdrExecAPI,
  ctx: ExtensionContext,
  workspaceId: string,
  signal?: AbortSignal,
  timeout?: number,
): Promise<WorktreeGroupScope> {
  const listed = await runHerdr(pi, ctx, ["worktree", "list", "--workspace", workspaceId], {
    signal,
    timeout,
  });
  return worktreeGroupScopeFromTopology(workspaceId, listed);
}

export function worktreeGroupScopeFromTopology(
  workspaceId: string,
  listed: HerdrRecord,
): WorktreeGroupScope {
  const source = listed?.source;
  const worktrees = listed?.worktrees;
  if (
    typeof source?.repo_key !== "string" ||
    !source.repo_key ||
    typeof source?.repo_name !== "string" ||
    !source.repo_name ||
    typeof source?.source_workspace_id !== "string" ||
    !source.source_workspace_id ||
    !Array.isArray(worktrees)
  ) {
    throw new Error("Herdr project topology is unavailable");
  }

  const workspaceIds = [
    ...new Set([
      source.source_workspace_id,
      ...worktrees.flatMap((worktree: HerdrRecord) =>
        typeof worktree?.open_workspace_id === "string" && worktree.open_workspace_id
          ? [worktree.open_workspace_id]
          : [],
      ),
    ]),
  ];
  if (!workspaceIds.includes(workspaceId)) {
    throw new Error("Herdr project topology changed");
  }

  return {
    repoKey: source.repo_key,
    repoName: source.repo_name,
    primaryWorkspaceId: source.source_workspace_id,
    workspaceIds,
  };
}

function workspace(_ctx: ExtensionContext): string {
  const value = process.env.HERDR_WORKSPACE_ID;
  if (!value) error("herdr context", "HERDR_WORKSPACE_ID is not set");
  return value;
}
export function structuredTopologyEnvironment(
  workspaceId: string,
  assignments: readonly string[],
): string[] {
  const validated = validateEnvironment(assignments);
  const owner = validated
    .find((assignment) => assignment.startsWith("PI_HERDSMAN_OWNER_SESSION_ID="))
    ?.slice("PI_HERDSMAN_OWNER_SESSION_ID=".length);
  const forwardingSession =
    validated
      .find((assignment) => assignment.startsWith("PI_SUBAGENT_PARENT_SESSION="))
      ?.slice("PI_SUBAGENT_PARENT_SESSION=".length) ?? owner;
  const reserved = new Set([
    "HERDR_SOCKET_PATH",
    "HERDR_ENV",
    "HERDR_WORKSPACE_ID",
    "HERDR_TAB_ID",
    "HERDR_PANE_ID",
    "PI_HERDSMAN_WORKSPACE_ID",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_PARENT_SESSION",
  ]);
  return [
    ...validated.filter(
      (assignment) => !reserved.has(assignment.slice(0, assignment.indexOf("="))),
    ),
    ...(forwardingSession
      ? ["PI_SUBAGENT_CHILD=1", `PI_SUBAGENT_PARENT_SESSION=${forwardingSession}`]
      : []),
    `PI_HERDSMAN_WORKSPACE_ID=${workspaceId}`,
  ];
}
function alias(workspaceId: string, label: string, runId: string): string {
  return `${label.slice(0, 15)}_${createHash("sha256").update(`${workspaceId}\0${label}\0${runId}`).digest("hex").slice(0, 16)}`;
}
export function herdrAgentAlias(workspaceId: string, label: string, runId: string): string {
  return alias(workspaceId, label, runId);
}

export function canonicalCwd(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
export function sameCwd(observed: unknown, expected: string): boolean {
  if (typeof observed !== "string") return false;
  return canonicalCwd(observed) === canonicalCwd(expected);
}
type PaneIdentity = Pick<StartedHerdrAgent, "paneId" | "workspaceId" | "tabId" | "terminalId">;

function matchesAttemptTerminal(pane: any, attempt: PaneIdentity): boolean {
  return (
    pane?.pane_id === attempt.paneId &&
    pane.workspace_id === attempt.workspaceId &&
    pane.tab_id === attempt.tabId &&
    pane.terminal_id === attempt.terminalId
  );
}
function matchesAttemptPane(pane: any, attempt: PaneIdentity & { cwd: string }): boolean {
  return matchesAttemptTerminal(pane, attempt) && sameCwd(pane.cwd, attempt.cwd);
}
function capturedShellProcess(process: PaneProcess) {
  return process.foreground_processes?.find((candidate) => candidate.pid === process.shell_pid);
}

export function sameShellProcessOwner(expected: PaneProcess, observed: PaneProcess): boolean {
  if (
    !Number.isInteger(expected.shell_pid) ||
    expected.shell_pid <= 0 ||
    expected.shell_pid !== observed.shell_pid
  )
    return false;
  if (
    observed.foreground_process_group_id !== undefined &&
    observed.foreground_process_group_id !== observed.shell_pid
  )
    return false;
  const processes = observed.foreground_processes;
  // The shell owns the terminal when it is the foreground process group and
  // appears among that group's foreground processes. The group is deliberately
  // not required to contain the shell alone: interactive prompts run short-lived
  // foreground children (prompt and precmd hooks) inside the shell's own process
  // group. No process-group separation by the agent is assumed here: a
  // still-listed or replacement Herdr agent is rejected by the agent-list,
  // session, pane and lifecycle-lock proofs around this call. Settlement
  // separately proves pids captured from the terminal occupier through
  // terminalOccupierGone; this predicate alone accepts any other untracked
  // process sharing the shell's group. Without a reported group the stricter
  // singleton observation remains the only proof.
  const foregroundShell =
    processes !== undefined && processes.some((process) => process.pid === observed.shell_pid);
  if (observed.foreground_process_group_id === undefined) {
    if (processes?.length !== 1 || processes[0]?.pid !== observed.shell_pid) return false;
  } else if (processes !== undefined && !foregroundShell) {
    return false;
  }
  const captured = capturedShellProcess(expected);
  // A captured shell identity exists only when the expected observation listed
  // the shell itself (rollback and post-completion transitions). The stop path
  // passes the running-agent snapshot, which lists the agent, so it proves the
  // original shell through shell pid, foreground group, foreground presence and
  // the readiness marker rather than through argv0 continuity.
  if (!captured || typeof captured.argv0 !== "string" || processes === undefined) return true;
  return processes.some(
    (process) => process.pid === observed.shell_pid && process.argv0 === captured.argv0,
  );
}

// Herdr reports the pane's foreground process group. A snapshot taken while a
// delegated agent owned the terminal names the processes that occupied it; the
// pane shell itself is excluded because settlement proves restoral toward that
// shell. An occupier pid still listed in the restored shell's foreground group
// is the captured original process, still alive, so settlement must not report
// success. Prelaunch shell captures are passed as expected identities, never as
// occupiers, so their prompt-hook children are not mistaken for the original
// agent.
export function terminalOccupierSurvived(
  occupier: PaneProcess | undefined,
  observed: PaneProcess,
): boolean {
  if (!occupier) return false;
  const captured = (occupier.foreground_processes ?? [])
    .map((process) => process.pid)
    .filter((pid): pid is number => pid !== undefined && pid !== occupier.shell_pid);
  const foreground = observed.foreground_processes;
  if (captured.length === 0 || foreground === undefined) return false;
  return foreground.some((process) => process.pid !== undefined && captured.includes(process.pid));
}

function terminalOccupierGone(occupier: PaneProcess | undefined, observed: PaneProcess): boolean {
  if (
    !occupier ||
    (occupier as PaneProcessWithCompleteness)[foregroundProcessesComplete] !== true ||
    (observed as PaneProcessWithCompleteness)[foregroundProcessesComplete] !== true
  )
    return false;
  const captured = (occupier.foreground_processes ?? [])
    .map((process) => process.pid)
    .filter((pid): pid is number => pid !== undefined && pid !== occupier.shell_pid);
  const foreground = observed.foreground_processes;
  if (captured.length === 0 || foreground === undefined) return false;
  return !terminalOccupierSurvived(occupier, observed);
}

export function settledShell(
  expected: PaneProcess,
  observed: PaneProcess,
  occupier?: PaneProcess,
): boolean {
  if (!sameShellProcessOwner(expected, observed)) return false;
  if (occupier) return terminalOccupierGone(occupier, observed);
  return (
    (observed as PaneProcessWithCompleteness)[foregroundProcessesComplete] === true &&
    observed.foreground_processes?.length === 1 &&
    observed.foreground_processes[0]?.pid === observed.shell_pid
  );
}

export function sameRunningProcessOwner(expected: PaneProcess, observed: PaneProcess): boolean {
  if (
    expected.pane_id === undefined ||
    expected.pane_id !== observed.pane_id ||
    !Number.isInteger(expected.shell_pid) ||
    expected.shell_pid <= 0 ||
    expected.shell_pid !== observed.shell_pid
  )
    return false;
  const expectedGroup = expected.foreground_process_group_id;
  const observedGroup = observed.foreground_process_group_id;
  if (expectedGroup !== undefined || observedGroup !== undefined)
    return (
      expectedGroup !== undefined && observedGroup !== undefined && expectedGroup === observedGroup
    );
  const expectedForeground = expected.foreground_processes?.[0]?.pid;
  const observedForeground = observed.foreground_processes?.[0]?.pid;
  return (
    typeof expectedForeground === "number" &&
    Number.isInteger(expectedForeground) &&
    expectedForeground > 0 &&
    typeof observedForeground === "number" &&
    Number.isInteger(observedForeground) &&
    observedForeground > 0 &&
    expectedForeground === observedForeground
  );
}
async function lockLifecycle(ctx: ExtensionContext, signal?: AbortSignal): Promise<() => void> {
  return lockLifecycleForWorkspace(workspace(ctx), signal);
}

export async function lockLifecycleForWorkspace(
  id: string,
  signal?: AbortSignal,
): Promise<() => void> {
  // ponytail: serialize physical lifecycle mutations per workspace.
  // Split only if lifecycle throughput becomes a measured problem.
  const path = join(herdsmanTempRoot(), "locks", createHash("sha256").update(id).digest("hex"));
  mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 30_000;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error("operation aborted");
    try {
      return claimProcessLock(path, {
        name: "Herdr lifecycle",
        occupiedMessage: "Herdr lifecycle is in progress",
      });
    } catch (e) {
      if (!(e instanceof ProcessLockOccupiedError) || Date.now() >= deadline) throw e;
      await sleep(50, undefined, { signal });
    }
  }
}

export async function listHerdrAgents(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<{ workspaceId: string; agents: any[] }> {
  const workspaceId = workspace(ctx);
  const { agents } = await listAllHerdrAgents(pi, ctx, signal);
  return {
    workspaceId,
    agents: agents.filter((agent: any) => agent.workspace_id === workspaceId),
  };
}

export async function listAllHerdrAgents(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<{ agents: any[] }> {
  const result = await runHerdr(pi, ctx, ["agent", "list"], { signal });
  if (!Array.isArray(result?.agents))
    error("agent list", "agent list ownership proof is unavailable");
  return { agents: result.agents };
}

export async function herdrSessionSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal,
  timeout?: number,
): Promise<HerdrSessionSnapshot> {
  const result = await runHerdr(pi, ctx, ["api", "snapshot"], { signal, timeout });
  const snapshot = result?.snapshot;
  if (
    !Array.isArray(snapshot?.panes) ||
    !Array.isArray(snapshot?.agents) ||
    !Array.isArray(snapshot?.workspaces)
  )
    error("session snapshot", "Herdr session inventory is unavailable");
  return {
    panes: snapshot.panes,
    agents: snapshot.agents,
    workspaces: snapshot.workspaces,
  };
}

export function watchHerdrLifecycle(
  socketPath: string,
  signal: AbortSignal,
  onChange: (
    removed?: RemovedHerdrWorktree,
    category?: "lifecycle" | "presentation" | "reconcile",
  ) => void,
): void {
  let socket: Socket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let presentationTimer: ReturnType<typeof setTimeout> | undefined;
  let nextPresentationAt = 0;

  const invalidatePresentation = (): void => {
    if (presentationTimer || signal.aborted) return;
    presentationTimer = setTimeout(
      () => {
        presentationTimer = undefined;
        if (signal.aborted) return;
        nextPresentationAt = Date.now() + PRESENTATION_MIN_INTERVAL_MS;
        onChange(undefined, "presentation");
      },
      Math.max(0, nextPresentationAt - Date.now()),
    );
    presentationTimer.unref?.();
  };

  const flushPresentation = (): void => {
    if (presentationTimer) clearTimeout(presentationTimer);
    presentationTimer = undefined;
    nextPresentationAt = Date.now() + PRESENTATION_MIN_INTERVAL_MS;
  };

  const connect = (): void => {
    if (signal.aborted) return;
    let buffer = "";
    let subscribed = false;
    let disconnectReported = false;
    const current = createConnection(socketPath);
    socket = current;
    current.setEncoding("utf8");
    current.unref();
    const drop = (): void => {
      if (socket === current) socket = undefined;
      current.destroy();
    };
    current.once("connect", () => {
      current.write(
        `${JSON.stringify({
          id: HERDR_EVENT_SUBSCRIPTION_ID,
          method: "events.subscribe",
          params: { subscriptions: HERDR_EVENT_SUBSCRIPTIONS },
        })}\n`,
      );
    });
    current.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_EVENT_BUFFER_BYTES) {
        drop();
        return;
      }
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          drop();
          return;
        }
        if (message?.id === HERDR_EVENT_SUBSCRIPTION_ID && message?.error) {
          if (message.error.code === "events_lost" && !signal.aborted) {
            disconnectReported = true;
            flushPresentation();
            onChange(undefined, "reconcile");
          }
          drop();
          return;
        }
        if (!subscribed) {
          if (
            signal.aborted ||
            message?.id !== HERDR_EVENT_SUBSCRIPTION_ID ||
            message?.result?.type !== "subscription_started"
          ) {
            drop();
            return;
          }
          subscribed = true;
          flushPresentation();
          onChange(undefined, "reconcile");
          continue;
        }
        if (signal.aborted) return;
        const event = message?.event;
        const category = LIFECYCLE_EVENTS.has(event)
          ? "lifecycle"
          : PRESENTATION_EVENTS.has(event)
            ? "presentation"
            : undefined;
        if (category === "presentation") invalidatePresentation();
        else if (category) {
          flushPresentation();
          onChange(removedHerdrWorktree(message), category);
        }
      }
    });
    current.on("error", drop);
    current.once("close", () => {
      if (socket === current) socket = undefined;
      if (signal.aborted) return;
      if (subscribed && !disconnectReported) {
        disconnectReported = true;
        flushPresentation();
        onChange(undefined, "reconcile");
      }
      retry = setTimeout(connect, HERDR_EVENT_RECONNECT_MS);
      retry.unref?.();
    });
  };

  signal.addEventListener(
    "abort",
    () => {
      if (retry) clearTimeout(retry);
      if (presentationTimer) clearTimeout(presentationTimer);
      socket?.destroy();
    },
    { once: true },
  );
  connect();
}

export type LeadMetadata = {
  paneId: string;
  name?: string;
  pendingAskId?: string;
  herdRunStartedAt?: number;
  contextPercent?: number;
};

export function leadMetadataArgs(metadata: LeadMetadata): string[] {
  const args = [
    "pane",
    "report-metadata",
    metadata.paneId,
    "--source",
    "pi-herdsman:lead",
    "--title",
    metadata.name?.trim() || "Pi Herdsman lead",
    "--token",
    "pi_herdsman_role=lead",
  ];
  if (metadata.pendingAskId) args.push("--token", `pi_herdsman_ask=${metadata.pendingAskId}`);
  else args.push("--clear-token", "pi_herdsman_ask");
  if (metadata.name?.trim()) args.push("--token", `pi_herdsman_name=${metadata.name.trim()}`);
  else args.push("--clear-token", "pi_herdsman_name");
  if (metadata.herdRunStartedAt !== undefined)
    args.push("--token", `pi_herdsman_herd_run_started_at=${metadata.herdRunStartedAt}`);
  else args.push("--clear-token", "pi_herdsman_herd_run_started_at");
  if (metadata.contextPercent !== undefined)
    args.push("--token", `pi_herdsman_context_percent=${metadata.contextPercent}`);
  else args.push("--clear-token", "pi_herdsman_context_percent");
  return args;
}

export async function reportLeadMetadata(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  metadata: LeadMetadata,
): Promise<void> {
  await runHerdr(pi, ctx, leadMetadataArgs(metadata), {
    timeout: 10_000,
    noResult: true,
  });
}

type LaunchArtifactOptions =
  | { extensionPath: string; build: RuntimeBuild }
  | { extensionPath?: never; build?: never };

type StartHerdrBaseOptions = {
  agentDir: string;
  label: string;
  runId: string;
  cwd: string;
  placement: HerdrStartPlacement;
  placementRevalidator?: (placement: HerdrStartPlacement) => Promise<HerdrStartPlacement>;
  // Final authorization of the launch cwd after placement awaits.
  assertLaunchAuthorized?: (cwd: string) => void | Promise<void>;
  agentArgs?: string[];
  env?: string[];
  timeoutMs?: number;
  direction?: "right" | "down";
  signal?: AbortSignal;
};

export type StartHerdrOptions = StartHerdrBaseOptions & LaunchArtifactOptions;

export function herdrAliasMatchesIfReported(agent: any, expectedAlias: string): boolean {
  const aliases = [agent?.name].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return aliases.every((alias) => alias === expectedAlias);
}

type LegacyAgentIdentity = {
  paneId: string;
  workspaceId: string;
  cwd: string;
  herdrAgent?: string;
  piSessionId?: string;
  piSessionFile?: string;
};

export type LegacyAgentExecution = TerminalExecution<
  PreparedAgentInvocation & StartHerdrOptions,
  StartedHerdrAgent
> & {
  verifyLive(
    ctx: ExtensionContext,
    identity: LegacyAgentIdentity,
    signal?: AbortSignal,
  ): Promise<void>;
  verifySession(
    ctx: ExtensionContext,
    identity: LegacyAgentIdentity,
    options: { signal?: AbortSignal; waitForSession?: boolean },
  ): Promise<unknown>;
  verifyLaunch(
    started: StartedHerdrAgent | undefined,
    expectedAlias: string | undefined,
    context: { label: string; paneId: string; operation: string },
  ): { terminalId: string; launchShellPid: number };
};

export function legacyAgentExecution(pi: ExtensionAPI): LegacyAgentExecution {
  return {
    launch: (ctx, invocation) => startHerdrAgent(pi, ctx, invocation),
    verifyLaunch(started, expectedHerdrAgent, { label, paneId, operation }) {
      const shellPid = started?.shellProcess?.shell_pid;
      if (!Number.isInteger(shellPid) || shellPid! <= 0 || !started?.terminalId?.trim())
        fail("target_ambiguous", "Original pane shell is unproven", operation);
      if (!expectedHerdrAgent || started.herdrAgent !== expectedHerdrAgent)
        fail(
          "target_not_found",
          "Agent launch returned an unexpected Herdr agent alias",
          operation,
          { ids: { label, paneId } },
        );
      if (started.agent && !herdrAliasMatchesIfReported(started.agent, expectedHerdrAgent))
        fail(
          "target_not_found",
          "Agent launch returned conflicting Herdr agent aliases",
          operation,
          { ids: { label, paneId } },
        );
      return { terminalId: started.terminalId, launchShellPid: shellPid! };
    },
    async verifySession(context, runtime, integrationOptions) {
      const signal = integrationOptions.signal;
      for (let attempt = 0; ; attempt++) {
        let payload: any;
        try {
          payload = await runHerdr(pi, context, ["agent", "get", runtime.paneId], { signal });
        } catch (error) {
          if (signal?.aborted) throw error;
          fail(
            "invalid_request",
            `Unable to validate the official Herdr Pi integration: ${String(error)}`,
            "integration",
          );
        }
        const agent = payload.agent;
        if (!runtime.herdrAgent || !herdrAliasMatchesIfReported(agent, runtime.herdrAgent))
          fail("target_not_found", "live Herdr agent alias mismatch", "integration");
        if (
          (typeof agent.pane_id === "string" && agent.pane_id !== runtime.paneId) ||
          (typeof agent.workspace_id === "string" && agent.workspace_id !== runtime.workspaceId) ||
          (typeof agent.cwd === "string" && !sameCwd(agent.cwd, runtime.cwd))
        )
          fail("target_not_found", "live Herdr agent identity mismatch", "integration");
        const observation = sessionIdentity(agent?.agent_session);
        if (!observation) {
          if (integrationOptions.waitForSession === true && attempt < 8) {
            await sleep(250, undefined, { signal });
            continue;
          }
          fail(
            "invalid_request",
            "Herdr detected this agent, but the official Pi integration did not report its session identity. Run `herdr integration install pi`, restart Pi, and verify with `herdr integration status`.",
            "integration",
            { retryAttempted: attempt > 0 },
          );
        }
        if (
          !matchesExpectedSession(agent?.agent_session, {
            id: runtime.piSessionId,
            path: runtime.piSessionFile,
          })
        )
          fail("target_not_found", "live Herdr agent Pi session mismatch", "integration");
        return agent.tokens;
      }
    },
    async verifyLive(context, runtime, signal) {
      let payload: any;
      try {
        payload = await runHerdr(pi, context, ["agent", "get", runtime.paneId], {
          signal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        fail(
          "invalid_request",
          `Unable to validate the official Herdr Pi integration: ${String(error)}`,
          "integration",
        );
      }
      const agent = payload?.agent;
      const aliases = [agent?.name].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      if (aliases.some((alias) => alias !== runtime.herdrAgent))
        fail("target_not_found", "live Herdr agent alias mismatch", "integration");
      if (
        (typeof agent?.pane_id === "string" && agent.pane_id !== runtime.paneId) ||
        (typeof agent?.workspace_id === "string" && agent.workspace_id !== runtime.workspaceId) ||
        (typeof agent?.cwd === "string" && !sameCwd(agent.cwd, runtime.cwd))
      )
        fail("target_not_found", "live Herdr agent identity mismatch", "integration");
      if (
        !matchesExpectedSession(agent?.agent_session, {
          id: runtime.piSessionId,
          path: runtime.piSessionFile,
        })
      )
        fail(
          "invalid_request",
          "Herdr detected this agent, but the official Pi integration did not report its session identity. Run `herdr integration install pi`, restart Pi, and verify with `herdr integration status`.",
          "integration",
        );
    },
  };
}

type StartHerdrInPaneBaseOptions = Omit<
  StartHerdrBaseOptions,
  "placement" | "placementRevalidator" | "assertLaunchAuthorized" | "direction" | "env"
> & {
  primaryWorkspaceId: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
};

export type StartHerdrInPaneOptions = StartHerdrInPaneBaseOptions & LaunchArtifactOptions;

export type HerdrStartPlacement =
  | { kind: "tab"; label: string; tabId?: string }
  | { kind: "split"; paneId: string };

type SplitPlacement = {
  paneId: string;
  ratio: number;
  direction: "right" | "down";
};

function shouldCaptureStartupDiagnostic(value: unknown): value is OperationError {
  if (!(value instanceof OperationError)) return false;

  const details = value.detail.details;
  const classification = (details?.result as { classification?: unknown } | undefined)
    ?.classification;

  return (
    classification === "empty" || classification === "malformed" || details?.herdrCode === "timeout"
  );
}

function startupCallTimeout(deadline: number, cap = Infinity): number {
  const remaining = deadline - START_DIAGNOSTIC_TIMEOUT - Date.now();
  if (remaining <= 0) error("start", "startup deadline exhausted");
  return Math.min(remaining, cap);
}

type StartupDiagnosticOutcome =
  | { attempted: false; status: "unavailable"; reason: "deadline" }
  | { attempted: false; status: "unavailable"; reason: "aborted" }
  | { attempted: true; status: "captured"; snapshot: string }
  | { attempted: true; status: "empty" }
  | {
      attempted: true;
      status: "unavailable";
      reason: "nonzero" | "aborted" | "exception_or_timeout";
    };

export type StartupTimeoutBudget = {
  totalTimeout: number;
  childTimeout: number;
  diagnosticTimeout: number;
};

export function startupTimeoutBudget(timeoutMs?: number): StartupTimeoutBudget {
  const totalTimeout = timeoutMs ?? STARTUP_TIMEOUT_DEFAULT;
  const childTimeout = totalTimeout - START_DIAGNOSTIC_TIMEOUT;
  if (
    !Number.isInteger(totalTimeout) ||
    (timeoutMs !== undefined &&
      (totalTimeout < STARTUP_TIMEOUT_MIN || totalTimeout > STARTUP_TIMEOUT_MAX)) ||
    childTimeout < HERDR_START_TIMEOUT_MIN ||
    childTimeout > HERDR_START_TIMEOUT_MAX
  )
    throw new RangeError(
      `timeoutMs must be an integer from ${STARTUP_TIMEOUT_MIN} through ${STARTUP_TIMEOUT_MAX}`,
    );
  return {
    totalTimeout,
    childTimeout,
    diagnosticTimeout: START_DIAGNOSTIC_TIMEOUT,
  };
}

function isAbortError(value: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (typeof value === "object" &&
      value !== null &&
      ((value as { name?: unknown }).name === "AbortError" ||
        (value as { code?: unknown }).code === "ABORT_ERR"))
  );
}

export async function captureStartupDiagnostic(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  paneId: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<StartupDiagnosticOutcome> {
  const timeout = Math.min(START_DIAGNOSTIC_TIMEOUT, deadline - Date.now());
  if (signal?.aborted) return { attempted: false, status: "unavailable", reason: "aborted" };
  if (timeout <= 0) return { attempted: false, status: "unavailable", reason: "deadline" };
  try {
    const result = await pi.exec(
      "herdr",
      [
        "pane",
        "read",
        paneId,
        "--source",
        "recent-unwrapped",
        "--lines",
        "40",
        "--format",
        "text",
        "--raw",
      ],
      { cwd: ctx.cwd, signal, timeout },
    );
    if (result.killed)
      return {
        attempted: true,
        status: "unavailable",
        reason: signal?.aborted ? "aborted" : "exception_or_timeout",
      };
    if (result.code !== 0) return { attempted: true, status: "unavailable", reason: "nonzero" };
    const snapshot = boundedDiagnostic(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    return snapshot
      ? { attempted: true, status: "captured", snapshot }
      : { attempted: true, status: "empty" };
  } catch (cause) {
    return {
      attempted: true,
      status: "unavailable",
      reason: isAbortError(cause, signal) ? "aborted" : "exception_or_timeout",
    };
  }
}

function withStartupDiagnostic(
  failure: OperationError,
  outcome: StartupDiagnosticOutcome,
): OperationError {
  const details = {
    ...failure.detail.details,
    paneSnapshotAttempted: outcome.attempted,
    paneSnapshotStatus: outcome.status,
    ...(outcome.status === "unavailable" ? { paneSnapshotReason: outcome.reason } : {}),
    ...(outcome.status === "captured" ? { paneSnapshot: outcome.snapshot } : {}),
  };
  return new OperationError({
    ...failure.detail,
    message:
      outcome.status === "captured"
        ? `${failure.detail.message}\nPane diagnostic:\n${outcome.snapshot}`
        : failure.detail.message,
    details,
  });
}

async function selectSplitPlacement(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  panes: any[],
  workspaceId: string,
  tabId: string,
  callerPaneId: string | undefined,
  defaultDirection: "right" | "down",
  deadline: number,
  signal?: AbortSignal,
): Promise<SplitPlacement> {
  const agentPanes = panes.filter(
    (pane: any) =>
      pane.workspace_id === workspaceId &&
      pane.tab_id === tabId &&
      (callerPaneId === undefined || pane.pane_id !== callerPaneId) &&
      (pane.agent ||
        (pane.agent_status !== undefined &&
          pane.agent_status !== null &&
          pane.agent_status !== "unknown")),
  );
  if (!agentPanes.length) {
    const anchor =
      callerPaneId ??
      panes.find((pane: any) => pane.workspace_id === workspaceId && pane.tab_id === tabId)
        ?.pane_id;
    if (!anchor) error("start", `tab ${tabId} has no pane to split`);
    return {
      paneId: anchor,
      ratio: INITIAL_RATIO,
      direction: defaultDirection,
    };
  }

  const layoutPaneId = callerPaneId ?? agentPanes[0]?.pane_id;
  if (!layoutPaneId) error("start", `tab ${tabId} has no pane layout anchor`);
  const layout = (
    await runHerdr(pi, ctx, ["pane", "layout", "--pane", layoutPaneId], {
      signal,
      timeout: startupCallTimeout(deadline),
    })
  )?.layout;
  if (
    !layout ||
    layout.workspace_id !== workspaceId ||
    layout.tab_id !== tabId ||
    !Array.isArray(layout.panes)
  )
    error("start", `cannot safely select an agent split anchor in tab ${tabId}`);

  const rectangles = new Map<string, { width: number; height: number }>();
  for (const item of layout.panes) {
    const paneId = item?.pane_id;
    const rect = item?.rect;
    if (typeof paneId !== "string" || rectangles.has(paneId) || !rect)
      error("start", `cannot safely select an agent split anchor in tab ${tabId}`);
    const { width, height } = rect;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
      error("start", `cannot safely select an agent split anchor in tab ${tabId}`);
    rectangles.set(paneId, { width, height });
  }

  let anchor: { pane: any; rect: { width: number; height: number } } | undefined;
  let anchorArea = -1;
  for (const pane of agentPanes) {
    const paneId = pane.pane_id;
    const rect = rectangles.get(paneId);
    if (typeof paneId !== "string" || !rect)
      error("start", `cannot safely select an agent split anchor in tab ${tabId}`);
    const area = rect.width * rect.height;
    if (!Number.isFinite(area))
      error("start", `cannot safely select an agent split anchor in tab ${tabId}`);
    if (area > anchorArea) {
      anchor = { pane, rect };
      anchorArea = area;
    }
  }
  if (!anchor) error("start", `cannot safely select an agent split anchor in tab ${tabId}`);
  return {
    paneId: anchor.pane.pane_id,
    ratio: AGENT_SPLIT_RATIO,
    direction: anchor.rect.width >= anchor.rect.height ? "right" : "down",
  };
}

export async function startHerdrAgent(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: StartHerdrOptions,
): Promise<StartedHerdrAgent> {
  const herdrStateExtension = requireHerdrPiIntegration(options.agentDir);
  const workspaceId = workspace(ctx);
  const env = validateEnvironment([
    ...(options.env ?? []).filter((entry) => !entry.startsWith("PI_CODING_AGENT_DIR=")),
    `PI_CODING_AGENT_DIR=${options.agentDir}`,
  ]);
  const release = await lockLifecycle(ctx, options.signal);
  let attempt: StartedHerdrAgent | undefined;
  let retryAttempted = false;
  let stage = "topology";
  try {
    const cwd = canonicalCwd(options.cwd);
    const { totalTimeout, childTimeout } = startupTimeoutBudget(options.timeoutMs);
    const startupDeadline = Date.now() + totalTimeout;
    const topologyEnv = structuredTopologyEnvironment(workspaceId, env);
    const placement = options.placementRevalidator
      ? await options.placementRevalidator(options.placement)
      : options.placement;
    if (!placement) error("start", "physical Herdr placement is required");
    if (placement.kind === "split" && !placement.paneId)
      error("start", "caller pane is required for split placement");
    let tab: any;
    let panes: any[] | undefined;
    let createdPane: any;
    let createdTab = false;
    const tabs =
      placement.kind === "tab" && !placement.tabId
        ? undefined
        : ((
            await runHerdr(pi, ctx, ["tab", "list", "--workspace", workspaceId], {
              signal: options.signal,
              timeout: startupCallTimeout(startupDeadline),
            })
          ).tabs ?? []);
    if (placement.kind === "split") {
      const listedPanes =
        (
          await runHerdr(pi, ctx, ["pane", "list", "--workspace", workspaceId], {
            signal: options.signal,
            timeout: startupCallTimeout(startupDeadline),
          })
        ).panes ?? [];
      panes = listedPanes;
      const callerPane = listedPanes.find(
        (pane: any) => pane.pane_id === placement.paneId && pane.workspace_id === workspaceId,
      );
      if (!callerPane)
        error("start", "caller pane " + placement.paneId + " is not in workspace " + workspaceId);
      tab = tabs.find(
        (item: any) =>
          item.tab_id === callerPane.tab_id &&
          (item.workspace_id === undefined || item.workspace_id === workspaceId),
      );
      if (!tab) error("start", "caller pane " + placement.paneId + " has no owning Herdr tab");
    } else {
      tab = tabs?.find((item: any) => item.tab_id === placement.tabId);
    }
    if (!tab) {
      if (placement.kind !== "tab") error("start", "cannot create a tab for split placement");
      const authorization = options.assertLaunchAuthorized?.(cwd);
      if (authorization) await authorization;
      const made = await runHerdr(
        pi,
        ctx,
        [
          "tab",
          "create",
          "--workspace",
          workspaceId,
          "--cwd",
          cwd,
          "--label",
          placement.label,
          ...topologyEnv.flatMap((x) => ["--env", x]),
          "--no-focus",
        ],
        {
          signal: options.signal,
          timeout: startupCallTimeout(startupDeadline),
        },
      );
      tab = made.tab;
      createdPane = made.root_pane;
      createdTab = true;
    } else {
      const existingPanes =
        panes ??
        (
          await runHerdr(pi, ctx, ["pane", "list", "--workspace", workspaceId], {
            signal: options.signal,
            timeout: startupCallTimeout(startupDeadline),
          })
        ).panes ??
        [];
      {
        const splitPlacement =
          placement.kind === "split"
            ? {
                paneId: placement.paneId,
                ratio: INITIAL_RATIO,
                direction: options.direction ?? "right",
              }
            : await selectSplitPlacement(
                pi,
                ctx,
                existingPanes,
                workspaceId,
                tab.tab_id,
                undefined,
                options.direction ?? "right",
                startupDeadline,
                options.signal,
              );
        const authorization = options.assertLaunchAuthorized?.(cwd);
        if (authorization) await authorization;
        const split = await runHerdr(
          pi,
          ctx,
          [
            "pane",
            "split",
            "--pane",
            splitPlacement.paneId,
            "--direction",
            splitPlacement.direction,
            "--ratio",
            String(splitPlacement.ratio),
            "--cwd",
            cwd,
            ...topologyEnv.flatMap((x) => ["--env", x]),
            "--no-focus",
          ],
          {
            signal: options.signal,
            timeout: startupCallTimeout(startupDeadline),
          },
        );
        createdPane = split.pane;
      }
    }
    const paneId = createdPane?.pane_id;
    const terminalId = createdPane?.terminal_id;
    if (typeof paneId !== "string" || !paneId) error("start", "Herdr did not return a pane");
    if (typeof terminalId !== "string" || !terminalId)
      error("start", `pane ${paneId} did not include terminal identity`);
    attempt = {
      herdrAgent: alias(workspaceId, options.label, options.runId),
      workspaceId,
      tabId: tab.tab_id,
      paneId,
      terminalId,
      cwd,
      createdTab,
      launchMayHaveStarted: false,
    };
    let started: any;
    stage = "pane_readiness";
    try {
      await waitForShellMarker(pi, ctx, paneId, startupDeadline, "start", options.signal);
      attempt.shellProcess = (await paneProcess(
        pi,
        ctx,
        paneId,
        options.signal,
        startupDeadline,
        true,
      ))!;
    } catch (failure) {
      if (failure instanceof OperationError)
        throw withStartupDiagnostic(
          failure,
          await captureStartupDiagnostic(pi, ctx, paneId, startupDeadline, options.signal),
        );

      throw failure;
    }
    stage = "ownership_capture";
    const currentPanes =
      (
        await runHerdr(pi, ctx, ["pane", "list", "--workspace", workspaceId], {
          signal: options.signal,
          timeout: startupCallTimeout(startupDeadline),
        })
      ).panes ?? [];
    const currentPane = currentPanes.find((item: any) => item.pane_id === paneId);
    if (!matchesAttemptPane(currentPane, attempt))
      error("start", `pane ${paneId} identity changed before launch`);
    if (createdTab) {
      const tabPanes = currentPanes.filter((item: any) => item.tab_id === tab.tab_id);
      if (tabPanes.length !== 1 || tabPanes[0]?.pane_id !== paneId)
        error("start", `tab ${tab.tab_id} topology changed before launch`);
    }
    stage = "agent_start";
    // ponytail: temporary Herdr #3208 workaround.
    // Remove once the supported Herdr minimum waits through fresh-shell prompt children.
    const retryDeadline = Math.min(
      Date.now() + FRESH_PANE_BUSY_RETRY_TIMEOUT,
      startupDeadline - START_DIAGNOSTIC_TIMEOUT,
    );
    for (;;) {
      const authorization = options.assertLaunchAuthorized?.(cwd);
      if (authorization) await authorization;
      let remaining = startupCallTimeout(startupDeadline, childTimeout);
      if (remaining < HERDR_START_TIMEOUT_MIN)
        error("start", "startup deadline exhausted before agent start");
      if (options.extensionPath !== undefined) {
        requireCurrentLaunchArtifact(options.build, options.extensionPath, "start");
        remaining = startupCallTimeout(startupDeadline, childTimeout);
        if (remaining < HERDR_START_TIMEOUT_MIN)
          error("start", "startup deadline exhausted before agent start");
      }
      options.signal?.throwIfAborted();
      try {
        started = await runHerdr(
          pi,
          ctx,
          [
            "agent",
            "start",
            attempt.herdrAgent,
            "--kind",
            "pi",
            "--pane",
            paneId,
            "--timeout",
            String(Math.min(remaining, childTimeout)),
            "--",
            // Publish Pi session identity before Herdsman's startup handler
            // makes the managed mailbox state observable.
            "--extension",
            herdrStateExtension,
            ...(options.extensionPath ? ["--extension", options.extensionPath] : []),
            ...(options.agentArgs ?? []),
          ],
          {
            signal: options.signal,
            // Outlive Herdr's own readiness deadline by the diagnostic window so
            // its structured failure is the one reported. With the identical
            // value this command's kill always won the race, and "Herdr command
            // was killed" replaced Herdr's reason.
            timeout: Math.min(remaining, childTimeout) + START_DIAGNOSTIC_TIMEOUT,
          },
        );
        attempt.launchMayHaveStarted = true;
        break;
      } catch (failure) {
        const busy =
          failure instanceof OperationError &&
          failure.detail.details?.herdrCode === "agent_pane_busy";
        if (busy && Date.now() < retryDeadline) {
          retryAttempted = true;
          const pane = (
            await runHerdr(pi, ctx, ["pane", "get", paneId], {
              signal: options.signal,
              timeout: startupCallTimeout(startupDeadline),
            })
          ).pane;
          if (!matchesAttemptPane(pane, attempt))
            error("start", `pane ${paneId} identity changed during startup retry`);
          const remainingRetry = retryDeadline - Date.now();
          if (remainingRetry > 0)
            await sleep(Math.min(POLL_INTERVAL, remainingRetry), undefined, {
              signal: options.signal,
            });
          if (Date.now() >= retryDeadline) throw failure;
          continue;
        }
        if (!busy) attempt.launchMayHaveStarted = true;
        if (shouldCaptureStartupDiagnostic(failure))
          throw withStartupDiagnostic(
            failure,
            await captureStartupDiagnostic(pi, ctx, paneId, startupDeadline, options.signal),
          );
        throw failure;
      }
    }
    stage = "agent_result";
    const agent = started.agent;
    const session = sessionIdentity(agent.agent_session);
    const reference = session
      ? session.kind === "id"
        ? { id: session.value }
        : { path: session.value }
      : undefined;
    attempt.herdrAgent = agent.name ?? attempt.herdrAgent;
    attempt.paneId = paneId;
    attempt.sessionReference = reference;
    attempt.agent = agent;
    return attempt;
  } catch (cause) {
    if (attempt) throw new HerdrStartFailure(cause, stage, attempt, retryAttempted);
    throw cause;
  } finally {
    release();
  }
}

type PrimaryWorkspaceOptions = {
  repository: Readonly<{ checkoutPath: string; canonicalRepoKey: string }>;
  assertCurrentAuthority: () => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
  workspaceLabel?: string;
};

type ManagerPaneOptions = PrimaryWorkspaceOptions & {
  agentDir: string;
};

export type HerdrManagerPaneSelection = Readonly<{
  workspaceId: string;
  tabId: string;
  paneId: string;
  terminalId: string;
  cwd: string;
  createdWorkspace: boolean;
  createdTab: true;
}>;

export type StartHerdrManagerInPaneOptions = ManagerPaneOptions & {
  pane: HerdrManagerPaneSelection;
  session: Readonly<{ id: string; path?: string }>;
  agentArgs?: string[];
  beforeNativeLaunch?: () => void | Promise<void>;
} & LaunchArtifactOptions;

export class HerdrManagerPreparationFailure extends Error {
  readonly stage: "workspace_create" | "workspace_verify" | "tab_create" | "pane_verify";
  readonly placement: Readonly<{
    workspaceId?: string;
    tabId?: string;
    paneId?: string;
  }>;

  constructor(
    cause: unknown,
    stage: HerdrManagerPreparationFailure["stage"],
    placement: HerdrManagerPreparationFailure["placement"],
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "HerdrManagerPreparationFailure";
    this.stage = stage;
    this.placement = placement;
  }
}

async function verifyPrimaryRepository(pi: ExtensionAPI, options: PrimaryWorkspaceOptions) {
  const { repository, signal } = options;
  const { checkoutPath, canonicalRepoKey } = repository;
  if (!isAbsolute(checkoutPath) || !isAbsolute(canonicalRepoKey))
    error("start", "verified repository paths are required");
  const local = await gitRepositoryScope(pi, checkoutPath, signal);
  if (
    !local.isPrimary ||
    !sameDirectory(local.checkoutPath, checkoutPath) ||
    !sameDirectory(local.canonicalRepoKey, canonicalRepoKey)
  )
    error("start", "selected checkout is not the verified primary repository");
  return local.checkoutPath;
}

/** Verify a caller-selected workspace from its native Git association, not pane cwd. */
export async function primaryWorkspaceRepository(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workspaceId: string,
  signal?: AbortSignal,
  deadline?: number,
) {
  const { workspaces } = await herdrSessionSnapshot(
    pi,
    ctx,
    signal,
    deadline === undefined ? undefined : startupCallTimeout(deadline, HERDR_CALL_TIMEOUT),
  );
  if (workspaces.filter((item) => item?.workspace_id === workspaceId).length !== 1)
    throw new Error("Selected Herdr workspace is missing or ambiguous in the current profile");
  const topology = await runHerdr(pi, ctx, ["worktree", "list", "--workspace", workspaceId], {
    signal,
    timeout: deadline === undefined ? undefined : startupCallTimeout(deadline),
  });
  const scope = worktreeGroupScopeFromTopology(workspaceId, topology);
  const checkout = topology?.source?.source_checkout_path;
  if (
    scope.primaryWorkspaceId !== workspaceId ||
    typeof checkout !== "string" ||
    !isAbsolute(checkout)
  )
    throw new Error("Manager startup and recovery require an existing primary Git workspace");

  // The workspace's native association, not a shell's current directory,
  // selects the checkout. Git and any explicit membership must agree.
  const repository = await localRepositoryScope(
    pi,
    { ...ctx, cwd: checkout },
    workspaceId,
    signal,
    topology,
    deadline,
  );
  if (!repository.isPrimary || !sameDirectory(repository.checkoutPath, checkout))
    throw new Error("Selected Herdr workspace is not the verified primary Git workspace");
  return repository;
}

export async function findPrimaryWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: PrimaryWorkspaceOptions,
  deadline = Date.now() + startupTimeoutBudget(options.timeoutMs).totalTimeout,
): Promise<string | undefined> {
  await options.assertCurrentAuthority();
  await verifyPrimaryRepository(pi, options);
  const { repository, signal } = options;
  const { checkoutPath, canonicalRepoKey } = repository;
  const { workspaces, panes } = await herdrSessionSnapshot(pi, ctx, signal);
  const candidates = workspaces.filter((item) => {
    const membership = item?.worktree;
    // Herdr's ordinary workspace creation does not attach worktree metadata.
    // A pane in the exact checkout makes it a candidate, not a verified match.
    const hasCheckoutPane = () =>
      panes.some(
        (pane) =>
          pane?.workspace_id === item?.workspace_id &&
          typeof pane?.cwd === "string" &&
          isAbsolute(pane.cwd) &&
          sameDirectory(pane.cwd, checkoutPath),
      );
    if (membership == null) return hasCheckoutPane();
    const sameKey =
      typeof membership?.repo_key === "string" &&
      sameDirectory(membership.repo_key, canonicalRepoKey);
    const sameCheckout =
      typeof membership?.checkout_path === "string" &&
      sameDirectory(membership.checkout_path, checkoutPath);
    if (
      sameKey &&
      !sameCheckout &&
      isAbsolute(membership.repo_key) &&
      typeof membership.checkout_path === "string" &&
      isAbsolute(membership.checkout_path) &&
      membership.is_linked_worktree === true
    )
      return false;
    if (!sameKey && !sameCheckout && !hasCheckoutPane()) return false;
    if (
      !sameKey ||
      !sameCheckout ||
      !isAbsolute(membership.repo_key) ||
      !isAbsolute(membership.checkout_path) ||
      membership.is_linked_worktree !== false
    )
      error("start", "candidate workspace has conflicting repository identity");
    return true;
  });
  if (candidates.length > 1)
    error(
      "start",
      `duplicate primary workspaces for repository: ${candidates.map((item) => JSON.stringify(item.workspace_id)).join(", ")}`,
    );
  if (!candidates.length) return undefined;
  const workspaceId = candidates[0]!.workspace_id;
  if (
    typeof workspaceId !== "string" ||
    !workspaceId ||
    workspaces.filter((item) => item?.workspace_id === workspaceId).length !== 1
  )
    error("start", "workspace identity is inconsistent");

  const topology = await runHerdr(pi, ctx, ["worktree", "list", "--workspace", workspaceId], {
    signal,
    timeout: startupCallTimeout(deadline),
  });
  const scope = worktreeGroupScopeFromTopology(workspaceId, topology);
  const sourceCheckout = topology?.source?.source_checkout_path;
  if (
    scope.primaryWorkspaceId !== workspaceId ||
    !sameDirectory(scope.repoKey, canonicalRepoKey) ||
    typeof sourceCheckout !== "string" ||
    !isAbsolute(sourceCheckout) ||
    !sameDirectory(sourceCheckout, checkoutPath)
  )
    error("start", "primary workspace identity changed");
  return workspaceId;
}

function managerTabInventory(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workspaceId: string,
  signal: AbortSignal | undefined,
  deadline: number,
) {
  const opts = { signal, timeout: startupCallTimeout(deadline) };
  return Promise.all([
    runHerdr(pi, ctx, ["tab", "list", "--workspace", workspaceId], opts),
    runHerdr(pi, ctx, ["pane", "list", "--workspace", workspaceId], opts),
  ]).then(([{ tabs }, { panes }]) => {
    if (!Array.isArray(tabs) || !Array.isArray(panes))
      error("start", "Manager tab or pane inventory is unavailable");
    return { tabs, panes };
  });
}

async function verifyManagerPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: HerdrManagerPaneSelection,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<void> {
  const [{ tabs, panes }, { agents }] = await Promise.all([
    managerTabInventory(pi, ctx, target.workspaceId, signal, deadline),
    runHerdr(pi, ctx, ["agent", "list"], {
      signal,
      timeout: startupCallTimeout(deadline),
    }),
  ]);
  const tabMatches = tabs.filter((tab) => tab?.tab_id === target.tabId);
  const paneMatches = panes.filter(
    (pane) => pane?.pane_id === target.paneId || pane?.tab_id === target.tabId,
  );
  const pane = paneMatches[0];
  if (
    tabMatches.length !== 1 ||
    tabMatches[0].workspace_id !== target.workspaceId ||
    paneMatches.length !== 1 ||
    !pane ||
    !matchesAttemptPane(pane, target) ||
    pane.agent != null ||
    pane.agent_session != null ||
    (pane.agent_status != null && pane.agent_status !== "unknown") ||
    !Array.isArray(agents) ||
    agents.some((agent) => agent?.pane_id === target.paneId)
  )
    error("start", "prepared Coordinator pane is occupied or its identity changed");
}

type CoordinatorPanePreparation = {
  workspaceId: string;
  cwd: string;
  agentDir: string;
  label: string;
  assertCurrentAuthority: () => void | Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
  workspaceVerified?: boolean;
};

/** Prepare one verified, unoccupied dedicated Coordinator tab in an exact workspace. */
export async function prepareHerdrCoordinatorPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: CoordinatorPanePreparation,
): Promise<HerdrManagerPaneSelection> {
  const deadline = Date.now() + startupTimeoutBudget(options.timeoutMs).totalTimeout;
  const { workspaceId, signal } = options;
  const cwd = canonicalCwd(options.cwd);
  if (!options.workspaceVerified) {
    const snapshot = await herdrSessionSnapshot(pi, ctx, signal);
    const workspaces = snapshot.workspaces.filter((item) => item?.workspace_id === workspaceId);
    const workspacePaths = new Set<string>();
    for (const item of workspaces) {
      const path = item?.worktree?.checkout_path;
      if (typeof path === "string" && isAbsolute(path)) workspacePaths.add(canonicalCwd(path));
    }
    if (workspacePaths.size === 0) {
      for (const pane of snapshot.panes) {
        if (
          pane?.workspace_id === workspaceId &&
          typeof pane.cwd === "string" &&
          isAbsolute(pane.cwd)
        )
          workspacePaths.add(canonicalCwd(pane.cwd));
      }
    }
    if (
      workspaces.length !== 1 ||
      workspacePaths.size !== 1 ||
      !sameCwd([...workspacePaths][0]!, cwd)
    )
      error("start", "selected Herdr workspace does not have one verified checkout");
  }
  let tabId: string | undefined;
  let paneId: string | undefined;
  let stage: HerdrManagerPreparationFailure["stage"] = "workspace_verify";
  try {
    const before = await managerTabInventory(pi, ctx, workspaceId, signal, deadline);
    await options.assertCurrentAuthority();
    signal?.throwIfAborted();
    stage = "tab_create";
    const created = await runHerdr(
      pi,
      ctx,
      [
        "tab",
        "create",
        "--workspace",
        workspaceId,
        "--cwd",
        cwd,
        "--label",
        options.label,
        "--env",
        `PI_CODING_AGENT_DIR=${options.agentDir}`,
        "--no-focus",
      ],
      { signal, timeout: startupCallTimeout(deadline) },
    );
    const tab = created?.tab?.tab_id;
    const pane = created?.root_pane?.pane_id;
    const terminalId = created?.root_pane?.terminal_id;
    if (
      typeof tab !== "string" ||
      !tab ||
      typeof pane !== "string" ||
      !pane ||
      typeof terminalId !== "string" ||
      !terminalId ||
      before.tabs.some((item) => item?.tab_id === tab) ||
      before.panes.some((item) => item?.pane_id === pane)
    )
      error("start", "Herdr did not create a dedicated Coordinator tab");
    tabId = tab;
    paneId = pane;
    stage = "pane_verify";
    const selection = Object.freeze({
      workspaceId,
      tabId,
      paneId,
      terminalId,
      cwd,
      createdWorkspace: false,
      createdTab: true as const,
    });
    await verifyManagerPane(pi, ctx, selection, signal, deadline);
    return selection;
  } catch (cause) {
    throw new HerdrManagerPreparationFailure(cause, stage, {
      workspaceId,
      tabId,
      paneId,
    });
  }
}

/**
 * Reuse or create the verified primary workspace without focusing it or
 * preparing a Pi launch. The caller serializes its lifecycle operation.
 */
export async function ensurePrimaryWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: PrimaryWorkspaceOptions,
  deadline = Date.now() + startupTimeoutBudget(options.timeoutMs).totalTimeout,
): Promise<Readonly<{ workspaceId: string; checkoutPath: string; created: boolean }>> {
  const { signal } = options;
  const checkoutPath = canonicalCwd(options.repository.checkoutPath);
  const existing = await findPrimaryWorkspace(pi, ctx, options, deadline);
  let workspaceId = existing;
  let stage: HerdrManagerPreparationFailure["stage"] = "workspace_create";
  try {
    if (!workspaceId) {
      const verifiedCheckout = await verifyPrimaryRepository(pi, options);
      await options.assertCurrentAuthority();
      signal?.throwIfAborted();
      const created = await runHerdr(
        pi,
        ctx,
        [
          "workspace",
          "create",
          "--cwd",
          verifiedCheckout,
          "--no-focus",
          ...(options.workspaceLabel === undefined ? [] : ["--label", options.workspaceLabel]),
        ],
        { signal, timeout: startupCallTimeout(deadline) },
      );
      const id = created?.workspace?.workspace_id;
      if (typeof id !== "string" || !id)
        error("start", "Herdr did not return the created workspace ID");
      workspaceId = id;
    }

    stage = "workspace_verify";
    if ((await findPrimaryWorkspace(pi, ctx, options, deadline)) !== workspaceId)
      error("start", "prepared primary workspace identity changed");
    return { workspaceId, checkoutPath, created: existing === undefined };
  } catch (cause) {
    // An incomplete creation or occupancy observation cannot authorize cleanup.
    throw new HerdrManagerPreparationFailure(cause, stage, { workspaceId });
  }
}

/** Prepare a dedicated Manager tab while holding the repository startup lock. */
export async function prepareHerdrManagerPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: ManagerPaneOptions,
): Promise<HerdrManagerPaneSelection> {
  const { signal } = options;
  const deadline = Date.now() + startupTimeoutBudget(options.timeoutMs).totalTimeout;
  const {
    workspaceId,
    checkoutPath: cwd,
    created: createdWorkspace,
  } = await ensurePrimaryWorkspace(pi, ctx, options, deadline);
  const selection = await prepareHerdrCoordinatorPane(pi, ctx, {
    workspaceId,
    cwd,
    label: "Manager",
    agentDir: options.agentDir,
    signal,
    timeoutMs: options.timeoutMs,
    assertCurrentAuthority: options.assertCurrentAuthority,
    workspaceVerified: true,
  });
  return Object.freeze({
    ...selection,
    createdWorkspace,
    createdTab: true as const,
  });
}

export async function startHerdrManagerInPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: StartHerdrManagerInPaneOptions,
): Promise<StartedHerdrAgent> {
  const { pane, repository, assertCurrentAuthority, signal } = options;
  const { id, path } = options.session;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    error("start", "an exact Pi session ID is required");
  if (path !== undefined && (!isAbsolute(path) || !statSync(path).isFile()))
    error("start", "an exact existing Pi session file is required");
  const file = path === undefined ? undefined : realpathSync(path);
  if (
    pane.createdTab !== true ||
    !pane.workspaceId ||
    !pane.tabId ||
    !pane.paneId ||
    !pane.terminalId ||
    !sameDirectory(pane.cwd, repository.checkoutPath)
  )
    error("start", "prepared Manager pane does not match the selected repository");
  const verifyTarget = async (deadline: number) => {
    const current = await primaryWorkspaceRepository(pi, ctx, pane.workspaceId, signal, deadline);
    if (
      !sameDirectory(current.checkoutPath, repository.checkoutPath) ||
      !sameDirectory(current.canonicalRepoKey, repository.canonicalRepoKey)
    )
      error("start", "prepared Manager primary workspace changed before launch");
    if (file !== undefined) {
      const header = statSync(file).isFile() ? readPiSessionHeaderIdentity(file) : undefined;
      if (header?.id !== id || !header.cwd || !sameDirectory(header.cwd, pane.cwd))
        error("start", "existing Pi session does not match the exact Manager session and checkout");
    }
  };
  return launchPiInVerifiedPane(
    pi,
    ctx,
    {
      ...pane,
      agentDir: options.agentDir,
      label: "manager",
      runId: id,
      timeoutMs: options.timeoutMs,
      ...(options.extensionPath === undefined
        ? { extensionPath: undefined, build: undefined }
        : { extensionPath: options.extensionPath, build: options.build }),
      signal,
      // Let Pi determine project trust in its own checkout.
      agentArgs: [
        ...(options.agentArgs ?? []),
        ...(file === undefined ? ["--session-id", id] : ["--session", file]),
      ],
    },
    pane.workspaceId,
    verifyTarget,
    {
      pane,
      session: file === undefined ? { id } : { id, path: file },
      assertCurrentAuthority,
      beforeNativeLaunch: options.beforeNativeLaunch,
    },
  );
}

export async function startHerdrAgentInPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: StartHerdrInPaneOptions,
): Promise<StartedHerdrAgent> {
  const currentWorkspaceId = workspace(ctx);
  return launchPiInVerifiedPane(pi, ctx, options, currentWorkspaceId, async (deadline) => {
    const scope = await worktreeGroupScope(
      pi,
      ctx,
      currentWorkspaceId,
      options.signal,
      startupCallTimeout(deadline),
    );
    if (scope.primaryWorkspaceId !== options.primaryWorkspaceId)
      error(
        "start",
        `workspace ${currentWorkspaceId} is not in primary workspace ${options.primaryWorkspaceId}'s worktree group`,
      );
    if (!scope.workspaceIds.includes(options.workspaceId))
      error(
        "start",
        `workspace ${options.workspaceId} is not in primary workspace ${options.primaryWorkspaceId}'s worktree group`,
      );
  });
}

export type StartHerdrCoordinatorInPaneOptions = Omit<
  StartHerdrInPaneBaseOptions,
  "primaryWorkspaceId"
> & {
  session: ExpectedSession;
  terminalId: string;
  assertCurrentAuthority: () => void | Promise<void>;
} & LaunchArtifactOptions;

/** Launch an exact new or recovered Coordinator session in a prepared pane. */
export async function startHerdrCoordinatorInPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: StartHerdrCoordinatorInPaneOptions,
): Promise<StartedHerdrAgent> {
  if (
    typeof options.session.id !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(options.session.id)
  )
    error("start", "an exact Pi session ID is required");
  if (
    options.session.path !== undefined &&
    (!isAbsolute(options.session.path) || !statSync(options.session.path).isFile())
  )
    error("start", "an exact existing Pi session file is required");
  const pane: HerdrManagerPaneSelection = {
    workspaceId: options.workspaceId,
    tabId: options.tabId,
    paneId: options.paneId,
    terminalId: options.terminalId,
    cwd: options.cwd,
    createdWorkspace: false,
    createdTab: true,
  };
  const file = options.session.path;
  const verifyTarget = async (deadline: number) => {
    const snapshot = await herdrSessionSnapshot(
      pi,
      ctx,
      options.signal,
      startupCallTimeout(deadline, HERDR_CALL_TIMEOUT),
    );
    const matches = snapshot.workspaces.filter(
      (workspace) => workspace?.workspace_id === options.workspaceId,
    );
    if (matches.length !== 1) error("start", "Coordinator workspace identity is ambiguous");
    const worktreePath = matches[0]?.worktree?.checkout_path;
    const observedPaths = worktreePath
      ? [worktreePath]
      : snapshot.panes
          .filter((candidate) => candidate?.workspace_id === options.workspaceId)
          .map((candidate) => candidate.cwd)
          .filter((path) => typeof path === "string" && isAbsolute(path));
    if (!observedPaths.length || observedPaths.some((path) => !sameDirectory(path, options.cwd)))
      error("start", "Coordinator workspace checkout changed before launch");
    if (file) {
      const header = statSync(file).isFile()
        ? readPiSessionHeaderIdentity(realpathSync(file))
        : undefined;
      if (
        !header ||
        header.id !== options.session.id ||
        !header.cwd ||
        !sameDirectory(header.cwd, options.cwd)
      )
        error("start", "exact Pi session does not match Coordinator checkout");
    }
    const currentPane = (
      await runHerdr(pi, ctx, ["pane", "get", options.paneId], {
        signal: options.signal,
        timeout: startupCallTimeout(deadline),
      })
    ).pane;
    if (!matchesAttemptPane(currentPane, pane))
      error("start", "prepared Coordinator placement changed before launch");
  };
  return launchPiInVerifiedPane(pi, ctx, options, options.workspaceId, verifyTarget, {
    pane,
    session: options.session,
    assertCurrentAuthority: options.assertCurrentAuthority,
  });
}

async function launchPiInVerifiedPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: Omit<StartHerdrInPaneBaseOptions, "primaryWorkspaceId"> & LaunchArtifactOptions,
  lockId: string,
  verifyTarget: (deadline: number) => Promise<void>,
  manager?: {
    pane: HerdrManagerPaneSelection;
    session: ExpectedSession;
    assertCurrentAuthority: ManagerPaneOptions["assertCurrentAuthority"];
    beforeNativeLaunch?: StartHerdrManagerInPaneOptions["beforeNativeLaunch"];
  },
): Promise<StartedHerdrAgent> {
  const { totalTimeout, childTimeout } = startupTimeoutBudget(options.timeoutMs);
  const deadline = Date.now() + totalTimeout;
  let release: (() => void) | undefined;
  let attempt: StartedHerdrAgent | undefined;
  let retryAttempted = false;
  let markerAttempted = false;
  let stage = "topology";
  try {
    const herdrStateExtension = requireHerdrPiIntegration(options.agentDir);
    release = await lockLifecycleForWorkspace(lockId, options.signal);
    await verifyTarget(deadline);
    const cwd = canonicalCwd(options.cwd);
    const panes =
      (
        await runHerdr(pi, ctx, ["pane", "list", "--workspace", options.workspaceId], {
          signal: options.signal,
          timeout: startupCallTimeout(deadline),
        })
      ).panes ?? [];
    const matches = panes.filter((item: any) => item?.pane_id === options.paneId);
    const pane = matches[0];
    if (
      matches.length !== 1 ||
      !pane ||
      pane.workspace_id !== options.workspaceId ||
      pane.tab_id !== options.tabId ||
      !sameCwd(pane.cwd, cwd)
    )
      error("start", `pane ${options.paneId} topology changed before launch`);
    if (typeof pane.terminal_id !== "string" || !pane.terminal_id)
      error("start", `pane ${options.paneId} did not include terminal identity`);

    if (manager && pane.terminal_id !== manager.pane.terminalId)
      error("start", "prepared Manager terminal identity changed");

    attempt = {
      herdrAgent: alias(options.workspaceId, options.label, options.runId),
      workspaceId: options.workspaceId,
      tabId: options.tabId,
      paneId: options.paneId,
      terminalId: pane.terminal_id,
      cwd,
      createdTab: manager?.pane.createdTab ?? false,
      ...(manager ? { sessionReference: manager.session } : {}),
      launchMayHaveStarted: false,
    };

    const startupEnd = deadline - START_DIAGNOSTIC_TIMEOUT;
    const readinessEnd = (end: number) => Math.min(Date.now() + FRESH_PANE_BUSY_RETRY_TIMEOUT, end);
    const assertReadinessBudget = (until: number) => {
      options.signal?.throwIfAborted();
      if (Date.now() >= until) error("start", "prepared Coordinator shell readiness timed out");
    };
    // Native atomic readiness/admission would replace these observations,
    // which cannot claim a PTY.
    const waitForPreparedShell = async (target: HerdrManagerPaneSelection, until: number) => {
      const observationDeadline = until + START_DIAGNOSTIC_TIMEOUT;
      const shell = await awaitSettledShell({
        deadline: until,
        operation: "start",
        context: "prepared Coordinator shell readiness timed out",
        signal: options.signal,
        expected: attempt?.shellProcess,
        observe: async (remaining) => {
          await verifyManagerPane(pi, ctx, target, options.signal, observationDeadline);
          remaining();
          return paneProcess(pi, ctx, options.paneId, options.signal, observationDeadline, true);
        },
        checkpoint: () => verifyTarget(observationDeadline),
      });
      assertReadinessBudget(until);
      await verifyTarget(observationDeadline);
      assertReadinessBudget(until);
      return shell;
    };

    stage = "pane_readiness";
    if (manager) {
      const until = readinessEnd(startupEnd);
      attempt.shellProcess = await waitForPreparedShell(manager.pane, until);
      await manager.assertCurrentAuthority();
      assertReadinessBudget(until);
    }
    markerAttempted = true;
    await waitForShellMarker(pi, ctx, options.paneId, deadline, "start", options.signal);
    if (!manager)
      attempt.shellProcess = (await paneProcess(
        pi,
        ctx,
        options.paneId,
        options.signal,
        deadline,
        true,
      ))!;

    stage = "ownership_capture";
    const nativeEnd = startupEnd - HERDR_START_TIMEOUT_MIN;
    const firstAdmissionEnd = manager ? readinessEnd(nativeEnd) : undefined;
    if (firstAdmissionEnd !== undefined) options.signal?.throwIfAborted();
    const current = (
      await runHerdr(pi, ctx, ["pane", "get", options.paneId], {
        signal: options.signal,
        timeout: startupCallTimeout(
          firstAdmissionEnd === undefined ? deadline : firstAdmissionEnd + START_DIAGNOSTIC_TIMEOUT,
        ),
      })
    ).pane;
    if (!matchesAttemptPane(current, attempt))
      error("start", `pane ${options.paneId} identity changed before launch`);

    let retryDeadline = manager ? undefined : readinessEnd(startupEnd);
    let started: any;
    for (;;) {
      let until: number | undefined;
      if (manager && firstAdmissionEnd !== undefined) {
        stage = "pane_readiness";
        until =
          retryDeadline === undefined ? firstAdmissionEnd : Math.min(retryDeadline, nativeEnd);
        assertReadinessBudget(until);
        await verifyTarget(until + START_DIAGNOSTIC_TIMEOUT);
        attempt.shellProcess = await waitForPreparedShell(manager.pane, until);
        await manager.assertCurrentAuthority();
        assertReadinessBudget(until);
      }
      stage = "agent_start";
      const remainingBudget = () => {
        if (until !== undefined) assertReadinessBudget(until);
        const remaining = startupCallTimeout(deadline, childTimeout);
        if (remaining < HERDR_START_TIMEOUT_MIN)
          error("start", "startup deadline exhausted before agent start");
        return remaining;
      };
      let remaining = remainingBudget();
      if (options.extensionPath !== undefined) {
        requireCurrentLaunchArtifact(options.build, options.extensionPath, "start");
        remaining = remainingBudget();
      }
      if (until !== undefined && manager?.beforeNativeLaunch) {
        await manager.beforeNativeLaunch();
        remaining = remainingBudget();
        if (options.extensionPath !== undefined) {
          requireCurrentLaunchArtifact(options.build, options.extensionPath, "start");
          remaining = remainingBudget();
        }
      }
      options.signal?.throwIfAborted();
      retryDeadline ??= readinessEnd(startupEnd);
      attempt.launchMayHaveStarted = true;
      try {
        started = await runHerdr(
          pi,
          ctx,
          [
            "agent",
            "start",
            attempt.herdrAgent,
            "--kind",
            "pi",
            "--pane",
            options.paneId,
            "--timeout",
            String(Math.min(remaining, childTimeout)),
            "--",
            ...(options.extensionPath ? ["--extension", options.extensionPath] : []),
            "--extension",
            herdrStateExtension,
            ...(options.agentArgs ?? []),
          ],
          {
            signal: options.signal,
            timeout: Math.min(remaining, childTimeout) + START_DIAGNOSTIC_TIMEOUT,
          },
        );
        break;
      } catch (failure) {
        const busy =
          failure instanceof OperationError &&
          failure.detail.details?.herdrCode === "agent_pane_busy";
        if (busy) attempt.launchMayHaveStarted = false;
        const retryUntil = manager ? Math.min(retryDeadline, nativeEnd) : retryDeadline;
        if (busy && Date.now() < retryUntil) {
          retryAttempted = true;
          if (manager) options.signal?.throwIfAborted();
          const observed = (
            await runHerdr(pi, ctx, ["pane", "get", options.paneId], {
              signal: options.signal,
              timeout: startupCallTimeout(
                manager ? retryUntil + START_DIAGNOSTIC_TIMEOUT : deadline,
              ),
            })
          ).pane;
          if (!matchesAttemptPane(observed, attempt))
            error("start", `pane ${options.paneId} identity changed during startup retry`);
          const remainingRetry = retryUntil - Date.now();
          if (remainingRetry > 0)
            await sleep(Math.min(POLL_INTERVAL, remainingRetry), undefined, {
              signal: options.signal,
            });
          if (Date.now() >= retryUntil) throw failure;
          continue;
        }
        if (shouldCaptureStartupDiagnostic(failure))
          throw withStartupDiagnostic(
            failure,
            await captureStartupDiagnostic(pi, ctx, options.paneId, deadline, options.signal),
          );
        throw failure;
      }
    }

    stage = "agent_result";
    const agent = started.agent;
    const session = sessionIdentity(agent.agent_session);
    attempt.herdrAgent = agent.name ?? attempt.herdrAgent;
    if (!manager)
      attempt.sessionReference = session
        ? session.kind === "id"
          ? { id: session.value }
          : { path: session.value }
        : undefined;
    attempt.agent = agent;
    return attempt;
  } catch (cause) {
    // The prepared Coordinator identity is available even if topology
    // validation fails before an observed attempt can be constructed.
    if (!attempt && manager)
      attempt = {
        ...manager.pane,
        herdrAgent: alias(options.workspaceId, options.label, options.runId),
        sessionReference: manager.session,
        launchMayHaveStarted: false,
      };
    if (attempt) {
      const failure =
        markerAttempted && stage === "pane_readiness" && cause instanceof OperationError
          ? withStartupDiagnostic(
              cause,
              await captureStartupDiagnostic(pi, ctx, options.paneId, deadline, options.signal),
            )
          : cause;
      throw new HerdrStartFailure(failure, stage, attempt, retryAttempted);
    }
    throw cause;
  } finally {
    release?.();
  }
}

function validateEnvironment(assignments: readonly string[]): readonly string[] {
  const validated = [...assignments];
  for (const assignment of validated) {
    const separator = assignment.indexOf("=");
    const key = separator < 0 ? assignment : assignment.slice(0, separator);
    const value = separator < 0 ? "" : assignment.slice(separator + 1);
    if (separator <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      error("start", "invalid environment key");
    if (/[\0\r\n]/.test(value)) error("start", `invalid environment value for ${key}`);
  }
  return Object.freeze(validated);
}

export async function paneProcess(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  paneId: string,
  signal?: AbortSignal,
  deadline?: number,
  required = false,
  timeoutMs = Infinity,
): Promise<PaneProcess | undefined> {
  const timeout =
    deadline === undefined ? timeoutMs : Math.min(startupCallTimeout(deadline), timeoutMs);
  const result = await runHerdr(pi, ctx, ["pane", "process-info", "--pane", paneId], {
    signal,
    ...(Number.isFinite(timeout) ? { timeout } : {}),
  });
  const value = result?.process_info;
  const observed = normalizePaneProcess(value, paneId, required);
  if (required && !observed) error("start", `pane ${paneId} process ownership is unavailable`);
  return observed;
}

function boundedProcessString(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const bytes = Buffer.from(value);
  return bytes.length <= maxBytes
    ? value
    : bytes
        .subarray(0, maxBytes)
        .toString()
        .replace(/\uFFFD$/, "");
}

function normalizePaneProcess(
  value: unknown,
  paneId: string,
  required: boolean,
): PaneProcess | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    !Number.isInteger(candidate.shell_pid) ||
    (candidate.shell_pid as number) <= 0 ||
    (candidate.foreground_process_group_id !== undefined &&
      (!Number.isInteger(candidate.foreground_process_group_id) ||
        (candidate.foreground_process_group_id as number) <= 0))
  )
    return undefined;

  const hasExactPane = candidate.pane_id === paneId;
  if (required && !hasExactPane) return undefined;
  const foreground = Array.isArray(candidate.foreground_processes)
    ? candidate.foreground_processes
        .slice(0, MAX_FOREGROUND_PROCESSES)
        .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
        .map((item) => {
          const process = {
            ...(Number.isInteger(item.pid) && (item.pid as number) > 0
              ? { pid: item.pid as number }
              : {}),
            ...(boundedProcessString(item.argv0, MAX_PROCESS_ARGV0_BYTES)
              ? {
                  argv0: boundedProcessString(item.argv0, MAX_PROCESS_ARGV0_BYTES),
                }
              : {}),
            ...(boundedProcessString(item.cmdline, MAX_PROCESS_CMDLINE_BYTES)
              ? {
                  cmdline: boundedProcessString(item.cmdline, MAX_PROCESS_CMDLINE_BYTES),
                }
              : {}),
            ...(boundedProcessString(item.state, 64)
              ? { state: boundedProcessString(item.state, 64) }
              : {}),
          };
          return Object.freeze(process);
        })
    : undefined;
  const foregroundComplete =
    Array.isArray(candidate.foreground_processes) &&
    candidate.foreground_processes.length <= MAX_FOREGROUND_PROCESSES &&
    candidate.foreground_processes.every(
      (item) =>
        !!item &&
        typeof item === "object" &&
        Number.isInteger((item as Record<string, unknown>).pid) &&
        ((item as Record<string, unknown>).pid as number) > 0,
    );
  const normalized = {
    ...(hasExactPane ? { pane_id: paneId } : {}),
    shell_pid: candidate.shell_pid as number,
    ...(candidate.foreground_process_group_id !== undefined
      ? {
          foreground_process_group_id: candidate.foreground_process_group_id as number,
        }
      : {}),
    ...(foreground !== undefined ? { foreground_processes: Object.freeze(foreground) } : {}),
  } as PaneProcessWithCompleteness;
  Object.defineProperty(normalized, foregroundProcessesComplete, {
    value: foregroundComplete,
  });
  return Object.freeze(normalized);
}

function settlementRemaining(deadline: number, operation: "close" | "rollback"): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) error(operation, "Process settlement deadline exhausted");
  return remaining;
}

async function waitForShellMarker(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  paneId: string,
  deadline: number,
  operation: "start" | "close" | "rollback",
  signal?: AbortSignal,
): Promise<void> {
  const timeout = (): number => {
    if (operation === "start") return startupCallTimeout(deadline);
    return settlementRemaining(deadline, operation);
  };
  signal?.throwIfAborted();
  const marker = `__PI_HERDSMAN_READY_${randomUUID()}__`;
  await runHerdr(pi, ctx, ["pane", "run", paneId, `echo ${marker}`], {
    signal,
    timeout: timeout(),
    noResult: true,
  });
  signal?.throwIfAborted();
  const waitTimeout = timeout();
  await runHerdr(
    pi,
    ctx,
    ["pane", "wait-output", paneId, "--regex", `^${marker}$`, "--timeout", String(waitTimeout)],
    {
      signal,
      timeout: waitTimeout,
      noResult: true,
    },
  );
}

function unsettledForegroundReason(observed: PaneProcess): string | undefined {
  const foreground = observed.foreground_processes;
  if (
    (observed as PaneProcessWithCompleteness)[foregroundProcessesComplete] !== true ||
    !foreground?.length
  )
    return "foreground evidence is unavailable or incomplete";
  const shell = capturedShellProcess(observed);
  const group = observed.foreground_process_group_id;
  if (
    new Set(foreground.map((process) => process.pid)).size !== foreground.length ||
    (group === undefined
      ? !shell || foreground.length !== 1
      : (group === observed.shell_pid) !== !!shell)
  )
    return "foreground evidence is inconsistent";
}

async function awaitSettledShell(options: {
  deadline: number;
  operation: "start" | "close" | "rollback";
  context: string;
  signal?: AbortSignal;
  expected?: PaneProcess;
  occupier?: PaneProcess;
  observe: (remaining: () => number) => Promise<PaneProcess | undefined>;
  checkpoint?: () => Promise<void>;
}): Promise<PaneProcess> {
  const { deadline, operation, context, signal, occupier, observe, checkpoint } = options;
  let expected = options.expected;
  let confirmed = false;
  let reason = "no confirmed observation";
  const remaining = () => {
    signal?.throwIfAborted();
    const time = deadline - Date.now();
    if (time <= 0) error(operation, `${context}: ${reason}`);
    return time;
  };
  for (;;) {
    remaining();
    const observed = await observe(remaining);
    remaining();
    const shell = observed && capturedShellProcess(observed);
    const argv0 = expected && capturedShellProcess(expected)?.argv0;
    if (
      observed &&
      expected &&
      (expected.shell_pid !== observed.shell_pid ||
        (expected.pane_id !== undefined && expected.pane_id !== observed.pane_id) ||
        (argv0 !== undefined &&
          observed.foreground_processes?.some(
            (process) =>
              process.pid === observed.shell_pid &&
              process.argv0 !== undefined &&
              process.argv0 !== argv0,
          )))
    )
      error(operation, "shell identity changed during settlement");
    if (observed && !expected)
      expected = { pane_id: observed.pane_id, shell_pid: observed.shell_pid };

    let positive = false;
    if (!observed) reason = "original agent is still registered";
    else {
      const unsettled = unsettledForegroundReason(observed);
      if (unsettled) reason = unsettled;
      else {
        if (argv0 === undefined && shell?.argv0 !== undefined) expected = observed;
        if (argv0 !== undefined && shell && shell.argv0 === undefined)
          reason = "shell executable identity is unavailable";
        else if (settledShell(expected!, observed, occupier)) {
          if (confirmed) return observed;
          positive = true;
          reason = "awaiting second positive observation";
          if (checkpoint) await checkpoint();
        } else reason = "foreground is occupied or occupier exclusion is unproven";
      }
    }
    confirmed = positive;
    await sleep(Math.min(POLL_INTERVAL, remaining()), undefined, { signal });
  }
}

// A fresh registry and exact terminal proof for the already-authorized agent.
// A missing session projection does not authorize anything new, and stale
// metadata for the exact original session does not itself imply occupancy.
async function preservedPaneRegistration(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  expected: RunningAgentProof,
  operation: "close" | "rollback",
  remaining: () => number,
  signal?: AbortSignal,
): Promise<boolean> {
  const listed = await runHerdr(pi, ctx, ["agent", "list"], { signal, timeout: remaining() });
  if (
    !Array.isArray(listed?.agents) ||
    listed.agents.some(
      (agent: any) =>
        typeof agent?.pane_id !== "string" ||
        !agent.pane_id ||
        (agent.name != null && typeof agent.name !== "string"),
    )
  )
    error(operation, "agent list ownership proof is unavailable");
  const matches = listed.agents.filter(
    (agent: any) =>
      agent.pane_id === expected.paneId ||
      (expected.name !== undefined && agent.name === expected.name),
  );
  const current = matches[0];
  const sessionConflicts = (session: unknown) =>
    session != null && !matchesExpectedSession(session, expected.session);
  if (
    matches.length > 1 ||
    (current &&
      ((current.name || undefined) !== expected.name ||
        current.pane_id !== expected.paneId ||
        current.workspace_id !== expected.workspaceId ||
        current.tab_id !== expected.tabId ||
        !sameCwd(current.cwd, expected.cwd) ||
        (current.terminal_id != null && current.terminal_id !== expected.terminalId) ||
        sessionConflicts(current.agent_session)))
  )
    error(operation, `pane ${expected.paneId} agent ownership changed`);
  const pane = (
    await runHerdr(pi, ctx, ["pane", "get", expected.paneId], { signal, timeout: remaining() })
  ).pane;
  if (!matchesAttemptPane(pane, expected) || sessionConflicts(pane.agent_session))
    error(operation, `pane ${expected.paneId} ownership changed`);
  return current !== undefined;
}

async function observePreservedShell(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  paneId: string,
  operation: "close" | "rollback",
  remaining: () => number,
  signal?: AbortSignal,
): Promise<PaneProcess> {
  const result = await runHerdr(pi, ctx, ["pane", "process-info", "--pane", paneId], {
    signal,
    timeout: remaining(),
  });
  const observed = normalizePaneProcess(result?.process_info, paneId, true);
  if (!observed) error(operation, `pane ${paneId} process ownership is unproven`);
  return observed;
}

async function settlePreservedPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  expected: RunningAgentProof,
  processIdentity: PaneProcess,
  operation: "close" | "rollback",
  signal?: AbortSignal,
  occupier?: PaneProcess,
  revalidate?: (phase?: "settled") => Promise<void>,
): Promise<PaneProcess> {
  const deadline = Date.now() + SETTLE_TIMEOUT;
  const observeRegistration = (remaining: () => number) =>
    preservedPaneRegistration(pi, ctx, expected, operation, remaining, signal);
  const rejectRegistration = () =>
    error(operation, `pane ${expected.paneId} agent registration reappeared`);
  const options = {
    deadline,
    operation,
    signal,
    occupier,
    context: `pane ${expected.paneId} did not settle back to its original shell`,
    observe: async (remaining: () => number) => {
      if (await observeRegistration(remaining)) return undefined;
      return observePreservedShell(pi, ctx, expected.paneId, operation, remaining, signal);
    },
  };
  const shell = await awaitSettledShell({ ...options, expected: processIdentity });
  if (capturedShellProcess(processIdentity)) return shell;
  signal?.throwIfAborted();
  if (await observeRegistration(() => settlementRemaining(deadline, operation)))
    rejectRegistration();
  signal?.throwIfAborted();
  settlementRemaining(deadline, operation);
  if (revalidate) await revalidate("settled");
  await waitForShellMarker(pi, ctx, expected.paneId, deadline, operation, signal);
  return awaitSettledShell({
    ...options,
    context: `pane ${expected.paneId} did not become an available shell`,
    expected: shell,
    observe: async (remaining) => (await options.observe(remaining)) ?? rejectRegistration(),
  });
}

type RunningAgentExpectation = {
  name?: string;
  paneId?: string;
  terminalId?: string;
  tabId?: string;
  workspaceId?: string;
  cwd?: string;
  session?: ExpectedSession;
};
type RunningAgentProof = {
  paneId: string;
  terminalId: string;
  name?: string;
  tabId: string;
  workspaceId: string;
  cwd: string;
  session?: ExpectedSession;
  process: PaneProcess;
};

export function sessionIdentity(
  value: unknown,
): { kind: "id" | "path"; value: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const session = value as {
    source?: unknown;
    agent?: unknown;
    kind?: unknown;
    value?: unknown;
  };
  const kind = session.kind;
  const sessionValue = session.value;
  if (session.source !== "herdr:pi" || session.agent !== "pi") return undefined;
  return (kind === "id" || kind === "path") &&
    typeof sessionValue === "string" &&
    sessionValue.length > 0
    ? { kind, value: sessionValue }
    : undefined;
}
export function herdrSessionId(agent: any): string | undefined {
  const session = sessionIdentity(agent?.agent_session);
  if (!session) return undefined;
  if (session.kind === "id") return session.value;
  try {
    return readPiSessionHeaderId(session.value);
  } catch {
    return undefined;
  }
}
export function supervisedSessionFile(
  agent: any,
  sessionId: string,
  findSessionById: (cwd: string, sessionId: string) => string | undefined,
): string | undefined {
  const session = sessionIdentity(agent?.agent_session);
  if (!session) return undefined;
  try {
    if (session.kind === "path") return realpathSync(session.value);
    if (typeof agent?.cwd !== "string" || !agent.cwd) return undefined;
    const path = findSessionById(agent.cwd, sessionId);
    return path ? realpathSync(path) : undefined;
  } catch {
    return undefined;
  }
}
export function sameObservedSessionPath(left: string, right: string): boolean {
  if (left === right) return true;
  let canonicalRight: string;
  try {
    canonicalRight = realpathSync(right);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`could not canonicalize exact Pi session path ${right}: ${String(error)}`);
  }
  try {
    return realpathSync(left) === canonicalRight;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`could not canonicalize exact Pi session path ${left}: ${String(error)}`);
  }
}
// Missing/empty prospective files are unresolved; invalid content and I/O errors
// throw so ownership matching cannot mistake them for prospective files.
// Match Pi's 4 KiB chunks and 1 MiB scan budget, stopping at the first newline.
// An unterminated header at the limit is accepted only after a one-byte EOF probe.
const PI_SESSION_HEADER_BYTE_LIMIT = 1024 * 1024;
const PI_SESSION_HEADER_READ_CHUNK_SIZE = 4 * 1024;
export function readPiSessionHeaderId(path: string): string | undefined {
  return readPiSessionHeaderIdentity(path)?.id;
}

export function readPiSessionHeaderIdentity(
  path: string,
): { id: string; cwd?: string } | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let content: string;
  try {
    const buffer = Buffer.allocUnsafe(PI_SESSION_HEADER_READ_CHUNK_SIZE);
    const decoder = new StringDecoder("utf8");
    content = "";
    let length = 0;
    let newline = -1;
    while (length < PI_SESSION_HEADER_BYTE_LIMIT) {
      const bytes = readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, PI_SESSION_HEADER_BYTE_LIMIT - length),
        length,
      );
      if (bytes === 0) break;
      newline = buffer.subarray(0, bytes).indexOf(0x0a);
      content += decoder.write(buffer.subarray(0, newline === -1 ? bytes : newline));
      if (newline !== -1) break;
      length += bytes;
    }
    if (
      newline === -1 &&
      length === PI_SESSION_HEADER_BYTE_LIMIT &&
      readSync(fd, buffer, 0, 1, length) !== 0
    )
      throw new Error("Pi session header exceeds 1 MiB read limit");
    if (newline === -1 && length === 0) return undefined;
    content += decoder.end();
  } finally {
    closeSync(fd);
  }
  const header = JSON.parse(content);
  if (header?.type !== "session" || typeof header.id !== "string" || header.id.length === 0)
    throw new Error("Invalid Pi session header");
  return {
    id: header.id,
    ...(typeof header.cwd === "string" ? { cwd: header.cwd } : {}),
  };
}
export function readAssignmentSessionCheckout(assignment: {
  id: string;
  piSessionFile?: string;
}):
  | { status: "unrecorded" }
  | { status: "unavailable" }
  | { status: "conflict" }
  | { status: "verified"; cwd: string } {
  const file = assignment.piSessionFile;
  if (file === undefined) return { status: "unrecorded" };
  if (!isAbsolute(file)) return { status: "unavailable" };
  try {
    if (!statSync(file).isFile()) return { status: "unavailable" };
    const header = readPiSessionHeaderIdentity(file);
    if (!header) return { status: "unavailable" };
    if (header.id !== assignment.id) return { status: "conflict" };
    if (!header.cwd || !isAbsolute(header.cwd) || header.cwd.includes("\0"))
      return { status: "unavailable" };
    return { status: "verified", cwd: resolve(header.cwd) };
  } catch {
    return { status: "unavailable" };
  }
}

export function matchesExpectedSession(
  observed: unknown,
  expected: ExpectedSession | undefined,
): boolean {
  if (!expected) return false;
  const session = sessionIdentity(observed);
  if (!session) return false;
  if (session.kind === "id")
    return (
      typeof expected.id === "string" && expected.id.length > 0 && session.value === expected.id
    );
  const expectedPath = expected.path;
  const hasExpectedPath = typeof expectedPath === "string" && expectedPath.length > 0;
  if (hasExpectedPath) {
    if (!sameObservedSessionPath(session.value, expectedPath)) return false;
    if (typeof expected.id !== "string" || expected.id.length === 0) return true;
  }
  if (typeof expected.id !== "string" || expected.id.length === 0) return false;
  let path: string;
  try {
    path = realpathSync(session.value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return hasExpectedPath;
    if (hasExpectedPath)
      throw new Error(
        `could not canonicalize exact Pi session path ${session.value}: ${String(error)}`,
      );
    return false;
  }
  try {
    const id = readPiSessionHeaderId(path);
    return id === undefined ? hasExpectedPath : id === expected.id;
  } catch {
    return false;
  }
}

async function proveExactRunningAgent(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  herdrAgent: string,
  expected: RunningAgentExpectation,
  processOwner: PaneProcess | undefined,
  operation: "close" | "rollback",
  allowPostCompletionTransition = false,
  signal?: AbortSignal,
): Promise<RunningAgentProof> {
  const agent = (await runHerdr(pi, ctx, ["agent", "get", herdrAgent], { signal })).agent;
  const paneId = typeof agent?.pane_id === "string" ? agent.pane_id : undefined;
  const workspaceId = typeof agent?.workspace_id === "string" ? agent.workspace_id : undefined;
  const cwd = typeof agent?.cwd === "string" ? agent.cwd : undefined;
  const agentSession = sessionIdentity(agent?.agent_session);
  if (
    !agent ||
    (agent.name != null && typeof agent.name !== "string") ||
    ("name" in expected && (agent.name || undefined) !== expected.name) ||
    (agent.name !== herdrAgent && !(herdrAgent === expected.paneId && paneId === herdrAgent)) ||
    !paneId ||
    !workspaceId ||
    !cwd ||
    (expected.paneId !== undefined && paneId !== expected.paneId) ||
    (expected.workspaceId !== undefined && workspaceId !== expected.workspaceId) ||
    (expected.cwd !== undefined && !sameCwd(cwd, expected.cwd)) ||
    (expected.tabId !== undefined && agent.tab_id !== expected.tabId) ||
    typeof agent.tab_id !== "string" ||
    (expected.session !== undefined &&
      !matchesExpectedSession(agent?.agent_session, expected.session)) ||
    (processOwner !== undefined && expected.session === undefined) ||
    (agent.agent_session !== undefined &&
      agent.agent_session !== null &&
      agentSession === undefined)
  )
    error(operation, `agent ${herdrAgent} ownership is unproven`);

  const pane = (await runHerdr(pi, ctx, ["pane", "get", paneId], { signal })).pane;
  const paneSession = sessionIdentity(pane?.agent_session);
  if (
    !pane ||
    pane.pane_id !== paneId ||
    pane.workspace_id !== workspaceId ||
    pane.tab_id !== agent.tab_id ||
    typeof pane.terminal_id !== "string" ||
    !pane.terminal_id ||
    (expected.terminalId !== undefined && pane.terminal_id !== expected.terminalId) ||
    (agent.terminal_id != null && agent.terminal_id !== pane.terminal_id) ||
    (expected.tabId !== undefined && pane.tab_id !== expected.tabId) ||
    !sameCwd(pane.cwd, cwd) ||
    (pane.agent_session !== undefined &&
      pane.agent_session !== null &&
      paneSession === undefined) ||
    (expected.session !== undefined
      ? !matchesExpectedSession(pane?.agent_session, expected.session)
      : paneSession?.kind !== agentSession?.kind || paneSession?.value !== agentSession?.value)
  )
    error(operation, `pane ${paneId} ownership is unproven`);

  const listedTabs = await runHerdr(pi, ctx, ["tab", "list", "--workspace", workspaceId], {
    signal,
  });
  if (!Array.isArray(listedTabs?.tabs)) error(operation, "tab list ownership proof is unavailable");
  const tabs = listedTabs.tabs;
  const tab = tabs.find((item: any) => item.tab_id === agent.tab_id);
  if (!tab || (tab.workspace_id !== undefined && tab.workspace_id !== workspaceId))
    error(operation, `tab ${agent.tab_id} ownership is unproven`);

  const observed = await paneProcess(pi, ctx, paneId, signal);
  if (!observed || observed.pane_id !== paneId)
    error(operation, `pane ${paneId} process ownership is unproven`);
  const runningOwnerMatches =
    processOwner !== undefined && sameRunningProcessOwner(processOwner, observed);
  const capturedPids = (processOwner?.foreground_processes ?? [])
    .map((process) => process.pid)
    .filter((pid): pid is number => pid !== undefined && pid !== processOwner?.shell_pid);
  const capturedPidStillObserved =
    observed.foreground_processes?.some(
      (process) => process.pid !== undefined && capturedPids.includes(process.pid),
    ) ?? false;
  const capturedPidContinuity =
    processOwner !== undefined &&
    (processOwner as PaneProcessWithCompleteness)[foregroundProcessesComplete] === true &&
    (observed as PaneProcessWithCompleteness)[foregroundProcessesComplete] === true &&
    capturedPids.length > 0 &&
    capturedPidStillObserved;
  const alreadyAtShell =
    processOwner !== undefined &&
    (processOwner as PaneProcessWithCompleteness)[foregroundProcessesComplete] === true &&
    capturedPids.length === 0 &&
    settledShell(processOwner, processOwner);
  const recoveryProven =
    processOwner !== undefined &&
    (capturedPids.length > 0
      ? terminalOccupierGone(processOwner, observed)
      : alreadyAtShell && settledShell(processOwner, observed));
  const proof: RunningAgentProof = {
    paneId,
    terminalId: pane.terminal_id,
    name: agent.name || undefined,
    tabId: agent.tab_id,
    workspaceId,
    cwd,
    session: expected.session,
    process: observed,
  };
  const postCompletionShellTransition =
    allowPostCompletionTransition && runningOwnerMatches && !capturedPidContinuity;
  if (processOwner !== undefined && (!runningOwnerMatches || postCompletionShellTransition)) {
    if (
      !allowPostCompletionTransition ||
      !sameShellProcessOwner(processOwner, observed) ||
      !recoveryProven
    )
      error(operation, `pane ${paneId} process ownership is unproven`);
    const deadline = Date.now() + SETTLE_TIMEOUT;
    const remaining = () => {
      signal?.throwIfAborted();
      return settlementRemaining(deadline, operation);
    };
    let registrationDisappeared = false;
    const verifyRegistration = async (within: () => number) => {
      const present = await preservedPaneRegistration(pi, ctx, proof, operation, within, signal);
      if (present && registrationDisappeared && proof.name !== undefined)
        error(operation, `pane ${paneId} agent registration reappeared`);
      if (!present) registrationDisappeared = true;
    };
    await verifyRegistration(remaining);
    await waitForShellMarker(pi, ctx, paneId, deadline, operation, signal);
    proof.process = await awaitSettledShell({
      deadline,
      operation,
      context: `pane ${paneId} did not become an available shell`,
      signal,
      expected:
        capturedShellProcess(processOwner)?.argv0 === undefined &&
        capturedShellProcess(observed)?.argv0 !== undefined &&
        !unsettledForegroundReason(observed)
          ? observed
          : processOwner,
      occupier: capturedPids.length > 0 ? processOwner : undefined,
      observe: async (remaining) => {
        await verifyRegistration(remaining);
        return observePreservedShell(pi, ctx, paneId, operation, remaining, signal);
      },
    });
    await verifyRegistration(remaining);
    remaining();
  }
  return proof;
}

export type RetainedPaneTarget = Readonly<{
  workspaceId: string;
  paneId: string;
  terminalId: string;
  launchShellPid: number;
  cwd: string;
  alias: string;
  session: ExpectedSession;
}>;

type RetainedPaneObservation = {
  pane: {
    pane_id: string;
    workspace_id: string;
    terminal_id: string;
    cwd: string;
    agent_session: unknown;
  };
  process: PaneProcess;
};

function sameRetainedPaneObservation(
  left: RetainedPaneObservation,
  right: RetainedPaneObservation,
): boolean {
  return (
    JSON.stringify(left.pane) === JSON.stringify(right.pane) &&
    JSON.stringify(left.process) === JSON.stringify(right.process)
  );
}

async function retainedPaneObservation(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: RetainedPaneTarget,
  signal?: AbortSignal,
): Promise<RetainedPaneObservation | undefined> {
  if (
    !target.workspaceId ||
    !target.paneId ||
    !target.terminalId ||
    !Number.isInteger(target.launchShellPid) ||
    target.launchShellPid <= 0 ||
    !target.cwd ||
    !target.alias ||
    (!target.session.id && !target.session.path)
  )
    return undefined;

  const snapshot = await herdrSessionSnapshot(pi, ctx, signal);
  if (
    !snapshot.workspaces.some((item) => item?.workspace_id === target.workspaceId) ||
    snapshot.workspaces.filter((item) => item?.workspace_id === target.workspaceId).length !== 1
  )
    return undefined;

  const panes = snapshot.panes.filter((pane) => pane.pane_id === target.paneId);
  const pane = panes[0];
  if (
    panes.length !== 1 ||
    !pane ||
    pane.workspace_id !== target.workspaceId ||
    pane.terminal_id !== target.terminalId ||
    !sameCwd(pane.cwd, target.cwd) ||
    (pane.agent_session != null && !matchesExpectedSession(pane.agent_session, target.session))
  )
    return undefined;

  const sessionPanes = snapshot.panes.filter(
    (item) =>
      item.pane_id !== target.paneId && matchesExpectedSession(item.agent_session, target.session),
  );
  const sessionAgents = snapshot.agents.filter((agent) =>
    matchesExpectedSession(agent.agent_session, target.session),
  );
  if (
    sessionPanes.length > 0 ||
    snapshot.agents.some(
      (agent) => agent.name === target.alias || agent.pane_id === target.paneId,
    ) ||
    sessionAgents.length > 0
  )
    return undefined;

  const process = await paneProcess(pi, ctx, target.paneId, signal, undefined, true);
  if (
    !process ||
    process.pane_id !== target.paneId ||
    process.shell_pid !== target.launchShellPid ||
    !settledShell({ pane_id: target.paneId, shell_pid: target.launchShellPid }, process)
  )
    return undefined;

  return {
    pane: {
      pane_id: pane.pane_id,
      workspace_id: pane.workspace_id,
      terminal_id: pane.terminal_id,
      cwd: pane.cwd,
      agent_session: pane.agent_session ?? null,
    },
    process,
  };
}

async function proveRetainedHerdrPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: RetainedPaneTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const first = await retainedPaneObservation(pi, ctx, target, signal);
    if (!first) return false;
    const second = await retainedPaneObservation(pi, ctx, target, signal);
    return !!second && sameRetainedPaneObservation(first, second);
  } catch {
    return false;
  }
}

/** Read-only proof that the exact original pane remains as a settled shell. */
export async function verifyRetainedHerdrPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: RetainedPaneTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  return proveRetainedHerdrPane(pi, ctx, target, signal);
}

export async function closeRetainedHerdrPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: RetainedPaneTarget,
  signal?: AbortSignal,
): Promise<void> {
  const release = await lockLifecycle(ctx, signal);
  try {
    if (!(await proveRetainedHerdrPane(pi, ctx, target, signal)))
      error("close", `retained pane ${target.paneId} ownership is unproven`);
    await runHerdr(pi, ctx, ["pane", "close", target.paneId], {
      signal,
      noResult: true,
    });
    await verifyHerdrPaneClosed(
      pi,
      ctx,
      target.alias,
      target.workspaceId,
      target.paneId,
      "close",
      signal,
    );
  } finally {
    release();
  }
}

async function verifyHerdrPaneClosed(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  herdrAgent: string,
  workspaceId: string,
  paneId: string,
  operation: "close" | "rollback",
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT;
  while (Date.now() < deadline) {
    const [agents, panes] = await Promise.all([
      runHerdr(pi, ctx, ["agent", "list"], {
        signal,
        timeout: settlementRemaining(deadline, operation),
      }),
      runHerdr(pi, ctx, ["pane", "list", "--workspace", workspaceId], {
        signal,
        timeout: settlementRemaining(deadline, operation),
      }),
    ]);
    if (!Array.isArray(agents?.agents))
      error(operation, "agent list disappearance proof is unavailable");
    if (!Array.isArray(panes?.panes))
      error(operation, "pane list disappearance proof is unavailable");
    const agentGone = !agents.agents.some((item: any) => item.name === herdrAgent);
    const paneGone = !panes.panes.some((item: any) => item.pane_id === paneId);
    if (agentGone && paneGone) return;
    await sleep(Math.min(POLL_INTERVAL, settlementRemaining(deadline, operation)), undefined, {
      signal,
    });
  }
  error(operation, `agent ${herdrAgent} and pane ${paneId} did not disappear after close`);
}

export async function closeHerdrPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  herdrAgent: string,
  expected?: {
    paneId?: string;
    tabId?: string;
    workspaceId?: string;
    cwd?: string;
    session?: ExpectedSession;
    allowPostCompletionTransition?: boolean;
  },
  signal?: AbortSignal,
): Promise<void> {
  const allowPostCompletionTransition = expected?.allowPostCompletionTransition === true;
  const release = await lockLifecycle(ctx, signal);
  try {
    let initial: RunningAgentProof;
    try {
      initial = await proveExactRunningAgent(
        pi,
        ctx,
        herdrAgent,
        expected ?? {},
        undefined,
        "close",
        false,
        signal,
      );
    } catch (error) {
      // A restored server registry can outlive its pane; exact pane_not_found proves there is nothing to close.
      if (
        error instanceof OperationError &&
        error.detail.operation === "herdr pane process-info" &&
        error.detail.details?.herdrCode === "pane_not_found"
      )
        return;
      throw error;
    }
    const proved = await proveExactRunningAgent(
      pi,
      ctx,
      herdrAgent,
      initial,
      initial.process,
      "close",
      allowPostCompletionTransition,
      signal,
    );
    signal?.throwIfAborted();
    await runHerdr(pi, ctx, ["pane", "close", proved.paneId], {
      signal,
      noResult: true,
    });
    await verifyHerdrPaneClosed(
      pi,
      ctx,
      herdrAgent,
      proved.workspaceId,
      proved.paneId,
      "close",
      signal,
    );
  } finally {
    release();
  }
}

export async function stopHerdrAgentPreservingPane(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  herdrAgent: string,
  expected?: {
    paneId?: string;
    tabId?: string;
    workspaceId?: string;
    cwd?: string;
    session?: ExpectedSession;
  },
  signal?: AbortSignal,
  revalidate?: (phase?: "settled") => Promise<void>,
): Promise<void> {
  const release = await lockLifecycleForWorkspace(expected?.workspaceId ?? workspace(ctx), signal);
  try {
    const initial = await proveExactRunningAgent(
      pi,
      ctx,
      herdrAgent,
      expected ?? {},
      undefined,
      "rollback",
      false,
      signal,
    );
    const proved = await proveExactRunningAgent(
      pi,
      ctx,
      herdrAgent,
      initial,
      initial.process,
      "rollback",
      false,
      signal,
    );
    const alreadyAtShell = settledShell(proved.process, proved.process);
    if (!alreadyAtShell && sameShellProcessOwner(proved.process, proved.process))
      error("rollback", `pane ${proved.paneId} foreground shell has unproven occupants`);
    // Recheck supervisory generation after child cleanup and the Herdr proofs,
    // while still holding the workspace lock and before sending any keys.
    if (revalidate) await revalidate();
    signal?.throwIfAborted();
    if (!alreadyAtShell)
      await runHerdr(pi, ctx, ["agent", "send-keys", proved.paneId, "ctrl+c", "ctrl+d"], {
        signal,
        noResult: true,
      });
    await settlePreservedPane(
      pi,
      ctx,
      proved,
      proved.process,
      "rollback",
      signal,
      alreadyAtShell ? undefined : proved.process,
      revalidate,
    );
  } finally {
    release();
  }
}

export async function rollbackHerdrStart(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  started: StartedHerdrAgent,
  signal?: AbortSignal,
): Promise<void> {
  const release = await lockLifecycle(ctx, signal);
  try {
    let expectedShell = started.shellProcess;
    if (started.launchMayHaveStarted && !expectedShell)
      error("rollback", `pane ${started.paneId} process ownership is unproven`);
    const listedAgents = await runHerdr(pi, ctx, ["agent", "list"], {
      signal,
    });
    if (!Array.isArray(listedAgents?.agents))
      error("rollback", "agent list ownership proof is unavailable");
    const agents = listedAgents.agents;
    const managed = agents.find((item: any) => item.name === started.herdrAgent);
    let runningOccupier: PaneProcess | undefined;
    const replacement = agents.find(
      (item: any) => item.pane_id === started.paneId && item.name !== started.herdrAgent,
    );
    if (replacement) error("rollback", `pane ${started.paneId} has a replacement agent`);
    if (!started.launchMayHaveStarted && managed)
      error("rollback", `pane ${started.paneId} agent ownership changed`);
    if (started.launchMayHaveStarted && managed && expectedShell) {
      const observedSession = sessionIdentity(managed.agent_session);
      const sessionReference =
        started.sessionReference ??
        (observedSession?.kind === "id"
          ? { id: observedSession.value }
          : observedSession?.kind === "path"
            ? { path: observedSession.value }
            : undefined);
      const initial = await proveExactRunningAgent(
        pi,
        ctx,
        started.herdrAgent,
        {
          paneId: started.paneId,
          tabId: started.tabId,
          workspaceId: started.workspaceId,
          cwd: started.cwd,
          terminalId: started.terminalId,
          session: sessionReference,
        },
        undefined,
        "rollback",
        false,
        signal,
      );
      const proved = await proveExactRunningAgent(
        pi,
        ctx,
        started.herdrAgent,
        initial,
        initial.process,
        "rollback",
        false,
        signal,
      );
      runningOccupier = proved.process;
      const alreadyAtShell =
        expectedShell !== undefined && settledShell(expectedShell, proved.process);
      if (alreadyAtShell) runningOccupier = undefined;
      else if (expectedShell !== undefined && sameShellProcessOwner(expectedShell, proved.process))
        error("rollback", `pane ${proved.paneId} foreground shell has unproven occupants`);
      else {
        signal?.throwIfAborted();
        await runHerdr(pi, ctx, ["agent", "send-keys", proved.paneId, "ctrl+c", "ctrl+d"], {
          signal,
          noResult: true,
        });
      }
      expectedShell = await settlePreservedPane(
        pi,
        ctx,
        proved,
        expectedShell,
        "rollback",
        signal,
        runningOccupier,
      );
    }
    const listedTabs = await runHerdr(
      pi,
      ctx,
      ["tab", "list", "--workspace", started.workspaceId],
      { signal },
    );
    if (!Array.isArray(listedTabs?.tabs))
      error("rollback", "tab list ownership proof is unavailable");
    const tabs = listedTabs.tabs;
    const tab = tabs.find((item: any) => item.tab_id === started.tabId);
    if (!tab || (tab.workspace_id !== undefined && tab.workspace_id !== started.workspaceId)) {
      error("rollback", `tab ${started.tabId} ownership is unproven`);
    }
    if (started.createdTab) {
      const result = await runHerdr(pi, ctx, ["pane", "list", "--workspace", started.workspaceId], {
        signal,
      });
      if (!Array.isArray(result?.panes))
        error("rollback", "pane list ownership proof is unavailable");
      const listedPanes = result.panes;
      const tabPanes = listedPanes.filter((pane: any) => pane.tab_id === started.tabId);
      if (tabPanes.length !== 1 || tabPanes[0]?.pane_id !== started.paneId)
        error("rollback", `tab ${started.tabId} pane ownership is unproven`);
    }
    const pane = (await runHerdr(pi, ctx, ["pane", "get", started.paneId], { signal })).pane;
    if (!matchesAttemptTerminal(pane, started))
      error("rollback", `pane ${started.paneId} ownership is unproven`);
    if (started.launchMayHaveStarted || !sameCwd(pane.cwd, started.cwd)) {
      const observed = await paneProcess(pi, ctx, started.paneId, signal);
      if (!expectedShell || !observed || !sameShellProcessOwner(expectedShell, observed))
        error("rollback", `pane ${started.paneId} process ownership is unproven`);
    }
    const currentAgents = await runHerdr(pi, ctx, ["agent", "list"], {
      signal,
    });
    if (!Array.isArray(currentAgents?.agents))
      error("rollback", "agent list ownership proof is unavailable");
    if (
      currentAgents.agents.some(
        (item: any) => item.name === started.herdrAgent || item.pane_id === started.paneId,
      )
    )
      error("rollback", `pane ${started.paneId} agent ownership changed`);

    const finalPane = (await runHerdr(pi, ctx, ["pane", "get", started.paneId], { signal })).pane;
    if (!matchesAttemptTerminal(finalPane, started))
      error("rollback", `pane ${started.paneId} ownership is unproven`);
    if (started.launchMayHaveStarted || !sameCwd(finalPane.cwd, started.cwd)) {
      const finalProcess = await paneProcess(pi, ctx, started.paneId, signal);
      if (
        !expectedShell ||
        !finalProcess ||
        (started.launchMayHaveStarted
          ? !settledShell(expectedShell, finalProcess, runningOccupier)
          : !sameShellProcessOwner(expectedShell, finalProcess))
      )
        error("rollback", `pane ${started.paneId} process ownership is unproven`);
    }
    const finalTabs = await runHerdr(pi, ctx, ["tab", "list", "--workspace", started.workspaceId], {
      signal,
    });
    if (
      !Array.isArray(finalTabs?.tabs) ||
      !finalTabs.tabs.some(
        (item: any) =>
          item.tab_id === started.tabId &&
          (item.workspace_id === undefined || item.workspace_id === started.workspaceId),
      )
    )
      error("rollback", `tab ${started.tabId} ownership is unproven`);
    if (started.createdTab) {
      const finalPanes = await runHerdr(
        pi,
        ctx,
        ["pane", "list", "--workspace", started.workspaceId],
        { signal },
      );
      if (!Array.isArray(finalPanes?.panes))
        error("rollback", "pane list ownership proof is unavailable");
      const tabPanes = finalPanes.panes.filter((item: any) => item.tab_id === started.tabId);
      if (tabPanes.length !== 1 || tabPanes[0]?.pane_id !== started.paneId)
        error("rollback", `tab ${started.tabId} pane ownership is unproven`);
    }
    // Recheck after other Herdr reads so a replacement cannot race cleanup.
    const finalAgents = await runHerdr(pi, ctx, ["agent", "list"], {
      signal,
    });
    if (!Array.isArray(finalAgents?.agents))
      error("rollback", "agent list ownership proof is unavailable");
    if (
      finalAgents.agents.some(
        (item: any) => item.name === started.herdrAgent || item.pane_id === started.paneId,
      )
    )
      error("rollback", `pane ${started.paneId} agent ownership changed`);

    if (started.createdTab)
      await runHerdr(pi, ctx, ["tab", "close", started.tabId], {
        signal,
        noResult: true,
      });
    else
      await runHerdr(pi, ctx, ["pane", "close", started.paneId], {
        signal,
        noResult: true,
      });
    if (started.createdTab) {
      const [currentTabs, currentPanes] = await Promise.all([
        runHerdr(pi, ctx, ["tab", "list", "--workspace", started.workspaceId], {
          signal,
        }),
        runHerdr(pi, ctx, ["pane", "list", "--workspace", started.workspaceId], { signal }),
      ]);
      if (!Array.isArray(currentTabs?.tabs))
        error("rollback", "tab list disappearance proof is unavailable");
      if (!Array.isArray(currentPanes?.panes))
        error("rollback", "pane list disappearance proof is unavailable");
      if (
        currentTabs.tabs.some((item: any) => item.tab_id === started.tabId) ||
        currentPanes.panes.some((item: any) => item.pane_id === started.paneId)
      )
        error("rollback", `tab ${started.tabId} did not disappear after close`);
    } else
      await verifyHerdrPaneClosed(
        pi,
        ctx,
        started.herdrAgent,
        started.workspaceId,
        started.paneId,
        "rollback",
        signal,
      );
  } finally {
    release();
  }
}

export type NativeStartupObservation = CoordinatorObservation & {
  piSessionFile: string;
  tabId: string;
};

/** A missing registry entry alone cannot rule out an in-flight launch. */
export async function coordinatorLaunchPaneAbsent(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  target: { workspaceId: string; paneId: string; sessionId: string; sessionFile?: string },
  signal?: AbortSignal,
  native?: NativeStartupObservation,
): Promise<boolean> {
  const release = await lockLifecycleForWorkspace(target.workspaceId, signal);
  try {
    try {
      await paneProcess(pi, ctx, target.paneId, signal);
      return false;
    } catch (error) {
      if (
        !(error instanceof OperationError) ||
        error.detail.operation !== "herdr pane process-info" ||
        error.detail.details?.herdrCode !== "pane_not_found"
      )
        throw error;
    }
    const snapshot = await herdrSessionSnapshot(pi, ctx, signal);
    let selfPane: HerdrRecord | undefined;
    let selfAgent: HerdrRecord | undefined;
    if (native) {
      if (native.paneId === target.paneId || native.piSessionId !== target.sessionId) return false;
      const panes = snapshot.panes.filter((pane) => pane?.pane_id === native.paneId);
      const agents = snapshot.agents.filter((agent) => agent?.pane_id === native.paneId);
      const [pane] = panes;
      const [agent] = agents;
      const matchesSelf = (entry: HerdrRecord) => {
        const session = sessionIdentity(entry.agent_session);
        // A relative report has no authoritative cwd for resolving its path.
        return (
          !!session &&
          (session.kind === "id" || isAbsolute(session.value)) &&
          matchesCoordinatorObservation(entry, native)
        );
      };
      if (
        panes.length !== 1 ||
        agents.length !== 1 ||
        pane.workspace_id !== native.workspaceId ||
        pane.tab_id !== native.tabId ||
        typeof pane.terminal_id !== "string" ||
        !pane.terminal_id ||
        (pane.agent_session != null && !matchesSelf(pane)) ||
        !matchesSelf(agent)
      )
        return false;
      const owner = await paneProcess(pi, ctx, native.paneId, signal, undefined, true);
      // Unlike an observed foreign PID, our own PID cannot have been reused
      // while this code is running. The Herdr server must see the same PID space.
      // The observing Herdr CLI can itself be another member of this group.
      if (
        !owner ||
        owner.shell_pid === process.pid ||
        owner.foreground_process_group_id !== process.pid ||
        (owner as PaneProcessWithCompleteness)[foregroundProcessesComplete] !== true ||
        owner.foreground_processes?.filter(({ pid }) => pid === process.pid).length !== 1
      )
        return false;
      selfPane = pane;
      selfAgent = agent;
    }
    const conflicts = (entry: HerdrRecord) => {
      if (entry?.pane_id === target.paneId) return true;
      if (entry?.agent_session == null) return false;
      const session = sessionIdentity(entry.agent_session);
      if (!session) return true;
      if (session.kind === "id") return session.value === target.sessionId;
      // A different path can still name the same Pi session. Unreadable or
      // unresolved path evidence cannot rule out that identity.
      try {
        if (
          !isAbsolute(session.value) ||
          (target.sessionFile !== undefined &&
            sameObservedSessionPath(session.value, target.sessionFile)) ||
          !statSync(session.value).isFile()
        )
          return true;
        const id = readPiSessionHeaderId(session.value);
        return id === undefined || id === target.sessionId;
      } catch {
        return true;
      }
    };
    return (
      !snapshot.panes.some((entry) => entry !== selfPane && conflicts(entry)) &&
      !snapshot.agents.some((entry) => entry !== selfAgent && conflicts(entry))
    );
  } finally {
    release();
  }
}
