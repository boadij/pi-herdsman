import { isAbsolute, join, resolve } from "node:path";
import type {
  FreshTerminalOwner,
  ManagedTerminalAdmission,
  TerminalIdentity,
} from "./terminal-backend.ts";
import { existsSync, realpathSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
  ContextEvent,
  ModelSelectEvent,
  SessionCompactFailedEvent,
  SessionBeforeCompactEvent,
  ThinkingLevelSelectEvent,
} from "@earendil-works/pi-coding-agent";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import {
  agentMailboxPath,
  controlMarker,
  mailboxRecordBytes,
  observeMailbox,
  parseControlMarker,
  readAsk,
  readPendingAsk,
  readResult,
  readRequest,
  readOwnerMessages,
  readAgentState,
  readAgentStartupOutcome,
  sameAgentLaunch,
  listAgentStates,
  isFreshTerminalScope,
  freshTerminalRootSessionId,
  type ManagedAgentReadyOutcome,
  readUnacknowledgedRequest,
  removeRequest,
  removeAsk as removeMailboxAsk,
  writeResult,
  writeAsk,
  writeOwnerMessage,
  writeAgentState,
  writeAgentStartupOutcome,
  readAgentBootstrap,
  removeAgentBootstrap,
  unacknowledgedRequestExists,
  type AskRecord,
  type OwnerMessageRecord,
  type ManagedAgentState,
  type ManagedAgentStartupStage,
  type ResultRecord,
  type ResultPersistenceError,
  type RequestRecord,
} from "./mailbox.ts";
import { contentText } from "@earendil-works/pi-ai";
import {
  AGENT_EXPECTED_BUILD_FLAG,
  DELEGATING_AGENT_SCOPE_DESCRIPTION,
  validateManagedAgentControllerIdentity,
  validId,
  type Runtime,
} from "./agent-controller.ts";
import { AGENT_DEFINITION_ENTRY, sessionAgentIdentity } from "./pi-session-identity.ts";
import {
  buildAgentStatusSnapshot,
  statusBreadcrumb,
  createAgentController,
  createAgentStatusRuntime,
  observeLocalHeaderActivity,
  hasPendingDirectChildWork,
  durableAgentDepth,
  allDirectChildrenAskBlocked,
  hasUndeliveredDirectChildWork,
  managedAgentIdentitySnapshot,
  visibleAgentCapabilities,
  type AgentControllerOptions,
  type AgentBreadcrumbSnapshot,
} from "./agent-controller.ts";
import { sameCwd } from "./directory-identity.ts";
import { herdrSessionId, herdrTuiAgentExecution, listAllHerdrAgents, runHerdr } from "./herdr.ts";
import {
  displayIdentity,
  FILE_HANDOFF_GUIDANCE,
  prepareMessageInput,
  MANAGED_AGENT_BOOTSTRAP_EVENT,
  persistRequiredTextFiles,
  validateMessageFiles,
} from "./core.ts";
import {
  collapseDisplayText,
  createStatusWidget,
  syncAutomaticSessionName,
  type FocusIntent,
} from "./presentation.ts";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import {
  isRuntimeBuild,
  parseExpectedBuildArgument,
  sameRuntimeBuild,
  formatRuntimeBuild,
  type RuntimeBuild,
} from "./compatibility.ts";
import {
  taskAcceptanceAllowed,
  steerAcceptanceAllowed,
  currentTurnIsSoleToolCall,
} from "./core.ts";
import {
  importResultBindings,
  resolveMessageFiles,
  verifiedBranchResultMappings,
} from "./agent-controller.ts";
import { waitForAssignmentLock } from "./lock.ts";
import { fail, OperationError } from "./errors.ts";
import { DEFAULT_STATUS_WIDGET_MAX_ROWS, readConfig, readEffectiveConfig } from "./config.ts";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import {
  isRequiredEvidence,
  isResultBinding,
  parseSemanticResultRef,
  readRequiredEvidenceSnapshot,
  resolveResultRef,
  semanticEvidenceRef,
  type RequiredEvidence,
  type ResultBinding,
  persistRequiredEvidenceSnapshot,
  upgradeAndVerifyRequiredEvidence,
  verifySemanticEvidenceReservation,
  resolveScopedResult,
} from "./storage.ts";
import {
  agentDefinitionEnabled,
  validateAgentDefinitionReferences,
  type AgentDefinition,
} from "./agent-definitions.ts";
import {
  assertStartupModel,
  captureStartupModelExpectation,
  type CapturedStartupModelExpectation,
  EXPECTED_STARTUP_MODEL_ENV,
  readStartupModelExpectation,
  sessionAgentModelCatalog,
} from "./agent-model-overrides.ts";

const DELEGATING_AGENT_ROLE_CHARTER = `## Delegating agent role
${DELEGATING_AGENT_SCOPE_DESCRIPTION}`;

export const AGENT_REQUIRED_EVIDENCE_ENTRY = "pi-herdsman-agent-required-evidence";
export const READ_EVIDENCE_MAX_BYTES = 16 * 1024;
export const READ_EVIDENCE_MAX_LINES = 200;
const SESSION_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AcceptedEvidenceContext = {
  version: 1;
  sessionId: string;
  requestId: string;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  projectAssignmentId?: string;
  evidenceAssignmentId?: string;
  taskEvidenceId?: string;
  inheritedEvidence: RequiredEvidence[];
  localEvidence: RequiredEvidence[];
  currentEvidenceIds?: string[];
};

export type EvidencePageOptions = Readonly<{
  /** 1-based line number; defaults to 1. */
  offset?: number;
  /** Byte offset within the selected line, used only for long-line continuation. */
  byteOffset?: number;
  /** Positive line limit, at most READ_EVIDENCE_MAX_LINES. */
  limit?: number;
}>;

export type EvidencePage = Readonly<{
  content: string;
  nextOffset?: number;
  nextByteOffset?: number;
}>;

const EVIDENCE_CONTINUATION_RESERVE = 128;

export function evidencePageContent(page: EvidencePage): string {
  if (page.nextOffset === undefined) return page.content;
  return `${page.content}\n[More evidence: call read_evidence with offset=${page.nextOffset}, byteOffset=${page.nextByteOffset ?? 0}]`;
}

export function authorizedScopedResult(
  ref: string,
  rootSessionId: string | undefined,
  accepted: readonly RequiredEvidence[],
  branch: readonly unknown[],
  requesterSessionId: string,
  allowedRoots: ReadonlySet<string> = new Set(),
): ResultBinding | undefined {
  if (!parseSemanticResultRef(ref)) return undefined;
  const branchMappings = verifiedBranchResultMappings(
    branch,
    ref,
    requesterSessionId,
    "read_evidence",
  );
  const acceptedMappings = new Set<string>();
  for (const item of accepted) {
    if (isRequiredEvidence(item) && "result" in item && item.result.ref === ref)
      acceptedMappings.add(item.result.canonicalRef);
  }
  const mappings = new Set([...branchMappings, ...acceptedMappings]);
  const published = resolveScopedResult(ref);
  if (published === "invalid") throw new Error("Invalid scoped result publication");
  if (published && published !== "reserved") {
    mappings.add(published.canonicalRef);
  }
  if (mappings.size !== 1) return undefined;
  const canonicalRef = mappings.values().next().value;
  if (typeof canonicalRef !== "string") return undefined;
  const explicitlyAccepted = acceptedMappings.has(canonicalRef);
  const verifiedBranch = branchMappings.has(canonicalRef);
  const owned =
    !!rootSessionId &&
    !!published &&
    published !== "reserved" &&
    published.rootSessionId === rootSessionId;
  const projectOwned =
    !!published && published !== "reserved" && allowedRoots.has(published.rootSessionId);
  if (!explicitlyAccepted && !owned && !verifiedBranch && !projectOwned) return undefined;
  return { ref, canonicalRef };
}

/** Reads only the caller-provided accepted set; this helper does not authorize that set. */
export function readEvidencePage(
  authorizedEvidence: readonly RequiredEvidence[],
  ref: string,
  options: EvidencePageOptions = {},
  authorizedResult?: ResultBinding,
): EvidencePage {
  const offset = options.offset ?? 1;
  const limit = options.limit ?? READ_EVIDENCE_MAX_LINES;
  const byteOffset = options.byteOffset ?? 0;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > READ_EVIDENCE_MAX_LINES ||
    !Number.isSafeInteger(byteOffset) ||
    byteOffset < 0
  )
    throw new Error("Evidence page unavailable");

  try {
    const matches = authorizedEvidence.filter(
      (item) => isRequiredEvidence(item) && semanticEvidenceRef(item) === ref,
    );
    if (matches.length > 1) throw new Error();
    const evidence = matches[0];
    if (!evidence && (!authorizedResult || authorizedResult.ref !== ref)) throw new Error();
    if (evidence && !("result" in evidence))
      verifySemanticEvidenceReservation(evidence.id, evidence.ref!);
    let content: string;
    if (!evidence || "result" in evidence) {
      const binding = evidence && "result" in evidence ? evidence.result : authorizedResult!;
      const path = resolveResultRef(binding.canonicalRef);
      if (!path) throw new Error();
      // Reuse the accepted-binding file validation before reading its artifact.
      validateMessageFiles([binding], process.cwd(), "read_evidence");
      content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    } else {
      content = readRequiredEvidenceSnapshot(evidence.sourceAssignmentId, evidence);
    }
    const bytes = Buffer.from(content, "utf8");
    const lines: Buffer[] = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 10) {
        lines.push(bytes.subarray(start, i + 1));
        start = i + 1;
      }
    }
    if (start < bytes.length || bytes.length === 0) lines.push(bytes.subarray(start));
    if (offset > lines.length + 1 || (offset === lines.length + 1 && byteOffset)) throw new Error();
    let lineIndex = offset - 1;
    let cursor = byteOffset;
    let budget = READ_EVIDENCE_MAX_BYTES - EVIDENCE_CONTINUATION_RESERVE;
    let count = 0;
    const page: Buffer[] = [];
    while (lineIndex < lines.length && count < limit && budget > 0) {
      const line = lines[lineIndex]!;
      if (cursor > line.length) throw new Error();
      if (cursor < line.length && (line[cursor]! & 0xc0) === 0x80) throw new Error();
      let end = Math.min(line.length, cursor + budget);
      while (end > cursor && end < line.length && (line[end]! & 0xc0) === 0x80) end--;
      if (end === cursor && cursor < line.length) throw new Error();
      page.push(line.subarray(cursor, end));
      budget -= end - cursor;
      if (end < line.length) {
        return {
          content: Buffer.concat(page).toString("utf8"),
          nextOffset: lineIndex + 1,
          nextByteOffset: end,
        };
      }
      lineIndex++;
      cursor = 0;
      count++;
    }
    const nextOffset = lineIndex < lines.length ? lineIndex + 1 : undefined;
    const nextContent = Buffer.concat(page).toString("utf8");
    const result = {
      content: nextContent,
      ...(nextOffset ? { nextOffset, nextByteOffset: 0 } : {}),
    };
    if (Buffer.byteLength(evidencePageContent(result)) > READ_EVIDENCE_MAX_BYTES) throw new Error();
    return result;
  } catch {
    throw new Error("Evidence reference unavailable or invalid");
  }
}

/** Read only the exact session branch; malformed or foreign entries fail closed. */
export function managedAgentRequiredEvidence(
  ctx: ExtensionContext,
  paneId?: string,
  fresh = false,
):
  | {
      projectAssignmentId?: string;
      evidenceAssignmentId: string;
      taskEvidenceId?: string;
      inheritedEvidence: RequiredEvidence[];
      localEvidence: RequiredEvidence[];
      currentEvidenceIds?: string[];
      effectiveEvidence: RequiredEvidence[];
    }
  | undefined {
  const sessionId = ctx.sessionManager.getSessionId();
  const assignment = managedAgentIdentity(ctx, paneId, fresh);
  const identity = sessionAgentIdentity(ctx.sessionManager.getEntries(), sessionId);
  const matches = ctx.sessionManager
    .getBranch()
    .filter(
      (entry: any) =>
        entry?.type === "custom" && entry.customType === AGENT_REQUIRED_EVIDENCE_ENTRY,
    );
  let latest: AcceptedEvidenceContext | undefined;
  const localEvidenceById = new Map<string, RequiredEvidence>();
  const sameVerifiedEvidenceAfterRefUpgrade = (
    previous: RequiredEvidence,
    current: RequiredEvidence,
  ): boolean => {
    if (isDeepStrictEqual(previous, current)) return true;
    if (
      "path" in previous &&
      "path" in current &&
      previous.ref === undefined &&
      current.ref !== undefined
    ) {
      const { ref: _ref, ...withoutRef } = current;
      return isDeepStrictEqual(previous, withoutRef);
    }
    return false;
  };
  for (const entry of matches as any[]) {
    const data = entry.data as AcceptedEvidenceContext;
    if (
      !data ||
      data.version !== 1 ||
      data.sessionId !== sessionId ||
      typeof data.requestId !== "string" ||
      !SESSION_REQUEST_ID.test(data.requestId) ||
      (data.projectAssignmentId !== undefined &&
        !SESSION_REQUEST_ID.test(data.projectAssignmentId)) ||
      (data.evidenceAssignmentId !== undefined &&
        !SESSION_REQUEST_ID.test(data.evidenceAssignmentId)) ||
      (data.projectAssignmentId !== undefined && data.evidenceAssignmentId === undefined) ||
      !Array.isArray(data.inheritedEvidence) ||
      !data.inheritedEvidence.every(isRequiredEvidence) ||
      !Array.isArray(data.localEvidence) ||
      !data.localEvidence.every(isRequiredEvidence) ||
      (data.currentEvidenceIds !== undefined &&
        (!Array.isArray(data.currentEvidenceIds) ||
          new Set(data.currentEvidenceIds).size !== data.currentEvidenceIds.length ||
          !data.currentEvidenceIds.every(
            (id) => typeof id === "string" && data.inheritedEvidence.some((item) => item.id === id),
          ))) ||
      (data.evidenceAssignmentId === undefined &&
        (data.inheritedEvidence.length || data.localEvidence.length)) ||
      (data.taskEvidenceId !== undefined &&
        (typeof data.taskEvidenceId !== "string" ||
          !SESSION_REQUEST_ID.test(data.taskEvidenceId) ||
          data.localEvidence.filter((item) => item.id === data.taskEvidenceId).length !== 1 ||
          !data.localEvidence.some(
            (item) =>
              item.id === data.taskEvidenceId &&
              !("result" in item) &&
              item.sourceAssignmentId === data.evidenceAssignmentId,
          ))) ||
      new Set([...data.inheritedEvidence, ...data.localEvidence].map((item) => item.id)).size !==
        data.inheritedEvidence.length + data.localEvidence.length
    )
      throw new Error("Managed-agent required-evidence session metadata is malformed");
    for (const evidence of [...data.inheritedEvidence, ...data.localEvidence])
      if (!("result" in evidence) && evidence.ref)
        verifySemanticEvidenceReservation(evidence.id, evidence.ref);
    if (data.requestId !== assignment.activeRequestId) continue;
    if (
      !identity ||
      identity.label !== data.agentLabel ||
      data.runId !== assignment.runId ||
      data.ownerSessionId !== assignment.ownerSessionId ||
      data.workspaceId !== assignment.workspaceId ||
      data.paneId !== assignment.paneId ||
      data.agentLabel !== assignment.agentLabel ||
      data.projectAssignmentId !== assignment.projectAssignmentId ||
      !assignment.activeRequestId ||
      data.requestId !== assignment.activeRequestId
    )
      throw new Error("Managed-agent required-evidence session metadata is foreign");
    for (const item of data.localEvidence) {
      const previous = localEvidenceById.get(item.id);
      if (previous && !sameVerifiedEvidenceAfterRefUpgrade(previous, item))
        throw new Error("Conflicting managed-agent required-evidence metadata");
      localEvidenceById.set(item.id, item);
    }
    if (
      latest &&
      latest.requestId === data.requestId &&
      (latest.projectAssignmentId !== data.projectAssignmentId ||
        latest.evidenceAssignmentId !== data.evidenceAssignmentId ||
        latest.taskEvidenceId !== data.taskEvidenceId ||
        !isDeepStrictEqual(latest.currentEvidenceIds ?? [], data.currentEvidenceIds ?? []) ||
        latest.inheritedEvidence.length !== data.inheritedEvidence.length ||
        latest.inheritedEvidence.some(
          (item, index) =>
            !sameVerifiedEvidenceAfterRefUpgrade(item, data.inheritedEvidence[index]!),
        ) ||
        latest.localEvidence.some((item) => {
          const retained = data.localEvidence.find((next) => next.id === item.id);
          return retained !== undefined && !sameVerifiedEvidenceAfterRefUpgrade(item, retained);
        }))
    )
      throw new Error("Conflicting managed-agent required-evidence metadata");
    latest = data;
  }
  return latest?.evidenceAssignmentId
    ? {
        ...latest,
        evidenceAssignmentId: latest.evidenceAssignmentId,
        inheritedEvidence: [...latest.inheritedEvidence],
        localEvidence: [...latest.localEvidence],
        effectiveEvidence: [...latest.inheritedEvidence, ...latest.localEvidence],
      }
    : undefined;
}

function persistAcceptedRequiredEvidence(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  request: RequestRecord,
  state: ManagedAgentState,
): void {
  if (request.projectAssignmentId && !request.evidenceAssignmentId)
    throw new Error("Managed-agent evidence assignment identity is invalid");
  if (
    !request.evidenceAssignmentId &&
    ((request.requiredEvidence?.length ?? 0) ||
      (request.inheritedEvidence?.length ?? 0) ||
      (request.localEvidence?.length ?? 0))
  )
    throw new Error("Unscoped task cannot retain project evidence");
  const sessionId = ctx.sessionManager.getSessionId();
  if (sessionId !== state.piSessionId)
    throw new Error("Managed-agent session changed before required-evidence acceptance");
  const entry: AcceptedEvidenceContext = {
    version: 1,
    sessionId,
    requestId: request.requestId,
    runId: request.runId,
    ownerSessionId: request.ownerSessionId,
    workspaceId: request.workspaceId,
    agentLabel: request.agentLabel,
    paneId: request.paneId,
    ...(request.projectAssignmentId ? { projectAssignmentId: request.projectAssignmentId } : {}),
    ...(request.evidenceAssignmentId ? { evidenceAssignmentId: request.evidenceAssignmentId } : {}),
    ...(request.taskEvidenceId ? { taskEvidenceId: request.taskEvidenceId } : {}),
    inheritedEvidence: (request.inheritedEvidence ?? request.requiredEvidence ?? []).map(
      upgradeAndVerifyRequiredEvidence,
    ),
    localEvidence: (request.localEvidence ?? []).map(upgradeAndVerifyRequiredEvidence),
    ...(request.currentEvidenceIds ? { currentEvidenceIds: [...request.currentEvidenceIds] } : {}),
  };
  const existing = ctx.sessionManager
    .getBranch()
    .filter(
      (candidate: any) =>
        candidate?.type === "custom" &&
        candidate.customType === AGENT_REQUIRED_EVIDENCE_ENTRY &&
        candidate.data?.requestId === request.requestId,
    ) as any[];
  if (existing.some((candidate) => !isDeepStrictEqual(candidate.data, entry)))
    throw new Error("Conflicting required-evidence metadata for accepted request");
  if (!existing.length) pi.appendEntry(AGENT_REQUIRED_EVIDENCE_ENTRY, entry);
}

function askRecordBytes(
  state: ManagedAgentState,
  askId: string,
  text: string,
  createdAt: number,
  resultBindings: readonly ResultBinding[],
): number {
  return mailboxRecordBytes({
    version: 5,
    askId,
    requestId: state.activeRequestId!,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    question: text,
    ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
    createdAt,
  });
}

function validateManagedAgentDefinition(definitions: AgentDefinition[]): void {
  const name = process.env.PI_HERDSMAN_AGENT_DEFINITION;
  const definition = definitions.find((item) => item.name === name);
  if (!definition) throw new Error(`agent ${name} not found`);
  if (!agentDefinitionEnabled(definition))
    throw new Error(
      `agent ${definition.name} is disabled; enable it from a Lead session through /herdsman → Definitions before starting a new agent`,
    );
  validateAgentDefinitionReferences(definition, definitions);
}

function unboundManagedAgentSessionId(
  ctx: ExtensionContext,
  definition: string,
  label: string,
): string | undefined {
  const sessionId = ctx.sessionManager.getSessionId();
  const identity = sessionAgentIdentity(ctx.sessionManager.getEntries(), sessionId);
  if (!identity) return sessionId;
  if (identity.definition !== definition || identity.label !== label)
    throw new Error("agent session identity does not match environment");
  return undefined;
}

export function managedAgentEnvironmentIdentity(
  ctx: ExtensionContext,
  build: RuntimeBuild,
  paneId = process.env.HERDR_PANE_ID,
  fresh = false,
): ManagedAgentState | undefined {
  const e = process.env;
  if (managedAgentEnvironmentError(paneId, fresh)) return undefined;
  const runId = e.PI_HERDSMAN_RUN_ID;
  const ownerSessionId = e.PI_HERDSMAN_OWNER_SESSION_ID;
  const workspaceId = e.PI_HERDSMAN_WORKSPACE_ID;
  const agentLabel = e.PI_HERDSMAN_LABEL;
  const agentDefinition = e.PI_HERDSMAN_AGENT_DEFINITION;
  if (
    typeof runId !== "string" ||
    !validId(runId) ||
    typeof ownerSessionId !== "string" ||
    !validId(ownerSessionId) ||
    !workspaceId?.trim() ||
    !agentLabel ||
    !AGENT_LABEL_PATTERN.test(agentLabel) ||
    !paneId?.trim() ||
    !agentDefinition?.trim()
  )
    return undefined;
  return {
    version: 5,
    build,
    runId,
    ownerSessionId,
    workspaceId,
    agentLabel,
    ...(e.PI_HERDSMAN_ROOT_SESSION_ID?.trim()
      ? { rootSessionId: e.PI_HERDSMAN_ROOT_SESSION_ID.trim() }
      : {}),
    paneId,
    piSessionId: ctx.sessionManager.getSessionId(),
    piSessionFile: ctx.sessionManager.getSessionFile(),
    agentDefinition,
    cwd: ctx.cwd,
    updatedAt: Date.now(),
  };
}

export function sameManagedAgentIdentity(
  left: ManagedAgentState,
  right: ManagedAgentState,
): boolean {
  return (
    left.runId === right.runId &&
    left.ownerSessionId === right.ownerSessionId &&
    left.workspaceId === right.workspaceId &&
    left.agentLabel === right.agentLabel &&
    left.paneId === right.paneId &&
    left.piSessionId === right.piSessionId &&
    left.rootSessionId === right.rootSessionId &&
    sameSessionPath(left.piSessionFile, right.piSessionFile) &&
    sameCwd(left.cwd, right.cwd)
  );
}

function sameSessionPath(left: string | undefined, right: string | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const canonical = (path: string) => {
    try {
      return realpathSync(path);
    } catch (error) {
      throw new Error(`could not canonicalize exact Pi session path ${path}: ${String(error)}`);
    }
  };
  return canonical(left) === canonical(right);
}

export function sameManagedAgentDurableState(
  left: ManagedAgentState,
  right: ManagedAgentState,
): boolean {
  const { updatedAt: _leftUpdatedAt, ...leftDurable } = left;
  const { updatedAt: _rightUpdatedAt, ...rightDurable } = right;
  return isDeepStrictEqual(leftDurable, rightDurable);
}

export function runtimeIdentityState(
  runtime: Runtime,
  build: RuntimeBuild,
  validatedState: ManagedAgentState,
): ManagedAgentState {
  const rootSessionId = validatedState.rootSessionId;
  if (!rootSessionId?.trim())
    throw new Error("Managed-agent state has no verified ownership scope");
  return {
    version: 5,
    build,
    runId: runtime.runId,
    ownerSessionId: runtime.ownerSessionId,
    workspaceId: runtime.workspaceId,
    agentLabel: runtime.label,
    paneId: runtime.paneId,
    piSessionId: runtime.piSessionId ?? "",
    rootSessionId,
    piSessionFile: runtime.piSessionFile,
    cwd: runtime.cwd,
    updatedAt: 0,
  };
}

export function validateManagedAgentIdentity(input: {
  state: ManagedAgentState | undefined;
  stateError?: unknown;
  mailbox: string | undefined;
  env: NodeJS.ProcessEnv;
  paneId: string | undefined;
  fresh: boolean;
  sessionId: string;
  sessionFile: string | undefined;
  cwd: string;
  sameSessionPath(left: string | undefined, right: string | undefined): boolean;
}): ManagedAgentState {
  const { state, mailbox, env } = input;
  if (input.stateError !== undefined)
    fail(
      "internal_failure",
      `Agent mailbox state is malformed or oversized: ${String(input.stateError)}`,
      "controller",
      {
        ids: { label: env.PI_HERDSMAN_LABEL, paneId: input.paneId },
      },
    );
  if (
    !state ||
    !mailbox ||
    state.workspaceId !== env.PI_HERDSMAN_WORKSPACE_ID ||
    state.agentLabel !== env.PI_HERDSMAN_LABEL ||
    state.paneId !== input.paneId ||
    isFreshTerminalScope(state.workspaceId) !== input.fresh ||
    state.ownerSessionId !== env.PI_HERDSMAN_OWNER_SESSION_ID ||
    (state.rootSessionId !== undefined &&
      (!env.PI_HERDSMAN_ROOT_SESSION_ID?.trim() ||
        state.rootSessionId !== env.PI_HERDSMAN_ROOT_SESSION_ID.trim())) ||
    state.piSessionId !== input.sessionId ||
    !input.sameSessionPath(state.piSessionFile, input.sessionFile) ||
    resolve(state.cwd) !== resolve(input.cwd) ||
    state.runId !== env.PI_HERDSMAN_RUN_ID
  )
    fail(
      "target_not_found",
      "Delegation controller identity is not a valid managed agent",
      "controller",
      {
        ids: { label: env.PI_HERDSMAN_LABEL, paneId: input.paneId },
      },
    );
  return state;
}

export function managedAgentIdentity(
  ctx: ExtensionContext,
  paneId = process.env.HERDR_PANE_ID,
  fresh = false,
): ManagedAgentState {
  const env = process.env;
  const mailbox = env.PI_HERDSMAN_MAILBOX;
  let state: ManagedAgentState | undefined;
  let stateError: unknown;
  try {
    state = mailbox ? readAgentState(mailbox) : undefined;
  } catch (error) {
    stateError = error;
  }
  return validateManagedAgentIdentity({
    state,
    stateError,
    mailbox,
    env,
    paneId,
    fresh,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    cwd: ctx.cwd,
    sameSessionPath,
  });
}

function readManagedOwnerStartup(
  owner: TerminalIdentity,
  child: ManagedAgentState,
): ManagedAgentReadyOutcome {
  const states = listAgentStates();
  const matches = states.filter(({ state }) => state.piSessionId === owner.session.id);
  const match = matches.length === 1 ? matches[0] : undefined;
  const parent = match?.state;
  if (
    !match ||
    !parent ||
    match.path !== agentMailboxPath(child.workspaceId, parent.agentLabel) ||
    parent.workspaceId !== child.workspaceId ||
    parent.rootSessionId !== child.rootSessionId ||
    parent.piSessionFile !== owner.session.path ||
    parent.paneId !== owner.paneId ||
    parent.cwd !== owner.cwd ||
    !parent.build ||
    !child.build ||
    !sameRuntimeBuild(parent.build, child.build) ||
    !parent.activeRequestId ||
    parent.lastAck?.requestId !== parent.activeRequestId ||
    !parent.lastAck.accepted ||
    durableAgentDepth(
      states.map(({ state }) => state),
      child,
    ) !== agentDepthFromEnv()
  )
    throw new Error("Core managed owner identity or active assignment unproven");
  const startup = readAgentStartupOutcome(match.path);
  if (
    startup?.status !== "ready" ||
    !sameRuntimeBuild(startup.build, parent.build) ||
    !sameAgentLaunch(startup, parent)
  )
    throw new Error("Core managed owner startup identity unproven");
  return startup;
}

const AGENT_LABEL_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_PREFIX = "__PI_HERDSMAN_AGENT_V5__:";
const AGENT_CONTEXT_RETIRED_ENTRY = "pi-herdsman-agent-context-retired";
const CONTEXT_RETIREMENT_INSTRUCTION =
  "Context pressure has retired this session. Do not start new work or new agents. " +
  "Finish the current coherent operation at the next safe point. Avoid nonessential " +
  "tool calls and validation; perform only what is needed for a reliable handoff. " +
  "Resolve already-running dependent work, then complete this assignment with a " +
  "self-contained handoff covering completed work, current state, relevant files, " +
  "validation performed, unresolved issues, and exact next steps. This session " +
  "will not be continued or forked.";
const CONTEXT_RETIREMENT_REMINDER =
  "This session is retired. Do not start new work or agents. " +
  "Finish the current assignment and return a self-contained handoff.";

type MetadataActivity = { requestId: string; task: string; startedAt: number };
type MetadataRuntime = {
  label: string;
  paneId: string;
  runId: string;
  agentDefinition: string;
  cwd: string;
};
type MetadataDesiredState = {
  generation: number;
  revision: number;
  runtime: MetadataRuntime;
  activity?: MetadataActivity;
  context?: number;
  model?: string;
  thinking?: string;
};
type MetadataPublishedState = {
  generation: number;
  activityKnown: boolean;
  activity?: MetadataActivity;
  contextKnown: boolean;
  context?: number;
  modelKnown: boolean;
  model?: string;
  thinkingKnown: boolean;
  thinking?: string;
};
export type ManagedAgentMetadataPatch = {
  activity?: MetadataActivity | null;
  context?: number | null;
  model?: string | null;
  thinking?: string | null;
};

// Best-effort diagnostic redaction, not a confidentiality guarantee. Sanitize
// before bounding so a credential crossing the cutoff cannot expose a prefix.
function executionFailureMessage(message: {
  errorMessage?: unknown;
  provider?: unknown;
  model?: unknown;
}): string | undefined {
  const sanitize = (value: unknown): string =>
    typeof value !== "string"
      ? ""
      : stripVTControlCharacters(value)
          .replace(/\p{Cc}/gu, " ")
          .replace(/\b(Bearer|Basic)\s+[^\s,"';}]+/gi, "$1 [REDACTED]")
          .replace(/((?:https?:\/\/))[^\s/@]+@/gi, "$1[REDACTED]@")
          .replace(
            /([?&](?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|secret|authorization|password|cookie)=)[^&#\s]*/gi,
            "$1[REDACTED]",
          )
          .replace(
            /(["']?\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?)?token|secret|authorization|password|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
            "$1[REDACTED]",
          )
          .replace(/\b(?:sk-|pk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]+/g, "[REDACTED]")
          .replace(/\s+/g, " ")
          .trim();
  const bound = (text: string, bytes: number): string => {
    if (Buffer.byteLength(text, "utf8") <= bytes) return text;
    const marker = "… [truncated]";
    let prefix = "";
    let used = Buffer.byteLength(marker, "utf8");
    for (const character of text) {
      used += Buffer.byteLength(character, "utf8");
      if (used > bytes) break;
      prefix += character;
    }
    return prefix + marker;
  };
  const cause = sanitize(message.errorMessage);
  if (!cause) return undefined;
  const identity = [message.provider, message.model]
    .map((value) => bound(sanitize(value), 128))
    .filter(Boolean)
    .join("/");
  return bound(`Agent model execution failed${identity ? ` (${identity})` : ""}: ${cause}`, 1024);
}

type LiveInterrupt = {
  marker: NonNullable<ManagedAgentState["pendingInterrupt"]>;
  assignment: ManagedAgentState;
  request: RequestRecord;
  text: string;
  phase: "aborting" | "abort_failed" | "settled" | "sent" | "continued";
  originalRun: number;
  continuationRun?: number;
  settledAt?: number;
};

export function createManagedAgentExecutionState() {
  return {
    assignment: undefined as ManagedAgentState | undefined,
    terminalOwner: undefined as FreshTerminalOwner | undefined,
    initialized: false,
    latest: "",
    observation: undefined as
      | {
          requestId: string;
          outcome?: "completed" | "aborted" | "error";
          responseEntryId?: string;
          responseText?: string;
          executionErrorMessage?: string;
          askOwnerCapacityError?: string;
        }
      | undefined,
    pendingResult: undefined as ResultRecord | undefined,
    pendingStateTransition: false,
    interrupt: undefined as LiveInterrupt | undefined,
    runSequence: 0,
    runPhase: undefined as "starting" | "started" | undefined,
    resultWriteAttempts: 0,
    retryTimer: undefined as ReturnType<typeof setInterval> | undefined,
    stateRetryTimer: undefined as ReturnType<typeof setInterval> | undefined,
    stopRequestObserver: undefined as (() => void) | undefined,
    stateErrorReported: false,
    resultErrorReported: false,
    agentContext: undefined as ExtensionContext | undefined,
    agentStartedAt: undefined as number | undefined,
    mutationErrorReported: false,
  };
}

type PendingStartupModel = {
  identity: ManagedAgentState;
  expectation: CapturedStartupModelExpectation;
};
const pendingStartupModelKey = Symbol.for("pi-herdsman.pending-startup-model");
// Pi reloads extension modules but retains the native session manager.
const pendingStartupModels = ((
  globalThis as typeof globalThis & {
    [pendingStartupModelKey]?: WeakMap<ExtensionContext["sessionManager"], PendingStartupModel>;
  }
)[pendingStartupModelKey] ??= new WeakMap());

function pendingStartupModel(ctx: ExtensionContext, state: ManagedAgentState) {
  const pending = pendingStartupModels.get(ctx.sessionManager);
  return pending && sameManagedAgentIdentity(pending.identity, state) ? pending : undefined;
}

export function createManagedAgentMetadataPublisher(pi: ExtensionAPI, enabled = true) {
  let generation = 0;
  let desired: MetadataDesiredState | undefined;
  let published: MetadataPublishedState = {
    generation: 0,
    activityKnown: false,
    contextKnown: false,
    modelKnown: false,
    thinkingKnown: false,
  };
  let dirty = false;
  let flushActive = false;
  let abortController: AbortController | undefined;

  const invalidate = () => {
    generation++;
    desired = undefined;
    published = {
      generation,
      activityKnown: false,
      contextKnown: false,
      modelKnown: false,
      thinkingKnown: false,
    };
    dirty = false;
  };
  const beginSession = (): AbortSignal => {
    abortController?.abort();
    abortController = new AbortController();
    return abortController.signal;
  };
  const abort = () => {
    abortController?.abort();
    abortController = undefined;
    invalidate();
  };
  const reset = (runtime: MetadataRuntime, patch: ManagedAgentMetadataPatch) => {
    generation++;
    desired = {
      generation,
      revision: 1,
      runtime,
      ...(patch.activity && { activity: patch.activity }),
      ...(patch.context !== undefined && patch.context !== null
        ? { context: Math.max(0, Math.min(100, Math.round(patch.context))) }
        : {}),
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.thinking ? { thinking: patch.thinking } : {}),
    };
    published = {
      generation,
      activityKnown: false,
      contextKnown: false,
      modelKnown: false,
      thinkingKnown: false,
    };
    dirty = true;
  };
  const update = (runtime: MetadataRuntime, patch: ManagedAgentMetadataPatch) => {
    if (!desired) return;
    let changed = false;
    if (JSON.stringify(desired.runtime) !== JSON.stringify(runtime)) {
      desired.runtime = runtime;
      changed = true;
    }
    if (patch.activity !== undefined) {
      const next = patch.activity ?? undefined;
      if (!sameActivity(desired.activity, next)) {
        desired.activity = next;
        changed = true;
      }
    }
    if (patch.context !== undefined) {
      const next =
        patch.context === null ? undefined : Math.max(0, Math.min(100, Math.round(patch.context)));
      if (desired.context !== next) {
        desired.context = next;
        changed = true;
      }
    }
    if (patch.model !== undefined && desired.model !== (patch.model ?? undefined)) {
      desired.model = patch.model ?? undefined;
      changed = true;
    }
    if (patch.thinking !== undefined && desired.thinking !== (patch.thinking ?? undefined)) {
      desired.thinking = patch.thinking ?? undefined;
      changed = true;
    }
    if (changed) {
      desired.revision++;
      dirty = true;
    }
  };
  const flush = async (ctx: ExtensionContext) => {
    if (flushActive) return;
    flushActive = true;
    try {
      while (dirty && desired) {
        dirty = false;
        const attempted = {
          ...desired,
          runtime: { ...desired.runtime },
          ...(desired.activity ? { activity: { ...desired.activity } } : {}),
        };
        let succeeded = false;
        try {
          await runHerdr(
            pi,
            ctx,
            [
              "pane",
              "report-metadata",
              attempted.runtime.paneId,
              ...metadataArgs(attempted, published),
            ],
            {
              timeout: 10_000,
              signal: abortController?.signal,
              noResult: true,
            },
          );
          succeeded = true;
        } catch {}
        const current = desired;
        if (!current || current.generation !== attempted.generation) continue;
        if (!succeeded) {
          if (current.revision !== attempted.revision) continue;
          dirty = true;
          break;
        }
        const generationChanged = published.generation !== attempted.generation;
        const modelChanged =
          generationChanged || !published.modelKnown || attempted.model !== published.model;
        const thinkingChanged =
          generationChanged ||
          !published.thinkingKnown ||
          attempted.thinking !== published.thinking;
        published = {
          generation: attempted.generation,
          activityKnown: true,
          activity: attempted.activity ? { ...attempted.activity } : undefined,
          contextKnown: true,
          context: attempted.context,
          modelKnown: true,
          model: attempted.model ?? (modelChanged ? undefined : published.model),
          thinkingKnown: true,
          thinking: attempted.thinking ?? (thinkingChanged ? undefined : published.thinking),
        };
        if (current.revision !== attempted.revision) dirty = true;
      }
    } finally {
      flushActive = false;
    }
  };
  return {
    get signal() {
      return abortController?.signal;
    },
    beginSession,
    abort,
    invalidate,
    report(
      state: ManagedAgentState,
      ctx: ExtensionContext,
      patch: ManagedAgentMetadataPatch,
      resetSession = false,
    ) {
      if (!enabled) return;
      const runtime = {
        label: state.agentLabel,
        paneId: state.paneId,
        runId: state.runId,
        agentDefinition: process.env.PI_HERDSMAN_AGENT_DEFINITION!,
        cwd: ctx.cwd,
      };
      if (resetSession) reset(runtime, patch);
      else update(runtime, patch);
      void flush(ctx);
    },
  };
}

function sameActivity(left?: MetadataActivity, right?: MetadataActivity): boolean {
  return (
    left?.requestId === right?.requestId &&
    left?.task === right?.task &&
    left?.startedAt === right?.startedAt
  );
}

function metadataArgs(desired: MetadataDesiredState, published: MetadataPublishedState): string[] {
  const { runtime, activity } = desired;
  const title =
    collapseDisplayText(activity ? `${runtime.label} · ${activity.task}` : runtime.label, 80) ??
    runtime.label.slice(0, 80);
  const args = [
    "--source",
    `pi-herdsman:${runtime.runId}`,
    "--title",
    title,
    "--display-agent",
    runtime.agentDefinition,
    "--token",
    "managed=1",
    "--token",
    `role=${runtime.agentDefinition}`,
  ];
  const generationChanged = published.generation !== desired.generation;
  if (
    generationChanged ||
    !published.activityKnown ||
    !sameActivity(published.activity, activity)
  ) {
    if (activity)
      args.push(
        "--token",
        `request=${activity.requestId}`,
        "--token",
        `task=${collapseDisplayText(activity.task) ?? ""}`,
        "--token",
        `started=${activity.startedAt}`,
      );
    else args.push("--clear-token", "request", "--clear-token", "task", "--clear-token", "started");
  }
  if (generationChanged || !published.contextKnown || published.context !== desired.context) {
    if (activity && desired.context !== undefined) args.push("--token", `ctx=${desired.context}`);
    else args.push("--clear-token", "ctx");
  }
  if (generationChanged || !published.modelKnown || desired.model !== published.model)
    args.push(
      desired.model !== undefined ? "--token" : "--clear-token",
      desired.model !== undefined ? `model=${desired.model}` : "model",
    );
  if (generationChanged || !published.thinkingKnown || desired.thinking !== published.thinking)
    args.push(
      desired.thinking !== undefined ? "--token" : "--clear-token",
      desired.thinking !== undefined ? `thinking=${desired.thinking}` : "thinking",
    );
  return args;
}

export function createManagedAgentLeafStatus(options: {
  snapshot(ctx: ExtensionContext, signal?: AbortSignal): Promise<AgentBreadcrumbSnapshot>;
  ownToolsSnapshot(): { ownTools?: string[] };
  identity(ctx: ExtensionContext): ManagedAgentState | undefined;
  sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
  signal(): AbortSignal | undefined;
  focusTarget?(ctx: ExtensionContext, intent: FocusIntent, isCurrent: () => boolean): Promise<void>;
  getLocalActivity?(ctx: ExtensionContext): import("./presentation.ts").LocalHeaderActivity;
}) {
  let widget: ReturnType<typeof createStatusWidget> | undefined;
  let statusWidgetMaxRows = DEFAULT_STATUS_WIDGET_MAX_ROWS;
  let statusConfigError: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let context: ExtensionContext | undefined;
  let generation = 0;
  let inFlight = false;
  let focusInFlight = false;
  let breadcrumb: ReturnType<typeof statusBreadcrumb> | undefined;
  const reset = () => {
    generation++;
    if (timer) clearInterval(timer);
    timer = undefined;
    if (widget) {
      context?.ui.setWidget("pi-herdsman", undefined);
      widget.dispose();
      widget = undefined;
    }
    context = undefined;
    inFlight = false;
    focusInFlight = false;
  };
  const refresh = async (ctx: ExtensionContext, activeGeneration: number) => {
    if (activeGeneration !== generation || ctx !== context || inFlight) return;
    inFlight = true;
    try {
      statusWidgetMaxRows = readConfig().statusWidgetMaxRows;
      statusConfigError = undefined;
    } catch (error) {
      const message = String(error).replace(/^Error: /u, "");
      if (message !== statusConfigError) ctx.ui.notify(message, "warning");
      statusConfigError = message;
    }
    try {
      const snapshot = await options.snapshot(ctx, options.signal());
      if (activeGeneration !== generation || ctx !== context) return;
      breadcrumb = statusBreadcrumb(
        snapshot,
        options.identity(ctx),
        {
          definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
          label: process.env.PI_HERDSMAN_LABEL,
        },
        options.sameIdentity,
      );
      widget?.setSnapshot({
        agents: [],
        stale: false,
        unavailable: false,
        breadcrumb,
        ...options.ownToolsSnapshot(),
        identityOnly: true,
        refreshedAt: Date.now(),
      });
    } catch {
      if (activeGeneration === generation && ctx === context)
        widget?.setSnapshot({
          agents: [],
          stale: false,
          unavailable: true,
          breadcrumb: breadcrumb ?? [
            { text: "?" },
            {
              text:
                process.env.PI_HERDSMAN_AGENT_DEFINITION && process.env.PI_HERDSMAN_LABEL
                  ? displayIdentity(
                      process.env.PI_HERDSMAN_AGENT_DEFINITION,
                      process.env.PI_HERDSMAN_LABEL,
                    )
                  : (process.env.PI_HERDSMAN_AGENT_DEFINITION ?? "?"),
              ...(process.env.PI_HERDSMAN_AGENT_DEFINITION
                ? { role: process.env.PI_HERDSMAN_AGENT_DEFINITION }
                : {}),
            },
          ],
          ...options.ownToolsSnapshot(),
          identityOnly: true,
        });
    } finally {
      if (activeGeneration === generation && ctx === context) inFlight = false;
    }
  };
  return {
    reset,
    invalidate() {
      widget?.invalidate();
    },
    start(ctx: ExtensionContext) {
      const activeGeneration = generation;
      context = ctx;
      ctx.ui.setWidget("pi-herdsman", (tui, theme) => {
        let next: ReturnType<typeof createStatusWidget>;
        next = createStatusWidget(
          () => tui.requestRender(),
          theme,
          (intent) => {
            if (
              activeGeneration !== generation ||
              ctx !== context ||
              widget !== next ||
              focusInFlight
            )
              return;
            if (!options.focusTarget) return;
            focusInFlight = true;
            const isCurrent = () =>
              activeGeneration === generation && ctx === context && widget === next;
            void options
              .focusTarget(ctx, intent, isCurrent)
              .catch((error) => {
                if (activeGeneration === generation && ctx === context)
                  ctx.ui.notify(String(error).replace(/^Error: /u, ""), "warning");
              })
              .finally(() => {
                if (activeGeneration === generation) focusInFlight = false;
              });
          },
          () => statusWidgetMaxRows,
          undefined,
          () => options.getLocalActivity?.(ctx) ?? "unknown",
        );
        next.setSnapshot({
          agents: [],
          stale: false,
          unavailable: true,
          breadcrumb: [
            { text: "?" },
            {
              text:
                process.env.PI_HERDSMAN_AGENT_DEFINITION && process.env.PI_HERDSMAN_LABEL
                  ? displayIdentity(
                      process.env.PI_HERDSMAN_AGENT_DEFINITION,
                      process.env.PI_HERDSMAN_LABEL,
                    )
                  : (process.env.PI_HERDSMAN_AGENT_DEFINITION ?? "?"),
              ...(process.env.PI_HERDSMAN_AGENT_DEFINITION
                ? { role: process.env.PI_HERDSMAN_AGENT_DEFINITION }
                : {}),
            },
          ],
          ...options.ownToolsSnapshot(),
          identityOnly: true,
        });
        if (activeGeneration === generation && ctx === context) widget = next;
        else next.dispose();
        return next;
      });
      timer = setInterval(() => void refresh(ctx, activeGeneration), 10_000);
      void refresh(ctx, activeGeneration);
    },
  };
}

type WithOwnerMessagePublication = (
  mailbox: string,
  expected: ManagedAgentState,
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  publish: (current: ManagedAgentState) => void,
) => Promise<void>;

export function createManagedAgentAskOwnerHandler(options: {
  state(): ManagedAgentState | undefined;
  setState(state: ManagedAgentState): void;
  sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
  eligible(): boolean;
  rejectionReason(): string;
  isSoleToolCall(ctx: ExtensionContext): boolean;
  messageLimits(ctx: ExtensionContext): Promise<{
    inline: { bytes: number };
    mailbox: { bytes: number };
  }>;
  prepare(
    ctx: ExtensionContext,
    question: string,
    files: string[] | undefined,
    state: ManagedAgentState,
    askId: string,
    createdAt: number,
    limits: { inline: { bytes: number }; mailbox: { bytes: number } },
  ): Promise<{ text: string; resultBindings: ResultBinding[] }>;
  checkMailboxSize(bytes: number, limit: number): void;
  withPublication: WithOwnerMessagePublication;
  readState(mailbox: string): ManagedAgentState | undefined;
  readAsk(mailbox: string): AskRecord | undefined;
  writeState(mailbox: string, state: ManagedAgentState): void;
  writeAsk(mailbox: string, ask: AskRecord): void;
  removeAsk(mailbox: string): void;
  latest(value: string): void;
}) {
  return async (
    _id: string,
    params: { question: string; files?: string[] },
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) => {
    if (typeof params.question !== "string" || !params.question.trim())
      throw new Error("Question must contain non-whitespace text");
    if (!options.isSoleToolCall(ctx))
      throw new Error(
        "Call await_owner alone as the final tool call of the turn, with no other tool calls, then wait for the reply.",
      );
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    const managed = managedAgentIdentity(ctx);
    const state = options.state();
    if (!state || !options.sameIdentity(state, managed))
      throw new Error("Agent identity is not eligible to ask its owner");
    if (!options.eligible())
      throw new Error(`Agent cannot ask its owner: ${options.rejectionReason()}`);
    signal?.throwIfAborted();
    const askId = randomUUID();
    const askCreatedAt = Date.now();
    const limits = await options.messageLimits(ctx);
    const prepared = await options.prepare(
      ctx,
      params.question,
      params.files,
      state,
      askId,
      askCreatedAt,
      limits,
    );
    const ask: AskRecord = {
      version: 5,
      askId,
      requestId: state.activeRequestId!,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      piSessionId: state.piSessionId,
      question: prepared.text,
      ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings as any } : {}),
      createdAt: askCreatedAt,
    };
    options.checkMailboxSize(mailboxRecordBytes(ask), limits.mailbox.bytes);
    await options.withPublication(mailbox, state, ctx, signal, (current) => {
      const next = { ...current, pendingAskId: askId, updatedAt: Date.now() };
      try {
        options.writeAsk(mailbox, ask);
        options.writeState(mailbox, next);
      } catch (error) {
        try {
          const saved = options.readState(mailbox);
          if (saved && saved.pendingAskId !== askId && options.readAsk(mailbox)?.askId === askId)
            options.removeAsk(mailbox);
        } catch {
          // Preserve the publication error and leave uncertain durable evidence intact.
        }
        throw error;
      }
      options.setState(next);
      options.latest("");
    });
    return {
      content: [
        {
          type: "text" as const,
          text:
            "Question sent to your owner. This assignment is blocked until the reply; " +
            "the reply will resume it automatically.",
        },
      ],
      details: { askId, assignmentRequestId: ask.requestId },
      terminate: true,
    };
  };
}

export function createManagedAgentNotifyOwnerHandler(options: {
  state(): ManagedAgentState | undefined;
  sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
  eligible(): boolean;
  rejectionReason(): string;
  messageLimits(ctx: ExtensionContext): Promise<{
    inline: { bytes: number };
    mailbox: { bytes: number };
  }>;
  prepare(
    ctx: ExtensionContext,
    message: string,
    files: string[] | undefined,
    state: ManagedAgentState,
    messageId: string,
    createdAt: number,
    limits: { inline: { bytes: number }; mailbox: { bytes: number } },
  ): Promise<{ text: string; resultBindings: ResultBinding[] }>;
  withPublication: WithOwnerMessagePublication;
  readMessages(mailbox: string): OwnerMessageRecord[];
  writeMessage(mailbox: string, message: OwnerMessageRecord): void;
}) {
  return async (
    _id: string,
    params: { message: string; files?: string[] },
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) => {
    if (typeof params.message !== "string" || !params.message.trim())
      throw new Error("Message must contain non-whitespace text");
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    const managed = managedAgentIdentity(ctx);
    const state = options.state();
    if (!state || !options.sameIdentity(state, managed))
      throw new Error("Agent identity is not eligible to notify its owner");
    if (!options.eligible())
      throw new Error(`Agent cannot notify its owner: ${options.rejectionReason()}`);
    signal?.throwIfAborted();
    const messageId = randomUUID();
    const createdAt = Date.now();
    const limits = await options.messageLimits(ctx);
    const prepared = await options.prepare(
      ctx,
      params.message,
      params.files,
      state,
      messageId,
      createdAt,
      limits,
    );
    const message: OwnerMessageRecord = {
      version: 5,
      messageId,
      requestId: state.activeRequestId!,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      piSessionId: state.piSessionId,
      text: prepared.text,
      ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings } : {}),
      createdAt,
    };
    const bytes = mailboxRecordBytes(message);
    if (bytes > limits.mailbox.bytes)
      fail(
        "invalid_request",
        `Mailbox payload is ${bytes} bytes; configured limit is ${limits.mailbox.bytes} bytes`,
        "notify_owner",
        { details: { capacity: true } },
      );
    await options.withPublication(mailbox, state, ctx, signal, () => {
      const pending = options.readMessages(mailbox);
      if (pending.length >= 8)
        fail(
          "invalid_request",
          "Eight owner notifications are already awaiting confirmed delivery; continue without another notification or wait for delivery",
          "notify_owner",
          { details: { capacity: true } },
        );
      options.writeMessage(mailbox, message);
    });
    return {
      content: [
        {
          type: "text" as const,
          text: "Notification queued for your direct owner. Continue your assignment.",
        },
      ],
      details: { messageId, assignmentRequestId: message.requestId },
    };
  };
}

const ATTACH_HANDOFF_TOOL = "attach_handoff";

type HandoffSelectionDetails = {
  version: 1;
  assignmentRequestId: string;
  runId: string;
  ownerSessionId: string;
  workspaceId: string;
  agentLabel: string;
  paneId: string;
  piSessionId: string;
  resultBindings: ResultBinding[];
};

function handoffSelectionDetails(
  state: ManagedAgentState,
  resultBindings: readonly ResultBinding[],
): HandoffSelectionDetails {
  return {
    version: 1,
    assignmentRequestId: state.activeRequestId!,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    resultBindings: [...resultBindings],
  };
}

function latestHandoffSelection(
  ctx: ExtensionContext,
  state: ManagedAgentState,
): ResultBinding[] | undefined {
  let selected: ResultBinding[] | undefined;
  const expectedKeys = [
    "version",
    "assignmentRequestId",
    "runId",
    "ownerSessionId",
    "workspaceId",
    "agentLabel",
    "paneId",
    "piSessionId",
    "resultBindings",
  ];
  for (const entry of ctx.sessionManager.getBranch() as any[]) {
    const message = entry?.type === "message" ? entry.message : undefined;
    if (
      message?.role !== "toolResult" ||
      message.toolName !== ATTACH_HANDOFF_TOOL ||
      message.isError !== false
    )
      continue;
    const details = message.details;
    if (
      !details ||
      typeof details !== "object" ||
      details.assignmentRequestId !== state.activeRequestId
    )
      continue;
    if (
      Object.keys(details).length !== expectedKeys.length ||
      Object.keys(details).some((key) => !expectedKeys.includes(key)) ||
      details.version !== 1 ||
      details.runId !== state.runId ||
      details.ownerSessionId !== state.ownerSessionId ||
      details.workspaceId !== state.workspaceId ||
      details.agentLabel !== state.agentLabel ||
      details.paneId !== state.paneId ||
      details.piSessionId !== state.piSessionId ||
      !Array.isArray(details.resultBindings) ||
      !details.resultBindings.every(isResultBinding) ||
      new Set(details.resultBindings.map((binding: ResultBinding) => binding.ref)).size !==
        details.resultBindings.length
    )
      throw new Error("Invalid or conflicting handoff selection metadata");
    selected = [...details.resultBindings];
  }
  return selected;
}

function verifyHandoffSelection(
  ctx: ExtensionContext,
  selected: readonly ResultBinding[],
): ResultBinding[] {
  const resolved = resolveMessageFiles(
    ctx,
    selected.map((binding) => binding.ref),
    ATTACH_HANDOFF_TOOL,
  );
  if (
    resolved.length !== selected.length ||
    resolved.some(
      (binding: unknown, index: number) =>
        !isResultBinding(binding) || !isDeepStrictEqual(binding, selected[index]),
    )
  )
    throw new Error("Selected result binding is unavailable on this branch");
  validateMessageFiles(resolved as ResultBinding[], ctx.cwd, ATTACH_HANDOFF_TOOL);
  return resolved as ResultBinding[];
}

export function registerManagedAgentAttachHandoffTool(
  pi: ExtensionAPI,
  execute: (
    _id: string,
    params: { files: string[] },
    _signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details: HandoffSelectionDetails;
  }>,
): void {
  pi.registerTool({
    name: ATTACH_HANDOFF_TOOL,
    label: "Attach handoff evidence",
    exposure: "direct",
    promptSnippet: "Select reusable results for this assignment's final handoff",
    description:
      "Select verified semantic result references for your eventual completion to your direct owner. This is non-blocking and does not send evidence now. Use only exact result:<agent>#<index> references; text-only mentions do not grant access.",
    executionMode: "sequential",
    parameters: Type.Object(
      {
        files: Type.Array(
          Type.String({
            minLength: 1,
            description: "Exact semantic result reference, such as result:scout#21.",
          }),
          {
            description:
              "Semantic result references to select for the eventual completion; an empty list clears the selection.",
          },
        ),
      },
      { additionalProperties: false },
    ),
    execute,
  });
}

export function registerManagedAgentAskOwnerTool(
  pi: ExtensionAPI,
  execute: ReturnType<typeof createManagedAgentAskOwnerHandler>,
): void {
  const files = Type.Optional(
    Type.Array(
      Type.String({
        minLength: 1,
        description: "Readable regular local file path or exact result ref returned by Herdsman.",
      }),
      {
        description:
          "File or result evidence transferred to the recipient. Copy result refs exactly. Files do not grant runtime capabilities.",
      },
    ),
  );
  pi.registerTool({
    name: "await_owner",
    label: "Ask owner",
    exposure: "model-only",
    promptSnippet: "Request essential input from this managed Agent's direct owner",
    promptGuidelines: [FILE_HANDOFF_GUIDANCE],
    description:
      "Request a necessary owner decision, authorization, or specific input required to continue. A future readiness signal may remain pending until available. Do not use this for progress polling. Call alone as the final tool call of the turn; wait for the reply only after acceptance. Only one question may be outstanding.",
    executionMode: "sequential",
    parameters: Type.Object(
      {
        question: Type.String({
          minLength: 1,
          description: "Non-empty request for required direct-owner input.",
        }),
        files,
      },
      { additionalProperties: false },
    ),
    execute,
  });
}

export function registerManagedAgentNotifyOwnerTool(
  pi: ExtensionAPI,
  execute: ReturnType<typeof createManagedAgentNotifyOwnerHandler>,
): void {
  const files = Type.Optional(
    Type.Array(
      Type.String({
        minLength: 1,
        description: "Readable regular local file path or exact result ref returned by Herdsman.",
      }),
      {
        description:
          "File or result evidence transferred to the recipient. Copy result refs exactly. Files do not grant runtime capabilities.",
      },
    ),
  );
  pi.registerTool({
    name: "notify_owner",
    label: "Notify owner",
    exposure: "direct",
    promptSnippet: "Send material information to your direct owner while continuing work",
    promptGuidelines: [FILE_HANDOFF_GUIDANCE],
    description:
      "Notify your direct owner about material information when you can continue your assignment. This does not block your assignment or require a reply.",
    executionMode: "sequential",
    parameters: Type.Object(
      {
        message: Type.String({
          minLength: 1,
          description: "Non-empty material information for your direct owner.",
        }),
        files,
      },
      { additionalProperties: false },
    ),
    execute,
  });
}

/** Internal exact-ID evidence maintenance for an accepted managed assignment. */
export function createManagedAgentEvidenceUpdater(pi: ExtensionAPI) {
  return async function updateManagedAgentEvidence(
    _id: string,
    params: { add?: string[]; text?: string; remove?: string[] },
    _signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) {
    const state = managedAgentIdentity(ctx);
    const current = managedAgentRequiredEvidence(ctx);
    if (!current || current.projectAssignmentId !== state.projectAssignmentId)
      throw new Error("Project assignment evidence is not available for this accepted assignment.");
    const isCurrentAssignment = () => {
      const identity = managedAgentIdentity(ctx);
      return (
        identity.activeRequestId === state.activeRequestId &&
        identity.projectAssignmentId === state.projectAssignmentId &&
        identity.runId === state.runId &&
        identity.ownerSessionId === state.ownerSessionId &&
        identity.workspaceId === state.workspaceId &&
        identity.agentLabel === state.agentLabel &&
        identity.paneId === state.paneId &&
        ctx.sessionManager.getSessionId() === state.piSessionId
      );
    };
    if (!isCurrentAssignment())
      throw new Error("Managed-agent assignment changed during evidence update");
    const local = [...current.localEvidence];
    for (const id of params.remove ?? []) {
      if (id === current.taskEvidenceId)
        throw new Error("Current task evidence cannot be removed.");
      if (current.inheritedEvidence.some((item) => item.id === id))
        throw new Error(
          `Evidence ${id} is inherited from the project owner; ask project owner to remove it.`,
        );
      const index = local.findIndex((item) => item.id === id);
      if (index < 0)
        throw new Error(`Evidence ${id} is not a locally retained item in this assignment.`);
      local.splice(index, 1);
    }
    const supplied = params.add ?? [];
    const files = supplied.filter((item) => !item.startsWith("result:"));
    const results = supplied.filter((item) => item.startsWith("result:"));
    const bindings = results.length
      ? (resolveMessageFiles(ctx, results, "required_evidence") as ResultBinding[])
      : [];
    const additions: RequiredEvidence[] = bindings.map((result) => ({
      id: randomUUID(),
      name: result.ref,
      result,
    }));
    if (files.length)
      additions.push(
        ...persistRequiredTextFiles(
          current.evidenceAssignmentId,
          files,
          state.cwd,
          "required_evidence",
        ),
      );
    if (params.text !== undefined)
      additions.push(
        persistRequiredEvidenceSnapshot(
          current.evidenceAssignmentId,
          "assignment-note.txt",
          params.text,
        ),
      );
    for (const item of additions)
      if ([...current.inheritedEvidence, ...local].some((existing) => existing.id === item.id))
        throw new Error("Evidence identity collision while updating assignment evidence");
    local.push(...additions);
    if (additions.length || (params.remove?.length ?? 0) > 0) {
      if (!isCurrentAssignment())
        throw new Error("Managed-agent assignment changed during evidence update");
      if (!state.activeRequestId) throw new Error("Managed-agent assignment has no active request");
      pi.appendEntry(AGENT_REQUIRED_EVIDENCE_ENTRY, {
        version: 1,
        sessionId: ctx.sessionManager.getSessionId(),
        requestId: state.activeRequestId,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        projectAssignmentId: current.projectAssignmentId,
        evidenceAssignmentId: current.evidenceAssignmentId,
        ...(current.taskEvidenceId ? { taskEvidenceId: current.taskEvidenceId } : {}),
        inheritedEvidence: current.inheritedEvidence,
        localEvidence: local,
        ...(current.currentEvidenceIds !== undefined
          ? { currentEvidenceIds: [...current.currentEvidenceIds] }
          : {}),
      } satisfies AcceptedEvidenceContext);
    }
    const effective = [...current.inheritedEvidence, ...local];
    return {
      content: [
        {
          type: "text" as const,
          text: `Retained evidence updated.\n${effective.length ? effective.map((item) => `- ${item.id.slice(0, 8)}: ${item.name}`).join("\n") : "(none)"}`,
        },
      ],
      details: { evidence: effective },
    };
  };
}

export function registerManagedAgentInputHandlers(
  pi: ExtensionAPI,
  options: {
    singleAssignment?: boolean;
    state(): ManagedAgentState | undefined;
    setState(state: ManagedAgentState): void;
    initialized(): boolean;
    pendingResult(): boolean;
    pendingStateTransition(): boolean;
    interrupt(request: RequestRecord, state: ManagedAgentState, ctx: ExtensionContext): void;
    build: RuntimeBuild;
    sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
    mutateState(
      update: (state: ManagedAgentState) => ManagedAgentState,
    ): ManagedAgentState | undefined;
    requestState: ReturnType<typeof createManagedAgentRequestState>;
    tryClaimAssignmentLock(mailbox: string): (() => void) | undefined;
    hasPendingDirectChildWork(state: ManagedAgentState): boolean;
    hasUndeliveredDirectChildWork(state: ManagedAgentState, entries: readonly unknown[]): boolean;
    reportError(ctx: ExtensionContext, error: unknown): void;
    reportMetadata(
      state: ManagedAgentState,
      ctx: ExtensionContext,
      patch: ManagedAgentMetadataPatch,
    ): void;
    setLatest(value: string): void;
    startAgent(): number;
  },
): void {
  pi.on("input", (event: any, ctx: ExtensionContext) => {
    const text = event.text;
    if (options.singleAssignment && event.source !== "extension") return { action: "handled" };
    if (typeof text !== "string" || !text.startsWith(RESERVED_PREFIX))
      return { action: options.singleAssignment ? "handled" : "continue" };
    const id = parseControlMarker(text);
    if (!id) return { action: "handled" };
    let request: RequestRecord | undefined;
    try {
      request = readRequest(process.env.PI_HERDSMAN_MAILBOX!, id);
    } catch {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "invalid",
        "Malformed or oversized request",
      );
      return { action: "handled" };
    }
    if (!request) return { action: "handled" };
    let state = options.state();
    if (!options.initialized() || !state) return { action: "handled" };
    if (
      options.singleAssignment &&
      (request.kind === "task"
        ? !!(state.activeRequestId || state.completedRequestId)
        : request.kind !== "steer" || !state.activeRequestId || !!state.completedRequestId)
    )
      return { action: "handled" };
    if (
      state.lastAck?.requestId === id ||
      state.steeringAck?.requestId === id ||
      state.pendingInterrupt?.requestId === id
    )
      return { action: "handled" };
    if (
      request.runId !== state.runId ||
      request.ownerSessionId !== state.ownerSessionId ||
      request.workspaceId !== state.workspaceId ||
      request.agentLabel !== state.agentLabel ||
      request.paneId !== state.paneId
    ) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "identity",
        "Request identity did not match agent state",
      );
      return { action: "handled" };
    }
    if (!request.build || !sameRuntimeBuild(request.build, options.build)) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "incompatible",
        request.build
          ? `Owner build ${formatRuntimeBuild(request.build)} does not match local ${formatRuntimeBuild(options.build)}`
          : "Owner build identity is unavailable; restart the owner session",
      );
      return { action: "handled" };
    }
    if (request.kind === "reply") {
      let ask: AskRecord | undefined;
      try {
        ask = readPendingAsk(process.env.PI_HERDSMAN_MAILBOX!, state);
      } catch (error) {
        options.reportError(ctx, error);
        options.requestState.acknowledgeAndDiscard(
          id,
          false,
          ctx,
          "identity",
          "Malformed or oversized owner ask",
        );
        return { action: "handled" };
      }
      if (
        !state.activeRequestId ||
        !state.pendingAskId ||
        request.askId !== state.pendingAskId ||
        !ask ||
        ask.askId !== state.pendingAskId ||
        ask.requestId !== state.activeRequestId ||
        ask.runId !== state.runId ||
        ask.ownerSessionId !== state.ownerSessionId ||
        ask.workspaceId !== state.workspaceId ||
        ask.agentLabel !== state.agentLabel ||
        ask.paneId !== state.paneId ||
        ask.piSessionId !== state.piSessionId
      ) {
        options.requestState.acknowledgeAndDiscard(
          id,
          false,
          ctx,
          "identity",
          "Owner reply did not match the pending ask",
        );
        return { action: "handled" };
      }
      try {
        importResultBindings(pi, ctx, request.resultBindings, "reply");
      } catch (error) {
        const ambiguous =
          error instanceof OperationError && error.detail.category === "target_ambiguous";
        options.requestState.acknowledgeAndDiscard(
          id,
          false,
          ctx,
          ambiguous ? "ambiguous" : "delivery",
          error instanceof Error ? error.message : String(error),
        );
        return { action: "handled" };
      }
      const candidate: ManagedAgentState = {
        ...state,
        pendingAskId: undefined,
        lastAck: { requestId: id, accepted: true, acknowledgedAt: Date.now() },
        updatedAt: Date.now(),
      };
      const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
      const release = options.tryClaimAssignmentLock(mailbox);
      if (!release) return { action: "handled" };
      try {
        const current = readAgentState(mailbox);
        if (
          !current ||
          !options.sameIdentity(current, state) ||
          current.pendingAskId !== state.pendingAskId
        )
          return { action: "handled" };
        writeAgentState(mailbox, candidate);
        removeMailboxAsk(mailbox);
      } catch (error) {
        options.requestState.reportAcknowledgementFailure(ctx, error);
        return { action: "handled" };
      } finally {
        release();
      }
      options.setState(candidate);
      options.requestState.reset();
      options.setLatest("");
      return {
        action: "transform",
        text: `Owner reply:\n\n${request.text}\n\nContinue the original assignment using this answer.`,
      };
    }
    const controlRequest = request.kind === "steer" || request.kind === "interrupt";
    if (controlRequest && state.pendingAskId) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "busy",
        "Agent is waiting for an owner reply",
      );
      return { action: "handled" };
    }
    if (request.kind === "task" && state.resultError) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "busy",
        state.resultError.nextAction,
      );
      return { action: "handled" };
    }
    if (
      request.kind === "task" &&
      (state.completedRequestId !== undefined ||
        !taskAcceptanceAllowed(
          ctx.isIdle(),
          state.activeRequestId,
          options.pendingResult() || options.pendingStateTransition(),
        ))
    ) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "busy",
        state.completedRequestId
          ? "Agent assignment is already complete"
          : "Agent already has an active assignment",
      );
      return { action: "handled" };
    }
    if (controlRequest && state.pendingInterrupt) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "busy",
        "Agent interrupt is still unresolved",
      );
      return { action: "handled" };
    }
    if (controlRequest && (options.pendingResult() || options.pendingStateTransition())) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "busy",
        "Agent completion is being published",
      );
      return { action: "handled" };
    }
    const isIdle = ctx.isIdle();
    if (request.kind === "interrupt" && (!state.activeRequestId || isIdle || ctx.signal?.aborted)) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "idle",
        "Agent has no active Pi operation to interrupt",
      );
      return { action: "handled" };
    }
    if (
      request.kind === "steer" &&
      !steerAcceptanceAllowed(
        isIdle,
        state.activeRequestId,
        options.pendingStateTransition(),
        isIdle && options.hasPendingDirectChildWork(state),
      )
    ) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "idle",
        "Agent is not accepting steering",
      );
      return { action: "handled" };
    }
    // Other Pi startup handlers can change the selection after we publish readiness.
    let pendingModel: PendingStartupModel | undefined;
    if (request.kind === "task") {
      try {
        pendingModel = pendingStartupModel(ctx, state);
        if (pendingModel) assertStartupModel(ctx, pendingModel.expectation);
      } catch (error) {
        options.requestState.acknowledgeAndDiscard(
          id,
          false,
          ctx,
          "delivery",
          String(error).slice(0, 256),
        );
        return { action: "handled" };
      }
    }
    let acceptedRequest = request;
    try {
      if (request.kind === "task") {
        const inheritedEvidence = (request.inheritedEvidence ?? request.requiredEvidence ?? []).map(
          upgradeAndVerifyRequiredEvidence,
        );
        const localEvidence = (request.localEvidence ?? []).map(upgradeAndVerifyRequiredEvidence);
        const requiredEvidence = (request.requiredEvidence ?? []).map(
          upgradeAndVerifyRequiredEvidence,
        );
        acceptedRequest = {
          ...request,
          requiredEvidence,
          inheritedEvidence,
          localEvidence,
        };
        for (const evidence of requiredEvidence)
          if ("result" in evidence) validateMessageFiles([evidence.result], ctx.cwd, "task");
          else readRequiredEvidenceSnapshot(evidence.sourceAssignmentId, evidence);
      }
    } catch (error) {
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        "delivery",
        error instanceof Error ? error.message : String(error),
      );
      return { action: "handled" };
    }
    try {
      const evidenceBindings =
        request.kind === "task"
          ? (request.requiredEvidence ?? []).flatMap((item) =>
              "result" in item ? [item.result] : [],
            )
          : [];
      importResultBindings(
        pi,
        ctx,
        [...(request.resultBindings ?? []), ...evidenceBindings],
        request.kind,
      );
    } catch (error) {
      const ambiguous =
        error instanceof OperationError && error.detail.category === "target_ambiguous";
      options.requestState.acknowledgeAndDiscard(
        id,
        false,
        ctx,
        ambiguous ? "ambiguous" : "delivery",
        error instanceof Error ? error.message : String(error),
      );
      return { action: "handled" };
    }
    if (request.kind === "task") {
      try {
        persistAcceptedRequiredEvidence(pi, ctx, acceptedRequest, state);
      } catch (error) {
        options.requestState.acknowledgeAndDiscard(
          id,
          false,
          ctx,
          "delivery",
          error instanceof Error ? error.message : String(error),
        );
        return { action: "handled" };
      }
      const candidate = options.mutateState((current) => ({
        ...current,
        projectAssignmentId: request.projectAssignmentId,
        activeRequestId: id,
        completedRequestId: undefined,
        lastActivityAt: Date.now(),
        lastAck: { requestId: id, accepted: true, acknowledgedAt: Date.now() },
        updatedAt: Date.now(),
      }));
      if (!candidate) return { action: "handled" };
      if (pendingModel) pendingStartupModels.delete(ctx.sessionManager);
      options.requestState.reset();
      const startedAt = options.startAgent();
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const thinking = ctx.thinkingLevel;
      options.reportMetadata(options.state()!, ctx, {
        activity: { requestId: id, task: request.text, startedAt },
        context: null,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
      });
    }
    if (request.kind === "interrupt") {
      options.interrupt(request, state, ctx);
      return { action: "handled" };
    }
    if (request.kind === "steer") {
      if (!options.requestState.acknowledge(id, true)) return { action: "handled" };
      options.setLatest("");
      return { action: "transform", text: request.text };
    }
    options.setLatest("");
    return { action: "transform", text: request.text };
  });
}

export function registerManagedAgentResultCapture(
  pi: ExtensionAPI,
  options: {
    state(): ManagedAgentState | undefined;
    pendingResult(): boolean;
    delegationEnabled: boolean;
    hasUndeliveredDirectChildWork(state: ManagedAgentState, entries: readonly unknown[]): boolean;
    setLatest(value: string): void;
  },
): void {
  pi.on("message_end", (event: any, ctx: ExtensionContext) => {
    const state = options.state();
    if (!state?.activeRequestId || options.pendingResult()) return;
    const message = event.message;
    if (message?.role !== "assistant") return;
    if (
      options.delegationEnabled &&
      options.hasUndeliveredDirectChildWork(state, ctx.sessionManager.getEntries())
    )
      return;
    options.setLatest(contentText(message.content, "").trim());
  });
}

export function registerManagedAgentActivityHandlers(
  pi: ExtensionAPI,
  execution: ReturnType<typeof createManagedAgentExecutionState>,
  options: {
    touchActivity(): void;
    resetAssignmentGuidance(): void;
    reportMetadata(
      state: ManagedAgentState,
      ctx: ExtensionContext,
      patch: ManagedAgentMetadataPatch,
    ): void;
  },
): void {
  pi.on("agent_start", () => {
    if (execution.runPhase) execution.runPhase = "started";
    const requestId = execution.assignment?.activeRequestId;
    execution.observation = requestId ? { requestId } : undefined;
  });
  pi.on("agent_before_settle", (event: any) => {
    const observation = execution.observation;
    if (observation && observation.requestId === execution.assignment?.activeRequestId)
      observation.outcome = event.outcome;
  });
  pi.on("turn_end", (event: any, ctx: ExtensionContext) => {
    options.touchActivity();
    const state = execution.assignment;
    if (!state?.activeRequestId) return;
    if (event?.message?.role === "assistant") {
      const observation =
        execution.observation ?? (execution.observation = { requestId: state.activeRequestId });
      if (observation.requestId === state.activeRequestId) {
        observation.outcome = event.outcome;
        observation.executionErrorMessage =
          event.outcome === "error" ? executionFailureMessage(event.message) : undefined;
        observation.responseEntryId = event.messageEntryId;
        observation.responseText = contentText(event.message.content, "").trim();
      }
    }
    const assignment = execution.assignment;
    if (!assignment?.activeRequestId) return;
    const usage = ctx.getContextUsage();
    const percent = usage?.percent == null ? undefined : Math.round(usage.percent);
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    const thinking = ctx.thinkingLevel;
    options.reportMetadata(assignment, ctx, {
      context: percent ?? null,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    });
  });
  pi.on("turn_start", () => {
    options.resetAssignmentGuidance();
    options.touchActivity();
  });
  pi.on("message_update", () => options.touchActivity());
  pi.on("tool_execution_start", () => options.touchActivity());
  pi.on("tool_execution_end", () => options.touchActivity());
  pi.on("model_select", (event: ModelSelectEvent, ctx: ExtensionContext) => {
    if (!execution.assignment) return;
    const model = `${event.model.provider}/${event.model.id}`;
    const thinking = ctx.thinkingLevel;
    options.reportMetadata(execution.assignment, ctx, {
      model,
      ...(thinking ? { thinking } : {}),
    });
  });
  pi.on("thinking_level_select", (event: ThinkingLevelSelectEvent, ctx: ExtensionContext) => {
    if (!execution.assignment) return;
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    options.reportMetadata(execution.assignment, ctx, {
      thinking: event.level,
      ...(model ? { model } : {}),
    });
  });
}

export function registerManagedAgentSettlementHandlers(
  pi: ExtensionAPI,
  execution: ReturnType<typeof createManagedAgentExecutionState>,
  options: {
    exitAfterResult?: boolean;
    mutateState(
      update: (state: ManagedAgentState) => ManagedAgentState | undefined,
    ): ManagedAgentState | undefined;
    delegationEnabled: boolean;
    tryClaimAssignmentLock(mailbox: string): (() => void) | undefined;
    sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
    hasUndeliveredDirectChildWork(state: ManagedAgentState, entries: readonly unknown[]): boolean;
    reportMetadata(
      state: ManagedAgentState,
      ctx: ExtensionContext,
      patch: ManagedAgentMetadataPatch,
    ): void;
    appendStateError(ctx: ExtensionContext, error: unknown): void;
    appendResultError(ctx: ExtensionContext, error: unknown): void;
    resultWriteMaxAttempts: number;
    settleControllerResults(ctx: ExtensionContext): Promise<void>;
  },
): { cleanup(): void } {
  const finalizeStateTransition = (ctx: ExtensionContext, assignmentLockHeld = false): void => {
    if (!execution.assignment?.activeRequestId) return;
    execution.pendingStateTransition = true;
    let release: (() => void) | undefined;
    try {
      if (!assignmentLockHeld) {
        release = options.tryClaimAssignmentLock(process.env.PI_HERDSMAN_MAILBOX!);
        if (!release) {
          if (!execution.stateRetryTimer)
            execution.stateRetryTimer = setInterval(() => finalizeStateTransition(ctx), 250);
          return;
        }
      }
      const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
      const current = readAgentState(mailbox);
      if (
        !current ||
        !options.sameIdentity(current, execution.assignment) ||
        !current.activeRequestId
      ) {
        if (execution.stateRetryTimer) clearInterval(execution.stateRetryTimer);
        execution.stateRetryTimer = undefined;
        return;
      }
      if (current.pendingInterrupt) removeRequest(mailbox, current.pendingInterrupt.requestId);
      const nextState: ManagedAgentState = {
        ...current,
        completedRequestId: current.activeRequestId,
        activeRequestId: undefined,
        pendingInterrupt: undefined,
        lastActivityAt: undefined,
        updatedAt: Date.now(),
      };
      writeAgentState(mailbox, nextState);
      execution.assignment = nextState;
      execution.agentStartedAt = undefined;
      execution.observation = undefined;
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const thinking = ctx.thinkingLevel;
      execution.pendingStateTransition = false;
      execution.stateErrorReported = false;
      if (execution.stateRetryTimer) clearInterval(execution.stateRetryTimer);
      execution.stateRetryTimer = undefined;
      execution.latest = "";
      // The result was written before this transition. Only now may Pi exit naturally.
      if (options.exitAfterResult) ctx.shutdown();
      options.reportMetadata(nextState, ctx, {
        activity: null,
        context: null,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
      });
    } catch (error) {
      if (!execution.stateErrorReported) {
        execution.stateErrorReported = true;
        options.appendStateError(ctx, error);
      }
      if (!execution.stateRetryTimer)
        execution.stateRetryTimer = setInterval(() => finalizeStateTransition(ctx), 250);
    } finally {
      release?.();
    }
  };
  const settleCurrentAgent = (ctx: ExtensionContext, aborted: boolean): void => {
    const state = execution.assignment;
    if (
      !state?.activeRequestId ||
      state.pendingAskId ||
      execution.pendingResult ||
      execution.pendingStateTransition
    )
      return;
    if (
      options.delegationEnabled &&
      options.hasUndeliveredDirectChildWork(state, ctx.sessionManager.getEntries())
    )
      return;
    const observation = execution.observation;
    const outcome =
      observation?.requestId === state.activeRequestId ? observation.outcome : undefined;
    const responseText =
      observation?.requestId === state.activeRequestId &&
      observation.outcome === "completed" &&
      observation.responseEntryId
        ? (observation.responseText?.trim() ?? "")
        : "";
    let completed = !aborted && outcome === "completed" && !!responseText;
    let resultBindings: ResultBinding[] | undefined;
    let handoffSelectionError = false;
    if (completed) {
      try {
        const selected = latestHandoffSelection(ctx, state);
        if (selected?.length) resultBindings = verifyHandoffSelection(ctx, selected);
      } catch {
        completed = false;
        handoffSelectionError = true;
      }
    }
    const result: ResultRecord = {
      version: 5,
      runId: state.runId,
      requestId: state.activeRequestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      rootSessionId: state.rootSessionId,
      status: completed ? "completed" : "failed",
      ...(completed
        ? {
            text: responseText,
            ...(resultBindings?.length ? { resultBindings } : {}),
          }
        : {
            error: {
              code: aborted
                ? "aborted"
                : handoffSelectionError || outcome === "error"
                  ? "execution_error"
                  : "empty_result",
              message: aborted
                ? "Agent execution was cancelled"
                : handoffSelectionError
                  ? "Selected handoff evidence could not be verified"
                  : outcome === "error"
                    ? (observation?.executionErrorMessage ?? "Agent model execution failed")
                    : observation?.requestId === state.activeRequestId &&
                        observation.askOwnerCapacityError
                      ? `Agent produced no assistant text. Earlier in this execution, await_owner rejected its attachments: ${observation.askOwnerCapacityError}. The question was not sent.`
                      : "Agent produced no assistant text",
            },
          }),
      contextUsage: ctx.getContextUsage(),
      completedAt: Date.now(),
    };
    execution.pendingResult = result;
    execution.resultWriteAttempts = 0;
    execution.resultErrorReported = false;
    const flush = (assignmentLockHeld = false) => {
      const current = execution.pendingResult;
      if (!current) return;
      const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
      let release: (() => void) | undefined;
      try {
        if (!assignmentLockHeld) {
          release = options.tryClaimAssignmentLock(mailbox);
          if (!release) return;
        }
        const currentState = readAgentState(mailbox);
        if (
          !currentState ||
          !execution.assignment ||
          !options.sameIdentity(currentState, execution.assignment) ||
          currentState.activeRequestId !== current.requestId
        ) {
          execution.pendingResult = undefined;
          if (execution.retryTimer) clearInterval(execution.retryTimer);
          execution.retryTimer = undefined;
          return;
        }
        const existing = currentState.pendingInterrupt && readResult(mailbox, current.requestId);
        if (
          existing &&
          (existing.runId !== current.runId ||
            existing.ownerSessionId !== current.ownerSessionId ||
            existing.workspaceId !== current.workspaceId ||
            existing.agentLabel !== current.agentLabel ||
            existing.paneId !== current.paneId)
        )
          throw new Error("Active Agent result identity did not match state");
        execution.resultWriteAttempts++;
        if (!existing) writeResult(mailbox, current);
        execution.pendingResult = undefined;
        if (execution.retryTimer) clearInterval(execution.retryTimer);
        execution.retryTimer = undefined;
        finalizeStateTransition(ctx, true);
      } catch (error) {
        if (current.status === "completed" && String(error).toLowerCase().includes("too large")) {
          execution.pendingResult = {
            ...current,
            status: "failed",
            text: undefined,
            resultBindings: undefined,
            error: {
              code: "result_too_large",
              message: "Agent result exceeded the mailbox result limit",
            },
          };
          execution.resultWriteAttempts = 0;
          flush(true);
          return;
        }
        if (execution.resultWriteAttempts >= options.resultWriteMaxAttempts) {
          const recovery: ResultPersistenceError = {
            code: "write_failure",
            message: `Could not persist agent result after ${execution.resultWriteAttempts} attempts: ${String(error).slice(0, 512)}`,
            requestId: current.requestId,
            runId: current.runId,
            ownerSessionId: current.ownerSessionId,
            workspaceId: current.workspaceId,
            agentLabel: current.agentLabel,
            paneId: current.paneId,
            originalStatus: current.status,
            attempts: execution.resultWriteAttempts,
            failedAt: Date.now(),
            retrySafe: false,
            cleanupSafe: true,
            nextAction:
              "Resolve the mailbox persistence failure described by result_error, then use stop_agent before starting another assignment.",
          };
          try {
            const currentAssignment = execution.assignment;
            if (!currentAssignment) return;
            if (currentAssignment.pendingInterrupt)
              removeRequest(mailbox, currentAssignment.pendingInterrupt.requestId);
            const nextState: ManagedAgentState = {
              ...currentAssignment,
              activeRequestId: undefined,
              pendingInterrupt: undefined,
              completedRequestId: undefined,
              lastActivityAt: undefined,
              resultError: recovery,
              updatedAt: Date.now(),
            };
            writeAgentState(mailbox, nextState);
            execution.assignment = nextState;
            execution.pendingResult = undefined;
            if (execution.retryTimer) clearInterval(execution.retryTimer);
            execution.retryTimer = undefined;
            execution.agentStartedAt = undefined;
            execution.latest = "";
            options.reportMetadata(nextState, ctx, {
              activity: null,
              context: null,
            });
          } catch (recoveryError) {
            options.appendResultError(
              ctx,
              JSON.stringify({
                recovery,
                recoveryError: String(recoveryError),
              }),
            );
            if (execution.retryTimer) clearInterval(execution.retryTimer);
            execution.retryTimer = undefined;
          }
          return;
        }
        if (!execution.resultErrorReported) {
          execution.resultErrorReported = true;
          options.appendResultError(ctx, error);
        }
      } finally {
        release?.();
      }
    };
    flush();
    if (execution.pendingResult && !execution.retryTimer)
      execution.retryTimer = setInterval(flush, 250);
  };
  let interruptRetryTimer: ReturnType<typeof setInterval> | undefined;
  const stopInterruptRetry = () => {
    if (interruptRetryTimer) clearInterval(interruptRetryTimer);
    interruptRetryTimer = undefined;
  };
  const advanceInterrupt = (live: LiveInterrupt, ctx: ExtensionContext): void => {
    if (!execution.initialized || execution.interrupt !== live) {
      stopInterruptRetry();
      return;
    }
    if (live.phase !== "settled" && live.phase !== "continued") return;
    const { marker } = live;
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    let noLongerActionable = false;
    const next = options.mutateState((current) => {
      const pending = current.pendingInterrupt;
      if (
        !options.sameIdentity(current, live.assignment) ||
        !isDeepStrictEqual(current.build, live.assignment.build) ||
        ctx.sessionManager.getSessionId() !== current.piSessionId ||
        pending?.requestId !== marker.requestId ||
        pending.assignmentRequestId !== marker.assignmentRequestId ||
        pending.acceptedAt !== marker.acceptedAt
      ) {
        noLongerActionable = true;
        return undefined;
      }
      if (readResult(mailbox, marker.assignmentRequestId)) {
        noLongerActionable = true;
        return undefined;
      }
      const request = readRequest(mailbox, marker.requestId);
      if ((request || live.phase === "settled") && !isDeepStrictEqual(request, live.request))
        throw new Error("Retained interrupt request is missing or changed; cannot reconcile it");
      if (live.phase === "continued") {
        removeRequest(mailbox, marker.requestId);
        return { ...current, pendingInterrupt: undefined, updatedAt: Date.now() };
      }
      if (current.pendingAskId || pending.settledAt !== undefined || live.settledAt === undefined) {
        noLongerActionable = true;
        return undefined;
      }
      return {
        ...current,
        pendingInterrupt: { ...pending, settledAt: live.settledAt },
        updatedAt: Date.now(),
      };
    });
    if (noLongerActionable) {
      stopInterruptRetry();
      execution.interrupt = undefined;
      return;
    }
    if (!next) {
      if (!interruptRetryTimer)
        interruptRetryTimer = setInterval(() => advanceInterrupt(live, ctx), 250);
      return;
    }
    stopInterruptRetry();
    if (
      live.phase === "continued" ||
      live.originalRun !== execution.runSequence ||
      execution.runPhase ||
      !ctx.isIdle()
    ) {
      execution.interrupt = undefined;
      return;
    }
    // Install the expectation before dispatch; sending is never retried.
    live.phase = "sent";
    execution.latest = "";
    try {
      pi.sendUserMessage(live.text);
    } catch (error) {
      options.appendStateError(ctx, error);
    }
  };
  pi.on("message_start", (event, ctx) => {
    const live = execution.interrupt;
    if (
      live?.phase !== "sent" ||
      execution.runPhase !== "started" ||
      execution.runSequence <= live.originalRun ||
      ctx.sessionManager.getSessionId() !== live.assignment.piSessionId ||
      event.message.role !== "user" ||
      contentText(event.message.content, "") !== live.text
    )
      return;
    live.phase = "continued";
    live.continuationRun = execution.runSequence;
    advanceInterrupt(live, ctx);
  });
  pi.on("agent_settled", async (event: { aborted: boolean }, ctx: ExtensionContext) => {
    if (
      execution.assignment &&
      ctx.sessionManager.getSessionId() !== execution.assignment.piSessionId
    )
      return;
    const settledRun = execution.runPhase ? execution.runSequence : undefined;
    execution.runPhase = undefined;
    const live = execution.interrupt;
    const exactAssignment =
      live &&
      execution.assignment?.pendingInterrupt?.requestId === live.marker.requestId &&
      execution.assignment.activeRequestId === live.marker.assignmentRequestId &&
      options.sameIdentity(execution.assignment, live.assignment) &&
      ctx.sessionManager.getSessionId() === live.assignment.piSessionId;
    const originalSettled = exactAssignment && settledRun === live.originalRun;
    if (originalSettled && live.phase === "aborting" && event.aborted) {
      live.phase = "settled";
      live.settledAt = Math.max(Date.now(), live.marker.acceptedAt);
      advanceInterrupt(live, ctx);
      return;
    }
    // A restored marker is not authority to replace or terminalize the interrupted run.
    if (
      !execution.assignment?.pendingInterrupt ||
      (originalSettled && !event.aborted) ||
      (exactAssignment && live.phase === "continued" && settledRun === live.continuationRun)
    )
      settleCurrentAgent(ctx, event.aborted);
    await options.settleControllerResults(ctx).catch(() => {});
  });
  return {
    cleanup() {
      stopInterruptRetry();
      if (execution.retryTimer) clearInterval(execution.retryTimer);
      execution.retryTimer = undefined;
      if (execution.stateRetryTimer) clearInterval(execution.stateRetryTimer);
      execution.stateRetryTimer = undefined;
    },
  };
}

export function registerManagedAgentShutdownHandler(
  pi: ExtensionAPI,
  execution: ReturnType<typeof createManagedAgentExecutionState>,
  options: {
    resetRequestPump(): void;
    resetLeafStatus(): void;
    statusRuntime: ReturnType<typeof createAgentStatusRuntime>;
    abortMetadata(): void;
    setControllerReady(ready: boolean): void;
    clearControllerRuntimes(): void;
    cleanupResultTimers(): void;
    shutdownController(): void;
  },
): void {
  pi.on("session_shutdown", (event) => {
    const { agentContext } = execution;
    if (event?.reason !== "reload" && agentContext)
      pendingStartupModels.delete(agentContext.sessionManager);
    options.shutdownController();
    options.statusRuntime.shutdown();
    execution.interrupt = undefined;
    execution.runPhase = undefined;
    options.resetLeafStatus();
    options.abortMetadata();
    execution.initialized = false;
    options.resetRequestPump();
    options.setControllerReady(false);
    execution.assignment = undefined;
    options.clearControllerRuntimes();
    options.cleanupResultTimers();
  });
}

export function registerManagedAgentRuntime(
  pi: ExtensionAPI,
  options: {
    terminalAdmission?: ManagedTerminalAdmission;
    paneId?: string;
    build: RuntimeBuild;
    shellTimeoutSeconds: number;
    statusRuntime: ReturnType<typeof createAgentStatusRuntime>;
    controllerOptions: Omit<AgentControllerOptions, "scope" | "build" | "execution">;
    activityWriteMinMs: number;
    resultWriteMaxAttempts: number;
    tryClaimAssignmentLock(mailbox: string): (() => void) | undefined;
    claimAssignmentLock(
      mailbox: string,
      operation: string,
      ids: { label?: string; paneId?: string },
    ): () => void;
    messageLimits(
      ctx: ExtensionContext,
    ): Promise<{ inline: { bytes: number }; mailbox: { bytes: number } }>;
    resolveMessageFiles(ctx: ExtensionContext, files: string[] | undefined, operation: string): any;
    appendError(ctx: ExtensionContext, kind: string, error: unknown): void;
    getAgentDefinitions(ctx: ExtensionContext): Promise<AgentDefinition[]>;
  },
): (sessionId: string) => boolean {
  pi.registerFlag(AGENT_EXPECTED_BUILD_FLAG, {
    type: "string",
    description: "Expected Herdsman build for a managed Agent launch",
  });
  const { terminalAdmission, paneId } = options;
  const fresh = terminalAdmission !== undefined;
  const readIdentity = (ctx: ExtensionContext) => managedAgentIdentity(ctx, paneId, fresh);
  const environmentIdentity = (ctx: ExtensionContext) =>
    managedAgentEnvironmentIdentity(ctx, options.build, paneId, fresh);
  const managedAgentControllerIdentity = (ctx: ExtensionContext) =>
    validateManagedAgentControllerIdentity(ctx, readIdentity(ctx));
  let leafStatus: ReturnType<typeof createManagedAgentLeafStatus> | undefined;
  let getLocalActivity: (
    ctx: ExtensionContext,
  ) => import("./presentation.ts").LocalHeaderActivity = () => "unknown";
  pi.on("tool_call", (event: any) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
    const properties = (tool?.parameters as any)?.properties;
    if (
      tool?.sourceInfo?.source === "builtin" &&
      properties &&
      Object.prototype.hasOwnProperty.call(properties, "timeout") &&
      !Object.prototype.hasOwnProperty.call(event.input, "timeout")
    )
      event.input.timeout = options.shellTimeoutSeconds;
  });
  const allowedAgentDefinitions = allowedAgentDefinitionsFromEnv();
  if (fresh)
    pi.on("tool_call", (event) => {
      if (event.toolName === "await_owner" || event.toolName === "notify_owner")
        return { block: true, reason: "Owner interaction is outside Core." };
    });
  const agentDepth = agentDepthFromEnv();
  const delegationEnabled = allowedAgentDefinitions.length > 0;
  const ownToolsSnapshot = (): { ownTools?: string[] } => {
    try {
      return { ownTools: pi.getActiveTools() };
    } catch {
      return {};
    }
  };
  let startupDefinitionRoster:
    | { sessionId: string; definitions: Record<string, unknown>[] }
    | undefined;
  let modelCatalogSnapshot: { sessionId: string; text: string } | undefined;
  const controller = delegationEnabled
    ? createAgentController(pi, {
        ...options.controllerOptions,
        execution: terminalAdmission
          ? {
              kind: "core",
              terminal: {
                owner: () => execution.terminalOwner,
                assertLaunchSupported: terminalAdmission.assertLaunchSupported,
              },
            }
          : { kind: "tui", terminal: herdrTuiAgentExecution(pi) },
        managedAgentRootSessionId: (ctx) => {
          const rootSessionId = managedAgentControllerIdentity(ctx).rootSessionId;
          if (!rootSessionId?.trim())
            throw new Error("Managed-agent state has no verified ownership scope");
          return rootSessionId;
        },
        managedAgentState: (ctx) => managedAgentControllerIdentity(ctx),
        scope: {
          kind: "managed-agent",
          allowedAgentDefinitions: new Set(allowedAgentDefinitions),
          depth: agentDepth,
        },
        build: options.build,
      })
    : undefined;
  if (controller) {
    const scope = {
      kind: "managed-agent" as const,
      allowedAgentDefinitions: new Set(allowedAgentDefinitions),
      depth: agentDepth,
    };
    options.statusRuntime.configure({
      getLocalActivity: (ctx) => getLocalActivity(ctx),
      pendingStartEntries: () => controller.pendingStartEntries(),
      clearPendingStart: (label, expected) => controller.clearPendingStart(label, expected),
      runtimeForLabel: (label) => controller.runtimeForLabel(label),
      ownToolsSnapshot,
      focusTarget: async (ctx, intent, isCurrent) => {
        if (intent.kind !== "session")
          throw new Error("Manager navigation is unavailable from an Agent.");
        const signal = controller.sessionSignal();
        if (!signal) throw new Error("Agent session is no longer active.");
        const ownerSessionId = ctx.sessionManager.getSessionId();
        const view = await controller.agentSnapshotView(ctx, scope, signal, true, false);
        const fresh = buildAgentStatusSnapshot(view, ctx, {
          scope,
          listedAgentRecord: controller.listedAgentRecord,
          runtimeForLabel: controller.runtimeForLabel,
          environmentIdentity,
          identityFromEnvironment: () => ({
            definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
            label: process.env.PI_HERDSMAN_LABEL,
          }),
          sameIdentity: sameManagedAgentIdentity,
          ownToolsSnapshot,
        });
        const currentIdentity = environmentIdentity(ctx);
        const breadcrumb = currentIdentity
          ? statusBreadcrumb(
              view,
              currentIdentity,
              {
                definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
                label: process.env.PI_HERDSMAN_LABEL,
              },
              sameManagedAgentIdentity,
            )
          : [];
        const statusTarget = fresh.agents.filter((agent) => agent.sessionId === intent.sessionId);
        const isAncestor = breadcrumb.some((segment) => segment.sessionId === intent.sessionId);
        if (
          !isCurrent() ||
          signal.aborted ||
          ctx.sessionManager.getSessionId() !== ownerSessionId ||
          (statusTarget.length !== 1 && !isAncestor)
        )
          throw new Error("Agent changed; reopen status.");
        if (
          statusTarget.length === 1 &&
          (statusTarget[0]!.state === "unknown" ||
            statusTarget[0]!.state === "lost" ||
            statusTarget[0]!.state === "starting" ||
            !statusTarget[0]!.paneId)
        )
          throw new Error("Agent changed; reopen status.");
        const { agents } = await listAllHerdrAgents(pi, ctx, signal);
        const live = agents.filter(
          (agent) =>
            herdrSessionId(agent) === intent.sessionId && typeof agent.pane_id === "string",
        );
        if (
          signal.aborted ||
          !isCurrent() ||
          live.length !== 1 ||
          (statusTarget.length === 1 && live[0]!.pane_id !== statusTarget[0]!.paneId)
        )
          throw new Error("Agent changed; reopen status.");
        const current = await runHerdr(pi, ctx, ["agent", "get", live[0]!.pane_id], { signal });
        if (
          signal.aborted ||
          !isCurrent() ||
          herdrSessionId(current?.agent) !== intent.sessionId ||
          current?.agent?.pane_id !== live[0]!.pane_id ||
          current?.agent?.workspace_id !== live[0]!.workspace_id ||
          current?.agent?.tab_id !== live[0]!.tab_id
        )
          throw new Error("Agent changed; reopen status.");
        await runHerdr(pi, ctx, ["agent", "focus", current.agent.pane_id], {
          signal,
        });
      },
      loadSnapshot: async (ctx) => {
        const view = await controller.agentSnapshotView(
          ctx,
          scope,
          controller.sessionSignal(),
          true,
          false,
        );
        return buildAgentStatusSnapshot(view, ctx, {
          scope,
          listedAgentRecord: controller.listedAgentRecord,
          runtimeForLabel: controller.runtimeForLabel,
          environmentIdentity,
          identityFromEnvironment: () => ({
            definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
            label: process.env.PI_HERDSMAN_LABEL,
          }),
          sameIdentity: sameManagedAgentIdentity,
          ownToolsSnapshot,
        });
      },
    });
  }
  controller?.registerTools();
  pi.on("before_agent_start", (event: any, ctx: ExtensionContext) => {
    const definition = process.env.PI_HERDSMAN_AGENT_DEFINITION!;
    const label = process.env.PI_HERDSMAN_LABEL!;
    const owner = execution.initialized ? execution.assignment : undefined;
    if (owner?.piSessionId === ctx.sessionManager.getSessionId()) {
      // Pi emits this once per session run, not for its low-level retries or continuations.
      execution.runSequence++;
      execution.runPhase = "starting";
    }
    event.systemPromptOptions.sections.pi_herdsman_agent = [
      `Pi Herdsman runtime: ${formatRuntimeBuild(options.build)}`,
      `identity: ${displayIdentity(definition, label)}`,
      `direct_owner: ${process.env.PI_HERDSMAN_OWNER_DISPLAY!}`,
      ...(owner ? [`direct_owner_session: ${owner.ownerSessionId}`] : []),
    ].join("\n");
    delete event.systemPromptOptions.sections.agent_models;
    if (delegationEnabled) {
      const sessionId = ctx.sessionManager.getSessionId();
      const verified = isVerifiedSession(sessionId);
      if (verified) controller?.refreshDelegateSchema();
      const roster = startupDefinitionRoster;
      const availableRoster = roster?.sessionId === sessionId ? roster : undefined;
      event.systemPromptOptions.sections.delegating_agent_role = DELEGATING_AGENT_ROLE_CHARTER;
      if (availableRoster)
        event.systemPromptOptions.sections.agent_definitions =
          `${JSON.stringify(availableRoster.definitions)}\n\n` +
          `This is the session-start definition snapshot. ` +
          (fresh
            ? ""
            : "Use list_agents for live Agent state or to refresh Agent definitions after configuration changes.");
      if (!fresh && verified && pi.getActiveTools().includes("delegate_agent")) {
        try {
          const config = readConfig();
          if (config.allowAgentModelOverrides) {
            if (modelCatalogSnapshot?.sessionId !== sessionId) {
              const text = sessionAgentModelCatalog(ctx, config);
              if (text !== undefined) modelCatalogSnapshot = { sessionId, text };
            }
            if (modelCatalogSnapshot?.sessionId === sessionId)
              event.systemPromptOptions.sections.agent_models = modelCatalogSnapshot.text;
          }
        } catch (error) {
          options.appendError(ctx, "pi_herdsman_definition_error", error);
        }
      }
    }
  });
  const execution = createManagedAgentExecutionState();
  const isVerifiedSession = (sessionId: string): boolean =>
    execution.initialized &&
    !!execution.assignment &&
    execution.agentContext?.sessionManager.getSessionId() === sessionId;
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "load_skill" && !isVerifiedSession(ctx.sessionManager.getSessionId()))
      return {
        block: true,
        reason: "Skill loading requires a verified managed Agent session.",
      };
  });
  const metadataPublisher = createManagedAgentMetadataPublisher(pi, !fresh);
  const leafIdentitySnapshot = (ctx: ExtensionContext, signal?: AbortSignal) =>
    managedAgentIdentitySnapshot(pi, ctx, options.controllerOptions.snapshotDependencies, signal);
  leafStatus = createManagedAgentLeafStatus({
    snapshot: leafIdentitySnapshot,
    identity: environmentIdentity,
    sameIdentity: sameManagedAgentIdentity,
    signal: () => metadataPublisher.signal,
    ownToolsSnapshot,
    getLocalActivity: (ctx) => getLocalActivity(ctx),
    focusTarget: async (ctx, intent, isCurrent) => {
      if (intent.kind !== "session")
        throw new Error("Manager navigation is unavailable from an Agent.");
      const signal = metadataPublisher.signal;
      const sessionId = ctx.sessionManager.getSessionId();
      const snapshot = await leafIdentitySnapshot(ctx, signal);
      const identity = environmentIdentity(ctx);
      const breadcrumb = identity
        ? statusBreadcrumb(
            snapshot,
            identity,
            {
              definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
              label: process.env.PI_HERDSMAN_LABEL,
            },
            sameManagedAgentIdentity,
          )
        : [];
      if (
        signal?.aborted ||
        !isCurrent() ||
        ctx.sessionManager.getSessionId() !== sessionId ||
        !breadcrumb.some((segment) => segment.sessionId === intent.sessionId)
      )
        throw new Error("Agent ancestry changed; reopen status.");
      const { agents } = await listAllHerdrAgents(pi, ctx, signal);
      const matches = agents.filter(
        (agent) => herdrSessionId(agent) === intent.sessionId && typeof agent.pane_id === "string",
      );
      if (signal?.aborted || !isCurrent() || matches.length !== 1)
        throw new Error("Agent changed; reopen status.");
      const current = await runHerdr(pi, ctx, ["agent", "get", matches[0]!.pane_id], { signal });
      if (
        signal?.aborted ||
        !isCurrent() ||
        herdrSessionId(current?.agent) !== intent.sessionId ||
        current?.agent?.pane_id !== matches[0]!.pane_id ||
        current?.agent?.workspace_id !== matches[0]!.workspace_id ||
        current?.agent?.tab_id !== matches[0]!.tab_id
      )
        throw new Error("Agent changed; reopen status.");
      await runHerdr(pi, ctx, ["agent", "focus", current.agent.pane_id], {
        signal,
      });
    },
  });
  const mutateAgentState = (
    update: (current: ManagedAgentState) => ManagedAgentState | undefined,
  ): ManagedAgentState | undefined => {
    const state = execution.assignment;
    if (!state) return undefined;
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    const release = options.tryClaimAssignmentLock(mailbox);
    if (!release) return undefined;
    try {
      const current = readAgentState(mailbox);
      if (!current || !sameManagedAgentIdentity(current, state)) return undefined;
      const next = update(current);
      if (!next) return undefined;
      writeAgentState(mailbox, next);
      execution.assignment = next;
      execution.mutationErrorReported = false;
      return next;
    } catch (error) {
      if (execution.agentContext && !execution.mutationErrorReported)
        options.appendError(execution.agentContext, "pi_herdsman_state_error", error);
      execution.mutationErrorReported = true;
      return undefined;
    } finally {
      release();
    }
  };
  const requestState = createManagedAgentRequestState(pi, {
    state: () => execution.assignment,
    setState: (state) => {
      execution.assignment = state;
    },
    initialized: () => execution.initialized,
    mutateState: mutateAgentState,
    pendingResult: () => !!execution.pendingResult,
    pendingStateTransition: () => execution.pendingStateTransition,
    allDirectChildrenAskBlocked: (state) =>
      (controller?.allDirectChildrenAskBlocked ?? allDirectChildrenAskBlocked)(state),
    tryClaimAssignmentLock: options.tryClaimAssignmentLock,
    sameIdentity: sameManagedAgentIdentity,
    activeContext: () => execution.agentContext,
    appendError: (ctx, error) => options.appendError(ctx, "pi_herdsman_state_error", error),
  });
  const touchActivity = (now = Date.now(), force = false): void => {
    const state = execution.assignment;
    if (!state?.activeRequestId || execution.pendingResult) return;
    if (
      !force &&
      state.lastActivityAt !== undefined &&
      now >= state.lastActivityAt &&
      now - state.lastActivityAt < options.activityWriteMinMs
    )
      return;
    mutateAgentState((current) => {
      if (current.activeRequestId !== state.activeRequestId || current.resultError)
        return undefined;
      return { ...current, lastActivityAt: now, updatedAt: Date.now() };
    });
  };
  const resetRequestPump = (): void => {
    execution.stopRequestObserver?.();
    execution.stopRequestObserver = undefined;
    requestState.reset();
  };
  const clearAgentRuntimes = () => controller?.clearRuntimes();
  if (controller) {
    pi.on("session_tree", (_event: unknown, ctx: ExtensionContext) => {
      if (controller.sessionActive())
        controller.sessionTreeChanged(ctx, controller.sessionSignal());
    });
  }
  registerManagedAgentAttachHandoffTool(pi, async (_id, params, _signal, _update, ctx) => {
    const state = execution.assignment;
    if (!state?.activeRequestId || state.completedRequestId || execution.pendingResult)
      fail(
        "invalid_request",
        "There is no matching active assignment for handoff selection",
        ATTACH_HANDOFF_TOOL,
      );
    const managed = readIdentity(ctx);
    const assignmentMatches = (current: ManagedAgentState) =>
      current.activeRequestId === state.activeRequestId &&
      state.activeRequestId === managed.activeRequestId &&
      sameManagedAgentIdentity(state, current);
    if (!assignmentMatches(managed))
      fail(
        "invalid_request",
        "There is no matching active assignment for handoff selection",
        ATTACH_HANDOFF_TOOL,
      );
    if (!params.files.every((ref) => parseSemanticResultRef(ref)))
      fail(
        "invalid_request",
        "Handoff selection accepts semantic result references only",
        ATTACH_HANDOFF_TOOL,
      );
    const resolved = resolveMessageFiles(ctx, params.files, ATTACH_HANDOFF_TOOL);
    if (
      resolved.some((binding: unknown) => !isResultBinding(binding)) ||
      new Set((resolved as ResultBinding[]).map((binding) => binding.ref)).size !== resolved.length
    )
      fail(
        "invalid_request",
        "Handoff selection contains invalid or duplicate result references",
        ATTACH_HANDOFF_TOOL,
      );
    const bindings = verifyHandoffSelection(ctx, resolved as ResultBinding[]);
    const latest = readIdentity(ctx);
    if (!assignmentMatches(latest) || latest.activeRequestId !== state.activeRequestId)
      fail(
        "invalid_request",
        "Managed-agent assignment changed during handoff selection",
        ATTACH_HANDOFF_TOOL,
      );
    return {
      content: [
        {
          type: "text" as const,
          text: bindings.length
            ? `Selected ${bindings.length} semantic result reference${bindings.length === 1 ? "" : "s"} for your eventual completion. This does not send evidence now.`
            : "Cleared the selected semantic result references for your eventual completion.",
        },
      ],
      details: handoffSelectionDetails(state, bindings),
    };
  });
  const withOwnerMessagePublication = async (
    mailbox: string,
    expected: ManagedAgentState,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    operation: "await_owner" | "notify_owner",
    publish: (current: ManagedAgentState) => void,
  ) => {
    let release = await waitForAssignmentLock(mailbox, signal);
    if (!release) {
      signal?.throwIfAborted();
      release = options.claimAssignmentLock(mailbox, operation, {
        label: expected.agentLabel,
        paneId: expected.paneId,
      });
    }
    try {
      signal?.throwIfAborted();
      const changed = "Agent assignment changed during owner-message publication";
      if (process.env.PI_HERDSMAN_MAILBOX !== mailbox) throw new Error(changed);
      const current = readIdentity(ctx);
      const live = execution.assignment;
      if (
        !live ||
        !sameManagedAgentIdentity(current, expected) ||
        !sameManagedAgentIdentity(live, expected) ||
        !current.build ||
        !live.build ||
        !sameRuntimeBuild(current.build, options.build) ||
        !sameRuntimeBuild(live.build, options.build) ||
        !expected.activeRequestId ||
        current.activeRequestId !== expected.activeRequestId ||
        live.activeRequestId !== expected.activeRequestId
      )
        throw new Error(changed);

      const asking = operation === "await_owner";
      const eligible = asking ? requestState.eligibleToAsk : requestState.eligibleToNotify;
      const rejectionReason = asking
        ? requestState.askRejectionReason
        : requestState.notifyRejectionReason;
      for (const state of [current, live]) {
        if (!eligible(state))
          throw new Error(
            `Agent cannot ${asking ? "ask" : "notify"} its owner: ${rejectionReason(state)}`,
          );
      }
      publish(current);
    } catch (error) {
      try {
        release();
      } catch (releaseError) {
        try {
          options.appendError(ctx, "pi_herdsman_state_error", releaseError);
        } catch {
          // Failure to report cleanup must not replace the primary error.
        }
      }
      throw error;
    }
    release();
  };
  const executeAskOwner = createManagedAgentAskOwnerHandler({
    state: () => execution.assignment,
    setState: (state) => {
      execution.assignment = state;
    },
    sameIdentity: sameManagedAgentIdentity,
    eligible: requestState.eligibleToAsk,
    rejectionReason: requestState.askRejectionReason,
    isSoleToolCall: (ctx) => currentTurnIsSoleToolCall(ctx, "await_owner"),
    messageLimits: options.messageLimits,
    prepare: async (ctx, question, files, state, askId, createdAt, limits) =>
      prepareMessageInput(
        question,
        options.resolveMessageFiles(ctx, files, "await_owner"),
        state.cwd,
        "await_owner",
        "Question",
        {
          inlineLimitBytes: limits.inline.bytes,
          mailboxLimitBytes: limits.mailbox.bytes,
          requireInline: true,
          serializedBytes: (text, bindings) =>
            askRecordBytes(state, askId, text, createdAt, bindings),
        },
      ),
    checkMailboxSize: (bytes, limit) => {
      if (bytes > limit)
        fail(
          "invalid_request",
          `Mailbox payload is ${bytes} bytes; configured limit is ${limit} bytes`,
          "await_owner",
          { details: { capacity: true } },
        );
    },
    withPublication: (mailbox, state, ctx, signal, publish) =>
      withOwnerMessagePublication(mailbox, state, ctx, signal, "await_owner", publish),
    readState: readAgentState,
    readAsk,
    writeState: writeAgentState,
    writeAsk,
    removeAsk: removeMailboxAsk,
    latest: (value) => {
      execution.latest = value;
    },
  });
  if (!fresh)
    registerManagedAgentAskOwnerTool(pi, async (...args) => {
      const observation = execution.observation;
      try {
        return await executeAskOwner(...args);
      } catch (error) {
        if (
          error instanceof OperationError &&
          error.detail.operation === "await_owner" &&
          error.detail.details?.capacity === true &&
          observation?.requestId &&
          observation === execution.observation &&
          execution.assignment?.activeRequestId === observation.requestId &&
          !execution.assignment.pendingAskId
        )
          observation.askOwnerCapacityError = error.message.slice(0, 512);
        throw error;
      }
    });
  const executeNotifyOwner = createManagedAgentNotifyOwnerHandler({
    state: () => execution.assignment,
    sameIdentity: sameManagedAgentIdentity,
    eligible: requestState.eligibleToNotify,
    rejectionReason: requestState.notifyRejectionReason,
    messageLimits: options.messageLimits,
    prepare: async (ctx, message, files, state, messageId, createdAt, limits) =>
      prepareMessageInput(
        message,
        options.resolveMessageFiles(ctx, files, "notify_owner"),
        state.cwd,
        "notify_owner",
        "Message",
        {
          inlineLimitBytes: limits.inline.bytes,
          mailboxLimitBytes: limits.mailbox.bytes,
          requireInline: true,
          serializedBytes: (text, bindings) =>
            mailboxRecordBytes({
              version: 5,
              messageId,
              requestId: state.activeRequestId!,
              runId: state.runId,
              ownerSessionId: state.ownerSessionId,
              workspaceId: state.workspaceId,
              agentLabel: state.agentLabel,
              paneId: state.paneId,
              piSessionId: state.piSessionId,
              text,
              ...(bindings.length ? { resultBindings: bindings } : {}),
              createdAt,
            }),
        },
      ),
    withPublication: (mailbox, state, ctx, signal, publish) =>
      withOwnerMessagePublication(mailbox, state, ctx, signal, "notify_owner", publish),
    readMessages: readOwnerMessages,
    writeMessage: writeOwnerMessage,
  });
  if (!fresh) registerManagedAgentNotifyOwnerTool(pi, executeNotifyOwner);
  const prepareDelegatingRoster = async (ctx: ExtensionContext): Promise<void> => {
    startupDefinitionRoster = undefined;
    if (!delegationEnabled) return;
    modelCatalogSnapshot = undefined;
    try {
      const text = fresh ? undefined : sessionAgentModelCatalog(ctx, readConfig());
      if (text)
        modelCatalogSnapshot = {
          sessionId: ctx.sessionManager.getSessionId(),
          text,
        };
    } catch (error) {
      options.appendError(ctx, "pi_herdsman_definition_error", error);
    }
    try {
      startupDefinitionRoster = {
        sessionId: ctx.sessionManager.getSessionId(),
        definitions: visibleAgentCapabilities(await options.getAgentDefinitions(ctx), {
          kind: "managed-agent",
          allowedAgentDefinitions: new Set(allowedAgentDefinitions),
          depth: agentDepth,
        }),
      };
    } catch (error) {
      options.appendError(ctx, "pi_herdsman_definition_error", error);
    }
  };
  registerManagedAgentSessionStartHandler(pi, execution, {
    terminalAdmission,
    managedAgentControllerIdentity,
    build: options.build,
    delegationEnabled,
    statusRuntime: options.statusRuntime,
    startControllerSession: () => {
      if (!controller) return;
      controller.abortSession();
      controller.beginSession();
      controller.sessionStart();
    },
    resetRequestPump,
    resetLeafStatus: leafStatus.reset,
    clearControllerRuntimes: clearAgentRuntimes,
    setControllerReady: (ready) => controller?.setReady(ready),
    beginMetadataSession: metadataPublisher.beginSession,
    prepareDelegatingRoster,
    reportMetadata: (state, ctx, patch, reset) =>
      metadataPublisher.report(state, ctx, patch, reset),
    environmentIdentity,
    getAgentDefinitions: options.getAgentDefinitions,
    sameIdentity: sameManagedAgentIdentity,
    sameDurableState: sameManagedAgentDurableState,
    claimAssignmentLock: options.claimAssignmentLock,
    recoverControllerRuntimes: (ctx, signal) => controller!.recoverRuntimes(ctx, signal),
    startControllerHealthScanner: (ctx, signal) => controller!.startHealthScanner(ctx, signal),
    touchActivity,
    pumpRequest: requestState.pump,
    startLeafStatus: leafStatus.start,
    appendError: (ctx, error) => options.appendError(ctx, "pi_herdsman_state_error", error),
  });
  registerManagedAgentInputHandlers(pi, {
    singleAssignment: fresh,
    state: () => execution.assignment,
    setState: (state) => {
      execution.assignment = state;
    },
    initialized: () => execution.initialized,
    pendingResult: () => !!execution.pendingResult,
    pendingStateTransition: () => execution.pendingStateTransition,
    interrupt: (request, state, ctx) => {
      const assignmentRequestId = state.activeRequestId;
      if (!assignmentRequestId) return;
      if (!execution.runPhase) {
        requestState.acknowledgeAndDiscard(
          request.requestId,
          false,
          ctx,
          "idle",
          "Agent has no observed Pi run to interrupt",
        );
        return;
      }
      const originalRun = execution.runSequence;
      const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
      const next = mutateAgentState((current) => {
        if (
          !execution.initialized ||
          execution.pendingResult ||
          execution.pendingStateTransition ||
          !sameManagedAgentIdentity(current, state) ||
          !current.build ||
          !sameRuntimeBuild(current.build, options.build) ||
          ctx.sessionManager.getSessionId() !== current.piSessionId ||
          current.activeRequestId !== assignmentRequestId ||
          current.pendingAskId ||
          current.completedRequestId ||
          current.resultError ||
          current.pendingInterrupt ||
          current.lastAck?.requestId === request.requestId ||
          ctx.isIdle() ||
          ctx.signal?.aborted ||
          !isDeepStrictEqual(readRequest(mailbox, request.requestId), request) ||
          readResult(mailbox, assignmentRequestId)
        )
          return undefined;
        const acceptedAt = Date.now();
        return {
          ...current,
          lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: acceptedAt },
          pendingInterrupt: { requestId: request.requestId, assignmentRequestId, acceptedAt },
          updatedAt: acceptedAt,
        };
      });
      if (!next?.pendingInterrupt) return;
      execution.interrupt = {
        marker: next.pendingInterrupt,
        assignment: next,
        request,
        originalRun,
        text: `Owner interrupt (request ${request.requestId}):\n\n${request.text}\n\nThe previous in-flight operation was intentionally aborted. Continue the original assignment using this replacement instruction.`,
        phase: "aborting",
      };
      execution.latest = "";
      const editorText = ctx.mode === "tui" ? ctx.ui.getEditorText() : undefined;
      try {
        ctx.abort();
      } catch (error) {
        if (execution.interrupt?.phase === "aborting") execution.interrupt.phase = "abort_failed";
        options.appendError(ctx, "pi_herdsman_state_error", error);
      } finally {
        if (editorText !== undefined) ctx.ui.setEditorText(editorText);
      }
    },
    build: options.build,
    sameIdentity: sameManagedAgentIdentity,
    mutateState: mutateAgentState,
    requestState,
    tryClaimAssignmentLock: options.tryClaimAssignmentLock,
    hasPendingDirectChildWork: (state) =>
      (controller?.hasPendingDirectChildWork ?? hasPendingDirectChildWork)(state),
    hasUndeliveredDirectChildWork: (state, entries) =>
      (controller?.hasUndeliveredDirectChildWork ?? hasUndeliveredDirectChildWork)(state, entries),
    reportError: (ctx, error) => options.appendError(ctx, "pi_herdsman_state_error", error),
    reportMetadata: (state, ctx, patch) => metadataPublisher.report(state, ctx, patch),
    setLatest: (value) => {
      execution.latest = value;
      if (!value) execution.observation = undefined;
    },
    startAgent: () => (execution.agentStartedAt = Date.now()),
  });
  registerManagedAgentResultCapture(pi, {
    state: () => execution.assignment,
    pendingResult: () => !!execution.pendingResult,
    delegationEnabled,
    hasUndeliveredDirectChildWork: (state, entries) =>
      (controller?.hasUndeliveredDirectChildWork ?? hasUndeliveredDirectChildWork)(state, entries),
    setLatest: (value) => {
      execution.latest = value;
      if (!value) execution.observation = undefined;
    },
  });
  registerManagedAgentActivityHandlers(pi, execution, {
    touchActivity,
    resetAssignmentGuidance: () => controller?.resetAssignmentGuidance(),
    reportMetadata: (state, ctx, patch) => metadataPublisher.report(state, ctx, patch),
  });
  const resultLifecycle = registerManagedAgentSettlementHandlers(pi, execution, {
    exitAfterResult: fresh,
    mutateState: mutateAgentState,
    delegationEnabled,
    tryClaimAssignmentLock: options.tryClaimAssignmentLock,
    sameIdentity: sameManagedAgentIdentity,
    hasUndeliveredDirectChildWork: (state, entries) =>
      (controller?.hasUndeliveredDirectChildWork ?? hasUndeliveredDirectChildWork)(state, entries),
    reportMetadata: (state, ctx, patch) => metadataPublisher.report(state, ctx, patch),
    appendStateError: (ctx, error) => options.appendError(ctx, "pi_herdsman_state_error", error),
    appendResultError: (ctx, error) => options.appendError(ctx, "pi_herdsman_result_error", error),
    resultWriteMaxAttempts: options.resultWriteMaxAttempts,
    settleControllerResults: (ctx) =>
      controller ? controller.settleResults(ctx, controller.sessionSignal()) : Promise.resolve(),
  });
  registerManagedAgentShutdownHandler(pi, execution, {
    resetRequestPump,
    statusRuntime: options.statusRuntime,
    resetLeafStatus: leafStatus.reset,
    abortMetadata: metadataPublisher.abort,
    setControllerReady: (ready) => controller?.setReady(ready),
    clearControllerRuntimes: clearAgentRuntimes,
    cleanupResultTimers: resultLifecycle.cleanup,
    shutdownController: () => {
      if (!controller) return;
      controller.abortSession();
      controller.clearSession();
      controller.markSessionInactive();
      controller.stopHealthScanner();
      controller.shutdown();
    },
  });
  registerManagedAgentContextHandlers(pi, {
    contextRetirementEnabled: (ctx) => readEffectiveConfig(ctx).contextRetirement,
    hasActiveAssignment: () => !!execution.assignment?.activeRequestId,
    reportConfigError: (ctx, error) => options.appendError(ctx, "pi_herdsman_config_error", error),
  });
  getLocalActivity = observeLocalHeaderActivity(pi, () => {
    options.statusRuntime.invalidateWidget();
    leafStatus?.invalidate();
  });
  return isVerifiedSession;
}

export function createManagedAgentRequestState(
  pi: ExtensionAPI,
  options: {
    state(): ManagedAgentState | undefined;
    setState(state: ManagedAgentState): void;
    initialized(): boolean;
    mutateState(
      update: (state: ManagedAgentState) => ManagedAgentState,
    ): ManagedAgentState | undefined;
    pendingResult(): boolean;
    pendingStateTransition(): boolean;
    allDirectChildrenAskBlocked(state: ManagedAgentState): boolean;
    tryClaimAssignmentLock(mailbox: string): (() => void) | undefined;
    sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
    appendError(ctx: ExtensionContext, error: unknown): void;
    activeContext(): ExtensionContext | undefined;
  },
) {
  let requestPumpErrorReported = false;
  let acknowledgementErrorReported = false;
  const acknowledgementField = (state: ManagedAgentState) =>
    isFreshTerminalScope(state.workspaceId) && state.activeRequestId ? "steeringAck" : "lastAck";
  const acknowledge = (
    requestId: string,
    accepted: boolean,
    code?: "busy" | "idle" | "invalid" | "identity" | "delivery" | "incompatible" | "ambiguous",
    message?: string,
  ): boolean => {
    const state = options.state();
    if (!state) return false;
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    let requestPresent = false;
    const next = options.mutateState((current) => {
      if (current.pendingInterrupt || !readRequest(mailbox, requestId)) return current;
      requestPresent = true;
      return {
        ...current,
        [acknowledgementField(current)]: {
          requestId,
          accepted,
          ...(code ? { code } : {}),
          ...(message ? { message } : {}),
          acknowledgedAt: Date.now(),
        },
        updatedAt: Date.now(),
      };
    });
    if (requestPresent && next) {
      acknowledgementErrorReported = false;
      return true;
    }
    return false;
  };
  const acknowledgeAndDiscard = (
    requestId: string,
    accepted: boolean,
    ctx: ExtensionContext,
    code?: "busy" | "idle" | "invalid" | "identity" | "delivery" | "incompatible" | "ambiguous",
    message?: string,
  ): void => {
    const state = options.state();
    if (!state) return;
    const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
    const release = options.tryClaimAssignmentLock(mailbox);
    if (!release) return;
    try {
      const current = readAgentState(mailbox);
      if (!current || !options.sameIdentity(current, state)) return;
      if (current.pendingInterrupt?.requestId === requestId) return;
      if (!existsSync(join(mailbox, `request-${requestId}.json`))) return;
      const next = {
        ...current,
        [acknowledgementField(current)]: {
          requestId,
          accepted,
          ...(code ? { code } : {}),
          ...(message ? { message } : {}),
          acknowledgedAt: Date.now(),
        },
        updatedAt: Date.now(),
      };
      writeAgentState(mailbox, next);
      removeRequest(mailbox, requestId);
      options.setState(next);
      acknowledgementErrorReported = false;
    } catch (error) {
      reportAcknowledgementFailure(ctx, error);
    } finally {
      release();
    }
  };
  const pump = (ctx: ExtensionContext): void => {
    const state = options.state();
    if (!options.initialized() || !state) return;
    try {
      const request = readUnacknowledgedRequest(process.env.PI_HERDSMAN_MAILBOX!, state);
      if (!request) {
        requestPumpErrorReported = false;
        acknowledgementErrorReported = false;
        return;
      }
      pi.sendUserMessage(controlMarker(request.requestId), {
        deliverAs: "steer",
      });
    } catch (error) {
      if (!requestPumpErrorReported) {
        requestPumpErrorReported = true;
        options.appendError(ctx, error);
      }
    }
  };
  const eligibleToAsk = (state = options.state()): boolean =>
    !!state &&
    !state.pendingInterrupt &&
    eligibleToNotify(state) &&
    options.allDirectChildrenAskBlocked(state);
  const eligibleToNotify = (state = options.state()): boolean => {
    return (
      !!state?.activeRequestId &&
      !state.pendingAskId &&
      !state.completedRequestId &&
      !options.pendingResult() &&
      !options.pendingStateTransition() &&
      !unacknowledgedRequestExists(process.env.PI_HERDSMAN_MAILBOX!, state)
    );
  };
  const notifyRejectionReason = (state = options.state()): string => {
    if (!state?.activeRequestId) return "no active assignment";
    if (state.completedRequestId || options.pendingResult()) return "assignment is settling";
    if (options.pendingStateTransition()) return "assignment state is settling";
    if (unacknowledgedRequestExists(process.env.PI_HERDSMAN_MAILBOX!, state))
      return "a control request is still pending";
    return "agent state is not eligible";
  };
  const askRejectionReason = (state = options.state()): string => {
    if (!state?.activeRequestId) return "no active assignment";
    if (state.pendingAskId) return "already waiting for an owner reply";
    if (state.completedRequestId || options.pendingResult()) return "assignment is settling";
    if (options.pendingStateTransition()) return "assignment state is settling";
    if (
      state.pendingInterrupt ||
      unacknowledgedRequestExists(process.env.PI_HERDSMAN_MAILBOX!, state)
    )
      return "a control request is still pending";
    if (!options.allDirectChildrenAskBlocked(state)) return "direct agent work is still active";
    return "agent state is not eligible";
  };
  const reportAcknowledgementFailure = (ctx: ExtensionContext, error: unknown) => {
    if (!acknowledgementErrorReported) options.appendError(ctx, error);
    acknowledgementErrorReported = true;
  };
  const reset = () => {
    requestPumpErrorReported = false;
    acknowledgementErrorReported = false;
  };
  return {
    acknowledge,
    acknowledgeAndDiscard,
    pump,
    eligibleToAsk,
    askRejectionReason,
    eligibleToNotify,
    notifyRejectionReason,
    reportAcknowledgementFailure,
    reset,
  };
}

function parseAllowedAgentDefinitions(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS must be a JSON string array");
  }
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
    new Set(value).size !== value.length
  )
    throw new Error(
      "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS must be a JSON array of unique non-empty strings",
    );
  return value;
}

function parseAgentDepth(raw: string | undefined): number {
  // Agents started before depth tracking existed carry no depth and were
  // always root-started, i.e. depth 1.
  if (raw === undefined) return 1;
  if (!/^[1-9][0-9]{0,8}$/.test(raw))
    throw new Error(
      "PI_HERDSMAN_DEPTH must be a positive integer; it is set by the launching Herdsman controller, so restart this Agent from its owner instead of editing the environment",
    );
  return Number(raw);
}

export function agentDepthFromEnv(): number {
  return parseAgentDepth(process.env.PI_HERDSMAN_DEPTH);
}

export function allowedAgentDefinitionsFromEnv(): string[] {
  return parseAllowedAgentDefinitions(process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS);
}

export function managedAgentEnvironmentError(
  paneId = process.env.HERDR_PANE_ID,
  fresh = false,
): string | undefined {
  const e = process.env;
  if (!e.PI_HERDSMAN_MAILBOX) return "PI_HERDSMAN_MAILBOX missing";
  if (!isAbsolute(e.PI_HERDSMAN_MAILBOX)) return "PI_HERDSMAN_MAILBOX is not absolute";
  if (!validId(e.PI_HERDSMAN_RUN_ID)) return "PI_HERDSMAN_RUN_ID invalid";
  if (!validId(e.PI_HERDSMAN_OWNER_SESSION_ID)) return "PI_HERDSMAN_OWNER_SESSION_ID invalid";
  if (!e.PI_HERDSMAN_OWNER_DISPLAY?.trim()) return "PI_HERDSMAN_OWNER_DISPLAY missing";
  if (!e.PI_HERDSMAN_LABEL || !AGENT_LABEL_PATTERN.test(e.PI_HERDSMAN_LABEL))
    return "PI_HERDSMAN_LABEL invalid";
  if (!e.PI_HERDSMAN_WORKSPACE_ID?.trim()) return "PI_HERDSMAN_WORKSPACE_ID missing";
  if (isFreshTerminalScope(e.PI_HERDSMAN_WORKSPACE_ID) !== fresh)
    return "Managed workspace does not match the terminal execution mode";
  if (
    fresh &&
    (!e.PI_HERDSMAN_ROOT_SESSION_ID ||
      freshTerminalRootSessionId(e.PI_HERDSMAN_WORKSPACE_ID) !== e.PI_HERDSMAN_ROOT_SESSION_ID)
  )
    return "Managed workspace does not match the exact root session";
  if (agentMailboxPath(e.PI_HERDSMAN_WORKSPACE_ID, e.PI_HERDSMAN_LABEL) !== e.PI_HERDSMAN_MAILBOX)
    return "PI_HERDSMAN_MAILBOX does not match workspace/label";
  if (!e.PI_HERDSMAN_AGENT_DEFINITION?.trim()) return "PI_HERDSMAN_AGENT_DEFINITION missing";
  if (!paneId?.trim()) return fresh ? "Core terminal address missing" : "HERDR_PANE_ID missing";
  try {
    parseAllowedAgentDefinitions(e.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS);
    parseAgentDepth(e.PI_HERDSMAN_DEPTH);
  } catch (error) {
    return String(error).replace(/^Error: /, "");
  }
  return undefined;
}

export function sessionContextRetired(entries: readonly unknown[], sessionId: string): boolean {
  return entries.some(
    (entry: any) =>
      entry?.type === "custom" &&
      entry.customType === AGENT_CONTEXT_RETIRED_ENTRY &&
      entry.data?.sessionId === sessionId,
  );
}

function sessionRetirementGuidanceVisible(ctx: ExtensionContext, sessionId: string): boolean {
  return buildSessionProjection(ctx.sessionManager.getBranch()).entries.some(
    ({ sourceEntry, messages }: any) =>
      sourceEntry.type === "custom_message" &&
      sourceEntry.customType === AGENT_CONTEXT_RETIRED_ENTRY &&
      sourceEntry.details?.sessionId === sessionId &&
      messages.length > 0,
  );
}

export function registerManagedAgentContextHandlers(
  pi: ExtensionAPI,
  options: {
    contextRetirementEnabled(ctx: ExtensionContext): boolean;
    hasActiveAssignment(): boolean;
    reportConfigError(ctx: ExtensionContext, error: unknown): void;
  },
): void {
  let pendingGuidance: { sessionId: string; content: string } | undefined;
  let queuedGuidanceSessionId: string | undefined;
  let bridgedGuidanceSessionId: string | undefined;
  let reportedConfigError = false;
  const retirementEnabled = (ctx: ExtensionContext) => {
    try {
      return options.contextRetirementEnabled(ctx);
    } catch (error) {
      if (!reportedConfigError) {
        reportedConfigError = true;
        options.reportConfigError(ctx, error);
        ctx.ui.notify(
          "Herdsman configuration error; context retirement remains enabled for safety.",
          "error",
        );
      }
      return true;
    }
  };
  pi.on("session_before_compact", (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    if (event.reason === "manual") return;
    if (!retirementEnabled(ctx)) return;
    if (!options.hasActiveAssignment()) return;

    const sessionId = ctx.sessionManager.getSessionId();
    const entries = ctx.sessionManager.getEntries();
    const retired = sessionContextRetired(entries, sessionId);
    const guided = sessionRetirementGuidanceVisible(ctx, sessionId);
    let guidance: string | undefined;
    if (!retired) pi.appendEntry(AGENT_CONTEXT_RETIRED_ENTRY, { sessionId });
    if (guided) queuedGuidanceSessionId = undefined;
    if (!guided) {
      if (queuedGuidanceSessionId !== sessionId) guidance = CONTEXT_RETIREMENT_INSTRUCTION;
    } else if (event.reason === "overflow") {
      guidance = CONTEXT_RETIREMENT_REMINDER;
    }
    if (guidance) {
      pi.sendMessage(
        {
          customType: AGENT_CONTEXT_RETIRED_ENTRY,
          content: guidance,
          display: false,
          details: { sessionId },
        },
        { triggerTurn: false },
      );
      queuedGuidanceSessionId = sessionId;
    }
    if (event.reason === "threshold") {
      if (!guided && bridgedGuidanceSessionId !== sessionId && !pendingGuidance)
        pendingGuidance = {
          sessionId,
          content: CONTEXT_RETIREMENT_INSTRUCTION,
        };
    } else if (event.reason === "overflow" && event.willRetry) {
      pendingGuidance = {
        sessionId,
        content: guided ? CONTEXT_RETIREMENT_REMINDER : CONTEXT_RETIREMENT_INSTRUCTION,
      };
    }
    if (event.reason === "threshold") return { cancel: true };
  });
  pi.on("session_compact_failed", (event: SessionCompactFailedEvent) => {
    if (event.reason === "overflow") {
      pendingGuidance = undefined;
      queuedGuidanceSessionId = undefined;
      bridgedGuidanceSessionId = undefined;
    }
  });
  pi.on("agent_settled", () => {
    pendingGuidance = undefined;
    queuedGuidanceSessionId = undefined;
    bridgedGuidanceSessionId = undefined;
  });
  pi.on("context", (event: ContextEvent, ctx: ExtensionContext) => {
    const pending = pendingGuidance;
    if (!pending) return;
    pendingGuidance = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    if (
      !retirementEnabled(ctx) ||
      !options.hasActiveAssignment() ||
      sessionId !== pending.sessionId
    )
      return;
    bridgedGuidanceSessionId = sessionId;
    const alreadyVisible = event.messages.some(
      (message: any) =>
        message.role === "custom" &&
        message.customType === AGENT_CONTEXT_RETIRED_ENTRY &&
        message.details?.sessionId === pending.sessionId &&
        contentText(message.content ?? "", "") === pending.content,
    );
    if (alreadyVisible) return;
    return {
      messages: [
        ...event.messages,
        {
          role: "custom",
          customType: AGENT_CONTEXT_RETIRED_ENTRY,
          content: pending.content,
          display: false,
          details: { sessionId: pending.sessionId },
          timestamp: Date.now(),
        },
      ],
    };
  });
  pi.on("tool_call", (event: any, ctx: ExtensionContext) => {
    if (
      !retirementEnabled(ctx) ||
      !options.hasActiveAssignment() ||
      (event.toolName !== "delegate_agent" && event.toolName !== "resume_agent")
    )
      return;
    if (!sessionContextRetired(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()))
      return;
    return {
      block: true,
      reason: "This Agent session is retired. Complete the current work and return a handoff.",
    };
  });
  pi.on("session_before_switch", () => ({ cancel: true }));
  pi.on("session_before_fork", () => ({ cancel: true }));
}

function expectedAgentBuildError(raw: string | boolean | undefined, build: RuntimeBuild) {
  if (raw === undefined) return undefined;
  // Never report the flag contents; only its validated build identity matters.
  const expected = typeof raw === "string" ? parseExpectedBuildArgument(raw) : undefined;
  if (!isRuntimeBuild(expected)) return "Managed Agent launch build is invalid";
  if (!sameRuntimeBuild(build, expected))
    return "Managed Agent launch build differs from the launching supervisor; restart the initiating session.";
  return undefined;
}

export function registerManagedAgentSessionStartHandler(
  pi: ExtensionAPI,
  execution: ReturnType<typeof createManagedAgentExecutionState>,
  options: {
    terminalAdmission?: ManagedTerminalAdmission;
    managedAgentControllerIdentity(ctx: ExtensionContext): ManagedAgentState;
    build: RuntimeBuild;
    delegationEnabled: boolean;
    startControllerSession(): void;
    resetRequestPump(): void;
    resetLeafStatus(): void;
    clearControllerRuntimes(): void;
    setControllerReady(ready: boolean): void;
    beginMetadataSession(): AbortSignal;
    prepareDelegatingRoster(ctx: ExtensionContext): Promise<void>;
    reportMetadata(
      state: ManagedAgentState,
      ctx: ExtensionContext,
      patch: ManagedAgentMetadataPatch,
      reset?: boolean,
    ): void;
    environmentIdentity(ctx: ExtensionContext): ManagedAgentState | undefined;
    getAgentDefinitions(ctx: ExtensionContext): Promise<AgentDefinition[]>;
    sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
    sameDurableState(left: ManagedAgentState, right: ManagedAgentState): boolean;
    claimAssignmentLock(
      mailbox: string,
      operation: string,
      ids: { label?: string; paneId?: string },
    ): () => void;
    recoverControllerRuntimes(ctx: ExtensionContext, signal: AbortSignal): Promise<void>;
    startControllerHealthScanner(ctx: ExtensionContext, signal: AbortSignal): void;
    touchActivity(now?: number, force?: boolean): void;
    pumpRequest(ctx: ExtensionContext): void;
    startLeafStatus(ctx: ExtensionContext): void;
    statusRuntime: ReturnType<typeof createAgentStatusRuntime>;
    appendError(ctx: ExtensionContext, error: unknown): void;
  },
): void {
  let pendingStartup: (() => Promise<void>) | undefined;
  pi.on("session_start", async (event, ctx) => {
    pendingStartup = undefined;
    let verified: ManagedAgentState | undefined;
    let startupBuildError: string | undefined;
    let clearInitialStartupModel: (() => void) | undefined;
    let startupStage: ManagedAgentStartupStage = "definition";
    try {
      options.statusRuntime.prepareSession(ctx);
      options.resetRequestPump();
      options.resetLeafStatus();
      if (options.delegationEnabled) options.clearControllerRuntimes();
      execution.initialized = false;
      options.setControllerReady(false);
      execution.assignment = undefined;
      execution.agentStartedAt = undefined;
      const metadataSignal = options.beginMetadataSession();
      let forceActivityTouch = false;
      execution.agentContext = ctx;
      const candidate = options.environmentIdentity(ctx);
      if (!candidate) throw new Error("invalid agent environment");
      const admission = options.terminalAdmission;
      if (admission && event.reason !== "startup")
        throw new Error("Core only supports a fresh managed startup");
      execution.terminalOwner = undefined;
      const verifyAdmission = () =>
        admission?.verifyChild(ctx, candidate, (owner) =>
          readManagedOwnerStartup(owner, candidate),
        );
      if (admission) await verifyAdmission();
      const definition = process.env.PI_HERDSMAN_AGENT_DEFINITION!;
      const label = candidate.agentLabel;
      // Verify transcript identity without persisting it so refusal can use the existing
      // locked, identity-checked failure publisher without binding a new Agent.
      const unboundSessionId = unboundManagedAgentSessionId(ctx, definition, label);
      const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
      const retainedLaunch =
        event?.reason === "reload" && pi.getFlag(AGENT_EXPECTED_BUILD_FLAG) !== undefined;
      const readVerifiedReloadState = () => {
        const state = readAgentState(mailbox);
        const outcome = readAgentStartupOutcome(mailbox);
        if (
          unboundManagedAgentSessionId(ctx, definition, label) !== undefined ||
          !state ||
          !options.sameIdentity(state, candidate) ||
          outcome?.status !== "ready" ||
          !sameAgentLaunch(outcome, candidate) ||
          state.build === undefined ||
          !sameRuntimeBuild(outcome.build, state.build)
        )
          throw new Error(
            "Cannot reload an unverified managed Agent launch; resume it from its owner.",
          );
        return state;
      };
      if (retainedLaunch) {
        // Pi retains invocation flags across reload. A retained flag cannot start an
        // Agent that never reached readiness, and is not replayed for an exact restore.
        readVerifiedReloadState();
      } else if (event?.reason === "startup") {
        startupBuildError = expectedAgentBuildError(
          pi.getFlag(AGENT_EXPECTED_BUILD_FLAG),
          options.build,
        );
        if (startupBuildError) {
          verified = candidate;
          throw new Error(startupBuildError);
        }
      }
      options.startControllerSession();
      if (unboundSessionId !== undefined)
        pi.appendEntry(AGENT_DEFINITION_ENTRY, { sessionId: unboundSessionId, definition, label });
      if (!retainedLaunch) verified = candidate;
      // Capture the child catalog before roster preparation yields or bootstrap runs.
      let expectedStartupModel: CapturedStartupModelExpectation | undefined;
      if (process.env[EXPECTED_STARTUP_MODEL_ENV] !== undefined) {
        startupStage = "model_restore";
        try {
          const expected = readStartupModelExpectation();
          if (expected)
            expectedStartupModel = captureStartupModelExpectation(ctx.modelRegistry, expected);
        } finally {
          delete process.env[EXPECTED_STARTUP_MODEL_ENV];
        }
        startupStage = "definition";
      }
      if (options.delegationEnabled) await options.prepareDelegatingRoster(ctx);
      // The owner can refresh the same run while roster preparation yields. Adopt the
      // latest exact state and keep the locked check against any subsequent change.
      const existing = retainedLaunch ? readVerifiedReloadState() : readAgentState(mailbox);
      if (admission && existing) throw new Error("Core does not recover managed state");
      verified = candidate;
      if (options.delegationEnabled && !admission) options.statusRuntime.start(ctx);
      if (existing && !options.sameIdentity(existing, candidate))
        throw new Error("agent session identity changed while state existed");
      execution.assignment = candidate;
      if (existing && options.sameIdentity(existing, candidate)) {
        execution.assignment = {
          ...candidate,
          ...existing,
          build: options.build,
          updatedAt: Date.now(),
        };
        forceActivityTouch = !!execution.assignment.activeRequestId;
        if (execution.assignment.activeRequestId && !execution.assignment.pendingAskId) {
          try {
            const result = readResult(mailbox, execution.assignment.activeRequestId);
            if (
              result &&
              result.runId === execution.assignment.runId &&
              result.ownerSessionId === execution.assignment.ownerSessionId &&
              result.workspaceId === execution.assignment.workspaceId &&
              result.agentLabel === execution.assignment.agentLabel &&
              result.paneId === execution.assignment.paneId &&
              result.requestId === execution.assignment.activeRequestId
            ) {
              // Keep unresolved intent intact for authoritative owner result reconciliation.
              if (!execution.assignment.pendingInterrupt) {
                execution.assignment = {
                  ...execution.assignment,
                  activeRequestId: undefined,
                  completedRequestId: result.requestId,
                  lastActivityAt: undefined,
                  updatedAt: Date.now(),
                };
              }
              forceActivityTouch = false;
            } else if (result) {
              options.appendError(
                ctx,
                new Error("active agent result identity did not match state"),
              );
            }
          } catch (error) {
            options.appendError(ctx, error);
          }
        }
      }
      const reservedSessionIsFresh = () =>
        !ctx.sessionManager.getEntries().some((entry) => {
          switch (entry.type) {
            case "message":
              // Pi persists its prompt/tool setup as system messages.
              // Other message roles represent conversational activity;
              // unknown roles fail closed as well.
              return entry.message.role !== "system";
            case "custom_message":
            case "compaction":
            case "branch_summary":
            case "context_edit":
              return true;
            case "thinking_level_change":
            case "model_change":
            case "usage":
            case "custom":
            case "label":
            case "session_info":
              // These pinned Pi session-entry types record setup,
              // extension state, or metadata rather than conversation.
              return false;
            default:
              // Unknown entry types may carry context; fail closed.
              return true;
          }
        });
      let bootstrap = undefined as ReturnType<typeof readAgentBootstrap>;
      if (!existing) {
        startupStage = "definition";
        validateManagedAgentDefinition(await options.getAgentDefinitions(ctx));
        startupStage = "bootstrap";
        bootstrap = readAgentBootstrap(mailbox);
        if (admission && (bootstrap || !reservedSessionIsFresh()))
          throw new Error("Core requires a fresh session without external bootstrap");
        if (bootstrap) {
          if (
            bootstrap.runId !== candidate.runId ||
            bootstrap.ownerSessionId !== candidate.ownerSessionId ||
            bootstrap.workspaceId !== candidate.workspaceId ||
            bootstrap.agentLabel !== candidate.agentLabel
          )
            throw new Error("Managed-agent bootstrap identity mismatch");
          if (!sameRuntimeBuild(options.build, bootstrap.build))
            throw new Error("Managed-agent bootstrap Herdsman build mismatch");
          if (bootstrap.childSessionId) {
            const nativeSessionId = ctx.sessionManager.getSessionId();
            if (
              nativeSessionId !== bootstrap.childSessionId ||
              candidate.piSessionId !== bootstrap.childSessionId
            )
              throw new Error("Managed-agent bootstrap child session identity mismatch");
            if (!reservedSessionIsFresh())
              throw new Error("Managed-agent bootstrap child session is not fresh");
          }
        }
      }
      const finishStartup = async () => {
        if (!execution.assignment) throw new Error("Managed Agent startup state is unavailable");
        const admitted = admission ? await verifyAdmission() : undefined;
        execution.terminalOwner = admitted?.owner;
        startupStage = "mailbox_state";
        const release = options.claimAssignmentLock(mailbox, "session_start", {
          label: execution.assignment.agentLabel,
          paneId: execution.assignment.paneId,
        });
        try {
          const current = readAgentState(mailbox);
          if (admitted && current) throw new Error("Core requires a fresh mailbox");
          if (current && !options.sameIdentity(current, execution.assignment))
            throw new Error("agent session identity changed while state existed");
          if (existing !== undefined && current === undefined)
            throw new Error("agent mailbox disappeared while state existed");
          if (
            existing !== undefined &&
            current !== undefined &&
            !options.sameDurableState(current, existing)
          )
            throw new Error("agent mailbox changed while session start was preparing");
          if (existing === undefined && current !== undefined)
            execution.assignment = {
              ...candidate,
              ...current,
              build: options.build,
              updatedAt: Date.now(),
            };
          writeAgentState(mailbox, execution.assignment);
        } finally {
          release();
        }
        if (options.delegationEnabled) {
          startupStage = "controller_recovery";
          options.managedAgentControllerIdentity(ctx);
          if (!admitted) await options.recoverControllerRuntimes(ctx, metadataSignal);
        }
        if (expectedStartupModel) {
          startupStage = "model_restore";
          assertStartupModel(ctx, expectedStartupModel);
          const manager = ctx.sessionManager;
          const pending = { identity: candidate, expectation: expectedStartupModel };
          pendingStartupModels.set(manager, pending);
          clearInitialStartupModel = () => {
            if (pendingStartupModels.get(manager) === pending) pendingStartupModels.delete(manager);
          };
        }
        if (options.delegationEnabled) options.setControllerReady(true);
        if (execution.assignment.activeRequestId)
          options.touchActivity(Date.now(), forceActivityTouch);
        if (options.delegationEnabled && !admitted)
          options.startControllerHealthScanner(ctx, metadataSignal);
        execution.initialized = true;
        const definition = process.env.PI_HERDSMAN_AGENT_DEFINITION!;
        const label = execution.assignment.agentLabel;
        syncAutomaticSessionName(
          pi,
          ctx,
          definition === label ? label : `${definition} · ${label}`,
        );
        startupStage = "request_observer";
        execution.stopRequestObserver = observeMailbox(
          mailbox,
          (name) => /^request-.*\.json$/.test(name),
          () => options.pumpRequest(ctx),
          (error) => options.appendError(ctx, error),
        );
        options.pumpRequest(ctx);
        if (!admitted && !options.delegationEnabled && ctx.mode === "tui" && ctx.hasUI)
          options.startLeafStatus(ctx);
        startupStage = "metadata";
        const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        const thinking = ctx.thinkingLevel;
        options.reportMetadata(
          execution.assignment,
          ctx,
          {
            activity: null,
            context: null,
            model: model || null,
            thinking: thinking || null,
          },
          true,
        );
        const releaseStartup = options.claimAssignmentLock(mailbox, "session_start", {
          label: candidate.agentLabel,
          paneId: candidate.paneId,
        });
        try {
          const current = readAgentState(mailbox);
          if (!current || !options.sameIdentity(current, candidate))
            throw new Error("agent session identity changed before startup outcome");
          writeAgentStartupOutcome(mailbox, {
            ...admitted?.startupEvidence,
            version: 5,
            build: options.build,
            runId: candidate.runId,
            ownerSessionId: candidate.ownerSessionId,
            workspaceId: candidate.workspaceId,
            agentLabel: candidate.agentLabel,
            paneId: candidate.paneId,
            status: "ready",
          });
        } finally {
          releaseStartup();
        }
      };
      const initializeBootstrap = async (value: NonNullable<typeof bootstrap>) => {
        for (const participant of value.participants) {
          let initializer: (() => void | Promise<void>) | undefined;
          let acceptCount = 0;
          let invalidInitializer = false;
          pi.events.emit(MANAGED_AGENT_BOOTSTRAP_EVENT, {
            protocol: 1,
            phase: "initialize",
            context: ctx,
            agent: candidate.agentLabel,
            participant: { id: participant.id, payload: participant.payload },
            accept(callback: () => void | Promise<void>) {
              acceptCount++;
              if (typeof callback !== "function") invalidInitializer = true;
              else if (acceptCount === 1) initializer = callback;
            },
          });
          if (acceptCount === 0 || invalidInitializer)
            throw new Error(
              `Managed-agent bootstrap participant "${participant.id}" is unavailable or invalid`,
            );
          if (acceptCount > 1)
            throw new Error(
              `Managed-agent bootstrap participant "${participant.id}" has multiple initializers`,
            );
          try {
            await initializer!();
          } catch (error) {
            throw new Error(
              `Managed-agent bootstrap participant "${participant.id}" failed: ${String(error)}`,
              { cause: error },
            );
          }
        }
        removeAgentBootstrap(mailbox);
      };
      if (bootstrap?.participants.length) {
        pendingStartup = async () => {
          try {
            if (
              bootstrap!.childSessionId &&
              ctx.sessionManager.getSessionId() !== bootstrap!.childSessionId
            )
              throw new Error("Managed-agent bootstrap child session identity changed");
            if (bootstrap!.childSessionId && !reservedSessionIsFresh())
              throw new Error("Managed-agent bootstrap child session is not fresh");
            await initializeBootstrap(bootstrap!);
            await finishStartup();
          } catch (error) {
            execution.initialized = false;
            execution.stopRequestObserver?.();
            execution.stopRequestObserver = undefined;
            options.resetRequestPump();
            options.statusRuntime.clear();
            options.setControllerReady(false);
            execution.assignment = undefined;
            clearInitialStartupModel?.();
            if (options.delegationEnabled) options.clearControllerRuntimes();
            options.appendError(ctx, error);
            ctx.ui.notify(`pi_herdsman_state_error: ${String(error)}`, "error");
            try {
              const release = options.claimAssignmentLock(mailbox, "session_start", {
                label: candidate.agentLabel,
                paneId: candidate.paneId,
              });
              try {
                const current = readAgentState(mailbox);
                if (!current || options.sameIdentity(current, candidate))
                  writeAgentStartupOutcome(mailbox, {
                    version: 5,
                    build: options.build,
                    runId: candidate.runId,
                    ownerSessionId: candidate.ownerSessionId,
                    workspaceId: candidate.workspaceId,
                    agentLabel: candidate.agentLabel,
                    paneId: candidate.paneId,
                    status: "failed",
                    error:
                      startupStage === "model_restore"
                        ? String(error).slice(0, 256)
                        : "Managed Agent initialization failed",
                    stage: startupStage,
                  });
              } finally {
                release();
              }
            } catch (publicationError) {
              options.appendError(ctx, publicationError);
            }
          }
        };
        return;
      }
      await finishStartup();
    } catch (error) {
      if (verified) {
        try {
          const mailbox = process.env.PI_HERDSMAN_MAILBOX!;
          const release = options.claimAssignmentLock(mailbox, "session_start", {
            label: verified.agentLabel,
            paneId: verified.paneId,
          });
          try {
            const existing = readAgentState(mailbox);
            if (existsSync(mailbox) && (!existing || options.sameIdentity(existing, verified)))
              writeAgentStartupOutcome(mailbox, {
                version: 5,
                build: options.build,
                runId: verified.runId,
                ownerSessionId: verified.ownerSessionId,
                workspaceId: verified.workspaceId,
                agentLabel: verified.agentLabel,
                paneId: verified.paneId,
                status: "failed",
                error:
                  startupBuildError ??
                  (startupStage === "model_restore"
                    ? String(error).slice(0, 256)
                    : "Managed Agent initialization failed"),
                stage: startupStage,
              });
          } finally {
            release();
          }
        } catch (publicationError) {
          options.appendError(ctx, publicationError);
        }
      }
      execution.initialized = false;
      options.resetRequestPump();
      options.statusRuntime.clear();
      options.setControllerReady(false);
      execution.assignment = undefined;
      clearInitialStartupModel?.();
      if (options.delegationEnabled) options.clearControllerRuntimes();
      options.appendError(ctx, error);
      ctx.ui.notify(`pi_herdsman_state_error: ${String(error)}`, "error");
    }
  });
  pi.on("resources_discover", async () => {
    const pending = pendingStartup;
    pendingStartup = undefined;
    if (pending) await pending();
  });
}
