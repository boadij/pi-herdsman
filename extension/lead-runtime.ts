import { isDeepStrictEqual } from "node:util";
import { createSessionDesigner } from "./designer/runtime.ts";
import { projectChiefSystemPrompt } from "./chief-prompt.ts";
import { readGitWorktreeInventory } from "./git-worktree.ts";
import type { ShutdownIssue } from "./lead/shutdown.ts";
import {
  createLeadProjectRuntime,
  gitPathStatus,
  captureSenderEnvironment,
  type LeadProjectHost,
} from "./lead/project.ts";
import {
  createLeadCommandRuntime,
  type LeadCommandBaseHost,
  type RoleTarget,
} from "./lead/commands.ts";
import {
  COORDINATOR_DEFINITION_ENTRY,
  readCoordinatorDefinitionBinding,
  readSessionKind,
  sessionLeadRoleState,
  verifyAssignedLeadDefinition,
  type SessionKindEntry,
} from "./supervision.ts";
import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import {
  getSelectListTheme,
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, type SelectItem, type SelectList } from "@earendil-works/pi-tui";
import type {
  ChiefLease,
  ChiefDescriptor,
  ManagerDescriptor,
  ManagerLease,
  ManagerRecoveryReference,
  CoordinatorStartAttempt,
  CoordinatorStartupFailure,
  CoordinatorStartupRecord,
  LeadStartupAttestation,
  ProjectAssignment,
  UnverifiedLead,
  ProjectMessage,
  ChiefMessageRecord,
  ChiefInboxDrainOptions,
  CoordinatorPresence,
  LeadCoordinationState,
  WorkspaceProvenance,
  SessionRole,
  SupervisionSnapshot,
  SupervisionPresentationSnapshot,
  SupervisedLead,
  SupervisedManager,
  GlobalProjectAssignment,
} from "./supervision.ts";
import {
  listPendingRetirements,
  listProjectAssignments,
  listManagerDescriptors,
  readChiefMessage,
  removeChiefMessage,
  migrateProjectAssignmentEvidenceAfter,
  readProjectAssignment,
  listProjectMessageHeaders,
  readProjectMessage,
  globalProjectAssignmentSnapshot,
  globalProjectAssignmentSnapshotWait,
  withProjectAssignmentAuthorityWait,
  withProjectAssignmentAuthority,
  readPeerLeadRecord,
  listPeerLeadRecords,
  coordinatorPresenceState,
  coordinatorPlacementKey,
  uniqueCoordinatorPlacements,
  samePeerLeadAuthority,
  peerMessageOriginRole,
  peerMessageRecipientRole,
  peerDeliveryEligibleSync,
  canMessagePeer,
  isRemoteOrdinaryLead,
  coordinationMessageDelivered,
  verifyManagerCoordinationAuthority,
  requireHerdrManagerPlacement,
  verifyRemoteChiefAuthority,
  chiefLeaseIsHeld,
  writePeerDeliveryReceipt,
  COORDINATION_INBOX_SCAN_LIMIT,
  peerRuntime,
  claimCoordinatorStartAttempt,
  readCoordinatorStartAttempt,
  readCoordinatorStartupRecord,
  matchesStartupAttestation,
  reportCoordinatorStartupFailure,
  readManagerRecoveryReference,
  removeManagerRecoveryReference,
  writeManagerRecoveryReference,
  managerDescriptorPath,
  ManagerLeasePublicationError,
} from "./supervision.ts";

import { peerCorrespondenceBindsDelivery, listPeerCorrespondences } from "./peer-correspondence.ts";
import {
  COORDINATOR_LAUNCH_FLAG,
  CoordinatorStartupError,
  decodeCoordinatorLaunchEnvelope,
  reconcileCoordinatorStartup,
  validateCoordinatorLaunch,
  type CoordinatorLaunch,
} from "./coordinator-startup.ts";
import { OperationError } from "./errors.ts";
import { assertStartupModel, type StartupModelExpectation } from "./agent-model-overrides.ts";
import {
  includeFanInMessage,
  registerRecipientFanIn,
  releaseFanInMessage,
  type DeliveryBudget,
  type DeliveryPhase,
} from "./recipient-fan-in.ts";
import { sameDirectory, sameAssignmentCheckoutPath } from "./directory-identity.ts";
import { gitRepositoryScope } from "./git.ts";
import {
  localRepositoryScope,
  sameObservedSessionPath,
  readAssignmentSessionCheckout,
  resolveAssignmentCheckout,
  verifiedHerdrAgent,
  awaitCoordinatorRegistration,
  matchesCoordinatorObservation,
  matchesExpectedSession,
  worktreeGroupScopeFromTopology,
  runHerdr,
} from "./herdr.ts";
import { readPiSessionHeaderId, readPiSessionHeaderIdentity } from "./pi-session-identity.ts";
import { verifyCoreCoordinatorOwner } from "./herdr-core.ts";
import {
  acquireCoordinatorAdmission,
  coordinatorAdmissionClaimIsCurrent,
  ProcessLockOccupiedError,
  readOptionalProcessLockStatus,
  readManagerLockStatus,
  type ProcessLockClaim,
} from "./lock.ts";
import { DEFAULT_STATUS_WIDGET_MAX_ROWS, readConfig, readPeerPolicy } from "./config.ts";
import { contentText } from "@earendil-works/pi-ai";
import { isLeadExecutionMode, type LeadExecutionMode } from "./core.ts";
import {
  createAgentController,
  claimDelegationLock,
  openOwnedAssignmentSession,
  ownedAssignmentChildren,
  resolveAssignmentSession,
  resolveSavedSessionModelSelection,
  assembleManagedAgentSnapshots,
  buildAgentStatusSnapshot,
  createAgentStatusRuntime,
  observeLocalHeaderActivity,
  rootStatusBreadcrumb,
  definitionRosterPrompt,
  executionInheritance,
  visibleAgentSnapshots,
  type AgentControllerOptions,
  type AgentStatusSnapshotHost,
  type PendingStart,
  type ControllerScope,
  type RootDelegationPolicy,
  type RootDelegationGeneration,
  type ManagedAgentObservation,
  type ManagedAgentSnapshotCollection,
  type ManagedAgentSnapshotView,
} from "./agent-controller.ts";
import type {
  ExpectedSession,
  HerdrRecord,
  HerdrSessionSnapshot,
  RemovedHerdrWorktree,
  WorktreeGroupScope,
} from "./herdr.ts";
import {
  isRuntimeBuild,
  MESSAGING_PROTOCOL,
  messagingProtocolIssue,
  requireMessagingProtocol,
  sameRuntimeBuild,
  type RuntimeBuild,
} from "./compatibility.ts";
import { coordinatorTarget, rememberCoordinatorTarget } from "./coordinator-target.ts";
import {
  AGENT_COORDINATION_TOOLS,
  configuredModel,
  configuredThinking,
  coordinatorLaunchConfiguration,
  VALID_THINKING_LEVELS,
  configuredToolPolicy,
  notifyDefinitionWarning,
  discoverAgentDefinitions,
  validateRoleAgentDefinitionReferences,
  matchesToolPattern,
  toolPolicyAllowsName,
  expandAgentBodyFiles,
  FLEXIBLE_LEAD_DEFINITION_NAME,
  ORCHESTRATOR_LEAD_DEFINITION_NAME,
  MANAGED_LEAD_DEFINITION_NAME,
  MANAGER_DEFINITION_NAME,
  CHIEF_DEFINITION_NAME,
  type AgentDefinition,
} from "./agent-definitions.ts";
import type { MessageFileInput } from "./core.ts";
import type { ManagedAgentState } from "./mailbox.ts";
import type { ResultBinding } from "./storage.ts";
import {
  managerWidgetItems,
  sessionName as overviewName,
  populateMenuFrame,
  buildSupervisedLeadDisplays,
  type SupervisionPeekEvidence,
  syncAutomaticSessionName,
  createSupervisionWidget,
  supervisionFocusIdentity,
  type FocusIntent,
  type BreadcrumbSegment,
  type StatusSnapshot,
  type GitChangeSummary,
} from "./presentation.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { persistedTranscriptReady as controllerPersistedTranscriptReady } from "./agent-controller.ts";
import { ensureManagerGitRepository } from "./manager-git.ts";

import {
  createLeadCoordinationRuntime,
  type LeadCoordinationBaseHost,
} from "./lead/coordination.ts";

type LeadIdentityHost = {
  build: RuntimeBuild;
  expectedSession(id: string, path?: string): ExpectedSession;
  listAgents(ctx: ExtensionContext): Promise<{ agents: HerdrRecord[] }>;
  isPiAgent(agent: HerdrRecord): boolean;
  matchesExpectedSession(session: unknown, expected: ExpectedSession): boolean;
  getAgent(ctx: ExtensionContext, paneId: string): Promise<{ agent?: HerdrRecord }>;
  hasLeadCoordination(sessionId: string): boolean;
  leadController: Pick<ReturnType<typeof createAgentController>, "managedAgentSnapshots">;
};

type LeadTransitionHost = {
  isQuarantinedSession?(): boolean;
  runHerdr: typeof import("./herdr.ts").runHerdr;
  processRole: string;
  paneId(): string | undefined;
  getSessionName(): string | undefined;
  identity: { paneId?: string; tabId?: string; workspaceId?: string };
  statSync: typeof statSync;
  readChiefDescriptor: typeof import("./supervision.ts").readChiefDescriptor;
  chiefLeaseIsHeld: typeof import("./supervision.ts").chiefLeaseIsHeld;
  sameChiefDescriptor: typeof import("./supervision.ts").sameChiefDescriptor;
  claimChiefLease: typeof import("./supervision.ts").claimChiefLease;
  chiefTools: readonly string[];
  managerTools: readonly string[];
  executionTools?(): string[];
  restoreLeadExecution?(ctx: ExtensionContext): Promise<void>;
  invalidateLeadCoordinationState: typeof import("./supervision.ts").invalidateLeadCoordinationState;
  enterChief(ctx: ExtensionContext, lease: ChiefLease, generation: number): void;
  enterLead(ctx?: ExtensionContext, persist?: boolean): unknown;
  enterSuspended(ctx?: ExtensionContext): void;
  resetSupervisionSnapshot(): void;
  unlinkLeadCoordinationState(
    runtime: ReturnType<typeof import("./supervision.ts").supervisionRuntime>,
    sessionId: string,
  ): void;
  ownedTools(): ReadonlySet<string>;
  claimManagerLease: typeof import("./supervision.ts").claimManagerLease;
  activationGuard(sessionId: string, role: "Chief" | "Manager"): void;
  reportLeadMetadata: typeof import("./herdr.ts").reportLeadMetadata;
  delay: typeof import("node:timers/promises").setTimeout;
  retireProjectAssignment: typeof import("./supervision.ts").retireProjectAssignment;
  removeProjectMessagesForAssignment: typeof import("./supervision.ts").removeProjectMessagesForAssignment;
  recoverStaleProjectMessages: typeof import("./supervision.ts").recoverStaleProjectMessages;
  sameManagerDescriptor: typeof import("./supervision.ts").sameManagerDescriptor;
  workspaceId(): string | undefined;
  worktreeGroupScope(
    ctx: ExtensionContext,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorktreeGroupScope | undefined>;
  supervisionRuntime: typeof import("./supervision.ts").supervisionRuntime;
  findProjectAssignmentBySession: typeof import("./supervision.ts").findProjectAssignmentBySession;
  acquireProcessLock: typeof import("./lock.ts").acquireProcessLock;
  afterProjectAssignmentLockAcquired?(repoKey: string, branch: string): Promise<void>;
  afterProjectAssignmentLockOccupied?(repoKey: string, branch: string): Promise<void>;
  onProjectAssignmentAuthorityWaitOccupied?(): void;
  projectAssignmentPath: typeof import("./supervision.ts").projectAssignmentPath;
  readProjectAssignment: typeof import("./supervision.ts").readProjectAssignment;
  readManagerDescriptorStatus: typeof import("./supervision.ts").readManagerDescriptorStatus;
  readLeadCoordinationState: typeof import("./supervision.ts").readLeadCoordinationState;
  requireCompatibleBuild: typeof import("./compatibility.ts").requireCompatibleBuild;
  build: RuntimeBuild;
  setLeadInstanceId(value: string): void;
  setCoordinationHealthy(value: boolean): void;
  markLeadCoordinationUnhealthy(ctx: ExtensionContext): void;
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
  pi: ExtensionAPI;
  remoteChiefAgent: ReturnType<typeof createLeadIdentityRuntime>["remoteChiefAgent"];
  persistCoordinatorState(): boolean;
  persistLeadCoordination(): boolean;
  assertCurrentLeadCoordination(ctx: ExtensionContext): void;
  prepareCoordinationInput: ReturnType<
    typeof createLeadCoordinationRuntime
  >["prepareCoordinationInput"];
  projectMessageBytes: typeof import("./supervision.ts").projectMessageBytes;
  writeProjectMessage: typeof import("./supervision.ts").writeProjectMessage;
  currentChiefAuthority: LeadRoleTransitionRuntime["currentChiefAuthority"];
  verifyCoreChiefActivation?(ctx: ExtensionContext): Promise<void>;
  managerScope?(
    ctx: ExtensionContext,
    persisted?: boolean,
  ): Promise<
    Awaited<ReturnType<typeof gitRepositoryScope>> & { repoKey: string; repoName: string }
  >;
  managerIdentity?(): { backend: "core"; binding: import("./herdr-core.ts").CoreSessionProof };
  verifyCoreChief?(
    ctx: ExtensionContext,
    descriptor: ChiefDescriptor,
    persisted?: boolean,
  ): Promise<boolean>;
  acquireRoleAdmission?(runtime?: {
    backend: "core";
    endpoint: string;
    serverId: string;
  }): ReturnType<typeof import("./lock.ts").acquireCoordinatorAdmission>;
};

type PreparedLead = { mode: LeadExecutionMode; definition: AgentDefinition };
type PreparedManager = {
  scope: Awaited<ReturnType<typeof localRepositoryScope>>;
  profile: SupervisoryProfile;
};

type CoordinatorAuthorityPurpose = "strict" | "message" | "observe";

type LeadRoleTransitionHost = LeadTransitionHost & {
  explicitSessionCurrent?(ctx: ExtensionContext): boolean;
  explicitLifecycleBlocked?(): boolean;
  prepareLead?(ctx: ExtensionContext, mode?: LeadExecutionMode): PreparedLead;
  applyLead?(ctx: ExtensionContext, profile: PreparedLead): void;
  ordinaryProfileName?(): string | undefined;
  resumeExecutionDelivery?(ctx: ExtensionContext): void;
  activationGuard(sessionId: string, role: "Chief" | "Manager"): void;
  advanceChiefInboxGeneration(): void;
  advancePeerPresenceGeneration(): void;
  clearChiefInboxTimer(): void;
  clearChiefStartPreflight(): void;
  clearNormalUI(): void;
  clearSupervisionUI(): void;
  commitSupervisoryProfile(profile: SupervisoryProfile | undefined): void;
  controllerScope: ControllerScope;
  coordinationHealthy(): boolean;
  executionTools?(): string[];
  withSelectedSupervisor?(tools: string[]): string[];
  focusExistingChief(ctx: ExtensionContext): void;
  getLeadTools(): string[] | undefined;
  isCurrentChief(ctx: ExtensionContext): boolean;
  leadInstanceId(): string;
  normalizeBaseTools(tools: readonly string[]): string[];
  normalizeLeadTools(tools: readonly string[]): string[];
  persistRole(role: SessionRole): void;
  publishLeadRole(
    ctx: ExtensionContext,
    mode: "inactive" | "active" | "suspended",
    generation: number,
  ): Promise<void>;
  readManagerDescriptor: typeof import("./supervision.ts").readManagerDescriptor;
  reconcileRoleTools(): void;
  removeCoordinatorPresence(): void;
  scanAgentStates: typeof import("./mailbox.ts").scanAgentStates;
  scheduleCoordinatorPresence(ctx: ExtensionContext): Promise<void>;
  sessionLeadRoleState: typeof import("./supervision.ts").sessionLeadRoleState;
  setLeadTools(tools: string[] | undefined): void;
  startChiefInbox(ctx: ExtensionContext): void;
  startNormalUI(ctx: ExtensionContext): void;
  startSupervisionUI(ctx: ExtensionContext): void;
  supervisorTools: readonly string[];
  waitForPeerPresence(): Promise<void>;
  activateChief(...args: ChiefActivationArgs): Promise<string>;
  invalidateManagerRemovalRequests?(ctx: ExtensionContext): void;
  captureInheritedTools?(): void;
  inheritedProjection?(projected?: readonly string[]):
    | {
        mode: LeadExecutionMode;
        excluded: readonly string[];
        injected: readonly string[];
      }
    | undefined;
  isManagedSession?(): boolean;
  setInheritedProjection?(
    projection:
      | {
          mode: LeadExecutionMode;
          excluded: readonly string[];
          injected: readonly string[];
        }
      | undefined,
  ): void;
  ownedAgentManagementTools(ctx: ExtensionContext): string[];
  supervisoryTools(ctx: ExtensionContext, role: "manager" | "chief"): string[] | undefined;
  prepareSupervisoryProfile(ctx: ExtensionContext, role: "manager" | "chief"): SupervisoryProfile;
  initializeOrdinaryLeadExecution?(ctx: ExtensionContext, mode: LeadExecutionMode): void;
  commitSupervisoryProfile(profile: SupervisoryProfile | undefined): void;
  currentSupervisoryProfile(
    ctx: ExtensionContext,
    role: "manager" | "chief",
  ): SupervisoryProfile | undefined;
  fallbackSupervisoryProfile(ctx: ExtensionContext, role: "manager" | "chief"): SupervisoryProfile;
};

type LeadChiefStateHost = Pick<
  LeadTransitionHost,
  | "setLeadInstanceId"
  | "setCoordinationHealthy"
  | "markLeadCoordinationUnhealthy"
  | "appendDurableError"
  | "pi"
  | "persistCoordinatorState"
  | "persistLeadCoordination"
>;

type ChiefActivationArgs =
  | [ctx: ExtensionContext, resumed: true]
  | [ctx: ExtensionCommandContext, resumed?: false];

type LeadRuntimeHost = Omit<
  LeadTransitionHost,
  | "isQuarantinedSession"
  | "executionTools"
  | "restoreLeadExecution"
  | "activationGuard"
  | "setLeadInstanceId"
  | "setCoordinationHealthy"
  | "pi"
  | "persistCoordinatorState"
  | "persistLeadCoordination"
  | "assertCurrentLeadCoordination"
  | "currentChiefAuthority"
> & {
  readManagerDescriptor: typeof import("./supervision.ts").readManagerDescriptor;
  scanAgentStates: typeof import("./mailbox.ts").scanAgentStates;
  sessionLeadRoleState: typeof import("./supervision.ts").sessionLeadRoleState;
  supervisorTools: readonly string[];
  isCurrentChief(ctx: ExtensionContext): boolean;
  activation: {
    activateChief(...args: ChiefActivationArgs): Promise<string>;
  };
};

type SupervisoryProfile = {
  role: "manager" | "chief";
  definition: AgentDefinition;
  baseline: string[];
  sessionId: string;
  valid: boolean;
};

type LeadRuntimeOptions = {
  ordinaryTerminal?: {
    assignedLead?: boolean;
    coordinatorRole?: "manager" | "assigned-lead";
    ordinaryRestore?(ctx: ExtensionContext): Promise<void>;
    verifyCoreChief?: LeadTransitionHost["verifyCoreChief"];
    verifyAssignedStartup?(
      ctx: ExtensionContext,
      attempt: CoordinatorStartAttempt,
    ): Promise<import("./herdr-core.ts").CoreSessionProof>;
    admit(ctx: ExtensionContext, signal: AbortSignal): Promise<() => void>;
    managerScope?: LeadTransitionHost["managerScope"];
    verifyCoreChiefActivation?: LeadTransitionHost["verifyCoreChiefActivation"];
    managerIdentity?(): { backend: "core"; binding: import("./herdr-core.ts").CoreSessionProof };
  };
  leadRuntime?: LeadRuntimeState;
  leadToolState?: ReturnType<typeof createLeadToolState>;
  ownedToolNames: readonly string[];
  leadCoordinationToolNames: readonly string[];
  supervisorToolNames: readonly string[];
  onLeadRuntimeReady?(
    runtime: LeadRuntimeState,
    tools: ReturnType<typeof createLeadToolState>,
  ): void;
  controllerServices: Omit<
    AgentControllerOptions,
    "scope" | "build" | "onWorkChanged" | "onWorktreeRemoved"
  >;
  identityHost: Omit<LeadIdentityHost, "leadController">;
  roleTransitionHost: LeadRuntimeHost;
  coordinationHost: LeadCoordinationBaseHost;
  projectHost: Omit<
    LeadProjectHost,
    | "activeRole"
    | "HERDSMAN_EXTENSION_PATH"
    | "leadRuntime"
    | "currentManager"
    | "liveLead"
    | "listAgents"
    | "liveAgent"
    | "managerLease"
    | "pi"
    | "SessionManager"
    | "stopOwnedAgentsForSession"
    | "withQuiescedTree"
    | "withProjectWorkLock"
    | "supervisedSessionFile"
    | "sameObservedSessionPath"
    | "withProjectAssignmentLock"
    | "reconcileProjectAssignments"
    | "retireProjectAssignment"
    | "removeProjectMessagesForAssignment"
    | "appendDurableError"
    | "currentProjectAssignment"
    | "currentChiefAuthority"
    | "directReports"
    | "loadSupervisionSnapshot"
    | "prepareCoordinationInput"
    | "managerEvidence"
    | "HERDSMAN_BUILD"
    | "stopProjectLead"
    | "leadCoordinationTools"
  > & {
    extensionPath: string;
    SessionManager: Pick<
      typeof import("@earendil-works/pi-coding-agent").SessionManager,
      "open" | "listAll"
    >;
  };
  commandHost: LeadCommandBaseHost;
  supervisionHost: Omit<
    LeadSupervisionHost,
    | "activeRole"
    | "currentChief"
    | "currentChiefAuthority"
    | "currentManager"
    | "isCurrentChief"
    | "latestMessageText"
    | "pi"
    | "state"
  >;
  build: RuntimeBuild;
  herdRunEntryName: string;
  herdRunServices: Pick<LeadHerdRunHost, "appendDurableError">;
  statusSnapshotHost: Omit<
    AgentStatusSnapshotHost,
    "scope" | "listedAgentRecord" | "runtimeForLabel" | "herdStartedAt"
  >;
  inboxHost: Omit<
    LeadInboxBaseHost,
    "livePeerLead" | "resolvePeerResultBindings" | "describePeerResultConflicts"
  >;
  agentEventOptions: Omit<
    Parameters<typeof createLeadAgentEventRuntime>[0],
    | "controller"
    | "herdRun"
    | "leadInboxRuntime"
    | "consumeChiefStartPreflight"
    | "executionPrompt"
    | "selectSupervisorTool"
  >;
  sessionStartOptions: Omit<
    Parameters<typeof createLeadSessionStartRuntime>[0],
    | "controller"
    | "herdRun"
    | "leadInboxRuntime"
    | "leadStatusRuntime"
    | "roleTransitions"
    | "prepareLeadExecution"
    | "discoverSessionDefinitions"
    | "hasLeadExecutionState"
    | "isRoot"
    | "setLeadExecutionPending"
    | "clearLeadExecution"
    | "diagnostic"
    | "clearChiefStartPreflight"
    | "rootDelegationPolicy"
    | "initialStatusBreadcrumb"
    | "clearSupervisionUI"
    | "startSupervisionUI"
    | "initializeSessionKind"
    | "quarantineNativeAgentRestore"
    | "resetNativeAgentRestoreQuarantine"
    | "activeTools"
    | "restoreLeadExecution"
    | "normalizeBaseTools"
    | "leadStatusRuntime"
  >;
  sessionTreeOptions: Omit<
    Parameters<typeof createLeadSessionTreeRuntime>[0],
    | "controller"
    | "roleTransitions"
    | "isRoot"
    | "reconcileBranchExecution"
    | "failClosedBranchExecution"
  >;
  shutdownOptions: Omit<
    Parameters<typeof createLeadShutdownRuntime>[0],
    | "controller"
    | "herdRun"
    | "leadInboxRuntime"
    | "leadStatusRuntime"
    | "roleTransitions"
    | "clearSupervisionUI"
    | "drainLeadMetadata"
    | "isRoot"
  >;
  hasPane(): boolean;
  sessionName(): string | undefined;
  queueLeadPresentation(ctx: ExtensionContext, name?: string): void;
};

type LeadHerdRunHost = {
  localOnly?: boolean;
  activeRole(): "lead" | "manager" | "chief";
  isVerifiedActiveLead(): boolean;
  isManagedLead(): boolean;
  pi: ExtensionAPI;
  entryName: string;
  canFinalizeOwnedHerd(ctx: ExtensionContext, ownerSessionId: string): boolean;
  currentProjectAssignment(ctx: ExtensionContext): Promise<ProjectAssignment | undefined>;
  publishProjectMessage(
    ctx: ExtensionContext,
    assignment: ProjectAssignment,
    message: string,
    files?: readonly string[],
    operation?: string,
    reportId?: string,
    kind?: ProjectMessage["kind"] | "herd_settlement" | "execution_cancelled" | "direct_response",
    signal?: AbortSignal,
  ): Promise<ProjectMessage | undefined>;
  publishChiefFailure(
    ctx: ExtensionContext,
    message: string,
    reportId: string,
    role: "lead" | "manager",
    createdAt: number,
  ): Promise<boolean>;
  requestStatusRefresh(): void;
  queueLeadPresentation(ctx: ExtensionContext, name?: string): void;
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
};

type LeadInboxBaseHost = {
  verifyCoreManager?(ctx: ExtensionContext, descriptor: ManagerDescriptor): Promise<boolean>;
  executionDeliveryBlocked?(): boolean;
  supervisionRuntime: typeof import("./supervision.ts").supervisionRuntime;
  peerRuntime: typeof import("./supervision.ts").peerRuntime;
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
  listManagerDescriptors: typeof import("./supervision.ts").listManagerDescriptors;
  remoteChiefAgent: ReturnType<typeof createLeadIdentityRuntime>["remoteChiefAgent"];
  liveLead: ReturnType<typeof createLeadIdentityRuntime>["liveLead"];
  livePeerLead: ReturnType<typeof createLeadCoordinationRuntime>["livePeerLead"];
  readLeadCoordinationState: typeof import("./supervision.ts").readLeadCoordinationState;
  runHerdr: typeof import("./herdr.ts").runHerdr;
  sameRuntimeBuild: typeof import("./compatibility.ts").sameRuntimeBuild;
  worktreeGroupScope: (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    workspaceId: string,
    signal?: AbortSignal,
  ) => Promise<WorktreeGroupScope>;
  readProjectAssignment: typeof import("./supervision.ts").readProjectAssignment;
  importResultBindings: typeof import("./agent-controller.ts").importResultBindings;
  resolvePeerResultBindings(
    ctx: ExtensionContext,
    bindings: readonly ResultBinding[],
  ): { bindings: ResultBinding[]; conflicts: ResultBinding[] };
  describePeerResultConflicts(conflicts: readonly ResultBinding[]): string;
  HERDSMAN_BUILD: RuntimeBuild;
  formatRuntimeBuild: typeof import("./compatibility.ts").formatRuntimeBuild;
  listChiefMessagePaths: typeof import("./supervision.ts").listChiefMessagePaths;
  chiefMessageQuarantined: typeof import("./supervision.ts").chiefMessageQuarantined;
  drainCoordinationInbox: typeof import("./supervision.ts").drainCoordinationInbox;
  basename: typeof import("node:path").basename;
};

type LeadInboxHost = LeadInboxBaseHost & {
  coreProjectInbox?: boolean;
  coreAssignedProject?(
    ctx: ExtensionContext,
    record: ChiefMessageRecord,
  ): Promise<ProjectAssignment | undefined>;
  projectAssignmentInstruction(assignment: Pick<ProjectAssignment, "text">): string;
  leadRuntime: LeadRuntimeState;
  leadInstanceId(): string;
  controllerScope: ControllerScope;
  activeRole(): SessionRole;
  pi: ExtensionAPI;
  coordinationHealthy(): boolean;
  managerDiagnostic(event: string, details?: Record<string, unknown>): void;
  managerDiagnosticEnabled(event: string): boolean;
  assignmentDelivered?(ctx: ExtensionContext): void;
  isCurrentChief(ctx: ExtensionContext): boolean;
  prepareSupervisionMessage(
    ctx: ExtensionContext,
  ): Promise<{ customType: string; content: string; display: boolean } | undefined>;
  authorizePeerRecord(record: ChiefMessageRecord, ctx: ExtensionContext): Promise<boolean>;
  peerContext(
    record: CoordinatorPresence,
    ctx: ExtensionContext,
    assignmentSnapshot?: Map<string, import("./supervision.ts").GlobalProjectAssignment[]>,
    requireFreshGroup?: boolean,
    counterpartRole?: import("./supervision.ts").PeerRole,
  ): Promise<import("./supervision.ts").PeerContext | undefined>;
  assertCurrentLeadCoordination(ctx: ExtensionContext): void;
  currentChiefAuthority: LeadRoleTransitionRuntime["currentChiefAuthority"];
  currentManager: LeadRoleTransitionRuntime["currentManager"];
  workspaceId(): string | undefined;
  managerForScope: LeadRoleTransitionRuntime["managerForScope"];
  currentWorktreeScope: LeadRoleTransitionRuntime["currentWorktreeScope"];
  projectAssignmentForScope: LeadRoleTransitionRuntime["projectAssignmentForScope"];
  resolveEffectiveSupervisor: LeadRoleTransitionRuntime["resolveEffectiveSupervisor"];
  currentPeerPresenceValid(ctx: ExtensionContext): Promise<boolean>;
  beginProjectMessageStartup?(ctx: ExtensionContext): void;
  drainProjectMessages(
    ctx: ExtensionContext,
    phase?: DeliveryPhase | "idle",
    budget?: DeliveryBudget,
  ): Promise<number>;
  reconcileRemotePeers?(ctx: ExtensionContext, signal?: AbortSignal): Promise<void>;
};

type LeadSupervisionHost = {
  verifyCoreManager?(ctx: ExtensionContext, descriptor: ManagerDescriptor): Promise<boolean>;
  readLocalLeadPresence?(sessionId: string): CoordinatorPresence | undefined;
  activeRole(): SessionRole;
  getLocalActivity?(ctx: ExtensionContext): import("./presentation.ts").LocalHeaderActivity;
  onActivityChange?(invalidate: () => void): void;
  build: RuntimeBuild;
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
  contextType: string;
  currentChief: LeadRoleTransitionRuntime["currentChief"];
  currentChiefAuthority: LeadRoleTransitionRuntime["currentChiefAuthority"];
  currentManager: LeadRoleTransitionRuntime["currentManager"];
  resolveEffectiveSupervisor: LeadRoleTransitionRuntime["resolveEffectiveSupervisor"];
  formatContext: typeof import("./presentation.ts").formatSupervisionContext;
  formatSupervisionNotification: typeof import("./presentation.ts").formatSupervisionNotification;
  herdrSessionId: typeof import("./herdr.ts").herdrSessionId;
  herdrSessionSnapshot: typeof import("./herdr.ts").herdrSessionSnapshot;
  isCurrentChief(ctx: ExtensionContext): boolean;
  isPiAgent(agent: HerdrRecord): boolean;
  latestMessageText(ctx: ExtensionContext): Promise<string | undefined>;
  listAllHerdrAgents: typeof import("./herdr.ts").listAllHerdrAgents;
  listManagerDescriptors: typeof import("./supervision.ts").listManagerDescriptors;
  listProjectAssignments: typeof import("./supervision.ts").listProjectAssignments;
  loadSnapshot?(
    ctx: ExtensionContext,
    inventory?: HerdrSessionSnapshot,
    agents?: ManagedAgentSnapshotCollection,
    includeAll?: boolean,
  ): Promise<SupervisionPresentationSnapshot>;
  managedAgentSnapshots(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    proveLead?: boolean,
    allWorkspaces?: boolean,
    inventory?: HerdrSessionSnapshot,
    allowTranscriptDefinitionFallback?: boolean,
  ): Promise<ManagedAgentSnapshotCollection>;
  managerSupervisionItems: typeof import("./presentation.ts").managerSupervisionItems;
  normalizeHerdrLifecycleState: typeof import("./supervision.ts").normalizeHerdrLifecycleState;
  orderedSupervisionLeads: typeof import("./presentation.ts").orderedSupervisionLeads;
  persistedTranscriptReady(
    state: Pick<ManagedAgentState, "piSessionId" | "piSessionFile">,
  ): boolean;
  pi: ExtensionAPI;
  presentationReports: typeof import("./presentation.ts").supervisionPresentationReports;
  renderSupervisionPeek: typeof import("./presentation.ts").renderSupervisionPeek;
  inspectHerdrAgent: typeof import("./herdr.ts").inspectHerdrAgent;
  projectSupervision: typeof import("./supervision.ts").projectSupervision;
  projectWorkSnapshot: typeof import("./supervision.ts").projectWorkSnapshot;
  reconcileProjectAssignments?(
    ctx: ExtensionContext,
    repoKey: string,
    primaryWorkspaceId: string,
    sourceCheckoutPath: string,
    alreadyLocked?: boolean,
    onlyBranch?: string,
    retryLockContention?: boolean,
    expectedAssignmentId?: string,
    knownScope?: WorktreeGroupScope,
  ): Promise<void>;
  readChiefDescriptor: typeof import("./supervision.ts").readChiefDescriptor;
  readLeadCoordinationState: typeof import("./supervision.ts").readLeadCoordinationState;
  remoteChiefAgent: ReturnType<typeof createLeadIdentityRuntime>["remoteChiefAgent"];
  runHerdr: typeof runHerdr;
  sameChiefDescriptor: typeof import("./supervision.ts").sameChiefDescriptor;
  sameManagerDescriptor: typeof import("./supervision.ts").sameManagerDescriptor;
  state: LeadRuntimeState;
  supervisedSessionFile(agent: HerdrRecord, sessionId: string): string | undefined;
  supervisionRuntime: typeof import("./supervision.ts").supervisionRuntime;
  statSync: typeof statSync;
  tui: {
    Container: typeof import("@earendil-works/pi-tui").Container;
    Key: typeof import("@earendil-works/pi-tui").Key;
    matchesKey: typeof import("@earendil-works/pi-tui").matchesKey;
    SelectList: typeof import("@earendil-works/pi-tui").SelectList;
    Text: typeof import("@earendil-works/pi-tui").Text;
  };
  workspacePresentationProvenance(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    workspaceIds: readonly string[],
    workspaceCwds: ReadonlyMap<string, string>,
    signal?: AbortSignal,
    workspaces?: readonly HerdrRecord[],
    topology?: HerdrRecord,
  ): Promise<ReadonlyMap<string, WorkspaceProvenance>>;
  worktreeGroupScope: typeof import("./herdr.ts").worktreeGroupScope;
};
const LEAD_INSTANCE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type LeadRuntimeState = {
  instanceId: string;
  chiefMode: "inactive" | "active" | "suspended";
  controllerRole: "lead" | "manager";
  roleSuspended: boolean;
  managerLease: ManagerLease | undefined;
  chiefLease: ChiefLease | undefined;
  leadContext: ExtensionContext | undefined;
  chiefModeGeneration: number;
  managerModeGeneration: number;
  sessionGeneration: number;
  chiefActivationRollback: boolean;
};

export function assertManagedLeadModelRestored(
  saved: { provider: string; modelId: string },
  actual: { provider: string; modelId: string } | undefined,
  explicitModelOverride = false,
): void {
  if (explicitModelOverride) return;
  if (!actual || actual.provider !== saved.provider || actual.modelId !== saved.modelId)
    throw new Error(
      `Managed Lead model restoration failed: saved model ${saved.provider}/${saved.modelId} was not restored; Pi selected ${actual ? `${actual.provider}/${actual.modelId}` : "no model"}.`,
    );
}

export function createLeadRuntimeState(): LeadRuntimeState {
  return {
    instanceId: randomUUID(),
    chiefMode: "inactive",
    controllerRole: "lead",
    roleSuspended: false,
    managerLease: undefined,
    chiefLease: undefined,
    leadContext: undefined,
    chiefModeGeneration: 0,
    managerModeGeneration: 0,
    sessionGeneration: 0,
    chiefActivationRollback: false,
  };
}

export function createLeadToolState(
  getAllTools: () => readonly { name: string }[],
  ownedNames: readonly string[],
  leadCoordinationNames: readonly string[],
  supervisorToolNames: readonly string[] = [],
) {
  const ownedTools = new Set(ownedNames);
  // Supervisor tools are registered capabilities, not mandatory tools for
  // every Lead projection. Turn preparation selects the one current route.
  const supervisorTools = new Set(supervisorToolNames);
  const requiredCoordinationTools = leadCoordinationNames.filter(
    (name) => !supervisorTools.has(name),
  );
  let leadTools: string[] | undefined;
  const registeredToolNames = () => new Set(getAllTools().map((tool) => tool.name));
  const normalizeBaseTools = (tools: readonly string[]) => {
    const registered = registeredToolNames();
    return tools.filter(
      (name, index) =>
        !ownedTools.has(name) && registered.has(name) && tools.indexOf(name) === index,
    );
  };
  const appendRegisteredTools = (tools: readonly string[], names: readonly string[]) => {
    const registered = registeredToolNames();
    const next = [...tools];
    for (const name of names) if (registered.has(name) && !next.includes(name)) next.push(name);
    return next;
  };
  const projectRoleTools = (
    baseline: readonly string[],
    definition: AgentDefinition,
    requiredTools: readonly string[],
  ) => {
    const requiredNames = [...requiredTools, "load_skill"];
    const policy = configuredToolPolicy(definition, requiredNames);
    const required = new Set(requiredNames);
    const selected =
      policy.mode === "explicit"
        ? policy.tools.flatMap((pattern) =>
            [...registeredToolNames()].filter((name) => matchesToolPattern(pattern, name)),
          )
        : policy.mode === "relative"
          ? ((): string[] => {
              const result = [...baseline];
              for (const operation of definition.frontmatter.tools ?? []) {
                const name = operation.slice(1);
                const index = result.indexOf(name);
                if (operation.startsWith("+") && index < 0) result.push(name);
                if (operation.startsWith("-") && index >= 0) result.splice(index, 1);
              }
              return result;
            })()
          : [...baseline];
    return appendRegisteredTools(
      normalizeBaseTools(selected.filter((name) => toolPolicyAllowsName(policy, required, name))),
      requiredNames,
    );
  };
  return {
    ownedTools,
    normalizeBaseTools,
    appendRegisteredTools,
    normalizeLeadTools: (tools: readonly string[]) =>
      appendRegisteredTools(
        normalizeBaseTools(tools).filter((name) => !supervisorTools.has(name)),
        requiredCoordinationTools,
      ),
    projectRoleTools,
    projectLeadTools: (baseline: readonly string[], definition: AgentDefinition) =>
      projectRoleTools(
        baseline.filter((name) => !supervisorTools.has(name)),
        definition,
        requiredCoordinationTools,
      ),
    getLeadTools: () => leadTools,
    setLeadTools: (tools: string[] | undefined) => {
      leadTools = tools ? normalizeBaseTools(tools) : undefined;
    },
  };
}

const sameToolSelection = (left: readonly string[], right: readonly string[]) => {
  const leftNames = new Set(left);
  const rightNames = new Set(right);
  return leftNames.size === rightNames.size && [...leftNames].every((name) => rightNames.has(name));
};

export type LeadExecutionSessionState = Readonly<{
  mode: LeadExecutionMode;
  leadTools: readonly string[];
}>;

export function sessionLeadExecutionState(
  entries: readonly unknown[],
  sessionId: string,
): LeadExecutionSessionState | undefined {
  let state: LeadExecutionSessionState | undefined;
  for (const candidate of entries as readonly any[]) {
    if (
      candidate?.type !== "custom" ||
      candidate.customType !== "pi-herdsman-lead-execution" ||
      candidate.data?.sessionId !== sessionId
    )
      continue;
    const data = candidate.data;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      Object.keys(data).length !== 3 ||
      !Object.hasOwn(data, "mode") ||
      !Object.hasOwn(data, "leadTools") ||
      !isLeadExecutionMode(data.mode) ||
      !Array.isArray(data.leadTools) ||
      data.leadTools.some((name: unknown) => typeof name !== "string" || !name.trim()) ||
      new Set(data.leadTools).size !== data.leadTools.length
    )
      throw new Error("invalid pi-herdsman-lead-execution entry");
    state = { mode: data.mode, leadTools: [...data.leadTools] };
  }
  return state;
}

type LeadController = ReturnType<typeof createAgentController>;
type LeadRoleTransitionRuntime = ReturnType<typeof createLeadRoleTransitions>;
type LeadInboxRuntime = ReturnType<typeof createLeadInboxRuntime>;
type LeadStatusRuntime = ReturnType<typeof createAgentStatusRuntime>;
type LeadHerdRunRuntime = ReturnType<typeof createLeadHerdRunRuntime>;
type LeadProjectRuntime = ReturnType<typeof createLeadProjectRuntime>;

type GitRunner = (cwd: string, args: string[], allowMissingConfig?: boolean) => Promise<string>;

type GitWorktreeState = {
  checkedOutBranch: string;
  dirty: boolean;
  head?: string;
  branchRef?: string;
};

async function readGitWorktreeState(
  git: GitRunner,
  cwd: string,
): Promise<GitWorktreeState | undefined> {
  const status = (
    await git(cwd, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "--untracked-files=normal",
    ])
  ).split("\0");
  let headerEnd = 0;
  const headers = new Map<string, string>();
  while (headerEnd < status.length && status[headerEnd]?.startsWith("# ")) {
    const match = /^# (branch\.(?:head|oid)) (.*)$/u.exec(status[headerEnd]!);
    if (match) headers.set(match[1]!, match[2]!);
    headerEnd++;
  }
  const branchHead = headers.get("branch.head");
  const oid = headers.get("branch.oid");
  const checkedOutBranch = branchHead === "(detached)" ? "detached" : branchHead;
  if (
    !checkedOutBranch ||
    checkedOutBranch === "(unknown)" ||
    !/^(?:detached|[^\s\0]+)$/u.test(checkedOutBranch) ||
    !oid ||
    (oid !== "(initial)" && !/^[0-9a-f]{40,64}$/iu.test(oid))
  )
    return undefined;
  return {
    checkedOutBranch,
    dirty: status.slice(headerEnd).some((entry) => entry.length > 0),
    ...(oid === "(initial)" ? {} : { head: oid }),
    ...(branchHead === "(detached)" ? {} : { branchRef: `refs/heads/${branchHead}` }),
  };
}

async function resolveGitComparisonHead(
  git: GitRunner,
  cwd: string,
  state: GitWorktreeState,
  defaultHead: () => Promise<string>,
): Promise<string> {
  if (!state.branchRef) return defaultHead();
  const key = `branch.${state.checkedOutBranch}.herdsman-base`;
  const output = await git(
    cwd,
    ["config", "--local", "--no-includes", "--null", "--get-all", key],
    true,
  );
  if (output === "") return defaultHead();
  const values = output.split("\0");
  const target = values[0];
  if (
    values.length !== 2 ||
    values[1] !== "" ||
    !target ||
    !/^refs\/(?:heads|remotes)\/.+$/u.test(target) ||
    target === state.branchRef
  )
    throw new Error("Invalid Git comparison target");
  return git(cwd, ["show-ref", "--verify", "--hash", "--", target]);
}

async function observeGitChangeSummary(
  git: GitRunner,
  checkoutPath: string,
  repoKey: string,
  comparisonHead: () => Promise<string>,
): Promise<GitChangeSummary | undefined> {
  const root = (await git(checkoutPath, ["rev-parse", "--show-toplevel"])).trim();
  const common = resolve(
    checkoutPath,
    (await git(checkoutPath, ["rev-parse", "--git-common-dir"])).trim(),
  );
  if (!sameDirectory(root, checkoutPath) || !sameDirectory(common, repoKey)) return undefined;
  const state = await readGitWorktreeState(git, checkoutPath);
  if (!state) return undefined;
  let additions: number | undefined;
  let deletions: number | undefined;
  let changedFiles: number | undefined;
  let comparisonSha: string | undefined;
  if (state.head) {
    try {
      const head = (
        await resolveGitComparisonHead(git, checkoutPath, state, comparisonHead)
      ).trim();
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) {
        const bases = (await git(checkoutPath, ["merge-base", "--all", head, state.head]))
          .trim()
          .split(/\s+/u);
        if (bases.length === 1 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(bases[0]!))
          comparisonSha = bases[0];
      }
    } catch {
      // Status remains useful without a numeric comparison.
    }
  }
  if (comparisonSha) {
    try {
      const output = await git(checkoutPath, [
        "--no-optional-locks",
        "diff",
        "--numstat",
        "-z",
        "--find-renames",
        comparisonSha,
        "--",
      ]);
      const records = output.split("\0");
      let valid = output === "" || output.endsWith("\0");
      if (valid) records.pop();
      let added = 0,
        deleted = 0,
        files = 0;
      for (let i = 0; valid && i < records.length;) {
        const match = /^(\d+|-)\t(\d+|-)\t(.*)$/su.exec(records[i++]!);
        if (!match) {
          valid = false;
          break;
        }
        const [, a, d, path] = match;
        if (!path && (!records[i++] || !records[i++])) {
          valid = false;
          break;
        }
        if (a === "-" && d === "-") {
          files++;
          continue;
        }
        if (!/^\d+$/u.test(a!) || !/^\d+$/u.test(d!)) {
          valid = false;
          break;
        }
        added += Number(a);
        deleted += Number(d);
        files++;
        if (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted)) {
          valid = false;
          break;
        }
      }
      if (valid) {
        additions = added;
        deletions = deleted;
        changedFiles = files;
      }
    } catch {
      // A valid status observation remains useful when the optional diff fails.
    }
  }
  return {
    dirty: state.dirty,
    additions,
    deletions,
    changedFiles,
    checkedOutBranch: state.checkedOutBranch,
  };
}

export function createLeadShutdownRuntime(host: {
  roleTransitions: Pick<
    LeadRoleTransitionRuntime,
    "beginShutdownRole" | "shutdownRole" | "clearLeadContext"
  >;
  clearStartupDefinitionRoster(): void;
  leadInboxRuntime: Pick<LeadInboxRuntime, "beginShutdown" | "shutdown">;
  drainLeadMetadata(): Promise<void>;
  controller: Pick<
    LeadController,
    | "abortSession"
    | "clearPendingStarts"
    | "clearSession"
    | "markSessionInactive"
    | "stopHealthScanner"
    | "shutdown"
  >;
  leadStatusRuntime: Pick<LeadStatusRuntime, "shutdown">;
  clearSupervisionUI(): void;
  isRoot(): boolean;
  herdRun: Pick<LeadHerdRunRuntime, "shutdown">;
}) {
  const isRoot = () => host.isRoot();
  let shutDown = false;
  return {
    async shutdown(_ctx: ExtensionContext): Promise<void> {
      if (shutDown) return;
      shutDown = true;
      host.roleTransitions.beginShutdownRole();
      host.clearStartupDefinitionRoster();
      host.leadInboxRuntime.beginShutdown();
      host.controller.abortSession();
      host.roleTransitions.shutdownRole();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          host.drainLeadMetadata(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      host.leadInboxRuntime.shutdown();
      host.controller.clearPendingStarts();
      host.controller.clearSession();
      host.leadStatusRuntime.shutdown();
      host.controller.markSessionInactive();
      host.controller.stopHealthScanner();
      host.clearSupervisionUI();
      host.roleTransitions.clearLeadContext();
      if (isRoot()) host.herdRun.shutdown();
      host.controller.shutdown();
    },
  };
}

export function createLeadSessionTreeRuntime(host: {
  controller: Pick<LeadController, "sessionActive">;
  roleTransitions: Pick<LeadRoleTransitionRuntime, "reconcileBranchRole">;
  reconcileBranchExecution(ctx: ExtensionContext): Promise<void>;
  failClosedBranchExecution(ctx: ExtensionContext): void;
  isRoot(): boolean;
  appendRoleError(ctx: ExtensionContext, error: unknown): void;
}) {
  const isRoot = () => host.isRoot();
  return {
    async sessionTree(ctx: ExtensionContext): Promise<void> {
      if (!host.controller.sessionActive()) return;
      if (isRoot()) {
        try {
          await host.reconcileBranchExecution(ctx);
        } catch (error) {
          host.appendRoleError(ctx, error);
          try {
            await host.roleTransitions.reconcileBranchRole(ctx);
          } catch (roleError) {
            host.appendRoleError(ctx, roleError);
          }
          host.failClosedBranchExecution(ctx);
          return;
        }
        try {
          await host.roleTransitions.reconcileBranchRole(ctx);
        } catch (error) {
          host.appendRoleError(ctx, error);
        }
      }
    },
  };
}

function isFreshLeadSession(ctx: ExtensionContext, reason?: SessionStartEvent["reason"]): boolean {
  return (
    reason === "new" ||
    (reason === "startup" &&
      !ctx.sessionManager.getHeader()?.parentSession &&
      !ctx.sessionManager
        .getEntries()
        .some(
          (entry) =>
            (entry.type === "custom" && entry.customType === "pi-herdsman-session-kind") ||
            entry.type === "message" ||
            entry.type === "custom_message" ||
            entry.type === "compaction" ||
            entry.type === "branch_summary" ||
            entry.type === "context_edit",
        ))
  );
}

function notifyStartupBlocked(ctx: ExtensionContext, error?: unknown): void {
  if (!ctx.hasUI) return;
  try {
    ctx.ui.notify(
      error instanceof CoordinatorStartupError
        ? error.message
        : "Herdsman startup blocked. Inspect this session's role error.",
      "error",
    );
  } catch {
    // Presentation must not interfere with failure handling.
  }
}

type PendingCoordinatorStartup = Extract<CoordinatorStartAttempt, { phase: "pending" }>;
type ClaimedCoordinatorStartup = Extract<CoordinatorStartAttempt, { phase: "claimed" }>;
type ExplicitCoordinatorStartup = {
  localBuild: RuntimeBuild;
  isCurrent(): boolean;
  verify(signal: AbortSignal): Promise<{
    attempt: PendingCoordinatorStartup;
    envelope: ReturnType<typeof decodeCoordinatorLaunchEnvelope>;
  }>;
  claim(attempt: PendingCoordinatorStartup): ClaimedCoordinatorStartup;
  attempt?: PendingCoordinatorStartup | ClaimedCoordinatorStartup;
  launch?: CoordinatorLaunch;
  stage: CoordinatorStartupFailure["stage"];
  signal?: AbortSignal;
};

export function createLeadSessionStartRuntime(host: {
  ordinaryOnly?: boolean;
  ordinaryRestore?(ctx: ExtensionContext): Promise<void>;
  prepareLeadExecution(
    ctx: ExtensionContext,
    signal: AbortSignal,
    skipProfileResolution?: boolean,
    skipAssignmentLookup?: boolean,
    strict?: boolean,
  ): Promise<void>;
  discoverSessionDefinitions(ctx: ExtensionContext): Promise<{
    definitions: AgentDefinition[];
    projectTrusted: boolean;
  }>;
  setLeadExecutionPending(pending: boolean): void;
  resumeStartupDelivery?(ctx: ExtensionContext): void;
  clearLeadExecution(ctx: ExtensionContext): void;
  hasLeadExecutionState(ctx: ExtensionContext): boolean;
  diagnostic(): void;
  autoActivateManager(ctx: ExtensionContext): boolean;
  clearDefinitionRoster(): void;
  clearChiefStartPreflight(): void;
  roleTransitions: LeadRoleTransitionRuntime;
  isRoot(): boolean;
  isManagedAgent(): boolean;
  appendRoleError(ctx: ExtensionContext, error: unknown): void;
  initializeSessionKind?(
    ctx: ExtensionContext,
    signal: AbortSignal,
    freshSession: boolean,
    explicit?: ExplicitCoordinatorStartup,
  ): Promise<void>;
  afterManagedSessionIdentityInitialized?(): void;
  verifyManagedLeadModelRestoration?(ctx: ExtensionContext, signal: AbortSignal): Promise<void>;
  verifyCoordinatorLaunch?(
    ctx: ExtensionContext,
    attempt: ClaimedCoordinatorStartup,
    startup: ExplicitCoordinatorStartup,
  ): LeadStartupAttestation;
  completeCoordinatorLaunch?(
    ctx: ExtensionContext,
    attempt: ClaimedCoordinatorStartup,
    attestation: LeadStartupAttestation,
    signal: AbortSignal,
  ): Promise<void>;
  rejectNativeAgentRestore?(ctx: ExtensionContext): boolean;
  quarantineNativeAgentRestore?(ctx: ExtensionContext): void;
  resetNativeAgentRestoreQuarantine?(ctx: ExtensionContext): void;
  sessionLeadRoleState: typeof import("./supervision.ts").sessionLeadRoleState;
  normalizeBaseTools(tools: readonly string[]): string[];
  normalizeLeadTools(tools: readonly string[]): string[];
  setLeadTools(tools: string[] | undefined): void;
  ownedTools(): ReadonlySet<string>;
  activeTools(): string[];
  failClosedRole(ctx: ExtensionContext, error: unknown): Promise<void>;
  publishLeadRole(
    ctx: ExtensionContext,
    mode: "inactive" | "active" | "suspended",
    generation: number,
  ): void;
  activateChief(ctx: ExtensionContext, resumed: true): Promise<string>;
  restoreLeadExecution(ctx: ExtensionContext, signal?: AbortSignal): Promise<void>;
  enterSuspended(ctx: ExtensionContext): void;
  enterLead(ctx: ExtensionContext): void;
  scheduleCoordinatorPresence(ctx: ExtensionContext): Promise<void>;
  controller: LeadController;
  leadInboxRuntime: LeadInboxRuntime;
  herdRun: Pick<LeadHerdRunRuntime, "restoreSession" | "finishIfIdle">;
  leadStatusRuntime: Pick<
    LeadStatusRuntime,
    "prepareSession" | "setSnapshot" | "start" | "requestRefresh" | "prime"
  >;
  clearSupervisionUI(reset?: boolean): void;
  queueLeadPresentation(ctx: ExtensionContext): void;
  setOwnTools(tools: string[] | undefined): void;
  initialStatusBreadcrumb(): BreadcrumbSegment[];
  ownToolsSnapshot(): { ownTools?: string[] };
  startSupervisionUI(ctx: ExtensionContext): void;
  setDefinitionRoster(roster: { sessionId: string; definitions: Record<string, unknown>[] }): void;
  visibleAgentCapabilities(
    ctx: ExtensionContext,
    definitions?: AgentDefinition[],
    rootPolicy?: RootDelegationPolicy,
  ): Promise<Record<string, unknown>[]>;
  rootDelegationPolicy?(): RootDelegationPolicy;
  appendDefinitionError(ctx: ExtensionContext, error: unknown): void;
}) {
  const isRoot = () => host.isRoot();
  return {
    async sessionStart(
      ctx: ExtensionContext,
      reason?: SessionStartEvent["reason"],
      explicit?: ExplicitCoordinatorStartup,
      nativeReady?: () => void,
    ): Promise<void> {
      // Check history before startup can append session identity.
      const freshSession = isFreshLeadSession(ctx, reason);
      host.diagnostic();
      host.controller.abortSession();
      host.leadInboxRuntime.beginSession();
      host.controller.clearPendingStarts();
      const present = (operation: () => void) => {
        if (!explicit && !host.ordinaryOnly) return operation();
        try {
          operation();
        } catch (error) {
          host.appendRoleError(ctx, error);
        }
      };
      present(() => host.leadStatusRuntime.prepareSession(ctx));
      if (isRoot()) {
        host.clearLeadExecution(ctx);
        host.setLeadExecutionPending(true);
      }
      const sessionSignal = host.controller.beginSession();
      if (explicit) explicit.signal = sessionSignal;
      host.controller.sessionStart();
      host.clearDefinitionRoster();
      host.clearChiefStartPreflight();
      const resetRole = host.roleTransitions.beginSessionRole(ctx);
      const { previousChiefMode, previousControllerRole, lifecycleError } =
        resetRole instanceof Promise ? await resetRole : resetRole;
      if (sessionSignal.aborted) return;
      if (previousChiefMode === "active" || previousControllerRole === "manager")
        present(() => host.clearSupervisionUI(true));
      if ((explicit || nativeReady) && lifecycleError) throw lifecycleError;
      if (lifecycleError) host.appendRoleError(ctx, lifecycleError);
      if (explicit) {
        const { attempt, envelope } = await explicit.verify(sessionSignal);
        if (sessionSignal.aborted || !explicit.isCurrent()) return;
        explicit.attempt = attempt;
        explicit.launch = validateCoordinatorLaunch(envelope, attempt.role);
        if (!sameRuntimeBuild(explicit.localBuild, explicit.launch.build))
          throw new CoordinatorStartupError(
            "Coordinator launch build differs from the launching supervisor; restart the initiating session.",
          );
      }
      host.resetNativeAgentRestoreQuarantine?.(ctx);
      if (isRoot() && host.rejectNativeAgentRestore?.(ctx)) {
        if (explicit || host.ordinaryOnly)
          throw new CoordinatorStartupError("Startup cannot restore a managed Agent session");
        host.quarantineNativeAgentRestore?.(ctx);
        host.setLeadExecutionPending(false);
        return;
      }
      if (isRoot()) present(() => host.leadStatusRuntime.prime(ctx));
      let skipLeadExecutionProfileResolution = false;
      let malformedRole = false;
      if (isRoot()) {
        const sessionId = ctx.sessionManager.getSessionId();
        try {
          await host.initializeSessionKind?.(ctx, sessionSignal, freshSession, explicit);
        } catch (error) {
          if (explicit || host.ordinaryOnly) throw error;
          malformedRole = true;
          await host.failClosedRole(ctx, error);
        }
        if (
          sessionSignal.aborted ||
          (explicit && !explicit.isCurrent()) ||
          sessionId !== ctx.sessionManager.getSessionId()
        )
          return;
        host.herdRun.restoreSession(ctx.sessionManager.getEntries(), sessionId);
        let persistedRole: SessionRole = "lead";
        let hasPersistedRole = false;
        try {
          const persisted = host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId);
          if (persisted) {
            if (host.ordinaryOnly)
              throw new Error("Ordinary terminal startup found saved supervisory role state");
            hasPersistedRole = true;
            persistedRole = persisted.role;
            if (!host.hasLeadExecutionState(ctx)) {
              const activeBaseline = host.normalizeBaseTools(host.activeTools());
              host.setLeadTools(
                persisted.role === "lead" &&
                  activeBaseline.some((name: string) => !host.ownedTools().has(name))
                  ? activeBaseline
                  : [...persisted.leadTools],
              );
            }
          } else if (!host.hasLeadExecutionState(ctx)) {
            host.setLeadTools(host.normalizeBaseTools(host.activeTools()));
          }
        } catch (error) {
          if (explicit || host.ordinaryOnly) throw error;
          malformedRole = true;
          await host.failClosedRole(ctx, error);
          if (sessionSignal.aborted) return;
        }
        skipLeadExecutionProfileResolution = persistedRole === "chief";
        host.roleTransitions.reconcileRoleTools();
        let optionalManager = false;
        let leadStateRestored = false;
        let leadStateValid = true;
        const startupIntent = explicit?.attempt;
        if (
          !host.ordinaryOnly &&
          freshSession &&
          !hasPersistedRole &&
          !startupIntent &&
          !malformedRole
        ) {
          try {
            optionalManager = host.autoActivateManager(ctx);
          } catch (error) {
            host.appendRoleError(ctx, error);
          }
        }
        if (explicit) explicit.stage = "role";
        if (
          (startupIntent?.role === "manager" || optionalManager || persistedRole === "manager") &&
          !malformedRole &&
          host.roleTransitions.canRestoreChiefState()
        ) {
          leadStateValid = host.roleTransitions.restoreChiefState(ctx);
          leadStateRestored = true;
          if (!leadStateValid) {
            if (explicit)
              throw new CoordinatorStartupError("Coordinator role state could not be restored");
            malformedRole = true;
          }
        }
        try {
          if (!malformedRole && !sessionSignal.aborted) {
            if (explicit && startupIntent?.phase === "pending") {
              if (
                persistedRole === "chief" ||
                (persistedRole === "manager" && startupIntent.role !== "manager")
              )
                throw new CoordinatorStartupError(
                  "Saved supervisory role conflicts with this Coordinator launch",
                );
              if (startupIntent.role === "assigned-lead")
                host.roleTransitions.verifyAssignedLeadIntent(ctx, startupIntent);
              if (sessionSignal.aborted || !explicit.isCurrent()) return;
              const claimed = explicit.claim(startupIntent);
              explicit.attempt = claimed;
              if (claimed.role === "manager") {
                if (claimed.recoverySessionFile)
                  await host.roleTransitions.restoreManagerFromIntent(ctx, claimed);
                else await host.roleTransitions.activateManagerFromIntent(ctx, claimed);
                if (!host.roleTransitions.activeManager())
                  throw new CoordinatorStartupError(
                    "Coordinator could not establish the requested Manager authority",
                  );
              } else {
                if (claimed.role === "lead")
                  await host.roleTransitions.activateLeadFromIntent(ctx, claimed);
                await host.roleTransitions.resolveControllerRole(
                  ctx,
                  "lead",
                  false,
                  false,
                  claimed.admission,
                );
              }
            } else if (!host.ordinaryOnly)
              await host.roleTransitions.resolveControllerRole(
                ctx,
                persistedRole,
                optionalManager && leadStateValid,
                reason === "reload",
              );
          }
        } catch (error) {
          if (sessionSignal.aborted) return;
          if (explicit || nativeReady) throw error;
          host.appendRoleError(ctx, error);
        }
        if (sessionSignal.aborted || ctx.signal?.aborted) return;
        if (optionalManager && leadStateValid)
          host.roleTransitions.finalizeOptionalManagerStartup(ctx);
        if (
          !host.ordinaryOnly &&
          !leadStateRestored &&
          !malformedRole &&
          host.roleTransitions.canRestoreChiefState() &&
          !host.roleTransitions.restoreChiefState(ctx)
        )
          malformedRole = true;
        if (explicit && malformedRole)
          throw new CoordinatorStartupError("Coordinator role state is invalid");
        try {
          if (!explicit) await host.verifyManagedLeadModelRestoration?.(ctx, sessionSignal);
        } catch (error) {
          if (sessionSignal.aborted || ctx.signal?.aborted) return;
          await host.failClosedRole(ctx, error);
          if (sessionSignal.aborted || ctx.signal?.aborted) return;
          host.setLeadExecutionPending(false);
          notifyStartupBlocked(ctx, error);
          return;
        }
        if (sessionSignal.aborted) return;
        if (malformedRole) {
          host.roleTransitions.suspendMalformedRole(ctx);
          if (!ctx.signal?.aborted) notifyStartupBlocked(ctx);
        }
        if (
          !explicit &&
          !host.ordinaryOnly &&
          host.roleTransitions.shouldRestoreChief(persistedRole)
        ) {
          try {
            await host.activateChief(ctx, true);
            if (sessionSignal.aborted) return;
            const generation = host.roleTransitions.activeChiefGeneration();
            if (generation !== undefined) host.publishLeadRole(ctx, "active", generation);
          } catch (error) {
            if (sessionSignal.aborted) return;
            if (error instanceof ProcessLockOccupiedError) {
              host.enterSuspended(ctx);
            } else {
              host.appendRoleError(ctx, error);
              if (!host.roleTransitions.consumeChiefActivationRollback()) {
                await host.restoreLeadExecution(ctx, sessionSignal);
                if (sessionSignal.aborted) return;
                host.enterLead(ctx);
              }
            }
          }
        } else if (!malformedRole) {
          try {
            host.roleTransitions.reconcileRoleTools();
          } catch (error) {
            if (explicit) throw error;
            host.appendRoleError(ctx, error);
          }
        }
        if (
          !host.ordinaryOnly &&
          !sessionSignal.aborted &&
          !malformedRole &&
          host.roleTransitions.mayPublishLeadPresence()
        )
          await host.scheduleCoordinatorPresence(ctx);
        if (sessionSignal.aborted) return;
      }
      if (explicit) explicit.stage = "delivery";
      if (isRoot() && process.env.HERDR_SOCKET_PATH && host.roleTransitions.canStartChiefInbox())
        host.leadInboxRuntime.start(ctx);
      else if (explicit && !explicit.attempt?.core)
        throw new CoordinatorStartupError("Coordinator inbox could not be initialized");
      if (isRoot() && process.env.HERDR_PANE_ID && host.roleTransitions.chiefModeInactive())
        present(() => host.queueLeadPresentation(ctx));
      host.setOwnTools(host.isManagedAgent() ? host.activeTools() : undefined);
      present(() =>
        host.leadStatusRuntime.setSnapshot({
          agents: [],
          stale: false,
          unavailable: true,
          breadcrumb: host.initialStatusBreadcrumb(),
          ...host.ownToolsSnapshot(),
        }),
      );
      const activeManager = isRoot() && host.roleTransitions.activeManager();
      if (activeManager && !sessionSignal.aborted) {
        try {
          await host.roleTransitions.reconcileCurrentManagerAssignments(ctx, !!explicit);
        } catch (error) {
          if (explicit) throw error;
          host.appendRoleError(ctx, error);
        }
      }
      if (isRoot() && (host.roleTransitions.chiefModeActive() || activeManager)) {
        present(() => host.startSupervisionUI(ctx));
      } else if (host.ordinaryOnly) {
        try {
          host.leadStatusRuntime.start(ctx);
        } catch (error) {
          ctx.ui.notify("Lead status unavailable: " + String(error), "warning");
        }
      } else present(() => host.leadStatusRuntime.start(ctx));
      let definitionSnapshot:
        | {
            definitions: AgentDefinition[];
          }
        | undefined;
      const needsLeadRoster = !(
        isRoot() &&
        (host.roleTransitions.chiefModeActive() || activeManager)
      );
      if (isRoot() && needsLeadRoster && !skipLeadExecutionProfileResolution) {
        try {
          definitionSnapshot = await host.discoverSessionDefinitions(ctx);
        } catch (error) {
          if (sessionSignal.aborted) return;
          host.appendDefinitionError(ctx, error);
          definitionSnapshot = { definitions: [] };
        }
      }
      if (sessionSignal.aborted) return;
      let attestation: LeadStartupAttestation | undefined;
      let startupExecutionApplied = false;
      if (isRoot()) {
        let startupExecutionPrepared = false;
        if (explicit) explicit.stage = "execution";
        try {
          await host.prepareLeadExecution(
            ctx,
            sessionSignal,
            skipLeadExecutionProfileResolution,
            malformedRole,
            !!explicit && explicit.attempt?.role !== "manager",
          );
          startupExecutionPrepared = true;
          if (!sessionSignal.aborted && explicit?.attempt?.phase === "claimed") {
            attestation = host.verifyCoordinatorLaunch?.(ctx, explicit.attempt, explicit);
            if (!attestation)
              throw new CoordinatorStartupError("Coordinator execution evidence is unavailable");
          }
        } finally {
          if (!sessionSignal.aborted && !explicit) {
            host.setLeadExecutionPending(false);
            try {
              host.roleTransitions.reconcileRoleTools();
              startupExecutionApplied = startupExecutionPrepared;
            } catch (error) {
              host.appendRoleError(ctx, error);
            }
            if (needsLeadRoster) host.leadStatusRuntime.requestRefresh();
          }
        }
        if (explicit && !sessionSignal.aborted) {
          explicit.stage = "execution";
          host.setLeadExecutionPending(false);
          host.roleTransitions.reconcileRoleTools();
          explicit.stage = "delivery";
        }
      }
      if (sessionSignal.aborted) return;
      if (!explicit?.attempt?.core) await host.leadInboxRuntime.cleanupManagedPeerInbox?.(ctx);
      if (sessionSignal.aborted) return;
      if (!explicit && isRoot() && host.roleTransitions.chiefModeInactive())
        await host.publishLeadRole(ctx, "inactive", host.roleTransitions.currentRoleGeneration());
      if (needsLeadRoster) {
        try {
          const definitions = await host.visibleAgentCapabilities(
            ctx,
            definitionSnapshot?.definitions,
            isRoot() ? (host.rootDelegationPolicy?.() ?? new Set<string>()) : "all",
          );
          if (sessionSignal.aborted) return;
          if (!host.ordinaryOnly || definitions.length) {
            host.setDefinitionRoster({
              sessionId: ctx.sessionManager.getSessionId(),
              definitions,
            });
          }
        } catch (error) {
          if (sessionSignal.aborted) return;
          host.clearDefinitionRoster();
          host.appendDefinitionError(ctx, error);
        }
      }
      if (host.isManagedAgent()) {
        host.leadStatusRuntime.requestRefresh();
        return;
      }
      if (sessionSignal.aborted) return;
      if (host.ordinaryRestore) {
        if (!startupExecutionApplied)
          throw new Error("Ordinary restore startup execution is unavailable");
        await host.ordinaryRestore(ctx);
        if (!sessionSignal.aborted) await host.controller.recoverRuntimes(ctx, sessionSignal);
      }
      if (!host.ordinaryOnly && !explicit?.attempt?.core) {
        await host.controller.recoverRuntimes(ctx, sessionSignal);
        if (sessionSignal.aborted) return;
        if (isRoot() && !explicit) host.herdRun.finishIfIdle(ctx);
        host.controller.startHealthScanner(ctx, sessionSignal);
      }
      if (explicit?.attempt?.phase === "claimed" && attestation) {
        explicit.stage = "publication";
        await host.completeCoordinatorLaunch?.(ctx, explicit.attempt, attestation, sessionSignal);
        if (!sessionSignal.aborted && !ctx.signal?.aborted) {
          startupExecutionApplied = true;
          present(() => host.herdRun.finishIfIdle(ctx));
          try {
            await host.publishLeadRole(
              ctx,
              "inactive",
              host.roleTransitions.currentRoleGeneration(),
            );
          } catch (error) {
            host.appendRoleError(ctx, error);
          }
          if (needsLeadRoster) present(() => host.leadStatusRuntime.requestRefresh());
        }
      }
      // Startup already attempted an initial drain while execution was gated.
      if (
        startupExecutionApplied &&
        !sessionSignal.aborted &&
        !ctx.signal?.aborted &&
        !malformedRole
      ) {
        nativeReady?.();
        host.resumeStartupDelivery?.(ctx);
      }
    },
  };
}

function renderChiefEnvironment({
  projectsDirectory,
  workspaces,
  workspaceInventoryAvailable,
  projects,
  projectFolders,
  complete,
  diagnostics,
}: import("./project-discovery.ts").EnvironmentObservation): string {
  // Native labels and paths are data, not prompt structure.
  const quote = (value: string) =>
    JSON.stringify(value.length > 256 ? `${value.slice(0, 255)}…` : value).replace(
      /[<>\p{Cf}\u007f-\u009f\u2028\u2029]/gu,
      (character) =>
        character
          .split("")
          .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
    );
  const lines = ["## Current environment", `Projects directory: ${quote(projectsDirectory)}`];
  let omitted = false;
  const section = (title: string, rows: string[]) => {
    lines.push("", title);
    lines.push(...(rows.length ? rows.slice(0, 20) : ["(none observed)"]));
    if (rows.length > 20) {
      omitted = true;
      lines.push(`${rows.length - 20} more omitted.`);
    }
  };
  if (workspaceInventoryAvailable) {
    section(
      "Open Herdr workspaces:",
      workspaces.map(({ workspaceId, label, path, paneDirectory, canonicalRepoKey, current }) =>
        [
          `- ${quote(workspaceId)}`,
          label === undefined ? "" : quote(label),
          current ? "[current]" : "",
          path === undefined ? "[path unresolved]" : quote(path),
          paneDirectory === undefined ? "" : `[pane directory: ${quote(paneDirectory)}]`,
          canonicalRepoKey === undefined ? "" : `[Git: ${quote(canonicalRepoKey)}]`,
        ]
          .filter(Boolean)
          .join(" "),
      ),
    );
  } else {
    lines.push("", "Herdr workspace inventory unavailable.");
  }
  const openPaths = new Set(workspaces.map((workspace) => workspace.path));
  section(
    "Verified Git projects:",
    projects.map((project) => {
      const checkout =
        project.primaryCheckoutPath ?? project.linkedCheckoutPaths?.[0] ?? project.canonicalRepoKey;
      const closedLinked =
        project.linkedCheckoutPaths?.filter((path) => path !== checkout && !openPaths.has(path)) ??
        [];
      const linked = closedLinked.slice(0, 2).map(quote).join(", ");
      const more = closedLinked.length > 2 ? ` (+${closedLinked.length - 2} more)` : "";
      if (more) omitted = true;
      return `- ${quote(checkout)} — Manager: ${project.managerStatus}${
        linked ? `; linked checkouts without an observed workspace: ${linked}${more}` : ""
      }`;
    }),
  );
  section(
    "Other project folders (shallow scan):",
    projectFolders.filter((path) => !openPaths.has(path)).map((path) => `- ${quote(path)}`),
  );
  lines.push("", `Observation: ${complete ? "complete within shallow scope" : "incomplete"}.`);
  if (!complete && diagnostics.length) lines.push(diagnostics.slice(0, 3).join("; ") + ".");
  if (!complete || omitted) lines.push("Use list_environment for more detail.");
  return lines.join("\n");
}

export function createLeadAgentEventRuntime(host: {
  drainRetirementNotices(ctx: ExtensionContext, preflight: boolean): Promise<number>;
  isCurrentChief(ctx: ExtensionContext): boolean;
  setActiveTools(tools: readonly string[]): void;
  canListAgents?(): boolean;
  getThinkingLevel?(): string;
  chiefTools: readonly string[];
  managerTools?: readonly string[];
  leadInboxRuntime: Pick<LeadInboxRuntime, "holdStartPreflight" | "agentSettled">;
  prepareSupervisionMessage(
    ctx: ExtensionContext,
    inventory?: HerdrSessionSnapshot,
  ): Promise<{ customType: string; content: string; display: boolean } | undefined>;
  observeChiefTopology?(ctx: ExtensionContext): Promise<HerdrSessionSnapshot>;
  discoverChiefEnvironmentSnapshot?(
    ctx: ExtensionContext,
    inventory: HerdrSessionSnapshot | null,
  ): Promise<import("./project-discovery.ts").EnvironmentObservation>;
  sendMessage(message: { customType: string; content: string; display: boolean }): void;
  chiefSystemPrompt(options: BuildSystemPromptOptions, body: string): string;
  isActiveManager(): boolean;
  roleCharter(ctx: ExtensionContext): string;
  currentChiefAllowedTools(ctx: ExtensionContext): readonly string[] | undefined;
  currentManagerAllowedTools?(ctx: ExtensionContext): readonly string[] | undefined;
  currentLeadAllowedTools?(): readonly string[] | undefined;
  currentLeadRelativePolicy?():
    | {
        excluded: readonly string[];
        owned: ReadonlySet<string>;
        allowedOwned: ReadonlySet<string>;
      }
    | undefined;
  reconcileRoleTools?(): void;
  supervisoryProfileBody(ctx: ExtensionContext, role: "manager" | "chief"): string;
  isActiveLead(): boolean;
  executionPrompt(): string | undefined;
  prepareLeadSupervisorStateMessage(ctx: ExtensionContext): Promise<
    | {
        destination?: "manager" | "chief";
        message: { customType: string; content: string; display: boolean } | undefined;
      }
    | undefined
  >;
  selectSupervisorTool?(destination?: "manager" | "chief"): void;
  definitionRoster(): { sessionId: string; definitions: Record<string, unknown>[] } | undefined;
  modelCatalog?(ctx: ExtensionContext): string | undefined;
  isRoleSuspended(): boolean;
  consumeChiefStartPreflight(ctx: ExtensionContext): void;
  herdRun: Pick<
    LeadHerdRunRuntime,
    "agentStarted" | "agentSettled" | "turnEnd" | "beforeSettle" | "hasActiveTurn"
  >;
  controller: Pick<LeadController, "settleAsks" | "sessionSignal" | "settleResults">;
}) {
  return {
    async beforeAgentStart(
      event: any,
      ctx: ExtensionContext,
    ): Promise<{ systemPrompt: string } | undefined> {
      if (host.isCurrentChief(ctx)) {
        const allowedTools = host.currentChiefAllowedTools(ctx) ?? host.chiefTools;
        host.setActiveTools(allowedTools);
        const catalog = allowedTools.includes("delegate_agent")
          ? host.modelCatalog?.(ctx)
          : undefined;
        host.leadInboxRuntime.holdStartPreflight(ctx);
        const sessionId = ctx.sessionManager.getSessionId();
        const inventory = await host.observeChiefTopology?.(ctx).catch(() => undefined);
        const message = await host.prepareSupervisionMessage(ctx, inventory);
        if (message) host.sendMessage(message);
        const discovery = await host
          .discoverChiefEnvironmentSnapshot?.(ctx, inventory ?? null)
          .catch(() => undefined);
        const environment = discovery
          ? renderChiefEnvironment(discovery)
          : host.discoverChiefEnvironmentSnapshot
            ? "## Current environment\n\nObservation: incomplete; environment unavailable. Use list_environment for more detail."
            : "";
        if (
          !host.isCurrentChief(ctx) ||
          host.isRoleSuspended() ||
          ctx.sessionManager.getSessionId() !== sessionId
        )
          return;
        return {
          systemPrompt:
            host.chiefSystemPrompt(
              event.systemPromptOptions,
              `${host.supervisoryProfileBody(ctx, "chief")}\n\n${environment}`,
            ) + (catalog ? `\n\n## agent_models\n\n${catalog}` : ""),
        };
      }
      event.systemPromptOptions ??= {};
      const sections = (event.systemPromptOptions.sections ??= {});
      sections.pi_herdsman_role = host.roleCharter(ctx);
      delete sections.agent_models;
      if (host.isActiveManager()) {
        delete sections.pi_herdsman_lead_execution;
        delete sections.agent_definitions;
        const message = await host.prepareSupervisionMessage(ctx);
        if (message) host.sendMessage(message);
        await host.drainRetirementNotices(ctx, true);
        try {
          host.reconcileRoleTools?.();
        } catch (error) {
          host.setActiveTools([]);
          throw error;
        }
        sections.pi_herdsman_role = host.roleCharter(ctx);
        const catalog = host.modelCatalog?.(ctx);
        if (catalog) sections.agent_models = catalog;
        return;
      }
      try {
        if (
          host.currentLeadAllowedTools?.() !== undefined ||
          host.currentLeadRelativePolicy?.() !== undefined
        )
          host.reconcileRoleTools?.();
      } catch (error) {
        host.setActiveTools([]);
        throw error;
      }
      const activeLead = host.isActiveLead() && !host.isRoleSuspended();
      const sessionId = ctx.sessionManager.getSessionId();
      const supervisorState = activeLead
        ? await host.prepareLeadSupervisorStateMessage(ctx)
        : undefined;
      if (
        activeLead &&
        host.isActiveLead() &&
        !host.isRoleSuspended() &&
        ctx.sessionManager.getSessionId() === sessionId
      ) {
        host.selectSupervisorTool?.(supervisorState?.destination);
        if (supervisorState?.message) host.sendMessage(supervisorState.message);
      } else host.selectSupervisorTool?.();
      const roster = activeLead ? host.definitionRoster() : undefined;
      const prompt = activeLead ? host.executionPrompt() : undefined;
      applyLeadPrompt(
        event,
        prompt,
        roster && roster.sessionId === ctx.sessionManager.getSessionId()
          ? definitionRosterPrompt(
              roster.definitions,
              host.canListAgents?.() !== false,
              executionInheritance(ctx, host.getThinkingLevel?.()),
            )
          : undefined,
      );
      const catalog = activeLead ? host.modelCatalog?.(ctx) : undefined;
      if (catalog) sections.agent_models = catalog;
      return;
    },
    agentStart(ctx: ExtensionContext): void {
      host.consumeChiefStartPreflight(ctx);
      if (host.isActiveLead()) host.herdRun.agentStarted(ctx);
    },
    async agentSettled(ctx: ExtensionContext, aborted: boolean): Promise<void> {
      host.leadInboxRuntime.agentSettled();
      host.controller.settleAsks(ctx, host.controller.sessionSignal());
      try {
        if (host.isActiveLead() || host.herdRun.hasActiveTurn())
          await host.herdRun.agentSettled(ctx, aborted);
      } finally {
        await host.controller.settleResults(ctx, host.controller.sessionSignal()).catch(() => {});
      }
    },
    turnEnd(): void {
      if (!host.isActiveManager() || host.isRoleSuspended()) return;
      try {
        host.reconcileRoleTools?.();
      } catch (error) {
        host.setActiveTools([]);
        throw error;
      }
    },
    toolCall(event: any, ctx: ExtensionContext): { block: true; reason: string } | undefined {
      if (host.isCurrentChief(ctx)) {
        if ((host.currentChiefAllowedTools(ctx) ?? host.chiefTools).includes(event.toolName))
          return undefined;
        return {
          block: true,
          reason: "Tool is unavailable in the active Chief profile.",
        };
      }
      if (!host.isActiveManager()) {
        try {
          const relative = host.currentLeadRelativePolicy?.();
          if (relative) {
            if (relative.excluded.some((pattern) => matchesToolPattern(pattern, event.toolName)))
              return {
                block: true,
                reason: "Tool is excluded by the active Lead profile.",
              };
            if (relative.owned.has(event.toolName) && !relative.allowedOwned.has(event.toolName))
              return {
                block: true,
                reason: "Tool is unavailable in the active Lead profile.",
              };
            return undefined;
          }
          const allowed = host.currentLeadAllowedTools?.();
          if (!allowed || allowed.includes(event.toolName)) return undefined;
        } catch {
          return {
            block: true,
            reason: "Lead tool authorization is unavailable.",
          };
        }
        return {
          block: true,
          reason: "Tool is unavailable in the active Lead profile.",
        };
      }
      try {
        if (
          (host.currentManagerAllowedTools?.(ctx) ?? host.managerTools ?? []).includes(
            event.toolName,
          )
        )
          return undefined;
      } catch {
        return {
          block: true,
          reason: "Manager tool authorization is unavailable.",
        };
      }
      return {
        block: true,
        reason: "Tool is unavailable in the active Manager profile.",
      };
    },
  };
}

function leadSessionKindEvidence(entries: readonly unknown[], sessionId: string) {
  return {
    identity: readSessionKind(entries, sessionId),
    binding: readCoordinatorDefinitionBinding(entries, sessionId),
  };
}

function assertFreshOrdinaryLeadIdentity(ctx: ExtensionContext): void {
  const sessionId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  const { identity, binding } = leadSessionKindEvidence(entries, sessionId);
  const assignments = globalProjectAssignmentSnapshot();
  if (
    identity ||
    binding ||
    assignments.has(sessionId) ||
    sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId) ||
    entries.some(
      (entry) =>
        !(
          entry.type === "model_change" ||
          entry.type === "thinking_level_change" ||
          (entry.type === "message" && entry.message.role === "system")
        ),
    )
  )
    throw new Error(
      "Fresh ordinary Lead required; saved role, assigned session or prior session history found",
    );
}

export function resolveLeadProfile(
  ctx: ExtensionContext,
  name: string,
  resolve: LeadRuntimeOptions["commandHost"]["resolveDefinition"],
  validateAgentReferences = true,
): AgentDefinition {
  const definition = resolve("lead", name, {
    ...(ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {}),
    onWarning: (message) => notifyDefinitionWarning(ctx, message),
    ...(!validateAgentReferences ? { validateAgentReferences: false } : {}),
  });
  return {
    ...definition,
    body: expandAgentBodyFiles(definition.body, [], definition.name + " execution profile"),
  };
}

// Agent discovery must not discard an independently valid ordinary Flexible profile.
export async function discoverLeadStartupDefinitions(
  ctx: ExtensionContext,
  discover: LeadRuntimeOptions["commandHost"]["contextAgentDefinitions"],
  onError: (error: unknown) => void,
): Promise<AgentDefinition[] | undefined> {
  try {
    return (await discover(ctx)).definitions;
  } catch (error) {
    onError(error);
    return undefined;
  }
}

export function leadProfileDelegationPolicy(
  ctx: ExtensionContext,
  profile: AgentDefinition,
  definitions?: AgentDefinition[],
): RootDelegationPolicy {
  const agents = profile.frontmatter.agents;
  if (agents?.length === 0) return new Set<string>();
  validateRoleAgentDefinitionReferences(
    profile,
    definitions ??
      discoverAgentDefinitions({
        ...(ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {}),
        onWarning: (message) => notifyDefinitionWarning(ctx, message),
      }),
  );
  return agents === undefined ? "all" : new Set(agents);
}

export function restrictLeadAgentTools(
  tools: readonly string[],
  policy: RootDelegationPolicy,
  hasOwned: boolean,
): string[] {
  const mayDelegate = policy === "all" || policy.size > 0;
  return tools.filter((name) => {
    if (!(AGENT_COORDINATION_TOOLS as readonly string[]).includes(name)) return true;
    if (name === "delegate_agent" || name === "resume_agent") return mayDelegate;
    return mayDelegate || hasOwned;
  });
}

export function applyLeadPrompt(
  event: { systemPromptOptions?: Pick<BuildSystemPromptOptions, "sections"> },
  profile: string | undefined,
  roster: string | undefined,
) {
  const sections = ((event.systemPromptOptions ??= {}).sections ??= {});
  if (profile) sections.pi_herdsman_lead_execution = profile;
  else delete sections.pi_herdsman_lead_execution;
  if (roster) sections.agent_definitions = roster;
  else delete sections.agent_definitions;
}

export function registerLeadRuntime(pi: ExtensionAPI, options: LeadRuntimeOptions) {
  pi.registerFlag(COORDINATOR_LAUNCH_FLAG, {
    type: "string",
    description: "Herdsman supervised Coordinator launch intent",
  });
  const ordinaryTerminal = options.ordinaryTerminal;
  const { execution } = options.controllerServices;
  const coreTerminal = execution.kind === "core" ? execution.terminal : undefined;
  let releaseTerminalAdmission: (() => void) | undefined;
  const hasOrdinaryTerminalAdmission = (ctx: ExtensionContext) =>
    !!releaseTerminalAdmission &&
    sessionKind?.kind === "ordinary" &&
    ctx.sessionManager.getSessionId() === sessionKind.sessionId &&
    !leadExecutionPending;
  const assertOrdinaryTerminal = (ctx: ExtensionContext) => {
    if (!hasOrdinaryTerminalAdmission(ctx) || verifiedActiveRootRole("lead") !== "lead")
      throw new Error("This action requires a verified ordinary Lead");
  };
  const revokeTerminalAdmission = () => {
    const release = releaseTerminalAdmission;
    releaseTerminalAdmission = undefined;
    release?.();
  };
  const statusRuntime = createAgentStatusRuntime();
  let invalidateSupervisionWidget = () => {};
  let getLocalActivity: (
    ctx: ExtensionContext,
  ) => import("./presentation.ts").LocalHeaderActivity = () => "unknown";
  const leadRuntime = options.leadRuntime ?? createLeadRuntimeState();
  const leadToolState =
    options.leadToolState ??
    createLeadToolState(
      () => pi.getAllTools(),
      options.ownedToolNames,
      options.leadCoordinationToolNames,
      options.supervisorToolNames,
    );
  options.leadRuntime = leadRuntime;
  options.leadToolState = leadToolState;
  options.onLeadRuntimeReady?.(leadRuntime, leadToolState);
  let leadExecution:
    | {
        mode: LeadExecutionMode;
        definition: AgentDefinition;
        valid: true;
        managed: boolean;
      }
    | {
        mode: LeadExecutionMode;
        valid: false;
        managed: boolean;
        nativeOnly?: true;
      }
    | undefined;
  let sessionKind: SessionKindEntry | undefined;
  let selectedSupervisor: "manager" | "chief" | undefined;
  let supervisorSelectionGeneration = 0;
  const clearSupervisorSelection = () => {
    selectedSupervisor = undefined;
    supervisorSelectionGeneration++;
  };
  let assignedLeadDefinitionName = MANAGED_LEAD_DEFINITION_NAME;
  let verifiedManagedAssignment: { sessionId: string; assignment: ProjectAssignment } | undefined;
  let managedLifecycle: "assigned" | "unavailable" | "retired" = "unavailable";
  let assignmentVerificationGeneration = 0;
  let leadExecutionPending = false;
  let startupExecutionDeliveryBlocked = false;
  let coordinatorStartupDeliveryBlocked = false;
  let startupTools: string[] = [];
  let startupWasManaged = false;
  let quarantinedSessionId: string | undefined;
  const isQuarantinedSession = (ctx?: ExtensionContext): boolean =>
    !!quarantinedSessionId && (!ctx || ctx.sessionManager.getSessionId() === quarantinedSessionId);
  let supervisoryProfile: SupervisoryProfile | undefined;
  let inheritedProjection:
    | {
        mode: LeadExecutionMode;
        excluded: readonly string[];
        injected: readonly string[];
      }
    | undefined;
  let reportedDelegationFailureSessionId: string | undefined;
  const reportedDelegationFailures = new Set<string>();
  const prepareSupervisoryProfile = (
    ctx: ExtensionContext,
    role: "manager" | "chief",
  ): SupervisoryProfile => {
    const sessionId = ctx.sessionManager.getSessionId();
    const binding =
      role === "manager"
        ? readCoordinatorDefinitionBinding(ctx.sessionManager.getEntries(), sessionId)
        : undefined;
    const name =
      role === "manager"
        ? binding?.category === "manager"
          ? binding.name
          : MANAGER_DEFINITION_NAME
        : CHIEF_DEFINITION_NAME;
    const definition = options.commandHost.resolveDefinition(role, name, {
      ...(ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {}),
      onWarning: (message) => notifyDefinitionWarning(ctx, message),
    });
    const prepared = {
      ...definition,
      body: expandAgentBodyFiles(definition.body, [], `${role} role profile`),
    };
    const baseline =
      role === "manager"
        ? (leadToolState.getLeadTools() ?? leadToolState.normalizeBaseTools(pi.getActiveTools()))
        : [];
    return {
      role,
      definition: prepared,
      baseline,
      sessionId,
      valid: true,
    };
  };
  const fallbackSupervisoryProfile = (
    ctx: ExtensionContext,
    role: "manager" | "chief",
  ): SupervisoryProfile => ({
    role,
    definition: {
      category: role,
      name: role === "manager" ? MANAGER_DEFINITION_NAME : CHIEF_DEFINITION_NAME,
      path: "",
      frontmatter: {},
      body: "",
    },
    baseline: [],
    sessionId: ctx.sessionManager.getSessionId(),
    valid: false,
  });
  const commitSupervisoryProfile = (profile: SupervisoryProfile | undefined) => {
    supervisoryProfile = profile;
  };
  const currentSupervisoryProfile = (ctx: ExtensionContext, role: "manager" | "chief") =>
    supervisoryProfile?.role === role &&
    supervisoryProfile.sessionId === ctx.sessionManager.getSessionId()
      ? supervisoryProfile
      : undefined;
  const hasOwnedRootAgents = (ctx: ExtensionContext): boolean => {
    try {
      const { states } = roleHost.scanAgentStates();
      return states.some(({ state }) => state.ownerSessionId === ctx.sessionManager.getSessionId());
    } catch {
      return false;
    }
  };
  const verifiedActiveRootRole = (role?: SessionRole) => {
    const state = leadRuntime;
    const currentRole = activeLeadRole(state);
    if (state.roleSuspended || !state.leadContext || (role !== undefined && role !== currentRole))
      return undefined;
    const sessionId = state.leadContext.sessionManager.getSessionId();
    if (currentRole === "lead" && state.controllerRole === "lead") return "lead" as const;
    if (currentRole === "manager" && state.managerLease) {
      try {
        const descriptor = roleHost.readManagerDescriptor(
          roleHost.supervisionRuntime(),
          state.managerLease.descriptor.canonicalRepoKey,
        );
        if (
          descriptor &&
          roleHost.sameManagerDescriptor(descriptor, state.managerLease.descriptor) &&
          descriptor.piSessionId === sessionId
        ) {
          const profile = currentSupervisoryProfile(state.leadContext, "manager");
          if (profile?.valid) return "manager" as const;
        }
      } catch {}
    }
    if (currentRole === "chief" && state.chiefMode === "active" && state.chiefLease) {
      try {
        const descriptor = roleHost.readChiefDescriptor(roleHost.supervisionRuntime().descriptor);
        if (
          roleHost.sameChiefDescriptor(descriptor, state.chiefLease.descriptor) &&
          roleHost.chiefLeaseIsHeld(roleHost.supervisionRuntime()) &&
          descriptor.piSessionId === sessionId
        ) {
          const profile = currentSupervisoryProfile(state.leadContext, "chief");
          if (profile?.valid) return "chief" as const;
        }
      } catch {}
    }
    return undefined;
  };
  const verifiedNativeOnlyFlexibleExecution = (ctx?: ExtensionContext): boolean => {
    const currentContext = ctx ?? leadRuntime.leadContext;
    const executionSessionId = currentContext?.sessionManager.getSessionId();
    if (
      !currentContext ||
      !executionSessionId ||
      !leadExecution ||
      leadExecution.valid ||
      !leadExecution.nativeOnly ||
      leadExecution.managed ||
      leadExecution.mode !== "flexible" ||
      sessionKind?.kind !== "ordinary" ||
      sessionKind.sessionId !== executionSessionId ||
      isQuarantinedSession(currentContext) ||
      leadRuntime.roleSuspended ||
      verifiedActiveRootRole() !== "lead"
    )
      return false;
    try {
      return !readCoordinatorDefinitionBinding(
        currentContext.sessionManager.getEntries(),
        executionSessionId,
      );
    } catch {
      return false;
    }
  };
  const leadDelegationPolicy = (
    ctx: ExtensionContext,
    definition: AgentDefinition,
  ): RootDelegationPolicy => {
    try {
      const policy = leadProfileDelegationPolicy(ctx, definition);
      reportedDelegationFailureSessionId = undefined;
      reportedDelegationFailures.clear();
      return policy;
    } catch (error) {
      const sessionId = ctx.sessionManager.getSessionId();
      if (reportedDelegationFailureSessionId !== sessionId) {
        reportedDelegationFailureSessionId = sessionId;
        reportedDelegationFailures.clear();
      }
      const message = String(error);
      if (!reportedDelegationFailures.has(message)) {
        reportedDelegationFailures.add(message);
        options.sessionStartOptions.appendDefinitionError(ctx, error);
      }
      return new Set<string>();
    }
  };
  const ordinaryProfileName = (mode: LeadExecutionMode, definition?: AgentDefinition) =>
    definition &&
    ![FLEXIBLE_LEAD_DEFINITION_NAME, ORCHESTRATOR_LEAD_DEFINITION_NAME].includes(definition.name)
      ? definition.name
      : mode === "orchestrate"
        ? "Orchestrator Lead"
        : "Flexible Lead";
  const syncRootSessionName = (ctx: ExtensionContext): void => {
    try {
      if (
        sessionKind?.kind !== "ordinary" ||
        sessionKind.sessionId !== ctx.sessionManager.getSessionId() ||
        isQuarantinedSession(ctx) ||
        !controller.sessionActive() ||
        controller.sessionSignal()?.aborted
      ) {
        return;
      }

      if (!options.commandHost.readConfig().automaticSessionNames) return;

      const role = verifiedActiveRootRole();
      if (role === "chief") syncAutomaticSessionName(pi, ctx, "Chief");
      else if (role === "manager") syncAutomaticSessionName(pi, ctx, "Manager");
      else if (
        role === "lead" &&
        leadExecution &&
        !leadExecution.managed &&
        (leadExecution.valid || verifiedNativeOnlyFlexibleExecution(ctx))
      )
        syncAutomaticSessionName(
          pi,
          ctx,
          ordinaryProfileName(
            leadExecution.mode,
            leadExecution.valid ? leadExecution.definition : undefined,
          ),
        );
    } catch {
      // Optional presentation must not interrupt the caller.
    }
  };
  const activeRootRoleForPresentation = () =>
    verifiedActiveRootRole() as "lead" | "manager" | "chief" | undefined;
  const rootDelegationPolicy = (): RootDelegationPolicy => {
    const role = verifiedActiveRootRole();
    if (!sessionKind || (sessionKind.kind === "managed" && managedLifecycle !== "assigned"))
      return new Set<string>();
    if (role === "lead") {
      if (!leadExecution?.valid) return new Set<string>();
      if (
        ordinaryTerminal &&
        (!releaseTerminalAdmission ||
          leadExecutionPending ||
          !coreTerminal?.owner() ||
          !leadToolState
            .projectLeadTools(leadToolState.getLeadTools() ?? [], leadExecution.definition)
            .includes("delegate_agent"))
      )
        return new Set<string>();
      const ctx = leadRuntime.leadContext;
      if (!ctx || sessionKind?.sessionId !== ctx.sessionManager.getSessionId())
        return new Set<string>();
      return leadDelegationPolicy(ctx, leadExecution.definition);
    }
    if (role === "manager" || role === "chief") {
      if (
        ordinaryTerminal &&
        (!releaseTerminalAdmission || coreTerminal?.owner()?.sessionId !== sessionKind.sessionId)
      )
        return new Set<string>();
      const profile = currentSupervisoryProfile(leadRuntime.leadContext!, role);
      if (profile?.valid) {
        try {
          validateRoleAgentDefinitionReferences(
            profile.definition,
            discoverAgentDefinitions(
              leadRuntime.leadContext!.isProjectTrusted()
                ? {
                    projectRoot: leadRuntime.leadContext!.cwd,
                    onWarning: (message) =>
                      notifyDefinitionWarning(leadRuntime.leadContext!, message),
                  }
                : {
                    onWarning: (message) =>
                      notifyDefinitionWarning(leadRuntime.leadContext!, message),
                  },
            ),
          );
          return new Set(profile.definition.frontmatter.agents ?? []);
        } catch (error) {
          options.sessionStartOptions.appendDefinitionError(leadRuntime.leadContext!, error);
        }
      }
    }
    return new Set<string>();
  };
  const rootDelegationGeneration = (): RootDelegationGeneration => {
    const state = leadRuntime;
    const ctx = state.leadContext;
    const role = verifiedActiveRootRole();
    const sessionId = ctx?.sessionManager.getSessionId() ?? "";
    return {
      sessionId,
      roleGeneration: state.chiefModeGeneration,
      role,
      sessionKind: sessionKind?.sessionId === sessionId ? sessionKind.kind : undefined,
      authority:
        role === "manager" ? state.managerLease : role === "chief" ? state.chiefLease : undefined,
      profile:
        role === "lead"
          ? leadExecution
          : role === "manager" || role === "chief"
            ? currentSupervisoryProfile(ctx!, role)
            : undefined,
    };
  };
  const ownedAgentManagementTools = (ctx: ExtensionContext): string[] =>
    hasOwnedRootAgents(ctx)
      ? AGENT_COORDINATION_TOOLS.filter(
          (name) => name !== "delegate_agent" && name !== "resume_agent",
        )
      : [];
  const supervisoryAgentTools = (ctx: ExtensionContext, definition: AgentDefinition): string[] => {
    if (
      ordinaryTerminal &&
      (!releaseTerminalAdmission ||
        coreTerminal?.owner()?.sessionId !== ctx.sessionManager.getSessionId() ||
        !verifiedActiveRootRole())
    )
      return [];
    const discovery = definition.frontmatter.agents?.length
      ? ["list_agents", "delegate_agent", ...(!ordinaryTerminal ? ["resume_agent"] : [])]
      : [];
    return leadToolState.appendRegisteredTools(
      [],
      [...discovery, ...ownedAgentManagementTools(ctx)],
    );
  };
  const supervisoryTools = (
    ctx: ExtensionContext,
    role: "manager" | "chief",
  ): string[] | undefined => {
    const profile = currentSupervisoryProfile(ctx, role);
    if (!profile) return undefined;
    const permitted = new Set(
      supervisoryAgentTools(ctx, profile.definition).filter((name) => {
        if (name !== "delegate_agent" && name !== "resume_agent") return true;
        const policy = rootDelegationPolicy();
        return policy === "all" || policy.size > 0;
      }),
    );
    const required = [
      ...(role === "manager"
        ? options.roleTransitionHost.managerTools
        : options.roleTransitionHost.chiefTools),
      ...supervisoryAgentTools(ctx, profile.definition),
    ];
    const projected =
      profile.valid && !leadRuntime.roleSuspended
        ? leadToolState.projectRoleTools(profile.baseline, profile.definition, required)
        : leadToolState.appendRegisteredTools([], required);
    const tools = projected.filter(
      (name) =>
        (role === "manager"
          ? name !== "message_manager"
          : name !== "message_manager" && name !== "message_chief") &&
        (!(AGENT_COORDINATION_TOOLS as readonly string[]).includes(name) || permitted.has(name)),
    );
    for (const name of permitted) if (!tools.includes(name)) tools.push(name);
    return tools;
  };
  const persistLeadExecution = (mode: LeadExecutionMode, tools: readonly string[]): void => {
    pi.appendEntry("pi-herdsman-lead-execution", {
      sessionId: sessionKind?.sessionId,
      mode,
      leadTools: [...tools],
    });
  };
  const inheritedProjectionFor = (
    mode: LeadExecutionMode,
    definition: AgentDefinition,
    baseline: readonly string[],
    projected: readonly string[],
  ) => {
    const policy = configuredToolPolicy(definition, []);
    if (policy.mode === "explicit") return undefined;
    return {
      mode,
      excluded: policy.excluded,
      injected: leadToolState
        .normalizeBaseTools(projected)
        .filter((name) => !baseline.includes(name)),
    };
  };
  const nativeInheritedProjectionFor = (mode: LeadExecutionMode) => ({
    mode,
    excluded: [] as string[],
    injected: [] as string[],
  });
  const captureInheritedTools = (): void => {
    const projection = inheritedProjection;
    if (!projection) return;
    if (sessionKind?.kind !== "ordinary") {
      inheritedProjection = undefined;
      return;
    }

    const saved = leadToolState.getLeadTools() ?? [];
    const excluded = (name: string) =>
      projection.excluded.some((pattern) => matchesToolPattern(pattern, name));
    const preserveNativeProjection =
      verifiedNativeOnlyFlexibleExecution() &&
      projection.mode === "flexible" &&
      projection.excluded.length === 0 &&
      projection.injected.length === 0;
    const active = leadToolState
      .normalizeBaseTools(pi.getActiveTools())
      .filter((name) => !excluded(name) && !projection.injected.includes(name));
    const next = leadToolState.normalizeBaseTools([
      ...active,
      ...(preserveNativeProjection ? [] : saved.filter(excluded)),
    ]);
    if (sameToolSelection(saved, next)) {
      if (!preserveNativeProjection) inheritedProjection = undefined;
      return;
    }

    persistLeadExecution(projection.mode, next);
    leadToolState.setLeadTools(next);
    if (!preserveNativeProjection) inheritedProjection = undefined;
  };
  let roleTransitions!: ReturnType<typeof createLeadRoleTransitions>;
  let identityRuntime!: ReturnType<typeof createLeadIdentityRuntime>;
  const liveAgent: typeof identityRuntime.liveAgent = (...args) =>
    identityRuntime.liveAgent(...args);
  const remoteChiefAgent: typeof identityRuntime.remoteChiefAgent = (...args) =>
    identityRuntime.remoteChiefAgent(...args);
  const liveLead: typeof identityRuntime.liveLead = (...args) => identityRuntime.liveLead(...args);
  let reconcilingTree = false;
  const transitionBlocksDelivery = () => roleTransitions.explicitInProgress() || reconcilingTree;
  const executionDeliveryBlocked = () =>
    coordinatorStartupDeliveryBlocked ||
    startupExecutionDeliveryBlocked ||
    transitionBlocksDelivery();
  const coordinationServices = {
    withProjectAssignmentLock: <T>(
      repoKey: string,
      branch: string,
      operation: () => Promise<T> | T,
      signal?: AbortSignal,
    ) => roleTransitions.withProjectAssignmentLock(repoKey, branch, operation, signal),
    withProjectWorkLock: <T>(key: string, operation: () => Promise<T>) =>
      roleTransitions.withProjectWorkLock(key, operation),
    ...options.coordinationHost,
    executionDeliveryBlocked: () =>
      executionDeliveryBlocked() || !!options.coordinationHost.executionDeliveryBlocked?.(),
    workspaceId: () => options.roleTransitionHost.workspaceId(),
    currentManager: (...args: Parameters<typeof roleTransitions.currentManager>) =>
      roleTransitions.currentManager(...args),
    currentWorktreeScope: (ctx: ExtensionContext) => roleTransitions.currentWorktreeScope(ctx),
    currentProjectAssignment: (ctx: ExtensionContext) => currentProjectAssignment(ctx),
    projectAssignmentForScope: (
      ...args: Parameters<typeof roleTransitions.projectAssignmentForScope>
    ) => roleTransitions.projectAssignmentForScope(...args),
    resolveEffectiveSupervisor: (
      ...args: Parameters<typeof roleTransitions.resolveEffectiveSupervisor>
    ) => roleTransitions.resolveEffectiveSupervisor(...args),
    publishProjectMessage: (...args: Parameters<typeof roleTransitions.publishProjectMessage>) =>
      roleTransitions.publishProjectMessage(...args),
    currentChiefAuthority: (...args: Parameters<typeof roleTransitions.currentChiefAuthority>) =>
      roleTransitions.currentChiefAuthority(...args),
    currentSupervisor: (...args: Parameters<typeof roleTransitions.currentSupervisor>) =>
      roleTransitions.currentSupervisor(...args),
  };
  const coordinationRuntime = createLeadCoordinationRuntime({
    ...coordinationServices,
    managerEvidence: (ctx, refs) => managerEvidence(ctx, refs),
    pi,
    leadRuntime,
    processRole: "lead",
    controllerScope: { kind: "root" },
    activeRole: () => activeLeadRole(leadRuntime),
    HERDSMAN_BUILD: options.build,
    leadInstanceId: () => leadRuntime.instanceId,
  });
  const supervisionUiRuntime = createLeadSupervisionRuntime({
    ...options.supervisionHost,
    build: options.build,
    state: leadRuntime,
    activeRole: () => activeLeadRole(leadRuntime),
    pi,
    getLocalActivity: (ctx) => getLocalActivity(ctx),
    onActivityChange: (invalidate: () => void) => {
      invalidateSupervisionWidget = invalidate;
    },
    isCurrentChief: (ctx: ExtensionContext) =>
      leadRuntime.chiefMode === "active" &&
      !!leadRuntime.chiefLease &&
      leadRuntime.chiefLease.descriptor.piSessionId === ctx.sessionManager.getSessionId(),
    currentManager: (...args: Parameters<typeof roleTransitions.currentManager>) =>
      roleTransitions.currentManager(...args),
    resolveEffectiveSupervisor: (
      ...args: Parameters<typeof roleTransitions.resolveEffectiveSupervisor>
    ) => roleTransitions.resolveEffectiveSupervisor(...args),
    reconcileProjectAssignments: (
      ...args: Parameters<typeof roleTransitions.reconcileProjectAssignments>
    ) => roleTransitions.reconcileProjectAssignments(...args),
    currentChief: (...args: Parameters<typeof roleTransitions.currentChief>) =>
      roleTransitions.currentChief(...args),
    currentChiefAuthority: (...args: Parameters<typeof roleTransitions.currentChiefAuthority>) =>
      roleTransitions.currentChiefAuthority(...args),
    latestMessageText: async (ctx: ExtensionContext) =>
      coordinationRuntime.latestCustomMessageText(ctx, options.supervisionHost.contextType),
    persistedTranscriptReady: (target: Pick<ManagedAgentState, "piSessionId" | "piSessionFile">) =>
      controllerPersistedTranscriptReady(target, (path) => {
        const file = (options.supervisionHost.statSync ?? statSync)(path, {
          throwIfNoEntry: false,
        });
        return !!file?.isFile() && file.size > 0;
      }),
  });
  let combinedStatusContext: ExtensionContext | undefined;
  const writeProjectAssignment = (
    ...args: Parameters<typeof options.projectHost.writeProjectAssignment>
  ) => {
    options.projectHost.writeProjectAssignment(...args);
    if (combinedStatusContext) statusRuntime.requestRefresh();
  };
  const retireProjectAssignment = (
    ...args: Parameters<typeof options.roleTransitionHost.retireProjectAssignment>
  ) => {
    const retired = options.roleTransitionHost.retireProjectAssignment(...args);
    if (combinedStatusContext) statusRuntime.requestRefresh();
    return retired;
  };
  const clearSupervisionUI = (removeWidget = true): void => {
    if (combinedStatusContext) statusRuntime.clear();
    combinedStatusContext = undefined;
    supervisionUiRuntime.stopPeriodic();
    if (removeWidget && leadRuntime.leadContext)
      supervisionUiRuntime.removeWidget(leadRuntime.leadContext);
  };
  const startSupervisionUI = (ctx: ExtensionContext): void => {
    statusRuntime.clear();
    clearSupervisionUI();
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    combinedStatusContext = ctx;
    if (ordinaryTerminal) {
      inboxRuntime.start(ctx);
      statusRuntime.start(ctx);
      return;
    }
    supervisionUiRuntime.startPeriodic(ctx);
    try {
      supervisionUiRuntime.registerWidget(
        ctx,
        activeLeadRole(leadRuntime) === "manager" ? "manager" : "chief",
        {
          getSnapshot: () => statusRuntime.getSnapshot(),
          onFocus: (intent, isCurrent) => focusTarget(ctx, intent, isCurrent),
        },
      );
    } catch {
      // Rendering failure does not disable observation in an eligible TUI.
    }
    statusRuntime.startObserver(ctx, () => supervisionUiRuntime.invalidateWidget());
  };
  let inboxRuntime: ReturnType<typeof createLeadInboxRuntime>;
  const managerDiagnosticEvents = new Set<string>();
  const managerDiagnosticAllowlist = new Set([
    "session_start_reached",
    "initial_inbox_drain_start",
    "project_assignment_authorization",
    "project_assignment_send",
    "project_assignment_scope_start",
    "project_assignment_scope_complete",
    "project_assignment_topology_start",
    "project_assignment_topology_complete",
    "project_assignment_live_lead_start",
    "project_assignment_live_lead_complete",
    "inbox_preflight",
    "inbox_preflight_recheck",
    "inbox_peer_presence",
    "inbox_candidates",
    "inbox_drain_complete",
    "inbox_catch",
  ]);
  const managerDiagnosticEnabled = (event: string): boolean =>
    process.env.PI_HERDSMAN_MANAGER_DIAGNOSTICS === "1" &&
    managerDiagnosticAllowlist.has(event) &&
    !managerDiagnosticEvents.has(event) &&
    managerDiagnosticEvents.size < 16;
  const managerDiagnostic = (
    event: string,
    details: Record<string, boolean | string | number> = {},
  ): void => {
    if (!managerDiagnosticEnabled(event)) return;
    managerDiagnosticEvents.add(event);
    console.error(`[pi-herdsman-manager-diagnostic] ${JSON.stringify({ event, ...details })}`);
  };
  const roleHost = options.roleTransitionHost;
  const effectiveLeadRole = () =>
    leadRuntime.chiefMode === "active"
      ? "chief"
      : leadRuntime.controllerRole === "manager" && !leadRuntime.roleSuspended
        ? "manager"
        : leadRuntime.roleSuspended
          ? undefined
          : "lead";
  let leadMetadataQueue = Promise.resolve();
  let tabRenameQueue = Promise.resolve();
  let tabRenameRevision = 0;
  let ownedTab: { tabId: string; label: string } | undefined;
  let reportedTabRenameFailure: string | undefined;
  let reportedRoleMetadataFailure: string | undefined;
  const presentationCurrent = (generation: number) =>
    controller.sessionActive() && generation === leadRuntime.sessionGeneration;
  const publishLeadRole = (
    ctx: ExtensionContext,
    _mode: "inactive" | "active" | "suspended",
    generation: number,
  ): Promise<void> => {
    if (ordinaryTerminal || !controller.sessionActive()) return Promise.resolve();
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionGeneration = leadRuntime.sessionGeneration;
    const failureKey = `${sessionId}:${sessionGeneration}:${generation}`;
    const current = () =>
      presentationCurrent(sessionGeneration) && generation === leadRuntime.chiefModeGeneration;
    leadMetadataQueue = leadMetadataQueue
      .catch(() => {})
      .then(async () => {
        if (!current()) return;
        const paneId = roleHost.paneId();
        if (!paneId) return;
        const role = effectiveLeadRole();
        const leadName = role === "lead" ? roleHost.getSessionName()?.trim() : undefined;
        const args = [
          "pane",
          "report-metadata",
          paneId,
          "--source",
          "pi-herdsman:lead",
          "--title",
          role === "chief"
            ? "chief"
            : role === "manager"
              ? "Pi Herdsman manager"
              : leadName || "Pi Herdsman lead",
          ...(role
            ? ["--token", `pi_herdsman_role=${role}`]
            : ["--clear-token", "pi_herdsman_role"]),
        ];
        if (role === "lead")
          args.push(
            leadName ? "--token" : "--clear-token",
            leadName ? `pi_herdsman_name=${leadName}` : "pi_herdsman_name",
          );
        else args.push("--clear-token", "pi_herdsman_name", "--clear-token", "pi_herdsman_ask");
        if (role !== "lead")
          args.push(
            "--clear-token",
            "pi_herdsman_herd_run_started_at",
            "--clear-token",
            "pi_herdsman_context_percent",
          );
        await roleHost.runHerdr(pi, ctx, args, {
          noResult: true,
          timeout: 10_000,
        });
        if (!current()) return;
        reportedRoleMetadataFailure = undefined;
      })
      .catch((error) => {
        if (!current()) return;
        if (reportedRoleMetadataFailure === failureKey) return;
        reportedRoleMetadataFailure = failureKey;
        try {
          roleHost.appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        } catch {
          // Presentation diagnostics cannot change authority.
        }
      });
    scheduleTabRename(ctx, leadMetadataQueue);
    return leadMetadataQueue;
  };
  const scheduleTabRename = (ctx: ExtensionContext, afterMetadata: Promise<void>): void => {
    const revision = ++tabRenameRevision;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionGeneration = leadRuntime.sessionGeneration;
    const current = () => revision === tabRenameRevision && presentationCurrent(sessionGeneration);
    tabRenameQueue = tabRenameQueue
      .catch(() => {})
      .then(async () => {
        await afterMetadata.catch(() => {});
        if (!current()) return;
        const role = effectiveLeadRole();
        if (!role) return;
        let label: string;
        if (role === "chief") label = "Chief";
        else if (role === "manager") label = "Manager";
        else {
          try {
            await currentProjectAssignment(ctx);
            label = sessionKind?.kind === "managed" ? "Managed Lead" : "Lead";
          } catch (error) {
            // A verified assignment is required to claim Managed Lead.
            if (!current()) return;
            options.sessionStartOptions.appendRoleError(ctx, error);
            label = sessionKind?.kind === "managed" ? "Managed Lead" : "Lead";
          }
        }
        if (!current()) return;
        const paneId = roleHost.paneId();
        if (!paneId) return;
        const paneResult = await roleHost.runHerdr(pi, ctx, ["pane", "get", paneId]);
        if (!current()) return;
        const pane = paneResult?.pane;
        if (
          !pane ||
          pane.pane_id !== paneId ||
          typeof pane.workspace_id !== "string" ||
          !pane.workspace_id ||
          typeof pane.tab_id !== "string" ||
          !pane.tab_id
        )
          return;
        const tabResult = await roleHost.runHerdr(pi, ctx, [
          "tab",
          "list",
          "--workspace",
          pane.workspace_id,
        ]);
        if (!current()) return;
        const tabs = tabResult?.tabs;
        if (!Array.isArray(tabs)) return;
        const tabIds = new Set<string>();
        if (
          tabs.some((entry: any) => {
            if (
              !entry ||
              typeof entry !== "object" ||
              typeof entry.tab_id !== "string" ||
              !entry.tab_id ||
              typeof entry.label !== "string" ||
              !entry.label ||
              tabIds.has(entry.tab_id)
            )
              return true;
            tabIds.add(entry.tab_id);
            return false;
          })
        )
          return;
        const index = tabs.findIndex((tab: any) => tab.tab_id === pane.tab_id);
        if (index < 0) return;
        const tab = tabs[index];
        if (typeof tab.label !== "string") return;
        if (tab.label === label) return;
        const previousLabel = ownedTab?.tabId === tab.tab_id ? ownedTab?.label : undefined;
        // Herdr has no name provenance; canonical role labels may be reclaimed after restart.
        if (
          previousLabel !== undefined
            ? tab.label !== previousLabel
            : tab.label !== String(index + 1) &&
              !["Lead", "Managed Lead", "Manager", "Chief"].includes(tab.label)
        )
          return;
        if (!current()) return;
        await roleHost.runHerdr(pi, ctx, ["tab", "rename", tab.tab_id, label], {
          noResult: true,
          timeout: 10_000,
        });
        if (!presentationCurrent(sessionGeneration)) return;
        ownedTab = { tabId: tab.tab_id, label };
        if (current()) reportedTabRenameFailure = undefined;
      })
      .catch((error) => {
        if (!current()) return;
        const key = `${sessionId}:${sessionGeneration}`;
        if (reportedTabRenameFailure === key) return;
        reportedTabRenameFailure = key;
        try {
          roleHost.appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        } catch {
          // Tab presentation diagnostics cannot affect role transitions.
        }
      });
  };
  const queueLeadMetadata = (
    ctx: ExtensionContext,
    metadata: {
      paneId: string;
      name?: string;
      herdRunStartedAt?: number;
      contextPercent?: number;
    },
  ): void => {
    if (!controller.sessionActive()) return;
    if (leadRuntime.controllerRole === "manager") {
      void publishLeadRole(
        ctx,
        leadRuntime.roleSuspended ? "suspended" : "inactive",
        leadRuntime.chiefModeGeneration,
      );
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionGeneration = leadRuntime.sessionGeneration;
    const current = () => presentationCurrent(sessionGeneration);
    leadMetadataQueue = leadMetadataQueue
      .catch(() => {})
      .then(() => {
        if (!current() || leadRuntime.controllerRole !== "lead" || leadRuntime.roleSuspended)
          return;
        return roleHost.reportLeadMetadata(pi, ctx, metadata).then(() => {
          if (!current()) return;
          reportedRoleMetadataFailure = undefined;
        });
      })
      .catch((error) => {
        if (!current()) return;
        const failureKey = `${sessionId}:${sessionGeneration}:${leadRuntime.chiefModeGeneration}`;
        if (reportedRoleMetadataFailure === failureKey) return;
        reportedRoleMetadataFailure = failureKey;
        try {
          roleHost.appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        } catch {
          // Presentation diagnostics cannot change authority.
        }
      });
  };
  const persistRole = (role: SessionRole): void => {
    captureInheritedTools();
    const tools = leadToolState.getLeadTools();
    if (!tools) throw new Error("Lead tool baseline is unavailable");
    if (!sessionKind) throw new Error("Session identity is unavailable");
    pi.appendEntry("pi-herdsman-role", {
      sessionId: sessionKind.sessionId,
      role,
      leadTools: [...tools],
    });
  };
  const leadEntryEffects: LeadEntryEffects = {
    advancePresenceGeneration: () => {
      clearSupervisorSelection();
      coordinationRuntime.advancePresenceGeneration();
    },
    clearChiefStartPreflight: () => inboxRuntime.clearStartPreflight(),
    resetSupervisionSnapshot: () => supervisionUiRuntime.reset(),
    removeCoordinatorPresence: () => coordinationRuntime.removeCoordinatorPresence(),
    reconcileRoleTools: () => roleTransitions.reconcileRoleTools(),
    restoreLeadTools: () => pi.setActiveTools(executionToolsWithSelectedSupervisor()),
    persistRole,
    persistCoordinatorState: () => coordinationRuntime.persistCoordinatorState(),
    coordinationHealthy: () => coordinationRuntime.coordinationHealthy(),
    scheduleCoordinatorPresence: (ctx) => {
      void coordinationRuntime.scheduleCoordinatorPresence(ctx);
    },
    publishLeadRole: (ctx, mode, generation) => {
      void publishLeadRole(ctx, mode, generation);
    },
    appendRoleError: (ctx, error) =>
      roleHost.appendDurableError(pi, ctx, "pi_herdsman_role_error", error),
  };
  const enterLead = (ctx?: ExtensionContext, persist = true) =>
    enterLeadRole(leadRuntime, leadEntryEffects, ctx, persist);
  const enterChief = (ctx: ExtensionContext, lease: ChiefLease, generation: number): void =>
    enterChiefRole(leadRuntime, leadEntryEffects, ctx, lease, generation);
  const enterSuspended = (ctx?: ExtensionContext): void =>
    enterSuspendedRole(leadRuntime, leadEntryEffects, ctx);
  const executionTools = (): string[] => {
    const baseline = leadToolState.getLeadTools() ?? [];
    const restrict = (tools: readonly string[]) => {
      let policy: RootDelegationPolicy = new Set<string>();
      try {
        policy = rootDelegationPolicy();
      } catch {}
      const ctx = leadRuntime.leadContext;
      return restrictLeadAgentTools(tools, policy, !!ctx && hasOwnedRootAgents(ctx));
    };
    if (!sessionKind) return [];
    const managedRecoveryTools = () =>
      leadRuntime.leadContext ? ownedAgentManagementTools(leadRuntime.leadContext) : [];
    if (sessionKind.kind === "managed") {
      if (
        managedLifecycle !== "assigned" ||
        leadRuntime.roleSuspended ||
        leadRuntime.chiefMode === "suspended" ||
        leadExecutionPending ||
        !leadExecution?.valid ||
        !leadExecution.managed
      )
        return managedRecoveryTools();
      const definition = leadExecution.definition;
      const managedBaseline = definition.frontmatter.noTools === true ? [] : baseline;
      return restrict(
        leadToolState.appendRegisteredTools(
          leadToolState.appendRegisteredTools(
            leadToolState.projectLeadTools(managedBaseline, definition),
            ["read_evidence"],
          ),
          ["message_manager"],
        ),
      );
    }
    if (leadExecutionPending) return restrict(leadToolState.normalizeLeadTools([]));
    if (!leadExecution) return restrict(leadToolState.normalizeLeadTools(baseline));
    if (!leadExecution.valid) {
      const nativeTools = verifiedNativeOnlyFlexibleExecution() ? baseline : [];
      return restrict(leadToolState.normalizeLeadTools(nativeTools));
    }
    return restrict(leadToolState.projectLeadTools(baseline, leadExecution.definition));
  };
  // Active Pi tools are a projection, not the source of supervisor selection.
  const withSelectedSupervisor = (tools: string[]): string[] => {
    if (
      sessionKind?.kind !== "ordinary" ||
      activeLeadRole(leadRuntime) !== "lead" ||
      leadRuntime.roleSuspended ||
      leadExecutionPending ||
      isQuarantinedSession() ||
      !coordinationRuntime.coordinationHealthy() ||
      !selectedSupervisor
    )
      return tools;
    return leadToolState.appendRegisteredTools(tools, [`message_${selectedSupervisor}`]);
  };
  const executionToolsWithSelectedSupervisor = (): string[] =>
    withSelectedSupervisor(executionTools());
  const activationGuard = (_sessionId: string, role: "Chief" | "Manager"): void => {
    if (ordinaryTerminal?.coordinatorRole === "manager" && role === "Chief")
      throw new Error("A launched Core Manager cannot activate Chief");
    if (!sessionKind || sessionKind.sessionId !== _sessionId || sessionKind.kind === "managed")
      throw new Error("Dedicated Managed Lead sessions cannot activate Manager or Chief.");
    if (!coordinationRuntime.coordinationHealthy())
      throw new Error("Lead coordination state is unavailable");
  };
  const roleTransitionControllerScope: Extract<ControllerScope, { kind: "root" }> = {
    kind: "root",
  };
  const roleTransitionServices = {
    ...roleHost,
    isManagedSession: () => sessionKind?.kind === "managed",
    prepareSupervisoryProfile,
    commitSupervisoryProfile,
    currentSupervisoryProfile,
    supervisoryTools,
    fallbackSupervisoryProfile,
    retireProjectAssignment,
    controllerScope: roleTransitionControllerScope,
    activationGuard,
    advancePeerPresenceGeneration: () => {
      clearSupervisorSelection();
      coordinationRuntime.advancePresenceGeneration();
    },
    setCoordinationHealthy: (healthy: boolean) => {
      if (!healthy) clearSupervisorSelection();
      coordinationRuntime.setCoordinationHealthy(healthy);
    },
    normalizeBaseTools: leadToolState.normalizeBaseTools,
    captureInheritedTools,
    inheritedProjection: (projected?: readonly string[]) => {
      if (
        sessionKind?.kind !== "ordinary" ||
        leadExecutionPending ||
        !leadExecution ||
        leadExecution.managed
      )
        return undefined;
      if (leadExecution.valid)
        return inheritedProjectionFor(
          leadExecution.mode,
          leadExecution.definition,
          leadToolState.getLeadTools() ?? [],
          projected ?? executionTools(),
        );
      return verifiedNativeOnlyFlexibleExecution()
        ? nativeInheritedProjectionFor(leadExecution.mode)
        : undefined;
    },
    setInheritedProjection: (
      projection:
        | {
            mode: LeadExecutionMode;
            excluded: readonly string[];
            injected: readonly string[];
          }
        | undefined,
    ) => {
      inheritedProjection = projection;
    },
    appendRegisteredTools: leadToolState.appendRegisteredTools,
    normalizeLeadTools: leadToolState.normalizeLeadTools,
    executionTools: executionToolsWithSelectedSupervisor,
    withSelectedSupervisor,
    restoreLeadExecution: (ctx: ExtensionContext) => restoreLeadExecution(ctx),
    ownedTools: () => leadToolState.ownedTools,
    getLeadTools: () => leadToolState.getLeadTools(),
    setLeadTools: (tools: string[] | undefined) => leadToolState.setLeadTools(tools),
    currentChiefAuthority: (...args: Parameters<typeof roleTransitions.currentChiefAuthority>) =>
      roleTransitions.currentChiefAuthority(...args),
    persistCoordinatorState: () => coordinationRuntime.persistCoordinatorState(),
    persistRole,
    persistLeadCoordination: () => coordinationRuntime.persistLeadCoordination(),
    assertCurrentLeadCoordination: (ctx: ExtensionContext) =>
      coordinationRuntime.assertCurrentLeadCoordination(ctx),
    coordinationHealthy: () => coordinationRuntime.coordinationHealthy(),
    scheduleCoordinatorPresence: (ctx: ExtensionContext) =>
      coordinationRuntime.scheduleCoordinatorPresence(ctx),
    removeCoordinatorPresence: () => coordinationRuntime.removeCoordinatorPresence(),
    clearNormalUI: () => statusRuntime.clear(),
    startNormalUI: (ctx: ExtensionContext) => {
      statusRuntime.clear();
      statusRuntime.start(ctx);
    },
    startSupervisionUI,
    clearSupervisionUI,
    publishLeadRole,
    activateChief: roleHost.activation.activateChief,
    enterLead,
    enterChief,
    waitForPeerPresence: () => coordinationRuntime.waitForPeerPresence(),
    markLeadCoordinationUnhealthy: (ctx?: ExtensionContext) => {
      clearSupervisorSelection();
      coordinationRuntime.markLeadCoordinationUnhealthy(ctx);
    },
    reconcileRoleTools: () => roleTransitions.reconcileRoleTools(),
    enterSuspended,
    resetSupervisionSnapshot: () => supervisionUiRuntime.reset(),
    focusExistingChief: (ctx: ExtensionContext) => supervisionUiRuntime.focusChief(ctx),
  };
  roleTransitions = createLeadRoleTransitions(leadRuntime, {
    ...roleTransitionServices,
    ...(ordinaryTerminal?.managerScope && {
      managerScope: ordinaryTerminal.managerScope,
      managerIdentity: ordinaryTerminal.managerIdentity,
      verifyCoreChief: ordinaryTerminal.verifyCoreChief,
      verifyCoreChiefActivation: ordinaryTerminal.verifyCoreChiefActivation,
    }),
    isQuarantinedSession: () => isQuarantinedSession(),
    explicitSessionCurrent: (ctx) =>
      sessionKind?.kind === "ordinary" &&
      sessionKind.sessionId === ctx.sessionManager.getSessionId() &&
      controller.sessionActive() &&
      !controller.sessionSignal()?.aborted &&
      !isQuarantinedSession(ctx),
    explicitLifecycleBlocked: () =>
      reconcilingTree ||
      coordinatorStartupDeliveryBlocked ||
      !!options.controllerServices.rootAgentAdmissionBlocked?.(),
    prepareLead: (ctx, mode) => prepareLead(ctx, mode),
    applyLead: (ctx, profile) => applyLead(ctx, profile),
    ordinaryProfileName: () =>
      leadExecution?.valid && !leadExecution.managed
        ? ordinaryProfileName(leadExecution.mode, leadExecution.definition)
        : undefined,
    resumeExecutionDelivery: (ctx) => inboxRuntime.resumeDelivery(ctx),
    invalidateManagerRemovalRequests: (ctx: ExtensionContext) =>
      projectRuntime.invalidatePendingRemovals(ctx),
    ownedAgentManagementTools,
    pi,
    leadInstanceId: () => leadRuntime.instanceId,
    setLeadInstanceId: (id: string) => {
      leadRuntime.instanceId = id;
    },
    clearChiefStartPreflight: () => inboxRuntime.clearStartPreflight(),
    advanceChiefInboxGeneration: () => inboxRuntime.advanceGeneration(),
    clearChiefInboxTimer: () => inboxRuntime.clearTimer(),
    startChiefInbox: (ctx: ExtensionContext) => inboxRuntime.start(ctx),
    initializeOrdinaryLeadExecution: (_ctx, mode) => {
      const baseline =
        leadToolState.getLeadTools() ?? leadToolState.normalizeBaseTools(pi.getActiveTools());
      persistLeadExecution(mode, baseline);
    },
  });
  let coreAssignedIntent: ClaimedCoordinatorStartup | undefined;
  const inboxServices = {
    ...(ordinaryTerminal && { coreProjectInbox: true }),
    coreAssignedProject: async (ctx: ExtensionContext, record: ChiefMessageRecord) => {
      const attempt = coreAssignedIntent;
      if (
        !attempt?.core ||
        !ordinaryTerminal?.verifyAssignedStartup ||
        record.fromSessionId !== attempt.core.owner.session.id ||
        record.leaseId !== attempt.core.leaseId ||
        record.id !== attempt.sessionId ||
        record.leadSessionId !== attempt.sessionId ||
        record.toSessionId !== attempt.sessionId ||
        record.branch !== attempt.branch
      )
        return undefined;
      await ordinaryTerminal.verifyAssignedStartup(ctx, attempt);
      return currentProjectAssignment(ctx);
    },
    ...options.inboxHost,
    executionDeliveryBlocked: () =>
      executionDeliveryBlocked() || !!options.inboxHost.executionDeliveryBlocked?.(),
    projectAssignmentInstruction,
    leadRuntime,
    leadInstanceId: () => leadRuntime.instanceId,
    controllerScope: roleTransitionControllerScope,
    activeRole: () => activeLeadRole(leadRuntime),
    pi,
    coordinationHealthy: () => coordinationRuntime.coordinationHealthy(),
    managerDiagnostic,
    managerDiagnosticEnabled,
    assignmentDelivered: (ctx: ExtensionContext) =>
      void publishLeadRole(ctx, "inactive", leadRuntime.chiefModeGeneration),
    isCurrentChief: (ctx: ExtensionContext) =>
      leadRuntime.chiefMode === "active" &&
      !!leadRuntime.chiefLease &&
      leadRuntime.chiefLease.descriptor.piSessionId === ctx.sessionManager.getSessionId(),
    prepareSupervisionMessage: (ctx: ExtensionContext) => supervisionUiRuntime.prepareMessage(ctx),
    livePeerLead: (...args: Parameters<typeof coordinationRuntime.livePeerLead>) =>
      coordinationRuntime.livePeerLead(...args),
    authorizePeerRecord: (record: ChiefMessageRecord, ctx: ExtensionContext) =>
      coordinationRuntime.authorizePeerRecord(record, ctx),
    peerContext: (
      record: CoordinatorPresence,
      ctx: ExtensionContext,
      assignmentSnapshot?: Map<string, import("./supervision.ts").GlobalProjectAssignment[]>,
      requireFreshGroup = false,
      counterpartRole?: import("./supervision.ts").PeerRole,
    ) =>
      coordinationRuntime.peerContext(
        record,
        ctx,
        assignmentSnapshot,
        requireFreshGroup,
        counterpartRole,
      ),
    resolvePeerResultBindings: (ctx: ExtensionContext, bindings: readonly ResultBinding[]) =>
      coordinationRuntime.resolvePeerResultBindings(ctx, bindings),
    describePeerResultConflicts: (conflicts: readonly ResultBinding[]) =>
      coordinationRuntime.describePeerResultConflicts(conflicts),
    assertCurrentLeadCoordination: (ctx: ExtensionContext) =>
      coordinationRuntime.assertCurrentLeadCoordination(ctx),
    currentChiefAuthority: (...args: Parameters<typeof roleTransitions.currentChiefAuthority>) =>
      roleTransitions.currentChiefAuthority(...args),
    currentManager: (...args: Parameters<typeof roleTransitions.currentManager>) =>
      roleTransitions.currentManager(...args),
    workspaceId: () => options.roleTransitionHost.workspaceId(),
    managerForScope: (...args: Parameters<typeof roleTransitions.managerForScope>) =>
      roleTransitions.managerForScope(...args),
    currentWorktreeScope: (ctx: ExtensionContext) => roleTransitions.currentWorktreeScope(ctx),
    projectAssignmentForScope: (
      ...args: Parameters<typeof roleTransitions.projectAssignmentForScope>
    ) => roleTransitions.projectAssignmentForScope(...args),
    resolveEffectiveSupervisor: (
      ...args: Parameters<typeof roleTransitions.resolveEffectiveSupervisor>
    ) => roleTransitions.resolveEffectiveSupervisor(...args),
    currentPeerPresenceValid: async (ctx: ExtensionContext) =>
      (sessionKind?.kind !== "managed" || managedLifecycle === "assigned") &&
      (await coordinationRuntime.currentPeerPresenceValid(ctx)),
    beginProjectMessageStartup: (ctx: ExtensionContext) =>
      coordinationRuntime.beginProjectMessageStartup(ctx),
    drainProjectMessages: (
      ctx: ExtensionContext,
      phase?: DeliveryPhase | "idle",
      budget?: DeliveryBudget,
    ) =>
      phase && phase !== "idle"
        ? coordinationRuntime.drainProjectMessages(ctx, phase, budget)
        : coordinationRuntime
            .drainRetirementNotices(ctx)
            .then(
              async (count) =>
                count + (await coordinationRuntime.drainProjectMessages(ctx, "idle", budget)),
            ),
    reconcileRemotePeers: async (ctx: ExtensionContext, signal?: AbortSignal): Promise<void> => {
      if (activeLeadRole(leadRuntime) === "manager" || activeLeadRole(leadRuntime) === "lead")
        await coordinationRuntime.reconcileRemotePeers(ctx, signal);
    },
  };
  inboxRuntime = createLeadInboxRuntime(inboxServices);
  let herdRunRuntime: ReturnType<typeof createLeadHerdRunRuntime> | undefined;
  let statusWorktreeScope:
    | {
        sessionId: string;
        workspaceId: string;
        scope?: WorktreeGroupScope;
      }
    | undefined;
  let statusWorktreeScopeRequest: { sessionId: string; workspaceId: string } | undefined;
  const managerEvidence = async (ctx: ExtensionContext, refs: readonly string[]) => {
    const state = leadRuntime;
    if (!state || activeLeadRole(state) !== "manager") return undefined;
    if (state.roleSuspended) throw new Error("Manager authority is unavailable");
    const manager = await roleTransitions.currentManager(ctx);
    const group = await roleTransitions.currentWorktreeScope(ctx);
    if (!manager || !group || group.repoKey !== manager.repoKey)
      throw new Error("Manager authority is unavailable");
    const assignments = options.coordinationHost.listProjectAssignments(
      options.coordinationHost.supervisionRuntime(),
      manager.repoKey,
    );
    // Assignment ids are exact assigned Lead session ids. Agents delegated by
    // that Lead publish under that Lead rootSessionId, not an assignment UUID.
    const roots = new Set(assignments.map((assignment) => assignment.id));
    if (roots.size !== assignments.length) throw new Error("Ambiguous project assignments");
    // Nested Agent evidence is usable only after every ownership edge has been
    // independently verified in read-only mode. Never repair legacy metadata here.
    const collectRetained = () => {
      const retained = assignments.flatMap((assignment) =>
        (assignment.requiredEvidence ?? []).filter(
          (entry) => !("result" in entry) && !!entry.ref && refs.includes(entry.ref),
        ),
      );
      const seen = new Set<string>();
      const visit = (owner: any, projectAssignmentId: string) => {
        const ownerId = owner.getSessionId();
        for (const child of ownedAssignmentChildren(owner.getBranch(), ownerId)) {
          const visitKey = `${projectAssignmentId}\0${child.id}`;
          if (seen.has(visitKey)) continue;
          seen.add(visitKey);
          const edgeContext = {
            ...ctx,
            sessionManager: owner,
          } as ExtensionContext;
          let resolved: ReturnType<typeof resolveAssignmentSession>;
          let nested: ReturnType<typeof openOwnedAssignmentSession>;
          try {
            resolved = resolveAssignmentSession(edgeContext, child.id, {
              readOnlyEvidence: true,
            });
            if (resolved.id !== child.id) continue;
            nested = openOwnedAssignmentSession(child);
            if (!nested) continue;
          } catch {
            continue;
          }
          for (const item of resolved.evidence?.localEvidence ?? [])
            if (
              !("result" in item) &&
              resolved.evidence?.projectAssignmentId === projectAssignmentId &&
              resolved.evidence.evidenceAssignmentId === item.sourceAssignmentId &&
              item.ref &&
              refs.includes(item.ref)
            )
              retained.push(item);
          visit(nested, projectAssignmentId);
        }
      };
      const rootEvidenceRefs = new Set(
        assignments.flatMap((assignment) =>
          (assignment.requiredEvidence ?? []).flatMap((item) =>
            "result" in item || !item.ref ? [] : [item.ref],
          ),
        ),
      );
      if (refs.some((ref) => ref.startsWith("evidence:") && !rootEvidenceRefs.has(ref)))
        for (const assignment of assignments) {
          if (!assignment.piSessionFile) continue;
          const lead = projectHost.SessionManager.open(assignment.piSessionFile);
          if (lead.getSessionId() !== assignment.id)
            throw new Error("Project assignment session identity mismatch");
          visit(lead, assignment.id);
        }
      return retained;
    };
    const retained = collectRetained();
    const snapshot = JSON.stringify(assignments);
    const verifyProvenance = () => {
      if (JSON.stringify(collectRetained()) !== JSON.stringify(retained))
        throw new Error("Manager evidence provenance changed");
    };
    const verify = () => {
      const lease = state.managerLease;
      const runtime = options.roleTransitionHost.supervisionRuntime();
      const status = options.roleTransitionHost.readManagerDescriptorStatus(
        runtime,
        manager.canonicalRepoKey,
      );
      if (
        activeLeadRole(state) !== "manager" ||
        state.roleSuspended ||
        !lease ||
        ctx.sessionManager.getSessionId() !== manager.piSessionId ||
        !options.projectHost.sameManagerDescriptor(lease.descriptor, manager) ||
        !status?.live ||
        !options.projectHost.sameManagerDescriptor(status.descriptor, manager) ||
        JSON.stringify(
          options.coordinationHost.listProjectAssignments(runtime, manager.repoKey),
        ) !== snapshot
      )
        throw new Error("Manager evidence authority changed");
      verifyManagerCoordinationAuthority(
        manager,
        options.roleTransitionHost.readLeadCoordinationState(runtime, manager.piSessionId),
        options.roleTransitionHost.build,
        options.roleTransitionHost.requireCompatibleBuild,
      );
    };
    return {
      roots,
      retained,
      verify,
      verifyProvenance,
      revalidate: async (operation: () => Promise<void> | void) => {
        const current = await roleTransitions.currentManager(ctx);
        const currentGroup = await roleTransitions.currentWorktreeScope(ctx);
        if (
          activeLeadRole(state) !== "manager" ||
          state.roleSuspended ||
          !current ||
          !currentGroup ||
          currentGroup.repoKey !== manager.repoKey ||
          !options.projectHost.sameManagerDescriptor(current, manager) ||
          JSON.stringify(
            options.coordinationHost.listProjectAssignments(
              options.coordinationHost.supervisionRuntime(),
              manager.repoKey,
            ),
          ) !== snapshot
        )
          throw new Error("Manager evidence authority changed");
        verifyProvenance();
        verify();
        await operation();
      },
    };
  };
  const controller = createAgentController(pi, {
    ...options.controllerServices,
    rootAgentAdmissionBlocked: () =>
      transitionBlocksDelivery() ||
      (ordinaryTerminal !== undefined && (!releaseTerminalAdmission || leadExecutionPending)) ||
      !!options.controllerServices.rootAgentAdmissionBlocked?.(),
    registerRecipientFanIn: false,
    scope: { kind: "root" },
    // Core has exact Agent-owner admission, not a TUI project evidence scope.
    managerEvidence: ordinaryTerminal ? undefined : managerEvidence,
    persistClosedDescendants: async (ctx, closures, selected) => {
      const persisted = await projectRuntime.persistNestedStopClosures(ctx, [
        ...closures,
        { state: selected, definition: "" },
      ]);
      return persisted === closures.length
        ? []
        : ["Some closed descendants lack safely persisted continuation proof"];
    },
    projectEvidence: async (ctx, signal) => {
      const operationSignal = signal ?? ctx.signal;
      if (activeLeadRole(leadRuntime) !== "lead" || !leadExecution?.managed) return undefined;
      const assignment = await currentProjectAssignment(ctx);
      if (!assignment)
        throw new Error("Managed project execution requires a current exact assignment");
      const needsMigration = assignment.requiredEvidence?.some(
        (evidence) => !("result" in evidence) && !evidence.ref,
      );
      const migrated = needsMigration
        ? await migrateProjectAssignmentEvidenceAfter(
            options.coordinationHost.supervisionRuntime(),
            assignment,
            operationSignal,
          )
        : assignment;
      if (!migrated || migrated.id !== assignment.id)
        throw new Error("Managed project execution requires a current exact assignment");
      return {
        assignment: migrated,
        publishIfCurrent: (operation) =>
          withProjectAssignmentAuthorityWait(
            () =>
              operation(
                readProjectAssignment(
                  options.coordinationHost.supervisionRuntime(),
                  assignment.repoKey,
                  assignment.branch,
                ),
              ),
            operationSignal,
          ),
        revalidate: (operation: () => Promise<void> | void) =>
          roleTransitions.withProjectAssignmentLock(
            assignment.repoKey,
            assignment.branch,
            async () => {
              const current = await currentProjectAssignment(ctx);
              if (!current || current.id !== assignment.id)
                throw new Error(
                  "Project assignment changed during Agent startup; retry delegation",
                );
              await operation();
            },
            operationSignal,
          ),
      };
    },
    managedProjectEvidence: async (ctx, workspaceId, projectAssignmentId) => {
      return roleTransitions.projectEvidenceForWorkspace(ctx, workspaceId, projectAssignmentId);
    },
    rootDelegationPolicy,
    rootDelegationGeneration,
    build: options.build,
    onChanged: () => {
      statusRuntime.requestRefresh();
      roleTransitions?.reconcileRoleTools();
    },
    onWorkChanged: (ctx: ExtensionContext) => herdRunRuntime?.maybeFinish(ctx),
    onWorktreeRemoved: (
      removed: RemovedHerdrWorktree,
      ctx: ExtensionContext,
      signal: AbortSignal,
    ) => {
      void roleTransitions
        .retireRemovedProjectWork(removed, ctx, signal)
        .then(async () => {
          await restoreLeadExecution(ctx, signal);
          if (!signal.aborted) roleTransitions.reconcileRoleTools();
        })
        .catch((error) =>
          options.controllerServices.appendError(ctx, "pi_herdsman_state_error", error),
        );
    },
  });
  identityRuntime = createLeadIdentityRuntime({
    ...options.identityHost,
    leadController: controller,
    hasLeadCoordination: options.identityHost.hasLeadCoordination,
  });
  const refreshManagedLeadAssignment = async (ctx: ExtensionContext): Promise<void> => {
    if (
      !roleTransitions ||
      activeLeadRole(leadRuntime) !== "lead" ||
      sessionKind?.kind !== "managed"
    ) {
      verifiedManagedAssignment = undefined;
      return;
    }
    const previous = managedLifecycle;
    try {
      const assignment = await currentProjectAssignment(ctx);
      verifiedManagedAssignment = assignment
        ? { sessionId: sessionKind.sessionId, assignment }
        : undefined;
    } catch {
      verifiedManagedAssignment = undefined;
    }
    if (previous !== managedLifecycle) roleTransitions.reconcileRoleTools();
  };
  const loadStatusSnapshot = async (
    ctx: ExtensionContext,
    signal = controller.sessionSignal(),
    allowTranscriptDefinitionFallback = true,
    suppliedView?: ManagedAgentSnapshotView,
  ): Promise<StatusSnapshot> => {
    const isLead = roleTransitions && activeLeadRole(leadRuntime) === "lead";
    let assignmentVerified = false;
    if (isLead) {
      const sessionId = ctx.sessionManager.getSessionId();
      const workspaceId = process.env.HERDR_WORKSPACE_ID;
      assignmentVerified = !workspaceId && !leadExecution?.managed;
      if (workspaceId) {
        if (
          statusWorktreeScope?.sessionId === sessionId &&
          statusWorktreeScope.workspaceId === workspaceId
        ) {
          assignmentVerified = true;
        } else if (
          statusWorktreeScopeRequest?.sessionId !== sessionId ||
          statusWorktreeScopeRequest.workspaceId !== workspaceId
        ) {
          // Scope lookup is deliberately outside the status refresh path: a
          // slow or unavailable Herdr topology must not stall agent status.
          statusWorktreeScopeRequest = { sessionId, workspaceId };
          void roleTransitions.currentWorktreeScope(ctx).then(
            (scope) => {
              if (
                statusWorktreeScopeRequest?.sessionId !== sessionId ||
                statusWorktreeScopeRequest.workspaceId !== workspaceId
              )
                return;
              statusWorktreeScope = { sessionId, workspaceId, scope: scope ?? undefined };
              statusWorktreeScopeRequest = undefined;
              statusRuntime.requestRefresh();
            },
            () => {
              if (
                statusWorktreeScopeRequest?.sessionId === sessionId &&
                statusWorktreeScopeRequest.workspaceId === workspaceId
              )
                statusWorktreeScopeRequest = undefined;
            },
          );
        }
      }
    }
    const view =
      suppliedView ??
      (await controller.agentSnapshotView(
        ctx,
        { kind: "root" },
        signal,
        true,
        allowTranscriptDefinitionFallback,
      ));
    if (
      isLead &&
      process.env.HERDR_WORKSPACE_ID &&
      statusWorktreeScope?.sessionId === ctx.sessionManager.getSessionId() &&
      statusWorktreeScope.workspaceId === process.env.HERDR_WORKSPACE_ID
    ) {
      if (statusWorktreeScope.scope) {
        try {
          roleTransitions.projectAssignmentForScope(
            statusWorktreeScope.scope,
            ctx.sessionManager.getSessionId(),
          );
          assignmentVerified = true;
        } catch {
          assignmentVerified = false;
          // Ambiguous assignment evidence must not claim Manager control.
        }
      } else {
        assignmentVerified = true;
      }
    }
    await refreshManagedLeadAssignment(ctx);
    const snapshot = buildAgentStatusSnapshot(view, ctx, {
      ...options.statusSnapshotHost,
      scope: { kind: "root" },
      activeRootRoleForPresentation,
      listedAgentRecord: controller.listedAgentRecord,
      runtimeForLabel: (label) => controller.runtimeForLabel(label),
      herdStartedAt: () => herdRunRuntime?.startedAt(),
    });
    const execution =
      isLead && sessionKind?.kind === "managed"
        ? { kind: "managed" as const, lifecycle: managedLifecycle }
        : isLead && assignmentVerified && leadExecution?.valid
          ? { kind: "ordinary" as const, mode: leadExecution.mode }
          : undefined;
    return { ...snapshot, ...(execution ? { execution } : {}) };
  };
  const focusTarget = async (
    ctx: ExtensionContext,
    intent: FocusIntent,
    isCurrent: () => boolean,
  ): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    const signal = controller.sessionSignal();
    const expectedRole = activeRootRoleForPresentation();
    const current = () =>
      !!signal &&
      !signal.aborted &&
      isCurrent() &&
      ctx.sessionManager.getSessionId() === sessionId &&
      expectedRole !== undefined &&
      activeRootRoleForPresentation() === expectedRole &&
      !leadRuntime.roleSuspended;
    if (!current()) throw new Error("Navigation is no longer available.");
    if (intent.kind !== "session") {
      const workspaceId = roleHost.workspaceId();
      if (expectedRole !== "lead" || !workspaceId || intent.kind === "supervising-chief")
        throw new Error("Navigation is no longer available.");
      const scope = await roleTransitions.currentWorktreeScope(ctx);
      const assigned = intent.kind === "assigned-manager";
      const assignment = scope
        ? roleTransitions.projectAssignmentForScope(scope, sessionId)
        : undefined;
      if (!current() || assigned !== !!assignment)
        throw new Error("Managed project assignment changed.");
      // Inconclusive discovery must not turn a Manager lookup into a Chief fallback.
      const manager = roleTransitions.managerForScope(scope ?? undefined, !assigned);
      const supervision = options.roleTransitionHost.supervisionRuntime();
      const coordination = manager
        ? options.roleTransitionHost.readLeadCoordinationState(supervision, manager.piSessionId)
        : undefined;
      if (!assigned) {
        const supervisor = await roleTransitions.resolveEffectiveSupervisor(
          ctx,
          sessionId,
          workspaceId,
          scope ?? undefined,
        );
        if (
          !current() ||
          workspaceId !== roleHost.workspaceId() ||
          supervisor.scope?.repoKey !== scope?.repoKey ||
          supervisor.kind === "assigned"
        )
          throw new Error("Supervisor changed.");
        if (supervisor.kind === "none") return;
        if (supervisor.kind === "chief") {
          if (manager) throw new Error("Manager changed.");
          const latest = await roleTransitions.currentWorktreeScope(ctx);
          if (!current() || latest?.repoKey !== scope?.repoKey)
            throw new Error("Supervisor changed.");
          return supervisionUiRuntime.focusChief(
            ctx,
            () =>
              current() &&
              roleHost.workspaceId() === workspaceId &&
              (!latest ||
                (!roleTransitions.managerForScope(latest, true) &&
                  !roleTransitions.projectAssignmentForScope(latest, sessionId))),
            supervisor.chief,
          );
        }
        if (!manager || !roleHost.sameManagerDescriptor(manager, supervisor.manager))
          throw new Error("Manager changed.");
      }
      if (
        !current() ||
        !manager ||
        manager.repoKey !== scope?.repoKey ||
        !manager.build ||
        !coordination ||
        coordination.role !== "manager" ||
        coordination.piSessionId !== manager.piSessionId ||
        !coordination.build ||
        !sameRuntimeBuild(manager.build, coordination.build)
      )
        throw new Error("Managed project Manager is unavailable.");
      const placement = requireHerdrManagerPlacement(manager);
      const target = await remoteChiefAgent(ctx, placement);
      const currentScope = await roleTransitions.currentWorktreeScope(ctx);
      const currentAssignment = currentScope
        ? roleTransitions.projectAssignmentForScope(currentScope, sessionId)
        : undefined;
      const currentManager = roleTransitions.managerForScope(currentScope ?? undefined, !assigned);
      const currentCoordination = currentManager
        ? options.roleTransitionHost.readLeadCoordinationState(
            supervision,
            currentManager.piSessionId,
          )
        : undefined;
      if (
        !current() ||
        !target ||
        workspaceId !== roleHost.workspaceId() ||
        currentAssignment?.id !== assignment?.id ||
        currentAssignment?.repoKey !== assignment?.repoKey ||
        currentAssignment?.branch !== assignment?.branch ||
        !currentManager ||
        currentManager.repoKey !== manager.repoKey ||
        !options.projectHost.sameManagerDescriptor(currentManager, manager) ||
        !currentManager.build ||
        !currentCoordination ||
        currentCoordination.role !== "manager" ||
        currentCoordination.piSessionId !== currentManager.piSessionId ||
        currentCoordination.instanceId !== coordination.instanceId ||
        !currentCoordination.build ||
        !sameRuntimeBuild(currentManager.build, currentCoordination.build)
      )
        throw new Error("Managed project Manager changed.");
      await options.commandHost.runHerdr(pi, ctx, ["agent", "focus", target.pane_id], {
        signal,
      });
      return;
    }
    const fresh = await loadStatusSnapshot(ctx, signal, false);
    const matches = fresh.agents.filter(
      (agent) =>
        agent.sessionId === intent.sessionId &&
        agent.state !== "lost" &&
        agent.state !== "unknown" &&
        agent.state !== "starting" &&
        !!agent.paneId,
    );
    if (!current() || fresh.stale || fresh.unavailable || matches.length !== 1)
      throw new Error("Agent changed; reopen status.");
    const target = matches[0]!;
    const live = await identityRuntime.liveAgent(ctx, target.sessionId!);
    if (!current() || live.length !== 1 || live[0]!.pane_id !== target.paneId)
      throw new Error("Agent changed; reopen status.");
    const verified = await verifiedHerdrAgent(
      {
        piSessionId: target.sessionId!,
        paneId: target.paneId!,
        tabId: live[0]!.tab_id,
        workspaceId: live[0]!.workspace_id,
      },
      {
        listAgents: async () => (await options.identityHost.listAgents(ctx)).agents,
        getAgent: async (paneId) => (await options.identityHost.getAgent(ctx, paneId))?.agent,
        expectedSession: options.identityHost.expectedSession,
        isPiAgent: options.identityHost.isPiAgent,
        matchesExpectedSession: options.identityHost.matchesExpectedSession,
      },
    );
    if (!current() || !verified) throw new Error("Agent changed; reopen status.");
    await options.commandHost.runHerdr(pi, ctx, ["agent", "focus", verified.pane_id], {
      signal,
    });
  };
  type LeadGitIdentity = {
    sessionId: string;
    checkoutPath: string;
    comparison: boolean;
    repoKey?: string;
    assignmentBranch?: string;
  };
  let leadGitCache: { identity: LeadGitIdentity; summary: GitChangeSummary } | undefined;
  let leadGitLastAttemptAt = 0;
  let leadGitSampling: Promise<void> | undefined;
  let leadGitAbort: AbortController | undefined;
  let leadGitGeneration = 0;
  let leadGitIdentity: LeadGitIdentity | undefined;
  let leadGitContext: ExtensionContext | undefined;
  const cancelLeadGitSampling = (resetRate = true): void => {
    leadGitGeneration++;
    leadGitAbort?.abort();
    leadGitAbort = undefined;
    leadGitSampling = undefined;
    leadGitCache = undefined;
    leadGitIdentity = undefined;
    leadGitContext = undefined;
    if (resetRate) leadGitLastAttemptAt = 0;
  };
  const sameLeadGitIdentity = (left: LeadGitIdentity, right: LeadGitIdentity): boolean =>
    left.sessionId === right.sessionId &&
    left.comparison === right.comparison &&
    left.repoKey === right.repoKey &&
    left.assignmentBranch === right.assignmentBranch &&
    sameDirectory(left.checkoutPath, right.checkoutPath);
  const sampleLeadGit = (ctx: ExtensionContext, snapshot: StatusSnapshot): void => {
    const verified = verifiedManagedAssignment;
    const sessionId = ctx.sessionManager.getSessionId();
    const assignment = verified?.assignment;
    const comparison =
      sessionKind?.kind === "managed" &&
      managedLifecycle === "assigned" &&
      verified?.sessionId === sessionId &&
      !!assignment;
    if (
      activeLeadRole(leadRuntime) !== "lead" ||
      !sessionKind ||
      sessionKind.sessionId !== sessionId ||
      snapshot.stale ||
      snapshot.unavailable ||
      !statusRuntime.isWidgetActive()
    ) {
      cancelLeadGitSampling();
      return;
    }
    const identity: LeadGitIdentity = {
      sessionId,
      checkoutPath: ctx.cwd,
      comparison,
      ...(comparison ? { repoKey: assignment!.repoKey, assignmentBranch: assignment!.branch } : {}),
    };
    if (leadGitIdentity && !sameLeadGitIdentity(leadGitIdentity, identity)) cancelLeadGitSampling();
    leadGitIdentity = identity;
    leadGitContext = ctx;
    if (leadGitCache && !sameLeadGitIdentity(leadGitCache.identity, identity))
      leadGitCache = undefined;
    if (leadGitSampling) return;
    if (Date.now() - leadGitLastAttemptAt < 30_000) return;
    leadGitLastAttemptAt = Date.now();
    const generation = ++leadGitGeneration;
    const abort = new AbortController();
    leadGitAbort = abort;
    const contextSignal = ctx.signal;
    const abortFromContext = () => abort.abort(contextSignal?.reason);
    contextSignal?.addEventListener("abort", abortFromContext, { once: true });
    const deadline = setTimeout(() => abort.abort(), 15_000);
    deadline.unref?.();
    const stillCurrent = (): boolean => {
      const latest = statusRuntime.getSnapshot();
      return (
        generation === leadGitGeneration &&
        statusRuntime.isWidgetActive() &&
        activeLeadRole(leadRuntime) === "lead" &&
        sessionKind?.sessionId === identity.sessionId &&
        ctx.sessionManager.getSessionId() === identity.sessionId &&
        (!identity.comparison ||
          (managedLifecycle === "assigned" &&
            verifiedManagedAssignment?.sessionId === identity.sessionId &&
            verifiedManagedAssignment.assignment.repoKey === identity.repoKey &&
            verifiedManagedAssignment.assignment.branch === identity.assignmentBranch)) &&
        sameDirectory(ctx.cwd, identity.checkoutPath) &&
        !latest.stale &&
        !latest.unavailable &&
        leadGitIdentity !== undefined &&
        sameLeadGitIdentity(leadGitIdentity, identity)
      );
    };
    const current = (): boolean => !abort.signal.aborted && stillCurrent();
    const git: GitRunner = async (cwd, args, allowMissingConfig) => {
      if (!current()) throw new Error("Git sampling cancelled");
      const result = await pi.exec("git", args, {
        cwd,
        signal: abort.signal,
        timeout: 3_000,
      });
      if (!current() || result.killed || result.truncated)
        throw new Error("Git observation unavailable");
      const stdout = String(result.stdout ?? "");
      if (allowMissingConfig && result.code === 1 && stdout === "" && !result.stderr?.trim())
        return "";
      if (result.code !== 0 || (allowMissingConfig && stdout === ""))
        throw new Error("Git observation unavailable");
      return stdout;
    };
    const sampling = (async () => {
      let summary: GitChangeSummary | undefined;
      try {
        if (identity.comparison) {
          summary = await observeGitChangeSummary(
            git,
            identity.checkoutPath,
            identity.repoKey!,
            async () =>
              git(identity.checkoutPath, ["rev-parse", "--verify", "main-worktree/HEAD^{commit}"]),
          );
        } else {
          const state = await readGitWorktreeState(git, identity.checkoutPath);
          summary = state
            ? { dirty: state.dirty, checkedOutBranch: state.checkedOutBranch }
            : undefined;
        }
      } catch {
        // Optional Git telemetry must not affect the managed Lead status.
      }
      if (!stillCurrent()) return;
      leadGitCache = summary && !abort.signal.aborted ? { identity, summary } : undefined;
      statusRuntime.invalidateWidget();
    })().finally(() => {
      clearTimeout(deadline);
      contextSignal?.removeEventListener("abort", abortFromContext);
      if (leadGitSampling === sampling) {
        leadGitSampling = undefined;
        if (leadGitAbort === abort) leadGitAbort = undefined;
      }
    });
    leadGitSampling = sampling;
  };
  const observeStatus = async (ctx: ExtensionContext): Promise<StatusSnapshot> => {
    const signal = controller.sessionSignal();
    if (ordinaryTerminal) {
      const snapshot = await controller.observeFreshAgentStatus(ctx);
      const role = activeRootRoleForPresentation();
      const managed = role === "lead" && sessionKind?.kind === "managed";
      return {
        ...snapshot,
        ...options.statusSnapshotHost.ownToolsSnapshot(),
        breadcrumb: rootStatusBreadcrumb(role),
        herdRunStartedAt: herdRunRuntime?.startedAt(),
        execution: managed
          ? { kind: "managed", lifecycle: managedLifecycle }
          : role === "lead" && leadExecution
            ? { kind: "ordinary", mode: leadExecution.mode }
            : undefined,
      };
    }
    if (combinedStatusContext !== ctx) return loadStatusSnapshot(ctx, signal, false);

    const current = supervisionUiRuntime.captureRefresh(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    const isCurrent = () => current() && !signal?.aborted;
    const isCurrentObservation = supervisionUiRuntime.captureObservation(isCurrent);
    let observation: ManagedAgentObservation;
    let local: ManagedAgentSnapshotCollection;
    try {
      observation = await controller.observeManagedAgents(ctx, signal);
      if (!isCurrent()) throw new Error("Supervision observation is obsolete");
      local = await controller.projectManagedAgentSnapshots(ctx, observation, signal, {
        proveRoot: true,
        allowTranscriptDefinitionFallback: false,
      });
    } catch (error) {
      if (isCurrent()) void supervisionUiRuntime.refreshObserved(ctx, isCurrentObservation);
      throw error;
    }
    if (!isCurrent()) throw new Error("Supervision observation is obsolete");
    void supervisionUiRuntime.refreshObserved(ctx, isCurrentObservation, {
      inventory: observation.inventory,
      projectAgents: async () => {
        const localMailboxes = new Set(local.mailboxes);
        const mailboxes = observation.mailboxes.filter((mailbox) => !localMailboxes.has(mailbox));
        if (!mailboxes.length) return assembleManagedAgentSnapshots(observation, local);
        const elsewhere = await controller.projectManagedAgentSnapshots(ctx, observation, signal, {
          mailboxes,
          allowTranscriptDefinitionFallback: false,
        });
        return assembleManagedAgentSnapshots(observation, local, elsewhere);
      },
    });
    const status = await loadStatusSnapshot(ctx, signal, false, {
      ...local,
      visible: visibleAgentSnapshots(local, { kind: "root" }, sessionId),
    });
    if (!isCurrent()) throw new Error("Supervision observation is obsolete");
    return status;
  };
  statusRuntime.configure({
    getLocalActivity: (ctx) => getLocalActivity(ctx),
    ...options.statusSnapshotHost,
    pendingStartEntries: () => controller.pendingStartEntries(),
    clearPendingStart: (label: string, expected: PendingStart) =>
      controller.clearPendingStart(label, expected),
    loadSnapshot: observeStatus,
    ...(ordinaryTerminal && { preserveUnavailableWithPending: true }),
    runtimeForLabel: (label: string) => controller.runtimeForLabel(label),
    ...(!ordinaryTerminal && { focusTarget }),
    getGitSummary: () => {
      const snapshot = statusRuntime.getSnapshot();
      const cached = leadGitCache;
      const identity = cached?.identity;
      if (
        !identity ||
        activeLeadRole(leadRuntime) !== "lead" ||
        !sessionKind ||
        sessionKind.sessionId !== identity.sessionId ||
        leadGitContext?.sessionManager.getSessionId() !== identity.sessionId ||
        snapshot.stale ||
        snapshot.unavailable ||
        !sameDirectory(identity.checkoutPath, leadGitContext.cwd)
      )
        return undefined;
      return !identity.comparison ||
        (managedLifecycle === "assigned" &&
          verifiedManagedAssignment?.sessionId === identity.sessionId &&
          verifiedManagedAssignment.assignment.repoKey === identity.repoKey &&
          verifiedManagedAssignment.assignment.branch === identity.assignmentBranch)
        ? cached.summary
        : undefined;
    },
    onFreshStatus: sampleLeadGit,
    onWidgetStop: () => cancelLeadGitSampling(),
  });
  let projectRuntime: ReturnType<typeof createLeadProjectRuntime>;
  const projectHost = options.projectHost;
  const projectServices = {
    ...projectHost,
    retireProjectAssignment: options.roleTransitionHost.retireProjectAssignment,
    removeProjectMessagesForAssignment:
      options.roleTransitionHost.removeProjectMessagesForAssignment,
    appendDurableError: options.herdRunServices.appendDurableError,
    writeProjectAssignment,
    listAgents: options.identityHost.listAgents,
    liveAgent,
    liveLead,
    currentManager: (...args: Parameters<typeof roleTransitions.currentManager>) =>
      roleTransitions.currentManager(...args),
    reconcileProjectAssignments: (
      ...args: Parameters<typeof roleTransitions.reconcileProjectAssignments>
    ) => roleTransitions.reconcileProjectAssignments(...args),
    sameManagerDescriptor: projectHost.sameManagerDescriptor,
    withProjectWorkLock: <T>(key: string, operation: () => Promise<T>) =>
      roleTransitions.withProjectWorkLock(key, operation),
    withProjectAssignmentLock: <T>(
      repoKey: string,
      branch: string,
      operation: () => Promise<T> | T,
      signal?: AbortSignal,
    ) => roleTransitions.withProjectAssignmentLock(repoKey, branch, operation, signal),
    supervisedSessionFile: (agent: HerdrRecord, sessionId: string) =>
      options.supervisionHost.supervisedSessionFile(agent, sessionId),
    sameObservedSessionPath,
    activeRole: () => activeLeadRole(leadRuntime),
    managerLease: () => leadRuntime.managerLease,
    currentChiefAuthority: (...args: Parameters<typeof roleTransitions.currentChiefAuthority>) =>
      roleTransitions.currentChiefAuthority(...args),
    directReports: (...args: Parameters<typeof supervisionUiRuntime.directReports>) =>
      supervisionUiRuntime.directReports(...args),
    loadSupervisionSnapshot: (...args: Parameters<typeof supervisionUiRuntime.loadSnapshot>) =>
      supervisionUiRuntime.loadSnapshot(...args),
    prepareCoordinationInput: (
      ...args: Parameters<typeof coordinationRuntime.prepareCoordinationInput>
    ) => coordinationRuntime.prepareCoordinationInput(...args),
  };
  projectRuntime = createLeadProjectRuntime({
    ...projectServices,
    managerEvidence,
    currentProjectAssignment: (ctx: ExtensionContext) => currentProjectAssignment(ctx),
    stopOwnedAgentsForSession: (...args: Parameters<typeof controller.stopOwnedAgentsForSession>) =>
      controller.stopOwnedAgentsForSession(...args),
    withQuiescedTree: <T>(
      ctx: ExtensionContext,
      ownerSessionId: string,
      workspaceId: string,
      operation: (heldLocks: ReadonlySet<string>) => Promise<T>,
      signal?: AbortSignal,
    ) => controller.withQuiescedTree(ctx, ownerSessionId, workspaceId, operation, signal),
    pi,
    leadRuntime,
    HERDSMAN_BUILD: options.build,
    HERDSMAN_EXTENSION_PATH: projectHost.extensionPath,
    SessionManager: projectHost.SessionManager,
    leadCoordinationTools: options.leadCoordinationToolNames.filter(
      (name) => name !== "message_chief",
    ),
    stopProjectLead: (
      ...args: Parameters<LeadProjectHost["stopProjectLead"]>
    ): ReturnType<LeadProjectHost["stopProjectLead"]> => projectRuntime.stop(...args),
  });
  herdRunRuntime = createLeadHerdRunRuntime({
    localOnly: ordinaryTerminal !== undefined && !ordinaryTerminal.assignedLead,
    pi,
    entryName: options.herdRunEntryName,
    activeRole: () => activeLeadRole(leadRuntime),
    isVerifiedActiveLead: () => verifiedActiveRootRole("lead") === "lead",
    isManagedLead: () =>
      sessionKind?.kind === "managed" &&
      sessionKind.sessionId === leadRuntime.leadContext?.sessionManager.getSessionId(),
    canFinalizeOwnedHerd: (ctx, ownerSessionId) =>
      controller.canFinalizeOwnedHerd(ctx, ownerSessionId),
    currentProjectAssignment: (ctx: ExtensionContext) => currentProjectAssignment(ctx),
    publishProjectMessage: (...args: Parameters<typeof roleTransitions.publishProjectMessage>) =>
      roleTransitions.publishProjectMessage(...args),
    publishChiefFailure: async (ctx, message, reportId, role, createdAt) => {
      const chief = await roleTransitions.currentChiefAuthority(ctx);
      if (!chief) return false;
      await coordinationRuntime.queueChiefRecord(
        role === "manager" ? "manager_message" : "lead_message",
        message,
        ctx,
        reportId,
        createdAt,
        undefined,
        { piSessionId: chief.piSessionId, leaseId: chief.leaseId },
      );
      return true;
    },
    requestStatusRefresh: () => statusRuntime.requestRefresh(),
    queueLeadPresentation: options.queueLeadPresentation,
    appendDurableError: options.herdRunServices.appendDurableError,
  });
  const coreMenuRole = (ctx: ExtensionContext) => {
    const role = hasOrdinaryTerminalAdmission(ctx) && verifiedActiveRootRole();
    if (!role) throw new Error("This menu requires a verified ordinary Lead or active Core role");
    return role;
  };
  const definitionEditing = (ctx: ExtensionContext) => {
    if (!ordinaryTerminal) return "tui";
    return coreMenuRole(ctx) === "lead" ? "core-lead" : "restricted";
  };
  const designer = createSessionDesigner((ctx) => {
    if (!controller.sessionActive() || controller.sessionSignal()?.aborted)
      throw new Error("Designer requires an active session");
    return definitionEditing(ctx);
  });
  const commandRuntime = createLeadCommandRuntime({
    ...options.commandHost,
    supportsDelegationCwd: options.controllerServices.supportsDelegationCwd,
    definitionEditing,
    ...(ordinaryTerminal && { nativeLayout: assertOrdinaryTerminal, coreMenuRole }),
    coreManager: !!ordinaryTerminal?.managerScope,
    coreChief: !!ordinaryTerminal && !ordinaryTerminal.coordinatorRole,
    managerProfileName: (ctx) => currentSupervisoryProfile(ctx, "manager")?.definition.name,
    refreshManagedLeadAssignment,
    getRemovalPreauthorization: (ctx: ExtensionContext) =>
      projectRuntime.getRemovalPreauthorization(ctx),
    setRemovalPreauthorization: (
      ...args: Parameters<typeof projectRuntime.setRemovalPreauthorization>
    ) => projectRuntime.setRemovalPreauthorization(...args),
    revalidateRepositorySettings: projectRuntime.revalidateRepositorySettings,
    setRepositoryMergeOverride: (
      ...args: Parameters<typeof projectRuntime.setRepositoryMergeOverride>
    ) => projectRuntime.setRepositoryMergeOverride(...args),
    collectOwnedSessionUsage: (ctx) => {
      if (ordinaryTerminal && activeLeadRole(leadRuntime) !== "manager") {
        assertOrdinaryTerminal(ctx);
        const stats = options.commandHost.collectOwnedSessionUsage(ctx);
        return { ...stats, complete: stats.complete && !controller.hasPendingStarts() };
      }
      const managerActive = activeLeadRole(leadRuntime) === "manager" && !leadRuntime.roleSuspended;
      if (!managerActive) return options.commandHost.collectOwnedSessionUsage(ctx);
      const lease = leadRuntime.managerLease;
      if (!lease) throw new Error("Manager authority is unavailable");
      const assignments = options.coordinationHost.listProjectAssignments(
        options.coordinationHost.supervisionRuntime(),
        lease.descriptor.repoKey,
      );
      return options.commandHost.collectOwnedSessionUsage(
        ctx,
        assignments.map(({ id, piSessionFile }) => ({ id, piSessionFile })),
      );
    },
    isLead: () => activeLeadRole(leadRuntime) === "lead",
    openSupervisionOverview: (ctx: ExtensionCommandContext) =>
      supervisionUiRuntime.openOverview(ctx, {
        stopProjectLead: (...args: Parameters<typeof projectRuntime.stop>) =>
          projectRuntime.stop(...args),
        activateProjectLead: (...args: Parameters<typeof projectRuntime.activateProjectLead>) =>
          projectRuntime.activateProjectLead(...args),
        removeWorktree: (...args: Parameters<typeof projectRuntime.removeWorktree>) =>
          projectRuntime.removeWorktree(...args),
        forgetLegacyProjectAssignment: (
          ...args: Parameters<typeof projectRuntime.forgetLegacyProjectAssignment>
        ) => projectRuntime.forgetLegacyProjectAssignment(...args),
        inspectRequiredEvidence: (branch, ctx) =>
          projectRuntime.inspectRequiredEvidence(branch, ctx),
        removeRequiredEvidence: (branch, id, assignment, ctx) =>
          projectRuntime.removeRequiredEvidence(branch, id, assignment, ctx),
        selectMenu: options.commandHost.selectMenu,
      }),
    roleActive: (role: "manager" | "chief") =>
      !leadRuntime.roleSuspended &&
      (role === "manager"
        ? leadRuntime.controllerRole === "manager"
        : leadRuntime.chiefMode === "active"),
    switchRole: async (ctx, target) => {
      if (ordinaryTerminal && target.role === "lead" && activeLeadRole(leadRuntime) === "lead") {
        ctx.signal?.throwIfAborted();
        assertOrdinaryTerminal(ctx);
        if (!ctx.isIdle()) throw new Error("Pi is busy; retry Lead mode selection when idle");
        const profile = prepareLead(ctx, target.mode);
        applyLead(ctx, profile);
        ctx.ui.notify("Lead execution: " + profile.mode);
        return;
      }
      try {
        const result = await roleTransitions.switchRole(ctx, target);
        if (result) ctx.ui.notify(result);
      } finally {
        syncRootSessionName(ctx);
      }
    },
    refreshRole: async (ctx, role) => {
      if (ordinaryTerminal) throw new Error("Role changes are unavailable in this terminal");
      ctx.ui.notify(await roleTransitions.switchRole(ctx, { role }, true));
    },
    runHerdr: options.commandHost.runHerdr,
    maybeFinishHerdRun: (ctx: ExtensionContext) => herdRunRuntime!.maybeFinish(ctx),
    getThinkingLevel: () => pi.getThinkingLevel(),
  });
  const initializeSessionKind = async (
    ctx: ExtensionContext,
    signal: AbortSignal,
    freshSession: boolean,
    explicit?: ExplicitCoordinatorStartup,
  ): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (signal.aborted || (explicit && !explicit.isCurrent())) return;
    const generation = ++assignmentVerificationGeneration;
    const cancelled = () =>
      signal.aborted ||
      generation !== assignmentVerificationGeneration ||
      sessionId !== ctx.sessionManager.getSessionId() ||
      (explicit !== undefined && !explicit.isCurrent());
    // Keep the runtime unavailable until assignment evidence agrees with identity.
    sessionKind = undefined;
    assignedLeadDefinitionName = MANAGED_LEAD_DEFINITION_NAME;
    if (ordinaryTerminal && !ordinaryTerminal.coordinatorRole && !ordinaryTerminal.assignedLead) {
      if (!ordinaryTerminal.ordinaryRestore) assertFreshOrdinaryLeadIdentity(ctx);
      if ((!freshSession && !ordinaryTerminal.ordinaryRestore) || explicit)
        throw new Error("This terminal supports fresh ordinary Lead sessions only");
      const release = await ordinaryTerminal.admit(ctx, signal);
      if (cancelled()) {
        release();
        return;
      }
      releaseTerminalAdmission = release;
    }
    const admission = releaseTerminalAdmission;
    let assignments;
    try {
      assignments = await globalProjectAssignmentSnapshotWait(
        explicit && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal,
        roleHost.onProjectAssignmentAuthorityWaitOccupied,
      );
    } catch (error) {
      if (cancelled()) return;
      throw error;
    } finally {
      if (admission && releaseTerminalAdmission === admission && cancelled())
        revokeTerminalAdmission();
    }
    if (cancelled()) return;
    const { identity, binding } = leadSessionKindEvidence(
      ctx.sessionManager.getEntries(),
      sessionId,
    );
    if (
      ordinaryTerminal &&
      !ordinaryTerminal.assignedLead &&
      ((ordinaryTerminal.ordinaryRestore
        ? identity?.kind !== "ordinary"
        : identity !== undefined) ||
        binding ||
        assignments.has(sessionId))
    )
      throw new Error("Lead identity changed during ordinary terminal admission");
    const matches = assignments.get(sessionId) ?? [];
    const attempt = explicit?.attempt;
    const launch = explicit?.launch;
    const assigned = attempt?.role === "assigned-lead";
    if (identity?.kind === "managed" && binding?.category === "lead")
      assignedLeadDefinitionName = binding.name;
    const socket = process.env.HERDR_SOCKET_PATH;
    if (matches.length > 1) throw new Error("Multiple project assignments match the Lead session");
    if (
      matches.length === 1 &&
      matches[0]!.socketHash !==
        (ordinaryTerminal?.assignedLead
          ? basename(roleHost.supervisionRuntime().root)
          : socket && createHash("sha256").update(socket).digest("hex"))
    )
      throw new Error("Project assignment session identity conflicts with current process");
    let assignment: ProjectAssignment | undefined;
    if (matches.length || identity?.kind === "managed") {
      let scope: Pick<WorktreeGroupScope, "repoKey"> | undefined;
      try {
        scope =
          (ordinaryTerminal?.assignedLead
            ? await assignedCheckoutScope(ctx)
            : await roleTransitions.currentWorktreeScope(ctx)) ?? undefined;
        if (cancelled()) return;
      } catch (error) {
        if (cancelled()) return;
        if (identity?.kind !== "managed" || assigned) throw error;
        // Keep a validated permanent identity visible, but without scope evidence
        // it grants no project, profile, role, or fresh-delegation authority.
        sessionKind = identity;
        managedLifecycle = "unavailable";
        options.sessionStartOptions.appendRoleError(ctx, error);
        options.sessionStartOptions.afterManagedSessionIdentityInitialized?.();
        return;
      }
      assignment = scope ? roleTransitions.projectAssignmentForScope(scope, sessionId) : undefined;
      if (matches.length && !assignment)
        throw new Error("Cannot verify exact project assignment scope");
    }
    if (cancelled()) return;
    if (
      identity &&
      assignment &&
      (identity.kind !== "managed" ||
        identity.repoKey !== assignment.repoKey ||
        identity.branch !== assignment.branch)
    )
      throw new Error("Session identity conflicts with project assignment");
    const resolved: SessionKindEntry =
      identity ??
      (assignment
        ? {
            version: 1,
            sessionId,
            kind: "managed",
            repoKey: assignment.repoKey,
            branch: assignment.branch,
          }
        : { version: 1, sessionId, kind: "ordinary" });
    if (
      assigned &&
      (!assignment ||
        !launch ||
        !("projectTrusted" in launch) ||
        assignment.id !== attempt.sessionId ||
        assignment.repoKey !== attempt.assignmentRepoKey ||
        assignment.branch !== attempt.branch ||
        (assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME) !==
          (attempt.definition ?? MANAGED_LEAD_DEFINITION_NAME) ||
        launch.projectTrusted !== ctx.isProjectTrusted())
    )
      throw new CoordinatorStartupError(
        "Assigned Lead startup assignment, definition or project trust did not match the verified launch",
      );
    if (assignment) {
      const name = assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME;
      const path = ctx.sessionManager.getSessionFile();
      const established =
        !freshSession || !!identity || (!!path && !!lstatSync(path, { throwIfNoEntry: false }));
      verifyAssignedLeadDefinition(binding, name, established);
      if (!binding && !established && assignment.definition !== undefined) {
        if (cancelled()) return;
        pi.appendEntry(COORDINATOR_DEFINITION_ENTRY, {
          version: 1,
          sessionId,
          category: "lead",
          name,
        });
        verifyAssignedLeadDefinition(
          readCoordinatorDefinitionBinding(ctx.sessionManager.getEntries(), sessionId),
          name,
          true,
        );
      }
      assignedLeadDefinitionName = name;
    }
    if (cancelled()) return;
    if (!identity) pi.appendEntry("pi-herdsman-session-kind", resolved);
    sessionKind = resolved;
    if (
      !identity &&
      !assignment &&
      (startupWasManaged ||
        ctx.sessionManager
          .getEntries()
          .some(
            (entry: any) =>
              entry?.type === "custom" &&
              entry.customType === "pi-herdsman-session-kind" &&
              entry.data?.kind === "managed" &&
              entry.data?.sessionId !== sessionId,
          ))
    ) {
      // Native forks retain process tools; a managed projection is not an ordinary baseline.
      leadToolState.setLeadTools([]);
      const mode = options.commandHost.readConfig().defaultLeadExecution;
      leadExecution = { mode, valid: false, managed: false };
      persistLeadExecution(mode, []);
    }
    managedLifecycle = assignment ? "assigned" : "unavailable";
    if (resolved.kind === "managed")
      options.sessionStartOptions.afterManagedSessionIdentityInitialized?.();
  };
  const assignedCheckoutScope = async (ctx: ExtensionContext) => {
    const repo = await gitRepositoryScope(pi, ctx.cwd, ctx.signal);
    if (repo.isPrimary || !sameDirectory(repo.checkoutPath, ctx.cwd))
      throw new Error("Assigned Lead is outside its linked checkout");
    return { repoKey: repo.canonicalRepoKey };
  };
  const currentProjectAssignment = async (
    ctx: ExtensionContext,
  ): Promise<ProjectAssignment | undefined> => {
    if (!sessionKind || sessionKind.sessionId !== ctx.sessionManager.getSessionId())
      throw new Error("Session identity is unavailable");
    const identity = sessionKind;
    if (identity.kind === "ordinary") return undefined;
    const generation = ++assignmentVerificationGeneration;
    const publish = (lifecycle: "assigned" | "unavailable" | "retired") => {
      if (
        sessionKind === identity &&
        ctx.sessionManager.getSessionId() === identity.sessionId &&
        generation === assignmentVerificationGeneration
      )
        managedLifecycle = lifecycle;
    };
    try {
      const replacement = roleHost.readProjectAssignment(
        roleHost.supervisionRuntime(),
        identity.repoKey,
        identity.branch,
      );
      if (replacement && replacement.id !== identity.sessionId) {
        publish("retired");
        return undefined;
      }
      const scope = ordinaryTerminal?.assignedLead
        ? await assignedCheckoutScope(ctx)
        : await roleTransitions.currentWorktreeScope(ctx);
      if (sessionKind !== identity || ctx.sessionManager.getSessionId() !== identity.sessionId)
        throw new Error("Session changed while resolving assignment");
      const assignment = scope
        ? roleTransitions.projectAssignmentForScope(scope, identity.sessionId)
        : undefined;
      const validScope = scope?.repoKey === identity.repoKey;
      if (validScope && assignment) {
        if (
          assignment.repoKey !== identity.repoKey ||
          assignment.branch !== identity.branch ||
          (assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME) !== assignedLeadDefinitionName
        )
          throw new Error("Project assignment conflicts with permanent session identity");
        const saved = readAssignmentSessionCheckout(assignment);
        if (saved.status === "conflict")
          throw new Error("Managed Lead session provenance does not match assignment");
        const sessionCwd = saved.status === "verified" ? saved.cwd : undefined;
        const expectedCheckout = assignment.checkoutPath ?? sessionCwd;
        if (!expectedCheckout) throw new Error("Managed Lead checkout provenance is unavailable");
        if (sessionCwd && !sameDirectory(sessionCwd, expectedCheckout))
          throw new Error("Managed Lead session provenance does not match assignment");
        if (!assignment.checkoutPath) {
          const common = await pi.exec(
            "git",
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            { cwd: expectedCheckout, signal: ctx.signal, timeout: 10_000 },
          );
          if (
            common.code !== 0 ||
            common.killed ||
            common.stderr?.trim() ||
            !sameDirectory(String(common.stdout ?? "").trim(), identity.repoKey)
          )
            throw new Error("Managed Lead session checkout repository does not match assignment");
        }
        if (!sameDirectory(expectedCheckout, ctx.cwd))
          throw new Error("Managed Lead is outside its assigned checkout");
        publish("assigned");
        roleTransitions.reconcileRoleTools();
        return assignment;
      }
      const pendingRecord =
        !replacement &&
        listPendingRetirements(roleHost.supervisionRuntime(), identity.repoKey).find(
          (retired) => retired.id === identity.sessionId && retired.branch === identity.branch,
        );
      const pendingRetirement = !!pendingRecord;
      let retirementVerified = false;
      if (pendingRetirement) {
        // The retirement commit is durable; verify checkout absence again before presenting it.
        const workspaceId =
          (validScope && "primaryWorkspaceId" in scope ? scope.primaryWorkspaceId : undefined) ??
          process.env.HERDR_WORKSPACE_ID;
        if (workspaceId) {
          const topology = await roleHost.runHerdr(
            pi,
            ctx,
            ["worktree", "list", "--workspace", workspaceId],
            { signal: ctx.signal },
          );
          if (sessionKind !== identity || ctx.sessionManager.getSessionId() !== identity.sessionId)
            throw new Error("Session changed while verifying retirement");
          const saved = readAssignmentSessionCheckout(pendingRecord);
          const recorded = pendingRecord.checkoutPath;
          const sessionCwd = saved.status === "verified" ? saved.cwd : undefined;
          const checkoutPath =
            saved.status === "conflict" ||
            (recorded && sessionCwd && !sameAssignmentCheckoutPath(recorded, sessionCwd))
              ? undefined
              : (recorded ?? sessionCwd);
          const checkoutAbsent =
            typeof checkoutPath === "string" &&
            isAbsolute(checkoutPath) &&
            topology?.source?.repo_key === identity.repoKey &&
            Array.isArray(topology.worktrees) &&
            !topology.worktrees.some(
              (worktree: any) =>
                worktree.is_linked_worktree === true &&
                typeof worktree.path === "string" &&
                sameDirectory(worktree.path, checkoutPath!),
            );
          if (checkoutAbsent && gitPathStatus(checkoutPath!) === "absent") {
            const worktrees = await readGitWorktreeInventory(pi, {
              cwd: topology.source.source_checkout_path,
              signal: ctx.signal,
              timeout: 10_000,
            });
            if (
              sessionKind !== identity ||
              ctx.sessionManager.getSessionId() !== identity.sessionId
            )
              throw new Error("Session changed while verifying retirement");
            if (
              worktrees &&
              !worktrees.some((worktree) => sameDirectory(worktree.path, checkoutPath!))
            ) {
              publish("retired");
              retirementVerified = true;
            }
          }
        }
      }
      if (!validScope && !retirementVerified)
        throw new Error(
          pendingRetirement && !process.env.HERDR_WORKSPACE_ID
            ? "Cannot verify retired managed project checkout"
            : "Cannot verify the original managed project scope",
        );
      publish(retirementVerified ? "retired" : "unavailable");
      return undefined;
    } catch (error) {
      publish("unavailable");
      throw error;
    }
  };
  const ordinaryDefinitionBinding = (ctx: ExtensionContext) =>
    sessionKind?.kind === "ordinary"
      ? readCoordinatorDefinitionBinding(
          ctx.sessionManager.getEntries(),
          ctx.sessionManager.getSessionId(),
        )
      : undefined;
  const boundLeadName = (
    binding: ReturnType<typeof ordinaryDefinitionBinding>,
  ): string | undefined => {
    if (
      binding?.category === "lead" &&
      ![
        FLEXIBLE_LEAD_DEFINITION_NAME,
        ORCHESTRATOR_LEAD_DEFINITION_NAME,
        MANAGED_LEAD_DEFINITION_NAME,
      ].includes(binding.name)
    )
      return binding.name;
  };
  const resolveExecutionDefinition = (
    ctx: ExtensionContext,
    mode: LeadExecutionMode,
  ): AgentDefinition => {
    const binding = ordinaryDefinitionBinding(ctx);
    const bound = boundLeadName(binding);
    const name =
      bound ??
      (mode === "flexible" ? FLEXIBLE_LEAD_DEFINITION_NAME : ORCHESTRATOR_LEAD_DEFINITION_NAME);
    return resolveLeadProfile(
      ctx,
      name,
      options.commandHost.resolveDefinition,
      !(sessionKind?.kind === "ordinary" && binding === undefined && mode === "flexible"),
    );
  };
  const managedLeadDefinition = (ctx: ExtensionContext): AgentDefinition =>
    options.commandHost.resolveDefinition("lead", assignedLeadDefinitionName, {
      usage: "assigned-lead",
      ...(ctx.isProjectTrusted() ? { projectRoot: ctx.cwd } : {}),
      onWarning: (message) => notifyDefinitionWarning(ctx, message),
    });
  const verifyStartupModel = (
    ctx: ExtensionContext,
    definition: AgentDefinition,
    launchConfiguration?: string,
    expected?: StartupModelExpectation,
  ): LeadStartupAttestation => {
    const saved = resolveSavedSessionModelSelection(ctx.sessionManager, (provider, modelId) =>
      ctx.modelRegistry.find(provider, modelId),
    );
    const explicitModelOverride = configuredModel(definition.frontmatter) !== undefined;
    const role = launchConfiguration === undefined ? "Managed Lead" : "Coordinator";
    if (saved.kind === "unresolved" && !explicitModelOverride)
      throw new Error(
        `${role} model restoration failed: saved selection is ambiguous (${saved.candidates.map(({ provider, modelId }) => `${provider}/${modelId}`).join(" vs ")}).`,
      );
    if (saved.kind === "resolved") {
      const actual = ctx.model
        ? { provider: ctx.model.provider, modelId: ctx.model.id }
        : undefined;
      assertManagedLeadModelRestored(saved.model, actual, explicitModelOverride);
    }
    if (expected) assertStartupModel(ctx, expected);
    const startupAttestation = {
      kind: "model_restore" as const,
      assignmentId: ctx.sessionManager.getSessionId(),
      generation: leadRuntime.instanceId,
      ...(launchConfiguration === undefined ? {} : { launchConfiguration }),
      result: explicitModelOverride
        ? ("definition_override" as const)
        : saved.kind === "none"
          ? ("no_saved_model" as const)
          : ("verified" as const),
    };
    return startupAttestation;
  };
  const verifyManagedLeadModelRestoration = async (
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<void> => {
    if (sessionKind?.kind !== "managed") return;
    const definition = managedLeadDefinition(ctx);
    if (!signal.aborted) verifyStartupModel(ctx, definition);
  };
  const verifyCoordinatorLaunch = (
    ctx: ExtensionContext,
    attempt: ClaimedCoordinatorStartup,
    startup: ExplicitCoordinatorStartup,
  ): LeadStartupAttestation => {
    const launch = startup.launch;
    const expected = launch && "configuration" in launch ? launch.configuration : undefined;
    const profile = attempt.role === "manager" ? supervisoryProfile : leadExecution;
    if (!profile?.valid)
      throw new CoordinatorStartupError("Coordinator execution profile is unavailable");
    const actual = coordinatorLaunchConfiguration(profile.definition, ctx.cwd);
    if (expected !== undefined && actual !== expected)
      throw new CoordinatorStartupError(
        "Coordinator launch configuration differs from the effective definition. Verify target project trust and definition overrides before retrying.",
      );
    if (attempt.role !== "assigned-lead" && expected === undefined)
      throw new CoordinatorStartupError("Coordinator launch configuration was not supplied");
    startup.stage = "model_restore";
    const model = ctx.model;
    const explicitModel = configuredModel(profile.definition.frontmatter);
    // Pi resolves explicit CLI model references (including fuzzy matches and
    // shorthand) before startup. Unlike saved model restoration, an invalid
    // explicit selection does not fall back to an unrelated default.
    if (explicitModel && !model)
      throw new CoordinatorStartupError(
        "Pi did not select a model for the Coordinator definition.",
      );
    const savedThinking = explicitModel
      ? undefined
      : [...ctx.sessionManager.getBranch()]
          .reverse()
          .find((entry) => entry.type === "thinking_level_change")?.thinkingLevel;
    const thinking =
      configuredThinking(profile.definition) ??
      VALID_THINKING_LEVELS.find((level) => level === savedThinking);
    if (thinking !== undefined) {
      const expectedThinking = model ? clampThinkingLevel(model, thinking) : "off";
      if (ctx.thinkingLevel !== expectedThinking)
        throw new Error(
          `Expected Coordinator startup thinking level ${expectedThinking}, but Pi selected ${ctx.thinkingLevel ?? "no level"}.`,
        );
    }
    const expectedModel = launch && "expectedModel" in launch ? launch.expectedModel : undefined;
    return {
      ...verifyStartupModel(ctx, profile.definition, actual, expectedModel),
      launchId: attempt.launchId,
      ...(attempt.core?.execution && { coreExecution: attempt.core.execution }),
    };
  };
  const prepareLeadExecution = async (
    ctx: ExtensionContext,
    signal: AbortSignal,
    skipProfileResolution = false,
    skipAssignmentLookup = false,
    strict = false,
  ): Promise<void> => {
    if (signal.aborted) return;
    const currentBaseline = () =>
      leadToolState.getLeadTools() ?? leadToolState.normalizeBaseTools(pi.getActiveTools());
    let assignment: ProjectAssignment | undefined;
    if (skipAssignmentLookup) {
      leadExecution = {
        mode: options.commandHost.readConfig().defaultLeadExecution,
        valid: false,
        managed: sessionKind?.kind === "managed",
      };
      return;
    }
    try {
      assignment = await currentProjectAssignment(ctx);
    } catch (error) {
      if (signal.aborted) return;
      if (strict) throw error;
      leadToolState.setLeadTools(currentBaseline());
      leadExecution = {
        mode: options.commandHost.readConfig().defaultLeadExecution,
        valid: false,
        managed: sessionKind?.kind === "managed",
      };
      if (skipProfileResolution) options.sessionStartOptions.appendRoleError(ctx, error);
      else options.sessionStartOptions.appendDefinitionError(ctx, error);
      return;
    }
    if (signal.aborted) return;
    if (assignment) {
      try {
        syncAutomaticSessionName(pi, ctx, `Lead · ${assignment.branch}`);
      } catch (error) {
        if (!strict) throw error;
        options.sessionStartOptions.appendRoleError(ctx, error);
      }
    }
    let saved: LeadExecutionSessionState | undefined;
    try {
      saved = sessionLeadExecutionState(
        ctx.sessionManager.getBranch(),
        ctx.sessionManager.getSessionId(),
      );
    } catch (error) {
      if (signal.aborted) return;
      if (strict) throw error;
      leadToolState.setLeadTools(currentBaseline());
      leadExecution = {
        mode: options.commandHost.readConfig().defaultLeadExecution,
        valid: false,
        managed: sessionKind?.kind === "managed",
      };
      options.sessionStartOptions.appendDefinitionError(ctx, error);
      return;
    }
    if (signal.aborted) return;
    const baseline = saved ? [...saved.leadTools] : currentBaseline();
    const mode = assignment
      ? "orchestrate"
      : (saved?.mode ?? options.commandHost.readConfig().defaultLeadExecution);
    leadToolState.setLeadTools(baseline);
    if (!saved && sessionKind?.kind === "ordinary") persistLeadExecution(mode, baseline);
    if (sessionKind?.kind === "managed") {
      try {
        const definition = managedLeadDefinition(ctx);
        if (signal.aborted) return;
        leadExecution = { mode, definition, valid: true, managed: true };
      } catch (error) {
        if (strict) throw error;
        leadExecution = { mode, valid: false, managed: true };
        options.sessionStartOptions.appendDefinitionError(ctx, error);
      }
      return;
    }
    if (skipProfileResolution) {
      leadExecution = { mode, valid: false, managed: false };
      return;
    }
    let nativeOnlyEligible = false;
    if (
      sessionKind?.kind === "ordinary" &&
      sessionKind.sessionId === ctx.sessionManager.getSessionId() &&
      assignment === undefined &&
      mode === "flexible" &&
      !isQuarantinedSession(ctx) &&
      !leadRuntime.roleSuspended &&
      verifiedActiveRootRole() === "lead"
    ) {
      try {
        nativeOnlyEligible =
          readCoordinatorDefinitionBinding(
            ctx.sessionManager.getEntries(),
            ctx.sessionManager.getSessionId(),
          ) === undefined;
      } catch {
        nativeOnlyEligible = false;
      }
    }
    try {
      if (signal.aborted) return;
      const definition = resolveExecutionDefinition(ctx, mode);
      if (signal.aborted) return;
      leadExecution = {
        mode,
        definition,
        valid: true,
        managed: false,
      };
    } catch (error) {
      if (strict) throw error;
      leadExecution = {
        mode,
        valid: false,
        managed: false,
        ...(nativeOnlyEligible ? { nativeOnly: true } : {}),
      };
      inheritedProjection = nativeOnlyEligible ? nativeInheritedProjectionFor(mode) : undefined;
      if (nativeOnlyEligible) pi.setActiveTools(leadToolState.normalizeBaseTools(baseline));
      options.sessionStartOptions.appendDefinitionError(ctx, error);
    }
  };
  const restoreLeadExecution = async (
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted) return;
    const mode = leadExecution?.mode;
    if (!mode) return;
    let nativeOnlyEligible = false;
    try {
      const assignment = await currentProjectAssignment(ctx);
      if (signal?.aborted) return;
      if (sessionKind?.kind === "managed") {
        statusRuntime.requestRefresh();
        publishLeadRole(ctx, "inactive", leadRuntime.chiefModeGeneration);
        return;
      }
      // Restoration records fallback eligibility independently; active Lead
      // authorization still gates native tool projection.
      if (
        sessionKind?.kind === "ordinary" &&
        sessionKind.sessionId === ctx.sessionManager.getSessionId() &&
        assignment === undefined &&
        mode === "flexible" &&
        !isQuarantinedSession(ctx) &&
        !leadRuntime.roleSuspended
      ) {
        try {
          nativeOnlyEligible =
            readCoordinatorDefinitionBinding(
              ctx.sessionManager.getEntries(),
              ctx.sessionManager.getSessionId(),
            ) === undefined;
        } catch {
          nativeOnlyEligible = false;
        }
      }
      publishLeadRole(ctx, "inactive", leadRuntime.chiefModeGeneration);
    } catch (error) {
      if (signal?.aborted) return;
      leadExecution = {
        mode,
        valid: false,
        managed: !!leadExecution?.managed,
      };
      statusRuntime.requestRefresh();
      options.sessionStartOptions.appendRoleError(ctx, error);
      publishLeadRole(ctx, "inactive", leadRuntime.chiefModeGeneration);
      return;
    }
    try {
      if (signal?.aborted) return;
      const definition = resolveExecutionDefinition(ctx, mode);
      if (signal?.aborted) return;
      leadExecution = {
        mode,
        definition,
        valid: true,
        managed: false,
      };
      statusRuntime.requestRefresh();
    } catch (error) {
      if (signal?.aborted) return;
      leadExecution = {
        mode,
        valid: false,
        managed: false,
        ...(nativeOnlyEligible ? { nativeOnly: true } : {}),
      };
      const canProjectNativeTools = verifiedNativeOnlyFlexibleExecution();
      // Until Lead activation, Pi's active tools are not the Lead baseline.
      inheritedProjection = canProjectNativeTools ? nativeInheritedProjectionFor(mode) : undefined;
      if (canProjectNativeTools)
        pi.setActiveTools(leadToolState.normalizeBaseTools(leadToolState.getLeadTools() ?? []));
      statusRuntime.requestRefresh();
      options.sessionStartOptions.appendDefinitionError(ctx, error);
    }
  };
  const prepareLead = (ctx: ExtensionContext, mode?: LeadExecutionMode): PreparedLead => {
    const bound = boundLeadName(ordinaryDefinitionBinding(ctx));
    if (bound && mode)
      throw new Error(`This Lead session is bound to ${bound}; use /lead to select it.`);
    const selected = mode ?? leadExecution?.mode ?? "flexible";
    const definition = resolveExecutionDefinition(ctx, selected);
    leadDelegationPolicy(ctx, definition);
    return { mode: selected, definition };
  };
  const applyLead = (ctx: ExtensionContext, { mode, definition }: PreparedLead): void => {
    captureInheritedTools();
    const saved =
      leadToolState.getLeadTools() ?? leadToolState.normalizeBaseTools(pi.getActiveTools());
    const baseline = [...saved];
    const targetTools = withSelectedSupervisor(
      restrictLeadAgentTools(
        leadToolState.projectLeadTools(baseline, definition),
        leadDelegationPolicy(ctx, definition),
        hasOwnedRootAgents(ctx),
      ),
    );
    const previousExecution = leadExecution;
    const previousTools = pi.getActiveTools();
    const shouldActivate = activeLeadRole(leadRuntime) === "lead" && !leadRuntime.roleSuspended;
    try {
      if (shouldActivate) pi.setActiveTools(targetTools);
      persistLeadExecution(mode, baseline);
      leadToolState.setLeadTools(baseline);
      leadExecution = { mode, definition, valid: true, managed: false };
      inheritedProjection =
        shouldActivate && sameToolSelection(pi.getActiveTools(), targetTools)
          ? inheritedProjectionFor(mode, definition, baseline, targetTools)
          : undefined;
      statusRuntime.requestRefresh();
    } catch (error) {
      leadExecution = previousExecution;
      try {
        if (shouldActivate) pi.setActiveTools(previousTools);
        inheritedProjection =
          shouldActivate &&
          previousExecution?.valid &&
          !previousExecution.managed &&
          sameToolSelection(pi.getActiveTools(), previousTools)
            ? inheritedProjectionFor(
                previousExecution.mode,
                previousExecution.definition,
                leadToolState.getLeadTools() ?? [],
                previousTools,
              )
            : undefined;
      } catch {
        inheritedProjection = undefined;
        leadExecution = { mode, valid: false, managed: false };
        try {
          pi.setActiveTools(executionToolsWithSelectedSupervisor());
        } catch {
          // Preserve the original transition failure.
        }
      }
      try {
        options.sessionStartOptions.appendDefinitionError(ctx, error);
      } catch {
        // Preserve the original transition failure.
      }
      throw error;
    }
  };
  const reconcileBranchExecution = async (ctx: ExtensionContext) => {
    inheritedProjection = undefined;
    if (sessionKind?.kind === "managed") {
      await restoreLeadExecution(ctx);
      pi.setActiveTools(executionTools());
      return;
    }
    const restoredTools = pi.getActiveTools();
    const branch = ctx.sessionManager.getBranch();
    const sessionId = ctx.sessionManager.getSessionId();
    let saved: LeadExecutionSessionState | undefined;
    let branchRole: ReturnType<typeof roleHost.sessionLeadRoleState>;
    try {
      saved = sessionLeadExecutionState(branch, sessionId);
      branchRole = roleHost.sessionLeadRoleState(branch, sessionId);
    } catch (error) {
      leadExecution = {
        mode: leadExecution?.mode ?? options.commandHost.readConfig().defaultLeadExecution,
        valid: false,
        managed: !!leadExecution?.managed,
      };
      throw error;
    }
    const baseline = saved ? [...saved.leadTools] : leadToolState.normalizeBaseTools(restoredTools);
    const mode = saved?.mode ?? options.commandHost.readConfig().defaultLeadExecution;
    leadToolState.setLeadTools(baseline);
    const currentExecution = () => leadExecution;
    leadExecution = { mode, valid: false, managed: !!leadExecution?.managed };
    await restoreLeadExecution(ctx);
    let checkpointIndex = -1;
    let toolChangeIndex = -1;
    for (const [index, entry] of branch.entries()) {
      if (
        entry.type === "custom" &&
        (entry.data as { sessionId?: string } | undefined)?.sessionId === sessionId &&
        (entry.customType === "pi-herdsman-lead-execution" ||
          entry.customType === "pi-herdsman-role")
      )
        checkpointIndex = index;
      if (
        entry.type === "message" &&
        entry.message.role === "system" &&
        ((entry.message.toolsAdded?.length ?? 0) > 0 ||
          (entry.message.toolsRemoved?.length ?? 0) > 0)
      )
        toolChangeIndex = index;
    }
    const restoredExecution = currentExecution();
    if (
      saved &&
      sessionKind?.kind === "ordinary" &&
      (branchRole?.role ?? "lead") === "lead" &&
      restoredExecution &&
      !restoredExecution.managed &&
      toolChangeIndex > checkpointIndex
    ) {
      const projection = restoredExecution.valid
        ? inheritedProjectionFor(
            mode,
            restoredExecution.definition,
            baseline,
            leadToolState.projectLeadTools(baseline, restoredExecution.definition),
          )
        : restoredExecution.nativeOnly
          ? nativeInheritedProjectionFor(mode)
          : undefined;
      if (projection) {
        const excluded = (name: string) =>
          projection.excluded.some((pattern) => matchesToolPattern(pattern, name));
        leadToolState.setLeadTools(
          leadToolState.normalizeBaseTools([
            ...restoredTools.filter(
              (name) => !excluded(name) && !projection.injected.includes(name),
            ),
            ...baseline.filter(excluded),
          ]),
        );
      }
    }
    pi.setActiveTools(executionTools());
  };
  const agentEvents = createLeadAgentEventRuntime({
    ...options.agentEventOptions,
    canListAgents: () => pi.getActiveTools().includes("list_agents"),
    getThinkingLevel: () => pi.getThinkingLevel(),
    prepareLeadSupervisorStateMessage: async (ctx) => {
      const generation = supervisorSelectionGeneration;
      const observation = await options.agentEventOptions.prepareLeadSupervisorStateMessage(ctx);
      return generation === supervisorSelectionGeneration && !ctx.signal?.aborted
        ? observation
        : undefined;
    },
    selectSupervisorTool: (destination) => {
      // No execution projection is available before session initialization.
      if (!sessionKind) return;
      selectedSupervisor = sessionKind.kind === "ordinary" ? destination : undefined;
      // Managed Leads already derive this capability from assignment verification.
      roleTransitions.reconcileRoleTools();
    },
    currentLeadRelativePolicy: () => {
      if (
        !leadExecution?.valid ||
        configuredToolPolicy(leadExecution.definition, []).mode !== "relative" ||
        (sessionKind?.kind === "managed" &&
          (managedLifecycle !== "assigned" ||
            leadExecutionPending ||
            leadRuntime.roleSuspended ||
            leadRuntime.chiefMode === "suspended" ||
            !leadExecution.managed))
      )
        return undefined;
      const required = executionToolsWithSelectedSupervisor();
      return {
        excluded: configuredToolPolicy(leadExecution.definition, []).excluded,
        owned: leadToolState.ownedTools,
        allowedOwned: new Set(required.filter((name) => leadToolState.ownedTools.has(name))),
      };
    },
    currentLeadAllowedTools: () => {
      if (sessionKind?.kind === "managed") {
        if (
          managedLifecycle !== "assigned" ||
          leadExecutionPending ||
          leadRuntime.roleSuspended ||
          leadRuntime.chiefMode === "suspended" ||
          !leadExecution?.valid ||
          !leadExecution.managed
        )
          return executionToolsWithSelectedSupervisor();
        const policy = leadExecution.definition.frontmatter;
        return configuredToolPolicy(leadExecution.definition, []).mode === "explicit" ||
          (policy.excludeTools?.length ?? 0) > 0 ||
          policy.noTools === true
          ? executionToolsWithSelectedSupervisor()
          : undefined;
      }
      if (
        activeLeadRole(leadRuntime) !== "lead" ||
        leadRuntime.roleSuspended ||
        !leadExecution ||
        leadExecution.managed
      )
        return undefined;
      if (!leadExecution.valid) return executionToolsWithSelectedSupervisor();
      const policy = leadExecution.definition.frontmatter;
      return configuredToolPolicy(leadExecution.definition, []).mode === "explicit" ||
        (policy.excludeTools?.length ?? 0) > 0
        ? executionToolsWithSelectedSupervisor()
        : undefined;
    },
    executionPrompt: () =>
      leadExecution && !leadExecution.managed && leadExecution.valid
        ? leadExecution.definition.body
        : undefined,
    leadInboxRuntime: inboxRuntime,
    herdRun: herdRunRuntime,
    controller,
    consumeChiefStartPreflight: (ctx: ExtensionContext) => inboxRuntime.consumeStartPreflight(ctx),
  });
  let ownStartup: { attestation: LeadStartupAttestation; signal: AbortSignal } | undefined;
  const sessionStart = createLeadSessionStartRuntime({
    ...options.sessionStartOptions,
    ordinaryOnly:
      ordinaryTerminal !== undefined &&
      !ordinaryTerminal.coordinatorRole &&
      !ordinaryTerminal.assignedLead,
    ordinaryRestore:
      ordinaryTerminal?.ordinaryRestore &&
      (async (ctx) => {
        await ordinaryTerminal.ordinaryRestore!(ctx);
        if (!ctx.signal?.aborted) coordinatorStartupDeliveryBlocked = false;
      }),
    rootDelegationPolicy,
    isRoot: () => options.roleTransitionHost.processRole === "lead",
    initialStatusBreadcrumb: () => rootStatusBreadcrumb(activeRootRoleForPresentation()),
    diagnostic: () => managerDiagnostic("session_start_reached"),
    clearSupervisionUI,
    startSupervisionUI,
    roleTransitions,
    normalizeBaseTools: leadToolState.normalizeBaseTools,
    prepareLeadExecution,
    discoverSessionDefinitions: async (ctx: ExtensionContext) => ({
      definitions:
        (await discoverLeadStartupDefinitions(
          ctx,
          options.commandHost.contextAgentDefinitions,
          (error) => options.sessionStartOptions.appendDefinitionError(ctx, error),
        )) ?? [],
      projectTrusted: ctx.isProjectTrusted(),
    }),
    initializeSessionKind,
    verifyManagedLeadModelRestoration,
    verifyCoordinatorLaunch,
    completeCoordinatorLaunch: async (ctx, attempt, attestation, signal) => {
      await verifyCoordinatorPlacement(ctx, attempt);
      if (signal.aborted || ctx.signal?.aborted) return;
      if (attempt.role === "assigned-lead") {
        const assignment = await currentProjectAssignment(ctx);
        if (!assignment || assignment.id !== attempt.sessionId)
          throw new CoordinatorStartupError("Exact project assignment is unavailable");
      } else if (attempt.role === "manager") {
        const manager = await roleTransitions.currentManager(ctx);
        if (!manager || manager.canonicalRepoKey !== attempt.canonicalRepoKey)
          throw new CoordinatorStartupError("Current Manager authority is unavailable");
      }
      if (signal.aborted || ctx.signal?.aborted) return;
      // Live launcher admission was required for the one-shot claim. A claimed
      // child with current role authority may finish after the launcher times out.
      const current = readCoordinatorStartAttempt(roleHost.supervisionRuntime(), attempt.sessionId);
      if (
        !isDeepStrictEqual(current, attempt) ||
        leadRuntime.leadContext !== ctx ||
        leadRuntime.instanceId !== attestation.generation ||
        leadRuntime.roleSuspended ||
        activeLeadRole(leadRuntime) !== (attempt.role === "manager" ? "manager" : "lead")
      )
        throw new CoordinatorStartupError(
          "Coordinator authority or initialization generation changed",
        );
      const tools =
        attempt.role === "manager" ? supervisoryTools(ctx, "manager") : executionTools();
      if (!tools || !sameToolSelection(pi.getActiveTools(), tools))
        throw new CoordinatorStartupError("Coordinator execution tools were not applied");
      if (!coordinationRuntime.persistCoordinatorState(attestation))
        throw new CoordinatorStartupError("Coordinator readiness publication failed");
      ownStartup = { attestation, signal };
      coordinatorStartupDeliveryBlocked = false;
      if (attempt.core) {
        if (attempt.role === "assigned-lead") coreAssignedIntent = attempt;
        inboxRuntime.start(ctx);
      }
    },
    quarantineNativeAgentRestore: (ctx: ExtensionContext) => {
      quarantinedSessionId = ctx.sessionManager.getSessionId();
      roleTransitions.suspendMalformedRole(ctx);
      coordinationRuntime.removeCoordinatorPresence();
    },
    resetNativeAgentRestoreQuarantine: (ctx: ExtensionContext) => {
      if (quarantinedSessionId !== ctx.sessionManager.getSessionId())
        quarantinedSessionId = undefined;
    },
    activeTools: () => (leadExecutionPending ? startupTools : pi.getActiveTools()),
    clearLeadExecution: (ctx: ExtensionContext) => {
      clearSupervisorSelection();
      ownStartup = undefined;
      coreAssignedIntent = undefined;
      coordinationRuntime.clearStartupAttestation();
      if (!quarantinedSessionId || quarantinedSessionId === ctx.sessionManager.getSessionId())
        startupTools = pi.getActiveTools();
      startupWasManaged = sessionKind?.kind === "managed";
      assignmentVerificationGeneration++;
      sessionKind = undefined;
      managedLifecycle = "unavailable";
      leadExecution = undefined;
      inheritedProjection = undefined;
    },
    setLeadExecutionPending: (pending: boolean) => {
      leadExecutionPending = pending;
      // Reconciliation needs the execution projection, but delivery must wait for success.
      if (pending) startupExecutionDeliveryBlocked = true;
    },
    resumeStartupDelivery: (ctx) => {
      startupExecutionDeliveryBlocked = false;
      if (
        process.env.HERDR_SOCKET_PATH &&
        roleTransitions.canStartChiefInbox() &&
        !inboxServices.executionDeliveryBlocked()
      )
        inboxRuntime.resumeDelivery(ctx);
    },
    restoreLeadExecution,
    hasLeadExecutionState: () => leadExecution !== undefined,
    leadStatusRuntime: statusRuntime,
    leadInboxRuntime: inboxRuntime,
    clearChiefStartPreflight: () => inboxRuntime.clearStartPreflight(),
    herdRun: herdRunRuntime,
    controller,
  });
  const sessionTree = createLeadSessionTreeRuntime({
    ...options.sessionTreeOptions,
    isRoot: () => options.roleTransitionHost.processRole === "lead",
    roleTransitions,
    reconcileBranchExecution,
    failClosedBranchExecution: () => {
      leadExecution = {
        mode: leadExecution?.mode ?? options.commandHost.readConfig().defaultLeadExecution,
        valid: false,
        managed: !!leadExecution?.managed,
      };
      roleTransitions.reconcileRoleTools();
    },
    controller,
  });
  const shutdown = createLeadShutdownRuntime({
    ...options.shutdownOptions,
    isRoot: () => options.roleTransitionHost.processRole === "lead",
    clearSupervisionUI: () => clearSupervisionUI(),
    roleTransitions,
    controller,
    leadStatusRuntime: statusRuntime,
    leadInboxRuntime: inboxRuntime,
    drainLeadMetadata: () => leadMetadataQueue,
    herdRun: herdRunRuntime,
  });
  pi.on("turn_start", () => controller.resetAssignmentGuidance());
  registerRecipientFanIn(pi, async (ctx, phase, budget) => {
    if (isQuarantinedSession(ctx) || executionDeliveryBlocked()) return 0;
    const agentNotifications = await controller.drainReadyOwnerNotifications(ctx, phase, budget);
    const inboxMessages = await inboxRuntime.drainBoundary(ctx, phase, budget);
    return agentNotifications + inboxMessages;
  });
  // Pi can schedule cache replay even for a run whose provider request is aborted.
  let abortedRoleChangeRun = false;
  let chiefPrompt: { sessionId: string; content?: string } | undefined;
  pi.on("cache_warming_decision", () => (abortedRoleChangeRun ? { action: "stop" } : undefined));
  pi.on("before_agent_start", async (event: any, ctx: ExtensionContext) => {
    chiefPrompt = undefined;
    if (options.agentEventOptions.isCurrentChief(ctx)) {
      chiefPrompt = { sessionId: ctx.sessionManager.getSessionId() };
      // An earlier Codemode hook may have captured the previous role's tools or skills.
      // Let the native hook contribute a fresh section if it runs after Herdsman.
      if (event.systemPromptOptions) {
        delete event.systemPromptOptions.forceSystemPrompt;
        if (event.systemPromptOptions.sections) delete event.systemPromptOptions.sections.codemode;
      }
    }
    // Pi input may already be past its input hooks, or a custom turn may have
    // been deferred by Pi. Abort before the provider observes intermediate tools.
    abortedRoleChangeRun =
      roleTransitions.mutationInProgress() || reconcilingTree || coordinatorStartupDeliveryBlocked;
    if (abortedRoleChangeRun) {
      ctx.abort();
      ctx.ui.notify(
        "Coordinator role is changing. Wait for it to settle before starting a turn.",
        "warning",
      );
      return;
    }
    if (!isQuarantinedSession(ctx)) {
      controller.refreshDelegateSchema();
      const prepared = chiefPrompt;
      const result = await agentEvents.beforeAgentStart(event, ctx);
      if (prepared) {
        prepared.content = result?.systemPrompt;
        return;
      }
      return result;
    }
    pi.setActiveTools([]);
    event.systemPrompt = `${event.systemPrompt}\n\nThis session belongs to a managed Agent restored without its authorized launch context. Execution is disabled. Return to its original Lead and use Herdsman's recovery controls to reconcile the assignment.`;
    return event;
  });
  pi.on("context_with_system", (event, ctx) => {
    const prepared = chiefPrompt;
    if (!prepared && !options.agentEventOptions.isCurrentChief(ctx)) return;
    const content =
      prepared &&
      prepared.sessionId === ctx.sessionManager.getSessionId() &&
      !abortedRoleChangeRun &&
      !leadRuntime.roleSuspended &&
      options.agentEventOptions.isCurrentChief(ctx)
        ? prepared.content
        : undefined;
    if (!content) {
      abortedRoleChangeRun = true;
      ctx.abort();
    }
    return {
      messages: projectChiefSystemPrompt(
        event.messages,
        content,
        pi.getActiveTools().includes("codemode"),
      ),
    };
  });
  pi.on("agent_start", (_event: unknown, ctx: ExtensionContext) =>
    isQuarantinedSession(ctx) ? undefined : agentEvents.agentStart(ctx),
  );
  pi.on("agent_before_settle", (event: any) => {
    if (isQuarantinedSession()) return;
    if (activeLeadRole(leadRuntime) === "lead" || herdRunRuntime!.hasActiveTurn())
      herdRunRuntime!.beforeSettle(event);
  });
  pi.on("agent_settled", async (event: { aborted: boolean }, ctx: ExtensionContext) => {
    chiefPrompt = undefined;
    if (isQuarantinedSession(ctx)) return;
    await roleTransitions.persistPendingManagerRecovery(ctx);
    const result = agentEvents.agentSettled(ctx, event.aborted);
    if (!ordinaryTerminal) projectRuntime.updateRemovalStatus(ctx);
    return result;
  });
  pi.on("tool_call", (event: any, ctx: ExtensionContext) => {
    if (isQuarantinedSession(ctx))
      return {
        block: true,
        reason: "Managed Agent session requires recovery by its original Lead.",
      };
    if (event.toolName === "load_skill") {
      // The inherited-tool policy can allow untracked ordinary tools; the
      // intrinsic loader must still belong to the current role projection.
      try {
        const role = verifiedActiveRootRole();
        const allowed =
          role === "lead"
            ? executionTools()
            : role === "manager" || role === "chief"
              ? supervisoryTools(ctx, role)
              : undefined;
        if (
          sessionKind?.sessionId !== ctx.sessionManager.getSessionId() ||
          !allowed?.includes(event.toolName)
        )
          return {
            block: true,
            reason: "Skill loading is unavailable in the active role.",
          };
      } catch {
        return {
          block: true,
          reason: "Skill loading authorization is unavailable.",
        };
      }
    }
    return agentEvents.toolCall(event, ctx);
  });
  const verifyCoordinatorPlacement = async (
    ctx: ExtensionContext,
    attempt: CoordinatorStartAttempt,
    startup?: { isCurrent(): boolean; signal: AbortSignal },
  ): Promise<import("./herdr-core.ts").CoreSessionProof | void> => {
    if (attempt.core) {
      if (
        !ordinaryTerminal?.verifyAssignedStartup ||
        (ordinaryTerminal.coordinatorRole ??
          (ordinaryTerminal.assignedLead ? "assigned-lead" : undefined)) !== attempt.role
      )
        throw new Error("Core Coordinator verification is unavailable");
      return await ordinaryTerminal.verifyAssignedStartup(ctx, attempt);
    }
    if (ordinaryTerminal?.coordinatorRole || ordinaryTerminal?.assignedLead)
      throw new Error("Core Coordinator cannot claim Herdr TUI placement");
    const socket = process.env.HERDR_SOCKET_PATH;
    const requireLocalProof = () => {
      const file = ctx.sessionManager.getSessionFile();
      const header = file ? readPiSessionHeaderIdentity(file) : undefined;
      if (
        !socket ||
        process.env.HERDR_SOCKET_PATH !== socket ||
        !file ||
        !isAbsolute(file) ||
        header?.id !== attempt.sessionId ||
        !header.cwd ||
        !sameDirectory(header.cwd, attempt.checkoutPath) ||
        !sameObservedSessionPath(file, attempt.sessionFile) ||
        ctx.sessionManager.getSessionId() !== attempt.sessionId ||
        !sameDirectory(ctx.cwd, attempt.checkoutPath) ||
        roleHost.paneId() !== attempt.paneId ||
        roleHost.identity.tabId !== attempt.tabId ||
        roleHost.workspaceId() !== attempt.workspaceId
      )
        throw new Error(
          "Coordinator launch does not match the exact Pi session and Herdr placement",
        );
    };
    requireLocalProof();
    const descriptor = {
      piSessionId: attempt.sessionId,
      piSessionFile: attempt.sessionFile,
      paneId: attempt.paneId,
      tabId: attempt.tabId,
      workspaceId: attempt.workspaceId,
    };
    if (startup) {
      const result = await awaitCoordinatorRegistration(
        pi,
        ctx,
        descriptor,
        startup.signal,
        startup.isCurrent,
      );
      if (result !== "verified")
        throw new CoordinatorStartupError(
          result === "timeout"
            ? "Herdr did not confirm this Pi session’s registration before the startup deadline. No Coordinator role was activated."
            : result === "conflict"
              ? "Herdr reported conflicting Coordinator placement. No Coordinator role was activated."
              : "Herdr registration proof is unavailable. No Coordinator role was activated.",
        );
      startup.signal.throwIfAborted();
      if (!startup.isCurrent()) throw new Error("Coordinator startup was superseded");
      requireLocalProof();
    } else if (!(await remoteChiefAgent(ctx, descriptor))) {
      throw new Error("Coordinator launch does not match the exact Pi session and Herdr placement");
    }
    const pane = (
      await roleHost.runHerdr(pi, ctx, ["pane", "get", attempt.paneId], {
        signal: startup?.signal ?? ctx.signal,
      })
    )?.pane;
    if (startup) {
      startup.signal.throwIfAborted();
      if (!startup.isCurrent()) throw new Error("Coordinator startup was superseded");
    }
    if (
      pane?.pane_id !== attempt.paneId ||
      pane.workspace_id !== attempt.workspaceId ||
      pane.tab_id !== attempt.tabId ||
      pane.terminal_id !== attempt.terminalId ||
      typeof pane.cwd !== "string" ||
      !sameDirectory(pane.cwd, attempt.checkoutPath)
    )
      throw new Error("Coordinator launch does not match the exact Herdr terminal");
  };
  const reconcileNativeStartup = async (
    ctx: ExtensionContext,
    record: CoordinatorStartupRecord,
    isCurrent: () => boolean,
  ) => {
    const revalidate = () => {
      const file = ctx.sessionManager.getSessionFile();
      const header = file && isAbsolute(file) ? readPiSessionHeaderIdentity(file) : undefined;
      if (
        !isCurrent() ||
        !file ||
        header?.id !== record.sessionId ||
        !header.cwd ||
        !sameDirectory(header.cwd, ctx.cwd) ||
        (record.version === 2 && !sameObservedSessionPath(file, record.sessionFile))
      )
        throw new Error("Cannot verify the exact native Coordinator session for reconciliation.");
      return file;
    };
    revalidate();
    const nativeIdentity = roleHost.managerIdentity?.();
    const runtime = nativeIdentity
      ? {
          backend: "core" as const,
          endpoint: nativeIdentity.binding.server.endpoint,
          serverId: nativeIdentity.binding.server.id,
        }
      : undefined;
    let admission: ReturnType<typeof acquireCoordinatorAdmission>;
    try {
      admission = acquireCoordinatorAdmission(undefined, runtime);
    } catch (error) {
      if (
        !(error instanceof ProcessLockOccupiedError) ||
        record.version !== 2 ||
        record.phase !== "pending"
      )
        throw error;
      let verified: boolean;
      try {
        await verifyCoordinatorPlacement(ctx, record);
        revalidate();
        verified =
          isDeepStrictEqual(
            readCoordinatorStartupRecord(roleHost.supervisionRuntime(runtime), record.sessionId),
            record,
          ) && coordinatorAdmissionClaimIsCurrent(record.admission, undefined, runtime);
      } catch {
        // Missing or changed evidence cannot explain the admission conflict.
        throw error;
      }
      if (!verified) throw error;
      throw new CoordinatorStartupError(
        "Coordinator launch authorization was not recognized for the pending supervised attempt. " +
          "Execution was not admitted; inspect the exact session before retrying.",
      );
    }
    try {
      const result = await reconcileCoordinatorStartup(pi, ctx, record, {
        mode: "settle",
        admission: admission.claim,
        signal: ctx.signal,
        revalidate: () => {
          revalidate();
        },
        nativeExecution: () => {
          const piSessionFile = revalidate();
          const paneId = roleHost.paneId();
          const tabId = roleHost.identity.tabId;
          const workspaceId = roleHost.workspaceId();
          if (!paneId || !tabId || !workspaceId)
            throw new Error("Cannot verify the current native Coordinator placement.");
          return { piSessionId: record.sessionId, piSessionFile, paneId, tabId, workspaceId };
        },
        verifyReady: async (attempt) => {
          // A different Pi process in the same pane cannot borrow our launch proof.
          const ownsStartup = () => {
            const published = roleHost.readLeadCoordinationState(
              roleHost.supervisionRuntime(),
              attempt.sessionId,
            );
            return (
              isCurrent() &&
              ownStartup?.signal === controller.sessionSignal() &&
              ownStartup?.signal.aborted === false &&
              ownStartup.attestation.launchId === attempt.launchId &&
              ownStartup.attestation.generation === leadRuntime.instanceId &&
              !leadRuntime.roleSuspended &&
              activeLeadRole(leadRuntime) === "lead" &&
              published?.instanceId === leadRuntime.instanceId &&
              matchesStartupAttestation(published, attempt, roleHost.build)
            );
          };
          if (!ownsStartup()) return false;
          await verifyCoordinatorPlacement(ctx, attempt);
          if (attempt.role === "assigned-lead" && !(await currentProjectAssignment(ctx)))
            return false;
          return ownsStartup();
        },
      });
      if (result.status === "unresolved")
        throw new Error(
          "Native Coordinator restoration is blocked by retained startup evidence: " +
            result.reason +
            " Verify the recorded launch generation before retrying.",
        );
    } finally {
      // Ordinary role restoration acquires its own admission.
      admission.release();
    }
  };
  let pendingCoordinatorStartup: (() => Promise<void>) | undefined;
  let startupGeneration = 0;
  pi.on("session_start", async (event, ctx) => {
    clearSupervisorSelection();
    inheritedProjection = undefined;
    pendingCoordinatorStartup = undefined;
    const generation = ++startupGeneration;
    void designer.reset(ctx).catch(() => ctx.ui.notify("Could not close Designer", "error"));
    const sessionId = ctx.sessionManager.getSessionId();
    const isCurrent = () =>
      generation === startupGeneration &&
      !ctx.signal?.aborted &&
      ctx.sessionManager.getSessionId() === sessionId;
    const rawLaunch = event?.reason === "startup" ? pi.getFlag(COORDINATOR_LAUNCH_FLAG) : undefined;
    const reservedCoordinator = !!(
      ordinaryTerminal?.coordinatorRole || ordinaryTerminal?.assignedLead
    );
    if (
      ordinaryTerminal &&
      (event?.reason !== "startup" || (rawLaunch !== undefined) !== reservedCoordinator)
    ) {
      coordinatorStartupDeliveryBlocked = true;
      controller.abortSession();
      revokeTerminalAdmission();
      pi.setActiveTools([]);
      ctx.ui.notify(
        reservedCoordinator
          ? "Core Coordinator requires an explicit Coordinator launch."
          : rawLaunch !== undefined
            ? "This terminal does not support supervised Coordinator startup"
            : "This terminal supports fresh ordinary Lead startup only",
        "error",
      );
      return;
    }
    const verifyExplicit = rawLaunch !== undefined;
    let retained: CoordinatorStartupRecord | undefined;
    let unreadable = false;
    if (
      !verifyExplicit &&
      options.hasPane() &&
      (event?.reason === "startup" || event?.reason === "reload")
    ) {
      try {
        retained = readCoordinatorStartupRecord(roleHost.supervisionRuntime(), sessionId);
      } catch {
        unreadable = true;
      }
    }
    const reconcileNative = retained !== undefined || unreadable;
    coordinatorStartupDeliveryBlocked =
      verifyExplicit || reconcileNative || !!ordinaryTerminal?.ordinaryRestore;
    let nativeExecution: import("./herdr-core.ts").CoreSessionProof | void;
    const explicit: ExplicitCoordinatorStartup | undefined = verifyExplicit
      ? {
          localBuild: roleHost.build,
          isCurrent,
          stage: "identity",
          verify: async (signal) => {
            const envelope = decodeCoordinatorLaunchEnvelope(rawLaunch);
            const attempt = readCoordinatorStartAttempt(roleHost.supervisionRuntime(), sessionId);
            if (attempt?.phase !== "pending" || attempt.launchId !== envelope.launchId)
              throw new CoordinatorStartupError(
                "Coordinator startup authorization does not match this launch",
              );
            nativeExecution = await verifyCoordinatorPlacement(
              ctx,
              attempt,
              attempt.core
                ? undefined
                : {
                    isCurrent,
                    signal: ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal,
                  },
            );
            return { attempt, envelope };
          },
          claim: (attempt) =>
            claimCoordinatorStartAttempt(
              roleHost.supervisionRuntime(),
              attempt,
              nativeExecution ?? undefined,
            ),
        }
      : undefined;
    const completeStartup = async () => {
      try {
        if (ordinaryTerminal && reservedCoordinator) {
          const release = await ordinaryTerminal.admit(
            ctx,
            ctx.signal ?? new AbortController().signal,
          );
          if (!isCurrent()) {
            release();
            return;
          }
          releaseTerminalAdmission = release;
        }
        if (unreadable)
          throw new Error(
            "Native Coordinator restoration cannot read the exact session's retained startup evidence. Inspect it before retrying.",
          );
        if (retained) {
          await reconcileNativeStartup(ctx, retained, isCurrent);
          if (!isCurrent()) return;
        }
        await sessionStart.sessionStart(
          ctx,
          event?.reason,
          explicit,
          reconcileNative
            ? () => {
                if (isCurrent()) coordinatorStartupDeliveryBlocked = false;
              }
            : undefined,
        );
      } catch (error) {
        if (ordinaryTerminal && !reservedCoordinator) {
          controller.abortSession();
          revokeTerminalAdmission();
          statusRuntime.clear();
          roleTransitions.suspendMalformedRole(ctx);
          options.sessionStartOptions.appendRoleError(ctx, error);
          ctx.ui.notify("Herdsman startup blocked: " + String(error), "error");
          return;
        }
        if (!explicit && !reconcileNative) throw error;
        if (!isCurrent() || explicit?.signal?.aborted) return;
        if (explicit?.attempt) {
          try {
            await verifyCoordinatorPlacement(ctx, explicit.attempt);
            if (!isCurrent() || explicit.signal?.aborted) return;
            reportCoordinatorStartupFailure(roleHost.supervisionRuntime(), explicit.attempt, {
              stage: explicit.stage,
              message:
                error instanceof CoordinatorStartupError
                  ? error.message
                  : "Coordinator initialization failed. Inspect the exact Pi session for details.",
            });
          } catch (publicationError) {
            options.sessionStartOptions.appendRoleError(ctx, publicationError);
          }
        }
        if (!isCurrent() || explicit?.signal?.aborted) return;
        options.sessionStartOptions.appendRoleError(ctx, error);
        if (reconcileNative || ordinaryTerminal?.assignedLead) controller.abortSession();
        coordinationRuntime.markLeadCoordinationUnhealthy(ctx);
        inboxRuntime.advanceGeneration();
        inboxRuntime.clearTimer();
        roleTransitions.suspendMalformedRole(ctx);
        if (ordinaryTerminal?.assignedLead) {
          revokeTerminalAdmission();
          pi.setActiveTools([]);
        }
        notifyStartupBlocked(ctx, error);
        return;
      }
      if (explicit && (!isCurrent() || explicit.signal?.aborted)) return;
      if (ordinaryTerminal) {
        if (!isCurrent()) {
          revokeTerminalAdmission();
          return;
        }
        if (ordinaryTerminal.assignedLead) return;
        ctx.ui.notify(
          coreTerminal?.owner()
            ? "Core ordinary Lead binding verified."
            : "Ordinary Core Pi binding verified (admission only; delegation unavailable).",
          "info",
        );
        return;
      }
      try {
        syncRootSessionName(ctx);
        projectRuntime.updateRemovalStatus(ctx);
      } catch (error) {
        if (!explicit) throw error;
        options.sessionStartOptions.appendRoleError(ctx, error);
      }
    };
    if (explicit || reconcileNative || (event?.reason === "startup" && options.hasPane())) {
      let verifyAfterSessionStart = !!explicit || reconcileNative;
      if (!verifyAfterSessionStart) {
        try {
          verifyAfterSessionStart =
            roleHost.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId)?.role ===
            "manager";
        } catch {
          // The normal startup path diagnoses invalid persisted roles.
        }
      }
      if (verifyAfterSessionStart) {
        // Pi awaits session_start handlers sequentially. Herdr may report the
        // Pi session only after our handler returns.
        pendingCoordinatorStartup = async () => {
          if (isCurrent()) await completeStartup();
        };
        return;
      }
    }
    await completeStartup();
  });
  pi.on("resources_discover", async () => {
    const startup = pendingCoordinatorStartup;
    pendingCoordinatorStartup = undefined;
    if (startup) await startup();
  });
  pi.on("session_info_changed", (event: any, ctx: ExtensionContext) => {
    if (!roleTransitions.chiefModeInactive()) return;
    if (!options.hasPane()) return;
    options.queueLeadPresentation(ctx, event?.name ?? options.sessionName());
  });
  pi.on("turn_end", async (event: any, ctx: ExtensionContext) => {
    if (isQuarantinedSession(ctx)) return;
    await roleTransitions.persistPendingManagerRecovery(ctx);
    controller.refreshDelegateSchema();
    if (activeLeadRole(leadRuntime) === "lead" || herdRunRuntime!.hasActiveTurn())
      herdRunRuntime!.turnEnd(event);
    if (activeLeadRole(leadRuntime) === "manager" && !leadRuntime.roleSuspended)
      agentEvents.turnEnd();
    options.queueLeadPresentation(ctx);
  });
  pi.on("session_compact", (_event: unknown, ctx: ExtensionContext) =>
    options.queueLeadPresentation(ctx),
  );
  const beforeNavigation = () =>
    ordinaryTerminal || reconcilingTree ? { cancel: true } : roleTransitions.beforeNavigation();
  pi.on("session_before_tree", beforeNavigation);
  pi.on("session_before_switch", beforeNavigation);
  pi.on("session_before_fork", beforeNavigation);
  pi.on("session_before_compact", () =>
    roleTransitions.mutationInProgress() || reconcilingTree ? { cancel: true } : undefined,
  );
  pi.on("input", (_event, ctx) => {
    if (!transitionBlocksDelivery() && !coordinatorStartupDeliveryBlocked) return;
    ctx.ui.notify(
      "Coordinator role is changing. Resubmit your message after it settles.",
      "warning",
    );
    return { action: "handled" };
  });
  pi.on("session_tree", async (_event: unknown, ctx: ExtensionContext) => {
    clearSupervisorSelection();
    roleTransitions.invalidateNavigation();
    if (isQuarantinedSession(ctx)) {
      pi.setActiveTools([]);
      return;
    }
    const signal = controller.sessionSignal();
    reconcilingTree = true;
    try {
      inheritedProjection = undefined;
      projectRuntime.updateRemovalStatus(ctx);
      await sessionTree.sessionTree(ctx);
      syncRootSessionName(ctx);
    } finally {
      reconcilingTree = false;
    }
    // Recheck branch-local receipts once execution is allowed on the new branch.
    if (controller.sessionActive() && !signal?.aborted && controller.sessionSignal() === signal)
      controller.sessionTreeChanged(ctx, signal);
  });
  pi.on("session_shutdown", async (_event: unknown, ctx: ExtensionContext) => {
    clearSupervisorSelection();
    roleTransitions.invalidateNavigation();
    abortedRoleChangeRun = false;
    chiefPrompt = undefined;
    startupGeneration++;
    const closingDesigner = designer.reset();
    pendingCoordinatorStartup = undefined;
    inheritedProjection = undefined;
    try {
      return await shutdown.shutdown(ctx);
    } finally {
      revokeTerminalAdmission();
      await closingDesigner;
    }
  });
  getLocalActivity = observeLocalHeaderActivity(pi, () => {
    statusRuntime.invalidateWidget();
    invalidateSupervisionWidget();
  });
  return {
    roleTransitions,
    publishLeadRole,
    queueLeadMetadata,
    enterLead,
    enterChief,
    enterSuspended,
    controller,
    commandRuntime,
    showDesigner: designer.show,
    statusRuntime,
    supervisionUiRuntime,
    coordinationRuntime,
    inboxRuntime,
    projectRuntime,
    herdRunRuntime,
    liveAgent,
    remoteChiefAgent,
    liveLead,
    sessionKindForPrompt: (ctx: ExtensionContext) =>
      sessionKind?.sessionId === ctx.sessionManager.getSessionId() ? sessionKind.kind : undefined,
    executionPrompt: () =>
      leadExecution && !leadExecution.managed && leadExecution.valid
        ? leadExecution.definition.body
        : undefined,
    leadExecutionDefinition: () => (leadExecution?.valid ? leadExecution.definition : undefined),
    leadExecutionPresentation: () =>
      sessionKind?.kind === "managed"
        ? {
            managed: true,
            mode: leadExecution?.mode ?? "orchestrate",
            lifecycle: managedLifecycle,
          }
        : {
            managed: false,
            mode: leadExecution?.mode ?? "flexible",
            nativeOnly: verifiedNativeOnlyFlexibleExecution(),
            boundProfile:
              leadRuntime.leadContext &&
              boundLeadName(ordinaryDefinitionBinding(leadRuntime.leadContext)),
          },
    supervisoryProfileBody: (ctx: ExtensionContext, role: "manager" | "chief") =>
      currentSupervisoryProfile(ctx, role)?.valid
        ? currentSupervisoryProfile(ctx, role)!.definition.body
        : "",
    currentChiefAllowedTools: (ctx: ExtensionContext) => supervisoryTools(ctx, "chief"),
    currentManagerAllowedTools: (ctx: ExtensionContext) => supervisoryTools(ctx, "manager"),
    reconcileRoleTools: () => roleTransitions.reconcileRoleTools(),
    managerTools: [...options.roleTransitionHost.managerTools],
  };
}

export function createLeadIdentityRuntime(host: LeadIdentityHost) {
  const liveAgent = async (ctx: ExtensionContext, sessionId: string, sessionPath?: string) => {
    const expected = host.expectedSession(sessionId, sessionPath);
    return (await host.listAgents(ctx)).agents.filter(
      (agent: HerdrRecord) =>
        host.isPiAgent(agent) &&
        host.matchesExpectedSession(agent.agent_session, expected) &&
        typeof agent.pane_id === "string" &&
        typeof agent.tab_id === "string" &&
        typeof agent.workspace_id === "string",
    );
  };
  const remoteChiefAgent = async (
    ctx: ExtensionContext,
    descriptor: Pick<
      ChiefDescriptor,
      "piSessionId" | "piSessionFile" | "paneId" | "tabId" | "workspaceId"
    >,
    knownAgents?: HerdrRecord[],
  ): Promise<HerdrRecord | undefined> =>
    !descriptor.paneId || !descriptor.workspaceId
      ? undefined
      : verifiedHerdrAgent(
          { ...descriptor, paneId: descriptor.paneId, workspaceId: descriptor.workspaceId },
          {
            listAgents: async () => knownAgents ?? (await host.listAgents(ctx)).agents,
            getAgent: async (paneId) => (await host.getAgent(ctx, paneId))?.agent,
            expectedSession: host.expectedSession,
            isPiAgent: host.isPiAgent,
            matchesExpectedSession: host.matchesExpectedSession,
          },
        );
  const liveLead = async (
    ctx: ExtensionContext,
    sessionId: string,
    sessionPath?: string,
    mode?: "presence" | "message" | "assignment" | "activation",
  ) => {
    const requirePresence = mode === "presence" || mode === "message";
    const presence = localCoordinatorPresence(sessionId);
    if (requirePresence && presence?.role === "manager") return [];
    if (presence) {
      if (
        requirePresence &&
        (mode === "message"
          ? messagingProtocolIssue(host.build, presence)
          : !presence.build || !sameRuntimeBuild(host.build, presence.build))
      )
        return [];
      const inventory = (await host.listAgents(ctx)).agents;
      const expected = { id: sessionId, path: presence.expectedSessionPath };
      const duplicate =
        inventory.filter(
          (agent) => host.isPiAgent(agent) && matchesExpectedSession(agent.agent_session, expected),
        ).length > 1;
      const conflict = listPeerLeadRecords(peerRuntime()).some(
        (other) =>
          other.piSessionId !== sessionId &&
          coordinatorPlacementKey(other) === coordinatorPlacementKey(presence),
      );
      if (duplicate || conflict) {
        if (requirePresence || mode === "assignment") return [];
        throw new Error("Lead identity became ambiguous during project activation");
      }
      const match = await remoteChiefAgent(ctx, presenceObservation(presence), inventory);
      const current = localCoordinatorPresence(sessionId);
      if (!match || !current || !samePeerLeadAuthority(current, presence)) {
        if (
          !mode &&
          inventory.some(
            (agent) =>
              host.isPiAgent(agent) &&
              ((agent.workspace_id === presence.workspaceId && agent.pane_id === presence.paneId) ||
                matchesExpectedSession(agent.agent_session, expected)),
          )
        )
          throw new Error("Lead identity became ambiguous during project activation");
        return [];
      }
      const snapshot = await host.leadController.managedAgentSnapshots(
        ctx,
        ctx.signal,
        false,
        true,
      );
      return snapshot.agents.some(({ state }) => state.piSessionId === sessionId) ? [] : [match];
    }
    if (requirePresence || !host.hasLeadCoordination(sessionId)) return [];
    // Lifecycle callers retain their independent persisted or startup identity.
    const matches = await liveAgent(ctx, sessionId, sessionPath);
    const snapshot = await host.leadController.managedAgentSnapshots(ctx, ctx.signal, false, true);
    return snapshot.agents.some(({ state }) => state.piSessionId === sessionId) ? [] : matches;
  };
  return { liveAgent, remoteChiefAgent, liveLead };
}

function presenceObservation(presence: CoordinatorPresence) {
  return { ...presence, piSessionFile: presence.expectedSessionPath };
}

function localCoordinatorPresence(sessionId: string): CoordinatorPresence | undefined {
  const socket = process.env.HERDR_SOCKET_PATH;
  if (!socket) return undefined;
  try {
    const presence = readPeerLeadRecord(peerRuntime(), sessionId);
    return presence?.socket === socket && coordinatorPresenceState(presence) ? presence : undefined;
  } catch {
    return undefined;
  }
}

function localLeadPresence(sessionId: string): CoordinatorPresence | undefined {
  const presence = localCoordinatorPresence(sessionId);
  return presence?.role === "manager" ? undefined : presence;
}

function verifiedOrdinaryLead(
  candidate: {
    sessionId: string;
    workspaceId: string;
    paneId: string;
    tabId: string;
  },
  assignments: Map<string, GlobalProjectAssignment[]>,
): boolean {
  const socket = process.env.HERDR_SOCKET_PATH;
  if (!socket) return false;
  try {
    const peer = localLeadPresence(candidate.sessionId);
    return (
      !!peer &&
      peer.socket === socket &&
      peer.workspaceId === candidate.workspaceId &&
      peer.paneId === candidate.paneId &&
      peer.tabId === candidate.tabId &&
      isRemoteOrdinaryLead(peer, assignments)
    );
  } catch {
    return false;
  }
}

export function createLeadSupervisionRuntime(host: LeadSupervisionHost) {
  const readLocalLeadPresence = host.readLocalLeadPresence ?? localLeadPresence;
  type DirectReport =
    | (SupervisedManager & { role: "manager" })
    | (SupervisedLead & { role: "lead" });
  const loadSupervisionSnapshot = async (
    ctx: ExtensionContext,
    suppliedInventory?: HerdrSessionSnapshot,
    suppliedAgents?: ManagedAgentSnapshotCollection,
    includeAll = false,
    classifyBuilds = false,
    knownTopology?: HerdrRecord,
    exactSession?: string,
    observedSessions?: Set<string>,
    shutdown?: ShutdownIssue[],
    shutdownWorkspaces?: readonly string[],
  ): Promise<SupervisionPresentationSnapshot> => {
    if (host.activeRole() === "chief" && !includeAll) {
      const incompatible: import("./supervision.ts").IncompatibleStaff[] = [];
      const reports = await directReports(ctx, suppliedInventory, suppliedAgents, incompatible, {
        observeLocalChief: true,
      });
      const managers = reports.filter((report) => report.role === "manager");
      return {
        managers,
        leads: reports.filter((report) => report.role === "lead"),
        ...(incompatible.length ? { incompatible } : {}),
      };
    }
    if (host.activeRole() === "manager" && !includeAll) {
      const manager = await host.currentManager(ctx);
      if (!manager) throw new Error("Manager lease is no longer active");
      requireHerdrManagerPlacement(manager);
      const topology = await host.runHerdr(
        host.pi,
        ctx,
        ["worktree", "list", "--workspace", requireHerdrManagerPlacement(manager).workspaceId],
        { signal: ctx.signal },
      );
      const group = worktreeGroupScopeFromTopology(
        requireHerdrManagerPlacement(manager).workspaceId,
        topology,
      );
      if (group.repoKey !== manager.repoKey)
        throw new Error("Manager workspace is not the assigned project");
      const incompatible: import("./supervision.ts").IncompatibleStaff[] = [];
      const unverified: UnverifiedLead[] = [];
      const inventory =
        suppliedInventory ?? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal));
      const leads = await directReports(ctx, inventory, suppliedAgents, incompatible, {
        unverified,
        group,
        topology,
      });
      if (
        topology?.source?.repo_key !== group.repoKey ||
        topology?.source?.source_workspace_id !== group.primaryWorkspaceId ||
        !Array.isArray(topology?.worktrees)
      )
        throw new Error("Herdr worktree topology is not authoritative");
      if (typeof topology.source.source_checkout_path === "string")
        await host.reconcileProjectAssignments?.(
          ctx,
          group.repoKey,
          requireHerdrManagerPlacement(manager).workspaceId,
          topology.source.source_checkout_path,
          false,
          undefined,
          false,
          undefined,
          group,
        );
      const assignments = host.listProjectAssignments(host.supervisionRuntime(), group.repoKey);
      const placements = new Map<string, ReturnType<typeof resolveAssignmentCheckout>>();
      const incompleteSessions = new Map<string, "conflict" | "unknown">();
      for (const assignment of assignments) {
        const saved = readAssignmentSessionCheckout(assignment);
        if (saved.status === "conflict") incompleteSessions.set(assignment.id, "conflict");
        if (saved.status === "unavailable") incompleteSessions.set(assignment.id, "unknown");
        placements.set(
          assignment.id,
          resolveAssignmentCheckout(
            assignment,
            topology.worktrees,
            saved.status === "verified" ? saved.cwd : undefined,
          ),
        );
      }
      const conflictingAssignments = new Set<string>();
      for (let i = 0; i < assignments.length; i++) {
        const assignment = assignments[i]!;
        const placement = placements.get(assignment.id);
        if (placement?.status !== "matched") continue;
        for (let j = i + 1; j < assignments.length; j++) {
          const other = assignments[j]!;
          const otherPlacement = placements.get(other.id);
          if (
            otherPlacement?.status === "matched" &&
            sameDirectory(placement.path, otherPlacement.path)
          ) {
            conflictingAssignments.add(assignment.id);
            conflictingAssignments.add(other.id);
          }
        }
      }
      for (const id of conflictingAssignments)
        placements.set(id, {
          status: "conflict",
          reason: "multiple assignments claim the same checkout",
        });
      // Recorded paths still participate in duplicate detection before projection.
      for (const [id, status] of incompleteSessions) {
        if (placements.get(id)?.status === "conflict") continue;
        placements.set(id, {
          status,
          reason:
            status === "conflict"
              ? "session identity conflicts with assignment"
              : "session provenance unavailable",
        });
      }
      const openWorkspaces = topology.worktrees.flatMap((worktree: any) =>
        typeof worktree?.open_workspace_id === "string" && worktree.open_workspace_id
          ? [
              {
                workspaceId: worktree.open_workspace_id,
                ...(typeof worktree.branch === "string" && worktree.branch
                  ? { branch: worktree.branch }
                  : {}),
                path: String(worktree.path ?? ""),
                linked: worktree.is_linked_worktree === true,
              },
            ]
          : [],
      );
      return {
        project: group.repoName,
        managerWorkspaceId: requireHerdrManagerPlacement(manager).workspaceId,
        ...(typeof topology.source.source_checkout_path === "string"
          ? { managerCheckoutPath: topology.source.source_checkout_path }
          : {}),
        work: host.projectWorkSnapshot({
          assignments,
          worktrees: topology.worktrees,
          placements,
          leads: [
            ...leads.filter((report) => report.role === "lead"),
            ...incompatible
              .filter((report) => report.role === "lead")
              .map((report) => ({
                lead: report.session,
                workspaceId: report.workspaceId,
                runtimeState: report.runtimeState,
              })),
          ],
          unverified,
        }),
        openWorkspaces,
        leads: leads.flatMap((lead: any) => {
          const assignment = assignments.find((item) => item.id === lead.lead);
          if (lead.relationship === "assigned" && !assignment) return [];
          return [
            assignment
              ? {
                  ...lead,
                  relationship: "assigned" as const,
                  branch: assignment.branch,
                }
              : { ...lead, relationship: "supervised" as const },
          ];
        }),
        ...(incompatible.length ? { incompatible } : {}),
      };
    }
    const inventory =
      suppliedInventory ?? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal));
    const live = inventory.agents;
    const agentSnapshot =
      suppliedAgents ??
      (await host.managedAgentSnapshots(host.pi, ctx, ctx.signal, false, true, inventory));
    const agentEvidence = agentSnapshot.agents.map(({ state, listed }) => ({
      piSessionId: state.piSessionId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      paneId: state.paneId,
      runtimeState: listed.state,
      agentLabel: state.agentLabel,
    }));
    const managedAgentSessionIds = new Set(agentEvidence.map((agent) => agent.piSessionId));
    const socket = process.env.HERDR_SOCKET_PATH;
    const presence = socket
      ? listPeerLeadRecords(peerRuntime()).filter((item) => item.socket === socket)
      : [];
    const observedIds = new Map<HerdrRecord, string | undefined>();
    const observations = new Map<string, HerdrRecord[]>();
    const unresolved: HerdrRecord[] = [];
    for (const agent of live) {
      if (!host.isPiAgent(agent)) continue;
      const id = host.herdrSessionId(agent);
      observedIds.set(agent, id);
      if (id) {
        const sameSession = observations.get(id) ?? [];
        sameSession.push(agent);
        observations.set(id, sameSession);
      } else unresolved.push(agent);
    }
    const verified = new Map<HerdrRecord, CoordinatorPresence>();
    for (const item of uniqueCoordinatorPlacements(presence)) {
      if ((item.role ?? "lead") !== "lead") continue;
      try {
        const expected = { id: item.piSessionId, path: item.expectedSessionPath };
        const matches = [
          ...(observations.get(item.piSessionId) ?? []),
          ...unresolved.filter((agent) => matchesExpectedSession(agent.agent_session, expected)),
        ];
        if (
          matches.length === 1 &&
          matchesCoordinatorObservation(matches[0], presenceObservation(item))
        )
          verified.set(matches[0]!, item);
      } catch {
        // Conflicting or unreadable native evidence does not establish live identity.
      }
    }
    const coordinationStates: LeadCoordinationState[] = [];
    const agents = [...observedIds].flatMap(([agent, savedId]) => {
      const identity = verified.get(agent);
      const sessionId = identity?.piSessionId ?? savedId;
      if (!sessionId) return [];
      if (!exactSession || sessionId === exactSession) {
        observedSessions?.add(sessionId);
        try {
          const state = identity
            ? coordinatorPresenceState(identity)
            : host.readLeadCoordinationState(host.supervisionRuntime(), sessionId);
          if (
            state &&
            (identity ||
              (classifyBuilds &&
                isRuntimeBuild(state.build) &&
                !sameRuntimeBuild(host.build, state.build)))
          )
            coordinationStates.push(state);
        } catch (error) {
          if (!shutdown) host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
          // A malformed state cannot authorize this Lead or hide healthy reports.
        }
      }
      let candidateSessionFile: string | undefined;
      if (!exactSession || sessionId === exactSession) {
        if (!identity?.expectedSessionPath) {
          candidateSessionFile = host.supervisedSessionFile(agent, sessionId);
        } else {
          try {
            const path = realpathSync(identity.expectedSessionPath);
            if (readPiSessionHeaderId(path) === sessionId) candidateSessionFile = path;
          } catch {
            // Prospective or invalid paths are not transcript evidence.
          }
        }
      }
      const piSessionFile =
        candidateSessionFile &&
        host.persistedTranscriptReady({
          piSessionId: sessionId,
          piSessionFile: candidateSessionFile,
        })
          ? candidateSessionFile
          : undefined;
      return [
        {
          sessionId,
          sessionKind: "id" as const,
          workspaceId: agent.workspace_id,
          paneId: agent.pane_id,
          tabId: agent.tab_id,
          workspaceCwd: agent.cwd,
          herdrName: agent.name,
          ...(piSessionFile ? { piSessionFile } : {}),
          ...(identity?.expectedSessionPath
            ? { expectedSessionPath: identity.expectedSessionPath }
            : {}),
          ...(identity ? { presenceClaimId: identity.claim.id } : {}),
          tokens: agent.tokens,
          runtimeState: host.normalizeHerdrLifecycleState(agent),
        },
      ];
    });
    const relevantAgents = exactSession
      ? agents.filter((agent) => agent.sessionId === exactSession)
      : agents;
    const workspaceCwds = new Map<string, string>();
    for (const agent of relevantAgents)
      if (!workspaceCwds.has(agent.workspaceId) && agent.workspaceCwd)
        workspaceCwds.set(agent.workspaceId, agent.workspaceCwd);
    const workspaceProvenance = await host.workspacePresentationProvenance(
      host.pi,
      ctx,
      [...new Set(relevantAgents.map((agent) => agent.workspaceId))],
      workspaceCwds,
      ctx.signal,
      inventory.workspaces,
      knownTopology,
    );
    const diagnostics = live.some(
      (agent: any) =>
        (agent?.agent === "pi" || agent?.agent_session?.agent === "pi") && !host.isPiAgent(agent),
    )
      ? ["Live Pi agents are present but their session identities are unresolvable"]
      : undefined;
    const snapshot = host.projectSupervision({
      agents,
      managedAgents: agentEvidence,
      coordinationStates,
      ...(classifyBuilds ? { localBuild: host.build, observeDifferentBuilds: !shutdown } : {}),
      workspaceProvenance,
      excludedSessionIds: new Set([
        ...host
          .listManagerDescriptors(host.supervisionRuntime())
          .map((manager) => manager.piSessionId),
        ...(host.currentChief() ? [host.currentChief()!.piSessionId] : []),
      ]),
      managedAgentSessionIds,
    });
    if (shutdown) {
      if (
        shutdownWorkspaces &&
        live.some(
          (agent) =>
            shutdownWorkspaces.includes(agent.workspace_id) &&
            (agent.agent === "pi" ||
              agent.agent_session?.agent === "pi" ||
              observedIds.has(agent)) &&
            !observedIds.get(agent) &&
            !verified.has(agent),
        )
      )
        shutdown.push({
          role: "staff",
          session: "unknown",
          reason: "Live Pi execution in the project group has unresolved session identity",
        });

      for (const agent of relevantAgents) {
        if (shutdownWorkspaces && !shutdownWorkspaces.includes(agent.workspaceId)) continue;
        if (
          snapshot.leads.some((lead) => lead.lead === agent.sessionId) ||
          snapshot.incompatible?.some((lead) => lead.session === agent.sessionId)
        )
          continue;
        const knownLead =
          presence.some(
            (item) => (item.role ?? "lead") === "lead" && item.piSessionId === agent.sessionId,
          ) ||
          host.readLeadCoordinationState(host.supervisionRuntime(), agent.sessionId)?.role ===
            "lead";
        if (knownLead)
          shutdown.push({
            role: "lead",
            session: agent.sessionId,
            reason: "Live Lead placement, build or presence is unverified",
          });
      }
      for (const item of presence) {
        if (
          (item.role ?? "lead") !== "lead" ||
          (shutdownWorkspaces && !shutdownWorkspaces.includes(item.workspaceId))
        )
          continue;
        if (
          live.some(
            (agent) =>
              agent.workspace_id === item.workspaceId &&
              agent.pane_id === item.paneId &&
              (agent.agent === "pi" || agent.agent_session?.agent === "pi"),
          ) &&
          !snapshot.leads.some((lead) => lead.lead === item.piSessionId) &&
          !snapshot.incompatible?.some((lead) => lead.session === item.piSessionId)
        )
          shutdown.push({
            role: "lead",
            session: item.piSessionId,
            reason: "Live Lead identity at the recorded placement is unresolved",
          });
      }
    }
    return { ...snapshot, ...(diagnostics ? { diagnostics } : {}) };
  };
  type ReportOptions = {
    observeLocalChief?: boolean;
    exactSession?: string;
    unverified?: UnverifiedLead[];
    group?: import("./herdr.ts").WorktreeGroupScope;
    topology?: HerdrRecord;
    shutdown?: ShutdownIssue[];
  };
  const managerReports = async (
    ctx: ExtensionContext,
    manager: ManagerDescriptor,
    suppliedInventory?: HerdrSessionSnapshot,
    suppliedAgents?: ManagedAgentSnapshotCollection,
    incompatible?: import("./supervision.ts").IncompatibleStaff[],
    options?: ReportOptions,
    suppliedLeads?: { snapshot: SupervisionSnapshot; observedSessions?: Set<string> },
  ) => {
    const placement = requireHerdrManagerPlacement(manager);
    const scope =
      options?.group ??
      (await host.worktreeGroupScope(host.pi, ctx, placement.workspaceId, ctx.signal));
    if (
      options?.shutdown &&
      (scope.repoKey !== manager.repoKey ||
        scope.primaryWorkspaceId !== requireHerdrManagerPlacement(manager).workspaceId)
    )
      throw new Error("Manager workspace is not the assigned project");
    const inventory =
      suppliedInventory ?? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal));
    // An observed assignment may be non-actionable without being absent.
    const observedSessions =
      suppliedLeads?.observedSessions ??
      (options?.unverified || options?.shutdown ? new Set<string>() : undefined);
    const snapshot =
      suppliedLeads?.snapshot ??
      (await loadSupervisionSnapshot(
        ctx,
        inventory,
        suppliedAgents,
        true,
        true,
        options?.topology,
        options?.exactSession,
        observedSessions,
        options?.shutdown,
        scope.workspaceIds,
      ));
    if ("managers" in snapshot) throw new Error("Manager Lead inventory is unavailable");
    for (const report of snapshot.incompatible ?? [])
      if (report.role === "lead" && scope.workspaceIds.includes(report.workspaceId))
        incompatible?.push(report);
    const assignments = host.listProjectAssignments(host.supervisionRuntime(), manager.repoKey);
    const sessions = new Set(assignments.map((assignment) => assignment.id));
    if (sessions.size !== assignments.length)
      throw new Error("Multiple project assignments match a Lead session");
    const repoManagers = host
      .listManagerDescriptors(host.supervisionRuntime())
      .filter((candidate) => candidate.repoKey === manager.repoKey);
    const ordinarySupervisionAvailable =
      repoManagers.length === 1 && host.sameManagerDescriptor(repoManagers[0], manager);
    const record = (session: string, status: UnverifiedLead["status"], issue: string) => {
      options?.shutdown?.push({ role: "lead", session, reason: issue });
      if (sessions.has(session) || options?.exactSession === session)
        options?.unverified?.push({ lead: session, status, issue });
    };
    const eligibleLead = (lead: SupervisedLead): boolean => {
      const current = readLocalLeadPresence(lead.lead);
      if (
        !current ||
        current.instanceId !== lead.instanceId ||
        current.workspaceId !== lead.workspaceId ||
        current.paneId !== lead.paneId ||
        current.tabId !== lead.tabId ||
        current.expectedSessionPath !== lead.expectedSessionPath ||
        current.claim?.id !== lead.presenceClaimId
      )
        return false;
      return current.sessionKind === (sessions.has(lead.lead) ? "managed" : "ordinary");
    };
    const recordUnverifiedPresence = (session: string) => {
      const issue = "Live Lead presence could not be verified";
      options?.shutdown?.push({ role: "lead", session, reason: issue });
      // A revoked assignment is not an unresolved assigned Lead for staff inspection.
      if (sessions.has(session))
        options?.unverified?.push({ lead: session, status: "unknown", issue });
    };
    for (const session of observedSessions ?? []) {
      if (
        sessions.has(session) &&
        !snapshot.leads.some((lead) => lead.lead === session) &&
        !snapshot.incompatible?.some(
          (report) =>
            report.role === "lead" &&
            report.session === session &&
            scope.workspaceIds.includes(report.workspaceId),
        )
      )
        recordUnverifiedPresence(session);
    }
    const candidates = snapshot.leads.filter((lead) => {
      if (options?.exactSession && lead.lead !== options.exactSession) return false;
      if (options?.shutdown && !scope.workspaceIds.includes(lead.workspaceId)) {
        if (sessions.has(lead.lead))
          record(lead.lead, "conflict", "Assigned Lead is outside the verified project group");
        return false;
      }
      if (eligibleLead(lead)) return true;
      recordUnverifiedPresence(lead.lead);
      return false;
    });
    const initial = await Promise.all(
      candidates.map(async (lead) => {
        const unverified = (status: UnverifiedLead["status"], issue: string) => {
          record(lead.lead, status, issue);
          return undefined;
        };
        let verificationStage: "identity" | "repository" = "identity";
        try {
          const descriptor = {
            piSessionId: lead.lead,
            piSessionFile: lead.expectedSessionPath ?? lead.piSessionFile,
            paneId: lead.paneId,
            tabId: lead.tabId,
            workspaceId: lead.workspaceId,
          };
          const agent = await host.remoteChiefAgent(ctx, descriptor, inventory.agents);
          if (typeof agent?.cwd !== "string" || !agent.cwd)
            return unverified("unknown", "Lead identity could not be verified");
          verificationStage = "repository";
          const repository = await localRepositoryScope(
            host.pi,
            { ...ctx, cwd: agent.cwd },
            lead.workspaceId,
            ctx.signal,
            options?.topology,
          );
          if (repository.repoKey !== manager.repoKey)
            return unverified("conflict", "Lead repository does not match the project");
          return { lead, cwd: agent.cwd };
        } catch (error) {
          if (ctx.signal?.aborted) throw ctx.signal.reason;
          if (error instanceof Error && error.name === "AbortError") throw error;
          return unverified(
            "unknown",
            verificationStage === "identity"
              ? "Lead identity verification unavailable"
              : "Lead repository verification unavailable",
          );
        }
      }),
    );
    const pending = initial.filter((item) => item !== undefined) as {
      lead: (typeof candidates)[number];
      cwd: string;
    }[];
    const finalAgents = pending.length
      ? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal)).agents
      : [];
    const leads = await Promise.all(
      pending.map(async ({ lead, cwd }) => {
        try {
          const current = await host.remoteChiefAgent(
            ctx,
            {
              piSessionId: lead.lead,
              piSessionFile: lead.expectedSessionPath ?? lead.piSessionFile,
              paneId: lead.paneId,
              tabId: lead.tabId,
              workspaceId: lead.workspaceId,
            },
            finalAgents,
          );
          if (current?.cwd === cwd && eligibleLead(lead)) return lead;
          record(lead.lead, "unknown", "Lead identity changed during verification");
          return undefined;
        } catch (error) {
          if (ctx.signal?.aborted) throw ctx.signal.reason;
          if (error instanceof Error && error.name === "AbortError") throw error;
          record(lead.lead, "unknown", "Lead final identity unavailable");
          return undefined;
        }
      }),
    );
    const globalAssignments =
      options?.shutdown && leads.some((lead) => lead && !sessions.has(lead.lead))
        ? globalProjectAssignmentSnapshot()
        : undefined;
    return leads
      .filter((lead): lead is NonNullable<typeof lead> => lead !== undefined)
      .filter((lead) => {
        if (sessions.has(lead.lead)) return true;
        if (globalAssignments?.has(lead.lead)) {
          record(
            lead.lead,
            "conflict",
            "Ordinary Lead conflicts with a durable project assignment",
          );
          return false;
        }
        if (ordinarySupervisionAvailable) return true;
        options?.shutdown?.push({
          role: "lead",
          session: lead.lead,
          reason: "Ordinary supervision is ambiguous",
        });
        return false;
      })
      .map((lead) => ({
        ...lead,
        role: "lead" as const,
        ...(sessions.has(lead.lead)
          ? {
              branch: assignments.find((assignment) => assignment.id === lead.lead)!.branch,
            }
          : {}),
        relationship: sessions.has(lead.lead) ? ("assigned" as const) : ("supervised" as const),
      }));
  };
  const directReports = async (
    ctx: ExtensionContext,
    suppliedInventory?: HerdrSessionSnapshot,
    suppliedAgents?: ManagedAgentSnapshotCollection,
    incompatible?: import("./supervision.ts").IncompatibleStaff[],
    options?: ReportOptions,
  ): Promise<DirectReport[]> => {
    if (host.activeRole() === "manager" && !host.state.roleSuspended) {
      const manager = await host.currentManager(ctx);
      if (
        !manager ||
        !host.state.managerLease ||
        !host.sameManagerDescriptor(manager, host.state.managerLease.descriptor)
      )
        throw new Error("Manager lease is no longer active");
      return managerReports(ctx, manager, suppliedInventory, suppliedAgents, incompatible, options);
    }
    if (host.activeRole() !== "chief")
      throw new Error("Staff is available only to an active supervisor");
    // Pi prepares the ambient Chief roster before it persists the first user message.
    const requirePersisted = !options?.observeLocalChief;
    const chiefAuthority = await host.currentChiefAuthority(ctx, false, requirePersisted);
    if (!chiefAuthority) throw new Error("Staff is available only to an active supervisor");
    if (chiefAuthority.nativeIdentity) {
      const runtime = host.supervisionRuntime();
      const reports: DirectReport[] = [];
      for (const descriptor of host.listManagerDescriptors(runtime)) {
        if (
          !descriptor.nativeIdentity ||
          (options?.exactSession && options.exactSession !== descriptor.piSessionId)
        )
          continue;
        if (!(await host.verifyCoreManager?.(ctx, descriptor).catch(() => false))) continue;
        const state = host.readLeadCoordinationState(runtime, descriptor.piSessionId);
        if (
          !state ||
          state.role !== "manager" ||
          !state.build ||
          !descriptor.build ||
          !sameRuntimeBuild(descriptor.build, state.build) ||
          descriptor.messagingProtocol !== state.messagingProtocol
        )
          continue;
        const differentBuild = !sameRuntimeBuild(host.build, state.build) ? state.build : undefined;
        if (options?.shutdown && differentBuild) {
          options.shutdown.push({
            role: "manager",
            session: descriptor.piSessionId,
            reason: "Manager build differs",
          });
          continue;
        }
        const messagingIssue =
          messagingProtocolIssue(host.build, descriptor) ??
          messagingProtocolIssue(host.build, state);
        const proof = descriptor.nativeIdentity.binding;
        reports.push({
          role: "manager",
          session: descriptor.piSessionId,
          instanceId: state.instanceId,
          expectedSessionPath: proof.session.path,
          nativeIdentity: descriptor.nativeIdentity,
          leaseId: descriptor.leaseId,
          displayName: basename(proof.process.cwd),
          project: basename(proof.process.cwd),
          runtimeState: "unknown",
          agentCounts: { active: 0, blocked: 0, total: 0 },
          leadCounts: { active: 0, blocked: 0, total: 0 },
          leads: [],
          differentBuild,
          messagingIssue,
          availableActions: messagingIssue ? [] : ["message"],
        });
      }
      if (
        (await host.currentChiefAuthority(ctx, false, requirePersisted))?.leaseId !==
        chiefAuthority.leaseId
      )
        throw new Error("Chief authority changed during staff observation");
      return reports;
    }
    const managers = [];
    const inventory =
      suppliedInventory ?? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal));
    const agents =
      suppliedAgents ??
      (await host.managedAgentSnapshots(host.pi, ctx, ctx.signal, false, true, inventory));
    const observedSessions = options?.shutdown ? new Set<string>() : undefined;
    const allLeadSnapshot = await loadSupervisionSnapshot(
      ctx,
      inventory,
      agents,
      true,
      true,
      undefined,
      undefined,
      observedSessions,
      options?.shutdown,
    );
    if ("managers" in allLeadSnapshot) throw new Error("Chief Lead inventory is unavailable");
    for (const reason of allLeadSnapshot.diagnostics ?? [])
      options?.shutdown?.push({ role: "staff", session: "unknown", reason });
    const allLeads = allLeadSnapshot.leads;
    const incompatibleLeadParents = new Map<string, string>();
    const managedAgents = agents.agents;
    const managerLeadSessions = new Set<string>();
    const descriptors = host.listManagerDescriptors(host.supervisionRuntime(), !!options?.shutdown);
    const orphanAssignedLeads = new Set<string>();
    const socket = process.env.HERDR_SOCKET_PATH;
    const socketHash = socket && createHash("sha256").update(socket).digest("hex");
    const assignments = globalProjectAssignmentSnapshot();
    for (const lead of allLeads) {
      if (
        !verifiedOrdinaryLead(
          {
            sessionId: lead.lead,
            workspaceId: lead.workspaceId,
            paneId: lead.paneId,
            tabId: lead.tabId,
          },
          assignments,
        )
      ) {
        managerLeadSessions.add(lead.lead);
        const matches = assignments.get(lead.lead);
        const match = matches?.length === 1 ? matches[0] : undefined;
        // A verified assignment with no live Manager is outside Chief authority.
        if (
          options?.shutdown &&
          match &&
          match.socketHash === socketHash &&
          !descriptors.some((manager) => manager.repoKey === match.assignment.repoKey)
        ) {
          const presence = readLocalLeadPresence(lead.lead);
          if (
            presence?.sessionKind === "managed" &&
            presence.socket === socket &&
            presence.workspaceId === lead.workspaceId &&
            presence.paneId === lead.paneId &&
            presence.tabId === lead.tabId &&
            presence.instanceId === lead.instanceId &&
            presence.expectedSessionPath === lead.expectedSessionPath &&
            presence.claim.id === lead.presenceClaimId
          ) {
            try {
              const supervisor = await host.resolveEffectiveSupervisor(
                ctx,
                lead.lead,
                lead.workspaceId,
              );
              if (
                supervisor.kind === "assigned" &&
                supervisor.scope.repoKey === match.assignment.repoKey &&
                supervisor.assignment.id === lead.lead &&
                supervisor.assignment.branch === match.assignment.branch
              )
                orphanAssignedLeads.add(lead.lead);
            } catch {
              // Unverified assignment provenance still blocks shutdown.
            }
          }
        }
        continue;
      }
      try {
        const supervisor = await host.resolveEffectiveSupervisor(
          ctx,
          lead.lead,
          lead.workspaceId,
          undefined,
          options?.shutdown ? "strict" : "observe",
        );
        if (supervisor.kind !== "chief") managerLeadSessions.add(lead.lead);
      } catch {
        // Unknown authority cannot produce Chief direct authority.
        managerLeadSessions.add(lead.lead);
      }
    }
    for (const lead of allLeadSnapshot.incompatible ?? []) {
      if (lead.role !== "lead") continue;
      try {
        const supervisor = await host.resolveEffectiveSupervisor(
          ctx,
          lead.session,
          lead.workspaceId,
        );
        if (supervisor.kind === "manager") {
          managerLeadSessions.add(lead.session);
          incompatibleLeadParents.set(lead.session, supervisor.manager.piSessionId);
        } else if (supervisor.kind !== "chief") managerLeadSessions.add(lead.session);
      } catch {
        managerLeadSessions.add(lead.session);
      }
    }
    for (const descriptor of descriptors) {
      const unresolvedManager = (reason: string) =>
        options?.shutdown?.push({ role: "manager", session: descriptor.piSessionId, reason });
      const assignedSessions = new Set(
        host
          .listProjectAssignments(host.supervisionRuntime(), descriptor.repoKey)
          .map((assignment) => assignment.id),
      );
      for (const session of assignedSessions) managerLeadSessions.add(session);
      if ("nativeIdentity" in descriptor) {
        unresolvedManager("Manager placement cannot be verified by Herdr");
        continue;
      }
      if (
        descriptors.filter((candidate) => candidate.piSessionId === descriptor.piSessionId)
          .length !== 1
      ) {
        unresolvedManager("Manager session descriptor is ambiguous");
        continue;
      }
      const live = await host.remoteChiefAgent(ctx, descriptor);
      if (!live) {
        if (
          inventory.agents.some(
            (agent) =>
              agent.workspace_id === descriptor.workspaceId && agent.pane_id === descriptor.paneId,
          )
        )
          unresolvedManager("Manager placement is occupied but identity could not be verified");
        continue;
      }
      const state = host.readLeadCoordinationState(
        host.supervisionRuntime(),
        descriptor.piSessionId,
      );
      if (!state || state.role !== "manager") {
        unresolvedManager("Manager coordination state is unverified");
        continue;
      }
      let scope;
      try {
        scope = await host.worktreeGroupScope(host.pi, ctx, descriptor.workspaceId, ctx.signal);
      } catch {
        unresolvedManager("Manager project group could not be verified");
        continue;
      }
      if (
        scope.repoKey !== descriptor.repoKey ||
        scope.primaryWorkspaceId !== descriptor.workspaceId
      ) {
        unresolvedManager("Manager project group changed");
        continue;
      }
      let effectiveManager: ManagerDescriptor | undefined;
      try {
        effectiveManager = await host.currentManager(
          ctx,
          scope,
          options?.shutdown ? "strict" : "observe",
        );
      } catch (error) {
        const remoteBuild = descriptor.build;
        const stateBuild = state.build;
        if (
          error instanceof OperationError &&
          error.detail.category === "incompatible_build" &&
          state.piSessionId === descriptor.piSessionId &&
          state.role === "manager" &&
          scope.repoKey === descriptor.repoKey &&
          scope.primaryWorkspaceId === descriptor.workspaceId &&
          isRuntimeBuild(remoteBuild) &&
          isRuntimeBuild(stateBuild) &&
          sameRuntimeBuild(remoteBuild, stateBuild) &&
          !sameRuntimeBuild(remoteBuild, host.build)
        ) {
          incompatible?.push({
            role: "manager",
            session: descriptor.piSessionId,
            instanceId: state.instanceId,
            displayName: scope.repoName,
            workspaceId: descriptor.workspaceId,
            paneId: descriptor.paneId,
            tabId: descriptor.tabId,
            runtimeState: host.normalizeHerdrLifecycleState(live),
            build: remoteBuild,
            reason: "incompatible_build",
          });
          continue;
        }
        throw error;
      }
      if (!effectiveManager || !host.sameManagerDescriptor(effectiveManager, descriptor)) {
        unresolvedManager("Manager lease could not be verified");
        continue;
      }
      const differentBuild =
        state.build && !sameRuntimeBuild(host.build, state.build) ? state.build : undefined;
      const messagingIssue =
        messagingProtocolIssue(host.build, descriptor) ?? messagingProtocolIssue(host.build, state);
      const leads = options?.shutdown
        ? await managerReports(
            ctx,
            descriptor,
            inventory,
            agents,
            undefined,
            {
              group: scope,
              shutdown: options.shutdown,
            },
            { snapshot: allLeadSnapshot, observedSessions },
          )
        : allLeads.filter((lead) => scope.workspaceIds.includes(lead.workspaceId));
      const incompatibleLeads = (allLeadSnapshot.incompatible ?? []).filter(
        (lead) =>
          lead.role === "lead" &&
          incompatibleLeadParents.get(lead.session) === descriptor.piSessionId &&
          scope.workspaceIds.includes(lead.workspaceId),
      );
      for (const lead of leads) managerLeadSessions.add(lead.lead);
      const ownerSessions = new Set([descriptor.piSessionId]);
      const ownedAgents = [] as typeof managedAgents;
      for (let changed = true; changed;) {
        changed = false;
        for (const agent of managedAgents) {
          if (
            ownerSessions.has(agent.state.ownerSessionId) &&
            !ownerSessions.has(agent.state.piSessionId)
          ) {
            ownerSessions.add(agent.state.piSessionId);
            ownedAgents.push(agent);
            changed = true;
          }
        }
      }
      managers.push({
        session: descriptor.piSessionId,
        expectedSessionPath: descriptor.piSessionFile,
        instanceId: state.instanceId,
        displayName: scope.repoName,
        project: scope.repoName,
        workspaceId: descriptor.workspaceId,
        paneId: descriptor.paneId,
        tabId: descriptor.tabId,
        runtimeState: host.normalizeHerdrLifecycleState(live),
        ...(host.supervisedSessionFile(live, descriptor.piSessionId) &&
        host.persistedTranscriptReady({
          piSessionId: descriptor.piSessionId,
          piSessionFile: host.supervisedSessionFile(live, descriptor.piSessionId)!,
        })
          ? {
              piSessionFile: host.supervisedSessionFile(live, descriptor.piSessionId),
            }
          : {}),
        agentCounts: {
          active:
            ownedAgents.filter(({ listed }) => listed.state === "working").length +
            leads.reduce((n, lead) => n + lead.agentCounts.active, 0),
          blocked:
            ownedAgents.filter(({ listed }) => listed.state === "blocked").length +
            leads.reduce((n, lead) => n + lead.agentCounts.blocked, 0),
          total: ownedAgents.length + leads.reduce((n, lead) => n + lead.agentCounts.total, 0),
        },
        leadCounts: {
          active: leads.filter((lead) =>
            ["working", "starting", "settling"].includes(lead.runtimeState),
          ).length,
          blocked: leads.filter((lead) => lead.runtimeState === "blocked").length,
          total: leads.length,
        },
        incompatibleLeadCount: incompatibleLeads.length,
        leads: [
          ...leads.map((lead) => ({
            session: lead.lead,
            expectedSessionPath: lead.expectedSessionPath,
            presenceClaimId: lead.presenceClaimId,
            instanceId: lead.instanceId,
            paneId: lead.paneId,
            tabId: lead.tabId,
            workspaceId: lead.workspaceId,
            displayName: lead.displayName,
            workspaceLabel: lead.workspaceLabel,
            ...(lead.branch ? { branch: lead.branch } : {}),
            runtimeState: lead.runtimeState,
            agentCounts: lead.agentCounts,
          })),
          ...incompatibleLeads.map((lead) => ({
            session: lead.session,
            instanceId: lead.instanceId,
            displayName: lead.displayName,
            workspaceId: lead.workspaceId,
            paneId: lead.paneId,
            tabId: lead.tabId,
            runtimeState: lead.runtimeState,
            compatibility: "incompatible" as const,
            build: lead.build,
          })),
        ],
        differentBuild,
        messagingIssue,
        availableActions: [
          "inspect",
          ...(!messagingIssue ? ["message" as const] : []),
          ...(host.supervisedSessionFile(live, descriptor.piSessionId) &&
          host.persistedTranscriptReady({
            piSessionId: descriptor.piSessionId,
            piSessionFile: host.supervisedSessionFile(live, descriptor.piSessionId)!,
          })
            ? ["transcript" as const]
            : []),
        ],
      });
    }
    const unclaimedLeads = allLeads.filter((lead) => !managerLeadSessions.has(lead.lead));
    const nested =
      options?.shutdown &&
      new Set(managers.flatMap((manager) => manager.leads.map((lead) => lead.session)));
    if (nested)
      for (const lead of allLeads)
        if (
          managerLeadSessions.has(lead.lead) &&
          !nested.has(lead.lead) &&
          !orphanAssignedLeads.has(lead.lead)
        )
          options?.shutdown?.push({
            role: "lead",
            session: lead.lead,
            reason: "Live Lead is not attached to a verified supervisor",
          });
    for (const report of allLeadSnapshot.incompatible ?? [])
      if (
        report.role === "lead" &&
        (!managerLeadSessions.has(report.session) || (nested && !nested.has(report.session)))
      )
        incompatible?.push(report);
    return [
      ...managers.map((manager: any) => ({
        ...manager,
        role: "manager" as const,
      })),
      ...unclaimedLeads.map((lead) => ({ ...lead, role: "lead" as const })),
    ];
  };

  let loadSnapshot = host.loadSnapshot ?? loadSupervisionSnapshot;
  let snapshot: SupervisionPresentationSnapshot = { leads: [] };
  const isProjectSnapshot = (
    value: SupervisionPresentationSnapshot,
  ): value is SupervisionSnapshot => !("managers" in value);
  let known = false;
  let generationId: string | undefined;
  let stale = false;
  let redrawTimer: ReturnType<typeof setInterval> | undefined;
  let animationTimer: ReturnType<typeof setInterval> | undefined;
  let animationFrame = 0;
  let ownedAgents:
    | {
        getSnapshot(): StatusSnapshot;
        onFocus(intent: FocusIntent, isCurrent: () => boolean): Promise<void>;
      }
    | undefined;
  let uiContext: ExtensionContext | undefined;
  let inFlight: Promise<void> | undefined;
  type SharedObservation = {
    inventory: HerdrSessionSnapshot;
    projectAgents(): Promise<ManagedAgentSnapshotCollection>;
  };
  type RefreshRequest = {
    ctx: ExtensionContext;
    current(): boolean;
  } & (
    | { kind: "manual"; inventory?: HerdrSessionSnapshot }
    | { kind: "observed"; observation?: SharedObservation }
  );
  type RefreshResult = {
    snapshot: SupervisionPresentationSnapshot;
    status: ReturnType<typeof status>;
  };
  const pendingManual: {
    run(): Promise<void>;
    preflight?: {
      ctx: ExtensionContext;
      signal: AbortSignal | undefined;
      current(): boolean;
      result: Promise<RefreshResult | undefined>;
    };
  }[] = [];
  let manualGeneration = 0;
  let pendingObserved: RefreshRequest | undefined;
  let observationGeneration = 0;
  let overviewGeneration = 0;
  let renderOverview: (() => void) | undefined;
  let renderWidget: (() => void) | undefined;
  let statusWidgetMaxRows = DEFAULT_STATUS_WIDGET_MAX_ROWS;
  let statusConfigError: string | undefined;
  let widgetFocusInFlight = false;
  let supervisionWidgetGeneration = 0;
  type CachedGitSummary = {
    generation: string;
    checkoutPath: string;
    branch: string;
    managerCheckoutPath: string;
    summary: GitChangeSummary;
  };
  let managerHeaderGit:
    | {
        generation: string;
        checkoutPath: string;
        repoKey: string;
        summary: GitChangeSummary;
      }
    | undefined;
  const gitSummaries = new Map<string, CachedGitSummary>();
  let gitSampling: Promise<void> | undefined;
  let gitLastAttemptAt = 0;
  let gitAbort: AbortController | undefined;
  const GIT_SAMPLE_INTERVAL_MS = 30_000;
  const cancelGitSampling = (resetRate = true): void => {
    gitAbort?.abort();
    gitAbort = undefined;
    gitSampling = undefined;
    gitSummaries.clear();
    managerHeaderGit = undefined;
    if (resetRate) gitLastAttemptAt = 0;
  };

  const generation = (ctx?: ExtensionContext): string =>
    [
      host.state.chiefModeGeneration,
      host.state.sessionGeneration,
      host.state.chiefLease?.descriptor.leaseId ?? "",
      host.state.managerLease?.descriptor.leaseId ?? "",
      host.activeRole(),
      ctx?.sessionManager.getSessionId() ??
        host.state.leadContext?.sessionManager.getSessionId() ??
        "",
    ].join(":");
  const snapshotKnown = (ctx?: ExtensionContext): boolean =>
    known && generationId === generation(ctx);
  const status = (ctx?: ExtensionContext): "fresh" | "stale" | "unavailable" =>
    !snapshotKnown(ctx) ? "unavailable" : stale ? "stale" : "fresh";
  const supervisionStatus = status;
  const reset = (): void => {
    cancelGitSampling();
    snapshot = host.activeRole() === "chief" ? { managers: [] } : { leads: [] };
    known = false;
    generationId = undefined;
    stale = false;
  };
  const startGitSampling = (
    ctx: ExtensionContext,
    value: SupervisionSnapshot,
    expectedGeneration: string,
  ): void => {
    if (
      host.activeRole() !== "manager" ||
      host.state.roleSuspended ||
      ctx.mode !== "tui" ||
      !ctx.hasUI ||
      uiContext !== ctx ||
      !snapshotKnown(ctx) ||
      !value.managerCheckoutPath ||
      !host.state.managerLease ||
      gitSampling ||
      Date.now() - gitLastAttemptAt < GIT_SAMPLE_INTERVAL_MS
    )
      return;
    const managerCheckoutPath = value.managerCheckoutPath;
    const entries = managerWidgetItems(
      host.managerSupervisionItems(value),
      value.managerWorkspaceId,
    )
      .slice(0, statusWidgetMaxRows - 1)
      .filter(
        (item) =>
          item.kind === "work" &&
          (item.work.status === "active" || item.work.status === "paused") &&
          !!item.work.checkoutPath,
      );
    gitLastAttemptAt = Date.now();
    const abort = new AbortController();
    gitAbort = abort;
    const contextSignal = ctx.signal;
    const abortFromContext = () => abort.abort(contextSignal?.reason);
    contextSignal?.addEventListener("abort", abortFromContext, { once: true });
    const overallTimeout = setTimeout(() => abort.abort(), 15_000);
    overallTimeout.unref?.();
    const run = async (): Promise<void> => {
      const next = new Map<string, CachedGitSummary>();
      let headerSummary: GitChangeSummary | undefined;
      const current = () =>
        !abort.signal.aborted &&
        uiContext === ctx &&
        generation(ctx) === expectedGeneration &&
        host.activeRole() === "manager" &&
        !host.state.roleSuspended;
      const git = async (
        cwd: string,
        args: string[],
        allowMissingConfig?: boolean,
      ): Promise<string> => {
        if (!current()) throw new Error("Git sampling cancelled");
        const result = await host.pi.exec("git", args, {
          cwd,
          signal: abort.signal,
          timeout: 3_000,
        });
        if (!current() || result.killed || result.truncated)
          throw new Error("Git observation unavailable");
        const stdout = String(result.stdout ?? "");
        if (allowMissingConfig && result.code === 1 && stdout === "" && !result.stderr?.trim())
          return "";
        if (result.code !== 0 || (allowMissingConfig && stdout === ""))
          throw new Error("Git observation unavailable");
        return stdout;
      };
      const identity = async (cwd: string, expectedCommon: string) => {
        const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
        const commonValue = (await git(cwd, ["rev-parse", "--git-common-dir"])).trim();
        const common = resolve(cwd, commonValue);
        return sameDirectory(root, cwd) && sameDirectory(common, expectedCommon);
      };
      try {
        if (!(await identity(managerCheckoutPath, host.state.managerLease!.descriptor.repoKey))) {
          if (current()) {
            gitSummaries.clear();
            managerHeaderGit = undefined;
          }
          return;
        }
        let managerHead: string | undefined;
        try {
          const state = await readGitWorktreeState(git, managerCheckoutPath);
          if (state) {
            headerSummary = {
              dirty: state.dirty,
              checkedOutBranch: state.checkedOutBranch,
            };
            managerHead = state.head;
          }
        } catch {
          // A failed header observation does not disable managed-worktree diffs.
        }
        for (const item of entries) {
          if (!current()) return;
          if (item.kind !== "work") continue;
          const work = item.work;
          const checkoutPath = work.checkoutPath!;
          try {
            const summary = await observeGitChangeSummary(
              git,
              checkoutPath,
              host.state.managerLease!.descriptor.repoKey,
              async () => {
                managerHead ??= (
                  await git(managerCheckoutPath, ["rev-parse", "--verify", "HEAD^{commit}"])
                ).trim();
                return managerHead;
              },
            );
            if (!summary) continue;
            next.set(work.session, {
              generation: expectedGeneration,
              checkoutPath,
              branch: work.branch,
              managerCheckoutPath,
              summary,
            });
          } catch {
            /* Optional Git telemetry must not affect supervision. */
          }
        }
        if (!current()) return;
        gitSummaries.clear();
        for (const [session, result] of next) gitSummaries.set(session, result);
        managerHeaderGit = headerSummary
          ? {
              generation: expectedGeneration,
              checkoutPath: managerCheckoutPath,
              repoKey: host.state.managerLease!.descriptor.repoKey,
              summary: headerSummary,
            }
          : undefined;
        renderWidget?.();
      } catch {
        if (current()) {
          gitSummaries.clear();
          managerHeaderGit = undefined;
        }
        /* Baseline failure suppresses this optional sample only. */
      }
    };
    const sampling = run().finally(() => {
      clearTimeout(overallTimeout);
      contextSignal?.removeEventListener("abort", abortFromContext);
      if (gitSampling === sampling) {
        gitSampling = undefined;
        if (gitAbort === abort) gitAbort = undefined;
      }
    });
    gitSampling = sampling;
  };
  const captureRefresh = (ctx: ExtensionContext): (() => boolean) => {
    const captured = generation(ctx);
    const lifecycle = observationGeneration;
    return () =>
      !ctx.signal?.aborted &&
      lifecycle === observationGeneration &&
      generation(ctx) === captured &&
      (host.state.chiefMode === "active" ||
        (host.activeRole() === "manager" && !host.state.roleSuspended));
  };
  const captureObservation = (current: () => boolean): (() => boolean) => {
    const captured = manualGeneration;
    return () => current() && captured === manualGeneration;
  };
  const refreshOnce = async (request: RefreshRequest): Promise<RefreshResult | undefined> => {
    const { ctx, current } = request;
    if (!current()) return;
    try {
      statusWidgetMaxRows = readConfig().statusWidgetMaxRows;
      statusConfigError = undefined;
    } catch (error) {
      const message = String(error).replace(/^Error: /u, "");
      if (message !== statusConfigError) ctx.ui.notify(message, "warning");
      statusConfigError = message;
    }
    const currentGeneration = generation(ctx);
    try {
      let inventory: HerdrSessionSnapshot;
      let agents: ManagedAgentSnapshotCollection;
      if (request.kind === "observed") {
        if (!request.observation) throw new Error("Shared Agent observation unavailable");
        inventory = request.observation.inventory;
        agents = await request.observation.projectAgents();
      } else {
        inventory =
          request.inventory ?? (await host.herdrSessionSnapshot(host.pi, ctx, ctx.signal));
        if (!current()) return;
        agents = await host.managedAgentSnapshots(
          host.pi,
          ctx,
          ctx.signal,
          false,
          true,
          inventory,
          false,
        );
      }
      if (!current()) return;
      const value = await loadSnapshot(ctx, inventory, agents);
      if (!current()) return;
      snapshot = value;
      known = true;
      generationId = currentGeneration;
      stale = false;
      if (isProjectSnapshot(value)) startGitSampling(ctx, value, currentGeneration);
    } catch {
      if (current()) stale = snapshotKnown(ctx);
    }
    if (
      current() &&
      (host.state.chiefMode === "active" || host.activeRole() === "manager") &&
      ctx.mode === "tui"
    ) {
      try {
        renderOverview?.();
        renderWidget?.();
      } catch {
        /* A failed redraw must not reject observation. */
      }
    }
    if (current()) return { snapshot, status: status(ctx) };
  };
  const drainRefreshes = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        while (pendingManual.length || pendingObserved) {
          const manual = pendingManual.shift();
          if (manual) {
            await manual.run();
          } else if (pendingObserved) {
            const next = pendingObserved;
            pendingObserved = undefined;
            await refreshOnce(next);
          }
        }
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
  const refresh = (
    ctx: ExtensionContext,
    inventory?: HerdrSessionSnapshot,
    coalescePreflight = false,
  ): Promise<RefreshResult | undefined> => {
    const current = captureRefresh(ctx);
    if (!current()) return Promise.resolve(undefined);
    // Supersede widget evidence acquired before this explicit refresh.
    manualGeneration++;
    pendingObserved = undefined;
    const coalesce = coalescePreflight && !inventory && host.activeRole() === "manager";
    const signal = ctx.signal;
    const tail = pendingManual.at(-1)?.preflight;
    // Only share a trailing acquisition that has not started. An intervening
    // explicit request keeps its place in the queue and its own evidence.
    if (coalesce && tail?.ctx === ctx && tail.signal === signal && tail.current())
      return tail.result;
    let resolve!: (result: RefreshResult | undefined) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<RefreshResult | undefined>((fulfill, fail) => {
      resolve = fulfill;
      reject = fail;
    });
    pendingManual.push({
      run: () => refreshOnce({ kind: "manual", ctx, inventory, current }).then(resolve, reject),
      ...(coalesce ? { preflight: { ctx, signal, current, result: promise } } : {}),
    });
    void drainRefreshes();
    return promise;
  };
  const refreshObserved = (
    ctx: ExtensionContext,
    current: () => boolean,
    observation?: SharedObservation,
  ): Promise<void> => {
    if (!current()) return Promise.resolve();
    pendingObserved = { kind: "observed", ctx, current, observation };
    return drainRefreshes();
  };
  const focusLead = async (
    ctx: ExtensionContext,
    leadId: string,
    parentManagerSessionId?: string,
    isCurrent: () => boolean = () => true,
    renderedIdentity?: string,
    renderedParentIdentity?: string,
  ): Promise<void> => {
    const currentGeneration = generation(ctx);
    const fresh = await loadSnapshot(ctx);
    if (!isCurrent() || currentGeneration !== generation(ctx))
      throw new Error("Lead changed; reopen staff.");
    if (
      host.activeRole() === "manager" &&
      (!isProjectSnapshot(fresh) ||
        host
          .managerSupervisionItems(fresh)
          .filter((item) =>
            item.kind === "lead"
              ? item.lead.lead === leadId
              : item.work.status === "active" && item.lead?.lead === leadId,
          ).length !== 1)
    )
      throw new Error("Lead is no longer available.");
    const managers = host.listManagerDescriptors(host.supervisionRuntime());
    const managerIdentityIsCurrent = (report: any): boolean => {
      if (!report.instanceId) return report.compatibility !== "incompatible";
      const coordination = host.readLeadCoordinationState(host.supervisionRuntime(), report.lead);
      return (
        !!report.instanceId &&
        coordination?.piSessionId === report.lead &&
        coordination?.role === "manager" &&
        coordination.instanceId === report.instanceId
      );
    };
    const managerDescriptorIsCurrent = (descriptor: any): boolean =>
      host
        .listManagerDescriptors(host.supervisionRuntime())
        .some((candidate) => host.sameManagerDescriptor(candidate, descriptor));
    const verifyManager = async (sessionId: string, report?: any) => {
      const candidates = managers.filter((candidate) => candidate.piSessionId === sessionId);
      if (candidates.length !== 1) return undefined;
      const descriptor = candidates[0]!;
      if ("nativeIdentity" in descriptor) return undefined;
      const agents = await host.listAllHerdrAgents(host.pi, ctx, ctx.signal);
      if (!isCurrent() || currentGeneration !== generation(ctx)) return undefined;
      const observations = agents.agents.filter(
        (candidate: HerdrRecord) =>
          host.isPiAgent(candidate) &&
          matchesExpectedSession(candidate.agent_session, {
            id: sessionId,
            path: descriptor.piSessionFile,
          }),
      );
      return observations.length === 1 &&
        matchesCoordinatorObservation(observations[0], descriptor) &&
        (!report ||
          (report.paneId === descriptor.paneId &&
            report.tabId === descriptor.tabId &&
            report.workspaceId === descriptor.workspaceId))
        ? { descriptor, paneId: descriptor.paneId }
        : undefined;
    };
    let lead: any;
    let parent: any;
    let verifiedParent: any;
    if (parentManagerSessionId) {
      parent = host
        .presentationReports(fresh)
        .find(
          (candidate: any) =>
            candidate.role === "manager" && candidate.lead === parentManagerSessionId,
        );
      const children = parent?.leads?.filter((candidate: any) => candidate.session === leadId);
      const child = children?.length === 1 ? children[0] : undefined;
      if (
        !parent ||
        !child ||
        child.compatibility === "incompatible" ||
        !child.instanceId ||
        !child.paneId ||
        !child.tabId ||
        !child.workspaceId
      )
        throw new Error("Lead changed; reopen staff.");
      lead = { ...child, lead: leadId };
    } else {
      const matches = host
        .presentationReports(fresh)
        .filter((candidate: any) => candidate.lead === leadId);
      if (matches.length !== 1) throw new Error("Lead changed; reopen staff.");
      lead = matches[0];
    }
    if (
      (renderedIdentity !== undefined && renderedIdentity !== supervisionFocusIdentity(lead)) ||
      (renderedParentIdentity !== undefined &&
        (!parent || renderedParentIdentity !== supervisionFocusIdentity(parent)))
    )
      throw new Error("Lead changed; reopen staff.");
    if (
      (lead.role !== "manager" && !lead.instanceId) ||
      !lead.paneId ||
      !lead.tabId ||
      !lead.workspaceId
    )
      throw new Error("Lead identity is unavailable; reopen staff.");
    if (parent || lead.role === "manager") {
      const managerSessionId = parent?.lead ?? lead.lead;
      const report = parent ?? lead;
      if (!managerIdentityIsCurrent(report)) throw new Error("Manager changed; reopen staff.");
      const manager = await verifyManager(managerSessionId, report);
      if (
        !manager ||
        !managerIdentityIsCurrent(report) ||
        !isCurrent() ||
        currentGeneration !== generation(ctx)
      )
        throw new Error("Manager changed; reopen staff.");
      verifiedParent = manager.descriptor;
      if (!parent) {
        const currentManagers = host
          .listManagerDescriptors(host.supervisionRuntime())
          .filter((descriptor) => descriptor.piSessionId === managerSessionId);
        if (
          !isCurrent() ||
          currentManagers.length !== 1 ||
          !host.sameManagerDescriptor(currentManagers[0]!, manager.descriptor)
        )
          throw new Error("Manager changed; reopen staff.");
        const currentAgent = await host.runHerdr(
          host.pi,
          ctx,
          ["agent", "get", requireHerdrManagerPlacement(manager.descriptor).paneId],
          {
            signal: ctx.signal,
          },
        );
        if (
          !isCurrent() ||
          currentGeneration !== generation(ctx) ||
          !managerIdentityIsCurrent(report) ||
          !matchesCoordinatorObservation(currentAgent?.agent, manager.descriptor)
        )
          throw new Error("Manager changed; reopen staff.");
        const finalManagers = host
          .listManagerDescriptors(host.supervisionRuntime())
          .filter((descriptor) => descriptor.piSessionId === managerSessionId);
        if (
          !isCurrent() ||
          finalManagers.length !== 1 ||
          !host.sameManagerDescriptor(finalManagers[0]!, manager.descriptor)
        )
          throw new Error("Manager changed; reopen staff.");
        await host.runHerdr(
          host.pi,
          ctx,
          ["agent", "focus", requireHerdrManagerPlacement(manager.descriptor).paneId],
          {
            signal: ctx.signal,
          },
        );
        return;
      }
    }
    const coordination = host.readLeadCoordinationState(host.supervisionRuntime(), leadId);
    if (
      !coordination ||
      coordination.piSessionId !== leadId ||
      coordination.instanceId !== lead.instanceId
    )
      throw new Error("Lead changed; reopen staff.");
    const leadIdentityIsCurrent = (): boolean => {
      const current = host.readLeadCoordinationState(host.supervisionRuntime(), leadId);
      const presence = readLocalLeadPresence(leadId);
      return (
        current?.piSessionId === leadId &&
        current.instanceId === lead.instanceId &&
        !!presence &&
        presence.instanceId === lead.instanceId &&
        presence.paneId === lead.paneId &&
        presence.tabId === lead.tabId &&
        presence.workspaceId === lead.workspaceId &&
        presence.expectedSessionPath === lead.expectedSessionPath &&
        presence.claim?.id === lead.presenceClaimId
      );
    };
    const verified = await host.listAllHerdrAgents(host.pi, ctx, ctx.signal);
    if (!isCurrent() || currentGeneration !== generation(ctx) || !leadIdentityIsCurrent())
      throw new Error("Lead changed; reopen staff.");
    const identity = {
      piSessionId: leadId,
      piSessionFile: lead.expectedSessionPath ?? lead.piSessionFile,
      paneId: lead.paneId,
      tabId: lead.tabId,
      workspaceId: lead.workspaceId,
    };
    const matches = verified.agents.filter(
      (candidate: HerdrRecord) =>
        host.isPiAgent(candidate) &&
        matchesExpectedSession(candidate.agent_session, {
          id: leadId,
          path: identity.piSessionFile,
        }),
    );
    if (matches.length !== 1 || !matchesCoordinatorObservation(matches[0], identity))
      throw new Error("Lead changed; reopen staff.");
    if (
      currentGeneration !== generation(ctx) ||
      !isCurrent() ||
      (verifiedParent &&
        !host
          .listManagerDescriptors(host.supervisionRuntime())
          .some((descriptor) => host.sameManagerDescriptor(descriptor, verifiedParent)))
    )
      throw new Error("Manager changed; reopen staff.");
    const currentAgent = await host.runHerdr(host.pi, ctx, ["agent", "get", matches[0]!.pane_id], {
      signal: ctx.signal,
    });
    if (
      !isCurrent() ||
      currentGeneration !== generation(ctx) ||
      !leadIdentityIsCurrent() ||
      (parent && !managerIdentityIsCurrent(parent)) ||
      (verifiedParent && !managerDescriptorIsCurrent(verifiedParent)) ||
      !matchesCoordinatorObservation(currentAgent?.agent, identity)
    )
      throw new Error("Lead changed; reopen staff.");
    await host.runHerdr(host.pi, ctx, ["agent", "focus", currentAgent.agent.pane_id], {
      signal: ctx.signal,
    });
  };

  const nextOverviewGeneration = (): number => ++overviewGeneration;
  const openOverview = async (
    ctx: ExtensionCommandContext,
    uiActions: {
      stopProjectLead(
        ...args: Parameters<LeadProjectRuntime["stop"]>
      ): ReturnType<LeadProjectRuntime["stop"]>;
      activateProjectLead(
        ...args: Parameters<LeadProjectRuntime["activateProjectLead"]>
      ): ReturnType<LeadProjectRuntime["activateProjectLead"]>;
      removeWorktree(
        ...args: Parameters<LeadProjectRuntime["removeWorktree"]>
      ): ReturnType<LeadProjectRuntime["removeWorktree"]>;
      forgetLegacyProjectAssignment(
        ...args: Parameters<LeadProjectRuntime["forgetLegacyProjectAssignment"]>
      ): ReturnType<LeadProjectRuntime["forgetLegacyProjectAssignment"]>;
      inspectRequiredEvidence(branch: string, ctx: ExtensionContext): Promise<ProjectAssignment>;
      removeRequiredEvidence(
        branch: string,
        id: string,
        expectedAssignment: ProjectAssignment,
        ctx: ExtensionContext,
      ): Promise<unknown>;
      selectMenu(
        ctx: ExtensionContext,
        title: string,
        items: readonly SelectItem[],
        selectedValue?: string,
      ): Promise<string | undefined>;
    },
  ): Promise<void> => {
    if (ctx.mode !== "tui") {
      const result = await refresh(ctx);
      if (result) ctx.ui.notify(host.formatSupervisionNotification(result.snapshot, result.status));
      return;
    }
    type Report = ReturnType<typeof host.presentationReports>[number];
    type Selection =
      | {
          kind: "project";
          branch: string;
          session: string;
          status: string;
          liveLead?: Report;
          renderedIdentity?: string;
          incompatible: boolean;
        }
      | {
          kind: "lead";
          session: string;
          label: string;
          liveLead?: Report;
          renderedIdentity: string;
          parentSessionId?: string;
          renderedParentIdentity?: string;
          relationship?: "assigned" | "supervised";
          incompatible: boolean;
        };
    let selected: string | undefined;
    while (true) {
      const expectedGeneration = generation(ctx);
      const selection = await ctx.ui.custom<Selection | undefined>((tui, theme, _keys, done) => {
        const viewGeneration = nextOverviewGeneration();
        const supervisionGeneration = generation(ctx);
        const sessionId = ctx.sessionManager.getSessionId();
        let mode: "overview" | "peek" = "overview";
        let peekRequest = 0;
        type Row = SelectItem & { selection?: Selection; direct?: Report };
        let row: Row | undefined;
        let peekLead: Report | undefined;
        let peekEvidence: SupervisionPeekEvidence = {};
        let list: SelectList | undefined;
        let renderedLeads = "";
        const container = new host.tui.Container();
        const selectTheme = getSelectListTheme();
        const isCurrentOverview = (): boolean =>
          viewGeneration === overviewGeneration &&
          generation(ctx) === supervisionGeneration &&
          ctx.sessionManager.getSessionId() === sessionId &&
          (host.state.chiefMode === "active" ||
            (host.activeRole() === "manager" && !host.state.roleSuspended));
        const finish = (result?: Selection): void => {
          if (viewGeneration === overviewGeneration) nextOverviewGeneration();
          renderOverview = undefined;
          done(result);
        };
        const overviewKey = () =>
          JSON.stringify([
            supervisionStatus(ctx),
            isProjectSnapshot(snapshot) && [
              snapshot.project,
              snapshot.managerWorkspaceId,
              snapshot.work,
            ],
            host
              .presentationReports(snapshot)
              .map((report) => [
                report.role,
                report.lead,
                report.relationship,
                report.displayName,
                report.branch,
                report.workspaceLabel,
                report.runtimeState,
                report.agentCounts?.total,
                report.availableActions,
                report.differentBuild,
                supervisionFocusIdentity(report),
                report.leads,
              ]),
          ]);
        const peekableLead = () => {
          const selectedLead = row?.direct;
          if (
            !isCurrentOverview() ||
            supervisionStatus(ctx) !== "fresh" ||
            selectedLead?.role !== "lead"
          )
            return;
          const matches = host
            .presentationReports(snapshot)
            .filter((report) => report.lead === selectedLead.lead);
          const lead = matches.length === 1 ? matches[0] : undefined;
          if (
            lead?.role !== "lead" ||
            supervisionFocusIdentity(lead) !== supervisionFocusIdentity(selectedLead) ||
            lead.relationship !== selectedLead.relationship ||
            !!lead.differentBuild !== !!selectedLead.differentBuild ||
            (isProjectSnapshot(snapshot) &&
              snapshot.work?.some((work) => work.session === lead.lead)) ||
            lead.compatibility === "incompatible" ||
            !lead.workspaceId ||
            !lead.paneId ||
            !lead.tabId ||
            !lead.availableActions?.includes("inspect")
          )
            return;
          let state;
          try {
            state = host.readLeadCoordinationState(host.supervisionRuntime(), lead.lead);
          } catch {
            // Discovery stays strict; unreadable coordination disables only this UI action.
            return null;
          }
          if (
            state?.role !== "lead" ||
            state.piSessionId !== lead.lead ||
            state.instanceId !== lead.instanceId
          )
            return;
          return {
            ...lead,
            displayName: selectedLead.displayName,
            workspaceId: lead.workspaceId,
            paneId: lead.paneId,
            tabId: lead.tabId,
            instanceId: state.instanceId,
          };
        };
        const hint = (inspectionUnavailable = false) => {
          const target = inspectionUnavailable ? null : peekableLead();
          return [
            target === null ? "Inspection unavailable" : target && "Space peek",
            row?.selection && (host.activeRole() === "manager" ? "Enter actions" : "Enter focus"),
            "Esc close",
          ]
            .filter(Boolean)
            .join(" · ");
        };
        const showOverview = (inspectionUnavailable = false): void => {
          const status = supervisionStatus(ctx);
          renderedLeads = overviewKey();
          const overviewSnapshot = {
            ...snapshot,
            leads: (snapshot.leads ?? []).map((lead) => ({
              ...lead,
              displayName: overviewName(lead.displayName, lead.workspaceLabel),
            })),
          };
          const leads =
            status === "unavailable"
              ? []
              : host.orderedSupervisionLeads(host.presentationReports(overviewSnapshot));
          const manager = host.activeRole() === "manager";
          const ownWorkspace = isProjectSnapshot(snapshot)
            ? snapshot.managerWorkspaceId
            : undefined;
          const entries =
            manager && isProjectSnapshot(overviewSnapshot) && status !== "unavailable"
              ? host.managerSupervisionItems(overviewSnapshot)
              : leads.map((lead) => ({ kind: "lead" as const, lead }));
          const items: Row[] = [];
          for (const entry of entries) {
            const mismatch =
              entry.lead?.compatibility === "incompatible"
                ? "build mismatch"
                : entry.lead?.differentBuild
                  ? "different build"
                  : undefined;
            if (entry.kind === "work") {
              const { work, lead } = entry;
              items.push({
                value: `work:${work.branch}`,
                label: work.branch,
                description: [work.status, work.runtimeState, work.issue, mismatch]
                  .filter(Boolean)
                  .join(" · "),
                selection: {
                  kind: "project",
                  branch: work.branch,
                  session: work.session,
                  status: work.status,
                  liveLead: lead,
                  incompatible: !!mismatch,
                  renderedIdentity: lead && supervisionFocusIdentity(lead),
                },
              });
              continue;
            }
            const { lead } = entry;
            const context =
              ownWorkspace && ownWorkspace === lead.workspaceId
                ? undefined
                : (lead.branch ?? lead.workspaceLabel);
            const label = [context, lead.role, lead.displayName].filter(Boolean).join(" · ");
            const total = lead.agentCounts?.total;
            const placed =
              lead.workspaceId &&
              lead.paneId &&
              lead.tabId &&
              (lead.instanceId || (lead.role === "manager" && !lead.compatibility));
            const renderedIdentity = supervisionFocusIdentity(lead);
            items.push({
              value: JSON.stringify([lead.role, lead.lead]),
              label,
              description: [
                lead.runtimeState,
                lead.relationship === "supervised" && "supervised",
                mismatch,
                !manager && total ? `${total} agent${total === 1 ? "" : "s"}` : undefined,
              ]
                .filter(Boolean)
                .join(" · "),
              direct: lead,
              selection:
                manager || (placed && status === "fresh")
                  ? {
                      kind: "lead",
                      session: lead.lead,
                      liveLead: lead,
                      label,
                      relationship: lead.relationship,
                      incompatible: !!mismatch,
                      renderedIdentity,
                    }
                  : undefined,
            });
            if (manager || lead.role !== "manager" || lead.compatibility || !lead.leads) continue;
            const children = buildSupervisedLeadDisplays(
              lead.leads.map((child) => ({
                lead: child.session,
                displayName: overviewName(child.display_name, child.workspaceLabel),
                runtimeState: child.runtime_state,
              })),
            );
            lead.leads.forEach((child, index) => {
              const label =
                "  " +
                [child.branch ?? child.workspaceLabel, "lead", children[index]!.displayName]
                  .filter(Boolean)
                  .join(" · ");
              items.push({
                value: JSON.stringify(["nested", lead.lead, child.session]),
                label,
                description: [
                  child.runtime_state,
                  child.compatibility && "build mismatch",
                  `under ${lead.displayName}`,
                ]
                  .filter(Boolean)
                  .join(" · "),
                selection:
                  status === "fresh" &&
                  placed &&
                  !child.compatibility &&
                  child.instanceId &&
                  child.workspaceId &&
                  child.tabId &&
                  child.paneId
                    ? {
                        kind: "lead",
                        session: child.session,
                        label,
                        incompatible: false,
                        parentSessionId: lead.lead,
                        renderedIdentity: supervisionFocusIdentity(child),
                        renderedParentIdentity: renderedIdentity,
                      }
                    : undefined,
              });
            });
          }
          row = items.find((item) => item.value === selected) ?? items[0];
          selected = row?.value;
          const maxPrimaryColumnWidth = Math.max(
            12,
            ...items.map((item) => visibleWidth(item.label) + 2),
          );
          list = new host.tui.SelectList(items, 8, selectTheme, {
            minPrimaryColumnWidth: 12,
            maxPrimaryColumnWidth,
          });
          const index = items.findIndex((item) => item.value === selected);
          if (index >= 0) list.setSelectedIndex(index);
          list.onSelectionChange = (item) => {
            row = items.find((candidate) => candidate.value === item.value);
            selected = row?.value;
            footer.setText(theme.fg("dim", hint()));
          };
          list.onSelect = () => {
            if (row?.selection && isCurrentOverview() && renderedLeads === overviewKey())
              finish(row.selection);
          };
          list.onCancel = finish;
          const title =
            status === "unavailable"
              ? "Pi Herdsman · unavailable"
              : host.activeRole() === "manager" && "project" in snapshot
                ? `Pi Herdsman · ${snapshot.project}`
                : `Pi Herdsman · ${leads.length} herd${leads.length === 1 ? "" : "s"}${status === "stale" ? " · stale" : ""}`;
          const footer = populateMenuFrame(
            container,
            theme,
            title,
            list,
            hint(inspectionUnavailable),
          );
        };
        const showPeek = (): void => {
          if (!peekLead) return;
          const body = new host.tui.Text(
            host.renderSupervisionPeek(peekLead, peekEvidence, 10_000).join("\n"),
            1,
            0,
          );
          populateMenuFrame(
            container,
            theme,
            `Peek · ${peekLead.displayName}`,
            body,
            host.activeRole() === "manager"
              ? "Esc back · Enter actions · Ctrl+C close"
              : "Esc back · Enter focus · Ctrl+C close",
          );
        };
        const dismissPeek = (inspectionUnavailable = false) => {
          peekRequest++;
          mode = "overview";
          peekLead = undefined;
          peekEvidence = {};
          showOverview(inspectionUnavailable);
        };
        const revalidatePeek = () => {
          const target = peekableLead();
          if (target) return true;
          dismissPeek(target === null);
          return false;
        };
        const component = {
          render(width: number): readonly string[] {
            if (mode === "peek") {
              if (!isCurrentOverview() || supervisionStatus(ctx) !== "fresh") dismissPeek();
            } else if (!list || renderedLeads !== overviewKey()) showOverview();
            return container.render(width);
          },
          invalidate() {
            tui.requestRender();
          },
          handleInput(data: string) {
            if (host.tui.matchesKey(data, host.tui.Key.ctrl("c"))) return finish();
            if (!isCurrentOverview()) return finish();
            if (mode === "peek") {
              if (
                host.tui.matchesKey(data, host.tui.Key.escape) ||
                host.tui.matchesKey(data, host.tui.Key.space)
              ) {
                dismissPeek();
                tui.requestRender();
              } else if (host.tui.matchesKey(data, host.tui.Key.enter)) {
                if (revalidatePeek()) return finish(row?.selection);
                tui.requestRender();
              }
              return;
            }
            if (renderedLeads !== overviewKey()) {
              showOverview();
              tui.requestRender();
              return;
            }
            if (host.tui.matchesKey(data, host.tui.Key.space)) {
              const lead = peekableLead();
              if (!lead) {
                if (lead === null) {
                  showOverview(true);
                  tui.requestRender();
                }
                return;
              }
              const expectedInstanceId = lead.instanceId;
              const request = ++peekRequest;
              peekLead = lead;
              let peekAgents: SupervisedLead["agents"] = [];
              peekEvidence = { inspectionState: "loading" };
              const currentPeek = () => {
                if (request !== peekRequest || mode !== "peek" || !isCurrentOverview())
                  return false;
                if (revalidatePeek()) return true;
                tui.requestRender();
                return false;
              };
              mode = "peek";
              showPeek();
              tui.requestRender();
              void host
                .inspectHerdrAgent(
                  host.pi,
                  ctx,
                  {
                    workspaceId: lead.workspaceId,
                    paneId: lead.paneId,
                    piSessionId: lead.lead,
                    piSessionFile: readLocalLeadPresence(lead.lead)?.expectedSessionPath,
                  },
                  ctx.signal,
                  async (agent: any) => {
                    if (
                      !currentPeek() ||
                      !host.isPiAgent(agent) ||
                      agent?.pane_id !== lead.paneId ||
                      agent?.tab_id !== lead.tabId
                    )
                      return false;
                    const current = (await directReports(ctx)).find(
                      (candidate) =>
                        candidate.role === "lead" &&
                        candidate.lead === lead.lead &&
                        candidate.instanceId === expectedInstanceId &&
                        candidate.relationship === lead.relationship &&
                        candidate.workspaceId === lead.workspaceId &&
                        candidate.paneId === lead.paneId &&
                        candidate.tabId === lead.tabId &&
                        candidate.availableActions.includes("inspect"),
                    );
                    if (current?.role === "lead") peekAgents = current.agents;
                    return currentPeek() && !!current;
                  },
                )
                .then((inspection) => {
                  if (!currentPeek()) return;
                  peekEvidence = {
                    recentOutput: inspection.recentOutput,
                    process: inspection.process,
                    agents: peekAgents.map((agent) => `${agent.label} · ${agent.state}`),
                  };
                  showPeek();
                  tui.requestRender();
                })
                .catch(() => {
                  if (!currentPeek()) return;
                  peekEvidence = { inspectionState: "failed" };
                  showPeek();
                  tui.requestRender();
                });
              return;
            }
            list?.handleInput(data);
          },
        };
        showOverview();
        renderOverview = () => {
          if (mode === "peek") revalidatePeek();
          tui.requestRender();
        };
        void refresh(ctx)
          .then(() => tui.requestRender())
          .catch(() => undefined);
        void theme;
        return component;
      });
      if (!selection || generation(ctx) !== expectedGeneration) return;
      const stopSelection = () => {
        const lead = selection.liveLead;
        if (lead?.role !== "lead" || lead.lead !== selection.session)
          throw new Error("Assigned Lead identity is unavailable");
        const { workspaceId, paneId, tabId, instanceId } = lead;
        if (!workspaceId || !paneId || !tabId || !instanceId)
          throw new Error("Assigned Lead identity is unavailable");
        return uiActions.stopProjectLead(selection.session, ctx, ctx.signal, undefined, {
          workspaceId,
          paneId,
          tabId,
          instanceId,
        });
      };
      const focusSelection = () =>
        focusLead(
          ctx,
          selection.session,
          selection.kind === "lead" ? selection.parentSessionId : undefined,
          () => generation(ctx) === expectedGeneration && !host.state.roleSuspended,
          selection.renderedIdentity,
          selection.kind === "lead" ? selection.renderedParentIdentity : undefined,
        );
      if (selection.kind === "lead") {
        if (host.activeRole() === "manager" && !selection.parentSessionId) {
          const action = await uiActions.selectMenu(ctx, selection.label, [
            { value: "focus", label: "Focus" },
            ...(selection.relationship === "supervised" || selection.incompatible
              ? []
              : [{ value: "stop", label: "Stop Lead" }]),
          ]);
          if (generation(ctx) !== expectedGeneration) return;
          if (!action) continue;
          try {
            if (action === "focus") {
              await focusSelection();
              return;
            }
            await stopSelection();
          } catch (error) {
            ctx.ui.notify(String(error).replace(/^Error: /u, ""), "error");
          }
        } else {
          try {
            await focusSelection();
            return;
          } catch (error) {
            ctx.ui.notify(String(error).replace(/^Error: /u, ""), "error");
          }
        }
        await refresh(ctx);
        if (generation(ctx) !== expectedGeneration) return;
        continue;
      }
      const actions = [
        ...(selection.status === "paused"
          ? [{ value: "resume", label: "Resume" }]
          : selection.liveLead
            ? [
                { value: "focus", label: "Focus Lead" },
                ...(!selection.incompatible ? [{ value: "stop", label: "Stop Lead" }] : []),
              ]
            : []),
        { value: "remove", label: "Remove worktree…" },
        ...(host.activeRole() === "manager" && selection.status === "paused"
          ? [{ value: "forget", label: "Forget orphaned assignment…" }]
          : []),
        ...(host.activeRole() === "manager"
          ? [{ value: "required-evidence", label: "Retained evidence" }]
          : []),
      ];
      const action = await uiActions.selectMenu(ctx, selection.branch, actions);
      if (generation(ctx) !== expectedGeneration) return;
      if (!action) continue;
      try {
        if (action === "focus") {
          await focusSelection();
          return;
        }
        if (action === "stop") await stopSelection();
        else if (action === "resume") {
          const message = await ctx.ui.input(`Resume instruction for ${selection.branch}`);
          if (!message?.trim()) continue;
          await uiActions.activateProjectLead(
            { action: "resume", branch: selection.branch, message },
            ctx,
            ctx.signal,
          );
        } else if (action === "remove") {
          const result = await uiActions.removeWorktree(selection.branch, ctx, ctx.signal);
          ctx.ui.notify(
            result.content[0]?.text ?? "Removal finished.",
            result.details.ok
              ? "info"
              : "cancelled" in result.details && result.details.cancelled
                ? "info"
                : "warning",
          );
        } else if (action === "forget") {
          const result = await uiActions.forgetLegacyProjectAssignment(
            selection.branch,
            ctx,
            ctx.signal,
          );
          ctx.ui.notify(
            result.content[0]?.text ?? `Forget of ${selection.branch} finished.`,
            result.details.ok || ("cancelled" in result.details && result.details.cancelled)
              ? "info"
              : "warning",
          );
        } else if (action === "required-evidence") {
          const assignment = await uiActions.inspectRequiredEvidence(selection.branch, ctx);
          const entries = assignment.requiredEvidence ?? [];
          if (!entries.length) {
            ctx.ui.notify("This assignment has no required evidence.", "info");
          } else {
            const selectedEvidence = await uiActions.selectMenu(
              ctx,
              `Retained evidence · ${selection.branch}`,
              entries.map((entry) => ({
                value: entry.id,
                label: `${entry.id} · ${entry.name} · ${"sourceAssignmentId" in entry ? `project ${entry.sourceAssignmentId}` : `result ${entry.result.ref}`}`,
              })),
            );
            if (selectedEvidence) {
              const entry = entries.find(({ id }) => id === selectedEvidence);
              if (!entry) throw new Error("Required evidence selection is invalid");
              const detail = `${entry.id}\n${entry.name}\nOrigin: ${"sourceAssignmentId" in entry ? `project assignment ${entry.sourceAssignmentId}` : `Agent result ${entry.result.ref}`}`;
              const inherited =
                "sourceAssignmentId" in entry && entry.sourceAssignmentId !== assignment.id;
              const remove = await uiActions.selectMenu(ctx, detail, [
                ...(!inherited ? [{ value: "remove", label: "Remove requirement…" }] : []),
                {
                  value: "cancel",
                  label: inherited ? "Inherited requirement · protected" : "Cancel",
                },
              ]);
              if (remove === "remove") {
                const confirmation = await uiActions.selectMenu(
                  ctx,
                  `Remove required evidence ${entry.id}?`,
                  [
                    { value: "confirm", label: "Remove requirement" },
                    { value: "cancel", label: "Cancel" },
                  ],
                );
                if (confirmation === "confirm") {
                  await uiActions.removeRequiredEvidence(
                    selection.branch,
                    entry.id,
                    assignment,
                    ctx,
                  );
                  ctx.ui.notify(
                    "Required evidence removed. Existing Agent assignments and snapshots are unchanged.",
                    "info",
                  );
                }
              }
            }
          }
        }
      } catch (error) {
        ctx.ui.notify(String(error).replace(/^Error: /u, ""), "error");
      }
      await refresh(ctx);
      if (generation(ctx) !== expectedGeneration) return;
    }
  };

  const focusChief = async (
    ctx: ExtensionContext,
    isCurrent?: () => boolean,
    expected?: ChiefDescriptor,
  ): Promise<void> => {
    if (
      !isCurrent &&
      !(await ctx.ui.confirm("Focus Chief?", "Focus the currently active Chief pane?"))
    )
      return;
    const runtime = host.supervisionRuntime();
    const descriptor =
      expected ??
      (isCurrent ? host.currentChief(true) : host.readChiefDescriptor(runtime.descriptor));
    if (!descriptor || (isCurrent && descriptor.nativeIdentity)) return;
    const candidate = await host.remoteChiefAgent(ctx, descriptor);
    const current = host.readChiefDescriptor(runtime.descriptor);
    if (
      !candidate ||
      !host.sameChiefDescriptor(current, descriptor) ||
      (isCurrent && (!isCurrent() || !chiefLeaseIsHeld(runtime)))
    )
      throw new Error("Chief changed; reopen the command.");
    await host.runHerdr(host.pi, ctx, ["agent", "focus", candidate.pane_id], {
      signal: ctx.signal,
    });
  };

  return {
    get snapshot() {
      return snapshot;
    },
    status,
    generation,
    reset,
    refresh,
    captureRefresh,
    captureObservation,
    refreshObserved,
    openOverview,
    loadSnapshot: loadSupervisionSnapshot,
    directReports,
    focusLead,
    focusChief,
    prepareMessage: async (
      ctx: ExtensionContext,
      inventory?: HerdrSessionSnapshot,
      observeCoreStaff?: () => ReturnType<LeadProjectRuntime["observeCoreStaff"]>,
    ): Promise<{ customType: string; content: string; display: boolean } | undefined> => {
      if (!host.isCurrentChief(ctx) && host.activeRole() !== "manager") return;
      const currentGeneration = generation(ctx);
      const isCurrent = (): boolean =>
        (host.isCurrentChief(ctx) || host.activeRole() === "manager") &&
        generation(ctx) === currentGeneration;
      try {
        const result = observeCoreStaff
          ? await observeCoreStaff().then(
              (work) => ({ snapshot: { leads: [], work }, status: "fresh" as const }),
              () => ({ snapshot: undefined, status: "unavailable" as const }),
            )
          : await refresh(ctx, inventory, true);
        if (!result || !isCurrent()) return;
        const { snapshot, status: contextStatus } = result;
        const targets = new Map<string, string>();
        let git:
          | {
              managerSession?: {
                cwd: string;
                worktreeRoot: string;
                branch: string | null;
                head: string;
              };
              manager?: { branch: string | null; head: string };
              assignments: Map<string, { branch: string | null; head: string }>;
              supervisedLeads: Map<string, { branch: string | null; head: string }>;
            }
          | undefined;
        if (
          host.activeRole() === "manager" &&
          contextStatus === "fresh" &&
          snapshot &&
          "managerCheckoutPath" in snapshot &&
          snapshot.managerCheckoutPath &&
          "work" in snapshot
        ) {
          try {
            const checkout = snapshot.managerCheckoutPath;
            const common = await host.pi.exec(
              "git",
              ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              { cwd: checkout, signal: ctx.signal, timeout: 3_000 },
            );
            const managerAuthority = await host.currentManager(ctx);
            if (
              common.code === 0 &&
              !common.killed &&
              !common.stderr?.trim() &&
              managerAuthority &&
              sameDirectory(String(common.stdout ?? "").trim(), managerAuthority.repoKey)
            ) {
              const sessionRootResult = ctx.cwd
                ? await host.pi.exec("git", ["rev-parse", "--show-toplevel"], {
                    cwd: ctx.cwd,
                    signal: ctx.signal,
                    timeout: 3_000,
                  })
                : undefined;
              const sessionRoot =
                sessionRootResult?.code === 0 &&
                !sessionRootResult.killed &&
                !sessionRootResult.stderr?.trim()
                  ? String(sessionRootResult.stdout ?? "").trim()
                  : undefined;
              const inventory = await readGitWorktreeInventory(host.pi, {
                cwd: checkout,
                signal: ctx.signal,
                timeout: 3_000,
              });
              const observation = (path: string) => {
                const matches =
                  inventory?.filter(
                    (entry) => !entry.prunable && sameDirectory(entry.path, path),
                  ) ?? [];
                const entry = matches.length === 1 ? matches[0] : undefined;
                return entry?.head && (entry.detached || entry.branch)
                  ? {
                      branch: entry.detached ? null : entry.branch!,
                      head: entry.head,
                    }
                  : undefined;
              };
              const manager = observation(checkout);
              const managerSessionObservation = sessionRoot ? observation(sessionRoot) : undefined;
              const managerSession =
                sessionRoot && managerSessionObservation
                  ? {
                      cwd: ctx.cwd,
                      worktreeRoot: sessionRoot,
                      ...managerSessionObservation,
                    }
                  : undefined;
              if (manager) {
                const assignments = new Map<string, { branch: string | null; head: string }>();
                const supervisedLeads = new Map<string, { branch: string | null; head: string }>();
                for (const work of snapshot.work ?? [])
                  if (work.checkoutPath) {
                    const observed = observation(work.checkoutPath);
                    if (observed) assignments.set(work.branch, observed);
                  }
                if ("openWorkspaces" in snapshot)
                  for (const lead of snapshot.leads ?? []) {
                    if (lead.relationship !== "supervised") continue;
                    const workspaces =
                      snapshot.openWorkspaces?.filter(
                        (workspace) => workspace.workspaceId === lead.workspaceId,
                      ) ?? [];
                    if (workspaces.length !== 1) continue;
                    const observed = observation(workspaces[0]!.path);
                    if (observed) supervisedLeads.set(lead.lead, observed);
                  }
                git = {
                  manager,
                  ...(managerSession ? { managerSession } : {}),
                  assignments,
                  supervisedLeads,
                };
              }
            }
          } catch {
            /* Optional Git observations never affect supervision. */
          }
        }
        if (!isCurrent()) return;
        const candidates: {
          role: "lead" | "manager";
          session: string;
          target: string;
        }[] = [];
        if (contextStatus !== "unavailable" && snapshot) {
          for (const report of host.presentationReports(snapshot)) {
            if (
              report.compatibility === "incompatible" ||
              !report.availableActions?.length ||
              report.relationship === "assigned" ||
              (report.role !== "lead" && report.role !== "manager")
            )
              continue;
            const target = coordinatorTarget(report.role, report.lead);
            targets.set(report.lead, target);
            candidates.push({
              role: report.role,
              session: report.lead,
              target,
            });
          }
        }
        const content = host.formatContext(contextStatus === "unavailable" ? undefined : snapshot, {
          status: contextStatus,
          role: host.activeRole() === "manager" ? "manager" : "chief",
          targets,
          coreManager: !!observeCoreStaff,
          ...(git ? { git } : {}),
        });
        for (const candidate of candidates)
          if (content.split("\n").includes(`  target: ${candidate.target}`))
            rememberCoordinatorTarget(host.pi, ctx, candidate.role, candidate.session);
        if ((await host.latestMessageText(ctx)) === content) return;
        return { customType: host.contextType, content, display: false };
      } catch {
        // Automatic observation must not prevent a Chief or Manager run.
      }
    },
    setWidgetRender: (render: (() => void) | undefined) => {
      renderWidget = render;
    },
    setStatusWidgetMaxRows: (rows: number) => {
      statusWidgetMaxRows = rows;
      renderWidget?.();
    },
    registerWidget: (
      ctx: ExtensionContext,
      role: "chief" | "manager",
      owned?: typeof ownedAgents,
    ) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      ownedAgents = owned;
      try {
        const widgetGeneration = ++supervisionWidgetGeneration;
        const expectedGeneration = generation(ctx);
        widgetFocusInFlight = false;
        ctx.ui.setWidget("pi-herdsman-staff", (tui: any, theme: any) => {
          renderWidget = () => tui.requestRender();
          host.onActivityChange?.(() => renderWidget?.());
          return createSupervisionWidget(
            () => snapshot,
            () => status(ctx),
            role,
            theme,
            (intent) => {
              if (
                widgetFocusInFlight ||
                widgetGeneration !== supervisionWidgetGeneration ||
                generation(ctx) !== generationId ||
                status(ctx) !== "fresh"
              )
                return;
              if (
                intent.kind !== "session" &&
                !(intent.kind === "supervising-chief" && role === "manager")
              )
                return;
              const focusGeneration = generation(ctx);
              widgetFocusInFlight = true;
              const isCurrent = () =>
                widgetGeneration === supervisionWidgetGeneration &&
                uiContext === ctx &&
                host.activeRole() === role &&
                !host.state.roleSuspended &&
                (intent.kind === "session" || status(ctx) === "fresh") &&
                generation(ctx) === focusGeneration;
              void (
                intent.kind === "supervising-chief"
                  ? focusChief(ctx, isCurrent)
                  : focusLead(
                      ctx,
                      intent.sessionId,
                      intent.parentSessionId,
                      isCurrent,
                      intent.renderedIdentity,
                      intent.renderedParentIdentity,
                    )
              )
                .catch((error) => {
                  if (isCurrent()) ctx.ui.notify(String(error).replace(/^Error: /u, ""), "warning");
                })
                .finally(() => {
                  if (widgetGeneration === supervisionWidgetGeneration) widgetFocusInFlight = false;
                });
            },
            (work) => {
              const currentSnapshot = isProjectSnapshot(snapshot) ? snapshot : undefined;
              if (
                !currentSnapshot ||
                status(ctx) !== "fresh" ||
                !currentSnapshot.managerCheckoutPath ||
                !managerWidgetItems(
                  host.managerSupervisionItems(currentSnapshot),
                  currentSnapshot.managerWorkspaceId,
                )
                  .slice(0, statusWidgetMaxRows - 1)
                  .some(
                    (item) =>
                      item.kind === "work" &&
                      (item.work.status === "active" || item.work.status === "paused") &&
                      item.work.session === work.session &&
                      item.work.branch === work.branch &&
                      item.work.checkoutPath &&
                      item.work.checkoutPath === work.checkoutPath,
                  )
              )
                return undefined;
              const cached = gitSummaries.get(work.session);
              if (
                !cached ||
                cached.generation !== generation(ctx) ||
                cached.branch !== work.branch ||
                !work.checkoutPath ||
                cached.checkoutPath !== work.checkoutPath ||
                cached.managerCheckoutPath !== currentSnapshot.managerCheckoutPath
              )
                return undefined;
              return cached.summary;
            },
            owned && {
              getSnapshot: owned.getSnapshot,
              getFrame: () => animationFrame,
              onFocus: (intent) => {
                const isCurrent = () =>
                  widgetGeneration === supervisionWidgetGeneration &&
                  uiContext === ctx &&
                  generation(ctx) === expectedGeneration;
                if (widgetFocusInFlight || !isCurrent()) return;
                widgetFocusInFlight = true;
                void owned
                  .onFocus(intent, isCurrent)
                  .catch((error) => {
                    if (isCurrent())
                      ctx.ui.notify(String(error).replace(/^Error: /u, ""), "warning");
                  })
                  .finally(() => {
                    if (widgetGeneration === supervisionWidgetGeneration)
                      widgetFocusInFlight = false;
                  });
              },
            },
            () => statusWidgetMaxRows,
            () => {
              const cached = managerHeaderGit;
              const currentSnapshot = isProjectSnapshot(snapshot) ? snapshot : undefined;
              const lease = host.state.managerLease;
              return cached &&
                host.activeRole() === "manager" &&
                status(ctx) === "fresh" &&
                currentSnapshot?.managerCheckoutPath &&
                cached.generation === generation(ctx) &&
                cached.checkoutPath === currentSnapshot.managerCheckoutPath &&
                cached.repoKey === lease?.descriptor.repoKey
                ? cached.summary
                : undefined;
            },
            () => host.getLocalActivity?.(ctx) ?? "unknown",
          );
        });
      } catch {
        renderWidget = undefined;
        throw new Error("Unable to register the supervision widget");
      }
    },
    removeWidget: (ctx: ExtensionContext) => {
      cancelGitSampling();
      if (animationTimer) clearInterval(animationTimer);
      animationTimer = undefined;
      ownedAgents = undefined;
      supervisionWidgetGeneration++;
      widgetFocusInFlight = false;
      try {
        ctx.ui.setWidget("pi-herdsman-staff", undefined);
      } catch {
        // Widget teardown is best-effort during UI failure or shutdown.
      }
    },
    startPeriodic: (ctx: ExtensionContext) => {
      if (redrawTimer) clearInterval(redrawTimer);
      redrawTimer = undefined;
      uiContext = undefined;
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      uiContext = ctx;
      if (host.activeRole() === "manager") {
        redrawTimer = setInterval(() => {
          if (uiContext === ctx) renderWidget?.();
        }, 2000);
        redrawTimer.unref?.();
      }
    },
    invalidateWidget: () => {
      const snapshot = ownedAgents?.getSnapshot();
      const animate =
        snapshot &&
        !snapshot.stale &&
        !snapshot.unavailable &&
        snapshot.agents.some((agent) => agent.state === "working" || agent.state === "starting");
      if (animate && !animationTimer) {
        animationTimer = setInterval(() => {
          animationFrame++;
          renderWidget?.();
        }, 120);
        animationTimer.unref?.();
      } else if (!animate && animationTimer) {
        clearInterval(animationTimer);
        animationTimer = undefined;
      }
      renderWidget?.();
    },
    stopPeriodic: () => {
      cancelGitSampling();
      observationGeneration++;
      pendingObserved = undefined;
      uiContext = undefined;
      renderOverview = undefined;
      renderWidget = undefined;
      if (redrawTimer) clearInterval(redrawTimer);
      redrawTimer = undefined;
      if (animationTimer) clearInterval(animationTimer);
      animationTimer = undefined;
      ownedAgents = undefined;
    },
  };
}

export function createLeadHerdRunRuntime(host: LeadHerdRunHost) {
  let leadAgentStartedAt: number | undefined;
  let leadReportId: string | undefined;
  let herdRunStartedAt: number | undefined;
  let herdReportId: string | undefined;
  let leadSettled = true;
  let observation:
    | { outcome?: string; responseEntryId?: string; responseText?: string }
    | undefined;
  let lastSettledRun: { aborted: boolean; outcome?: string; summary?: string } | undefined;
  const publishProjectHandoff = async (
    ctx: ExtensionContext,
    message: string,
    reportId = herdReportId,
    kind?: ProjectMessage["kind"] | "herd_settlement" | "execution_cancelled" | "direct_response",
    createdAt = Date.now(),
    target?: "project" | "chief",
  ): Promise<boolean> => {
    if (host.localOnly) return false;
    const role = host.activeRole();
    if (kind === "execution_failure" && !reportId) return false;
    if (target === "project") {
      if (role !== "lead") return false;
      const assignment = await host.currentProjectAssignment(ctx);
      if (!assignment) return false;
      return !!(await host.publishProjectMessage(
        ctx,
        assignment,
        message,
        [],
        "herd_run",
        reportId,
        kind,
      ));
    }
    if (target === "chief") {
      if (kind !== "execution_failure" || role === "chief") return false;
      if (role === "lead" && (await host.currentProjectAssignment(ctx))) return false;
      return host.publishChiefFailure(ctx, message, reportId!, role, createdAt);
    }
    // A legacy report without a saved destination cannot be safely rerouted.
    return false;
  };
  let finishing: Promise<void> | undefined;
  let idleFinishing: Promise<void> | undefined;
  let requiredReportUnsent = false;
  const isLegacySyntheticFailure = (data: any) =>
    data?.phase === "report_pending" &&
    data.kind === "execution_failure" &&
    data.message ===
      "Lead execution outcome was not preserved across restoration; work remains unresolved.";
  const restoreExecutionEvidence = (entries: any[], sessionId: string) => {
    if (!herdReportId) {
      lastSettledRun = undefined;
      return;
    }
    const intents = new Map<string, any>();
    const receipts = new Set<string>();
    let execution:
      | { kind: "unknown" }
      | { kind: "completed"; summary: string }
      | { kind: "reported"; reportId: string } = { kind: "unknown" };
    for (const entry of entries) {
      const data = entry?.data;
      if (
        entry?.type !== "custom" ||
        entry.customType !== host.entryName ||
        data?.sessionId !== sessionId
      )
        continue;
      if (data.phase === "report_pending" && typeof data.reportId === "string") {
        if (isLegacySyntheticFailure(data)) continue;
        intents.set(data.reportId, data);
      } else if (data.phase === "report_sent" && typeof data.reportId === "string") {
        receipts.add(data.reportId);
      }
      if (data.reportId !== herdReportId && data.runReportId !== herdReportId) continue;
      if (data.phase === "lead_started" || data.phase === "lead_start_unpersisted") {
        execution = { kind: "unknown" };
      } else if (data.phase === "lead_settled") {
        const response = entries.find(
          (item) =>
            item?.type === "message" &&
            item.id === data.responseEntryId &&
            item.message?.role === "assistant" &&
            Array.isArray(item.message.content) &&
            item.message.content.every((part: any) => {
              if (part?.type === "text") return typeof part.text === "string";
              if (part?.type === "thinking") return typeof part.thinking === "string";
              if (part?.type === "image")
                return typeof part.data === "string" && typeof part.mimeType === "string";
              if (part?.type === "toolCall")
                return (
                  typeof part.id === "string" &&
                  typeof part.name === "string" &&
                  part.arguments !== null &&
                  typeof part.arguments === "object"
                );
              return false;
            }),
        );
        execution =
          data.reportId === herdReportId && response
            ? {
                kind: "completed",
                summary: contentText(response.message.content, "").trim(),
              }
            : { kind: "unknown" };
      } else if (
        data.phase === "report_pending" &&
        (data.runReportId === herdReportId || data.reportId === herdReportId) &&
        (data.kind === "execution_failure" ||
          data.kind === "execution_cancelled" ||
          data.kind === undefined) &&
        !isLegacySyntheticFailure(data)
      ) {
        execution = { kind: "reported", reportId: data.reportId };
      }
    }
    const unsent = [...intents.entries()].some(
      ([id, intent]) =>
        !receipts.has(id) &&
        (intent.runReportId === herdReportId || intent.reportId === herdReportId) &&
        intent.kind !== "successful_handoff" &&
        intent.kind !== "herd_settlement" &&
        !isLegacySyntheticFailure(intent),
    );
    requiredReportUnsent = unsent;
    if (execution.kind === "completed")
      lastSettledRun = {
        aborted: false,
        outcome: "completed",
        summary: execution.summary,
      };
    else if (execution.kind === "reported" && receipts.has(execution.reportId) && !unsent)
      lastSettledRun = { aborted: false, outcome: "reported" };
    else lastSettledRun = undefined;
  };
  const maybeFinish = (ctx: ExtensionContext): Promise<void> => {
    if (finishing) return finishing;
    if (
      herdRunStartedAt === undefined ||
      !leadSettled ||
      !lastSettledRun ||
      requiredReportUnsent ||
      (lastSettledRun.outcome !== "completed" &&
        lastSettledRun.outcome !== "reported" &&
        lastSettledRun.outcome !== "error" &&
        lastSettledRun.outcome !== "cancelled")
    )
      return Promise.resolve();
    const sessionId = ctx.sessionManager.getSessionId();
    if (!host.canFinalizeOwnedHerd(ctx, sessionId)) return Promise.resolve();
    const startedAt = herdRunStartedAt;
    const completedAt = Date.now();
    finishing = (async () => {
      try {
        const outcome = lastSettledRun;
        // Failed/cancelled herd runs are reported at settlement, before children
        // finish. Assigned projects require a completion handoff.
        if (outcome?.outcome === "completed" && !outcome.aborted) {
          const message = outcome.summary
            ? `Herd run settled.\n\n${outcome.summary}`
            : "Herd run settled without a verified Lead integration summary.";
          let reportMessage = message;
          let pending: any;
          const entries = ctx.sessionManager.getEntries() as any[];
          const managed = host.isManagedLead();
          if (managed) {
            const existing = entries.find(
              (entry) =>
                entry?.type === "custom" &&
                entry.customType === host.entryName &&
                entry.data?.sessionId === sessionId &&
                entry.data?.phase === "report_pending" &&
                !isLegacySyntheticFailure(entry.data) &&
                ((entry.data?.reportId === herdReportId &&
                  (entry.data?.kind === "successful_handoff" ||
                    entry.data?.kind === "herd_settlement" ||
                    entry.data?.kind === undefined)) ||
                  (entry.data?.runReportId === herdReportId &&
                    (entry.data?.kind === "successful_handoff" ||
                      entry.data?.kind === "herd_settlement"))),
            )?.data;
            pending = existing;
            reportMessage = pending?.message ?? message;
            if (!pending) {
              pending = {
                reportId: randomUUID(),
                runReportId: herdReportId,
                message: reportMessage,
                target: "project",
                kind: "herd_settlement",
              };
              host.pi.appendEntry(host.entryName, {
                phase: "report_pending",
                sessionId,
                startedAt,
                ...pending,
                message: reportMessage,
              });
            }
          }
          const delivered =
            pending &&
            entries.some(
              (entry) =>
                entry?.type === "custom" &&
                entry.customType === host.entryName &&
                entry.data?.sessionId === sessionId &&
                entry.data?.phase === "report_sent" &&
                entry.data?.reportId === pending.reportId,
            );
          const assignment =
            managed && !delivered
              ? pending
                ? pending.target === "project"
                  ? await host.currentProjectAssignment(ctx)
                  : undefined
                : await host.currentProjectAssignment(ctx)
              : undefined;
          if (managed && !assignment && !delivered) return;
          if (assignment) {
            const publicationKind = pending
              ? pending.kind === "successful_handoff"
                ? undefined
                : pending.kind
              : "herd_settlement";
            if (
              !delivered &&
              !(await host.publishProjectMessage(
                ctx,
                assignment,
                reportMessage,
                [],
                "herd_run",
                pending?.reportId ?? herdReportId,
                publicationKind,
              ))
            )
              return;
            if (!delivered)
              host.pi.appendEntry(host.entryName, {
                phase: "report_sent",
                sessionId,
                startedAt,
                reportId: pending?.reportId ?? herdReportId,
                ...(pending?.runReportId ? { runReportId: pending.runReportId } : {}),
                ...(publicationKind !== undefined ? { kind: publicationKind } : {}),
              });
          }
        } else if (outcome) {
          const entries = ctx.sessionManager.getEntries() as any[];
          const pending = entries.find(
            (entry) =>
              entry?.type === "custom" &&
              entry.customType === host.entryName &&
              entry.data?.sessionId === sessionId &&
              entry.data?.phase === "report_pending" &&
              entry.data?.runReportId === herdReportId &&
              !isLegacySyntheticFailure(entry.data),
          )?.data;
          if (pending) {
            const sent = entries.some(
              (entry) =>
                entry?.type === "custom" &&
                entry.customType === host.entryName &&
                entry.data?.sessionId === sessionId &&
                entry.data?.phase === "report_sent" &&
                entry.data?.reportId === pending.reportId,
            );
            if (!sent) {
              if (
                !(await publishProjectHandoff(
                  ctx,
                  pending.message,
                  pending.reportId,
                  pending.kind,
                  pending.createdAt,
                  pending.target,
                ))
              )
                return;
              host.pi.appendEntry(host.entryName, {
                phase: "report_sent",
                sessionId,
                startedAt: pending.startedAt,
                reportId: pending.reportId,
                runReportId: herdReportId,
                kind: pending.kind,
              });
            }
          }
        }
        host.pi.appendEntry(host.entryName, {
          phase: "finished",
          sessionId,
          startedAt,
          completedAt,
          reportId: herdReportId,
        });
        lastSettledRun = undefined;
        herdRunStartedAt = undefined;
        herdReportId = undefined;
        host.requestStatusRefresh();
        host.queueLeadPresentation(ctx);
      } catch (error) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
      }
    })().finally(() => {
      finishing = undefined;
    });
    return finishing;
  };
  const begin = (ctx: ExtensionContext): void => {
    // Root ownership is structural; only Lead-origin assignments start tracking.
    if (!host.isVerifiedActiveLead() || herdRunStartedAt !== undefined) return;
    const startedAt = leadAgentStartedAt ?? Date.now();
    herdRunStartedAt = startedAt;
    herdReportId = randomUUID();
    host.queueLeadPresentation(ctx);
    try {
      host.pi.appendEntry(host.entryName, {
        phase: "started",
        sessionId: ctx.sessionManager.getSessionId(),
        startedAt,
        reportId: herdReportId,
      });
    } catch (error) {
      host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
    }
    host.requestStatusRefresh();
  };
  const restorePendingReports = async (ctx: ExtensionContext, entries: unknown[]) => {
    const projectMessageKinds = new Set<string>([
      "supervisor_message",
      "direct_response",
      "herd_settlement",
      "execution_failure",
      "execution_cancelled",
    ]);
    const pending = new Map<
      string,
      {
        startedAt: number;
        message: string;
        kind?:
          | ProjectMessage["kind"]
          | "successful_handoff"
          | "herd_settlement"
          | "execution_cancelled"
          | "direct_response";
        createdAt: number;
        runReportId?: string;
        target?: "project" | "chief";
      }
    >();
    for (const entry of entries as any[]) {
      if (entry?.type !== "custom" || entry.customType !== host.entryName) continue;
      const data = entry.data;
      if (isLegacySyntheticFailure(data)) continue;
      if (
        data?.sessionId !== ctx.sessionManager.getSessionId() ||
        typeof data.reportId !== "string"
      )
        continue;
      if (data.phase === "report_pending" && typeof data.message === "string") {
        if (
          data.kind !== undefined &&
          data.kind !== "successful_handoff" &&
          (typeof data.kind !== "string" || !projectMessageKinds.has(data.kind))
        )
          throw new Error(`Unsupported persisted Lead report kind: ${String(data.kind)}`);
        const previous = pending.get(data.reportId);
        const createdAt =
          typeof data.createdAt === "number" && Number.isFinite(data.createdAt)
            ? data.createdAt
            : data.startedAt;
        if (
          previous &&
          (previous.message !== data.message ||
            previous.kind !== data.kind ||
            previous.createdAt !== createdAt ||
            previous.runReportId !== data.runReportId ||
            previous.target !== data.target)
        )
          throw new Error("Lead report identity conflicts with durable payload");
        pending.set(data.reportId, {
          startedAt: data.startedAt,
          message: data.message,
          kind: data.kind,
          createdAt,
          runReportId: data.runReportId,
          target: data.target === "project" || data.target === "chief" ? data.target : undefined,
        });
      }
      if (data.phase === "report_sent") pending.delete(data.reportId);
    }
    for (const [reportId, report] of pending) {
      if (
        await publishProjectHandoff(
          ctx,
          report.message,
          reportId,
          report.kind === "successful_handoff" ? undefined : report.kind,
          report.createdAt,
          report.target,
        )
      )
        host.pi.appendEntry(host.entryName, {
          phase: "report_sent",
          sessionId: ctx.sessionManager.getSessionId(),
          startedAt: report.startedAt,
          reportId,
          ...(report.runReportId ? { runReportId: report.runReportId } : {}),
          ...(report.kind !== undefined ? { kind: report.kind } : {}),
        });
    }
  };
  return {
    begin,
    maybeFinish,
    hasActiveTurn: () => leadAgentStartedAt !== undefined,
    agentStarted: (ctx?: ExtensionContext) => {
      leadAgentStartedAt = Date.now();
      leadReportId = randomUUID();
      observation = {};
      leadSettled = false;
      if (herdRunStartedAt !== undefined && ctx) {
        try {
          host.pi.appendEntry(host.entryName, {
            phase: "lead_started",
            sessionId: ctx.sessionManager.getSessionId(),
            reportId: herdReportId,
          });
        } catch (error) {
          lastSettledRun = { aborted: false, outcome: "unverified" };
          host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
          try {
            host.pi.appendEntry(host.entryName, {
              phase: "lead_start_unpersisted",
              sessionId: ctx.sessionManager.getSessionId(),
              reportId: leadReportId,
              runReportId: herdReportId,
            });
          } catch (markerError) {
            // If both journal writes fail, reload has no durable invalidation evidence.
            host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", markerError);
          }
        }
      }
    },
    turnEnd: (event: any) => {
      if (!observation || event?.message?.role !== "assistant") return;
      observation = {
        outcome: event.outcome,
        responseEntryId: event.messageEntryId,
        responseText: contentText(event.message.content, "").trim(),
      };
    },
    beforeSettle: (event: any) => {
      if (observation) observation.outcome = event?.outcome;
    },
    agentSettled: async (ctx: ExtensionContext, aborted: boolean) => {
      const turnStartedAt = leadAgentStartedAt;
      leadAgentStartedAt = undefined;
      const herdOwnsHandoff = herdRunStartedAt !== undefined;
      const current = observation;
      observation = undefined;
      const successful =
        !aborted && current?.outcome === "completed" && current.responseEntryId !== undefined;
      const summary = successful ? current.responseText : undefined;
      if (herdOwnsHandoff) lastSettledRun = { aborted, outcome: current?.outcome, summary };
      if (herdOwnsHandoff && successful) {
        try {
          host.pi.appendEntry(host.entryName, {
            phase: "lead_settled",
            sessionId: ctx.sessionManager.getSessionId(),
            reportId: herdReportId,
            responseEntryId: current.responseEntryId,
          });
        } catch (error) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
        }
      }
      leadSettled = true;
      if (host.localOnly) {
        if (herdOwnsHandoff && aborted) lastSettledRun = { aborted: true, outcome: "cancelled" };
        await maybeFinish(ctx);
        if (!herdOwnsHandoff) leadReportId = undefined;
        return;
      }
      if (!successful && !aborted && turnStartedAt !== undefined) {
        const reportCreatedAt = Date.now();
        const partial = current?.responseText?.slice(0, 1000);
        const detail = partial ? `\n\nPartial response (not completed):\n${partial}` : "";
        const message = `${current?.outcome === "error" ? "Lead model execution failed before completion." : "Lead execution settled without verified completion."}${detail}`;
        try {
          const target = host.activeRole() === "lead" && host.isManagedLead() ? "project" : "chief";
          host.pi.appendEntry(host.entryName, {
            phase: "report_pending",
            sessionId: ctx.sessionManager.getSessionId(),
            startedAt: turnStartedAt,
            reportId: leadReportId,
            ...(herdOwnsHandoff ? { runReportId: herdReportId } : {}),
            message,
            kind: "execution_failure",
            createdAt: reportCreatedAt,
            target,
          });
          const published = await publishProjectHandoff(
            ctx,
            message,
            leadReportId,
            "execution_failure",
            reportCreatedAt,
            target,
          );
          if (published)
            host.pi.appendEntry(host.entryName, {
              phase: "report_sent",
              sessionId: ctx.sessionManager.getSessionId(),
              startedAt: turnStartedAt,
              reportId: leadReportId,
              ...(herdOwnsHandoff ? { runReportId: herdReportId } : {}),
              kind: "execution_failure",
            });
          if (published && herdOwnsHandoff)
            lastSettledRun = { aborted: false, outcome: "reported" };
        } catch (error) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
        }
      } else if (aborted && turnStartedAt !== undefined) {
        if (herdOwnsHandoff) lastSettledRun = { aborted: true, outcome: "cancelled" };
        const reportCreatedAt = Date.now();
        const message = "Lead execution was cancelled before a completed response.";
        try {
          host.pi.appendEntry(host.entryName, {
            phase: "report_pending",
            sessionId: ctx.sessionManager.getSessionId(),
            startedAt: turnStartedAt,
            reportId: leadReportId,
            createdAt: reportCreatedAt,
            ...(herdOwnsHandoff ? { runReportId: herdReportId } : {}),
            message,
            kind: "execution_cancelled",
            target: "project",
          });
          if (
            await publishProjectHandoff(
              ctx,
              message,
              leadReportId,
              "execution_cancelled",
              reportCreatedAt,
              "project",
            )
          ) {
            host.pi.appendEntry(host.entryName, {
              phase: "report_sent",
              sessionId: ctx.sessionManager.getSessionId(),
              startedAt: turnStartedAt,
              reportId: leadReportId,
              ...(herdOwnsHandoff ? { runReportId: herdReportId } : {}),
              kind: "execution_cancelled",
            });
            if (herdOwnsHandoff) lastSettledRun = { aborted: true, outcome: "reported" };
          }
        } catch (error) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
        }
      } else if (
        !herdOwnsHandoff &&
        successful &&
        summary &&
        turnStartedAt !== undefined &&
        leadReportId
      ) {
        try {
          let pending: any;
          if (host.isManagedLead()) {
            const sessionId = ctx.sessionManager.getSessionId();
            pending = (ctx.sessionManager.getEntries() as any[]).find(
              (entry) =>
                entry?.type === "custom" &&
                entry.customType === host.entryName &&
                entry.data?.sessionId === sessionId &&
                entry.data?.phase === "report_pending" &&
                entry.data?.reportId === leadReportId,
            );
            if (!pending)
              host.pi.appendEntry(host.entryName, {
                phase: "report_pending",
                sessionId,
                startedAt: turnStartedAt,
                reportId: leadReportId,
                message: summary,
                kind: "direct_response",
                target: "project",
              });
          }
          const assignment =
            !host.isManagedLead() ||
            (ctx.sessionManager.getEntries() as any[]).some(
              (entry) =>
                entry?.type === "custom" &&
                entry.customType === host.entryName &&
                entry.data?.sessionId === ctx.sessionManager.getSessionId() &&
                entry.data?.phase === "report_pending" &&
                entry.data?.reportId === leadReportId &&
                entry.data?.target !== "project",
            )
              ? undefined
              : await host.currentProjectAssignment(ctx);
          if (assignment) {
            if (
              await host.publishProjectMessage(
                ctx,
                assignment,
                summary,
                [],
                "herd_run",
                leadReportId,
                pending ? pending.data?.kind : "direct_response",
              )
            )
              host.pi.appendEntry(host.entryName, {
                phase: "report_sent",
                sessionId: ctx.sessionManager.getSessionId(),
                startedAt: turnStartedAt,
                reportId: leadReportId,
                kind: pending ? pending.data?.kind : "direct_response",
              });
          }
        } catch (error) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
        }
      }
      await maybeFinish(ctx);
      if (!herdOwnsHandoff && turnStartedAt !== undefined) {
        leadReportId = undefined;
      }
    },
    restoreSession: (entries: unknown[], sessionId: string) => {
      leadAgentStartedAt = undefined;
      herdRunStartedAt = restoreHerdRunStartedAt(entries, sessionId, host.entryName);
      herdReportId = restoreHerdRunReportId(entries, sessionId, host.entryName);
      if (herdRunStartedAt !== undefined && !herdReportId) {
        herdReportId = randomUUID();
        host.pi.appendEntry(host.entryName, {
          phase: "started",
          sessionId,
          startedAt: herdRunStartedAt,
          reportId: herdReportId,
        });
      }
      restoreExecutionEvidence(entries as any[], sessionId);
    },
    finishIfIdle: (ctx: ExtensionContext) => {
      if (!ctx.isIdle() || idleFinishing) return;
      idleFinishing = (async () => {
        await restorePendingReports(ctx, ctx.sessionManager.getEntries());
        restoreExecutionEvidence(
          ctx.sessionManager.getEntries() as any[],
          ctx.sessionManager.getSessionId(),
        );
        if (herdRunStartedAt !== undefined) leadSettled = true;
        await maybeFinish(ctx);
      })()
        .catch((error) => host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error))
        .finally(() => {
          idleFinishing = undefined;
        });
    },
    startedAt: () => herdRunStartedAt,
    shutdown: () => {
      leadAgentStartedAt = undefined;
      herdRunStartedAt = undefined;
      herdReportId = undefined;
      leadReportId = undefined;
      observation = undefined;
      lastSettledRun = undefined;
      leadSettled = true;
    },
  };
}

function restoreHerdRunStartedAt(
  entries: readonly unknown[],
  sessionId: string,
  entryName: string,
): number | undefined {
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  let active: number | undefined;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as {
      type?: unknown;
      customType?: unknown;
      data?: unknown;
    };
    if (record.type !== "custom" || record.customType !== entryName) continue;
    if (!record.data || typeof record.data !== "object" || Array.isArray(record.data)) continue;
    const value = record.data as Record<string, unknown>;
    if (value.sessionId !== sessionId) continue;
    if (value.phase === "started" && valid(value.startedAt)) {
      if (active === undefined) active = value.startedAt;
      continue;
    }
    if (
      value.phase === "finished" &&
      valid(value.startedAt) &&
      valid(value.completedAt) &&
      value.completedAt >= value.startedAt &&
      active === value.startedAt
    )
      active = undefined;
  }
  return active;
}

function restoreHerdRunReportId(
  entries: readonly unknown[],
  sessionId: string,
  entryName: string,
): string | undefined {
  let reportId: string | undefined;
  for (const entry of entries as any[]) {
    if (entry?.type !== "custom" || entry.customType !== entryName) continue;
    const data = entry.data;
    if (data?.sessionId !== sessionId) continue;
    if (data.phase === "started" && typeof data.reportId === "string") reportId = data.reportId;
    if (data.phase === "finished") reportId = undefined;
  }
  return reportId;
}

export const activeLeadRole = (state: LeadRuntimeState): SessionRole =>
  state.chiefMode === "inactive" ? state.controllerRole : "chief";

function projectAssignmentInstruction(assignment: Pick<ProjectAssignment, "text">): string {
  return `${assignment.text}

Manager supervises project scope and assignment boundaries; you own technical
decisions and orchestration of execution. Herdsman automatically hands every completed
direct-work response to the Manager role while this assignment remains active. If no Manager is available,
the handoff remains pending until a Manager can receive it. After successfully
delegating or continuing managed Agent work, the herd run owns that handoff
until it settles; summarize outcome, validation, and important unresolved
points in your response.

Undelivered project handoffs survive Manager absence. Once delivered, they
are not automatically replayed to later Managers. Settlement is nonterminal; do not infer project closure from runtime state.`;
}

export function createLeadInboxRuntime(host: LeadInboxHost) {
  let chiefInboxTimer: ReturnType<typeof setTimeout> | undefined;
  let chiefInboxGeneration = 0;
  let chiefInboxAbortController: AbortController | undefined;
  const REMOTE_POLL_MS = 10_000;
  let nextRemoteReconciliation = 0;
  let remoteReconciliationInFlight = false;
  let currentSubmittedAt: Map<string, number> | undefined;
  let settledSubmissions = new Set<string>();
  let runInboxDrain:
    | ((ctx: ExtensionContext, phase?: DeliveryPhase, budget?: DeliveryBudget) => Promise<number>)
    | undefined;
  type ChiefStartPreflight = {
    sessionId: string;
    sessionGeneration: number;
    chiefModeGeneration: number;
  };
  const chiefStartPreflights: ChiefStartPreflight[] = [];
  const {
    leadRuntime,
    leadInstanceId: getLeadInstanceId,
    controllerScope,
    activeRole,
    supervisionRuntime,
    peerRuntime,
    pi,
    coordinationHealthy,
    appendDurableError,
    managerDiagnostic,
    authorizePeerRecord,
    peerContext,
    assertCurrentLeadCoordination,
    currentChiefAuthority,
    currentManager,
    currentWorktreeScope,
    worktreeGroupScope,
    readProjectAssignment,
    listManagerDescriptors,
    remoteChiefAgent,
    liveLead,
    livePeerLead,
    readLeadCoordinationState,
    runHerdr,
    sameRuntimeBuild,
    projectAssignmentInstruction,
    importResultBindings,
    resolvePeerResultBindings,
    describePeerResultConflicts,
    HERDSMAN_BUILD,
    formatRuntimeBuild,
    listChiefMessagePaths,
    chiefMessageQuarantined,
    prepareSupervisionMessage,
    isCurrentChief,
    drainCoordinationInbox,
    currentPeerPresenceValid,
    drainProjectMessages,
    basename,
    managerDiagnosticEnabled,
  } = host;
  const chiefStartPreflightHeld = (ctx: ExtensionContext): boolean => {
    if (leadRuntime.chiefMode !== "active") return false;
    const sessionId = ctx.sessionManager.getSessionId();
    return chiefStartPreflights.some(
      (preflight) =>
        preflight.sessionId === sessionId &&
        preflight.sessionGeneration === leadRuntime.sessionGeneration &&
        preflight.chiefModeGeneration === leadRuntime.chiefModeGeneration,
    );
  };
  const clearStartPreflight = (): void => {
    chiefStartPreflights.length = 0;
  };
  const consumeStartPreflight = (ctx: ExtensionContext): void => {
    if (!chiefStartPreflightHeld(ctx)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const index = chiefStartPreflights.findIndex(
      (preflight) =>
        preflight.sessionId === sessionId &&
        preflight.sessionGeneration === leadRuntime.sessionGeneration &&
        preflight.chiefModeGeneration === leadRuntime.chiefModeGeneration,
    );
    if (index >= 0) chiefStartPreflights.splice(index, 1);
  };
  const messageDelivered = (ctx: ExtensionContext, record: ChiefMessageRecord): boolean =>
    coordinationMessageDelivered(
      record,
      ctx.sessionManager.getSessionId(),
      ctx.sessionManager.getEntries(),
    );
  const projectAssignmentAuthorized = (authorized: boolean, reason: string): boolean => {
    managerDiagnostic("project_assignment_authorization", {
      outcome: authorized ? "authorized" : "rejected",
      reason,
    });
    return authorized;
  };
  const recordedManagerSender = (
    record: ChiefMessageRecord,
  ): ReturnType<typeof listManagerDescriptors>[number] | undefined => {
    const senders = listManagerDescriptors(supervisionRuntime()).filter(
      (manager) => manager.piSessionId === record.fromSessionId,
    );
    if (senders.length === 1) return senders[0];
    if (senders.length > 1) return undefined;
    // With no valid match, malformed descriptors make absence inconclusive.
    try {
      listManagerDescriptors(supervisionRuntime(), true);
    } catch (error) {
      throw new Error("Manager descriptor verification is temporarily unavailable", {
        cause: error,
      });
    }
    return undefined;
  };
  const authorizeChiefRecord = async (
    record: ChiefMessageRecord,
    ctx: ExtensionContext,
  ): Promise<boolean> => {
    const sameLiveLead = (current: HerdrRecord, original: HerdrRecord) =>
      current.workspace_id === original.workspace_id &&
      current.pane_id === original.pane_id &&
      current.tab_id === original.tab_id &&
      current.cwd === original.cwd;
    const sessionId = ctx.sessionManager.getSessionId();
    if (record.toSessionId !== sessionId) return false;
    if (
      record.exactBuildRequired &&
      (!record.build || !sameRuntimeBuild(record.build, HERDSMAN_BUILD))
    )
      return false;
    if (record.kind === "project_assignment") {
      if (
        (record.messagingProtocol !== undefined &&
          messagingProtocolIssue(HERDSMAN_BUILD, record)) ||
        !record.build ||
        !sameRuntimeBuild(record.build, HERDSMAN_BUILD)
      )
        return false;
      if (host.coreProjectInbox) return !!(await host.coreAssignedProject?.(ctx, record));
      const workspaceId = process.env.HERDR_WORKSPACE_ID;
      if (!workspaceId || record.toSessionId !== sessionId || record.leadSessionId !== sessionId)
        return projectAssignmentAuthorized(false, "target_or_workspace_mismatch");
      managerDiagnostic("project_assignment_scope_start");
      const scope = await worktreeGroupScope(pi, ctx, workspaceId, ctx.signal);
      managerDiagnostic("project_assignment_scope_complete");
      if (!scope.workspaceIds.includes(workspaceId))
        return projectAssignmentAuthorized(false, "workspace_scope_mismatch");
      const assignment = record.branch
        ? readProjectAssignment(supervisionRuntime(), scope.repoKey, record.branch)
        : undefined;
      if (!assignment || assignment.id !== sessionId || record.id !== assignment.id)
        return projectAssignmentAuthorized(false, "assignment_evidence_mismatch");
      managerDiagnostic("project_assignment_topology_start");
      const topology = await runHerdr(
        pi,
        ctx,
        ["worktree", "list", "--workspace", scope.primaryWorkspaceId],
        { signal: ctx.signal },
      );
      managerDiagnostic("project_assignment_topology_complete");
      if (
        topology?.source?.source_workspace_id !== scope.primaryWorkspaceId ||
        topology?.source?.repo_key !== scope.repoKey ||
        !Array.isArray(topology?.worktrees)
      )
        return projectAssignmentAuthorized(false, "worktree_topology_mismatch");
      managerDiagnostic("project_assignment_live_lead_start");
      const live = await liveLead(
        ctx,
        sessionId,
        ctx.sessionManager.getSessionFile(),
        "assignment",
      );
      managerDiagnostic("project_assignment_live_lead_complete");
      if (live.length !== 1) return projectAssignmentAuthorized(false, "live_lead_mismatch");
      const saved = readAssignmentSessionCheckout(assignment);
      if (saved.status === "conflict")
        return projectAssignmentAuthorized(false, "session_provenance_mismatch");
      const savedSessionCwd = saved.status === "verified" ? saved.cwd : undefined;
      if (!assignment.checkoutPath) {
        if (!savedSessionCwd)
          return projectAssignmentAuthorized(false, "session_provenance_unavailable");
        try {
          const common = await pi.exec(
            "git",
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            {
              cwd: savedSessionCwd,
              signal: ctx.signal,
              timeout: 10_000,
            },
          );
          if (
            common.code !== 0 ||
            common.killed ||
            common.stderr?.trim() ||
            !sameDirectory(String(common.stdout ?? "").trim(), assignment.repoKey)
          )
            return projectAssignmentAuthorized(false, "session_provenance_mismatch");
        } catch {
          return projectAssignmentAuthorized(false, "session_provenance_unavailable");
        }
      }
      const placement = resolveAssignmentCheckout(assignment, topology.worktrees, savedSessionCwd);
      if (placement.status !== "matched")
        return projectAssignmentAuthorized(false, "checkout_placement_mismatch");
      if (
        typeof live[0].cwd !== "string" ||
        !sameDirectory(live[0].cwd, placement.path) ||
        !scope.workspaceIds.includes(live[0].workspace_id) ||
        placement.worktree.open_workspace_id !== live[0].workspace_id
      )
        return projectAssignmentAuthorized(false, "workspace_placement_mismatch");
      return projectAssignmentAuthorized(true, "matched");
    }
    if (
      record.kind !== "chief_message" &&
      record.kind !== "manager_message" &&
      record.kind !== "lead_message"
    )
      return false;
    if (messagingProtocolIssue(HERDSMAN_BUILD, record)) return false;
    const crossBuild = !!record.build && !sameRuntimeBuild(record.build, HERDSMAN_BUILD);
    const supportsDelivery = (target: { messagingProtocol?: number } | undefined) =>
      !crossBuild || target?.messagingProtocol === MESSAGING_PROTOCOL;
    const matchesMessagingSender = (sender: { build?: RuntimeBuild; messagingProtocol?: number }) =>
      !!sender.build &&
      !!record.build &&
      sameRuntimeBuild(sender.build, record.build) &&
      (record.messagingProtocol === undefined ||
        sender.messagingProtocol === record.messagingProtocol) &&
      !messagingProtocolIssue(HERDSMAN_BUILD, sender);
    if (leadRuntime.chiefMode === "active") {
      const chief = await currentChiefAuthority(ctx, true);
      if (
        !chief ||
        !supportsDelivery(chief) ||
        (record.kind !== "manager_message" && record.leaseId !== chief.leaseId) ||
        record.leadSessionId !== record.fromSessionId
      )
        return false;
      if (record.kind === "lead_message") {
        const leads = await liveLead(ctx, record.fromSessionId, undefined, "message");
        if (leads.length !== 1) return false;
        const sender = leads[0];
        if (
          !verifiedOrdinaryLead(
            {
              sessionId: record.fromSessionId,
              workspaceId: sender.workspace_id,
              paneId: sender.pane_id,
              tabId: sender.tab_id,
            },
            globalProjectAssignmentSnapshot(),
          )
        )
          return false;
        let scope: Awaited<ReturnType<typeof worktreeGroupScope>> | undefined;
        try {
          scope = await worktreeGroupScope(pi, ctx, sender.workspace_id, ctx.signal);
        } catch (error) {
          if (!(
            error instanceof OperationError &&
            error.detail.details?.herdrCode === "not_git_worktree"
          ))
            throw error;
        }
        const state = readLeadCoordinationState(supervisionRuntime(), record.leadSessionId);
        const supervisor = await host.resolveEffectiveSupervisor(
          ctx,
          record.fromSessionId,
          sender.workspace_id,
          scope,
          "message",
        );
        return (
          !!state &&
          matchesMessagingSender(state) &&
          (state.role ?? "lead") === "lead" &&
          supervisor.kind === "chief" &&
          supervisor.chief.piSessionId === chief.piSessionId &&
          supervisor.chief.leaseId === chief.leaseId
        );
      }
      if (record.kind !== "manager_message") return false;
      const manager = recordedManagerSender(record);
      if (!manager) return false;
      if (record.leaseId !== manager.leaseId) return false;
      const managerState = readLeadCoordinationState(supervisionRuntime(), manager.piSessionId);
      if (!managerState) throw new Error("Manager coordination state is temporarily unavailable");
      if (
        managerState.role !== "manager" ||
        managerState.piSessionId !== manager.piSessionId ||
        !manager.build ||
        !managerState.build ||
        !matchesMessagingSender(manager) ||
        !sameRuntimeBuild(manager.build, managerState.build) ||
        !matchesMessagingSender(managerState)
      )
        return false;
      if (manager.nativeIdentity) return !!(await host.verifyCoreManager?.(ctx, manager));
      const placement = requireHerdrManagerPlacement(manager);
      if (!(await remoteChiefAgent(ctx, placement)))
        throw new Error("Manager live identity is temporarily unavailable");
      const scope = await worktreeGroupScope(pi, ctx, placement.workspaceId, ctx.signal);
      return scope.repoKey === manager.repoKey;
    }
    if (activeRole() === "manager" && !leadRuntime.roleSuspended) {
      if (!supportsDelivery(leadRuntime.managerLease?.descriptor)) return false;
      if (record.kind === "chief_message") {
        const chief = await currentChiefAuthority(ctx, false, true, "message");
        return (
          !!chief &&
          matchesMessagingSender(chief) &&
          chief.piSessionId === record.fromSessionId &&
          chief.leaseId === record.leaseId &&
          record.leadSessionId === sessionId
        );
      }
      const manager = await currentManager(ctx);
      if (
        !manager ||
        record.leaseId !== manager.leaseId ||
        record.kind !== "lead_message" ||
        record.leadSessionId !== record.fromSessionId
      )
        return false;
      const leads = await liveLead(ctx, record.fromSessionId, undefined, "message");
      if (
        leads.length !== 1 ||
        typeof leads[0].cwd !== "string" ||
        localLeadPresence(record.fromSessionId)?.sessionKind !== "ordinary"
      )
        return false;
      const lead = leads[0];
      const scope = await localRepositoryScope(
        pi,
        { ...ctx, cwd: lead.cwd },
        lead.workspace_id,
        ctx.signal,
      );
      const supervisor = await host.resolveEffectiveSupervisor(
        ctx,
        record.fromSessionId,
        lead.workspace_id,
        scope,
        "message",
      );
      const [refreshedManager, currentLeads] = await Promise.all([
        host.currentManager(ctx),
        liveLead(ctx, record.fromSessionId, undefined, "message"),
      ]);
      const state = readLeadCoordinationState(supervisionRuntime(), record.leadSessionId);
      return (
        !!refreshedManager &&
        refreshedManager.piSessionId === manager.piSessionId &&
        refreshedManager.leaseId === manager.leaseId &&
        refreshedManager.repoKey === manager.repoKey &&
        currentLeads.length === 1 &&
        sameLiveLead(currentLeads[0], lead) &&
        supervisor.kind === "manager" &&
        supervisor.manager.piSessionId === manager.piSessionId &&
        supervisor.manager.leaseId === manager.leaseId &&
        scope.repoKey === manager.repoKey &&
        !!state &&
        matchesMessagingSender(state) &&
        (state.role ?? "lead") === "lead"
      );
    }
    if (activeRole() !== "lead" || leadRuntime.roleSuspended) return false;
    if (record.kind === "chief_message") {
      if (readSessionKind(ctx.sessionManager.getEntries(), sessionId)?.kind !== "ordinary")
        return false;
      const chief = await currentChiefAuthority(ctx, false, true, "message");
      const workspaceId = host.workspaceId();
      if (!workspaceId) return false;
      let localScope: Awaited<ReturnType<typeof localRepositoryScope>> | undefined;
      try {
        localScope = await localRepositoryScope(pi, ctx, workspaceId, ctx.signal);
      } catch (error) {
        if (!(
          error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree"
        ))
          throw error;
      }
      const supervisor = await host.resolveEffectiveSupervisor(
        ctx,
        sessionId,
        workspaceId,
        localScope,
        "message",
      );
      let currentLocalScope = localScope;
      if (localScope) {
        currentLocalScope = await localRepositoryScope(pi, ctx, workspaceId, ctx.signal);
        if (
          currentLocalScope.repoKey !== localScope.repoKey ||
          currentLocalScope.checkoutPath !== localScope.checkoutPath
        )
          return false;
      }
      const currentChief = await currentChiefAuthority(ctx, false, true, "message");
      if (host.workspaceId() !== workspaceId || ctx.sessionManager.getSessionId() !== sessionId)
        return false;
      const state = readLeadCoordinationState(supervisionRuntime(), sessionId);
      return (
        !!chief &&
        !!currentChief &&
        matchesMessagingSender(currentChief) &&
        currentChief.piSessionId === chief.piSessionId &&
        currentChief.leaseId === chief.leaseId &&
        (!localScope || !!currentLocalScope) &&
        supervisor.kind === "chief" &&
        supervisor.chief.piSessionId === chief.piSessionId &&
        supervisor.chief.leaseId === chief.leaseId &&
        !!state &&
        supportsDelivery(state) &&
        chief.piSessionId === record.fromSessionId &&
        chief.leaseId === record.leaseId &&
        record.leadSessionId === sessionId
      );
    }
    if (record.kind !== "manager_message") return false;
    const manager = recordedManagerSender(record);
    if (!manager) return false;
    if (record.leaseId !== manager.leaseId || record.leadSessionId !== sessionId) return false;
    const managerState = readLeadCoordinationState(supervisionRuntime(), manager.piSessionId);
    if (!managerState) throw new Error("Manager coordination state is temporarily unavailable");
    if (
      managerState.role !== "manager" ||
      managerState.piSessionId !== manager.piSessionId ||
      !manager.build ||
      !managerState.build ||
      !matchesMessagingSender(manager) ||
      !sameRuntimeBuild(manager.build, managerState.build) ||
      !matchesMessagingSender(managerState)
    )
      return false;
    const placement = requireHerdrManagerPlacement(manager);
    if (!(await remoteChiefAgent(ctx, placement)))
      throw new Error("Manager live identity is temporarily unavailable");
    const workspaceId = host.workspaceId();
    if (!workspaceId) throw new Error("Project scope cannot be verified");
    const localScope = await localRepositoryScope(pi, ctx, workspaceId, ctx.signal);
    if (localScope.repoKey !== manager.repoKey) return false;
    const assignment = host.projectAssignmentForScope(localScope, sessionId);
    if (assignment) {
      if (assignment.branch !== record.branch) return false;
    } else {
      const supervisor = host.managerForScope(localScope);
      if (
        !supervisor ||
        supervisor.piSessionId !== manager.piSessionId ||
        supervisor.leaseId !== manager.leaseId ||
        record.branch !== undefined
      )
        return false;
    }
    let state: ReturnType<typeof readLeadCoordinationState>;
    try {
      state = readLeadCoordinationState(supervisionRuntime(), sessionId);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (
        cause instanceof SyntaxError ||
        (cause instanceof Error &&
          ["invalid lead state", "lead state too large"].includes(cause.message))
      )
        return false;
      throw error;
    }
    if (!state) throw new Error("Lead coordination state is temporarily unavailable");
    return (
      (state.role ?? "lead") === "lead" &&
      supportsDelivery(state) &&
      record.leaseId === manager.leaseId &&
      record.fromSessionId === manager.piSessionId &&
      record.leadSessionId === sessionId &&
      record.kind === "manager_message"
    );
  };
  const cleanupManagedPeerInbox = async (ctx: ExtensionContext): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    const identity = readSessionKind(ctx.sessionManager.getEntries(), sessionId);
    if (!identity || identity.kind !== "managed") return;
    try {
      const scope = await currentWorktreeScope(ctx);
      if (
        sessionId !== ctx.sessionManager.getSessionId() ||
        !scope ||
        scope.repoKey === identity.repoKey
      )
        return;
      for (const path of listChiefMessagePaths(peerRuntime(), sessionId)) {
        let record: ChiefMessageRecord;
        try {
          record = readChiefMessage(path);
        } catch {
          continue;
        }
        if (
          record.kind === "peer_message" &&
          readPeerPolicy().local &&
          record.toSessionId === sessionId &&
          sessionId === ctx.sessionManager.getSessionId()
        )
          removeChiefMessage(peerRuntime(), sessionId, record.id, record);
      }
    } catch {
      // Incomplete topology or inbox evidence must leave durable messages queued.
    }
  };
  const startChiefInbox = (ctx: ExtensionContext): void => {
    runInboxDrain = undefined;
    const generation = ++chiefInboxGeneration;
    const socket = process.env.HERDR_SOCKET_PATH;
    if (!socket && !host.coreProjectInbox) return;
    const runtime = supervisionRuntime(socket);
    const peerInboxRuntime = host.coreProjectInbox ? runtime : peerRuntime();
    const isCurrent = (): boolean =>
      generation === chiefInboxGeneration && !chiefInboxAbortController?.signal.aborted;
    if (chiefInboxTimer) clearTimeout(chiefInboxTimer);
    const transactions = new Map<
      string,
      {
        id: string;
        record: ChiefMessageRecord;
        generation: number;
        managerGeneration: number;
        sessionId: string;
        instanceId: string;
        role: typeof leadRuntime.chiefMode;
        signal: AbortSignal | undefined;
      }
    >();
    const submittedAt = new Map<string, number>();
    currentSubmittedAt = submittedAt;
    settledSubmissions = new Set();
    // ponytail: process-local duplicate suppression; a crash before Pi
    // persists the receipt may replay once. Durable exactly-once
    // delivery would require a Pi-owned transactional acknowledgment.
    const revalidateTransaction = (token: unknown, phase: string): void => {
      if (
        token === null ||
        typeof token !== "object" ||
        !("generation" in token) ||
        typeof token.generation !== "number" ||
        !("id" in token) ||
        typeof token.id !== "string" ||
        !("record" in token) ||
        typeof token.record !== "object" ||
        token.record === null ||
        !("id" in token.record) ||
        token.record.id !== token.id ||
        !("sessionId" in token) ||
        typeof token.sessionId !== "string" ||
        !("instanceId" in token) ||
        typeof token.instanceId !== "string" ||
        !("role" in token) ||
        (token.role !== "active" && token.role !== "inactive" && token.role !== "suspended") ||
        !("signal" in token)
      )
        throw new Error(`Stale inbox transaction (${phase})`);
      const stored = transactions.get(token.id);
      if (!stored || stored !== token || stored.record !== token.record)
        throw new Error(`Stale inbox transaction (${phase})`);
      if (
        host.executionDeliveryBlocked?.() ||
        stored.generation !== chiefInboxGeneration ||
        stored.managerGeneration !== leadRuntime.managerModeGeneration ||
        stored.sessionId !== ctx.sessionManager.getSessionId() ||
        stored.instanceId !== getLeadInstanceId() ||
        chiefInboxAbortController?.signal.aborted ||
        chiefInboxAbortController?.signal !== stored.signal ||
        leadRuntime.chiefMode !== stored.role ||
        (stored.role === "active" && chiefStartPreflightHeld(ctx)) ||
        (stored.role === "inactive" &&
          (!coordinationHealthy() || (leadRuntime.roleSuspended && activeRole() !== "manager")))
      ) {
        throw new Error(`Stale inbox transaction (${phase})`);
      }
      if (stored.role === "inactive" && activeRole() !== "manager")
        assertCurrentLeadCoordination(ctx);
    };
    const inboxOptions = (
      verifyLease: boolean,
      inboxRuntime = runtime,
      phase?: DeliveryPhase,
      budget?: DeliveryBudget,
    ) => {
      if (!isCurrent()) throw new Error("Stale inbox transaction (options)");
      return {
        runtime: inboxRuntime,
        sessionId: ctx.sessionManager.getSessionId(),
        signal: chiefInboxAbortController?.signal,
        cleanupError: (error: unknown) => {
          managerDiagnostic("inbox_catch", { category: "cleanup" });
          appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
        },
        deliveryMode: async (record: ChiefMessageRecord) => {
          if (
            host.coreProjectInbox &&
            record.kind !== "project_assignment" &&
            !(activeRole() === "chief" && record.kind === "manager_message") &&
            !(activeRole() === "manager" && record.kind === "chief_message")
          )
            return undefined;
          const attempted = submittedAt.get(record.id);
          if (attempted !== undefined && !messageDelivered(ctx, record)) {
            const elapsed = Date.now() - attempted;
            const settled = settledSubmissions.has(record.id);
            // Pi may fail before agent_settled; wait 30s before a quiet retry.
            if (!ctx.isIdle() || ctx.hasPendingMessages() || elapsed < (settled ? 1_000 : 30_000))
              return undefined;
          }
          const role = activeRole();
          if (phase === "turn") {
            if (
              role === "lead" &&
              record.kind === "manager_message" &&
              (await authorizeChiefRecord(record, ctx))
            )
              return "steer";
            if ((role === "lead" || role === "manager") && record.kind === "chief_message")
              return "steer";
            return undefined;
          }
          if (role === "lead" && record.kind === "manager_message") {
            let authorized: boolean;
            try {
              authorized = await authorizeChiefRecord(record, ctx);
            } catch {
              return undefined;
            }
            if (!authorized) return "followUp";
            if (!phase && !ctx.isIdle()) return undefined;
            return "steer";
          }
          const supervisorDownlink =
            (role === "lead" && record.kind === "chief_message") ||
            (role === "manager" && record.kind === "chief_message");

          if (supervisorDownlink && phase !== "settle") {
            if (!phase && !ctx.isIdle()) return undefined;
            return "steer";
          }
          return phase === "settle" || phase === "startup" || ctx.isIdle() ? "followUp" : undefined;
        },
        senderTarget: (record: ChiefMessageRecord) => {
          if (record.kind === "peer_message") {
            const originRole = peerMessageOriginRole(record);
            if (!originRole || peerMessageRecipientRole(record) !== activeRole())
              throw new Error("Peer sender role is unavailable for delivery");
            return rememberCoordinatorTarget(pi, ctx, originRole, record.fromSessionId);
          }
          if (record.kind === "manager_message" && activeRole() === "chief")
            return rememberCoordinatorTarget(pi, ctx, "manager", record.fromSessionId);
          if (
            record.kind === "lead_message" &&
            (activeRole() === "chief" || activeRole() === "manager")
          )
            return rememberCoordinatorTarget(pi, ctx, "lead", record.fromSessionId);
          return undefined;
        },
        isDelivered: (id: string) => {
          const record = transactions.get(id)?.record;
          return record ? messageDelivered(ctx, record) : false;
        },
        isAuthorized: async (record: ChiefMessageRecord) => {
          if (record.kind === "peer_message") return authorizePeerRecord(record, ctx);
          try {
            if (
              verifyLease &&
              (!host.coreProjectInbox || record.kind !== "project_assignment") &&
              !(
                record.kind === "manager_message" &&
                (activeRole() === "lead" || activeRole() === "chief")
              )
            ) {
              const managerDownlink = activeRole() === "manager" && record.kind === "chief_message";
              const chief =
                activeRole() === "chief" || managerDownlink
                  ? await currentChiefAuthority(
                      ctx,
                      false,
                      true,
                      managerDownlink && !record.exactBuildRequired ? "message" : "strict",
                    )
                  : await currentManager(ctx);
              if (!chief) throw new Error("Supervisor lease could not be verified");
              if (record.toSessionId !== ctx.sessionManager.getSessionId())
                return record.kind === "project_assignment"
                  ? projectAssignmentAuthorized(false, "target_or_workspace_mismatch")
                  : false;
              if (record.leaseId !== chief.leaseId)
                return record.kind === "project_assignment"
                  ? projectAssignmentAuthorized(false, "lease_mismatch")
                  : false;
            }
            return await authorizeChiefRecord(record, ctx);
          } catch (error) {
            managerDiagnostic("inbox_catch", { category: "authorization" });
            if (record.kind === "project_assignment")
              managerDiagnostic("project_assignment_authorization", {
                outcome: "error",
                reason: "authorization_exception",
              });
            throw error;
          }
        },
        sendMessage: async (
          message: Parameters<ChiefInboxDrainOptions["sendMessage"]>[0],
          options: Parameters<ChiefInboxDrainOptions["sendMessage"]>[1],
          record: ChiefMessageRecord,
        ) => {
          const transaction = transactions.get(record.id);
          let reservedContent: string | undefined;
          const projectAssignment =
            typeof message === "object" &&
            message !== null &&
            "customType" in message &&
            message.customType === "pi-herdsman-project_assignment";
          try {
            let payload = message;
            let resultBindings = record.resultBindings;
            if (record.kind === "project_assignment") {
              const workspaceId = process.env.HERDR_WORKSPACE_ID;
              const assignment = host.coreProjectInbox
                ? await host.coreAssignedProject?.(ctx, record)
                : workspaceId && record.branch
                  ? readProjectAssignment(
                      supervisionRuntime(),
                      (await worktreeGroupScope(pi, ctx, workspaceId, ctx.signal)).repoKey,
                      record.branch,
                    )
                  : undefined;
              if (
                !assignment ||
                assignment.id !== ctx.sessionManager.getSessionId() ||
                record.id !== assignment.id
              )
                throw new Error("Project assignment changed before delivery");
              revalidateTransaction(transaction, "before-assignment-presentation");
              syncAutomaticSessionName(pi, ctx, `Lead · ${assignment.branch}`);
              resultBindings = assignment.resultBindings;
              payload = {
                ...message,
                content:
                  `Project assignment for branch ${assignment.branch}:\n\n` +
                  projectAssignmentInstruction(assignment),
              };
            }
            if (
              typeof message === "object" &&
              message !== null &&
              (record.kind === "chief_message" ||
                record.kind === "manager_message" ||
                record.kind === "lead_message")
            ) {
              const toRole = activeRole();
              let sender: CoordinatorPresence | undefined;
              let recipient: CoordinatorPresence | undefined;
              try {
                [sender, recipient] = await Promise.all([
                  livePeerLead(ctx, record.fromSessionId),
                  livePeerLead(ctx, record.toSessionId),
                ]);
              } catch {
                // Presentation metadata is best-effort; delivery remains authoritative.
              }
              const peerDisplayName = (peer: CoordinatorPresence | undefined): string | undefined =>
                peer?.name?.trim() ||
                peer?.workspaceLabel?.trim() ||
                peer?.repo?.trim() ||
                peer?.branch?.trim();
              const fromDisplayName = peerDisplayName(sender);
              let toDisplayName = peerDisplayName(recipient);
              if (!toDisplayName && toRole !== "chief") {
                try {
                  toDisplayName =
                    pi.getSessionName()?.trim() || ctx.sessionManager.getSessionName()?.trim();
                } catch {
                  // Session names are optional presentation metadata.
                }
              }
              payload = {
                ...message,
                details: {
                  ...message.details,
                  toRole,
                  ...(fromDisplayName ? { fromDisplayName } : {}),
                  ...(toDisplayName ? { toDisplayName } : {}),
                },
              };
            }
            if (
              record.kind === "chief_message" ||
              record.kind === "manager_message" ||
              record.kind === "lead_message"
            ) {
              // Presentation lookups above may yield; authorize again at the
              // submission boundary so changed relationships cannot deliver.
              if (!(await authorizeChiefRecord(record, ctx)))
                throw new Error("Coordination authority changed before delivery");
            }
            if (messageDelivered(ctx, record)) return;
            if (record.kind === "peer_message" && !(await authorizePeerRecord(record, ctx)))
              throw new Error("Peer eligibility changed before delivery");
            if (phase) options = { ...options, triggerTurn: false };
            const reservePayload = (): void => {
              if (!phase || !budget || typeof payload.content !== "string") return;
              if (!includeFanInMessage(budget, payload.content))
                throw new Error("Recipient fan-in budget exhausted");
              reservedContent = payload.content;
            };
            let result: void | Promise<void>;
            try {
              if (record.kind === "peer_message") {
                const recipient = await livePeerLead(ctx, record.toSessionId);
                const source = record.peerSource;
                if (!recipient || !source)
                  throw new Error("Peer eligibility changed before delivery");
                const remoteOrdinarySource =
                  source.role === "lead" &&
                  "remoteOrdinary" in source &&
                  source.remoteOrdinary === true;
                const localSource =
                  source.role === "lead" && "remoteOrdinary" in source ? undefined : source;
                const assignmentSnapshot =
                  source.role === "lead" ? globalProjectAssignmentSnapshot() : undefined;
                const recipientManaged =
                  (assignmentSnapshot?.get(recipient.piSessionId)?.length ?? 0) > 0;
                const originRole = peerMessageOriginRole(record);
                const expectedRecipientRole = peerMessageRecipientRole(record);
                const recipientContext = await peerContext(
                  recipient,
                  ctx,
                  assignmentSnapshot,
                  localSource?.role === "lead" && (localSource.managed || recipientManaged),
                  originRole,
                );
                const mixedPeer =
                  !!originRole && !!expectedRecipientRole && originRole !== expectedRecipientRole;
                if (!originRole || !expectedRecipientRole || expectedRecipientRole !== activeRole())
                  throw new Error("Peer eligibility changed before delivery");
                if (mixedPeer) {
                  // The coordinator authorization re-resolves both endpoints'
                  // applicable facts (enriched sender when live, retained
                  // authorized source when the accepted sender is offline,
                  // and current recipient eligibility) before delivery.
                  if (!recipientContext || !(await authorizePeerRecord(record, ctx)))
                    throw new Error("Peer eligibility changed before delivery");
                } else if (
                  !recipientContext ||
                  (remoteOrdinarySource
                    ? recipientContext.role !== "lead" ||
                      !isRemoteOrdinaryLead(recipient, assignmentSnapshot!)
                    : !localSource || !canMessagePeer(localSource, recipientContext))
                )
                  throw new Error("Peer eligibility changed before delivery");
                if (!(await currentPeerPresenceValid(ctx)))
                  throw new Error("Peer presence is unavailable before delivery");
                const peerBindings = resolvePeerResultBindings(ctx, resultBindings ?? []);
                resultBindings = peerBindings.bindings;
                if (
                  peerBindings.conflicts.length &&
                  typeof payload === "object" &&
                  payload !== null &&
                  "content" in payload &&
                  typeof payload.content === "string"
                )
                  payload = {
                    ...payload,
                    content: payload.content + describePeerResultConflicts(peerBindings.conflicts),
                  };
                let submitted: void | Promise<void> = undefined;
                // Synchronous submit-time re-resolution under the assignment
                // authority lock: recipient eligibility is proven again from
                // the re-read presence and fresh snapshot, never from the
                // pre-lock enriched flag alone. A live sender must still
                // match the retained generation and resolve independently /
                // actively; an offline accepted sender falls back to the
                // retained authorized source plus assignment snapshot.
                const mixedSubmitCurrent = (
                  current: CoordinatorPresence,
                  snapshot?: Map<string, import("./supervision.ts").GlobalProjectAssignment[]>,
                ): boolean => {
                  if (!snapshot || !recipientContext || !originRole || !expectedRecipientRole)
                    return false;
                  let senderCurrent: CoordinatorPresence | undefined;
                  try {
                    senderCurrent = readPeerLeadRecord(peerRuntime(), record.fromSessionId);
                  } catch {
                    senderCurrent = undefined;
                  }
                  if (
                    !remoteOrdinarySource &&
                    senderCurrent &&
                    ((senderCurrent.role ?? "lead") !== originRole ||
                      senderCurrent.claim.id !== record.leaseId)
                  )
                    return false;
                  // The shared synchronous delivery decision: same binding
                  // check as authorization (incoming request and pulled
                  // one-way reply), endpoint eligibility re-resolved from
                  // the re-read presences and fresh snapshot. Generation
                  // authority for the recipient is checked by the caller
                  // alongside this; topologies resolve from generation-bound
                  // provenance whose equality the caller asserts.
                  return peerDeliveryEligibleSync({
                    record,
                    recipient: current,
                    sender: remoteOrdinarySource ? undefined : senderCurrent,
                    assignments: snapshot,
                    correspondenceBound: remoteOrdinarySource
                      ? listPeerCorrespondences().some((item) =>
                          peerCorrespondenceBindsDelivery(item, {
                            fromSessionId: record.fromSessionId,
                            toSessionId: record.toSessionId,
                            messagingProtocol: record.messagingProtocol,
                            originRole,
                            recipientRole: expectedRecipientRole,
                          }),
                        )
                      : false,
                    managerLeaseDescriptor:
                      recipientContext.role === "manager"
                        ? leadRuntime.managerLease?.descriptor
                        : undefined,
                  });
                };
                const submit = (
                  snapshot?: Map<string, import("./supervision.ts").GlobalProjectAssignment[]>,
                ) => {
                  const current = readPeerLeadRecord(peerRuntime(), recipient.piSessionId);
                  const matches = snapshot?.get(recipient.piSessionId) ?? [];
                  const assignment = matches[0];
                  const contextCurrent = mixedPeer
                    ? !!snapshot &&
                      matches.length <= 1 &&
                      (recipientContext.role === "manager"
                        ? matches.length === 0
                        : !!matches.length === recipientContext.managed &&
                          (!assignment ||
                            (!!recipientContext.group &&
                              assignment.assignment.repoKey === recipientContext.group.repoKey &&
                              assignment.socketHash ===
                                createHash("sha256").update(recipient.socket).digest("hex"))))
                    : recipientContext.role === "manager"
                      ? !snapshot
                      : !!snapshot &&
                        matches.length <= 1 &&
                        !!matches.length === recipientContext.managed &&
                        (!assignment ||
                          (!!recipientContext.group &&
                            assignment.assignment.repoKey === recipientContext.group.repoKey &&
                            assignment.socketHash ===
                              createHash("sha256").update(recipient.socket).digest("hex")));
                  if (
                    !current ||
                    !samePeerLeadAuthority(current, recipient) ||
                    current.group?.repoKey !== recipient.group?.repoKey ||
                    current.group?.primaryWorkspaceId !== recipient.group?.primaryWorkspaceId ||
                    !contextCurrent ||
                    (mixedPeer
                      ? !mixedSubmitCurrent(current, snapshot)
                      : remoteOrdinarySource
                        ? recipientContext.role !== "lead" ||
                          !snapshot ||
                          !isRemoteOrdinaryLead(current, snapshot)
                        : !localSource || !canMessagePeer(localSource, recipientContext))
                  )
                    throw new Error("Peer eligibility changed before delivery");
                  if (!readPeerPolicy().local)
                    throw new Error("Peer communication is disabled in Herdsman settings");
                  revalidateTransaction(transaction, "at-submission");
                  importResultBindings(pi, ctx, resultBindings, record.kind);
                  reservePayload();
                  submitted = pi.sendMessage(payload, options);
                };
                if (source.role === "manager" && recipientContext.role === "manager") submit();
                else withProjectAssignmentAuthority(submit);
                result = submitted;
              } else {
                revalidateTransaction(transaction, "at-submission");
                importResultBindings(pi, ctx, resultBindings, record.kind);
                reservePayload();
                result = pi.sendMessage(payload, options);
              }
            } catch (error) {
              submittedAt.delete(record.id);
              settledSubmissions.delete(record.id);
              throw error;
            }
            submittedAt.set(record.id, Date.now());
            settledSubmissions.delete(record.id);
            if (projectAssignment)
              managerDiagnostic("project_assignment_send", {
                outcome: "resolved",
                triggerTurn: options?.triggerTurn === true,
              });
            await result;
            if (projectAssignment) {
              try {
                host.assignmentDelivered?.(ctx);
              } catch (error) {
                try {
                  appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
                } catch {
                  // Presentation and diagnostic failures cannot undo delivery.
                }
              }
            }
            return;
          } catch (error) {
            if (reservedContent && budget) releaseFanInMessage(budget, reservedContent);
            managerDiagnostic("inbox_catch", { category: "send" });
            if (projectAssignment)
              managerDiagnostic("project_assignment_send", {
                outcome: "rejected",
                triggerTurn: options?.triggerTurn === true,
              });
            throw error;
          }
        },
        transaction: {
          begin: (record: ChiefMessageRecord) => {
            if (transactions.has(record.id))
              throw new Error("Inbox record already has an active drain");
            const token = {
              id: record.id,
              record,
              generation,
              managerGeneration: leadRuntime.managerModeGeneration,
              sessionId: ctx.sessionManager.getSessionId(),
              instanceId: getLeadInstanceId(),
              role: leadRuntime.chiefMode,
              signal: chiefInboxAbortController?.signal,
            };
            transactions.set(record.id, token);
            return token;
          },
          revalidate: (token: unknown, phase: string) => {
            try {
              revalidateTransaction(token, phase);
            } catch (error) {
              managerDiagnostic("inbox_catch", { category: "transaction" });
              throw error;
            }
          },
          clear: (token: unknown) => {
            for (const [id, value] of transactions)
              if (value === token) {
                transactions.delete(id);
              }
          },
        },
        isPeerDeliveryEnabled: () => readPeerPolicy().local,
        forceNonTriggering: !!phase,
        maxDeliveries: budget
          ? Math.max(0, COORDINATION_INBOX_SCAN_LIMIT - budget.count)
          : undefined,
        accepted: async (record: ChiefMessageRecord) => {
          if (record.kind === "peer_message") writePeerDeliveryReceipt(peerInboxRuntime, record);
          submittedAt.delete(record.id);
          settledSubmissions.delete(record.id);
        },
        rejected: (record: ChiefMessageRecord) => {
          submittedAt.delete(record.id);
          settledSubmissions.delete(record.id);
          if (!record.build || !sameRuntimeBuild(record.build, HERDSMAN_BUILD))
            ctx.ui.notify(
              record.build
                ? `Rejected Pi Herdsman coordination from ${formatRuntimeBuild(record.build)}; local build is ${formatRuntimeBuild(HERDSMAN_BUILD)}. Restart the stale Pi session.`
                : "Rejected coordination from a Pi Herdsman runtime without build identity. Restart the stale Pi session.",
              "error",
            );
          void record;
        },
      };
    };
    const drainInbox = async (
      initial = false,
      phase?: DeliveryPhase,
      budget?: DeliveryBudget,
    ): Promise<number> => {
      if (initial) managerDiagnostic("initial_inbox_drain_start");
      const sessionId = ctx.sessionManager.getSessionId();
      const complete = (count: number): number => {
        managerDiagnostic("inbox_drain_complete", {
          count: Math.min(count, 1000),
          sessionStable: sessionId === ctx.sessionManager.getSessionId(),
        });
        return count;
      };
      const held = chiefStartPreflightHeld(ctx);
      managerDiagnostic("inbox_preflight", { reason: held ? "held" : "pass" });
      if (held || host.executionDeliveryBlocked?.()) return complete(0);
      if (!phase && ctx.isIdle()) host.beginProjectMessageStartup?.(ctx);
      if (
        !host.coreProjectInbox &&
        !phase &&
        (leadRuntime.chiefMode === "active" || activeRole() === "manager") &&
        ctx.isIdle() &&
        listChiefMessagePaths(runtime, sessionId).some(
          (path) => !chiefMessageQuarantined(runtime, sessionId, basename(path, ".json")),
        )
      ) {
        const message = await prepareSupervisionMessage(ctx);
        if (
          message &&
          isCurrent() &&
          isCurrentChief(ctx) &&
          !chiefStartPreflightHeld(ctx) &&
          !host.executionDeliveryBlocked?.() &&
          ctx.isIdle()
        )
          pi.sendMessage(message, { triggerTurn: false });
      }

      const current = isCurrent();
      const recheckHeld =
        current && (chiefStartPreflightHeld(ctx) || host.executionDeliveryBlocked?.());
      managerDiagnostic("inbox_preflight_recheck", {
        reason: !current ? "stale" : recheckHeld ? "held" : "pass",
      });
      if (!current || recheckHeld) return complete(0);
      if (controllerScope?.kind === "root" && managerDiagnosticEnabled("inbox_candidates")) {
        try {
          managerDiagnostic("inbox_candidates", {
            count: Math.min(listChiefMessagePaths(runtime, sessionId).length, 1000),
          });
        } catch {
          managerDiagnostic("inbox_catch", { category: "candidate_scan" });
        }
      }
      const active = !initial && (leadRuntime.chiefMode === "active" || activeRole() === "manager");
      const chief = await drainCoordinationInbox(inboxOptions(active, runtime, phase, budget));
      if (managerDiagnosticEnabled("inbox_peer_presence")) {
        const peerPresent = await currentPeerPresenceValid(ctx);
        managerDiagnostic("inbox_peer_presence", {
          reason: peerPresent ? "pass" : "missing",
        });
      }
      const peer = host.coreProjectInbox
        ? 0
        : await drainCoordinationInbox(inboxOptions(active, peerInboxRuntime, phase, budget));
      const project = await drainProjectMessages(ctx, phase ?? "idle", budget);
      return complete(phase ? (budget?.count ?? 0) : chief + peer + project);
    };
    // Keep identity validation inside the drain promise, including on resume.
    runInboxDrain = async (boundaryCtx, phase, budget) =>
      boundaryCtx.sessionManager.getSessionId() === ctx.sessionManager.getSessionId()
        ? drainInbox(false, phase, budget)
        : 0;
    const schedule = (): void => {
      if (generation !== chiefInboxGeneration || chiefInboxAbortController?.signal.aborted) return;
      chiefInboxTimer = setTimeout(() => {
        chiefInboxTimer = undefined;
        // Recurring lead work is inbox-only. Global inventory and Chief
        // coordination repair run once above at session_start or from refresh.
        void Promise.resolve()
          .then(() => {
            if (!isCurrent()) return;
            if (
              !host.coreProjectInbox &&
              (activeRole() === "manager" || activeRole() === "lead") &&
              Date.now() >= nextRemoteReconciliation &&
              !remoteReconciliationInFlight
            ) {
              remoteReconciliationInFlight = true;
              const reconciliationGeneration = generation;
              const reconciliationAbortController = chiefInboxAbortController;
              void Promise.resolve()
                .then(() => host.reconcileRemotePeers?.(ctx, reconciliationAbortController?.signal))
                .catch(() => {
                  managerDiagnostic("inbox_catch", {
                    category: "remote_reconciliation",
                  });
                })
                .finally(() => {
                  if (
                    reconciliationGeneration === chiefInboxGeneration &&
                    reconciliationAbortController === chiefInboxAbortController &&
                    !chiefInboxAbortController?.signal.aborted
                  )
                    nextRemoteReconciliation = Date.now() + REMOTE_POLL_MS;
                  remoteReconciliationInFlight = false;
                });
            }
            return drainInbox();
          })
          .catch(() => {
            managerDiagnostic("inbox_catch", { category: "drain" });
          })
          .finally(schedule);
      }, 500);
      chiefInboxTimer.unref?.();
    };
    void drainInbox(true)
      .catch(() => {
        managerDiagnostic("inbox_catch", { category: "drain" });
      })
      .finally(schedule);
  };
  const clearTimer = (): void => {
    if (chiefInboxTimer) clearTimeout(chiefInboxTimer);
    chiefInboxTimer = undefined;
  };
  return {
    start: startChiefInbox,
    drainBoundary: (ctx: ExtensionContext, phase: DeliveryPhase, budget: DeliveryBudget) =>
      runInboxDrain?.(ctx, phase, budget) ?? Promise.resolve(0),
    resumeDelivery: (ctx: ExtensionContext) => {
      void runInboxDrain?.(ctx).catch(() =>
        managerDiagnostic("inbox_catch", { category: "drain" }),
      );
    },
    cleanupManagedPeerInbox,
    isStartPreflightHeld: chiefStartPreflightHeld,
    clearStartPreflight,
    consumeStartPreflight,
    holdStartPreflight: (ctx: ExtensionContext) =>
      chiefStartPreflights.push({
        sessionId: ctx.sessionManager.getSessionId(),
        sessionGeneration: leadRuntime.sessionGeneration,
        chiefModeGeneration: leadRuntime.chiefModeGeneration,
      }),
    advanceGeneration: () => {
      chiefInboxGeneration++;
    },
    clearTimer,
    beginSession: () => {
      currentSubmittedAt?.clear();
      settledSubmissions.clear();
      chiefInboxAbortController?.abort();
      chiefInboxAbortController = new AbortController();
      nextRemoteReconciliation = 0;
    },
    agentSettled: () => {
      for (const id of currentSubmittedAt?.keys() ?? []) settledSubmissions.add(id);
    },
    beginShutdown: () => {
      chiefInboxGeneration++;
      clearTimer();
    },
    shutdown: () => {
      chiefInboxAbortController?.abort();
      chiefInboxAbortController = undefined;
    },
  };
}

export type LeadEntryEffects = {
  advancePresenceGeneration(): void;
  clearChiefStartPreflight(): void;
  resetSupervisionSnapshot(): void;
  removeCoordinatorPresence(): void;
  reconcileRoleTools(): void;
  restoreLeadTools(): void;
  persistRole(role: SessionRole): void;
  persistCoordinatorState(): void;
  coordinationHealthy(): boolean;
  scheduleCoordinatorPresence(ctx: ExtensionContext): void;
  publishLeadRole(
    ctx: ExtensionContext,
    role: "inactive" | "active" | "suspended",
    generation: number,
  ): void;
  appendRoleError(ctx: ExtensionContext, error: unknown): void;
};

function captureLifecycleError(operation: () => void, prior: unknown): unknown {
  try {
    operation();
  } catch (error) {
    return prior ?? error;
  }
  return prior;
}

export function enterLeadRole(
  state: LeadRuntimeState,
  effects: LeadEntryEffects,
  ctx?: ExtensionContext,
  persist = true,
) {
  effects.advancePresenceGeneration();
  let lifecycleError: unknown;
  const chief = state.chiefLease;
  state.chiefLease = undefined;
  const manager = state.managerLease;
  state.managerLease = undefined;
  effects.clearChiefStartPreflight();
  lifecycleError = captureLifecycleError(() => chief?.release(), lifecycleError);
  lifecycleError = captureLifecycleError(() => manager?.release(), lifecycleError);
  effects.resetSupervisionSnapshot();
  state.chiefMode = "inactive";
  state.roleSuspended = false;
  if (ctx && effects.coordinationHealthy()) effects.scheduleCoordinatorPresence(ctx);
  try {
    effects.reconcileRoleTools();
  } catch (error) {
    lifecycleError ??= error;
    lifecycleError = captureLifecycleError(effects.restoreLeadTools, lifecycleError);
  }
  if (persist)
    lifecycleError = captureLifecycleError(() => effects.persistRole("lead"), lifecycleError);
  if (effects.coordinationHealthy())
    lifecycleError = captureLifecycleError(effects.persistCoordinatorState, lifecycleError);
  if (lifecycleError && ctx) effects.appendRoleError(ctx, lifecycleError);
  if (ctx) effects.publishLeadRole(ctx, "inactive", state.chiefModeGeneration);
  return lifecycleError;
}

export function enterChiefRole(
  state: LeadRuntimeState,
  effects: LeadEntryEffects,
  ctx: ExtensionContext,
  lease: ChiefLease,
  generation: number,
): void {
  effects.advancePresenceGeneration();
  effects.removeCoordinatorPresence();
  state.chiefLease = lease;
  state.roleSuspended = false;
  effects.resetSupervisionSnapshot();
  state.chiefMode = "active";
  try {
    effects.persistRole("chief");
    effects.reconcileRoleTools();
  } catch (error) {
    state.chiefMode = "inactive";
    state.chiefLease = undefined;
    effects.resetSupervisionSnapshot();
    throw error;
  }
  effects.publishLeadRole(ctx, "active", generation);
}

export function enterSuspendedRole(
  state: LeadRuntimeState,
  effects: LeadEntryEffects,
  ctx?: ExtensionContext,
): void {
  effects.advancePresenceGeneration();
  let lifecycleError: unknown;
  const chief = state.chiefLease;
  state.chiefLease = undefined;
  effects.clearChiefStartPreflight();
  effects.resetSupervisionSnapshot();
  state.chiefMode = "suspended";
  state.roleSuspended = true;
  effects.removeCoordinatorPresence();
  lifecycleError = captureLifecycleError(() => chief?.release(), lifecycleError);
  lifecycleError = captureLifecycleError(effects.reconcileRoleTools, lifecycleError);
  lifecycleError = captureLifecycleError(() => effects.persistRole("chief"), lifecycleError);
  if (lifecycleError && ctx) effects.appendRoleError(ctx, lifecycleError);
  if (ctx) effects.publishLeadRole(ctx, "suspended", state.chiefModeGeneration);
}

export function restoreLeadChiefState(ctx: ExtensionContext, host: LeadChiefStateHost): boolean {
  host.setLeadInstanceId(randomUUID());
  host.setCoordinationHealthy(true);
  const entry = [...ctx.sessionManager.getEntries()]
    .reverse()
    .find(
      (candidate: any) =>
        candidate?.type === "custom" && candidate.customType === "pi-herdsman-lead-state",
    ) as any;
  let malformed = false;
  let hasRetiredPendingAsk = false;
  if (entry) {
    const data = entry.data;
    if (
      !data ||
      typeof data !== "object" ||
      Object.keys(data).some((key) => key !== "instanceId" && key !== "pendingAsk") ||
      (data.instanceId !== undefined &&
        (typeof data.instanceId !== "string" || !LEAD_INSTANCE_ID.test(data.instanceId)))
    ) {
      malformed = true;
    } else {
      hasRetiredPendingAsk = Object.hasOwn(data, "pendingAsk");
    }
  }
  if (malformed) {
    host.markLeadCoordinationUnhealthy(ctx);
    host.appendDurableError(
      host.pi,
      ctx,
      "pi_herdsman_state_error",
      new Error("invalid pi-herdsman-lead-state entry"),
    );
    return false;
  }
  if (hasRetiredPendingAsk) host.persistCoordinatorState();
  else host.persistLeadCoordination();
  return true;
}

export async function resolveLeadControllerRole(
  state: LeadRuntimeState,
  ctx: ExtensionContext,
  requestedRole: SessionRole,
  deps: {
    identity: { paneId?: string; tabId?: string; workspaceId?: string };
    build: Parameters<typeof import("./supervision.ts").claimManagerLease>[0]["build"];
    localRepositoryScope: (
      workspaceId: string,
      signal?: AbortSignal,
    ) => Promise<{
      isPrimary: boolean;
      repoKey: string;
      canonicalRepoKey: string;
    }>;
    claimManagerLease: typeof import("./supervision.ts").claimManagerLease;
    coordinationHealthy(): boolean;
    verifyManagerIdentity(
      descriptor: import("./supervision.ts").ManagerDescriptor,
    ): Promise<unknown>;
    verifyCurrentIdentity(): Promise<unknown>;
    unresolvedManagerLease(): void;
    activationGuard(sessionId: string, role: "Chief" | "Manager"): void;
    persistLeadRole: () => void;
    isCurrent(): boolean;
  },
  optional = false,
): Promise<void> {
  state.controllerRole = "lead";
  state.roleSuspended = false;
  const { paneId, tabId, workspaceId } = deps.identity;
  if ((requestedRole !== "manager" && !optional) || !paneId || !tabId || !workspaceId) return;
  const sessionId = ctx.sessionManager.getSessionId();
  deps.activationGuard(sessionId, "Manager");
  let scope;
  try {
    scope = await deps.localRepositoryScope(workspaceId, ctx.signal);
  } catch (error) {
    if (!deps.isCurrent()) return;
    if (error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree") {
      if (!optional) deps.persistLeadRole();
      return;
    }
    if (!optional) state.roleSuspended = true;
    throw error;
  }
  if (!deps.isCurrent() || ctx.sessionManager.getSessionId() !== sessionId) return;
  if (!scope.isPrimary) {
    if (!optional) deps.persistLeadRole();
    return;
  }
  if (
    !(await deps.verifyCurrentIdentity()) ||
    !deps.isCurrent() ||
    ctx.sessionManager.getSessionId() !== sessionId
  )
    return;
  deps.activationGuard(sessionId, "Manager");
  try {
    if (!deps.isCurrent() || ctx.sessionManager.getSessionId() !== sessionId) return;
    const lease = deps.claimManagerLease({
      build: deps.build,
      piSessionId: sessionId,
      piSessionFile: ctx.sessionManager.getSessionFile(),
      paneId,
      tabId,
      workspaceId,
      repoKey: scope.repoKey,
      canonicalRepoKey: scope.canonicalRepoKey,
    });
    {
      let verified: unknown;
      try {
        verified = await deps.verifyManagerIdentity(lease.descriptor);
        const currentScope = await deps.localRepositoryScope(workspaceId, ctx.signal);
        if (
          !currentScope.isPrimary ||
          currentScope.repoKey !== scope.repoKey ||
          currentScope.canonicalRepoKey !== scope.canonicalRepoKey ||
          !(await deps.verifyCurrentIdentity()) ||
          ctx.sessionManager.getSessionId() !== sessionId
        )
          throw new Error("Manager identity changed during restoration");
      } catch (error) {
        if (!deps.isCurrent()) {
          lease.release();
          return;
        }
        try {
          lease.release();
        } catch (releaseError) {
          state.managerLease = lease;
          state.controllerRole = "manager";
          state.roleSuspended = true;
          deps.unresolvedManagerLease();
          throw releaseError;
        }
        throw error;
      }
      if (!deps.isCurrent()) {
        lease.release();
        return;
      }
      if (!verified) {
        try {
          lease.release();
        } catch (error) {
          state.managerLease = lease;
          state.controllerRole = "manager";
          state.roleSuspended = true;
          deps.unresolvedManagerLease();
          throw error;
        }
        return;
      }
      if (!deps.coordinationHealthy()) {
        try {
          lease.release();
        } catch (error) {
          state.managerLease = lease;
          state.controllerRole = "manager";
          state.roleSuspended = true;
          deps.unresolvedManagerLease();
          throw error;
        }
        return;
      }
    }
    state.managerLease = lease;
    state.controllerRole = "manager";
  } catch (error) {
    if (!deps.isCurrent()) throw error;
    if (!state.roleSuspended) state.managerLease = undefined;
    if (!(error instanceof ProcessLockOccupiedError)) throw error;
    if (optional) {
      ctx.ui.notify(
        "Manager auto-start skipped: this project already has an active Manager.",
        "warning",
      );
      return;
    }
    state.controllerRole = "manager";
    state.roleSuspended = true;
    ctx.ui.notify(
      "Manager unavailable: this project already has an active Manager. Manager mode is suspended.",
      "warning",
    );
  }
}

/** Pi may buffer setup-only role entries until the first real conversation. */
export function durableManagerRecoveryReference(
  descriptor: ManagerDescriptor,
  checkoutPath: string,
  role: "manager" | "lead" = "manager",
): ManagerRecoveryReference | undefined {
  const { canonicalRepoKey, piSessionId, piSessionFile } = descriptor;
  if (!piSessionFile) return undefined;
  const stat = lstatSync(piSessionFile, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error("Manager Pi session is not a regular file");
  const entries = parseSessionEntries(readFileSync(piSessionFile, "utf8"));
  const header = entries[0];
  if (
    header?.type !== "session" ||
    header.id !== piSessionId ||
    !sameDirectory(header.cwd, checkoutPath)
  )
    throw new Error("Manager Pi session file does not match the current session and checkout");
  const branch = SessionManager.inMemory(checkoutPath, undefined, entries).getBranch();
  if (sessionLeadRoleState(branch, piSessionId)?.role !== role)
    throw new Error(`Manager Pi session file does not contain the expected ${role} role`);
  return { version: 1, canonicalRepoKey, piSessionId, piSessionFile };
}

export function createLeadRoleTransitions(state: LeadRuntimeState, host: LeadRoleTransitionHost) {
  const withRootDelegationExclusion = async <T>(
    ctx: ExtensionContext,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (host.controllerScope.kind !== "root") return operation();
    const release = claimDelegationLock(
      host.identity.workspaceId ?? "",
      ctx.sessionManager.getSessionId(),
    );
    try {
      return await operation();
    } finally {
      release();
    }
  };
  let pendingManagerRecovery: ManagerLease | undefined;
  const roleSupervisionRuntime = () => {
    const identity = host.managerIdentity?.();
    return identity
      ? host.supervisionRuntime({
          backend: "core",
          endpoint: identity.binding.server.endpoint,
          serverId: identity.binding.server.id,
        })
      : host.supervisionRuntime();
  };
  // Failed publication is not a Manager role. Retain only its exact cleanup operation.
  let pendingManagerRelease: (() => void) | undefined;
  const retryPendingManagerRelease = () => {
    pendingManagerRelease?.();
    pendingManagerRelease = undefined;
  };
  const claimManagerLease: typeof host.claimManagerLease = (...args) => {
    retryPendingManagerRelease();
    try {
      return host.claimManagerLease(...args);
    } catch (error) {
      if (error instanceof ManagerLeasePublicationError) pendingManagerRelease = error.retryRelease;
      throw error;
    }
  };
  const publishManagerRecovery = (
    ctx: ExtensionContext,
    lease: ManagerLease,
    requireDurable: boolean,
  ): boolean => {
    const descriptor = lease.descriptor;
    const sessionId = ctx.sessionManager.getSessionId();
    if (
      state.managerLease !== lease ||
      state.controllerRole !== "manager" ||
      state.roleSuspended ||
      descriptor.piSessionId !== sessionId ||
      descriptor.piSessionFile !== ctx.sessionManager.getSessionFile()
    )
      throw new Error("Manager authority changed before recovery publication");
    const reference = durableManagerRecoveryReference(descriptor, ctx.cwd);
    if (!reference) {
      if (requireDurable) throw new Error("Manager Pi session file is not durable");
      return false;
    }
    if (host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId)?.role !== "manager")
      throw new Error("Manager role changed before recovery publication");
    const runtime = roleSupervisionRuntime();
    const status = host.readManagerDescriptorStatus(runtime, descriptor.canonicalRepoKey);
    if (!status?.live || !host.sameManagerDescriptor(status.descriptor, descriptor))
      throw new Error("Manager lease changed before recovery publication");
    host.assertCurrentLeadCoordination(ctx);
    writeManagerRecoveryReference(runtime, reference);
    return true;
  };
  const projectWorkLocks = new Map<string, Promise<void>>();
  const withProjectWorkLock = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const previous = projectWorkLocks.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    projectWorkLocks.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (projectWorkLocks.get(key) === current) projectWorkLocks.delete(key);
    }
  };
  /**
   * Current worktree scope for this workspace, with the absence cases kept
   * distinct: a scope object for a Git worktree, null only for an explicit
   * not_git_worktree observation, and undefined when the workspace or scope
   * evidence is missing. Presence publication reserves group:null for the
   * explicit non-Git case; every other caller treats null like undefined.
   */
  const currentWorktreeScope = async (
    ctx: ExtensionContext,
  ): Promise<WorktreeGroupScope | null | undefined> => {
    const workspaceId = host.workspaceId();
    if (!workspaceId) return undefined;
    try {
      return await host.worktreeGroupScope(ctx, workspaceId, ctx.signal);
    } catch (error) {
      if (error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree")
        return null;
      throw error;
    }
  };
  const currentLocalRepositoryScope = async (ctx: ExtensionContext) => {
    const workspaceId = host.workspaceId();
    if (!workspaceId) return undefined;
    try {
      return await localRepositoryScope(host.pi, ctx, workspaceId, ctx.signal);
    } catch (error) {
      if (error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree")
        return undefined;
      throw error;
    }
  };
  const projectAssignmentForScope = (
    scope: Pick<WorktreeGroupScope, "repoKey">,
    sessionId: string,
  ): ProjectAssignment | undefined => {
    const assignments = host.findProjectAssignmentBySession(
      host.supervisionRuntime(),
      scope.repoKey,
      sessionId,
    );
    if (assignments.length > 1)
      throw new Error("Multiple project assignments match the Lead session");
    return assignments[0];
  };
  const projectEvidenceForWorkspace = async (
    ctx: ExtensionContext,
    workspaceId: string,
    projectAssignmentId: string,
  ) => {
    const scope = await host.worktreeGroupScope(ctx, workspaceId, ctx.signal);
    if (!scope) return undefined;
    const assignment = projectAssignmentForScope(scope, projectAssignmentId);
    if (!assignment) return undefined;
    return {
      assignment,
      revalidate: (operation: () => Promise<void> | void) =>
        withProjectAssignmentLock(
          assignment.repoKey,
          assignment.branch,
          async () => {
            const currentScope = await host.worktreeGroupScope(ctx, workspaceId, ctx.signal);
            if (!currentScope)
              throw new Error("Project assignment changed during Agent startup; retry delegation");
            const current = projectAssignmentForScope(currentScope, projectAssignmentId);
            if (!current || current.id !== assignment.id)
              throw new Error("Project assignment changed during Agent startup; retry delegation");
            await operation();
          },
          ctx.signal,
        ),
    };
  };
  const withProjectAssignmentLock = async <T>(
    repoKey: string,
    branch: string,
    operation: () => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> => {
    const path = `${host.projectAssignmentPath(host.supervisionRuntime(), repoKey, branch)}.lock`;
    const deadline = Date.now() + 2_000;
    let lease: ReturnType<typeof host.acquireProcessLock>;
    while (true) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline)
        throw new ProcessLockOccupiedError("Project assignment lock is in progress");
      try {
        lease = host.acquireProcessLock(path, {
          name: "project assignment lock",
        });
        break;
      } catch (error) {
        if (!(error instanceof ProcessLockOccupiedError) || Date.now() >= deadline) throw error;
        await host.afterProjectAssignmentLockOccupied?.(repoKey, branch);
        await host.delay(Math.min(25, deadline - Date.now()), undefined, {
          signal,
        });
      }
    }
    try {
      if (host.afterProjectAssignmentLockAcquired)
        await host.afterProjectAssignmentLockAcquired(repoKey, branch);
      return await operation();
    } finally {
      lease.release();
    }
  };
  const publishProjectMessage = async (
    ctx: ExtensionContext,
    assignment: ProjectAssignment,
    message: string,
    files: readonly MessageFileInput[] = [],
    operation = "herd_run",
    reportId?: string,
    kind?: ProjectMessage["kind"],
    signal?: AbortSignal,
  ): Promise<ProjectMessage | undefined> => {
    const senderEnvironment = await captureSenderEnvironment(host.pi, ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    const runtime = host.supervisionRuntime();
    const current = host.readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
    if (!current || current.id !== sessionId) return undefined;
    const id = reportId ?? randomUUID();
    const createdAt = Date.now();
    const prepared = await host.prepareCoordinationInput(
      ctx,
      message,
      files,
      operation,
      "Message",
      (candidate: string, resultBindings: readonly ResultBinding[]) =>
        host.projectMessageBytes({
          version: 2,
          id,
          repoKey: assignment.repoKey,
          branch: assignment.branch,
          fromSessionId: sessionId,
          text: candidate,
          ...(kind ? { kind } : {}),
          ...(senderEnvironment ? { senderEnvironment } : {}),
          ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
          createdAt,
        }),
    );
    const record: ProjectMessage = {
      version: 2,
      id,
      repoKey: assignment.repoKey,
      branch: assignment.branch,
      fromSessionId: sessionId,
      text: prepared.text,
      ...(kind ? { kind } : {}),
      ...(senderEnvironment ? { senderEnvironment } : {}),
      ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings } : {}),
      createdAt,
    };
    return withProjectAssignmentLock(
      assignment.repoKey,
      assignment.branch,
      () => {
        const latest = host.readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
        if (!latest || latest.id !== sessionId) return undefined;
        const existingHeader = listProjectMessageHeaders(
          runtime,
          assignment.repoKey,
          assignment.branch,
        ).find((candidate) => candidate.id === id);
        const existing = existingHeader
          ? readProjectMessage(runtime, assignment.repoKey, assignment.branch, existingHeader.id)
          : undefined;
        if (existing) {
          if (
            existing.fromSessionId !== sessionId ||
            existing.text !== record.text ||
            existing.kind !== record.kind ||
            JSON.stringify(existing.resultBindings ?? []) !==
              JSON.stringify(record.resultBindings ?? [])
          )
            throw new Error("Project message identity conflicts with durable payload");
          return existing;
        }
        host.writeProjectMessage(record, runtime);
        return record;
      },
      signal ?? ctx.signal,
    );
  };
  const managerForScope = (
    scope: Pick<WorktreeGroupScope, "repoKey"> | undefined,
    strict = false,
  ): ManagerDescriptor | undefined => {
    if (!scope) return undefined;
    const managers = listManagerDescriptors(host.supervisionRuntime(), strict).filter(
      (manager) => manager.repoKey === scope.repoKey,
    );
    if (managers.length > 1) throw new Error("Manager supervisor is ambiguous for this repository");
    return managers[0];
  };
  const currentManager = async (
    ctx: ExtensionContext,
    scope?: Pick<WorktreeGroupScope, "repoKey"> | null,
    purpose: CoordinatorAuthorityPurpose = "strict",
  ): Promise<ManagerDescriptor | undefined> => {
    const ownLease =
      activeLeadRole(state) === "manager" && !state.roleSuspended ? state.managerLease : undefined;
    const ownStatus =
      ownLease &&
      host.readManagerDescriptorStatus(
        host.supervisionRuntime(),
        ownLease.descriptor.canonicalRepoKey,
      );
    const descriptor = ownLease
      ? ownStatus?.live && host.sameManagerDescriptor(ownStatus.descriptor, ownLease.descriptor)
        ? ownStatus.descriptor
        : undefined
      : managerForScope(
          scope === null || scope === undefined
            ? ((await currentWorktreeScope(ctx)) ?? undefined)
            : scope,
        );
    if (!descriptor) return undefined;
    const coordinator = host.readLeadCoordinationState(
      host.supervisionRuntime(),
      descriptor.piSessionId,
    );
    if (purpose === "strict" || ownLease) {
      verifyManagerCoordinationAuthority(
        descriptor,
        coordinator,
        host.build,
        host.requireCompatibleBuild,
      );
    } else {
      if (
        !coordinator ||
        coordinator.role !== "manager" ||
        coordinator.piSessionId !== descriptor.piSessionId ||
        !descriptor.build ||
        !coordinator.build ||
        !sameRuntimeBuild(descriptor.build, coordinator.build)
      )
        throw new Error("Manager coordination state does not match its authority descriptor");
      if (purpose === "message") {
        requireMessagingProtocol(
          host.build,
          descriptor,
          "supervision",
          `Manager ${descriptor.piSessionId}`,
        );
        requireMessagingProtocol(
          host.build,
          coordinator,
          "supervision",
          `Manager ${descriptor.piSessionId} coordination state`,
        );
      }
    }
    if (activeLeadRole(state) === "manager" && !state.roleSuspended) {
      return state.managerLease &&
        host.sameManagerDescriptor(descriptor, state.managerLease.descriptor) &&
        descriptor.piSessionId === ctx.sessionManager.getSessionId()
        ? descriptor
        : undefined;
    }
    if (descriptor.nativeIdentity?.backend === "core") {
      await verifyCoreCoordinatorOwner(ctx, descriptor.nativeIdentity.binding);
    } else if (!(await host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(descriptor)))) {
      throw new Error("Manager authority exists but live discovery is inconclusive");
    }
    return descriptor;
  };
  const chiefLeaseMayExist = (): boolean => {
    try {
      host.statSync(host.supervisionRuntime().lock);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  const currentChief = (failOnVerificationError = false): ChiefDescriptor | undefined => {
    if (state.chiefMode === "active") return state.chiefLease?.descriptor;
    if (state.chiefMode !== "inactive") return undefined;
    try {
      return host.readChiefDescriptor(host.supervisionRuntime().descriptor);
    } catch (error) {
      if (failOnVerificationError && chiefLeaseMayExist()) throw error;
      return undefined;
    }
  };
  const currentChiefAuthority = async (
    ctx: ExtensionContext,
    failOnVerificationError = false,
    requirePersisted = true,
    purpose: CoordinatorAuthorityPurpose = "strict",
  ): Promise<ChiefDescriptor | undefined> => {
    const descriptor = currentChief(failOnVerificationError);
    if (!descriptor) return undefined;
    if (purpose === "strict" || state.chiefMode === "active")
      host.requireCompatibleBuild(
        host.build,
        descriptor.build,
        "supervision",
        `Chief ${descriptor.piSessionId}`,
      );
    const runtime = host.supervisionRuntime();
    if (state.chiefMode === "active") {
      let onDisk: ChiefDescriptor;
      try {
        onDisk = host.readChiefDescriptor(runtime.descriptor);
      } catch (error) {
        if (failOnVerificationError) throw error;
        return undefined;
      }
      if (!state.chiefLease || !host.sameChiefDescriptor(onDisk, state.chiefLease.descriptor))
        return undefined;
      if (!host.chiefLeaseIsHeld(runtime)) {
        if (failOnVerificationError && chiefLeaseMayExist())
          throw new Error("Unable to verify Chief supervision lease");
        return undefined;
      }
      if (
        descriptor.claim.pid !== process.pid ||
        descriptor.piSessionId !== ctx.sessionManager.getSessionId() ||
        (descriptor.nativeIdentity
          ? !(await host.verifyCoreChief?.(ctx, descriptor, requirePersisted))
          : descriptor.paneId !== host.identity.paneId ||
            descriptor.tabId !== host.identity.tabId ||
            descriptor.workspaceId !== host.identity.workspaceId)
      )
        return undefined;
      host.requireCompatibleBuild(
        host.build,
        descriptor.build,
        "supervision",
        `Chief ${descriptor.piSessionId}`,
      );
      return descriptor;
    }
    if (
      (activeLeadRole(state) !== "lead" && activeLeadRole(state) !== "manager") ||
      state.chiefMode !== "inactive"
    )
      return undefined;
    if (!host.chiefLeaseIsHeld(runtime)) {
      if (failOnVerificationError && chiefLeaseMayExist())
        throw new Error("Unable to verify Chief supervision lease");
      return undefined;
    }
    try {
      const remoteIdentity = async () =>
        descriptor.nativeIdentity
          ? host.verifyCoreChief?.(ctx, descriptor)
          : host.remoteChiefAgent(ctx, descriptor);
      const verified =
        purpose === "strict"
          ? await verifyRemoteChiefAuthority(descriptor, {
              remoteIdentity,
              requireCompatibleBuild: host.requireCompatibleBuild,
              build: host.build,
            })
          : await remoteIdentity();
      if (!verified) return undefined;
      if (purpose === "message")
        requireMessagingProtocol(
          host.build,
          descriptor,
          "supervision",
          `Chief ${descriptor.piSessionId}`,
        );
      return descriptor;
    } catch (error) {
      if (
        error instanceof OperationError &&
        (error.detail.category === "incompatible_build" ||
          error.detail.category.startsWith("messaging_protocol_"))
      )
        throw error;
      if (failOnVerificationError) throw error;
      return undefined;
    }
  };
  const resolveEffectiveSupervisor = async (
    ctx: ExtensionContext,
    sessionId: string,
    workspaceId: string,
    verifiedScope?: Pick<WorktreeGroupScope, "repoKey">,
    purpose: CoordinatorAuthorityPurpose = "strict",
  ) => {
    let scope: Pick<WorktreeGroupScope, "repoKey"> | undefined = verifiedScope;
    if (!scope) {
      try {
        scope = await host.worktreeGroupScope(ctx, workspaceId, ctx.signal);
      } catch (error) {
        if (!(
          error instanceof OperationError && error.detail.details?.herdrCode === "not_git_worktree"
        ))
          throw error;
        const chief = await currentChiefAuthority(ctx, true, true, purpose);
        return chief
          ? { kind: "chief" as const, chief, scope: undefined }
          : { kind: "none" as const, scope: undefined };
      }
    }
    if (!scope) {
      const chief = await currentChiefAuthority(ctx, true, true, purpose);
      return chief
        ? { kind: "chief" as const, chief, scope: undefined }
        : { kind: "none" as const, scope: undefined };
    }
    const assignment = projectAssignmentForScope(scope, sessionId);
    if (assignment) return { kind: "assigned" as const, assignment, scope };
    const manager = await currentManager(ctx, scope, purpose);
    if (manager) return { kind: "manager" as const, manager, scope };
    const chief = await currentChiefAuthority(ctx, true, true, purpose);
    return chief ? { kind: "chief" as const, chief, scope } : { kind: "none" as const, scope };
  };
  const currentSupervisor = async (
    ctx: ExtensionContext,
    purpose: CoordinatorAuthorityPurpose = "strict",
  ) => {
    if (activeLeadRole(state) === "manager")
      return host.currentChiefAuthority(ctx, false, true, purpose);
    if (activeLeadRole(state) !== "lead") return undefined;
    const identity = readSessionKind(
      ctx.sessionManager.getEntries(),
      ctx.sessionManager.getSessionId(),
    );
    if (identity?.kind === "managed") {
      const scope = await currentLocalRepositoryScope(ctx);
      if (!scope || scope.repoKey !== identity.repoKey) return undefined;
      const assignment = projectAssignmentForScope(scope, identity.sessionId);
      return assignment && assignment.branch === identity.branch
        ? currentManager(ctx, scope)
        : undefined;
    }
    const scope = await currentLocalRepositoryScope(ctx);
    if (!scope) return host.currentChiefAuthority(ctx, false, true, purpose);
    const workspaceId = host.workspaceId();
    if (!workspaceId) return host.currentChiefAuthority(ctx, false, true, purpose);
    const supervisor = await resolveEffectiveSupervisor(
      ctx,
      ctx.sessionManager.getSessionId(),
      workspaceId,
      scope,
      purpose,
    );
    if (supervisor.kind === "assigned") return currentManager(ctx, supervisor.scope);
    if (supervisor.kind === "manager") return supervisor.manager;
    return supervisor.kind === "chief" ? supervisor.chief : undefined;
  };
  const removeProjectAssignmentState = (
    assignment: ProjectAssignment,
    ctx: ExtensionContext,
  ): boolean => {
    const runtime = host.supervisionRuntime();
    if (!host.retireProjectAssignment(runtime, assignment)) return false;
    try {
      host.removeProjectMessagesForAssignment(runtime, assignment);
    } catch (error) {
      host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
    }
    return true;
  };
  const gitWorktreeInventory = async (
    ctx: ExtensionContext,
    repoKey: string,
    primaryWorkspaceId: string | undefined,
    sourceCheckoutPath: string,
    knownScope?: WorktreeGroupScope,
  ) => {
    if (!isAbsolute(sourceCheckoutPath)) return undefined;
    try {
      if (primaryWorkspaceId === undefined) {
        const scope = await gitRepositoryScope(host.pi, sourceCheckoutPath, ctx.signal);
        if (
          !scope.isPrimary ||
          !sameDirectory(scope.checkoutPath, sourceCheckoutPath) ||
          !sameDirectory(scope.checkoutPath, ctx.cwd) ||
          !sameDirectory(scope.canonicalRepoKey, repoKey)
        )
          return undefined;
      } else {
        const scope =
          knownScope ?? (await host.worktreeGroupScope(ctx, primaryWorkspaceId, ctx.signal));
        if (scope?.repoKey !== repoKey) return undefined;
        const rootResult = await host.pi.exec(
          "git",
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          { cwd: sourceCheckoutPath, signal: ctx.signal, timeout: 10_000 },
        );
        if (rootResult.code !== 0 || rootResult.killed || rootResult.stderr?.trim())
          return undefined;
        const commonDir = String(rootResult.stdout ?? "").trim();
        if (!isAbsolute(commonDir) || !sameDirectory(commonDir, repoKey)) return undefined;
      }
      const inventory = await readGitWorktreeInventory(host.pi, {
        cwd: sourceCheckoutPath,
        signal: ctx.signal,
        timeout: 10_000,
      });
      if (
        !inventory ||
        gitPathStatus(sourceCheckoutPath) !== "present" ||
        (primaryWorkspaceId === undefined &&
          !inventory.some(({ path }) => sameDirectory(path, sourceCheckoutPath)))
      )
        return undefined;
      return inventory;
    } catch {
      return undefined;
    }
  };
  const reconcileProjectAssignments = async (
    ctx: ExtensionContext,
    repoKey: string,
    primaryWorkspaceId: string | undefined,
    sourceCheckoutPath: string,
    projectWorkLocked = false,
    onlyBranch?: string,
    retryLockContention = false,
    expectedAssignmentId?: string,
    knownScope?: WorktreeGroupScope,
  ): Promise<void> => {
    const reconciliationManager = () => {
      if (primaryWorkspaceId !== undefined) return currentManager(ctx);
      if (activeLeadRole(state) === "manager" && !state.roleSuspended && state.managerLease)
        return currentManager(ctx, { repoKey });
    };
    const manager = await reconciliationManager();
    if (
      !manager ||
      manager.repoKey !== repoKey ||
      (manager.nativeIdentity
        ? primaryWorkspaceId !== undefined ||
          manager.nativeIdentity.binding.process.cwd !== sourceCheckoutPath
        : primaryWorkspaceId === undefined || manager.workspaceId !== primaryWorkspaceId)
    )
      return;
    const assignments = listProjectAssignments(host.supervisionRuntime(), repoKey).filter(
      (assignment) =>
        (!onlyBranch || assignment.branch === onlyBranch) &&
        (!expectedAssignmentId || assignment.id === expectedAssignmentId),
    );
    if (!assignments.length) return;
    const initialInventory = await gitWorktreeInventory(
      ctx,
      repoKey,
      primaryWorkspaceId,
      sourceCheckoutPath,
      knownScope,
    );
    if (!initialInventory) return;
    const checkoutProvenance = (assignment: ProjectAssignment) => {
      const recorded = assignment.checkoutPath ? resolve(assignment.checkoutPath) : undefined;
      const saved = readAssignmentSessionCheckout(assignment);
      const session = saved.status === "verified" ? saved.cwd : undefined;
      return {
        path: recorded ?? session,
        unavailable: saved.status === "unavailable" && !recorded,
        conflicting:
          saved.status === "conflict" ||
          (!!recorded && !!session && !sameAssignmentCheckoutPath(recorded, session)),
      };
    };
    const checkoutMaySurvive = (
      inventory: NonNullable<typeof initialInventory>,
      checkoutPath: string | undefined,
    ): boolean => {
      if (checkoutPath)
        return (
          gitPathStatus(checkoutPath) !== "absent" ||
          inventory.some(
            (worktree) =>
              resolve(worktree.path) === checkoutPath &&
              (worktree.locked || !worktree.prunable || gitPathStatus(worktree.path) !== "absent"),
          )
        );
      if (primaryWorkspaceId === undefined) return true;
      // Without checkout provenance, any linked checkout could be the assigned one.
      return inventory.some(
        (worktree) =>
          resolve(worktree.path) !== resolve(sourceCheckoutPath) &&
          gitPathStatus(worktree.path) !== "absent",
      );
    };
    for (const observed of assignments) {
      const observedProvenance = checkoutProvenance(observed);
      if (observedProvenance.conflicting) {
        host.appendDurableError(
          host.pi,
          ctx,
          "pi_herdsman_state_error",
          new Error("Project assignment has conflicting checkout provenance"),
        );
        continue;
      }
      if (
        observedProvenance.unavailable ||
        checkoutMaySurvive(initialInventory, observedProvenance.path)
      )
        continue;
      const retireIfAbsent = async () => {
        const latestManager = await reconciliationManager();
        if (!latestManager || !host.sameManagerDescriptor(latestManager, manager)) return;
        const retireUnderAssignmentLock = async () => {
          const latestManager = await reconciliationManager();
          if (!latestManager || !host.sameManagerDescriptor(latestManager, manager)) return;
          const current = host.readProjectAssignment(
            host.supervisionRuntime(),
            repoKey,
            observed.branch,
          );
          if (
            !current ||
            current.repoKey !== repoKey ||
            current.branch !== observed.branch ||
            current.id !== observed.id
          )
            return;
          const inventory = await gitWorktreeInventory(
            ctx,
            repoKey,
            primaryWorkspaceId,
            sourceCheckoutPath,
          );
          if (!inventory) return;
          if (manager.nativeIdentity) {
            const verifiedManager = await reconciliationManager();
            if (!verifiedManager || !host.sameManagerDescriptor(verifiedManager, manager)) return;
          }
          const currentProvenance = checkoutProvenance(current);
          if (
            currentProvenance.conflicting ||
            currentProvenance.unavailable ||
            checkoutMaySurvive(inventory, currentProvenance.path)
          )
            return;
          removeProjectAssignmentState(current, ctx);
        };
        const deadline = retryLockContention ? Date.now() + 30_000 : 0;
        for (;;) {
          try {
            await withProjectAssignmentLock(
              repoKey,
              observed.branch,
              retireUnderAssignmentLock,
              ctx.signal,
            );
            return;
          } catch (error) {
            if (!(error instanceof ProcessLockOccupiedError)) throw error;
            if (!retryLockContention) return;
            if (ctx.signal?.aborted) throw ctx.signal.reason;
            if (Date.now() >= deadline) throw error;
            await host.delay(50, undefined, { signal: ctx.signal });
          }
        }
      };
      if (projectWorkLocked) await retireIfAbsent();
      else await withProjectWorkLock(`${repoKey}\0${observed.branch}`, retireIfAbsent);
    }
  };
  const reconcileCurrentManagerAssignments = async (
    ctx: ExtensionContext,
    requireMessageRecovery = false,
  ): Promise<void> => {
    const lease = state.managerLease?.descriptor;
    if (
      !lease ||
      activeLeadRole(state) !== "manager" ||
      state.roleSuspended ||
      lease.piSessionId !== ctx.sessionManager.getSessionId() ||
      (!lease.nativeIdentity && lease.workspaceId !== host.workspaceId())
    )
      return;
    const manager = await currentManager(ctx, {
      repoKey: lease.repoKey,
    });
    if (!manager) return;
    try {
      host.recoverStaleProjectMessages(host.supervisionRuntime(), manager.repoKey);
    } catch (error) {
      if (requireMessageRecovery) throw error;
      host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
    }
    if (manager.nativeIdentity) {
      await reconcileProjectAssignments(
        ctx,
        manager.repoKey,
        undefined,
        manager.nativeIdentity.binding.process.cwd,
      );
      return;
    }
    const topology = await host.runHerdr(
      host.pi,
      ctx,
      ["worktree", "list", "--workspace", manager.workspaceId],
      { signal: ctx.signal },
    );
    if (
      topology?.source?.repo_key !== manager.repoKey ||
      typeof topology?.source?.source_checkout_path !== "string"
    )
      throw new Error("Manager worktree topology is not authoritative");
    await reconcileProjectAssignments(
      ctx,
      manager.repoKey,
      manager.workspaceId,
      topology.source.source_checkout_path,
    );
  };
  const retireRemovedProjectWork = async (
    removed: { repoKey: string; branch: string },
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<void> => {
    let scope: WorktreeGroupScope | undefined;
    try {
      scope = (await currentWorktreeScope(ctx)) ?? undefined;
    } catch (error) {
      if (
        error instanceof OperationError &&
        error.detail.details?.herdrCode === "workspace_not_found"
      )
        return;
      throw error;
    }
    if (!scope || scope.repoKey !== removed.repoKey) return;
    const topology = await host.runHerdr(
      host.pi,
      ctx,
      ["worktree", "list", "--workspace", scope.primaryWorkspaceId],
      { signal },
    );
    if (
      topology?.source?.repo_key !== removed.repoKey ||
      topology?.source?.source_workspace_id !== scope.primaryWorkspaceId ||
      typeof topology?.source?.source_checkout_path !== "string"
    )
      return;
    await reconcileProjectAssignments(
      ctx,
      removed.repoKey,
      scope.primaryWorkspaceId,
      topology.source.source_checkout_path,
      false,
      removed.branch,
      true,
    );
  };
  const beginShutdownRole = (): void => {
    state.sessionGeneration++;
    host.advancePeerPresenceGeneration();
    host.clearChiefStartPreflight();
  };
  const shutdownRole = (): void => {
    state.chiefModeGeneration++;
    if (host.controllerScope?.kind !== "root") return;
    if (state.chiefMode === "active") {
      host.enterSuspended(state.leadContext);
    } else if (state.controllerRole === "manager") {
      host.removeCoordinatorPresence();
      try {
        const sessionId = state.leadContext?.sessionManager.getSessionId();
        if (sessionId)
          host.invalidateLeadCoordinationState(
            roleSupervisionRuntime(),
            sessionId,
            host.leadInstanceId(),
          );
        state.managerLease?.release();
      } catch (error) {
        if (state.leadContext)
          host.appendDurableError(host.pi, state.leadContext, "pi_herdsman_role_error", error);
      }
      state.managerLease = undefined;
      state.roleSuspended = true;
    } else {
      host.removeCoordinatorPresence();
      try {
        const sessionId = state.leadContext?.sessionManager.getSessionId();
        if (sessionId)
          host.invalidateLeadCoordinationState(
            host.supervisionRuntime(),
            sessionId,
            host.leadInstanceId(),
          );
      } catch (error) {
        if (state.leadContext)
          host.appendDurableError(host.pi, state.leadContext, "pi_herdsman_state_error", error);
      }
      host.enterLead(undefined, false);
    }
  };
  const beginSessionRole = (ctx: ExtensionContext) => {
    state.sessionGeneration++;
    host.advancePeerPresenceGeneration();
    const previousChiefMode = state.chiefMode;
    const previousControllerRole = state.controllerRole;
    const previousLeadContext = state.leadContext;
    state.chiefModeGeneration++;
    const finish = () => {
      pendingManagerRecovery = undefined;
      state.leadContext = ctx;
      state.chiefMode = "inactive";
      state.controllerRole = "lead";
      state.roleSuspended = false;
      let lifecycleError: unknown;
      try {
        state.chiefLease?.release();
      } catch (error) {
        lifecycleError = error;
      }
      state.chiefLease = undefined;
      try {
        state.managerLease?.release();
      } catch (error) {
        lifecycleError ??= error;
      }
      state.managerLease = undefined;
      host.commitSupervisoryProfile(undefined);
      host.setLeadTools(undefined);
      host.resetSupervisionSnapshot();
      return { previousChiefMode, previousControllerRole, lifecycleError };
    };
    if (previousChiefMode === "active" && previousLeadContext)
      return Promise.resolve(
        host.publishLeadRole(previousLeadContext, "suspended", state.chiefModeGeneration),
      ).then(finish);
    return finish();
  };
  const coordinatorAdmissionRuntime = () => {
    const nativeIdentity = host.managerIdentity?.();
    const runtime = nativeIdentity
      ? {
          backend: "core" as const,
          endpoint: nativeIdentity.binding.server.endpoint,
          serverId: nativeIdentity.binding.server.id,
        }
      : undefined;
    if (runtime) host.supervisionRuntime(runtime);
    return runtime;
  };
  const coordinatorAdmissionIsCurrent = (claim: ProcessLockClaim) => {
    const runtime = coordinatorAdmissionRuntime();
    return runtime
      ? coordinatorAdmissionClaimIsCurrent(claim, undefined, runtime)
      : coordinatorAdmissionClaimIsCurrent(claim);
  };
  const acquireRoleAdmission = (ctx: ExtensionContext) => {
    try {
      const runtime = coordinatorAdmissionRuntime();
      return (
        host.acquireRoleAdmission?.(runtime) ?? acquireCoordinatorAdmission(undefined, runtime)
      );
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) {
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        reconcileRoleTools();
      }
      throw error;
    }
  };
  const activateChief = async (...args: ChiefActivationArgs): Promise<string> => {
    const admission = acquireRoleAdmission(args[0]);
    try {
      return await withRootDelegationExclusion(args[0], () =>
        activateChiefUnderAdmission(args[0], args[1]),
      );
    } finally {
      admission.release();
    }
  };
  const activateChiefUnderAdmission = async (
    ctx: ExtensionContext,
    resumed: boolean | undefined,
    prepared?: SupervisoryProfile,
    verify = () => {},
  ): Promise<string> => {
    if (host.processRole !== "lead") throw new Error("Only a lead can activate chief");
    if (state.controllerRole !== "lead" || state.roleSuspended)
      throw new Error("Chief mode is unavailable to a project Manager");
    const sessionId = ctx.sessionManager.getSessionId();
    host.activationGuard(sessionId, "Chief");
    if (host.verifyCoreChiefActivation) {
      await host.verifyCoreChiefActivation(ctx);
      host.activationGuard(sessionId, "Chief");
    }
    let profile: SupervisoryProfile;
    try {
      profile = prepared ?? host.prepareSupervisoryProfile(ctx, "chief");
    } catch (error) {
      if (!resumed) throw error;
      profile = host.fallbackSupervisoryProfile(ctx, "chief");
      host.appendDurableError(host.pi, ctx, "pi_herdsman_definition_error", error);
    }
    state.chiefActivationRollback = false;
    const generation = ++state.chiefModeGeneration;
    const { paneId, workspaceId, tabId } = host.identity;
    const nativeIdentity = host.managerIdentity?.();
    if (!nativeIdentity && (!paneId || !tabId || !workspaceId))
      throw new Error("Chief requires a verified terminal identity");
    let lease: ChiefLease;
    try {
      lease = host.claimChiefLease(
        {
          build: host.build,
          piSessionId: sessionId,
          piSessionFile: ctx.sessionManager.getSessionFile(),
          ...(nativeIdentity ? { nativeIdentity } : { paneId, tabId, workspaceId }),
        },
        host.supervisionRuntime(),
      );
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) {
        if (resumed) {
          try {
            host.invalidateLeadCoordinationState(
              host.supervisionRuntime(),
              sessionId,
              host.leadInstanceId(),
            );
          } catch (invalidationError) {
            host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", invalidationError);
          }
          host.enterSuspended(ctx);
          return "A chief is already active in this herdr runtime.";
        }
        throw new Error("A Chief is already active in this Herdr runtime.");
      }
      throw error;
    }
    if (generation !== state.chiefModeGeneration) {
      try {
        lease.release();
      } catch (error) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", error);
      }
      throw new Error("Chief activation cancelled.");
    }
    let enteredChief = false;
    try {
      if (!resumed && !host.getLeadTools())
        host.setLeadTools(host.normalizeLeadTools(host.pi.getActiveTools()));
      try {
        host.unlinkLeadCoordinationState(host.supervisionRuntime(), sessionId);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      host.commitSupervisoryProfile(profile);
      host.enterChief(ctx, lease, generation);
      enteredChief = true;
      host.clearNormalUI();
      host.clearSupervisionUI();
      host.startSupervisionUI(ctx);
      verify();
    } catch (error) {
      state.chiefActivationRollback = true;
      try {
        host.clearSupervisionUI();
      } catch {}
      if (enteredChief) {
        try {
          host.startNormalUI(ctx);
        } catch {}
      }
      host.resetSupervisionSnapshot();
      state.chiefMode = "inactive";
      state.chiefLease = undefined;
      host.commitSupervisoryProfile(undefined);
      host.clearChiefStartPreflight();
      try {
        host.reconcileRoleTools();
      } catch {
        try {
          host.pi.setActiveTools(
            host.executionTools?.() ?? host.normalizeLeadTools(host.getLeadTools() ?? []),
          );
        } catch (restoreError) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", restoreError);
          try {
            host.pi.setActiveTools(host.normalizeLeadTools([]));
          } catch (failClosedError) {
            host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", failClosedError);
          }
        }
      }
      try {
        lease.release();
      } catch (releaseError) {
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        host.reconcileRoleTools();
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", releaseError);
      }
      try {
        host.persistRole("lead");
        if (host.coordinationHealthy()) host.persistCoordinatorState();
        if (host.coordinationHealthy()) void host.scheduleCoordinatorPresence(ctx);
      } catch {}
      throw error;
    }
    return "Chief mode active.";
  };
  const prepareManagerScope = async (
    ctx: ExtensionContext,
    checkCurrent: () => void,
    intent?: CoordinatorStartAttempt,
  ) => {
    const { paneId, tabId, workspaceId } = host.identity;
    const coreManager = !!host.managerScope;
    if (!coreManager && (!paneId || !tabId || !workspaceId))
      throw new Error("/manager requires a Herdr Lead identity");
    const sessionId = ctx.sessionManager.getSessionId();
    let scope: Awaited<ReturnType<typeof localRepositoryScope>> | undefined;
    try {
      scope = coreManager
        ? await host.managerScope!(ctx)
        : await localRepositoryScope(host.pi, ctx, workspaceId!, ctx.signal);
    } catch (error) {
      if (
        coreManager ||
        intent ||
        !(error instanceof OperationError) ||
        error.detail.details?.herdrCode !== "not_git_worktree"
      )
        throw error;
      const skipConfirmation = readConfig().managerGitBootstrapWithoutConfirmation;
      if (!ctx.hasUI && !skipConfirmation)
        throw new Error("/manager requires interactive confirmation to initialize Git");
      const verifyHerdrTarget = async (target: string) => {
        checkCurrent();
        if (!sameDirectory(ctx.cwd, target))
          throw new Error("Manager activation cancelled because the workspace changed");
        const pane = (
          await host.runHerdr(host.pi, ctx, ["pane", "get", paneId!], {
            signal: ctx.signal,
          })
        )?.pane;
        const workspace = (
          await host.runHerdr(host.pi, ctx, ["workspace", "get", workspaceId!], {
            signal: ctx.signal,
          })
        )?.workspace;
        checkCurrent();
        const paneCwd = pane?.cwd;
        if (
          pane?.pane_id !== paneId ||
          pane?.tab_id !== tabId ||
          pane?.workspace_id !== workspaceId ||
          workspace?.workspace_id !== workspaceId ||
          typeof paneCwd !== "string" ||
          !isAbsolute(paneCwd) ||
          !sameDirectory(paneCwd, target) ||
          ctx.sessionManager.getSessionId() !== sessionId ||
          host.identity.workspaceId !== workspaceId ||
          host.identity.paneId !== paneId ||
          host.identity.tabId !== tabId
        )
          throw new Error(
            "Manager activation cancelled because Herdr workspace identity does not match the approved directory",
          );
      };
      checkCurrent();
      const prepared = await ensureManagerGitRepository(host.pi, ctx.cwd, {
        signal: ctx.signal,
        createIfMissing: true,
        verifyApprovedTarget: verifyHerdrTarget,
        verifyPreparedRepository: async ({ canonicalRepoKey }) => {
          scope = await localRepositoryScope(host.pi, ctx, workspaceId!, ctx.signal);
          if (!scope.isPrimary || scope.canonicalRepoKey !== canonicalRepoKey)
            throw new Error(
              "Manager activation could not verify the initialized repository in Herdr",
            );
        },
        confirm: skipConfirmation
          ? undefined
          : (target) =>
              ctx.ui.confirm(
                "Initialize Git repository?",
                `Initialize ${target} with an empty initial commit, then start Manager mode? Existing files will not be committed.`,
              ),
      });
      if (!prepared) throw new Error("Manager activation cancelled.");
    }
    checkCurrent();
    if (!scope) throw new Error("Manager repository could not be verified");
    if (!scope.isPrimary) throw new Error("/manager is available only in the primary workspace");
    if (
      intent &&
      (scope.canonicalRepoKey !== intent.canonicalRepoKey ||
        !sameDirectory(scope.checkoutPath, intent.checkoutPath))
    )
      throw new Error("Manager startup intent does not match the verified repository");
    if (
      !coreManager &&
      !(await host.remoteChiefAgent(ctx, {
        piSessionId: sessionId,
        piSessionFile: ctx.sessionManager.getSessionFile(),
        paneId: paneId!,
        tabId: tabId!,
        workspaceId: workspaceId!,
      }))
    )
      throw new Error("Manager identity changed during activation");
    checkCurrent();
    return scope;
  };
  const establishManagerUnderAdmission = async (
    ctx: ExtensionContext,
    intent?: CoordinatorStartAttempt,
    prepared?: PreparedManager,
    checkCurrent = () => {},
    verify = () => {},
  ): Promise<string> => {
    if (
      host.processRole !== "lead" ||
      host.controllerScope.kind !== "root" ||
      state.chiefMode !== "inactive" ||
      state.controllerRole !== "lead" ||
      state.roleSuspended
    )
      throw new Error("/manager requires an ordinary Lead");
    const { paneId, tabId, workspaceId } = host.identity;
    const coreManager = !!host.managerScope;
    if (!coreManager && (!paneId || !tabId || !workspaceId))
      throw new Error("/manager requires a Herdr Lead identity");
    const sessionId = ctx.sessionManager.getSessionId();
    const assertCurrent = () => {
      checkCurrent();
      if (ctx.sessionManager.getSessionId() !== sessionId)
        throw new Error("Manager activation cancelled because the session changed");
      host.activationGuard(sessionId, "Manager");
    };
    assertCurrent();
    if (
      intent &&
      (intent.role !== "manager" ||
        !intent.canonicalRepoKey ||
        intent.sessionId !== sessionId ||
        (!coreManager &&
          (intent.workspaceId !== workspaceId ||
            intent.paneId !== paneId ||
            intent.tabId !== tabId)) ||
        !sameDirectory(intent.checkoutPath, ctx.cwd) ||
        host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId))
    )
      throw new Error("Manager startup intent does not match the current session and placement");
    const scope = prepared?.scope ?? (await prepareManagerScope(ctx, assertCurrent, intent));
    assertCurrent();
    if (intent) {
      if (host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId))
        throw new Error("Manager startup requires a session with no persisted role");
      ctx.signal?.throwIfAborted();
      const existingBinding = readCoordinatorDefinitionBinding(
        ctx.sessionManager.getEntries(),
        sessionId,
      );
      const selectedDefinition = intent.definition ?? MANAGER_DEFINITION_NAME;
      if (
        existingBinding &&
        (existingBinding.category !== "manager" || existingBinding.name !== selectedDefinition)
      )
        throw new Error("Manager startup definition conflicts with immutable session binding");
      if (!existingBinding)
        host.pi.appendEntry(COORDINATOR_DEFINITION_ENTRY, {
          version: 1,
          sessionId,
          category: "manager",
          name: selectedDefinition,
        });
    }
    const profile = prepared?.profile ?? host.prepareSupervisoryProfile(ctx, "manager");
    host.captureInheritedTools?.();
    const previousTools = host.getLeadTools() ?? host.normalizeLeadTools(host.pi.getActiveTools());
    let lease: ManagerLease;
    try {
      lease = claimManagerLease(
        {
          build: host.build,
          piSessionId: sessionId,
          piSessionFile: ctx.sessionManager.getSessionFile(),
          ...(coreManager
            ? { nativeIdentity: host.managerIdentity!() }
            : { paneId: paneId!, tabId: tabId!, workspaceId: workspaceId! }),
          repoKey: scope.repoKey,
          canonicalRepoKey: scope.canonicalRepoKey,
        },
        roleSupervisionRuntime(),
      );
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError)
        throw new Error("This project already has an active Manager");
      throw error;
    }
    try {
      state.managerModeGeneration++;
      state.managerLease = lease;
      state.controllerRole = "manager";
      host.commitSupervisoryProfile(profile);
      if (!host.getLeadTools())
        host.setLeadTools(host.normalizeLeadTools(host.pi.getActiveTools()));
      host.persistRole("manager");
      if (!host.persistCoordinatorState())
        throw new Error("Manager coordination state could not be persisted");
      if (
        !coreManager &&
        !(await host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(lease.descriptor)))
      )
        throw new Error("Manager could not be verified in Herdr");
      assertCurrent();
      const currentScope = coreManager
        ? await host.managerScope!(ctx)
        : await localRepositoryScope(host.pi, ctx, workspaceId!, ctx.signal);
      assertCurrent();
      if (
        !currentScope.isPrimary ||
        !sameDirectory(currentScope.repoKey, scope.repoKey) ||
        currentScope.canonicalRepoKey !== scope.canonicalRepoKey ||
        !sameDirectory(currentScope.checkoutPath, scope.checkoutPath) ||
        (!coreManager &&
          !(await host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(lease.descriptor)))) ||
        ctx.sessionManager.getSessionId() !== sessionId
      )
        throw new Error("Manager identity changed during activation");
      assertCurrent();
      host.reconcileRoleTools();
      if (!intent) {
        host.clearNormalUI();
        host.startSupervisionUI(ctx);
      }
      host.advancePeerPresenceGeneration();
      if (host.coordinationHealthy()) await host.scheduleCoordinatorPresence(ctx);
      assertCurrent();
      if (!intent) await host.publishLeadRole(ctx, "inactive", state.chiefModeGeneration);
      assertCurrent();
      verify();
      if (!publishManagerRecovery(ctx, lease, !!intent) && lease.descriptor.piSessionFile)
        pendingManagerRecovery = lease;
    } catch (error) {
      if (pendingManagerRecovery === lease) pendingManagerRecovery = undefined;
      if (state.managerLease !== lease || ctx.sessionManager.getSessionId() !== sessionId)
        throw error;
      state.controllerRole = "lead";
      state.managerLease = undefined;
      host.commitSupervisoryProfile(undefined);
      host.setLeadTools(previousTools);
      try {
        lease.release();
      } catch (releaseError) {
        state.managerLease = lease;
        state.controllerRole = "manager";
        state.roleSuspended = true;
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", releaseError);
      }
      try {
        host.persistRole("lead");
      } catch (rollbackError) {
        state.roleSuspended = true;
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", rollbackError);
      }
      if (state.roleSuspended) host.markLeadCoordinationUnhealthy(ctx);
      else host.persistLeadCoordination();
      host.reconcileRoleTools();
      host.clearSupervisionUI();
      host.startNormalUI(ctx);
      throw error;
    }
    if (!intent) {
      try {
        await reconcileCurrentManagerAssignments(ctx);
      } catch (error) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
      }
    }
    return "Manager mode active.";
  };
  const leaveManagerUnderAdmission = async (
    ctx: ExtensionContext,
    checkCurrent?: () => void,
  ): Promise<void> => {
    if (state.controllerRole !== "manager" || !state.managerLease)
      throw new Error("Manager mode is not active");
    host.invalidateManagerRemovalRequests?.(ctx);
    state.managerModeGeneration++;
    state.controllerRole = "lead";
    try {
      host.persistRole("lead");
      if (!host.persistCoordinatorState())
        throw new Error("Lead coordination state could not be persisted");
      const reference = durableManagerRecoveryReference(
        state.managerLease.descriptor,
        ctx.cwd,
        "lead",
      );
      if (reference) removeManagerRecoveryReference(roleSupervisionRuntime(), reference);
    } catch (error) {
      state.controllerRole = "manager";
      try {
        host.persistRole("manager");
        if (!host.persistCoordinatorState())
          throw new Error("Manager coordination state could not be restored");
      } catch (rollbackError) {
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", rollbackError);
        host.reconcileRoleTools();
      }
      throw error;
    }
    pendingManagerRecovery = undefined;
    host.advancePeerPresenceGeneration();
    host.removeCoordinatorPresence();
    try {
      state.managerLease.release();
    } catch (error) {
      state.managerLease = undefined;
      state.roleSuspended = true;
      host.markLeadCoordinationUnhealthy(ctx);
      host.reconcileRoleTools();
      throw error;
    }
    state.managerLease = undefined;
    host.commitSupervisoryProfile(undefined);
    host.reconcileRoleTools();
    host.clearSupervisionUI();
    host.startNormalUI(ctx);
    if (host.coordinationHealthy()) await host.scheduleCoordinatorPresence(ctx);
    checkCurrent?.();
    await host.publishLeadRole(ctx, "inactive", state.chiefModeGeneration);
  };
  const deactivateChief = async (ctx: ExtensionContext, checkCurrent?: () => void) => {
    state.chiefModeGeneration++;
    host.advanceChiefInboxGeneration();
    host.clearChiefInboxTimer();
    host.clearSupervisionUI?.();
    if (state.leadContext)
      await host.publishLeadRole(state.leadContext, "suspended", state.chiefModeGeneration);
    checkCurrent?.();
    // Explicit transitions already own the ordinary execution projection.
    if (!checkCurrent) await host.restoreLeadExecution?.(ctx);
    checkCurrent?.();
    host.commitSupervisoryProfile(undefined);
    const error = host.enterLead(ctx);
    await host.waitForPeerPresence();
    checkCurrent?.();
    if (process.env.HERDR_SOCKET_PATH) host.startChiefInbox(ctx);
    host.startNormalUI?.(ctx);
    return error;
  };
  const readLeaseLock = (path: string) => {
    try {
      host.statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    return readOptionalProcessLockStatus(path);
  };
  const preflightManager = (scope: PreparedManager["scope"]): void => {
    const runtime = roleSupervisionRuntime();
    const key = scope.canonicalRepoKey;
    if (!readManagerLockStatus(`${managerDescriptorPath(key)}.lock`)?.live) return;
    // Preserve live cross-profile and cross-socket conflict diagnostics.
    host.readManagerDescriptorStatus(runtime, key);
    throw new Error("This project already has an active Manager");
  };
  const preflightChief = (): void => {
    if (readLeaseLock(host.supervisionRuntime().lock)?.live)
      throw new ProcessLockOccupiedError("A Chief is already active in this Herdr runtime.");
  };
  let explicitTransition: { mutating: boolean } | undefined;
  let navigationGeneration = 0;
  const explicitInProgress = () => !!explicitTransition;
  const mutationInProgress = () => explicitTransition?.mutating === true;
  const invalidateNavigation = () => {
    navigationGeneration++;
  };
  const beforeNavigation = () => {
    if (mutationInProgress()) return { cancel: true };
    invalidateNavigation();
  };
  const switchRole = async (
    ctx: ExtensionCommandContext,
    target: RoleTarget,
    refresh = false,
  ): Promise<string> => {
    if (explicitTransition) throw new Error("A role switch is already in progress");
    if (
      host.processRole !== "lead" ||
      host.controllerScope.kind !== "root" ||
      !host.explicitSessionCurrent?.(ctx)
    )
      throw new Error(
        "Role selection requires an ordinary Lead session. Managed Leads use managed-lead; use Pi /fork or /clone to continue independently (same Git checkout).",
      );
    const sessionId = ctx.sessionManager.getSessionId();
    const generation = state.sessionGeneration;
    const navigation = navigationGeneration;
    const source = activeLeadRole(state);
    const chiefGeneration = state.chiefModeGeneration;
    const managerGeneration = state.managerModeGeneration;
    const chiefLease = state.chiefLease;
    const managerLease = state.managerLease;
    const token = { mutating: false };
    explicitTransition = token;
    const sameSession = () =>
      explicitTransition === token &&
      state.sessionGeneration === generation &&
      navigationGeneration === navigation &&
      ctx.sessionManager.getSessionId() === sessionId &&
      host.explicitSessionCurrent?.(ctx);
    const checkIdentity = () => {
      if (!sameSession())
        throw new Error(
          "Role selection cancelled because the session changed or the branch changed",
        );
    };
    const checkHealthy = () => {
      checkIdentity();
      if (state.roleSuspended || !host.coordinationHealthy() || host.explicitLifecycleBlocked?.())
        throw new Error("Role selection requires healthy coordination and no hierarchy shutdown");
    };
    const checkSource = () => {
      checkHealthy();
      if (
        source !== activeLeadRole(state) ||
        chiefGeneration !== state.chiefModeGeneration ||
        managerGeneration !== state.managerModeGeneration ||
        chiefLease !== state.chiefLease ||
        managerLease !== state.managerLease
      )
        throw new Error("Source role changed during role selection");
    };
    const verifyRole = (role: SessionRole): void => {
      checkHealthy();
      const branch = host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId);
      if (activeLeadRole(state) !== role || (branch?.role ?? "lead") !== role)
        throw new Error("Runtime and saved role do not agree");
      if (role === "manager") {
        const lease = state.managerLease;
        if (!lease || state.chiefLease) throw new Error("Manager authority is unavailable");
        const status = host.readManagerDescriptorStatus(
          lease.runtime,
          lease.descriptor.canonicalRepoKey,
        );
        if (!status?.live || !host.sameManagerDescriptor(status.descriptor, lease.descriptor))
          throw new Error("Manager authority could not be verified");
      } else if (role === "chief") {
        const lease = state.chiefLease;
        if (
          !lease ||
          state.managerLease ||
          !host.chiefLeaseIsHeld(lease.runtime) ||
          !host.sameChiefDescriptor(
            host.readChiefDescriptor(lease.runtime.descriptor),
            lease.descriptor,
          )
        )
          throw new Error("Chief authority could not be verified");
      } else if (state.chiefLease || state.managerLease) {
        throw new Error("Supervisory authority was not released");
      }
    };
    const verifyReleased = () => {
      const claim = chiefLease?.descriptor.claim ?? managerLease?.descriptor.claim;
      if (!claim) return;
      const status = chiefLease
        ? readLeaseLock(chiefLease.runtime.lock)
        : managerLease &&
          readManagerLockStatus(
            `${managerDescriptorPath(managerLease.descriptor.canonicalRepoKey)}.lock`,
          );
      if (status?.live && status.claim.pid === claim.pid && status.claim.id === claim.id)
        throw new Error("Original supervisory lease was not released");
    };
    let departed = false;
    try {
      checkSource();
      await ctx.waitForIdle();
      checkSource();
      verifyRole(source);
      if (refresh && (target.role === "lead" || target.role !== source))
        throw new Error(`/${target.role}-refresh requires active ${target.role} mode`);

      const lead = target.role === "lead" ? host.prepareLead?.(ctx, target.mode) : undefined;
      const supervisor =
        target.role === "lead" ? undefined : host.prepareSupervisoryProfile(ctx, target.role);
      const managerScope =
        target.role === "manager" && source !== "manager"
          ? await prepareManagerScope(ctx, checkSource)
          : undefined;
      if (
        target.role === "chief" &&
        managerLease &&
        !(await host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(managerLease.descriptor)))
      )
        throw new Error("Herdr placement changed before Chief activation");
      const revalidateTarget = () => {
        // Retry failed publication cleanup only under admission, before reading its lock.
        if (managerScope && !pendingManagerRelease) preflightManager(managerScope);
        if (target.role === "chief" && source !== "chief") {
          const { paneId, tabId, workspaceId } = host.identity;
          if (!host.managerIdentity?.() && (!paneId || !tabId || !workspaceId))
            throw new Error("Chief requires a verified terminal identity");
          preflightChief();
        }
      };
      checkSource();
      try {
        revalidateTarget();
      } catch (error) {
        if (
          target.role === "chief" &&
          error instanceof ProcessLockOccupiedError &&
          ctx.mode === "tui" &&
          ctx.hasUI
        )
          await host.focusExistingChief(ctx);
        throw error;
      }

      const admission = acquireRoleAdmission(ctx);
      try {
        return await withRootDelegationExclusion(ctx, async () => {
          checkSource();
          verifyRole(source);
          if (managerScope) retryPendingManagerRelease();
          revalidateTarget();
          if (!ctx.isIdle()) throw new Error("Pi is no longer idle; retry role selection");
          token.mutating = true;
          if (source === target.role && target.role !== "lead") {
            const previous = host.currentSupervisoryProfile(ctx, target.role);
            const previousTools = host.pi.getActiveTools();
            try {
              host.commitSupervisoryProfile(supervisor);
              host.reconcileRoleTools();
            } catch (error) {
              host.commitSupervisoryProfile(previous);
              host.pi.setActiveTools(previousTools);
              throw error;
            }
            verifyRole(target.role);
            return target.role === "manager"
              ? "Manager profile refreshed."
              : "Chief profile refreshed.";
          }
          if (source === "lead" && target.role === "chief") host.captureInheritedTools?.();
          if (source === "manager") await leaveManagerUnderAdmission(ctx, checkIdentity);
          if (source === "chief") {
            const error = await deactivateChief(ctx, checkIdentity);
            if (error) throw error;
          }
          if (source !== "lead") {
            departed = true;
            checkIdentity();
            verifyReleased();
          }
          verifyRole("lead");

          // After departure only session/navigation identity is invariant;
          // activation deliberately changes role and generation.
          if (target.role === "manager" && managerScope && supervisor) {
            const result = await establishManagerUnderAdmission(
              ctx,
              undefined,
              { scope: managerScope, profile: supervisor },
              checkIdentity,
              () => verifyRole("manager"),
            );
            checkIdentity();
            return result;
          }
          if (target.role === "chief" && supervisor)
            return activateChiefUnderAdmission(ctx, false, supervisor, () => verifyRole("chief"));
          if (target.role !== "lead" || !lead || !host.applyLead)
            throw new Error("Destination profile is unavailable");
          host.applyLead(ctx, lead);
          verifyRole("lead");
          return `Lead execution: ${lead.definition.name === FLEXIBLE_LEAD_DEFINITION_NAME || lead.definition.name === ORCHESTRATOR_LEAD_DEFINITION_NAME ? lead.mode : lead.definition.name}`;
        });
      } finally {
        admission.release();
      }
    } catch (error) {
      if (token.mutating && sameSession()) {
        if (!state.roleSuspended) {
          try {
            verifyRole(departed || activeLeadRole(state) === "lead" ? "lead" : source);
            if (activeLeadRole(state) === "lead") {
              verifyReleased();
              if (source !== "lead" && !host.ordinaryProfileName?.())
                throw new Error("Ordinary Lead execution could not be verified");
            }
          } catch {
            state.roleSuspended = true;
            host.markLeadCoordinationUnhealthy(ctx);
            host.reconcileRoleTools();
          }
        }
        const active = activeLeadRole(state);
        const actual = state.roleSuspended
          ? "suspended"
          : active === "lead"
            ? (host.ordinaryProfileName?.() ?? "Lead")
            : active === "chief"
              ? "Chief"
              : "Manager";
        if (source !== "lead" || state.roleSuspended)
          throw new Error(
            `${String(error).replace(/^Error: /, "")}
Current role: ${actual}.`,
            { cause: error },
          );
      }
      throw error;
    } finally {
      if (explicitTransition === token) {
        const resume = sameSession();
        explicitTransition = undefined;
        if (resume) host.resumeExecutionDelivery?.(ctx);
      }
    }
  };
  const failClosedRole = async (ctx: ExtensionContext, error: unknown): Promise<void> => {
    host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", error);
    if (!host.getLeadTools()) host.setLeadTools(host.normalizeLeadTools(host.pi.getActiveTools()));
    try {
      host.persistRole("lead");
    } catch (persistError) {
      host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", persistError);
    }
    host.markLeadCoordinationUnhealthy(ctx);
    if (state.chiefMode !== "inactive") {
      try {
        await deactivateChief(ctx);
      } catch (transitionError) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", transitionError);
        host.enterLead(ctx, false);
      }
    } else host.enterLead(ctx, false);
    host.pi.setActiveTools(
      host.pi.getActiveTools().filter((name: string) => !host.supervisorTools.includes(name)),
    );
  };
  const reconcileBranchRole = async (ctx: ExtensionContext): Promise<void> => {
    let branchRole;
    try {
      branchRole = host.sessionLeadRoleState(
        ctx.sessionManager.getBranch(),
        ctx.sessionManager.getSessionId(),
      );
    } catch (error) {
      await failClosedRole(ctx, error);
      return;
    }
    // Manager recovery is exact-session startup only. A historical checkpoint
    // cannot reacquire its prior lease. Leaving a live Manager on a different
    // branch of the session must also revoke its current lease and projection.
    if (state.controllerRole === "manager" && branchRole?.role !== "manager") {
      try {
        const admission = acquireRoleAdmission(ctx);
        try {
          await withRootDelegationExclusion(ctx, async () => leaveManagerUnderAdmission(ctx));
        } finally {
          admission.release();
        }
      } catch (error) {
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        host.reconcileRoleTools();
        throw error;
      }
      return;
    }
    if (branchRole?.role === "manager" && state.controllerRole !== "manager") {
      if (state.chiefMode !== "inactive") await deactivateChief(ctx);
      else host.enterLead(ctx);
      return;
    }
    if (branchRole?.role === "chief") {
      if (!host.getLeadTools()) host.setLeadTools([...branchRole.leadTools]);
      if (state.chiefMode === "active" && host.isCurrentChief(ctx)) {
        host.reconcileRoleTools();
        return;
      }
      if (state.chiefMode === "active") await deactivateChief(ctx);
      try {
        await host.activateChief(ctx, true);
      } catch (error) {
        if (error instanceof ProcessLockOccupiedError) host.enterSuspended(ctx);
        else {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", error);
          if (state.chiefActivationRollback) state.chiefActivationRollback = false;
          else host.enterLead(ctx);
        }
      }
      return;
    }
    if (!host.getLeadTools()) host.setLeadTools(host.normalizeLeadTools(host.pi.getActiveTools()));
    if (state.chiefMode !== "inactive") await deactivateChief(ctx);
    else host.reconcileRoleTools();
  };
  const reconcileRoleTools = (): void => {
    if (host.controllerScope?.kind !== "root") return;
    if (host.isQuarantinedSession?.()) {
      host.pi.setActiveTools([]);
      return;
    }
    try {
      host.captureInheritedTools?.();
    } catch (error) {
      if (state.leadContext)
        host.appendDurableError(host.pi, state.leadContext, "pi_herdsman_state_error", error);
      // Retry only while the current execution still authorizes inheritance;
      // restoration can invalidate it without clearing the previous marker.
      const inheritingExecution = host.inheritedProjection?.();
      const canRetryCapture =
        !state.roleSuspended &&
        state.chiefMode === "inactive" &&
        activeLeadRole(state) === "lead" &&
        inheritingExecution !== undefined;
      if (canRetryCapture) {
        const current = host.pi.getActiveTools();
        const baseline = host.normalizeLeadTools(
          current.filter(
            (name) =>
              !inheritingExecution.excluded.some((pattern) => matchesToolPattern(pattern, name)),
          ),
        );
        const permitted = host.withSelectedSupervisor?.(baseline) ?? baseline;
        if (!sameToolSelection(current, permitted)) host.pi.setActiveTools(permitted);
        return;
      }
      host.setInheritedProjection?.(undefined);
    }
    if (state.controllerRole === "manager" && !state.roleSuspended) {
      let held = false;
      try {
        const descriptor =
          state.managerLease &&
          host.readManagerDescriptor(
            roleSupervisionRuntime(),
            state.managerLease.descriptor.canonicalRepoKey,
          );
        held =
          !!descriptor &&
          !!state.managerLease &&
          host.sameManagerDescriptor(descriptor, state.managerLease.descriptor);
      } catch {}
      if (!held) {
        state.roleSuspended = true;
        host.advancePeerPresenceGeneration();
        host.removeCoordinatorPresence();
        if (state.leadContext)
          void host.publishLeadRole(state.leadContext, "suspended", state.chiefModeGeneration);
      }
    }
    if (state.roleSuspended || state.chiefMode === "suspended") {
      host.setInheritedProjection?.(undefined);
      if (host.isManagedSession?.()) {
        host.pi.setActiveTools(host.executionTools?.() ?? []);
        return;
      }
      const baseline = host.normalizeBaseTools(host.getLeadTools() ?? host.pi.getActiveTools());
      const management = state.leadContext ? host.ownedAgentManagementTools(state.leadContext) : [];
      host.pi.setActiveTools([...new Set([...baseline, ...management])]);
      return;
    }
    if (activeLeadRole(state) === "chief") {
      host.setInheritedProjection?.(undefined);
      host.pi.setActiveTools(
        (state.leadContext && host.supervisoryTools(state.leadContext, "chief")) ?? [
          ...host.chiefTools,
        ],
      );
      return;
    }
    if (activeLeadRole(state) === "manager") {
      host.setInheritedProjection?.(undefined);
      const managerTools = (state.leadContext &&
        host.supervisoryTools(state.leadContext, "manager")) ?? [...host.managerTools];
      if (!sameToolSelection(host.pi.getActiveTools(), managerTools))
        host.pi.setActiveTools(managerTools);
      return;
    }
    const current = host.pi.getActiveTools();
    const source = host.getLeadTools()
      ? [...host.getLeadTools()!]
      : host.normalizeBaseTools(current);
    const next = host.executionTools?.() ?? host.normalizeLeadTools(source);
    if (!sameToolSelection(current, next)) host.pi.setActiveTools(next);
    const projection = host.inheritedProjection?.(next);
    host.setInheritedProjection?.(
      !state.roleSuspended &&
        projection !== undefined &&
        sameToolSelection(host.pi.getActiveTools(), next)
        ? projection
        : undefined,
    );
  };
  const resolveControllerRole = (
    ctx: ExtensionContext,
    requestedRole: SessionRole,
    optional = false,
    reloading = false,
    admittedClaim?: ProcessLockClaim,
  ): Promise<void> => {
    if (admittedClaim) {
      if (!coordinatorAdmissionIsCurrent(admittedClaim))
        throw new Error("Coordinator admission claim changed during startup");
      return resolveControllerRoleUnderAdmission(ctx, requestedRole, optional, reloading);
    }
    let admission: ReturnType<typeof acquireCoordinatorAdmission>;
    try {
      admission = acquireRoleAdmission(ctx);
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) {
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        reconcileRoleTools();
      }
      throw error;
    }
    try {
      return resolveControllerRoleUnderAdmission(ctx, requestedRole, optional, reloading).finally(
        () => admission.release(),
      );
    } catch (error) {
      admission.release();
      throw error;
    }
  };
  const resolveControllerRoleUnderAdmission = (
    ctx: ExtensionContext,
    requestedRole: SessionRole,
    optional = false,
    reloading = false,
    recoveryIntent?: CoordinatorStartAttempt,
  ): Promise<void> => {
    const generation = state.sessionGeneration;
    const assertRecoveryIntent = () => {
      if (!recoveryIntent) return;
      const runtime = roleSupervisionRuntime();
      const { sessionId, canonicalRepoKey, recoverySessionFile, admission } = recoveryIntent;
      const file = ctx.sessionManager.getSessionFile();
      const reference = canonicalRepoKey
        ? readManagerRecoveryReference(runtime, canonicalRepoKey)
        : undefined;
      ctx.signal?.throwIfAborted();
      if (
        recoveryIntent.role !== "manager" ||
        !admission ||
        !coordinatorAdmissionIsCurrent(admission) ||
        ctx.sessionManager.getSessionId() !== sessionId ||
        host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId)?.role !== "manager" ||
        !file ||
        !recoverySessionFile ||
        !sameObservedSessionPath(file, recoverySessionFile) ||
        reference?.piSessionId !== sessionId ||
        !sameObservedSessionPath(reference.piSessionFile, recoverySessionFile) ||
        recoveryIntent.workspaceId !== host.identity.workspaceId ||
        recoveryIntent.paneId !== host.identity.paneId ||
        recoveryIntent.tabId !== host.identity.tabId ||
        !sameDirectory(recoveryIntent.checkoutPath, ctx.cwd)
      )
        throw new Error(
          "Manager recovery intent does not match current admission, session, and placement",
        );
    };
    assertRecoveryIntent();
    const resolve = (profile?: SupervisoryProfile, commit = true) => {
      const pending = resolveLeadControllerRole(
        state,
        ctx,
        requestedRole,
        {
          identity: host.identity,
          build: host.build,
          localRepositoryScope: async (workspaceId, signal) => {
            try {
              const scope = await localRepositoryScope(host.pi, ctx, workspaceId, signal);
              if (
                recoveryIntent &&
                (!scope.isPrimary ||
                  scope.canonicalRepoKey !== recoveryIntent.canonicalRepoKey ||
                  !sameDirectory(scope.checkoutPath, recoveryIntent.checkoutPath))
              )
                throw new Error("Manager recovery intent does not match the verified repository");
              return scope;
            } catch (error) {
              if (!recoveryIntent) throw error;
              // Explicit recovery refusal must not rewrite the saved role.
              throw new Error("Manager recovery repository verification failed", {
                cause: error,
              });
            }
          },
          claimManagerLease: (descriptor) => {
            if (recoveryIntent) {
              assertRecoveryIntent();
            }
            return claimManagerLease(descriptor);
          },
          coordinationHealthy: host.coordinationHealthy,
          verifyManagerIdentity: (descriptor) =>
            host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(descriptor)),
          verifyCurrentIdentity: async () => {
            const identity = await host.remoteChiefAgent(ctx, {
              piSessionId: ctx.sessionManager.getSessionId(),
              piSessionFile: ctx.sessionManager.getSessionFile(),
              ...host.identity,
            } as Pick<
              ChiefDescriptor,
              "piSessionId" | "piSessionFile" | "paneId" | "tabId" | "workspaceId"
            >);
            assertRecoveryIntent();
            return identity;
          },
          unresolvedManagerLease: () => {
            host.markLeadCoordinationUnhealthy(ctx);
            reconcileRoleTools();
          },
          activationGuard: host.activationGuard,
          persistLeadRole: () => host.persistRole("lead"),
          isCurrent: () => state.sessionGeneration === generation,
        },
        optional,
      );
      if (!commit) return pending;
      return pending.then(() => {
        if (state.sessionGeneration !== generation) return;
        const lease = state.managerLease;
        if (lease && requestedRole === "manager" && !state.roleSuspended) {
          try {
            if (!host.persistLeadCoordination())
              throw new Error("Manager coordination state could not be persisted");
            if (!publishManagerRecovery(ctx, lease, !reloading) && lease.descriptor.piSessionFile)
              pendingManagerRecovery = lease;
          } catch (error) {
            state.roleSuspended = true;
            host.markLeadCoordinationUnhealthy(ctx);
            lease.release();
            state.managerLease = undefined;
            throw error;
          }
        }
        host.commitSupervisoryProfile(
          state.controllerRole === "manager" && !state.roleSuspended ? profile : undefined,
        );
      });
    };
    if (requestedRole !== "manager" && !optional) return resolve(undefined, false);
    let profile: SupervisoryProfile | undefined;
    if (requestedRole === "manager" || optional) {
      try {
        profile = host.prepareSupervisoryProfile(ctx, "manager");
      } catch (error) {
        if (optional) throw error;
        profile = host.fallbackSupervisoryProfile(ctx, "manager");
        host.appendDurableError(host.pi, ctx, "pi_herdsman_definition_error", error);
      }
    }
    return resolve(profile);
  };
  const finalizeOptionalManagerStartup = (ctx: ExtensionContext): void => {
    if (state.controllerRole !== "manager" || state.roleSuspended || !state.managerLease) return;
    try {
      if (!host.persistLeadCoordination())
        throw new Error("Manager coordination state could not be published");
      host.assertCurrentLeadCoordination(ctx);
      host.persistRole("manager");
      return;
    } catch (error) {
      const lease = state.managerLease;
      state.managerLease = undefined;
      state.controllerRole = "lead";
      try {
        lease.release();
      } catch (releaseError) {
        state.managerLease = lease;
        state.controllerRole = "manager";
        state.roleSuspended = true;
        host.markLeadCoordinationUnhealthy(ctx);
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", releaseError);
        try {
          reconcileRoleTools();
        } catch (toolsError) {
          host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", toolsError);
        }
        host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
        return;
      }
      try {
        reconcileRoleTools();
      } catch (toolsError) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", toolsError);
      }
      host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
      if (!host.persistLeadCoordination()) return;
      try {
        host.assertCurrentLeadCoordination(ctx);
      } catch (leadError) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", leadError);
      }
    }
  };
  const persistPendingManagerRecovery = async (ctx: ExtensionContext): Promise<void> => {
    const lease = pendingManagerRecovery;
    if (
      !lease ||
      state.roleSuspended ||
      state.managerLease !== lease ||
      ctx.sessionManager.getSessionId() !== lease.descriptor.piSessionId ||
      !lease.descriptor.piSessionFile
    )
      return;
    const current = () =>
      pendingManagerRecovery === lease &&
      state.managerLease === lease &&
      !state.roleSuspended &&
      ctx.sessionManager.getSessionId() === lease.descriptor.piSessionId;
    try {
      if (!lstatSync(lease.descriptor.piSessionFile, { throwIfNoEntry: false })) return;
      const descriptor = lease.descriptor;
      const native = "nativeIdentity" in descriptor;
      const scope = native
        ? await host.managerScope!(ctx, true)
        : await localRepositoryScope(host.pi, ctx, descriptor.workspaceId, ctx.signal);
      if (!current()) return;
      const status = host.readManagerDescriptorStatus(lease.runtime, scope.canonicalRepoKey);
      if (
        !scope.isPrimary ||
        scope.canonicalRepoKey !== lease.descriptor.canonicalRepoKey ||
        !status?.live ||
        !host.sameManagerDescriptor(status.descriptor, lease.descriptor) ||
        (native
          ? !isDeepStrictEqual(host.managerIdentity?.(), descriptor.nativeIdentity)
          : !(await host.remoteChiefAgent(ctx, requireHerdrManagerPlacement(lease.descriptor))))
      )
        throw new Error("Manager identity could not be verified before recovery publication");
      if (!current()) return;
      publishManagerRecovery(ctx, lease, true);
      pendingManagerRecovery = undefined;
    } catch (error) {
      if (!current()) return;
      pendingManagerRecovery = undefined;
      state.roleSuspended = true;
      host.markLeadCoordinationUnhealthy(ctx);
      try {
        lease.release();
        state.managerLease = undefined;
      } catch (releaseError) {
        host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", releaseError);
      }
      reconcileRoleTools();
      host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", error);
    }
  };
  const suspendMalformedRole = (ctx: ExtensionContext): void => {
    state.roleSuspended = true;
    try {
      state.managerLease?.release();
    } catch (error) {
      host.appendDurableError(host.pi, ctx, "pi_herdsman_role_error", error);
    }
    state.managerLease = undefined;
    reconcileRoleTools();
  };
  const activateLeadFromIntent = async (
    ctx: ExtensionContext,
    intent: CoordinatorStartAttempt,
  ): Promise<void> => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!intent.admission || !coordinatorAdmissionIsCurrent(intent.admission))
      throw new Error("Ordinary Lead startup intent has no current Coordinator admission claim");
    if (
      intent.role !== "lead" ||
      intent.sessionId !== sessionId ||
      !intent.tabId ||
      intent.workspaceId !== host.identity.workspaceId ||
      intent.paneId !== host.identity.paneId ||
      intent.tabId !== host.identity.tabId ||
      !sameDirectory(intent.checkoutPath, ctx.cwd) ||
      host.isManagedSession?.() ||
      host.sessionLeadRoleState(ctx.sessionManager.getBranch(), sessionId)
    )
      throw new Error(
        "Ordinary Lead startup intent does not match the fresh session and placement",
      );
    const binding = readCoordinatorDefinitionBinding(ctx.sessionManager.getEntries(), sessionId);
    if (intent.definition) {
      if (binding && (binding.category !== "lead" || binding.name !== intent.definition))
        throw new Error("Ordinary Lead definition conflicts with immutable session binding");
      if (!binding)
        host.pi.appendEntry(COORDINATOR_DEFINITION_ENTRY, {
          version: 1,
          sessionId,
          category: "lead",
          name: intent.definition,
        });
    }
    if (intent.leadMode) host.initializeOrdinaryLeadExecution?.(ctx, intent.leadMode);
    host.persistRole("lead");
  };
  const verifyAssignedLeadIntent = (
    ctx: ExtensionContext,
    intent: CoordinatorStartAttempt,
  ): void => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (
      intent.role !== "assigned-lead" ||
      intent.sessionId !== sessionId ||
      !intent.admission ||
      !coordinatorAdmissionIsCurrent(intent.admission) ||
      !intent.assignmentRepoKey ||
      !intent.branch ||
      (!intent.core &&
        (!intent.tabId ||
          intent.workspaceId !== host.identity.workspaceId ||
          intent.paneId !== host.identity.paneId ||
          intent.tabId !== host.identity.tabId)) ||
      !sameDirectory(intent.checkoutPath, ctx.cwd) ||
      !host.isManagedSession?.()
    )
      throw new Error(
        "Assigned Lead startup intent does not match the admitted session and placement",
      );
    const runtime = host.supervisionRuntime();
    if (intent.core) {
      const manager =
        intent.canonicalRepoKey && host.readManagerDescriptor(runtime, intent.canonicalRepoKey);
      if (
        !manager ||
        manager.leaseId !== intent.core.leaseId ||
        manager.repoKey !== intent.assignmentRepoKey ||
        manager.nativeIdentity?.backend !== "core" ||
        !isDeepStrictEqual(manager.nativeIdentity.binding, intent.core.owner)
      )
        throw new Error("Core Manager authority changed before assigned Lead claim");
      host.requireCompatibleBuild(host.build, manager.build, "supervision", "Core Manager");
    }
    const assignments = host.findProjectAssignmentBySession(
      runtime,
      intent.assignmentRepoKey,
      sessionId,
    );
    if (
      assignments.length !== 1 ||
      assignments[0]!.repoKey !== intent.assignmentRepoKey ||
      assignments[0]!.branch !== intent.branch ||
      assignments[0]!.id !== sessionId ||
      !assignments[0]!.piSessionFile ||
      !sameObservedSessionPath(assignments[0]!.piSessionFile, intent.sessionFile) ||
      (assignments[0]!.definition ?? MANAGED_LEAD_DEFINITION_NAME) !==
        (intent.definition ?? MANAGED_LEAD_DEFINITION_NAME) ||
      (assignments[0]!.checkoutPath !== undefined &&
        !sameDirectory(assignments[0]!.checkoutPath, intent.checkoutPath))
    )
      throw new Error(
        "Assigned Lead startup intent no longer matches its exact project assignment",
      );
  };
  return {
    beginShutdownRole,
    shutdownRole,
    beginSessionRole,
    activateChief,
    switchRole,
    explicitInProgress,
    mutationInProgress,
    beforeNavigation,
    invalidateNavigation,
    activateLeadFromIntent,
    verifyAssignedLeadIntent,
    activateManagerFromIntent: (ctx: ExtensionContext, intent: CoordinatorStartAttempt) => {
      if (intent.role !== "manager" || !coordinatorAdmissionIsCurrent(intent.admission))
        throw new Error("Manager startup intent has no current Coordinator admission claim");
      return establishManagerUnderAdmission(ctx, intent);
    },
    restoreManagerFromIntent: (ctx: ExtensionContext, intent: CoordinatorStartAttempt) =>
      resolveControllerRoleUnderAdmission(ctx, "manager", false, false, intent),
    deactivateChief,
    failClosedRole,
    reconcileBranchRole,
    reconcileRoleTools,
    resolveControllerRole,
    finalizeOptionalManagerStartup,
    persistPendingManagerRecovery,
    restoreChiefState: (ctx: ExtensionContext) => restoreLeadChiefState(ctx, host),
    suspendMalformedRole,
    shouldRestoreChief: (persistedRole: SessionRole) =>
      persistedRole === "chief" && state.controllerRole === "lead" && !state.roleSuspended,
    activeChiefGeneration: () =>
      state.chiefMode === "active" ? state.chiefModeGeneration : undefined,
    currentRoleGeneration: () => state.chiefModeGeneration,
    mayPublishLeadPresence: () =>
      state.chiefMode === "inactive" && !state.roleSuspended && host.coordinationHealthy(),
    canStartChiefInbox: () =>
      !state.roleSuspended &&
      (state.chiefMode === "inactive" || state.chiefMode === "active") &&
      (state.chiefMode === "active" || host.coordinationHealthy()),
    activeManager: () => state.controllerRole === "manager" && !state.roleSuspended,
    canRestoreChiefState: () => !state.roleSuspended,
    chiefModeInactive: () => state.chiefMode === "inactive",
    chiefModeActive: () => state.chiefMode === "active",
    leadPresentationAllowed: () => activeLeadRole(state) === "lead" && !state.roleSuspended,
    consumeChiefActivationRollback: () => {
      const rollback = state.chiefActivationRollback;
      state.chiefActivationRollback = false;
      return rollback;
    },
    currentWorktreeScope,
    projectAssignmentForScope,
    projectEvidenceForWorkspace,
    managerForScope,
    withProjectWorkLock,
    withProjectAssignmentLock,
    publishProjectMessage,
    currentManager,
    reconcileCurrentManagerAssignments,
    currentChief,
    currentChiefAuthority,
    currentSupervisor,
    resolveEffectiveSupervisor,
    retireRemovedProjectWork,
    reconcileProjectAssignments,
    clearLeadContext: () => {
      state.leadContext = undefined;
    },
  };
}
