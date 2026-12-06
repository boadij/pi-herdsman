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
