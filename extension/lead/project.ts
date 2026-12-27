import { provisionGitWorktree, readGitWorktreeInventory } from "../git-worktree.ts";
import { isDeepStrictEqual } from "node:util";
import type { StopOwnedAgentsResult } from "../agent-controller.ts";
export type CoordinatorStopTarget = {
  role: "lead" | "manager";
  sessionId: string;
  workspaceId: string;
  paneId: string;
  tabId: string;
  instanceId: string;
};

import {
  CURRENT_SESSION_VERSION,
  getAgentDir,
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  ManagerDescriptor,
  ManagerLease,
  ProjectAssignment,
  ChiefMessageRecord,
  SessionRole,
  SupervisionSnapshot,
  UnverifiedLead,
  SenderEnvironment,
} from "../supervision.ts";
import {
  projectTaskSummary,
  listPeerLeadRecords,
  readPeerLeadRecord,
  samePeerLeadAuthority,
  peerRuntime,
  coordinatorPresenceState,
  coordinationMessageDelivered,
  migrateProjectAssignmentEvidenceAfter,
  readManagerDescriptor,
  writeProjectAssignmentAfter,
  withProjectAssignmentAuthority,
  staffToolName,
  validSenderEnvironment,
  normalizeHerdrLifecycleState,
  readCoordinatorDefinitionBinding,
  settleCoordinatorStartupRecord,
  readCoordinatorStartAttempt,
  matchesStartupAttestation,
  listCoordinatorStartupRecords,
  listProjectAssignments,
  readCoordinatorStartupRecord,
  type CoordinatorStartupRecord,
  type CoordinatorStartAttempt,
  verifyAssignedLeadDefinition,
  writeCoordinatorStartAttempt,
  requireHerdrManagerPlacement,
} from "../supervision.ts";
import { coordinatorSessionDirectory, reserveCoordinatorSession } from "../coordinator-session.ts";
import {
  describeStartupInventoryProblems,
  isCoordinatorStartupDispatchObsolete,
  reconcileCoordinatorStartup,
  coordinatorLaunchArgs,
} from "../coordinator-startup.ts";
import { OperationError } from "../errors.ts";
import { canonicalCwd, sameDirectory, sameAssignmentCheckoutPath } from "../directory-identity.ts";
import { gitManagerRepositoryScope, gitRepositoryScope } from "../git.ts";
import {
  localRepositoryScope,
  herdrAgentAlias,
  verifiedHerdrAgent,
  matchesExpectedSession,
  matchesCoordinatorObservation,
  sameObservedSessionPath,
  readAssignmentSessionCheckout,
  resolveAssignmentCheckout,
  requireHerdrPiIntegration,
  prepareHerdrCoordinatorPane,
  startHerdrCoordinatorInPane,
  HerdrStartFailure,
} from "../herdr.ts";
import { isFreshTerminalScope, readResult, unacknowledgedRequestExists } from "../mailbox.ts";
import {
  acquireCoordinatorAdmission,
  claimSessionActivationLock,
  coordinatorAdmissionClaimIsCurrent,
  type ProcessLockClaim,
} from "../lock.ts";
import {
  isWorktreeRemovalPreapproved,
  effectiveMergePolicy,
  setWorktreeRemovalPreapproved,
  setManagerMergeOverride,
  type ManagerMergeSetting,
} from "../config.ts";
import { persistRequiredTextFiles } from "../core.ts";
import {
  herdsmanDataRoot,
  persistRequiredEvidenceSnapshot,
  readRequiredEvidenceSnapshot,
  type RequiredEvidence,
} from "../storage.ts";
import { acceptedCloseProof, STOP_CLOSURE_ENTRY } from "../agent-controller.ts";
import type { ExpectedSession, HerdrRecord } from "../herdr.ts";
import {
  MESSAGING_PROTOCOL,
  requireMessagingProtocol,
  requireCurrentLaunchArtifact,
  type RuntimeBuild,
} from "../compatibility.ts";
import { rememberCoordinatorTarget, resolveCoordinatorTarget } from "../coordinator-target.ts";
import {
  agentLaunchArgs,
  configuredModel,
  resolveDefinition,
  isAssignedLeadDefinitionName,
  expandAgentBodyFiles,
  MANAGED_LEAD_DEFINITION_NAME,
  notifyDefinitionWarning,
  resolveChildModel,
  writePrivatePromptSnapshots,
} from "../agent-definitions.ts";
import { inheritedStartupModelExpectation, modelToken } from "../agent-model-overrides.ts";
import type { MessageFileInput } from "../core.ts";
import type { ManagedAgentState } from "../mailbox.ts";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type ManagerEvidence = (
  ctx: ExtensionContext,
  refs: readonly string[],
) => Promise<
  | {
      roots: ReadonlySet<string>;
      retained: RequiredEvidence[];
      revalidate(operation: () => Promise<void> | void): Promise<void>;
      verify(): void;
      verifyProvenance(): void;
    }
  | undefined
>;

export function hasManagerEvidenceSelectors(refs: readonly string[]): boolean {
  return refs.some((ref) => ref.startsWith("result:") || ref.startsWith("evidence:"));
}

function requiredFiles(
  id: string,
  files: MessageFileInput[],
  retained: readonly RequiredEvidence[],
  cwd: string,
  operation: string,
): RequiredEvidence[] {
  return files.flatMap<RequiredEvidence>((file) => {
    if (typeof file === "string") return persistRequiredTextFiles(id, [file], cwd, operation);
    if ("kind" in file && file.kind === "retainedEvidence") {
      const source = retained.find((entry) => !("result" in entry) && entry.ref === file.ref);
      if (!source || "result" in source) throw new Error("Retained evidence source is unavailable");
      return [
        persistRequiredEvidenceSnapshot(
          id,
          source.name,
          readRequiredEvidenceSnapshot(source.sourceAssignmentId, source),
        ),
      ];
    }
    return [
      {
        id: randomUUID(),
        name: file.ref,
        result: file as import("../storage.ts").ResultBinding,
      },
    ];
  });
}

export type LeadProjectHost = {
  managerEvidence?: ManagerEvidence;
  activeRole(): SessionRole;
  HERDSMAN_EXTENSION_PATH: string;
  leadRuntime: {
    roleSuspended: boolean;
    managerLease: ManagerLease | undefined;
  };
  resolveMessageFiles: typeof import("../agent-controller.ts").resolveMessageFiles;
  onProjectAssignmentAuthorityWaitOccupied?(): void;
  readConfig: typeof import("../config.ts").readConfig;
  projectAssignmentPath: typeof import("../supervision.ts").projectAssignmentPath;
  acquireProcessLock: typeof import("../lock.ts").acquireProcessLock;
  currentManager(ctx: ExtensionContext): Promise<ManagerDescriptor | undefined>;
  managerLease(): ManagerLease | undefined;
  sameManagerDescriptor(left: ManagerDescriptor, right: ManagerDescriptor): boolean;
  worktreeGroupScope: typeof import("../herdr.ts").worktreeGroupScope;
  observeCoreAssignedLead?(assignment: ProjectAssignment, signal?: AbortSignal): Promise<boolean>;
  settleCoreAssignedLead?: (
    ...args: Parameters<
      typeof import("../herdr-core-execution.ts").settleCoreCoordinatorReady
    > extends [any, ...infer Rest]
      ? Rest
      : never
  ) => Promise<boolean>;
  launchCoreAssignedLead?: (
    ...args: Parameters<typeof import("../herdr-core-execution.ts").launchCoreCoordinator> extends [
      any,
      ...infer Rest,
    ]
      ? Rest
      : never
  ) => ReturnType<typeof import("../herdr-core-execution.ts").launchCoreCoordinator>;
  localRepositoryScope?: typeof localRepositoryScope;
  listAgents(ctx: ExtensionContext): Promise<{ agents: HerdrRecord[] }>;
  reconcileProjectAssignments(
    ctx: ExtensionContext,
    repoKey: string,
    primaryWorkspaceId: string,
    sourceCheckoutPath: string,
    alreadyLocked?: boolean,
    onlyBranch?: string,
    retryLockContention?: boolean,
    expectedAssignmentId?: string,
  ): Promise<void>;
  findProjectAssignmentBySession: typeof import("../supervision.ts").findProjectAssignmentBySession;
  supervisionRuntime: typeof import("../supervision.ts").supervisionRuntime;
  readProjectAssignment: typeof import("../supervision.ts").readProjectAssignment;
  retireProjectAssignment: typeof import("../supervision.ts").retireProjectAssignment;
  removeProjectMessagesForAssignment: typeof import("../supervision.ts").removeProjectMessagesForAssignment;
  writeChiefMessage: typeof import("../supervision.ts").writeChiefMessage;
  currentChiefAuthority(
    ctx: ExtensionContext,
    failOnVerificationError?: boolean,
  ): Promise<import("../supervision.ts").ChiefDescriptor | undefined>;
  directReports: ReturnType<
    typeof import("../lead-runtime.ts").createLeadSupervisionRuntime
  >["directReports"];
  loadSupervisionSnapshot: ReturnType<
    typeof import("../lead-runtime.ts").createLeadSupervisionRuntime
  >["loadSnapshot"];
  prepareCoordinationInput: ReturnType<
    typeof import("./coordination.ts").createLeadCoordinationRuntime
  >["prepareCoordinationInput"];
  appendDurableError(pi: ExtensionAPI, ctx: ExtensionContext, kind: string, error: unknown): void;
  currentProjectAssignment(ctx: ExtensionContext): Promise<ProjectAssignment | undefined>;
  writeProjectAssignment: typeof import("../supervision.ts").writeProjectAssignment;
  liveLead(
    ctx: ExtensionContext,
    sessionId: string,
    sessionPath?: string,
    mode?: "activation" | "presence",
  ): Promise<HerdrRecord[]>;
  liveAgent(ctx: ExtensionContext, sessionId: string, sessionPath?: string): Promise<HerdrRecord[]>;
  runHerdr: typeof import("../herdr.ts").runHerdr;
  startHerdrCoordinatorInPane?: typeof import("../herdr.ts").startHerdrCoordinatorInPane;
  prepareHerdrCoordinatorPane?: typeof import("../herdr.ts").prepareHerdrCoordinatorPane;
  listProjectAssignments: typeof import("../supervision.ts").listProjectAssignments;
  messageLimits(
    ctx: ExtensionContext,
  ): Promise<{ inline: { bytes: number }; mailbox: { bytes: number } }>;
  prepareMessageInput: typeof import("../core.ts").prepareMessageInput;
  projectAssignmentBytes: typeof import("../supervision.ts").projectAssignmentBytes;
  delay: typeof import("node:timers/promises").setTimeout;
  sessionIdentity: typeof import("../herdr.ts").sessionIdentity;
  captureStartupDiagnostic: typeof import("../herdr.ts").captureStartupDiagnostic;
  truncateModelText: typeof import("../presentation.ts").truncateModelText;
  inspectHerdrAgent: typeof import("../herdr.ts").inspectHerdrAgent;
  readPersistedTranscript: (
    target: Pick<ManagedAgentState, "piSessionId" | "piSessionFile">,
  ) => ReturnType<typeof import("../agent-controller.ts").readPersistedTranscript>;
  expectedSession(id: string, path?: string): ExpectedSession;
  herdrSessionSnapshot: typeof import("../herdr.ts").herdrSessionSnapshot;
  herdrSessionId: typeof import("../herdr.ts").herdrSessionId;
  isPiAgent(agent: HerdrRecord): boolean;
  scanAgentStates: typeof import("../mailbox.ts").scanAgentStates;
  readLeadCoordinationState: typeof import("../supervision.ts").readLeadCoordinationState;
  requireCompatibleBuild: typeof import("../compatibility.ts").requireCompatibleBuild;
  HERDSMAN_BUILD: RuntimeBuild;
  supervisedSessionFile(agent: HerdrRecord, sessionId: string): string | undefined;
  sameObservedSessionPath: typeof sameObservedSessionPath;
  withProjectAssignmentLock<T>(
    repoKey: string,
    branch: string,
    operation: () => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T>;
  stopOwnedAgentsForSession(
    ctx: ExtensionContext,
    sessionId: string,
    workspaceId: string,
    signal?: AbortSignal,
    heldLocks?: ReadonlySet<string>,
  ): Promise<import("../agent-controller.ts").StopOwnedAgentsResult>;
  withQuiescedTree<T>(
    ctx: ExtensionContext,
    ownerSessionId: string,
    workspaceId: string,
    operation: (heldLocks: ReadonlySet<string>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  stopProjectLeadPane(
    ctx: ExtensionContext,
    target: HerdrRecord,
    sessionId: string,
    signal?: AbortSignal,
    revalidate?: (phase?: "settled") => Promise<void>,
  ): Promise<void>;
  stopProjectLead(
    sessionId: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    assignment?: ProjectAssignment,
    lead?: {
      workspaceId: string;
      paneId: string;
      tabId: string;
      instanceId: string;
    },
  ): Promise<AgentToolResult<any>>;
  withProjectWorkLock<T>(key: string, operation: () => Promise<T>): Promise<T>;
  leadCoordinationTools: readonly string[];
  pi: ExtensionAPI;
  SessionManager: Pick<
    typeof import("@earendil-works/pi-coding-agent").SessionManager,
    "open" | "listAll"
  >;
};

// This serializes Herdsman mutations, not arbitrary execution in the checkout.
export function acquireRepositoryMutationLock(
  host: Pick<
    LeadProjectHost,
    "projectAssignmentPath" | "supervisionRuntime" | "acquireProcessLock"
  >,
  repoKey: string,
) {
  const lockPath = `${host.projectAssignmentPath(host.supervisionRuntime(), repoKey, "__integration__")}.lock`;
  return host.acquireProcessLock(lockPath, { name: "repository mutation lock" });
}

export function createLeadProjectRuntime(host: LeadProjectHost) {
  const stopClosureEntry = STOP_CLOSURE_ENTRY;
  const stopClosureProof = (
    branch: readonly any[],
    ownerSessionId: string,
    closed: {
      state: import("../mailbox.ts").ManagedAgentState;
      definition: string;
    },
  ) => {
    return acceptedCloseProof(branch, ownerSessionId, closed);
  };
  const persistActiveStopClosures = async (
    ctx: ExtensionContext,
    closures: NonNullable<import("../agent-controller.ts").StopOwnedAgentsResult["closures"]>,
  ) => {
    let persisted = 0;
    const owner = ctx.sessionManager.getSessionId();
    for (const closed of closures) {
      if (closed.state.ownerSessionId !== owner) continue;
      const proof = stopClosureProof(ctx.sessionManager.getBranch(), owner, closed);
      if (proof) {
        await host.pi.appendEntry(stopClosureEntry, { version: 1, proof });
        const entries = ctx.sessionManager.getEntries() as readonly any[];
        const branch = ctx.sessionManager.getBranch() as readonly any[];
        const saved = (entry: any) =>
          entry?.type === "custom" &&
          entry.customType === stopClosureEntry &&
          entry.data?.version === 1 &&
          JSON.stringify(entry.data.proof) === JSON.stringify(proof);
        if (
          entries.filter(saved).length === 1 &&
          branch.filter(saved).length === 1 &&
          stopClosureProof(branch, owner, closed) &&
          JSON.stringify(stopClosureProof(branch, owner, closed)) === JSON.stringify(proof)
        )
          persisted++;
      }
    }
    return persisted;
  };
  const persistNestedStopClosures = async (
    ctx: ExtensionContext,
    closures: NonNullable<import("../agent-controller.ts").StopOwnedAgentsResult["closures"]>,
  ): Promise<number> => {
    let persisted = 0;
    const root = ctx.sessionManager.getSessionId();
    const owners = new Map(
      closures.flatMap(({ state }) =>
        state.piSessionId && state.piSessionFile
          ? [[state.piSessionId, state.piSessionFile] as const]
          : [],
      ),
    );
    for (const closed of closures) {
      const owner = closed.state.ownerSessionId;
      const path = owners.get(owner);
      if (owner === root || !path) continue;
      let release: (() => void) | undefined;
      try {
        const canonical = realpathSync(path);
        release = claimSessionActivationLock(canonical);
        if (!(await stoppedClosureOwner(ctx, owner, root, closures, ctx.signal))) continue;
        const manager = host.SessionManager.open(canonical);
        if (
          manager.getSessionId() !== owner ||
          !manager.getSessionFile() ||
          !host.sameObservedSessionPath(manager.getSessionFile()!, canonical)
        )
          continue;
        const proof = stopClosureProof(manager.getBranch(), owner, closed);
        if (!proof) continue;
        manager.appendCustomEntry(stopClosureEntry, { version: 1, proof });
        if (
          (manager.getEntries() as readonly any[]).filter(
            (entry) =>
              entry?.type === "custom" &&
              entry.customType === stopClosureEntry &&
              entry.data?.version === 1 &&
              JSON.stringify(entry.data.proof) === JSON.stringify(proof),
          ).length === 1 &&
          (manager.getBranch() as readonly any[]).some(
            (entry) =>
              entry?.type === "custom" &&
              entry.customType === stopClosureEntry &&
              JSON.stringify(entry.data?.proof) === JSON.stringify(proof),
          ) &&
          (await stoppedClosureOwner(ctx, owner, root, closures, ctx.signal))
        )
          persisted++;
      } catch {
        // A closed descendant can remain stopped without continuation proof.
      } finally {
        release?.();
      }
    }
    return persisted;
  };
  const stoppedClosureOwner = async (
    ctx: ExtensionContext,
    owner: string,
    leadSessionId: string,
    closures: NonNullable<import("../agent-controller.ts").StopOwnedAgentsResult["closures"]>,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (owner === leadSessionId) return (await host.liveLead(ctx, leadSessionId)).length === 0;
    const parent = closures.find(({ state }) => state.piSessionId === owner);
    if (!parent) return false;
    const snapshot = await host.herdrSessionSnapshot(host.pi, ctx, signal);
    if (!Array.isArray(snapshot?.agents)) return false;
    return !snapshot.agents.some((agent: HerdrRecord) => host.herdrSessionId(agent) === owner);
  };
  const persistForeignStopClosures = async (
    ctx: ExtensionContext,
    target: HerdrRecord,
    ownerSessionId: string,
    closures: NonNullable<import("../agent-controller.ts").StopOwnedAgentsResult["closures"]>,
    signal?: AbortSignal,
  ): Promise<number> => {
    if (!closures.length) return 0;
    const ownerFiles = new Map<string, string>();
    // The Lead path is obtained only from the verified supervised Lead record.
    const leadPath = host.supervisedSessionFile(target, ownerSessionId);
    if (leadPath) ownerFiles.set(ownerSessionId, leadPath);
    for (const closed of closures)
      if (closed.state.piSessionId && closed.state.piSessionFile)
        ownerFiles.set(closed.state.piSessionId, closed.state.piSessionFile);
    let persisted = 0;
    for (const closed of closures) {
      const owner = closed.state.ownerSessionId;
      const ownerFile = ownerFiles.get(owner);
      if (!ownerFile) continue;
      let release: (() => void) | undefined;
      try {
        const canonical = realpathSync(ownerFile);
        release = claimSessionActivationLock(canonical);
        if (!(await stoppedClosureOwner(ctx, owner, ownerSessionId, closures, signal))) continue;
        const manager = host.SessionManager.open(canonical);
        if (
          manager.getSessionId() !== owner ||
          !manager.getSessionFile() ||
          !host.sameObservedSessionPath(manager.getSessionFile()!, canonical)
        )
          continue;
        const proof = stopClosureProof(manager.getBranch(), owner, closed);
        if (!proof) continue;
        // Recheck exact owner absence while activation is excluded, before the write.
        if (!(await stoppedClosureOwner(ctx, owner, ownerSessionId, closures, signal))) continue;
        manager.appendCustomEntry(stopClosureEntry, { version: 1, proof });
        const entries = manager.getEntries() as readonly any[];
        const branch = manager.getBranch() as readonly any[];
        if (
          entries.filter(
            (entry) =>
              entry?.type === "custom" &&
              entry.customType === stopClosureEntry &&
              entry.data?.version === 1 &&
              JSON.stringify(entry.data.proof) === JSON.stringify(proof),
          ).length === 1 &&
          branch.some(
            (entry) =>
              entry?.type === "custom" &&
              entry.customType === stopClosureEntry &&
              entry.data?.version === 1 &&
              JSON.stringify(entry.data.proof) === JSON.stringify(proof),
          ) &&
          (await stoppedClosureOwner(ctx, owner, ownerSessionId, closures, signal))
        )
          persisted++;
      } catch {
        // Physical stop remains successful; continuity proof is optional and fail-closed.
      } finally {
        release?.();
      }
    }
    return persisted;
  };
  const stopExecution = async (
    session: string,
    target: HerdrRecord,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    heldLocks?: ReadonlySet<string>,
    observe?: (result: StopOwnedAgentsResult, proofs: number) => void,
    revalidate?: () => Promise<void>,
    guardStop?: (phase?: "settled") => Promise<void>,
  ) => {
    const result = await host.stopOwnedAgentsForSession(
      ctx,
      session,
      target.workspace_id,
      signal,
      heldLocks,
    );
    observe?.(result, 0);
    if (!result.complete) throw new Error(`Agent-tree cleanup failed: ${result.summary}`);
    // Full supervision revalidation may itself acquire a workspace lifecycle lock.
    await revalidate?.();
    await host.stopProjectLeadPane(ctx, target, session, signal, guardStop);
    if ((await host.liveLead(ctx, session)).length)
      throw new Error("Lead remains live after stop; work was preserved");
    let persisted = 0;
    try {
      persisted = await persistForeignStopClosures(
        ctx,
        target,
        session,
        result.closures ?? [],
        signal,
      );
    } catch {
      // Agent continuation proof does not determine verified process settlement.
    }
    observe?.(result, persisted);
    return { result, persisted };
  };
  const assertStopGeneration = (
    session: string,
    role: "lead" | "manager",
    instanceId: string,
    phase?: "settled",
  ) => {
    const state = host.readLeadCoordinationState(host.supervisionRuntime(), session);
    // Normal exit removes live coordination state. Only the marker boundary,
    // after exact native unregister and shell settlement, allows that absence.
    if (!state && phase === "settled") return;
    if (
      !state ||
      state.piSessionId !== session ||
      state.role !== role ||
      state.instanceId !== instanceId
    )
      throw new Error("Coordinator role or generation changed before stop");
    host.requireCompatibleBuild(
      host.HERDSMAN_BUILD,
      state.build,
      "stop_hierarchy",
      role + " " + session,
    );
  };
  const stop = async (
    session: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    expected?: Pick<ProjectAssignment, "branch" | "id" | "repoKey">,
    expectedLead?: {
      workspaceId: string;
      paneId: string;
      tabId: string;
      instanceId: string;
    },
    observe?: (result: StopOwnedAgentsResult, proofs: number) => void,
    revalidate?: () => Promise<void>,
    guardStop?: () => Promise<void>,
  ) => {
    const manager = await host.currentManager(ctx);
    const lease = host.managerLease();
    if (!manager || !lease || !host.sameManagerDescriptor(manager, lease.descriptor))
      throw new Error("Manager lease is no longer active");
    const scope = await host.worktreeGroupScope(
      host.pi,
      ctx,
      requireHerdrManagerPlacement(manager).workspaceId,
      signal,
    );
    const assignments = host.findProjectAssignmentBySession(
      host.supervisionRuntime(),
      manager.repoKey,
      session,
    );
    if (assignments.length !== 1)
      throw new Error("Lead is not an exact current project assignment");
    const assignment = assignments[0];
    if (
      expected &&
      (assignment.branch !== expected.branch ||
        assignment.id !== expected.id ||
        assignment.repoKey !== expected.repoKey)
    )
      throw new Error("Project assignment changed before stop");
    const close = async (heldLocks: ReadonlySet<string>) => {
      if (
        host.readProjectAssignment(host.supervisionRuntime(), manager.repoKey, assignment.branch)
          ?.id !== assignment.id
      )
        throw new Error("Project assignment changed before close");
      const live = (await host.liveLead(ctx, session)).filter((agent: any) =>
        scope.workspaceIds.includes(agent.workspace_id),
      );
      if (live.length !== 1) throw new Error("Exact live Lead was not found or is ambiguous");
      if (expectedLead) {
        const state = host.readLeadCoordinationState(host.supervisionRuntime(), session);
        if (
          live[0].workspace_id !== expectedLead.workspaceId ||
          live[0].pane_id !== expectedLead.paneId ||
          live[0].tab_id !== expectedLead.tabId ||
          state?.instanceId !== expectedLead.instanceId
        )
          throw new Error("Lead changed before stop");
        host.requireCompatibleBuild(
          host.HERDSMAN_BUILD,
          state?.build,
          "stop_lead",
          `Lead ${session}`,
        );
      }
      const currentManager = await host.currentManager(ctx);
      if (
        !currentManager ||
        !host.sameManagerDescriptor(currentManager, manager) ||
        host.readProjectAssignment(host.supervisionRuntime(), manager.repoKey, assignment.branch)
          ?.id !== assignment.id
      )
        throw new Error("Manager or project assignment changed before stop");
      await revalidate?.();
      const stopped = await stopExecution(
        session,
        live[0],
        ctx,
        signal,
        heldLocks,
        observe,
        revalidate,
        revalidate && expectedLead
          ? async (phase) => {
              if (phase !== "settled") await guardStop?.();
              assertStopGeneration(session, "lead", expectedLead.instanceId, phase);
            }
          : undefined,
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Lead ${session} stopped; project work preserved.${stopped.persisted ? ` Continuation proof saved for ${stopped.persisted} Agent${stopped.persisted === 1 ? "" : "s"}.` : " Continuation proof could not be safely preserved; stopped Agents may not be continuable."}`,
          },
        ],
        details: {
          ok: true,
          action: "stop",
          session,
          ...(assignment ? { branch: assignment.branch } : {}),
        },
      };
    };
    return host.withProjectWorkLock(`${manager.repoKey}\0${assignment.branch}`, async () => {
      const preflight = (await host.liveLead(ctx, session)).filter((agent: any) =>
        scope.workspaceIds.includes(agent.workspace_id),
      );
      if (preflight.length !== 1) throw new Error("Exact live Lead was not found or is ambiguous");
      return host.withQuiescedTree(
        ctx,
        session,
        preflight[0].workspace_id,
        (heldLocks) =>
          host.withProjectAssignmentLock(
            manager.repoKey,
            assignment.branch,
            () => close(heldLocks),
            signal,
          ),
        signal,
      );
    });
  };
  const stopCoordinatorExecution = async (
    target: CoordinatorStopTarget,
    ctx: ExtensionContext,
    revalidate: () => Promise<void>,
    signal?: AbortSignal,
    observe?: (result: StopOwnedAgentsResult, proofs: number) => void,
    guardStop?: () => Promise<void>,
  ) => {
    const verify = async () => {
      await revalidate();
      assertStopGeneration(target.sessionId, target.role, target.instanceId);
      const live = await host.liveLead(ctx, target.sessionId);
      const exact = live[0];
      if (
        live.length !== 1 ||
        !exact ||
        exact.workspace_id !== target.workspaceId ||
        exact.pane_id !== target.paneId ||
        exact.tab_id !== target.tabId
      )
        throw new Error("Exact Coordinator execution is missing or ambiguous");
      return exact as HerdrRecord;
    };
    await verify();
    return host.withQuiescedTree(
      ctx,
      target.sessionId,
      target.workspaceId,
      async (heldLocks) => {
        const exact = await verify();
        const stopped = await stopExecution(
          target.sessionId,
          exact,
          ctx,
          signal,
          heldLocks,
          observe,
          async () => {
            await verify();
          },
          async (phase) => {
            if (phase !== "settled") await guardStop?.();
            assertStopGeneration(target.sessionId, target.role, target.instanceId, phase);
          },
        );
        return {
          closures: stopped.result.closures?.length ?? 0,
          continuityProofs: stopped.persisted,
        };
      },
      signal,
    );
  };
  const inspectRemovalTarget = async (
    branch: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    checkSubmoduleRemovalEligibility = false,
  ) => {
    const manager = await host.currentManager(ctx);
    const lease = host.managerLease();
    if (!manager || !lease || !host.sameManagerDescriptor(manager, lease.descriptor))
      throw new Error("Manager lease is no longer active");
    const group = await host.worktreeGroupScope(
      host.pi,
      ctx,
      requireHerdrManagerPlacement(manager).workspaceId,
      signal,
    );
    if (group.repoKey !== manager.repoKey)
      throw new Error("Manager worktree group is not authoritative");
    const localScope = await localRepositoryScope(
      host.pi,
      ctx,
      requireHerdrManagerPlacement(manager).workspaceId,
      signal,
    );
    if (!localScope.isPrimary || localScope.repoKey !== manager.repoKey)
      throw new Error("Manager checkout is not the verified primary checkout");
    const topology = await host.runHerdr(
      host.pi,
      ctx,
      ["worktree", "list", "--workspace", requireHerdrManagerPlacement(manager).workspaceId],
      { signal },
    );
    if (
      topology?.source?.repo_key !== manager.repoKey ||
      typeof topology?.source?.source_checkout_path !== "string" ||
      !sameDirectory(topology.source.source_checkout_path, localScope.checkoutPath) ||
      !Array.isArray(topology?.worktrees)
    )
      throw new Error("Herdr worktree topology is not authoritative");
    const assignments = host
      .listProjectAssignments(host.supervisionRuntime(), manager.repoKey)
      .filter((assignment) => assignment.branch === branch);
    if (assignments.length !== 1)
      throw new Error(
        "Branch is not one exact current project assignment. This operation requires an exact assignment, not merely a Git branch or worktree.",
      );
    const assignment = host.readProjectAssignment(
      host.supervisionRuntime(),
      manager.repoKey,
      branch,
    );
    if (
      !assignment ||
      assignment.id !== assignments[0]!.id ||
      assignment.branch !== branch ||
      assignment.repoKey !== manager.repoKey
    )
      throw new Error("Project assignment changed during removal");
    const saved = readAssignmentSessionCheckout(assignment);
    if (saved.status === "unavailable" || saved.status === "conflict")
      throw new Error("Persisted project session provenance is unavailable; worktree preserved");
    const placement = resolveAssignmentCheckout(
      assignment,
      topology.worktrees,
      saved.status === "verified" ? saved.cwd : undefined,
    );
    if (placement.status !== "matched")
      throw new Error(
        `Assigned checkout is not verified (${placement.reason}); worktree preserved`,
      );
    const worktree = placement.worktree;
    if (
      typeof worktree.path !== "string" ||
      !worktree.path ||
      !isAbsolute(worktree.path) ||
      worktree.is_linked_worktree !== true
    )
      throw new Error("Herdr worktree checkout path is unavailable");
    const checkoutPath = resolve(worktree.path);
    if (sameDirectory(checkoutPath, topology.source.source_checkout_path))
      throw new Error("The Manager's primary checkout cannot be removed");
    if (worktree.open_workspace_id === requireHerdrManagerPlacement(manager).workspaceId)
      throw new Error("The Manager's primary workspace cannot be removed");
    if (saved.status === "verified") {
      const fresh = readAssignmentSessionCheckout(assignment);
      if (fresh.status !== "verified" || !sameDirectory(fresh.cwd, checkoutPath))
        throw new Error(
          "Persisted project session provenance does not match the checkout; worktree preserved",
        );
    }
    const [gitRoot, gitCommonDir, gitWorktrees] = await Promise.all([
      host.pi.exec("git", ["rev-parse", "--show-toplevel"], {
        cwd: checkoutPath,
        signal,
        timeout: 10_000,
      }),
      host.pi.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd: checkoutPath,
        signal,
        timeout: 10_000,
      }),
      readGitWorktreeInventory(host.pi, {
        cwd: topology.source.source_checkout_path,
        signal,
        timeout: 10_000,
      }),
    ]);
    try {
      if (
        gitRoot.code !== 0 ||
        gitRoot.killed ||
        gitRoot.stderr?.trim() ||
        gitCommonDir.code !== 0 ||
        gitCommonDir.killed ||
        gitCommonDir.stderr?.trim() ||
        !sameDirectory(String(gitRoot.stdout ?? "").trim(), checkoutPath) ||
        !sameDirectory(String(gitCommonDir.stdout ?? "").trim(), manager.repoKey) ||
        !gitWorktrees ||
        gitWorktrees.filter((entry) => sameDirectory(entry.path, checkoutPath)).length !== 1
      )
        throw new Error();
    } catch {
      throw new Error(
        "Git could not verify the exact linked checkout and repository; worktree preserved",
      );
    }
    const git = await host.pi.exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: checkoutPath,
      signal,
      timeout: 10_000,
    });
    if (git.code !== 0 || git.killed || git.stderr?.trim() || git.stdout?.trim())
      throw new Error("Checkout is dirty or could not be verified; worktree preserved");
    if (checkSubmoduleRemovalEligibility) {
      const gitOptions = { cwd: checkoutPath, signal, timeout: 10_000 };
      const metadata = await host.pi.exec(
        "git",
        ["rev-parse", "--path-format=absolute", "--git-path", "modules"],
        gitOptions,
      );
      const metadataOutput = String(metadata.stdout ?? "");
      const modulesPath = metadataOutput.endsWith("\r\n")
        ? metadataOutput.slice(0, -2)
        : metadataOutput.endsWith("\n")
          ? metadataOutput.slice(0, -1)
          : metadataOutput;
      if (
        metadata.code !== 0 ||
        metadata.killed ||
        metadata.stderr?.trim() ||
        !modulesPath ||
        /[\r\n]/u.test(modulesPath) ||
        !isAbsolute(modulesPath)
      )
        throw new Error("Git submodule metadata could not be verified; worktree preserved");
      let hasModulesDirectory = false;
      try {
        hasModulesDirectory = statSync(modulesPath).isDirectory();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("Git submodule metadata could not be inspected; worktree preserved");
      }
      if (hasModulesDirectory)
        throw new Error("Worktree retains Git submodule metadata; assigned Lead was not stopped");
      const submodules = await host.pi.exec("git", ["submodule", "status"], gitOptions);
      if (submodules.code !== 0 || submodules.killed || submodules.stderr?.trim())
        throw new Error("Git submodule state could not be verified; worktree preserved");
      if (
        String(submodules.stdout ?? "")
          .split(/\r?\n/u)
          .some((line) => line.length > 0 && line[0] !== "-")
      )
        throw new Error("Worktree contains initialized submodules; assigned Lead was not stopped");
    }
    const leads = await host.liveLead(ctx, assignment.id);
    if (leads.length > 1)
      throw new Error("Assigned Lead identity is ambiguous; worktree preserved");
    let leadInstanceId: string | undefined;
    if (leads.length === 1) {
      const lead = leads[0]!;
      const state = host.readLeadCoordinationState(host.supervisionRuntime(), assignment.id);
      host.requireCompatibleBuild(
        host.HERDSMAN_BUILD,
        state?.build,
        "remove_worktree",
        `Lead ${assignment.id}`,
      );
      if (
        !worktree.open_workspace_id ||
        lead.workspace_id !== worktree.open_workspace_id ||
        !state ||
        (state.role ?? "lead") !== "lead" ||
        state.piSessionId !== assignment.id
      )
        throw new Error("Assigned Lead placement is ambiguous; worktree preserved");
      leadInstanceId = state.instanceId;
    }
    return {
      manager,
      assignment,
      worktree,
      checkoutPath,
      checkedOutBranch: typeof worktree.branch === "string" ? worktree.branch : undefined,
      sourceCheckoutPath: topology.source.source_checkout_path,
      liveLead: leads[0],
      leadInstanceId,
    };
  };
  const withCandidateLeadQuiesced = <T>(
    candidate: Awaited<ReturnType<typeof inspectRemovalTarget>>,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    operation: (heldLocks: ReadonlySet<string> | undefined) => Promise<T>,
  ) => {
    if (!candidate.liveLead) return operation(undefined);
    return host.withQuiescedTree(
      ctx,
      candidate.assignment.id,
      candidate.liveLead.workspace_id,
      operation as (heldLocks: ReadonlySet<string>) => Promise<T>,
      signal,
    );
  };
  const assertCandidateLeadUnchanged = (
    candidate: Awaited<ReturnType<typeof inspectRemovalTarget>>,
    current: Awaited<ReturnType<typeof inspectRemovalTarget>>,
  ) => {
    const before = candidate.liveLead;
    const after = current.liveLead;
    if (
      !!before !== !!after ||
      (before &&
        after &&
        (before.workspace_id !== after.workspace_id ||
          before.pane_id !== after.pane_id ||
          before.tab_id !== after.tab_id ||
          candidate.leadInstanceId !== current.leadInstanceId))
    )
      throw new Error("Assigned Lead changed; select the removal target again");
  };
  const assertNoUnrelatedPiExecution = async (
    target: Awaited<ReturnType<typeof inspectRemovalTarget>>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => {
    if (!target.worktree.open_workspace_id) return;
    const inventory = await host.herdrSessionSnapshot(host.pi, ctx, signal);
    const owned = new Set([target.assignment.id]);
    const states = host.scanAgentStates().states.map(({ state }) => state);
    let changed = true;
    while (changed) {
      changed = false;
      for (const state of states) {
        if (
          state.workspaceId === target.worktree.open_workspace_id &&
          owned.has(state.ownerSessionId) &&
          !owned.has(state.piSessionId)
        ) {
          owned.add(state.piSessionId);
          changed = true;
        }
      }
    }
    if (
      inventory.agents.some(
        (agent) =>
          agent.workspace_id === target.worktree.open_workspace_id &&
          host.isPiAgent(agent) &&
          !owned.has(host.herdrSessionId(agent) ?? "") &&
          !(
            target.liveLead &&
            agent.pane_id === target.liveLead.pane_id &&
            agent.tab_id === target.liveLead.tab_id &&
            matchesExpectedSession(agent.agent_session, {
              id: target.assignment.id,
              path: target.assignment.piSessionFile,
            })
          ),
      )
    )
      throw new Error(
        "Unrelated or ambiguously identified Pi execution occupies the worktree; worktree preserved",
      );
  };
  const REMOVAL_ENTRY = "pi-herdsman-pending-removal";
  type PendingRemoval = {
    id: string;
    branch: string;
    repoKey: string;
    assignmentId: string;
    checkoutPath: string;
    checkedOutBranch?: string;
    sessionId: string;
  };
  const parseRemovalEntry = (
    data: unknown,
  ):
    | ({ action: "request" } & PendingRemoval)
    | { action: "resolve"; id: string; sessionId: string }
    | undefined => {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const value = data as Record<string, unknown>;
    const valid = (key: string, max: number) =>
      typeof value[key] === "string" && value[key].length > 0 && value[key].length <= max;
    if (
      value.version !== 1 ||
      !valid("id", 128) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        value.id as string,
      ) ||
      !valid("sessionId", 256)
    )
      return;
    if (value.action === "resolve") {
      if (Object.keys(value).some((key) => !["version", "action", "id", "sessionId"].includes(key)))
        return;
      return {
        action: "resolve",
        id: value.id as string,
        sessionId: value.sessionId as string,
      };
    }
    if (
      value.action !== "request" ||
      Object.keys(value).some(
        (key) =>
          ![
            "version",
            "action",
            "id",
            "sessionId",
            "branch",
            "repoKey",
            "assignmentId",
            "checkoutPath",
            "checkedOutBranch",
          ].includes(key),
      ) ||
      !valid("branch", 256) ||
      !valid("repoKey", 4096) ||
      !valid("assignmentId", 256) ||
      !valid("checkoutPath", 4096)
    )
      return;
    return {
      action: "request",
      id: value.id as string,
      sessionId: value.sessionId as string,
      branch: value.branch as string,
      repoKey: value.repoKey as string,
      assignmentId: value.assignmentId as string,
      checkoutPath: value.checkoutPath as string,
      ...(typeof value.checkedOutBranch === "string"
        ? { checkedOutBranch: value.checkedOutBranch }
        : {}),
    };
  };
  const pendingRemovals = (ctx: ExtensionContext) => {
    const pending = new Map<string, PendingRemoval>();
    const sessionId = ctx.sessionManager.getSessionId();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== REMOVAL_ENTRY) continue;
      const event = parseRemovalEntry(entry.data);
      if (!event || event.sessionId !== sessionId) continue;
      if (event.action === "request") pending.set(event.branch, event);
      else
        for (const [branch, request] of pending)
          if (request.id === event.id) pending.delete(branch);
    }
    return pending;
  };
  const updateRemovalStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
    const count = activeRole() === "manager" && host.managerLease() ? pendingRemovals(ctx).size : 0;
    ctx.ui.setStatus(
      "pi-herdsman-removal",
      count
        ? `${count} worktree removal approval${count === 1 ? "" : "s"} pending · /manager-remove`
        : undefined,
    );
  };
  const resolvePendingRemoval = (request: PendingRemoval, ctx: ExtensionContext) => {
    host.pi.appendEntry(REMOVAL_ENTRY, {
      version: 1,
      action: "resolve",
      id: request.id,
      sessionId: ctx.sessionManager.getSessionId(),
    });
    updateRemovalStatus(ctx);
  };
  const removeWorktree = async (
    branch: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    options: {
      expected?: PendingRemoval;
      preauthorized?: boolean;
      integration?: {
        assignmentId: string;
        sourceHead: string;
        targetPath: string;
        targetBranch: string;
      };
    } = {},
  ) => {
    const pendingAtStart = pendingRemovals(ctx).get(branch);
    if (activeRole() !== "manager") throw new Error("Only Managers can remove project worktrees");
    const operationSignal = signal ?? ctx.signal;
    operationSignal?.throwIfAborted();
    const candidate = await inspectRemovalTarget(branch, ctx, operationSignal, true);
    if (
      options.expected &&
      (options.expected.repoKey !== candidate.manager.repoKey ||
        options.expected.assignmentId !== candidate.assignment.id ||
        options.expected.checkoutPath !== candidate.checkoutPath ||
        !options.expected.checkedOutBranch ||
        options.expected.checkedOutBranch !== candidate.checkedOutBranch ||
        options.expected.sessionId !== ctx.sessionManager.getSessionId())
    )
      throw new Error("Pending removal target changed; worktree preserved");
    await assertNoUnrelatedPiExecution(candidate, ctx, operationSignal);
    const preauthorized = isWorktreeRemovalPreapproved(candidate.manager.repoKey);
    const integrated = options.integration;
    const usedRemovalPreapproval = preauthorized && !integrated;
    const mergeAuthorized = () =>
      !!integrated && effectiveMergePolicy(host.readConfig(), candidate.manager.repoKey).enabled;
    if (integrated) {
      if (
        !mergeAuthorized() ||
        integrated.assignmentId !== candidate.assignment.id ||
        integrated.targetPath !== candidate.sourceCheckoutPath ||
        !integrated.targetBranch
      )
        throw new Error("Verified integration authorization is stale; worktree preserved");
      const integratedTargetRef = `refs/heads/${integrated.targetBranch}`;
      const [source, target] = await Promise.all([
        host.pi.exec("git", ["rev-parse", "HEAD"], {
          cwd: candidate.checkoutPath,
          signal: operationSignal,
          timeout: 10_000,
        }),
        host.pi.exec(
          "git",
          ["merge-base", "--is-ancestor", integrated.sourceHead, integratedTargetRef],
          { cwd: candidate.sourceCheckoutPath, signal: operationSignal, timeout: 10_000 },
        ),
      ]);
      const branch = await host.pi.exec("git", ["symbolic-ref", "--quiet", "HEAD"], {
        cwd: candidate.sourceCheckoutPath,
        signal: operationSignal,
        timeout: 10_000,
      });
      if (
        source.code !== 0 ||
        String(source.stdout ?? "").trim() !== integrated.sourceHead ||
        target.code !== 0 ||
        target.killed ||
        branch.code !== 0 ||
        branch.killed ||
        branch.stderr?.trim() ||
        String(branch.stdout ?? "").trim() !== integratedTargetRef
      )
        throw new Error("Integrated source or target could not be reverified; worktree preserved");
    }
    if (usedRemovalPreapproval && !isWorktreeRemovalPreapproved(candidate.manager.repoKey))
      throw new Error("Project removal preauthorization was revoked");
    const bypass = preauthorized || !!integrated;
    if (!bypass && !ctx.hasUI)
      throw new Error("Worktree removal requires interactive confirmation");
    const answer = bypass
      ? "remove"
      : await ctx.ui.input(
          [
            "Remove worktree",
            "",
            `Branch: ${branch}`,
            ...(candidate.checkedOutBranch && candidate.checkedOutBranch !== branch
              ? [`Checked-out branch: ${candidate.checkedOutBranch}`]
              : []),
            `Checkout: ${candidate.checkoutPath}`,
            "",
            "Removes this checkout and Herdr workspace.",
            "Removing this worktree automatically stops its running Managed Lead and owned Agents first.",
            "If a later removal step fails, they are not automatically restarted.",
            "The Git branch and Pi conversation are preserved.",
            "The project assignment is retired only after verified checkout removal.",
            "",
            "Type remove to confirm.",
          ].join("\n"),
          undefined,
          { signal: operationSignal, blockedKind: "permission" },
        );
    operationSignal?.throwIfAborted();
    if (answer !== "remove")
      return {
        content: [
          {
            type: "text" as const,
            text: `Removal of ${branch} cancelled; no changes made.`,
          },
        ],
        details: { ok: false, action: "remove", branch, cancelled: true },
      };
    return host.withProjectWorkLock(`${candidate.manager.repoKey}\0${branch}`, async () => {
      let reopened = false;
      let leadStopped = false;
      const removed = await withCandidateLeadQuiesced(
        candidate,
        ctx,
        operationSignal,
        (heldLocks) =>
          host
            .withProjectAssignmentLock(
              candidate.manager.repoKey,
              branch,
              async () => {
                operationSignal?.throwIfAborted();
                const current = await inspectRemovalTarget(branch, ctx, operationSignal, true);
                if (
                  current.assignment.id !== candidate.assignment.id ||
                  !sameDirectory(current.checkoutPath, candidate.checkoutPath) ||
                  !host.sameManagerDescriptor(current.manager, candidate.manager)
                )
                  throw new Error("Removal target changed during confirmation; worktree preserved");
                assertCandidateLeadUnchanged(candidate, current);
                if (
                  (usedRemovalPreapproval &&
                    !isWorktreeRemovalPreapproved(current.manager.repoKey)) ||
                  (integrated &&
                    (!mergeAuthorized() || integrated.assignmentId !== current.assignment.id))
                )
                  throw new Error("Project removal preauthorization was revoked");
                await assertNoUnrelatedPiExecution(current, ctx, operationSignal);
                if (current.liveLead) {
                  try {
                    if (
                      (usedRemovalPreapproval &&
                        !isWorktreeRemovalPreapproved(current.manager.repoKey)) ||
                      (integrated && !mergeAuthorized())
                    )
                      throw new Error("Project removal preauthorization was revoked");
                    await stopExecution(
                      current.assignment.id,
                      current.liveLead,
                      ctx,
                      operationSignal,
                      heldLocks,
                    );
                    leadStopped = true;
                  } catch (error) {
                    throw new Error(
                      `Managed execution could not be stopped; worktree was preserved: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  }
                }
                const inventory = await host.herdrSessionSnapshot(host.pi, ctx, operationSignal);
                const occupants = inventory.agents.filter(
                  (agent) =>
                    agent.workspace_id === current.worktree.open_workspace_id &&
                    host.isPiAgent(agent),
                );
                if (occupants.length)
                  throw new Error(
                    `${leadStopped ? "Assigned Lead stopped; " : ""}unrelated or remaining Pi execution occupies the worktree; removal was not attempted`,
                  );
                let workspaceId = current.worktree.open_workspace_id;
                if (!workspaceId) {
                  const opened = await host.runHerdr(
                    host.pi,
                    ctx,
                    [
                      "worktree",
                      "open",
                      "--workspace",
                      requireHerdrManagerPlacement(current.manager).workspaceId,
                      "--path",
                      current.checkoutPath,
                      "--no-focus",
                    ],
                    { signal: operationSignal },
                  );
                  workspaceId = opened?.workspace?.workspace_id;
                  if (
                    !workspaceId ||
                    workspaceId === requireHerdrManagerPlacement(current.manager).workspaceId ||
                    !sameDirectory(opened?.worktree?.path ?? "", current.checkoutPath)
                  )
                    throw new Error(
                      "Herdr reopened a different or ambiguous worktree; checkout preserved",
                    );
                  reopened = true;
                }
                let final: Awaited<ReturnType<typeof inspectRemovalTarget>>;
                try {
                  final = await inspectRemovalTarget(branch, ctx, operationSignal, true);
                } catch (error) {
                  if (!leadStopped) throw error;
                  throw new Error(
                    `Assigned Lead stopped; checkout was preserved because final verification failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
                if (
                  final.assignment.id !== current.assignment.id ||
                  final.worktree.open_workspace_id !== workspaceId ||
                  !sameDirectory(final.checkoutPath, current.checkoutPath)
                )
                  throw new Error(
                    "Removal target changed before native removal; worktree preserved",
                  );
                try {
                  operationSignal?.throwIfAborted();
                  if (
                    (usedRemovalPreapproval &&
                      !isWorktreeRemovalPreapproved(final.manager.repoKey)) ||
                    (integrated &&
                      (!mergeAuthorized() || final.assignment.id !== integrated.assignmentId))
                  )
                    throw new Error("Project removal preauthorization was revoked");
                  if (integrated) {
                    const integratedTargetRef = `refs/heads/${integrated.targetBranch}`;
                    const [source, target, targetBranch] = await Promise.all([
                      host.pi.exec("git", ["rev-parse", "HEAD"], {
                        cwd: final.checkoutPath,
                        signal: operationSignal,
                        timeout: 10_000,
                      }),
                      host.pi.exec(
                        "git",
                        ["merge-base", "--is-ancestor", integrated.sourceHead, integratedTargetRef],
                        {
                          cwd: final.sourceCheckoutPath,
                          signal: operationSignal,
                          timeout: 10_000,
                        },
                      ),
                      host.pi.exec("git", ["symbolic-ref", "--quiet", "HEAD"], {
                        cwd: final.sourceCheckoutPath,
                        signal: operationSignal,
                        timeout: 10_000,
                      }),
                    ]);
                    if (
                      source.code !== 0 ||
                      source.killed ||
                      String(source.stdout ?? "").trim() !== integrated.sourceHead ||
                      target.code !== 0 ||
                      target.killed ||
                      targetBranch.code !== 0 ||
                      targetBranch.killed ||
                      targetBranch.stderr?.trim() ||
                      String(targetBranch.stdout ?? "").trim() !== integratedTargetRef
                    )
                      throw new Error(
                        "Integrated source or target changed before removal; worktree preserved",
                      );
                  }
                  return {
                    result: await host.runHerdr(
                      host.pi,
                      ctx,
                      ["worktree", "remove", "--workspace", workspaceId],
                      { signal: operationSignal, timeout: 180_000 },
                    ),
                  };
                } catch (error) {
                  return {
                    error: error instanceof Error ? error.message : String(error),
                    commandInterrupted:
                      error instanceof OperationError && error.detail.details?.killed === true,
                    reopened,
                  };
                }
              },
              operationSignal,
            )
            .catch((error) => {
              if (!leadStopped && !reopened) throw error;
              throw new Error(
                `${leadStopped ? "Assigned Lead stopped; " : ""}${reopened ? "Herdr workspace reopened; " : ""}worktree removal did not complete: ${error instanceof Error ? error.message : String(error)}`,
              );
            }),
      );
      let assignmentRetired = false;
      let retirementError: string | undefined;
      const checkoutState = gitPathStatus(candidate.checkoutPath);
      const checkoutRemoved = checkoutState === "absent";
      try {
        await host.reconcileProjectAssignments(
          ctx,
          candidate.manager.repoKey,
          requireHerdrManagerPlacement(candidate.manager).workspaceId,
          candidate.sourceCheckoutPath,
          true,
          branch,
          false,
          integrated?.assignmentId,
        );
        assignmentRetired = !host.readProjectAssignment(
          host.supervisionRuntime(),
          candidate.manager.repoKey,
          branch,
        );
      } catch (error) {
        assignmentRetired = !host.readProjectAssignment(
          host.supervisionRuntime(),
          candidate.manager.repoKey,
          branch,
        );
        retirementError = error instanceof Error ? error.message : String(error);
      }
      let pendingResolutionError: string | undefined;
      const currentPending = pendingRemovals(ctx).get(branch);
      if (
        checkoutRemoved &&
        pendingAtStart &&
        pendingAtStart.repoKey === candidate.manager.repoKey &&
        pendingAtStart.assignmentId === candidate.assignment.id &&
        pendingAtStart.checkoutPath === candidate.checkoutPath &&
        currentPending?.id === pendingAtStart.id &&
        currentPending.repoKey === pendingAtStart.repoKey &&
        currentPending.assignmentId === pendingAtStart.assignmentId &&
        currentPending.checkoutPath === pendingAtStart.checkoutPath
      ) {
        try {
          resolvePendingRemoval(pendingAtStart, ctx);
        } catch (error) {
          pendingResolutionError = error instanceof Error ? error.message : String(error);
        }
      }
      const mayFinishLater =
        "error" in removed && removed.commandInterrupted
          ? " Herdr may still complete removal after the CLI stopped."
          : "";
      return {
        content: [
          {
            type: "text" as const,
            text: checkoutRemoved
              ? assignmentRetired
                ? `${leadStopped ? "Assigned Lead stopped; " : ""}removed checkout for ${branch}; assignment retired. Git branch and Pi conversation preserved.${pendingResolutionError ? ` Warning: pending removal approval could not be resolved: ${pendingResolutionError}` : ""}`
                : `${leadStopped ? "Assigned Lead stopped; " : ""}checkout removed for ${branch}; assignment retirement is unconfirmed${retirementError ? `: ${retirementError}` : "."}${pendingResolutionError ? ` Warning: pending removal approval could not be resolved: ${pendingResolutionError}` : ""}`
              : checkoutState === "present"
                ? `${leadStopped ? "Assigned Lead stopped; " : ""}worktree removal is unconfirmed for ${branch}; checkout was present at the last check; assignment ${assignmentRetired ? "was retired" : "remains recorded"}${"error" in removed ? `: ${removed.error}` : "."}${mayFinishLater}`
                : `${leadStopped ? "Assigned Lead stopped; " : ""}worktree removal result is unknown for ${branch}; assignment ${assignmentRetired ? "was retired" : "retirement is unconfirmed"}${"error" in removed ? `: ${removed.error}` : "."}${mayFinishLater}`,
          },
        ],
        details: {
          ok: checkoutRemoved && assignmentRetired,
          action: "remove",
          branch,
          checkout_path: candidate.checkoutPath,
          lead_stopped: leadStopped,
          checkout_removed: checkoutRemoved,
          assignment_retired: assignmentRetired,
          repo_key: candidate.manager.repoKey,
          assignment_id: candidate.assignment.id,
          forced: false,
          checkout_state: checkoutRemoved ? "removed" : checkoutState,
          ...("error" in removed ? { removal_error: removed.error } : {}),
          ...("error" in removed && removed.reopened ? { workspace_reopened: true } : {}),
          ...(retirementError ? { retirement_error: retirementError } : {}),
          ...(pendingResolutionError ? { pendingResolutionError } : {}),
        },
      };
    });
  };
  const listPendingRemovals = (ctx: ExtensionContext) => {
    const requests = [...pendingRemovals(ctx).values()];
    if (activeRole() !== "manager" || !host.managerLease()) return [];
    return requests;
  };
  const approvePendingRemoval = async (
    selected: PendingRemoval,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => {
    const current = pendingRemovals(ctx).get(selected.branch);
    if (current?.id !== selected.id)
      throw new Error("Pending removal changed; review the new request");
    if (activeRole() !== "manager" || !host.managerLease())
      throw new Error("Manager authority is no longer active");
    resolvePendingRemoval(selected, ctx);
    return removeWorktree(selected.branch, ctx, signal ?? ctx.signal, {
      expected: selected,
    });
  };
  const cancelPendingRemoval = (selected: PendingRemoval, ctx: ExtensionContext) => {
    if (pendingRemovals(ctx).get(selected.branch)?.id !== selected.id) return false;
    resolvePendingRemoval(selected, ctx);
    return true;
  };
  const forgetLegacyProjectAssignment = async (
    branch: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => {
    const operationSignal = signal ?? ctx.signal;
    const initialManager = await host.currentManager(ctx);
    const lease = host.managerLease();
    if (
      host.activeRole() !== "manager" ||
      !initialManager ||
      !lease ||
      host.leadRuntime.roleSuspended ||
      !host.sameManagerDescriptor(initialManager, lease.descriptor)
    )
      throw new Error("Only the active, lease-verified Manager can forget an assignment");
    const before = host.readProjectAssignment(
      host.supervisionRuntime(),
      initialManager.repoKey,
      branch,
    );
    if (!before) throw new Error("No project assignment exists on this branch");
    const localScope = await localRepositoryScope(
      host.pi,
      ctx,
      requireHerdrManagerPlacement(initialManager).workspaceId,
      operationSignal,
    );
    if (!localScope.isPrimary || localScope.repoKey !== initialManager.repoKey)
      throw new Error("Manager checkout is not the verified primary checkout");
    const initialTopology = await host.runHerdr(
      host.pi,
      ctx,
      ["worktree", "list", "--workspace", requireHerdrManagerPlacement(initialManager).workspaceId],
      { signal: operationSignal },
    );
    if (
      initialTopology?.source?.repo_key !== initialManager.repoKey ||
      typeof initialTopology?.source?.source_checkout_path !== "string" ||
      !sameDirectory(initialTopology.source.source_checkout_path, localScope.checkoutPath)
    )
      throw new Error("Herdr worktree topology is unavailable or inconsistent");
    await host.reconcileProjectAssignments(
      ctx,
      initialManager.repoKey,
      requireHerdrManagerPlacement(initialManager).workspaceId,
      initialTopology.source.source_checkout_path,
      false,
      branch,
      false,
      before.id,
    );
    const afterReconciliation = host.readProjectAssignment(
      host.supervisionRuntime(),
      initialManager.repoKey,
      branch,
    );
    if (!afterReconciliation)
      return {
        content: [
          {
            type: "text" as const,
            text: `Automatically retired verified absent assignment ${branch}; no manual release was needed.`,
          },
        ],
        details: { ok: true, branch, automatic: true },
      };
    if (afterReconciliation.id !== before.id)
      throw new Error("Project assignment changed during reconciliation");
    const verify = async (expectedId: string) => {
      const manager = await host.currentManager(ctx);
      if (
        host.activeRole() !== "manager" ||
        host.leadRuntime.roleSuspended ||
        !manager ||
        !host.sameManagerDescriptor(manager, initialManager) ||
        !host.managerLease() ||
        !host.sameManagerDescriptor(host.managerLease()!.descriptor, initialManager)
      )
        throw new Error("Manager authority changed; assignment was not retired");
      const group = await host.worktreeGroupScope(
        host.pi,
        ctx,
        requireHerdrManagerPlacement(manager).workspaceId,
        operationSignal,
      );
      if (group.repoKey !== manager.repoKey)
        throw new Error("Manager worktree group is not authoritative");
      const localScope = await localRepositoryScope(
        host.pi,
        ctx,
        requireHerdrManagerPlacement(manager).workspaceId,
        operationSignal,
      );
      if (!localScope.isPrimary || localScope.repoKey !== manager.repoKey)
        throw new Error("Manager checkout is not the verified primary checkout");
      const topology = await host.runHerdr(
        host.pi,
        ctx,
        ["worktree", "list", "--workspace", requireHerdrManagerPlacement(manager).workspaceId],
        { signal: operationSignal },
      );
      if (
        topology?.source?.repo_key !== manager.repoKey ||
        typeof topology?.source?.source_checkout_path !== "string" ||
        !sameDirectory(topology.source.source_checkout_path, localScope.checkoutPath) ||
        !Array.isArray(topology.worktrees) ||
        topology.worktrees.some(
          (worktree: any) =>
            typeof worktree?.path !== "string" ||
            !worktree.path ||
            (worktree.branch !== undefined && typeof worktree.branch !== "string"),
        )
      )
        throw new Error("Herdr worktree topology is unavailable or inconsistent");
      const current = host.readProjectAssignment(
        host.supervisionRuntime(),
        manager.repoKey,
        branch,
      );
      if (!current || current.id !== expectedId || current.branch !== branch)
        throw new Error("Project assignment changed; nothing was retired");
      if (current.checkoutPath)
        throw new Error(
          "Checkout provenance exists; automatic reconciliation owns this assignment",
        );
      const saved = readAssignmentSessionCheckout(current);
      if (saved.status === "verified")
        throw new Error("Checkout provenance exists; assignment preserved");
      if (saved.status === "conflict") throw new Error("Assignment session identity conflicts");
      if (saved.status === "unavailable")
        throw new Error("Assignment session provenance is unavailable or conflicting");
      const [inventory, common, root] = await Promise.all([
        readGitWorktreeInventory(host.pi, {
          cwd: topology.source.source_checkout_path,
          signal: operationSignal,
          timeout: 10_000,
        }),
        host.pi.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
          cwd: topology.source.source_checkout_path,
          signal: operationSignal,
          timeout: 10_000,
        }),
        host.pi.exec("git", ["rev-parse", "--show-toplevel"], {
          cwd: topology.source.source_checkout_path,
          signal: operationSignal,
          timeout: 10_000,
        }),
      ]);
      if (
        !inventory ||
        common.code !== 0 ||
        common.killed ||
        common.stderr?.trim() ||
        root.code !== 0 ||
        root.killed ||
        root.stderr?.trim() ||
        !sameDirectory(String(common.stdout ?? "").trim(), manager.repoKey) ||
        !sameDirectory(String(root.stdout ?? "").trim(), topology.source.source_checkout_path) ||
        !inventory.some((worktree) =>
          sameDirectory(worktree.path, topology.source.source_checkout_path),
        )
      )
        throw new Error("Git worktree inventory is unavailable or inconsistent");
      if (
        inventory.some((worktree) => worktree.branch === branch) ||
        topology.worktrees.some((worktree: any) => worktree?.branch === branch)
      )
        throw new Error("A checkout still uses this branch; assignment preserved");
      const [leads, snapshot] = await Promise.all([
        host.liveLead(ctx, current.id),
        host.herdrSessionSnapshot(host.pi, ctx, operationSignal),
      ]);
      const agentStates = host.scanAgentStates();
      if (agentStates.issues.length)
        throw new Error("Agent ownership inventory is incomplete; assignment preserved");
      if (
        leads.length ||
        listPeerLeadRecords().some(
          (presence) =>
            presence.socket === process.env.HERDR_SOCKET_PATH &&
            presence.piSessionId === current.id,
        ) ||
        snapshot.agents.some(
          (agent) =>
            host.herdrSessionId(agent) === current.id ||
            (current.piSessionFile &&
              matchesExpectedSession(agent.agent_session, {
                id: current.id,
                path: current.piSessionFile,
              })),
        ) ||
        agentStates.states.some(
          ({ state }) =>
            state.ownerSessionId === current.id ||
            state.piSessionId === current.id ||
            state.projectAssignmentId === current.id,
        )
      )
        throw new Error("Live or potentially active execution is known; assignment preserved");
      return { manager, current };
    };
    const assignments = host
      .listProjectAssignments(host.supervisionRuntime(), initialManager.repoKey)
      .filter((assignment) => assignment.branch === branch);
    if (assignments.length !== 1)
      throw new Error("Branch does not identify exactly one current assignment");
    const expectedId = assignments[0]!.id;
    await verify(expectedId);
    if (!ctx.hasUI) throw new Error("Legacy assignment release requires interactive confirmation");
    const answer = await ctx.ui.input(
      `Release Manager authority for ${branch}?\n\nThis removes the durable project assignment and retires its pending project messages. Git checkouts, branches, Pi conversations, processes, and Agent ownership are not changed.\n\nNo live target execution or matching branch checkout was found, but unobserved execution cannot be ruled out.\n\nType forget ${branch} to confirm.`,
      undefined,
      { signal: operationSignal, blockedKind: "permission" },
    );
    if (answer !== `forget ${branch}`)
      return {
        content: [
          {
            type: "text" as const,
            text: `Forget of ${branch} cancelled; assignment unchanged.`,
          },
        ],
        details: { ok: false, cancelled: true, branch },
      };
    return host.withProjectWorkLock(`${initialManager.repoKey}\0${branch}`, () =>
      host.withProjectAssignmentLock(
        initialManager.repoKey,
        branch,
        async () => {
          const { current } = await verify(expectedId);
          if (!host.retireProjectAssignment(host.supervisionRuntime(), current))
            throw new Error("Assignment changed; nothing was retired");
          try {
            host.removeProjectMessagesForAssignment(host.supervisionRuntime(), current);
          } catch (error) {
            host.appendDurableError(host.pi, ctx, "pi_herdsman_state_error", error);
          }
          return {
            content: [
              {
                type: "text" as const,
                text: `Released Manager authority for ${branch}; Git and Pi history preserved.`,
              },
            ],
            details: { ok: true, branch, assignment_id: expectedId },
          };
        },
        operationSignal,
      ),
    );
  };
  type RepositorySettingsIdentity = {
    repoKey: string;
    canonicalRepoKey: string;
    checkoutPath: string;
    isPrimary: boolean;
    workspaceId: string;
    paneId: string;
    tabId: string;
    cwd: string;
    sessionId: string;
    sessionFile: string | undefined;
  };
  const sameRepositorySettingsIdentity = (
    a: RepositorySettingsIdentity,
    b: RepositorySettingsIdentity,
  ) =>
    a.repoKey === b.repoKey &&
    a.canonicalRepoKey === b.canonicalRepoKey &&
    a.checkoutPath === b.checkoutPath &&
    a.isPrimary === b.isPrimary &&
    a.workspaceId === b.workspaceId &&
    a.paneId === b.paneId &&
    a.tabId === b.tabId &&
    a.cwd === b.cwd &&
    a.sessionId === b.sessionId &&
    a.sessionFile === b.sessionFile;
  const repositorySettingsIdentity = async (
    ctx: ExtensionContext,
    signal = ctx.signal,
  ): Promise<RepositorySettingsIdentity> => {
    const workspaceId = process.env.HERDR_WORKSPACE_ID;
    const paneId = process.env.HERDR_PANE_ID;
    const tabId = process.env.HERDR_TAB_ID;
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    const cwd = ctx.cwd;
    if (!workspaceId || !paneId || !tabId || !sessionId)
      throw new Error("Verified workspace, pane, tab and session identity are required");
    const agent = await verifiedHerdrAgent(
      {
        piSessionId: sessionId,
        piSessionFile: sessionFile,
        workspaceId,
        paneId,
        tabId,
      },
      {
        listAgents: async () => (await host.listAgents(ctx)).agents,
        getAgent: async (id) =>
          (
            await host.runHerdr(host.pi, ctx, ["agent", "get", id], {
              signal,
            })
          )?.agent,
        expectedSession: host.expectedSession,
        isPiAgent: host.isPiAgent,
        matchesExpectedSession,
      },
    );
    if (!agent)
      throw new Error("Herdr session-to-workspace identity is unavailable or conflicting");
    const scope = await (host.localRepositoryScope ?? localRepositoryScope)(
      host.pi,
      ctx,
      workspaceId,
      signal,
    );
    if (
      workspaceId !== process.env.HERDR_WORKSPACE_ID ||
      paneId !== process.env.HERDR_PANE_ID ||
      tabId !== process.env.HERDR_TAB_ID ||
      sessionId !== ctx.sessionManager.getSessionId() ||
      sessionFile !== ctx.sessionManager.getSessionFile() ||
      cwd !== ctx.cwd
    )
      throw new Error("Session context changed while verifying repository");
    return {
      ...scope,
      workspaceId,
      paneId,
      tabId,
      sessionId,
      sessionFile,
      cwd,
    };
  };
  const revalidateRepositorySettings = async (
    ctx: ExtensionContext,
    expected: RepositorySettingsIdentity,
  ) => {
    const current = await repositorySettingsIdentity(ctx);
    ctx.signal?.throwIfAborted();
    if (!ctx.hasUI) throw new Error("Interactive session is no longer available");
    if (!sameRepositorySettingsIdentity(current, expected))
      throw new Error("Repository or session changed; reopen the selector");
  };
  const getRemovalPreauthorization = async (ctx: ExtensionContext) => {
    const identity = await repositorySettingsIdentity(ctx);
    return {
      identity,
      repoKey: identity.repoKey,
      enabled: isWorktreeRemovalPreapproved(identity.repoKey),
    };
  };
  const setRemovalPreauthorization = async (
    enabled: boolean,
    ctx: ExtensionContext,
    expectedIdentity?: RepositorySettingsIdentity,
  ) => {
    if (!ctx.hasUI)
      throw new Error("An interactive user is required to change repository settings");
    const identity = await repositorySettingsIdentity(ctx);
    if (expectedIdentity && !sameRepositorySettingsIdentity(identity, expectedIdentity))
      throw new Error("Repository or session changed; reopen the selector");
    const previous = isWorktreeRemovalPreapproved(identity.repoKey);
    if (enabled && !previous) {
      const confirmed = await ctx.ui.confirm(
        "Allow worktree removal without individual approval?",
        [
          `Repository: ${identity.repoKey}`,
          "",
          "The Manager may execute explicitly requested, eligible",
          "worktree removals without asking again.",
          "Existing safety checks remain active.",
        ].join("\n"),
        { signal: ctx.signal },
      );
      if (!confirmed) return false;
    }
    await revalidateRepositorySettings(ctx, identity);
    if (isWorktreeRemovalPreapproved(identity.repoKey) !== previous)
      throw new Error("Removal policy changed before saving the setting");
    if (previous !== enabled) setWorktreeRemovalPreapproved(identity.repoKey, enabled, previous);
    return true;
  };
  const setRepositoryMergeOverride = async (
    enabled: ManagerMergeSetting | undefined,
    ctx: ExtensionContext,
    expectedIdentity: RepositorySettingsIdentity,
    expected: {
      global: ManagerMergeSetting;
      override: ManagerMergeSetting | undefined;
    },
  ) => {
    if (!ctx.hasUI)
      throw new Error("An interactive user is required to change repository settings");
    const identity = await repositorySettingsIdentity(ctx);
    if (!sameRepositorySettingsIdentity(identity, expectedIdentity))
      throw new Error("Repository or session changed; reopen the selector");
    const level = (value: ManagerMergeSetting) => (value === false ? 0 : value === true ? 1 : 2);
    const previous = expected.override ?? expected.global;
    const next = enabled ?? expected.global;
    if (
      next !== false &&
      (level(next) > level(previous) || (enabled !== undefined && expected.override === undefined))
    ) {
      const confirmed = await ctx.ui.confirm(
        `Allow Manager integration for ${identity.repoKey}?`,
        next === "divergent"
          ? "Allow conflict-free divergent merges? Git may create a merge commit and verified integration may automatically remove the exact source worktree."
          : "Allow fast-forward integration and automatic cleanup of successfully integrated source worktrees?",
        { signal: ctx.signal },
      );
      if (!confirmed) return false;
    }
    await revalidateRepositorySettings(ctx, identity);
    setManagerMergeOverride(identity.repoKey, enabled, expected);
    return true;
  };
  const {
    pi,
    leadRuntime,
    HERDSMAN_BUILD,
    HERDSMAN_EXTENSION_PATH,
    sameObservedSessionPath,
    currentManager,
    sameManagerDescriptor,
    supervisionRuntime,
    readProjectAssignment,
    runHerdr,
    liveAgent,
    readLeadCoordinationState,
    scanAgentStates,
    writeChiefMessage,
    herdrSessionSnapshot,
    isPiAgent,
    herdrSessionId,
    messageLimits,
    prepareMessageInput,
    resolveMessageFiles,
    projectAssignmentBytes,
    delay,
    sessionIdentity,
    captureStartupDiagnostic,
    appendDurableError,
    liveLead,
    withProjectWorkLock,
    withProjectAssignmentLock,
  } = host;
  const requireCompatibleBuild: LeadProjectHost["requireCompatibleBuild"] =
    host.requireCompatibleBuild;
  const {
    activeRole,
    currentChiefAuthority,
    directReports,
    truncateModelText,
    loadSupervisionSnapshot,
    inspectHerdrAgent,
    readPersistedTranscript,
    prepareCoordinationInput,
    stopProjectLead: projectStop,
  } = host;
  const openAssignedSession = (assignment: ProjectAssignment, path: string) => {
    const file = statSync(path);
    if (!file.isFile() || !file.size)
      throw new Error("Saved Lead session file is empty or invalid");
    const saved = host.SessionManager.open(path);
    if (saved.getSessionId() !== assignment.id)
      throw new Error("Saved Lead session restoration failed: mismatched session ID");
    verifyAssignedLeadDefinition(
      readCoordinatorDefinitionBinding(saved.getEntries(), assignment.id),
      assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME,
      true,
    );
    return saved;
  };
  const persistLeadSessionFile = async (
    assignment: ProjectAssignment,
    piSessionFile: string,
    checkout: string,
    assertAuthority: () => Promise<void>,
    verifyAuthority: () => void,
    signal?: AbortSignal,
  ): Promise<ProjectAssignment> =>
    host.withProjectAssignmentLock(
      assignment.repoKey,
      assignment.branch,
      async () => {
        await assertAuthority();
        const current = host.readProjectAssignment(
          host.supervisionRuntime(),
          assignment.repoKey,
          assignment.branch,
        );
        if (
          !current ||
          current.id !== assignment.id ||
          current.definition !== assignment.definition
        )
          throw new Error("Project assignment changed during Lead activation");
        const saved = openAssignedSession(current, piSessionFile);
        if (
          !sameDirectory(saved.getCwd(), checkout) ||
          (current.checkoutPath && !sameDirectory(current.checkoutPath, checkout))
        )
          throw new Error("Saved Lead session checkout conflicts with the assignment");
        if (current.piSessionFile) {
          if (!sameObservedSessionPath(current.piSessionFile, piSessionFile))
            throw new Error("Lead session path conflicts with persisted project identity");
          return current;
        }
        const bound = { ...current, piSessionFile };
        await writeProjectAssignmentAfter(
          host.supervisionRuntime(),
          current,
          bound,
          signal,
          verifyAuthority,
          host.onProjectAssignmentAuthorityWaitOccupied,
        );
        return bound;
      },
      signal,
    );
  type ProjectLeadActivation =
    | {
        action: "delegate";
        id: string;
        branch: string;
        task: string;
        base?: string;
        definition?: string;
        files?: string[];
      }
    | {
        action: "resume";
        branch: string;
        message: string;
        definition?: string;
        files?: string[];
        retain?: boolean;
      };
  type StaffOperation =
    | { action: "list" }
    | {
        action: "delegate";
        task: string;
        branch?: string;
        base?: string;
        definition?: string;
        files?: string[];
      }
    | {
        action: "resume";
        branch: string;
        message: string;
        definition?: string;
        files?: string[];
        retain?: boolean;
      }
    | { action: "remove"; branch: string }
    | {
        action: "merge";
        branch: string;
        expected_head: string;
        target_branch: string;
        expected_target_head: string;
      }
    | { action: "stop"; branch: string }
    | { action: "inspect"; target?: string; branch?: string }
    | { action: "transcript"; target?: string; branch?: string }
    | {
        action: "message";
        target?: string;
        branch?: string;
        message: string;
        files?: string[];
        retain?: boolean;
      };
  const coreAdmissionRuntime = (manager?: ManagerDescriptor) => {
    const server = manager?.nativeIdentity?.binding.server;
    return server && { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
  };
  const activateProjectLead = async (
    params:
      | {
          action: "delegate";
          task: string;
          branch?: string;
          base?: string;
          definition?: string;
          files?: string[];
        }
      | {
          action: "resume";
          branch: string;
          message: string;
          definition?: string;
          files?: string[];
          retain?: boolean;
        },
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) => {
    const admission = acquireCoordinatorAdmission(
      undefined,
      coreAdmissionRuntime(host.managerLease()?.descriptor),
    );
    try {
      return await activateProjectLeadUnderAdmission(params, ctx, signal, admission.claim);
    } finally {
      admission.release();
    }
  };
  const sampleProjectBase = async (checkoutPath: string, signal?: AbortSignal) => {
    const result = await pi.exec("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: checkoutPath,
      signal,
      timeout: 3_000,
    });
    const head = String(result.stdout ?? "").trim();
    if (
      result.code !== 0 ||
      result.killed ||
      result.truncated ||
      result.stderr?.trim() ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)
    )
      throw new Error("Could not verify the primary HEAD commit for a new worktree");
    return head;
  };
  const activateProjectLeadUnderAdmission = async (
    params:
      | {
          action: "delegate";
          task: string;
          branch?: string;
          base?: string;
          definition?: string;
          files?: string[];
        }
      | {
          action: "resume";
          branch: string;
          message: string;
          definition?: string;
          files?: string[];
          retain?: boolean;
        },
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    admissionClaim: ProcessLockClaim,
  ) => {
    const repoKey = leadRuntime.managerLease?.descriptor.repoKey;
    if (!repoKey) throw new Error("Manager lease is no longer active");
    const operation: ProjectLeadActivation =
      params.action === "delegate"
        ? {
            ...params,
            id: randomUUID(),
            branch: params.branch ?? `herdsman/work-${randomUUID().slice(0, 8)}`,
          }
        : params;
    if (!operation.branch.trim()) throw new Error("Project branch must not be empty");
    if (
      operation.definition !== undefined &&
      (typeof operation.definition !== "string" ||
        !isAssignedLeadDefinitionName(operation.definition))
    )
      throw new Error("Expected an assigned Lead definition name");
    if (
      operation.action === "resume" &&
      (typeof operation.message !== "string" || !operation.message.trim())
    )
      throw new Error("Resume instruction must not be empty");
    if (operation.action === "delegate" && operation.base !== undefined && !operation.base.trim())
      throw new Error("Base ref must not be empty");
    let defaultBase: { head: string; checkoutPath: string } | undefined;
    if (operation.action === "delegate" && operation.base === undefined) {
      const manager = await currentManager(ctx);
      if (
        !manager ||
        manager.repoKey !== repoKey ||
        !leadRuntime.managerLease ||
        !sameManagerDescriptor(manager, leadRuntime.managerLease.descriptor)
      )
        throw new Error("Manager lease is no longer active");
      if (!manager.nativeIdentity) {
        const scope = await localRepositoryScope(pi, ctx, manager.workspaceId, signal);
        if (!scope.isPrimary || scope.repoKey !== repoKey)
          throw new Error("Manager checkout is not the verified primary checkout");
        const topology = await runHerdr(
          pi,
          ctx,
          ["worktree", "list", "--cwd", scope.checkoutPath],
          {
            signal,
          },
        );
        if (topology?.source?.repo_key !== repoKey || !Array.isArray(topology?.worktrees))
          throw new Error("Herdr worktree topology is not authoritative during project activation");
        if (!topology.worktrees.some((worktree: any) => worktree?.branch === operation.branch)) {
          // Release the mutation lock before taking the branch work lock or launching anything.
          const lease = acquireRepositoryMutationLock(host, repoKey);
          try {
            defaultBase = {
              head: await sampleProjectBase(scope.checkoutPath, signal),
              checkoutPath: scope.checkoutPath,
            };
          } finally {
            lease.release();
          }
        }
      }
    }
    return withProjectWorkLock(`${repoKey}\0${operation.branch}`, () =>
      activateProjectLeadLocked(operation, ctx, signal, admissionClaim, defaultBase),
    );
  };
  const mergeProject = async (
    branch: string,
    expectedHead: string,
    targetBranch: string,
    expectedTargetHead: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<any>> => {
    const completionRefusal = (reason: string): AgentToolResult<any> => ({
      content: [
        {
          type: "text",
          text: `Cannot integrate ${branch}: current Lead completion evidence is not eligible (${reason}). Assignment and checkout preserved.`,
        },
      ],
      details: {
        ok: false,
        action: "merge",
        branch,
        source_head: expectedHead,
        status: "blocked",
        reason,
        integrated: false,
        checkout_removed: false,
        assignment_retired: false,
      },
    });
    const completionEligibility = (
      target: Awaited<ReturnType<typeof inspectRemovalTarget>>,
      managerBranch: readonly any[],
    ): string | undefined => {
      const outcomes = managerBranch.filter((entry: any) => {
        const details = entry?.details;
        return (
          entry?.type === "custom_message" &&
          entry.customType === "pi-herdsman-project_message" &&
          details?.repoKey === target.assignment.repoKey &&
          details?.branch === target.assignment.branch &&
          details?.fromSessionId === target.assignment.id &&
          [
            "direct_response",
            "herd_settlement",
            "execution_failure",
            "execution_cancelled",
          ].includes(details.kind)
        );
      });
      const report = outcomes.at(-1);
      if (
        !report ||
        report.details.kind === "execution_failure" ||
        report.details.kind === "execution_cancelled"
      )
        return "completion_handoff_missing";
      const sender = report.details.senderEnvironment;
      if (
        !validSenderEnvironment(sender) ||
        sender.git?.head !== expectedHead ||
        sender.git?.branch !== target.checkedOutBranch ||
        !sameDirectory(sender.git?.worktreeRoot, target.checkoutPath)
      )
        return "completion_revision_mismatch";
      try {
        if (!target.assignment.piSessionFile) return "completion_evidence_unavailable";
        const session = host.SessionManager.open(target.assignment.piSessionFile);
        if (session.getSessionId() !== target.assignment.id)
          return "completion_evidence_unavailable";
        const entries = session.getBranch();
        if (!Array.isArray(entries)) return "completion_evidence_unavailable";
        const receipt = entries.findIndex(
          (entry: any) =>
            entry?.type === "custom" &&
            entry.customType === "pi-herdsman-herd-run" &&
            entry.data?.phase === "report_sent" &&
            entry.data?.reportId === report.details.id &&
            entry.data?.sessionId === target.assignment.id &&
            entry.data?.kind === report.details.kind,
        );
        if (receipt < 0) return "completion_evidence_unavailable";
        if (
          entries
            .slice(receipt + 1)
            .some(
              (entry: any) =>
                (entry?.type === "custom" &&
                  entry.customType === "pi-herdsman-herd-run" &&
                  entry.data?.sessionId === target.assignment.id &&
                  ["lead_started", "lead_start_unpersisted", "report_pending"].includes(
                    entry.data?.phase,
                  )) ||
                (entry?.type === "message" &&
                  (entry.message?.role === "user" || entry.message?.role === "assistant")),
            )
        )
          return "completion_evidence_superseded";
      } catch {
        return "completion_evidence_unavailable";
      }
      if (
        target.liveLead &&
        !["idle", "done"].includes(normalizeHerdrLifecycleState(target.liveLead))
      )
        return "lead_execution_active";
      return undefined;
    };
    const currentExecutionEligibility = async (
      target: Awaited<ReturnType<typeof inspectRemovalTarget>>,
    ): Promise<string | undefined> => {
      let managerBranch: readonly any[];
      try {
        managerBranch = ctx.sessionManager.getBranch();
      } catch {
        return "completion_evidence_unavailable";
      }
      const completion = completionEligibility(target, managerBranch);
      if (completion) return completion;
      const inventory = host.scanAgentStates();
      if (inventory.issues.length) return "owned_work_unresolved";
      const owned = new Set([target.assignment.id]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const { state } of inventory.states) {
          if (
            (state.projectAssignmentId === target.assignment.id ||
              owned.has(state.ownerSessionId)) &&
            !owned.has(state.piSessionId)
          ) {
            owned.add(state.piSessionId);
            changed = true;
          }
        }
      }
      for (const { path, state } of inventory.states) {
        if (!owned.has(state.piSessionId) || state.piSessionId === target.assignment.id) continue;
        if (isFreshTerminalScope(state.workspaceId)) return "owned_work_unresolved";
        try {
          if (
            state.activeRequestId ||
            state.pendingAskId ||
            state.resultError ||
            state.lastAck?.accepted === false ||
            state.lastAck?.code === "delivery" ||
            unacknowledgedRequestExists(path, state) ||
            (state.completedRequestId && readResult(path, state.completedRequestId))
          )
            return "owned_work_unresolved";
        } catch {
          return "owned_work_unresolved";
        }
      }
      const descendants = await host.herdrSessionSnapshot(host.pi, ctx, operationSignal);
      if (
        descendants.agents.some(
          (agent) =>
            agent.workspace_id === target.worktree.open_workspace_id &&
            owned.has(host.herdrSessionId(agent) ?? "") &&
            !["idle", "done"].includes(normalizeHerdrLifecycleState(agent)),
        )
      )
        return "owned_work_unresolved";
      return undefined;
    };
    type Integration =
      | {
          kind: "integrated";
          targetHead: string;
          targetBranch: string;
          alreadyIntegrated: boolean;
        }
      | {
          kind: "blocked";
          targetHead: string;
          targetBranch: string;
          integrated: boolean;
          reason: string;
        }
      | { kind: "tool-result"; result: AgentToolResult<any> };
    const operationSignal = signal ?? ctx.signal;
    operationSignal?.throwIfAborted();
    if (!/^[0-9a-f]{40,64}$/i.test(expectedHead))
      throw new Error("expected_head must be a full commit SHA");
    if (typeof targetBranch !== "string" || !targetBranch.trim())
      throw new Error("target_branch must be the intended primary branch name");
    if (
      typeof expectedTargetHead !== "string" ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedTargetHead)
    )
      throw new Error("expected_target_head must be a full commit SHA");
    const targetRef = `refs/heads/${targetBranch}`;
    const runGit = async (cwd: string, args: string[]) => {
      operationSignal?.throwIfAborted();
      const result = await host.pi.exec("git", args, {
        cwd,
        signal: operationSignal,
        timeout: 30_000,
      });
      return result;
    };
    const output = async (cwd: string, args: string[]) => {
      const result = await runGit(cwd, args);
      if (result.code !== 0 || result.killed || result.stderr?.trim())
        throw new Error(`Git verification failed: ${result.stderr || args[0]}`);
      return String(result.stdout ?? "").trim();
    };
    const readTargetHead = async (path: string) => {
      if ((await output(path, ["symbolic-ref", "--quiet", "HEAD"])) !== targetRef)
        throw new Error("Primary checkout is not on target_branch; no merge was performed");
      return output(path, ["show-ref", "--verify", "--hash", targetRef]);
    };
    const assertExpectedTargetHead = (head: string) => {
      if (head !== expectedTargetHead)
        throw new Error("expected_target_head is stale; no merge was performed");
    };
    let candidate: Awaited<ReturnType<typeof inspectRemovalTarget>>;
    try {
      candidate = await inspectRemovalTarget(branch, ctx, operationSignal);
    } catch (sourceError) {
      // Reconcile a vanished source only when Git independently proves its accepted SHA is integrated.
      const manager = await host.currentManager(ctx);
      const assignment =
        manager && host.readProjectAssignment(host.supervisionRuntime(), manager.repoKey, branch);
      if (
        !manager ||
        !assignment ||
        !effectiveMergePolicy(host.readConfig(), manager.repoKey).enabled
      )
        throw sourceError;
      const activeManager = await host.currentManager(ctx);
      if (
        !activeManager ||
        !host.sameManagerDescriptor(activeManager, manager) ||
        !leadRuntime.managerLease ||
        !host.sameManagerDescriptor(leadRuntime.managerLease.descriptor, manager)
      )
        throw sourceError;
      const localScope = await localRepositoryScope(
        host.pi,
        ctx,
        requireHerdrManagerPlacement(manager).workspaceId,
        operationSignal,
      );
      if (!localScope.isPrimary || localScope.repoKey !== manager.repoKey)
        throw new Error("Manager checkout is not the verified primary checkout");
      const topology = await host.runHerdr(
        host.pi,
        ctx,
        ["worktree", "list", "--workspace", requireHerdrManagerPlacement(manager).workspaceId],
        { signal: operationSignal },
      );
      if (
        topology?.source?.repo_key !== manager.repoKey ||
        typeof topology?.source?.source_checkout_path !== "string" ||
        !sameDirectory(topology.source.source_checkout_path, localScope.checkoutPath)
      )
        throw sourceError;
      const targetPath = topology.source.source_checkout_path;
      const sourceRef = await host.pi.exec(
        "git",
        ["show-ref", "--verify", "--hash", `refs/heads/${branch}`],
        { cwd: targetPath, signal: operationSignal, timeout: 10_000 },
      );
      if (
        sourceRef.code !== 0 ||
        sourceRef.killed ||
        String(sourceRef.stdout ?? "").trim() !== expectedHead
      )
        throw sourceError;
      const saved = readAssignmentSessionCheckout(assignment);
      if (saved.status !== "verified" || !Array.isArray(topology.worktrees)) throw sourceError;
      const sourcePath = saved.cwd;
      if (
        assignment.checkoutPath &&
        !sameAssignmentCheckoutPath(assignment.checkoutPath, sourcePath)
      )
        throw sourceError;
      if (
        gitPathStatus(sourcePath) !== "absent" ||
        topology.worktrees.some(
          (worktree: any) =>
            worktree?.branch === branch ||
            (typeof worktree?.path === "string" && resolve(worktree.path) === sourcePath),
        )
      )
        throw sourceError;
      const inventory = await readGitWorktreeInventory(host.pi, {
        cwd: targetPath,
        signal: operationSignal,
        timeout: 10_000,
        allowStderr: true,
      });
      if (
        !inventory ||
        inventory.some(
          (worktree) => worktree.branch === branch || resolve(worktree.path) === sourcePath,
        )
      )
        throw sourceError;
      const targetHead = await readTargetHead(targetPath);
      const ancestryResult = await runGit(targetPath, [
        "merge-base",
        "--is-ancestor",
        expectedHead,
        targetHead,
      ]);
      if (ancestryResult.code !== 0 || ancestryResult.killed || ancestryResult.stderr?.trim())
        throw sourceError;
      const finalManager = await host.currentManager(ctx);
      const finalAssignment = host.readProjectAssignment(
        host.supervisionRuntime(),
        manager.repoKey,
        branch,
      );
      if (
        !finalManager ||
        !host.sameManagerDescriptor(finalManager, manager) ||
        !leadRuntime.managerLease ||
        !host.sameManagerDescriptor(leadRuntime.managerLease.descriptor, manager) ||
        finalAssignment?.id !== assignment.id ||
        finalAssignment.branch !== branch ||
        finalAssignment.repoKey !== manager.repoKey ||
        !effectiveMergePolicy(host.readConfig(), manager.repoKey).enabled
      )
        throw sourceError;
      await host.reconcileProjectAssignments(
        ctx,
        manager.repoKey,
        requireHerdrManagerPlacement(manager).workspaceId,
        targetPath,
        false,
        branch,
        false,
        assignment.id,
      );
      const retired = !host.readProjectAssignment(
        host.supervisionRuntime(),
        manager.repoKey,
        branch,
      );
      return {
        content: [
          {
            type: "text" as const,
            text: retired
              ? `Integrated ${branch} at ${expectedHead}; absent checkout reconciled and assignment retired.`
              : `Integrated ${branch} at ${expectedHead}; absent checkout reconciliation is pending.`,
          },
        ],
        details: {
          ok: retired,
          action: "merge",
          branch,
          target_branch: targetBranch,
          source_head: expectedHead,
          target_head: targetHead,
          status: retired ? "complete" : "cleanup_pending",
          integrated: true,
          checkout_removed: true,
          assignment_retired: retired,
          ...(!retired ? { reason: "absence_reconciliation_pending" } : {}),
        },
      };
    }
    const permission = () => effectiveMergePolicy(host.readConfig(), candidate.manager.repoKey);
    if (!permission().enabled)
      throw new Error("Manager local merge is not enabled for this repository");
    const sourceHead = await output(candidate.checkoutPath, ["rev-parse", "HEAD"]);
    if (sourceHead !== expectedHead)
      throw new Error("Accepted source SHA is stale; worktree preserved");
    const sourceBranch = await output(candidate.checkoutPath, [
      "symbolic-ref",
      "--short",
      "HEAD",
    ]).catch(() => "");
    if (!sourceBranch || sourceBranch !== candidate.checkedOutBranch)
      throw new Error("Assigned checkout must be on its verified named branch; worktree preserved");
    if (
      (await output(candidate.checkoutPath, [
        "show-ref",
        "--verify",
        "--hash",
        `refs/heads/${sourceBranch}`,
      ])) !== expectedHead
    )
      throw new Error("Accepted source branch ref is stale; worktree preserved");
    const targetPath = candidate.sourceCheckoutPath;
    const targetHead = await readTargetHead(targetPath);
    const clean = async (path: string) => {
      const status = await runGit(path, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ]);
      if (status.code !== 0 || status.killed || status.stderr?.trim() || status.stdout?.trim())
        throw new Error("Source and target worktrees must be clean; no changes were discarded");
      for (const state of [
        "MERGE_HEAD",
        "REBASE_HEAD",
        "CHERRY_PICK_HEAD",
        "rebase-merge",
        "rebase-apply",
      ]) {
        const probe = await runGit(path, ["rev-parse", "--git-path", state]);
        if (probe.code !== 0 || probe.killed || probe.stderr?.trim())
          throw new Error("Git operation state is unverifiable");
        try {
          statSync(resolve(path, String(probe.stdout ?? "").trim()));
          throw new Error(`Git operation ${state} is in progress`);
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code !== "ENOENT" &&
            !(error instanceof Error && error.message.startsWith("Git operation "))
          )
            throw new Error("Git operation state is unverifiable");
          if (error instanceof Error && error.message.startsWith("Git operation ")) throw error;
        }
      }
    };
    await clean(targetPath);
    await clean(candidate.checkoutPath);
    const ancestry = async (ancestor: string, descendant: string) => {
      const result = await runGit(targetPath, [
        "merge-base",
        "--is-ancestor",
        ancestor,
        descendant,
      ]);
      if (result.code === 0 && !result.killed && !result.stderr?.trim()) return true;
      if (result.code === 1 && !result.killed && !result.stderr?.trim()) return false;
      throw new Error("Git ancestry could not be verified");
    };
    const verifyPreviouslyIntegratedMerges = async (head: string) => {
      const history = await runGit(targetPath, [
        "log",
        "--format=%H %P",
        "--min-parents=2",
        "--ancestry-path",
        `${expectedHead}..${head}`,
      ]);
      if (history.code !== 0 || history.killed || history.stderr?.trim()) return false;
      for (const line of String(history.stdout ?? "")
        .trim()
        .split("\n")) {
        if (!line) continue;
        const [mergeHead, ...parents] = line.split(/\s+/);
        if (
          !mergeHead ||
          !/^[0-9a-f]{40,64}$/i.test(mergeHead) ||
          parents.length < 2 ||
          parents.some((parent) => !/^[0-9a-f]{40,64}$/i.test(parent))
        )
          return false;
        const firstParent = parents[0]!;
        if (await ancestry(expectedHead, firstParent)) continue;
        const includesAcceptedSource = await Promise.all(
          parents.slice(1).map((parent) => ancestry(expectedHead, parent)),
        );
        if (!includesAcceptedSource.some(Boolean)) continue;
        // A fresh merge-tree preview cannot prove what was checked before this retry.
        return false;
      }
      return true;
    };
    const initiallyIntegrated = await ancestry(expectedHead, targetHead);
    if (!initiallyIntegrated) assertExpectedTargetHead(targetHead);
    const initiallyFastForwardable = initiallyIntegrated
      ? false
      : await ancestry(targetHead, expectedHead);
    if (!initiallyIntegrated && !initiallyFastForwardable && !permission().allowDivergence)
      return {
        content: [
          {
            type: "text" as const,
            text: `Branch ${branch} needs to incorporate target ${targetBranch} at ${targetHead}.`,
          },
        ],
        details: {
          ok: false,
          action: "merge",
          branch,
          target_branch: targetBranch,
          source_head: expectedHead,
          target_head: targetHead,
          status: "needs_update",
          reason: "divergent_fast_forward_only",
          integrated: false,
          checkout_removed: false,
          assignment_retired: false,
        },
      };
    await assertNoUnrelatedPiExecution(candidate, ctx, operationSignal);
    const integration = await host.withProjectWorkLock(
      `${candidate.manager.repoKey}\0${branch}`,
      () =>
        withCandidateLeadQuiesced(candidate, ctx, operationSignal, (heldLocks) =>
          host.withProjectAssignmentLock(
            candidate.manager.repoKey,
            branch,
            async (): Promise<Integration> => {
              const lease = acquireRepositoryMutationLock(host, candidate.manager.repoKey);
              try {
                const current = await inspectRemovalTarget(branch, ctx, operationSignal);
                if (
                  current.assignment.id !== candidate.assignment.id ||
                  current.checkoutPath !== candidate.checkoutPath ||
                  current.checkedOutBranch !== sourceBranch ||
                  current.sourceCheckoutPath !== targetPath
                )
                  throw new Error("Merge target changed; no integration performed");
                assertCandidateLeadUnchanged(candidate, current);
                if (!permission().enabled)
                  throw new Error("Manager local merge permission was revoked");
                await assertNoUnrelatedPiExecution(current, ctx, operationSignal);
                await clean(targetPath);
                await clean(current.checkoutPath);
                const preStopTarget = await readTargetHead(targetPath);
                if (await ancestry(expectedHead, preStopTarget)) {
                  if (!(await verifyPreviouslyIntegratedMerges(preStopTarget)))
                    return {
                      kind: "blocked",
                      targetHead: preStopTarget,
                      targetBranch,
                      integrated: true,
                      reason: "already_integrated_divergent_merge_unverified",
                    };
                  return {
                    kind: "integrated",
                    targetHead: preStopTarget,
                    targetBranch,
                    alreadyIntegrated: true as const,
                  };
                }
                assertExpectedTargetHead(preStopTarget);
                const eligibility = await currentExecutionEligibility(current);
                if (eligibility)
                  return {
                    kind: "tool-result",
                    result: completionRefusal(eligibility),
                  };
                const preStopFastForward = await ancestry(preStopTarget, expectedHead);
                if (!preStopFastForward && !permission().allowDivergence)
                  return {
                    kind: "tool-result",
                    result: {
                      content: [
                        {
                          type: "text" as const,
                          text: `Branch ${branch} needs to incorporate target ${targetBranch} at ${preStopTarget}.`,
                        },
                      ],
                      details: {
                        ok: false,
                        action: "merge",
                        branch,
                        target_branch: targetBranch,
                        source_head: expectedHead,
                        target_head: preStopTarget,
                        status: "needs_update",
                        reason: "divergent_fast_forward_only",
                        integrated: false,
                        checkout_removed: false,
                        assignment_retired: false,
                      },
                    },
                  };
                let expectedMergeTree: string | undefined;
                if (!preStopFastForward) {
                  assertExpectedTargetHead(await readTargetHead(targetPath));
                  let preview;
                  try {
                    preview = await runGit(targetPath, [
                      "merge-tree",
                      "--write-tree",
                      preStopTarget,
                      expectedHead,
                    ]);
                  } catch {
                    return {
                      kind: "blocked",
                      targetHead: preStopTarget,
                      targetBranch,
                      integrated: false,
                      reason: operationSignal?.aborted
                        ? "merge_preview_interrupted"
                        : "merge_preview_unavailable",
                    };
                  }
                  if (preview.killed || operationSignal?.aborted)
                    return {
                      kind: "blocked",
                      targetHead: preStopTarget,
                      targetBranch,
                      integrated: false,
                      reason: "merge_preview_interrupted",
                    };
                  if (preview.code === 1)
                    return {
                      kind: "tool-result",
                      result: {
                        content: [
                          {
                            type: "text" as const,
                            text: `Branch ${branch} conflicts with target ${targetBranch}; the Lead was not stopped and neither checkout was changed.`,
                          },
                        ],
                        details: {
                          ok: false,
                          action: "merge",
                          branch,
                          target_branch: targetBranch,
                          source_head: expectedHead,
                          target_head: preStopTarget,
                          status: "needs_update",
                          reason: "merge_conflict",
                          integrated: false,
                          checkout_removed: false,
                          assignment_retired: false,
                        },
                      },
                    };
                  const tree = String(preview.stdout ?? "").trim();
                  if (preview.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(tree))
                    return {
                      kind: "blocked",
                      targetHead: preStopTarget,
                      targetBranch,
                      integrated: false,
                      reason: "merge_preview_unavailable",
                    };
                  expectedMergeTree = tree;
                }
                const stopTarget = await inspectRemovalTarget(branch, ctx, operationSignal);
                if (
                  stopTarget.assignment.id !== current.assignment.id ||
                  stopTarget.checkoutPath !== current.checkoutPath ||
                  stopTarget.checkedOutBranch !== sourceBranch ||
                  stopTarget.sourceCheckoutPath !== targetPath
                )
                  return {
                    kind: "tool-result",
                    result: completionRefusal("completion_evidence_superseded"),
                  };
                assertCandidateLeadUnchanged(current, stopTarget);
                const finalEligibility = await currentExecutionEligibility(stopTarget);
                if (finalEligibility)
                  return {
                    kind: "tool-result",
                    result: completionRefusal(finalEligibility),
                  };
                assertExpectedTargetHead(await readTargetHead(targetPath));
                if (stopTarget.liveLead)
                  await stopExecution(
                    stopTarget.assignment.id,
                    stopTarget.liveLead,
                    ctx,
                    operationSignal,
                    heldLocks,
                  );
                await clean(targetPath);
                await clean(current.checkoutPath);
                const currentSource = await output(current.checkoutPath, ["rev-parse", "HEAD"]);
                const currentSourceBranch = await output(current.checkoutPath, [
                  "symbolic-ref",
                  "--short",
                  "HEAD",
                ]).catch(() => "");
                if (
                  currentSource !== expectedHead ||
                  currentSourceBranch !== sourceBranch ||
                  (await output(current.checkoutPath, [
                    "show-ref",
                    "--verify",
                    "--hash",
                    `refs/heads/${sourceBranch}`,
                  ])) !== expectedHead
                )
                  throw new Error("Accepted source branch or SHA changed before integration");
                const currentTarget = await readTargetHead(targetPath);
                if (
                  currentTarget !== preStopTarget &&
                  (await ancestry(expectedHead, currentTarget))
                ) {
                  if (!(await verifyPreviouslyIntegratedMerges(currentTarget)))
                    return {
                      kind: "blocked",
                      targetHead: currentTarget,
                      targetBranch,
                      integrated: true,
                      reason: "already_integrated_divergent_merge_unverified",
                    };
                  return {
                    kind: "integrated",
                    targetHead: currentTarget,
                    targetBranch,
                    alreadyIntegrated: true as const,
                  };
                }
                assertExpectedTargetHead(currentTarget);
                if (!preStopFastForward && !permission().allowDivergence)
                  return {
                    kind: "tool-result",
                    result: {
                      content: [
                        {
                          type: "text" as const,
                          text: `Branch ${branch} needs to incorporate target ${targetBranch} at ${currentTarget}.`,
                        },
                      ],
                      details: {
                        ok: false,
                        action: "merge",
                        branch,
                        target_branch: targetBranch,
                        source_head: expectedHead,
                        target_head: currentTarget,
                        status: "needs_update",
                        integrated: false,
                        checkout_removed: false,
                        assignment_retired: false,
                      },
                    },
                  };
                if (!permission().enabled || (!preStopFastForward && !permission().allowDivergence))
                  throw new Error("Manager local merge permission was revoked");
                let mergeError: string | undefined;
                const merged = await runGit(targetPath, [
                  "merge",
                  ...(preStopFastForward ? ["--ff-only"] : ["--no-ff", "--no-edit", "-s", "ort"]),
                  "--no-autostash",
                  "--no-overwrite-ignore",
                  expectedHead,
                ]).catch((error) => {
                  mergeError = error instanceof Error ? error.message : String(error);
                  return {
                    code: -1,
                    killed: true,
                    stdout: "",
                    stderr: mergeError,
                  };
                });
                const interrupted = merged.killed === true || operationSignal?.aborted === true;
                const observed = await host.pi.exec("git", ["rev-parse", "HEAD"], {
                  cwd: targetPath,
                  timeout: 10_000,
                });
                const index = await host.pi.exec("git", ["ls-files", "--unmerged"], {
                  cwd: targetPath,
                  timeout: 10_000,
                });
                const status = await host.pi.exec(
                  "git",
                  ["status", "--porcelain=v1", "--untracked-files=all"],
                  { cwd: targetPath, timeout: 10_000 },
                );
                const containsAccepted = await host.pi.exec(
                  "git",
                  ["merge-base", "--is-ancestor", expectedHead, "HEAD"],
                  { cwd: targetPath, timeout: 10_000 },
                );
                const parents = !preStopFastForward
                  ? await host.pi.exec("git", ["show", "-s", "--format=%P", "HEAD"], {
                      cwd: targetPath,
                      timeout: 10_000,
                    })
                  : undefined;
                const mergedTree = !preStopFastForward
                  ? await host.pi.exec("git", ["rev-parse", "HEAD^{tree}"], {
                      cwd: targetPath,
                      timeout: 10_000,
                    })
                  : undefined;
                const containsOriginalTarget = !preStopFastForward
                  ? await host.pi.exec(
                      "git",
                      ["merge-base", "--is-ancestor", preStopTarget, "HEAD"],
                      { cwd: targetPath, timeout: 10_000 },
                    )
                  : undefined;
                const observedBranch = await host.pi.exec(
                  "git",
                  ["symbolic-ref", "--quiet", "HEAD"],
                  { cwd: targetPath, timeout: 10_000 },
                );
                const operationStates: string[] = [];
                let stateUnknown = false;
                for (const state of [
                  "MERGE_HEAD",
                  "REBASE_HEAD",
                  "CHERRY_PICK_HEAD",
                  "rebase-merge",
                  "rebase-apply",
                ]) {
                  const path = await host.pi.exec("git", ["rev-parse", "--git-path", state], {
                    cwd: targetPath,
                    timeout: 10_000,
                  });
                  if (path.code !== 0 || path.killed) {
                    stateUnknown = true;
                    continue;
                  }
                  try {
                    statSync(resolve(targetPath, String(path.stdout ?? "").trim()));
                    operationStates.push(state);
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") stateUnknown = true;
                  }
                }
                const observedHead =
                  observed.code === 0 && !observed.killed
                    ? String(observed.stdout ?? "").trim()
                    : "";
                const integrationVerified =
                  !!observedHead &&
                  containsAccepted.code === 0 &&
                  !containsAccepted.killed &&
                  observedBranch.code === 0 &&
                  !observedBranch.killed &&
                  !observedBranch.stderr?.trim() &&
                  String(observedBranch.stdout ?? "").trim() === targetRef;
                const gitStateClean =
                  status.code === 0 &&
                  !status.killed &&
                  !status.stderr?.trim() &&
                  !status.stdout?.trim() &&
                  index.code === 0 &&
                  !index.killed &&
                  !index.stdout?.trim() &&
                  !stateUnknown &&
                  operationStates.length === 0;
                const divergentVerified =
                  preStopFastForward ||
                  (!!parents &&
                    parents.code === 0 &&
                    !parents.killed &&
                    String(parents.stdout ?? "").trim() === `${preStopTarget} ${expectedHead}` &&
                    !!mergedTree &&
                    mergedTree.code === 0 &&
                    !mergedTree.killed &&
                    String(mergedTree.stdout ?? "").trim() === expectedMergeTree &&
                    containsOriginalTarget?.code === 0 &&
                    !containsOriginalTarget.killed);
                if (
                  !integrationVerified ||
                  !gitStateClean ||
                  !divergentVerified ||
                  (merged.code !== 0 && !interrupted)
                )
                  return {
                    kind: "blocked",
                    targetHead: observedHead || currentTarget,
                    targetBranch,
                    integrated: integrationVerified,
                    reason: !integrationVerified
                      ? "accepted_revision_not_verified_after_merge"
                      : !divergentVerified
                        ? "divergent_merge_verification_failed"
                        : `git_state_after_merge:${stateUnknown ? "unknown" : operationStates.join(",") || (index.stdout?.trim() ? "unmerged_index" : status.stdout?.trim() ? "dirty_worktree" : mergeError || merged.stderr || "merge_failed")}`,
                  };
                return {
                  kind: "integrated",
                  targetHead: observedHead,
                  targetBranch,
                  alreadyIntegrated: false as const,
                };
              } finally {
                lease.release();
              }
            },
            operationSignal,
          ),
        ),
    );
    if (integration.kind === "blocked")
      return {
        content: [
          {
            type: "text" as const,
            text: "Git integration did not reach a verified clean state; inspect the primary checkout before retrying.",
          },
        ],
        details: {
          ok: false,
          action: "merge",
          branch,
          target_branch: integration.targetBranch,
          source_head: expectedHead,
          target_head: integration.targetHead,
          status: "blocked",
          integrated: integration.integrated,
          checkout_removed: false,
          assignment_retired: false,
          reason: integration.reason,
        },
      };
    if (integration.kind === "tool-result") return integration.result;
    if (!permission().enabled)
      return {
        content: [
          {
            type: "text" as const,
            text: `Integrated ${branch} at ${expectedHead}; cleanup is pending because permission was revoked.`,
          },
        ],
        details: {
          ok: false,
          action: "merge",
          branch,
          target_branch: integration.targetBranch,
          source_head: expectedHead,
          source_branch: sourceBranch,
          target_head: integration.targetHead,
          status: "cleanup_pending",
          integrated: true,
          checkout_removed: false,
          assignment_retired: false,
          reason: "merge_permission_revoked_before_cleanup",
        },
      };
    try {
      const removed = await removeWorktree(branch, ctx, operationSignal, {
        integration: {
          assignmentId: candidate.assignment.id,
          sourceHead: expectedHead,
          targetPath,
          targetBranch: integration.targetBranch,
        },
      });
      const d = removed.details as Record<string, unknown>;
      const complete = d.checkout_removed === true && d.assignment_retired === true;
      return {
        content: [
          {
            type: "text" as const,
            text: complete
              ? `Integrated ${branch} at ${expectedHead}; checkout removed and assignment retired.`
              : `Integrated ${branch} at ${expectedHead}; automatic cleanup remains pending.`,
          },
        ],
        details: {
          ok: complete,
          action: "merge",
          branch,
          target_branch: integration.targetBranch,
          source_head: expectedHead,
          source_branch: sourceBranch,
          target_head: integration.targetHead,
          status: complete ? "complete" : "cleanup_pending",
          integrated: true,
          checkout_removed: d.checkout_removed === true,
          assignment_retired: d.assignment_retired === true,
          ...(!complete ? { reason: "guarded_cleanup_incomplete" } : {}),
        },
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Integrated ${branch} at ${expectedHead}; automatic cleanup remains pending: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        details: {
          ok: false,
          action: "merge",
          branch,
          target_branch: integration.targetBranch,
          source_head: expectedHead,
          source_branch: sourceBranch,
          target_head: integration.targetHead,
          status: "cleanup_pending",
          integrated: true,
          checkout_removed: false,
          assignment_retired: false,
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };
  const activateProjectLeadLocked = async (
    operation: ProjectLeadActivation,
    ctx: ExtensionContext,
    signal?: AbortSignal,
    admissionClaim?: ProcessLockClaim,
    defaultBase?: { head: string; checkoutPath: string },
  ) => {
    let resumeMessageId: string | undefined;
    let resumeMessageQueued = false;
    let resumeMessageQueueAttempted = false;
    let evidenceRetained = false;
    const operationName = operation.action === "resume" ? "resume_work" : "delegate_work";
    const manager = await currentManager(ctx);
    if (
      !manager ||
      !leadRuntime.managerLease ||
      !sameManagerDescriptor(manager, leadRuntime.managerLease.descriptor)
    )
      throw new Error("Manager lease is no longer active");
    const core = manager.nativeIdentity;
    const native = coreAdmissionRuntime(manager);
    if (!admissionClaim || !coordinatorAdmissionClaimIsCurrent(admissionClaim, undefined, native))
      throw new Error("Coordinator admission claim is not current");
    if (core && (operation.action !== "delegate" || !host.launchCoreAssignedLead))
      throw new Error("Core supports fresh project delegation only");
    const primaryWorkspaceId = core ? undefined : requireHerdrManagerPlacement(manager).workspaceId;
    const primaryScope = () =>
      core
        ? gitManagerRepositoryScope(pi, ctx.cwd, signal)
        : localRepositoryScope(pi, ctx, primaryWorkspaceId!, signal);
    const localScope = await primaryScope();
    if (
      !localScope.isPrimary ||
      localScope.repoKey !== manager.repoKey ||
      (core && localScope.canonicalRepoKey !== manager.canonicalRepoKey)
    )
      throw new Error("Manager checkout is not the verified primary checkout");
    const runtime = supervisionRuntime();
    const verifyManagerAuthority = (before: string) => {
      const currentLease = host.managerLease();
      const liveManager = readManagerDescriptor(runtime, manager.canonicalRepoKey);
      if (
        host.activeRole() !== "manager" ||
        host.leadRuntime.roleSuspended ||
        ctx.sessionManager.getSessionId() !== manager.piSessionId ||
        !currentLease ||
        !host.sameManagerDescriptor(currentLease.descriptor, manager) ||
        currentLease.descriptor.leaseId !== manager.leaseId ||
        !liveManager ||
        !host.sameManagerDescriptor(liveManager, manager)
      )
        throw new Error("Manager authority changed before " + before);
    };
    const branch = operation.branch;
    const agentDir = resolve(getAgentDir());
    const topology = core
      ? { worktrees: [] }
      : await runHerdr(pi, ctx, ["worktree", "list", "--cwd", localScope.checkoutPath], { signal });
    if (
      !core &&
      (topology?.source?.repo_key !== manager.repoKey || !Array.isArray(topology?.worktrees))
    )
      throw new Error("Herdr worktree topology is not authoritative during project activation");
    const existing = readProjectAssignment(runtime, manager.repoKey, branch);
    const assertRequestedDefinition = (assignment: ProjectAssignment | undefined) => {
      if (operation.action !== "resume" || !assignment) return;
      const saved = assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME;
      if (operation.definition !== undefined && operation.definition !== saved)
        throw new Error(`Assigned Lead uses definition ${saved}`);
    };
    assertRequestedDefinition(existing);
    const reconcile = !core && (operation.action === "resume" || !!existing);
    if (reconcile) {
      await host.reconcileProjectAssignments(
        ctx,
        manager.repoKey,
        primaryWorkspaceId!,
        typeof topology.source.source_checkout_path === "string"
          ? topology.source.source_checkout_path
          : "",
        true,
        branch,
      );
    }
    let currentAssignment = reconcile
      ? readProjectAssignment(runtime, manager.repoKey, branch)
      : existing;
    if (currentAssignment && currentAssignment.repoKey !== manager.repoKey)
      throw new Error("Project assignment belongs to another repository");
    const assertAssignedGitCheckout = async (checkout: string) => {
      const [common, branchResult] = await Promise.all([
        pi.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
          cwd: checkout,
          signal,
          timeout: 10_000,
        }),
        pi.exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
          cwd: checkout,
          signal,
          timeout: 10_000,
        }),
      ]);
      if (
        common.code !== 0 ||
        common.killed ||
        common.stderr?.trim() ||
        branchResult.code !== 0 ||
        branchResult.killed ||
        branchResult.stderr?.trim() ||
        !isAbsolute(String(common.stdout ?? "").trim()) ||
        !sameDirectory(String(common.stdout).trim(), manager.repoKey) ||
        String(branchResult.stdout ?? "").trim() !== branch
      )
        throw new Error("Herdr checkout does not match the assigned repository and branch");
    };
    const withCoreAssignmentAuthority = <T>(assignment: ProjectAssignment, perform: () => T) =>
      withProjectAssignmentAuthority(() => {
        signal?.throwIfAborted();
        if (!coordinatorAdmissionClaimIsCurrent(admissionClaim, undefined, native))
          throw new Error("Coordinator admission changed");
        verifyManagerAuthority("Core Coordinator dispatch, settlement or handoff");
        if (!isDeepStrictEqual(readProjectAssignment(runtime, manager.repoKey, branch), assignment))
          throw new Error(
            "Project assignment changed before Core Coordinator settlement or handoff",
          );
        return perform();
      });
    if (operation.action === "delegate" && currentAssignment) {
      if (core) {
        const assignment = currentAssignment;
        const retained = readCoordinatorStartupRecord(runtime, assignment.id);
        const definition = assignment.definition ?? MANAGED_LEAD_DEFINITION_NAME;
        const checkout = assignment.checkoutPath;
        const sessionFile = assignment.piSessionFile;
        const unresolved = (reason: string): never => {
          throw new Error(
            `Core assignment already exists; ${reason}. No Lead was launched and no task was sent.`,
          );
        };
        if (
          !checkout ||
          !sessionFile ||
          (operation.definition !== undefined && operation.definition !== definition)
        )
          return unresolved("exact Lead checkout, saved session or definition was not verified");
        if (
          retained &&
          (retained.version !== 2 ||
            retained.phase !== "claimed" ||
            retained.role !== "assigned-lead" ||
            retained.core?.leaseId !== manager.leaseId ||
            retained.canonicalRepoKey !== manager.canonicalRepoKey ||
            retained.assignmentRepoKey !== assignment.repoKey ||
            retained.branch !== assignment.branch ||
            retained.checkoutPath !== checkout ||
            retained.sessionFile !== sessionFile ||
            retained.definition !== definition)
        )
          return unresolved(
            "retained startup does not match the exact assignment and current Manager lease",
          );
        const scope = await gitRepositoryScope(pi, checkout, signal);
        if (
          scope.isPrimary ||
          scope.checkoutPath !== checkout ||
          scope.canonicalRepoKey !== manager.canonicalRepoKey
        )
          return unresolved("Lead checkout is not the exact linked Git checkout");
        await assertAssignedGitCheckout(checkout);
        const state = readLeadCoordinationState(runtime, assignment.id);
        const withAuthority = <T>(perform: () => T) =>
          withCoreAssignmentAuthority(assignment, perform);
        const ready = retained
          ? await host.settleCoreAssignedLead?.(ctx, runtime, retained, {
              build: HERDSMAN_BUILD,
              signal,
              withAuthority,
            })
          : state?.startupAttestation?.launchId &&
            (await host.observeCoreAssignedLead?.(assignment, signal));
        if (!ready) return unresolved("exact live Lead readiness could not be verified");
        return withAuthority(() => {
          if (
            readCoordinatorStartupRecord(runtime, assignment.id) ||
            !isDeepStrictEqual(readLeadCoordinationState(runtime, assignment.id), state)
          )
            return unresolved("Lead startup evidence changed before checking delivery");
          let delivered = false;
          try {
            if (realpathSync.native(sessionFile) !== sessionFile)
              throw new Error("Saved Lead session path is not canonical");
            const fd = openSync(
              sessionFile,
              constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
            );
            try {
              if (!fstatSync(fd).isFile())
                throw new Error("Saved Lead session is not a regular file");
              const [header, ...entries] = parseSessionEntries(readFileSync(fd, "utf8"));
              if (
                header?.type === "session" &&
                header.version === CURRENT_SESSION_VERSION &&
                header.id === assignment.id &&
                header.cwd === checkout &&
                !entries.some((entry) => entry.type === "session")
              ) {
                verifyAssignedLeadDefinition(
                  readCoordinatorDefinitionBinding(entries, assignment.id),
                  definition,
                  true,
                );
                delivered = coordinationMessageDelivered(
                  {
                    kind: "project_assignment",
                    id: assignment.id,
                    leaseId: manager.leaseId,
                    fromSessionId: manager.piSessionId,
                    toSessionId: assignment.id,
                    leadSessionId: assignment.id,
                    branch: assignment.branch,
                  },
                  assignment.id,
                  entries.filter(
                    (entry) =>
                      entry.type === "custom_message" &&
                      (entry.details as { toSessionId?: unknown } | undefined)?.toSessionId ===
                        assignment.id,
                  ),
                );
              }
            } finally {
              closeSync(fd);
            }
          } catch {
            // Unreadable or mismatched history cannot distinguish unsent from previously delivered.
          }
          return {
            content: [
              {
                type: "text" as const,
                text: delivered
                  ? "Lead startup verified and the existing assignment message is persisted in its Pi session. Task acceptance is not verified; this call did not send the requested task or launch a Lead."
                  : "Lead startup verified, but the exact persisted assignment receipt is missing or unverifiable in the saved Lead session. Handoff remains unresolved; do not retry publication. This call did not send the requested task or launch a Lead.",
              },
            ],
            details: {
              ok: delivered,
              action: "delegate",
              session: assignment.id,
              branch,
              checkout,
              status: delivered ? "assignment_persisted" : "handoff_incomplete",
            },
          };
        });
      }
      throw new Error(`Work already exists on ${branch}; resume it with resume_work.`);
    }
    if (operation.action === "resume" && !currentAssignment)
      throw new Error(
        `No existing work was found on ${branch}; start it with delegate_work and a task.`,
      );
    const name =
      operation.action === "resume"
        ? (currentAssignment!.definition ?? MANAGED_LEAD_DEFINITION_NAME)
        : (operation.definition ?? MANAGED_LEAD_DEFINITION_NAME);
    assertRequestedDefinition(currentAssignment);
    const presentationTask =
      operation.action === "resume" ? projectTaskSummary(currentAssignment!.text) : undefined;
    const id = operation.action === "resume" ? currentAssignment!.id : operation.id;
    let resumeSenderEnvironment: SenderEnvironment | undefined;
    const resumeRecord = (
      text: string,
      resultBindings: readonly import("../storage.ts").ResultBinding[],
      createdAt: number,
    ): ChiefMessageRecord => ({
      version: 2,
      build: HERDSMAN_BUILD,
      messagingProtocol: MESSAGING_PROTOCOL,
      exactBuildRequired: true,
      id: resumeMessageId!,
      leaseId: manager.leaseId,
      kind: "manager_message",
      fromSessionId: manager.piSessionId,
      toSessionId: id,
      leadSessionId: id,
      branch: currentAssignment!.branch,
      text,
      ...(resumeSenderEnvironment ? { senderEnvironment: resumeSenderEnvironment } : {}),
      ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
      createdAt,
    });
    let preparedResumeMessage: Awaited<ReturnType<typeof prepareCoordinationInput>> | undefined;
    let resumeEvidenceScope: Awaited<ReturnType<ManagerEvidence>> | undefined;
    const prepareResumeHandoff = async () => {
      if (operation.action !== "resume") return;
      await withProjectAssignmentLock(manager.repoKey, branch, assertResumePlacement, signal);
      resumeSenderEnvironment = await captureSenderEnvironment(host.pi, ctx);
      resumeMessageId ??= randomUUID();
      try {
        const handoff = await prepareStaffHandoffEvidence(
          ctx,
          operation.message,
          operation.files,
          operation.retain === true,
          "resume_work",
          currentAssignment!,
          undefined,
          () => {
            evidenceRetained = true;
          },
          (current) => {
            if (current.definition !== currentAssignment!.definition)
              throw new Error("Project assignment definition changed before evidence retention");
            if (placement?.status === "matched") assertResumeSession(current, placement.path);
          },
        );
        resumeEvidenceScope = handoff.evidenceScope;
        preparedResumeMessage = await prepareCoordinationInput(
          ctx,
          operation.message,
          handoff.files,
          "resume_work",
          "Message",
          (candidate, resultBindings) => resumeRecord(candidate, resultBindings, Date.now()),
        );
      } catch (error) {
        if (!evidenceRetained) throw error;
        return {
          content: [
            {
              type: "text" as const,
              text: `Required evidence was retained, but the resume instruction was not prepared, queued, or recovered. ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            action: "resume",
            branch,
            session: id,
            message_queued: false,
            recovery_verified: false,
            evidence_retained: true,
            status: "handoff_incomplete",
          },
        };
      }
    };
    const queueResumeHandoff = async (
      includeAssignment: boolean,
      verifyDelivery?: () => Promise<void>,
    ) => {
      if (operation.action !== "resume" || !preparedResumeMessage)
        throw new Error("Resume handoff was not prepared");
      const prepared = preparedResumeMessage;
      const createdAt = Date.now();
      try {
        // Publish the triggering instruction first so an inbox drain racing
        // the assignment write cannot start a turn with stale task context.
        const publish = () => {
          resumeMessageQueueAttempted = true;
          writeChiefMessage(resumeRecord(prepared.text, prepared.resultBindings, createdAt + 1));
          if (includeAssignment)
            writeChiefMessage({
              version: 2,
              build: HERDSMAN_BUILD,
              messagingProtocol: MESSAGING_PROTOCOL,
              exactBuildRequired: true,
              id,
              leaseId: manager.leaseId,
              kind: "project_assignment",
              fromSessionId: manager.piSessionId,
              toSessionId: id,
              leadSessionId: id,
              branch: currentAssignment!.branch,
              text: "Project assignment ready.",
              ...(resumeSenderEnvironment ? { senderEnvironment: resumeSenderEnvironment } : {}),
              createdAt,
            });
        };
        const verifyAndPublish = () =>
          withProjectAssignmentLock(
            manager.repoKey,
            branch,
            async () => {
              await assertResumePlacement();
              await verifyDelivery?.();
              resumeEvidenceScope?.verify();
              publish();
            },
            signal,
          );
        if (resumeEvidenceScope) await resumeEvidenceScope.revalidate(verifyAndPublish);
        else await verifyAndPublish();
      } catch (error) {
        if (!resumeMessageQueueAttempted) throw error;
        throw new Error(
          `Resume instruction enqueue could not be confirmed for Lead ${id}; do not resend until inspecting its inbox. ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      resumeMessageQueued = true;
    };
    const live = operation.action === "resume" ? await liveAgent(ctx, currentAssignment!.id) : [];
    if (live.length > 1) throw new Error(`Assignment ${id} has ambiguous live Lead identity`);
    const runningLead =
      live.length === 1 && !readCoordinatorStartupRecord(runtime, id) ? live[0] : undefined;
    let savedSessionCwd: string | undefined;
    let resumeSessionPath = currentAssignment?.piSessionFile;
    if (operation.action === "resume") {
      if (!resumeSessionPath) {
        const branchCheckouts = topology.worktrees.filter(
          (worktree: HerdrRecord) =>
            worktree.is_linked_worktree === true && worktree.branch === branch,
        );
        const checkout =
          currentAssignment!.checkoutPath ??
          (branchCheckouts.length === 1 ? branchCheckouts[0].path : undefined);
        if (typeof checkout === "string") {
          resumeSessionPath = SessionManager.findById(
            canonicalCwd(checkout),
            id,
            coordinatorSessionDirectory(checkout, agentDir),
          );
        }
        if (runningLead) {
          const observedPath = host.supervisedSessionFile(runningLead, id);
          if (
            resumeSessionPath &&
            observedPath &&
            !sameObservedSessionPath(resumeSessionPath, observedPath)
          )
            throw new Error("Running Lead session conflicts with native Pi session discovery");
          resumeSessionPath ??= observedPath;
        }
      }
      if (resumeSessionPath) {
        try {
          savedSessionCwd = openAssignedSession(currentAssignment!, resumeSessionPath).getCwd();
          resumeSessionPath = realpathSync(resumeSessionPath);
        } catch (error) {
          throw new Error(
            `Saved Lead session restoration failed for ${id}: session history is unavailable or unreadable; existing work was preserved. ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    const placement =
      operation.action === "resume"
        ? resolveAssignmentCheckout(currentAssignment!, topology.worktrees, savedSessionCwd)
        : undefined;
    if (placement && placement.status !== "matched")
      throw new Error(
        `Assigned checkout could not be verified: ${placement.reason}; existing work was preserved.`,
      );
    if (
      !resumeSessionPath &&
      operation.action === "resume" &&
      name !== MANAGED_LEAD_DEFINITION_NAME
    )
      throw new Error(
        "Named Lead session binding is not recoverable on disk; verify its original Pi session directory before retrying. Existing work was preserved.",
      );
    const persistResumeSession = async (revalidateLive?: (path: string) => Promise<void>) => {
      const path = resumeSessionPath;
      if (!path || placement?.status !== "matched" || currentAssignment!.piSessionFile) return;
      currentAssignment = await persistLeadSessionFile(
        currentAssignment!,
        path,
        placement.path,
        async () => {
          if (revalidateLive) await revalidateLive(path);
          const fresh = await currentManager(ctx);
          if (!fresh || !sameManagerDescriptor(fresh, manager))
            throw new Error("Manager changed before recording the saved Lead session");
        },
        () => verifyManagerAuthority("recording the saved Lead session"),
        signal,
      );
    };
    if (!runningLead) await persistResumeSession();
    if (currentAssignment && operation.action === "resume") {
      const migrated = await migrateProjectAssignmentEvidenceAfter(
        runtime,
        currentAssignment,
        signal,
      );
      if (!migrated) throw new Error("Project assignment changed during resume");
      currentAssignment = migrated;
    }
    const branchWorktrees =
      operation.action === "resume"
        ? [placement!.worktree]
        : topology.worktrees.filter((worktree: any) => worktree?.branch === branch);
    const assertResumeSession = (latest: ProjectAssignment, checkout: string) => {
      if (!resumeSessionPath && !latest.piSessionFile) return;
      if (
        !resumeSessionPath ||
        !latest.piSessionFile ||
        !sameObservedSessionPath(latest.piSessionFile, resumeSessionPath)
      )
        throw new Error("Saved Lead session reference changed during resume handoff");
      if (!sameDirectory(openAssignedSession(latest, resumeSessionPath).getCwd(), checkout))
        throw new Error("Saved Lead session checkout changed during resume handoff");
    };
    const assertResumePlacement = async () => {
      if (operation.action !== "resume" || !placement) return;
      const latest = readProjectAssignment(runtime, manager.repoKey, branch);
      if (
        !latest ||
        latest.id !== currentAssignment!.id ||
        latest.branch !== currentAssignment!.branch ||
        latest.definition !== currentAssignment!.definition
      )
        throw new Error("Project assignment checkout changed during resume handoff");
      const currentTopology = await runHerdr(
        pi,
        ctx,
        ["worktree", "list", "--cwd", localScope.checkoutPath],
        { signal },
      );
      if (
        currentTopology?.source?.repo_key !== manager.repoKey ||
        !Array.isArray(currentTopology?.worktrees)
      )
        throw new Error(
          "Herdr worktree topology is not authoritative during resume handoff revalidation",
        );
      const currentPlacement = resolveAssignmentCheckout(
        latest,
        currentTopology.worktrees,
        savedSessionCwd,
      );
      if (
        currentPlacement.status !== "matched" ||
        !sameDirectory(currentPlacement.path, placement.path)
      )
        throw new Error("Assigned checkout placement changed during resume handoff");
      assertResumeSession(latest, currentPlacement.path);
    };
    if (branchWorktrees.length > 1)
      throw new Error(`Multiple Herdr worktrees match branch ${branch}`);
    if (runningLead) {
      if (readCoordinatorStartupRecord(runtime, id))
        throw new Error("Lead startup attempt changed during project activation");
      const state = readLeadCoordinationState(runtime, id);
      requireCompatibleBuild(HERDSMAN_BUILD, state?.build, operationName, `Lead ${id}`);
      if (
        !branchWorktrees[0]?.open_workspace_id ||
        runningLead.workspace_id !== branchWorktrees[0].open_workspace_id ||
        !state ||
        (state.role ?? "lead") !== "lead" ||
        state.piSessionId !== id ||
        scanAgentStates().states.some(({ state }) => state.piSessionId === id)
      )
        throw new Error(
          `Lead session ${id} has conflicting placement or role; work was preserved.`,
        );
      const fresh = await currentManager(ctx);
      if (!fresh || !sameManagerDescriptor(fresh, manager))
        throw new Error("Manager changed during project activation");
      const latestState = readLeadCoordinationState(runtime, id);
      requireCompatibleBuild(HERDSMAN_BUILD, latestState?.build, operationName, `Lead ${id}`);
      if (
        resumeSessionPath &&
        !matchesExpectedSession(runningLead.agent_session, { id, path: resumeSessionPath })
      )
        throw new Error("Running Lead session conflicts with the exact saved session file");
      const stillAssigned = readProjectAssignment(runtime, manager.repoKey, branch);
      if (!stillAssigned || stillAssigned.id !== id)
        throw new Error("Project assignment changed during Lead activation");
      const current = await currentManager(ctx);
      if (!current || !sameManagerDescriptor(current, manager))
        throw new Error("Manager changed during project activation");
      await persistResumeSession(async (path) => {
        const candidates = await liveAgent(ctx, id);
        if (
          candidates.length !== 1 ||
          candidates[0].workspace_id !== runningLead.workspace_id ||
          candidates[0].tab_id !== runningLead.tab_id ||
          candidates[0].pane_id !== runningLead.pane_id ||
          !matchesExpectedSession(candidates[0].agent_session, { id, path }) ||
          readCoordinatorStartupRecord(runtime, id)
        )
          throw new Error("Running Lead changed before recording the saved session");
      });
      const partial = await prepareResumeHandoff();
      if (partial) return partial;
      try {
        const postPrepareManager = await currentManager(ctx);
        const postPrepareAssignment = readProjectAssignment(runtime, manager.repoKey, branch);
        const postPrepareLive = await liveAgent(ctx, id);
        if (
          !postPrepareManager ||
          !sameManagerDescriptor(postPrepareManager, manager) ||
          !postPrepareAssignment ||
          postPrepareAssignment.id !== id ||
          postPrepareLive.length !== 1 ||
          postPrepareLive[0].workspace_id !== branchWorktrees[0]?.open_workspace_id
        )
          throw new Error(
            "Manager, assignment, or running Lead changed during resume handoff preparation",
          );
        await assertResumePlacement();
        await queueResumeHandoff(false);
      } catch (error) {
        if (!evidenceRetained) throw error;
        const uncertain = resumeMessageQueueAttempted;
        return {
          content: [
            {
              type: "text" as const,
              text: `${uncertain ? "Resume instruction enqueue could not be confirmed; inspect the exact Lead inbox before retrying." : "The resume instruction was not queued."} Required evidence was retained. ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            action: "resume",
            branch,
            session: id,
            ...(uncertain ? { enqueue_uncertain: true } : { message_queued: false }),
            recovery_verified: false,
            evidence_retained: true,
            status: uncertain ? "enqueue_unconfirmed" : "handoff_incomplete",
          },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Work on ${branch} is already running in Lead ${id}. The resume instruction was queued for delivery; no relaunch occurred. Do not resend the same instruction with message_staff. Queueing does not confirm delivery.`,
          },
        ],
        details: {
          ok: true,
          action: "resume",
          branch,
          session: id,
          status: "active",
          already_running: true,
          message_queued: true,
          message_id: resumeMessageId,
          ...(operation.action === "resume" && operation.retain === true
            ? { evidence_retained: true }
            : {}),
          ...(presentationTask ? { presentation_task: presentationTask } : {}),
        },
      };
    }
    if (operation.action === "delegate" && branchWorktrees.length && operation.base)
      throw new Error("base applies only when Herdsman creates a new worktree");
    const assertUnoccupied = async (workspaceId: string) => {
      const inventory = await herdrSessionSnapshot(pi, ctx, signal);
      const managed = new Set(scanAgentStates().states.map(({ state }) => state.piSessionId));
      const occupants = listPeerLeadRecords().filter(
        (presence) =>
          presence.socket === process.env.HERDR_SOCKET_PATH && presence.workspaceId === workspaceId,
      );
      const leads = inventory.agents.flatMap((agent: HerdrRecord) => {
        if (!isPiAgent(agent) || agent.workspace_id !== workspaceId) return [];
        const savedId = herdrSessionId(agent);
        const claimed = occupants.filter((presence) => presence.paneId === agent.pane_id);
        if (claimed.length) {
          const presence = claimed[0]!;
          if (
            claimed.length !== 1 ||
            !coordinatorPresenceState(presence) ||
            !matchesCoordinatorObservation(agent, {
              ...presence,
              piSessionFile: presence.expectedSessionPath,
            })
          )
            throw new Error("Branch workspace contains conflicting Lead identity evidence.");
          return (presence.role ?? "lead") === "lead" &&
            presence.piSessionId !== id &&
            !managed.has(presence.piSessionId)
            ? [presence.piSessionId]
            : [];
        }
        if (!savedId) {
          const assignmentPath =
            operation.action === "resume" ? currentAssignment?.piSessionFile : undefined;
          if (
            assignmentPath &&
            matchesExpectedSession(agent.agent_session, { id, path: assignmentPath })
          )
            return [];
          throw new Error("Branch workspace contains an unverified live Pi session.");
        }
        if (managed.has(savedId) || savedId === id) return [];
        const state = readLeadCoordinationState(supervisionRuntime(), savedId);
        return state && (state.role ?? "lead") === "lead" ? [savedId] : [];
      });
      if (leads.length > 1)
        throw new Error(
          `Branch ${branch} has multiple live Leads; project activation is ambiguous.`,
        );
      if (leads.length)
        throw new Error(
          `Branch ${branch} already has live Lead session ${leads[0]}. Coordinate with that Lead or close it before starting managed work on this branch.`,
        );
      return inventory;
    };
    if (operation.action !== "resume" && branchWorktrees[0]?.open_workspace_id)
      await assertUnoccupied(branchWorktrees[0].open_workspace_id);
    // A retained attempt in the existing workspace can still prove live readiness.
    // Defer the check in that case until reconciliation requires a new process.
    const retainedAtOpenWorkspace =
      operation.action === "resume" &&
      branchWorktrees[0]?.open_workspace_id &&
      readCoordinatorStartupRecord(runtime, id)?.workspaceId ===
        branchWorktrees[0].open_workspace_id;
    if (!retainedAtOpenWorkspace)
      requireCurrentLaunchArtifact(HERDSMAN_BUILD, HERDSMAN_EXTENSION_PATH, operationName);
    let creationBase: string | undefined;
    if (operation.action === "delegate" && branchWorktrees.length === 0) {
      creationBase = operation.base;
      if (core) creationBase ??= await sampleProjectBase(localScope.checkoutPath, signal);
      else if (defaultBase && sameDirectory(defaultBase.checkoutPath, localScope.checkoutPath))
        creationBase ??= defaultBase.head;
      if (creationBase === undefined)
        throw new Error("Default worktree base could not be verified; retry delegation");
      if (!core) requireHerdrPiIntegration(agentDir);
    }
    let assignment: ProjectAssignment;
    const evidenceScope =
      operation.action === "resume"
        ? undefined
        : hasManagerEvidenceSelectors(operation.files ?? [])
          ? await host.managerEvidence?.(ctx, operation.files ?? [])
          : undefined;
    if (operation.action === "resume") assignment = currentAssignment!;
    else {
      const limits = await messageLimits(ctx);
      const suppliedFiles = resolveMessageFiles(
        ctx,
        operation.files,
        "delegate_work",
        evidenceScope?.retained,
        evidenceScope?.roots,
      );
      const projectBrief = persistRequiredEvidenceSnapshot(id, "project-brief.md", operation.task);
      const attachedEvidence = requiredFiles(
        id,
        suppliedFiles,
        evidenceScope?.retained ?? [],
        ctx.cwd,
        "delegate_work",
      );
      const requiredEvidence = [projectBrief, ...attachedEvidence];
      const prepared = prepareMessageInput(
        operation.task,
        attachedEvidence.map<MessageFileInput>((evidence) => {
          if ("result" in evidence) return evidence.result;

          if (!evidence.ref) throw new Error("Required evidence has no semantic reference");

          return {
            kind: "retainedEvidence",
            ref: evidence.ref,
            name: evidence.name,
            path: evidence.path,
            sha256: evidence.sha256,
          };
        }),
        ctx.cwd,
        "delegate_work",
        "Task",
        {
          inlineLimitBytes: limits.inline.bytes,
          mailboxLimitBytes: limits.mailbox.bytes,
          serializedBytes: (candidate, resultBindings) =>
            projectAssignmentBytes({
              version: 2,
              id,
              repoKey: manager.repoKey,
              branch,
              definition: name,
              text: candidate,
              ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
            }),
        },
      );
      const preCreationManager = await currentManager(ctx);
      if (!preCreationManager || !sameManagerDescriptor(preCreationManager, manager))
        throw new Error("Manager changed before project activation");
      assignment = {
        version: 2,
        id,
        repoKey: manager.repoKey,
        canonicalRepoKey: manager.canonicalRepoKey,
        branch,
        definition: name,
        text: prepared.text,
        ...(requiredEvidence.length ? { requiredEvidence } : {}),
        currentEvidenceIds: requiredEvidence.map((evidence) => evidence.id),
        ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings } : {}),
      };
    }
    const promptPaths: string[] = [];
    let coreCheckout: string | undefined;
    let coreStartupUnsettled = false;
    try {
      const currentScope = await primaryScope();
      const current = await currentManager(ctx);
      if (
        !currentScope.isPrimary ||
        currentScope.repoKey !== manager.repoKey ||
        currentScope.checkoutPath !== localScope.checkoutPath ||
        !current ||
        !sameManagerDescriptor(current, manager)
      )
        throw new Error("Manager identity changed before project activation");
      let workspaceId: string | undefined;
      let initialPaneId: string | undefined;
      let initialTabId: string | undefined;
      let cwd: string | undefined;
      let comparisonTarget: string | undefined;
      let comparisonWarning: string | undefined;
      let effectiveProjectTrusted: boolean | undefined;
      let selectedDefinition: ReturnType<typeof resolveDefinition> | undefined;
      const assignedPlacement =
        operation.action === "resume"
          ? resolveAssignmentCheckout(assignment, topology.worktrees, savedSessionCwd)
          : undefined;
      async function resolveComparisonTarget(baseRef: string | undefined) {
        if (!baseRef) return;
        const destinationRef = `refs/heads/${assignment.branch}`;
        try {
          const destination = await pi.exec(
            "git",
            ["for-each-ref", "--format=%(refname)", destinationRef],
            { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
          );
          if (destination.code !== 0 || destination.killed || destination.truncated)
            throw new Error("branch lookup unavailable");
          const branchExists = String(destination.stdout ?? "")
            .split(/\r?\n/u)
            .includes(destinationRef);
          if (!branchExists) {
            const base = await pi.exec(
              "git",
              ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", baseRef],
              { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
            );
            signal?.throwIfAborted();
            if (base.killed || base.truncated)
              throw new Error("comparison base lookup unavailable");
            const ref = String(base.stdout ?? "").trim();
            const refs = ref ? ref.split(/\r?\n/u) : [];
            const shortName = ref.replace(/^refs\/(?:heads|remotes)\//u, "");
            if (
              base.code === 0 &&
              !base.stderr?.trim() &&
              refs.length === 1 &&
              /^refs\/(?:heads|remotes)\/.+$/u.test(ref) &&
              (baseRef === ref || baseRef === shortName) &&
              ref !== destinationRef
            )
              comparisonTarget = ref;
            else if (
              base.code === 0 &&
              !base.stderr?.trim() &&
              !ref &&
              /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(baseRef)
            ) {
              const commit = await pi.exec(
                "git",
                ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
                { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
              );
              signal?.throwIfAborted();
              if (commit.code !== 0 || commit.killed || commit.truncated || commit.stderr?.trim())
                throw new Error("comparison commit lookup unavailable");
              const sha = String(commit.stdout ?? "").trim();
              if (sha === baseRef.toLowerCase()) {
                // ponytail: infer only from exact local branch tips at creation time;
                // Git ancestry alone cannot establish later PR retargeting intent.
                const parents = await pi.exec(
                  "git",
                  ["for-each-ref", `--points-at=${sha}`, "--format=%(refname)", "refs/heads/"],
                  { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
                );
                signal?.throwIfAborted();
                if (
                  parents.code !== 0 ||
                  parents.killed ||
                  parents.truncated ||
                  parents.stderr?.trim()
                )
                  throw new Error("comparison branch lookup unavailable");
                const candidates = String(parents.stdout ?? "")
                  .split(/\r?\n/u)
                  .filter(Boolean);
                if (
                  candidates.length === 1 &&
                  /^refs\/heads\/.+$/u.test(candidates[0]!) &&
                  candidates[0] !== destinationRef
                )
                  comparisonTarget = candidates[0];
              }
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason;
          comparisonWarning = "Could not initialize the branch comparison target.";
        }
      }
      const matchingWorktrees =
        operation.action === "resume"
          ? assignedPlacement?.status === "matched"
            ? [assignedPlacement.worktree]
            : []
          : topology.worktrees.filter((worktree: any) => worktree?.branch === assignment.branch);
      if (matchingWorktrees.length > 1)
        throw new Error(`Multiple Herdr worktrees match assignment branch ${assignment.branch}`);
      if (core && operation.action === "delegate") {
        const inventory = listCoordinatorStartupRecords(runtime);
        if (
          inventory.problems.length ||
          inventory.records.some(
            (record) => record.assignmentRepoKey === manager.repoKey && record.branch === branch,
          )
        )
          throw new Error("Unresolved Coordinator startup blocks Core assignment");
        await resolveComparisonTarget(operation.base);
        const dataRoot = herdsmanDataRoot();
        const root = join(dataRoot, "worktrees");
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const directory = lstatSync(root);
        if (
          !directory.isDirectory() ||
          (directory.mode & 0o077) !== 0 ||
          directory.uid !== process.getuid?.()
        )
          throw new Error("Core project worktree root must be a private owned directory");
        const destination = join(realpathSync.native(root), assignment.id);
        cwd = coreCheckout = (
          await provisionGitWorktree(pi, {
            primaryCheckout: localScope.checkoutPath,
            destination,
            branch,
            base: creationBase!,
            signal,
          })
        ).checkoutPath;
      } else if (matchingWorktrees.length === 1) {
        const worktree = matchingWorktrees[0];
        cwd = worktree?.path;
        if (typeof cwd !== "string" || !cwd)
          throw new Error(`Herdr worktree for branch ${assignment.branch} has no exact path`);
        {
          const opened = await runHerdr(
            pi,
            ctx,
            [
              "worktree",
              "open",
              "--cwd",
              localScope.checkoutPath,
              ...(assignedPlacement?.status === "matched"
                ? ["--path", assignedPlacement.path]
                : ["--branch", assignment.branch]),
              "--no-focus",
            ],
            { signal },
          );
          workspaceId = opened?.workspace?.workspace_id;
          initialPaneId = opened?.root_pane?.pane_id;
          initialTabId = opened?.tab?.tab_id ?? opened?.root_pane?.tab_id;
          cwd = opened?.worktree?.path;
          if (
            assignedPlacement?.status === "matched" &&
            (!opened?.worktree?.path ||
              !sameDirectory(opened.worktree.path, assignedPlacement.path))
          )
            throw new Error("Herdr opened a different checkout than the persisted assignment");
        }
      } else {
        if (operation.action === "resume")
          throw new Error("The existing project checkout is unavailable");
        await resolveComparisonTarget(operation.base);
        const args = [
          "worktree",
          "create",
          "--cwd",
          localScope.checkoutPath,
          "--branch",
          assignment.branch,
          "--no-focus",
        ];
        args.push("--base", creationBase!);
        const created = await runHerdr(pi, ctx, args, {
          signal,
          timeout: 180_000,
        });
        workspaceId = created?.workspace?.workspace_id;
        initialPaneId = created?.root_pane?.pane_id;
        initialTabId = created?.tab?.tab_id;
        cwd = created?.worktree?.path;
        if (created?.worktree?.branch && created.worktree.branch !== assignment.branch)
          throw new Error(
            "Herdr created a worktree on a different branch than the persisted assignment",
          );
      }
      if (!cwd || (!core && (!workspaceId || !initialPaneId || !initialTabId)))
        throw new Error("Integration did not return exact worktree identities");
      if (operation.action === "delegate") {
        await assertAssignedGitCheckout(cwd);
        if (
          !isAbsolute(cwd!) ||
          sameDirectory(cwd!, localScope.checkoutPath) ||
          (!core &&
            (workspaceId === primaryWorkspaceId ||
              !sameDirectory(topology.source.source_checkout_path, localScope.checkoutPath))) ||
          (matchingWorktrees.length === 1 && !sameDirectory(cwd!, matchingWorktrees[0]!.path))
        )
          throw new Error("Herdr checkout is not the verified linked project worktree");
        effectiveProjectTrusted = ctx.isProjectTrusted();
        selectedDefinition = resolveDefinition("lead", name, {
          usage: "assigned-lead",
          ...(effectiveProjectTrusted ? { projectRoot: cwd } : {}),
          onWarning: (message) => notifyDefinitionWarning(ctx, message),
        });
        assignment = { ...assignment, checkoutPath: realpathSync.native(cwd!) };
        const fresh = await currentManager(ctx);
        if (!fresh || !sameManagerDescriptor(fresh, manager))
          throw new Error("Manager changed before project assignment was published");
        const session = reserveCoordinatorSession(
          cwd!,
          coordinatorSessionDirectory(cwd!, agentDir),
          assignment.id,
          name,
        );
        assignment = { ...assignment, piSessionFile: session.path };
        await withProjectAssignmentLock(
          manager.repoKey,
          assignment.branch,
          async () => {
            if (evidenceScope) await evidenceScope.revalidate(() => {});
            await writeProjectAssignmentAfter(
              runtime,
              undefined,
              assignment,
              signal,
              () => {
                verifyManagerAuthority("project assignment was published");
                evidenceScope?.verify();
                evidenceScope?.verifyProvenance();
              },
              host.onProjectAssignmentAuthorityWaitOccupied,
            );
          },
          signal,
        );
      }
      const prepareLaunch = (
        definition: ReturnType<typeof resolveDefinition>,
        projectTrusted: boolean,
      ) => {
        const body = expandAgentBodyFiles(definition.body, [], operationName);
        const effectiveDefinition = body === definition.body ? definition : { ...definition, body };
        if (body) promptPaths.push(...writePrivatePromptSnapshots([body]));
        const configured = configuredModel(effectiveDefinition.frontmatter);
        const inheritedModel = operation.action === "delegate" ? ctx.model : undefined;
        const modelDecision = resolveChildModel({
          configured,
          inherited: inheritedModel
            ? {
                provider: inheritedModel.provider,
                token: modelToken(inheritedModel),
              }
            : undefined,
        });
        const expectedStartupModel =
          !configured && inheritedModel
            ? inheritedStartupModelExpectation(ctx.modelRegistry, inheritedModel)
            : undefined;
        const launchArgs = agentLaunchArgs(effectiveDefinition, {
          ...(body ? { bodyPromptPath: promptPaths.at(-1)! } : {}),
          cwd: cwd!,
          requiredTools: host.leadCoordinationTools,
          approveProject: projectTrusted,
          ...(operation.action === "delegate" ? { inheritedThinking: pi.getThinkingLevel() } : {}),
          modelDecision,
        });
        return { launchArgs, expectedStartupModel };
      };
      const queueAssignment = async (authorize?: (publish: () => void) => void) => {
        const senderEnvironment = await captureSenderEnvironment(host.pi, ctx);
        const publish = () =>
          writeChiefMessage(
            {
              version: 2,
              build: HERDSMAN_BUILD,
              messagingProtocol: MESSAGING_PROTOCOL,
              exactBuildRequired: true,
              id: assignment.id,
              leaseId: manager.leaseId,
              kind: "project_assignment",
              fromSessionId: manager.piSessionId,
              toSessionId: assignment.id,
              leadSessionId: assignment.id,
              branch: assignment.branch,
              text: "Project assignment ready.",
              ...(senderEnvironment ? { senderEnvironment } : {}),
              createdAt: Date.now(),
            },
            runtime,
          );
        if (authorize) authorize(publish);
        else publish();
      };
      const assertManagerCurrent = async () => {
        const fresh = await currentManager(ctx);
        if (!fresh || !sameManagerDescriptor(fresh, manager))
          throw new Error("Manager changed during project activation");
      };
      if (core) {
        await initializeComparisonTarget();
        const projectTrusted = effectiveProjectTrusted!;
        const { launchArgs, expectedStartupModel } = prepareLaunch(
          selectedDefinition!,
          projectTrusted,
        );
        const launchId = randomUUID();
        await assertAssignedGitCheckout(cwd);
        const withAuthority = <T>(perform: () => T) =>
          withCoreAssignmentAuthority(assignment, perform);
        coreStartupUnsettled = true;
        const ready = await host.launchCoreAssignedLead!(
          ctx,
          runtime,
          {
            version: 2,
            role: "assigned-lead",
            phase: "pending",
            launchId,
            sessionId: assignment.id,
            sessionFile: assignment.piSessionFile!,
            definition: name,
            checkoutPath: assignment.checkoutPath!,
            branch,
            canonicalRepoKey: manager.canonicalRepoKey,
            assignmentRepoKey: manager.repoKey,
            core: { owner: core.binding, leaseId: manager.leaseId },
            admission: admissionClaim,
            createdAt: Date.now(),
          },
          {
            agentArgs: launchArgs,
            extensionPath: HERDSMAN_EXTENSION_PATH,
            signal,
            launch: {
              launchId,
              projectTrusted,
              build: HERDSMAN_BUILD,
              ...(expectedStartupModel ? { expectedModel: expectedStartupModel } : {}),
            },
            withAuthority,
          },
        );
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          if (await ready()) {
            coreStartupUnsettled = false;
            try {
              await queueAssignment(withAuthority);
            } catch (error) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `Startup verified for Lead ${assignment.id}, but assignment handoff could not be confirmed. Assignment and checkout retained; do not retry delegation. ${error instanceof Error ? error.message : String(error)}`,
                  },
                ],
                details: {
                  ok: false,
                  action: "delegate",
                  session: assignment.id,
                  branch,
                  checkout: cwd,
                  status: "handoff_incomplete",
                },
              };
            }
            const details = {
              ok: true,
              action: "delegate",
              session: assignment.id,
              branch,
              checkout: cwd,
              status: "ready",
              ...(comparisonWarning ? { comparison_warning: comparisonWarning } : {}),
            };
            return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
          }
          await delay(250, undefined, { signal });
        }
        throw new Error("Core Lead startup is unresolved; do not retry");
      }
      let lead: any;
      // The worktree may have been reopened. Reconcile the attempt at its
      // original placement; use the newly verified workspace for replacement.
      const retained = readCoordinatorStartupRecord(runtime, assignment.id);
      let startup = retained?.version === 2 ? retained : undefined;
      if (
        retained &&
        (retained.role !== "assigned-lead" ||
          retained.canonicalRepoKey !== manager.canonicalRepoKey ||
          retained.assignmentRepoKey !== manager.repoKey ||
          retained.branch !== assignment.branch ||
          (retained.definition !== undefined && retained.definition !== name) ||
          !sameDirectory(retained.checkoutPath, cwd!) ||
          !assignment.piSessionFile ||
          (retained.version === 2 &&
            !sameObservedSessionPath(retained.sessionFile, assignment.piSessionFile)))
      )
        throw new Error("Retained startup attempt does not match the exact Lead assignment");
      const startupFailure = (attempt: CoordinatorStartupRecord) => {
        if (attempt.version === 2 && attempt.phase === "failed")
          throw new Error(
            `Lead startup failed (${attempt.failure.stage}) for session ${assignment.id}: ${attempt.failure.message}. Assignment preserved; inspect pane ${attempt.paneId} before retrying.`,
          );
      };
      const currentStartup = () => {
        if (!startup) return undefined;
        const current = readCoordinatorStartAttempt(runtime, assignment.id);
        if (!current || current.launchId !== startup.launchId)
          throw new Error("Lead startup attempt changed during activation");
        return current;
      };
      let startedLead = false;
      let requireResolvedSession = false;
      const label = `lead-${id.slice(0, 8)}`;
      const expectedName = herdrAgentAlias(workspaceId!, label, id);
      let paneId = initialPaneId;
      let tabId = initialTabId;
      const isCurrentCandidate = (agent: HerdrRecord) =>
        agent.workspace_id === workspaceId &&
        (agent.name === expectedName ||
          (retained && agent.pane_id === retained.paneId) ||
          (isPiAgent(agent) &&
            (herdrSessionId(agent) === assignment.id ||
              (agent.pane_id === initialPaneId && agent.tab_id === initialTabId))));
      async function initializeComparisonTarget() {
        if (!comparisonTarget) return;
        await assertManagerCurrent();
        await assertAssignedGitCheckout(cwd!);
        try {
          const key = `branch.${assignment.branch}.herdsman-base`;
          const existing = await pi.exec(
            "git",
            ["config", "--local", "--no-includes", "--null", "--get-all", key],
            { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
          );
          if (
            existing.code === 1 &&
            !existing.killed &&
            !existing.truncated &&
            !String(existing.stdout ?? "") &&
            !existing.stderr?.trim()
          ) {
            // The project work lock serializes Herdsman operations; external Git edits are not coordinated.
            const written = await pi.exec(
              "git",
              ["config", "--local", "--no-includes", "--add", key, comparisonTarget],
              { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
            );
            if (written.code !== 0 || written.killed || written.truncated || written.stderr?.trim())
              throw new Error("comparison target write failed");
            const readback = await pi.exec(
              "git",
              ["config", "--local", "--no-includes", "--null", "--get-all", key],
              { cwd: localScope.checkoutPath, signal, timeout: 3_000 },
            );
            const values = String(readback.stdout ?? "").split("\0");
            if (
              readback.code !== 0 ||
              readback.killed ||
              readback.truncated ||
              readback.stderr?.trim() ||
              values.length !== 2 ||
              values[0] !== comparisonTarget ||
              values[1] !== ""
            )
              throw new Error("comparison target verification failed");
          } else if (
            existing.code !== 0 ||
            existing.killed ||
            existing.truncated ||
            existing.stderr?.trim() ||
            !String(existing.stdout ?? "")
          ) {
            throw new Error("comparison target lookup failed");
          }
        } catch {
          if (signal?.aborted) throw signal.reason;
          await assertManagerCurrent();
          await assertAssignedGitCheckout(cwd!);
          comparisonWarning = "Could not initialize the branch comparison target.";
        }
      }
      await initializeComparisonTarget();
      const verifyLeadCandidate = (
        candidate: any,
        panes: HerdrRecord[],
        attempt: CoordinatorStartAttempt | undefined,
      ): boolean => {
        const reported = sessionIdentity(candidate?.agent_session);
        if (!reported) return false;
        const resolvedSessionId = herdrSessionId(candidate);
        if (resolvedSessionId && resolvedSessionId !== assignment.id)
          throw new Error("Herdr session identity does not match the Manager assignment");
        if ((requireResolvedSession || startedLead) && !resolvedSessionId) return false;
        if (
          assignment.piSessionFile &&
          !matchesExpectedSession(candidate.agent_session, {
            id: assignment.id,
            path: assignment.piSessionFile,
          })
        )
          throw new Error("Herdr session path conflicts with the exact saved Lead session");
        const state = readLeadCoordinationState(supervisionRuntime(), assignment.id);
        if (state)
          requireCompatibleBuild(
            HERDSMAN_BUILD,
            state.build,
            operationName,
            `Lead ${assignment.id}`,
          );
        const managed = scanAgentStates().states.some(
          ({ state }) => state.piSessionId === assignment.id,
        );
        if (
          managed ||
          (state && ((state.role ?? "lead") !== "lead" || state.piSessionId !== assignment.id))
        )
          throw new Error("Existing session in new worktree has a conflicting role or identity");
        if (attempt) {
          const placement = panes.filter((pane) => pane?.pane_id === attempt.paneId);
          if (
            candidate.workspace_id !== attempt.workspaceId ||
            candidate.pane_id !== attempt.paneId ||
            candidate.tab_id !== attempt.tabId ||
            placement.length !== 1 ||
            placement[0]?.workspace_id !== attempt.workspaceId ||
            placement[0]?.tab_id !== attempt.tabId ||
            placement[0]?.terminal_id !== attempt.terminalId ||
            !matchesStartupAttestation(state, attempt, HERDSMAN_BUILD)
          )
            return false;
        }
        return state?.role === "lead" && state.piSessionId === assignment.id;
      };
      const currentInventory = await herdrSessionSnapshot(pi, ctx, signal);
      const currentCandidates = currentInventory.agents.filter(isCurrentCandidate);
      if (currentCandidates.length > 1) throw new Error("Ambiguous Lead session in new worktree");
      if (currentCandidates.length === 1) {
        const candidate = currentCandidates[0];
        if (
          typeof candidate.pane_id !== "string" ||
          !candidate.pane_id ||
          typeof candidate.tab_id !== "string" ||
          !candidate.tab_id
        )
          throw new Error("Herdr did not report exact existing Lead tab identities");
        requireResolvedSession =
          candidate.pane_id !== initialPaneId || candidate.tab_id !== initialTabId;
        paneId = candidate.pane_id;
        tabId = candidate.tab_id;
        if (!retained && verifyLeadCandidate(candidate, currentInventory.panes, undefined))
          lead = candidate;
      }
      const revalidateStartupAuthority = async () => {
        await assertResumePlacement();
        if (operation.action === "delegate") await assertAssignedGitCheckout(cwd!);
        const latest = readProjectAssignment(runtime, manager.repoKey, branch);
        if (
          latest?.id !== assignment.id ||
          latest.piSessionFile !== assignment.piSessionFile ||
          latest.definition !== assignment.definition
        )
          throw new Error("Project assignment changed before startup settlement");
        await assertManagerCurrent();
      };
      // Bind saved readiness to the currently live peer lock generation and to
      // the actual foreground process in the observed pane, not just its ID.
      const verifyCurrentLeadGeneration = async (
        candidate: HerdrRecord,
        attempt?: CoordinatorStartAttempt,
      ): Promise<boolean> => {
        // Peer locks bind process birth only on Linux. An orphaned launch
        // cannot be attributed to an observed PID on other platforms.
        if (process.platform !== "linux") return false;
        const peers = peerRuntime();
        const path = assignment.piSessionFile;
        try {
          const presence = readPeerLeadRecord(peers, id);
          if (
            !presence ||
            !path ||
            presence.role !== "lead" ||
            presence.sessionKind !== "managed" ||
            presence.socket !== process.env.HERDR_SOCKET_PATH ||
            !presence.expectedSessionPath ||
            !sameObservedSessionPath(path, presence.expectedSessionPath) ||
            !matchesCoordinatorObservation(candidate, { ...presence, piSessionFile: path })
          )
            return false;
          const observed = await runHerdr(
            pi,
            ctx,
            ["pane", "process-info", "--pane", presence.paneId],
            { signal },
          );
          const info = observed?.process_info;
          if (
            info?.pane_id !== presence.paneId ||
            !Array.isArray(info.foreground_processes) ||
            !info.foreground_processes.some(
              (entry: HerdrRecord) => entry?.pid === presence.claim.pid,
            )
          )
            return false;
          const current = readPeerLeadRecord(peers, id);
          if (!current || !samePeerLeadAuthority(current, presence)) return false;
          const state = coordinatorPresenceState(current);
          return !!state && (!attempt || matchesStartupAttestation(state, attempt, HERDSMAN_BUILD));
        } catch {
          signal?.throwIfAborted();
          return false;
        }
      };
      let verifiedStartupLead: HerdrRecord | undefined;
      const verifyStartupReady = async (attempt: CoordinatorStartAttempt) => {
        const observed = await herdrSessionSnapshot(pi, ctx, signal);
        const candidates = observed.agents.filter(
          (agent) =>
            agent?.pane_id === attempt.paneId ||
            herdrSessionId(agent) === attempt.sessionId ||
            matchesExpectedSession(agent?.agent_session, {
              id: attempt.sessionId,
              path: attempt.sessionFile,
            }),
        );
        verifiedStartupLead =
          attempt.workspaceId === workspaceId &&
          candidates.length === 1 &&
          isPiAgent(candidates[0]) &&
          verifyLeadCandidate(candidates[0], observed.panes, attempt) &&
          ((startedLead && coordinatorAdmissionClaimIsCurrent(attempt.admission)) ||
            (await verifyCurrentLeadGeneration(candidates[0], attempt)))
            ? candidates[0]
            : undefined;
        return !!verifiedStartupLead;
      };
      const reconcileStartup = (record: CoordinatorStartupRecord, target = false) =>
        reconcileCoordinatorStartup(pi, ctx, record, {
          mode: "settle",
          admission: admissionClaim,
          signal,
          revalidate: revalidateStartupAuthority,
          verifyReady: target ? verifyStartupReady : undefined,
        });
      // Presence verifies the current execution generation independently of
      // launch attestation. Delivery cannot settle unproven startup evidence.
      const observeRetainedLiveLead = async (record: CoordinatorStartupRecord) => {
        if (operation.action !== "resume" || record.workspaceId !== workspaceId) return;
        const matches = await liveLead(ctx, id, assignment.piSessionFile, "presence");
        const candidate = matches[0];
        if (
          matches.length === 1 &&
          candidate.workspace_id === record.workspaceId &&
          candidate.pane_id === record.paneId &&
          candidate.tab_id === record.tabId &&
          verifyLeadCandidate(candidate, [], undefined) &&
          (await verifyCurrentLeadGeneration(candidate)) &&
          coordinatorAdmissionClaimIsCurrent(admissionClaim) &&
          isCoordinatorStartupDispatchObsolete(record) &&
          isDeepStrictEqual(readCoordinatorStartupRecord(runtime, id), record)
        )
          return candidate;
      };
      let retainedLive: CoordinatorStartupRecord | undefined;
      let verifyRetainedDelivery: (() => Promise<unknown>) | undefined;
      if (retained) {
        const result = await reconcileStartup(retained, true);
        if (result.status === "unresolved") {
          lead = await observeRetainedLiveLead(retained);
          if (!lead) {
            startupFailure(readCoordinatorStartupRecord(runtime, id) ?? retained);
            throw new Error(
              `Lead startup remains unsettled for session ${assignment.id} in pane ${retained.paneId}; assignment preserved. ${result.reason}`,
            );
          }
          retainedLive = retained;
          verifyRetainedDelivery = () => observeRetainedLiveLead(retained);
        } else {
          lead = result.status === "ready" ? verifiedStartupLead : undefined;
          if (lead && retained.version === 2)
            verifyRetainedDelivery = () => verifyStartupReady(retained);
        }
        paneId = lead?.pane_id ?? initialPaneId;
        tabId = lead?.tab_id ?? initialTabId;
        startup = undefined;
      }
      if (!lead || retained) {
        const { records, problems } = listCoordinatorStartupRecords(runtime);
        if (problems.length) throw new Error(describeStartupInventoryProblems(problems));
        for (const record of records) {
          if (record.sessionId === id) {
            if (retainedLive && isDeepStrictEqual(record, retainedLive)) continue;
            throw new Error(
              "Lead startup record appeared during project activation; reobserve retained evidence.",
            );
          }
          if (
            record.workspaceId !== workspaceId &&
            record.paneId !== initialPaneId &&
            record.paneId !== paneId &&
            !(record.assignmentRepoKey === manager.repoKey && record.branch === branch) &&
            !sameAssignmentCheckoutPath(record.checkoutPath, cwd!)
          )
            continue;
          const result = await reconcileStartup(record);
          if (result.status === "unresolved")
            throw new Error(
              `Cannot rule out a competing Coordinator startup for session ${record.sessionId} in pane ${record.paneId}. ${result.reason}`,
            );
        }
      }
      await assertUnoccupied(workspaceId!);
      const originalPaneRunsPi = async () => {
        const processInfo = await runHerdr(
          pi,
          ctx,
          ["pane", "process-info", "--pane", initialPaneId!],
          { signal },
        );
        const foreground = processInfo?.process_info?.foreground_processes;
        return (
          Array.isArray(foreground) &&
          foreground.some((process: any) => {
            const executable = `${process?.argv0 ?? ""} ${process?.cmdline ?? ""}`;
            return /(^|[\\/\s])pi(?:\s|$)/i.test(executable);
          })
        );
      };
      if (!lead) {
        const piAlreadyRunning = currentCandidates.length === 1 || (await originalPaneRunsPi());
        if (!piAlreadyRunning) {
          await assertResumePlacement();
          await assertUnoccupied(workspaceId!);
          requireCurrentLaunchArtifact(HERDSMAN_BUILD, HERDSMAN_EXTENSION_PATH, operationName);
          requireHerdrPiIntegration(agentDir);
          const projectTrusted = effectiveProjectTrusted ?? ctx.isProjectTrusted();
          effectiveProjectTrusted = projectTrusted;
          const definition =
            selectedDefinition ??
            resolveDefinition("lead", name, {
              usage: "assigned-lead",
              ...(projectTrusted ? { projectRoot: cwd! } : {}),
              onWarning: (message) => notifyDefinitionWarning(ctx, message),
            });
          const sessionPath = assignment.piSessionFile;
          // Native discovery is best-effort and the previous session directory
          // may differ. An unsuccessful lookup cannot authorize a replacement.
          if (!sessionPath)
            throw new Error(
              "Cannot locate the historical Lead session by exact ID; verify its original Pi session directory before retrying. Existing work was preserved.",
            );
          if (operation.action === "resume") {
            const fresh = await currentManager(ctx);
            const stillAssigned = readProjectAssignment(runtime, manager.repoKey, branch);
            if (!fresh || !sameManagerDescriptor(fresh, manager))
              throw new Error("Manager changed before resume handoff");
            if (!stillAssigned || stillAssigned.id !== assignment.id)
              throw new Error("Project assignment changed before resume handoff");
            const partial = await prepareResumeHandoff();
            if (partial) return partial;
            const postPrepareManager = await currentManager(ctx);
            const postPrepareAssignment = readProjectAssignment(runtime, manager.repoKey, branch);
            if (
              !postPrepareManager ||
              !sameManagerDescriptor(postPrepareManager, manager) ||
              !postPrepareAssignment ||
              postPrepareAssignment.id !== assignment.id
            )
              throw new Error(
                "Manager or project assignment changed during resume handoff preparation",
              );
            await assertResumePlacement();
            if (branchWorktrees[0]?.open_workspace_id)
              await assertUnoccupied(branchWorktrees[0].open_workspace_id);
            await queueResumeHandoff(true);
          }
          const { launchArgs, expectedStartupModel } = prepareLaunch(definition, projectTrusted);
          // Keep the initial tab: Herdr cannot conditionally close it while
          // proving atomically that no user process has taken ownership.
          const launchId = randomUUID();
          const pane = await (host.prepareHerdrCoordinatorPane ?? prepareHerdrCoordinatorPane)(
            pi,
            ctx,
            {
              workspaceId: workspaceId!,
              cwd: cwd!,
              agentDir,
              label,
              signal,
              workspaceVerified: true,
              assertCurrentAuthority: assertManagerCurrent,
            },
          );
          if (operation.action === "delegate") await assertAssignedGitCheckout(cwd);
          else await assertResumePlacement();
          const latestInventory = await assertUnoccupied(workspaceId!);
          if (latestInventory.agents.some(isCurrentCandidate) || (await originalPaneRunsPi()))
            throw new Error("A Lead appeared during tab creation; work was preserved");
          await assertManagerCurrent();
          const latest = readProjectAssignment(runtime, manager.repoKey, branch);
          if (
            latest?.id !== assignment.id ||
            latest.definition !== assignment.definition ||
            latest.piSessionFile !== sessionPath
          )
            throw new Error("Project assignment changed during Lead tab creation");
          tabId = pane.tabId;
          paneId = pane.paneId;
          if (!admissionClaim || !workspaceId || !tabId || !paneId || !cwd)
            throw new Error("Assigned Lead launch is missing its Coordinator admission identity");
          const agentArgs = [
            ...launchArgs,
            "--session-dir",
            dirname(sessionPath),
            "--session",
            sessionPath,
            ...coordinatorLaunchArgs({
              launchId,
              build: HERDSMAN_BUILD,
              projectTrusted,
              ...(expectedStartupModel ? { expectedModel: expectedStartupModel } : {}),
            }),
          ];
          const intent = {
            version: 2,
            phase: "pending",
            launchId,
            sessionFile: sessionPath,
            terminalId: pane.terminalId,
            sessionId: assignment.id,
            role: "assigned-lead",
            definition: name,
            canonicalRepoKey: manager.canonicalRepoKey,
            assignmentRepoKey: manager.repoKey,
            branch,
            checkoutPath: cwd,
            workspaceId,
            tabId,
            paneId,
            createdAt: Date.now(),
            admission: admissionClaim,
          } satisfies CoordinatorStartAttempt;
          writeCoordinatorStartAttempt(runtime, intent);
          startup = intent;
          await (host.startHerdrCoordinatorInPane ?? startHerdrCoordinatorInPane)(pi, ctx, {
            agentDir,
            workspaceId,
            tabId,
            paneId,
            terminalId: pane.terminalId,
            cwd,
            label,
            runId: id,
            extensionPath: HERDSMAN_EXTENSION_PATH,
            build: HERDSMAN_BUILD,
            session: { id: assignment.id, path: sessionPath },
            assertCurrentAuthority: async () => {
              await assertManagerCurrent();
              const current = readProjectAssignment(runtime, manager.repoKey, branch);
              if (
                current?.id !== assignment.id ||
                current.definition !== assignment.definition ||
                current.piSessionFile !== sessionPath
              )
                throw new Error("Project assignment changed before Lead launch");
              if (operation.action === "delegate") await assertAssignedGitCheckout(cwd);
              else await assertResumePlacement();
            },
            agentArgs,
            signal,
          }).catch((error: unknown) => {
            if (!(error instanceof HerdrStartFailure)) throw error;
            const primary = error.cause;
            const incompatible =
              primary instanceof OperationError && primary.detail.category === "incompatible_build";
            if (!error.attempt.launchMayHaveStarted) {
              try {
                settleCoordinatorStartupRecord(runtime, intent);
              } catch (cleanupError) {
                const cleanupMessage = `Unused Lead startup intent could not be removed: ${String(cleanupError)}`;
                const cause = new AggregateError(
                  [error, cleanupError],
                  `${error.message}; ${cleanupMessage}`,
                  { cause: error },
                );
                if (!incompatible) throw cause;
                throw Object.assign(
                  new OperationError({
                    ...primary.detail,
                    message: cause.message,
                    cleanup: {
                      category: "internal_failure",
                      operation: "rollback",
                      message: cleanupMessage,
                    },
                  }),
                  { cause },
                );
              }
            }
            if (incompatible) throw primary;
            throw error;
          });
          startedLead = true;
        }
      }
      const deadline = Date.now() + 30_000;
      let piProcessSeen = false;
      let herdrSessionReported = false;
      let sessionIdResolved = false;
      let leadStateObserved = false;
      let leadIdentityObserved = false;
      while (!lead && Date.now() < deadline) {
        await assertManagerCurrent();
        const attempt = currentStartup();
        if (attempt) startupFailure(attempt);
        const inventory = await herdrSessionSnapshot(pi, ctx, signal);
        const candidates = inventory.agents.filter(
          (agent: any) =>
            isPiAgent(agent) &&
            agent.workspace_id === workspaceId &&
            agent.pane_id === paneId &&
            agent.tab_id === tabId,
        );
        if (candidates.length > 1) throw new Error("Ambiguous Lead session in new worktree");
        if (candidates.length === 1) {
          piProcessSeen = true;
          herdrSessionReported = Boolean(candidates[0]?.agent_session);
          const sessionId = herdrSessionId(candidates[0]);
          sessionIdResolved = Boolean(sessionId);
          const candidateState = readLeadCoordinationState(supervisionRuntime(), assignment.id);
          leadStateObserved = Boolean(candidateState);
          leadIdentityObserved =
            candidateState?.role === "lead" && candidateState.piSessionId === assignment.id;
          if (candidateState)
            requireCompatibleBuild(
              HERDSMAN_BUILD,
              candidateState.build,
              operationName,
              `Lead ${assignment.id}`,
            );
          if (verifyLeadCandidate(candidates[0], inventory.panes, attempt)) {
            lead = candidates[0];
            break;
          }
        }
        try {
          const process = await runHerdr(pi, ctx, ["pane", "process-info", "--pane", paneId!], {
            signal,
          });
          const foreground = process?.process_info?.foreground_processes;
          piProcessSeen ||=
            Array.isArray(foreground) &&
            foreground.some((entry: any) => {
              const executable = `${entry?.argv0 ?? ""} ${entry?.cmdline ?? ""}`;
              return /(^|[\\/\s])pi(?:\s|$)/i.test(executable);
            });
        } catch {
          // Process evidence is diagnostic only; keep polling the authoritative session API.
        }
        await delay(250, undefined, { signal });
      }
      const leadSessionId = lead && assignment.id;
      if (!leadSessionId) {
        const readiness = !piProcessSeen
          ? "No Pi process or exact-pane Herdr session was observed"
          : !herdrSessionReported
            ? "Pi process seen in the exact pane, but Herdr never reported a Pi session identity"
            : !leadStateObserved
              ? "Herdr session reported, but Herdsman Lead coordination state was never published"
              : !sessionIdResolved
                ? "Lead state was present but Herdr's session path is not yet materialized"
                : !leadIdentityObserved
                  ? "Lead coordination state was present but not a valid Lead identity"
                  : startedLead
                    ? "Lead final readiness attestation was absent or stale for the startup attempt"
                    : "Lead coordination state was present but not a valid Lead identity";
        let processInfo = "unavailable";
        try {
          const process = await runHerdr(pi, ctx, ["pane", "process-info", "--pane", paneId!], {
            signal,
          });
          processInfo = JSON.stringify(process?.process_info).slice(0, 1024);
        } catch {
          processInfo = "unavailable";
        }
        const pane = await captureStartupDiagnostic(pi, ctx, paneId!, Date.now() + 2_000, signal);
        const diagnostic = JSON.stringify({
          readiness,
          paneId,
          processInfo,
          pane: pane.status === "captured" ? pane.snapshot : pane.status,
        });
        throw new Error(
          `Timed out verifying the new Lead session in pane ${paneId}; ${diagnostic}`.slice(
            0,
            4096,
          ),
        );
      }
      if (startup) {
        const result = await reconcileStartup(currentStartup()!, true);
        if (result.status !== "ready")
          throw new Error(
            "Could not reverify the exact Lead startup before handoff. " +
              (result.status === "unresolved" ? result.reason : "Startup placement is absent."),
          );
        startup = undefined;
      }
      if (operation.action === "resume" && !resumeMessageQueued) {
        const fresh = await currentManager(ctx);
        const stillAssigned = readProjectAssignment(runtime, manager.repoKey, branch);
        if (!fresh || !sameManagerDescriptor(fresh, manager))
          throw new Error("Manager changed before resume handoff");
        if (!stillAssigned || stillAssigned.id !== assignment.id)
          throw new Error("Project assignment changed before resume handoff");
        const partial = await prepareResumeHandoff();
        if (partial) return partial;
        const postPrepareManager = await currentManager(ctx);
        const postPrepareAssignment = readProjectAssignment(runtime, manager.repoKey, branch);
        if (
          !postPrepareManager ||
          !sameManagerDescriptor(postPrepareManager, manager) ||
          !postPrepareAssignment ||
          postPrepareAssignment.id !== assignment.id
        )
          throw new Error(
            "Manager or project assignment changed during resume handoff preparation",
          );
        await assertResumePlacement();
        await queueResumeHandoff(
          false,
          verifyRetainedDelivery
            ? async () => {
                await assertManagerCurrent();
                if (!(await verifyRetainedDelivery?.()))
                  throw new Error(
                    "Running Lead or retained startup evidence changed before resume delivery",
                  );
              }
            : undefined,
        );
      }
      await assertManagerCurrent();
      const latestState = readLeadCoordinationState(supervisionRuntime(), assignment.id);
      requireCompatibleBuild(
        HERDSMAN_BUILD,
        latestState?.build,
        operationName,
        `Lead ${assignment.id}`,
      );
      if (operation.action !== "resume") await queueAssignment();
      let rediscovered: any;
      while (Date.now() < deadline) {
        const exact = (await liveLead(ctx, assignment.id, undefined, "activation")).filter(
          (candidate: any) =>
            candidate.workspace_id === workspaceId &&
            candidate.pane_id === paneId &&
            candidate.tab_id === tabId,
        );
        if (exact.length > 1)
          throw new Error("Lead identity became ambiguous during project activation");
        if (
          exact.length === 1 &&
          herdrSessionId(exact[0]) === assignment.id &&
          (!assignment.piSessionFile ||
            matchesExpectedSession(exact[0].agent_session, { id, path: assignment.piSessionFile }))
        ) {
          rediscovered = exact[0];
          break;
        }
        await delay(100, undefined, { signal });
      }
      if (!rediscovered) {
        throw new Error(
          "Could not reverify the Lead's exact Pi session placement; assignment preserved",
        );
      }
      await assertManagerCurrent();
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              action: operation.action,
              session: leadSessionId,
              workspace_id: workspaceId,
              branch: assignment.branch,
              ...(comparisonWarning ? { comparison_warning: comparisonWarning } : {}),
              ...(effectiveProjectTrusted === undefined
                ? {}
                : {
                    trust: effectiveProjectTrusted ? "trusted" : "restricted",
                    ...(!effectiveProjectTrusted
                      ? {
                          project_definitions: "unavailable",
                          private_definitions: "unavailable",
                        }
                      : {}),
                  }),
              ...(operation.action === "resume" ? { recovered: true } : {}),
              ...(operation.action === "resume"
                ? { message_queued: true, message_id: resumeMessageId }
                : {}),
            }),
          },
        ],
        details: {
          ok: true,
          action: operation.action,
          session: leadSessionId,
          workspace_id: workspaceId,
          branch: assignment.branch,
          ...(comparisonWarning ? { comparison_warning: comparisonWarning } : {}),
          ...(effectiveProjectTrusted === undefined
            ? {}
            : {
                trust: effectiveProjectTrusted ? "trusted" : "restricted",
                ...(!effectiveProjectTrusted
                  ? {
                      project_definitions: "unavailable",
                      private_definitions: "unavailable",
                    }
                  : {}),
              }),
          ...(operation.action === "resume" ? { recovered: true } : {}),
          ...(operation.action === "resume"
            ? { message_queued: true, message_id: resumeMessageId }
            : {}),
          ...(operation.action === "resume" && operation.retain === true
            ? { evidence_retained: evidenceRetained }
            : {}),
          ...(presentationTask ? { presentation_task: presentationTask } : {}),
        },
      };
    } catch (error) {
      if (coreCheckout)
        throw new Error(
          "Core project activation failed; checkout retained at " +
            coreCheckout +
            ": " +
            String(error),
          { cause: error },
        );
      appendDurableError(pi, ctx, "pi_herdsman_state_error", error);
      const launchError =
        error instanceof OperationError && error.detail.category === "incompatible_build"
          ? { error: error.detail }
          : {};
      if (resumeMessageQueued)
        return {
          content: [
            {
              type: "text" as const,
              text: `Recovery was not verified for Lead ${id}. Instruction ${resumeMessageId} remains queued for that exact session; inspect state before resuming or sending it again. ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            action: "resume",
            branch,
            session: id,
            message_queued: true,
            message_id: resumeMessageId,
            recovery_verified: false,
            status: "recovery_unverified",
            ...launchError,
            ...(operation.action === "resume" && operation.retain === true
              ? { evidence_retained: evidenceRetained }
              : {}),
          },
        };
      if (resumeMessageQueueAttempted)
        return {
          content: [
            {
              type: "text" as const,
              text: `Resume instruction enqueue could not be confirmed for Lead ${id}; do not resend until inspecting its inbox. Recovery was not started.${evidenceRetained ? " Required evidence was retained." : ""} ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            action: "resume",
            branch,
            session: id,
            enqueue_uncertain: true,
            recovery_verified: false,
            status: "enqueue_unconfirmed",
            ...(operation.action === "resume" && operation.retain === true
              ? { evidence_retained: evidenceRetained }
              : {}),
          },
        };
      if (evidenceRetained)
        return {
          content: [
            {
              type: "text" as const,
              text: `Required evidence was retained, but the resume instruction was not queued and recovery was not started. ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          details: {
            ok: false,
            action: "resume",
            branch,
            session: id,
            message_queued: false,
            recovery_verified: false,
            evidence_retained: true,
            status: "handoff_incomplete",
            ...launchError,
          },
        };
      throw error;
    } finally {
      if (!coreStartupUnsettled)
        for (const promptPath of promptPaths)
          if (statSync(promptPath, { throwIfNoEntry: false })) unlinkSync(promptPath);
    }
  };
  const observeCoreStaff = async (
    ctx: ExtensionContext,
    signal?: AbortSignal,
    authority?: Awaited<ReturnType<typeof currentManager>>,
  ) => {
    authority ??= await currentManager(ctx);
    if (
      activeRole() !== "manager" ||
      leadRuntime.roleSuspended ||
      authority?.nativeIdentity?.backend !== "core"
    )
      throw new Error("Core staff requires verified active Manager authority");
    const runtime = supervisionRuntime();
    const work = [];
    for (const assignment of listProjectAssignments(runtime, authority.repoKey)) {
      signal?.throwIfAborted();
      const startup = readCoordinatorStartupRecord(runtime, assignment.id);
      const live =
        !startup && (await host.observeCoreAssignedLead?.(assignment, signal).catch(() => false));
      const current = readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
      if (!isDeepStrictEqual(current, assignment)) continue;
      work.push({
        branch: assignment.branch,
        session: assignment.id,
        status: live ? ("active" as const) : ("unknown" as const),
        ...(startup && { startup: startup.version === 2 ? startup.phase : "retained" }),
      });
    }
    const current = await currentManager(ctx);
    if (
      activeRole() !== "manager" ||
      leadRuntime.roleSuspended ||
      !current ||
      !sameManagerDescriptor(current, authority)
    )
      throw new Error("Manager authority changed");
    return work;
  };
  const executeStaff = async (
    _id: string,
    raw: unknown,
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<any>> => {
    const action =
      raw && typeof raw === "object" ? (raw as { action?: unknown }).action : undefined;
    if (
      action !== "delegate" &&
      action !== "resume" &&
      action !== "stop" &&
      action !== "remove" &&
      action !== "merge"
    )
      return executeStaffUnderAdmission(_id, raw, signal, _update, ctx);
    const role = activeRole();
    if (action === "merge" && role !== "manager")
      throw new Error("Only Managers can integrate project branches");
    const admission = acquireCoordinatorAdmission(
      undefined,
      role === "manager" ? coreAdmissionRuntime(host.managerLease()?.descriptor) : undefined,
    );
    try {
      return await executeStaffUnderAdmission(_id, raw, signal, _update, ctx, admission.claim);
    } finally {
      admission.release();
    }
  };
  const executeStaffUnderAdmission = async (
    _id: string,
    raw: unknown,
    signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
    admissionClaim?: ProcessLockClaim,
  ): Promise<AgentToolResult<any>> => {
    if (activeRole() !== "chief" && activeRole() !== "manager")
      throw new Error("Staff is available only to active supervisors");
    const authority =
      activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
    if (!authority || leadRuntime.roleSuspended)
      throw new Error("Supervisor lease is no longer active");
    const params = raw as StaffOperation;
    if ("repoKey" in authority && authority.nativeIdentity?.backend === "core") {
      if (params.action !== "list" && params.action !== "delegate")
        throw new Error("Core Manager supports only fresh delegation and read-only project status");
      if (params.action === "list") {
        const work = await observeCoreStaff(ctx, signal, authority);
        const details = { ok: true, action: "list", work };
        return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
      }
    }

    const resolveActiveAssignedBranch = async (branch: string) => {
      const manager = await currentManager(ctx);
      const assignment =
        manager && host.readProjectAssignment(host.supervisionRuntime(), manager.repoKey, branch);
      if (!assignment)
        throw new Error(
          params.action === "stop"
            ? "Project assignment was not found. stop_lead requires a current project assignment."
            : "Project assignment was not found. To address an ordinary supervised Lead, use its target from the current supervision context or list_staff.",
        );
      const snapshot = await loadSupervisionSnapshot(ctx);
      if ("managers" in snapshot)
        throw new Error("Assigned work is unavailable in a Chief snapshot");
      const matches = snapshot.work?.filter(
        (work: any) => work.branch === assignment.branch && work.session === assignment.id,
      );
      const incompatible = snapshot.incompatible?.find(
        (report) => report.role === "lead" && report.session === assignment.id,
      );
      if (incompatible)
        requireCompatibleBuild(
          HERDSMAN_BUILD,
          incompatible.build,
          "staff action",
          `lead on branch ${branch}`,
        );
      if (matches?.length === 1 && matches[0]?.status === "unknown")
        throw new Error("Assigned Lead verification is unavailable; no staff action was taken");
      if (matches?.length !== 1 || matches[0]?.status !== "active") {
        throw new Error("Assigned work is not uniquely active");
      }
      const leads = snapshot.leads.filter(
        (lead: any) =>
          (lead.session ?? lead.lead) === assignment.id &&
          lead.relationship === "assigned" &&
          lead.branch === assignment.branch,
      );
      if (leads.length !== 1) throw new Error("Assigned Lead is not eligible for staff action");
      const lead = leads[0]!;
      if (!lead.instanceId) throw new Error("Assigned Lead identity is unavailable");
      return { assignment, lead: { ...lead, instanceId: lead.instanceId } };
    };
    if (params.action === "delegate" || params.action === "resume") {
      if (activeRole() !== "manager") throw new Error("Only Managers can control project work");
      if (!admissionClaim) throw new Error("Coordinator admission claim is unavailable");
      return activateProjectLeadUnderAdmission(params, ctx, signal, admissionClaim);
    }
    if (params.action === "merge") {
      if (activeRole() !== "manager")
        throw new Error("Only Managers can integrate project branches");
      return mergeProject(
        params.branch,
        params.expected_head,
        params.target_branch,
        params.expected_target_head,
        ctx,
        signal,
      );
    }
    if (params.action === "remove") {
      if (activeRole() !== "manager") throw new Error("Only Managers can remove project worktrees");
      const operationSignal = signal ?? ctx.signal;
      operationSignal?.throwIfAborted();
      const target = await inspectRemovalTarget(params.branch, ctx, operationSignal, true);
      await assertNoUnrelatedPiExecution(target, ctx, operationSignal);
      if (isWorktreeRemovalPreapproved(target.manager.repoKey))
        return removeWorktree(params.branch, ctx, operationSignal, {
          preauthorized: true,
        });
      if (!ctx.hasUI) throw new Error("Worktree removal approval requires an interactive UI");
      const pending: PendingRemoval = {
        id: randomUUID(),
        branch: params.branch,
        repoKey: target.manager.repoKey,
        assignmentId: target.assignment.id,
        checkoutPath: target.checkoutPath,
        checkedOutBranch: target.checkedOutBranch,
        sessionId: ctx.sessionManager.getSessionId(),
      };
      const verifiedAgain = await inspectRemovalTarget(params.branch, ctx, operationSignal, true);
      if (
        host.activeRole() !== "manager" ||
        pending.sessionId !== ctx.sessionManager.getSessionId()
      )
        throw new Error("Manager authority changed while preparing approval");
      const currentManager = await host.currentManager(ctx);
      if (
        !currentManager ||
        !host.sameManagerDescriptor(currentManager, target.manager) ||
        verifiedAgain.assignment.id !== pending.assignmentId ||
        verifiedAgain.checkoutPath !== pending.checkoutPath ||
        verifiedAgain.checkedOutBranch !== pending.checkedOutBranch ||
        verifiedAgain.manager.repoKey !== pending.repoKey
      )
        throw new Error("Manager authority changed while preparing approval");
      const existing = pendingRemovals(ctx).get(params.branch);
      const request =
        existing?.repoKey === pending.repoKey &&
        existing.assignmentId === pending.assignmentId &&
        existing.checkoutPath === pending.checkoutPath &&
        existing.checkedOutBranch === pending.checkedOutBranch
          ? existing
          : pending;
      if (request === pending)
        host.pi.appendEntry(REMOVAL_ENTRY, {
          version: 1,
          action: "request",
          ...pending,
        });
      updateRemovalStatus(ctx);
      if (request === pending)
        ctx.ui.notify(
          `Worktree removal of ${pending.branch} awaits approval. Review with /manager-remove.`,
          "info",
        );
      return {
        content: [
          {
            type: "text" as const,
            text: `Removal of ${params.branch} awaits human approval (request ${request.id}). Review it with /manager-remove.`,
          },
        ],
        details: {
          ok: false,
          action: "remove",
          branch: params.branch,
          confirmation_required: true,
          pending: true,
          request_id: request.id,
        },
      };
    }
    if (params.action === "stop") {
      if (activeRole() !== "manager") throw new Error("Only Managers can control project work");
      if (!params.branch?.trim()) throw new Error("Provide the exact assigned branch");
      const selected = await resolveActiveAssignedBranch(params.branch);
      requireCompatibleBuild(
        HERDSMAN_BUILD,
        readLeadCoordinationState(supervisionRuntime(), selected.assignment.id)?.build,
        "stop_lead",
        params.branch,
      );
      const current = (
        await directReports(ctx, undefined, undefined, undefined, {
          exactSession: selected.assignment.id,
        })
      ).filter(
        (lead) =>
          ("lead" in lead ? lead.lead : lead.session) === selected.assignment.id &&
          "relationship" in lead &&
          lead.relationship === "assigned" &&
          lead.branch === selected.assignment.branch,
      );
      if (current.length !== 1) throw new Error("Assigned Lead is no longer eligible for stop");
      return projectStop(selected.assignment.id, ctx, signal, selected.assignment, selected.lead);
    }
    if (
      params.action !== "list" &&
      Number(params.branch !== undefined) + Number(params.target !== undefined) !== 1
    )
      throw new Error("Provide exactly one of branch or target");
    let selectedAssignment: ProjectAssignment | undefined;
    let selectedLead: any;
    if (params.action !== "list" && params.branch !== undefined) {
      if (activeRole() !== "manager" || !params.branch.trim())
        throw new Error("Only Managers can target an exact assigned branch");
      const selected = await resolveActiveAssignedBranch(params.branch);
      selectedAssignment = selected.assignment;
      selectedLead = selected.lead;
    }
    const result = (value: Record<string, unknown>) => {
      const bounded = truncateModelText(JSON.stringify(value, null, 2), {
        keep: "head",
        sessionId: ctx.sessionManager.getSessionId(),
        key: _id,
      });
      return {
        content: [{ type: "text" as const, text: bounded.content }],
        details: {
          ...value,
          truncated: bounded.truncated,
          ...(bounded.fullOutputPath ? { full_output_path: bounded.fullOutputPath } : {}),
        },
      };
    };
    let reports: any[] = [];
    let incompatibleReports: import("../supervision.ts").IncompatibleStaff[] = [];
    let discoveryWarning: string | undefined;
    let managerSnapshot: SupervisionSnapshot | undefined;
    if (params.action === "list") {
      const current = await loadSupervisionSnapshot(ctx);
      if (activeRole() === "manager") {
        if ("managers" in current) throw new Error("Manager snapshot is unavailable");
        managerSnapshot = current;
      }
      reports = [
        ...("managers" in current ? current.managers : []).map((item: any) => ({
          ...item,
          role: "manager",
        })),
        ...(current.leads ?? []).map((item: any) => ({
          ...item,
          role: "lead",
        })),
      ];
      incompatibleReports = current.incompatible ?? [];
      if (
        incompatibleReports.length ||
        ("managers" in current ? current.managers : []).some(
          (manager: any) => manager.incompatibleLeadCount > 0,
        )
      )
        discoveryWarning =
          "Some staff sessions run an incompatible Herdsman build and are observation-only; reload those Pi sessions with a matching Herdsman build.";
    }
    const reportSession = (report: any): string => report.session ?? report.lead;
    if (params.action === "list") {
      if (
        !(activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx))
      )
        throw new Error("Supervisor lease is no longer active");
      return result({
        ok: true,
        action: "list",
        self: {
          role: activeRole(),
          build: HERDSMAN_BUILD,
        },
        ...(managerSnapshot
          ? {
              work: managerSnapshot.work?.map((item) => ({
                branch: item.branch,
                status: item.status,
                ...(item.runtimeState ? { runtime_state: item.runtimeState } : {}),
                ...(item.task ? { task: item.task } : {}),
                ...(item.issue ? { issue: item.issue } : {}),
              })),
              open_workspaces:
                managerSnapshot.openWorkspaces?.map((workspace) => ({
                  workspace: workspace.workspaceId,
                  ...(workspace.branch ? { branch: workspace.branch } : {}),
                  path: workspace.path,
                  linked: workspace.linked,
                })) ?? [],
            }
          : {}),
        reports: [
          ...reports.map((report: any) => {
            const role = activeRole() === "chief" ? report.role : "lead";
            const relationship = report.relationship ?? "assigned";
            const actionable =
              report.compatibility !== "incompatible" &&
              report.availableActions?.length > 0 &&
              !(activeRole() === "manager" && relationship === "assigned");
            const target =
              actionable && (role === "lead" || role === "manager")
                ? rememberCoordinatorTarget(pi, ctx, role, reportSession(report))
                : undefined;
            return {
              role,
              ...(target ? { target } : {}),
              ...(activeRole() === "manager"
                ? {
                    relationship,
                    ...(relationship === "assigned" && report.branch
                      ? { branch: report.branch }
                      : {}),
                  }
                : {}),
              display_name: report.displayName,
              runtime_state: report.runtimeState,
              ...(!report.nativeIdentity && { agent_counts: report.agentCounts }),
              ...(activeRole() === "chief"
                ? {
                    project: "project" in report ? report.project : "",
                    lead_counts:
                      !report.nativeIdentity && "leadCounts" in report
                        ? report.leadCounts
                        : undefined,
                    leads: report.nativeIdentity
                      ? undefined
                      : "leads" in report
                        ? report.leads.map((lead: any) => ({
                            display_name: lead.display_name,
                            runtime_state: lead.runtime_state,
                            ...(lead.agent_counts ? { agent_counts: lead.agent_counts } : {}),
                            ...(lead.compatibility === "incompatible"
                              ? {
                                  compatibility: "incompatible",
                                  ...(lead.build ? { build: lead.build } : {}),
                                  available_tools: [],
                                }
                              : {}),
                          }))
                        : [],
                  }
                : {}),
              ...(report.differentBuild ? { different_build: report.differentBuild } : {}),
              ...(report.messagingIssue ? { messaging: report.messagingIssue } : {}),
              available_tools: report.availableActions.map(staffToolName),
            };
          }),
          ...incompatibleReports.map((report) => ({
            role: report.role,
            display_name: report.displayName,
            compatibility: "incompatible",
            build: report.build,
            available_tools: [],
          })),
        ],
        ...(discoveryWarning ? { warning: discoveryWarning } : {}),
      });
    }
    const resolvedTarget =
      params.target !== undefined ? resolveCoordinatorTarget(ctx, params.target) : undefined;
    const targetSession = selectedAssignment?.id ?? resolvedTarget?.sessionId;
    const unverified: UnverifiedLead[] = [];
    const incompatible: import("../supervision.ts").IncompatibleStaff[] = [];
    reports = selectedLead
      ? [selectedLead]
      : await directReports(
          ctx,
          undefined,
          undefined,
          incompatible,
          activeRole() === "manager" ? { exactSession: targetSession, unverified } : undefined,
        );
    const verificationFailure = (
      failures: UnverifiedLead[],
      incompatibleReports: import("../supervision.ts").IncompatibleStaff[],
    ) => {
      const incompatibleTarget = incompatibleReports.find(
        (report) => report.session === targetSession,
      );
      if (incompatibleTarget)
        host.requireCompatibleBuild(
          host.HERDSMAN_BUILD,
          incompatibleTarget.build,
          "staff action",
          `${incompatibleTarget.role} ${params.target ?? selectedAssignment?.branch ?? "target"}`,
        );
      const failure = failures.find((item) => item.lead === targetSession);
      if (failure) throw new Error(`Staff target verification failed: ${failure.issue}`);
    };
    const revalidateTarget = async () => {
      const failures: UnverifiedLead[] = [];
      const incompatibleReports: import("../supervision.ts").IncompatibleStaff[] = [];
      const current = await directReports(
        ctx,
        undefined,
        undefined,
        incompatibleReports,
        activeRole() === "manager"
          ? { exactSession: targetSession, unverified: failures }
          : undefined,
      );
      const matches = current.filter(
        (candidate: any) => reportSession(candidate) === targetSession,
      );
      if (matches.length !== 1) {
        verificationFailure(failures, incompatibleReports);
        return undefined;
      }
      return matches[0];
    };
    const targets = reports.filter((candidate: any) => reportSession(candidate) === targetSession);
    const lead = targets.length === 1 ? targets[0] : undefined;
    if (!lead) {
      if (activeRole() === "manager") {
        verificationFailure(unverified, incompatible);
      } else {
        const observation = await loadSupervisionSnapshot(ctx);
        verificationFailure([], observation.incompatible ?? []);
      }
      throw new Error(
        "Staff target was not found or is no longer eligible. Rediscover current staff with list_staff and use its target or assigned branch; never use display_name.",
      );
    }
    if (resolvedTarget && resolvedTarget.role !== (lead.role ?? "lead"))
      throw new Error(
        "Staff target role no longer matches the direct report. Rediscover with list_staff.",
      );
    if (
      (selectedAssignment && !("relationship" in lead && lead.relationship === "assigned")) ||
      (!selectedAssignment &&
        activeRole() === "manager" &&
        "relationship" in lead &&
        lead.relationship === "assigned")
    )
      throw new Error(
        "Assigned Leads require branch targeting; target selectors are for ordinary direct reports",
      );
    const assignmentStillCurrent = () => {
      if (!selectedAssignment) return true;
      const current = host.readProjectAssignment(
        host.supervisionRuntime(),
        selectedAssignment.repoKey,
        selectedAssignment.branch,
      );
      return (
        !!current &&
        current.id === selectedAssignment.id &&
        current.repoKey === selectedAssignment.repoKey &&
        current.branch === selectedAssignment.branch
      );
    };
    if (!assignmentStillCurrent())
      throw new Error("Project assignment changed during target resolution");
    const sameLeadIdentity = (candidate: typeof lead, expected: typeof lead): boolean =>
      reportSession(candidate) === reportSession(expected) &&
      candidate.paneId === expected.paneId &&
      candidate.workspaceId === expected.workspaceId &&
      candidate.tabId === expected.tabId &&
      candidate.instanceId === expected.instanceId &&
      candidate.leaseId === expected.leaseId &&
      isDeepStrictEqual(candidate.nativeIdentity, expected.nativeIdentity) &&
      candidate.expectedSessionPath === expected.expectedSessionPath &&
      (candidate.role !== "lead" ||
        expected.role !== "lead" ||
        candidate.presenceClaimId === expected.presenceClaimId);
    const sameLeadTarget = (candidate: typeof lead, expected: typeof lead): boolean =>
      sameLeadIdentity(candidate, expected);
    const sameRelationship = (candidate: typeof lead, expected: typeof lead): boolean =>
      candidate.role === expected.role &&
      (candidate.role !== "lead" ||
        (expected.role === "lead" && candidate.relationship === expected.relationship));
    if (params.action === "message" && lead.messagingIssue)
      requireMessagingProtocol(
        HERDSMAN_BUILD,
        readLeadCoordinationState(supervisionRuntime(), reportSession(lead)) ?? {},
        "message_staff",
        params.branch ?? lead.displayName,
      );
    if (params.action !== "transcript" && !lead.availableActions.includes(params.action))
      throw new Error(`Lead does not currently allow ${params.action}`);
    if (params.action === "inspect") {
      const evidence = await inspectHerdrAgent(
        pi,
        ctx,
        {
          workspaceId: lead.workspaceId,
          paneId: lead.paneId,
          piSessionId: reportSession(lead),
          piSessionFile: lead.expectedSessionPath ?? lead.piSessionFile,
        },
        signal,
        (agent) => {
          const id = reportSession(lead);
          const state = readLeadCoordinationState(supervisionRuntime(), id);
          if (
            state?.piSessionId !== id ||
            state.instanceId !== lead.instanceId ||
            (state.role ?? "lead") !== lead.role
          )
            return false;
          const observation = {
            piSessionId: id,
            piSessionFile: lead.expectedSessionPath ?? lead.piSessionFile,
            paneId: lead.paneId,
            tabId: lead.tabId,
            workspaceId: lead.workspaceId,
          };
          if (!isPiAgent(agent) || !matchesCoordinatorObservation(agent, observation)) return false;
          if (lead.role !== "lead" || !lead.presenceClaimId) return true;
          const presence = readPeerLeadRecord(peerRuntime(), id);
          return (
            !!presence &&
            presence.claim.id === lead.presenceClaimId &&
            presence.socket === process.env.HERDR_SOCKET_PATH &&
            presence.instanceId === state.instanceId &&
            presence.expectedSessionPath === lead.expectedSessionPath &&
            !!coordinatorPresenceState(presence)
          );
        },
      );
      const currentAuthority =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      const currentLead = await revalidateTarget();
      const finalAuthority =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      if (
        !currentAuthority ||
        currentAuthority.leaseId !== authority.leaseId ||
        !finalAuthority ||
        finalAuthority.leaseId !== authority.leaseId ||
        !currentLead ||
        !sameLeadIdentity(currentLead, lead) ||
        !sameRelationship(currentLead, lead) ||
        !currentLead.availableActions.includes("inspect") ||
        !assignmentStillCurrent()
      )
        throw new Error("Lead changed during inspection");
      return result({
        ok: true,
        action: "inspect",
        ...(params.target ? { target: params.target } : {}),
        ...(selectedAssignment ? { branch: selectedAssignment.branch } : {}),
        display_name: lead.displayName,
        captured_at: evidence.capturedAt,
        recent_output_truncated: evidence.recentOutputTruncated,
        ...(evidence.recentOutput ? { recent_output: evidence.recentOutput } : {}),
        ...(evidence.process ? { process: evidence.process } : {}),
        agents: lead.agents ?? [],
      });
    }
    if (params.action === "transcript") {
      const sessionFile = lead.piSessionFile;
      if (!lead.availableActions.includes("transcript") || !sessionFile)
        throw new Error("Staff transcript is not currently available");
      const transcript = readPersistedTranscript({
        piSessionId: reportSession(lead),
        piSessionFile: sessionFile,
      });
      const currentChief =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      const currentLead = await revalidateTarget();
      const currentSessionFile = currentLead?.piSessionFile;
      const finalAuthority =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      if (
        !currentChief ||
        currentChief.leaseId !== authority.leaseId ||
        !finalAuthority ||
        finalAuthority.leaseId !== authority.leaseId ||
        !currentLead ||
        !sameLeadIdentity(currentLead, lead) ||
        currentSessionFile !== sessionFile ||
        !sameRelationship(currentLead, lead) ||
        !currentLead.availableActions.includes("transcript") ||
        !assignmentStillCurrent()
      )
        throw new Error("Staff changed during transcript read");
      return result({
        ok: true,
        action: "transcript",
        ...(params.target ? { target: params.target } : {}),
        ...(selectedAssignment ? { branch: selectedAssignment.branch } : {}),
        display_name: lead.displayName,
        transcript: transcript.transcript,
        transcript_truncated: transcript.truncated,
      });
    }
    // Projection is only a discovery snapshot. Re-read every identity
    // and authority field immediately before creating a transport file.
    const currentChief =
      activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
    if (!currentChief || currentChief.leaseId !== authority.leaseId)
      throw new Error("Chief lease is no longer active");
    const currentLead = await revalidateTarget();
    if (
      !currentLead ||
      !sameLeadTarget(currentLead, lead) ||
      !sameRelationship(currentLead, lead) ||
      !currentLead.availableActions.includes(params.action) ||
      !assignmentStillCurrent()
    )
      throw new Error("Lead target changed before the message was queued");
    // The supervision snapshot load is awaited and can observe a lease replacement.
    const finalChief =
      activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
    if (!finalChief || finalChief.leaseId !== authority.leaseId)
      throw new Error("Chief lease is no longer active");
    const recordId = randomUUID();
    const createdAt = Date.now();
    const assignmentMatches = (candidate: typeof lead) => {
      if (activeRole() !== "manager") return undefined;
      const assignments = host.findProjectAssignmentBySession(
        supervisionRuntime(),
        host.managerLease()!.descriptor.repoKey,
        reportSession(candidate),
      );
      if (assignments.length > 1)
        throw new Error("Multiple project assignments match a Lead session");
      return assignments[0];
    };
    const initialAssignment = assignmentMatches(lead);
    if (
      activeRole() === "manager" &&
      lead.role === "lead" &&
      (lead.relationship === "assigned") !== !!initialAssignment
    )
      throw new Error("Lead assignment changed before the message was queued");
    let exactBuildRequired = params.retain === true;
    const verifyStrictMessagingBuild = () => {
      if (exactBuildRequired)
        requireCompatibleBuild(
          HERDSMAN_BUILD,
          readLeadCoordinationState(supervisionRuntime(), reportSession(lead))?.build,
          "message_staff",
          lead.displayName,
        );
    };
    verifyStrictMessagingBuild();
    let evidenceRetained = false;
    let handoff: Awaited<ReturnType<typeof prepareStaffHandoffEvidence>>;
    try {
      handoff = await prepareStaffHandoffEvidence(
        ctx,
        params.message,
        params.files,
        params.retain === true,
        `staff.${params.action}`,
        initialAssignment,
        selectedAssignment,
        () => {
          evidenceRetained = true;
        },
        verifyStrictMessagingBuild,
      );
      exactBuildRequired ||= !!handoff.evidenceScope;
      verifyStrictMessagingBuild();
    } catch (error) {
      if (evidenceRetained)
        throw new Error(
          `Required evidence was retained, but the staff handoff failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      throw error;
    }
    try {
      const senderEnvironment =
        activeRole() === "manager" ? await captureSenderEnvironment(host.pi, ctx) : undefined;
      const prepared = await prepareCoordinationInput(
        ctx,
        params.message,
        handoff.files,
        `staff.${params.action}`,
        "Message",
        (candidate, resultBindings) => ({
          version: 2,
          build: HERDSMAN_BUILD,
          messagingProtocol: MESSAGING_PROTOCOL,
          ...(exactBuildRequired ? { exactBuildRequired: true } : {}),
          id: recordId,
          leaseId: finalChief.leaseId,
          kind: activeRole() === "chief" ? "chief_message" : "manager_message",
          fromSessionId: finalChief.piSessionId,
          toSessionId: reportSession(lead),
          leadSessionId: reportSession(lead),
          ...(initialAssignment ? { branch: initialAssignment.branch } : {}),
          text: candidate,
          ...(senderEnvironment ? { senderEnvironment } : {}),
          ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
          createdAt,
        }),
      );
      // Attachment preparation can reread Herdsman configuration and files. Recheck
      // every identity and authority field immediately before transport.
      const writeChief =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      const writeLead = await revalidateTarget();
      const finalAuthority =
        activeRole() === "chief" ? await currentChiefAuthority(ctx) : await currentManager(ctx);
      const writeAssignment = writeLead ? assignmentMatches(writeLead) : undefined;
      if (
        !writeChief ||
        writeChief.leaseId !== finalChief.leaseId ||
        !finalAuthority ||
        finalAuthority.leaseId !== finalChief.leaseId ||
        !writeLead ||
        !sameLeadTarget(writeLead, currentLead) ||
        !sameRelationship(writeLead, lead) ||
        !writeLead.availableActions.includes(params.action) ||
        !assignmentStillCurrent()
      )
        throw new Error("Lead or Chief changed before the message was queued");
      if (
        (writeLead.role === "lead" &&
          (writeLead.relationship === "assigned") !== !!writeAssignment) ||
        writeAssignment?.branch !== initialAssignment?.branch ||
        writeAssignment?.id !== initialAssignment?.id
      )
        throw new Error("Lead assignment changed before the message was queued");
      const targetState = readLeadCoordinationState(supervisionRuntime(), reportSession(writeLead));
      if (exactBuildRequired)
        requireCompatibleBuild(
          HERDSMAN_BUILD,
          targetState?.build,
          "message_staff",
          lead.displayName,
        );
      requireMessagingProtocol(
        HERDSMAN_BUILD,
        targetState ?? {},
        "message_staff",
        `${targetState?.role ?? "Lead"} ${params.target ?? selectedAssignment?.branch ?? "target"}`,
      );
      const record: ChiefMessageRecord = {
        version: 2,
        build: HERDSMAN_BUILD,
        messagingProtocol: MESSAGING_PROTOCOL,
        ...(exactBuildRequired ? { exactBuildRequired: true } : {}),
        id: recordId,
        leaseId: finalChief.leaseId,
        kind: activeRole() === "chief" ? "chief_message" : "manager_message",
        fromSessionId: finalChief.piSessionId,
        toSessionId: reportSession(lead),
        leadSessionId: reportSession(lead),
        ...(initialAssignment ? { branch: initialAssignment.branch } : {}),
        text: prepared.text,
        ...(senderEnvironment ? { senderEnvironment } : {}),
        ...(prepared.resultBindings.length ? { resultBindings: prepared.resultBindings } : {}),
        createdAt,
      };
      const runtime = supervisionRuntime();
      if (handoff.evidenceScope)
        await handoff.evidenceScope.revalidate(() =>
          withProjectAssignmentAuthority(() => {
            handoff.evidenceScope!.verify();
            verifyStrictMessagingBuild();
            writeChiefMessage(record, runtime);
          }),
        );
      else writeChiefMessage(record, runtime);
      return result({
        ok: true,
        action: params.action,
        id: record.id,
        ...(params.target ? { target: params.target } : {}),
        ...(selectedAssignment ? { branch: selectedAssignment.branch } : {}),
        display_name: lead.displayName,
        next_action:
          "Report activity returns asynchronously; continue only independent work, otherwise end the turn. Do not poll.",
      });
    } catch (error) {
      if (evidenceRetained)
        throw new Error(
          `Required evidence was retained, but the staff handoff failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      throw error;
    }
  };
  const updateAssignmentEvidence = async (
    _id: string,
    params: {
      branch: string;
      add?: string[];
      resolvedAdd?: MessageFileInput[];
      evidenceScope?: Awaited<ReturnType<ManagerEvidence>>;
      text?: string;
      remove?: string[];
      localOnly?: boolean;
      expectedAssignment?: ProjectAssignment;
      verifyAssignment?: (assignment: ProjectAssignment) => void;
    },
    _signal: AbortSignal | undefined,
    _update: unknown,
    ctx: ExtensionContext,
    onPersisted?: (files: RequiredEvidence[]) => void,
  ) => {
    if (host.activeRole() !== "manager")
      throw new Error("Only the Manager can update assignment required evidence");
    if (!params.branch?.trim())
      throw new Error("Manager must provide the exact assigned project branch");
    const manager = await host.currentManager(ctx);
    const lease = host.managerLease();
    if (
      !manager ||
      !lease ||
      !host.sameManagerDescriptor(manager, lease.descriptor) ||
      host.leadRuntime.roleSuspended
    )
      throw new Error("Manager lease is no longer active");
    const managerAuthority = manager;
    const managerLeaseId = lease.descriptor.leaseId;
    const scope = await host.worktreeGroupScope(
      host.pi,
      ctx,
      requireHerdrManagerPlacement(manager).workspaceId,
      ctx.signal,
    );
    if (scope.repoKey !== manager.repoKey)
      throw new Error("Manager workspace authority could not be verified");
    const assignment = host.readProjectAssignment(
      host.supervisionRuntime(),
      manager.repoKey,
      params.branch,
    );
    if (!assignment) throw new Error(`No current project assignment exists on ${params.branch}`);

    const operation = "required_evidence";
    const evidenceScope =
      params.evidenceScope ??
      (hasManagerEvidenceSelectors(params.add ?? [])
        ? await host.managerEvidence?.(ctx, params.add ?? [])
        : undefined);
    const resolved =
      params.resolvedAdd ??
      host.resolveMessageFiles(
        ctx,
        params.add,
        operation,
        evidenceScope?.retained,
        evidenceScope?.roots,
      );
    const runtime = host.supervisionRuntime();
    let suppliedAdditions: RequiredEvidence[] = [];
    const updated = await host.withProjectAssignmentLock(
      assignment.repoKey,
      assignment.branch,
      async () => {
        const currentManager = await host.currentManager(ctx);
        const currentLease = host.managerLease();
        if (
          host.activeRole() !== "manager" ||
          !currentManager ||
          !currentLease ||
          host.leadRuntime.roleSuspended ||
          !host.sameManagerDescriptor(currentManager, managerAuthority) ||
          currentManager.repoKey !== assignment.repoKey ||
          currentLease.descriptor.leaseId !== managerLeaseId
        )
          throw new Error("Manager authority changed before required evidence was updated");
        const currentScope = await host.worktreeGroupScope(
          host.pi,
          ctx,
          requireHerdrManagerPlacement(currentManager).workspaceId,
          ctx.signal,
        );
        if (currentScope.repoKey !== assignment.repoKey)
          throw new Error(
            "Manager workspace authority changed before required evidence was updated",
          );
        const current = host.readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
        if (!current || current.id !== assignment.id)
          throw new Error("Project assignment changed before required evidence was updated");
        if (
          params.expectedAssignment &&
          JSON.stringify(current) !== JSON.stringify(params.expectedAssignment)
        )
          throw new Error("Project assignment changed after required evidence was selected");
        params.verifyAssignment?.(current);
        const additions = requiredFiles(
          assignment.id,
          resolved,
          evidenceScope?.retained ?? [],
          ctx.cwd,
          operation,
        );
        suppliedAdditions = [...additions];
        if (params.text !== undefined) {
          if (!params.text.trim()) throw new Error("Evidence text must not be empty");
          additions.push(
            persistRequiredEvidenceSnapshot(assignment.id, "assignment-note.md", params.text),
          );
        }
        const resultBindings = [...(current.resultBindings ?? [])];
        for (const evidence of additions)
          if ("result" in evidence) {
            const existing = resultBindings.find((binding) => binding.ref === evidence.result.ref);
            if (existing && existing.canonicalRef !== evidence.result.canonicalRef)
              throw new Error(
                `Result ref ${evidence.result.ref} conflicts with the assignment's existing binding`,
              );
            if (!existing) resultBindings.push(evidence.result);
          }
        const evidence = [...(current.requiredEvidence ?? [])];
        const removals = new Set(params.remove ?? []);
        const unknown = [...removals].filter((id) => !evidence.some((entry) => entry.id === id));
        if (unknown.length) throw new Error(`Unknown required evidence ID: ${unknown.join(", ")}`);
        if (
          params.localOnly &&
          evidence.some(
            (entry) =>
              removals.has(entry.id) &&
              "sourceAssignmentId" in entry &&
              entry.sourceAssignmentId !== current.id,
          )
        )
          throw new Error("Inherited required evidence cannot be removed");
        const next = evidence.filter((entry) => !removals.has(entry.id));
        for (const addition of additions) {
          const duplicate = next.some((entry) =>
            "result" in entry && "result" in addition
              ? entry.result.ref === addition.result.ref
              : "path" in entry && "path" in addition
                ? entry.sourceAssignmentId === addition.sourceAssignmentId &&
                  entry.name === addition.name &&
                  entry.sha256 === addition.sha256
                : false,
          );
          if (!duplicate) next.push(addition);
        }
        const selectedCurrent: string[] = [];
        if (params.text !== undefined) {
          const note = additions.at(-1)!;
          const accepted = next.find(
            (entry) =>
              "path" in entry &&
              "path" in note &&
              entry.name === note.name &&
              entry.sha256 === note.sha256 &&
              entry.sourceAssignmentId === note.sourceAssignmentId,
          );
          if (accepted) selectedCurrent.push(accepted.id);
        }
        for (const addition of suppliedAdditions) {
          const accepted = next.find((entry) =>
            "result" in entry && "result" in addition
              ? entry.result.ref === addition.result.ref
              : "path" in entry &&
                "path" in addition &&
                entry.name === addition.name &&
                entry.sha256 === addition.sha256 &&
                entry.sourceAssignmentId === addition.sourceAssignmentId,
          );
          if (accepted && !selectedCurrent.includes(accepted.id)) selectedCurrent.push(accepted.id);
        }
        const currentEvidenceIds =
          params.text !== undefined || suppliedAdditions.length
            ? selectedCurrent
            : (current.currentEvidenceIds ?? []).filter((id) =>
                next.some((entry) => entry.id === id),
              );
        const written = {
          ...current,
          ...(next.length ? { requiredEvidence: next } : { requiredEvidence: undefined }),
          ...(resultBindings.length ? { resultBindings } : {}),
          ...(currentEvidenceIds.length
            ? { currentEvidenceIds }
            : { currentEvidenceIds: undefined }),
        };
        if (evidenceScope) await evidenceScope.revalidate(() => {});
        if (runtime?.assignments)
          await writeProjectAssignmentAfter(
            runtime,
            current,
            written,
            ctx.signal,
            () => {
              params.verifyAssignment?.(current);
              evidenceScope?.verify();
              evidenceScope?.verifyProvenance();
              const currentLease = host.managerLease();
              const liveManager = readManagerDescriptor(runtime, managerAuthority.canonicalRepoKey);
              if (
                host.activeRole() !== "manager" ||
                host.leadRuntime.roleSuspended ||
                !currentLease ||
                !host.sameManagerDescriptor(currentLease.descriptor, managerAuthority) ||
                currentLease.descriptor.leaseId !== managerLeaseId ||
                !liveManager ||
                !host.sameManagerDescriptor(liveManager, managerAuthority) ||
                liveManager.repoKey !== assignment.repoKey ||
                requireHerdrManagerPlacement(liveManager).workspaceId !==
                  requireHerdrManagerPlacement(managerAuthority).workspaceId
              )
                throw new Error("Manager authority changed before required evidence was updated");
            },
            host.onProjectAssignmentAuthorityWaitOccupied,
          );
        else host.writeProjectAssignment(runtime, written);
        return written;
      },
      ctx.signal,
    );
    onPersisted?.(suppliedAdditions);
    return {
      content: [
        {
          type: "text" as const,
          text: `Retained evidence updated. Current assignment evidence:\n${(updated.requiredEvidence ?? []).map((entry) => `- ${entry.id}: ${entry.name}`).join("\n") || "- none"}`,
        },
      ],
      details: {
        ok: true,
        assignment: updated.id,
        branch: updated.branch,
        evidence: (updated.requiredEvidence ?? []).map(({ id, name }) => ({
          id,
          name,
        })),
      },
    };
  };
  const prepareStaffHandoffEvidence = async (
    ctx: ExtensionContext,
    message: string,
    files: string[] | undefined,
    retain: boolean,
    operation: string,
    assignment: ProjectAssignment | undefined,
    expectedAssignment?: ProjectAssignment,
    onPersisted?: () => void,
    verifyAssignment?: (assignment: ProjectAssignment) => void,
  ) => {
    let evidenceScope = hasManagerEvidenceSelectors(files ?? [])
      ? await host.managerEvidence?.(ctx, files ?? [])
      : undefined;
    const supplied = resolveMessageFiles(
      ctx,
      files,
      operation,
      evidenceScope?.retained,
      evidenceScope?.roots,
    );
    if (!retain) return { files: supplied, evidenceScope };
    if (!assignment)
      throw new Error(
        "Required evidence can be retained only by a Manager forwarding to an assigned project Lead",
      );
    const currentAssignment =
      expectedAssignment ??
      host.readProjectAssignment(host.supervisionRuntime(), assignment.repoKey, assignment.branch);
    if (!currentAssignment || currentAssignment.id !== assignment.id)
      throw new Error("Project assignment changed before evidence retention");
    let retainedFiles: RequiredEvidence[] = [];
    await updateAssignmentEvidence(
      assignment.id,
      {
        branch: assignment.branch,
        add: files,
        resolvedAdd: supplied,
        evidenceScope,
        text: message,
        expectedAssignment: currentAssignment,
        verifyAssignment,
      },
      undefined,
      undefined,
      ctx,
      (accepted) => {
        retainedFiles = accepted;
        onPersisted?.();
      },
    );
    evidenceScope = hasManagerEvidenceSelectors(files ?? [])
      ? await host.managerEvidence?.(ctx, files ?? [])
      : undefined;
    return {
      files: retainedFiles.flatMap<MessageFileInput>((file) =>
        "result" in file ? [file.result] : [file.path],
      ),
      evidenceScope,
    };
  };
  const inspectRequiredEvidence = async (
    branch: string,
    ctx: ExtensionContext,
  ): Promise<ProjectAssignment> => {
    if (host.activeRole() !== "manager")
      throw new Error("Only the Manager can inspect assignment requirements");
    const manager = await host.currentManager(ctx);
    const lease = host.managerLease();
    if (
      !manager ||
      !lease ||
      host.leadRuntime.roleSuspended ||
      !host.sameManagerDescriptor(manager, lease.descriptor)
    )
      throw new Error("Manager lease is no longer active");
    const assignment = host.readProjectAssignment(
      host.supervisionRuntime(),
      manager.repoKey,
      branch,
    );
    if (!assignment) throw new Error("Project assignment is no longer current");
    return assignment;
  };
  const removeRequiredEvidence = async (
    branch: string,
    id: string,
    expectedAssignment: ProjectAssignment,
    ctx: ExtensionContext,
  ) => {
    if (host.activeRole() !== "manager")
      throw new Error("Only the Manager can remove assignment requirements");
    await updateAssignmentEvidence(
      "manager-required-evidence",
      {
        branch,
        remove: [id],
        localOnly: true,
        expectedAssignment,
      },
      ctx.signal,
      undefined,
      ctx,
    );
  };
  const invalidatePendingRemovals = (ctx: ExtensionContext) => {
    for (const request of pendingRemovals(ctx).values()) resolvePendingRemoval(request, ctx);
  };
  return {
    stopExecution,
    persistStopClosures: async (
      ctx: ExtensionContext,
      closures: NonNullable<import("../agent-controller.ts").StopOwnedAgentsResult["closures"]>,
    ) => {
      return (
        (await persistActiveStopClosures(ctx, closures)) +
        (await persistNestedStopClosures(ctx, closures))
      );
    },
    persistNestedStopClosures,
    stop,
    stopCoordinatorExecution,
    activateProjectLead,
    removeWorktree,
    listPendingRemovals,
    updateRemovalStatus,
    invalidatePendingRemovals,
    approvePendingRemoval,
    cancelPendingRemoval,
    setRemovalPreauthorization,
    repositorySettingsIdentity,
    revalidateRepositorySettings,
    getRemovalPreauthorization,
    setRepositoryMergeOverride,
    forgetLegacyProjectAssignment,
    executeStaff,
    observeCoreStaff,
    updateAssignmentEvidence,
    inspectRequiredEvidence,
    removeRequiredEvidence,
  };
}

export function gitPathStatus(path: string): "present" | "absent" | "unknown" {
  try {
    return statSync(path).isDirectory() ? "present" : "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

export async function captureSenderEnvironment(
  pi: Pick<ExtensionAPI, "exec">,
  ctx: ExtensionContext,
): Promise<SenderEnvironment | undefined> {
  const cwd = ctx.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !cwd || Buffer.byteLength(cwd) > 1024)
    return undefined;
  try {
    const rootResult = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      signal: ctx.signal,
      timeout: 3_000,
    });
    const root = String(rootResult.stdout ?? "").trim();
    if (
      rootResult.code !== 0 ||
      rootResult.killed ||
      rootResult.stderr?.trim() ||
      !isAbsolute(root) ||
      Buffer.byteLength(root) > 1024
    )
      return { cwd };
    const inventory = await readGitWorktreeInventory(pi, {
      cwd,
      signal: ctx.signal,
      timeout: 3_000,
    });
    if (!inventory) return { cwd };
    const matches = inventory.filter((entry) => !entry.prunable && sameDirectory(entry.path, root));
    const entry = matches.length === 1 ? matches[0] : undefined;
    if (!entry?.head || (!entry.detached && !entry.branch)) return { cwd };
    return {
      cwd,
      git: {
        worktreeRoot: root,
        branch: entry.detached ? null : entry.branch!,
        head: entry.head,
      },
    };
  } catch {
    return { cwd };
  }
}
