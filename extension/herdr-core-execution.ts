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

/** The shared project launcher supplies authority and owns the readiness deadline. */
export async function launchCoreAssignedLead(
  owner: OrdinaryCoreBinding,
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
  },
) {
  verifyCoreStartup(owner, intent.core.owner);
  if (input.launch.launchId !== intent.launchId || !("projectTrusted" in input.launch))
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
      assignedLead: true,
      dispatchIfAuthorized(dispatch) {
        input.withAuthority(() => {
          if (
            !isDeepStrictEqual(getPendingCoordinatorStartAttempt(runtime, intent.sessionId), intent)
          )
            throw new Error("Core Coordinator dispatch lost exact pending intent or admission");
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
    const { execution, ...claimedOwner } = claimed.core;
    if (!isDeepStrictEqual({ ...claimed, phase: "pending", core: claimedOwner }, intent))
      throw new Error("Core Coordinator claim does not match the dispatched intent");
    verifyCoreStartup(child, execution);
    const state = readLeadCoordinationState(runtime, intent.sessionId);
    if (!matchesStartupAttestation(state, claimed, input.launch.build)) return false;
    verifyCoreStartup(child, state?.startupAttestation?.coreExecution);
    await verifyCoreLive(child, input.signal, owner);
    await verifyOrdinaryCoreSession(owner, ctx, true);
    return input.withAuthority(() => {
      if (!isDeepStrictEqual(readLeadCoordinationState(runtime, intent.sessionId), state))
        return false;
      if (!settleCoordinatorStartupRecord(runtime, claimed))
        throw new Error("Core Coordinator startup changed before settlement");
      return true;
    });
  };
}
