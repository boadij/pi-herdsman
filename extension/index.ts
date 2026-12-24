import type { ProjectAssignment } from "./supervision.ts";
import { isDeepStrictEqual } from "node:util";
import { reconcileCoordinatorStartup } from "./coordinator-startup.ts";
import {
  assertCoreLaunchSupported,
  hasCoreManagedLaunch,
  hasCoreCoordinatorReservation,
  ordinaryCoreRestoreReservation,
  verifyOrdinaryRestorePrior,
  verifyOrdinaryRestoreLauncher,
  coreCoordinatorReservationRole,
  verifyCoreLive,
  verifyCoreForeground,
  coreTerminalAddress,
  detectTerminalEnvironment,
  observeOrdinaryCoreSession,
  observeManagedCoreSession,
  verifyCoreCoordinator,
  type CoreBinding,
  verifyOrdinaryCoreSession,
  coreWorkspace,
  coreStartupProof,
  verifyCoreStartup,
  observeCoreAgent,
  type OrdinaryCoreBinding,
} from "./herdr-core.ts";
import {
  coreTerminalOwner,
  coreManagedAdmission,
  launchCoreCoordinator,
  launchOrdinaryCoreRestore,
  readOrdinaryCoreRestoreTarget,
  settleOrdinaryCoreRestoreReady,
  settleCoreCoordinatorReady,
} from "./herdr-core-execution.ts";
import { createHierarchyShutdown } from "./lead/shutdown.ts";
import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  getAgentDir,
  getSelectListTheme,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  chiefGlobalInstructions as selectChiefGlobalInstructions,
  chiefSystemPrompt as buildChiefSystemPrompt,
} from "./chief-prompt.ts";
import { createChiefProjectRuntime, listUnsettledManagerLaunches } from "./chief-project.ts";
import { openWorkspace, renameWorkspace } from "./workspace-lifecycle.ts";
import { rememberCoordinatorTarget, resolveCoordinatorTarget } from "./coordinator-target.ts";
import { discoverEnvironment } from "./project-discovery.ts";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import packageMetadata from "../package.json" with { type: "json" };
import {
  formatRuntimeBuild,
  runtimeBuild,
  requireCompatibleBuild,
  sameRuntimeBuild,
} from "./compatibility.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  branchManagerGit,
  fetchManagerGit,
  inspectManagerGit,
  mergeManagerGit,
  pushManagerGit,
  switchManagerGit,
} from "./manager-git.ts";
import { acquireRepositoryMutationLock } from "./lead/project.ts";
import { COORDINATOR_TARGET_PATTERN } from "./coordinator-target.ts";
import {
  Container,
  fuzzyFilter,
  Input,
  Key,
  MouseRegion,
  matchesKey,
  SelectList,
  Spacer,
  Text as TuiText,
  type Component,
  type SelectItem,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { scanAgentStates } from "./mailbox.ts";
import { gitManagerRepositoryScope, gitRepositoryScope } from "./git.ts";
import type { OwnerMessageRecord } from "./mailbox.ts";
import {
  prepareMessageInput,
  FILE_HANDOFF_GUIDANCE,
  displayIdentity,
  isSpawnPlacement,
  type SpawnPlacement,
} from "./core.ts";
import {
  CHIEF_TOOLS,
  LEAD_COORDINATION_TOOLS,
  MANAGER_TOOLS,
  SUPERVISOR_TOOLS,
  agentDefinitionEnabled,
  agentDefinitionMetadata,
  contextAgentDefinitions,
  resolveDefinition,
  inspectDefinition,
  expandAgentBodyFiles,
  expandDefinitionBodyFragments,
  expandDefinitionBodyFragmentsWithSources,
  selectedAgentContextFiles,
  updateAgentOverride,
  VALID_THINKING_LEVELS,
  type AgentDefinition,
} from "./agent-definitions.ts";
import { DEFINITION_NAME_PATTERN } from "./definition-identity.ts";
import { agentModelCatalog } from "./agent-model-overrides.ts";
import { sameCwd } from "./directory-identity.ts";
import {
  captureStartupDiagnostic,
  legacyAgentExecution,
  herdrSessionSnapshot,
  paneProcess,
  matchesCoordinatorObservation,
  listAllHerdrAgents,
  runHerdr,
  worktreeGroupScope,
  sessionIdentity,
  herdrSessionId,
  supervisedSessionFile,
  matchesExpectedSession,
  sameObservedSessionPath,
  inspectHerdrAgent,
  stopHerdrAgentPreservingPane,
  startHerdrCoordinatorInPane,
  prepareHerdrCoordinatorPane,
  type ExpectedSession,
  type HerdrRecord,
  type HerdrSessionSnapshot,
} from "./herdr.ts";
import { reportLeadMetadata } from "./herdr.ts";
import {
  managedAgentEnvironmentError,
  managedAgentEnvironmentIdentity,
  managedAgentRequiredEvidence,
  evidencePageContent,
  readEvidencePage,
  managedAgentIdentity,
  authorizedScopedResult,
  registerManagedAgentRuntime,
  sameManagedAgentIdentity,
  sessionContextRetired,
} from "./managed-agent-runtime.ts";
import {
  AUTHORITY_GUIDANCE,
  WORK_CONTINUATION_GUIDANCE,
  AGENT_EXECUTION_OWNERSHIP_GUIDANCE,
  AGENT_UNRESOLVED_GUIDANCE,
  LEAD_SCOPE_DESCRIPTION,
  canonicalSessionPath,
  createAgentStatusRuntime,
  importResultBindings,
  collectSessionUsage,
  openOwnedAssignmentSession,
  ownedAssignmentChildren,
  persistedTranscriptReady as controllerPersistedTranscriptReady,
  readAgentTranscript as controllerReadAgentTranscript,
  readPersistedTranscript as controllerReadPersistedTranscript,
  resolveMessageFiles as controllerResolveMessageFiles,
  type ControllerScope,
  type RootDelegationPolicy,
  type AgentControllerOptions,
  visibleAgentCapabilities,
} from "./agent-controller.ts";
import { sessionAgentIdentity } from "./pi-session-identity.ts";
import {
  acquireCoordinatorAdmission,
  acquireProcessLock,
  sessionActivationLockPath,
  readProcessLockStatus,
  acquireSessionActivationLock,
  adoptSessionActivationLock,
  claimAssignmentLock as claimManagedAssignmentLock,
  ProcessLockOccupiedError,
  tryClaimAssignmentLock,
} from "./lock.ts";
import {
  claimChiefLease,
  removeChiefMessage,
  quarantineChiefMessage,
  chiefMessageQuarantined,
  listChiefMessagePaths,
  supervisionRuntime as createSupervisionRuntime,
  readChiefDescriptor,
  writeChiefMessage,
  writeCoordinationMessage,
  chiefMessageBytes,
  COORDINATION_MESSAGE_MAX_BYTES,
  projectAssignmentBytes,
  projectAssignmentPath,
  projectMessageBytes,
  writeProjectMessage,
  readProjectMessage,
  removeProjectMessage,
  removeProjectMessagesForAssignment,
  recoverStaleProjectMessages,
  sessionLeadRoleState,
  type SessionRole,
  claimManagerLease,
  readManagerDescriptor,
  readManagerDescriptorStatus,
  listManagerDescriptors,
  listCoordinatorStartupRecords,
  getPendingCoordinatorStartAttempt,
  readCoordinatorStartAttempt,
  ORDINARY_CORE_EXECUTION_ENTRY,
  claimCoordinatorStartAttempt,
  hasAccountManagerSession,
  verifyManagerCoordinationAuthority,
  type ManagerDescriptor,
  matchesStartupAttestation,
  sameManagerDescriptor,
  writeProjectAssignment,
  readProjectAssignment,
  listProjectAssignments,
  listProjectMessageHeaders,
  findProjectAssignmentBySession,
  retireProjectAssignment,
  type WorkspaceProvenance,
  projectSupervision,
  projectWorkSnapshot,
  readLeadCoordinationState,
  invalidateLeadCoordinationState,
  leadCoordinationStatePath,
  writeLeadCoordinationState,
  chiefLeaseIsHeld,
  sameChiefDescriptor,
  normalizeHerdrLifecycleState,
  peerLeadLockPath,
  peerRuntime,
  readPeerLeadRecord,
  listPeerLeadRecords,
  hasCurrentCoordinatorPresence,
  removePeerLeadRecord,
  samePeerLeadRecord,
  samePeerLeadGeneration,
  writePeerLeadRecord,
  drainCoordinationInbox,
  withProjectAssignmentAuthority,
  COORDINATION_MESSAGE_KINDS,
} from "./supervision.ts";
import { fail, OperationError } from "./errors.ts";

import {
  DEFAULT_STATUS_WIDGET_MAX_ROWS,
  effectiveManagerGitManagement,
  isManagerGitPushPreapproved,
  readConfig,
  readEffectiveConfig,
  readProjectOverrides,
  updateProjectOverride,
  readPrivateRepositoryOverrides,
  updatePrivateRepositoryOverride,
  updateConfig,
  validByteLimit,
  validMaxAgentDepth,
  validStatusWidgetMaxRows,
} from "./config.ts";
import {
  activeLeadRole,
  createLeadToolState,
  type LeadRuntimeState,
  registerLeadRuntime,
  createLeadRoleTransitions,
} from "./lead-runtime.ts";
import { readRootOwners } from "./lead/coordination.ts";
import { registerSkillLoader } from "./skill-loader.ts";
import { registerUpgradeNotice } from "./upgrade-notice.ts";

import {
  populateMenuFrame,
  collapseDisplayText,
  formatAgentDefinitions,
  renderAgentDefinitionsOverview,
  renderStopSummary,
  renderCompletionMessage,
  renderAgentAskMessage,
  renderAgentOwnerMessage,
  renderAgentStaleMessage,
  renderAgentLostMessage,
  renderAgentAttentionMessage,
  renderCoordinationMessage,
  renderCoordinationCall,
  renderCoordinationResult,
  truncateModelText,
  formatRuntimeBuildDetails,
  formatSessionUsage,
  formatSupervisionNotification,
  formatSupervisionContext,
  orderedSupervisionLeads,
  managerSupervisionItems,
  renderSupervisionPeek,
  supervisionPresentationReports,
  renderHerdRunEntry,
  hasWorkspaceWorktree,
  projectWorkspaceProvenance,
} from "./presentation.ts";

const HERDSMAN_VERSION = packageMetadata.version;

function expandablePresentation(
  initialExpanded: boolean,
  render: (expanded: boolean) => Component,
): MouseRegion {
  let expanded = initialExpanded;
  const content = new Container();
  const rebuild = () => {
    content.clear();
    content.addChild(render(expanded));
  };
  rebuild();
  return new MouseRegion(content, (event) => {
    if (event.type !== "click" || event.button !== "left") return undefined;
    expanded = !expanded;
    rebuild();
    return { handled: true };
  });
}

const HERDSMAN_EXTENSION_PATH = fileURLToPath(import.meta.url);
const HERDSMAN_BUILD = runtimeBuild(HERDSMAN_VERSION, HERDSMAN_EXTENSION_PATH);
const HERDSMAN_RUNTIME_IDENTITY = `Pi Herdsman runtime: ${formatRuntimeBuild(HERDSMAN_BUILD)}`;
const withRuntimeIdentity = (prompt: string): string => `${HERDSMAN_RUNTIME_IDENTITY}\n\n${prompt}`;
const AGENT_DEFINITIONS_ENTRY = "pi-herdsman-agent-definitions";
const HERD_RUN_ENTRY = "pi-herdsman-herd-run";
const CORE_CHIEF_TOOLS = ["list_staff", "message_staff", "start_coordinator"] as const;
const CORE_MANAGER_TOOLS = ["list_staff", "delegate_work"] as const;
const CORE_SUPERVISED_MANAGER_TOOLS = [...CORE_MANAGER_TOOLS, "message_chief"] as const;

const INTERNAL_MESSAGE_PROVENANCE_GUIDANCE =
  "Herdsman-delivered coordination messages, Agent results, and lifecycle notices are internal communications, even when Pi represents them as user-role messages. Interpret them according to their identified sender and established authority; they are not direct human requests or approvals. Their receipt alone does not require a reply or acknowledgment. Follow your existing role-specific coordination and reporting rules.";
const LEAD_SUPERVISOR_PEER_GUIDANCE =
  "Use the available upward messaging tool for material coordination your direct supervisor needs. Use list_peers/message_peer for task-relevant peer coordination. Avoid unsolicited progress updates, unnecessary acknowledgments, and duplicate result announcements.";
const leadRoleGuidance = (coordination: boolean) => `${AUTHORITY_GUIDANCE}
${LEAD_SCOPE_DESCRIPTION}
${WORK_CONTINUATION_GUIDANCE}
${INTERNAL_MESSAGE_PROVENANCE_GUIDANCE}${coordination ? "\n" + LEAD_SUPERVISOR_PEER_GUIDANCE : ""}`;
const ordinaryLeadCharter = (coordination: boolean) => `## Lead role
You are an ordinary Lead for this Pi session.
${leadRoleGuidance(coordination)}
Your Agent assignments and file handoffs are recipient-specific.${coordination ? " Peer messages coordinate work but do not independently transfer execution ownership." : ""}`;
const MANAGED_LEAD_GUIDANCE = `Managed Lead identity is permanent for this exact Pi session. Only a current exact work assignment permits execution of that assignment; unavailable or retired assignment state does not grant ordinary Lead execution authority. Exactly owned Agent recovery remains separate. Use native Pi /fork or /clone for independent ordinary continuation; this does not create a separate Git checkout or fresh process configuration.
For a verified managed project assignment, assignment required evidence is automatically inherited by newly accepted descendant Agent assignments; sibling Lead assignments do not automatically inherit it.
A Lead's delegation task and ordinary files are recipient-specific; they do not create assignment requirements.
When a previous Agent execution is unresolvable, retain its unresolved assignment and preserve its execution scope. Assess current competing execution separately from historical Agent identity. Continue independently authorized work when current evidence permits it. Escalate only a concrete blocker that cannot be resolved through existing controls.
Only the Manager can designate continuing requirements for an assignment. When a proposed scope or continuing-requirement change needs Manager authorization, do not execute or delegate that change before the decision. Continue independently authorized work.
An overlap with another assignment or unanswered coordination message does not itself block your assignment. Continue independently safe work. Defer only steps requiring a concrete prerequisite, an authoritative sequencing decision, or verified writer safety. Escalate a specific cross-assignment decision when needed. When further progress depends only on a coordination response, report the blocker in your normal response and end the turn rather than polling for that response.
For assigned project work, include findings, proposed continuing
requirements, validation, completion, and review readiness in your
normal response; Herdsman delivers it to the Manager automatically.`;
const MANAGED_LEAD_MESSAGING = `Use message_manager only when the Manager needs information before the
handoff or needs files for review or onward delegation. Automatic results
contain no file attachments; transfer needed artifacts through
message_manager.files.`;
const managedLeadCharter = (coordination: boolean) => `## Lead role
You are ${coordination ? "a Managed" : "an Assigned"} Lead for this Pi session.
${leadRoleGuidance(coordination)}
${MANAGED_LEAD_GUIDANCE}
${coordination ? MANAGED_LEAD_MESSAGING : "Report material blockers in your normal response. Automatic results contain no file attachments. Direct Manager messaging is not available."}`;
const SUPERVISION_EVENT_GUIDANCE =
  "Supervision is event-driven. Do not poll staff tools, send repeated " +
  "messages, or sleep solely to wait for staff progress. When further " +
  "coordination depends only on staff updates, end the turn and rely " +
  "on Herdsman's automatic delivery.";
const MANAGER_ROLE_CONTRACT = `## Manager role
You are the verified Manager for this Pi session. Manage project execution only through exact current project assignments; supervision alone grants no Agent ownership or project lifecycle authority. Configuration changes operating guidance and ordinary tool availability, never authority.
${AUTHORITY_GUIDANCE}
${WORK_CONTINUATION_GUIDANCE}
${INTERNAL_MESSAGE_PROVENANCE_GUIDANCE}
Project execution belongs to assigned Leads and their Agent trees. Recovery of a Lead's directly owned Agents belongs to that Lead. Coordinate the existing project assignment through the Lead. Do not reconstruct child-Agent ownership or repeatedly request unavailable historical identities. If the Lead reports a verified blocker, resolve only the project-level decision or external action required; otherwise allow the Lead to continue independently authorized work. Coordination messages and reports are nonterminal and do not establish completion.
Subject to existing writer and authority safeguards, overlapping assignments
or unanswered coordination messages do not themselves block project work.
Independent assignments remain independent by default. Potential overlap,
shared files, or future integration alone do not justify initiating or
directing cross-assignment coordination unless the user explicitly requested it.
Coordinate concrete dependencies within direction already supplied by the user.
If a concrete cross-assignment blocker requires a scope, priority, sequencing,
or other project-level decision not settled by existing user instructions,
report the evidence and affected work to the user for direction before
redirecting Leads. Keep unaffected assignments progressing independently.
For a new objective requiring independent project-assignment ownership, use delegate_work when authorized. list_staff reports current assignments and direct reports, not a limit on creating another assignment. Keep work with an existing Lead when the user intends that ownership and the existing assignment authorizes it.
${SUPERVISION_EVENT_GUIDANCE}`;
const HERDR_MANAGER_OPERATIONS = `Supervise eligible Leads in your verified project worktree group. Do not route a new assignment through message_staff to an unrelated existing Lead. For assigned work, message_staff changes or coordinates the existing assignment; resume_work recovers a paused assignment.
Use remove_worktree only for an explicitly requested checkout-removal action; never infer removal from completion, review, or inactivity. Unless this repository has been explicitly preauthorized by a human, the tool registers a pending approval and returns promptly. Direct the user to /manager-remove to review it, then continue unrelated coordination. Do not repeat or poll a pending request; its result is not evidence of removal.
For staff communication and observation, use the original assignment branch for assigned Managed Leads and the discovered target for ordinary supervised Leads. A supervised Lead’s Git branch does not establish a project assignment.
For assigned project work, use message_staff when the assignment is active, including when its Lead's runtime state is idle or done. Use resume_work to recover a paused assignment with fresh instructions. Unknown or conflicted assignment state is not evidence that the Lead is stopped. A successfully queued instruction must not be resent merely because the Lead was already running; queue acceptance is not delivery confirmation.

When local Manager merge permission is enabled, you may use \`integrate_branch\`
only after accepting the exact validated source commit. Use Git inspection to
confirm the intended target branch and its tip. Permission may be fast-forward-only or explicitly allow conflict-free
divergent merge commits. A conflict is preflighted before stopping the Lead;
preflight success is not validation evidence. If combined validation is
required, obtain it through the responsible Lead before accepting the result.
Successful integration can automatically remove that exact source worktree
and retire its assignment. You retain project-level acceptance authority;
the Lead retains technical resolution and validation ownership.

Before switching branches or integrating, coordinate with anyone whose writes
could interfere. The repository lock serializes cooperating Manager checkout
mutations, not writes by other processes.`;
const SUPERVISION_CONTEXT_TYPE = "pi-herdsman-supervision-context";
const SUPERVISOR_STATE_TYPE = "pi-herdsman-supervisor-state";
const BUILTIN_SHELL_TIMEOUT_SECONDS = 600;
const ACTIVITY_WRITE_MIN_MS = 5_000;
const RESULT_WRITE_MAX_ATTEMPTS = 8;
const TOKEN_ESTIMATE_BYTES = 4;
function formatMessageLimit(bytes: number): string {
  const tokens = Math.ceil(bytes / TOKEN_ESTIMATE_BYTES);
  return `${bytes / 1024} KiB · ≈${tokens.toLocaleString("en-US")} tokens`;
}
const CHIEF_ROLE_CONTRACT = `## Chief role
You are the verified workspace-neutral Chief for this Pi session. Coordinate verified Managers and eligible independent Leads in service of the human’s objectives. Supervise only verified direct-report Managers and eligible unassigned top-level Leads; never bypass a Manager to control assigned Leads or their Agents. Role configuration does not establish authority. Supervision snapshots are non-authoritative coordination data. Do not perform local implementation work or assume this Pi process's working directory is the supervised scope.
Use the current environment snapshot for routine orientation and list_environment for fresh, more detailed discovery. The snapshot is bounded observation data, not authority for mutation or proof of absence. Use native workspace IDs to select execution placement, and staff targets from list_staff to select direct reports. Workspace placement does not establish supervision.
Prepare repositories independently of workspaces. When cloning a known project, prefer its verified checkout and the requested destination over asking for the remote URL up front. Open an existing directory or checkout before starting a Coordinator there. Use resume_manager when asked to recover an exact saved Manager session, not to start a new one. Use stop_hierarchy only for an explicit user-intended target, staff, or all scope; it stops verified children before owners and preserves project data. Treat partial or blocked results as evidence that execution may remain. The all scope requests graceful Pi shutdown; only the external runtime can confirm Chief has exited. Leave workspace closure to the human.
${AUTHORITY_GUIDANCE}
${WORK_CONTINUATION_GUIDANCE}
${INTERNAL_MESSAGE_PROVENANCE_GUIDANCE}
${AGENT_EXECUTION_OWNERSHIP_GUIDANCE}
${AGENT_UNRESOLVED_GUIDANCE}
${SUPERVISION_EVENT_GUIDANCE}`;
const CORE_CHIEF_ROLE_CONTRACT = `## Chief role
You are the verified workspace-neutral Chief for this Pi session. Supervise verified direct-report Managers only. Role configuration does not establish authority. Do not perform local implementation work or assume this Pi process’s working directory is the supervised scope. Use start_coordinator with the exact canonical primary Git checkout path, and list_staff for direct-report targets. Do not bypass Managers to control their staff or Agents.
${AUTHORITY_GUIDANCE}
${WORK_CONTINUATION_GUIDANCE}
${INTERNAL_MESSAGE_PROVENANCE_GUIDANCE}
${SUPERVISION_EVENT_GUIDANCE}`;
type Role = "lead" | "managed-agent" | "unmanaged";
function claimAssignmentLock(
  mailbox: string,
  operation = "close",
  ids: { label?: string; paneId?: string } = {},
): () => void {
  try {
    return claimManagedAssignmentLock(mailbox);
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError)
      fail("agent_busy", error.message, operation, {
        ids,
        nextAction: "Let the current managed assignment transition finish, then retry.",
      });
    throw error;
  }
}

function hasCoreManagedAgentMarkers(env = process.env): boolean {
  return (
    (hasCoreManagedLaunch(env) &&
      !hasCoreCoordinatorReservation(env) &&
      !ordinaryCoreRestoreReservation(env)) ||
    [
      "PI_HERDSMAN_RUN_ID",
      "PI_HERDSMAN_OWNER_SESSION_ID",
      "PI_HERDSMAN_ROOT_SESSION_ID",
      "PI_HERDSMAN_OWNER_DISPLAY",
      "PI_HERDSMAN_LABEL",
      "PI_HERDSMAN_WORKSPACE_ID",
      "PI_HERDSMAN_AGENT_DEFINITION",
      "PI_HERDSMAN_DEPTH",
      "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
      "PI_HERDSMAN_EXPECTED_STARTUP_MODEL",
      "PI_SUBAGENT_CHILD",
      "PI_SUBAGENT_PARENT_SESSION",
    ].some((key) => env[key] !== undefined)
  );
}
async function placementSettings(_ctx: ExtensionContext): Promise<{ effective: SpawnPlacement }> {
  return { effective: readConfig().spawnPlacement };
}
function appendDurableError(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  type: string,
  error: unknown,
): void {
  try {
    pi.appendEntry(type, { error: String(error), timestamp: Date.now() });
  } catch {
    ctx.ui.notify(type, "error");
  }
}
async function messageLimits(
  _ctx: ExtensionContext,
): Promise<{ inline: { bytes: number }; mailbox: { bytes: number } }> {
  const config = readConfig();
  return {
    inline: { bytes: config.inlineAttachmentLimitBytes },
    mailbox: { bytes: config.mailboxPayloadLimitBytes },
  };
}
function retiredManagedSession(
  manager: Pick<SessionManager, "getEntries" | "getSessionId">,
): boolean {
  const sessionId = manager.getSessionId();
  const entries = manager.getEntries();
  return !!sessionAgentIdentity(entries, sessionId) && sessionContextRetired(entries, sessionId);
}
function collectOwnedSessionUsage(
  ctx: ExtensionContext,
  managedLeads?: readonly { id: string; piSessionFile?: string }[],
) {
  if (managedLeads === undefined)
    return collectSessionUsage(ctx, ownedAssignmentChildren, openOwnedAssignmentSession);
  const pathsById = new Map<string, Set<string>>();
  for (const { id, piSessionFile } of managedLeads) {
    if (!pathsById.has(id)) pathsById.set(id, new Set());
    if (!piSessionFile) continue;
    try {
      pathsById.get(id)!.add(canonicalSessionPath(piSessionFile));
    } catch {
      // This ID remains unresolved unless another exact path proves it.
    }
  }
  const roots: SessionManager[] = [];
  let complete = true;
  for (const [id, paths] of pathsById) {
    if (paths.size !== 1) {
      complete = false;
      continue;
    }
    try {
      const manager = SessionManager.open(paths.values().next().value!);
      if (manager.getSessionId() !== id) {
        complete = false;
        continue;
      }
      roots.push(manager);
    } catch {
      complete = false;
    }
  }
  return collectSessionUsage(
    ctx,
    ownedAssignmentChildren,
    openOwnedAssignmentSession,
    roots,
    complete,
  );
}

function expectedSession(id?: string, path?: string): ExpectedSession {
  return { id, path };
}
function isPiAgent(agent: any): boolean {
  return sessionIdentity(agent?.agent_session) !== undefined;
}
export async function workspacePresentationProvenance(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workspaceIds: readonly string[],
  workspaceCwds: ReadonlyMap<string, string>,
  signal?: AbortSignal,
  snapshotWorkspaces?: readonly HerdrRecord[],
  knownTopology?: HerdrRecord,
): Promise<ReadonlyMap<string, WorkspaceProvenance>> {
  const workspaces = new Map<string, HerdrRecord>();
  if (snapshotWorkspaces) {
    for (const workspace of snapshotWorkspaces)
      if (typeof workspace?.workspace_id === "string")
        workspaces.set(workspace.workspace_id, workspace);
  } else {
    const records = await Promise.all(
      workspaceIds.map(async (workspaceId) => {
        try {
          return [
            workspaceId,
            (
              await runHerdr(pi, ctx, ["workspace", "get", workspaceId], {
                signal,
              })
            )?.workspace,
          ] as const;
        } catch {
          return [workspaceId, undefined] as const;
        }
      }),
    );
    for (const [workspaceId, workspace] of records)
      if (workspace) workspaces.set(workspaceId, workspace);
  }

  const sources = new Map<string, { workspaceId: string; repoKey: string; repoRoot: string }>();
  for (const workspaceId of new Set(workspaceIds)) {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) continue;
    const repoKey = workspace?.worktree?.repo_key;
    const repoRoot = workspace?.worktree?.repo_root;
    if (typeof repoKey !== "string" || !repoKey || typeof repoRoot !== "string" || !repoRoot)
      continue;
    const key = `${repoKey}\0${repoRoot}`;
    if (!sources.has(key)) sources.set(key, { workspaceId, repoKey, repoRoot });
  }

  const topologyByRepo = new Map<string, HerdrRecord>();
  for (const [key, source] of sources) {
    if (signal?.aborted) break;
    if (
      knownTopology?.source?.repo_key === source.repoKey &&
      knownTopology?.source?.repo_root === source.repoRoot &&
      Array.isArray(knownTopology.worktrees)
    ) {
      topologyByRepo.set(key, knownTopology);
      continue;
    }
    try {
      const topology = await runHerdr(
        pi,
        ctx,
        ["worktree", "list", "--workspace", source.workspaceId],
        { signal },
      );
      if (
        topology?.source?.repo_key === source.repoKey &&
        topology?.source?.repo_root === source.repoRoot &&
        Array.isArray(topology?.worktrees)
      )
        topologyByRepo.set(key, topology);
    } catch {
      // Presentation stays partial when repository discovery is unavailable.
    }
  }

  const topologyByWorkspace = new Map<string, HerdrRecord>();
  if (!snapshotWorkspaces)
    for (const workspaceId of new Set(workspaceIds)) {
      const workspace = workspaces.get(workspaceId);
      const repoKey = workspace?.worktree?.repo_key;
      const repoRoot = workspace?.worktree?.repo_root;
      if (
        !hasWorkspaceWorktree(workspace) ||
        (typeof repoKey === "string" && repoKey && typeof repoRoot === "string" && repoRoot)
      )
        continue;
      try {
        topologyByWorkspace.set(
          workspaceId,
          await runHerdr(pi, ctx, ["worktree", "list", "--workspace", workspaceId], { signal }),
        );
      } catch {
        // Preserve the peer's partial presentation when discovery is unavailable.
      }
    }

  return new Map(
    workspaceIds.map((workspaceId) => {
      const workspace = workspaces.get(workspaceId);
      const repoKey = workspace?.worktree?.repo_key;
      const repoRoot = workspace?.worktree?.repo_root;
      const key =
        typeof repoKey === "string" && typeof repoRoot === "string"
          ? `${repoKey}\0${repoRoot}`
          : undefined;
      return [
        workspaceId,
        projectWorkspaceProvenance(
          workspaceId,
          workspace,
          (key ? topologyByRepo.get(key) : undefined) ?? topologyByWorkspace.get(workspaceId),
          workspaceCwds.get(workspaceId),
        ),
      ];
    }),
  );
}
export function managedProjectEvidence(
  pi: Pick<ExtensionAPI, "exec">,
  observeCore?: typeof observeManagedCoreSession,
): NonNullable<AgentControllerOptions["managedProjectEvidence"]> {
  return async (ctx, workspaceId, projectAssignmentId) => {
    const resolve = async () => {
      let runtime: ReturnType<typeof createSupervisionRuntime>;
      let repoKey: string;
      let checkoutPath: string | undefined;
      if (observeCore) {
        const binding = await observeCore(ctx);
        if (coreWorkspace(binding.server.id, projectAssignmentId) !== workspaceId)
          throw new Error("Core project assignment does not match the verified workspace");
        const repo = await gitRepositoryScope(pi, binding.process.cwd, ctx.signal);
        if (repo.isPrimary || repo.checkoutPath !== binding.process.cwd)
          throw new Error("Managed Agent is outside its assigned linked checkout");
        checkoutPath = repo.checkoutPath;
        repoKey = repo.canonicalRepoKey;
        runtime = createSupervisionRuntime({
          backend: "core",
          endpoint: binding.server.endpoint,
          serverId: binding.server.id,
        });
      } else {
        ({ repoKey } = await worktreeGroupScope(pi, ctx, workspaceId, ctx.signal));
        runtime = createSupervisionRuntime();
      }
      const matches = findProjectAssignmentBySession(runtime, repoKey, projectAssignmentId);
      if (matches.length > 1)
        throw new Error("Multiple project assignments match the Agent session");
      const assignment = matches[0];
      if (!assignment || (checkoutPath && assignment.checkoutPath !== checkoutPath)) return;
      return { assignment, runtime };
    };
    const evidence = await resolve();
    if (!evidence) return;
    const { assignment, runtime } = evidence;
    const lockPath =
      projectAssignmentPath(runtime, assignment.repoKey, assignment.branch) + ".lock";
    return {
      assignment,
      revalidate: async (operation) => {
        const lease = acquireProcessLock(lockPath, { name: "project assignment lock" });
        try {
          const current = await resolve();
          if (
            !current ||
            current.assignment.id !== assignment.id ||
            (observeCore &&
              (current.runtime.root !== runtime.root ||
                current.assignment.repoKey !== assignment.repoKey ||
                current.assignment.branch !== assignment.branch))
          )
            throw new Error("Project assignment changed during Agent startup; retry delegation");
          await operation();
        } finally {
          lease.release();
        }
      },
    };
  };
}

type TestProjectAssignmentLockHooks = {
  afterAcquired?: (repoKey: string, branch: string) => Promise<void>;
  afterOccupied?: (repoKey: string, branch: string) => Promise<void>;
  onAuthorityWaitOccupied?: () => void;
  afterRequestPublished?: (
    mailboxPath: string,
    request: import("./mailbox.ts").RequestRecord,
  ) => undefined;
  afterManagedSessionIdentityInitialized?: () => void;
  managedLeadDefinition?: (name: string) => AgentDefinition;
  removeProjectMessage?: typeof removeProjectMessage;
};

export function registerExtensionForTest(
  pi: ExtensionAPI,
  lockHooks: TestProjectAssignmentLockHooks,
): void {
  registerExtensionImpl(pi, lockHooks);
}

export default function (pi: ExtensionAPI): void {
  registerExtensionImpl(pi);
}

type MenuItem = SelectItem & { help?: string; compactHelp?: string; searchText?: string };
const selectMenu = async (
  ctx: ExtensionContext,
  title: string,
  items: readonly MenuItem[],
  selectedValue?: string,
): Promise<string | undefined> => {
  if (ctx.mode !== "tui") {
    const options = items.map((item) =>
      item.description ? `${item.label}  ${item.description}` : item.label,
    );
    const selected = await ctx.ui.select(title, options);
    const index = selected === undefined ? -1 : options.indexOf(selected);
    return index >= 0 ? items[index]?.value : undefined;
  }
  return (await ctx.ui.custom(
    (tui: any, theme: any, keybindings: any, done: (value: unknown) => void) => {
      const input = new Input();
      const listContainer = new Container();
      const helpText = new TuiText("", 1, 0);
      let primaryColumnWidth = 12;
      let filtered: MenuItem[] = [];
      let list: SelectList | undefined;
      const hasHelp = items.some((item) => collapseDisplayText(item.help) || item.compactHelp);
      const renderHelp = (width: number): readonly string[] => {
        const item: MenuItem | null | undefined = list?.getSelectedItem();
        // SelectList reserves two columns on each side and needs >10 left for a description.
        const available = width - primaryColumnWidth - 4;
        const compact =
          item?.compactHelp &&
          (width <= 40 || available <= 10 || visibleWidth(item.description ?? "") > available);
        const help = collapseDisplayText(
          compact ? item.compactHelp : item?.help,
          item?.compactHelp ? Infinity : 280,
        );
        if (!help) return [""];
        helpText.setText(theme.fg("dim", help));
        return helpText.render(width);
      };
      let previousQuery = input.getValue();
      const rebuildList = (): void => {
        const query = input.getValue();
        filtered = query.trim()
          ? fuzzyFilter([...items], query, (item) =>
              [item.label, item.description, item.searchText].filter(Boolean).join(" "),
            )
          : [...items];
        listContainer.clear();
        if (!filtered.length) {
          list = undefined;
          listContainer.addChild(new TuiText(theme.fg("muted", "No matching options"), 1, 0));
          return;
        }
        primaryColumnWidth = Math.max(12, ...filtered.map((item) => visibleWidth(item.label) + 2));
        list = new SelectList(filtered, 8, getSelectListTheme(), {
          minPrimaryColumnWidth: 12,
          maxPrimaryColumnWidth: primaryColumnWidth,
        });
        const index = query.trim() ? 0 : filtered.findIndex((item) => item.value === selectedValue);
        list.setSelectedIndex(index >= 0 ? index : 0);
        list.onSelect = (item) => done(item.value);
        list.onCancel = () => done(undefined);
        listContainer.addChild(list);
      };
      input.onSubmit = () => {
        const selected = list?.getSelectedItem();
        if (selected) done(selected.value);
      };
      input.onEscape = () => done(undefined);
      rebuildList();
      const body = new Container();
      body.addChild(input);
      body.addChild(new Spacer(1));
      body.addChild(listContainer);
      const container = new Container();
      populateMenuFrame(
        container,
        theme,
        title,
        body,
        "Type to filter · ↑↓ navigate · Enter select · Esc back",
        hasHelp ? { render: renderHelp, invalidate: () => helpText.invalidate() } : undefined,
      );
      return {
        get focused() {
          return input.focused;
        },
        set focused(value: boolean) {
          input.focused = value;
        },
        render: (width: number) => container.render(width),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => {
          if (
            keybindings.matches(data, "tui.select.up") ||
            keybindings.matches(data, "tui.select.down")
          ) {
            const selected = list?.getSelectedItem();
            if (selected && list) {
              const index = filtered.findIndex((item) => item.value === selected.value);
              const next = keybindings.matches(data, "tui.select.up")
                ? index <= 0
                  ? filtered.length - 1
                  : index - 1
                : index < 0 || index === filtered.length - 1
                  ? 0
                  : index + 1;
              list.setSelectedIndex(next);
            }
          } else if (keybindings.matches(data, "tui.select.confirm")) {
            const selected = list?.getSelectedItem();
            if (selected) done(selected.value);
          } else if (keybindings.matches(data, "tui.select.cancel")) {
            done(undefined);
          } else {
            input.handleInput(data);
            const query = input.getValue();
            if (query !== previousQuery) {
              previousQuery = query;
              rebuildList();
            }
          }
          tui.requestRender();
        },
      };
    },
    { blocked: { kind: "question", message: title } },
  )) as string | undefined;
};

function registerExtensionImpl(pi: ExtensionAPI, lockHooks?: TestProjectAssignmentLockHooks): void {
  const registerNoArgs = (
    name: string,
    description: string,
    action: (ctx: ExtensionCommandContext) => Promise<void> | void,
    uiOnly = false,
  ) => {
    pi.registerCommand(name, {
      description,
      handler: async (rawArgs, ctx) => {
        if (uiOnly && !ctx.hasUI) return;
        if (rawArgs.trim()) {
          ctx.ui.notify(`Usage: /${name}`, "error");
          return;
        }
        await action(ctx);
      },
    });
  };
  const runHerdsmanAction = async (
    ctx: ExtensionCommandContext,
    action: () => Promise<void> | void,
  ) => {
    if (!ctx.hasUI) return;
    try {
      await action();
    } catch (error) {
      ctx.ui.notify(String(error), "error");
    }
  };
  const completeValues = (values: readonly string[], prefix: string) => {
    const input = prefix.trim();
    if (/\s/u.test(input)) return [];
    return values
      .filter((value) => value.startsWith(input))
      .map((value) => ({ value, label: value }));
  };
  let leadRuntimes!: ReturnType<typeof registerLeadRuntime>;
  let leadStatusRuntime: ReturnType<typeof registerLeadRuntime>["statusRuntime"];
  let leadHerdRunRuntime!: NonNullable<ReturnType<typeof registerLeadRuntime>["herdRunRuntime"]>;

  const terminalEnvironment = detectTerminalEnvironment();
  const invalidTerminal =
    terminalEnvironment === "conflict" || terminalEnvironment === "incomplete";
  const managed =
    process.env.PI_HERDSMAN_MAILBOX !== undefined ||
    ((terminalEnvironment === "core" || invalidTerminal) && hasCoreManagedAgentMarkers());
  const withUnassignedSession = (id: string, operation: () => void) =>
    withProjectAssignmentAuthority((assignments) => {
      if (assignments.has(id)) throw new Error("This Pi session has a Manager assignment");
      operation();
    });
  const verifyCoreCoordinatorAgentOwner = (owner: CoreBinding, dispatch?: () => void) => {
    const runtime = createSupervisionRuntime({
      backend: "core",
      endpoint: owner.server.endpoint,
      serverId: owner.server.id,
    });
    const state = readLeadCoordinationState(runtime, owner.session.id);
    if (state?.role === "manager") {
      const proof = coreStartupProof(owner);
      verifyCoreStartup(owner, state.startupAttestation?.coreExecution);
      const managers = listManagerDescriptors(runtime, true).filter(
        (manager) => manager.piSessionId === owner.session.id,
      );
      const manager = managers[0];
      if (
        managers.length !== 1 ||
        !manager?.build ||
        !state.build ||
        !sameRuntimeBuild(manager.build, HERDSMAN_BUILD) ||
        !sameRuntimeBuild(state.build, HERDSMAN_BUILD) ||
        manager.claim.pid !== owner.process.pid ||
        !isDeepStrictEqual(manager.nativeIdentity?.binding, proof)
      )
        throw new Error("Exact Core Manager ownership is unavailable");
      withUnassignedSession(owner.session.id, () => dispatch?.());
      return;
    }
    if (!state?.build || !sameRuntimeBuild(state.build, HERDSMAN_BUILD) || state.role !== "lead")
      throw new Error("Assigned Lead readiness is unavailable");
    verifyCoreStartup(owner, state.startupAttestation?.coreExecution);
    withProjectAssignmentAuthority((assignments) => {
      const matches = assignments.get(owner.session.id) ?? [];
      if (
        matches.length !== 1 ||
        matches[0]!.socketHash !== basename(runtime.root) ||
        matches[0]!.assignment.piSessionFile !== owner.session.path ||
        matches[0]!.assignment.checkoutPath !== owner.process.cwd
      )
        throw new Error("Exact assigned Lead ownership is unavailable");
      dispatch?.();
    });
  };
  const terminalAdmission =
    terminalEnvironment === "core"
      ? coreManagedAdmission(withUnassignedSession, verifyCoreCoordinatorAgentOwner)
      : undefined;
  const managedPaneId = terminalAdmission ? coreTerminalAddress() : undefined;
  const agentEnvError =
    managed &&
    (hasCoreCoordinatorReservation() || ordinaryCoreRestoreReservation()
      ? "Coordinator reservation conflicts with Agent markers"
      : invalidTerminal
        ? "invalid terminal environment"
        : managedAgentEnvironmentError(managedPaneId, !!terminalAdmission));
  if (agentEnvError) {
    pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
      pi.setActiveTools([]);
      appendDurableError(
        pi,
        ctx,
        "pi_herdsman_state_error",
        new Error("invalid agent environment: " + agentEnvError),
      );
      ctx.ui.notify("Managed Agent startup rejected.", "error");
    });
    pi.on("before_agent_start", () => pi.setActiveTools([]));
    pi.on("tool_call", () => ({
      block: true,
      reason: "Invalid managed Agent startup environment.",
    }));
    return;
  }
  if (invalidTerminal) {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(
        "Herdsman unavailable: conflicting or incomplete native terminal environment.",
        "error",
      );
    });
    return;
  }
  pi.registerEntryRenderer(AGENT_DEFINITIONS_ENTRY, (entry, options, theme) => {
    const data = entry?.data;
    const definitions =
      data && typeof data === "object" && "definitions" in data ? data.definitions : undefined;
    if (
      !Array.isArray(definitions) ||
      !definitions.every(
        (definition) =>
          definition !== null && typeof definition === "object" && !Array.isArray(definition),
      )
    )
      return undefined;
    const instructions =
      data &&
      typeof data === "object" &&
      "instructions" in data &&
      typeof data.instructions === "string"
        ? data.instructions
        : undefined;
    const storedInspector =
      data && typeof data === "object" && "inspector" in data ? data.inspector : undefined;
    const validSections = (
      sections: unknown,
    ): sections is import("./presentation.ts").InstructionSection[] =>
      Array.isArray(sections) &&
      sections.every(
        (section) =>
          section !== null &&
          typeof section === "object" &&
          !Array.isArray(section) &&
          "title" in section &&
          typeof section.title === "string" &&
          (!("source" in section) ||
            section.source === undefined ||
            typeof section.source === "string") &&
          (!("content" in section) ||
            section.content === undefined ||
            typeof section.content === "string") &&
          (!("format" in section) ||
            section.format === undefined ||
            section.format === "markdown" ||
            section.format === "text") &&
          (!("changes" in section) ||
            section.changes === undefined ||
            (Array.isArray(section.changes) &&
              section.changes.every((change: unknown) => typeof change === "string"))),
      );
    const inspector =
      storedInspector &&
      typeof storedInspector === "object" &&
      !Array.isArray(storedInspector) &&
      "summary" in storedInspector &&
      Array.isArray(storedInspector.summary) &&
      storedInspector.summary.every((line) => typeof line === "string")
        ? "sections" in storedInspector && validSections(storedInspector.sections)
          ? {
              summary: storedInspector.summary,
              sections: storedInspector.sections,
            }
          : "tree" in storedInspector && typeof storedInspector.tree === "string"
            ? { summary: storedInspector.summary, tree: storedInspector.tree }
            : undefined
        : undefined;
    return expandablePresentation(options.expanded, (expanded) =>
      renderAgentDefinitionsOverview(definitions, theme, {
        ...options,
        expanded,
        instructions,
        inspector,
      }),
    );
  });
  pi.registerEntryRenderer(HERD_RUN_ENTRY, (entry, _options, theme) =>
    renderHerdRunEntry(entry, theme),
  );
  for (const kind of COORDINATION_MESSAGE_KINDS) {
    pi.registerMessageRenderer(`pi-herdsman-${kind}`, (message, options, theme) =>
      expandablePresentation(options.expanded, (expanded) =>
        renderCoordinationMessage(kind, message, { ...options, expanded }, theme),
      ),
    );
  }
  pi.registerMessageRenderer("pi-herdsman-project_message", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderCoordinationMessage("project_message", message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-stop-summary", (message, _options, theme) =>
    renderStopSummary(message, theme),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-result", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderCompletionMessage(message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-ask", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderAgentAskMessage(message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-owner-message", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderAgentOwnerMessage(message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-stale", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderAgentStaleMessage(message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-lost", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderAgentLostMessage(message, { ...options, expanded }, theme),
    ),
  );
  pi.registerMessageRenderer("pi-herdsman-agent-attention", (message, options, theme) =>
    expandablePresentation(options.expanded, (expanded) =>
      renderAgentAttentionMessage(message, { ...options, expanded }, theme),
    ),
  );
  const showHerdsmanVersion = (ctx: ExtensionCommandContext) => {
    ctx.ui.notify(formatRuntimeBuildDetails(HERDSMAN_BUILD, HERDSMAN_EXTENSION_PATH));
  };
  const processRole: Role = managed ? "managed-agent" : terminalEnvironment ? "lead" : "unmanaged";
  if (processRole === "unmanaged") {
    registerUpgradeNotice(pi, HERDSMAN_BUILD);
    registerNoArgs(
      "herdsman",
      "Set up Pi Herdsman",
      (ctx) => {
        ctx.ui.notify(
          `Pi Herdsman v${HERDSMAN_VERSION} is inactive because this Pi session is not running inside Herdr.\n\nStart Herdr in this project, then run Pi in a Herdr pane:\n  herdr\n  pi\n\nIf needed, install the Pi integration once:\n  herdr integration install pi`,
        );
      },
      true,
    );
    registerNoArgs(
      "herdsman-version",
      "Show loaded Herdsman version and fingerprint",
      showHerdsmanVersion,
      true,
    );
    return;
  }
  const controllerScope: ControllerScope | undefined =
    processRole === "lead" ? { kind: "root" } : undefined;
  const controllerServices: Omit<
    AgentControllerOptions,
    "scope" | "build" | "execution" | "onWorkChanged" | "onWorktreeRemoved"
  > = {
    supportsDelegationCwd: terminalEnvironment === "herdr",
    afterRequestPublishedForTest: lockHooks?.afterRequestPublished,
    extensionPath: HERDSMAN_EXTENSION_PATH,
    isContextRetired: (manager) => retiredManagedSession(manager),
    snapshotDependencies: {
      runtimeForLabel: () => undefined,
      readRootOwners: (inventory, mailboxes, workspaceId) =>
        readRootOwners(inventory, mailboxes, workspaceId, {
          matchesExpectedSession,
          isPiAgent,
          supervisionRuntime,
          readLeadCoordinationState,
          readManagerDescriptor,
          readChiefDescriptor,
          chiefLeaseIsHeld,
        }),
    },
    managedProjectEvidence: managedProjectEvidence(
      pi,
      terminalAdmission ? observeManagedCoreSession : undefined,
    ),
    persistedTranscriptReady: (state) =>
      controllerPersistedTranscriptReady(state, (path) => {
        const file = statSync(path, { throwIfNoEntry: false });
        return !!file?.isFile() && file.size > 0;
      }),
    agentDefinitions: async (ctx) => (await contextAgentDefinitions(ctx)).definitions,
    readTranscript: (state) =>
      controllerReadAgentTranscript(
        state,
        (path) => readFileSync(path, "utf8"),
        (path) => {
          const file = statSync(path, { throwIfNoEntry: false });
          return !!file?.isFile() && file.size > 0;
        },
      ),
    workspaceId: () => process.env.PI_HERDSMAN_WORKSPACE_ID ?? process.env.HERDR_WORKSPACE_ID!,
    sendResultMessage: (ctx, _runtime, _result, content, details, triggerTurn = true) => {
      if (triggerTurn && !ctx.isIdle()) throw new Error("Agent result owner is no longer idle");
      pi.sendMessage(
        {
          customType: "pi-herdsman-agent-result",
          content,
          display: true,
          details,
        },
        {
          triggerTurn,
          ...(triggerTurn ? { deliverAs: "steer" as const } : {}),
        },
      );
    },
    sendAskMessage: (ctx, ask, triggerTurn = true) => {
      if (triggerTurn && !ctx.isIdle()) throw new Error("Agent ask owner is no longer idle");
      pi.sendMessage(
        {
          customType: "pi-herdsman-agent-ask",
          content: `Agent ${ask.agentLabel} needs your input:\n\n${ask.question}\n\nUse reply_agent with agent="${ask.agentLabel}" to answer this question.\n\nReply only when you can provide the requested input or an\nactionable alternative. For an external condition that is not\nyet satisfied, leave the question pending rather than replying\nwith a promise to provide the answer later.`,
          display: true,
          details: {
            askId: ask.askId,
            question: ask.question,
            requestId: ask.requestId,
            runId: ask.runId,
            agentLabel: ask.agentLabel,
            workspaceId: ask.workspaceId,
            paneId: ask.paneId,
            piSessionId: ask.piSessionId,
          },
        },
        { triggerTurn },
      );
    },
    sendOwnerMessage: (ctx, ownerMessage: OwnerMessageRecord, triggerTurn = true) => {
      if (ctx.sessionManager.getSessionId() !== ownerMessage.ownerSessionId)
        throw new Error("Owner notification recipient session changed");
      pi.sendMessage(
        {
          customType: "pi-herdsman-agent-owner-message",
          content:
            `Agent ${ownerMessage.agentLabel} notification:\n\n` +
            `${ownerMessage.text}\n\n` +
            "This is a nonblocking notification, not a pending " +
            "await_owner request. Do not use reply_agent to " +
            "acknowledge it. Use eligible Agent control only " +
            "when an actual correction is needed.",
          display: true,
          details: {
            messageId: ownerMessage.messageId,
            requestId: ownerMessage.requestId,
            runId: ownerMessage.runId,
            ownerSessionId: ownerMessage.ownerSessionId,
            workspaceId: ownerMessage.workspaceId,
            agentLabel: ownerMessage.agentLabel,
            paneId: ownerMessage.paneId,
            piSessionId: ownerMessage.piSessionId,
          },
        },
        {
          triggerTurn,
          ...(triggerTurn ? { deliverAs: "steer" as const } : {}),
        },
      );
    },
    sessionRetired: (ctx, runtime) => {
      if (!runtime.piSessionFile) return undefined;
      try {
        const session = SessionManager.open(runtime.piSessionFile);
        if (!retiredManagedSession(session)) return false;
        return sameCwd(ctx.cwd, session.getCwd())
          ? readEffectiveConfig(ctx).contextRetirement
          : undefined;
      } catch {
        return undefined;
      }
    },
    appendError: (ctx, kind, error) => appendDurableError(pi, ctx, kind, error),
    onChanged: () => leadStatusRuntime.requestRefresh(),
    reportWatcherError: (ctx, error) => {
      if (error instanceof OperationError && error.detail.category === "incompatible_build") return;
      appendDurableError(pi, ctx, "pi_herdsman_cleanup_error", error);
    },
  };
  const coreLead = processRole === "lead" && terminalEnvironment === "core";
  const coreCoordinatorRole = coreLead ? coreCoordinatorReservationRole() : undefined;
  const coreRestore = coreLead ? ordinaryCoreRestoreReservation() : undefined;
  let completeCoreRestore: ((ctx: ExtensionContext) => Promise<void>) | undefined;
  const coreAssignedLead = coreCoordinatorRole === "assigned-lead";
  const managerTools = !coreLead
    ? MANAGER_TOOLS
    : coreCoordinatorRole === "manager"
      ? CORE_SUPERVISED_MANAGER_TOOLS
      : CORE_MANAGER_TOOLS;
  let coreBinding: CoreBinding | undefined;
  let assertCoreActivation: (() => void) | undefined;
  let coreOwner: (ReturnType<typeof coreTerminalOwner> & { workspaceId: string }) | undefined;
  const supervisionRuntime = () => {
    if (!coreLead) return createSupervisionRuntime();
    if (!coreBinding)
      throw new Error("Core supervision requires verified native session admission");
    return createSupervisionRuntime({
      backend: "core",
      endpoint: coreBinding.server.endpoint,
      serverId: coreBinding.server.id,
    });
  };
  const assertOrdinaryCoreTarget = (id: string, path: string) => {
    const unsettled = listUnsettledManagerLaunches();
    if (
      !unsettled.complete ||
      unsettled.sessions.includes(id) ||
      hasAccountManagerSession(id, path)
    )
      throw new Error("Ordinary Core admission cannot verify a non-Manager session");
    const mailboxes = scanAgentStates();
    if (
      mailboxes.issues.length ||
      mailboxes.states.some(({ state }) => state.piSessionId === id || state.piSessionFile === path)
    )
      throw new Error("Ordinary Core admission cannot verify an unassigned non-Agent session");
  };
  const ordinaryTerminal = coreLead
    ? {
        assignedLead: coreAssignedLead,
        ordinaryRestore:
          coreRestore &&
          ((ctx: ExtensionContext) => {
            if (!completeCoreRestore) throw new Error("Ordinary restore has no active admission");
            return completeCoreRestore(ctx);
          }),
        coordinatorRole: coreCoordinatorRole,
        async admit(ctx: ExtensionContext, signal: AbortSignal) {
          if (coreCoordinatorRole) {
            const binding = await observeManagedCoreSession(ctx);
            signal.throwIfAborted();
            const activation = acquireSessionActivationLock(binding.session.path, true);
            coreBinding = binding;
            const assertActivation = () => {
              const { live, claim } = readProcessLockStatus(
                sessionActivationLockPath(binding.session.path),
                "session activation",
                true,
              );
              if (
                !live ||
                !isDeepStrictEqual(claim, activation.claim) ||
                ctx.sessionManager.getSessionId() !== binding.session.id
              )
                throw new Error("Core Coordinator lost exact session admission");
            };
            assertCoreActivation = assertActivation;
            coreOwner = {
              ...coreTerminalOwner(binding, (dispatch) =>
                verifyCoreCoordinatorAgentOwner(binding, () => {
                  assertActivation();
                  dispatch();
                }),
              ),
              workspaceId: coreWorkspace(binding.server.id, binding.session.id),
            };
            return () => {
              assertCoreActivation = undefined;
              coreOwner = undefined;
              coreBinding = undefined;
              activation.release();
            };
          }
          const binding = await observeOrdinaryCoreSession(ctx, coreRestore);
          signal.throwIfAborted();
          const { id, path } = binding.session;
          const activationPath = sessionActivationLockPath(path);
          const runtime =
            coreRestore &&
            createSupervisionRuntime({
              backend: "core",
              endpoint: binding.server.endpoint,
              serverId: binding.server.id,
            });
          const pending = runtime && getPendingCoordinatorStartAttempt(runtime, id);
          if (coreRestore) {
            if (
              !pending ||
              pending.role !== "lead" ||
              !pending.core?.ordinaryRestore ||
              pending.launchId !== coreRestore.runId ||
              pending.sessionFile !== path ||
              pending.checkoutPath !== ctx.cwd
            )
              throw new Error("Missing exact pending ordinary restore");
            await verifyOrdinaryRestoreLauncher(ctx, pending.core.owner);
            await verifyOrdinaryRestorePrior(binding, pending.core.ordinaryRestore, signal);
            signal.throwIfAborted();
          }
          const activation = coreRestore
            ? adoptSessionActivationLock(path, coreRestore.runId)
            : acquireSessionActivationLock(path, true);
          const recordExecution = () =>
            pi.appendEntry(ORDINARY_CORE_EXECUTION_ENTRY, coreStartupProof(binding));
          try {
            withUnassignedSession(id, () => {
              if (ctx.sessionManager.getSessionId() !== id)
                throw new Error("Ordinary Core session changed during admission");
              assertOrdinaryCoreTarget(id, path);
              if (!coreRestore) recordExecution();
            });
            coreBinding = binding;
            const assertActivation = () => {
              const { live, claim } = readProcessLockStatus(
                activationPath,
                "session activation",
                true,
              );
              if (
                !live ||
                claim.pid !== activation.claim.pid ||
                claim.id !== activation.claim.id ||
                ctx.sessionManager.getSessionId() !== id
              )
                throw new Error("Core execution lost its exact session admission");
            };
            assertCoreActivation = assertActivation;
            if (runtime && pending)
              completeCoreRestore = async (current) => {
                await verifyOrdinaryCoreSession(binding, current, true);
                withUnassignedSession(id, () => {
                  assertOrdinaryCoreTarget(id, path);
                  assertActivation();
                  recordExecution();
                  claimCoordinatorStartAttempt(runtime, pending, coreStartupProof(binding));
                });
              };
            coreOwner = {
              ...coreTerminalOwner(
                binding,
                (dispatch) =>
                  withUnassignedSession(id, () => {
                    assertActivation();
                    // Keep assignment authority, but let the prepared invocation check the current role.
                    dispatch();
                  }),
                !!coreRestore,
              ),
              workspaceId: coreWorkspace(binding.server.id, binding.session.id),
            };
            return () => {
              completeCoreRestore = undefined;
              assertCoreActivation = undefined;
              coreOwner = undefined;
              coreBinding = undefined;
              activation.release();
            };
          } catch (error) {
            activation.release();
            throw error;
          }
        },
      }
    : undefined;
  const FILES_SCHEMA = Type.Optional(
    Type.Array(
      Type.String({
        minLength: 1,
        description: "Readable regular local file path or exact result ref returned by Herdsman.",
      }),
      {
        description:
          "Transfer relevant readable files or result refs actually available in this Pi session. Recipients do not inherit your conversation or attachments. A ref mentioned only in text is not transferable evidence. Copy available refs exactly and omit unrelated files. Evidence does not grant runtime capabilities.",
      },
    ),
  );
  const emptyParameters = Type.Object({}, { additionalProperties: false });
  const staffTargetParameters = Type.Object(
    {
      branch: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Original assignment branch returned by list_staff, regardless of the currently checked-out Git branch (Managers only).",
        }),
      ),
      target: Type.Optional(
        Type.String({
          pattern: COORDINATOR_TARGET_PATTERN,
          description: "Stable target from current staff discovery.",
        }),
      ),
    },
    { additionalProperties: false },
  );
  const staffMessageParameters = Type.Object(
    {
      branch: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Original assignment branch returned by list_staff, regardless of the currently checked-out Git branch (Managers only).",
        }),
      ),
      target: Type.Optional(
        Type.String({
          pattern: COORDINATOR_TARGET_PATTERN,
          description: "Stable target from current staff discovery.",
        }),
      ),
      message: Type.String({ minLength: 1 }),
      files: FILES_SCHEMA,
      retain: Type.Optional(
        Type.Boolean({
          description:
            "For Manager messages to assigned project Leads: retain both message text and files as evidence available to eligible descendant Agents. They can inspect relevant references as needed; use for lasting requirements and accepted reviews, not temporary communication.",
        }),
      ),
    },
    { additionalProperties: false },
  );
  const peerMessageParameters = Type.Object(
    {
      target: Type.String({
        pattern: COORDINATOR_TARGET_PATTERN,
        description: "Stable target returned by list_peers.",
      }),
      message: Type.String({ minLength: 1 }),
      files: FILES_SCHEMA,
    },
    { additionalProperties: false },
  );
  const supervisorMessageParameters = Type.Object(
    { message: Type.String({ minLength: 1 }), files: FILES_SCHEMA },
    { additionalProperties: false },
  );
  const staffDelegateParameters = Type.Object(
    {
      task: Type.String({
        minLength: 1,
        description: "Non-empty task for new project work.",
      }),
      branch: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional Git branch for new work. Prefer a concise, task-specific name following repository conventions, without sensitive details (e.g. fix/agent-selection). Herdsman generates one when omitted.",
        }),
      ),
      base: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Base ref used when Herdsman creates a new worktree.",
        }),
      ),
      definition: Type.Optional(
        Type.String({
          pattern: DEFINITION_NAME_PATTERN,
          description: "Assigned Lead launch definition. Defaults to managed-lead.",
        }),
      ),
      files: FILES_SCHEMA,
    },
    { additionalProperties: false },
  );
  const staffBranchParameters = Type.Object(
    {
      branch: Type.String({
        minLength: 1,
        description:
          "Original assignment branch returned by list_staff, regardless of the currently checked-out Git branch.",
      }),
    },
    { additionalProperties: false },
  );
  const staffResumeParameters = Type.Object(
    {
      ...staffBranchParameters.properties,
      definition: Type.Optional(
        Type.String({
          pattern: DEFINITION_NAME_PATTERN,
          description:
            "Assert the saved assigned Lead definition. Omit to use the saved selection.",
        }),
      ),
      message: Type.String({
        minLength: 1,
        description:
          "Required instruction for continuing the existing assignment. Does not replace its original task.",
      }),
      files: FILES_SCHEMA,
      retain: staffMessageParameters.properties.retain,
    },
    { additionalProperties: false },
  );
  let startupDefinitionRoster:
    | { sessionId: string; definitions: Record<string, unknown>[] }
    | undefined;
  let leadRuntime!: LeadRuntimeState;
  let leadToolState!: ReturnType<typeof createLeadToolState>;
  const activeRole = (): SessionRole => activeLeadRole(leadRuntime);
  const verifyCoreManager = async (ctx: ExtensionContext, descriptor: ManagerDescriptor) => {
    if (!coreBinding || !descriptor.nativeIdentity) return false;
    const proof = descriptor.nativeIdentity.binding;
    const runtime = supervisionRuntime();
    const verifiedLease = () => {
      const status = readManagerDescriptorStatus(runtime, descriptor.canonicalRepoKey);
      return status?.live && sameManagerDescriptor(status.descriptor, descriptor);
    };
    if (!verifiedLease() || proof.process.pid !== descriptor.claim.pid) return false;
    const state = readLeadCoordinationState(runtime, descriptor.piSessionId);
    if (!isDeepStrictEqual(state?.startupAttestation?.coreExecution, proof)) return false;
    verifyManagerCoordinationAuthority(descriptor, state, HERDSMAN_BUILD, requireCompatibleBuild);
    const scope = await gitManagerRepositoryScope(pi, proof.process.cwd, ctx.signal);
    return (
      scope.canonicalRepoKey === descriptor.canonicalRepoKey &&
      scope.repoKey === descriptor.repoKey &&
      scope.checkoutPath === proof.process.cwd &&
      (await observeCoreAgent(
        coreBinding,
        {
          address: proof.process.address,
          cwd: proof.process.cwd,
          session: proof.session,
          coordinator: true,
        },
        proof,
        ctx.signal,
      )) === "live" &&
      !!verifiedLease()
    );
  };
  const supervisionHost = {
    verifyCoreManager,
    herdrSessionSnapshot,
    managedAgentSnapshots: (_pi: ExtensionAPI, context: ExtensionContext, ...args: any[]) =>
      leadRuntimes.controller!.managedAgentSnapshots(context, ...args),
    presentationReports: supervisionPresentationReports,
    readLeadCoordinationState,
    supervisionRuntime,
    listAllHerdrAgents,
    isPiAgent,
    herdrSessionId,
    runHerdr,
    readChiefDescriptor,
    remoteChiefAgent: (...args: Parameters<typeof leadRuntimes.remoteChiefAgent>) =>
      leadRuntimes.remoteChiefAgent(...args),
    sameChiefDescriptor,
    formatContext: formatSupervisionContext,
    contextType: SUPERVISION_CONTEXT_TYPE,
    tui: {
      Container,
      Key,
      matchesKey,
      SelectList,
      Text: TuiText,
    },
    sameManagerDescriptor,
    worktreeGroupScope,
    listProjectAssignments,
    projectWorkSnapshot,
    supervisedSessionFile: (agent: HerdrRecord, sessionId: string) =>
      supervisedSessionFile(agent, sessionId, (cwd, id) => SessionManager.findById(cwd, id)),
    statSync,
    workspacePresentationProvenance,
    normalizeHerdrLifecycleState,
    appendDurableError,
    projectSupervision,
    listManagerDescriptors,
    formatSupervisionNotification,
    orderedSupervisionLeads,
    managerSupervisionItems,
    renderSupervisionPeek,
    inspectHerdrAgent,
    build: HERDSMAN_BUILD,
    resolveEffectiveSupervisor: (
      ...args: Parameters<typeof roleTransitions.resolveEffectiveSupervisor>
    ) => roleTransitions.resolveEffectiveSupervisor(...args),
    persistedTranscriptReady: (target: Parameters<typeof controllerPersistedTranscriptReady>[0]) =>
      controllerPersistedTranscriptReady(target, (path) => {
        const file = statSync(path, { throwIfNoEntry: false });
        return !!file?.isFile() && file.size > 0;
      }),
  };
  const resetSupervisionSnapshot = (): void => leadRuntimes?.supervisionUiRuntime?.reset();
  let prepareSupervisionMessage: (
    ctx: ExtensionContext,
    inventory?: HerdrSessionSnapshot,
  ) => Promise<{ customType: string; content: string; display: boolean } | undefined> = async () =>
    undefined;
  let peerTool: any;
  const ownedToolNames = [
    "agent",
    "chief",
    "peer",
    "staff",
    ...LEAD_COORDINATION_TOOLS,
    ...CHIEF_TOOLS,
    "read_evidence",
    "load_skill",
    "delegate_work",
    "resume_work",
    "stop_lead",
    "remove_worktree",
    "integrate_branch",
    "git_inspect",
    "git_manage",
  ];
  if (processRole === "managed-agent") {
    leadStatusRuntime = createAgentStatusRuntime();
    leadToolState = createLeadToolState(
      () => pi.getAllTools(),
      ownedToolNames,
      LEAD_COORDINATION_TOOLS,
      SUPERVISOR_TOOLS,
    );
  }
  const ownedTools = () => leadToolState.ownedTools;
  const normalizeLeadTools = (tools: readonly string[]): string[] =>
    leadToolState.normalizeLeadTools(tools);
  let roleTransitions: ReturnType<typeof createLeadRoleTransitions>;
  const isCurrentChief = (ctx: ExtensionContext): boolean =>
    leadRuntime.chiefMode === "active" &&
    !!leadRuntime.chiefLease &&
    leadRuntime.chiefLease.descriptor.piSessionId === ctx.sessionManager.getSessionId();
  const chiefGlobalInstructions = (options: BuildSystemPromptOptions | undefined) =>
    selectChiefGlobalInstructions(options, getAgentDir());
  const chiefSystemPrompt = (options: BuildSystemPromptOptions | undefined, body: string): string =>
    withRuntimeIdentity(
      buildChiefSystemPrompt(
        options,
        body,
        coreLead ? CORE_CHIEF_ROLE_CONTRACT : CHIEF_ROLE_CONTRACT,
        getAgentDir(),
      ),
    );
  const roleCharterBody = (ctx: ExtensionContext): string => {
    const role = activeRole();
    if (
      leadRuntime.roleSuspended ||
      (role === "chief" && !isCurrentChief(ctx)) ||
      (role === "manager" && !leadRuntime.managerLease)
    )
      return `## Herdsman role\nNo active Herdsman role is verified for this Pi session.`;
    if (role === "manager")
      return [
        MANAGER_ROLE_CONTRACT,
        coreLead
          ? "Use delegate_work for fresh linked-worktree assignments. Project recovery, destructive worktree operations, and Herdr TUI layout actions are unavailable."
          : HERDR_MANAGER_OPERATIONS,
        pi.getActiveTools().includes("message_chief")
          ? "Use message_chief for material upward coordination or replies to Chief."
          : undefined,
        leadRuntimes.supervisoryProfileBody(ctx, "manager"),
      ]
        .filter(Boolean)
        .join("\n\n");
    const kind = leadRuntimes.sessionKindForPrompt(ctx);
    if (kind === "ordinary")
      return `${ordinaryLeadCharter(!coreLead)}${
        leadRuntimes.leadExecutionPresentation().nativeOnly
          ? "\n\nThe configured Flexible Lead execution profile could not be applied. Continue using only the selected native Pi tools; new Agent delegation is unavailable. Repair the profile before trying again. For update-related problems, /skill:herdsman-upgrade can help inspect migration requirements."
          : ""
      }`;
    if (kind === "managed") return managedLeadCharter(!coreLead);
    return `## Herdsman role\nNo active Herdsman role is verified for this Pi session.`;
  };
  const roleCharter = (ctx: ExtensionContext): string => withRuntimeIdentity(roleCharterBody(ctx));
  const markLeadCoordinationUnhealthy = (ctx?: ExtensionContext): void =>
    leadRuntimes.coordinationRuntime!.markLeadCoordinationUnhealthy(ctx);
  const scheduleCoordinatorPresence = (ctx: ExtensionContext): Promise<void> =>
    leadRuntimes.coordinationRuntime!.scheduleCoordinatorPresence(ctx);
  const publishLeadRole = (...args: Parameters<typeof leadRuntimes.publishLeadRole>) =>
    leadRuntimes.publishLeadRole(...args);
  const queueLeadMetadata = (...args: Parameters<typeof leadRuntimes.queueLeadMetadata>) =>
    leadRuntimes.queueLeadMetadata(...args);
  const enterLead = (...args: Parameters<typeof leadRuntimes.enterLead>) =>
    leadRuntimes.enterLead(...args);
  const enterChief = (...args: Parameters<typeof leadRuntimes.enterChief>) =>
    leadRuntimes.enterChief(...args);
  const enterSuspended = (...args: Parameters<typeof leadRuntimes.enterSuspended>) =>
    leadRuntimes.enterSuspended(...args);
  const remoteChiefAgent = (...args: Parameters<typeof leadRuntimes.remoteChiefAgent>) =>
    leadRuntimes.remoteChiefAgent(...args);
  const liveLead = (...args: Parameters<typeof leadRuntimes.liveLead>) =>
    leadRuntimes.liveLead(...args);
  const activateChief = (
    ...args: Parameters<typeof roleTransitions.activateChief>
  ): Promise<string> => roleTransitions.activateChief(...args);
  const roleTransitionHost = {
    processRole,
    build: HERDSMAN_BUILD,
    paneId: () => process.env.HERDR_PANE_ID,
    getSessionName: () => pi.getSessionName(),
    runHerdr,
    reportLeadMetadata,
    workspaceId: () => process.env.HERDR_WORKSPACE_ID,
    identity: {
      paneId: process.env.HERDR_PANE_ID,
      tabId: process.env.HERDR_TAB_ID,
      workspaceId: process.env.HERDR_WORKSPACE_ID,
    },
    statSync,
    readChiefDescriptor,
    chiefLeaseIsHeld,
    sameChiefDescriptor,
    remoteChiefAgent,
    claimChiefLease,
    supervisionRuntime,
    readManagerDescriptor,
    readManagerDescriptorStatus,
    sameManagerDescriptor,
    chiefTools: coreLead ? CORE_CHIEF_TOOLS : CHIEF_TOOLS,
    managerTools,
    invalidateLeadCoordinationState,
    enterChief,
    resetSupervisionSnapshot,
    unlinkLeadCoordinationState: (
      runtime: Parameters<typeof leadCoordinationStatePath>[0],
      sessionId: Parameters<typeof leadCoordinationStatePath>[1],
    ) => unlinkSync(leadCoordinationStatePath(runtime, sessionId)),
    ownedTools,
    worktreeGroupScope: (
      ctx: ExtensionContext,
      workspaceId: string,
      signal: AbortSignal | undefined = ctx.signal,
    ) => worktreeGroupScope(pi, ctx, workspaceId, signal),
    claimManagerLease,
    readLeadCoordinationState,
    requireCompatibleBuild,
    findProjectAssignmentBySession,
    projectAssignmentPath,
    acquireProcessLock,
    readProjectAssignment,
    prepareCoordinationInput: (
      ...args: Parameters<
        NonNullable<typeof leadRuntimes.coordinationRuntime>["prepareCoordinationInput"]
      >
    ) => leadRuntimes.coordinationRuntime!.prepareCoordinationInput(...args),
    projectMessageBytes,
    writeProjectMessage,
    afterProjectAssignmentLockAcquired: lockHooks?.afterAcquired,
    afterProjectAssignmentLockOccupied: lockHooks?.afterOccupied,
    onProjectAssignmentAuthorityWaitOccupied: lockHooks?.onAuthorityWaitOccupied,
    retireProjectAssignment,
    removeProjectMessagesForAssignment,
    recoverStaleProjectMessages,
    delay,
    appendDurableError,
    markLeadCoordinationUnhealthy,
    supervisorTools: SUPERVISOR_TOOLS,
    sessionLeadRoleState,
    isCurrentChief,
    scanAgentStates,
    enterLead,
    enterSuspended,
    activation: { activateChief },
  };
  const failClosedRole = (...args: Parameters<typeof roleTransitions.failClosedRole>) =>
    roleTransitions.failClosedRole(...args);
  if (controllerScope) {
    let projectRuntime: NonNullable<ReturnType<typeof registerLeadRuntime>["projectRuntime"]>;
    const queueLeadPresentation = (ctx: ExtensionContext, name = pi.getSessionName()): void => {
      if (coreLead || controllerScope.kind !== "root" || !roleTransitions.leadPresentationAllowed())
        return;
      const paneId = process.env.HERDR_PANE_ID;
      if (!paneId) return;
      const percent = ctx.getContextUsage()?.percent;
      const startedAt = leadHerdRunRuntime?.startedAt();
      queueLeadMetadata(ctx, {
        paneId,
        ...(name !== undefined ? { name } : {}),
        ...(startedAt !== undefined ? { herdRunStartedAt: startedAt } : {}),
        ...(percent == null ? {} : { contextPercent: Math.round(percent) }),
      });
    };
    const projectHost = {
      readConfig,
      projectAssignmentPath,
      acquireProcessLock,
      stopProjectLeadPane: (
        ctx: ExtensionContext,
        target: HerdrRecord,
        session: string,
        signal?: AbortSignal,
        revalidate?: (phase?: "settled") => Promise<void>,
      ) => {
        const presence = readPeerLeadRecord(peerRuntime(), session);
        const expectedPath =
          presence?.socket === process.env.HERDR_SOCKET_PATH &&
          presence &&
          hasCurrentCoordinatorPresence(presence) &&
          matchesCoordinatorObservation(target, {
            ...presence,
            piSessionFile: presence.expectedSessionPath,
          })
            ? presence.expectedSessionPath
            : undefined;
        return stopHerdrAgentPreservingPane(
          pi,
          ctx,
          target.pane_id,
          {
            paneId: target.pane_id,
            tabId: target.tab_id,
            workspaceId: target.workspace_id,
            cwd: target.cwd,
            session: expectedSession(session, expectedPath),
          },
          signal,
          revalidate,
        );
      },
      sameManagerDescriptor,
      worktreeGroupScope: (
        _pi: any,
        ctx: ExtensionContext,
        workspaceId: string,
        signal?: AbortSignal,
      ) => worktreeGroupScope(pi, ctx, workspaceId, signal),
      findProjectAssignmentBySession,
      supervisionRuntime,
      readProjectAssignment,
      runHerdr,
      startHerdrCoordinatorInPane,
      prepareHerdrCoordinatorPane,
      readLeadCoordinationState,
      requireCompatibleBuild,
      scanAgentStates,
      writeChiefMessage,
      herdrSessionSnapshot,
      isPiAgent,
      listProjectAssignments,
      herdrSessionId,
      messageLimits,
      prepareMessageInput,
      resolveMessageFiles: controllerResolveMessageFiles,
      projectAssignmentBytes,
      writeProjectAssignment,
      onProjectAssignmentAuthorityWaitOccupied: lockHooks?.onAuthorityWaitOccupied,
      delay,
      sessionIdentity,
      captureStartupDiagnostic,
      appendDurableError,
      expectedSession,
      build: HERDSMAN_BUILD,
      extensionPath: HERDSMAN_EXTENSION_PATH,
      SessionManager,
      truncateModelText,
      inspectHerdrAgent,
      readPersistedTranscript: (target: Parameters<typeof controllerReadPersistedTranscript>[0]) =>
        controllerReadPersistedTranscript(
          target,
          (path) => readFileSync(path, "utf8"),
          (path) => {
            const file = statSync(path, { throwIfNoEntry: false });
            return !!file?.isFile() && file.size > 0;
          },
        ),
    };
    prepareSupervisionMessage = (ctx, inventory) =>
      leadRuntimes.supervisionUiRuntime!.prepareMessage(
        ctx,
        inventory,
        coreLead && activeRole() === "manager"
          ? () => projectRuntime.observeCoreStaff(ctx, ctx.signal)
          : undefined,
      );
    const assertChiefProjectAuthority = async (ctx: ExtensionContext) => {
      if (
        !isCurrentChief(ctx) ||
        leadRuntime.roleSuspended ||
        !(await roleTransitions.currentChiefAuthority(ctx, true))
      )
        throw new Error("Chief project tools require verified active Chief authority");
    };
    const chiefProject = createChiefProjectRuntime(pi, {
      build: HERDSMAN_BUILD,
      extensionPath: HERDSMAN_EXTENSION_PATH,
      managerTools: coreLead ? CORE_SUPERVISED_MANAGER_TOOLS : MANAGER_TOOLS,
      ...(coreLead && {
        coreOwner() {
          if (!coreBinding || !("terminal" in coreBinding))
            throw new Error("Core Chief has no ordinary native admission");
          return coreBinding as OrdinaryCoreBinding;
        },
        assertCoreActivation: () => assertCoreActivation!(),
        chiefLeaseId: () => {
          const lease = leadRuntime.chiefLease;
          if (
            !lease ||
            leadRuntime.chiefMode !== "active" ||
            !chiefLeaseIsHeld(lease.runtime) ||
            !sameChiefDescriptor(readChiefDescriptor(lease.runtime.descriptor), lease.descriptor)
          )
            throw new Error("Core Chief lease is no longer active");
          return lease.descriptor.leaseId;
        },
      }),
      runtime: supervisionRuntime,
      remoteIdentity: remoteChiefAgent,
      assertChief: assertChiefProjectAuthority,
      verifyCoreManager,
      sendInitialLeadMessage: async (sessionId, message, ctx) => {
        const target = rememberCoordinatorTarget(pi, ctx, "lead", sessionId);
        return projectRuntime.executeStaff(
          randomUUID(),
          { action: "message", target, message },
          ctx.signal,
          undefined,
          ctx,
        );
      },
    });
    const discoverChiefEnvironment = async (
      ctx: ExtensionContext,
      projectInventory: "shallow" | "full",
      signal?: AbortSignal,
      inventory?: HerdrSessionSnapshot | null,
    ) => {
      await assertChiefProjectAuthority(ctx);
      const runtime = supervisionRuntime();
      const result = await discoverEnvironment(pi, ctx, {
        runtime,
        projectInventory,
        signal,
        inventory,
        verifyRunningManager: (repository, descriptor, signal) =>
          chiefProject.verifyActive({ ...ctx, signal }, runtime, repository, descriptor),
      });
      await assertChiefProjectAuthority(ctx);
      return result;
    };
    const leadAgentEventOptions = {
      drainRetirementNotices: (ctx: ExtensionContext, preflight: boolean) =>
        leadRuntimes.coordinationRuntime!.drainRetirementNotices(ctx, preflight),
      isCurrentChief,
      chiefTools: coreLead ? CORE_CHIEF_TOOLS : CHIEF_TOOLS,
      setActiveTools: (tools: string[]) => pi.setActiveTools(tools),
      prepareSupervisionMessage,
      ...(!coreLead && {
        observeChiefTopology: (ctx: ExtensionContext) => herdrSessionSnapshot(pi, ctx, ctx.signal),
      }),
      ...(!coreLead && {
        discoverChiefEnvironmentSnapshot: (
          ctx: ExtensionContext,
          inventory: HerdrSessionSnapshot | null,
        ) => discoverChiefEnvironment(ctx, "shallow", ctx.signal, inventory),
      }),
      sendMessage: (message: any) => pi.sendMessage(message, { triggerTurn: false }),
      chiefSystemPrompt,
      roleCharter,
      supervisoryProfileBody: (ctx: ExtensionContext, role: "manager" | "chief") =>
        leadRuntimes.supervisoryProfileBody(ctx, role),
      currentChiefAllowedTools: (ctx: ExtensionContext) =>
        leadRuntimes.currentChiefAllowedTools(ctx),
      currentManagerAllowedTools: (ctx: ExtensionContext) =>
        leadRuntimes.currentManagerAllowedTools(ctx),
      reconcileRoleTools: () => leadRuntimes.roleTransitions.reconcileRoleTools(),
      managerTools,
      isActiveManager: () => activeRole() === "manager" && !leadRuntime.roleSuspended,
      isActiveLead: () => activeRole() === "lead",
      prepareLeadSupervisorStateMessage: async (ctx: ExtensionContext) =>
        coreLead
          ? undefined
          : leadRuntimes.coordinationRuntime!.prepareLeadSupervisorStateMessage(ctx),
      definitionRoster: () => startupDefinitionRoster,
      modelCatalog: (ctx: ExtensionContext) => {
        if (!pi.getActiveTools().includes("delegate_agent")) return undefined;
        try {
          const catalog = agentModelCatalog(ctx, readConfig());
          return catalog === undefined ? undefined : JSON.stringify(catalog);
        } catch (error) {
          appendDurableError(pi, ctx, "pi_herdsman_definition_error", error);
          return undefined;
        }
      },
      isRoleSuspended: () => leadRuntime.roleSuspended,
    };
    const initialStatusBreadcrumb =
      controllerScope.kind === "root"
        ? [{ text: "owner/controller" }]
        : [
            { text: "?" },
            {
              text:
                process.env.PI_HERDSMAN_AGENT_DEFINITION && process.env.PI_HERDSMAN_LABEL
                  ? displayIdentity(
                      process.env.PI_HERDSMAN_AGENT_DEFINITION,
                      process.env.PI_HERDSMAN_LABEL,
                    )
                  : (process.env.PI_HERDSMAN_AGENT_DEFINITION ?? "?"),
            },
          ];
    let ownTools: string[] | undefined;
    const ownToolsSnapshot = (): { ownTools?: string[] } => (ownTools ? { ownTools } : {});

    const presentStopSummary = (summary: string): void => {
      pi.sendMessage(
        {
          customType: "pi-herdsman-stop-summary",
          content: `[Pi Herdsman] Hierarchy stop result:\n${summary}`,
          display: true,
          details: { summary },
        },
        { triggerTurn: false },
      );
    };
    const reviewPendingRemoval = async (ctx: ExtensionCommandContext): Promise<void> => {
      const pending = projectRuntime.listPendingRemovals(ctx);
      if (!pending.length) {
        ctx.ui.notify("There are no pending worktree removals.", "info");
        return;
      }
      const selected = await selectMenu(
        ctx,
        "Review pending worktree removal",
        pending.map(({ branch, checkoutPath }) => ({
          value: branch,
          label: `${branch} · ${checkoutPath}`,
        })),
      );
      if (!selected) return;
      const request = pending.find((item) => item.branch === selected);
      if (!request) throw new Error("Pending removal is unavailable");
      const action = await selectMenu(ctx, `Pending removal · ${selected}`, [
        { value: "approve", label: "Approve removal…" },
        { value: "dismiss", label: "Dismiss request" },
      ]);
      if (!action) return;
      if (action === "dismiss") {
        if (!projectRuntime.cancelPendingRemoval(request, ctx))
          throw new Error("Pending removal changed; review the new request");
        ctx.ui.notify(`Pending removal of ${request.branch} dismissed.`, "info");
        return;
      }
      const result = await projectRuntime.approvePendingRemoval(request, ctx);
      ctx.ui.notify(
        result.content[0]?.text ?? "Removal finished.",
        result.details.ok || ("cancelled" in result.details && result.details.cancelled)
          ? "info"
          : "warning",
      );
      return;
    };
    const hierarchyShutdown = createHierarchyShutdown({
      controller: () => leadRuntimes.controller!,
      project: () => projectRuntime,
      reports: (...args) => leadRuntimes.supervisionUiRuntime!.directReports(...args),
      assertChief: assertChiefProjectAuthority,
      async identity(ctx) {
        const session = ctx.sessionManager.getSessionId();
        const role = activeRole();
        const {
          sessionGeneration,
          chiefModeGeneration,
          managerModeGeneration,
          managerLease,
          leadContext,
        } = leadRuntime;
        if (leadRuntime.roleSuspended || leadContext?.sessionManager.getSessionId() !== session)
          throw new Error("No active exact Herdsman controller is verified");
        const manager = role === "manager" ? await roleTransitions.currentManager(ctx) : undefined;
        if (
          role === "manager" &&
          (!manager || !managerLease || !sameManagerDescriptor(manager, managerLease.descriptor))
        )
          throw new Error("Manager lease is no longer active");
        return {
          role,
          session,
          generation: [
            sessionGeneration,
            chiefModeGeneration,
            managerModeGeneration,
            leadRuntime.instanceId,
          ].join(":"),
          manager,
          managerLease,
        };
      },
      admission: acquireCoordinatorAdmission,
      startupRecords: () => listCoordinatorStartupRecords(supervisionRuntime()),
      reconcileStartup: (ctx, record, options) =>
        reconcileCoordinatorStartup(pi, ctx, record, {
          ...options,
          signal: ctx.signal,
        }),
      async verifyStartupReady(ctx, attempt, target) {
        // A saved session can be reopened in the same pane by another Pi generation.
        if (attempt.core || process.platform !== "linux" || !target.presenceClaimId) return false;
        const peers = peerRuntime();
        const matchingPresence = () => {
          const presence = readPeerLeadRecord(peers, attempt.sessionId);
          if (
            presence &&
            presence.claim.id === target.presenceClaimId &&
            presence.instanceId === target.instanceId &&
            presence.socket === process.env.HERDR_SOCKET_PATH &&
            (presence.role ?? "lead") === "lead" &&
            presence.workspaceId === attempt.workspaceId &&
            presence.paneId === attempt.paneId &&
            presence.tabId === attempt.tabId &&
            presence.expectedSessionPath &&
            sameObservedSessionPath(presence.expectedSessionPath, attempt.sessionFile) &&
            hasCurrentCoordinatorPresence(presence)
          )
            return presence;
        };
        const presence = matchingPresence();
        if (!presence) return false;
        const snapshot = await herdrSessionSnapshot(pi, ctx, ctx.signal);
        const panes = snapshot.panes.filter((pane) => pane?.pane_id === attempt.paneId);
        const session = { id: attempt.sessionId, path: attempt.sessionFile };
        const agents = snapshot.agents.filter(
          (agent) =>
            agent?.pane_id === attempt.paneId ||
            matchesExpectedSession(agent?.agent_session, session),
        );
        if (
          panes.length !== 1 ||
          panes[0]?.terminal_id !== attempt.terminalId ||
          panes[0]?.workspace_id !== attempt.workspaceId ||
          panes[0]?.tab_id !== attempt.tabId ||
          agents.length !== 1 ||
          agents[0]?.pane_id !== attempt.paneId ||
          agents[0]?.tab_id !== attempt.tabId ||
          agents[0]?.workspace_id !== attempt.workspaceId ||
          !matchesExpectedSession(agents[0]?.agent_session, session)
        )
          return false;
        const processInfo = await paneProcess(pi, ctx, attempt.paneId, ctx.signal, undefined, true);
        const state = readLeadCoordinationState(supervisionRuntime(), attempt.sessionId);
        return (
          processInfo?.pane_id === attempt.paneId &&
          processInfo.shell_pid !== presence.claim.pid &&
          !!processInfo.foreground_processes?.some(({ pid }) => pid === presence.claim.pid) &&
          matchingPresence()?.claim.pid === presence.claim.pid &&
          state?.instanceId === target.instanceId &&
          matchesStartupAttestation(state, attempt, HERDSMAN_BUILD)
        );
      },
      reconcileReadyManagerLaunch: chiefProject.reconcileReadyManagerLaunch,
      managerLaunches: () => chiefProject.unsettledManagerLaunches(),
      projectGroup: (ctx, workspace) => worktreeGroupScope(pi, ctx, workspace, ctx.signal),
      resolveTarget: resolveCoordinatorTarget,
    });
    let leadCommandRuntime: any;
    const leadCommandHost = {
      reviewPendingRemoval,
      hierarchyShutdown,
      getRemovalPreauthorization: (ctx: ExtensionContext) =>
        projectRuntime.getRemovalPreauthorization(ctx),
      setRemovalPreauthorization: (
        enabled: boolean,
        ctx: ExtensionContext,
        expectedManager?: Parameters<typeof projectRuntime.setRemovalPreauthorization>[2],
      ) => projectRuntime.setRemovalPreauthorization(enabled, ctx, expectedManager),
      setRepositoryMergeOverride: (
        ...args: Parameters<typeof projectRuntime.setRepositoryMergeOverride>
      ) => projectRuntime.setRepositoryMergeOverride(...args),
      runHerdr,
      presentStopSummary,
      build: HERDSMAN_BUILD,
      extensionPath: HERDSMAN_EXTENSION_PATH,
      selectMenu,
      readConfig,
      readEffectiveConfig,
      readProjectOverrides,
      updateProjectOverride,
      readPrivateRepositoryOverrides,
      updatePrivateRepositoryOverride,
      contextAgentDefinitions,
      resolveDefinition: (...[category, name, options]: Parameters<typeof resolveDefinition>) =>
        category === "lead" &&
        options?.usage === "assigned-lead" &&
        lockHooks?.managedLeadDefinition
          ? lockHooks.managedLeadDefinition(name)
          : resolveDefinition(category, name, options),
      getSystemPromptOptions: (ctx: ExtensionCommandContext) => ctx.getSystemPromptOptions(),
      chiefSystemPrompt,
      chiefGlobalInstructions,
      roleCharter,
      isCurrentChief,
      supervisoryProfileBody: (ctx: ExtensionContext, role: "manager" | "chief") =>
        leadRuntimes.supervisoryProfileBody(ctx, role),
      executionPrompt: () => leadRuntimes.executionPrompt(),
      leadExecutionDefinition: () => leadRuntimes.leadExecutionDefinition(),
      inspectDefinition,
      expandDefinitionBodyFragments,
      expandDefinitionBodyFragmentsWithSources,
      expandAgentBodyFiles,
      selectedAgentContextFiles,
      leadExecutionPresentation: () => leadRuntimes.leadExecutionPresentation(),
      agentDefinitionEnabled,
      agentDefinitionMetadata,
      appendDefinitionsEntry: (data: {
        definitions: Record<string, unknown>[];
        inspector: {
          summary: string[];
          sections: import("./presentation.ts").InstructionSection[];
        };
      }) => pi.appendEntry(AGENT_DEFINITIONS_ENTRY, data),
      formatAgentDefinitions,
      validThinkingLevels: VALID_THINKING_LEVELS,
      updateAgentOverride,
      isSpawnPlacement,
      placementSettings,
      messageLimits,
      formatMessageLimit,
      validByteLimit,
      validStatusWidgetMaxRows,
      validMaxAgentDepth,
      input: (ctx: ExtensionCommandContext, label: string) => ctx.ui.input(label),
      updateSpawnPlacement: (placement: string) =>
        updateConfig("spawnPlacement", placement as SpawnPlacement),
      updateMessageLimit: (key: string, value: number | undefined) =>
        updateConfig(key as any, value),
      updateConfig: (
        key: string,
        value: unknown,
        expectedManagerMergeEnabled?:
          | import("./config.ts").ManagerMergeSetting
          | import("./config.ts").ManagerGitManagementSetting,
      ) => {
        updateConfig(key as any, value as any, expectedManagerMergeEnabled);
        if (key === "statusWidgetMaxRows") {
          const rows = value === undefined ? DEFAULT_STATUS_WIDGET_MAX_ROWS : (value as number);
          leadRuntimes.statusRuntime?.setStatusWidgetMaxRows(rows);
          leadRuntimes.supervisionUiRuntime?.setStatusWidgetMaxRows(rows);
        }
      },
      collectOwnedSessionUsage,
      formatSessionUsage,
    };
    if (controllerScope.kind === "root") {
      registerNoArgs("lead", "Select or switch to Lead execution profile", (ctx) =>
        leadCommandRuntime.openExecutionMenu(ctx),
      );
      if (coreLead && !coreCoordinatorRole) {
        pi.registerCommand("lead-restore", {
          description: "Restore one stopped ordinary Core Lead by exact saved session path",
          handler: async (rawArgs, ctx) => {
            if (!ctx.hasUI) return;
            const path = rawArgs.trim();
            if (!path) {
              ctx.ui.notify("Usage: /lead-restore <absolute saved session path>", "error");
              return;
            }
            await runHerdsmanAction(ctx, async () => {
              const owner = coreBinding;
              const activation = assertCoreActivation;
              const assertLauncher = () => {
                if (
                  !owner ||
                  coreBinding !== owner ||
                  !activation ||
                  assertCoreActivation !== activation ||
                  activeRole() !== "lead" ||
                  leadRuntime.roleSuspended ||
                  !ctx.isIdle()
                )
                  throw new Error("Restore requires an idle, admitted ordinary Core Lead");
                activation();
              };
              assertLauncher();
              if (!owner || !("terminal" in owner))
                throw new Error("Missing ordinary Core binding");
              const binding = owner as OrdinaryCoreBinding;
              await verifyOrdinaryCoreSession(binding, ctx, true);
              const prior = readOrdinaryCoreRestoreTarget(binding, path);
              const native = {
                backend: "core" as const,
                endpoint: owner.server.endpoint,
                serverId: owner.server.id,
              };
              const runtime = createSupervisionRuntime(native);
              const admission = acquireCoordinatorAdmission(undefined, native);
              try {
                ctx.signal?.throwIfAborted();
                const withAuthority = <T>(operation: () => T) =>
                  withProjectAssignmentAuthority((assignments) => {
                    assertLauncher();
                    if (assignments.has(owner.session.id) || assignments.has(prior.session.id))
                      throw new Error("Restore cannot use a Manager-assigned session");
                    assertOrdinaryCoreTarget(prior.session.id, path);
                    return operation();
                  });
                const retained = readCoordinatorStartAttempt(runtime, prior.session.id);
                if (retained && (retained.phase !== "claimed" || retained.sessionFile !== path))
                  throw new Error(
                    "Ordinary restore remains unresolved without exact claimed readiness; no launch was submitted",
                  );
                const expected =
                  retained ??
                  ({
                    version: 2,
                    phase: "pending",
                    role: "lead",
                    launchId: randomUUID(),
                    sessionId: prior.session.id,
                    sessionFile: path,
                    checkoutPath: ctx.cwd,
                    createdAt: Date.now(),
                    admission: admission.claim,
                    core: {
                      owner: coreStartupProof(owner),
                      leaseId: admission.claim.id,
                      ordinaryRestore: prior,
                    },
                  } as const);
                const input = { extensionPath: HERDSMAN_EXTENSION_PATH, withAuthority };
                const child =
                  expected.phase === "pending"
                    ? await launchOrdinaryCoreRestore(binding, ctx, runtime, expected, {
                        ...input,
                        signal: AbortSignal.timeout(15000),
                      })
                    : undefined;
                // A submitted restore outlives command cancellation, but not this bounded readiness wait.
                const signal = AbortSignal.timeout(15000);
                try {
                  while (
                    !(await settleOrdinaryCoreRestoreReady(binding, ctx, runtime, expected, {
                      ...input,
                      admission: admission.claim,
                      child,
                      signal,
                    }))
                  )
                    await delay(100, undefined, { signal });
                } catch (error) {
                  throw new Error(
                    "Ordinary restore readiness unconfirmed; attempt retained. The same launcher can verify a claimed restore without relaunching: " +
                      String(error),
                  );
                }
                ctx.ui.notify("Ordinary Core Lead restored.", "info");
              } finally {
                admission.release();
              }
            });
          },
        });
      }
      registerNoArgs("lead-flexible", "Switch to or refresh Flexible Lead", (ctx) =>
        leadCommandRuntime.setLeadMode("flexible", ctx),
      );
      registerNoArgs("lead-orchestrate", "Switch to or refresh Orchestrator Lead", (ctx) =>
        leadCommandRuntime.setLeadMode("orchestrate", ctx),
      );
      registerNoArgs(
        "herdsman",
        "Open Pi Herdsman",
        (ctx) => runHerdsmanAction(ctx, () => leadCommandRuntime.openHerdsmanMenu(ctx)),
        true,
      );
      registerNoArgs(
        "herdsman-version",
        "Show loaded Herdsman version and fingerprint",
        showHerdsmanVersion,
        true,
      );
      registerNoArgs(
        "herdsman-stats",
        "Show session usage and costs",
        (ctx) => runHerdsmanAction(ctx, () => leadCommandRuntime.showSessionStats(ctx)),
        true,
      );
      registerNoArgs(
        "herdsman-definitions",
        "Open agent and coordinator definitions",
        (ctx) => runHerdsmanAction(ctx, () => leadCommandRuntime.openDefinitionsMenu(ctx)),
        true,
      );
      if (!coreLead) {
        registerNoArgs(
          "herdsman-stop",
          "Emergency stop current execution hierarchy",
          (ctx) => runHerdsmanAction(ctx, () => leadCommandRuntime.confirmAndStopHierarchy(ctx)),
          true,
        );
      }
      pi.registerCommand("herdsman-placement", {
        description: "Configure agent terminal layout",
        getArgumentCompletions: (prefix) =>
          coreLead ? [] : completeValues(["tab", "subtree", "split"], prefix),
        handler: async (rawArgs, ctx) => {
          if (!ctx.hasUI) return;
          const placement = rawArgs.trim();
          if (!placement || coreLead) {
            await runHerdsmanAction(ctx, () => leadCommandRuntime.openPlacementMenu(ctx));
            return;
          }
          if (!isSpawnPlacement(placement)) {
            ctx.ui.notify("Usage: /herdsman-placement [tab|subtree|split]", "error");
            return;
          }
          await runHerdsmanAction(ctx, () => leadCommandRuntime.setPlacement(placement, ctx));
        },
      });
    }
    if (
      controllerScope.kind === "root" &&
      !coreAssignedLead &&
      (coreLead || process.env.HERDR_PANE_ID)
    ) {
      for (const role of ["manager", "chief"] as const) {
        if (coreCoordinatorRole === "manager" && role === "chief") continue;
        const label = role === "manager" ? "Manager" : "Chief";
        registerNoArgs(role, `Switch to ${label} or open overview`, (ctx) =>
          leadCommandRuntime.runRoleCommand(role, "open", ctx),
        );
        if (!coreLead)
          registerNoArgs(`${role}-refresh`, `Refresh active ${label} profile`, (ctx) =>
            leadCommandRuntime.runRoleCommand(role, "refresh", ctx),
          );
        registerNoArgs(`${role}-leave`, `Leave ${label} mode`, (ctx) =>
          leadCommandRuntime.runRoleCommand(role, "leave", ctx),
        );
      }
    }
    const staffTool = {
      name: "message_staff",
      label: "message staff",
      defaultActive: false,
      exposure: "direct" as const,
      promptSnippet: "Supervise direct reports; Managers may delegate new linked-worktree Leads",
      executionMode: "sequential" as const,
      parameters: staffMessageParameters,
      execute: (...args: Parameters<typeof projectRuntime.executeStaff>) =>
        projectRuntime.executeStaff(...args),
      renderCall: (args: unknown, theme: any, context: any) =>
        renderCoordinationCall("staff", "message", args, theme, context),
      renderResult: (result: any, options: any, theme: any, context: any) =>
        renderCoordinationResult("staff", "message", result, options, theme, context),
    };
    if (controllerScope.kind === "root" && !coreAssignedLead) {
      pi.registerTool({
        ...staffTool,
        name: "list_staff",
        label: "list staff",
        description:
          "Fetch current direct-report supervision state when a fresh roster or diagnosis is needed; not for progress polling.",
        parameters: emptyParameters,
        promptSnippet: undefined,
        execute: (
          id: string,
          _p: unknown,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => staffTool.execute(id, { action: "list" }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("staff", "list", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("staff", "list", r, o, t, c),
      });
      pi.registerTool({
        ...staffTool,
        name: "message_staff",
        label: "message staff",
        description:
          "Send nonterminal instructions, corrections or coordination to a verified direct report. For an active assigned Lead, use its assignment branch, even when its current execution is idle or done; active work is steered cooperatively. This does not perform lifecycle recovery. Managers use branch for assigned Leads; otherwise use a stable target. Result refs mentioned only in report text are not automatically transferable evidence. Attach refs only when available; otherwise request follow-up from the direct report in message text.",
        parameters: staffMessageParameters,
        promptSnippet: undefined,
        promptGuidelines: [FILE_HANDOFF_GUIDANCE],
        execute: (
          id: string,
          p: any,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => staffTool.execute(id, { action: "message", ...p }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("staff", "message", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("staff", "message", r, o, t, c),
      });
      pi.registerTool({
        ...staffTool,
        name: "delegate_work",
        label: "delegate work",
        description: coreLead
          ? "Start a fresh assignment in a new linked Git worktree."
          : "Start a new work assignment, reusing an unoccupied Herdr worktree when available. The initial task and supplied files become required assignment evidence; use resume_work for existing work.",
        parameters: staffDelegateParameters,
        promptSnippet: undefined,
        promptGuidelines: [FILE_HANDOFF_GUIDANCE],
        execute: (
          id: string,
          p: any,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => staffTool.execute(id, { action: "delegate", ...p }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("staff", "delegate", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("staff", "delegate", r, o, t, c),
      });
    }
    if (controllerScope.kind === "root" && !coreAssignedLead) {
      pi.registerTool({
        defaultActive: false,
        exposure: "direct",
        executionMode: "sequential",
        name: "start_coordinator",
        label: "start Coordinator",
        description: coreLead
          ? "Start a fresh Manager in an exact, trusted primary Git checkout. Does not replace a saved Manager session."
          : "Start a new Manager or ordinary Lead in an existing Herdr workspace. Managers require the primary Git workspace; only eligible ordinary Leads can receive an initial message.",
        parameters: coreLead
          ? Type.Object(
              {
                role: Type.Literal("manager"),
                checkout: Type.String({ minLength: 1 }),
                definition: Type.Optional(Type.String({ pattern: DEFINITION_NAME_PATTERN })),
              },
              { additionalProperties: false },
            )
          : Type.Object(
              {
                role: Type.String({ enum: ["manager", "lead"] }),
                workspace: Type.String({ minLength: 1 }),
                definition: Type.Optional(Type.String({ pattern: DEFINITION_NAME_PATTERN })),
                message: Type.Optional(Type.String({ minLength: 1 })),
              },
              { additionalProperties: false },
            ),
        execute: async (_id, params, _signal, _update, ctx) => {
          const { role, definition } = params;
          let details;
          if ("checkout" in params) {
            if (!coreLead || role !== "manager" || "workspace" in params || "message" in params)
              throw new Error("Only a Core Manager launch accepts a checkout path");
            details = await chiefProject.startCoordinator(
              { role, checkout: params.checkout, definition },
              ctx,
            );
          } else {
            if (coreLead) throw new Error("Core Manager requires an exact primary checkout path");
            const { workspace, message } = params;
            if (role === "manager") {
              if (message !== undefined)
                throw new Error("Only an ordinary Lead may receive an initial message");
              details = await chiefProject.startCoordinator({ role, workspace, definition }, ctx);
            } else if (role === "lead")
              details = await chiefProject.startCoordinator(
                { role, workspace, definition, message },
                ctx,
              );
            else throw new Error("Coordinator role must be manager or lead");
          }
          return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
        },
      });
    }
    if (controllerScope.kind === "root" && !coreLead) {
      const completeAssignedBranches = (prefix: string) => {
        const lease = leadRuntime.managerLease;
        if (!lease) return [];
        try {
          const branches = listProjectAssignments(
            supervisionRuntime(),
            lease.descriptor.repoKey,
          ).map(({ branch }) => branch);
          return completeValues(branches, prefix);
        } catch {
          return [];
        }
      };
      if (process.env.HERDR_PANE_ID) {
        pi.registerCommand("manager-remove", {
          description: "Review pending removal requests or remove assigned worktree",
          getArgumentCompletions: completeAssignedBranches,
          handler: async (rawArgs, ctx) => {
            const args = rawArgs.trim().split(/\s+/u).filter(Boolean);
            if (!args.length) {
              await reviewPendingRemoval(ctx);
              return;
            }
            if (args.length !== 1) {
              ctx.ui.notify("Usage: /manager-remove [branch]", "error");
              return;
            }
            const result = await projectRuntime.removeWorktree(args[0]!, ctx);
            ctx.ui.notify(
              result.content[0]?.text ?? `Removal of ${args[0]} finished.`,
              result.details.ok || ("cancelled" in result.details && result.details.cancelled)
                ? "info"
                : "warning",
            );
          },
        });
        pi.registerCommand("manager-forget", {
          description: "Forget orphaned project assignment",
          getArgumentCompletions: completeAssignedBranches,
          handler: async (rawArgs, ctx) => {
            const args = rawArgs.trim().split(/\s+/u).filter(Boolean);
            if (args.length !== 1) {
              ctx.ui.notify("Usage: /manager-forget <branch>", "error");
              return;
            }
            const result = await projectRuntime.forgetLegacyProjectAssignment(args[0]!, ctx);
            ctx.ui.notify(
              result.content[0]?.text ?? `Forget of ${args[0]} finished.`,
              result.details.ok || ("cancelled" in result.details && result.details.cancelled)
                ? "info"
                : "warning",
            );
          },
        });
        pi.registerCommand("manager-removal-confirmation", {
          description: "Inspect or change worktree removal approval policy",
          getArgumentCompletions: (prefix) => completeValues(["required", "skip"], prefix),
          handler: async (rawArgs, ctx) => {
            const args = rawArgs.trim().split(/\s+/u).filter(Boolean);
            if (!args.length) {
              const policy = await projectRuntime.getRemovalPreauthorization(ctx);
              ctx.ui.notify(
                `Worktree removal approval: ${policy.enabled ? "Skipped" : "Required"} for ${policy.repoKey}.`,
                "info",
              );
              return;
            }
            if (args.length !== 1 || !["required", "skip"].includes(args[0]!)) {
              ctx.ui.notify("Usage: /manager-removal-confirmation [required|skip]", "error");
              return;
            }
            const enabled = args[0] === "skip";
            const stored = await projectRuntime.setRemovalPreauthorization(enabled, ctx);
            ctx.ui.notify(
              stored
                ? `Worktree removal approval: ${enabled ? "Skipped" : "Required"}.`
                : "Worktree removal approval setting unchanged.",
              stored ? "info" : "warning",
            );
          },
        });
      }
      peerTool = {
        name: "message_peer",
        label: "message peer",
        exposure: "direct",
        promptSnippet:
          "Discover eligible peers, including remote ordinary Leads and independent Lead-Manager pairs, and reply through existing correspondences",
        description:
          "Send task-relevant communication needed by another eligible coordinator, not routine broadcasts or gratuitous acknowledgments. Send to an eligible Lead or Manager using its stable target. Same-role peer rules are unchanged; an ordinary unassigned Lead verified as independent — a standalone non-Git workspace or primary checkout without project Manager supervision, excluding linked worktrees — may also initiate with an unrelated active Manager in a different workspace, and vice versa, locally or across saved Herdr machines, with the remote endpoint verifying the same eligibility for federation. Ordinary Leads and Managers may discover eligible peers on reachable saved Herdr machines; remote Leads must be ordinary and unassigned. An existing return correspondence may allow a reply-only target without independent discovery or current availability. Use only the exact target from list_peers; optional name/workspace labels are advisory display context.",
        executionMode: "sequential",
        parameters: peerMessageParameters,
        execute: (
          ...args: Parameters<NonNullable<typeof leadRuntimes.coordinationRuntime>["peerMessage"]>
        ) => leadRuntimes.coordinationRuntime!.peerMessage(...args),
        renderCall: (args: unknown, theme: any, context: any) =>
          renderCoordinationCall("peer", "message", args, theme, context),
        renderResult: (result: any, options: any, theme: any, context: any) =>
          renderCoordinationResult("peer", "message", result, options, theme, {
            ...context,
            activeRole: activeRole(),
          }),
      };
      const chiefProjectTool = {
        defaultActive: false,
        exposure: "direct" as const,
        executionMode: "sequential" as const,
      };
      const projectResult = <T>(details: T) => ({
        content: [{ type: "text" as const, text: JSON.stringify(details) }],
        details,
      });
      const projectLocation = Type.String({ minLength: 1 });
      const optionalProjectLocation = Type.Optional(projectLocation);
      pi.registerTool({
        ...chiefProjectTool,
        name: "list_environment",
        label: "list environment",
        description:
          "Discover native Herdr workspaces, verified Git checkouts, ordinary project folders and Manager status. Includes a bounded scan of the configured projects directory. Read-only.",
        parameters: emptyParameters,
        execute: async (_id, _params, signal, _update, ctx) =>
          projectResult(
            await discoverChiefEnvironment(
              ctx,
              "full",
              signal && ctx.signal && signal !== ctx.signal
                ? AbortSignal.any([signal, ctx.signal])
                : (signal ?? ctx.signal),
            ),
          ),
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "prepare_repository",
        label: "prepare repository",
        description:
          "Initialize a local Git repository with destination only, or clone with source and an optional destination. A local checkout source uses its configured origin fetch URL. Returns the verified checkout path without opening a workspace or starting Pi.",
        parameters: Type.Object(
          { source: optionalProjectLocation, destination: optionalProjectLocation },
          { additionalProperties: false },
        ),
        execute: async (_id, { source, destination }, _signal, _update, ctx) => {
          if (source !== undefined)
            return projectResult(
              await chiefProject.prepareRepository({ source, destination }, ctx),
            );
          if (destination === undefined)
            throw new Error("Repository preparation requires a source or destination");
          return projectResult(await chiefProject.prepareRepository({ destination }, ctx));
        },
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "open_workspace",
        label: "open workspace",
        description:
          "Open or reuse a Herdr workspace for an existing directory or exact Git checkout root without starting a Coordinator. An optional label applies only to a newly opened workspace.",
        parameters: Type.Object(
          { path: projectLocation, label: optionalProjectLocation },
          { additionalProperties: false },
        ),
        execute: async (_id, params, _signal, _update, ctx) =>
          projectResult(
            await openWorkspace(pi, ctx, params, () => assertChiefProjectAuthority(ctx)),
          ),
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "rename_workspace",
        label: "rename workspace",
        description: "Rename the exact native Herdr workspace without changing its identity.",
        parameters: Type.Object(
          { workspace: projectLocation, label: projectLocation },
          { additionalProperties: false },
        ),
        execute: async (_id, params, _signal, _update, ctx) =>
          projectResult(
            await renameWorkspace(pi, ctx, params, () => assertChiefProjectAuthority(ctx)),
          ),
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "resume_manager",
        label: "resume Manager",
        description:
          "Recover a stopped Manager's exact saved Pi session in an existing verified primary Git workspace.",
        parameters: Type.Object({ workspace: projectLocation }, { additionalProperties: false }),
        execute: async (_id, params, _signal, _update, ctx) =>
          projectResult(await chiefProject.resumeManager(params, ctx)),
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "stop_hierarchy",
        label: "stop hierarchy",
        description:
          "Stop an explicitly selected verified hierarchy child-first. Target scope stops a directly supervised Manager or ordinary Lead selected by its exact staff target and requires human confirmation; staff stops all Chief-supervised execution but keeps Chief running; all requests Pi's graceful Chief shutdown only after descendants are verified stopped. Partial or blocked results mean execution may remain. This never deletes projects, worktrees, branches, assignments, or session history and does not restart stopped execution.",
        parameters: Type.Object(
          {
            scope: Type.String({ enum: ["target", "staff", "all"] }),
            target: Type.Optional(Type.String({ pattern: COORDINATOR_TARGET_PATTERN })),
          },
          { additionalProperties: false },
        ),
        execute: async (_id, request, signal, _update, ctx) => {
          const result = (details: Record<string, unknown>) => ({
            content: [{ type: "text" as const, text: JSON.stringify(details) }],
            details,
          });
          const { scope, target } = request;
          if (
            !["target", "staff", "all"].includes(scope) ||
            (scope === "target" && typeof target !== "string") ||
            (scope !== "target" && Object.hasOwn(request, "target"))
          )
            return result({
              status: "blocked",
              scope,
              reason:
                "target scope requires exactly one verified staff target; staff and all scopes prohibit target",
              stopped: [],
              remaining: [],
            });
          if (scope === "all" && ctx.mode === "print")
            return result({
              status: "blocked",
              scope,
              reason: "Pi print mode treats ctx.shutdown() as a no-op; no execution was stopped",
              stopped: [],
              remaining: [],
            });
          return result({
            scope,
            ...(await hierarchyShutdown.execute(
              ctx,
              scope === "target" && typeof target === "string"
                ? { kind: "chief_target", target }
                : scope === "all"
                  ? { kind: "chief_all" }
                  : { kind: "chief_descendants" },
              signal ?? ctx.signal,
            )),
          });
        },
      });
      const managerGitCheckout = async (ctx: ExtensionContext, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const lease = leadRuntime.managerLease;
        if (
          activeRole() !== "manager" ||
          leadRuntime.roleSuspended ||
          !lease ||
          ctx.sessionManager.getSessionId() !== lease.descriptor.piSessionId
        )
          throw new Error("Verified active Manager authority is required for Git tools");
        const identity = await projectRuntime.repositorySettingsIdentity(ctx, signal);
        const manager = await roleTransitions.currentManager(ctx);
        signal?.throwIfAborted();
        if (
          activeRole() !== "manager" ||
          leadRuntime.roleSuspended ||
          leadRuntime.managerLease !== lease ||
          ctx.cwd !== identity.cwd ||
          ctx.sessionManager.getSessionId() !== identity.sessionId ||
          ctx.sessionManager.getSessionFile() !== identity.sessionFile ||
          !manager ||
          manager.nativeIdentity ||
          !sameManagerDescriptor(manager, lease.descriptor) ||
          manager.piSessionId !== identity.sessionId ||
          manager.workspaceId !== identity.workspaceId ||
          manager.paneId !== identity.paneId ||
          manager.tabId !== identity.tabId ||
          !manager.piSessionFile ||
          !identity.sessionFile ||
          !sameObservedSessionPath(manager.piSessionFile, identity.sessionFile) ||
          manager.canonicalRepoKey !== identity.canonicalRepoKey ||
          manager.repoKey !== identity.repoKey ||
          !identity.isPrimary
        )
          throw new Error("Git tools require the verified Manager primary checkout");
        return { ...identity, manager };
      };
      const gitRevision = Type.String({
        minLength: 1,
        description: "Branch, full commit SHA, or HEAD",
      });
      const gitLogLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
      const gitInspectActions = Type.Union([
        Type.Object({ action: Type.Literal("status") }, { additionalProperties: false }),
        Type.Object(
          { action: Type.Literal("compare"), base: gitRevision, head: gitRevision },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            action: Type.Literal("log"),
            head: Type.Optional(gitRevision),
            base: Type.Optional(gitRevision),
            limit: gitLogLimit,
          },
          { additionalProperties: false },
        ),
      ]);
      // Keep the advertised schema a top-level object for provider portability.
      // Execute against the exact per-action contract, including direct calls.
      const gitInspectParameters = Type.Object(
        {
          action: Type.Union([
            Type.Literal("status"),
            Type.Literal("compare"),
            Type.Literal("log"),
          ]),
          base: Type.Optional(gitRevision),
          head: Type.Optional(gitRevision),
          limit: gitLogLimit,
        },
        { additionalProperties: false },
      );
      const gitRemoteName = Type.String({
        minLength: 1,
        description: "Configured Git remote name (not a URL)",
      });
      const gitRemote = Type.Optional(gitRemoteName);
      const gitBranch = Type.String({ minLength: 1, description: "Local branch name" });
      const gitExpectedHead = Type.String({
        minLength: 1,
        description: "Exact full commit SHA to publish",
      });
      const gitManageActions = Type.Union([
        Type.Object(
          { action: Type.Literal("fetch"), remote: gitRemote },
          { additionalProperties: false },
        ),
        Type.Object(
          { action: Type.Literal("switch"), branch: gitBranch },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            action: Type.Literal("branch"),
            branch: gitBranch,
            start_point: Type.Optional(gitRevision),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          { action: Type.Literal("merge"), commit: gitRevision },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            action: Type.Literal("push"),
            remote: gitRemoteName,
            branch: gitBranch,
            expected_head: gitExpectedHead,
          },
          { additionalProperties: false },
        ),
      ]);
      const gitManageParameters = Type.Object(
        {
          action: Type.Union([
            Type.Literal("fetch"),
            Type.Literal("switch"),
            Type.Literal("branch"),
            Type.Literal("merge"),
            Type.Literal("push"),
          ]),
          remote: gitRemote,
          branch: Type.Optional(gitBranch),
          start_point: Type.Optional(gitRevision),
          commit: Type.Optional(gitRevision),
          expected_head: Type.Optional(gitExpectedHead),
        },
        { additionalProperties: false },
      );
      const assertGitManagementEnabled = (repoKey: string, action: string) => {
        if (action === "push") {
          if (!isManagerGitPushPreapproved(repoKey))
            throw new Error(
              "Manager Git push is disabled; the user can enable Push Git branches for this repository in Manager settings",
            );
          return;
        }
        const policy = effectiveManagerGitManagement(readConfig(), repoKey);
        if (!policy)
          throw new Error(
            "Manager Git management is disabled; the user can enable Manage Git branches and remotes in Manager settings",
          );
        if ((action === "branch" || action === "merge") && policy !== "full")
          throw new Error(
            "Branch creation and fast-forward merge require full local Git management permission",
          );
      };
      const gitResult = <T>(summary: string, details: T) => ({
        content: [{ type: "text" as const, text: summary + "\n" + JSON.stringify(details) }],
        details,
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "git_inspect",
        label: "inspect Git",
        description:
          "Read bounded Git evidence in the verified Manager primary checkout. Use status with no other fields; compare requires base and head; log accepts optional base, head (default HEAD), and limit (default 20, maximum 100). Remote-tracking refs are local observations, not proof of current remote state.",
        parameters: gitInspectParameters,
        execute: async (_id, params, signal, _update, ctx) => {
          if (!Value.Check(gitInspectActions, params))
            throw new Error("Invalid git_inspect action parameters");
          const operationSignal =
            signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : (signal ?? ctx.signal);
          const { checkoutPath } = await managerGitCheckout(ctx, operationSignal);
          const details = await inspectManagerGit(checkoutPath, params, operationSignal);
          const summary =
            details.action === "status"
              ? "Observed local Git status."
              : details.action === "compare"
                ? "Compared resolved Git revisions."
                : "Read Git commit history.";
          return gitResult(summary, details);
        },
      });
      pi.registerTool({
        ...chiefProjectTool,
        name: "git_manage",
        label: "manage Git",
        description:
          "Manage Git in the verified Manager primary checkout. fetch: refresh configured remote-tracking refs (optional remote, defaults to configured branch remote or sole remote). branch: create a new local branch (branch, optional start_point default HEAD), without switching. switch: select an existing local branch (branch). merge: fast-forward only from the current branch’s remote-tracking upstream or same-named counterpart (commit); never use for assigned Lead integration. switch and merge require a clean checkout and coordination with competing writers. push: publish the exact committed tip of the current branch (remote, branch, expected_head) to the same remote branch, without force; requires separate repository push permission. branch and merge require full local Git management permission. Use integrate_branch for accepting and finalizing assigned work.",
        parameters: gitManageParameters,
        execute: async (_id, params, signal, _update, ctx) => {
          if (!Value.Check(gitManageActions, params))
            throw new Error("Invalid git_manage action parameters");
          const operationSignal =
            signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : (signal ?? ctx.signal);
          const initial = await managerGitCheckout(ctx, operationSignal);
          assertGitManagementEnabled(initial.repoKey, params.action);
          if (params.action === "fetch") {
            const details = await fetchManagerGit(initial.checkoutPath, params, operationSignal);
            return gitResult(
              details.refreshed
                ? "Refreshed remote-tracking refs."
                : "Remote-tracking refs were not verified refreshed.",
              details,
            );
          }
          const lock = acquireRepositoryMutationLock(
            { projectAssignmentPath, supervisionRuntime, acquireProcessLock },
            initial.repoKey,
          );
          try {
            const revalidate = async () => {
              const current = await managerGitCheckout(ctx, operationSignal);
              if (
                !sameManagerDescriptor(current.manager, initial.manager) ||
                current.checkoutPath !== initial.checkoutPath ||
                current.cwd !== initial.cwd
              )
                throw new Error(
                  "Manager authority or primary checkout changed before Git mutation",
                );
              assertGitManagementEnabled(current.repoKey, params.action);
              return current;
            };
            const current = await revalidate();
            if (params.action === "branch") {
              const details = await branchManagerGit(current.checkoutPath, params, operationSignal);
              return gitResult(
                details.created ? "Created the local branch." : "Branch creation was not verified.",
                details,
              );
            }
            if (params.action === "merge") {
              const details = await mergeManagerGit(current.checkoutPath, params, operationSignal);
              return gitResult(
                details.merged ? "Fast-forward merge verified." : "Fast-forward was not verified.",
                details,
              );
            }
            if (params.action === "push") {
              const details = await pushManagerGit(
                current.checkoutPath,
                params,
                operationSignal,
                async () => {
                  await revalidate();
                },
              );
              return gitResult(
                details.pushed
                  ? "Publication verified by Git."
                  : "Publication was not verified successful.",
                details,
              );
            }
            const details = await switchManagerGit(current.checkoutPath, params, operationSignal);
            return gitResult(
              details.switched
                ? "Switched the primary checkout to the requested branch."
                : "Git branch switch was not verified successful.",
              details,
            );
          } finally {
            lock.release();
          }
        },
      });
      {
        pi.registerTool({
          ...staffTool,
          name: "inspect_staff",
          label: "inspect staff",
          description:
            "Read bounded live terminal/process evidence for a direct report. Managers use branch for assigned Leads; otherwise use a stable target.",
          parameters: staffTargetParameters,
          promptSnippet: undefined,
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => staffTool.execute(id, { action: "inspect", ...p }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "inspect", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "inspect", r, o, t, c),
        });
        pi.registerTool({
          ...staffTool,
          name: "read_staff_transcript",
          label: "read staff transcript",
          description:
            "Read bounded persisted Pi conversation/tool evidence for a direct report. Managers use branch for assigned Leads; otherwise use a stable target.",
          parameters: staffTargetParameters,
          promptSnippet: undefined,
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => staffTool.execute(id, { action: "transcript", ...p }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "transcript", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "transcript", r, o, t, c),
        });
        pi.registerTool({
          ...staffTool,
          name: "resume_work",
          label: "resume work",
          description:
            "Recover a paused existing project assignment using its original branch handle and a required fresh instruction. Restore the exact saved Lead session and checkout. If the Lead is already running when recovery executes, queue the instruction without relaunching it. The result distinguishes queue acceptance from recovery and delivery. Use message_staff for ordinary communication with known running Leads.",
          parameters: staffResumeParameters,
          promptSnippet: undefined,
          promptGuidelines: [FILE_HANDOFF_GUIDANCE],
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) =>
            staffTool.execute(
              id,
              {
                action: "resume",
                branch: p.branch,
                definition: p.definition,
                message: p.message,
                files: p.files,
                retain: p.retain,
              },
              signal,
              update,
              ctx,
            ),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "resume", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "resume", r, o, t, c),
        });
        pi.registerTool({
          ...staffTool,
          name: "remove_worktree",
          label: "remove worktree",
          description:
            "Remove an explicitly requested assigned project's linked worktree. After authorization, automatically stop any running assigned Lead and its owned Agents before removal; no separate stop call is needed. The Git branch and Pi conversation are preserved. Pending human approval performs no cleanup. When project preauthorization is enabled, execute the guarded removal. Otherwise create an actionable human approval request and return promptly. Do not repeat or poll a pending request.",
          parameters: staffBranchParameters,
          promptSnippet: undefined,
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => staffTool.execute(id, { action: "remove", branch: p.branch }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "remove", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "remove", r, o, t, c),
        });
        pi.registerTool({
          ...staffTool,
          name: "integrate_branch",
          label: "integrate branch",
          description:
            "Integrate the branch currently checked out in the verified assigned worktree into the explicitly named branch checked out in the verified primary checkout using fast-forward Git, or a divergent merge when explicitly authorized. New integration requires clean source and target worktrees. Supply the exact full source SHA accepted after validation and the expected full target SHA (see git_inspect status). A new merge requires the exact target tip; guarded cleanup can proceed after it advances only when the intended branch still contains the accepted source commit. New integration requires a matching completed Lead handoff for that revision and no unresolved assigned execution; a visible SHA, idle status, or interim supervisor message is insufficient. If the handoff is missing or stale, wait for the normal completion handoff or request a fresh completion report; do not poll staff or integration tools. A completed handoff is not proof that tests passed or that the work is acceptable. A divergent merge may create a merge commit; actual conflicts are distinguished from divergent ancestry. Merge preflight failure/conflict occurs before stopping the Lead. If a later step fails after execution stops, it is not automatically restarted. Git integration does not prove tests or semantic acceptance. Verified integration triggers separately guarded cleanup; integration and cleanup can complete separately, so do not treat integration alone as full finalization. An already-integrated accepted SHA follows the existing guarded cleanup-recovery path.",
          parameters: Type.Object(
            {
              branch: Type.String({
                description:
                  "Original assignment branch returned by list_staff, regardless of the currently checked-out Git branch.",
              }),
              expected_head: Type.String({
                description: "Exact full SHA of the accepted source commit",
              }),
              target_branch: Type.String({
                description:
                  "Intended Git branch name, without refs/heads/, in the primary checkout",
              }),
              expected_target_head: Type.String({
                description: "Exact full SHA expected at the target tip before a new merge",
              }),
            },
            { additionalProperties: false },
          ),
          promptSnippet: undefined,
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) =>
            staffTool.execute(
              id,
              {
                action: "merge",
                branch: p.branch,
                expected_head: p.expected_head,
                target_branch: p.target_branch,
                expected_target_head: p.expected_target_head,
              },
              signal,
              update,
              ctx,
            ),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "merge", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "merge", r, o, t, c),
        });
        pi.registerTool({
          ...staffTool,
          name: "stop_lead",
          label: "stop lead",
          description:
            "Stop the Lead for the specified project assignment and its owned execution tree while preserving project work, Pi session, branch, and worktree.",
          parameters: staffBranchParameters,
          promptSnippet: undefined,
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => staffTool.execute(id, { action: "stop", branch: p.branch }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("staff", "stop", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("staff", "stop", r, o, t, c),
        });
      }
    }
    if (processRole === "lead") {
      const shutdownOptions = {
        clearStartupDefinitionRoster: () => {
          startupDefinitionRoster = undefined;
        },
        isLead: () => activeRole() === "lead" && !leadRuntime.roleSuspended,
      };
      const sessionTreeOptions = {
        isLead: () => activeRole() === "lead" && !leadRuntime.roleSuspended,
        appendRoleError: (ctx: ExtensionContext, error: unknown) =>
          appendDurableError(pi, ctx, "pi_herdsman_role_error", error),
      };
      const sessionStartOptions = {
        afterManagedSessionIdentityInitialized: lockHooks?.afterManagedSessionIdentityInitialized,
        rejectNativeAgentRestore: (ctx: ExtensionContext) => {
          const sessionId = ctx.sessionManager.getSessionId();
          try {
            if (!sessionAgentIdentity(ctx.sessionManager.getEntries(), sessionId)) return false;
            throw new Error(
              "This session belongs to a managed Agent but was restored without its authorized launch context. Execution is disabled. Recover the assignment through its original Lead using Herdsman's existing recovery controls.",
            );
          } catch (error) {
            appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
            ctx.ui.notify(
              "Managed Agent session requires recovery by its original Lead; execution is disabled.",
              "error",
            );
            return true;
          }
        },
        autoActivateManager: (ctx: ExtensionContext) =>
          !coreLead && readEffectiveConfig(ctx).autoActivateManager,
        clearDefinitionRoster: () => {
          startupDefinitionRoster = undefined;
        },
        setDefinitionRoster: (roster: typeof startupDefinitionRoster) => {
          startupDefinitionRoster = roster;
        },
        isLead: () => activeRole() === "lead" && !leadRuntime.roleSuspended,
        isManagedAgent: () => false,
        sessionLeadRoleState,
        normalizeLeadTools,
        activeTools: () => pi.getActiveTools(),
        setLeadTools: (tools: string[]) => leadToolState.setLeadTools(tools),
        ownedTools,
        failClosedRole,
        appendRoleError: (ctx: ExtensionContext, error: unknown) =>
          appendDurableError(pi, ctx, "pi_herdsman_role_error", error),
        activateChief,
        publishLeadRole,
        enterSuspended,
        enterLead,
        scheduleCoordinatorPresence,
        queueLeadPresentation,
        setOwnTools: (tools: string[] | undefined) => {
          ownTools = tools;
        },
        initialStatusBreadcrumb: () => initialStatusBreadcrumb,
        ownToolsSnapshot,
        visibleAgentCapabilities: async (
          ctx: ExtensionContext,
          definitions?: AgentDefinition[],
          rootPolicy?: RootDelegationPolicy,
        ) =>
          visibleAgentCapabilities(
            definitions ?? (await contextAgentDefinitions(ctx)).definitions,
            controllerScope,
            rootPolicy ?? (controllerScope.kind === "root" ? new Set() : "all"),
          ),
        appendDefinitionError: (ctx: ExtensionContext, error: unknown) =>
          appendDurableError(pi, ctx, "pi_herdsman_definition_error", error),
      };
      leadRuntimes = registerLeadRuntime(pi, {
        leadRuntime,
        leadToolState,
        ordinaryTerminal: ordinaryTerminal && {
          ...ordinaryTerminal,
          async verifyCoreChiefActivation(ctx) {
            if (!coreBinding || !("terminal" in coreBinding) || !assertCoreActivation)
              throw new Error("Core Chief requires exact ordinary native session admission");
            assertCoreActivation();
            await verifyOrdinaryCoreSession(coreBinding as OrdinaryCoreBinding, ctx, false);
            assertCoreActivation();
          },
          async managerScope(ctx, persisted = false) {
            if (!coreBinding || !assertCoreActivation || coreAssignedLead)
              throw new Error("Core Manager requires exact native session admission");
            assertCoreActivation();
            if ("terminal" in coreBinding)
              await verifyOrdinaryCoreSession(coreBinding as OrdinaryCoreBinding, ctx, persisted);
            else await verifyCoreLive(coreBinding, ctx.signal);
            assertCoreActivation();
            return gitManagerRepositoryScope(pi, ctx.cwd, ctx.signal);
          },
          async verifyAssignedStartup(ctx, attempt) {
            const expected = attempt.core;
            if (
              coreCoordinatorRole !== attempt.role ||
              !coreBinding ||
              !expected ||
              !attempt.canonicalRepoKey
            )
              throw new Error("Core assigned Lead startup lacks exact native intent");
            const proof = await verifyCoreCoordinator(ctx, attempt.launchId, expected.owner);
            const repo = await gitRepositoryScope(pi, ctx.cwd, ctx.signal);
            if (attempt.role === "manager") {
              const runtime = supervisionRuntime();
              const chief = readChiefDescriptor(runtime.descriptor);
              if (
                !chiefLeaseIsHeld(runtime) ||
                chief.leaseId !== expected.leaseId ||
                !chief.nativeIdentity ||
                !isDeepStrictEqual(chief.nativeIdentity.binding, expected.owner) ||
                !chief.build ||
                !sameRuntimeBuild(chief.build, HERDSMAN_BUILD) ||
                !isDeepStrictEqual(coreStartupProof(coreBinding), proof) ||
                (expected.execution && !isDeepStrictEqual(expected.execution, proof)) ||
                proof.session.id !== attempt.sessionId ||
                proof.session.path !== attempt.sessionFile ||
                proof.process.cwd !== attempt.checkoutPath ||
                repo.checkoutPath !== attempt.checkoutPath ||
                !repo.isPrimary ||
                repo.canonicalRepoKey !== attempt.canonicalRepoKey
              )
                throw new Error("Core Manager startup cannot verify Chief, checkout or session");
              return proof;
            }
            const branch = await pi.exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
              cwd: ctx.cwd,
              signal: ctx.signal,
              timeout: 10_000,
            });
            const manager = readManagerDescriptor(supervisionRuntime(), attempt.canonicalRepoKey);
            if (
              !manager ||
              manager.leaseId !== expected.leaseId ||
              manager.repoKey !== attempt.assignmentRepoKey ||
              manager.nativeIdentity?.backend !== "core" ||
              !isDeepStrictEqual(manager.nativeIdentity.binding, expected.owner) ||
              !isDeepStrictEqual(coreStartupProof(coreBinding), proof) ||
              (expected.execution && !isDeepStrictEqual(expected.execution, proof)) ||
              proof.session.id !== attempt.sessionId ||
              proof.session.path !== attempt.sessionFile ||
              proof.process.cwd !== attempt.checkoutPath ||
              repo.checkoutPath !== attempt.checkoutPath ||
              repo.isPrimary ||
              repo.canonicalRepoKey !== attempt.canonicalRepoKey ||
              branch.code !== 0 ||
              branch.killed ||
              branch.truncated ||
              branch.stderr?.trim() ||
              String(branch.stdout ?? "").trim() !== attempt.branch
            )
              throw new Error(
                "Core assigned Lead startup cannot verify Manager, checkout or session",
              );
            return proof;
          },
          async verifyCoreChief(ctx, descriptor, persisted = true) {
            if (!coreBinding || !descriptor.nativeIdentity) return false;
            if (descriptor.piSessionId === coreBinding.session.id) {
              if (
                !("terminal" in coreBinding) ||
                !isDeepStrictEqual(coreStartupProof(coreBinding), descriptor.nativeIdentity.binding)
              )
                return false;
              assertCoreActivation!();
              await verifyOrdinaryCoreSession(coreBinding as OrdinaryCoreBinding, ctx, persisted);
              assertCoreActivation!();
            } else
              await verifyCoreForeground(
                coreBinding,
                descriptor.nativeIdentity.binding,
                ctx.signal,
              );
            return true;
          },
          managerIdentity() {
            if (!coreBinding)
              throw new Error("Core Manager requires exact native session admission");
            return {
              backend: "core",
              binding: coreStartupProof(coreBinding),
            };
          },
        },
        ownedToolNames,
        leadCoordinationToolNames: coreLead
          ? [
              "delegate_agent",
              "list_agents",
              "read_agent_transcript",
              ...(coreRestore ? ["steer_agent"] : []),
            ]
          : LEAD_COORDINATION_TOOLS,
        supervisorToolNames: SUPERVISOR_TOOLS,
        onLeadRuntimeReady: (runtime: LeadRuntimeState, tools: typeof leadToolState) => {
          leadRuntime = runtime;
          leadToolState = tools;
        },
        controllerServices: {
          ...controllerServices,
          rootAgentAdmissionBlocked: hierarchyShutdown.blocksRootAgents,
          execution: coreLead
            ? {
                kind: "core",
                terminal: {
                  restoredOrdinary: !!coreRestore,
                  owner: () => coreOwner,
                  assertLaunchSupported: assertCoreLaunchSupported,
                },
              }
            : { kind: "tui", terminal: legacyAgentExecution(pi) },
          ...(coreLead && { workspaceId: () => coreOwner?.workspaceId ?? "" }),
        },
        identityHost: {
          build: HERDSMAN_BUILD,
          listAgents: (ctx: ExtensionContext) => listAllHerdrAgents(pi, ctx, ctx.signal),
          isPiAgent,
          expectedSession,
          matchesExpectedSession,
          getAgent: (ctx: ExtensionContext, paneId: string) =>
            runHerdr(pi, ctx, ["agent", "get", paneId], { signal: ctx.signal }),
          hasLeadCoordination: (sessionId: string) =>
            !!readLeadCoordinationState(supervisionRuntime(), sessionId),
        },
        roleTransitionHost,
        coordinationHost: {
          executionDeliveryBlocked: hierarchyShutdown.blocksRootAgents,
          supervisionRuntime,
          writeLeadCoordinationState,
          appendDurableError,
          peerRuntime,
          listPeerLeadRecords,
          hasCurrentCoordinatorPresence,
          removePeerLeadRecord,
          acquireProcessLock,
          peerLeadLockPath,
          worktreeGroupScope,
          workspacePresentationProvenance,
          basename,
          readPeerLeadRecord,
          samePeerLeadRecord,
          writePeerLeadRecord,
          invalidateLeadCoordinationState,
          runHerdr,
          resolveMessageFiles: controllerResolveMessageFiles,
          messageLimits,
          chiefMessageBytes,
          coordinationMessageMaxBytes: COORDINATION_MESSAGE_MAX_BYTES,
          buildSessionProjection,
          contentText,
          supervisorStateType: SUPERVISOR_STATE_TYPE,
          sameManagerDescriptor,
          requireCompatibleBuild,
          sameRuntimeBuild,
          samePeerLeadGeneration,
          writeCoordinationMessage,
          removeChiefMessage,
          quarantineChiefMessage,
          readLeadCoordinationState,
          matchesExpectedSession,
          isPiAgent,
          writeChiefMessage,
          listProjectAssignments,
          listProjectMessageHeaders,
          readProjectMessage,
          removeProjectMessage: lockHooks?.removeProjectMessage ?? removeProjectMessage,
          readProjectAssignment,
          importResultBindings,
        },
        build: HERDSMAN_BUILD,
        projectHost: {
          ...projectHost,
          ...(coreLead &&
            !coreAssignedLead && {
              async observeCoreAssignedLead(assignment: ProjectAssignment, signal?: AbortSignal) {
                const owner = coreBinding;
                if (!owner || !assignment.checkoutPath || !assignment.piSessionFile) return false;
                const state = readLeadCoordinationState(supervisionRuntime(), assignment.id);
                const proof = state?.startupAttestation?.coreExecution;
                if (
                  !proof ||
                  !state?.build ||
                  state.role !== "lead" ||
                  !sameRuntimeBuild(state.build, HERDSMAN_BUILD)
                )
                  return false;
                return (
                  (await observeCoreAgent(
                    owner,
                    {
                      address: proof.process.address,
                      cwd: assignment.checkoutPath,
                      session: { id: assignment.id, path: assignment.piSessionFile },
                      coordinator: true,
                    },
                    proof,
                    signal,
                  )) === "live"
                );
              },
              settleCoreAssignedLead(ctx, runtime, claimed, input) {
                if (!coreBinding || !assertCoreActivation)
                  throw new Error("Core Manager has no verified native execution");
                const assertActivation = assertCoreActivation;
                return settleCoreCoordinatorReady(coreBinding, ctx, runtime, claimed, {
                  ...input,
                  withAuthority: (operation) =>
                    input.withAuthority(() => {
                      assertActivation();
                      return operation();
                    }),
                });
              },
              launchCoreAssignedLead: (
                ...args: Parameters<typeof launchCoreCoordinator> extends [any, ...infer Rest]
                  ? Rest
                  : never
              ) => {
                const [ctx, runtime, intent, input] = args;
                if (!coreBinding || !assertCoreActivation)
                  throw new Error("Core Manager has no verified native execution");
                const assertActivation = assertCoreActivation;
                return launchCoreCoordinator(coreBinding, ctx, runtime, intent, {
                  ...input,
                  withAuthority: (operation) =>
                    input.withAuthority(() => {
                      assertActivation();
                      return operation();
                    }),
                });
              },
            }),
        },
        commandHost: leadCommandHost,
        supervisionHost,
        herdRunEntryName: HERD_RUN_ENTRY,
        herdRunServices: {
          appendDurableError,
        },
        statusSnapshotHost: {
          environmentIdentity: (ctx: ExtensionContext) =>
            managedAgentEnvironmentIdentity(ctx, HERDSMAN_BUILD),
          identityFromEnvironment: () => ({
            definition: process.env.PI_HERDSMAN_AGENT_DEFINITION,
            label: process.env.PI_HERDSMAN_LABEL,
          }),
          sameIdentity: sameManagedAgentIdentity,
          ownToolsSnapshot,
        },
        inboxHost: {
          verifyCoreManager,
          executionDeliveryBlocked: hierarchyShutdown.blocksRootAgents,
          supervisionRuntime,
          peerRuntime,
          appendDurableError,
          listManagerDescriptors,
          remoteChiefAgent,
          liveLead,
          readLeadCoordinationState,
          runHerdr,
          sameRuntimeBuild,
          worktreeGroupScope: (
            _pi: any,
            ctx: ExtensionContext,
            workspaceId: string,
            signal?: AbortSignal,
          ) => worktreeGroupScope(pi, ctx, workspaceId, signal),
          readProjectAssignment,
          importResultBindings,
          HERDSMAN_BUILD,
          formatRuntimeBuild,
          listChiefMessagePaths,
          chiefMessageQuarantined,
          drainCoordinationInbox,
          basename,
        },
        agentEventOptions: leadAgentEventOptions,
        sessionStartOptions,
        sessionTreeOptions,
        shutdownOptions,
        hasPane: () => !coreLead && !!process.env.HERDR_PANE_ID,
        sessionName: () => pi.getSessionName(),
        queueLeadPresentation,
      });
      pi.on("session_shutdown", hierarchyShutdown.releasePendingAdmission);
      roleTransitions = leadRuntimes.roleTransitions;
      leadCommandRuntime = leadRuntimes.commandRuntime;
      leadStatusRuntime = leadRuntimes.statusRuntime;
      projectRuntime = leadRuntimes.projectRuntime!;
      leadHerdRunRuntime = leadRuntimes.herdRunRuntime!;
      leadRuntimes.controller!.registerTools(
        controllerScope.kind === "root" ? leadHerdRunRuntime.begin : undefined,
      );
      if (controllerScope.kind === "root" && !coreAssignedLead) {
        for (const destination of coreLead
          ? (["chief"] as const)
          : (["manager", "chief"] as const)) {
          const name = `message_${destination}`;
          pi.registerTool({
            name,
            label: `message ${destination}`,
            exposure: "direct",
            defaultActive: false,
            description: `Send nonblocking material coordination to your ${destination}. Avoid routine progress updates and duplicate result announcements.`,
            executionMode: "sequential",
            parameters: supervisorMessageParameters,
            promptGuidelines: [FILE_HANDOFF_GUIDANCE],
            execute: async (
              id: string,
              p: any,
              signal: AbortSignal | undefined,
              update: unknown,
              ctx: ExtensionContext,
            ): Promise<any> => {
              try {
                return await leadRuntimes.coordinationRuntime!.supervisorMessage(
                  destination,
                  id,
                  p,
                  signal,
                  update,
                  ctx,
                );
              } catch (error) {
                if (!(error instanceof OperationError)) throw error;
                return {
                  content: [{ type: "text", text: error.message }],
                  isError: true,
                  details: {
                    error: {
                      branchStatus: "operation_error_returned",
                      category: error.detail.category,
                    },
                  },
                };
              }
            },
            renderCall: (a: unknown, t: any, c: any) =>
              renderCoordinationCall(destination, "message", a, t, c),
            renderResult: (r: any, o: any, t: any, c: any) =>
              renderCoordinationResult(destination, "message", r, o, t, c),
          });
        }
      }
      if (controllerScope.kind === "root" && !coreLead) {
        pi.registerTool({
          ...peerTool,
          name: "list_peers",
          label: "list peers",
          description:
            "List independently discovered eligible peers, including eligible Leads and Managers on reachable saved Herdr machines. Same-role rules are unchanged; a verified independent ordinary unassigned Lead (standalone non-Git workspace or primary checkout without project Manager supervision, excluding linked worktrees) may also be listed with an unrelated active Manager in a different workspace, and vice versa, locally or across saved machines when the remote endpoint verifies the same eligibility. Remote Lead discovery requires verified ordinary, unassigned status; incomplete discovery is not proof that no peers exist. A reply-only originating Lead or Manager may also appear when an existing return correspondence allows a reply without independent discovery or current availability. Use only the exact target as a selector; labels do not verify identity, availability, or permission to initiate unrelated messages. Do not use for progress polling.",
          parameters: emptyParameters,
          promptSnippet: undefined,
          execute: (
            id: string,
            _p: unknown,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => peerTool.execute(id, { action: "list" }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("peer", "list", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("peer", "list", r, o, t, {
              ...c,
              activeRole: activeRole(),
            }),
        });
        pi.registerTool({
          ...peerTool,
          name: "message_peer",
          parameters: peerMessageParameters,
          promptSnippet: undefined,
          promptGuidelines: [FILE_HANDOFF_GUIDANCE],
          execute: (
            id: string,
            p: any,
            signal: AbortSignal | undefined,
            update: unknown,
            ctx: ExtensionContext,
          ) => peerTool.execute(id, { action: "message", ...p }, signal, update, ctx),
          renderCall: (a: unknown, t: any, c: any) =>
            renderCoordinationCall("peer", "message", a, t, c),
          renderResult: (r: any, o: any, t: any, c: any) =>
            renderCoordinationResult("peer", "message", r, o, t, {
              ...c,
              activeRole: activeRole(),
            }),
        });
      }
    }
  }
  if (processRole !== "managed-agent") {
    registerUpgradeNotice(pi, HERDSMAN_BUILD);
    registerSkillLoader(
      pi,
      () => activeRole() === "chief",
      coreLead
        ? (sessionId) => {
            if (coreBinding?.session.id !== sessionId || !assertCoreActivation) return false;
            try {
              assertCoreActivation();
              return true;
            } catch {
              return false;
            }
          }
        : undefined,
    );
    return;
  }
  pi.registerTool({
    name: "read_evidence",
    label: "Read accepted evidence",
    exposure: "direct",
    description: "Read a bounded page from evidence accepted by this managed Agent.",
    parameters: Type.Object(
      {
        ref: Type.String({ minLength: 1 }),
        offset: Type.Optional(Type.Integer({ minimum: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        byteOffset: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
    execute: async (
      _id: string,
      params: any,
      _signal: AbortSignal | undefined,
      _update: unknown,
      ctx: ExtensionContext,
    ) => {
      try {
        const accepted = managedAgentRequiredEvidence(ctx, managedPaneId, !!terminalAdmission);
        if (!accepted) throw new Error();
        const state = managedAgentIdentity(ctx, managedPaneId, !!terminalAdmission);
        const scoped = authorizedScopedResult(
          params.ref,
          state.rootSessionId ?? "",
          accepted.effectiveEvidence,
          ctx.sessionManager.getBranch(),
          ctx.sessionManager.getSessionId(),
        );
        const page = readEvidencePage(accepted.effectiveEvidence, params.ref, params, scoped);
        return {
          content: [{ type: "text", text: evidencePageContent(page) }],
          details: page,
        };
      } catch {
        throw new Error("Evidence reference unavailable or invalid");
      }
    },
  });
  const isVerifiedSession = registerManagedAgentRuntime(pi, {
    build: HERDSMAN_BUILD,
    shellTimeoutSeconds: BUILTIN_SHELL_TIMEOUT_SECONDS,
    statusRuntime: leadStatusRuntime!,
    controllerOptions: { ...controllerServices, onWorkChanged: () => {} },
    terminalAdmission,
    paneId: managedPaneId,
    activityWriteMinMs: ACTIVITY_WRITE_MIN_MS,
    resultWriteMaxAttempts: RESULT_WRITE_MAX_ATTEMPTS,
    tryClaimAssignmentLock,
    claimAssignmentLock,
    messageLimits,
    resolveMessageFiles: controllerResolveMessageFiles,
    getAgentDefinitions: async (ctx) => (await contextAgentDefinitions(ctx)).definitions,
    appendError: (ctx, kind, error) => appendDurableError(pi, ctx, kind, error),
  });
  registerSkillLoader(pi, undefined, isVerifiedSession);
}
