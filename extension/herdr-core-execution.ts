import { dirname, isAbsolute, normalize } from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import {
  coordinatorAdmissionClaimIsCurrent,
  type ProcessLockClaim,
  readProcessLockStatus,
  sessionActivationLockPath,
} from "./lock.ts";
import {
  assertCoreAgentGenerationCurrent,
  assertCoreLaunchSupported,
  coreSessionDirectory,
  observeBoundCoreExecution,
  coreStartupProof,
  coreWorkspace,
  launchCore,
  observeCoreAgent,
  observeCoreAgentExecution,
  verifyCoreAgentObservationProof,
  observeManagedCoreSession,
  verifyCoreChild,
  verifyCoreLive,
  verifyOrdinaryCoreRestoreExecution,
  verifyCoreOwner,
  verifyOrdinaryCoreSession,
  verifyCoreStartup,
  type CoreBinding,
  type OrdinaryCoreBinding,
} from "./herdr-core.ts";
import type { RuntimeBuild } from "./compatibility.ts";
import { parseSessionEntries, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { COORDINATOR_LAUNCH_FLAG, coordinatorLaunchArgs } from "./coordinator-startup.ts";
import {
  getPendingCoordinatorStartAttempt,
  readSessionKind,
  readOrdinaryCoreExecution,
  readCoordinatorDefinitionBinding,
  sessionLeadRoleState,
  matchesStartupAttestation,
  readCoordinatorStartAttempt,
  readLeadCoordinationState,
  settleCoordinatorStartupRecord,
  writeCoordinatorStartAttempt,
  type CoordinatorStartAttempt,
  type SupervisionRuntime,
} from "./supervision.ts";
import { readPiSessionHeaderIdentity } from "./herdr.ts";
import { sessionAgentIdentity } from "./agent-controller.ts";
import { TerminalLaunchUnverified } from "./terminal-backend.ts";
import type {
  ExitVerifiedExecution,
  FreshTerminalOwner,
  ManagedTerminalAdmission,
} from "./terminal-backend.ts";

function verifiedExecution(binding: CoreBinding, owner = binding): ExitVerifiedExecution {
  return {
    paneId: binding.process.address,
    cwd: binding.process.cwd,
    session: binding.session,
    verifyStartup: (startup) => verifyCoreStartup(binding, startup.execution),
    // Child startup evidence describes the child, not the ordinary owner’s verified installation.
    verifyLive: (signal) => verifyCoreLive(binding, signal, owner),
    observeExecution: (signal) => observeBoundCoreExecution(binding, signal, owner),
  };
}

export function coreTerminalOwner(
  binding: CoreBinding | OrdinaryCoreBinding,
  withSessionAuthority?: (dispatch: () => void) => void,
  restoredOrdinary = false,
  ownerWorkspaceId?: string,
): FreshTerminalOwner {
  const verifyRecoveryScope = (
    workspaceId: string,
    identity: Parameters<NonNullable<FreshTerminalOwner["recoverSettled"]>>[1],
  ) => {
    if (
      workspaceId !== (ownerWorkspaceId ?? coreWorkspace(binding.server.id, binding.session.id)) ||
      identity.cwd !== binding.process.cwd
    )
      throw new Error("Core recovery workspace or checkout does not match the owner");
  };
  const recover = async (
    expected: "live" | "clean_exit",
    ...[workspaceId, identity, startup, signal]: Parameters<
      NonNullable<FreshTerminalOwner["recoverSettled"]>
    >
  ): Promise<ExitVerifiedExecution> => {
    verifyRecoveryScope(workspaceId, identity);
    const observe = (signal?: AbortSignal) =>
      observeCoreAgentExecution(
        binding,
        { address: identity.paneId, cwd: identity.cwd, session: identity.session },
        startup.execution,
        signal,
      );
    const execution = await observe(signal);
    if (execution !== expected)
      throw new Error(
        `Core recovery requires verified ${expected === "live" ? "live Agent" : "clean Agent exit"} (observed ${execution})`,
      );
    return {
      ...identity,
      verifyStartup(current) {
        if (!isDeepStrictEqual(current, startup))
          throw new Error("Core recovery startup outcome changed");
      },
      async verifyLive(signal) {
        if (expected !== "live" || (await observe(signal)) !== "live")
          throw new Error("Recovered Core Agent is not verified live");
      },
      ...(expected === "live" && {
        assertLiveGeneration: () => assertCoreAgentGenerationCurrent(binding, startup.execution),
      }),
      observeExecution: observe,
    };
  };
  return {
    sessionId: binding.session.id,
    async verify(ctx) {
      if ("terminal" in binding) await verifyOrdinaryCoreSession(binding, ctx, true);
      else verifyCoreOwner(binding, await observeManagedCoreSession(ctx));
    },
    sessionDirectory: () => coreSessionDirectory(binding),
    async launch(ctx, input) {
      return verifiedExecution(
        await launchCore(
          binding,
          input.session,
          input.runId,
          input.extensionPath,
          input.agentArgs,
          input.env,
          input.signal,
          {
            ctx,
            cwd: input.cwd,
            sessionDir: dirname(input.session.path),
            dispatchIfAuthorized(dispatch) {
              const authorized = () => {
                input.assertAuthorized();
                dispatch();
              };
              if (withSessionAuthority) withSessionAuthority(authorized);
              else authorized();
            },
          },
        ),
        binding,
      );
    },
    verifyHistoricalAssignment(workspaceId, { paneId, cwd, session }, startup) {
      verifyRecoveryScope(workspaceId, { paneId, cwd, session });
      verifyCoreAgentObservationProof(
        binding,
        { address: paneId, cwd, session },
        startup.execution,
      );
    },
    ...("terminal" in binding && {
      recoverSettled: (...args) => recover("clean_exit", ...args),
      ...(restoredOrdinary &&
        withSessionAuthority && {
          liveRecovery: {
            recover: (...args) => recover("live", ...args),
            withAuthority: withSessionAuthority,
          },
        }),
    }),
    observe({ paneId, cwd, session }, startup, signal) {
      return observeCoreAgentExecution(
        binding,
        { address: paneId, cwd, session },
        startup.execution,
        signal,
      );
    },
  };
}

export function coreManagedAdmission(
  withSessionAuthority: (sessionId: string, dispatch: () => void) => void,
  verifyAssignedOwner?: (owner: CoreBinding) => void,
): ManagedTerminalAdmission {
  return {
    assertLaunchSupported: assertCoreLaunchSupported,
    async verifyChild(ctx, identity, readOwnerStartup) {
      const child = await verifyCoreChild(
        ctx,
        identity.runId,
        identity.ownerSessionId,
        identity.workspaceId,
        identity.rootSessionId,
        (owner) => {
          const execution = verifiedExecution(owner);
          execution.verifyStartup(readOwnerStartup(execution));
        },
        verifyAssignedOwner,
      );
      return {
        owner: coreTerminalOwner(
          child,
          (dispatch) => withSessionAuthority(child.session.id, dispatch),
          false,
          identity.workspaceId,
        ),
        startupEvidence: { execution: coreStartupProof(child) },
      };
    },
  };
}

export function readOrdinaryCoreRestoreTarget(owner: OrdinaryCoreBinding, path: string) {
  if (
    !isAbsolute(path) ||
    normalize(path) !== path ||
    dirname(path) !== coreSessionDirectory(owner) ||
    path === owner.session.path ||
    !lstatSync(path).isFile() ||
    realpathSync(path) !== path
  )
    throw new Error("Select one exact saved session file in this Core profile");
  const header = readPiSessionHeaderIdentity(path);
  if (!header || header.cwd !== owner.process.cwd || header.id === owner.session.id)
    throw new Error("Saved session does not match this Core checkout");
  const entries = parseSessionEntries(readFileSync(path, "utf8"));
  const prior = readOrdinaryCoreExecution(entries, header.id);
  if (
    !prior ||
    prior.session.path !== path ||
    prior.process.cwd !== header.cwd ||
    !isDeepStrictEqual(prior.server, owner.server) ||
    readSessionKind(entries, header.id)?.kind !== "ordinary" ||
    readCoordinatorDefinitionBinding(entries, header.id) ||
    sessionLeadRoleState(entries, header.id) ||
    sessionAgentIdentity(entries, header.id)
  )
    throw new Error("Saved session lacks eligible ordinary Lead evidence on this Core server");
  return prior;
}
// The caller retains the live Coordinator admission and exact target authority
// through settlement. This is not a generic saved-session launcher.
export async function launchOrdinaryCoreRestore(
  owner: OrdinaryCoreBinding,
  ctx: ExtensionContext,
  runtime: SupervisionRuntime,
  intent: Extract<CoordinatorStartAttempt, { phase: "pending" }>,
  input: {
    extensionPath: string;
    signal?: AbortSignal;
    withAuthority<T>(operation: () => T): T;
  },
) {
  const prior = intent.core?.ordinaryRestore;
  if (
    intent.role !== "lead" ||
    !prior ||
    intent.checkoutPath !== owner.process.cwd ||
    dirname(intent.sessionFile) !== coreSessionDirectory(owner)
  )
    throw new Error(
      "Ordinary Core restore requires an exact saved session in the same checkout and profile",
    );
  verifyCoreStartup(owner, intent.core?.owner);
  const lockPath = sessionActivationLockPath(intent.sessionFile);
  ctx.signal?.throwIfAborted();
  input.withAuthority(() => writeCoordinatorStartAttempt(runtime, intent));
  return await launchCore(
    owner,
    prior.session,
    intent.launchId,
    input.extensionPath,
    ["--approve"],
    [],
    input.signal,
    {
      ctx,
      cwd: intent.checkoutPath,
      sessionDir: dirname(intent.sessionFile),
      ordinaryRestore: prior,
      dispatchIfAuthorized(dispatch) {
        input.withAuthority(() => {
          if (
            !isDeepStrictEqual(
              getPendingCoordinatorStartAttempt(runtime, intent.sessionId),
              intent,
            ) ||
            lstatSync(lockPath, { throwIfNoEntry: false })
          )
            throw new Error(
              "Ordinary restore lost pending intent or found an occupied activation path",
            );
          if (!isDeepStrictEqual(readOrdinaryCoreRestoreTarget(owner, intent.sessionFile), prior))
            throw new Error("Saved ordinary Core execution changed before dispatch");
          ctx.signal?.throwIfAborted();
          dispatch();
        });
      },
    },
  ).catch((error: unknown) => {
    if (error instanceof TerminalLaunchUnverified) return undefined;
    settleCoordinatorStartupRecord(runtime, intent);
    throw error;
  });
}

// A fresh admission can settle a claimed launch of this exact still-live owner,
// but it never replaces the admission required for the child's pending claim.
export async function settleOrdinaryCoreRestoreReady(
  owner: OrdinaryCoreBinding,
  ctx: ExtensionContext,
  runtime: SupervisionRuntime,
  expected: CoordinatorStartAttempt,
  input: {
    admission: ProcessLockClaim;
    extensionPath: string;
    signal: AbortSignal;
    child?: CoreBinding;
    withAuthority<T>(operation: () => T): T;
  },
): Promise<boolean> {
  input.signal.throwIfAborted();
  if (
    expected.role !== "lead" ||
    !expected.core?.ordinaryRestore ||
    expected.checkoutPath !== owner.process.cwd ||
    dirname(expected.sessionFile) !== coreSessionDirectory(owner)
  )
    throw new Error("Not an exact ordinary Core restore attempt");
  verifyCoreStartup(owner, expected.core.owner);
  const current = readCoordinatorStartAttempt(runtime, expected.sessionId);
  if (current?.phase === "pending" && isDeepStrictEqual(current, expected)) return false;
  const execution = current?.core?.execution;
  if (current?.phase !== "claimed" || !execution)
    throw new Error("Ordinary restore readiness is unresolved");
  const { execution: _, ...core } = current.core!;
  if (
    !isDeepStrictEqual(
      expected.phase === "pending" ? { ...current, phase: "pending", core } : current,
      expected,
    )
  )
    throw new Error("Ordinary restore readiness does not match the retained intent");
  if (input.child) verifyCoreStartup(input.child, execution);
  await verifyOrdinaryCoreRestoreExecution(
    owner,
    execution,
    current.launchId,
    input.extensionPath,
    input.signal,
  );
  await verifyOrdinaryCoreSession(owner, ctx, true, input.signal);
  return input.withAuthority(() => {
    input.signal.throwIfAborted();
    const { server } = owner;
    if (
      !coordinatorAdmissionClaimIsCurrent(input.admission, undefined, {
        backend: "core",
        endpoint: server.endpoint,
        serverId: server.id,
      })
    )
      throw new Error("Ordinary restore authority expired before settlement");
    const { live, claim } = readProcessLockStatus(
      sessionActivationLockPath(current.sessionFile),
      "session activation",
      true,
    );
    if (!live || claim.pid !== execution.process.pid || claim.id !== current.launchId)
      throw new Error("Ordinary restore readiness lost the pre-open activation claim");
    if (!settleCoordinatorStartupRecord(runtime, current))
      throw new Error("Ordinary restore readiness changed before settlement");
    return true;
  });
}

/** The supervising Coordinator supplies authority and owns the readiness deadline. */
export async function launchCoreCoordinator(
  owner: CoreBinding,
  ctx: ExtensionContext,
  runtime: SupervisionRuntime,
  intent: Extract<CoordinatorStartAttempt, { phase: "pending" }> & {
    core: NonNullable<CoordinatorStartAttempt["core"]>;
  },
  input: {
    extensionPath: string;
    agentArgs: string[];
    launch: Parameters<typeof coordinatorLaunchArgs>[0];
    signal?: AbortSignal;
    withAuthority<T>(operation: () => T): T;
    beforeDispatch?(): void;
    assertCurrent?(): void;
    verifyReady?(execution: ReturnType<typeof coreStartupProof>): boolean;
    afterSettlement?(): void;
  },
) {
  if (intent.role !== "manager" && intent.role !== "assigned-lead")
    throw new Error("Unsupported Core Coordinator launch role");
  const coordinatorRole = intent.role;
  verifyCoreStartup(owner, intent.core.owner);
  if (
    input.launch.launchId !== intent.launchId ||
    (coordinatorRole === "assigned-lead") !== "projectTrusted" in input.launch
  )
    throw new Error("Core launch does not match pending intent");
  const exactFlags = ["--agent-dir", "--session-dir", "--session", "--" + COORDINATOR_LAUNCH_FLAG];
  if (input.agentArgs.some((arg) => exactFlags.includes(arg.split("=", 1)[0]!)))
    throw new Error("Core Coordinator invocation contains duplicate session or launch flags");
  input.withAuthority(() => writeCoordinatorStartAttempt(runtime, intent));
  const child = await launchCore(
    owner,
    { id: intent.sessionId, path: intent.sessionFile },
    intent.launchId,
    input.extensionPath,
    [...input.agentArgs, ...coordinatorLaunchArgs(input.launch)],
    [],
    input.signal,
    {
      ctx,
      cwd: intent.checkoutPath,
      sessionDir: dirname(intent.sessionFile),
      coordinatorRole,
      dispatchIfAuthorized(dispatch) {
        input.withAuthority(() => {
          if (
            !isDeepStrictEqual(getPendingCoordinatorStartAttempt(runtime, intent.sessionId), intent)
          )
            throw new Error("Core Coordinator dispatch lost exact pending intent or admission");
          input.beforeDispatch?.();
          dispatch();
        });
      },
    },
  ).catch((error: unknown) => {
    if (!(error instanceof TerminalLaunchUnverified)) {
      // launchCore wraps every error after submitting terminal.run.
      try {
        input.assertCurrent?.();
        settleCoordinatorStartupRecord(runtime, intent);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `${String(error)}; unused Coordinator startup intent could not be removed: ${String(cleanupError)}`,
          { cause: error },
        );
      }
    }
    throw error;
  });
  return async function verifyAndSettleReady(): Promise<boolean> {
    const claimed = readCoordinatorStartAttempt(runtime, intent.sessionId);
    if (!claimed || claimed.launchId !== intent.launchId)
      throw new Error("Core Coordinator startup intent changed");
    if (claimed.phase === "failed") throw new Error(claimed.failure.message);
    if (claimed.phase !== "claimed" || !claimed.core?.execution) return false;
    const { execution: _, ...claimedOwner } = claimed.core;
    if (!isDeepStrictEqual({ ...claimed, phase: "pending", core: claimedOwner }, intent))
      throw new Error("Core Coordinator claim does not match the dispatched intent");
    return settleCoreCoordinatorReady(
      owner,
      ctx,
      runtime,
      claimed,
      {
        ...input,
        build: input.launch.build,
        launchConfiguration:
          "configuration" in input.launch ? input.launch.configuration : undefined,
      },
      child,
    );
  };
}

type CoreReadyOptions = {
  build: RuntimeBuild;
  signal?: AbortSignal;
  launchConfiguration?: string;
  withAuthority<T>(operation: () => T): T;
  verifyReady?(execution: ReturnType<typeof coreStartupProof>): boolean;
  afterSettlement?(): void;
};

// Readiness only. The caller must hold admission and the role-specific authority
// (including the repository guard for Managers). No absence path or redispatch.
export async function settleCoreCoordinatorReady(
  owner: CoreBinding,
  ctx: ExtensionContext,
  runtime: SupervisionRuntime,
  claimed: Extract<CoordinatorStartAttempt, { phase: "claimed" }>,
  input: CoreReadyOptions,
  child?: CoreBinding,
): Promise<boolean> {
  input.signal?.throwIfAborted();
  const execution = claimed.core?.execution;
  if (!execution || (claimed.role !== "manager" && claimed.role !== "assigned-lead")) return false;
  if (claimed.role === "manager" && !input.verifyReady)
    throw new Error("Core Manager startup requires repository guard verification");
  if (!isDeepStrictEqual(readCoordinatorStartAttempt(runtime, claimed.sessionId), claimed))
    throw new Error("Core Coordinator startup changed before verification");
  verifyCoreStartup(owner, claimed.core?.owner);
  if (child) verifyCoreStartup(child, execution);
  const state = readLeadCoordinationState(runtime, claimed.sessionId);
  if (!matchesStartupAttestation(state, claimed, input.build)) return false;
  if (!isDeepStrictEqual(state?.startupAttestation?.coreExecution, execution))
    throw new Error("Core Coordinator readiness has mismatched execution proof");
  if (
    input.launchConfiguration !== undefined &&
    state?.startupAttestation?.launchConfiguration !== input.launchConfiguration
  )
    return false;
  if (child) await verifyCoreLive(child, input.signal, owner);
  else if (
    (await observeCoreAgent(
      owner,
      {
        address: execution.process.address,
        cwd: claimed.checkoutPath,
        session: { id: claimed.sessionId, path: claimed.sessionFile },
        coordinator: true,
      },
      execution,
      input.signal,
    )) !== "live"
  )
    return false;
  if ("terminal" in owner) await verifyOrdinaryCoreSession(owner as OrdinaryCoreBinding, ctx, true);
  else await verifyCoreLive(owner, input.signal);
  return input.withAuthority(() => {
    input.signal?.throwIfAborted();
    if (
      !isDeepStrictEqual(readLeadCoordinationState(runtime, claimed.sessionId), state) ||
      (input.verifyReady && !input.verifyReady(execution))
    )
      return false;
    if (!settleCoordinatorStartupRecord(runtime, claimed))
      throw new Error("Core Coordinator startup changed before settlement");
    input.afterSettlement?.();
    return true;
  });
}
