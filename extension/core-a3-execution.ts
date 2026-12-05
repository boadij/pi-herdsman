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
  verifyCoreA3Startup,
  type CoreA3Binding,
} from "./core-a3.ts";
import type {
  ExitVerifiedExecution,
  FreshTerminalOwner,
  ManagedTerminalAdmission,
} from "./terminal-backend.ts";

function verifiedExecution(binding: CoreA3Binding): ExitVerifiedExecution {
  return {
    paneId: binding.process.address,
    cwd: binding.process.cwd,
    session: binding.session,
    verifyStartup: (startup) => verifyCoreA3Startup(binding, startup.coreA3),
    verifyLive: (signal) => verifyCoreA3Live(binding, signal),
    settled: (signal) => coreA3Settled(binding, signal),
  };
}

export function coreA3TerminalOwner(binding: CoreA3Binding): FreshTerminalOwner {
  return {
    sessionId: binding.session.id,
    async verify(ctx) {
      verifyCoreA3Owner(binding, await observeCoreA3Session(ctx, true));
    },
    sessionDirectory: coreA3SessionDirectory,
    async launch(_ctx, input) {
      return verifiedExecution(
        await launchCoreA3(
          binding,
          input.session,
          input.runId,
          input.extensionPath,
          input.agentArgs,
          input.env,
          input.signal,
        ),
      );
    },
    observe({ paneId, cwd, session }, startup, signal) {
      return observeCoreA3Agent(binding, { address: paneId, cwd, session }, startup.coreA3, signal);
    },
  };
}

export const coreA3ManagedAdmission: ManagedTerminalAdmission = {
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
      owner: coreA3TerminalOwner(child),
      startupEvidence: { coreA3: coreA3StartupProof(child) },
    };
  },
};
