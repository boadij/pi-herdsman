import { readPeerPolicy } from "../config.ts";
import {
  isHerdrManagerDescriptor,
  listManagerDescriptors,
  readSessionKind,
  sameManagerDescriptor,
} from "../supervision.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  captureSenderEnvironment,
  hasManagerEvidenceSelectors,
  type ManagerEvidence,
} from "./project.ts";

import type {
  ManagerDescriptor,
  ProjectAssignment,
  ProjectMessage,
  ProjectMessageHeader,
  ChiefMessageRecord,
  ChiefMessageKind,
  CoordinatorPresence,
  WorkspaceProvenance,
  SessionRole,
  SenderEnvironment,
  PeerContext,
  PeerRole,
  PeerSource,
  LeadTopologyEvidence,
} from "../supervision.ts";
import {
  projectMessageEnvelope,
  senderEnvironmentAnnotation,
  COORDINATION_INBOX_SCAN_LIMIT,
  listPendingRetirements,
  removePendingRetirement,
  removeProjectMessagesForAssignment,
  mightHaveProjectMessages,
  globalProjectAssignmentSnapshot,
  projectMessageBytes,
  findProjectAssignmentBySession,
  withProjectAssignmentAuthority,
  samePeerLeadAuthority,
  coordinatorPlacementKey,
  uniqueCoordinatorPlacements,
  peerMessageOriginRole,
  peerMessageRecipientRole,
  resolveLeadIndependence,
  resolveActiveManagerPresence,
  peerDeliveryEligibleSync,
  peerEndpointContextSync,
  leadPeerContextFromIndependence,
  managerPeerContextFromPresence,
  scopedPeerWorkspace,
  canMessagePeer,
  isRemoteOrdinaryLead,
  supervisorStateMessage,
} from "../supervision.ts";

import { OperationError } from "../errors.ts";
import {
  includeFanInMessage,
  releaseFanInMessage,
  type DeliveryBudget,
  type DeliveryPhase,
} from "../recipient-fan-in.ts";

import { prepareMessageInput } from "../core.ts";
import { isFreshTerminalScope } from "../mailbox.ts";
import { persistPeerAttachment, persistPeerResultArtifact, isResultBinding } from "../storage.ts";
import { canonicalRefsForSemanticResult, type VerifiedRootOwner } from "../agent-controller.ts";
import {
  uniqueCoordinatorObservation,
  type HerdrRecord,
  type HerdrSessionSnapshot,
} from "../herdr.ts";
import {
  isMessagingProtocol,
  isRuntimeBuild,
  MESSAGING_PROTOCOL,
  messagingProtocolIssue,
  requireMessagingProtocol,
  type RuntimeBuild,
} from "../compatibility.ts";
import type { PeerCorrespondence } from "../peer-correspondence.ts";
import { rememberCoordinatorTarget, resolveCoordinatorTarget } from "../coordinator-target.ts";

import type { MessageFileInput } from "../core.ts";
import type { ResultBinding } from "../storage.ts";

import { createHash, randomUUID } from "node:crypto";

import {
  PeerFederationDisabledError,
  listSavedPeerMachines,
  peerRecoveryRequest,
  listRemotePeerOutbounds,
  readRemotePeerOutbound,
  persistRemotePeerOutbound,
  probePeerEndpoint,
  removeRemotePeerOutbound,
  retargetRemotePeerOutbound,
  remotePeerMessagingIssue,
  resolveRemotePeerOutboundRetry,
  tryClaimRemotePeerOutbound,
  runPeerEndpoint,
  tryPollPeerReplies,
  type RemotePeerSnapshot,
  type SavedPeerMachine,
} from "../peer-transport.ts";
import {
  effectivePeerCorrespondenceRoles,
  peerCorrespondenceBindsDelivery,
  preparePeerCorrespondence,
  assertPeerDataRoot,
  listPeerCorrespondences,
  readPeerCorrespondence,
  queuePeerReply,
  storePeerCorrespondence,
  peerPayloadDigest,
  resolvePeerResultBindings as splitPeerResultBindings,
  updatePeerOriginGeneration,
  updatePeerRecipientGeneration,
  validPeerDisplayText,
} from "../peer-correspondence.ts";

import type { LeadRuntimeState, createLeadRoleTransitions } from "../lead-runtime.ts";

type LeadRoleTransitionRuntime = ReturnType<typeof createLeadRoleTransitions>;

export type LeadCoordinationBaseHost = {
  executionDeliveryBlocked?(): boolean;
  supervisionRuntime: typeof import("../supervision.ts").supervisionRuntime;
  writeLeadCoordinationState: typeof import("../supervision.ts").writeLeadCoordinationState;
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
  peerRuntime: typeof import("../supervision.ts").peerRuntime;
  hasCurrentCoordinatorPresence: typeof import("../supervision.ts").hasCurrentCoordinatorPresence;
  listPeerLeadRecords: typeof import("../supervision.ts").listPeerLeadRecords;
  removePeerLeadRecord: typeof import("../supervision.ts").removePeerLeadRecord;
  acquireProcessLock: typeof import("../lock.ts").acquireProcessLock;
  peerLeadLockPath: typeof import("../supervision.ts").peerLeadLockPath;
  workspacePresentationProvenance(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    workspaceIds: readonly string[],
    workspaceCwds: ReadonlyMap<string, string>,
    signal?: AbortSignal,
    workspaces?: readonly HerdrRecord[],
  ): Promise<ReadonlyMap<string, WorkspaceProvenance>>;
  basename: typeof import("node:path").basename;
  readPeerLeadRecord: typeof import("../supervision.ts").readPeerLeadRecord;
  samePeerLeadRecord: typeof import("../supervision.ts").samePeerLeadRecord;
  writePeerLeadRecord: typeof import("../supervision.ts").writePeerLeadRecord;
  invalidateLeadCoordinationState: typeof import("../supervision.ts").invalidateLeadCoordinationState;
  runHerdr: typeof import("../herdr.ts").runHerdr;
  resolveMessageFiles: typeof import("../agent-controller.ts").resolveMessageFiles;
  managerEvidence?: ManagerEvidence;
  messageLimits(
    ctx: ExtensionContext,
  ): Promise<{ inline: { bytes: number }; mailbox: { bytes: number } }>;
  chiefMessageBytes: typeof import("../supervision.ts").chiefMessageBytes;
  coordinationMessageMaxBytes: number;
  buildSessionProjection: typeof import("@earendil-works/pi-coding-agent").buildSessionProjection;
  contentText: typeof import("@earendil-works/pi-ai").contentText;
  supervisorStateType: string;
  sameManagerDescriptor: typeof import("../supervision.ts").sameManagerDescriptor;
  requireCompatibleBuild: typeof import("../compatibility.ts").requireCompatibleBuild;
  sameRuntimeBuild: typeof import("../compatibility.ts").sameRuntimeBuild;
  samePeerLeadGeneration: typeof import("../supervision.ts").samePeerLeadGeneration;
  writeCoordinationMessage: typeof import("../supervision.ts").writeCoordinationMessage;
  writeChiefMessage: typeof import("../supervision.ts").writeChiefMessage;
  removeChiefMessage: typeof import("../supervision.ts").removeChiefMessage;
  quarantineChiefMessage: typeof import("../supervision.ts").quarantineChiefMessage;
  readLeadCoordinationState: typeof import("../supervision.ts").readLeadCoordinationState;
  matchesExpectedSession: typeof import("../herdr.ts").matchesExpectedSession;
  isPiAgent(agent: HerdrRecord): boolean;
  listProjectAssignments: typeof import("../supervision.ts").listProjectAssignments;
  listProjectMessageHeaders: typeof import("../supervision.ts").listProjectMessageHeaders;
  readProjectMessage: typeof import("../supervision.ts").readProjectMessage;
  removeProjectMessage: typeof import("../supervision.ts").removeProjectMessage;
  readProjectAssignment: typeof import("../supervision.ts").readProjectAssignment;
  importResultBindings: typeof import("../agent-controller.ts").importResultBindings;
  worktreeGroupScope: typeof import("../herdr.ts").worktreeGroupScope;
};

type LeadCoordinationHost = LeadCoordinationBaseHost & {
  withProjectAssignmentLock: LeadRoleTransitionRuntime["withProjectAssignmentLock"];
  pi: ExtensionAPI;
  leadRuntime: LeadRuntimeState;
  processRole: "lead";
  controllerScope: { kind: "root" };
  activeRole(): SessionRole;
  HERDSMAN_BUILD: RuntimeBuild;
  leadInstanceId(): string;
  workspaceId(): string | undefined;
  currentManager: LeadRoleTransitionRuntime["currentManager"];
  currentProjectAssignment(ctx: ExtensionContext): Promise<ProjectAssignment | undefined>;
  currentWorktreeScope: LeadRoleTransitionRuntime["currentWorktreeScope"];
  projectAssignmentForScope: LeadRoleTransitionRuntime["projectAssignmentForScope"];
  resolveEffectiveSupervisor: LeadRoleTransitionRuntime["resolveEffectiveSupervisor"];
  publishProjectMessage: LeadRoleTransitionRuntime["publishProjectMessage"];
  currentChiefAuthority: LeadRoleTransitionRuntime["currentChiefAuthority"];
  currentSupervisor: LeadRoleTransitionRuntime["currentSupervisor"];
};

export function readRootOwners(
  inventory: HerdrSessionSnapshot,
  mailboxes: ReturnType<typeof import("../mailbox.ts").listAgentStates>,
  workspaceId: string,
  dependencies: {
    matchesExpectedSession: (session: unknown, expected: { id: string }) => boolean;
    isPiAgent: (agent: HerdrRecord) => boolean;
    supervisionRuntime: () => unknown;
    readLeadCoordinationState: typeof import("../supervision.ts").readLeadCoordinationState;
    readManagerDescriptor: typeof import("../supervision.ts").readManagerDescriptor;
    readChiefDescriptor: typeof import("../supervision.ts").readChiefDescriptor;
    chiefLeaseIsHeld: typeof import("../supervision.ts").chiefLeaseIsHeld;
  },
): VerifiedRootOwner[] {
  const panes = inventory.panes;
  if (isFreshTerminalScope(workspaceId) || !Array.isArray(panes)) return [];
  const rootOwners: VerifiedRootOwner[] = [];
  let runtime: ReturnType<typeof import("../supervision.ts").supervisionRuntime>;
  try {
    runtime = dependencies.supervisionRuntime() as typeof runtime;
  } catch {
    return [];
  }
  let chief: ReturnType<typeof dependencies.readChiefDescriptor> | undefined;
  let manager: ReturnType<typeof dependencies.readManagerDescriptor>;
  try {
    if (dependencies.chiefLeaseIsHeld(runtime))
      chief = dependencies.readChiefDescriptor(runtime.descriptor);
  } catch {
    /* Unavailable authority remains unknown. */
  }
  try {
    const candidates = listManagerDescriptors(runtime).filter(
      (candidate) => isHerdrManagerDescriptor(candidate) && candidate.workspaceId === workspaceId,
    );
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      const live = dependencies.readManagerDescriptor(runtime, candidate.canonicalRepoKey);
      if (live && sameManagerDescriptor(live, candidate)) manager = live;
    }
  } catch {
    /* Unavailable authority remains unknown. */
  }
  if (manager && "nativeIdentity" in manager) manager = undefined;
  const ownerSessionIds = new Set(
    mailboxes.flatMap(({ state }) =>
      state.workspaceId === workspaceId ? [state.ownerSessionId] : [],
    ),
  );
  for (const ownerSessionId of ownerSessionIds) {
    const ownerAgents = inventory.agents.filter((agent: HerdrRecord) => {
      try {
        return dependencies.matchesExpectedSession(agent?.agent_session, {
          id: ownerSessionId,
        });
      } catch {
        return false;
      }
    });
    if (ownerAgents.length !== 1) continue;
    const ownerAgent = ownerAgents[0];
    if (typeof ownerAgent.pane_id !== "string" || !ownerAgent.pane_id.trim()) continue;
    const ownerPanes = panes.filter(
      (pane: HerdrRecord) =>
        pane?.workspace_id === workspaceId && pane?.pane_id === ownerAgent.pane_id,
    );
    if (
      ownerPanes.length !== 1 ||
      !dependencies.isPiAgent(ownerAgent) ||
      ownerPanes[0]?.agent !== "pi"
    )
      continue;
    const matchesPhysicalOwner = (descriptor: {
      piSessionId: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
    }) =>
      descriptor.piSessionId === ownerSessionId &&
      descriptor.paneId === ownerAgent.pane_id &&
      descriptor.workspaceId === workspaceId &&
      (descriptor.tabId === undefined || descriptor.tabId === ownerAgent.tab_id);
    if (chief?.piSessionId === ownerSessionId) {
      if (matchesPhysicalOwner(chief))
        rootOwners.push({ sessionId: ownerSessionId, role: "chief" });
      continue;
    }
    try {
      const state = dependencies.readLeadCoordinationState(runtime, ownerSessionId);
      if (manager?.piSessionId === ownerSessionId) {
        if (
          matchesPhysicalOwner(manager) &&
          ownerAgent.workspace_id === manager.workspaceId &&
          ownerPanes[0]?.tab_id === manager.tabId &&
          state?.role === "manager"
        )
          rootOwners.push({ sessionId: ownerSessionId, role: "manager" });
        continue;
      }
      if (state && (state.role ?? "lead") === "lead")
        rootOwners.push({ sessionId: ownerSessionId, role: "lead" });
    } catch {
      // Missing or invalid Lead authority stays unknown.
    }
  }
  return rootOwners;
}

export function createLeadCoordinationRuntime(host: LeadCoordinationHost) {
  let leadCoordinationHealthy = true;
  let startupAttestation: import("../supervision.ts").LeadStartupAttestation | undefined;
  let peerPresenceLease: ReturnType<typeof host.acquireProcessLock> | undefined;
  let peerPresenceRecord: CoordinatorPresence | undefined;
  let peerPresenceGeneration = 0;
  let peerPresencePublication = Promise.resolve();
  let coordinationPublication = Promise.resolve();
  const {
    pi,
    leadRuntime,
    processRole,
    controllerScope,
    activeRole,
    HERDSMAN_BUILD,
    supervisionRuntime,
    writeLeadCoordinationState,
    appendDurableError,
    peerRuntime,
    removePeerLeadRecord,
    acquireProcessLock,
    peerLeadLockPath,
    listPeerLeadRecords,
    hasCurrentCoordinatorPresence,
    publishProjectMessage,
    resolveMessageFiles,
    buildSessionProjection,
    contentText,
    supervisorStateType,
    workspacePresentationProvenance,
    basename,
    readPeerLeadRecord,
    samePeerLeadRecord,
    writePeerLeadRecord,
    invalidateLeadCoordinationState,
    currentManager,
    currentWorktreeScope,
    currentSupervisor,
    sameManagerDescriptor,
    sameRuntimeBuild,
    samePeerLeadGeneration,
    writeCoordinationMessage,
    writeChiefMessage,
    readLeadCoordinationState,
    removeChiefMessage,
    quarantineChiefMessage,
    listProjectAssignments,
    listProjectMessageHeaders,
    readProjectMessage,
    removeProjectMessage,
    readProjectAssignment,
    importResultBindings,
  } = host;
  const requireCompatibleBuild: LeadCoordinationHost["requireCompatibleBuild"] =
    host.requireCompatibleBuild;
  const reportedProjectMessageCleanupErrors = new Set<string>();
  const reportedProjectMessageSubmissionErrors = new Set<string>();
  const reportedProjectMessageReadErrors = new Set<string>();
  const projectMessageSubmissions = new Map<string, number>();
  let projectStartupEligibility:
    | { sessionId: string; managerCreatedAt: number; through: number }
    | undefined;
  const reportedRetirementErrors = new Set<string>();
  const retirementCursors = new Map<string, string>();
  const prepareCoordinationInput = async (
    ctx: ExtensionContext,
    text: string,
    files: readonly MessageFileInput[],
    operation: string,
    heading: "Message" | "Reply" | "Question",
    recordForInput: (
      text: string,
      resultBindings: readonly ResultBinding[],
    ) =>
      | number
      | import("../supervision.ts").ChiefMessageRecord
      | import("../supervision.ts").ProjectMessage,
  ) => {
    const limits = await host.messageLimits(ctx);
    return prepareMessageInput(text, files, ctx.cwd, operation, heading, {
      inlineLimitBytes: limits.inline.bytes,
      mailboxLimitBytes: limits.mailbox.bytes,
      requireInline: true,
      serializedBytes: (candidate: string, resultBindings: readonly ResultBinding[]) => {
        const record = recordForInput(candidate, resultBindings);
        return typeof record === "number"
          ? record
          : "repoKey" in record
            ? projectMessageBytes(record)
            : host.chiefMessageBytes(record);
      },
    });
  };
  const persistCoordinatorState = (
    attestation?: import("../supervision.ts").LeadStartupAttestation,
  ): boolean => {
    try {
      if (
        attestation &&
        (!attestation.launchId ||
          controllerScope?.kind !== "root" ||
          leadRuntime.chiefMode !== "inactive" ||
          leadRuntime.roleSuspended ||
          attestation.assignmentId !== leadRuntime.leadContext?.sessionManager.getSessionId() ||
          attestation.generation !== host.leadInstanceId())
      )
        return false;
      pi.appendEntry("pi-herdsman-lead-state", {
        instanceId: host.leadInstanceId(),
      });
      const persisted = persistLeadCoordination(attestation ?? startupAttestation);
      if (persisted && attestation) startupAttestation = attestation;
      return persisted;
    } catch (error) {
      markLeadCoordinationUnhealthy();
      if (leadRuntime.leadContext)
        appendDurableError(pi, leadRuntime.leadContext, "pi_herdsman_state_error", error);
      return false;
    }
  };
  const persistLeadCoordination = (attestation = startupAttestation): boolean => {
    if (
      controllerScope?.kind !== "root" ||
      leadRuntime.chiefMode !== "inactive" ||
      leadRuntime.roleSuspended
    )
      return true;
    const wasHealthy = leadCoordinationHealthy;
    try {
      writeLeadCoordinationState(supervisionRuntime(), {
        version: 1,
        build: HERDSMAN_BUILD,
        messagingProtocol: MESSAGING_PROTOCOL,
        role: activeRole() === "manager" ? "manager" : "lead",
        instanceId: host.leadInstanceId(),
        piSessionId: leadRuntime.leadContext?.sessionManager.getSessionId() ?? "",
        updatedAt: Date.now(),
        ...(attestation &&
        attestation.assignmentId === leadRuntime.leadContext?.sessionManager.getSessionId() &&
        attestation.generation === host.leadInstanceId()
          ? { startupAttestation: attestation }
          : {}),
      });
      leadCoordinationHealthy = true;
      if (!wasHealthy && leadRuntime.leadContext)
        void scheduleCoordinatorPresence(leadRuntime.leadContext);
      return true;
    } catch (error) {
      markLeadCoordinationUnhealthy();
      if (leadRuntime.leadContext)
        appendDurableError(pi, leadRuntime.leadContext, "pi_herdsman_state_error", error);
      return false;
    }
  };
  const removeCoordinatorPresence = (): void => {
    const record = peerPresenceRecord;
    peerPresenceRecord = undefined;
    if (!record) {
      peerPresenceLease?.release();
      peerPresenceLease = undefined;
      return;
    }
    try {
      removePeerLeadRecord(peerRuntime(), record.piSessionId, record);
    } catch (error) {
      if (leadRuntime.leadContext)
        appendDurableError(pi, leadRuntime.leadContext, "pi_herdsman_state_error", error);
    }
    try {
      peerPresenceLease?.release();
    } catch (error) {
      if (leadRuntime.leadContext)
        appendDurableError(pi, leadRuntime.leadContext, "pi_herdsman_state_error", error);
    }
    peerPresenceLease = undefined;
  };
  const markLeadCoordinationUnhealthy = (
    ctx: ExtensionContext | undefined = leadRuntime.leadContext,
  ): void => {
    leadCoordinationHealthy = false;
    startupAttestation = undefined;

    // Invalidate queued publication/enrichment before health can recover.
    ++peerPresenceGeneration;
    removeCoordinatorPresence();

    if (!ctx) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;

    try {
      invalidateLeadCoordinationState(supervisionRuntime(), sessionId, host.leadInstanceId());
    } catch (error) {
      appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
    }
  };
  const publishCoordinatorPresence = async (
    ctx: ExtensionContext,
    expectedGeneration: number,
  ): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    const kind = readSessionKind(ctx.sessionManager.getEntries(), sessionId)?.kind;
    if (!kind) return;
    const instanceId = host.leadInstanceId();
    const expectedSessionPath = ctx.sessionManager.getSessionFile();
    const isCurrent = (): boolean =>
      expectedGeneration === peerPresenceGeneration &&
      !ctx.signal?.aborted &&
      processRole === "lead" &&
      controllerScope.kind === "root" &&
      leadRuntime.chiefMode === "inactive" &&
      !leadRuntime.roleSuspended &&
      leadCoordinationHealthy &&
      ctx.sessionManager.getSessionId() === sessionId &&
      host.leadInstanceId() === instanceId;
    if (!isCurrent()) return;
    const paneId = process.env.HERDR_PANE_ID;
    const tabId = process.env.HERDR_TAB_ID;
    const workspaceId = process.env.HERDR_WORKSPACE_ID;
    const socket = process.env.HERDR_SOCKET_PATH;
    if (!paneId || !tabId || !workspaceId || !socket) return;
    removeCoordinatorPresence();
    const name = pi.getSessionName()?.trim() || ctx.sessionManager.getSessionName()?.trim();
    let lease: ReturnType<typeof acquireProcessLock> | undefined;
    try {
      const runtime = peerRuntime();
      if (!isCurrent()) return;
      lease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
        name: "Lead peer presence",
      });
      if (!isCurrent()) {
        lease.release();
        return;
      }
      const record: CoordinatorPresence = {
        version: 2,
        build: HERDSMAN_BUILD,
        messagingProtocol: MESSAGING_PROTOCOL,
        role: activeRole() === "manager" ? "manager" : "lead",
        sessionKind: kind,
        piSessionId: sessionId,
        instanceId,
        ...(expectedSessionPath ? { expectedSessionPath } : {}),
        paneId,
        tabId,
        workspaceId,
        socket,
        ...(name ? { name } : {}),
        cwd: ctx.cwd,
        claim: lease.claim,
        updatedAt: Date.now(),
      };
      if (!isCurrent()) {
        lease.release();
        return;
      }
      writePeerLeadRecord(runtime, record);
      peerPresenceLease = lease;
      peerPresenceRecord = record;
      void (async () => {
        let group: CoordinatorPresence["group"];
        try {
          const scope = await currentWorktreeScope(ctx);
          if (!isCurrent() || peerPresenceRecord !== record) return;
          if (scope) {
            const assignments = findProjectAssignmentBySession(
              supervisionRuntime(record.socket),
              scope.repoKey,
              sessionId,
            );
            if (assignments.length > 1) return;
            group = {
              repoKey: scope.repoKey,
              primaryWorkspaceId: scope.primaryWorkspaceId,
            };
          } else {
            // group:null is reserved for an explicit not_git_worktree
            // observation; missing workspace/scope evidence stays absent so
            // owner resolvers treat the topology as unknown, never non-Git.
            group = scope === null ? null : undefined;
          }
        } catch {
          group = undefined;
        }
        if (!isCurrent() || peerPresenceRecord !== record) return;
        const verified: CoordinatorPresence = group === undefined ? record : { ...record, group };
        if (group !== undefined) {
          try {
            const current = readPeerLeadRecord(peerRuntime(), sessionId);
            if (!current || !samePeerLeadGeneration(current, record)) return;
            writePeerLeadRecord(peerRuntime(), verified);
            peerPresenceRecord = verified;
          } catch {
            return;
          }
        }
        let provenance: WorkspaceProvenance;
        try {
          provenance =
            (
              await workspacePresentationProvenance(
                pi,
                ctx,
                [workspaceId],
                new Map([[workspaceId, ctx.cwd]]),
                ctx.signal,
              )
            ).get(workspaceId) ?? {};
        } catch {
          return;
        }
        if (!isCurrent() || peerPresenceRecord !== verified) return;
        const workspaceLabel =
          provenance.repoName && provenance.branch
            ? `${provenance.repoName}/${provenance.branch}`
            : (provenance.workspaceLabel ??
              (provenance.workspaceCwd ? basename(provenance.workspaceCwd) : workspaceId));
        const enriched: CoordinatorPresence = {
          ...verified,
          ...(provenance.repoName ? { repo: provenance.repoName } : {}),
          ...(provenance.branch ? { branch: provenance.branch } : {}),
          workspaceLabel,
          updatedAt: Date.now(),
        };
        if (!isCurrent() || peerPresenceRecord !== verified) return;
        try {
          const current = readPeerLeadRecord(peerRuntime(), sessionId);
          if (!current || !samePeerLeadRecord(current, verified)) return;
          if (!isCurrent() || peerPresenceRecord !== verified) return;
          writePeerLeadRecord(peerRuntime(), enriched);
          peerPresenceRecord = enriched;
        } catch (error) {
          if (isCurrent() && peerPresenceRecord === verified)
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        }
      })();
    } catch (error) {
      try {
        lease?.release();
      } catch {}
      peerPresenceLease = undefined;
      appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
    }
  };
  const scheduleCoordinatorPresence = (ctx: ExtensionContext): Promise<void> => {
    const expectedGeneration = peerPresenceGeneration;
    peerPresencePublication = peerPresencePublication
      .catch(() => {})
      .then(() => publishCoordinatorPresence(ctx, expectedGeneration))
      .catch((error) => appendDurableError(pi, ctx, "pi_herdsman_state_error", error));
    return peerPresencePublication;
  };

  const assertCurrentLeadCoordination = (ctx: ExtensionContext): void => {
    if (!leadCoordinationHealthy) {
      throw new Error("Lead coordination state is unavailable");
    }
    const state = readLeadCoordinationState(
      supervisionRuntime(),
      ctx.sessionManager.getSessionId(),
    );
    if (
      !state ||
      state.instanceId !== host.leadInstanceId() ||
      state.piSessionId !== ctx.sessionManager.getSessionId() ||
      !state.build ||
      !sameRuntimeBuild(state.build, HERDSMAN_BUILD) ||
      (state.role ?? "lead") !== (activeRole() === "manager" ? "manager" : "lead")
    )
      throw new Error("Lead coordination state changed; retry the action");
  };

  const leadSupervisorState = async (ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const identity = readSessionKind(ctx.sessionManager.getEntries(), sessionId);
    if (identity?.kind === "managed") {
      try {
        const assignment = await host.currentProjectAssignment(ctx);
        if (!assignment)
          return {
            content:
              "<supervisor_state>\nsupervisor: none\nassignment: unavailable\nguidance: use exact-owner recovery only\n</supervisor_state>",
          };
        try {
          if (await currentManager(ctx, { repoKey: assignment.repoKey }))
            return {
              content:
                "<supervisor_state>\nsupervisor: manager\navailability: available\nproject_messages: retained across Manager turnover\n</supervisor_state>",
              destination: "manager" as const,
            };
        } catch {
          return {
            content:
              "<supervisor_state>\nsupervisor: manager\navailability: unknown\nproject_messages: retained for the Manager role\n</supervisor_state>",
            destination: "manager" as const,
          };
        }
        return {
          content:
            "<supervisor_state>\nsupervisor: manager\navailability: unavailable\nproject_messages: retained for the Manager role\n</supervisor_state>",
          destination: "manager" as const,
        };
      } catch {
        return {
          content:
            "<supervisor_state>\nsupervisor: unverified\nassignment: unavailable\nguidance: use exact-owner recovery only\n</supervisor_state>",
        };
      }
    }
    try {
      const supervisor = await currentSupervisor(ctx, "message");
      if (!supervisor)
        return {
          content:
            "<supervisor_state>\nsupervisor: none\navailability: unavailable\nguidance: continue independently\n</supervisor_state>",
        };
      return "repoKey" in supervisor
        ? {
            content:
              "<supervisor_state>\nsupervisor: manager\navailability: available\n</supervisor_state>",
            destination: "manager" as const,
          }
        : {
            content:
              "<supervisor_state>\nsupervisor: chief\navailability: available\n</supervisor_state>",
            destination: "chief" as const,
          };
    } catch {
      return {
        content:
          "<supervisor_state>\nsupervisor: unverified\navailability: unknown\nguidance: continue independently\n</supervisor_state>",
      };
    }
  };

  const peerObservationInventory = async (ctx: ExtensionContext): Promise<HerdrRecord[]> => {
    try {
      const result = await host.runHerdr(pi, ctx, ["agent", "list"], { signal: ctx.signal });
      return Array.isArray(result?.agents) ? result.agents : [];
    } catch {
      if (ctx.signal?.aborted) throw ctx.signal.reason;
      return [];
    }
  };
  const observedPeer = (record: CoordinatorPresence, inventory: readonly HerdrRecord[]) =>
    // Pi's current Herdr route cannot attest placements on another socket.
    record.socket !== process.env.HERDR_SOCKET_PATH ||
    uniqueCoordinatorObservation(inventory, {
      ...record,
      piSessionFile: record.expectedSessionPath,
    });

  const readLivePeerLead = (sessionId: string): CoordinatorPresence | undefined => {
    const presence = readPeerLeadRecord(peerRuntime(), sessionId);
    if (!presence || !hasCurrentCoordinatorPresence(presence)) return undefined;
    const placement = coordinatorPlacementKey(presence);
    const conflict = listPeerLeadRecords(peerRuntime()).some(
      (other) => other.piSessionId !== sessionId && coordinatorPlacementKey(other) === placement,
    );
    return conflict ? undefined : presence;
  };

  const livePeerLead = async (
    _ctx: ExtensionContext,
    sessionId: string,
  ): Promise<CoordinatorPresence | undefined> => {
    try {
      return readLivePeerLead(sessionId);
    } catch {
      return undefined;
    }
  };
  const currentPeerPresenceValid = (ctx: ExtensionContext): boolean => {
    if (
      leadRuntime.chiefMode !== "inactive" ||
      (leadRuntime.roleSuspended && activeRole() !== "manager") ||
      !leadCoordinationHealthy ||
      !peerPresenceLease ||
      !peerPresenceRecord ||
      peerPresenceRecord.piSessionId !== ctx.sessionManager.getSessionId()
    )
      return false;
    try {
      const current = readLivePeerLead(peerPresenceRecord.piSessionId);
      return !!current && samePeerLeadRecord(current, peerPresenceRecord);
    } catch {
      return false;
    }
  };
  /**
   * Topology lookup for one presence, keeping the three evidence kinds
   * distinct: "live" (queried on this socket just now), "provenance" (the
   * presence is intentionally on another socket, so only its
   * generation-bound published group can be used), and "unavailable" (a
   * same-socket query was required but failed or had no workspace). Only
   * "provenance" may fall back to published group data; "unavailable" is
   * uncertainty that withholds mixed eligibility and defers delivery
   * instead of silently trusting stale provenance.
   */
  type PeerTopologyLookup =
    | { kind: "live"; evidence: LeadTopologyEvidence }
    | { kind: "provenance" }
    | { kind: "unavailable" };
  const fetchPeerTopologyLookup = async (
    record: CoordinatorPresence,
    ctx: ExtensionContext,
    localSession: boolean,
  ): Promise<PeerTopologyLookup> => {
    // Topology can only be queried on this process's own socket. For a
    // presence on another socket, querying here would observe an unrelated
    // workspace that happens to share the id; the owner resolvers fall back
    // to generation-bound provenance instead.
    if (!localSession && record.socket !== (process.env.HERDR_SOCKET_PATH ?? "unknown-socket"))
      return { kind: "provenance" };
    try {
      if (localSession) {
        const scope = await currentWorktreeScope(ctx);
        if (scope === null) return { kind: "live", evidence: { kind: "non_git" } };
        if (scope)
          return {
            kind: "live",
            evidence: {
              kind: "git",
              repoKey: scope.repoKey,
              primaryWorkspaceId: scope.primaryWorkspaceId,
            },
          };
        return { kind: "unavailable" };
      }
      const scope = await host.worktreeGroupScope(pi, ctx, record.workspaceId, ctx.signal);
      if (!scope || !scope.workspaceIds?.includes(record.workspaceId))
        return { kind: "unavailable" };
      return {
        kind: "live",
        evidence: {
          kind: "git",
          repoKey: scope.repoKey,
          primaryWorkspaceId: scope.primaryWorkspaceId,
        },
      };
    } catch (error) {
      if (error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree")
        return { kind: "live", evidence: { kind: "non_git" } };
      return { kind: "unavailable" };
    }
  };
  /** Persisted peerSource shape: decision-time evidence fields never persist. */
  const localPeerSourceFromContext = (context: PeerContext): PeerSource =>
    context.role === "manager"
      ? { role: "manager" }
      : {
          role: "lead",
          socket: context.socket,
          group: context.group,
          managed: context.managed,
        };
  type PeerContextDetailed = {
    context: PeerContext | undefined;
    uncertainty?: string;
    topology?: LeadTopologyEvidence;
  };
  const peerContextDetailed = async (
    record: CoordinatorPresence,
    ctx: ExtensionContext,
    assignmentSnapshot?: Map<string, import("../supervision.ts").GlobalProjectAssignment[]>,
    requireFreshGroup = false,
    // When the counterpart role is known and equals this record's role, the
    // plain same-role context is returned with no mixed-evidence work at
    // all (no topology fetch, no descriptor scans). Template-only callers
    // pass their own role here; authorization decisions pass the actual
    // counterpart role so mixed pairs always enrich.
    counterpartRole?: PeerRole,
  ): Promise<PeerContextDetailed> => {
    const role = record.role ?? "lead";
    if (record.sessionKind !== "ordinary" && record.sessionKind !== "managed")
      return { context: undefined };
    const socket = record.socket;
    const assignments =
      (assignmentSnapshot ?? globalProjectAssignmentSnapshot()).get(record.piSessionId) ?? [];
    if (assignments.length > 1) return { context: undefined };
    const localSession = record.piSessionId === ctx.sessionManager.getSessionId();
    const localSocket = socket === (process.env.HERDR_SOCKET_PATH ?? "unknown-socket");
    const sameSocket = localSession || localSocket;
    if (role === "manager") {
      if (record.sessionKind !== "ordinary" || assignments.length !== 0)
        return { context: undefined };
      const plain: PeerContext = { role: "manager" };
      if (counterpartRole === "manager") return { context: plain };
      const lookup: PeerTopologyLookup = sameSocket
        ? await fetchPeerTopologyLookup(record, ctx, localSession)
        : { kind: "provenance" };
      if (lookup.kind === "unavailable")
        return { context: plain, uncertainty: "topology_unavailable" };
      if (lookup.kind === "live" && lookup.evidence.kind === "non_git")
        return {
          context: plain,
          uncertainty: "topology_conflict",
          topology: lookup.evidence,
        };
      const gitEvidence =
        lookup.kind === "live" && lookup.evidence.kind === "git" ? lookup.evidence : undefined;
      const resolved = resolveActiveManagerPresence(record, {
        topology: gitEvidence,
      });
      const liveTopology = lookup.kind === "live" ? lookup.evidence : undefined;
      if (resolved.kind !== "active")
        return {
          context: plain,
          uncertainty: resolved.kind === "unknown" ? resolved.reason : undefined,
          topology: liveTopology,
        };
      if (
        localSession &&
        (!leadRuntime.managerLease ||
          !sameManagerDescriptor(leadRuntime.managerLease.descriptor, resolved.descriptor))
      )
        return { context: plain, uncertainty: "manager_lease_unbound", topology: liveTopology };
      return {
        context: managerPeerContextFromPresence(resolved) ?? plain,
        topology: liveTopology,
      };
    }
    if (record.sessionKind === "managed" && assignments.length !== 1) return { context: undefined };
    if (record.sessionKind === "ordinary" && assignments.length !== 0)
      return { context: undefined };
    const enrichLead = (
      base: Extract<PeerContext, { role: "lead" }>,
      topology?: LeadTopologyEvidence,
    ): PeerContextDetailed => {
      if (counterpartRole === "lead") return { context: base, topology };
      const resolved = resolveLeadIndependence(
        record,
        new Map([[record.piSessionId, assignments]]),
        { topology },
      );
      return {
        context: leadPeerContextFromIndependence(resolved) ?? base,
        uncertainty: resolved.kind === "unknown" ? resolved.reason : undefined,
        topology,
      };
    };
    if (assignments.length === 0 && !requireFreshGroup) {
      const base: Extract<PeerContext, { role: "lead" }> = {
        role: "lead",
        socket,
        group: record.group ?? null,
        managed: false,
      };
      if (counterpartRole === "lead" || !sameSocket) return enrichLead(base, undefined);
      const lookup = await fetchPeerTopologyLookup(record, ctx, localSession);
      if (lookup.kind === "unavailable")
        return { context: base, uncertainty: "topology_unavailable" };
      return enrichLead(base, lookup.kind === "live" ? lookup.evidence : undefined);
    }
    const scope = localSession
      ? await currentWorktreeScope(ctx)
      : localSocket && (record.group || requireFreshGroup)
        ? await host.worktreeGroupScope(pi, ctx, record.workspaceId, ctx.signal)
        : undefined;
    // Same-socket peers are checked against live Herdr topology. For another
    // socket, only its generation-bound published group and socket-scoped
    // assignment store are available; Pi has no socket override primitive.
    const group = scope
      ? {
          repoKey: scope.repoKey,
          primaryWorkspaceId: scope.primaryWorkspaceId,
        }
      : !localSession && !localSocket && !requireFreshGroup
        ? record.group
        : undefined;
    if (group === undefined) return { context: undefined };
    if (scope && !scope.workspaceIds.includes(record.workspaceId)) return { context: undefined };
    if (
      record.group &&
      (!group ||
        group.repoKey !== record.group.repoKey ||
        group.primaryWorkspaceId !== record.group.primaryWorkspaceId)
    )
      return { context: undefined };
    const assignment = assignments[0];
    if (
      assignment &&
      (!group ||
        assignment.assignment.repoKey !== group.repoKey ||
        assignment.socketHash !== createHash("sha256").update(socket).digest("hex"))
    )
      return { context: undefined };
    const topologyEvidence: LeadTopologyEvidence | undefined = scope
      ? { kind: "git", repoKey: scope.repoKey, primaryWorkspaceId: scope.primaryWorkspaceId }
      : localSession && scope === null
        ? { kind: "non_git" }
        : undefined;
    return enrichLead(
      {
        role: "lead",
        socket,
        group,
        managed: !!assignment,
      },
      topologyEvidence,
    );
  };
  const peerContext = async (
    record: CoordinatorPresence,
    ctx: ExtensionContext,
    assignmentSnapshot?: Map<string, import("../supervision.ts").GlobalProjectAssignment[]>,
    requireFreshGroup = false,
    counterpartRole?: PeerRole,
  ): Promise<PeerContext | undefined> =>
    (await peerContextDetailed(record, ctx, assignmentSnapshot, requireFreshGroup, counterpartRole))
      .context;
  const authorizePeerRecord = async (
    record: ChiefMessageRecord,
    ctx: ExtensionContext,
  ): Promise<boolean> => {
    if (
      leadRuntime.chiefMode !== "inactive" ||
      record.kind !== "peer_message" ||
      messagingProtocolIssue(HERDSMAN_BUILD, record) ||
      (record.exactBuildRequired &&
        (!record.build || !sameRuntimeBuild(HERDSMAN_BUILD, record.build))) ||
      record.toSessionId !== ctx.sessionManager.getSessionId() ||
      record.fromSessionId === record.toSessionId ||
      record.leadSessionId !== record.fromSessionId
    )
      return false;
    if (
      leadRuntime.controllerRole === "manager" &&
      (!leadRuntime.managerLease ||
        (await currentManager(ctx))?.leaseId !== leadRuntime.managerLease.descriptor.leaseId)
    )
      return false;
    const originRole = peerMessageOriginRole(record);
    const recipientRole = peerMessageRecipientRole(record);
    if (!originRole || !recipientRole || recipientRole !== activeRole()) return false;
    const target = await livePeerLead(ctx, record.toSessionId);
    if (!target) throw new Error("Peer presence is temporarily unavailable");
    if (
      messagingProtocolIssue(HERDSMAN_BUILD, target) ||
      (record.build &&
        !sameRuntimeBuild(HERDSMAN_BUILD, record.build) &&
        target.messagingProtocol !== MESSAGING_PROTOCOL) ||
      (target.role ?? "lead") !== recipientRole ||
      target.piSessionId !== record.toSessionId
    )
      return false;
    const source = record.peerSource;
    if (source?.role === "lead" && "remoteOrdinary" in source) {
      if (originRole !== "lead") return false;
      if (recipientRole === "lead") {
        const assignments = globalProjectAssignmentSnapshot();
        return (
          isRemoteOrdinaryLead(target, assignments) &&
          target.piSessionId === ctx.sessionManager.getSessionId()
        );
      }
      // Mixed federated acceptance: the accepted sender may be offline, so
      // delivery matches the exact correspondence binding and this
      // Manager's current descriptor-bound authority instead of requiring
      // the sender to be live. No staff rerouting is involved. The binding
      // covers both the incoming Lead -> Manager request and a pulled
      // one-way Lead reply over a Manager-origin correspondence.
      const recipientDetailed = await peerContextDetailed(
        target,
        ctx,
        undefined,
        false,
        originRole,
      );
      if (recipientDetailed.uncertainty)
        throw new Error("Peer presence is temporarily unavailable");
      if (!recipientDetailed.context) return false;
      return peerDeliveryEligibleSync({
        record,
        recipient: target,
        assignments: globalProjectAssignmentSnapshot(),
        correspondenceBound: listPeerCorrespondences().some((item) =>
          peerCorrespondenceBindsDelivery(item, {
            fromSessionId: record.fromSessionId,
            toSessionId: record.toSessionId,
            messagingProtocol: record.messagingProtocol,
            originRole,
            recipientRole,
          }),
        ),
        topologies: {
          managerGit:
            recipientDetailed.topology?.kind === "git" ? recipientDetailed.topology : undefined,
        },
        managerLeaseDescriptor: leadRuntime.managerLease?.descriptor,
      });
    }
    if (!source || source.role !== originRole) return false;
    const assignmentSnapshot =
      source.role === "lead" ? globalProjectAssignmentSnapshot() : undefined;
    const sourceAssignments = assignmentSnapshot?.get(record.fromSessionId) ?? [];
    if (
      source.role === "lead" &&
      (source.managed
        ? sourceAssignments.length !== 1 ||
          sourceAssignments[0].assignment.repoKey !== source.group?.repoKey ||
          sourceAssignments[0].socketHash !==
            createHash("sha256").update(source.socket).digest("hex")
        : sourceAssignments.length !== 0)
    )
      return false;
    if (originRole !== recipientRole && source.role === "lead" && source.managed) return false;
    const targetAssignments = assignmentSnapshot?.get(target.piSessionId) ?? [];
    const recipientDetailed = await peerContextDetailed(
      target,
      ctx,
      assignmentSnapshot,
      source.role === "lead" && (source.managed || targetAssignments.length > 0),
      originRole,
    );
    const recipientContext = recipientDetailed.context;
    if (!recipientContext) return false;
    if (originRole === recipientRole) return canMessagePeer(source, recipientContext);
    // Mixed delivery on uncertain evidence defers instead of rejecting:
    // the inbox quarantines a false result but retries a thrown one.
    if (recipientDetailed.uncertainty) throw new Error("Peer presence is temporarily unavailable");
    // Mixed delivery: current recipient eligibility is always rechecked. A
    // live sender must still match the retained generation and re-resolve;
    // an offline accepted sender is matched against the retained authorized
    // source and the assignment snapshot above, never simply trusted. The
    // eligibility predicate itself is the shared synchronous decision.
    let senderPresence: CoordinatorPresence | undefined;
    try {
      senderPresence = await livePeerLead(ctx, record.fromSessionId);
    } catch {
      senderPresence = undefined;
    }
    let senderDetailed: PeerContextDetailed | undefined;
    if (senderPresence) {
      if (
        (senderPresence.role ?? "lead") !== originRole ||
        senderPresence.claim.id !== record.leaseId ||
        !senderPresence.build ||
        !record.build ||
        !sameRuntimeBuild(senderPresence.build, record.build) ||
        messagingProtocolIssue(HERDSMAN_BUILD, senderPresence)
      )
        return false;
      try {
        senderDetailed = await peerContextDetailed(
          senderPresence,
          ctx,
          assignmentSnapshot,
          originRole === "lead" && sourceAssignments.length > 0,
          recipientRole,
        );
        if (senderDetailed.uncertainty) throw new Error("Peer presence is temporarily unavailable");
      } catch {
        throw new Error("Peer presence is temporarily unavailable");
      }
    }
    const managerTopology =
      originRole === "manager" ? senderDetailed?.topology : recipientDetailed.topology;
    return peerDeliveryEligibleSync({
      record,
      recipient: target,
      sender: senderPresence,
      assignments: assignmentSnapshot ?? globalProjectAssignmentSnapshot(),
      correspondenceBound: false,
      topologies: {
        lead: originRole === "lead" ? senderDetailed?.topology : recipientDetailed.topology,
        managerGit: managerTopology?.kind === "git" ? managerTopology : undefined,
      },
      managerLeaseDescriptor:
        recipientRole === "manager"
          ? leadRuntime.managerLease?.descriptor
          : originRole === "manager" &&
              senderPresence?.piSessionId === ctx.sessionManager.getSessionId()
            ? leadRuntime.managerLease?.descriptor
            : undefined,
    });
  };
  const queuePeerRecord = async (
    text: string,
    targetSessionId: string,
    ctx: ExtensionContext,
    expectedSender: CoordinatorPresence,
    expectedTarget: CoordinatorPresence,
    recordId = randomUUID(),
    createdAt = Date.now(),
    resultBindings: readonly ResultBinding[] = [],
    verifyEvidence?: () => void,
    capturedEnvironment?: SenderEnvironment | null,
  ): Promise<ChiefMessageRecord> => {
    if (
      controllerScope?.kind !== "root" ||
      leadRuntime.chiefMode !== "inactive" ||
      leadRuntime.roleSuspended
    )
      throw new Error("Peer is unavailable in this role");
    if (
      leadRuntime.controllerRole === "manager" &&
      (!leadRuntime.managerLease ||
        (await currentManager(ctx))?.leaseId !== leadRuntime.managerLease.descriptor.leaseId)
    )
      throw new Error("Manager lease is no longer active");
    if (
      expectedSender.piSessionId !== ctx.sessionManager.getSessionId() ||
      expectedTarget.piSessionId !== targetSessionId ||
      expectedSender.piSessionId === expectedTarget.piSessionId
    )
      throw new Error("Peer sender or target is invalid");
    let sender: CoordinatorPresence | undefined;
    let target: CoordinatorPresence | undefined;
    try {
      sender = readLivePeerLead(expectedSender.piSessionId);
      target = readLivePeerLead(expectedTarget.piSessionId);
    } catch {
      throw new Error("Peer target was not found or is no longer a live same-role peer");
    }
    if (
      !sender ||
      !target ||
      !samePeerLeadGeneration(sender, expectedSender) ||
      !samePeerLeadGeneration(target, expectedTarget) ||
      (sender.role ?? "lead") !== activeRole() ||
      ((target.role ?? "lead") !== "lead" && (target.role ?? "lead") !== "manager")
    )
      throw new Error("Peer sender or target changed before the message was queued");
    const contextSnapshot =
      (sender.role ?? "lead") === "manager" && (target.role ?? "lead") === "manager"
        ? undefined
        : globalProjectAssignmentSnapshot();
    const senderAssignments = contextSnapshot?.get(sender.piSessionId) ?? [];
    const targetAssignments = contextSnapshot?.get(target.piSessionId) ?? [];
    const requireFreshGroup = senderAssignments.length > 0 || targetAssignments.length > 0;
    let senderContext = await peerContext(
      sender,
      ctx,
      contextSnapshot,
      requireFreshGroup,
      target.role ?? "lead",
    );
    let targetContext = await peerContext(
      target,
      ctx,
      contextSnapshot,
      requireFreshGroup,
      sender.role ?? "lead",
    );
    if (!senderContext || !targetContext || !canMessagePeer(senderContext, targetContext))
      throw new Error(
        "Peer is unavailable or outside the permitted project scope. Run `list_peers` again.",
      );
    requireCompatibleBuild(
      HERDSMAN_BUILD,
      sender.build,
      "peer_message",
      `local peer presence ${sender.piSessionId}`,
    );
    if (verifyEvidence)
      requireCompatibleBuild(HERDSMAN_BUILD, target.build, "peer_message", target.piSessionId);
    requireMessagingProtocol(HERDSMAN_BUILD, target, "peer_message", `peer ${target.piSessionId}`);
    const senderEnvironment =
      capturedEnvironment === undefined
        ? await captureSenderEnvironment(host.pi, ctx)
        : capturedEnvironment;
    const record: ChiefMessageRecord = {
      version: 2,
      build: HERDSMAN_BUILD,
      messagingProtocol: MESSAGING_PROTOCOL,
      ...(verifyEvidence ? { exactBuildRequired: true } : {}),
      id: recordId,
      leaseId: sender.claim.id,
      kind: "peer_message",
      fromSessionId: sender.piSessionId,
      toSessionId: target.piSessionId,
      leadSessionId: sender.piSessionId,
      peerSource: localPeerSourceFromContext(senderContext),
      recipientRole: targetContext.role,
      text,
      ...(senderEnvironment ? { senderEnvironment } : {}),
      ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
      createdAt,
    };
    const inventory = [sender, target].some((peer) => peer.socket === process.env.HERDR_SOCKET_PATH)
      ? await peerObservationInventory(ctx)
      : [];
    // Mixed-role commit re-resolves owner evidence synchronously under the
    // assignment authority lock below; topology gathering stays async here,
    // before the lock, keyed to the same presence generations.
    let leadTopologyEvidence: LeadTopologyEvidence | undefined;
    let managerTopologyEvidence: Extract<LeadTopologyEvidence, { kind: "git" }> | undefined;
    let mixedTopologyUnavailable = false;
    if (senderContext.role !== targetContext.role) {
      const leadPeer = senderContext.role === "lead" ? sender : target;
      const managerPeer = senderContext.role === "manager" ? sender : target;
      const leadLookup = await fetchPeerTopologyLookup(
        leadPeer,
        ctx,
        leadPeer.piSessionId === ctx.sessionManager.getSessionId(),
      );
      leadTopologyEvidence = leadLookup.kind === "live" ? leadLookup.evidence : undefined;
      if (leadLookup.kind === "unavailable") mixedTopologyUnavailable = true;
      const managerLookup = await fetchPeerTopologyLookup(
        managerPeer,
        ctx,
        managerPeer.piSessionId === ctx.sessionManager.getSessionId(),
      );
      managerTopologyEvidence =
        managerLookup.kind === "live" && managerLookup.evidence.kind === "git"
          ? managerLookup.evidence
          : undefined;
      if (
        managerLookup.kind === "unavailable" ||
        (managerLookup.kind === "live" && managerLookup.evidence.kind === "non_git")
      )
        mixedTopologyUnavailable = true;
    }
    const publish = (
      snapshot?: Map<string, import("../supervision.ts").GlobalProjectAssignment[]>,
    ) => {
      const currentSender = readLivePeerLead(sender.piSessionId);
      const currentTarget = readLivePeerLead(target.piSessionId);
      const stillCurrent = (peer: CoordinatorPresence, context: typeof senderContext) => {
        // Managers are globally eligible peers; ProjectAssignment only
        // classifies Lead scope and is not a Manager authorization gate.
        if (context.role === "manager") return true;
        if (!snapshot) return false;
        const matches = snapshot.get(peer.piSessionId) ?? [];
        if (matches.length > 1 || !!matches.length !== context.managed) return false;
        if (!matches.length) return true;
        return (
          !!context.group &&
          matches[0].assignment.repoKey === context.group.repoKey &&
          matches[0].socketHash === createHash("sha256").update(peer.socket).digest("hex")
        );
      };
      const mixedStillAuthorized = (): boolean => {
        if (senderContext.role === targetContext.role) return true;
        if (mixedTopologyUnavailable) return false;
        if (!snapshot || !currentSender || !currentTarget) return false;
        const managerPeer = senderContext.role === "manager" ? currentSender : currentTarget;
        if (
          managerPeer.piSessionId === ctx.sessionManager.getSessionId() &&
          !leadRuntime.managerLease
        )
          return false;
        return peerDeliveryEligibleSync({
          record,
          recipient: currentTarget,
          sender: currentSender,
          assignments: snapshot,
          correspondenceBound: false,
          topologies: { lead: leadTopologyEvidence, managerGit: managerTopologyEvidence },
          managerLeaseDescriptor:
            managerPeer.piSessionId === ctx.sessionManager.getSessionId()
              ? leadRuntime.managerLease?.descriptor
              : undefined,
        });
      };
      if (
        !currentSender ||
        !currentTarget ||
        !samePeerLeadAuthority(currentSender, sender) ||
        !samePeerLeadAuthority(currentTarget, target) ||
        !observedPeer(currentSender, inventory) ||
        !observedPeer(currentTarget, inventory) ||
        !stillCurrent(sender, senderContext) ||
        !stillCurrent(target, targetContext) ||
        !canMessagePeer(senderContext, targetContext) ||
        !mixedStillAuthorized()
      )
        throw new Error("Peer assignment changed before the message was queued");
      verifyEvidence?.();
      requireLocalPeerCommunication();
      writeCoordinationMessage(record, peerRuntime());
      return record;
    };
    return !verifyEvidence && senderContext.role === "manager" && targetContext.role === "manager"
      ? publish()
      : withProjectAssignmentAuthority(publish);
  };

  const queueChiefRecord = async (
    kind: ChiefMessageKind,
    text: string,
    ctx: ExtensionContext,
    recordId?: string,
    createdAt = Date.now(),
    runtimeOverride?: ReturnType<typeof supervisionRuntime>,
    expectedSupervisor?: { piSessionId: string; leaseId: string },
    resultBindings: readonly ResultBinding[] = [],
    verifyEvidence?: () => void,
    capturedEnvironment?: SenderEnvironment | null,
  ): Promise<ChiefMessageRecord> => {
    const managerLeaseId = leadRuntime.managerLease?.descriptor.leaseId;
    const requiresManagerLease =
      leadRuntime.controllerRole === "manager" || kind === "manager_message";
    if (kind === "manager_message" && activeRole() !== "manager")
      throw new Error("Manager role is no longer active");
    if (kind === "manager_message" && !managerLeaseId)
      throw new Error("Manager lease is no longer active");
    const assertManagerLease = async () => {
      if (
        requiresManagerLease &&
        (!managerLeaseId ||
          leadRuntime.managerLease?.descriptor.leaseId !== managerLeaseId ||
          (await currentManager(ctx))?.leaseId !== managerLeaseId ||
          leadRuntime.managerLease?.descriptor.leaseId !== managerLeaseId)
      )
        throw new Error("Manager lease is no longer active");
    };
    assertCurrentLeadCoordination(ctx);
    await assertManagerLease();
    const chief = await currentSupervisor(ctx, verifyEvidence ? "strict" : "message");
    if (!chief) throw new Error("No active supervisor is available");
    requireMessagingProtocol(HERDSMAN_BUILD, chief, kind, "supervisor");
    if (
      expectedSupervisor &&
      (chief.piSessionId !== expectedSupervisor.piSessionId ||
        chief.leaseId !== expectedSupervisor.leaseId)
    )
      throw new Error("Supervisor authority is no longer active");
    const leadSessionId = ctx.sessionManager.getSessionId();
    if (chief.piSessionId === leadSessionId) throw new Error("Supervisor target is invalid");
    const senderEnvironment =
      capturedEnvironment === undefined
        ? await captureSenderEnvironment(host.pi, ctx)
        : capturedEnvironment;
    const record: ChiefMessageRecord = {
      version: 2,
      build: HERDSMAN_BUILD,
      messagingProtocol: MESSAGING_PROTOCOL,
      ...(verifyEvidence ? { exactBuildRequired: true } : {}),
      id: recordId ?? randomUUID(),
      leaseId: kind === "manager_message" ? managerLeaseId! : chief.leaseId,
      kind,
      fromSessionId: leadSessionId,
      toSessionId: chief.piSessionId,
      leadSessionId,
      text,
      ...(senderEnvironment ? { senderEnvironment } : {}),
      ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
      createdAt,
    };
    // Revalidate the descriptor and its live pane immediately before the
    // filesystem write. The earlier check only discovered a target.
    const freshChief = await currentSupervisor(ctx, verifyEvidence ? "strict" : "message");
    assertCurrentLeadCoordination(ctx);
    await assertManagerLease();
    if (
      !freshChief ||
      freshChief.leaseId !== chief.leaseId ||
      (expectedSupervisor &&
        (freshChief.piSessionId !== expectedSupervisor.piSessionId ||
          freshChief.leaseId !== expectedSupervisor.leaseId)) ||
      record.toSessionId !== freshChief.piSessionId
    )
      throw new Error("Supervisor target changed before the message was queued");
    requireMessagingProtocol(HERDSMAN_BUILD, freshChief, kind, "supervisor");
    if (verifyEvidence)
      requireCompatibleBuild(HERDSMAN_BUILD, freshChief.build, kind, "supervisor");
    const runtime = runtimeOverride ?? supervisionRuntime();
    if (verifyEvidence)
      withProjectAssignmentAuthority(() => {
        verifyEvidence();
        writeChiefMessage(record, runtime);
      });
    else writeChiefMessage(record, runtime);
    try {
      assertCurrentLeadCoordination(ctx);
    } catch (error) {
      // The post-write coordination check failed. Do not leave a stranded
      // message that can be delivered under a state it was not queued for.
      try {
        removeChiefMessage(runtime, record.toSessionId, record.id, record);
      } catch (cleanupError) {
        // The coordination state is already invalid, so quarantine before
        // surfacing the failure. This prevents retry from using the failed
        // write as a stranded intent.
        markLeadCoordinationUnhealthy(ctx);
        appendDurableError(pi, ctx, "pi_herdsman_state_error", cleanupError);
        try {
          quarantineChiefMessage(runtime, record.toSessionId, record.id);
        } catch (quarantineError) {
          appendDurableError(pi, ctx, "pi_herdsman_state_error", quarantineError);
        }
      }
      throw error;
    }
    return record;
  };
  const enterCoordinationPublication = async (): Promise<() => void> => {
    const previous = coordinationPublication;
    let release!: () => void;
    coordinationPublication = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  };
  const latestCustomMessageText = (
    ctx: ExtensionContext,
    customType: string,
  ): string | undefined => {
    const entry = [...buildSessionProjection(ctx.sessionManager.getBranch()).entries]
      .reverse()
      .find(
        (candidate: any) =>
          candidate.sourceEntry.type === "custom_message" &&
          candidate.sourceEntry.customType === customType &&
          candidate.messages.length > 0,
      );
    const message = entry?.messages[0];
    return message?.role === "custom" && message.customType === customType
      ? contentText(message.content, "")
      : undefined;
  };
  const prepareLeadSupervisorStateMessage = async (ctx: ExtensionContext) => {
    const view = await leadSupervisorState(ctx);
    return {
      destination: view.destination,
      message: supervisorStateMessage(
        supervisorStateType,
        view.content,
        latestCustomMessageText(ctx, supervisorStateType),
      ),
    };
  };
  type PeerOperation =
    | { action: "list" }
    | { action: "message"; target: string; message: string; files?: string[] };
  type RemoteDiagnostic = {
    machine?: string;
    reason:
      | "machine_list_failed"
      | "herdr_not_reachable"
      | "probe_failed"
      | "federation_disabled"
      | "messaging_protocol_unsupported"
      | "messaging_protocol_unverified"
      | "eligibility_unverified";
    peer?: string;
  };
  const maxRemoteDiagnostics = 20;
  const remotePeerRoutes = new Map<
    string,
    {
      machine: SavedPeerMachine;
      dataRoot: string;
      claimId: string;
      role: "manager" | "lead";
    }
  >();
  const ambiguousRemoteSessions = new Set<string>();
  const lastPeerCorrespondenceErrors = new Map<string, string>();
  const matchesReturnRecipient = (
    correspondence: PeerCorrespondence,
    recipient: CoordinatorPresence,
  ) => {
    const roles = effectivePeerCorrespondenceRoles(correspondence);
    return (
      !!roles &&
      roles.recipientRole === (recipient.role ?? "lead") &&
      !correspondence.finalized &&
      (correspondence.messagingProtocol === undefined ||
        correspondence.messagingProtocol === MESSAGING_PROTOCOL) &&
      correspondence.recipientSession === recipient.piSessionId &&
      correspondence.recipientGeneration === recipient.claim.id
    );
  };
  let latestPeerDiscovery = 0;
  // Refusals must also invalidate observations staged by overlapping lists.
  const discoveryRefusals = new Set<Set<string>>();
  let remoteRouteGeneration = 0;
  const peerPolicy = () => {
    const policy = readPeerPolicy();
    if (!policy.remote) {
      ++remoteRouteGeneration;
      remotePeerRoutes.clear();
      ambiguousRemoteSessions.clear();
    }
    return policy;
  };
  const requireLocalPeerCommunication = (): void => {
    if (!peerPolicy().local) throw new Error("Peer communication is disabled in Herdsman settings");
  };
  const requireFederation = (): void => {
    if (!peerPolicy().remote) throw new PeerFederationDisabledError();
  };
  const forgetMachineRoutes = (machine: SavedPeerMachine): void => {
    for (const refused of discoveryRefusals) refused.add(machine.id);
    for (const [session, route] of remotePeerRoutes)
      if (route.machine.id === machine.id) remotePeerRoutes.delete(session);
  };

  const deliverRemoteOutbound = async (
    machine: SavedPeerMachine,
    id: string,
    envelope: string,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    try {
      requireFederation();
      const receipt = JSON.parse(await runPeerEndpoint(machine, "accept", envelope, signal)) as {
        accepted?: unknown;
        id?: unknown;
      };
      if (receipt.accepted !== true || receipt.id !== id) return false;
      removeRemotePeerOutbound(id);
      return true;
    } catch (error) {
      if (error instanceof PeerFederationDisabledError) throw error;
      return false;
    }
  };
  const executeSupervisorMessage = async (
    destination: "manager" | "chief",
    _id: string,
    raw: unknown,
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) => {
    const structuredError = (
      category: "invalid_request" | "target_not_found" | "internal_failure",
      message: string,
    ) =>
      new OperationError({
        category,
        message,
        operation: `message_${destination}`,
        rollbackOccurred: false,
        retryAttempted: false,
      });
    const boundaryError = (error: unknown): OperationError => {
      if (error instanceof OperationError) throw error;
      if (error instanceof Error && error.name === "AbortError") throw error;
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = structuredError("internal_failure", message);
      Object.defineProperty(wrapped, "cause", { value: error });
      return wrapped;
    };
    if (controllerScope.kind !== "root" || leadRuntime.chiefMode !== "inactive")
      throw structuredError("invalid_request", "Chief is available only to ordinary leads");
    const params = raw as { message: string; files?: readonly string[] };
    if (typeof params.message !== "string" || !params.message.trim())
      throw structuredError("invalid_request", "Message must contain non-whitespace text");
    if (!leadCoordinationHealthy)
      throw structuredError("internal_failure", "Lead coordination state is unavailable");
    let record: ChiefMessageRecord | undefined;
    const releaseCoordinationPublication = await enterCoordinationPublication();
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const identity = readSessionKind(ctx.sessionManager.getEntries(), sessionId);
      if (!identity) throw structuredError("internal_failure", "Session identity is unavailable");
      if (identity.kind === "managed" && activeRole() !== "lead")
        throw structuredError(
          "internal_failure",
          "Managed Lead cannot use ordinary supervisor routing",
        );
      let assignment: ProjectAssignment | undefined;
      if (identity.kind === "managed" && activeRole() === "lead") {
        try {
          assignment = await host.currentProjectAssignment(ctx);
        } catch (error) {
          throw boundaryError(error);
        }
        if (!assignment)
          throw structuredError("internal_failure", "Managed project assignment is unavailable");
      }
      let actualDestination: "manager" | "chief" | undefined;
      let expectedSupervisor: { piSessionId: string; leaseId: string } | undefined;
      if (assignment) actualDestination = "manager";
      else if (activeRole() === "manager") actualDestination = "chief";
      else {
        let supervisor;
        try {
          // currentSupervisor() resolves ordinary Leads against the verified
          // local repository scope, not potentially stale inherited workspace
          // topology. Derive both role and recipient from that same authority.
          supervisor = await currentSupervisor(ctx, "message");
        } catch (error) {
          throw boundaryError(error);
        }
        if (supervisor) {
          expectedSupervisor = supervisor;
          actualDestination = "repoKey" in supervisor ? "manager" : "chief";
        }
      }
      if (actualDestination !== destination)
        throw structuredError(
          "invalid_request",
          "Supervisor relationship changed; retry with the current tool",
        );
      if (assignment) {
        const files = resolveMessageFiles(ctx, params.files, `message_${destination}`);
        let published: ProjectMessage | undefined;
        try {
          published = await publishProjectMessage(
            ctx,
            assignment,
            params.message,
            files,
            `message_${destination}`,
            undefined,
            "supervisor_message",
            signal,
          );
        } catch (error) {
          throw boundaryError(error);
        }
        if (!published)
          throw structuredError(
            "invalid_request",
            "Project assignment changed before message publication",
          );
        return {
          content: [
            {
              type: "text",
              text: `Project message saved for Manager (${published.id}).`,
            },
          ],
          details: { id: published.id, branch: assignment.branch },
        };
      }
      const chief = await currentSupervisor(ctx, "message");
      if (!chief) throw structuredError("target_not_found", "No active supervisor is available");
      if (
        expectedSupervisor &&
        (chief.piSessionId !== expectedSupervisor.piSessionId ||
          chief.leaseId !== expectedSupervisor.leaseId)
      )
        throw structuredError(
          "invalid_request",
          "Supervisor relationship changed; retry with the current tool",
        );
      const kind = activeRole() === "manager" ? "manager_message" : "lead_message";
      const expectedManagerLeaseId =
        kind === "manager_message" ? leadRuntime.managerLease?.descriptor.leaseId : undefined;
      if (kind === "manager_message" && !expectedManagerLeaseId)
        throw structuredError("internal_failure", "Manager lease is no longer active");
      const recordId = randomUUID();
      const createdAt = Date.now();
      const evidenceScope = hasManagerEvidenceSelectors(params.files ?? [])
        ? await host.managerEvidence?.(ctx, params.files ?? [])
        : undefined;
      const senderEnvironment = await captureSenderEnvironment(host.pi, ctx);
      const prepared = await prepareCoordinationInput(
        ctx,
        params.message,
        resolveMessageFiles(
          ctx,
          params.files,
          `message_${destination}`,
          evidenceScope?.retained,
          evidenceScope?.roots,
        ),
        `message_${destination}`,
        "Message",
        (candidate, resultBindings) => ({
          version: 2,
          build: HERDSMAN_BUILD,
          messagingProtocol: MESSAGING_PROTOCOL,
          ...(evidenceScope ? { exactBuildRequired: true } : {}),
          id: recordId,
          leaseId: kind === "manager_message" ? expectedManagerLeaseId! : chief.leaseId,
          kind,
          fromSessionId: ctx.sessionManager.getSessionId(),
          toSessionId: chief.piSessionId,
          leadSessionId: ctx.sessionManager.getSessionId(),
          text: candidate,
          ...(senderEnvironment ? { senderEnvironment } : {}),
          ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
          createdAt,
        }),
      );
      const queue = async () => {
        const currentKind = activeRole() === "manager" ? "manager_message" : "lead_message";
        if (currentKind !== kind)
          throw new Error("Coordinator role changed before the message was queued");
        if (
          kind === "manager_message" &&
          leadRuntime.managerLease?.descriptor.leaseId !== expectedManagerLeaseId
        )
          throw new Error("Manager lease is no longer active");
        record = await queueChiefRecord(
          kind,
          prepared.text,
          ctx,
          recordId,
          createdAt,
          undefined,
          expectedSupervisor ?? {
            piSessionId: chief.piSessionId,
            leaseId: chief.leaseId,
          },
          prepared.resultBindings,
          evidenceScope?.verify,
          senderEnvironment ?? null,
        );
      };
      if (evidenceScope) await evidenceScope.revalidate(queue);
      else await queue();
    } catch (error) {
      try {
        if (record)
          try {
            removeChiefMessage(supervisionRuntime(), record.toSessionId, record.id, record);
          } catch (cleanupError) {
            markLeadCoordinationUnhealthy(ctx);
            try {
              quarantineChiefMessage(supervisionRuntime(), record.toSessionId, record.id);
            } catch (quarantineError) {
              appendDurableError(pi, ctx, "pi_herdsman_state_error", quarantineError);
            }
            appendDurableError(pi, ctx, "pi_herdsman_state_error", cleanupError);
          }
      } catch (cleanupError) {
        appendDurableError(pi, ctx, "pi_herdsman_state_error", cleanupError);
      }
      throw error;
    } finally {
      releaseCoordinationPublication();
    }
    if (!record) throw new Error("Supervisor message was not queued");
    return {
      content: [
        {
          type: "text",
          text: `Message queued for ${destination} (${record.id}).`,
        },
      ],
      details: { id: record.id },
    };
  };
  const resolvePeerResultBindings = (
    ctx: ExtensionContext,
    bindings: readonly ResultBinding[],
  ): { bindings: ResultBinding[]; conflicts: ResultBinding[] } => {
    return splitPeerResultBindings(bindings, (ref) =>
      canonicalRefsForSemanticResult(ctx.sessionManager.getBranch(), ref, "peer_message"),
    );
  };
  const describePeerResultConflicts = (conflicts: readonly ResultBinding[]): string =>
    conflicts.length
      ? `\n\nSemantic result reference conflict; use the immutable local artifact reference instead:\n${conflicts
          .map((binding) => `${binding.ref} → ${binding.canonicalRef}`)
          .join("\n")}`
      : "";

  const peerRoleAvailable = () =>
    controllerScope.kind === "root" &&
    leadRuntime.chiefMode === "inactive" &&
    !leadRuntime.roleSuspended;

  const verifyPeerRole = async (ctx: ExtensionContext) => {
    if (!peerRoleAvailable()) throw new Error("Peer is unavailable in this role");
    if (
      leadRuntime.controllerRole === "manager" &&
      (!leadRuntime.managerLease ||
        (await currentManager(ctx))?.leaseId !== leadRuntime.managerLease.descriptor.leaseId)
    )
      throw new Error("Manager lease is no longer active");
  };

  const peerOperation = (ctx: ExtensionContext, signal?: AbortSignal) => {
    const self = ctx.sessionManager.getSessionId();
    const role = activeRole();
    const presenceGeneration = peerPresenceGeneration;
    const sameCoordinator = () =>
      peerRoleAvailable() &&
      ctx.sessionManager.getSessionId() === self &&
      activeRole() === role &&
      presenceGeneration === peerPresenceGeneration;
    const current = () => !signal?.aborted && !ctx.signal?.aborted && sameCoordinator();
    return { self, role, current, sameCoordinator };
  };

  const verifyPeerEligibility = async (
    ctx: ExtensionContext,
    { self, role }: ReturnType<typeof peerOperation>,
  ) => {
    await verifyPeerRole(ctx);
    requireLocalPeerCommunication();
    await peerPresencePublication;
    const assignmentSnapshot = role === "manager" ? undefined : globalProjectAssignmentSnapshot();
    const own = await livePeerLead(ctx, self);
    const ownDetailed: PeerContextDetailed = own
      ? await peerContextDetailed(
          own,
          ctx,
          assignmentSnapshot,
          (assignmentSnapshot?.get(self)?.length ?? 0) > 0,
        )
      : { context: undefined };
    const ownContext = ownDetailed.context;
    if (!own || !ownContext || ownContext.role !== role)
      throw new Error("Peer eligibility could not be verified; retry list_peers.");
    const remoteDiscoveryEligible =
      peerPolicy().remote &&
      (role === "manager" ||
        (role === "lead" &&
          assignmentSnapshot !== undefined &&
          isRemoteOrdinaryLead(own, assignmentSnapshot)));
    return { own, ownContext, ownDetailed, assignmentSnapshot, remoteDiscoveryEligible };
  };

  const outstandingCorrespondences = (self: string, role: ReturnType<typeof activeRole>) =>
    listPeerCorrespondences().filter((item) => {
      const roles = effectivePeerCorrespondenceRoles(item);
      // Exact session-role pairing: a session counts only in the role the
      // correspondence binds it in, never via the counterpart's role.
      return (
        !!roles &&
        !item.finalized &&
        (item.messagingProtocol === undefined || item.messagingProtocol === MESSAGING_PROTOCOL) &&
        ((roles.originRole === role && item.originSession === self) ||
          (roles.recipientRole === role && item.recipientSession === self))
      );
    });

  const repairPeerRecipients = (
    correspondences: PeerCorrespondence[],
    own: CoordinatorPresence,
  ) => {
    const self = own.piSessionId;
    for (const correspondence of correspondences) {
      const roles = effectivePeerCorrespondenceRoles(correspondence);
      if (
        !!roles &&
        roles.recipientRole === (own.role ?? "lead") &&
        !correspondence.finalized &&
        correspondence.recipientSession === self &&
        correspondence.recipientGeneration !== own.claim.id
      ) {
        updatePeerRecipientGeneration(
          correspondence.id,
          correspondence.capability,
          self,
          correspondence.recipientGeneration,
          own.claim.id,
        );
        correspondence.recipientGeneration = own.claim.id;
      }
    }
  };

  const reconcileMachine = async (
    machine: SavedPeerMachine,
    snapshot: RemotePeerSnapshot,
    own: CoordinatorPresence,
    outbounds: ReturnType<typeof listRemotePeerOutbounds>,
    originating: PeerCorrespondence[],
    ctx: ExtensionContext,
    allowed: () => boolean,
    signal?: AbortSignal,
    ownDetailed?: PeerContextDetailed,
  ) => {
    const self = own.piSessionId;
    // Exact local-endpoint eligibility for retransmission, recovery, and
    // reply commit: the origin session must still be bound in its own
    // role, and mixed origins must still carry owner-verified eligibility
    // on current evidence. Accepted-status cleanup below runs before this
    // gate; uncertainty or revocation preserves pending work untouched.
    // Live topology is fetched lazily on the first mixed operation only;
    // same-role reconciliation never pays for it.
    let ownLookupCache: PeerTopologyLookup | undefined;
    const ownLookup = async () =>
      (ownLookupCache ??= await fetchPeerTopologyLookup(own, ctx, true));
    const syncOriginStillEligible = (
      roles: { originRole: PeerRole; recipientRole: PeerRole },
      topologyEvidence?: LeadTopologyEvidence,
    ) => {
      let currentOwn: CoordinatorPresence | undefined;
      try {
        currentOwn = readLivePeerLead(own.piSessionId);
      } catch {
        return false;
      }
      if (
        !currentOwn ||
        currentOwn.claim.id !== own.claim.id ||
        (currentOwn.role ?? "lead") !== (own.role ?? "lead")
      )
        return false;
      if (roles.originRole === roles.recipientRole) return true;
      if (leadRuntime.controllerRole === "manager" && !leadRuntime.managerLease) return false;
      let eligible = false;
      withProjectAssignmentAuthority((assignments) => {
        eligible = !!peerEndpointContextSync(currentOwn, assignments, {
          topology: topologyEvidence,
          managerLeaseDescriptor:
            leadRuntime.controllerRole === "manager"
              ? leadRuntime.managerLease?.descriptor
              : undefined,
        });
      });
      return eligible;
    };
    const originCommitAllowed = async (roles: {
      originRole: PeerRole;
      recipientRole: PeerRole;
    }) => {
      if ((own.role ?? "lead") !== roles.originRole) return false;
      if (roles.originRole === roles.recipientRole) return syncOriginStillEligible(roles);
      const lookup = await ownLookup();
      if (ownDetailed?.uncertainty || lookup.kind === "unavailable") return false;
      const context = ownDetailed?.context;
      const flagged =
        context?.role === "lead"
          ? context.independentLead === true
          : context?.role === "manager"
            ? context.activeManager === true
            : false;
      if (!flagged) return false;
      return syncOriginStillEligible(roles, lookup.kind === "live" ? lookup.evidence : undefined);
    };
    for (const candidate of outbounds) {
      if (!allowed()) break;
      if (
        candidate.machine.id !== machine.id ||
        candidate.session !== self ||
        candidate.dataRoot !== snapshot.dataRoot
      )
        continue;
      const releaseOutbound = tryClaimRemotePeerOutbound(candidate.id);
      if (!releaseOutbound) {
        continue;
      }
      try {
        const outbound = readRemotePeerOutbound(candidate.id);
        if (
          !outbound ||
          outbound.machine.id !== machine.id ||
          outbound.session !== self ||
          outbound.claimId !== candidate.claimId ||
          outbound.recipientSession !== candidate.recipientSession ||
          outbound.digest !== candidate.digest ||
          outbound.dataRoot !== candidate.dataRoot ||
          outbound.dataRoot !== snapshot.dataRoot
        )
          continue;
        let envelope = outbound.envelope;
        const status = JSON.parse(
          await runPeerEndpoint(
            machine,
            "status",
            JSON.stringify({
              id: outbound.id,
              originSession: outbound.session,
              recipientSession: outbound.recipientSession,
              digest: outbound.digest,
              expectedDataRoot: outbound.dataRoot,
            }),
            signal,
          ),
        ) as {
          dataRoot?: unknown;
          id?: unknown;
          digest?: unknown;
          status?: unknown;
        };
        const retry = resolveRemotePeerOutboundRetry(outbound, status, snapshot);
        if (retry.kind === "accepted") {
          removeRemotePeerOutbound(outbound.id);
          continue;
        }
        if (retry.kind !== "retry") continue;
        if (!allowed()) break;
        const retryParsed: unknown = JSON.parse(retry.envelope);
        const retryCorrespondence =
          retryParsed && typeof retryParsed === "object"
            ? (retryParsed as { correspondence?: unknown }).correspondence
            : undefined;
        if (!retryCorrespondence || typeof retryCorrespondence !== "object") continue;
        const retryRecord = (retryParsed as { record?: ChiefMessageRecord }).record;
        const retryRecipients = snapshot.peers.filter(
          (peer) => peer.piSessionId === outbound.recipientSession,
        );
        if (
          !retryRecord ||
          !isRuntimeBuild(retryRecord.build) ||
          retryRecipients.length !== 1 ||
          (retryCorrespondence as PeerCorrespondence).messagingProtocol !==
            retryRecord.messagingProtocol ||
          remotePeerMessagingIssue(retryRecord.build, snapshot, retryRecipients[0]!) ||
          ((retryRecord.exactBuildRequired || retryRecord.messagingProtocol === undefined) &&
            (!isRuntimeBuild(retryRecipients[0]!.build) ||
              !sameRuntimeBuild(retryRecord.build, retryRecipients[0]!.build as RuntimeBuild))) ||
          messagingProtocolIssue(HERDSMAN_BUILD, retryRecord)
        )
          continue;
        const envelopeRoles = effectivePeerCorrespondenceRoles(
          retryCorrespondence as PeerCorrespondence,
        );
        if (!envelopeRoles || !(await originCommitAllowed(envelopeRoles))) continue;
        if (retry.envelope !== envelope) {
          envelope = retry.envelope;
          retargetRemotePeerOutbound(
            outbound.id,
            outbound.digest,
            outbound.recipientSession,
            envelope,
          );
        }
        await deliverRemoteOutbound(machine, outbound.id, envelope, signal);
      } catch (error) {
        if (error instanceof PeerFederationDisabledError) throw error;
        // Keep ambiguous acceptance durable; retry status on a later reconciliation.
      } finally {
        releaseOutbound();
      }
    }
    for (const candidate of originating) {
      if (!allowed()) break;
      const candidateRoles = effectivePeerCorrespondenceRoles(candidate);
      if (
        !candidateRoles ||
        candidate.originSession !== self ||
        candidateRoles.originRole !== activeRole()
      )
        continue;
      const remote = snapshot.peers.find(
        (peer) =>
          peer.role === candidateRoles.recipientRole &&
          (candidateRoles.recipientRole !== "lead" ||
            (snapshot.ordinaryLeadsComplete === true && peer.sessionKind === "ordinary")) &&
          peer.piSessionId === candidate.recipientSession &&
          (candidateRoles.originRole === candidateRoles.recipientRole ||
            (candidateRoles.recipientRole === "lead"
              ? peer.independentLead === true
              : peer.activeManager === true)),
      );
      if (
        !remote ||
        !isRuntimeBuild(remote.build) ||
        remotePeerMessagingIssue(HERDSMAN_BUILD, snapshot, remote)
      )
        continue;
      if (
        candidate.messagingProtocol === undefined &&
        (!isRuntimeBuild(remote.build) || !sameRuntimeBuild(HERDSMAN_BUILD, remote.build))
      )
        continue;
      const correspondence = (() => {
        try {
          return readPeerCorrespondence(candidate.id);
        } catch {
          return undefined;
        }
      })();
      if (!correspondence) continue;
      try {
        const correspondenceRoles = effectivePeerCorrespondenceRoles(correspondence);
        if (
          !correspondenceRoles ||
          correspondenceRoles.originRole !== candidateRoles.originRole ||
          correspondenceRoles.recipientRole !== candidateRoles.recipientRole ||
          correspondence.finalized ||
          correspondence.messagingProtocol !== candidate.messagingProtocol ||
          correspondence.capability !== candidate.capability ||
          correspondence.acceptanceId !== candidate.acceptanceId ||
          correspondence.originSession !== candidate.originSession ||
          correspondence.recipientSession !== candidate.recipientSession
        )
          continue;
        if (!(await originCommitAllowed(correspondenceRoles))) continue;
        if (remote.claim.id !== correspondence.recipientGeneration) {
          const recovery = JSON.parse(
            await runPeerEndpoint(
              machine,
              "recover-recipient",
              JSON.stringify({
                id: correspondence.id,
                expectedDataRoot: snapshot.dataRoot,
                capability: correspondence.capability,
                originRole: correspondenceRoles.originRole,
                recipientRole: correspondenceRoles.recipientRole,
                originSession: correspondence.originSession,
                originGeneration: correspondence.originGeneration,
                recipientSession: correspondence.recipientSession,
                recipientGeneration: correspondence.recipientGeneration,
                newRecipientGeneration: remote.claim.id,
              }),
              signal,
            ),
          ) as { recovered?: unknown };
          if (recovery.recovered !== true) continue;
          updatePeerRecipientGeneration(
            correspondence.id,
            correspondence.capability,
            correspondence.recipientSession,
            correspondence.recipientGeneration,
            remote.claim.id,
          );
          correspondence.recipientGeneration = remote.claim.id;
        }
        if (!allowed()) break;
        if (correspondence.originGeneration !== own.claim.id) {
          const recovery = JSON.parse(
            await runPeerEndpoint(
              machine,
              "recover",
              peerRecoveryRequest(
                {
                  id: correspondence.id,
                  capability: correspondence.capability,
                  originRole: correspondenceRoles.originRole,
                  recipientRole: correspondenceRoles.recipientRole,
                  originSession: correspondence.originSession,
                  originGeneration: own.claim.id,
                  previousOriginGeneration: correspondence.originGeneration,
                  recipientSession: correspondence.recipientSession,
                  recipientGeneration: correspondence.recipientGeneration,
                },
                snapshot.dataRoot,
              ),
              signal,
            ),
          ) as { recovered?: unknown };
          if (recovery.recovered !== true) continue;
          updatePeerOriginGeneration(
            correspondence.id,
            correspondence.capability,
            self,
            correspondence.originGeneration,
            own.claim.id,
          );
          correspondence.originGeneration = own.claim.id;
        }
        // Recovery was asynchronous: eligibility may have been revoked
        // while it was in flight. Recheck before polling so a revoked
        // origin neither fetches nor commits replies this round.
        if (!(await originCommitAllowed(correspondenceRoles))) continue;
        const request = JSON.stringify({
          id: correspondence.id,
          expectedDataRoot: snapshot.dataRoot,
          capability: correspondence.capability,
          originRole: correspondenceRoles.originRole,
          recipientRole: correspondenceRoles.recipientRole,
          originSession: correspondence.originSession,
          originGeneration: correspondence.originGeneration,
          recipientSession: correspondence.recipientSession,
          recipientGeneration: correspondence.recipientGeneration,
        });
        if (!allowed()) break;
        const polled = await tryPollPeerReplies(() =>
          runPeerEndpoint(machine, "poll", request, signal),
        );
        if (polled === undefined) continue;
        const response = JSON.parse(polled) as {
          dataRoot?: unknown;
          hasReplies?: unknown;
          replies?: Array<{
            id?: unknown;
            digest?: unknown;
            text?: unknown;
            attachments?: unknown;
            resultBindings?: unknown;
            createdAt?: unknown;
            acknowledged?: unknown;
          }>;
        };
        if (!Array.isArray(response.replies)) throw new Error("invalid remote peer reply batch");
        if (typeof response.dataRoot !== "string")
          throw new Error("peer reply endpoint omitted its data root");
        assertPeerDataRoot(response.dataRoot, snapshot.dataRoot);
        for (const reply of response.replies) {
          if (!allowed()) break;
          // Poll was asynchronous: recheck before any attachment or
          // artifact file is written for this reply.
          if (!(await originCommitAllowed(correspondenceRoles))) break;
          if (
            typeof reply.id !== "string" ||
            typeof reply.text !== "string" ||
            typeof reply.digest !== "string" ||
            typeof reply.createdAt !== "number" ||
            !Number.isFinite(reply.createdAt) ||
            (reply.attachments !== undefined && !Array.isArray(reply.attachments)) ||
            (reply.resultBindings !== undefined &&
              (!Array.isArray(reply.resultBindings) ||
                !reply.resultBindings.every(isResultBinding))) ||
            peerPayloadDigest({
              text: reply.text,
              ...(correspondence.messagingProtocol !== undefined
                ? { messagingProtocol: correspondence.messagingProtocol }
                : {}),
              ...(reply.attachments?.length ? { attachments: reply.attachments } : {}),
              ...(Array.isArray(reply.resultBindings)
                ? { resultBindings: reply.resultBindings }
                : {}),
            }) !== reply.digest
          )
            throw new Error("invalid remote peer reply");
          let replyText = reply.text;
          const receivedRefs: string[] = [];
          for (const rawAttachment of (reply.attachments ?? []) as Array<{
            name?: unknown;
            ref?: unknown;
            marker?: unknown;
            text?: unknown;
            sha256?: unknown;
          }>) {
            if (
              typeof rawAttachment.name !== "string" ||
              typeof rawAttachment.marker !== "string" ||
              typeof rawAttachment.text !== "string" ||
              typeof rawAttachment.sha256 !== "string" ||
              createHash("sha256").update(rawAttachment.text, "utf8").digest("hex") !==
                rawAttachment.sha256
            )
              throw new Error("invalid remote reply attachment");
            const markerIndex = replyText.indexOf(rawAttachment.marker);
            if (markerIndex < 0 || replyText.indexOf(rawAttachment.marker, markerIndex + 1) !== -1)
              throw new Error("reply attachment marker is ambiguous");
            replyText =
              replyText.slice(0, markerIndex) +
              rawAttachment.text +
              replyText.slice(markerIndex + rawAttachment.marker.length);
            const binding = Array.isArray(reply.resultBindings)
              ? (reply.resultBindings as ResultBinding[]).find(
                  (item) => item.ref === rawAttachment.ref,
                )
              : undefined;
            const localPath = binding
              ? persistPeerResultArtifact(binding.canonicalRef, rawAttachment.text)
              : persistPeerAttachment(rawAttachment.name, rawAttachment.text);
            receivedRefs.push(
              `${rawAttachment.name}: ${binding ? `${binding.ref} (canonical ${binding.canonicalRef})` : localPath}`,
            );
          }
          const resultBindings = Array.isArray(reply.resultBindings)
            ? (reply.resultBindings as ResultBinding[])
            : [];
          const resolution = resolvePeerResultBindings(ctx, resultBindings);
          replyText += describePeerResultConflicts(resolution.conflicts);
          if (!(await originCommitAllowed(correspondenceRoles))) break;
          const record: ChiefMessageRecord = {
            version: 2,
            build: remote.build,
            ...(correspondence.messagingProtocol !== undefined
              ? { messagingProtocol: correspondence.messagingProtocol }
              : {}),
            id: reply.id,
            leaseId: correspondence.recipientGeneration,
            kind: "peer_message",
            fromSessionId: correspondence.recipientSession,
            toSessionId: self,
            leadSessionId: correspondence.recipientSession,
            peerSource:
              correspondenceRoles.recipientRole === "lead"
                ? { role: "lead", remoteOrdinary: true }
                : { role: "manager" },
            recipientRole: correspondenceRoles.originRole,
            text: `${replyText}${receivedRefs.length ? `\n\nForwardable received files:\n${receivedRefs.join("\n")}` : ""}`,
            ...(resolution.bindings.length ? { resultBindings: resolution.bindings } : {}),
            createdAt: reply.createdAt,
          };
          requireFederation();
          writeCoordinationMessage(record, peerRuntime());
          importResultBindings(pi, ctx, resolution.bindings, "peer.reply");
          const ack = JSON.parse(
            await runPeerEndpoint(
              machine,
              "ack",
              JSON.stringify({
                ...JSON.parse(request),
                replyId: reply.id,
              }),
              signal,
            ),
          ) as { acknowledged?: unknown };
          if (ack.acknowledged !== true)
            throw new Error("remote peer reply acknowledgement failed");
        }
        // A reply is progress, not route retirement. Keep the verified
        // Manager-pair correspondence until explicit retirement.
        lastPeerCorrespondenceErrors.delete(correspondence.id);
      } catch (error) {
        if (error instanceof PeerFederationDisabledError) throw error;
        if (signal?.aborted) break;
        const message = error instanceof Error ? error.message : String(error);
        if (lastPeerCorrespondenceErrors.get(correspondence.id) !== message) {
          try {
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
            lastPeerCorrespondenceErrors.set(correspondence.id, message);
          } catch {
            // One diagnostic failure must not block other correspondences.
          }
        }
      }
    }
  };

  const visitRemotePeerMachines = async (
    ctx: ExtensionContext,
    allowed: () => boolean,
    reconcile: (machine: SavedPeerMachine, snapshot: RemotePeerSnapshot) => Promise<void>,
    signal: AbortSignal | undefined,
    discovery?: {
      listed(machines: SavedPeerMachine[] | undefined): void;
      unreachable(machine: SavedPeerMachine): void;
      observed(machine: SavedPeerMachine, snapshot: RemotePeerSnapshot): void;
      refused(machine: SavedPeerMachine): void;
      probeFailed(machine: SavedPeerMachine): void;
    },
  ) => {
    let machines: SavedPeerMachine[];
    try {
      machines = await listSavedPeerMachines(signal);
    } catch {
      discovery?.listed(undefined);
      return;
    }
    discovery?.listed(machines);
    for (const machine of machines) {
      if (!allowed()) break;
      if (!machine.reachable) {
        discovery?.unreachable(machine);
        continue;
      }
      let identityEstablished = false;
      try {
        const snapshot = await probePeerEndpoint(machine, signal);
        if (!allowed()) break;
        identityEstablished = true;
        discovery?.observed(machine, snapshot);
        await reconcile(machine, snapshot);
      } catch (error) {
        if (error instanceof PeerFederationDisabledError) {
          forgetMachineRoutes(machine);
          discovery?.refused(machine);
        } else if (identityEstablished) {
          appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        } else {
          discovery?.probeFailed(machine);
        }
      }
    }
  };

  const reconcileRemotePeers = async (ctx: ExtensionContext, signal?: AbortSignal) => {
    const operation = peerOperation(ctx, signal);
    const { self, role, current } = operation;
    if (!peerPolicy().remote || !current() || (role !== "manager" && role !== "lead")) return;

    const outbounds = listRemotePeerOutbounds().filter((item) => item.session === self);
    const correspondences = outstandingCorrespondences(self, role);
    if (!outbounds.length && !correspondences.length) return;

    const routeGeneration = remoteRouteGeneration;
    const allowed = () =>
      peerPolicy().remote && routeGeneration === remoteRouteGeneration && current();
    try {
      const { own, ownDetailed, remoteDiscoveryEligible } = await verifyPeerEligibility(
        ctx,
        operation,
      );
      if (!allowed() || own.role !== role) return;
      repairPeerRecipients(correspondences, own);
      const originating = correspondences.filter((item) => item.originSession === self);
      if (!remoteDiscoveryEligible || (!outbounds.length && !originating.length)) return;
      await visitRemotePeerMachines(
        ctx,
        allowed,
        (machine, snapshot) =>
          reconcileMachine(
            machine,
            snapshot,
            own,
            outbounds,
            originating,
            ctx,
            allowed,
            signal,
            ownDetailed,
          ),
        signal,
      );
    } catch (error) {
      if (peerPolicy().local) throw error;
    }
  };

  const discoverPeers = async (ctx: ExtensionContext, signal?: AbortSignal) => {
    const operation = peerOperation(ctx, signal);
    const { self, role, current, sameCoordinator } = operation;
    const { own, ownContext, ownDetailed, assignmentSnapshot, remoteDiscoveryEligible } =
      await verifyPeerEligibility(ctx, operation);
    if (!current()) throw new Error("Peer discovery is no longer current; retry list_peers.");
    const correspondences =
      peerPolicy().remote && own.role === role ? outstandingCorrespondences(self, role) : [];
    repairPeerRecipients(correspondences, own);
    const discovery = ++latestPeerDiscovery;
    const peers: {
      session: string;
      role: "lead" | "manager";
      name: string;
      cwd: string;
      repo: string;
      branch: string;
      workspace_label: string;
      machine?: SavedPeerMachine;
    }[] = [];
    const remoteDiagnostics: RemoteDiagnostic[] = [];
    let remoteDiagnosticsOmitted = 0;
    const addRemoteDiagnostic = (diagnostic: RemoteDiagnostic) => {
      if (remoteDiagnostics.length < maxRemoteDiagnostics) remoteDiagnostics.push(diagnostic);
      else remoteDiagnosticsOmitted++;
    };
    const diagnosticLabel = (value: unknown, fallback: string): string => {
      const text =
        typeof value === "string"
          ? value
              .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
              .replace(/\s+/gu, " ")
              .trim()
          : "";
      if (!text) return fallback;
      const characters = Array.from(text);
      return characters.length > 80 ? `${characters.slice(0, 79).join("")}…` : text;
    };
    const inventory = await peerObservationInventory(ctx);
    const localPeerCandidates = uniqueCoordinatorPlacements(listPeerLeadRecords(peerRuntime()));
    for (const record of localPeerCandidates) {
      const recordRole = record.role ?? "lead";
      if (
        (recordRole !== "lead" && recordRole !== "manager") ||
        record.piSessionId === self ||
        !hasCurrentCoordinatorPresence(record) ||
        !observedPeer(record, inventory)
      )
        continue;
      const candidateManaged = (assignmentSnapshot?.get(record.piSessionId)?.length ?? 0) > 0;
      const requireFreshGroup =
        ownContext.role === "lead" && (ownContext.managed || candidateManaged);
      const currentOwnContext = requireFreshGroup
        ? await peerContext(own, ctx, assignmentSnapshot, true)
        : ownContext;
      const context = await peerContext(
        record,
        ctx,
        assignmentSnapshot,
        requireFreshGroup,
        role === "lead" || role === "manager" ? role : undefined,
      ).catch(() => undefined);
      if (!context || !currentOwnContext || !canMessagePeer(currentOwnContext, context)) continue;
      const issue = messagingProtocolIssue(HERDSMAN_BUILD, record);
      if (issue) {
        addRemoteDiagnostic({ reason: issue, peer: diagnosticLabel(record.name, "Local peer") });
        continue;
      }
      peers.push({
        session: record.piSessionId,
        role: recordRole,
        name: record.name ?? (recordRole === "manager" ? "Manager peer" : "Lead peer"),
        cwd: record.cwd ?? "",
        repo: record.repo ?? "",
        branch: record.branch ?? "",
        workspace_label: record.workspaceLabel ?? "",
      });
    }
    const localPeerSessions = new Set(localPeerCandidates.map((peer) => peer.piSessionId));
    const discoveredRemotePeerRoutes = new Map(remotePeerRoutes);
    const previousAmbiguousSessions = new Set(ambiguousRemoteSessions);
    const discoveredAmbiguousSessions = new Set<string>();
    let machineListingFailed = false;
    let machineDiscoveryIncomplete = false;
    let pendingOutbounds: ReturnType<typeof listRemotePeerOutbounds> | undefined;
    const originating = correspondences.filter((item) => item.originSession === self);
    const routeGeneration = remoteRouteGeneration;
    const remoteDiscoveryAllowed = () =>
      peerPolicy().remote && routeGeneration === remoteRouteGeneration && current();
    const refusedSessions = new Set<string>();
    if (remoteDiscoveryEligible && remoteDiscoveryAllowed()) {
      const refusedMachines = new Set<string>();
      discoveryRefusals.add(refusedMachines);
      const observing = visitRemotePeerMachines(
        ctx,
        remoteDiscoveryAllowed,
        (machine, snapshot) =>
          reconcileMachine(
            machine,
            snapshot,
            own,
            (pendingOutbounds ??= listRemotePeerOutbounds()),
            originating,
            ctx,
            remoteDiscoveryAllowed,
            signal,
            ownDetailed,
          ),
        signal,
        {
          listed(machines) {
            if (!machines) {
              machineListingFailed = true;
              machineDiscoveryIncomplete = true;
              addRemoteDiagnostic({ reason: "machine_list_failed" });
              return;
            }
            const listedMachines = new Map(machines.map((machine) => [machine.id, machine]));
            for (const [session, route] of discoveredRemotePeerRoutes) {
              const listed = listedMachines.get(route.machine.id);
              if (!listed || listed.reachable) discoveredRemotePeerRoutes.delete(session);
            }
            for (const [session, route] of remotePeerRoutes) {
              const listed = listedMachines.get(route.machine.id);
              if (listed && !listed.reachable) discoveredRemotePeerRoutes.set(session, route);
            }
          },
          unreachable(machine) {
            machineDiscoveryIncomplete = true;
            addRemoteDiagnostic({
              machine: diagnosticLabel(machine.label, "machine"),
              reason: "herdr_not_reachable",
            });
          },
          observed(machine, snapshot) {
            if (snapshot.messagingProtocol !== MESSAGING_PROTOCOL) {
              for (const [session, route] of discoveredRemotePeerRoutes)
                if (route.machine.id === machine.id) discoveredRemotePeerRoutes.delete(session);
              addRemoteDiagnostic({
                machine: diagnosticLabel(machine.label, "machine"),
                reason: isMessagingProtocol(snapshot.messagingProtocol)
                  ? "messaging_protocol_unsupported"
                  : "messaging_protocol_unverified",
              });
              return;
            }
            const ordinaryLeadScanIncomplete = snapshot.ordinaryLeadsComplete !== true;
            if (ordinaryLeadScanIncomplete) {
              machineDiscoveryIncomplete = true;
              addRemoteDiagnostic({
                machine: diagnosticLabel(machine.label, "machine"),
                reason: "eligibility_unverified",
              });
            }
            for (const [session, route] of discoveredRemotePeerRoutes)
              if (
                route.machine.id === machine.id &&
                (!ordinaryLeadScanIncomplete || route.role !== "lead")
              )
                discoveredRemotePeerRoutes.delete(session);
            if (ordinaryLeadScanIncomplete)
              for (const [session, route] of remotePeerRoutes) {
                if (route.machine.id !== machine.id || route.role !== "lead") continue;
                if (discoveredRemotePeerRoutes.has(session)) {
                  discoveredAmbiguousSessions.add(session);
                  discoveredRemotePeerRoutes.delete(session);
                } else discoveredRemotePeerRoutes.set(session, route);
              }
            for (const remote of snapshot.peers) {
              const remoteRole = remote.role;
              if (remoteRole !== "lead" && remoteRole !== "manager") continue;
              if (
                (remoteRole === "lead" &&
                  (snapshot.ordinaryLeadsComplete !== true || remote.sessionKind !== "ordinary")) ||
                remote.piSessionId === self ||
                localPeerSessions.has(remote.piSessionId) ||
                !remote.claim?.id ||
                discoveredAmbiguousSessions.has(remote.piSessionId)
              )
                continue;
              if (remoteRole !== activeRole()) {
                // Mixed federated discovery requires the endpoint's verified
                // eligibility flag, this endpoint's own verified eligibility,
                // and distinct scoped workspaces (data root + workspace id,
                // never presentation labels).
                if (remoteRole === "lead" && remote.independentLead !== true) continue;
                if (remoteRole === "manager" && remote.activeManager !== true) continue;
                if (
                  activeRole() === "lead" &&
                  (ownContext.role !== "lead" || ownContext.independentLead !== true)
                )
                  continue;
                if (
                  activeRole() === "manager" &&
                  (ownContext.role !== "manager" || ownContext.activeManager !== true)
                )
                  continue;
                const remoteWorkspaceScope = remote.workspaceId
                  ? scopedPeerWorkspace("remote:" + snapshot.dataRoot, remote.workspaceId)
                  : undefined;
                if (
                  !ownContext.workspaceScope ||
                  !remoteWorkspaceScope ||
                  ownContext.workspaceScope === remoteWorkspaceScope
                )
                  continue;
              }
              const peerHint = diagnosticLabel(
                remote.name,
                remoteRole === "lead" ? "Lead peer" : "Manager peer",
              );
              const issue = remotePeerMessagingIssue(HERDSMAN_BUILD, snapshot, remote);
              if (issue) {
                addRemoteDiagnostic({
                  machine: diagnosticLabel(machine.label, "machine"),
                  reason: issue,
                  peer: peerHint,
                });
                continue;
              }
              const route = discoveredRemotePeerRoutes.get(remote.piSessionId);
              if (route) {
                discoveredAmbiguousSessions.add(remote.piSessionId);
                discoveredRemotePeerRoutes.delete(remote.piSessionId);
                continue;
              }
              discoveredRemotePeerRoutes.set(remote.piSessionId, {
                machine,
                dataRoot: snapshot.dataRoot,
                claimId: remote.claim.id,
                role: remoteRole,
              });
              peers.push({
                session: remote.piSessionId,
                role: remoteRole,
                name: remote.name ?? (remoteRole === "lead" ? "Lead peer" : "Manager peer"),
                machine,
                cwd: remote.cwd ?? "",
                repo: remote.repo ?? "",
                branch: remote.branch ?? "",
                workspace_label: remote.workspaceLabel ?? "",
              });
            }
          },
          refused(machine) {
            addRemoteDiagnostic({
              machine: diagnosticLabel(machine.label, "machine"),
              reason: "federation_disabled",
            });
          },
          probeFailed(machine) {
            machineDiscoveryIncomplete = true;
            addRemoteDiagnostic({
              machine: diagnosticLabel(machine.label, "machine"),
              reason: "probe_failed",
            });
            for (const [session, route] of discoveredRemotePeerRoutes)
              if (route.machine.id === machine.id) discoveredRemotePeerRoutes.delete(session);
            for (const [session, route] of remotePeerRoutes) {
              if (route.machine.id !== machine.id) continue;
              const current = discoveredRemotePeerRoutes.get(session);
              if (current) {
                discoveredAmbiguousSessions.add(session);
                discoveredRemotePeerRoutes.delete(session);
              } else {
                discoveredRemotePeerRoutes.set(session, route);
              }
            }
          },
        },
      );
      try {
        await observing;
      } finally {
        discoveryRefusals.delete(refusedMachines);
      }
      for (const [session, route] of discoveredRemotePeerRoutes) {
        if (!refusedMachines.has(route.machine.id)) continue;
        refusedSessions.add(session);
        discoveredRemotePeerRoutes.delete(session);
      }
      for (let i = peers.length - 1; i >= 0; i--) {
        const { machine, session } = peers[i];
        if (!machine || !refusedMachines.has(machine.id)) continue;
        refusedSessions.add(session);
        peers.splice(i, 1);
      }
      if (machineDiscoveryIncomplete) {
        for (const session of previousAmbiguousSessions) discoveredAmbiguousSessions.add(session);
      }
      for (const session of discoveredAmbiguousSessions) discoveredRemotePeerRoutes.delete(session);
      for (const session of discoveredAmbiguousSessions) {
        const index = peers.findIndex(
          (peer) => peer.session === session && peer.machine !== undefined,
        );
        if (index >= 0) peers.splice(index, 1);
      }
    }
    if (!sameCoordinator())
      throw new Error("Peer discovery is no longer current; retry list_peers.");
    const policy = peerPolicy();
    if (!policy.local) requireLocalPeerCommunication();
    const remoteResultsValid =
      policy.remote && remoteRouteGeneration === routeGeneration && current();
    if (!remoteResultsValid) {
      for (let i = peers.length - 1; i >= 0; i--) if (peers[i].machine) peers.splice(i, 1);
      remoteDiagnostics.length = 0;
      remoteDiagnosticsOmitted = 0;
    }
    if (
      remoteResultsValid &&
      (activeRole() === "manager" || activeRole() === "lead") &&
      discovery === latestPeerDiscovery &&
      !machineListingFailed
    ) {
      remotePeerRoutes.clear();
      for (const [session, route] of discoveredRemotePeerRoutes)
        remotePeerRoutes.set(session, route);
      ambiguousRemoteSessions.clear();
      for (const session of discoveredAmbiguousSessions) ambiguousRemoteSessions.add(session);
    }
    if (
      remoteResultsValid &&
      discovery === latestPeerDiscovery &&
      activeRole() === "lead" &&
      !remoteDiscoveryEligible
    ) {
      for (const [session, route] of remotePeerRoutes)
        if (route.role === "lead") remotePeerRoutes.delete(session);
      ambiguousRemoteSessions.clear();
    }
    const discovered = new Set(peers.map((peer) => peer.session));
    const replyCorrespondences = new Map<string, PeerCorrespondence | null>();
    if (
      remoteResultsValid &&
      (activeRole() === "manager" || activeRole() === "lead") &&
      own.role === activeRole()
    )
      for (const correspondence of correspondences) {
        if (!matchesReturnRecipient(correspondence, own)) continue;
        replyCorrespondences.set(
          correspondence.originSession,
          replyCorrespondences.has(correspondence.originSession) ? null : correspondence,
        );
      }
    const replyOnly = [...replyCorrespondences]
      .filter(
        (entry): entry is [string, PeerCorrespondence] =>
          entry[1] !== null &&
          (activeRole() !== "lead" ||
            (!!own &&
              assignmentSnapshot !== undefined &&
              (effectivePeerCorrespondenceRoles(entry[1])?.originRole === "lead"
                ? isRemoteOrdinaryLead(own, assignmentSnapshot)
                : ownContext.role === "lead" && ownContext.independentLead === true))) &&
          entry[0] !== self &&
          !discovered.has(entry[0]) &&
          !refusedSessions.has(entry[0]) &&
          !remotePeerRoutes.has(entry[0]) &&
          !ambiguousRemoteSessions.has(entry[0]),
      )
      .map(([session, correspondence]) => ({
        session,
        role: effectivePeerCorrespondenceRoles(correspondence)?.originRole ?? role,
        ...(correspondence.originDisplay?.name ? { name: correspondence.originDisplay.name } : {}),
        ...(correspondence.originDisplay?.workspaceLabel
          ? { workspace_label: correspondence.originDisplay.workspaceLabel }
          : {}),
      }));
    const presentedPayload = {
      self: { role },
      peers: peers.map(({ session, machine, role: peerRole, ...peer }) => ({
        target: rememberCoordinatorTarget(pi, ctx, peerRole, session),
        ...peer,
        ...(machine ? { machine: machine.label } : {}),
      })),
      ...(replyOnly.length
        ? {
            reply_only: replyOnly.map(({ session, role: peerRole, ...peer }) => ({
              target: rememberCoordinatorTarget(
                pi,
                ctx,
                peerRole === "lead" || peerRole === "manager"
                  ? peerRole
                  : (role as "lead" | "manager"),
                session,
              ),
              ...peer,
            })),
          }
        : {}),
      ...(remoteDiagnostics.length
        ? {
            remote_diagnostics: remoteDiagnostics,
            ...(remoteDiagnosticsOmitted
              ? { remote_diagnostics_omitted: remoteDiagnosticsOmitted }
              : {}),
          }
        : {}),
    };
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(presentedPayload),
        },
      ],
      details: {
        ok: true,
        action: "list",
        ...presentedPayload,
      },
    };
  };

  const executePeerMessage = async (
    _id: string,
    raw: unknown,
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ) => {
    const params = raw as PeerOperation;
    if (params.action === "list") return discoverPeers(ctx, signal);
    await verifyPeerRole(ctx);
    const resolvedTarget = resolveCoordinatorTarget(ctx, params.target);
    const recipientSession = resolvedTarget.sessionId;
    const cachedRemote = remotePeerRoutes.has(recipientSession);
    requireLocalPeerCommunication();
    if (cachedRemote) requireFederation();
    await peerPresencePublication;
    const sender = await livePeerLead(ctx, ctx.sessionManager.getSessionId());
    if (!sender)
      throw new Error(
        "Peer target was not found or is no longer a live same-role peer [sender_unavailable]",
      );
    const remoteRoute = remotePeerRoutes.get(recipientSession);
    const returnCorrespondences =
      (activeRole() === "manager" || activeRole() === "lead") && !remoteRoute
        ? listPeerCorrespondences().filter((item) => {
            const roles = effectivePeerCorrespondenceRoles(item);
            return (
              !!roles &&
              roles.recipientRole === activeRole() &&
              roles.originRole === resolvedTarget.role &&
              matchesReturnRecipient(item, sender) &&
              item.originSession === recipientSession
            );
          })
        : [];
    const target = remoteRoute ? undefined : await livePeerLead(ctx, recipientSession);
    const noAuthorizedLocalTarget =
      (!target || (target.role ?? "lead") !== resolvedTarget.role) &&
      returnCorrespondences.length !== 1;
    requireLocalPeerCommunication();
    const routeGeneration = remoteRouteGeneration;
    const assertRemoteSubmission = () => {
      requireFederation();
      if (routeGeneration !== remoteRouteGeneration)
        throw new Error("Remote peer route changed; run `list_peers` again.");
      const current = readLivePeerLead(sender.piSessionId);
      if (!current || !samePeerLeadAuthority(current, sender))
        throw new Error("Remote peer sender identity changed; run `list_peers` again.");
    };
    if (remoteRoute || returnCorrespondences.length === 1) assertRemoteSubmission();
    const rejection =
      (sender.role ?? "lead") !== activeRole()
        ? "sender_role_changed"
        : remoteRoute
          ? remoteRoute.role !== resolvedTarget.role
            ? "route_role_mismatch"
            : ambiguousRemoteSessions.has(recipientSession)
              ? "route_ambiguous"
              : undefined
          : noAuthorizedLocalTarget
            ? ambiguousRemoteSessions.has(recipientSession)
              ? "route_ambiguous"
              : "no_authorized_target"
            : undefined;
    if (rejection)
      throw new Error(
        `Peer target was not found or is no longer a live same-role peer [${rejection}]`,
      );
    const recordId = randomUUID();
    const createdAt = Date.now();
    const submissionSource = await peerContext(
      sender,
      ctx,
      undefined,
      false,
      sender.role ?? "lead",
    );
    if (!submissionSource)
      throw new Error(
        "Peer is unavailable or outside the permitted project scope. Run `list_peers` again.",
      );
    const evidenceScope = hasManagerEvidenceSelectors(params.files ?? [])
      ? await host.managerEvidence?.(ctx, params.files ?? [])
      : undefined;
    const senderEnvironment = remoteRoute ? null : await captureSenderEnvironment(host.pi, ctx);
    const prepared = await prepareCoordinationInput(
      ctx,
      params.message,
      resolveMessageFiles(
        ctx,
        params.files,
        "peer.message",
        evidenceScope?.retained,
        evidenceScope?.roots,
      ),
      "peer.message",
      "Message",
      (candidate, resultBindings) => ({
        version: 2,
        build: HERDSMAN_BUILD,
        messagingProtocol: MESSAGING_PROTOCOL,
        ...(evidenceScope ? { exactBuildRequired: true } : {}),
        id: recordId,
        leaseId: sender.claim.id,
        kind: "peer_message",
        fromSessionId: sender.piSessionId,
        toSessionId: target?.piSessionId ?? recipientSession,
        leadSessionId: sender.piSessionId,
        peerSource: remoteRoute
          ? submissionSource.role === "lead"
            ? { role: "lead", remoteOrdinary: true }
            : { role: "manager" }
          : localPeerSourceFromContext(submissionSource),
        recipientRole: remoteRoute ? remoteRoute.role : resolvedTarget.role,
        text: candidate,
        ...(senderEnvironment ? { senderEnvironment } : {}),
        ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
        createdAt,
      }),
    );
    if (returnCorrespondences.length === 1) {
      if (evidenceScope)
        throw new Error(
          "Assignment-scoped evidence requires a verified same-build target; a reply-only route cannot verify it.",
        );
      const correspondence = returnCorrespondences[0]!;
      const replyId = randomUUID();
      const replyAttachments = prepared.attachments.map((attachment) => {
        if (attachment.text === undefined || attachment.marker === undefined)
          throw new Error(`Peer reply attachment was not captured completely: ${attachment.name}`);
        return {
          name: attachment.name,
          ...(attachment.ref ? { ref: attachment.ref } : {}),
          marker: attachment.marker,
          text: attachment.text,
          sha256: createHash("sha256").update(attachment.text, "utf8").digest("hex"),
        };
      });
      const replyRoles = effectivePeerCorrespondenceRoles(correspondence);
      const mixedReply = !!replyRoles && replyRoles.originRole !== activeRole();
      const replySenderLookup = mixedReply
        ? await fetchPeerTopologyLookup(sender, ctx, true)
        : undefined;
      if (replySenderLookup?.kind === "unavailable")
        throw new Error("Peer topology is temporarily unavailable; run `list_peers` again.");
      const replySenderTopology =
        replySenderLookup?.kind === "live" ? replySenderLookup.evidence : undefined;
      const enqueueReply = (
        assignments?: Map<string, import("../supervision.ts").GlobalProjectAssignment[]>,
      ) => {
        const currentSender = readLivePeerLead(sender.piSessionId);
        const currentCorrespondence = listPeerCorrespondences().filter((item) => {
          const roles = effectivePeerCorrespondenceRoles(item);
          return (
            item.id === correspondence.id &&
            item.messagingProtocol === correspondence.messagingProtocol &&
            !item.finalized &&
            !!roles &&
            !!replyRoles &&
            roles.originRole === replyRoles.originRole &&
            roles.recipientRole === replyRoles.recipientRole &&
            item.originSession === correspondence.originSession &&
            item.originGeneration === correspondence.originGeneration &&
            item.recipientSession === correspondence.recipientSession &&
            item.recipientGeneration === correspondence.recipientGeneration
          );
        });
        if (
          !currentSender ||
          !samePeerLeadAuthority(currentSender, sender) ||
          currentCorrespondence.length !== 1
        )
          throw new Error("Peer correspondence authority changed");
        if (activeRole() === "lead") {
          if (!assignments) throw new Error("Peer correspondence authority changed");
          const eligible = mixedReply
            ? !!peerEndpointContextSync(currentSender, assignments, {
                topology: replySenderTopology,
              })
            : isRemoteOrdinaryLead(currentSender, assignments);
          if (!eligible) throw new Error("Peer correspondence authority changed");
        }
        if (activeRole() === "manager" && mixedReply) {
          if (
            !leadRuntime.managerLease ||
            !peerEndpointContextSync(currentSender, assignments ?? new Map(), {
              topology: replySenderTopology,
              managerLeaseDescriptor: leadRuntime.managerLease.descriptor,
            })
          )
            throw new Error("Peer correspondence authority changed");
        }
        assertRemoteSubmission();
        queuePeerReply(correspondence, replyId, prepared.transportText ?? prepared.text, {
          attachments: replyAttachments,
          ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings } : {}),
        });
      };
      if (activeRole() === "lead") withProjectAssignmentAuthority(enqueueReply);
      else enqueueReply();
      const originRole = replyRoles?.originRole ?? resolvedTarget.role;
      return {
        content: [
          {
            type: "text",
            text: `Reply queued for originating ${originRole === "lead" ? "Lead" : "Manager"} ${params.target} (${replyId}).`,
          },
        ],
        details: { id: replyId, target: params.target, queued: true },
      };
    }
    if (remoteRoute) {
      assertRemoteSubmission();
      const current = await probePeerEndpoint(remoteRoute.machine, signal).catch(
        (error: unknown) => {
          if (error instanceof PeerFederationDisabledError)
            forgetMachineRoutes(remoteRoute.machine);
          throw error;
        },
      );
      assertRemoteSubmission();
      const currentTargets = current.peers.filter(
        (peer) =>
          peer.role === remoteRoute.role &&
          peer.piSessionId === recipientSession &&
          peer.claim.id === remoteRoute.claimId &&
          (remoteRoute.role !== "lead" ||
            (current.ordinaryLeadsComplete === true && peer.sessionKind === "ordinary")) &&
          (remoteRoute.role === activeRole() ||
            (remoteRoute.role === "lead"
              ? peer.independentLead === true
              : peer.activeManager === true)),
      );
      const currentTarget =
        currentTargets.length === 1 &&
        current.peers.filter((peer) => peer.piSessionId === recipientSession).length === 1
          ? currentTargets[0]
          : undefined;
      if (!currentTarget || current.dataRoot !== remoteRoute.dataRoot)
        throw new Error("Remote Manager changed; run `list_peers` again.");
      if (remotePeerMessagingIssue(HERDSMAN_BUILD, current, currentTarget))
        throw new Error("Remote bridge or peer messaging protocol is unsupported or unverified.");
      if (evidenceScope)
        requireCompatibleBuild(
          HERDSMAN_BUILD,
          isRuntimeBuild(currentTarget.build) ? currentTarget.build : undefined,
          "peer_message",
          params.target,
        );
      const record: ChiefMessageRecord = {
        version: 2,
        build: HERDSMAN_BUILD,
        messagingProtocol: MESSAGING_PROTOCOL,
        ...(evidenceScope ? { exactBuildRequired: true } : {}),
        id: recordId,
        leaseId: sender.claim.id,
        kind: "peer_message",
        fromSessionId: sender.piSessionId,
        toSessionId: recipientSession,
        leadSessionId: sender.piSessionId,
        peerSource:
          submissionSource.role === "lead"
            ? { role: "lead", remoteOrdinary: true }
            : { role: "manager" },
        recipientRole: remoteRoute.role,
        text: prepared.transportText ?? prepared.text,
        ...(prepared.resultBindings.length ? { resultBindings: [...prepared.resultBindings] } : {}),
        createdAt,
      };
      const attachments = prepared.attachments.map((attachment) => {
        if (attachment.text === undefined || attachment.marker === undefined)
          throw new Error(`Peer attachment was not captured completely: ${attachment.name}`);
        return {
          name: attachment.name,
          ...(attachment.ref ? { ref: attachment.ref } : {}),
          marker: attachment.marker,
          text: attachment.text,
          sha256: createHash("sha256").update(attachment.text, "utf8").digest("hex"),
        };
      });
      const originDisplay = {
        ...(validPeerDisplayText(sender.name) ? { name: sender.name } : {}),
        ...(validPeerDisplayText(sender.workspaceLabel)
          ? { workspaceLabel: sender.workspaceLabel }
          : {}),
      };
      const mixedRemote = remoteRoute.role !== activeRole();
      const senderTopologyLookup = mixedRemote
        ? await fetchPeerTopologyLookup(sender, ctx, true)
        : undefined;
      if (senderTopologyLookup?.kind === "unavailable")
        throw new Error("Peer topology is temporarily unavailable; run `list_peers` again.");
      const senderTopologyEvidence =
        senderTopologyLookup?.kind === "live" ? senderTopologyLookup.evidence : undefined;
      const commitOutbound = (
        assignments?: Map<string, import("../supervision.ts").GlobalProjectAssignment[]>,
      ) => {
        if (activeRole() === "lead") {
          const currentSender = readLivePeerLead(sender.piSessionId);
          if (
            !currentSender ||
            !samePeerLeadAuthority(currentSender, sender) ||
            !assignments ||
            (mixedRemote
              ? !peerEndpointContextSync(currentSender, assignments, {
                  topology: senderTopologyEvidence,
                })
              : !isRemoteOrdinaryLead(currentSender, assignments))
          )
            throw new Error("Remote Lead sender authority changed");
        }
        if (activeRole() === "manager" && mixedRemote) {
          const currentSender = readLivePeerLead(sender.piSessionId);
          if (
            !currentSender ||
            !samePeerLeadAuthority(currentSender, sender) ||
            !leadRuntime.managerLease ||
            !peerEndpointContextSync(currentSender, new Map(), {
              topology: senderTopologyEvidence,
              managerLeaseDescriptor: leadRuntime.managerLease.descriptor,
            })
          )
            throw new Error("Remote Manager sender authority changed");
        }
        const correspondence =
          listPeerCorrespondences().find((item) => {
            const roles = effectivePeerCorrespondenceRoles(item);
            return (
              !item.finalized &&
              item.messagingProtocol === MESSAGING_PROTOCOL &&
              !!roles &&
              roles.originRole === (sender.role ?? "lead") &&
              roles.recipientRole === remoteRoute.role &&
              item.originSession === sender.piSessionId &&
              item.recipientSession === recipientSession
            );
          }) ??
          preparePeerCorrespondence({
            messagingProtocol: MESSAGING_PROTOCOL,
            originRole: sender.role ?? "lead",
            recipientRole: remoteRoute.role,
            originSession: sender.piSessionId,
            originGeneration: sender.claim.id,
            recipientSession,
            recipientGeneration: remoteRoute.claimId,
            acceptanceId: recordId,
            ...(Object.keys(originDisplay).length ? { originDisplay } : {}),
          });
        correspondence.recipientGeneration = remoteRoute.claimId;
        if (Object.keys(originDisplay).length)
          correspondence.originDisplay = {
            ...correspondence.originDisplay,
            ...originDisplay,
          };
        const envelope = JSON.stringify({
          record,
          expectedDataRoot: remoteRoute.dataRoot,
          recipientClaimId: remoteRoute.claimId,
          attachments,
          correspondence,
        });
        const transferDigest = peerPayloadDigest({ record, attachments });
        assertRemoteSubmission();
        persistRemotePeerOutbound(
          {
            id: recordId,
            machine: remoteRoute.machine,
            dataRoot: remoteRoute.dataRoot,
            session: sender.piSessionId,
            claimId: sender.claim.id,
            recipientSession,
            digest: transferDigest,
            envelope,
          },
          () => storePeerCorrespondence(correspondence),
        );
        return envelope;
      };
      let envelope = "";
      const commit = () => {
        envelope =
          remoteRoute.role === "lead" || activeRole() === "lead" || evidenceScope
            ? withProjectAssignmentAuthority((assignments) => {
                evidenceScope?.verify();
                return commitOutbound(assignments);
              })
            : commitOutbound();
      };
      if (evidenceScope) await evidenceScope.revalidate(commit);
      else commit();
      const releaseOutbound = tryClaimRemotePeerOutbound(recordId);
      let accepted = false;
      if (releaseOutbound) {
        try {
          accepted = await deliverRemoteOutbound(remoteRoute.machine, recordId, envelope, signal);
        } catch (error) {
          if (!(error instanceof PeerFederationDisabledError)) throw error;
          forgetMachineRoutes(remoteRoute.machine);
        } finally {
          releaseOutbound();
        }
      }
      return {
        content: [
          {
            type: "text",
            text: accepted
              ? `Message accepted by remote ${remoteRoute.role} ${params.target} (${recordId}).`
              : `Message queued locally for remote ${remoteRoute.role} ${params.target} (${recordId}); remote acceptance is still pending.`,
          },
        ],
        details: {
          id: recordId,
          target: params.target,
          machine: remoteRoute.machine.label,
          accepted,
          queued: true,
        },
      };
    }
    let record: Awaited<ReturnType<typeof queuePeerRecord>>;
    const queue = async () => {
      record = await queuePeerRecord(
        prepared.text,
        target!.piSessionId,
        ctx,
        sender!,
        target!,
        recordId,
        createdAt,
        prepared.resultBindings,
        evidenceScope?.verify,
        senderEnvironment,
      );
    };
    if (evidenceScope) await evidenceScope.revalidate(queue);
    else await queue();
    return {
      content: [
        {
          type: "text",
          text: `Peer message queued for ${params.target}.`,
        },
      ],
      details: {
        ok: true,
        action: "message",
        target: params.target,
        id: record!.id,
      },
    };
  };

  const processRetirementNotices = async (
    ctx: ExtensionContext,
    preflight: boolean,
  ): Promise<number> => {
    const eligible = () =>
      activeRole() === "manager" && !leadRuntime.roleSuspended && (preflight || ctx.isIdle());
    if (!eligible()) return 0;
    const manager = await currentManager(ctx);
    const verified = (current: ManagerDescriptor | undefined) =>
      eligible() &&
      !!current &&
      !!manager &&
      !!leadRuntime.managerLease &&
      sameManagerDescriptor(current, manager) &&
      sameManagerDescriptor(current, leadRuntime.managerLease.descriptor) &&
      ctx.sessionManager.getSessionId() === current.piSessionId;
    if (!verified(manager)) return 0;
    const runtime = supervisionRuntime();
    let errorKey = manager!.repoKey;
    try {
      // Bound filesystem work and resume after the last examined directory entry.
      let processed = 0;
      for (const retired of listPendingRetirements(runtime, manager!.repoKey, {
        after: retirementCursors.get(manager!.repoKey),
        recordLimit: preflight ? COORDINATION_INBOX_SCAN_LIMIT : 1,
        onScanned: (entry) => retirementCursors.set(manager!.repoKey, entry),
        onReadError: (error) => {
          const key = `${manager!.repoKey}:${error.message}`;
          if (reportedRetirementErrors.has(key)) return;
          reportedRetirementErrors.add(key);
          appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        },
      })) {
        errorKey = retired.id;
        try {
          processed += await host.withProjectAssignmentLock(
            retired.repoKey,
            retired.branch,
            async () => {
              if (!verified(await currentManager(ctx))) return 0;
              if (
                readProjectAssignment(runtime, retired.repoKey, retired.branch)?.id === retired.id
              )
                throw new Error("Pending retirement still grants assignment authority");
              removeProjectMessagesForAssignment(runtime, retired);
              const received = () =>
                ctx.sessionManager.getEntries().some((entry: any) => {
                  if (
                    entry?.type === "custom_message" &&
                    entry.customType === "pi-herdsman-project_retired"
                  )
                    return (
                      entry.details?.repoKey === retired.repoKey &&
                      entry.details?.branch === retired.branch &&
                      entry.details?.assignmentId === retired.id
                    );
                  const message = entry?.message;
                  const details = message?.details;
                  return (
                    entry?.type === "message" &&
                    message?.role === "toolResult" &&
                    !message.isError &&
                    (message.toolName === "staff" || message.toolName === "remove_worktree") &&
                    details?.ok === true &&
                    details?.action === "remove" &&
                    details?.checkout_removed === true &&
                    details?.assignment_retired === true &&
                    details?.repo_key === retired.repoKey &&
                    details?.assignment_id === retired.id
                  );
                });
              if (!received()) {
                pi.sendMessage(
                  {
                    customType: "pi-herdsman-project_retired",
                    content: [
                      "[Pi Herdsman lifecycle notice]",
                      `The worktree for project branch ${JSON.stringify(retired.branch)} was verified removed.`,
                      `The assignment for Lead session ${retired.id} was retired.`,
                      "Manager authority for that assignment has ended.",
                      "This does not establish task completion, acceptance, merge, or discard.",
                      "Retiring this assignment does not itself delete the Git branch or Pi session history.",
                    ].join("\n"),
                    display: false,
                    details: {
                      repoKey: retired.repoKey,
                      branch: retired.branch,
                      assignmentId: retired.id,
                    },
                  },
                  { triggerTurn: false },
                );
              }
              if (received()) removePendingRetirement(runtime, retired);
              reportedRetirementErrors.delete(errorKey);
              return 1;
            },
            ctx.signal,
          );
        } catch (error) {
          if (!reportedRetirementErrors.has(retired.id)) {
            reportedRetirementErrors.add(retired.id);
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
          }
        }
      }
      return processed;
    } catch (error) {
      if (!reportedRetirementErrors.has(errorKey)) {
        reportedRetirementErrors.add(errorKey);
        appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
      }
      return 0;
    }
  };
  let retirementDrain = Promise.resolve();
  const drainRetirementNotices = (ctx: ExtensionContext, preflight = false): Promise<number> => {
    // Preflight must retry after an idle pass declines delivery because the run started.
    const pass = retirementDrain.then(() => processRetirementNotices(ctx, preflight));
    retirementDrain = pass.then(
      () => undefined,
      () => undefined,
    );
    return pass;
  };
  const drainProjectMessages = async (
    ctx: ExtensionContext,
    phase: DeliveryPhase | "idle" = "idle",
    budget: DeliveryBudget = { count: 0, bytes: 0 },
  ): Promise<number> => {
    if (
      activeRole() !== "manager" ||
      leadRuntime.roleSuspended ||
      (phase === "idle" && !ctx.isIdle()) ||
      phase === "turn"
    )
      return 0;
    const lease = leadRuntime.managerLease;
    if (!lease) return 0;
    const runtime = supervisionRuntime();
    if (!mightHaveProjectMessages(runtime, lease.descriptor.repoKey)) return 0;
    const manager = await currentManager(ctx);
    if (!manager || !sameManagerDescriptor(manager, lease.descriptor)) return 0;
    const submissionPrefix = `${ctx.sessionManager.getSessionId()}:${manager.createdAt}:`;
    for (const key of projectMessageSubmissions.keys())
      if (!key.startsWith(submissionPrefix)) projectMessageSubmissions.delete(key);
    const hasProjectMessageReceipt = (record: ProjectMessage): boolean =>
      ctx.sessionManager
        .getEntries()
        .some(
          (entry: any) =>
            entry?.customType === "pi-herdsman-project_message" &&
            entry?.details?.id === record.id &&
            entry?.details?.repoKey === record.repoKey &&
            entry?.details?.branch === record.branch &&
            entry?.details?.fromSessionId === record.fromSessionId,
        );
    const consumeProjectMessage = (record: ProjectMessage): void => {
      try {
        removeProjectMessage(runtime, record.repoKey, record.branch, record.id);
        reportedProjectMessageCleanupErrors.delete(record.id);
        reportedProjectMessageSubmissionErrors.delete(record.id);
        reportedProjectMessageReadErrors.delete(record.id);
      } catch (error) {
        if (!reportedProjectMessageCleanupErrors.has(record.id)) {
          reportedProjectMessageCleanupErrors.add(record.id);
          appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        }
      }
    };
    let submitted = 0;
    for (const assignment of listProjectAssignments(runtime, manager.repoKey)) {
      let pending: ProjectMessageHeader[];
      try {
        pending = listProjectMessageHeaders(
          runtime,
          manager.repoKey,
          assignment.branch,
          (error) => {
            const key = `header:${String(error)}`;
            if (reportedProjectMessageReadErrors.has(key)) return;
            reportedProjectMessageReadErrors.add(key);
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
          },
        );
      } catch (error) {
        appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        return 0;
      }
      for (const record of pending) {
        if (record.fromSessionId !== assignment.id) continue;
        if (
          phase === "startup" &&
          (projectStartupEligibility?.sessionId !== ctx.sessionManager.getSessionId() ||
            projectStartupEligibility.managerCreatedAt !== manager.createdAt ||
            record.createdAt > projectStartupEligibility.through)
        )
          continue;
        if (hasProjectMessageReceipt(record)) {
          projectMessageSubmissions.delete(
            `${ctx.sessionManager.getSessionId()}:${manager.createdAt}:${record.id}`,
          );
          consumeProjectMessage(record);
          continue;
        }
        const submissionKey = `${ctx.sessionManager.getSessionId()}:${manager.createdAt}:${record.id}`;
        const previousSubmission = projectMessageSubmissions.get(submissionKey);
        if (previousSubmission !== undefined) {
          if (Date.now() - previousSubmission < 30_000 || phase !== "idle") continue;
          projectMessageSubmissions.delete(submissionKey);
        }
        const current = await currentManager(ctx);
        const stillAssigned = readProjectAssignment(runtime, manager.repoKey, assignment.branch);
        if (
          (phase === "idle" && !ctx.isIdle()) ||
          !current ||
          !sameManagerDescriptor(current, manager) ||
          !stillAssigned ||
          stillAssigned.id !== assignment.id
        )
          return 0;
        let message: ProjectMessage;
        try {
          message = readProjectMessage(runtime, record.repoKey, record.branch, record.id);
          reportedProjectMessageReadErrors.delete(record.id);
        } catch (error) {
          if (!reportedProjectMessageReadErrors.has(record.id)) {
            reportedProjectMessageReadErrors.add(record.id);
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
          }
          continue;
        }
        if (host.executionDeliveryBlocked?.()) return submitted;
        importResultBindings(pi, ctx, message.resultBindings, "project_message");
        const backlog = message.createdAt < manager.createdAt;
        const actionableFailure = backlog && message.kind === "execution_failure";
        const concurrentSubmission = projectMessageSubmissions.get(submissionKey);
        if (concurrentSubmission !== undefined) {
          if (phase !== "idle" || Date.now() - concurrentSubmission < 30_000) continue;
          projectMessageSubmissions.delete(submissionKey);
        }
        const content =
          projectMessageEnvelope(message.kind, message.branch, message.fromSessionId) +
          message.text +
          senderEnvironmentAnnotation(message.senderEnvironment);
        if (!includeFanInMessage(budget, content)) continue;
        const submittedAt = Date.now();
        projectMessageSubmissions.set(submissionKey, submittedAt);
        try {
          const delivery = pi.sendMessage(
            {
              customType: "pi-herdsman-project_message",
              content,
              display: true,
              details: {
                id: message.id,
                repoKey: message.repoKey,
                branch: message.branch,
                fromSessionId: message.fromSessionId,
                kind: message.kind,
                ...(message.senderEnvironment
                  ? { senderEnvironment: message.senderEnvironment }
                  : {}),
              },
            },
            phase !== "idle" || (backlog && !actionableFailure)
              ? { triggerTurn: false }
              : { deliverAs: "followUp", triggerTurn: true },
          );
          if (phase !== "idle") await delivery;
          else
            void Promise.resolve(delivery).catch((error) => {
              if (projectMessageSubmissions.get(submissionKey) === submittedAt)
                projectMessageSubmissions.delete(submissionKey);
              if (!reportedProjectMessageSubmissionErrors.has(record.id)) {
                reportedProjectMessageSubmissionErrors.add(record.id);
                appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
              }
            });
        } catch (error) {
          projectMessageSubmissions.delete(submissionKey);
          releaseFanInMessage(budget, content);
          if (!reportedProjectMessageSubmissionErrors.has(record.id)) {
            reportedProjectMessageSubmissionErrors.add(record.id);
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
          }
          continue;
        }
        if (hasProjectMessageReceipt(message)) consumeProjectMessage(message);
        submitted++;
        if (phase === "idle") return submitted;
      }
    }
    return submitted;
  };
  return {
    persistCoordinatorState,
    persistLeadCoordination,
    clearStartupAttestation: () => {
      startupAttestation = undefined;
    },
    removeCoordinatorPresence,
    markLeadCoordinationUnhealthy,
    scheduleCoordinatorPresence,
    advancePresenceGeneration: () => peerPresenceGeneration++,
    waitForPeerPresence: () => peerPresencePublication,
    coordinationHealthy: () => leadCoordinationHealthy,
    setCoordinationHealthy: (value: boolean) => {
      leadCoordinationHealthy = value;
    },
    assertCurrentLeadCoordination,
    leadSupervisorState,
    livePeerLead,
    currentPeerPresenceValid,
    currentWorktreeScope,
    authorizePeerRecord,
    peerContext,
    resolvePeerResultBindings,
    describePeerResultConflicts,
    queuePeerRecord,
    queueChiefRecord,
    enterCoordinationPublication,
    drainRetirementNotices,
    drainProjectMessages,
    beginProjectMessageStartup: (ctx: ExtensionContext): void => {
      const descriptor = leadRuntime.managerLease?.descriptor;
      if (activeRole() !== "manager" || leadRuntime.roleSuspended || !descriptor || !ctx.isIdle())
        return;
      // Snapshot only what was pending before an idle wake began; arrivals during active work wait for settlement.
      projectStartupEligibility = {
        sessionId: ctx.sessionManager.getSessionId(),
        managerCreatedAt: descriptor.createdAt,
        through: Date.now(),
      };
    },
    supervisorMessage: executeSupervisorMessage,
    peerMessage: executePeerMessage,
    reconcileRemotePeers,
    latestCustomMessageText,
    prepareLeadSupervisorStateMessage,
    prepareCoordinationInput,
  };
}
