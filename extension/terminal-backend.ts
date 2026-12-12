import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ManagedAgentReadyOutcome, ManagedAgentStartupEvidence } from "./mailbox.ts";
import type { RuntimeBuild } from "./compatibility.ts";

// Pi prepares arguments and environment; the terminal implementation owns dispatch.
export type PreparedAgentInvocation = {
  label: string;
  runId: string;
  cwd: string;
  extensionPath: string;
  build: RuntimeBuild;
  agentArgs: string[];
  env: string[];
  signal?: AbortSignal;
};

export interface TerminalExecution<Input extends PreparedAgentInvocation, Result> {
  launch(ctx: ExtensionContext, invocation: Input): Promise<Result>;
}

export type TerminalSessionIdentity = { id: string; path: string };
export type TerminalIdentity = {
  paneId: string;
  cwd: string;
  session: TerminalSessionIdentity;
};

export type ExecutionObservation = "live" | "clean_exit" | "lost" | "unknown";

// No native connection, process generation or startup-proof fields cross this boundary.
export type ExitVerifiedExecution = TerminalIdentity & {
  verifyStartup(startup: ManagedAgentReadyOutcome): void;
  verifyLive(signal?: AbortSignal): Promise<void>;
  assertLiveGeneration?(): void;
  observeExecution(signal?: AbortSignal): Promise<ExecutionObservation>;
};

export interface FreshTerminalOwner extends TerminalExecution<
  PreparedAgentInvocation & { session: TerminalSessionIdentity; assertAuthorized(): void },
  ExitVerifiedExecution
> {
  readonly sessionId: string;
  verify(ctx: ExtensionContext): Promise<void>;
  sessionDirectory(): string;
  liveRecovery?: {
    recover: NonNullable<FreshTerminalOwner["recoverSettled"]>;
    withAuthority(publish: () => void): void;
  };
  verifyHistoricalAssignment?(
    workspaceId: string,
    identity: TerminalIdentity,
    startup: ManagedAgentReadyOutcome,
  ): void;
  recoverSettled?(
    workspaceId: string,
    identity: TerminalIdentity,
    startup: ManagedAgentReadyOutcome,
    signal?: AbortSignal,
  ): Promise<ExitVerifiedExecution>;
  observe(
    identity: TerminalIdentity,
    startup: ManagedAgentReadyOutcome,
    signal?: AbortSignal,
  ): Promise<ExecutionObservation>;
}

export type FreshTerminal = {
  restoredOrdinary?: boolean;
  owner(): FreshTerminalOwner | undefined;
  assertLaunchSupported(): void;
};

export type ManagedTerminalAdmission = {
  assertLaunchSupported(): void;
  verifyChild(
    ctx: ExtensionContext,
    identity: {
      runId: string;
      ownerSessionId: string;
      workspaceId: string;
      rootSessionId?: string;
    },
    readOwnerStartup: (owner: TerminalIdentity) => ManagedAgentReadyOutcome,
  ): Promise<{ owner: FreshTerminalOwner; startupEvidence: ManagedAgentStartupEvidence }>;
};

export class TerminalLaunchUnverified extends Error {}
