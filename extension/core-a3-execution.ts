import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  assertCoreA3LaunchSupported,
  coreA3SessionDirectory,
  coreA3Settled,
  coreA3StartupProof,
  launchCoreA3,
  observeCoreA3Agent,
  observeCoreA3Session,
  verifyCoreA3Child,
  verifyCoreA3Live,
  verifyCoreA3Owner,
  verifyOrdinaryCoreA3Session,
  verifyCoreA3Startup,
  type CoreA3Binding,
  type OrdinaryCoreA3Binding,
} from "./core-a3.ts";
import type {
  ExitVerifiedExecution,
  FreshTerminalOwner,
  ManagedTerminalAdmission,
} from "./terminal-backend.ts";

function verifiedExecution(binding: CoreA3Binding, owner = binding): ExitVerifiedExecution {
  return {
    paneId: binding.process.address,
    cwd: binding.process.cwd,
    session: binding.session,
    verifyStartup: (startup) => verifyCoreA3Startup(binding, startup.execution),
    // Child startup evidence describes the child, not the ordinary owner’s verified installation.
    verifyLive: (signal) => verifyCoreA3Live(binding, signal, owner),
    settled: (signal) => coreA3Settled(binding, signal, owner),
  };
}

type PrepareCheckoutAuthority = (
  ctx: ExtensionContext,
  signal?: AbortSignal,
) => Promise<(dispatch: () => void) => void>;

export function coreA3TerminalOwner(
  binding: CoreA3Binding | OrdinaryCoreA3Binding,
  prepareCheckoutAuthority?: PrepareCheckoutAuthority,
): FreshTerminalOwner {
  return {
    sessionId: binding.session.id,
    async verify(ctx) {
      if ("terminal" in binding) await verifyOrdinaryCoreA3Session(binding, ctx, true);
      else verifyCoreA3Owner(binding, await observeCoreA3Session(ctx, true));
    },
    sessionDirectory: () => coreA3SessionDirectory(binding),
    async launch(ctx, input) {
      const withCheckoutAuthority = await prepareCheckoutAuthority?.(ctx, input.signal);
      return verifiedExecution(
        await launchCoreA3(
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
            dispatchIfAuthorized(dispatch) {
              const authorized = () => {
                input.assertAuthorized();
                dispatch();
              };
              if (withCheckoutAuthority) withCheckoutAuthority(authorized);
              else authorized();
            },
          },
        ),
        binding,
      );
    },
    observe({ paneId, cwd, session }, startup, signal) {
      return observeCoreA3Agent(
        binding,
        { address: paneId, cwd, session },
        startup.execution,
        signal,
      );
    },
  };
}

export function coreA3ManagedAdmission(
  prepareCheckoutAuthority: PrepareCheckoutAuthority,
): ManagedTerminalAdmission {
  return {
    assertLaunchSupported: assertCoreA3LaunchSupported,
    async verifyChild(ctx, identity, readOwnerStartup) {
      const child = await verifyCoreA3Child(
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
        owner: coreA3TerminalOwner(child, prepareCheckoutAuthority),
        startupEvidence: { execution: coreA3StartupProof(child) },
      };
    },
  };
}
