import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  acquireCoordinatorAdmission,
  coordinatorAdmissionClaimIsCurrent,
  type ProcessLockClaim,
} from "./lock.ts";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  requireCompatibleBuild,
  requireCurrentLaunchArtifact,
  type RuntimeBuild,
} from "./compatibility.ts";
import { OperationError, type StructuredError } from "./errors.ts";
import { coordinatorSessionDirectory, reserveCoordinatorSession } from "./coordinator-session.ts";
import { readConfig } from "./config.ts";
import {
  describeStartupInventoryProblems,
  isCoordinatorStartupDispatchObsolete,
  reconcileCoordinatorStartup,
  coordinatorLaunchArgs,
} from "./coordinator-startup.ts";
import { sameDirectory } from "./directory-identity.ts";
import { gitRepositoryScope } from "./git.ts";
import {
  HerdrManagerPreparationFailure,
  HerdrStartFailure,
  coordinatorLaunchPaneAbsent,
  matchesExpectedSession,
  localRepositoryScope,
  paneProcess,
  prepareHerdrCoordinatorPane,
  startHerdrCoordinatorInPane,
  herdrSessionSnapshot,
  herdrSessionId,
  worktreeGroupScope,
  primaryWorkspaceRepository,
  requireHerdrPiIntegration,
  runHerdr,
  sameObservedSessionPath,
  startHerdrManagerInPane,
  type HerdrManagerPaneSelection,
} from "./herdr.ts";
import { launchCoreCoordinator, settleCoreCoordinatorReady } from "./herdr-core-execution.ts";
import { coreStartupProof, type OrdinaryCoreBinding } from "./herdr-core.ts";
import { TerminalLaunchUnverified } from "./terminal-backend.ts";
import { ensureManagerGitRepository } from "./manager-git.ts";
import { readSavedManagerSession } from "./manager-recovery.ts";
import {
  cloneRepository,
  createLocalRepositoryDirectory,
  parseRepositorySource,
  RepositoryCloneError,
  resolveCheckoutCloneSource,
  resolveLocalRepositoryPath,
  verifyLocalRepositoryPath,
} from "./repository.ts";
import {
  claimManagerStartupLock,
  coordinatorPresenceState,
  inspectManagerAuthorityRecord,
  managerAuthorityDirectory,
  managerDescriptorPath,
  peerRuntime,
  readLeadCoordinationState,
  readManagerDescriptorStatus,
  readManagerRecoveryReference,
  readPeerLeadRecord,
  samePeerLeadGeneration,
  settleCoordinatorStartAttempt,
  readCoordinatorStartAttempt,
  matchesStartupAttestation,
  sameManagerDescriptor,
  requireHerdrManagerPlacement,
  verifyManagerCoordinationAuthority,
  writeCoordinatorStartAttempt,
  type ChiefDescriptor,
  type LeadCoordinationState,
  type ManagerDescriptor,
  type ManagerRecoveryReference,
  type SupervisionRuntime,
  listCoordinatorStartupRecords,
  readCoordinatorStartupRecord,
  settleCoordinatorStartupRecord,
  type CoordinatorStartupRecord,
  type CoordinatorStartAttempt,
} from "./supervision.ts";
import {
  AGENT_COORDINATION_TOOLS,
  agentLaunchArgs,
  coordinatorLaunchConfiguration,
  notifyDefinitionWarning,
  resolveDefinition,
  type AgentDefinition,
} from "./agent-definitions.ts";

const STARTUP_TIMEOUT_MS = 90_000;
type Repository = Awaited<ReturnType<typeof gitRepositoryScope>>;

export type PrepareRepositoryParams =
  | { destination: string; source?: never }
  | { source: string; destination?: string };

export type StartCoordinatorParams =
  | ({ role: "manager"; definition?: string; message?: never } & (
      | { workspace: string; checkout?: never }
      | { workspace?: never; checkout: string }
    ))
  | { role: "lead"; workspace: string; definition?: string; message?: string };
type Session = { id: string; path: string };
type LaunchGuard = {
  version: 1;
  chiefRoot: string;
  action: "start" | "resume";
  session: Session;
  launchId?: string;
  previousCoordinator?: string;
  definition?: string;
  launchConfiguration?: string;
} & (
  | { core?: never; workspaceId: string; tabId: string; paneId: string; terminalId: string }
  | { core: true; workspaceId?: never; tabId?: never; paneId?: never; terminalId?: never }
);
function matchesManagerGuard(attempt: CoordinatorStartAttempt, guard: LaunchGuard): boolean {
  return (
    attempt.role === "manager" &&
    !!attempt.core === !!guard.core &&
    attempt.launchId === guard.launchId &&
    attempt.sessionId === guard.session.id &&
    sameObservedSessionPath(attempt.sessionFile, guard.session.path) &&
    attempt.workspaceId === guard.workspaceId &&
    attempt.tabId === guard.tabId &&
    attempt.paneId === guard.paneId &&
    attempt.terminalId === guard.terminalId
  );
}

function matchesManagerGuardRecord(
  record: CoordinatorStartupRecord,
  guard: LaunchGuard,
  repository: Repository,
): boolean {
  if (
    record.canonicalRepoKey !== repository.canonicalRepoKey ||
    !sameDirectory(record.checkoutPath, repository.checkoutPath)
  )
    return false;
  if (record.version === 2) return matchesManagerGuard(record, guard);
  return (
    guard.launchId === undefined &&
    (record.role === undefined || record.role === "manager") &&
    record.sessionId === guard.session.id &&
    record.workspaceId === guard.workspaceId &&
    record.paneId === guard.paneId &&
    (record.tabId === undefined || record.tabId === guard.tabId) &&
    (record.recoverySessionFile === undefined ||
      sameObservedSessionPath(record.recoverySessionFile, guard.session.path))
  );
}

function requireLaunchAttempt(runtime: SupervisionRuntime, expected: CoordinatorStartAttempt) {
  const attempt = readCoordinatorStartAttempt(runtime, expected.sessionId);
  if (!attempt || attempt.launchId !== expected.launchId)
    throw new Error("Coordinator startup attempt changed before readiness");
  if (attempt.phase === "failed")
    throw new Error(
      `Coordinator startup failed (${attempt.failure.stage}) for session ${attempt.sessionId}: ${attempt.failure.message}. Session preserved; inspect pane ${attempt.paneId} before retrying.`,
    );
  return attempt;
}

const LAUNCH_GUARD_MAX_BYTES = 8192;

export function listUnsettledManagerLaunches(runtime?: SupervisionRuntime): {
  complete: boolean;
  sessions: string[];
} {
  let directory: string;
  try {
    directory = managerAuthorityDirectory();
  } catch {
    return { complete: false, sessions: [] };
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { complete: true, sessions: [] };
    return { complete: false, sessions: [] };
  }
  const sessions: string[] = [];
  let complete = true;
  for (const name of names.filter((entry) => /^[0-9a-f]{64}\.json\.unsettled$/u.test(entry))) {
    try {
      const guard = readLaunchGuard(join(directory, name));
      if (guard && (!runtime || guard.chiefRoot === runtime.root)) sessions.push(guard.session.id);
    } catch {
      complete = false;
    }
  }
  return { complete, sessions };
}

function readLaunchGuard(path: string): LaunchGuard | undefined {
  if (!inspectManagerAuthorityRecord(path, LAUNCH_GUARD_MAX_BYTES)) return undefined;
  const record = JSON.parse(readFileSync(path, "utf8")) as Partial<LaunchGuard> | null;
  const identity = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
  if (
    record?.version !== 1 ||
    !identity(record.chiefRoot) ||
    !isAbsolute(record.chiefRoot) ||
    (record.action !== "start" && record.action !== "resume") ||
    !record.session ||
    !identity(record.session.id) ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.session.id) ||
    !identity(record.session.path) ||
    !isAbsolute(record.session.path) ||
    (record.core === true
      ? record.action !== "start" ||
        !record.launchId ||
        record.workspaceId !== undefined ||
        record.tabId !== undefined ||
        record.paneId !== undefined ||
        record.terminalId !== undefined
      : record.core !== undefined ||
        !identity(record.workspaceId) ||
        !identity(record.tabId) ||
        !identity(record.paneId) ||
        !identity(record.terminalId)) ||
    (record.launchId !== undefined &&
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.launchId)) ||
    (record.previousCoordinator !== undefined && !identity(record.previousCoordinator)) ||
    (record.definition !== undefined && !identity(record.definition)) ||
    (record.launchConfiguration !== undefined &&
      (typeof record.launchConfiguration !== "string" ||
        !/^[0-9a-f]{64}$/u.test(record.launchConfiguration)))
  )
    throw new Error("Invalid unsettled Manager launch record");
  return record as LaunchGuard;
}

// The repository startup lock serializes publication and removal of this guard.
function syncLaunchGuardDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dirname(path), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeLaunchGuard(path: string, record: LaunchGuard): void {
  const content = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(content) > LAUNCH_GUARD_MAX_BYTES)
    throw new Error("Unsettled Manager launch record is too large");
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT")
        throw new AggregateError(
          [error, cleanupError],
          "Could not publish Manager launch guard or clean up its temporary file",
        );
    }
    throw error;
  }
}

function clearLaunchGuard(path: string): void {
  unlinkSync(path);
  syncLaunchGuardDirectory(path);
}

type ProjectResult =
  | { status: "prepared" | "cancelled"; repository: string }
  | {
      status: "started" | "resumed" | "already_running" | "resume_required";
      repository: string;
      definition?: string;
    }
  | {
      status: "lead_started";
      reused?: true;
      workspaceId: string;
      checkout: string;
      session: { id: string; path: string };
      definition: string;
      initialMessage: "not_requested" | "queued" | "not_queued";
      messageResult?: unknown;
      supervisor: "chief" | "manager" | "unknown";
    }
  | {
      status: "partial_failure";
      repository: string;
      stage: string;
      reason: string;
      error?: StructuredError;
      placement?: HerdrManagerPreparationFailure["placement"];
      session?: { id: string; path: string };
    };

type Host = {
  assertChief(ctx: ExtensionContext): Promise<void>;
  runtime(): SupervisionRuntime;
  build: RuntimeBuild;
  extensionPath: string;
  managerTools?: readonly string[];
  coreOwner?(): OrdinaryCoreBinding;
  verifyCoreManager?(ctx: ExtensionContext, descriptor: ManagerDescriptor): Promise<boolean>;
  assertCoreActivation?(): void;
  chiefLeaseId?(): string;
  resolveDefinition?(category: "manager", name: string, projectRoot?: string): AgentDefinition;
  remoteIdentity(
    ctx: ExtensionContext,
    descriptor: Pick<
      ChiefDescriptor,
      "piSessionId" | "piSessionFile" | "paneId" | "tabId" | "workspaceId"
    >,
  ): Promise<unknown>;
  sendInitialLeadMessage?(
    sessionId: string,
    message: string,
    ctx: ExtensionContext,
  ): Promise<unknown>;
};

function partial(
  repository: string,
  stage: string,
  error: unknown,
  placement?: HerdrManagerPreparationFailure["placement"],
  session?: Session,
): ProjectResult {
  const launch = error instanceof AggregateError ? error.cause : error;
  const primary = launch instanceof HerdrStartFailure ? launch.cause : launch;
  if (error instanceof HerdrManagerPreparationFailure) placement ??= error.placement;
  return {
    status: "partial_failure",
    repository,
    stage,
    reason: error instanceof Error ? error.message : String(error),
    ...(primary instanceof OperationError && primary.detail.category === "incompatible_build"
      ? {
          error: {
            ...primary.detail,
            ...(error instanceof AggregateError
              ? {
                  cleanup: {
                    category: "internal_failure",
                    operation: "rollback",
                    message: String(error.errors[1]),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(placement ? { placement } : {}),
    ...(session ? { session } : {}),
  };
}

function captureManagerDescriptor(canonicalRepoKey: string) {
  const descriptorPath = managerDescriptorPath(canonicalRepoKey);
  return {
    descriptorPath,
    assertCurrent: () => {
      if (managerDescriptorPath(canonicalRepoKey) !== descriptorPath)
        throw new Error("Manager authority location changed during observation");
    },
  };
}

function releaseManagerStartupLock(
  lock: ReturnType<typeof claimManagerStartupLock> | undefined,
  failure?: { error: unknown },
): void {
  try {
    lock?.release();
  } catch (releaseError) {
    if (!failure) throw releaseError;
    const { error } = failure;
    const cleanup = new Error(
      `Manager startup lock could not be released: ${String(releaseError)}`,
      { cause: releaseError },
    );
    throw new AggregateError([error, cleanup], `${String(error)}; ${cleanup.message}`, {
      cause: error instanceof AggregateError ? error.cause : error,
    });
  }
}

function managerDefinition(
  name: string,
  checkout: string,
  agentDir: string,
  ctx: ExtensionContext,
  host: Host,
): AgentDefinition {
  const trusted = new ProjectTrustStore(agentDir).get(checkout) === true;
  return host.resolveDefinition
    ? host.resolveDefinition("manager", name, trusted ? checkout : undefined)
    : resolveDefinition("manager", name, {
        ...(trusted ? { projectRoot: checkout } : {}),
        onWarning: (message) => notifyDefinitionWarning(ctx, message),
      });
}

function readSavedRole(session: Session, checkout: string) {
  return readSavedManagerSession(session, { checkout }).role;
}

function matchesSession(reference: ManagerRecoveryReference, session: Session) {
  return (
    reference.piSessionId === session.id &&
    sameObservedSessionPath(reference.piSessionFile, session.path)
  );
}

export function createChiefProjectRuntime(pi: ExtensionAPI, host: Host) {
  const retainedManagerStartupLocks = new Map<string, ReturnType<typeof claimManagerStartupLock>>();
  const claimChiefManagerStartupLock = (canonicalRepoKey: string) => {
    const retained = retainedManagerStartupLocks.get(canonicalRepoKey);
    if (retained) {
      retained.release();
      if (retainedManagerStartupLocks.get(canonicalRepoKey) === retained)
        retainedManagerStartupLocks.delete(canonicalRepoKey);
    }
    return claimManagerStartupLock(canonicalRepoKey);
  };
  const releaseChiefManagerStartupLock = (
    canonicalRepoKey: string,
    lock: ReturnType<typeof claimManagerStartupLock> | undefined,
    failure?: { error: unknown },
  ) => {
    try {
      releaseManagerStartupLock(lock, failure);
    } catch (error) {
      if (lock) retainedManagerStartupLocks.set(canonicalRepoKey, lock);
      throw error;
    }
  };

  async function prepareRepository(
    params: PrepareRepositoryParams,
    ctx: ExtensionContext,
  ): Promise<ProjectResult> {
    await host.assertChief(ctx);
    const { signal } = ctx;
    if (params.source !== undefined) {
      const source = parseRepositorySource(params.source);
      const remote =
        source.kind === "local"
          ? await resolveCheckoutCloneSource(pi, source.path, signal)
          : source;
      await host.assertChief(ctx);
      try {
        const repository = await cloneRepository(pi, remote.url, readConfig().projectsDirectory, {
          destination: params.destination,
          signal,
          effectiveCheckoutOrigin: source.kind === "local",
        });
        return { status: "prepared", repository: repository.checkoutPath };
      } catch (error) {
        if (error instanceof RepositoryCloneError)
          return partial(error.destination, error.stage, error);
        throw error;
      }
    }
    if (params.destination === undefined)
      throw new Error("Repository preparation requires a source or destination");
    let selected = resolveLocalRepositoryPath(params.destination);
    const { path: target } = selected;
    if (dirname(target) === target)
      throw new Error("A filesystem root cannot be a repository destination");

    const existing = await ensureManagerGitRepository(pi, selected.anchor, {
      signal,
      createIfMissing: false,
    });
    if (existing) {
      verifyLocalRepositoryPath(selected);
      if (!selected.exists) throw new Error("Cannot initialize inside an enclosing Git repository");
      return { status: "prepared", repository: existing.checkoutPath };
    }

    if (!readConfig().chiefGitBootstrapWithoutConfirmation) {
      if (!ctx.hasUI) throw new Error("Chief requires interactive confirmation to initialize Git");
      if (
        !(await ctx.ui.confirm(
          "Prepare Git repository?",
          `Initialize Git at ${target}, creating the directory if missing? Existing files will not be committed.`,
          { signal },
        ))
      )
        return { status: "cancelled", repository: target };
    }
    const verifyApprovedTarget = async () => {
      await host.assertChief(ctx);
      signal?.throwIfAborted();
      verifyLocalRepositoryPath(selected);
    };
    await verifyApprovedTarget();
    try {
      if (!selected.exists) selected = createLocalRepositoryDirectory(selected);
      const repository = await ensureManagerGitRepository(pi, target, {
        signal,
        createIfMissing: true,
        preserveExisting: true,
        verifyApprovedTarget,
      });
      if (!repository) throw new Error("Git repository could not be prepared");
      return { status: "prepared", repository: repository.checkoutPath };
    } catch (error) {
      return partial(target, "git_setup", error);
    }
  }

  async function verifyActive(
    ctx: ExtensionContext,
    runtime: SupervisionRuntime,
    repository: Repository,
    descriptor: ManagerDescriptor,
    terminalId?: string,
    assertCurrent = captureManagerDescriptor(repository.canonicalRepoKey).assertCurrent,
  ) {
    const { signal } = ctx;
    if (descriptor.nativeIdentity && host.coreOwner) {
      if (!(await host.verifyCoreManager?.(ctx, descriptor)))
        throw new Error("Core Manager identity could not be verified");
    } else {
      const placement = requireHerdrManagerPlacement(descriptor);
      const scope = await localRepositoryScope(
        pi,
        { ...ctx, cwd: repository.checkoutPath },
        placement.workspaceId,
        signal,
      );
      if (
        !scope.isPrimary ||
        scope.repoKey !== descriptor.repoKey ||
        scope.canonicalRepoKey !== repository.canonicalRepoKey ||
        !sameDirectory(scope.checkoutPath, repository.checkoutPath)
      )
        throw new Error("Manager Herdr repository placement changed");
      verifyManagerCoordinationAuthority(
        descriptor,
        readLeadCoordinationState(runtime, descriptor.piSessionId),
        host.build,
        requireCompatibleBuild,
      );
      if (!(await host.remoteIdentity(ctx, placement)))
        throw new Error("Manager Herdr placement or session identity could not be verified");
      await verifyPaneProcess(ctx, repository, placement, placement.claim.pid, terminalId);
    }
    await host.assertChief(ctx);
    assertCurrent();
    const current = readManagerDescriptorStatus(runtime, repository.canonicalRepoKey);
    if (!current?.live || !sameManagerDescriptor(current.descriptor, descriptor))
      throw new Error("Manager authority changed during verification");
  }

  async function verifyPaneProcess(
    ctx: ExtensionContext,
    repository: Repository,
    placement: { paneId: string; tabId: string; workspaceId: string },
    pid: number,
    terminalId?: string,
  ) {
    const { signal } = ctx;
    const pane = (await runHerdr(pi, ctx, ["pane", "get", placement.paneId], { signal }))?.pane;
    if (
      pane?.pane_id !== placement.paneId ||
      pane.tab_id !== placement.tabId ||
      pane.workspace_id !== placement.workspaceId ||
      (terminalId !== undefined && pane.terminal_id !== terminalId) ||
      typeof pane.cwd !== "string" ||
      !sameDirectory(pane.cwd, repository.checkoutPath)
    )
      throw new Error("Manager Herdr pane no longer matches the repository");
    const process = await paneProcess(pi, ctx, placement.paneId, signal, undefined, true);
    if (!process?.foreground_processes?.some((entry) => entry.pid === pid))
      throw new Error("Manager lease owner is not the exact running Herdr pane process");
  }

  async function verifyStartupGeneration(
    ctx: ExtensionContext,
    state: LeadCoordinationState,
    placement: Pick<
      Extract<CoordinatorStartAttempt, { workspaceId: string }>,
      "sessionFile" | "workspaceId" | "tabId" | "paneId"
    >,
    role: "manager" | "lead",
    options: { managerPid?: number; admission?: ProcessLockClaim } = {},
  ): Promise<boolean> {
    // Outside Linux the process lock cannot distinguish a reused PID from its
    // original owner; only a fresh launch has an independently current credential.
    const verifiable = () =>
      process.platform === "linux" ||
      (!!options.admission && coordinatorAdmissionClaimIsCurrent(options.admission));
    if (!verifiable()) return false;
    const peers = peerRuntime();
    const observe = () => {
      const peer = readPeerLeadRecord(peers, state.piSessionId);
      if (
        !peer ||
        peer.socket !== process.env.HERDR_SOCKET_PATH ||
        peer.role !== role ||
        peer.sessionKind !== "ordinary" ||
        peer.instanceId !== state.instanceId ||
        peer.workspaceId !== placement.workspaceId ||
        peer.tabId !== placement.tabId ||
        peer.paneId !== placement.paneId ||
        !peer.expectedSessionPath ||
        !sameObservedSessionPath(peer.expectedSessionPath, placement.sessionFile)
      )
        return undefined;
      const current = coordinatorPresenceState(peer);
      return current?.startupAttestation &&
        isDeepStrictEqual(current.startupAttestation, state.startupAttestation)
        ? peer
        : undefined;
    };
    const peer = observe();
    if (!peer) return false;
    // Manager readiness already verified its repository lease owner in this pane.
    if (options.managerPid !== undefined) return peer.claim.pid === options.managerPid;
    const paneOwner = await paneProcess(pi, ctx, placement.paneId, ctx.signal, undefined, true);
    if (!paneOwner?.foreground_processes?.some((entry) => entry.pid === peer.claim.pid))
      return false;
    const current = observe();
    return !!current && samePeerLeadGeneration(current, peer) && verifiable();
  }

  async function verifyLaunchReady(
    ctx: ExtensionContext,
    runtime: SupervisionRuntime,
    repository: Repository,
    descriptor: ManagerDescriptor,
    guard: LaunchGuard,
    assertCurrent: () => void,
    admission?: ProcessLockClaim,
  ): Promise<boolean> {
    if (guard.core) return false;
    const { session } = guard;
    const placement = requireHerdrManagerPlacement(descriptor);
    if (
      descriptor.piSessionId !== session.id ||
      !descriptor.piSessionFile ||
      !sameObservedSessionPath(descriptor.piSessionFile, session.path) ||
      placement.workspaceId !== guard.workspaceId ||
      placement.tabId !== guard.tabId ||
      placement.paneId !== guard.paneId
    )
      throw new Error("Manager lease does not match the requested Pi session and pane");
    const currentRecovery = () =>
      readManagerRecoveryReference(runtime, repository.canonicalRepoKey);
    const recovery = currentRecovery();
    if (recovery && !matchesSession(recovery, session))
      throw new Error("Manager recovery reference does not match the requested Pi session");
    const coordinator = readLeadCoordinationState(runtime, session.id);
    const attempt = readCoordinatorStartupRecord(runtime, session.id);
    if (
      !guard.launchId ||
      (attempt
        ? attempt.version !== 2 ||
          !matchesManagerGuardRecord(attempt, guard, repository) ||
          !matchesStartupAttestation(coordinator, attempt, host.build)
        : // The parent can crash between exact settlement and guard removal.
          coordinator?.startupAttestation?.launchId !== guard.launchId)
    )
      return false;
    if (
      !recovery ||
      !coordinator ||
      coordinator.instanceId === guard.previousCoordinator ||
      readSavedRole(session, repository.checkoutPath) !== "manager"
    )
      return false;
    if (
      guard.launchConfiguration !== undefined &&
      coordinator.startupAttestation?.launchConfiguration !== guard.launchConfiguration
    ) {
      if (coordinator.startupAttestation?.launchConfiguration !== undefined)
        throw new Error("Manager startup attested a different launch configuration");
      return false;
    }
    await verifyActive(ctx, runtime, repository, descriptor, guard.terminalId, assertCurrent);
    assertCurrent();
    const confirmed = currentRecovery();
    if (!confirmed || !matchesSession(confirmed, session))
      throw new Error("Manager recovery reference changed during readiness verification");
    return verifyStartupGeneration(
      ctx,
      coordinator,
      { ...guard, sessionFile: session.path },
      "manager",
      {
        managerPid: descriptor.claim.pid,
        admission:
          attempt?.version === 2 && isDeepStrictEqual(attempt.admission, admission)
            ? admission
            : undefined,
      },
    );
  }

  async function reconcileReadyManagerLaunch(
    ctx: ExtensionContext,
    target: {
      sessionId: string;
      workspaceId: string;
      tabId: string;
      paneId: string;
      instanceId: string;
    },
    settle: boolean,
    revalidate?: () => Promise<unknown>,
  ): Promise<boolean> {
    await host.assertChief(ctx);
    const runtime = host.runtime();
    const repository = await primaryWorkspaceRepository(pi, ctx, target.workspaceId, ctx.signal);
    const lock = settle ? claimChiefManagerStartupLock(repository.canonicalRepoKey) : undefined;
    let failure: { error: unknown } | undefined;
    try {
      const { descriptorPath, assertCurrent } =
        lock ?? captureManagerDescriptor(repository.canonicalRepoKey);
      const guardPath = descriptorPath + ".unsettled";
      assertCurrent();
      const guard = readLaunchGuard(guardPath);
      if (
        guard?.chiefRoot !== runtime.root ||
        guard.session.id !== target.sessionId ||
        guard.workspaceId !== target.workspaceId ||
        guard.tabId !== target.tabId ||
        guard.paneId !== target.paneId
      )
        return false;
      const attempt = readCoordinatorStartupRecord(runtime, target.sessionId);
      const ready = async () => {
        assertCurrent();
        const active = readManagerDescriptorStatus(runtime, repository.canonicalRepoKey);
        const verified =
          active?.live &&
          (await verifyLaunchReady(
            ctx,
            runtime,
            repository,
            active.descriptor,
            guard,
            assertCurrent,
          ));
        assertCurrent();
        return (
          verified &&
          readLeadCoordinationState(runtime, target.sessionId)?.instanceId === target.instanceId &&
          isDeepStrictEqual(readCoordinatorStartupRecord(runtime, target.sessionId), attempt) &&
          isDeepStrictEqual(readLaunchGuard(guardPath), guard)
        );
      };
      const verified = await ready();
      assertCurrent();
      if (!verified) return false;
      if (settle) {
        await revalidate?.();
        await host.assertChief(ctx);
        const confirmed = await ready();
        assertCurrent();
        if (!confirmed) return false;
        if (attempt && !settleCoordinatorStartupRecord(runtime, attempt)) return false;
        clearLaunchGuard(guardPath);
      }
      return true;
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      releaseChiefManagerStartupLock(repository.canonicalRepoKey, lock, failure);
    }
  }

  async function resolveWorkspaceCheckout(workspaceId: string, ctx: ExtensionContext) {
    if (!workspaceId.trim() || workspaceId.includes("\0"))
      throw new Error("workspace must be an exact Herdr workspace ID");
    const { signal } = ctx;
    const snapshot = await herdrSessionSnapshot(pi, ctx, signal);
    const matches = snapshot.workspaces.filter((item) => item?.workspace_id === workspaceId);
    if (matches.length !== 1)
      throw new Error("Selected Herdr workspace is missing or ambiguous in the current profile");
    const workspace = matches[0]!;
    const membershipPath = workspace.worktree?.checkout_path;
    const observedPaths =
      typeof membershipPath === "string" && isAbsolute(membershipPath)
        ? [membershipPath]
        : snapshot.panes
            .filter(
              (pane) =>
                pane?.workspace_id === workspaceId &&
                typeof pane.cwd === "string" &&
                isAbsolute(pane.cwd),
            )
            .map((pane) => pane.cwd as string);
    const uniquePaths = new Map<string, string>();
    for (const path of observedPaths) {
      try {
        uniquePaths.set(realpathSync(path), path);
      } catch {}
    }
    if (uniquePaths.size !== 1)
      throw new Error(
        "Selected workspace checkout is not established by one exact Herdr observation",
      );
    const checkout = realpathSync([...uniquePaths.keys()][0]!);
    let repository: Repository | undefined;
    try {
      repository = await gitRepositoryScope(pi, checkout, signal);
      if (!sameDirectory(repository.checkoutPath, checkout))
        throw new Error("Selected workspace does not resolve to its exact Git checkout root");
      if (
        workspace.worktree &&
        (!sameDirectory(workspace.worktree.checkout_path, repository.checkoutPath) ||
          !sameDirectory(workspace.worktree.repo_key, repository.canonicalRepoKey) ||
          workspace.worktree.is_linked_worktree !== !repository.isPrimary)
      )
        throw new Error("Herdr workspace association conflicts with Git checkout identity");
    } catch (error) {
      signal?.throwIfAborted();
      if (workspace.worktree)
        throw new Error(`Selected Git workspace could not be verified: ${String(error)}`);
      // A workspace without Herdr worktree metadata may be non-Git. Confirm that
      // Git did not resolve it into an enclosing repository before treating its
      // exact observed directory as an ordinary checkout.
      const probe = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
        cwd: checkout,
        signal,
        timeout: 2_000,
      });
      if (probe.killed || probe.code === 0 || !/not a git repository/iu.test(probe.stderr ?? ""))
        throw new Error("Selected workspace checkout is not unambiguously Git or non-Git");
    }

    return { checkout, repository };
  }

  async function manage(
    action: "start" | "resume",
    workspaceId: string,
    definitionName: string | undefined,
    ctx: ExtensionContext,
  ): Promise<ProjectResult> {
    const core = host.coreOwner?.();
    const native = core && {
      backend: "core" as const,
      endpoint: core.server.endpoint,
      serverId: core.server.id,
    };
    const admission = acquireCoordinatorAdmission(undefined, native);
    try {
      return await manageUnderAdmission(
        action,
        workspaceId,
        definitionName,
        ctx,
        admission.claim,
        core,
      );
    } finally {
      admission.release();
    }
  }

  async function manageUnderAdmission(
    action: "start" | "resume",
    workspaceId: string,
    definitionName: string | undefined,
    ctx: ExtensionContext,
    admissionClaim: ProcessLockClaim,
    core?: OrdinaryCoreBinding,
  ): Promise<ProjectResult> {
    await host.assertChief(ctx);
    if (core && action !== "start") throw new Error("Core Manager recovery is unavailable");
    const { signal } = ctx;
    if (!workspaceId.trim() || workspaceId.includes("\0") || (core && !isAbsolute(workspaceId)))
      throw new Error(
        core
          ? "checkout must be an exact primary Git checkout path"
          : "workspace must be an exact Herdr workspace ID",
      );
    const resolvePrimaryWorkspace = async (): Promise<Repository> => {
      await host.assertChief(ctx);
      const repository = core
        ? await gitRepositoryScope(pi, workspaceId, signal)
        : await primaryWorkspaceRepository(pi, ctx, workspaceId, signal);
      if (core && (!repository.isPrimary || repository.checkoutPath !== workspaceId))
        throw new Error("Core Manager requires the exact canonical primary Git checkout path");
      await host.assertChief(ctx);
      return repository;
    };
    const repository = await resolvePrimaryWorkspace();
    const repositoryPath = repository.checkoutPath;
    const verifyAdmission = () => {
      signal?.throwIfAborted();
      if (
        !coordinatorAdmissionClaimIsCurrent(
          admissionClaim,
          undefined,
          core && { backend: "core", endpoint: core.server.endpoint, serverId: core.server.id },
        )
      )
        throw new Error("Coordinator admission changed during Manager startup reconciliation");
    };
    const verifyPrimaryWorkspace = async () => {
      const current = await resolvePrimaryWorkspace();
      if (
        !sameDirectory(current.checkoutPath, repositoryPath) ||
        !sameDirectory(current.canonicalRepoKey, repository.canonicalRepoKey)
      )
        throw new Error("Selected primary Git checkout changed before Manager launch");
    };
    let stage = "manager_check";
    let placement: HerdrManagerPreparationFailure["placement"] | undefined;
    let session: Session | undefined;
    try {
      const { canonicalRepoKey } = repository;
      const runtime = host.runtime();
      const lock = claimChiefManagerStartupLock(canonicalRepoKey);
      let attempt: Extract<CoordinatorStartAttempt, { phase: "pending" }> | undefined;
      let launchMayHaveStarted = false;
      let failure: { error: unknown } | undefined;
      const { assertCurrent } = lock;
      const guardPath = lock.descriptorPath + ".unsettled";
      const readStatus = (onPending?: Parameters<typeof readManagerDescriptorStatus>[2]) => {
        assertCurrent();
        return readManagerDescriptorStatus(runtime, canonicalRepoKey, onPending);
      };
      const readGuard = () => {
        assertCurrent();
        return readLaunchGuard(guardPath);
      };
      try {
        const withCoreAuthority = <T>(leaseId: string, perform: () => T) => {
          verifyAdmission();
          if (!host.assertCoreActivation || host.chiefLeaseId?.() !== leaseId)
            throw new Error("Core Chief lease changed");
          host.assertCoreActivation();
          assertCurrent();
          return perform();
        };
        const coreManagerReady = (
          guard: LaunchGuard,
          execution: ReturnType<typeof coreStartupProof>,
        ) => {
          const status = readStatus();
          const descriptor = status?.descriptor;
          const recovery = readManagerRecoveryReference(runtime, canonicalRepoKey);
          return (
            isDeepStrictEqual(readGuard(), guard) &&
            !!status?.live &&
            !!descriptor?.nativeIdentity &&
            descriptor.claim.pid === execution.process.pid &&
            isDeepStrictEqual(descriptor.nativeIdentity.binding, execution) &&
            !!recovery &&
            matchesSession(recovery, guard.session) &&
            readSavedRole(guard.session, repositoryPath) === "manager"
          );
        };
        await host.assertChief(ctx);
        stage = "unsettled_launch";
        let priorGuard: LaunchGuard | undefined;
        try {
          priorGuard = readGuard();
        } catch (error) {
          throw new Error(
            `Cannot verify the prior Manager launch record. Ask the operator to reconcile the record at ${guardPath} with Herdr state before retrying. ${String(error)}`,
            { cause: error },
          );
        }
        if (priorGuard) {
          if (priorGuard.chiefRoot !== runtime.root)
            throw new Error(
              "A prior Manager launch from another Pi profile or Herdr socket is unsettled. Reconcile it in the originating runtime before retrying.",
            );
          if (core && priorGuard.core) {
            const guard = priorGuard;
            const prior = readCoordinatorStartupRecord(runtime, guard.session.id);
            if (
              prior?.version === 2 &&
              prior.phase === "claimed" &&
              prior.core &&
              matchesManagerGuardRecord(prior, guard, repository) &&
              host.chiefLeaseId?.() === prior.core.leaseId &&
              (definitionName === undefined || definitionName === prior.definition)
            ) {
              await verifyPrimaryWorkspace();
              const leaseId = prior.core.leaseId;
              const ready = await settleCoreCoordinatorReady(core, ctx, runtime, prior, {
                build: host.build,
                launchConfiguration: guard.launchConfiguration,
                signal,
                withAuthority: (perform) => withCoreAuthority(leaseId, perform),
                verifyReady: (execution) => coreManagerReady(guard, execution),
                afterSettlement: () => clearLaunchGuard(guardPath),
              });
              assertCurrent();
              if (ready) return { status: "already_running", repository: repositoryPath };
            }
          }
          if (priorGuard.core || core)
            throw new Error(
              "A prior Manager launch is unsettled; reconcile the exact attempt before retrying",
            );
          try {
            const active = readStatus();
            const prior = readCoordinatorStartupRecord(runtime, priorGuard.session.id);
            const verifyGuard = () => {
              if (
                !isDeepStrictEqual(readGuard(), priorGuard) ||
                !isDeepStrictEqual(
                  readCoordinatorStartupRecord(runtime, priorGuard.session.id),
                  prior,
                )
              )
                throw new Error("Manager guard or startup record changed during reconciliation");
            };
            if (prior && !matchesManagerGuardRecord(prior, priorGuard, repository))
              throw new Error("Manager startup record does not match the repository launch guard");
            if (
              active?.live &&
              (await verifyLaunchReady(
                ctx,
                runtime,
                repository,
                active.descriptor,
                priorGuard,
                assertCurrent,
              ))
            ) {
              verifyAdmission();
              verifyGuard();
              if (prior && !settleCoordinatorStartupRecord(runtime, prior))
                throw new Error("Manager startup record disappeared during settlement");
              clearLaunchGuard(guardPath);
              return { status: "already_running", repository: repositoryPath };
            }
            await verifyPrimaryWorkspace();
            const absent = () =>
              coordinatorLaunchPaneAbsent(
                pi,
                ctx,
                {
                  workspaceId: priorGuard.workspaceId,
                  paneId: priorGuard.paneId,
                  sessionId: priorGuard.session.id,
                  sessionFile: priorGuard.session.path,
                },
                signal,
              );
            if (
              active?.live ||
              (prior ? !isCoordinatorStartupDispatchObsolete(prior) : !priorGuard.launchId) ||
              !(await absent())
            )
              throw new Error("The exact Manager is neither verified ready nor proven absent");
            await host.assertChief(ctx);
            if (!(await absent()))
              throw new Error("Manager placement changed during startup reconciliation");
            verifyAdmission();
            // Keep the guard until both native absence and exact settlement are known.
            if (readStatus()?.live)
              throw new Error("Manager authority appeared during startup reconciliation");
            verifyGuard();
            if (
              prior &&
              (!isCoordinatorStartupDispatchObsolete(prior) ||
                !settleCoordinatorStartupRecord(runtime, prior))
            )
              throw new Error("Manager dispatch or exact startup record settlement is uncertain");
            clearLaunchGuard(guardPath);
          } catch (error) {
            throw new Error(
              `Prior Manager ${priorGuard.action} for Pi session ${priorGuard.session.id} in Herdr pane ${priorGuard.paneId} is unsettled. Inspect that exact session and pane in the initiating Herdr runtime before retrying; no new Pi process was launched. Retry after the exact pane is proven absent or the Manager reaches readiness. If native evidence remains inconclusive, the operator must reconcile the retained launch record at ${guardPath}. ${String(error)}`,
              { cause: error },
            );
          }
        }
        stage = "manager_check";
        const inventory = listCoordinatorStartupRecords(runtime);
        if (inventory.problems.length)
          throw new Error(describeStartupInventoryProblems(inventory.problems));
        const requestedSessionId = readManagerRecoveryReference(
          runtime,
          canonicalRepoKey,
        )?.piSessionId;
        for (const prior of inventory.records) {
          const managerRecord = prior.role === "manager" || prior.role === undefined;
          if (
            !(managerRecord && prior.canonicalRepoKey === canonicalRepoKey) &&
            prior.sessionId !== requestedSessionId
          )
            continue;
          if (core || (prior.version === 2 && prior.core))
            throw new Error("Conflicting Core startup evidence must be verified by its owner");
          await verifyPrimaryWorkspace();
          const absent = () =>
            coordinatorLaunchPaneAbsent(
              pi,
              ctx,
              {
                workspaceId: prior.workspaceId,
                paneId: prior.paneId,
                sessionId: prior.sessionId,
                sessionFile: prior.version === 2 ? prior.sessionFile : prior.recoverySessionFile,
              },
              signal,
            );
          if (
            !managerRecord ||
            prior.canonicalRepoKey !== canonicalRepoKey ||
            !sameDirectory(prior.checkoutPath, repositoryPath) ||
            readStatus()?.live ||
            !isCoordinatorStartupDispatchObsolete(prior) ||
            !(await absent())
          )
            throw new Error(
              `Manager session ${prior.sessionId} has an unsettled startup without a verified repository guard`,
            );
          await host.assertChief(ctx);
          if (!(await absent()))
            throw new Error("Manager placement changed during startup reconciliation");
          verifyAdmission();
          if (
            readGuard() ||
            readStatus()?.live ||
            !isCoordinatorStartupDispatchObsolete(prior) ||
            !settleCoordinatorStartupRecord(runtime, prior)
          )
            throw new Error("Manager authority or startup evidence changed during reconciliation");
        }
        const active = readStatus();
        if (active?.live && action === "start") {
          // Optional auto-activation holds live authority without a durable role.
          await verifyActive(ctx, runtime, repository, active.descriptor, undefined, assertCurrent);
          if (definitionName) {
            const sessionFile = active.descriptor.piSessionFile;
            const sessionId = active.descriptor.piSessionId;
            const binding =
              sessionFile && sessionId
                ? readSavedManagerSession(
                    { id: sessionId, path: sessionFile },
                    { checkout: repositoryPath },
                  ).definition
                : undefined;
            const name = binding?.category === "manager" ? binding.name : "manager";
            if (name !== definitionName)
              throw new Error(
                `An active Manager uses definition ${name}; it cannot be replaced with ${definitionName}`,
              );
          }
          return { status: "already_running", repository: repositoryPath };
        }

        stage = "recovery";
        const readRecovery = () => {
          const recovery = readManagerRecoveryReference(runtime, canonicalRepoKey);
          if (!recovery) return undefined;
          const saved = {
            id: recovery.piSessionId,
            path: realpathSync(recovery.piSessionFile),
          };
          if (readSavedRole(saved, repositoryPath) !== "manager")
            throw new Error("Saved Pi session does not have a persisted Manager role");
          return saved;
        };
        session = readRecovery();
        if (!session && action === "resume")
          throw new Error("No saved Manager session is available for this repository");
        if (session && action === "start") {
          const binding = readSavedManagerSession(session, {
            checkout: repositoryPath,
          }).definition;
          if (definitionName && binding?.category === "manager" && definitionName !== binding.name)
            throw new Error(
              `Manager definition ${binding.name} is saved for this session; it cannot be replaced with ${definitionName}`,
            );
          return {
            status: "resume_required",
            repository: repositoryPath,
            ...(binding?.category === "manager" ? { definition: binding.name } : {}),
          };
        }

        stage = "manager_check";
        if (active?.live) {
          const descriptor = active.descriptor;
          if (
            !session ||
            !descriptor.piSessionFile ||
            descriptor.piSessionId !== session.id ||
            !sameObservedSessionPath(descriptor.piSessionFile, session.path)
          )
            throw new Error("A different Manager session is already active");
          await verifyActive(ctx, runtime, repository, descriptor, undefined, assertCurrent);
          return { status: "already_running", repository: repositoryPath };
        }

        stage = "preflight";
        requireCurrentLaunchArtifact(
          host.build,
          host.extensionPath,
          action === "start" ? "start_coordinator" : "resume_manager",
        );
        const agentDir = resolve(getAgentDir());
        const savedBinding = session
          ? readSavedManagerSession(session, { checkout: repositoryPath }).definition
          : undefined;
        const managerBinding = savedBinding?.category === "manager" ? savedBinding : undefined;
        const selectedName = managerBinding?.name ?? definitionName ?? "manager";
        const definition = managerDefinition(selectedName, repositoryPath, agentDir, ctx, host);
        if (session && definitionName && managerBinding?.name !== definitionName)
          throw new Error(
            `Manager session is bound to ${managerBinding?.name ?? "manager"}; it cannot be replaced with ${definitionName}`,
          );
        const launchArgs = agentLaunchArgs(definition, {
          cwd: repositoryPath,
          // Pi's native allowlist filters registration. The runtime decides
          // which Agent tools to expose from the role policy and owned work.
          requiredTools: [...(host.managerTools ?? []), ...AGENT_COORDINATION_TOOLS],
          nativeCoordinatorDefaults: true,
          omitBodyPrompt: true,
        });
        const launchConfiguration = coordinatorLaunchConfiguration(definition, repositoryPath);
        if (core) {
          stage = "session";
          const projectTrusted = new ProjectTrustStore(agentDir).get(repositoryPath) === true;
          if (!projectTrusted) throw new Error("Core Manager requires a trusted checkout");
          await verifyPrimaryWorkspace();
          assertCurrent();
          const target = (session = reserveCoordinatorSession(
            repositoryPath,
            coordinatorSessionDirectory(repositoryPath, agentDir),
          ));
          const launchId = randomUUID();
          const leaseId = host.chiefLeaseId?.();
          if (!leaseId || !host.assertCoreActivation)
            throw new Error("Core Chief authority is unavailable");
          const guard: LaunchGuard = {
            version: 1,
            chiefRoot: runtime.root,
            action: "start",
            session: target,
            core: true,
            launchId,
            launchConfiguration,
          };
          stage = "launch";
          try {
            const ready = await launchCoreCoordinator(
              core,
              ctx,
              runtime,
              {
                version: 2,
                phase: "pending",
                role: "manager",
                createdAt: Date.now(),
                launchId,
                sessionId: target.id,
                sessionFile: target.path,
                canonicalRepoKey,
                checkoutPath: repositoryPath,
                definition: selectedName,
                admission: admissionClaim,
                core: { owner: coreStartupProof(core), leaseId },
              },
              {
                extensionPath: host.extensionPath,
                agentArgs: launchArgs,
                signal,
                withAuthority: (perform) => withCoreAuthority(leaseId, perform),
                launch: { launchId, build: host.build, configuration: launchConfiguration },
                assertCurrent,
                beforeDispatch() {
                  if (
                    readStatus()?.live ||
                    readManagerRecoveryReference(runtime, canonicalRepoKey) ||
                    readGuard()
                  )
                    throw new Error("Manager authority or startup evidence appeared before launch");
                  writeLaunchGuard(guardPath, guard);
                  launchMayHaveStarted = true;
                  syncLaunchGuardDirectory(guardPath);
                },
                verifyReady: (execution) => coreManagerReady(guard, execution),
                afterSettlement: () => clearLaunchGuard(guardPath),
              },
            );
            stage = "readiness";
            const deadline = Date.now() + STARTUP_TIMEOUT_MS;
            while (Date.now() < deadline) {
              await host.assertChief(ctx);
              const verified = await ready();
              assertCurrent();
              if (verified)
                return { status: "started", repository: repositoryPath, definition: selectedName };
              await delay(100, undefined, { signal });
            }
            throw new Error(
              "Core Manager readiness unverified; preserve the exact launch and do not retry",
            );
          } catch (error) {
            failure = { error };
            if (
              stage === "launch" &&
              launchMayHaveStarted &&
              !(error instanceof TerminalLaunchUnverified)
            ) {
              try {
                assertCurrent();
                clearLaunchGuard(guardPath);
              } catch (cleanupError) {
                failure.error = new AggregateError(
                  [error, cleanupError],
                  `${String(error)}; unused Manager launch guard could not be cleared: ${String(cleanupError)}`,
                  { cause: error },
                );
              }
            }
            return partial(repositoryPath, stage, failure.error, undefined, target);
          }
        }
        requireHerdrPiIntegration(agentDir);
        stage = "workspace";
        const assertCurrentAuthority = () => host.assertChief(ctx);
        const launchId = randomUUID();
        const options = {
          agentDir,
          repository,
          signal,
          assertCurrentAuthority,
          timeoutMs: STARTUP_TIMEOUT_MS,
        };
        const pane = await prepareHerdrCoordinatorPane(pi, ctx, {
          ...options,
          workspaceId,
          cwd: repositoryPath,
          label: "Manager",
          workspaceVerified: true,
          assertCurrentAuthority: async () => {
            await verifyPrimaryWorkspace();
            assertCurrent();
          },
        });
        placement = { workspaceId: pane.workspaceId, tabId: pane.tabId, paneId: pane.paneId };

        stage = "session";
        await host.assertChief(ctx);
        assertCurrent();
        const recoverySessionFile = session?.path;
        session ??= reserveCoordinatorSession(
          repositoryPath,
          coordinatorSessionDirectory(repositoryPath, agentDir),
        );
        attempt = {
          version: 2,
          phase: "pending",
          launchId,
          sessionFile: session.path,
          terminalId: pane.terminalId,
          sessionId: session.id,
          role: "manager",
          canonicalRepoKey,
          checkoutPath: repositoryPath,
          workspaceId: pane.workspaceId,
          paneId: pane.paneId,
          tabId: pane.tabId,
          createdAt: Date.now(),
          definition: selectedName,
          admission: admissionClaim,
          ...(recoverySessionFile ? { recoverySessionFile } : {}),
        };
        writeCoordinatorStartAttempt(runtime, attempt);

        stage = "launch";
        const launchSession = session;
        const guard: LaunchGuard = {
          version: 1,
          chiefRoot: runtime.root,
          action,
          session: launchSession,
          workspaceId: pane.workspaceId,
          tabId: pane.tabId,
          paneId: pane.paneId,
          terminalId: pane.terminalId,
          definition: selectedName,
          launchId,
          previousCoordinator: readLeadCoordinationState(runtime, launchSession.id)?.instanceId,
          launchConfiguration,
        };
        try {
          await startHerdrManagerInPane(pi, ctx, {
            ...options,
            pane,
            session: launchSession,
            agentArgs: [
              ...launchArgs,
              "--session-dir",
              dirname(launchSession.path),
              ...coordinatorLaunchArgs({
                launchId,
                build: host.build,
                configuration: launchConfiguration,
              }),
            ],
            extensionPath: host.extensionPath,
            build: host.build,
            assertCurrentAuthority: async () => {
              await assertCurrentAuthority();
              if (readStatus()?.live) throw new Error("Manager authority appeared before launch");
              if (action === "resume") {
                const saved = readRecovery();
                if (
                  !saved ||
                  saved.id !== launchSession.id ||
                  !sameObservedSessionPath(saved.path, launchSession.path)
                )
                  throw new Error("Manager recovery reference changed before launch");
              } else if (readManagerRecoveryReference(runtime, canonicalRepoKey)) {
                throw new Error("Manager recovery reference appeared before launch");
              }
            },
            beforeNativeLaunch: () => {
              assertCurrent();
              if (!launchMayHaveStarted) {
                // Herdr calls this immediately before it can request Pi startup.
                writeLaunchGuard(guardPath, guard);
                launchMayHaveStarted = true;
                syncLaunchGuardDirectory(guardPath);
              }
            },
          });
        } catch (error) {
          if (error instanceof HerdrStartFailure) {
            stage = error.stage;
            if (launchMayHaveStarted && !error.attempt.launchMayHaveStarted) {
              try {
                assertCurrent();
                clearLaunchGuard(guardPath);
                launchMayHaveStarted = false;
              } catch (cleanupError) {
                throw new AggregateError(
                  [error, cleanupError],
                  `${error.message}; unused Manager launch guard could not be cleared: ${String(cleanupError)}`,
                  { cause: error },
                );
              }
            }
          }
          throw error;
        }

        stage = "readiness";
        const deadline = Date.now() + STARTUP_TIMEOUT_MS;
        while (Date.now() < deadline) {
          signal?.throwIfAborted();
          await host.assertChief(ctx);
          const current = requireLaunchAttempt(runtime, attempt);
          let pendingPid: number | undefined;
          const status = readStatus((claim) => {
            pendingPid = claim.pid;
          });
          if (pendingPid !== undefined) {
            await verifyPaneProcess(ctx, repository, pane, pendingPid, pane.terminalId);
            if (
              !(await host.remoteIdentity(ctx, {
                ...pane,
                piSessionId: session.id,
                piSessionFile: session.path,
              }))
            )
              throw new Error("Pending Manager claim does not match the launched Herdr session");
            assertCurrent();
          }
          if (
            status?.live &&
            (await verifyLaunchReady(
              ctx,
              runtime,
              repository,
              status.descriptor,
              guard,
              assertCurrent,
              admissionClaim,
            ))
          ) {
            await host.assertChief(ctx);
            assertCurrent();
            settleCoordinatorStartAttempt(runtime, current);
            clearLaunchGuard(guardPath);
            return {
              status: action === "start" ? "started" : "resumed",
              repository: repositoryPath,
              definition: selectedName,
            };
          }
          await delay(100, undefined, { signal });
        }
        throw new Error(
          "Manager did not reach verified readiness before the startup deadline. Inspect the exact session for startup definition, project trust, or model selection errors.",
        );
      } catch (error) {
        failure = { error };
        if (attempt && !launchMayHaveStarted) {
          try {
            assertCurrent();
            settleCoordinatorStartAttempt(runtime, attempt);
          } catch (cleanupError) {
            failure.error = new AggregateError(
              [error, cleanupError],
              `${String(error)}; unused Manager startup intent could not be removed: ${String(cleanupError)}`,
              { cause: error },
            );
          }
        }
        throw failure.error;
      } finally {
        releaseChiefManagerStartupLock(canonicalRepoKey, lock, failure);
      }
    } catch (error) {
      const primary = error instanceof AggregateError ? error.cause : error;
      if (primary instanceof HerdrManagerPreparationFailure)
        return partial(repositoryPath, primary.stage, error, primary.placement);
      if (core && session) return partial(repositoryPath, stage, error, undefined, session);
      if (placement || stage === "unsettled_launch" || stage === "recovery")
        return partial(repositoryPath, stage, error, placement);
      throw error;
    }
  }

  const startLead = async (
    workspaceId: string,
    requestedDefinition: string | undefined,
    message: string | undefined,
    ctx: ExtensionContext,
  ): Promise<ProjectResult> => {
    const admission = acquireCoordinatorAdmission();
    try {
      return await startLeadUnderAdmission(
        workspaceId,
        requestedDefinition,
        message,
        ctx,
        admission.claim,
      );
    } finally {
      admission.release();
    }
  };

  const startLeadUnderAdmission = async (
    workspaceId: string,
    requestedDefinition: string | undefined,
    message: string | undefined,
    ctx: ExtensionContext,
    admissionClaim: ProcessLockClaim,
  ): Promise<ProjectResult> => {
    await host.assertChief(ctx);
    if (requestedDefinition === "managed-lead")
      throw new Error(
        "managed-lead is reserved for assigned Leads and cannot be used for an ordinary Lead",
      );
    const signal = ctx.signal;
    const { checkout, repository } = await resolveWorkspaceCheckout(workspaceId, ctx);

    let activeManager = false;
    if (repository) {
      const status = readManagerDescriptorStatus(host.runtime(), repository.canonicalRepoKey);
      if (status?.live) {
        try {
          const group = await worktreeGroupScope(
            pi,
            ctx,
            requireHerdrManagerPlacement(status.descriptor).workspaceId,
            signal,
          );
          const managerPlacement = requireHerdrManagerPlacement(status.descriptor);
          activeManager =
            group.workspaceIds.includes(workspaceId) &&
            !!(await host.remoteIdentity(ctx, managerPlacement));
        } catch (error) {
          if (message)
            throw new Error(
              `Cannot determine whether the active Manager supervises this workspace; omit message and retry after resolving topology. ${String(error)}`,
            );
        }
      }
    }
    if (activeManager && message)
      throw new Error(
        "Chief cannot deliver an initial message to a Lead supervised by the active project Manager; omit message or ask the Manager to direct its staff",
      );

    const agentDir = resolve(getAgentDir());
    const projectTrusted = new ProjectTrustStore(agentDir).get(checkout) === true;
    const mode =
      requestedDefinition === "flexible-lead"
        ? "flexible"
        : requestedDefinition === "orchestrator-lead"
          ? "orchestrate"
          : readConfig().defaultLeadExecution;
    const definitionName =
      requestedDefinition ?? (mode === "flexible" ? "flexible-lead" : "orchestrator-lead");
    const definition = resolveDefinition("lead", definitionName, {
      ...(projectTrusted ? { projectRoot: checkout } : {}),
      onWarning: (warning) => notifyDefinitionWarning(ctx, warning),
    });
    requireHerdrPiIntegration(agentDir);
    const launchArgs = agentLaunchArgs(definition, {
      cwd: checkout,
      nativeCoordinatorDefaults: true,
      omitBodyPrompt: true,
    });
    const launchConfiguration = coordinatorLaunchConfiguration(definition, checkout);
    const runtime = host.runtime();
    const inventory = listCoordinatorStartupRecords(runtime);
    if (inventory.problems.length)
      throw new Error(describeStartupInventoryProblems(inventory.problems));
    const prior = inventory.records.filter(
      (record) => record.role === "lead" && record.workspaceId === workspaceId,
    );
    if (prior.length > 1) throw new Error("Multiple ordinary Lead startups remain unsettled");

    const verifyLeadReady = async (
      attempt: CoordinatorStartAttempt,
      expectedConfiguration?: string,
      admission?: ProcessLockClaim,
    ) => {
      if (attempt.core) return false;
      const state = readLeadCoordinationState(runtime, attempt.sessionId);
      if (
        !matchesStartupAttestation(state, attempt, host.build) ||
        !state?.startupAttestation?.launchConfiguration ||
        (expectedConfiguration !== undefined &&
          state?.startupAttestation?.launchConfiguration !== expectedConfiguration)
      )
        return false;
      const observed = await herdrSessionSnapshot(pi, ctx, signal);
      const panes = observed.panes.filter((pane) => pane?.pane_id === attempt.paneId);
      const agents = observed.agents.filter(
        (agent) => agent?.pane_id === attempt.paneId || herdrSessionId(agent) === attempt.sessionId,
      );
      return (
        panes.length === 1 &&
        panes[0]?.terminal_id === attempt.terminalId &&
        panes[0]?.workspace_id === attempt.workspaceId &&
        panes[0]?.tab_id === attempt.tabId &&
        agents.length === 1 &&
        agents[0]?.workspace_id === attempt.workspaceId &&
        agents[0]?.tab_id === attempt.tabId &&
        agents[0]?.pane_id === attempt.paneId &&
        matchesExpectedSession(agents[0]?.agent_session, {
          id: attempt.sessionId,
          path: attempt.sessionFile,
        }) &&
        !!(await host.remoteIdentity(ctx, {
          piSessionId: attempt.sessionId,
          piSessionFile: attempt.sessionFile,
          paneId: attempt.paneId,
          tabId: attempt.tabId,
          workspaceId: attempt.workspaceId,
        })) &&
        (await verifyStartupGeneration(ctx, state, attempt, "lead", {
          admission: isDeepStrictEqual(attempt.admission, admission) ? admission : undefined,
        }))
      );
    };

    let session: Session | undefined;
    let pane: Pick<HerdrManagerPaneSelection, "paneId" | "tabId"> | undefined;
    try {
      const existing = prior[0];
      if (existing) {
        if (existing.version === 2)
          session = { id: existing.sessionId, path: existing.sessionFile };
        pane = existing.tabId ? { paneId: existing.paneId, tabId: existing.tabId } : undefined;
        if (!sameDirectory(existing.checkoutPath, checkout))
          throw new Error("The retained ordinary Lead attempt has a different checkout");
        let definitionMismatch = false;
        const outcome = await reconcileCoordinatorStartup(pi, ctx, existing, {
          mode: "settle",
          signal,
          admission: admissionClaim,
          revalidate: async () => {
            await host.assertChief(ctx);
            const current = await resolveWorkspaceCheckout(workspaceId, ctx);
            if (!sameDirectory(current.checkout, checkout))
              throw new Error("The ordinary Lead workspace changed during startup reconciliation");
          },
          verifyReady: async (record) => {
            if (!(await verifyLeadReady(record))) return false;
            if (requestedDefinition && requestedDefinition !== record.definition) {
              definitionMismatch = true;
              throw new Error("The retained ordinary Lead uses a different definition");
            }
            return true;
          },
        });
        if (definitionMismatch)
          throw new Error(
            "The existing ordinary Lead has a different definition; no Lead was launched",
          );
        if (outcome.status === "unresolved") {
          if (existing.version === 2) requireLaunchAttempt(runtime, existing);
          throw new Error(
            `Ordinary Lead ${existing.sessionId} in pane ${existing.paneId} remains unsettled: ${outcome.reason} Inspect that exact process before retrying.`,
          );
        }
        if (outcome.status === "absent") session = undefined;
      }
      if (!session) {
        requireCurrentLaunchArtifact(host.build, host.extensionPath, "start_coordinator");
        const launchId = randomUUID();
        session = reserveCoordinatorSession(
          checkout,
          coordinatorSessionDirectory(checkout, agentDir),
        );
        const prepared = await prepareHerdrCoordinatorPane(pi, ctx, {
          workspaceId,
          cwd: checkout,
          agentDir,
          label: "Lead",
          signal,
          assertCurrentAuthority: () => host.assertChief(ctx),
        });
        pane = prepared;
        await host.assertChief(ctx);
        const attempt = {
          version: 2,
          phase: "pending",
          launchId,
          sessionId: session.id,
          sessionFile: session.path,
          terminalId: prepared.terminalId,
          role: "lead",
          checkoutPath: checkout,
          workspaceId,
          tabId: prepared.tabId,
          paneId: prepared.paneId,
          leadMode: mode,
          definition: definitionName,
          createdAt: Date.now(),
          admission: admissionClaim,
        } satisfies CoordinatorStartAttempt;
        writeCoordinatorStartAttempt(runtime, attempt);
        try {
          await startHerdrCoordinatorInPane(pi, ctx, {
            agentDir,
            workspaceId,
            tabId: prepared.tabId,
            paneId: prepared.paneId,
            terminalId: prepared.terminalId,
            cwd: checkout,
            label: "lead",
            runId: session.id,
            extensionPath: host.extensionPath,
            build: host.build,
            session,
            assertCurrentAuthority: () => host.assertChief(ctx),
            signal,
            agentArgs: [
              ...launchArgs,
              "--session-dir",
              dirname(session.path),
              "--session",
              session.path,
              ...coordinatorLaunchArgs({
                launchId,
                build: host.build,
                configuration: launchConfiguration,
              }),
            ],
          });
        } catch (error) {
          if (error instanceof HerdrStartFailure && !error.attempt.launchMayHaveStarted) {
            try {
              settleCoordinatorStartAttempt(runtime, attempt);
            } catch (cleanupError) {
              throw new AggregateError(
                [error, cleanupError],
                `${error.message}; unused Lead startup intent could not be removed: ${String(cleanupError)}`,
                { cause: error },
              );
            }
          }
          throw error;
        }

        const deadline = Date.now() + STARTUP_TIMEOUT_MS;
        let ready = false;
        while (Date.now() < deadline) {
          signal?.throwIfAborted();
          await host.assertChief(ctx);
          const current = requireLaunchAttempt(runtime, attempt);
          if (await verifyLeadReady(current, launchConfiguration, admissionClaim)) {
            await host.assertChief(ctx);
            settleCoordinatorStartAttempt(runtime, current);
            ready = true;
            break;
          }
          await delay(100, undefined, { signal });
        }
        if (!ready)
          throw new Error(
            `Ordinary Lead ${session.id} in pane ${pane.paneId} did not reach exact fresh readiness; inspect the exact session for startup definition, project trust, or model selection errors before retrying`,
          );
      }
      await host.assertChief(ctx);
      let initialMessage: "not_requested" | "queued" | "not_queued" = "not_requested";
      let messageResult: unknown;
      if (message) {
        try {
          if (!host.sendInitialLeadMessage)
            throw new Error("Authorized Chief staff messaging is unavailable");
          messageResult = await host.sendInitialLeadMessage(session.id, message, ctx);
          initialMessage = "queued";
        } catch (error) {
          initialMessage = "not_queued";
          messageResult = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        status: "lead_started",
        ...(session.id === prior[0]?.sessionId ? { reused: true as const } : {}),
        workspaceId,
        checkout,
        session,
        definition:
          (session.id === prior[0]?.sessionId ? prior[0].definition : undefined) ?? definitionName,
        supervisor: activeManager ? "manager" : repository ? "chief" : "unknown",
        initialMessage,
        ...(messageResult !== undefined ? { messageResult } : {}),
      };
    } catch (error) {
      const failure = partial(checkout, "lead_start", error);
      return {
        ...failure,
        ...(session ? { session } : {}),
        ...(pane
          ? {
              placement: {
                workspaceId,
                tabId: pane.tabId,
                paneId: pane.paneId,
              },
            }
          : {}),
      };
    }
  };

  return {
    prepareRepository,
    reconcileReadyManagerLaunch,
    unsettledManagerLaunches: () => listUnsettledManagerLaunches(host.runtime()),
    verifyActive,
    startCoordinator: (params: StartCoordinatorParams, ctx: ExtensionContext) => {
      switch (params.role) {
        case "manager":
          if (params.message !== undefined)
            throw new Error("Only an ordinary Lead may receive an initial message");
          if ((params.checkout !== undefined) !== !!host.coreOwner)
            throw new Error(
              host.coreOwner
                ? "Core Manager requires a checkout path"
                : "Manager requires a Herdr workspace ID",
            );
          return manage("start", params.checkout ?? params.workspace!, params.definition, ctx);
        case "lead":
          return startLead(params.workspace, params.definition, params.message, ctx);
        default:
          throw new Error("Coordinator role must be manager or lead");
      }
    },
    resumeManager: ({ workspace }: { workspace: string }, ctx: ExtensionContext) =>
      manage("resume", workspace, undefined, ctx),
  };
}
