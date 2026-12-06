import { dirname } from "node:path";
import {
  assertCoreLaunchSupported,
  coreSessionDirectory,
  coreSettled,
  coreStartupProof,
  launchCore,
  observeCoreAgent,
  observeManagedCoreSession,
  verifyCoreChild,
  verifyCoreLive,
  verifyCoreOwner,
  verifyOrdinaryCoreSession,
  verifyCoreStartup,
  type CoreBinding,
  type OrdinaryCoreBinding,
} from "./herdr-core.ts";
import type { RuntimeBuild } from "./compatibility.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { COORDINATOR_LAUNCH_FLAG, coordinatorLaunchArgs } from "./coordinator-startup.ts";
import {
  getPendingCoordinatorStartAttempt,
  matchesStartupAttestation,
  readCoordinatorStartAttempt,
  readLeadCoordinationState,
  settleCoordinatorStartupRecord,
  writeCoordinatorStartAttempt,
  type CoordinatorStartAttempt,
  type SupervisionRuntime,
} from "./supervision.ts";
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
    settled: (signal) => coreSettled(binding, signal, owner),
  };
}

export function coreTerminalOwner(
  binding: CoreBinding | OrdinaryCoreBinding,
  withSessionAuthority?: (dispatch: () => void) => void,
): FreshTerminalOwner {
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
    observe({ paneId, cwd, session }, startup, signal) {
      return observeCoreAgent(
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
        owner: coreTerminalOwner(child, (dispatch) =>
          withSessionAuthority(child.session.id, dispatch),
        ),
        startupEvidence: { execution: coreStartupProof(child) },
      };
    },
  };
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
    verifyReady?(execution: ReturnType<typeof coreStartupProof>): boolean;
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
      settleCoordinatorStartupRecord(runtime, intent);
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
    return true;
  });
}
