import {
  TerminalLaunchUnverified,
  type ExitVerifiedExecution,
  type FreshTerminal,
  type FreshTerminalOwner,
  type PreparedAgentInvocation,
} from "./terminal-backend.ts";
import { reservePiSession } from "./pi-session.ts";
import { sessionAgentIdentity, type AgentSessionIdentity } from "./pi-session-identity.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionEntry,
  ToolExecutionMode,
  ToolExposure,
} from "@earendil-works/pi-coding-agent";
import {
  buildSessionProjection,
  CURRENT_SESSION_VERSION,
  getAgentDir,
  parseSessionEntries,
  resolveCliModel,
  SessionManager,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { contentText, getSupportedThinkingLevels, type ThinkingLevel } from "@earendil-works/pi-ai";
import { accessSync, constants, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { fail, markRetryAttempted, OperationError } from "./errors.ts";
import {
  includeFanInMessage,
  recipientFanInBudget,
  registerRecipientFanIn,
  type DeliveryBudget,
  type DeliveryPhase,
} from "./recipient-fan-in.ts";
import {
  agentMailboxPath,
  writeAgentBootstrap,
  claimAgentMailbox,
  MailboxClaimOccupiedError,
  agentStatePath,
  listAgentStates,
  listAgentStateIssues,
  isFreshTerminalScope,
  scanAgentStates,
  observeMailbox,
  observeNewAgentStates,
  readAgentState,
  writeAgentState,
  sameAgentLaunch,
  readRequest,
  removeResult,
  removeAgentMailbox,
  readPendingAsk,
  readOwnerMessages,
  removeOwnerMessage,
  parseControlMarker,
  readResult,
  readUnacknowledgedRequest,
  writeRequest,
  removeRequest,
  mailboxRecordBytes,
  resetAgentMailbox,
  waitForState,
  waitForStartupOutcome,
  readAgentStartupOutcome,
  unacknowledgedRequestExists,
  type AskRecord,
  type OwnerMessageRecord,
  type ResultRecord,
  type ManagedAgentState,
  type RequestRecord,
} from "./mailbox.ts";
import {
  collapseDisplayText,
  createStatusWidget,
  formatSkills,
  formatTools,
  AGENT_LAUNCH_PREFERENCES,
  formatToolModelResult,
  renderCoordinationCall,
  renderCoordinationResult,
  truncateModelText,
  type InterruptRecovery,
  type StatusAgent,
  type StatusSnapshot,
  type BreadcrumbSegment,
  type FocusIntent,
} from "./presentation.ts";
import type { LocalHeaderActivity } from "./presentation.ts";
import {
  publishScopedResult,
  resolveScopedResult,
  parseSemanticResultRef,
  isResultBinding,
  resultRef,
  type ResultBinding,
  herdsmanTempRoot,
  readRequiredEvidenceSnapshot,
  persistRequiredEvidenceSnapshot,
  verifySemanticEvidenceReservation,
  upgradeAndVerifyRequiredEvidence,
  isRequiredEvidence,
  resolveResultRef,
  semanticEvidenceRef,
  type RequiredEvidence,
} from "./storage.ts";
import {
  formatExpectedBuildArgument,
  requireCompatibleBuild,
  requireCurrentLaunchArtifact,
  sameRuntimeBuild,
  type RuntimeBuild,
} from "./compatibility.ts";
import { DEFAULT_STATUS_WIDGET_MAX_ROWS, readConfig } from "./config.ts";
import {
  claimAssignmentLock as claimManagedAssignmentLock,
  claimProcessLock,
  claimSessionActivationLock as claimExactSessionActivationLock,
  ProcessLockOccupiedError,
  tryClaimAssignmentLock,
  waitForAssignmentLock,
} from "./lock.ts";
import type { ManagedAgentControlState, SpawnPlacement, MessageFileInput } from "./core.ts";
import {
  agentControlState,
  displayIdentity,
  FILE_HANDOFF_GUIDANCE,
  MANAGED_AGENT_BOOTSTRAP_EVENT,
  prepareMessageInput,
  chooseLabel,
  persistRequiredTextFiles,
  snapshotTextFiles,
  validateMessageFiles,
} from "./core.ts";
import { globalProjectAssignmentSnapshot, normalizeHerdrLifecycleState } from "./supervision.ts";
import { sameCwd } from "./directory-identity.ts";
import {
  herdrAgentAlias,
  herdrSessionSnapshot,
  closeHerdrPane,
  inspectHerdrAgent,
  listHerdrAgents,
  requireHerdrPiIntegration,
  rollbackHerdrStart,
  type HerdrTuiAgentExecution,
  paneProcess,
  settledShell,
  HerdrStartFailure,
  watchHerdrLifecycle,
  parseHerdrVersion,
  runHerdr,
  readAssignmentSessionCheckout,
  resolveAssignmentCheckout,
  stopHerdrAgentPreservingPane,
  verifyRetainedHerdrPane,
  closeRetainedHerdrPane,
  matchesExpectedSession,
  herdrAliasMatchesIfReported,
  sessionIdentity,
  type ExpectedSession,
  type HerdrStartPlacement,
  type HerdrSessionSnapshot,
  type StartedHerdrAgent,
  type RemovedHerdrWorktree,
} from "./herdr.ts";
import { readEffectiveConfig } from "./config.ts";
import {
  agentScopeAtDepth,
  contextAgentDefinitions,
  agentLaunchArgs,
  agentDefinitionEnabled,
  agentDefinitionDelegationEnabled,
  agentDefinitionMetadata,
  expandAgentBodyFiles,
  projectAgentDefinition,
  resolveChildModel,
  resolveLaunchThinking,
  configuredModel,
  VALID_THINKING_LEVELS,
  validateAgentDefinitionReferences,
  writePrivatePromptSnapshots,
  type AgentDefinition,
} from "./agent-definitions.ts";
import {
  agentModelCatalog,
  allowedOverrideModels,
  EXPECTED_STARTUP_MODEL_ENV,
  inheritedStartupModelExpectation,
  modelToken,
  type StartupModelExpectation,
} from "./agent-model-overrides.ts";

const delegationLockPath = (workspaceId: string, sessionId: string) =>
  join(
    herdsmanTempRoot(),
    "locks",
    `delegation-${createHash("sha256").update(`${workspaceId}\0${sessionId}`).digest("hex")}`,
  );

export const claimDelegationLock = (workspaceId: string, sessionId: string) => {
  try {
    return claimProcessLock(delegationLockPath(workspaceId, sessionId), {
      name: "delegation lifecycle",
      occupiedMessage: "Delegation lifecycle is already in progress",
    });
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError)
      fail("agent_busy", error.message, "lifecycle", {
        details: { workspaceId, parentSessionId: sessionId },
        nextAction:
          "Let the current delegation lifecycle finish or stop it through its owning agent, then retry.",
      });
    throw error;
  }
};

const waitForDelegationLock = async (
  workspaceId: string,
  sessionId: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<() => void> => {
  while (true) {
    signal?.throwIfAborted();
    try {
      return claimProcessLock(delegationLockPath(workspaceId, sessionId), {
        name: "delegation lifecycle",
        occupiedMessage: "Delegation lifecycle is already in progress",
      });
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError) || Date.now() >= deadline) {
        if (error instanceof ProcessLockOccupiedError)
          fail("agent_busy", error.message, "lifecycle", {
            details: { workspaceId, parentSessionId: sessionId },
            nextAction:
              "Let the current delegation lifecycle finish or stop it through its owning agent, then retry.",
          });
        throw error;
      }
      await delay(Math.min(50, deadline - Date.now()), undefined, { signal });
    }
  }
};

export type StopOwnedAgentsResult = {
  complete: boolean;
  summary: string;
  closures?: { state: ManagedAgentState; definition: string }[];
};

export type AgentStatusSnapshotHost = {
  scope: ControllerScope;
  /** Verified current root role for display only; undefined uses a neutral label. */
  activeRootRoleForPresentation?(): "lead" | "manager" | "chief" | undefined;
  listedAgentRecord: ReturnType<typeof createAgentController>["listedAgentRecord"];
  runtimeForLabel(label: string): Runtime | undefined;
  herdStartedAt?(): number | undefined;
  environmentIdentity(ctx: ExtensionContext): ManagedAgentState | undefined;
  identityFromEnvironment(): { definition?: string; label?: string };
  sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
  ownToolsSnapshot(): { ownTools?: string[] };
};

export function rootStatusBreadcrumb(
  role: "lead" | "manager" | "chief" | undefined,
): BreadcrumbSegment[] {
  return [{ text: role ?? "owner/controller", ...(role ? { role } : {}) }];
}

export function buildAgentStatusSnapshot(
  view: ManagedAgentSnapshotView,
  ctx: ExtensionContext,
  host: AgentStatusSnapshotHost,
): StatusSnapshot {
  const ownerSessionId = ctx.sessionManager.getSessionId();
  const unresolvedMailboxState = host.scope.kind === "root" && view.stateIssues.length > 0;
  const agents = view.visible.map((observed) => {
    const agent = host.listedAgentRecord(
      view,
      observed,
      ownerSessionId,
      host.scope,
      unresolvedMailboxState,
    );
    const runtime = host.runtimeForLabel(agent.agent as string);
    const tokens = agent.tokens && typeof agent.tokens === "object" ? agent.tokens : {};
    const role = Reflect.get(tokens, "role");
    const task = Reflect.get(tokens, "task");
    const presentation = parsePresentationTokens(tokens);
    const state: StatusAgent["state"] =
      agent.state === "working" ||
      agent.state === "blocked" ||
      agent.state === "settling" ||
      agent.state === "starting" ||
      agent.state === "unknown" ||
      agent.state === "lost"
        ? agent.state
        : "unknown";
    const { presence, state: durableState, lifecycleState } = observed;
    const verifiedLive =
      presence.kind === "live" &&
      runtime !== undefined &&
      runtimeIdentityMatches(runtime, durableState, presence.agent);
    // Herdr can identify the exact session before it reports a ready Pi TUI
    // and a known lifecycle. Only a still-pending launch can bridge this gap.
    const beforeInteractiveReady =
      runtime === undefined &&
      presence.kind === "live" &&
      presence.agent.agent_status === "unknown" &&
      presence.agent.interactive_ready !== true;
    const startupTransition =
      state === "unknown" &&
      (verifiedLive || (runtime === undefined && presence.kind === "live")) &&
      !durableState.completedRequestId &&
      !durableState.resultError &&
      !durableState.pendingAskId &&
      (((lifecycleState === "working" || beforeInteractiveReady) &&
        !durableState.activeRequestId) ||
        (lifecycleState === "idle" && !!durableState.activeRequestId));
    return {
      label: agent.agent as string,
      state,
      ...(verifiedLive &&
      (state === "working" || state === "blocked") &&
      durableState.activeRequestId !== undefined
        ? { activeRequestId: durableState.activeRequestId }
        : {}),
      ...(startupTransition
        ? {
            startupTransition: {
              runId: durableState.runId,
              activeRequestId: durableState.activeRequestId,
            },
          }
        : {}),
      definition:
        collapseDisplayText(
          typeof agent.agent_definition === "string" && agent.agent_definition.trim()
            ? agent.agent_definition
            : typeof role === "string"
              ? role
              : undefined,
        ) ?? "unknown",
      ...(typeof agent.pane_id === "string" ? { paneId: agent.pane_id } : {}),
      ...(typeof agent.pi_session_id === "string" ? { sessionId: agent.pi_session_id } : {}),
      task: typeof task === "string" ? task : runtime?.task,
      startedAt: presentation.startedAt ?? runtime?.startedAt,
      model: presentation.model ?? runtime?.model ?? undefined,
      thinking: presentation.thinking ?? runtime?.thinking ?? undefined,
      contextPercent: presentation.contextPercent,
      ...(observed.interruptRecovery ? { interruptRecovery: observed.interruptRecovery } : {}),
      ...(agent.stale
        ? {
            stale: true,
            inactiveMs: typeof agent.inactive_ms === "number" ? agent.inactive_ms : undefined,
          }
        : {}),
      ...(typeof agent.parent_label === "string" ? { parentLabel: agent.parent_label } : {}),
    };
  });
  const herdStartedAt = host.scope.kind === "root" ? host.herdStartedAt?.() : undefined;
  return {
    agents,
    stale: false,
    unavailable: false,
    ...(herdStartedAt !== undefined ? { herdRunStartedAt: herdStartedAt } : {}),
    breadcrumb:
      host.scope.kind === "root"
        ? rootStatusBreadcrumb(host.activeRootRoleForPresentation?.())
        : statusBreadcrumb(
            view,
            host.environmentIdentity(ctx),
            host.identityFromEnvironment(),
            host.sameIdentity,
          ),
    ...host.ownToolsSnapshot(),
    refreshedAt: Date.now(),
  };
}

export function observeLocalHeaderActivity(
  pi: ExtensionAPI,
  invalidate: () => void,
): (ctx: ExtensionContext) => LocalHeaderActivity {
  let promptSession: string | undefined;
  pi.on("ui_prompt_start", (_event, ctx) => {
    promptSession = ctx.sessionManager.getSessionId();
    invalidate();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    if (promptSession === ctx.sessionManager.getSessionId()) promptSession = undefined;
    invalidate();
  });
  pi.on("agent_start", invalidate);
  pi.on("agent_settled", invalidate);
  pi.on("session_start", () => {
    promptSession = undefined;
    invalidate();
  });
  pi.on("session_shutdown", () => {
    promptSession = undefined;
  });
  return (ctx) => {
    try {
      if (ctx.isIdle()) return "idle";
      return promptSession === ctx.sessionManager.getSessionId() ? "blocked" : "working";
    } catch {
      return "unknown";
    }
  };
}

function projectPendingStarts(
  snapshot: StatusSnapshot,
  pendingStarts: readonly PendingStart[],
): StatusSnapshot {
  if (!pendingStarts.length) return snapshot;
  const agents = snapshot.agents.map((agent) => {
    const pending = pendingStarts.find(({ label }) => label === agent.label);
    if (pending?.unsettledLaunch) return { ...agent, state: "unknown" as const };
    if (agent.state === "settling" && pending) return { ...agent, state: "starting" as const };
    if (
      agent.state !== "unknown" ||
      !agent.startupTransition ||
      snapshot.stale ||
      snapshot.unavailable
    )
      return agent;
    const { runId, activeRequestId } = agent.startupTransition;
    return pending?.runId === runId &&
      (activeRequestId === undefined || activeRequestId === pending.requestId)
      ? { ...agent, state: "starting" as const }
      : agent;
  });
  const pendingAgents = pendingStarts
    .filter(({ label }) => !snapshot.agents.some((agent) => agent.label === label))
    .map(({ label, definition, task, startedAt, parentLabel, unsettledLaunch }) => ({
      label,
      definition,
      state: unsettledLaunch ? ("unknown" as const) : ("starting" as const),
      ...(task !== undefined ? { task } : {}),
      startedAt,
      ...(parentLabel ? { parentLabel } : {}),
    }));
  return { ...snapshot, agents: [...agents, ...pendingAgents] };
}

export function createAgentStatusRuntime() {
  let options:
    | {
        loadSnapshot(ctx: ExtensionContext): Promise<StatusSnapshot>;
        preserveUnavailableWithPending?: boolean;
        pendingStartEntries(): readonly PendingStart[];
        clearPendingStart(label: string, expected: PendingStart): boolean;
        runtimeForLabel(label: string): Runtime | undefined;
        ownToolsSnapshot(): { ownTools?: string[] };
        focusTarget?(
          ctx: ExtensionContext,
          intent: FocusIntent,
          isCurrent: () => boolean,
        ): Promise<void>;
        getGitSummary?(): import("./presentation.ts").GitChangeSummary | undefined;
        onFreshStatus?(ctx: ExtensionContext, snapshot: StatusSnapshot): void;
        onWidgetStop?(): void;
        getLocalActivity?(ctx: ExtensionContext): LocalHeaderActivity;
      }
    | undefined;
  let statusWidget: ReturnType<typeof createStatusWidget> | undefined;
  let statusWidgetMaxRows = DEFAULT_STATUS_WIDGET_MAX_ROWS;
  let statusConfigError: string | undefined;
  const refreshWidgetConfig = (ctx: ExtensionContext) => {
    try {
      statusWidgetMaxRows = readConfig().statusWidgetMaxRows;
      statusConfigError = undefined;
    } catch (error) {
      const message = String(error).replace(/^Error: /u, "");
      if (message !== statusConfigError) ctx.ui.notify(message, "warning");
      statusConfigError = message;
    }
  };
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let stopNewAgentWatch: (() => void) | undefined;
  let statusContext: ExtensionContext | undefined;
  let statusGeneration = 0;
  let statusWidgetGeneration = 0;
  let statusRefresh = false;
  let statusInFlight = false;
  let requestActive = false;
  let statusPrimed = false;
  let focusInFlight = false;
  let lastValidStatus: StatusSnapshot = {
    agents: [],
    stale: false,
    unavailable: true,
  };
  let presentedStatus = lastValidStatus;
  let onStatusChange: (() => void) | undefined;
  const widgetSnapshot = (snapshot: StatusSnapshot, standalone = false): StatusSnapshot => {
    const pending = options?.pendingStartEntries() ?? [];
    const projected = projectPendingStarts(snapshot, pending);
    return pending.length && standalone && !options?.preserveUnavailableWithPending
      ? { ...projected, unavailable: false }
      : projected;
  };
  const reconcilePendingStarts = (snapshot: StatusSnapshot): void => {
    if (!options) return;
    for (const pending of options.pendingStartEntries()) {
      if (pending.unsettledLaunch) continue;
      const { label } = pending;
      const agent = snapshot.agents.find((item) => item.label === label);
      const runtime = options.runtimeForLabel(label);
      const resolved =
        pending.requestId !== undefined &&
        (runtime?.completedRequestId === pending.requestId ||
          (runtime?.activeRequestId === pending.requestId &&
            agent?.activeRequestId === pending.requestId &&
            (agent.state === "working" || agent.state === "blocked")));
      if (resolved) options.clearPendingStart(label, pending);
    }
  };
  const publishStatus = (snapshot: StatusSnapshot): void => {
    presentedStatus = widgetSnapshot(snapshot);
    statusWidget?.setSnapshot(widgetSnapshot(snapshot, true));
    try {
      onStatusChange?.();
    } catch {
      // A presentation callback must not turn an observation into a failure.
    }
  };
  const refresh = async (ctx = statusContext, generation = statusGeneration): Promise<void> => {
    const configured = options;
    if (!configured || !ctx || generation !== statusGeneration || ctx !== statusContext) return;
    if (statusInFlight) {
      statusRefresh = true;
      return;
    }
    statusInFlight = true;
    if (ctx.mode === "tui" && ctx.hasUI) refreshWidgetConfig(ctx);
    try {
      const snapshot = await configured.loadSnapshot(ctx);
      if (generation !== statusGeneration || ctx !== statusContext) return;
      lastValidStatus = snapshot;
      reconcilePendingStarts(snapshot);
      publishStatus(snapshot);
      if (statusWidget) {
        try {
          configured.onFreshStatus?.(ctx, snapshot);
        } catch {
          // Optional observations must not turn a successful status refresh into a failure.
        }
      }
      syncNewAgentWatch(ctx, generation);
    } catch {
      if (generation === statusGeneration && ctx === statusContext)
        publishStatus(
          lastValidStatus.unavailable
            ? {
                agents: [],
                stale: false,
                unavailable: true,
                breadcrumb: lastValidStatus.breadcrumb,
                ...configured.ownToolsSnapshot(),
              }
            : {
                ...lastValidStatus,
                stale: true,
                ...configured.ownToolsSnapshot(),
              },
        );
    } finally {
      if (generation === statusGeneration && ctx === statusContext) {
        statusInFlight = false;
        if (statusRefresh) {
          statusRefresh = false;
          void refresh(ctx, generation);
        }
      }
    }
  };
  const clearTimer = (): void => {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = undefined;
    stopNewAgentWatch?.();
    stopNewAgentWatch = undefined;
  };
  // An agent launched by a descendant has no pending-start row and no watcher
  // here, so refresh when its state.json appears instead of waiting for the
  // periodic tick. Refreshes coalesce through the in-flight guard. Descendants
  // exist only below live Agents, so the watcher runs only while the presented
  // status shows some and an idle controller adds no timer. A state published
  // between the read that showed the Agent and the watcher's baseline scan is
  // not reported as new, so starting the watcher also requests one catch-up
  // refresh.
  const syncNewAgentWatch = (ctx: ExtensionContext, generation: number): void => {
    if (ctx.mode !== "tui" || !ctx.hasUI || !presentedStatus.agents.length || !statusTimer) {
      stopNewAgentWatch?.();
      stopNewAgentWatch = undefined;
      return;
    }
    if (stopNewAgentWatch) return;
    let lastError: string | undefined;
    stopNewAgentWatch = observeNewAgentStates(
      () => {
        lastError = undefined;
        void refresh(ctx, generation);
      },
      (error) => {
        const message = String(error).replace(/^Error: /u, "");
        if (message === lastError) return;
        lastError = message;
        if (generation === statusGeneration && ctx === statusContext)
          ctx.ui.notify(
            `Agent status cannot watch for new agents (${message}); the view refreshes every 10 seconds instead`,
            "warning",
          );
      },
    );
    void refresh(ctx, generation);
  };
  const removeWidget = (): void => {
    try {
      options?.onWidgetStop?.();
    } catch {
      // Optional observation cleanup must not affect widget lifecycle.
    }
    if (statusWidget) {
      statusContext?.ui.setWidget("pi-herdsman", undefined);
      statusWidget.dispose();
      statusWidget = undefined;
    }
  };
  return {
    configure: (value: NonNullable<typeof options>) => {
      options = value;
    },
    setStatusWidgetMaxRows: (rows: number) => {
      statusWidgetMaxRows = rows;
      statusWidget?.invalidate();
    },
    requestRefresh: () => {
      if (requestActive && statusContext) void refresh(statusContext, statusGeneration);
    },
    getSnapshot: () => presentedStatus,
    invalidateWidget: () => statusWidget?.invalidate(),
    isWidgetActive: () => !!statusWidget,
    startObserver: (ctx: ExtensionContext, onChange: () => void) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      const primed = statusPrimed && ctx === statusContext;
      const generation =
        ctx === statusContext && requestActive ? statusGeneration : ++statusGeneration;
      clearTimer();
      removeWidget();
      statusContext = ctx;
      onStatusChange = onChange;
      requestActive = true;
      statusTimer = setInterval(() => void refresh(ctx, generation), 10_000);
      statusTimer.unref?.();
      syncNewAgentWatch(ctx, generation);
      statusPrimed = false;
      publishStatus(presentedStatus);
      if (!primed) void refresh(ctx, generation);
    },
    prime: (ctx: ExtensionContext) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      const generation = statusGeneration;
      statusContext = ctx;
      requestActive = true;
      statusPrimed = true;
      void refresh(ctx, generation);
    },
    start: (ctx: ExtensionContext) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) return;
      onStatusChange = undefined;
      const primed = statusPrimed && ctx === statusContext;
      const generation =
        ctx === statusContext && requestActive ? statusGeneration : ++statusGeneration;
      clearTimer();
      removeWidget();
      statusContext = ctx;
      ctx.ui.setWidget("pi-herdsman", (tui: any, theme: any) => {
        let widget: ReturnType<typeof createStatusWidget>;
        const focus = options?.focusTarget;
        const onFocus = (intent: FocusIntent) => {
          if (
            generation !== statusGeneration ||
            ctx !== statusContext ||
            statusWidgetGeneration !== generation ||
            statusWidget !== widget
          )
            return;
          if (!focus || focusInFlight) return;
          const isCurrent = () =>
            generation === statusGeneration &&
            ctx === statusContext &&
            statusWidgetGeneration === generation &&
            statusWidget === widget;
          focusInFlight = true;
          void focus(ctx, intent, isCurrent)
            .catch((error) => {
              if (generation === statusGeneration && ctx === statusContext)
                ctx.ui.notify(String(error).replace(/^Error: /u, ""), "warning");
            })
            .finally(() => {
              if (generation === statusGeneration) focusInFlight = false;
            });
        };
        widget = createStatusWidget(
          () => tui.requestRender(),
          theme,
          focus ? onFocus : undefined,
          () => statusWidgetMaxRows,
          () => options?.getGitSummary?.(),
          () => options?.getLocalActivity?.(ctx) ?? "unknown",
        );
        widget.setSnapshot(widgetSnapshot(presentedStatus, true));
        if (generation === statusGeneration && ctx === statusContext) {
          statusWidget = widget;
          statusWidgetGeneration = generation;
          if (primed) {
            try {
              options?.onFreshStatus?.(ctx, lastValidStatus);
            } catch {
              // Optional observations must not affect widget installation.
            }
          }
        } else widget.dispose();
        return widget;
      });
      requestActive = true;
      statusTimer = setInterval(() => void refresh(ctx, generation), 10_000);
      statusTimer.unref?.();
      syncNewAgentWatch(ctx, generation);
      statusPrimed = false;
      if (!primed) void refresh(ctx, generation);
    },
    clear: () => {
      ++statusGeneration;
      clearTimer();
      removeWidget();
      requestActive = false;
      focusInFlight = false;
      statusPrimed = false;
      statusRefresh = false;
      statusInFlight = false;
      onStatusChange = undefined;
      lastValidStatus = {
        agents: [],
        stale: false,
        unavailable: true,
      };
      presentedStatus = lastValidStatus;
    },
    prepareSession: (ctx: ExtensionContext, beforeActivate?: () => void) => {
      clearTimer();
      statusRefresh = false;
      statusInFlight = false;
      focusInFlight = false;
      removeWidget();
      statusWidgetGeneration = 0;
      statusContext = undefined;
      requestActive = false;
      statusPrimed = false;
      lastValidStatus = {
        agents: [],
        stale: false,
        unavailable: true,
      };
      presentedStatus = lastValidStatus;
      onStatusChange = undefined;
      beforeActivate?.();
      statusContext = ctx;
      return ++statusGeneration;
    },
    setSnapshot: (snapshot: StatusSnapshot) => {
      lastValidStatus = snapshot;
      presentedStatus = widgetSnapshot(snapshot);
    },
    shutdown: () => {
      ++statusGeneration;
      clearTimer();
      removeWidget();
      statusRefresh = false;
      statusInFlight = false;
      focusInFlight = false;
      statusWidgetGeneration = 0;
      statusContext = undefined;
      requestActive = false;
      statusPrimed = false;
      onStatusChange = undefined;
      presentedStatus = { agents: [], stale: false, unavailable: true };
    },
  };
}

export const AUTHORITY_GUIDANCE = `The human user has the final say on decisions within their authority.

Respect the authority hierarchy within verified supervision and ownership boundaries: Human > Chief > Manager > Lead > Agent. Higher-level decisions take precedence over subordinate judgment, preferences, and defaults. Agents may advise but must follow applicable decisions.

Authority flows through the responsible direct supervisor or owner. Higher rank does not grant additional capabilities, ownership, or permission to cross role or assignment boundaries.

When unable to follow an instruction, identify the specific applicable constraint. Never invent restrictions or elevate conventions, recommendations, or personal judgment into binding requirements.`;

export const WORK_CONTINUATION_GUIDANCE =
  "For external outcomes required by your authorized work, use an appropriate " +
  "available monitoring or waiting mechanism, or delegate that responsibility " +
  "when authorized. Prefer efficient native mechanisms over repeated model-driven " +
  "status checks. Rely on automatic continuation only when an appropriate " +
  "delivery mechanism exists. If no permitted execution or continuation path " +
  "exists, report the specific blocker without claiming completion.";

const sharedAgentInstructions = (ownerInteraction: boolean) => `${AUTHORITY_GUIDANCE}

Work only on the assigned objective and preserve its stated scope, constraints,
authority, and acceptance criteria.

${WORK_CONTINUATION_GUIDANCE}

Treat supplied files as message evidence. Explicit Agent attachments must contain
complete supported UTF-8 text within configured limits, or the handoff is
rejected. Retained assignment evidence may instead be presented by an authorized
semantic reference and retrieved with \`read_evidence\`. Reuse adequate existing
evidence instead of repeating completed
work.
Do not overlap writers in a worktree or file-ownership boundary. When assessing competing execution, compare observed session and process identity with your verified direct owner before treating a process as an independent writer. A matching session ID alone does not prove exclusive execution or authorize overlapping writes. For dependent
work, pass reusable direct-agent result refs through \`files\`. Preserve
canonical result:<request-id> refs already supplied as file evidence exactly
when forwarding them.
Before completing, a managed Agent may call attach_handoff({files}) to select
verified semantic result refs for its ordinary final handoff to its direct
owner. This is non-blocking selection, not a separate evidence transfer; a ref
mentioned only in completion text is not forwardable. Use exact refs only, and
do not select evidence unless the owner needs it.
Do not silently broaden scope or make an unapproved scope, architecture,
security, protocol, repository-boundary, product, or operational decision.

${
  ownerInteraction
    ? `Use notify_owner only for material information your direct owner needs before
the normal final handoff, or for an explicitly requested meaningful
checkpoint. Do not send routine progress, duplicate an imminent final result,
or notify merely to show activity.

Use await_owner only when required input from your direct
owner prevents further correct progress: an unresolved decision,
authorization, or specific information the owner must supply.
Complete independently safe work first. Do not ask for progress,
repeat an already pending request, or reopen a settled decision
without materially new evidence.

If a required owner-provided readiness signal will only become
available later, one pending await_owner request may preserve the
assignment until that signal arrives. Do not require an
immediate acknowledgment or repeatedly ask when it will arrive.
After an accepted await_owner call, end your turn;
Herdsman retains the blocked assignment until the owner replies. Explicit attachments must be supported UTF-8
text fully embedded within the applicable per-file and complete-message
budgets. Call await_owner alone as the final tool call of the turn. Wait for the
direct owner's reply only after the tool confirms the question was sent; if
rejected, address the error or report a non-empty blocker. Keep at most one
question outstanding. Do not guess the answer. The reply resumes the same
assignment.`
    : "Owner messaging is unavailable; report blockers in your normal response."
}

Treat inactivity as advisory, not proof of a hang. Preserve exact identity and
cleanup evidence on failure. Do not blindly retry destructive cleanup or
silently take over delegated work.

Return a concise actionable handoff covering what you inspected or changed,
validation performed, material findings or decisions, unresolved risks or
blockers, remaining work, and reusable paths or artifacts.`;
export const SHARED_AGENT_INSTRUCTIONS = sharedAgentInstructions(true);
const INTERRUPT_RECOVERY_GRACE_MS = 60_000;
const GENERAL_INACTIVITY_MS = 600_000;
const HANDOFF_ATTENTION_AFTER_MS = 600_000;
const staleEpisode = (state: ManagedAgentState): string =>
  `stale:${state.activeRequestId}:${state.lastActivityAt}`;
const HEALTH_STALE_SCAN_MS = 30_000;
const HEALTH_ATTENTION_REPEAT_MIN_MS = 60_000;
const HEALTH_ATTENTION_FIRST_REPEAT_MS = 300_000;
function formatHealthAttentionDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
const AGENT_LABEL_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const validAgentLabel = (value: unknown): value is string =>
  typeof value === "string" && AGENT_LABEL_PATTERN.test(value);
type AgentActionDiagnosticOutcome =
  | "assignment_definition_missing"
  | "assignment_task_missing"
  | "continuation_session_missing"
  | "root_delegation_unavailable"
  | "root_session_changed"
  | "root_authority_changed"
  | "agent_depth_unverifiable"
  | "agent_depth_mismatch"
  | "agent_depth_limit_exceeded"
  | "continuation_unavailable"
  | "definition_unavailable"
  | "definition_not_allowed"
  | "definition_disabled"
  | "definition_references_unavailable"
  | "active_session_conflict"
  | "invalid_agent_label";
const actionDiagnosticDetails = (outcome: AgentActionDiagnosticOutcome) => ({
  details: { diagnosticOutcome: outcome },
});
const messageLimits = async () => {
  const config = readConfig();
  return {
    inline: { bytes: config.inlineAttachmentLimitBytes },
    mailbox: { bytes: config.mailboxPayloadLimitBytes },
  };
};
async function herdrVersion(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<void> {
  const status = await runHerdr(pi, ctx, ["status", "--json"], {
    signal,
    timeout: 10_000,
  });
  const value = status && typeof status === "object" ? (status as Record<string, any>) : {};
  const client = value.client && typeof value.client === "object" ? value.client : {};
  const server = value.server && typeof value.server === "object" ? value.server : {};
  const match = typeof client.version === "string" ? parseHerdrVersion(client.version) : undefined;
  const supported =
    !!match &&
    (Number(match[1]) > 0 ||
      Number(match[2]) > 9 ||
      (Number(match[2]) === 9 && Number(match[3]) >= 1));
  if (!supported || server.running !== true || server.compatible !== true)
    fail(
      "invalid_request",
      "Herdr status is unavailable or incompatible; Herdr >=0.9.1 with a running compatible server is required",
      "preflight",
    );
}
export function resolveMessageFiles(
  ctx: ExtensionContext,
  files: readonly string[] | undefined,
  operation: string,
  acceptedEvidence: readonly RequiredEvidence[] = [],
  allowedRoots: ReadonlySet<string> = new Set(),
): MessageFileInput[] {
  if (!files?.length) return [];
  return files.map((file) => {
    if (file.startsWith("evidence:")) {
      const matches = acceptedEvidence.filter(
        (entry): entry is Exclude<RequiredEvidence, { result: ResultBinding }> =>
          !("result" in entry) && entry.ref === file,
      );
      if (matches.length !== 1)
        fail(
          matches.length ? "target_ambiguous" : "target_not_found",
          `Evidence reference ${file} is not available in the accepted evidence scope`,
          operation,
        );
      const evidence = matches[0]!;
      try {
        verifySemanticEvidenceReservation(evidence.id, evidence.ref!);
        readRequiredEvidenceSnapshot(evidence.sourceAssignmentId, evidence);
      } catch {
        fail("invalid_request", `Evidence reference ${file} is unavailable or invalid`, operation);
      }
      return {
        kind: "retainedEvidence",
        ref: semanticEvidenceRef(evidence),
        name: evidence.name,
        path: evidence.path,
        sha256: evidence.sha256,
      };
    }
    if (!file.startsWith("result:") || !file.includes("#")) return file;
    const acceptedResults = acceptedEvidence.filter(
      (entry): entry is Extract<RequiredEvidence, { result: ResultBinding }> =>
        "result" in entry && entry.result.ref === file,
    );
    if (acceptedResults.length > 1)
      fail(
        "target_ambiguous",
        `Result ref ${file} is ambiguous in the accepted evidence scope`,
        operation,
      );
    if (!parseSemanticResultRef(file))
      fail(
        "invalid_request",
        `Invalid result ref: ${file}. Copy the exact result ref shown by the agent completion.`,
        operation,
      );
    const requesterSessionId = ctx.sessionManager.getSessionId();
    const branch = ctx.sessionManager.getBranch();
    const refs = verifiedBranchResultMappings(branch, file, requesterSessionId, operation);
    const branchMappings = canonicalRefsForSemanticResult(branch, file, operation);
    if (branchMappings.size > 1)
      fail(
        "target_ambiguous",
        `Result ref ${file} resolves to conflicting canonical results`,
        operation,
      );
    for (const accepted of acceptedResults) refs.add(accepted.result.canonicalRef);
    const published = resolveScopedResult(file);
    if (published === "invalid")
      fail("target_ambiguous", `Result ref ${file} has an invalid publication`, operation);
    if (published && published !== "reserved") {
      const rootSessionId = process.env.PI_HERDSMAN_ROOT_SESSION_ID || requesterSessionId;
      if (
        published.rootSessionId === rootSessionId ||
        acceptedResults.length ||
        allowedRoots.has(published.rootSessionId)
      )
        refs.add(published.canonicalRef);
    }
    if (refs.size && [...branchMappings].some((canonicalRef) => !refs.has(canonicalRef)))
      fail(
        "target_ambiguous",
        `Result ref ${file} resolves to conflicting canonical results`,
        operation,
      );
    if (acceptedResults.length > 1)
      fail(
        "target_ambiguous",
        `Result ref ${file} is ambiguous in the accepted evidence scope`,
        operation,
      );
    if (!refs.size)
      fail(
        "target_not_found",
        `Result ref ${file} is not available on the current branch`,
        operation,
      );
    if (refs.size !== 1)
      fail(
        "target_ambiguous",
        `Result ref ${file} resolves to conflicting canonical results`,
        operation,
      );
    return { ref: file, canonicalRef: refs.values().next().value! };
  });
}
function guardMailboxOccupancy(
  mailbox: string,
  label: string,
  operation: string,
  explicit: boolean,
): boolean {
  const retained = (state?: ManagedAgentState) => unacknowledgedRequestExists(mailbox, state);
  let state: ManagedAgentState | undefined;
  try {
    state = readAgentState(mailbox);
  } catch (error) {
    if (retained()) return true;
    fail(
      "internal_failure",
      `Agent mailbox state is malformed or oversized: ${String(error)}`,
      operation,
    );
  }
  if (retained(state)) {
    if (explicit)
      fail(
        "agent_label_exists",
        `Agent mailbox contains an unacknowledged request: ${label}`,
        operation,
      );
    return true;
  }
  if (!state) return false;
  if (explicit) fail("agent_label_exists", `Agent label already exists: ${label}`, operation);
  return true;
}

function requireHistoricalMailboxCleared(mailbox: string, ownStartupClaim = false): void {
  let entries: string[];
  try {
    entries = readdirSync(mailbox);
  } catch (error) {
    if (!ownStartupClaim && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    fail("invalid_request", "Cannot verify historical mailbox cleanup", "continue");
  }
  if (
    (ownStartupClaim && !entries.includes(".starting")) ||
    entries.some((name) => !ownStartupClaim || name !== ".starting")
  )
    fail("invalid_request", "Historical mailbox contains unresolved entries", "continue");
}

function agentToolName(action: string): string {
  switch (action) {
    case "list":
      return "list_agents";
    case "delegate":
      return "delegate_agent";
    case "continue":
      return "resume_agent";
    case "steer":
      return "steer_agent";
    case "interrupt":
      return "interrupt_agent";
    case "reply":
      return "reply_agent";
    case "stop":
      return "stop_agent";
    case "inspect":
      return "inspect_agent";
    case "transcript":
      return "read_agent_transcript";
    default:
      return action;
  }
}

export const AGENT_EXPECTED_BUILD_FLAG = "herdsman-expected-build";
export const AGENT_EXECUTION_OWNERSHIP_GUIDANCE =
  "Each unresolved unit of work has one executor. Using delegate_agent transfers that assignment's execution ownership to the Agent until it resolves. After delegation succeeds, stop executing, inspecting, or analyzing that delegated scope locally; do not assign overlapping work. Continue only concrete, necessary work clearly outside the delegated scope that you still own.";
const AGENT_UNRESOLVED_NAVIGATION_GUIDANCE =
  "When Agent work is unresolved, handle required control and continue " +
  "necessary work you still own. When further progress depends only on " +
  "unresolved Agent work, end the turn without concluding; Herdsman " +
  "delivers results and attention automatically. Do not poll or actively " +
  "wait solely for those Agent results.";
const SAME_STALE_EPISODE_GUIDANCE =
  "If the stale episode is unchanged, do not assume queued steering took effect or queue another steer just because the reminder recurred. Wait if existing evidence supports legitimate long-running work; consider an authorized interrupt only if evidence warrants abandoning the current operation.";
const AGENT_STATUS_SAFETY_GUIDANCE =
  "A proven lost Agent remains unresolved; physical disappearance is not completion. A physically unknown Agent remains fail-closed: do not control, close, replace, or infer completion of that generation. Unknown Agent identity does not by itself prove a currently active competing writer. For a concrete recovery decision, use available current evidence and at most one bounded diagnostic read when necessary; distinguish historical Agent identity from current execution and delegated scope. Continue necessary independent work that remains authorized and has no unresolved execution conflict. Do not take over the Agent's unresolved assignment. Do not take over or replace unresolved delegated work until the current generation is resolved or explicitly closed. If evidence is insufficient to exclude competing execution, preserve the affected scope and identify the specific missing evidence or external action. Do not repeat the same identity investigation without new evidence.";
export const AGENT_UNRESOLVED_GUIDANCE =
  "Use list_agents when fresh Agent state or ownership is materially needed for a control or recovery decision, or to refresh the definition roster; do not use it for progress polling. " +
  "Follow current available_tools and revalidation: steer_agent queues a cooperative correction for Pi to deliver after the current assistant turn and its tool calls reach a steering boundary; it does not preempt the current operation. interrupt_agent requests cancellation and replacement; acknowledgement is not proof of settlement or continuation. " +
  "Use reply_agent only to answer that Agent's exact pending await_owner question. stop_agent abandons an eligible Agent generation and its unfinished assignment. inspect_agent provides bounded live terminal/process evidence; read_agent_transcript provides bounded persisted conversation/tool evidence. " +
  `${AGENT_UNRESOLVED_NAVIGATION_GUIDANCE} ` +
  "Stale health attention is advisory, not proof of stalled execution. Inspect explicitly if diagnosis would change your decision; do not repeat reads solely because a reminder recurs. " +
  `${SAME_STALE_EPISODE_GUIDANCE} ${AGENT_STATUS_SAFETY_GUIDANCE}`;
export const AGENT_DELEGATION_GUIDANCE =
  "Delegate bounded execution work when an Agent can reasonably own it and delegation is useful. " +
  "Keep work local when it is trivial, inseparable from work you must own, " +
  "otherwise unsuitable for an Agent, or delegation would add more coordination than value.";
const agentHandoffGuidance = (canResume: boolean) =>
  (canResume
    ? "When delegating a bounded task, prefer resume_agent if a known exact historical " +
      "managed-Agent Pi session carries substantial context relevant to that task " +
      "and remains eligible; otherwise use delegate_agent to start fresh from a definition. " +
      "When a result ref is shown, prefer it to the exact session UUID or path. " +
      "Retired sessions cannot be continued while context retirement is enabled. "
    : "Use delegate_agent to start a fresh Agent from a definition. ") +
  "If further work is needed, delegate a fresh Agent with the prior handoff " +
  "and relevant files. Each live Agent generation exists for one " +
  "assignment; after its terminal result is delivered, Herdsman cleans up that " +
  "generation. Agent labels identify the current live generation; exact Pi " +
  "sessions identify historical context and continuation. For new or updated " +
  "assignments, `task`/`message` and `files` carry assignment evidence. " +
  "Accepted managed-Agent tasks are retained for descendants as context, not authority; ordinary attachments remain per handoff unless retained. " +
  "Explicit Agent attachments must contain complete supported UTF-8 text " +
  "within configured limits, or the handoff is rejected. Retained assignment " +
  "evidence can instead be presented by an authorized semantic reference and " +
  "retrieved with read_evidence. " +
  "Do not attach or mention agent instruction files such as AGENTS.md, " +
  "CLAUDE.md, GEMINI.md, or equivalents merely because " +
  "they exist. Rely on normal project or runtime discovery when it supplies " +
  "those instructions. Attach such a file only when the task itself requires " +
  "inspecting, modifying, comparing, or transmitting it, the user explicitly " +
  "requests it, or required instructions would not otherwise reach the target. " +
  "Skills are separate; attach SKILL.md only when the task needs it and the " +
  "selected definition does not already provide that skill.";
export const LEAD_SCOPE_DESCRIPTION = `Own architecture, approved scope, acceptance of Agent outputs, integration, conflict resolution,
and final technical decisions within your assigned objective. Integrate resolved Agent results.
Pass relevant available files and artifacts, including completed-Agent result refs for
dependent work, to the recipient through \`files\`; omit unrelated evidence and evidence already inherited as the same
required version, but explicitly forward changed versions. Summaries do not transfer
evidence; a supervisor message does not transfer it to the child.
Decompose only as far as useful.
Reassess the remaining authorized objective after each handoff, including verification and requested delivery. If your effective tools cannot perform necessary work, consider an eligible Agent with suitable effective capabilities before reporting a blocker. Agent capability summaries do not prove installed tools, credentials, or external authorization. Verify outcomes from returned evidence; if no permitted execution route exists, report the specific limitation without claiming completion. Respect explicit restrictions on delegation.
Reuse adequate existing evidence instead of duplicating work.
Your herd is your internal team: you and your recursively owned Agents.
Any review conducted within the herd is internal feedback, not user or supervisor
review or approval.`;
export const DELEGATING_AGENT_SCOPE_DESCRIPTION = `Own the assigned objective and your direct permitted agents. While direct assignments are unresolved, your execution scope is limited to the non-delegated remainder. Agent-started
agents delegate further only within the configured maximum nesting depth and
are leaves beyond it. Delegate bounded execution work when an Agent can reasonably
own it and delegation is useful. Keep work local when it is trivial,
inseparable, otherwise unsuitable for an Agent, or delegation would add more
coordination than value. Reuse adequate supplied evidence rather than
rediscovering it. Integrate direct agent results after resolution. Pass relevant available
files and artifacts, including completed direct-agent result refs for dependent work,
to the recipient through \`files\`;
omit unrelated evidence and evidence already inherited as the same required version,
but explicitly forward changed versions. Summaries do not transfer evidence.
The lead retains architecture, approved scope, acceptance, and final-decision
authority. Delegate only to definitions listed in your effective agents field.
When available, await_owner follows its normal eligibility rules when you have no unresolved
direct-agent work. If unresolved direct-agent work exists, every such agent
must itself be validly waiting on an owner answer; ordinary active or
pending-result agent work still blocks escalation.`;
type ResolvedAssignmentSession = {
  path: string;
  id: string;
  definition: string;
  label: string;
  cwd: string;
  evidence?: {
    requestId: string;
    projectAssignmentId?: string;
    evidenceAssignmentId?: string;
    taskEvidenceId?: string;
    inheritedEvidence: RequiredEvidence[];
    localEvidence: RequiredEvidence[];
    currentEvidenceIds?: string[];
    terminal?: Record<string, unknown>;
  };
};

export type SavedSessionModelSelection =
  | { kind: "none" }
  | { kind: "resolved"; model: { provider: string; modelId: string } }
  | {
      kind: "unresolved";
      candidates: { provider: string; modelId: string }[];
    };

export function resolveSavedSessionModelSelection(
  manager: {
    getBranch?: () => SessionEntry[];
    buildSessionContext?: () => {
      model: { provider: string; modelId: string } | null;
    };
  },
  catalogModel: (provider: string, modelId: string) => { api: string } | undefined,
): SavedSessionModelSelection {
  const contextModel = manager.buildSessionContext?.().model ?? undefined;
  if (typeof manager.getBranch !== "function")
    return contextModel ? { kind: "resolved", model: contextModel } : { kind: "none" };
  const branch = manager.getBranch();
  let change: { provider: string; modelId: string } | undefined;
  let changeIndex = -1;
  let response: { provider: string; modelId: string } | undefined;
  let responseIndex = -1;
  for (let index = 0; index < branch.length; index++) {
    const entry = branch[index]!;
    if (entry.type === "model_change") {
      change = entry;
      changeIndex = index;
    } else if (
      entry.type === "message" &&
      (entry as any).message?.role === "assistant" &&
      (entry as any).message?.stopReason !== "error" &&
      typeof (entry as any).message?.provider === "string" &&
      typeof (entry as any).message?.model === "string"
    ) {
      response = {
        provider: (entry as any).message.provider,
        modelId: (entry as any).message.model,
      };
      responseIndex = index;
    }
  }
  if (!change && !response)
    return contextModel ? { kind: "resolved", model: contextModel } : { kind: "none" };
  if (change && changeIndex > responseIndex)
    return {
      kind: "resolved",
      model: { provider: change.provider, modelId: change.modelId },
    };
  if (
    change &&
    response &&
    (change.provider !== response.provider || change.modelId !== response.modelId)
  ) {
    const catalog = catalogModel(change.provider, change.modelId);
    if (catalog?.api === "pi-virtual")
      return {
        kind: "resolved",
        model: { provider: change.provider, modelId: change.modelId },
      };
    if (!catalog)
      return {
        kind: "unresolved",
        candidates: [{ provider: change.provider, modelId: change.modelId }, response],
      };
  }
  return response
    ? { kind: "resolved", model: response }
    : change
      ? { kind: "resolved", model: change }
      : { kind: "none" };
}

/** Read the model selection represented by a validated Pi session branch. */
export function savedSessionModelSelection(
  manager: {
    getBranch?: () => SessionEntry[];
    buildSessionContext?: () => {
      model: { provider: string; modelId: string } | null;
    };
  },
  isVirtualModel: (provider: string, modelId: string) => boolean = () => false,
): { provider: string; modelId: string } | undefined {
  const selection = resolveSavedSessionModelSelection(manager, (provider, modelId) =>
    isVirtualModel(provider, modelId) ? { api: "pi-virtual" } : undefined,
  );
  return selection.kind === "resolved" ? selection.model : undefined;
}

function requiredEvidenceEntriesForRequest(entries: readonly any[], requestId: string): any[] {
  return entries.filter(
    (entry) =>
      entry?.type === "custom" &&
      entry.customType === "pi-herdsman-agent-required-evidence" &&
      entry.data?.requestId === requestId,
  );
}

function consistentRequiredEvidenceUpdates(entries: readonly any[]): boolean {
  const records = entries.map((entry) => entry?.data);
  const itemsById = new Map<string, RequiredEvidence>();
  const sameEvidenceAfterRefUpgrade = (previous: unknown, current: unknown): boolean => {
    if (!isRequiredEvidence(previous) || !isRequiredEvidence(current)) return false;
    if (isDeepStrictEqual(previous, current)) return true;
    if (
      "path" in previous &&
      "path" in current &&
      previous.ref === undefined &&
      current.ref !== undefined
    ) {
      try {
        verifySemanticEvidenceReservation(current.id, current.ref);
      } catch {
        return false;
      }
      const { ref: _ref, ...upgraded } = current;
      return isDeepStrictEqual(previous, upgraded);
    }
    return false;
  };
  for (let index = 1; index < records.length; index++) {
    const previous = records[index - 1];
    const current = records[index];
    if (
      !previous ||
      !current ||
      [
        "version",
        "sessionId",
        "requestId",
        "runId",
        "ownerSessionId",
        "workspaceId",
        "agentLabel",
        "paneId",
        "projectAssignmentId",
        "evidenceAssignmentId",
        "taskEvidenceId",
      ].some((field) => !isDeepStrictEqual(previous[field], current[field])) ||
      !Array.isArray(previous.inheritedEvidence) ||
      !Array.isArray(current.inheritedEvidence) ||
      previous.inheritedEvidence.length !== current.inheritedEvidence.length ||
      previous.inheritedEvidence.some(
        (item: unknown, itemIndex: number) =>
          !sameEvidenceAfterRefUpgrade(item, current.inheritedEvidence[itemIndex]),
      ) ||
      !Array.isArray(previous.localEvidence) ||
      !Array.isArray(current.localEvidence) ||
      !isDeepStrictEqual(previous.currentEvidenceIds ?? [], current.currentEvidenceIds ?? [])
    )
      return false;
  }
  for (const record of records) {
    if (!Array.isArray(record?.localEvidence)) return false;
    for (const item of record.localEvidence as RequiredEvidence[]) {
      const previous = itemsById.get(item.id);
      if (previous && !sameEvidenceAfterRefUpgrade(previous, item)) return false;
      itemsById.set(item.id, item);
    }
  }
  return true;
}

function currentManagedEvidence(ctx: ExtensionContext):
  | {
      projectAssignmentId?: string;
      taskEvidenceId?: string;
      workspaceId: string;
      evidenceAssignmentId: string;
      inheritedEvidence: RequiredEvidence[];
      localEvidence: RequiredEvidence[];
      currentEvidenceIds?: string[];
    }
  | undefined {
  const state = readAgentState(process.env.PI_HERDSMAN_MAILBOX ?? "");
  if (!state?.activeRequestId) return undefined;
  const sessionId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager
    .getBranch()
    .filter(
      (entry: any) =>
        entry?.type === "custom" &&
        entry.customType === "pi-herdsman-agent-required-evidence" &&
        entry.data?.requestId === state.activeRequestId,
    ) as any[];
  if (!entries.length) return undefined;
  const data = entries.at(-1)?.data;
  if (
    data?.sessionId !== sessionId ||
    data?.runId !== state.runId ||
    data?.ownerSessionId !== state.ownerSessionId ||
    data?.workspaceId !== state.workspaceId ||
    data?.agentLabel !== state.agentLabel ||
    data?.paneId !== state.paneId ||
    data?.projectAssignmentId !== state.projectAssignmentId ||
    (data.evidenceAssignmentId !== undefined && !validId(data.evidenceAssignmentId)) ||
    (data.projectAssignmentId !== undefined && data.evidenceAssignmentId === undefined) ||
    !consistentRequiredEvidenceUpdates(entries) ||
    !Array.isArray(data.inheritedEvidence) ||
    !Array.isArray(data.localEvidence) ||
    !data.inheritedEvidence.every(isRequiredEvidence) ||
    !data.localEvidence.every(isRequiredEvidence) ||
    new Set(
      [...data.inheritedEvidence, ...data.localEvidence].map((item: RequiredEvidence) => item.id),
    ).size !==
      data.inheritedEvidence.length + data.localEvidence.length ||
    (data.taskEvidenceId !== undefined &&
      (!validId(data.taskEvidenceId) ||
        data.localEvidence.filter(
          (item: RequiredEvidence) =>
            item.id === data.taskEvidenceId &&
            "path" in item &&
            item.sourceAssignmentId === data.evidenceAssignmentId,
        ).length !== 1)) ||
    (data.currentEvidenceIds !== undefined &&
      (!Array.isArray(data.currentEvidenceIds) ||
        new Set(data.currentEvidenceIds).size !== data.currentEvidenceIds.length ||
        !data.currentEvidenceIds.every(
          (id: unknown) =>
            typeof id === "string" &&
            data.inheritedEvidence.some((item: RequiredEvidence) => item.id === id),
        )))
  )
    throw new Error("Managed-agent required-evidence session metadata is foreign or malformed");
  if (!data.evidenceAssignmentId) {
    if (data.inheritedEvidence.length || data.localEvidence.length)
      throw new Error("Managed-agent required-evidence scope is missing");
    return undefined;
  }
  return {
    projectAssignmentId: data.projectAssignmentId,
    taskEvidenceId: data.taskEvidenceId,
    workspaceId: data.workspaceId,
    evidenceAssignmentId: data.evidenceAssignmentId,
    inheritedEvidence: data.inheritedEvidence,
    localEvidence: data.localEvidence,
    ...(data.currentEvidenceIds ? { currentEvidenceIds: [...data.currentEvidenceIds] } : {}),
  };
}
type AssignmentSessionSelector = { kind: "id"; value: string } | { kind: "path"; value: string };
type OwnedAssignmentSession = {
  id: string;
  path: string;
  definition: string;
  label: string;
};
type ClosedAssignmentProof = {
  owner_session_id: string;
  session_id: string;
  session_path: string;
  run_id: string;
  request_id: string;
  agent: string;
  definition: string;
  pane_id: string;
  workspace_id: string;
};
export const STOP_CLOSURE_ENTRY = "pi-herdsman-agent-closed-assignment";
const ACCEPTED_ASSIGNMENT_ENTRY = "pi-herdsman-agent-accepted-assignment";

export function acceptedCloseProof(
  entries: readonly unknown[],
  ownerSessionId: string,
  closed: { state: ManagedAgentState; definition: string },
): ClosedAssignmentProof | undefined {
  const { state } = closed;
  const child: OwnedAssignmentSession = {
    id: state.piSessionId ?? "",
    path: state.piSessionFile ?? "",
    definition: closed.definition,
    label: state.agentLabel,
  };
  if (
    !child.id ||
    !child.path ||
    state.ownerSessionId !== ownerSessionId ||
    !validId(state.runId) ||
    !validId(state.activeRequestId ?? state.resultError?.requestId ?? "")
  )
    return undefined;
  const requestId = state.activeRequestId ?? state.resultError?.requestId;
  const accepted = acceptedAssignmentReceipts(entries, ownerSessionId, child).filter(
    ({ requestId: acceptedId }) => acceptedId === requestId,
  );
  if (!validId(requestId ?? "") || accepted.length !== 1) return undefined;
  return {
    owner_session_id: ownerSessionId,
    session_id: child.id,
    session_path: child.path,
    run_id: state.runId,
    request_id: requestId!,
    agent: state.agentLabel,
    definition: closed.definition,
    pane_id: state.paneId,
    workspace_id: state.workspaceId,
  };
}

function validClosedProof(
  proof: any,
  ownerSessionId: string,
  child: OwnedAssignmentSession,
): proof is ClosedAssignmentProof {
  if (
    !proof ||
    typeof proof !== "object" ||
    proof.owner_session_id !== ownerSessionId ||
    proof.session_id !== child.id ||
    proof.definition !== child.definition ||
    proof.agent !== child.label ||
    typeof proof.session_path !== "string" ||
    !validId(proof.run_id) ||
    !validId(proof.request_id) ||
    typeof proof.pane_id !== "string" ||
    !proof.pane_id.trim() ||
    typeof proof.workspace_id !== "string" ||
    !proof.workspace_id.trim()
  )
    return false;
  try {
    return canonicalSessionPath(proof.session_path) === child.path;
  } catch {
    return false;
  }
}

function closedAssignmentReceipt(
  entries: readonly unknown[],
  ownerSessionId: string,
  child: OwnedAssignmentSession,
): Record<string, unknown> | undefined {
  const accepted = acceptedAssignmentReceipts(entries, ownerSessionId, child);
  const closed = entries.flatMap((entry, index) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("type" in entry) ||
      entry.type !== "message" ||
      !("message" in entry)
    )
      return [];
    const message = entry.message as any;
    const details = message?.details;
    const proof = details?.closed_assignment;
    if (
      message?.role !== "toolResult" ||
      !(
        (message.toolName === "close_agent" && details?.action === "close") ||
        (message.toolName === "stop_agent" && details?.action === "stop")
      ) ||
      message.isError === true ||
      details?.ok !== true ||
      details.cleanup_error !== undefined ||
      details.cleanup_errors !== undefined ||
      !validClosedProof(proof, ownerSessionId, child)
    )
      return [];
    return [{ index, proof: proof as Record<string, unknown> }];
  });
  const stopped = entries.flatMap((entry, index) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("type" in entry) ||
      entry.type !== "custom" ||
      !("customType" in entry) ||
      entry.customType !== STOP_CLOSURE_ENTRY
    )
      return [];
    const data = (entry as any).data;
    const proof = data?.proof;
    if (data?.version !== 1 || !validClosedProof(proof, ownerSessionId, child)) return [];
    return [{ index, proof: proof as Record<string, unknown> }];
  });
  closed.push(...stopped);
  const latestAccepted = accepted.at(-1);
  const matches = latestAccepted
    ? closed.filter(
        ({ index, proof }) =>
          latestAccepted.index < index && latestAccepted.requestId === proof.request_id,
      )
    : [];
  if (!matches.length) return undefined;
  const proofs: Record<string, unknown>[] = [];
  for (const { proof } of matches)
    if (!proofs.some((candidate) => isDeepStrictEqual(candidate, proof))) proofs.push(proof);
  return proofs.length === 1 ? proofs[0] : undefined;
}

type AcceptedAssignmentEvidence = {
  index: number;
  action: "delegate" | "continue";
  ownerSessionId: string;
  sessionId: string;
  sessionPath: string;
  requestId: string;
  agent: string;
  definition: string;
};

function acceptedAssignmentEvidence(
  entries: readonly unknown[],
  ownerSessionId: string,
  unavailable?: () => void,
): AcceptedAssignmentEvidence[] {
  const parsed = entries.flatMap((entry, index) => {
    let details: any;
    let action: string | undefined;
    let legacyResult = false;
    if (
      entry &&
      typeof entry === "object" &&
      "type" in entry &&
      entry.type === "custom" &&
      "customType" in entry &&
      entry.customType === ACCEPTED_ASSIGNMENT_ENTRY
    ) {
      const data = (entry as any).data;
      const fields = [
        "version",
        "action",
        "owner_session_id",
        "session_id",
        "session_path",
        "request_id",
        "agent",
        "definition",
      ];
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        data.version !== 1 ||
        Object.keys(data).length !== fields.length ||
        !fields.every((field) => Object.hasOwn(data, field))
      )
        return [];
      details = data;
      action = data.action;
    } else if (
      entry &&
      typeof entry === "object" &&
      "type" in entry &&
      entry.type === "message" &&
      "message" in entry
    ) {
      const message = (entry as any).message;
      legacyResult = true;
      if (
        message?.role !== "toolResult" ||
        message.isError === true ||
        message.details?.ok !== true
      )
        return [];
      // These are recorded tool names, not callable aliases.
      const actions: Record<string, "delegate" | "continue"> = {
        delegate_agent: "delegate",
        agent_delegate: "delegate",
        resume_agent: "continue",
        continue_agent: "continue",
        agent_continue: "continue",
      };
      action = actions[message.toolName];
      details = message.details;
    } else return [];
    if (
      (action !== "delegate" && action !== "continue") ||
      !validId(details?.owner_session_id) ||
      !validId(details?.session_id) ||
      !validId(details?.request_id) ||
      typeof details?.session_path !== "string" ||
      typeof details?.agent !== "string" ||
      !details.agent.trim() ||
      typeof details?.definition !== "string" ||
      !details.definition.trim()
    ) {
      if (legacyResult && details?.owner_session_id === ownerSessionId) unavailable?.();
      return [];
    }
    const assignmentAction = action as "delegate" | "continue";
    try {
      return [
        {
          index,
          action: assignmentAction,
          ownerSessionId: details.owner_session_id,
          sessionId: details.session_id,
          sessionPath: canonicalSessionPath(details.session_path),
          requestId: details.request_id,
          agent: details.agent,
          definition: details.definition,
        },
      ];
    } catch {
      if (legacyResult && details.owner_session_id === ownerSessionId) unavailable?.();
      return [];
    }
  });
  const byRequest = new Map<string, AcceptedAssignmentEvidence[]>();
  for (const item of parsed)
    byRequest.set(item.requestId, [...(byRequest.get(item.requestId) ?? []), item]);
  return [...byRequest.values()]
    .flatMap((items) => {
      const identities = new Set(
        items.map(({ index: _index, ...identity }) => JSON.stringify(identity)),
      );
      if (identities.size !== 1) return [];
      return [items.reduce((earliest, item) => (item.index < earliest.index ? item : earliest))];
    })
    .filter((receipt) => receipt.ownerSessionId === ownerSessionId)
    .sort((a, b) => a.index - b.index);
}

function acceptedAssignmentReceipts(
  entries: readonly unknown[],
  ownerSessionId: string,
  child: OwnedAssignmentSession,
): { index: number; requestId: string }[] {
  let path: string;
  try {
    path = canonicalSessionPath(child.path);
  } catch {
    return [];
  }
  return acceptedAssignmentEvidence(entries, ownerSessionId)
    .filter(
      (receipt) =>
        receipt.sessionId === child.id &&
        receipt.sessionPath === path &&
        receipt.agent === child.label &&
        receipt.definition === child.definition,
    )
    .map(({ index, requestId }) => ({ index, requestId }));
}

function closedAssignmentChildren(
  entries: readonly unknown[],
  ownerSessionId: string,
): OwnedAssignmentSession[] {
  const candidates = ownedAssignmentChildren(entries, ownerSessionId, true);
  const closed = new Map<string, OwnedAssignmentSession>();
  for (const child of candidates) {
    if (closedAssignmentReceipt(entries, ownerSessionId, child))
      closed.set(`${child.id}\0${child.path}`, child);
  }
  return [...closed.values()];
}

export type ManagedAgentPresence =
  | { kind: "live"; agent: any }
  | { kind: "unknown"; diagnostic: string; relatedAgents: any[] }
  | { kind: "lost"; retainedPane?: true };

export type ManagedAgentSnapshot = {
  listed: any;
  interruptRecovery?: InterruptRecovery;
  state: ManagedAgentState;
  agentDefinition: string;
  lifecycleState: ReturnType<typeof normalizeHerdrLifecycleState>;
  presence: ManagedAgentPresence;
};

export type VisibleManagedAgentSnapshot = ManagedAgentSnapshot & {
  parentLabel?: string;
};

export function durableIdentityKey(state: ManagedAgentState): string {
  return `${state.workspaceId}\0${state.piSessionId}`;
}

function directChildStates(parent: ManagedAgentState) {
  return listAgentStates().filter(
    ({ state }) =>
      state.workspaceId === parent.workspaceId && state.ownerSessionId === parent.piSessionId,
  );
}

function pendingResultExists(path: string, requestId: string | undefined): boolean {
  if (!requestId) return false;
  try {
    return !!readResult(path, requestId);
  } catch {
    return true;
  }
}

export function hasPendingDirectChildWork(parent: ManagedAgentState): boolean {
  return directChildStates(parent).some(
    ({ path, state }) =>
      !!state.resultError ||
      !!state.activeRequestId ||
      pendingResultExists(path, state.completedRequestId),
  );
}

export function allDirectChildrenAskBlocked(parent: ManagedAgentState): boolean {
  return directChildStates(parent).every(({ path, state }) => {
    if (state.resultError) return false;
    if (!state.activeRequestId) return !pendingResultExists(path, state.completedRequestId);
    if (!state.pendingAskId) return false;
    try {
      return !!readPendingAsk(path, state);
    } catch {
      return false;
    }
  });
}

const resultIdentity = (
  runtime: Pick<
    Runtime,
    | "runId"
    | "ownerSessionId"
    | "workspaceId"
    | "label"
    | "paneId"
    | "cwd"
    | "piSessionId"
    | "piSessionFile"
  >,
  requestId: string,
) => ({
  runId: runtime.runId,
  requestId,
  ownerSessionId: runtime.ownerSessionId,
  workspaceId: runtime.workspaceId,
  agentLabel: runtime.label,
  paneId: runtime.paneId,
  cwd: runtime.cwd,
  piSessionId: runtime.piSessionId,
  piSessionFile: runtime.piSessionFile,
});
const matchesResult = (entry: unknown, expected: Record<string, unknown>) => {
  const details = agentResultDetails(entry);
  return !!details && Object.entries(expected).every(([key, value]) => details[key] === value);
};

export function hasUndeliveredDirectChildWork(
  parent: ManagedAgentState,
  entries: readonly unknown[],
  excludedResult?: Record<string, unknown>,
): boolean {
  const matches = (details: Record<string, unknown>, expected: Record<string, unknown>) =>
    Object.entries(expected).every(([key, value]) => details[key] === value);
  return directChildStates(parent).some(({ state }) => {
    if (state.resultError) return true;
    const identity = (requestId: string) =>
      resultIdentity({ ...state, label: state.agentLabel }, requestId);
    if (
      excludedResult &&
      [state.activeRequestId, state.completedRequestId].some(
        (id) => !!id && matches(identity(id), excludedResult),
      )
    )
      return false;
    if (state.activeRequestId) return true;
    if (!state.completedRequestId) return false;
    const expected = identity(state.completedRequestId);
    return !entries.some((entry) => matchesResult(entry, expected));
  });
}

export function assertUniqueDurableIdentities(states: readonly ManagedAgentState[]): void {
  const seen = new Set<string>();
  for (const state of states) {
    const key = durableIdentityKey(state);
    if (seen.has(key))
      fail(
        "target_ambiguous",
        "Managed agent ancestry contains duplicate durable identities",
        "close",
      );
    seen.add(key);
  }
}

export function managedAgentPresence(
  state: ManagedAgentState,
  inventory: HerdrSessionSnapshot,
): ManagedAgentPresence {
  if (isFreshTerminalScope(state.workspaceId))
    return {
      kind: "unknown",
      relatedAgents: [],
      diagnostic: "Herdr TUI cannot verify this execution",
    };
  const expectedAlias = herdrAgentAlias(state.workspaceId, state.agentLabel, state.runId);
  const expected = { id: state.piSessionId, path: state.piSessionFile };
  const aliasMatchesIfReported = (agent: any): boolean => {
    const aliases = [agent?.name].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    return aliases.every((alias) => alias === expectedAlias);
  };
  const safeMatches = (value: unknown): boolean => {
    try {
      return matchesExpectedSession(value, expected);
    } catch {
      return false;
    }
  };
  const exact = inventory.agents.filter(
    (agent: any) =>
      aliasMatchesIfReported(agent) &&
      agent?.workspace_id === state.workspaceId &&
      agent?.pane_id === state.paneId &&
      (!agent?.cwd || sameCwd(agent.cwd, state.cwd)) &&
      safeMatches(agent?.agent_session),
  );
  const expectedPane = inventory.panes.find(
    (pane: any) => pane?.workspace_id === state.workspaceId && pane?.pane_id === state.paneId,
  );
  const relatedAgents = inventory.agents.filter(
    (agent: any) =>
      agent?.name === expectedAlias ||
      safeMatches(agent?.agent_session) ||
      (agent?.workspace_id === state.workspaceId && agent?.pane_id === state.paneId),
  );
  const relatedPanes = inventory.panes.filter((pane: any) => safeMatches(pane?.agent_session));
  if (
    exact.length === 1 &&
    expectedPane &&
    relatedAgents.every((agent: any) => agent === exact[0]) &&
    relatedPanes.every(
      (pane: any) => pane?.workspace_id === state.workspaceId && pane?.pane_id === state.paneId,
    )
  )
    return { kind: "live", agent: exact[0] };
  if (
    !expectedPane &&
    exact.length === 0 &&
    relatedAgents.length === 0 &&
    relatedPanes.length === 0
  )
    return { kind: "lost" };
  return {
    kind: "unknown",
    relatedAgents,
    diagnostic: "Managed physical identity cannot be proved uniquely",
  };
}

export function visibleAgentSnapshots<T extends { state: ManagedAgentState }>(
  snapshot: { agents: readonly T[] },
  scope: ControllerScope | undefined,
  ownerSessionId: string,
): (T & { parentLabel?: string })[] {
  const agents = snapshot.agents;
  if (!scope) return [...agents];
  const direct = agents.filter(({ state }) => state.ownerSessionId === ownerSessionId);
  if (scope.kind === "managed-agent") return direct;
  const visible: (T & { parentLabel?: string })[] = [...direct];
  const byIdentity = new Map<string, T[]>();
  const childrenByOwner = new Map<string, T[]>();
  for (const agent of agents) {
    const identity = durableIdentityKey(agent.state);
    const owner = `${agent.state.workspaceId}\0${agent.state.ownerSessionId}`;
    const identityCandidates = byIdentity.get(identity) ?? [];
    identityCandidates.push(agent);
    byIdentity.set(identity, identityCandidates);
    const children = childrenByOwner.get(owner) ?? [];
    children.push(agent);
    childrenByOwner.set(owner, children);
  }
  const seen = new Set(direct);
  for (let index = 0; index < visible.length; index++) {
    const parent = visible[index]!;
    const identity = durableIdentityKey(parent.state);
    if (byIdentity.get(identity)?.length !== 1) continue;
    for (const child of childrenByOwner.get(identity) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      visible.push({ ...child, parentLabel: parent.state.agentLabel });
    }
  }
  return visible;
}

export type VerifiedRootOwner = {
  sessionId: string;
  role: "lead" | "manager" | "chief";
};

export type AgentBreadcrumbSnapshot = {
  agents: Pick<ManagedAgentSnapshot, "state" | "agentDefinition">[];
  mailboxes: { state: ManagedAgentState }[];
  rootOwners: VerifiedRootOwner[];
};

export function statusBreadcrumb(
  snapshot: AgentBreadcrumbSnapshot,
  candidate: ManagedAgentState | undefined,
  identity: { definition?: string; label?: string },
  sameIdentity: (left: ManagedAgentState, right: ManagedAgentState) => boolean,
): BreadcrumbSegment[] {
  if (!candidate) return [{ text: "?" }];
  const matches = snapshot.agents.filter(({ state }) => sameIdentity(state, candidate));
  const current = matches.length === 1 ? matches[0] : undefined;
  if (!current)
    return [
      { text: "?" },
      {
        text:
          identity.definition && identity.label
            ? displayIdentity(identity.definition, identity.label)
            : (identity.definition ?? "?"),
        ...(identity.definition ? { role: identity.definition } : {}),
      },
    ];
  const definitions = [
    {
      text: displayIdentity(current.agentDefinition, current.state.agentLabel),
      sessionId: current.state.piSessionId,
      role: current.agentDefinition,
    },
  ];
  const visited = new Set([current.state.piSessionId]);
  let ownerSessionId = current.state.ownerSessionId;
  while (true) {
    const parents = snapshot.agents.filter(({ state }) => state.piSessionId === ownerSessionId);
    if (parents.length > 1) return [{ text: "?" }, ...definitions.reverse()];
    const parent = parents[0];
    if (parent) {
      if (visited.has(parent.state.piSessionId)) return [{ text: "?" }, ...definitions.reverse()];
      visited.add(parent.state.piSessionId);
      definitions.push({
        text: displayIdentity(parent.agentDefinition, parent.state.agentLabel),
        sessionId: parent.state.piSessionId,
        role: parent.agentDefinition,
      });
      ownerSessionId = parent.state.ownerSessionId;
      continue;
    }
    if (snapshot.mailboxes.some(({ state }) => state.piSessionId === ownerSessionId))
      return [{ text: "?" }, ...definitions.reverse()];
    const roots = snapshot.rootOwners.filter((root) => root.sessionId === ownerSessionId);
    return roots.length === 1
      ? [
          {
            text: roots[0]!.role,
            sessionId: ownerSessionId,
            role: roots[0]!.role,
          },
          ...definitions.reverse(),
        ]
      : [{ text: "?" }, ...definitions.reverse()];
  }
}

export function validateManagedAgentControllerIdentity(
  ctx: ExtensionContext,
  state: ManagedAgentState,
): ManagedAgentState {
  const env = process.env;
  let definition: string | undefined;
  let label: string | undefined;
  let identityError: unknown;
  try {
    const identity = sessionAgentIdentity(
      ctx.sessionManager.getEntries(),
      ctx.sessionManager.getSessionId(),
    );
    if (!identity) throw new Error("missing pi-herdsman-agent-definition entry");
    definition = identity.definition;
    label = identity.label;
  } catch (error) {
    identityError = error;
  }
  if (
    identityError !== undefined ||
    definition !== env.PI_HERDSMAN_AGENT_DEFINITION ||
    label !== env.PI_HERDSMAN_LABEL
  )
    fail(
      "target_not_found",
      `Delegation controller session identity is invalid${identityError !== undefined ? `: ${String(identityError)}` : ""}`,
      "controller",
      {
        ids: { label: state.agentLabel, paneId: state.paneId },
      },
    );
  return state;
}

export function validId(value: string | undefined): boolean {
  return (
    !!value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

export function agentResultDetails(entry: unknown): Record<string, unknown> | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  const message =
    record.message && typeof record.message === "object"
      ? (record.message as Record<string, unknown>)
      : record;
  if (message.customType !== "pi-herdsman-agent-result") return undefined;
  const details =
    message.details && typeof message.details === "object" ? message.details : record.details;
  return details && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : undefined;
}

function sameTerminalProvenance(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  const fields = [
    "requestId",
    "runId",
    "ownerSessionId",
    "workspaceId",
    "agentLabel",
    "paneId",
    "piSessionId",
    "agentDefinition",
    "status",
  ];
  if (!fields.every((field) => left[field] === right[field])) return false;
  try {
    return (
      typeof left.piSessionFile === "string" &&
      typeof right.piSessionFile === "string" &&
      canonicalSessionPath(left.piSessionFile) === canonicalSessionPath(right.piSessionFile)
    );
  } catch {
    return false;
  }
}

export const RESULT_REF_ENTRY = "pi-herdsman-result-ref";

function canonicalResultRef(details: Record<string, unknown>, operation: string): string {
  if (
    details.status !== "completed" ||
    typeof details.requestId !== "string" ||
    typeof details.resultRef !== "string"
  )
    fail("internal_failure", "Result metadata is incomplete", operation);
  let expected: string;
  try {
    expected = resultRef(details.requestId);
  } catch {
    fail("internal_failure", "Result metadata contains an invalid request identity", operation);
  }
  if (details.resultRef !== expected)
    fail(
      "internal_failure",
      "Result metadata contains an inconsistent canonical reference",
      operation,
    );
  return expected;
}

function importedResultBinding(entry: unknown): ResultBinding | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as {
    type?: unknown;
    customType?: unknown;
    data?: unknown;
  };
  const data = record.data as Record<string, unknown> | undefined;
  return record.type === "custom" &&
    record.customType === RESULT_REF_ENTRY &&
    !!data &&
    isResultBinding({ ref: data.ref, canonicalRef: data.canonicalRef })
    ? { ref: data!.ref as string, canonicalRef: data!.canonicalRef as string }
    : undefined;
}

export function verifiedBranchResultMappings(
  entries: readonly unknown[],
  ref: string,
  requesterSessionId: string,
  operation: string,
): Set<string> {
  const semantic = parseSemanticResultRef(ref);
  const refs = new Set<string>();
  if (!semantic || !validId(requesterSessionId)) return refs;
  for (const entry of entries) {
    const details = agentResultDetails(entry);
    if (
      details?.agentLabel === semantic.agent &&
      details.resultIndex === semantic.index &&
      details.ownerSessionId === requesterSessionId
    )
      refs.add(canonicalResultRef(details, operation));
    if (!entry || typeof entry !== "object") continue;
    const record = entry as {
      type?: unknown;
      customType?: unknown;
      data?: unknown;
    };
    const data = record.data as Record<string, unknown> | undefined;
    if (
      record.type === "custom" &&
      record.customType === RESULT_REF_ENTRY &&
      typeof data?.ref === "string" &&
      typeof data.canonicalRef === "string" &&
      isResultBinding({ ref: data.ref, canonicalRef: data.canonicalRef }) &&
      data.ref === ref &&
      data.requesterSessionId === requesterSessionId
    )
      refs.add(data.canonicalRef);
  }
  return refs;
}

export function canonicalRefsForSemanticResult(
  entries: readonly unknown[],
  ref: string,
  operation: string,
): Set<string> {
  const semantic = parseSemanticResultRef(ref);
  if (!semantic)
    fail(
      "invalid_request",
      `Invalid result ref: ${ref}. Copy the exact result ref shown by the agent completion.`,
      operation,
    );
  const refs = new Set<string>();
  for (const entry of entries) {
    const details = agentResultDetails(entry);
    if (details?.agentLabel === semantic.agent && details.resultIndex === semantic.index)
      refs.add(canonicalResultRef(details, operation));
    const imported = importedResultBinding(entry);
    if (imported?.ref === ref) refs.add(imported.canonicalRef);
  }
  return refs;
}

export function importResultBindings(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  bindings: readonly ResultBinding[] | undefined,
  operation: string,
): void {
  if (!bindings?.length) return;
  const pending = new Map<string, string>();
  for (const binding of bindings) {
    if (!isResultBinding(binding)) fail("internal_failure", "Invalid result binding", operation);
    const incoming = pending.get(binding.ref);
    if (incoming !== undefined && incoming !== binding.canonicalRef)
      fail(
        "target_ambiguous",
        `Result ref ${binding.ref} has conflicting imported bindings`,
        operation,
      );
    const existing = canonicalRefsForSemanticResult(
      ctx.sessionManager.getBranch(),
      binding.ref,
      operation,
    );
    if (existing.size > 1 || (existing.size === 1 && !existing.has(binding.canonicalRef)))
      fail(
        "target_ambiguous",
        `Result ref ${binding.ref} conflicts with the current branch`,
        operation,
      );
    const requesterSessionId = ctx.sessionManager.getSessionId();
    if (!validId(requesterSessionId))
      fail("internal_failure", "Requester session identity is invalid", operation);
    const authorized = verifiedBranchResultMappings(
      ctx.sessionManager.getBranch(),
      binding.ref,
      requesterSessionId,
      operation,
    );
    if (!authorized.size) pending.set(binding.ref, binding.canonicalRef);
  }
  const requesterSessionId = ctx.sessionManager.getSessionId();
  if (!validId(requesterSessionId))
    fail("internal_failure", "Requester session identity is invalid", operation);
  for (const [ref, canonicalRef] of pending)
    pi.appendEntry(RESULT_REF_ENTRY, { ref, canonicalRef, requesterSessionId });
}

export function hasDeliveredAsk(entries: readonly unknown[], ask: AskRecord): boolean {
  return entries.some((entry: any) => {
    const message = entry?.message;
    const details = entry?.details ?? message?.details;
    return (
      (entry?.customType === "pi-herdsman-agent-ask" ||
        message?.customType === "pi-herdsman-agent-ask") &&
      details?.askId === ask.askId &&
      details?.requestId === ask.requestId &&
      details?.runId === ask.runId &&
      details?.agentLabel === ask.agentLabel &&
      details?.workspaceId === ask.workspaceId &&
      details?.paneId === ask.paneId &&
      details?.piSessionId === ask.piSessionId
    );
  });
}

export function hasDeliveredOwnerMessage(
  entries: readonly unknown[],
  ownerMessage: OwnerMessageRecord,
): boolean {
  return entries.some((entry: any) => {
    const message = entry?.message;
    const details = entry?.details ?? message?.details;
    return (
      (entry?.customType === "pi-herdsman-agent-owner-message" ||
        message?.customType === "pi-herdsman-agent-owner-message") &&
      details?.messageId === ownerMessage.messageId &&
      details?.requestId === ownerMessage.requestId &&
      details?.runId === ownerMessage.runId &&
      details?.ownerSessionId === ownerMessage.ownerSessionId &&
      details?.agentLabel === ownerMessage.agentLabel &&
      details?.workspaceId === ownerMessage.workspaceId &&
      details?.paneId === ownerMessage.paneId &&
      details?.piSessionId === ownerMessage.piSessionId
    );
  });
}

export function canonicalSessionPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    throw new Error(`could not canonicalize exact Pi session path ${path}: ${String(error)}`);
  }
}
export function samePersistedSessionPath(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  try {
    return realpathSync(left) === right;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`could not canonicalize exact Pi session path ${left}: ${String(error)}`);
  }
}

const TRANSCRIPT_MAX_BYTES = 16 * 1024;
const TRANSCRIPT_TOOL_RESULT_MAX_BYTES = 4 * 1024;
const TRANSCRIPT_TOOL_RESULT_OMISSION = "\n[... middle of tool result omitted ...]\n";
type PersistedTranscriptTarget = Pick<ManagedAgentState, "piSessionId" | "piSessionFile">;

export function persistedTranscriptReady(
  target: PersistedTranscriptTarget,
  isFile: (path: string) => boolean,
): boolean {
  if (!target.piSessionId || !target.piSessionFile) return false;
  try {
    return isFile(target.piSessionFile);
  } catch {
    return false;
  }
}

function readPersistedSessionEntries(
  target: PersistedTranscriptTarget,
  readFile: (path: string) => string,
  isFile: (path: string) => boolean,
): SessionEntry[] {
  if (!target.piSessionId || !target.piSessionFile)
    throw new Error("Target has no persisted Pi session identity");
  if (!isFile(target.piSessionFile)) throw new Error("Persisted Pi session file is unavailable");
  const entries = parseSessionEntries(readFile(target.piSessionFile));
  const header = entries[0];
  if (
    !header ||
    header.type !== "session" ||
    header.version !== CURRENT_SESSION_VERSION ||
    header.id !== target.piSessionId
  )
    throw new Error("Persisted Pi session is missing a matching current session header");
  const sessionEntries = entries.slice(1);
  if (sessionEntries.some((entry) => entry.type === "session"))
    throw new Error("Persisted Pi session contains an unexpected session header");
  return sessionEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
}

function truncateTranscriptToolResult(text: string): {
  text: string;
  truncated: boolean;
} {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= TRANSCRIPT_TOOL_RESULT_MAX_BYTES) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(TRANSCRIPT_TOOL_RESULT_OMISSION, "utf8");
  const payloadBytes = TRANSCRIPT_TOOL_RESULT_MAX_BYTES - markerBytes;
  const headBudget = Math.ceil(payloadBytes / 2),
    tailBudget = Math.floor(payloadBytes / 2);
  let headEnd = headBudget;
  while (headEnd > 0 && (bytes[headEnd] & 0xc0) === 0x80) headEnd--;
  let tailStart = bytes.length - tailBudget;
  while (tailStart < bytes.length && (bytes[tailStart] & 0xc0) === 0x80) tailStart++;
  return {
    text:
      bytes.subarray(0, headEnd).toString("utf8") +
      TRANSCRIPT_TOOL_RESULT_OMISSION +
      bytes.subarray(tailStart).toString("utf8"),
    truncated: true,
  };
}

function formatPersistedTranscript(entries: readonly ProjectedSessionEntry[]): {
  text: string;
  truncated: boolean;
} {
  const blocks: string[] = [];
  let truncated = false;
  for (const { sourceEntry, messages } of entries) {
    if (sourceEntry.type === "compaction" || sourceEntry.type === "branch_summary") {
      if (sourceEntry.summary.trim())
        blocks.push(
          `${sourceEntry.type === "compaction" ? "compaction" : "branch"} summary:\n${sourceEntry.summary.trim()}`,
        );
      continue;
    }
    for (const message of messages) {
      if (message.role === "user") {
        const text = contentText(message.content, "").trim();
        if (text && !parseControlMarker(text)) blocks.push(`user:\n${text}`);
      } else if (message.role === "assistant") {
        for (const part of message.content ?? []) {
          if (part.type === "text" && part.text.trim())
            blocks.push(`assistant:\n${part.text.trim()}`);
          else if (part.type === "toolCall")
            blocks.push(`tool ${part.name}:\n${JSON.stringify(part.arguments)}`);
        }
      } else if (message.role === "toolResult") {
        const result = truncateTranscriptToolResult(contentText(message.content, "").trim());
        truncated ||= result.truncated;
        blocks.push(
          `tool result ${message.toolName}${message.isError ? " [error]" : ""}:${result.text ? `\n${result.text}` : ""}`,
        );
      }
    }
  }
  return { text: blocks.join("\n\n"), truncated };
}

export function readPersistedTranscript(
  target: PersistedTranscriptTarget,
  readFile: (path: string) => string,
  isFile: (path: string) => boolean,
): { transcript: string; truncated: boolean } {
  const entries = readPersistedSessionEntries(target, readFile, isFile);
  const formatted = formatPersistedTranscript(buildSessionProjection(entries).entries);
  const bounded = truncateTail(formatted.text, {
    maxBytes: TRANSCRIPT_MAX_BYTES,
  });
  return {
    transcript: bounded.content,
    truncated: formatted.truncated || bounded.truncated,
  };
}

export function readAgentTranscript(
  state: ManagedAgentState,
  readFile: (path: string) => string,
  isFile: (path: string) => boolean,
): { transcript: string; truncated: boolean } {
  if (!state.piSessionId || !state.piSessionFile)
    fail("target_not_found", "Agent has no persisted Pi session identity", "transcript");
  try {
    return readPersistedTranscript(state, readFile, isFile);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Persisted Pi session is missing a matching current session header"
    )
      fail("target_not_found", error.message, "transcript");
    fail(
      "target_not_found",
      `Unable to read current agent Pi session: ${String(error)}`,
      "transcript",
    );
  }
}

function ownedAssignmentResult(
  entry: unknown,
  ownerSessionId: string,
  unavailable?: () => void,
): OwnedAssignmentSession | undefined {
  const data = agentResultDetails(entry);
  if (!data || data.ownerSessionId !== ownerSessionId) return undefined;
  if (
    typeof data.piSessionId !== "string" ||
    !validId(data.piSessionId) ||
    typeof data.piSessionFile !== "string" ||
    !data.piSessionFile.trim() ||
    typeof data.runId !== "string" ||
    !data.runId.trim() ||
    typeof data.requestId !== "string" ||
    !data.requestId.trim() ||
    typeof data.agentLabel !== "string" ||
    !data.agentLabel.trim() ||
    typeof data.agentDefinition !== "string" ||
    !data.agentDefinition.trim() ||
    (data.status !== "completed" && data.status !== "failed")
  ) {
    unavailable?.();
    return undefined;
  }
  return {
    id: data.piSessionId,
    path: data.piSessionFile,
    definition: data.agentDefinition,
    label: data.agentLabel,
  };
}

export function ownedAssignmentChildren(
  entries: readonly unknown[],
  ownerSessionId: string,
  includeReceipts = false,
  unavailable?: () => void,
): OwnedAssignmentSession[] {
  const children = new Map<string, OwnedAssignmentSession>();
  if (includeReceipts) {
    for (const receipt of acceptedAssignmentEvidence(entries, ownerSessionId, unavailable)) {
      const child = {
        id: receipt.sessionId,
        path: receipt.sessionPath,
        definition: receipt.definition,
        label: receipt.agent,
      };
      children.set(`${child.id}\0${child.path}`, child);
    }
  }
  for (const entry of entries) {
    const child = ownedAssignmentResult(entry, ownerSessionId, unavailable);
    if (!child) continue;
    try {
      const path = canonicalSessionPath(child.path);
      children.set(`${child.id}\0${path}`, { ...child, path });
    } catch {
      unavailable?.();
    }
  }
  return [...children.values()];
}

function resolveDirectResultSessionPath(ctx: ExtensionContext, ref: string): string {
  const semantic = parseSemanticResultRef(ref);
  if (!semantic)
    fail(
      "invalid_request",
      `Invalid result ref: ${ref}. Copy the exact result ref shown by the agent completion.`,
      "continue",
    );
  const ownerId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getBranch();
  const mappings = canonicalRefsForSemanticResult(entries, ref, "continue");
  if (mappings.size > 1)
    fail("target_ambiguous", `Result ref ${ref} has conflicting bindings`, "continue");

  const matching = entries.flatMap((entry, index) => {
    const details = agentResultDetails(entry);
    if (
      details?.agentLabel !== semantic.agent ||
      details.resultIndex !== semantic.index ||
      details.ownerSessionId !== ownerId
    )
      return [];
    if (
      details.status !== "completed" ||
      !validId(details.requestId as string) ||
      !validId(details.runId as string) ||
      !validId(details.piSessionId as string) ||
      typeof details.piSessionFile !== "string" ||
      typeof details.agentDefinition !== "string" ||
      !details.agentDefinition.trim() ||
      typeof details.agentLabel !== "string" ||
      details.resultRef !== resultRef(details.requestId as string)
    )
      fail("invalid_request", `Result ref ${ref} has incomplete provenance`, "continue");
    let path: string;
    try {
      path = canonicalSessionPath(details.piSessionFile);
    } catch {
      fail("invalid_request", `Result ref ${ref} has an invalid session path`, "continue");
    }
    if (mappings.size === 1 && !mappings.has(details.resultRef))
      fail("target_ambiguous", `Result ref ${ref} has conflicting bindings`, "continue");
    return [{ details, path, index }];
  });
  if (!matching.length)
    fail("target_not_found", `No directly owned completed result matches ${ref}`, "continue");

  const selected = matching[0]!;
  if (
    matching.some(
      ({ details, path }) =>
        path !== selected.path ||
        !sameTerminalProvenance(details, selected.details) ||
        details.resultIndex !== selected.details.resultIndex ||
        details.resultRef !== selected.details.resultRef,
    )
  )
    fail("target_ambiguous", `Result ref ${ref} has conflicting completion records`, "continue");

  const child: OwnedAssignmentSession = {
    id: selected.details.piSessionId as string,
    path: selected.path,
    label: semantic.agent,
    definition: selected.details.agentDefinition as string,
  };
  const accepted = acceptedAssignmentReceipts(entries, ownerId, child);
  if (
    accepted.some(
      (receipt) =>
        receipt.index > selected.index && receipt.requestId !== selected.details.requestId,
    ) ||
    entries.some((entry, index) => {
      if (index <= selected.index) return false;
      const details = agentResultDetails(entry);
      if (
        details?.ownerSessionId !== ownerId ||
        details.piSessionId !== child.id ||
        details.requestId === selected.details.requestId ||
        (details.status !== "completed" && details.status !== "failed")
      )
        return false;
      try {
        return canonicalSessionPath(details.piSessionFile as string) === child.path;
      } catch {
        return false;
      }
    })
  )
    fail(
      "invalid_request",
      `Result ref ${ref} is stale; use the latest eligible session selector`,
      "continue",
    );

  return selected.path;
}

export function openOwnedAssignmentSession(
  child: OwnedAssignmentSession,
): SessionManager | undefined {
  const manager = SessionManager.open(child.path);
  if (manager.getSessionId() !== child.id) return undefined;
  let identity: AgentSessionIdentity | undefined;
  try {
    identity = sessionAgentIdentity(manager.getEntries(), manager.getSessionId());
  } catch {
    return undefined;
  }
  return identity?.definition === child.definition && identity.label === child.label
    ? manager
    : undefined;
}

export function resolveAssignmentSession(
  ctx: ExtensionContext,
  raw: string,
  options: {
    contextRetirementForSession?: (
      ctx: ExtensionContext,
      manager: SessionManager,
    ) => boolean | undefined;
    isContextRetired?: (manager: SessionManager) => boolean;
    /** Verify retained evidence without legacy identity allocation or session writes. */
    readOnlyEvidence?: boolean;
  } = {},
): ResolvedAssignmentSession {
  let value = raw.trim();
  if (value.startsWith("result:")) value = resolveDirectResultSessionPath(ctx, value);
  if (!value)
    fail(
      "invalid_request",
      "assignment requires an exact session path or full UUID session ID",
      "continue",
    );
  const pathLike =
    value.includes("/") ||
    value.includes("\\") ||
    value.endsWith(".jsonl") ||
    value.startsWith("~");
  let selector: AssignmentSessionSelector;
  if (!pathLike) {
    if (!validId(value))
      fail(
        "invalid_request",
        "assignment session must be an exact .jsonl path or full UUID session ID; prefixes are not allowed",
        "continue",
      );
    selector = { kind: "id", value };
  } else {
    const path =
      value === "~"
        ? homedir()
        : value.startsWith("~/") || value.startsWith("~\\")
          ? resolve(homedir(), value.slice(2))
          : resolve(ctx.cwd, value);
    try {
      selector = { kind: "path", value: canonicalSessionPath(path) };
    } catch (error) {
      fail("invalid_request", error instanceof Error ? error.message : String(error), "continue");
    }
  }
  const callerId = ctx.sessionManager.getSessionId();
  const visited = new Set<string>([callerId]);
  const walk = (
    ownerId: string,
    entries: readonly unknown[],
  ): ResolvedAssignmentSession | undefined => {
    const children = [
      ...ownedAssignmentChildren(entries, ownerId),
      ...closedAssignmentChildren(entries, ownerId),
    ];
    for (const child of children) {
      if (selector.kind === "id" ? child.id !== selector.value : child.path !== selector.value)
        continue;
      const manager = openOwnedAssignmentSession(child);
      if (!manager) continue;
      const header = manager.getHeader();
      if (typeof header?.cwd !== "string" || !header.cwd.trim())
        fail(
          "invalid_request",
          `Saved assignment session has no non-empty cwd in its session header: ${child.path}`,
          "continue",
        );
      const retired = options.isContextRetired?.(manager) ?? false;
      if (retired) {
        const enabled = options.contextRetirementForSession?.(ctx, manager);
        if (enabled !== false)
          fail(
            "invalid_request",
            enabled === true
              ? `Managed agent session ${child.id} is retired after context pressure. Delegate a fresh agent and pass the previous result/handoff and relevant files.`
              : `Cannot verify the retirement policy for saved agent session ${child.id}. Continue from the original trusted project context or create a fresh Agent.`,
            "continue",
          );
      }
      const allEntries = manager.getEntries();
      const evidenceBranch =
        typeof manager.getBranch === "function" ? manager.getBranch() : undefined;
      const allEvidenceEntries = allEntries.filter(
        (entry: any) =>
          entry?.type === "custom" && entry.customType === "pi-herdsman-agent-required-evidence",
      ) as any[];
      for (const entry of allEvidenceEntries) {
        const record = entry?.data;
        if (
          !record ||
          record.version !== 1 ||
          record.sessionId !== child.id ||
          !validId(record.requestId) ||
          !validId(record.runId) ||
          !validId(record.ownerSessionId) ||
          typeof record.workspaceId !== "string" ||
          !record.workspaceId.trim() ||
          typeof record.agentLabel !== "string" ||
          !validAgentLabel(record.agentLabel) ||
          typeof record.paneId !== "string" ||
          !record.paneId.trim() ||
          (record.projectAssignmentId !== undefined && !validId(record.projectAssignmentId)) ||
          (record.evidenceAssignmentId !== undefined && !validId(record.evidenceAssignmentId)) ||
          (record.projectAssignmentId !== undefined && record.evidenceAssignmentId === undefined) ||
          !Array.isArray(record.inheritedEvidence) ||
          !record.inheritedEvidence.every(isRequiredEvidence) ||
          !Array.isArray(record.localEvidence) ||
          !record.localEvidence.every(isRequiredEvidence) ||
          (record.currentEvidenceIds !== undefined &&
            (!Array.isArray(record.currentEvidenceIds) ||
              new Set(record.currentEvidenceIds).size !== record.currentEvidenceIds.length ||
              !record.currentEvidenceIds.every(
                (id: unknown) =>
                  typeof id === "string" &&
                  record.inheritedEvidence.some((item: RequiredEvidence) => item.id === id),
              ))) ||
          (record.evidenceAssignmentId === undefined &&
            (record.inheritedEvidence.length || record.localEvidence.length)) ||
          (record.taskEvidenceId !== undefined &&
            (!validId(record.taskEvidenceId) ||
              record.localEvidence.filter(
                (item: RequiredEvidence) =>
                  item.id === record.taskEvidenceId &&
                  "path" in item &&
                  item.sourceAssignmentId === record.evidenceAssignmentId,
              ).length !== 1)) ||
          new Set(
            [...record.inheritedEvidence, ...record.localEvidence].map(
              (item: RequiredEvidence) => item.id,
            ),
          ).size !==
            record.inheritedEvidence.length + record.localEvidence.length
        )
          fail(
            "invalid_request",
            "Saved assignment has malformed required-evidence metadata",
            "continue",
          );
      }
      const hasProjectEvidenceHistory = allEvidenceEntries.some(
        (entry) =>
          entry?.data?.projectAssignmentId !== undefined ||
          entry?.data?.evidenceAssignmentId !== undefined,
      );
      let evidence: ResolvedAssignmentSession["evidence"];
      const identity = sessionAgentIdentity(manager.getEntries(), child.id);
      const matchingStates = listAgentStates()
        .map(({ state }) => state)
        .filter(
          (state) =>
            state.piSessionId === child.id ||
            (state.piSessionFile !== undefined &&
              samePersistedSessionPath(state.piSessionFile, child.path)),
        );
      if (matchingStates.length > 1)
        fail(
          "target_ambiguous",
          "Saved assignment has multiple authoritative managed states",
          "continue",
        );
      const currentState = matchingStates[0];
      if (
        !options.readOnlyEvidence &&
        ((currentState && isFreshTerminalScope(currentState.workspaceId)) ||
          entries.some((entry) => {
            const result = ownedAssignmentResult(entry, ownerId);
            const workspaceId = agentResultDetails(entry)?.workspaceId;
            return (
              result?.id === child.id &&
              typeof workspaceId === "string" &&
              isFreshTerminalScope(workspaceId)
            );
          }))
      )
        fail("invalid_request", "Herdr TUI cannot continue this execution", "continue");
      let historicalTerminal: Record<string, unknown> | undefined;
      const latestAccepted = acceptedAssignmentReceipts(entries, ownerId, child).at(-1);
      const historicalClose = closedAssignmentReceipt(entries, ownerId, child);
      if (latestAccepted && !currentState && !historicalClose) {
        const hasLatestTerminal = entries.some((entry, index) => {
          if (index <= latestAccepted.index) return false;
          const result = ownedAssignmentResult(entry, ownerId);
          const details = agentResultDetails(entry);
          if (result?.id !== child.id || details?.requestId !== latestAccepted.requestId)
            return false;
          try {
            return canonicalSessionPath(result.path) === child.path;
          } catch {
            return false;
          }
        });
        if (!hasLatestTerminal)
          fail(
            "invalid_request",
            "Cannot verify the latest accepted assignment outcome",
            "continue",
          );
      }
      if (historicalClose) {
        if (
          entries
            .map(agentResultDetails)
            .some(
              (proof) =>
                proof?.requestId === historicalClose.request_id && proof?.piSessionId === child.id,
            )
        )
          fail("invalid_request", "Conflicting terminal and closure provenance", "continue");
        requireHistoricalMailboxCleared(
          agentMailboxPath(historicalClose.workspace_id as string, historicalClose.agent as string),
        );
      }
      if (hasProjectEvidenceHistory && !currentState) {
        if (!evidenceBranch)
          fail(
            "invalid_request",
            "Cannot verify the applicable accepted evidence branch",
            "continue",
          );
        const latestBranchEvidence = [...evidenceBranch!]
          .reverse()
          .find(
            (entry: any) =>
              entry?.type === "custom" &&
              entry.customType === "pi-herdsman-agent-required-evidence",
          ) as any;
        const latestRequestId = latestBranchEvidence?.data?.requestId;
        const proofs = entries
          .map(agentResultDetails)
          .filter(
            (details): details is Record<string, unknown> =>
              !!details && details.requestId === latestRequestId,
          );
        if (historicalClose) {
          const evidenceRecord = latestBranchEvidence?.data;
          if (
            !evidenceRecord ||
            historicalClose.request_id !== latestRequestId ||
            historicalClose.run_id !== evidenceRecord.runId ||
            historicalClose.owner_session_id !== evidenceRecord.ownerSessionId ||
            historicalClose.session_id !== child.id ||
            canonicalSessionPath(historicalClose.session_path as string) !== child.path ||
            historicalClose.definition !== child.definition ||
            historicalClose.agent !== child.label ||
            historicalClose.workspace_id !== evidenceRecord.workspaceId ||
            historicalClose.pane_id !== evidenceRecord.paneId
          )
            fail(
              "invalid_request",
              "Cannot verify the closed assignment for saved evidence",
              "continue",
            );
        } else if (
          !proofs.length ||
          proofs.some((proof) => !sameTerminalProvenance(proof, proofs[0]!))
        )
          fail(
            "invalid_request",
            "Cannot verify the current accepted assignment for saved evidence",
            "continue",
          );
        historicalTerminal = historicalClose ? undefined : proofs[0];
        if (
          !historicalClose &&
          (!historicalTerminal ||
            !validId(historicalTerminal.requestId as string) ||
            !validId(historicalTerminal.runId as string) ||
            historicalTerminal.ownerSessionId !== ownerId ||
            historicalTerminal.piSessionId !== child.id ||
            typeof historicalTerminal.piSessionFile !== "string" ||
            canonicalSessionPath(historicalTerminal.piSessionFile) !== child.path ||
            historicalTerminal.agentDefinition !== child.definition ||
            historicalTerminal.agentLabel !== child.label ||
            typeof historicalTerminal.workspaceId !== "string" ||
            !historicalTerminal.workspaceId.trim() ||
            typeof historicalTerminal.paneId !== "string" ||
            !historicalTerminal.paneId.trim() ||
            (historicalTerminal.status !== "completed" && historicalTerminal.status !== "failed"))
        )
          fail(
            "invalid_request",
            "Cannot verify the terminal result for saved evidence",
            "continue",
          );
        if (!historicalClose) {
          requireHistoricalMailboxCleared(
            agentMailboxPath(
              historicalTerminal!.workspaceId as string,
              historicalTerminal!.agentLabel as string,
            ),
          );
        }
      }
      const exactIdState =
        selector.kind === "id" &&
        currentState?.piSessionId === child.id &&
        !!currentState.activeRequestId;
      if (
        currentState &&
        (!identity ||
          (!exactIdState &&
            (currentState.agentLabel !== child.label ||
              currentState.agentDefinition !== child.definition)) ||
          currentState.piSessionId !== child.id ||
          currentState.workspaceId.trim() === "")
      )
        fail(
          "invalid_request",
          "Saved assignment state does not match the exact owned session",
          "continue",
        );
      const applicableEvidence =
        currentState || !hasProjectEvidenceHistory
          ? allEvidenceEntries
          : evidenceBranch!.filter(
              (entry: any) =>
                entry?.type === "custom" &&
                entry.customType === "pi-herdsman-agent-required-evidence",
            );
      const currentRequestId = currentState
        ? (currentState.activeRequestId ?? currentState.completedRequestId)
        : ((historicalTerminal?.requestId ?? historicalClose?.request_id) as string | undefined);
      if (hasProjectEvidenceHistory && !currentRequestId)
        fail(
          "invalid_request",
          "Saved assignment has no verifiable accepted task identity",
          "continue",
        );
      if (
        currentState?.completedRequestId &&
        (currentState.lastAck?.requestId !== currentState.completedRequestId ||
          currentState.lastAck.accepted !== true)
      )
        fail(
          "invalid_request",
          "Saved assignment completion identity is not acknowledged",
          "continue",
        );
      const evidenceEntries = currentRequestId
        ? requiredEvidenceEntriesForRequest(applicableEvidence, currentRequestId)
        : [];
      if (evidenceEntries.length > 1 && !consistentRequiredEvidenceUpdates(evidenceEntries))
        fail(
          "invalid_request",
          "Saved assignment has conflicting accepted evidence metadata",
          "continue",
        );
      if (hasProjectEvidenceHistory && !evidenceEntries.length)
        fail(
          "invalid_request",
          "Current accepted assignment is missing its evidence context",
          "continue",
        );
      if (
        (currentState?.projectAssignmentId || hasProjectEvidenceHistory) &&
        !evidenceEntries.length
      )
        fail(
          "invalid_request",
          "Current scoped assignment is missing its accepted evidence context",
          "continue",
        );
      if (evidenceEntries.length) {
        const record = evidenceEntries.at(-1)?.data;
        if (
          !record ||
          record.version !== 1 ||
          record.sessionId !== child.id ||
          !validId(record.requestId) ||
          !validId(record.runId) ||
          !validId(record.ownerSessionId) ||
          typeof record.workspaceId !== "string" ||
          !record.workspaceId.trim() ||
          typeof record.agentLabel !== "string" ||
          !validAgentLabel(record.agentLabel) ||
          typeof record.paneId !== "string" ||
          !record.paneId.trim() ||
          (record.projectAssignmentId !== undefined && !validId(record.projectAssignmentId)) ||
          (record.evidenceAssignmentId !== undefined && !validId(record.evidenceAssignmentId)) ||
          (record.projectAssignmentId !== undefined && record.evidenceAssignmentId === undefined) ||
          !Array.isArray(record.inheritedEvidence) ||
          !record.inheritedEvidence.every(isRequiredEvidence) ||
          !Array.isArray(record.localEvidence) ||
          !record.localEvidence.every(isRequiredEvidence) ||
          (record.currentEvidenceIds !== undefined &&
            (!Array.isArray(record.currentEvidenceIds) ||
              new Set(record.currentEvidenceIds).size !== record.currentEvidenceIds.length ||
              !record.currentEvidenceIds.every(
                (id: unknown) =>
                  typeof id === "string" &&
                  record.inheritedEvidence.some((item: RequiredEvidence) => item.id === id),
              ))) ||
          (record.evidenceAssignmentId === undefined &&
            (record.inheritedEvidence.length || record.localEvidence.length)) ||
          (record.taskEvidenceId !== undefined &&
            (!validId(record.taskEvidenceId) ||
              record.localEvidence.filter(
                (item: RequiredEvidence) =>
                  item.id === record.taskEvidenceId &&
                  "path" in item &&
                  item.sourceAssignmentId === record.evidenceAssignmentId,
              ).length !== 1)) ||
          new Set(
            [...record.inheritedEvidence, ...record.localEvidence].map(
              (item: RequiredEvidence) => item.id,
            ),
          ).size !==
            record.inheritedEvidence.length + record.localEvidence.length
        )
          fail(
            "invalid_request",
            "Saved assignment has malformed required-evidence metadata",
            "continue",
          );
        if (
          !identity ||
          identity.definition !== child.definition ||
          identity.label !== record.agentLabel ||
          record.requestId !== currentRequestId ||
          record.agentLabel !==
            (currentState?.agentLabel ??
              historicalTerminal?.agentLabel ??
              historicalClose?.agent) ||
          (record.projectAssignmentId !== currentState?.projectAssignmentId &&
            currentState !== undefined) ||
          record.runId !==
            (currentState?.runId ?? historicalTerminal?.runId ?? historicalClose?.run_id) ||
          record.ownerSessionId !==
            (currentState?.ownerSessionId ??
              historicalTerminal?.ownerSessionId ??
              historicalClose?.owner_session_id) ||
          record.workspaceId !==
            (currentState?.workspaceId ??
              historicalTerminal?.workspaceId ??
              historicalClose?.workspace_id) ||
          record.paneId !==
            (currentState?.paneId ?? historicalTerminal?.paneId ?? historicalClose?.pane_id)
        )
          fail(
            "invalid_request",
            "Saved assignment evidence does not match the exact owned session",
            "continue",
          );
        let upgradedInheritedEvidence: RequiredEvidence[];
        let upgradedLocalEvidence: RequiredEvidence[];
        try {
          for (const item of [...record.inheritedEvidence, ...record.localEvidence])
            if ("path" in item && item.ref !== undefined)
              verifySemanticEvidenceReservation(item.id, item.ref);
          const verifyEvidence = (item: RequiredEvidence): RequiredEvidence => {
            if ("result" in item) return item;
            if (options.readOnlyEvidence && !item.ref)
              throw new Error("legacy evidence has no verified semantic reference");
            if (options.readOnlyEvidence) {
              verifySemanticEvidenceReservation(item.id, item.ref!);
              return item;
            }
            return upgradeAndVerifyRequiredEvidence(item);
          };
          upgradedInheritedEvidence = record.inheritedEvidence.map(verifyEvidence);
          upgradedLocalEvidence = record.localEvidence.map(verifyEvidence);
        } catch {
          fail(
            "invalid_request",
            "Saved assignment evidence is unavailable or invalid",
            "continue",
          );
        }
        const upgradedRecord = {
          ...record,
          inheritedEvidence: upgradedInheritedEvidence,
          localEvidence: upgradedLocalEvidence,
          ...(record.taskEvidenceId ? { taskEvidenceId: record.taskEvidenceId } : {}),
          ...(record.currentEvidenceIds
            ? { currentEvidenceIds: [...record.currentEvidenceIds] }
            : {}),
        };
        if (!options.readOnlyEvidence && !isDeepStrictEqual(upgradedRecord, record))
          manager.appendCustomEntry("pi-herdsman-agent-required-evidence", upgradedRecord);
        for (const item of [...upgradedInheritedEvidence, ...upgradedLocalEvidence])
          if ("path" in item) {
            try {
              readRequiredEvidenceSnapshot(item.sourceAssignmentId, item);
            } catch {
              fail(
                "invalid_request",
                "Saved assignment evidence is unavailable or invalid",
                "continue",
              );
            }
          }
        evidence = {
          requestId: record.requestId,
          ...(record.projectAssignmentId
            ? { projectAssignmentId: record.projectAssignmentId }
            : {}),
          ...(record.evidenceAssignmentId
            ? { evidenceAssignmentId: record.evidenceAssignmentId }
            : {}),
          inheritedEvidence: upgradedInheritedEvidence,
          localEvidence: upgradedLocalEvidence,
          ...(record.taskEvidenceId ? { taskEvidenceId: record.taskEvidenceId } : {}),
          ...(record.currentEvidenceIds
            ? { currentEvidenceIds: [...record.currentEvidenceIds] }
            : {}),
          ...(historicalTerminal ? { terminal: historicalTerminal } : {}),
        };
      }
      return {
        path: child.path,
        id: child.id,
        definition: child.definition,
        label: child.label,
        cwd: manager.getCwd(),
        ...(evidence ? { evidence } : {}),
      };
    }
    for (const child of children) {
      if (visited.has(child.id)) continue;
      let manager: SessionManager | undefined;
      try {
        manager = openOwnedAssignmentSession(child);
      } catch {
        continue;
      }
      if (!manager) continue;
      visited.add(child.id);
      const found = walk(child.id, manager.getBranch());
      if (found) return found;
    }
    return undefined;
  };
  const resolved = walk(callerId, ctx.sessionManager.getBranch());
  if (!resolved)
    fail(
      "invalid_request",
      "Assignment source is outside the caller's proven session ownership tree",
      "continue",
    );
  return resolved;
}

export type ControllerScope =
  | { kind: "root" }
  | {
      kind: "managed-agent";
      allowedAgentDefinitions: ReadonlySet<string>;
      /** This Agent's own depth: 1 for an Agent started by a root controller. */
      depth: number;
    };

/** Depth of an Agent this controller would start. */
export function childAgentDepth(scope: ControllerScope): number {
  return scope.kind === "managed-agent" ? scope.depth + 1 : 1;
}

/**
 * Depth of a managed Agent according to the durable ownership records: 1 when
 * its owner is its verified root controller, otherwise one more than its
 * owner's depth. `PI_HERDSMAN_DEPTH` is only a startup hint and must agree
 * with this before an Agent may delegate further.
 *
 * The chain must end at the Agent's `rootSessionId`: an owner with no stored
 * state that is not that root is a missing intermediate Agent, not the root,
 * so it is rejected rather than counted as the root. Duplicate records for one
 * owner are ambiguous and rejected too. Both fail closed; the caller refuses
 * the launch with the cause.
 */
export function durableAgentDepth(
  states: readonly ManagedAgentState[],
  agent: ManagedAgentState,
): number {
  const seen = new Set([agent.piSessionId]);
  let depth = 1;
  let current = agent;
  for (;;) {
    const owners = states.filter(
      (candidate) =>
        candidate.workspaceId === agent.workspaceId &&
        candidate.piSessionId === current.ownerSessionId,
    );
    if (owners.length > 1)
      throw new Error(
        `owner session ${current.ownerSessionId} has ${owners.length} ownership records, so the chain is ambiguous`,
      );
    const owner = owners[0];
    if (!owner) {
      if (!agent.rootSessionId?.trim())
        throw new Error(
          "its record has no verified root session, so the ownership chain cannot be checked",
        );
      if (current.ownerSessionId !== agent.rootSessionId)
        throw new Error(
          `the ownership chain does not reach its verified root: owner session ${current.ownerSessionId} has no ownership record and is not root session ${agent.rootSessionId}`,
        );
      return depth;
    }
    if (seen.has(owner.piSessionId))
      throw new Error("Managed Agent ownership records form a cycle");
    seen.add(owner.piSessionId);
    depth++;
    current = owner;
  }
}

export type RootDelegationPolicy = "all" | ReadonlySet<string>;
export type RootDelegationGeneration = {
  sessionId: string;
  roleGeneration: number;
  role: string | undefined;
  sessionKind?: "ordinary" | "managed";
  authority: object | undefined;
  profile: object | undefined;
};

function sameRootDelegationGeneration(
  a: RootDelegationGeneration,
  b: RootDelegationGeneration | undefined,
): boolean {
  return (
    !!b &&
    a.sessionId === b.sessionId &&
    a.roleGeneration === b.roleGeneration &&
    a.role === b.role &&
    a.sessionKind === b.sessionKind &&
    a.authority === b.authority &&
    a.profile === b.profile
  );
}

function permitsRootDelegation(policy: RootDelegationPolicy, definition: string): boolean {
  return policy === "all" || policy.has(definition);
}

export function executionInheritance(ctx: ExtensionContext, thinking: string | undefined) {
  return {
    model: ctx.model ? modelToken(ctx.model) : null,
    thinking: thinking ?? null,
  };
}

export function definitionRosterPrompt(
  definitions: Record<string, unknown>[],
  canList: boolean,
  inheritance: ReturnType<typeof executionInheritance>,
) {
  return (
    JSON.stringify(definitions) +
    "\n\nThis is the session-start definition snapshot." +
    (canList
      ? " Use list_agents for live Agent state or to refresh Agent definitions after configuration changes."
      : "") +
    `\n${AGENT_LAUNCH_PREFERENCES} Each omitted field inherits from this controller (null = unavailable): ` +
    JSON.stringify(inheritance)
  );
}

export function visibleAgentCapabilities(
  definitions: AgentDefinition[],
  scope: ControllerScope,
  rootPolicy: RootDelegationPolicy = "all",
  maxAgentDepth: number = readConfig().maxAgentDepth,
) {
  // The roster is advisory: it trusts the PI_HERDSMAN_DEPTH hint in `scope`,
  // while the launch re-verifies depth against the durable ownership chain and
  // is authoritative. A forged hint can only advertise definitions the launch
  // then refuses. An Agent already at the limit (for example after the limit
  // was lowered) cannot start any Agent, so it is advertised none.
  if (scope.kind === "managed-agent" && scope.depth >= maxAgentDepth) return [];
  const childScope = agentScopeAtDepth(childAgentDepth(scope), maxAgentDepth);
  const availableNames = new Set(
    definitions.filter(agentDefinitionEnabled).map(({ name }) => name),
  );
  let previousSize: number;
  do {
    previousSize = availableNames.size;
    for (const definition of definitions)
      if (
        availableNames.has(definition.name) &&
        definition.frontmatter.agents?.some((name) => !availableNames.has(name))
      )
        availableNames.delete(definition.name);
  } while (availableNames.size !== previousSize);

  const available = definitions.filter(
    (definition) =>
      availableNames.has(definition.name) &&
      (scope.kind === "root" || scope.allowedAgentDefinitions.has(definition.name)) &&
      (scope.kind !== "root" || permitsRootDelegation(rootPolicy, definition.name)),
  );
  return available.map((definition) => {
    const metadata: Record<string, unknown> = agentDefinitionMetadata(definition, childScope);
    return {
      name: definition.name,
      ...(typeof metadata.description === "string" ? { description: metadata.description } : {}),
      ...(metadata.model === undefined ? {} : { model: metadata.model }),
      ...(metadata.thinking === undefined ? {} : { thinking: metadata.thinking }),
      tools: formatTools(metadata),
      skills: formatSkills(metadata),
      ...(childScope === "delegating" &&
      agentDefinitionDelegationEnabled(definition) &&
      definition.frontmatter.agents?.length
        ? { agents: [...definition.frontmatter.agents] }
        : {}),
    };
  });
}

export type Params =
  | { action: "list" }
  | {
      action: "delegate";
      definition: string;
      label?: string;
      task: string;
      cwd?: string;
      model?: string;
      thinking?: ThinkingLevel;
      files?: string[];
      retain?: boolean;
      retentionPersisted?: boolean;
    }
  | { action: "continue"; session: string; task: string; files?: string[] }
  | { action: "steer"; agent: string; message: string; files?: string[] }
  | { action: "interrupt"; agent: string; message: string; files?: string[] }
  | { action: "reply"; agent: string; message: string; files?: string[] }
  | { action: "stop"; agent: string }
  | { action: "inspect"; agent: string }
  | { action: "transcript"; agent: string };

function validateAgentModelOverridePolicy(
  ctx: ExtensionContext,
  requested: Pick<Extract<Params, { action: "delegate" }>, "model" | "thinking">,
) {
  const config = readConfig();
  if (!config.allowAgentModelOverrides)
    fail("invalid_request", "Agent model and thinking overrides are disabled", "delegate", {
      nextAction: "Omit both overrides or enable Agent model overrides in Herdsman Settings.",
    });
  if (!Object.hasOwn(requested, "model")) return;
  const selected = allowedOverrideModels(ctx, config).find(
    (model) => modelToken(model) === requested.model,
  );
  if (!selected)
    fail("invalid_request", "Requested model is not currently permitted or available", "delegate", {
      nextAction:
        "Use list_agents to find an exact permitted model ID, or omit the model override.",
    });
  return selected;
}

function validateAgentThinkingOverride(
  ctx: ExtensionContext,
  requestedThinking: ThinkingLevel | undefined,
  configured: string | undefined,
  explicitModel: ReturnType<typeof validateAgentModelOverridePolicy>,
  inherited: ExtensionContext["model"],
) {
  if (!requestedThinking || !VALID_THINKING_LEVELS.some((level) => level === requestedThinking))
    fail("invalid_request", "Unrecognized thinking level", "delegate", {
      nextAction: `Choose a valid thinking level: ${VALID_THINKING_LEVELS.join(", ")}.`,
    });
  const model =
    explicitModel ??
    (() => {
      const token = configured ?? (inherited ? modelToken(inherited) : undefined);
      if (token === undefined) return;
      const models = ctx.modelRegistry.getAll();
      const lowerToken = token.toLowerCase();
      const candidates = models.filter(
        (model) =>
          modelToken(model).toLowerCase() === lowerToken || model.id.toLowerCase() === lowerToken,
      );
      const candidate = candidates.length === 1 ? candidates[0] : undefined;
      if (!candidate || !ctx.modelRegistry.hasConfiguredAuth(candidate)) return;
      if (configured === undefined) {
        if (candidate.provider !== inherited?.provider || candidate.id !== inherited.id) return;
      }
      // An exact token can still lose to Pi's longest-prefix/fuzzy resolution.
      // The CLI resolver only reads these two methods of its runtime.
      const modelRuntime = {
        getModels: () => models,
        hasConfiguredAuth: (provider: string) => {
          const model = models.find((candidate) => candidate.provider === provider);
          return model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
        },
      } as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
      const resolved = resolveCliModel({
        cliModel: token,
        cliThinking: requestedThinking,
        modelRuntime,
      });
      if (resolved.model === candidate) return candidate;
    })();
  if (!model)
    fail(
      "invalid_request",
      "Cannot unambiguously resolve the model for a thinking override",
      "delegate",
      {
        nextAction: "Specify an exact permitted provider/model ID or omit the thinking override.",
      },
    );
  const supported = getSupportedThinkingLevels(model);
  if (!supported.includes(requestedThinking))
    fail(
      "invalid_request",
      `Thinking level ${requestedThinking} is not supported by ${modelToken(model)}`,
      "delegate",
      {
        nextAction: `Choose a supported thinking level: ${supported.join(", ")}.`,
      },
    );
  return model;
}

export function validateAssignmentRequest(params: Params): void {
  if (params.action !== "delegate" && params.action !== "continue") return;
  if (params.action === "delegate" && typeof params.definition !== "string")
    fail(
      "invalid_request",
      "delegate requires definition",
      params.action,
      actionDiagnosticDetails("assignment_definition_missing"),
    );
  if (typeof params.task !== "string")
    fail(
      "invalid_request",
      `${params.action} requires task`,
      params.action,
      actionDiagnosticDetails("assignment_task_missing"),
    );
  if (params.action === "continue" && typeof params.session !== "string")
    fail(
      "invalid_request",
      "continue requires session",
      params.action,
      actionDiagnosticDetails("continuation_session_missing"),
    );
}

export type Runtime = {
  exitExecution?: { binding?: ExitVerifiedExecution; settlementDeadline?: number; settled?: true };
  recoveredLive?: true;
  steeringUncertain?: string;
  label: string;
  herdrAgent?: string;
  workspaceId: string;
  paneId: string;
  cwd: string;
  runId: string;
  ownerSessionId: string;
  rootSessionId?: string;
  mailboxPath: string;
  piSessionId?: string;
  piSessionFile?: string;
  activeRequestId?: string;
  completedRequestId?: string;
  task?: string;
  agentDefinition: string;
  model?: string | null;
  thinking?: string | null;
  startedAt?: number;
  contextPercent?: number;
  cleanupError?: string;
  resultReadError?: string;
  resultReadFailureKey?: string;
};

function runtimeIdentityMatches(runtime: Runtime, state: ManagedAgentState, agent: any): boolean {
  return (
    runtime.runId === state.runId &&
    runtime.ownerSessionId === state.ownerSessionId &&
    runtime.workspaceId === agent.workspace_id &&
    runtime.paneId === agent.pane_id &&
    runtime.rootSessionId === state.rootSessionId &&
    runtime.piSessionId === state.piSessionId &&
    sameSessionPath(runtime.piSessionFile, state.piSessionFile) &&
    sameCwd(runtime.cwd, agent.cwd)
  );
}

function agentDefinitionForRuntime(
  agent: any,
  state: ManagedAgentState,
  cached: Runtime | undefined,
  allowTranscriptFallback: boolean,
): string {
  if (state.agentDefinition !== undefined) return stateAgentDefinition(state);
  if (cached && agent && runtimeIdentityMatches(cached, state, agent))
    return cached.agentDefinition;
  return allowTranscriptFallback ? stateAgentDefinition(state) : "unknown";
}

function expectedSession(id?: string, path?: string): ExpectedSession {
  return { id, path };
}

export function sameSessionPath(left: string | undefined, right: string | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return canonicalSessionPath(left) === canonicalSessionPath(right);
}

export function stateAgentDefinition(state: ManagedAgentState): string {
  if (state.agentDefinition !== undefined) {
    if (typeof state.agentDefinition !== "string" || !state.agentDefinition.trim())
      throw new Error("invalid managed agent definition");
    return state.agentDefinition.trim();
  }
  if (!state.piSessionFile) throw new Error("managed agent has no Pi session file");
  const manager = SessionManager.open(state.piSessionFile);
  const identity = sessionAgentIdentity(manager.getEntries(), manager.getSessionId());
  if (!identity) throw new Error("missing pi-herdsman-agent-definition entry");
  return identity.definition;
}

export function herdrSessionsMatch(agent: any, expected: ExpectedSession | undefined): boolean {
  return matchesExpectedSession(agent?.agent_session, expected);
}

export function parsePresentationTokens(tokens: unknown): {
  task?: string;
  startedAt?: number;
  model?: string;
  thinking?: string;
  contextPercent?: number;
} {
  const source = tokens && typeof tokens === "object" ? (tokens as Record<string, unknown>) : {};
  const text = (key: string): string | undefined => {
    const value = source[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  };
  const number = (key: string, valid: (value: number) => boolean) => {
    const raw = source[key];
    if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim()))
      return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && valid(value) ? value : undefined;
  };
  return {
    task: text("task"),
    startedAt: number("started", (value) => value >= 0),
    model: text("model"),
    thinking: text("thinking"),
    contextPercent: number("ctx", (value) => Number.isInteger(value) && value >= 0 && value <= 100),
  };
}

export function validateIdentity(
  runtime: Runtime,
  state: ManagedAgentState,
  agent?: any,
  options: { requireLiveSession?: boolean; requestId?: string } = {},
): void {
  const differences: [string, unknown, unknown][] = [];
  const expectedValues: [string, unknown, unknown][] = [
    ["runId", state.runId, runtime.runId],
    ["ownerSessionId", state.ownerSessionId, runtime.ownerSessionId],
    ["workspaceId", state.workspaceId, runtime.workspaceId],
    ["agentLabel", state.agentLabel, runtime.label],
    ["paneId", state.paneId, runtime.paneId],
    ["rootSessionId", state.rootSessionId, runtime.rootSessionId],
  ];
  for (const [field, expected, actual] of expectedValues)
    if (expected !== actual) differences.push([field, expected, actual]);
  if (!sameCwd(state.cwd, runtime.cwd)) differences.push(["cwd", state.cwd, runtime.cwd]);
  if (state.piSessionId !== runtime.piSessionId)
    differences.push(["piSessionId", state.piSessionId, runtime.piSessionId]);
  if (!sameSessionPath(state.piSessionFile, runtime.piSessionFile))
    differences.push(["piSessionFile", state.piSessionFile, runtime.piSessionFile]);
  if (differences.length)
    fail(
      "target_not_found",
      `Agent identity does not match managed state: ${differences.map(([field, expected, actual]) => `${field}=${JSON.stringify(expected)} != ${JSON.stringify(actual)}`).join(", ")}`,
      "identity",
    );
  if (agent) {
    const observation = sessionIdentity(agent.agent_session);
    const hasObservedSession = agent.agent_session !== undefined && agent.agent_session !== null;
    const liveDifferences: [string, unknown, unknown][] = [];
    const liveValues: [string, unknown, unknown][] = [
      ["workspaceId", agent.workspace_id, runtime.workspaceId],
      ["paneId", agent.pane_id, runtime.paneId],
    ];
    for (const [field, expected, actual] of liveValues)
      if (expected !== actual) liveDifferences.push([field, expected, actual]);
    if (!sameCwd(agent.cwd, runtime.cwd)) liveDifferences.push(["cwd", agent.cwd, runtime.cwd]);
    if (!runtime.herdrAgent || !herdrAliasMatchesIfReported(agent, runtime.herdrAgent))
      liveDifferences.push(["herdrAlias", agent, runtime.herdrAgent]);
    const liveExpectedSession = expectedSession(runtime.piSessionId, runtime.piSessionFile);
    if (
      (!observation && (options.requireLiveSession || hasObservedSession)) ||
      (hasObservedSession && !matchesExpectedSession(agent.agent_session, liveExpectedSession))
    )
      liveDifferences.push(["session", observation, liveExpectedSession]);
    if (liveDifferences.length)
      fail(
        "target_not_found",
        `Live Herdr agent identity does not match managed state: ${liveDifferences.map(([field, expected, actual]) => `${field}=${JSON.stringify(expected)} != ${JSON.stringify(actual)}`).join(", ")}`,
        "identity",
      );
  }
  if (
    options.requestId &&
    state.activeRequestId !== options.requestId &&
    state.completedRequestId !== options.requestId
  )
    fail("target_not_found", "Agent request identity does not match managed state", "identity");
}

export type PendingStart = {
  unsettledLaunch?: ExitVerifiedExecution | "unverified";
  label: string;
  runId: string;
  definition: string;
  task?: string;
  startedAt: number;
  parentLabel?: string;
  requestId?: string;
};

function readDelegationProjectAssignments() {
  try {
    return globalProjectAssignmentSnapshot();
  } catch {
    fail(
      "invalid_request",
      "Unable to verify local Manager checkout assignments; retry delegation",
      "delegate",
    );
  }
}

function cwdIsWithin(checkout: string, cwd: string): boolean {
  const rel = relative(checkout, cwd);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function legacyAssignmentCheckout(assignment: { id: string; piSessionFile?: string }) {
  try {
    const saved = readAssignmentSessionCheckout(assignment);
    if (saved.status === "verified") return realpathSync.native(saved.cwd);
  } catch {
    // Missing exact-session provenance is not evidence of an assigned path.
  }
  return undefined;
}

function resolveDelegationCwd(value: unknown, controllerCwd: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    })
  )
    fail("invalid_request", "cwd must be a non-empty path without control characters", "delegate");

  try {
    const cwd = realpathSync.native(resolve(controllerCwd, value));
    const stat = statSync(cwd, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) throw new Error("Directory identity unavailable");
    accessSync(cwd, constants.R_OK | constants.X_OK);
    return { cwd, dev: stat.dev, ino: stat.ino };
  } catch {
    fail("invalid_request", "cwd must resolve to a readable directory", "delegate");
  }
}

export function validateAssignmentCwd(
  definition: Pick<
    AgentDefinition,
    | "name"
    | "projectSource"
    | "projectSharedSource"
    | "privateRepositorySource"
    | "privateRepositorySharedSource"
  >,
  agentCwd: string,
  controllerCwd: string,
  scope: ControllerScope,
  operation: "delegate" | "continue",
  verifiedCrossDirectory?: boolean,
): void {
  const projectSource = definition.projectSource || definition.projectSharedSource;
  const privateSource =
    operation === "delegate" &&
    (definition.privateRepositorySource || definition.privateRepositorySharedSource);
  if (!projectSource && !privateSource && scope.kind === "root") return;
  if (!(verifiedCrossDirectory ?? !sameCwd(agentCwd, controllerCwd))) return;
  if (projectSource)
    fail(
      "invalid_request",
      `Project agent ${definition.name} belongs to ${resolve(controllerCwd)}`,
      operation,
    );
  if (privateSource)
    fail(
      "invalid_request",
      `Agent ${definition.name} uses private-repository definition configuration`,
      operation,
    );
  if (scope.kind === "managed-agent")
    fail(
      "invalid_request",
      `Delegated agents must use the delegating agent cwd ${resolve(controllerCwd)}`,
      operation,
    );
}

export function requestRecordBytesFor(
  build: RuntimeBuild,
  runtime: Runtime,
  kind: "task" | "steer" | "interrupt" | "reply",
  text: string,
  askId: string | undefined,
  createdAt: number,
  requestId: string,
  resultBindings: readonly ResultBinding[],
  evidence?: {
    projectAssignmentId?: string;
    taskEvidenceId?: string;
    inheritedEvidence?: readonly RequiredEvidence[];
    localEvidence?: readonly RequiredEvidence[];
    evidenceAssignmentId?: string;
    requiredEvidence: readonly RequiredEvidence[];
    currentEvidenceIds?: readonly string[];
  },
): number {
  return mailboxRecordBytes({
    version: 5,
    build,
    runId: runtime.runId,
    requestId,
    ownerSessionId: runtime.ownerSessionId,
    workspaceId: runtime.workspaceId,
    agentLabel: runtime.label,
    paneId: runtime.paneId,
    kind,
    ...(kind === "reply" ? { askId } : {}),
    text,
    ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
    ...(evidence ? requestEvidenceFields(evidence) : {}),
    createdAt,
  });
}

export function prospectiveAssignmentFits(
  build: RuntimeBuild,
  runId: string,
  ownerSessionId: string,
  workspaceId: string,
  label: string,
  text: string,
  paneId: string,
  createdAt: number,
  requestId: string,
  mailboxLimitBytes: number,
  resultBindings: readonly ResultBinding[],
  evidence?: {
    projectAssignmentId?: string;
    taskEvidenceId?: string;
    inheritedEvidence?: readonly RequiredEvidence[];
    localEvidence?: readonly RequiredEvidence[];
    evidenceAssignmentId?: string;
    requiredEvidence: readonly RequiredEvidence[];
    currentEvidenceIds?: readonly string[];
  },
): boolean {
  return (
    mailboxRecordBytes({
      version: 5,
      build,
      runId,
      requestId,
      ownerSessionId,
      workspaceId,
      agentLabel: label,
      paneId,
      kind: "task",
      text,
      ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
      ...(evidence ? requestEvidenceFields(evidence) : {}),
      createdAt,
    }) <= mailboxLimitBytes
  );
}

function requestEvidenceFields(evidence: {
  projectAssignmentId?: string;
  taskEvidenceId?: string;
  evidenceAssignmentId?: string;
  requiredEvidence: readonly RequiredEvidence[];
  inheritedEvidence?: readonly RequiredEvidence[];
  localEvidence?: readonly RequiredEvidence[];
  currentEvidenceIds?: readonly string[];
}): Pick<
  RequestRecord,
  | "projectAssignmentId"
  | "taskEvidenceId"
  | "evidenceAssignmentId"
  | "requiredEvidence"
  | "inheritedEvidence"
  | "localEvidence"
  | "currentEvidenceIds"
> {
  return {
    ...(evidence.projectAssignmentId !== undefined
      ? { projectAssignmentId: evidence.projectAssignmentId }
      : {}),
    ...(evidence.taskEvidenceId !== undefined ? { taskEvidenceId: evidence.taskEvidenceId } : {}),
    ...(evidence.evidenceAssignmentId !== undefined
      ? { evidenceAssignmentId: evidence.evidenceAssignmentId }
      : {}),
    requiredEvidence: [...evidence.requiredEvidence],
    ...(evidence.inheritedEvidence !== undefined
      ? { inheritedEvidence: [...evidence.inheritedEvidence] }
      : {}),
    ...(evidence.localEvidence !== undefined ? { localEvidence: [...evidence.localEvidence] } : {}),
    ...(evidence.currentEvidenceIds !== undefined
      ? { currentEvidenceIds: [...evidence.currentEvidenceIds] }
      : {}),
  };
}

export type ManagedAgentSnapshotCollection = {
  agents: ManagedAgentSnapshot[];
  mailboxes: ReturnType<typeof listAgentStates>;
  stateIssues: ReturnType<typeof scanAgentStates>["issues"];
  liveAgents: any[];
  rootOwners: VerifiedRootOwner[];
};

export type ManagedAgentSnapshotView = ManagedAgentSnapshotCollection & {
  visible: VisibleManagedAgentSnapshot[];
};

export type ManagedAgentCascadePlan = {
  parent: ManagedAgentSnapshot;
  descendants: ManagedAgentSnapshot[];
};

export function managedAgentCascadePlanFromSnapshot(
  snapshot: ManagedAgentSnapshotCollection,
  parent: ManagedAgentState,
  sameIdentity: (left: ManagedAgentState, right: ManagedAgentState) => boolean,
): ManagedAgentCascadePlan {
  assertUniqueDurableIdentities(snapshot.mailboxes.map(({ state }) => state));
  const findSnapshot = (candidate: ManagedAgentState): ManagedAgentSnapshot => {
    const matches = snapshot.agents.filter(({ state }) => sameIdentity(state, candidate));
    if (matches.length !== 1)
      fail(
        "target_ambiguous",
        "Managed agent identity could not be proven for cascade close",
        "close",
        {
          ids: { label: candidate.agentLabel, paneId: candidate.paneId },
        },
      );
    return matches[0]!;
  };
  const parentSnapshot = findSnapshot(parent);
  const descendants: ManagedAgentSnapshot[] = [];
  const visited = new Set<string>();
  const visit = (ancestor: ManagedAgentState): void => {
    for (const { state } of snapshot.mailboxes.filter(
      ({ state }) =>
        state.workspaceId === parent.workspaceId && state.ownerSessionId === ancestor.piSessionId,
    )) {
      const key = `${state.workspaceId}\0${state.piSessionId}`;
      if (visited.has(key))
        fail(
          "target_ambiguous",
          "Managed agent ancestry could not be proven for cascade close",
          "close",
        );
      visited.add(key);
      const child = findSnapshot(state);
      visit(state);
      descendants.push(child);
    }
  };
  visit(parent);
  return { parent: parentSnapshot, descendants };
}

export function assertManagedAgentCascadeSafe(
  snapshots: readonly ManagedAgentSnapshot[],
  sameIdentity: (left: ManagedAgentState, right: ManagedAgentState) => boolean,
  deliveredRootResultId?: string,
): void {
  for (const [index, snapshot] of snapshots.entries()) {
    if (isFreshTerminalScope(snapshot.state.workspaceId) || snapshot.presence.kind === "unknown")
      fail("target_ambiguous", "Managed agent presence cannot be proved safely", "close");
    const mailbox = agentMailboxPath(snapshot.state.workspaceId, snapshot.state.agentLabel);
    let current: ManagedAgentState | undefined;
    try {
      current = readAgentState(mailbox);
    } catch {
      fail("target_ambiguous", "A managed mailbox has unresolved state", "close");
    }
    if (!current || !sameIdentity(current, snapshot.state))
      fail("target_ambiguous", "Managed agent changed before close", "close");
    try {
      const pending = [
        current.completedRequestId,
        current.activeRequestId,
        readUnacknowledgedRequest(mailbox, current)?.requestId,
      ].filter(
        (id): id is string => !!id && id !== (index === 0 ? deliveredRootResultId : undefined),
      );
      if (pending.some((id) => readResult(mailbox, id) !== undefined))
        fail(
          "target_ambiguous",
          "Managed agent has a durable result; close result delivery first",
          "close",
        );
    } catch (error) {
      if (error instanceof OperationError) throw error;
      fail("target_ambiguous", "A managed mailbox has unresolved state", "close");
    }
  }
}

export type AgentSnapshotDependencies = {
  runtimeForLabel(label: string): Runtime | undefined;
  readRootOwners(
    inventory: HerdrSessionSnapshot,
    mailboxes: ReturnType<typeof listAgentStates>,
    workspaceId: string,
  ): VerifiedRootOwner[];
};

export type ManagedAgentObservation = {
  inventory: HerdrSessionSnapshot;
  mailboxes: ReturnType<typeof scanAgentStates>["states"];
  stateIssues: ReturnType<typeof scanAgentStates>["issues"];
};

type ManagedAgentProjectionOptions = {
  proveRoot?: boolean;
  allWorkspaces?: boolean;
  // Supply whole workspaces so pending child work remains visible to its parent.
  mailboxes?: ManagedAgentObservation["mailboxes"];
  allowTranscriptDefinitionFallback?: boolean;
};

function agentWorkspaceId(ctx: ExtensionContext): string {
  return process.env.HERDR_WORKSPACE_ID ?? ctx.cwd;
}

export async function observeManagedAgents(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal,
  suppliedInventory?: HerdrSessionSnapshot,
): Promise<ManagedAgentObservation> {
  const inventory = suppliedInventory ?? (await herdrSessionSnapshot(pi, ctx, signal));
  const { states: mailboxes, issues: stateIssues } = scanAgentStates();
  return { inventory, mailboxes, stateIssues };
}

export async function managedAgentIdentitySnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  dependencies: AgentSnapshotDependencies,
  signal?: AbortSignal,
): Promise<AgentBreadcrumbSnapshot> {
  const { inventory, mailboxes: allMailboxes } = await observeManagedAgents(pi, ctx, signal);
  const workspaceId = agentWorkspaceId(ctx);
  const mailboxes = allMailboxes.filter(({ state }) => state.workspaceId === workspaceId);
  const agents = mailboxes.map(({ state }) => {
    let agentDefinition = "unknown";
    try {
      const cached =
        state.agentDefinition === undefined
          ? dependencies.runtimeForLabel(state.agentLabel)
          : undefined;
      const presence = cached ? managedAgentPresence(state, inventory) : undefined;
      agentDefinition = agentDefinitionForRuntime(
        presence?.kind === "live" ? presence.agent : undefined,
        state,
        cached,
        false,
      );
    } catch {
      // Invalid identity evidence must remain unknown.
    }
    return { state, agentDefinition };
  });
  const managedSessions = new Set(allMailboxes.map(({ state }) => state.piSessionId));
  const rootCandidates = mailboxes.filter(
    ({ state }) => !managedSessions.has(state.ownerSessionId),
  );
  let rootOwners: VerifiedRootOwner[] = [];
  if (rootCandidates.length) {
    try {
      rootOwners = dependencies.readRootOwners(inventory, rootCandidates, workspaceId);
    } catch {
      // Missing root evidence must remain an unknown breadcrumb.
    }
  }
  return { agents, mailboxes, rootOwners };
}

export async function managedAgentSnapshots(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  dependencies: AgentSnapshotDependencies,
  signal?: AbortSignal,
  proveRoot = false,
  allWorkspaces = false,
  suppliedInventory?: HerdrSessionSnapshot,
  allowTranscriptDefinitionFallback = true,
): Promise<ManagedAgentSnapshotCollection> {
  const observation = await observeManagedAgents(pi, ctx, signal, suppliedInventory);
  return projectManagedAgentSnapshots(pi, ctx, dependencies, observation, signal, {
    proveRoot,
    allWorkspaces,
    allowTranscriptDefinitionFallback,
  });
}

function projectInterruptRecovery(
  path: string,
  state: ManagedAgentState,
  request: RequestRecord | undefined,
  now: number,
): InterruptRecovery | undefined {
  const marker = state.pendingInterrupt;
  if (
    !marker &&
    (request?.kind !== "interrupt" ||
      !request.build ||
      !state.build ||
      !sameRuntimeBuild(request.build, state.build))
  )
    return undefined;
  const phase = !marker
    ? "awaiting_ack"
    : marker.settledAt === undefined
      ? "awaiting_settlement"
      : "awaiting_continuation";
  const since = marker ? (marker.settledAt ?? marker.acceptedAt) : request!.createdAt;
  const age = Number.isFinite(since) && since >= 0 ? Math.max(0, now - since) : 0;
  let retainedRequestUnverified = false;
  if (marker) {
    try {
      const retained = readRequest(path, marker.requestId);
      retainedRequestUnverified =
        !retained ||
        retained.kind !== "interrupt" ||
        !retained.build ||
        !state.build ||
        !sameRuntimeBuild(retained.build, state.build) ||
        retained.runId !== state.runId ||
        retained.ownerSessionId !== state.ownerSessionId ||
        retained.workspaceId !== state.workspaceId ||
        retained.agentLabel !== state.agentLabel ||
        retained.paneId !== state.paneId;
    } catch {
      retainedRequestUnverified = true;
    }
  }
  return {
    request_id: marker?.requestId ?? request!.requestId,
    phase,
    pending_ms: age,
    overdue: age >= INTERRUPT_RECOVERY_GRACE_MS,
    ...(retainedRequestUnverified
      ? { diagnostic: "The retained interrupt request could not be verified; do not replay it." }
      : {}),
  };
}

export async function projectManagedAgentSnapshots(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  dependencies: AgentSnapshotDependencies,
  observation: ManagedAgentObservation,
  signal?: AbortSignal,
  options: ManagedAgentProjectionOptions = {},
): Promise<ManagedAgentSnapshotCollection> {
  const { inventory, mailboxes: allMailboxes, stateIssues } = observation;
  const currentWorkspaceId = agentWorkspaceId(ctx);
  const mailboxes =
    options.mailboxes ??
    (options.allWorkspaces
      ? allMailboxes
      : allMailboxes.filter(({ state }) => state.workspaceId === currentWorkspaceId));
  const { proveRoot = false, allowTranscriptDefinitionFallback = true } = options;
  const pendingOwners = new Set<string>();
  const completedResultsPending = mailboxes.map(({ path, state }) => {
    let pending = false;
    if (state.completedRequestId) {
      try {
        pending = !!readResult(path, state.completedRequestId);
      } catch {
        pending = true;
      }
    }
    if (state.resultError || state.activeRequestId || pending)
      pendingOwners.add(`${state.workspaceId}\0${state.ownerSessionId}`);
    return pending;
  });
  const agents = await Promise.all(
    mailboxes.map(async ({ path, state }, index) => {
      let presence = managedAgentPresence(state, inventory);
      if (
        presence.kind === "unknown" &&
        state.terminalId &&
        state.launchShellPid !== undefined &&
        inventory.panes.some(
          (pane) => pane.pane_id === state.paneId && pane.workspace_id === state.workspaceId,
        )
      ) {
        const proven = await verifyRetainedHerdrPane(
          pi,
          ctx,
          {
            workspaceId: state.workspaceId,
            paneId: state.paneId,
            terminalId: state.terminalId,
            launchShellPid: state.launchShellPid,
            cwd: state.cwd,
            alias: herdrAgentAlias(state.workspaceId, state.agentLabel, state.runId),
            session: { id: state.piSessionId, path: state.piSessionFile },
          },
          signal,
        );
        if (proven) presence = { kind: "lost", retainedPane: true };
      }
      const agent = presence.kind === "live" ? presence.agent : undefined;
      let agentDefinition: string;
      try {
        const cached = dependencies.runtimeForLabel(state.agentLabel);
        agentDefinition = agentDefinitionForRuntime(
          agent,
          state,
          cached,
          allowTranscriptDefinitionFallback,
        );
      } catch {
        agentDefinition = "unknown";
      }
      const session = agent && sessionIdentity(agent.agent_session);
      const piSessionId = session?.kind === "id" ? session.value : state.piSessionId;
      const piSessionPath = session?.kind === "path" ? session.value : state.piSessionFile;
      const lifecycleState = agent ? normalizeHerdrLifecycleState(agent) : "unknown";
      const controlLifecycleState =
        lifecycleState === "idle" ||
        lifecycleState === "working" ||
        lifecycleState === "blocked" ||
        lifecycleState === "done"
          ? lifecycleState
          : "unknown";
      let request: RequestRecord | undefined;
      let handoffPending: boolean;
      try {
        request = readUnacknowledgedRequest(path, state);
        handoffPending = request !== undefined;
      } catch {
        handoffPending = true;
      }
      const completionPending =
        completedResultsPending[index]! ||
        ((!!state.pendingInterrupt || request?.kind === "interrupt") &&
          pendingResultExists(path, state.activeRequestId));
      const now = Date.now();
      const interruptRecovery =
        agent &&
        !completionPending &&
        !state.resultError &&
        state.activeRequestId &&
        (state.pendingInterrupt || request?.kind === "interrupt")
          ? projectInterruptRecovery(path, state, request, now)
          : undefined;
      const liveState = agent
        ? agentControlState(
            controlLifecycleState,
            state.activeRequestId,
            completionPending,
            handoffPending,
            !!state.pendingAskId,
            !!state.resultError,
          )
        : "unknown";
      const pendingDirectChildWork = pendingOwners.has(durableIdentityKey(state));
      const waitingForChildren =
        !!state.activeRequestId &&
        pendingDirectChildWork &&
        (lifecycleState === "idle" || lifecycleState === "done") &&
        !completionPending &&
        !handoffPending &&
        !state.resultError;
      const existingLiveProjection = waitingForChildren ? "blocked" : liveState;
      const projectedState =
        completionPending || state.resultError
          ? "settling"
          : presence.kind === "lost"
            ? "lost"
            : presence.kind === "unknown"
              ? "unknown"
              : existingLiveProjection;
      const steerable =
        presence.kind === "live" &&
        !state.pendingAskId &&
        !interruptRecovery &&
        (projectedState === "working" || waitingForChildren);
      const listed = {
        label: state.agentLabel,
        kind: "pi",
        state: projectedState,
        steerable,
        workspace_id: state.workspaceId,
        pane_id: agent?.pane_id ?? state.paneId,
        ...(agent?.tab_id ? { tab_id: agent.tab_id } : {}),
        cwd: agent?.cwd ?? state.cwd,
        ...(agent?.agent_session ? { agent_session: agent.agent_session } : {}),
        pi_session_id: piSessionId,
        pi_session_path: piSessionPath,
        managed: true,
        owner_session_id: state.ownerSessionId,
        agent_definition: agentDefinition,
        active_request_id: state.activeRequestId,
        ...(presence.kind === "unknown"
          ? { recovery_only: true, diagnostic: presence.diagnostic }
          : {}),
        ...(state.resultError ? { result_error: state.resultError } : {}),
        ...(state.lastActivityAt !== undefined
          ? {
              last_activity_at: state.lastActivityAt,
              ...(presence.kind === "live" &&
              projectedState === "working" &&
              !interruptRecovery &&
              !state.pendingInterrupt &&
              !state.pendingAskId &&
              state.activeRequestId &&
              state.lastActivityAt <= now &&
              now - state.lastActivityAt >= GENERAL_INACTIVITY_MS &&
              !pendingResultExists(path, state.activeRequestId)
                ? { stale: true, inactive_ms: now - state.lastActivityAt }
                : {}),
            }
          : {}),
        ...(agent?.tokens ? { tokens: agent.tokens } : {}),
      };
      return { state, agentDefinition, lifecycleState, listed, presence, interruptRecovery };
    }),
  );
  let rootOwners: VerifiedRootOwner[] = [];
  if (proveRoot) {
    try {
      rootOwners = dependencies.readRootOwners(inventory, mailboxes, currentWorkspaceId);
    } catch {
      // Missing root evidence must remain an unknown breadcrumb.
    }
  }
  return {
    agents,
    mailboxes,
    stateIssues,
    liveAgents: inventory.agents,
    rootOwners,
  };
}

export function assembleManagedAgentSnapshots(
  observation: ManagedAgentObservation,
  ...projections: ManagedAgentSnapshotCollection[]
): ManagedAgentSnapshotCollection {
  const projected = new Map<ManagedAgentObservation["mailboxes"][number], ManagedAgentSnapshot>();
  for (const { agents, mailboxes } of projections) {
    for (const [index, mailbox] of mailboxes.entries()) {
      const agent = agents[index];
      if (agent?.state !== mailbox.state || projected.has(mailbox))
        throw new Error("Invalid managed Agent projection");
      projected.set(mailbox, agent);
    }
  }
  const agents = observation.mailboxes.map((mailbox) => {
    const agent = projected.get(mailbox);
    if (!agent) throw new Error("Incomplete managed Agent projection");
    return agent;
  });
  if (projected.size !== agents.length) throw new Error("Unexpected managed Agent projection");
  return {
    agents,
    mailboxes: observation.mailboxes,
    stateIssues: observation.stateIssues,
    liveAgents: observation.inventory.agents,
    rootOwners: projections.flatMap(({ rootOwners }) => rootOwners),
  };
}

export function listedAgentRecord(
  view: ManagedAgentSnapshotView,
  snapshot: VisibleManagedAgentSnapshot,
  ownerSessionId: string,
  scope: ControllerScope | undefined,
  unresolvedMailboxState: boolean,
  dependencies: {
    persistedTranscriptReady(state: ManagedAgentState): boolean;
    cascadePlan(
      snapshot: ManagedAgentSnapshotCollection,
      state: ManagedAgentState,
    ): {
      parent: ManagedAgentSnapshot;
      descendants: ManagedAgentSnapshot[];
    };
    assertCascadeSafe(snapshots: readonly ManagedAgentSnapshot[]): void;
    runtimeForLabel(label: string): Runtime | undefined;
    sameIdentity(left: ManagedAgentState, right: ManagedAgentState): boolean;
    runtimeIdentityState(runtime: Runtime): ManagedAgentState;
  },
): Record<string, unknown> & { model?: string; thinking?: string } {
  const { listed, state, presence, parentLabel } = snapshot;
  const direct = state.ownerSessionId === ownerSessionId;
  const transcriptAvailable = dependencies.persistedTranscriptReady(state);
  const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
  let closeAvailable = false;
  if (direct && (presence.kind === "live" || presence.kind === "lost")) {
    try {
      // stop_agent closes the Agent's whole descendant cascade at any depth, so
      // availability is proven over that cascade for every controller.
      if (!unresolvedMailboxState) {
        const plan = dependencies.cascadePlan(view, state);
        dependencies.assertCascadeSafe([plan.parent, ...plan.descendants]);
        closeAvailable = true;
      }
    } catch {
      // Destructive actions are advertised only when current evidence proves their preflight succeeds.
    }
  }
  const actions: string[] = [];
  if (direct && presence.kind === "lost") {
    if (transcriptAvailable) actions.push("transcript");
    if (closeAvailable) actions.push("stop");
  } else if (presence.kind === "live" && direct && !listed.recovery_only) {
    actions.push("inspect");
    if (transcriptAvailable) actions.push("transcript");
    if (listed.steerable === true) actions.push("steer");
    if (listed.state === "working" && !state.pendingAskId && !snapshot.interruptRecovery)
      actions.push("interrupt");
    if (state.pendingAskId) {
      try {
        const ask = readPendingAsk(mailbox, state);
        if (
          ask?.askId === state.pendingAskId &&
          ask.requestId === state.activeRequestId &&
          ask.runId === state.runId &&
          ask.ownerSessionId === state.ownerSessionId &&
          ask.workspaceId === state.workspaceId &&
          ask.agentLabel === state.agentLabel &&
          ask.paneId === state.paneId &&
          ask.piSessionId === state.piSessionId
        )
          actions.push("reply");
      } catch {}
    }
    if (closeAvailable) actions.push("stop");
  }
  const {
    label: _label,
    steerable: _steerable,
    agent_session: _agentSession,
    ...publicAgent
  } = listed;
  // Runtime fields can be seeded at launch or retain a previous observation.
  // Only the verified live listing supplies execution settings here.
  const { model, thinking } =
    presence.kind === "live" ? parsePresentationTokens(listed.tokens) : {};
  const runtime = dependencies.runtimeForLabel(state.agentLabel);
  const cleanupError =
    runtime && dependencies.sameIdentity(dependencies.runtimeIdentityState(runtime), state)
      ? (runtime.cleanupError ?? runtime.resultReadError)
      : undefined;
  return {
    ...publicAgent,
    ...(snapshot.interruptRecovery ? { interrupt_recovery: snapshot.interruptRecovery } : {}),
    agent: listed.label,
    available_tools: actions.map(agentToolName),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(cleanupError ? { cleanup_error: cleanupError } : {}),
    ...(parentLabel ? { parent_label: parentLabel } : {}),
  };
}

export type ManagerEvidenceScope = {
  roots: ReadonlySet<string>;
  retained: RequiredEvidence[];
  revalidate(operation: () => Promise<void> | void): Promise<void>;
};

export type AgentControllerOptions = {
  supportsDelegationCwd: boolean;
  execution:
    | { kind: "tui"; terminal: HerdrTuiAgentExecution }
    | { kind: "core"; terminal: FreshTerminal };
  /** Disable standalone boundary hooks when the owning recipient composes its drains. */
  registerRecipientFanIn?: boolean;
  scope: ControllerScope | undefined;
  managerEvidence?(
    ctx: ExtensionContext,
    refs: readonly string[],
  ): Promise<ManagerEvidenceScope | undefined>;
  managedAgentRootSessionId?(ctx: ExtensionContext): string;
  /** The calling managed Agent's validated durable state, for depth verification. */
  managedAgentState?(ctx: ExtensionContext): ManagedAgentState;
  /** Current verified root-role delegation policy; managed-Agent scope ignores it. */
  rootDelegationPolicy?(): RootDelegationPolicy;
  /** Root lifecycle exclusion, checked at delegation and execution-delivery boundaries. */
  rootAgentAdmissionBlocked?(): boolean;
  /** Stable authority/profile generation captured across assignment preflight. */
  rootDelegationGeneration?(): RootDelegationGeneration;
  projectEvidence?(
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<
    | {
        assignment: import("./supervision.ts").ProjectAssignment;
        revalidate(operation: () => Promise<void> | void): Promise<void>;
        publishIfCurrent(
          operation: (assignment: import("./supervision.ts").ProjectAssignment | undefined) => void,
        ): Promise<void>;
      }
    | undefined
  >;
  managedProjectEvidence?(
    ctx: ExtensionContext,
    workspaceId: string,
    projectAssignmentId: string,
  ): Promise<
    | {
        assignment: import("./supervision.ts").ProjectAssignment;
        revalidate(operation: () => Promise<void> | void): Promise<void>;
      }
    | undefined
  >;
  /** Synchronous assertion hook used only by registerExtensionForTest. */
  afterRequestPublishedForTest?(mailboxPath: string, request: RequestRecord): undefined;
  build: RuntimeBuild;
  extensionPath: string;
  isContextRetired(manager: Pick<SessionManager, "getEntries" | "getSessionId">): boolean;
  snapshotDependencies: AgentSnapshotDependencies;
  persistedTranscriptReady(state: ManagedAgentState): boolean;
  agentDefinitions(ctx: ExtensionContext): Promise<AgentDefinition[]>;
  readTranscript(state: ManagedAgentState): {
    transcript: string;
    truncated: boolean;
  };
  workspaceId: () => string;
  sendResultMessage(
    ctx: ExtensionContext,
    runtime: Runtime,
    result: ResultRecord,
    content: string,
    details: Record<string, unknown>,
    triggerTurn?: boolean,
  ): void;
  sendAskMessage(ctx: ExtensionContext, ask: AskRecord, triggerTurn?: boolean): void;
  sendOwnerMessage(ctx: ExtensionContext, message: OwnerMessageRecord, triggerTurn?: boolean): void;
  sessionRetired(ctx: ExtensionContext, runtime: Runtime): boolean | undefined;
  appendError(ctx: ExtensionContext, kind: string, error: unknown): void;
  onChanged(): void;
  onWorkChanged(ctx: ExtensionContext): void;
  reportWatcherError(ctx: ExtensionContext, error: unknown): void;
  onWorktreeRemoved?(
    removed: RemovedHerdrWorktree,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): void;
  persistClosedDescendants?(
    ctx: ExtensionContext,
    closures: { state: ManagedAgentState; definition: string }[],
    selected: ManagedAgentState,
  ): Promise<string[]>;
};

type ManagedAgentBootstrapPreparation = {
  payload: string;
  commit?: () => void | Promise<void>;
};
type ManagedAgentBootstrapPrepare = () =>
  | ManagedAgentBootstrapPreparation
  | undefined
  | Promise<ManagedAgentBootstrapPreparation | undefined>;

export function createAgentController(pi: ExtensionAPI, options: AgentControllerOptions) {
  const { execution } = options;
  const coreTerminal = execution.kind === "core" ? execution.terminal : undefined;
  const verifyFreshAssignment = async (runtime: Runtime, ctx: ExtensionContext) => {
    const owner = coreTerminal?.owner();
    const child = runtime.exitExecution?.binding;
    if (
      !owner ||
      !child ||
      owner.sessionId !== runtime.ownerSessionId ||
      child.paneId !== runtime.paneId ||
      child.session.id !== runtime.piSessionId ||
      child.session.path !== runtime.piSessionFile
    )
      fail(
        "target_not_found",
        "Core binding refused: owner/child identity unavailable",
        "integration",
      );
    await owner.verify(ctx);
    const startup = readAgentStartupOutcome(runtime.mailboxPath);
    if (
      startup?.status !== "ready" ||
      !sameAgentLaunch(startup, { ...runtime, agentLabel: runtime.label })
    )
      fail("target_not_found", "Core binding refused: startup envelope changed", "integration");
    requireCompatibleBuild(options.build, startup.build, "integration", "Core managed startup");
    child.verifyStartup(startup);
    return child;
  };
  let ready = false;
  let active = true;
  let recoveryComplete = false;
  let sessionAbortController: AbortController | undefined;
  let healthTimer: ReturnType<typeof setTimeout> | undefined;
  let healthGeneration = 0;
  const attentionReminders = new Map<
    string,
    { episode: string; intervalMs: number; nextAt: number }
  >();
  const runtimes = new Map<string, Runtime>();
  const resultReadFailures = new Map<string, string>();
  const pendingStarts = new Map<string, PendingStart>();
  const resultWatchers = new Map<string, () => void>();
  const askWatchers = new Map<string, () => void>();
  const ownerMessageWatchers = new Map<string, () => void>();
  const resultDeliveryInFlight = new Set<string>();
  const askDeliveryInFlight = new Set<string>();
  const ownerMessageDeliveryInFlight = new Set<string>();
  const submittedOwnerMessages = new Set<string>();
  const resultDeliveryRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const resultCleanupRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const askDeliveryRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const resultDeliveryEvidence = new Set<string>();
  const resultDeliverySemanticRefs = new Map<string, Readonly<{ ref: string; index: number }>>();
  let assignGuidanceSent = false;

  const claimAssignmentLock = (
    mailbox: string,
    operation = "close",
    ids: { label?: string; paneId?: string } = {},
  ) => {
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
  };
  const acquireAssignmentLock = async (
    mailbox: string,
    signal: AbortSignal | undefined,
    operation: string,
    label: string,
  ) => {
    const release = await waitForAssignmentLock(mailbox, signal);
    if (release) return release;
    signal?.throwIfAborted();
    return claimAssignmentLock(mailbox, operation, { label });
  };
  const claimSessionActivationLock = (sessionPath: string): (() => void) => {
    const canonical = canonicalSessionPath(sessionPath);
    try {
      return claimExactSessionActivationLock(canonical);
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError)
        fail("agent_busy", "The exact Pi session is already being activated", "delegate", {
          nextAction: "Let the current session activation finish, then retry.",
        });
      throw error;
    }
  };

  const sameIdentity = (left: ManagedAgentState, right: ManagedAgentState): boolean =>
    left.runId === right.runId &&
    left.ownerSessionId === right.ownerSessionId &&
    left.workspaceId === right.workspaceId &&
    left.agentLabel === right.agentLabel &&
    left.paneId === right.paneId &&
    left.rootSessionId === right.rootSessionId &&
    left.piSessionId === right.piSessionId &&
    sameSessionPath(left.piSessionFile, right.piSessionFile) &&
    sameCwd(left.cwd, right.cwd);
  const persistedTranscriptReady = (state: ManagedAgentState): boolean => {
    if (!state.piSessionId || !state.piSessionFile) return false;
    try {
      const file = statSync(state.piSessionFile, { throwIfNoEntry: false });
      return !!file?.isFile() && file.size > 0;
    } catch {
      return false;
    }
  };
  const recordDependencies: Parameters<typeof listedAgentRecord>[5] = {
    persistedTranscriptReady,
    cascadePlan: (items, state) => managedAgentCascadePlanFromSnapshot(items, state, sameIdentity),
    assertCascadeSafe: (items) => assertManagedAgentCascadeSafe(items, sameIdentity),
    runtimeForLabel: (label) => runtimes.get(label),
    sameIdentity,
    runtimeIdentityState: (runtime) => ({
      version: 5,
      build: options.build,
      runId: runtime.runId,
      ownerSessionId: runtime.ownerSessionId,
      workspaceId: runtime.workspaceId,
      agentLabel: runtime.label,
      paneId: runtime.paneId,
      piSessionId: runtime.piSessionId ?? "",
      rootSessionId: runtime.rootSessionId,
      piSessionFile: runtime.piSessionFile,
      cwd: runtime.cwd,
      updatedAt: 0,
    }),
  };
  const listRecordDependencies = {
    ...recordDependencies,
    persistedTranscriptReady: options.persistedTranscriptReady,
  };
  const snapshots = (
    context: ExtensionContext,
    signal?: AbortSignal,
    allWorkspaces = false,
    allowTranscriptDefinitionFallback = true,
  ) =>
    snapshot(context, signal, false, allWorkspaces, undefined, allowTranscriptDefinitionFallback);
  const withQuiescedTree = async <T>(
    context: ExtensionContext,
    ownerSessionId: string,
    workspaceId: string,
    operation: (heldLocks: ReadonlySet<string>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const deadline = Date.now() + 30_000;
    const releases: Array<() => void> = [];
    const held = new Set<string>();
    const freeze = async (sessionId: string): Promise<void> => {
      const key = `${workspaceId}\0${sessionId}`;
      if (held.has(key)) throw new Error("Managed Agent ancestry is ambiguous");
      releases.push(await waitForDelegationLock(workspaceId, sessionId, deadline, signal));
      held.add(key);
      const snapshot = await snapshots(context, signal, true);
      if (snapshot.stateIssues.length) throw new Error("Owned Agent mailbox state is unresolved");
      assertUniqueDurableIdentities(snapshot.mailboxes.map(({ state }) => state));
      const children = snapshot.agents
        .filter(
          ({ state }) => state.workspaceId === workspaceId && state.ownerSessionId === sessionId,
        )
        .map(({ state }) => state);
      for (const child of children) {
        managedAgentCascadePlanFromSnapshot(snapshot, child, sameIdentity);
        await freeze(child.piSessionId);
        const fresh = await snapshots(context, signal, true);
        const matches = fresh.agents.filter(({ state }) => sameIdentity(state, child));
        if (matches.length !== 1) throw new Error("Managed Agent identity changed during shutdown");
      }
    };
    try {
      await freeze(ownerSessionId);
      return await operation(held);
    } finally {
      for (const release of releases.reverse()) release();
    }
  };
  const snapshotDependencies: AgentSnapshotDependencies = {
    ...options.snapshotDependencies,
    runtimeForLabel: (label) => runtimes.get(label),
  };
  const observe = (
    ctx: ExtensionContext,
    signal?: AbortSignal,
    suppliedInventory?: HerdrSessionSnapshot,
  ) => observeManagedAgents(pi, ctx, signal, suppliedInventory);
  const project = (
    ctx: ExtensionContext,
    observation: ManagedAgentObservation,
    signal?: AbortSignal,
    projectionOptions?: ManagedAgentProjectionOptions,
  ) =>
    projectManagedAgentSnapshots(
      pi,
      ctx,
      snapshotDependencies,
      observation,
      signal,
      projectionOptions,
    );
  const snapshot = (
    context: ExtensionContext,
    signal?: AbortSignal,
    proveRoot = false,
    allWorkspaces = false,
    suppliedInventory?: HerdrSessionSnapshot,
    allowTranscriptDefinitionFallback = true,
  ) =>
    managedAgentSnapshots(
      pi,
      context,
      snapshotDependencies,
      signal,
      proveRoot,
      allWorkspaces,
      suppliedInventory,
      allowTranscriptDefinitionFallback,
    );
  const snapshotView = async (
    context: ExtensionContext,
    scope = options.scope,
    signal?: AbortSignal,
    proveRoot = false,
    allowTranscriptDefinitionFallback = true,
  ): Promise<ManagedAgentSnapshotView> => {
    const result = await snapshot(
      context,
      signal,
      proveRoot,
      false,
      undefined,
      allowTranscriptDefinitionFallback,
    );
    return {
      ...result,
      visible: visibleAgentSnapshots(result, scope, context.sessionManager.getSessionId()),
    };
  };
  const listRecord = (
    view: ManagedAgentSnapshotView,
    agent: VisibleManagedAgentSnapshot,
    ownerSessionId: string,
    scope: ControllerScope | undefined,
    unresolvedMailboxState: boolean,
  ) =>
    listedAgentRecord(
      view,
      agent,
      ownerSessionId,
      scope,
      unresolvedMailboxState,
      listRecordDependencies,
    );
  const leadTabLabel = async (context: ExtensionContext): Promise<string> => {
    const name = pi.getSessionName() ?? context.sessionManager.getSessionName();
    const identity =
      typeof name === "string" && name.trim()
        ? name.trim()
        : `lead-${context.sessionManager.getSessionId().slice(0, 8)}`;
    return `agents · ${identity}`;
  };
  const reusableLeadTab = async (
    context: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const leadSessionId = context.sessionManager.getSessionId();
    const workspaceId = process.env.HERDR_WORKSPACE_ID;
    if (!workspaceId) return undefined;
    const snapshot = await snapshots(context, signal);
    if (
      snapshot.agents.some(
        ({ state, presence }) =>
          state.workspaceId === workspaceId &&
          state.ownerSessionId === leadSessionId &&
          presence.kind !== "live",
      )
    )
      return undefined;
    const direct = snapshot.agents.filter(
      ({ state, listed }) =>
        state.workspaceId === workspaceId &&
        state.ownerSessionId === leadSessionId &&
        typeof listed.tab_id === "string" &&
        listed.tab_id.length > 0,
    );
    if (!direct.length) return undefined;
    const tabs = new Set(direct.map(({ listed }) => listed.tab_id as string));
    if (tabs.size !== 1) return undefined;
    const candidate = [...tabs][0];
    const callerPaneId = process.env.HERDR_PANE_ID;
    if (!callerPaneId) return undefined;
    let callerTab: string | undefined;
    try {
      const panes = (
        await runHerdr(pi, context, ["pane", "list", "--workspace", workspaceId], { signal })
      )?.panes;
      const callerPanes = Array.isArray(panes)
        ? panes.filter(
            (pane: any) =>
              pane?.pane_id === callerPaneId &&
              pane?.workspace_id === workspaceId &&
              typeof pane.tab_id === "string" &&
              pane.tab_id.length > 0,
          )
        : [];
      if (callerPanes.length !== 1) return undefined;
      callerTab = callerPanes[0].tab_id;
    } catch {
      return undefined;
    }
    if (callerTab === candidate) return undefined;
    const owners = new Set<string>([leadSessionId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const { state } of snapshot.mailboxes)
        if (
          state.workspaceId === workspaceId &&
          owners.has(state.ownerSessionId) &&
          !owners.has(state.piSessionId)
        ) {
          owners.add(state.piSessionId);
          changed = true;
        }
    }
    if (
      snapshot.agents.some(
        ({ state, presence }) =>
          state.workspaceId === workspaceId &&
          !owners.has(state.ownerSessionId) &&
          presence.kind === "unknown" &&
          presence.relatedAgents.some(
            (agent) => agent?.workspace_id === workspaceId && agent?.tab_id === candidate,
          ),
      )
    )
      return undefined;
    return candidate;
  };
  const physicalPlacement = async (
    context: ExtensionContext,
    label: string,
    configured: SpawnPlacement = readConfig().spawnPlacement,
    signal?: AbortSignal,
  ): Promise<HerdrStartPlacement> => {
    const callerPaneId = process.env.HERDR_PANE_ID;
    if (options.scope?.kind === "managed-agent") {
      if (!callerPaneId)
        fail(
          "invalid_request",
          "Managed-agent delegation requires its current Herdr pane",
          "delegate",
        );
      return { kind: "split", paneId: callerPaneId };
    }
    if (configured === "split") {
      if (!callerPaneId)
        fail("invalid_request", "Caller pane is required for split placement", "delegate");
      return { kind: "split", paneId: callerPaneId };
    }
    if (configured === "subtree") return { kind: "tab", label };
    const tabId = await reusableLeadTab(context, signal);
    return {
      kind: "tab",
      label: await leadTabLabel(context),
      ...(tabId ? { tabId } : {}),
    };
  };
  const validateIntegration = async (
    runtime: Runtime,
    context: ExtensionContext,
    integrationOptions: { signal?: AbortSignal; waitForSession?: boolean } = {},
  ): Promise<void> => {
    if (execution.kind !== "tui" || isFreshTerminalScope(runtime.workspaceId))
      fail("target_not_found", "Herdr TUI cannot verify this execution", "integration");
    const tokens = await execution.terminal.verifySession(context, runtime, integrationOptions);
    const presentation = parsePresentationTokens(tokens);
    if (presentation.task !== undefined) runtime.task = presentation.task;
    if (presentation.startedAt !== undefined) runtime.startedAt = presentation.startedAt;
    if (presentation.model !== undefined) runtime.model = presentation.model;
    if (presentation.thinking !== undefined) runtime.thinking = presentation.thinking;
    runtime.contextPercent = presentation.contextPercent;
  };
  const removeMailboxAfterRollback = (mailbox: string): void => {
    const release = claimAssignmentLock(mailbox, "rollback");
    try {
      if (!unacknowledgedRequestExists(mailbox)) removeAgentMailbox(mailbox);
    } finally {
      release();
    }
  };
  const rollbackStartedAgent = async (
    context: ExtensionContext,
    started: StartedHerdrAgent,
    label: string,
    workspaceId: string,
    runId: string,
    mailbox: string,
  ): Promise<void> => {
    const expectedAlias = herdrAgentAlias(workspaceId, label, runId);
    if (
      started.herdrAgent !== expectedAlias ||
      (started.agent && !herdrAliasMatchesIfReported(started.agent, expectedAlias))
    )
      throw new Error("Started agent returned conflicting Herdr agent aliases");
    await rollbackHerdrStart(pi, context, started);
    const after = await listHerdrAgents(pi, context);
    if (
      after.agents.some(
        (agent) =>
          agent.workspace_id === workspaceId &&
          agent.pane_id === started.paneId &&
          herdrAliasMatchesIfReported(agent, expectedAlias),
      )
    )
      throw new Error("Rolled-back agent remained live");
    removeMailboxAfterRollback(mailbox);
  };
  const rollbackUnknownStartedAgent = async (
    context: ExtensionContext,
    label: string,
    mailbox: string,
  ): Promise<void> => {
    let state: ManagedAgentState | undefined;
    try {
      state = readAgentState(mailbox);
      if (state && isFreshTerminalScope(state.workspaceId))
        throw new Error("Herdr TUI cannot roll back this execution");
    } catch (error) {
      throw new Error(
        `Agent disappeared with malformed mailbox state; retaining cleanup resources: ${String(error)}`,
      );
    }
    const live = state
      ? (await listHerdrAgents(pi, context)).agents.find(
          (item) =>
            item.workspace_id === state.workspaceId &&
            item.pane_id === state.paneId &&
            herdrAliasMatchesIfReported(
              item,
              herdrAgentAlias(state.workspaceId, state.agentLabel, state.runId),
            ) &&
            herdrSessionsMatch(item, expectedSession(state.piSessionId, state.piSessionFile)),
        )
      : undefined;
    if (!state) {
      removeMailboxAfterRollback(mailbox);
      return;
    }
    if (!live)
      throw new Error(
        "Agent disappeared after Herdr failure while its mailbox still proves an owned pane; retaining cleanup resources",
      );
    const session = sessionIdentity(live.agent_session);
    const agent = {
      workspace_id: live.workspace_id,
      pane_id: live.pane_id,
      tab_id: live.tab_id,
      cwd: live.cwd,
      pi_session_id: session?.kind === "id" ? session.value : undefined,
      pi_session_path: session?.kind === "path" ? session.value : undefined,
      agent_session: live.agent_session,
      label,
    };
    if (state.ownerSessionId !== context.sessionManager.getSessionId())
      throw new Error("Agent Herdr failure belongs to another owner session");
    const runtime: Runtime = {
      label,
      herdrAgent: herdrAgentAlias(agent.workspace_id, label, state.runId),
      workspaceId: agent.workspace_id,
      paneId: agent.pane_id,
      cwd: agent.cwd,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      mailboxPath: mailbox,
      piSessionId: state.piSessionId,
      piSessionFile: state.piSessionFile,
      agentDefinition: stateAgentDefinition(state),
    };
    validateIdentity(runtime, state, agent);
    const expectedAlias = herdrAgentAlias(state.workspaceId, state.agentLabel, state.runId);
    await stopHerdrAgentPreservingPane(pi, context, expectedAlias, {
      paneId: runtime.paneId,
      workspaceId: runtime.workspaceId,
      cwd: runtime.cwd,
      session: expectedSession(runtime.piSessionId, runtime.piSessionFile),
    });
    const after = await listHerdrAgents(pi, context);
    if (
      after.agents.some(
        (agent) =>
          agent.workspace_id === state.workspaceId &&
          agent.pane_id === state.paneId &&
          herdrAliasMatchesIfReported(agent, expectedAlias),
      )
    )
      throw new Error("Agent ownership remained uncertain after internal failure");
    removeMailboxAfterRollback(mailbox);
  };
  const hasDurableResult = (
    mailbox: string,
    state: ManagedAgentState,
    except?: string,
  ): boolean => {
    try {
      return [
        state.completedRequestId,
        state.activeRequestId,
        readUnacknowledgedRequest(mailbox, state)?.requestId,
      ]
        .filter((id): id is string => !!id && id !== except)
        .some((id) => readResult(mailbox, id) !== undefined);
    } catch {
      return true;
    }
  };
  const runtimeForListedAgent = (
    agent: any,
    state: ManagedAgentState,
    cached?: Runtime,
    allowTranscriptFallback = true,
    refreshCached = true,
  ): Runtime => {
    const useCached = cached !== undefined && runtimeIdentityMatches(cached, state, agent);
    const agentDefinition = agentDefinitionForRuntime(
      agent,
      state,
      cached,
      allowTranscriptFallback,
    );
    const runtime =
      (useCached ? cached : undefined) ??
      ({
        label: agent.label,
        herdrAgent: herdrAgentAlias(agent.workspace_id, agent.label, state.runId),
        workspaceId: agent.workspace_id,
        paneId: agent.pane_id,
        cwd: agent.cwd,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        rootSessionId: state.rootSessionId,
        mailboxPath: agentMailboxPath(agent.workspace_id, agent.label),
        piSessionId: state.piSessionId,
        piSessionFile: state.piSessionFile,
        activeRequestId: state.activeRequestId,
        completedRequestId: state.completedRequestId,
        agentDefinition,
      } satisfies Runtime);
    if (useCached && !refreshCached) {
      runtime.agentDefinition = agentDefinition;
      return runtime;
    }
    Object.assign(runtime, {
      herdrAgent: herdrAgentAlias(agent.workspace_id, agent.label, state.runId),
      workspaceId: agent.workspace_id,
      paneId: agent.pane_id,
      cwd: agent.cwd,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      rootSessionId: state.rootSessionId,
      mailboxPath: agentMailboxPath(agent.workspace_id, agent.label),
      piSessionId: state.piSessionId,
      piSessionFile: state.piSessionFile,
      activeRequestId: state.activeRequestId,
      completedRequestId: state.completedRequestId,
      agentDefinition,
    });
    return runtime;
  };
  const resolveRuntime = async (
    context: ExtensionContext,
    agentLabel: string,
    operation: "steer" | "interrupt" | "reply" | "inspect",
    signal?: AbortSignal,
  ): Promise<{
    runtime: Runtime;
    agent: any;
    assignmentRequestId: string | undefined;
    controlState: ManagedAgentControlState;
  }> => {
    const snapshot = await snapshots(context, signal);
    const matches = snapshot.agents.filter(({ listed }) => listed.label === agentLabel);
    if (!matches.length)
      fail("target_not_found", "No exact Herdr agent identity matched", operation);
    if (matches.length > 1)
      fail("target_ambiguous", "The agent identity matched multiple live agents", operation);
    const { listed: agent } = matches[0]!;
    const state = agent.label
      ? readAgentState(agentMailboxPath(agent.workspace_id, agent.label))
      : undefined;
    if (execution.kind !== "tui" || !state || isFreshTerminalScope(state.workspaceId))
      fail("target_not_found", "No valid managed state matched the agent", operation);
    if (state.ownerSessionId !== context.sessionManager.getSessionId())
      fail("target_not_found", "Agent belongs to another owner session", operation);
    if (
      (operation === "steer" || operation === "interrupt") &&
      state.activeRequestId !== agent.active_request_id
    )
      fail("agent_busy", "Agent assignment changed during control resolution", operation);
    let cached = runtimes.get(agent.label);
    if (cached && !runtimeIdentityMatches(cached, state, agent)) {
      invalidateRuntime(agent.label);
      cached = undefined;
    }
    if (cached?.activeRequestId && cached.activeRequestId !== state.activeRequestId)
      stopResultWatcher(cached, cached.activeRequestId);
    if (cached?.completedRequestId && cached.completedRequestId !== state.completedRequestId)
      stopResultWatcher(cached, cached.completedRequestId);
    const runtime = runtimeForListedAgent(agent, state, cached, true);
    runtimes.set(runtime.label, runtime);
    if (!runtimeIdentityMatches(runtime, state, agent))
      fail("target_not_found", "Agent identity does not match managed state", "identity");
    await execution.terminal.verifyLive(context, runtime, signal);
    return {
      runtime,
      agent,
      assignmentRequestId: state.activeRequestId,
      controlState: agent.state,
    };
  };
  const assertUniqueCoreMailbox = (
    runtime: Pick<
      Runtime,
      | "ownerSessionId"
      | "label"
      | "piSessionId"
      | "piSessionFile"
      | "workspaceId"
      | "paneId"
      | "runId"
      | "mailboxPath"
    >,
    inventory = scanAgentStates(),
  ) => {
    const matches = inventory.states.filter(
      ({ state }) =>
        (state.ownerSessionId === runtime.ownerSessionId && state.agentLabel === runtime.label) ||
        state.piSessionId === runtime.piSessionId ||
        state.piSessionFile === runtime.piSessionFile ||
        (state.workspaceId === runtime.workspaceId &&
          (state.paneId === runtime.paneId || state.runId === runtime.runId)),
    );
    if (
      inventory.issues.length ||
      matches.length !== 1 ||
      matches[0]?.path !== runtime.mailboxPath ||
      runtime.mailboxPath !== agentMailboxPath(runtime.workspaceId, runtime.label)
    )
      fail("target_ambiguous", "Core Agent mailbox identity is not unique", "integration");
    return matches[0]!.state;
  };
  const assertSteeringAssignment = (
    runtime: Runtime,
    current: ManagedAgentState,
    requestId?: string,
  ) => {
    if (
      !requestId ||
      current.activeRequestId !== requestId ||
      current.resultError ||
      current.lastAck?.requestId !== requestId ||
      !current.lastAck.accepted ||
      current.pendingAskId ||
      current.pendingInterrupt ||
      pendingResultExists(runtime.mailboxPath, current.activeRequestId) ||
      pendingResultExists(runtime.mailboxPath, current.completedRequestId) ||
      readUnacknowledgedRequest(runtime.mailboxPath, current)
    )
      fail("agent_busy", "Core Agent assignment is not accepting steering", "steer");
  };
  const verifyCoreSteeringTarget = async (
    context: ExtensionContext,
    label: string,
    signal?: AbortSignal,
  ) => {
    const owner = coreTerminal?.owner();
    const runtime = runtimes.get(label);
    const generation = options.rootDelegationGeneration?.();
    if (generation && (generation.role !== "lead" || generation.sessionKind !== "ordinary"))
      fail("target_not_found", "Core steering requires an ordinary Lead", "steer");
    if (
      !active ||
      !owner?.liveRecovery ||
      !runtime?.recoveredLive ||
      runtime.ownerSessionId !== context.sessionManager.getSessionId() ||
      options.rootAgentAdmissionBlocked?.()
    )
      fail("target_not_found", "No exact recovered live Core Agent is available", "steer");
    const child = await verifyFreshAssignment(runtime, context);
    await child.verifyLive(signal);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (
        !active ||
        sessionAbortController?.signal.aborted ||
        (generation &&
          !sameRootDelegationGeneration(generation, options.rootDelegationGeneration?.())) ||
        coreTerminal?.owner() !== owner ||
        runtimes.get(label) !== runtime ||
        runtime.ownerSessionId !== context.sessionManager.getSessionId() ||
        options.rootAgentAdmissionBlocked?.()
      )
        fail("target_not_found", "Core steering authority changed", "steer");
      if (runtime.steeringUncertain)
        fail(
          "agent_busy",
          "Steering outcome is indeterminate for request " + runtime.steeringUncertain,
          "steer",
        );
      const current = assertUniqueCoreMailbox(runtime);
      if (
        !sameIdentity(current, recordDependencies.runtimeIdentityState(runtime)) ||
        current.piSessionFile !== runtime.piSessionFile ||
        current.cwd !== runtime.cwd ||
        current.agentDefinition !== runtime.agentDefinition ||
        !current.build ||
        !sameRuntimeBuild(current.build, options.build)
      )
        fail("target_not_found", "Core Agent mailbox identity changed", "steer");
      const startup = readAgentStartupOutcome(runtime.mailboxPath);
      if (startup?.status !== "ready")
        fail("target_not_found", "Core Agent startup evidence is unavailable", "steer");
      child.verifyStartup(startup);
      assertSteeringAssignment(runtime, current, runtime.activeRequestId);
    };
    assertCurrent();
    return { runtime, child, assertCurrent, authority: owner.liveRecovery };
  };
  type LaunchProof =
    | { kind: "tui"; identity: ReturnType<HerdrTuiAgentExecution["verifyLaunch"]> }
    | { kind: "core"; owner: FreshTerminalOwner; binding: ExitVerifiedExecution };
  const submit = async (
    runtime: Runtime,
    kind: "task" | "steer" | "interrupt" | "reply",
    text: string,
    context: ExtensionContext,
    signal?: AbortSignal,
    askId?: string,
    createdAt = Date.now(),
    requestId = randomUUID(),
    operation = kind === "task" ? "delegate" : kind,
    resultBindings: readonly ResultBinding[] = [],
    submitOptions: {
      waitForLock?: boolean;
      controlAssignmentRequestId?: string;
      launch?: LaunchProof;
      beforeWrite?: (publish: () => void) => Promise<void> | void;
      evidence?: {
        projectAssignmentId?: string;
        taskEvidenceId?: string;
        evidenceAssignmentId?: string;
        requiredEvidence: readonly RequiredEvidence[];
        inheritedEvidence?: readonly RequiredEvidence[];
        localEvidence?: readonly RequiredEvidence[];
        currentEvidenceIds?: readonly string[];
      };
    } = {},
  ): Promise<string> => {
    if (!text.trim()) fail("invalid_request", "Message must not be empty", operation);
    if (kind === "reply" && !askId)
      fail("invalid_request", "Reply request is missing its ask ID", operation);
    const request: RequestRecord = {
      version: 5,
      build: options.build,
      runId: runtime.runId,
      requestId,
      ownerSessionId: runtime.ownerSessionId,
      workspaceId: runtime.workspaceId,
      agentLabel: runtime.label,
      paneId: runtime.paneId,
      kind,
      ...(kind === "reply" ? { askId } : {}),
      text,
      ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
      ...(submitOptions.evidence ? requestEvidenceFields(submitOptions.evidence) : {}),
      createdAt,
    };
    const limits = readConfig();
    const bytes = mailboxRecordBytes(request);
    if (bytes > limits.mailboxPayloadLimitBytes)
      fail(
        "invalid_request",
        `Mailbox payload is ${bytes} bytes; configured limit is ${limits.mailboxPayloadLimitBytes} bytes`,
        operation,
      );
    if (isFreshTerminalScope(runtime.workspaceId) !== !!coreTerminal)
      fail(
        "target_not_found",
        "Managed workspace does not match the terminal execution mode",
        operation,
      );
    if (execution.kind === "tui") await execution.terminal.verifyLive(context, runtime, signal);
    const release = submitOptions.waitForLock
      ? await acquireAssignmentLock(runtime.mailboxPath, signal, operation, runtime.label)
      : claimAssignmentLock(runtime.mailboxPath, operation, {
          label: runtime.label,
          paneId: runtime.paneId,
        });
    try {
      signal?.throwIfAborted();
      const current = readAgentState(runtime.mailboxPath);
      if (!current) fail("target_not_found", "Agent mailbox state is unavailable", operation);
      if (
        !sameIdentity(current, {
          version: current.version,
          build: options.build,
          runId: runtime.runId,
          ownerSessionId: runtime.ownerSessionId,
          workspaceId: runtime.workspaceId,
          agentLabel: runtime.label,
          paneId: runtime.paneId,
          rootSessionId: runtime.rootSessionId,
          piSessionId: runtime.piSessionId ?? "",
          piSessionFile: runtime.piSessionFile,
          cwd: runtime.cwd,
          updatedAt: current.updatedAt,
        })
      )
        fail("target_not_found", "Agent identity does not match managed state", operation);
      requireCompatibleBuild(
        options.build,
        current.build,
        operation,
        `Agent ${current.agentLabel}`,
      );
      const { launch } = submitOptions;
      if (launch?.kind === "tui") {
        if (current.terminalId !== undefined || current.launchShellPid !== undefined)
          fail("target_ambiguous", "Agent already has unexpected launch identity", operation);
        writeAgentState(runtime.mailboxPath, {
          ...current,
          ...launch.identity,
          updatedAt: Date.now(),
        });
      }
      if (kind === "steer" || kind === "interrupt") {
        if (
          !current.activeRequestId ||
          current.activeRequestId !== submitOptions.controlAssignmentRequestId ||
          current.resultError ||
          pendingResultExists(runtime.mailboxPath, current.activeRequestId) ||
          pendingResultExists(runtime.mailboxPath, current.completedRequestId)
        )
          fail("agent_busy", "Agent assignment changed or is settling", operation);
        if (current.pendingAskId)
          fail("agent_busy", "Agent is waiting for an owner reply", operation);
        if (current.pendingInterrupt)
          fail("agent_busy", "Agent interruption recovery is still pending", operation, {
            nextAction:
              "Use list_agents to review recovery and available tools; do not submit another control request.",
          });
        if (readUnacknowledgedRequest(runtime.mailboxPath, current))
          fail("agent_busy", "Agent has an unacknowledged control request", operation, {
            nextAction: "Resolve the exact pending control request before sending another.",
          });
      }
      const previousAck = coreTerminal && kind === "steer" ? current.steeringAck : current.lastAck;
      if (previousAck && previousAck.requestId !== current.pendingInterrupt?.requestId) {
        try {
          removeRequest(runtime.mailboxPath, previousAck.requestId);
          if (runtime.cleanupError?.startsWith("Acknowledged request could not be removed:"))
            runtime.cleanupError = undefined;
        } catch (error) {
          const message = `Acknowledged request could not be removed: ${String(error)}`;
          runtime.cleanupError = message;
          options.appendError(context, "pi_herdsman_cleanup_error", error);
          fail("internal_failure", message, operation);
        }
      }
      let requestWritten = false;
      const publish = () => {
        if (requestWritten) fail("internal_failure", "Request was already published", operation);
        if (coreTerminal) signal?.throwIfAborted();
        if (launch?.kind === "core" && (!active || coreTerminal?.owner() !== launch.owner))
          fail("invalid_request", "Core launch owner changed before publication", operation);
        writeRequest(runtime.mailboxPath, request);
        requestWritten = true;
        options.afterRequestPublishedForTest?.(runtime.mailboxPath, request);
      };
      if (coreTerminal && kind === "steer") {
        const target = await verifyCoreSteeringTarget(context, runtime.label, signal);
        target.authority.withAuthority(() => {
          target.assertCurrent();
          if (
            target.runtime !== runtime ||
            runtime.activeRequestId !== submitOptions.controlAssignmentRequestId
          )
            fail("agent_busy", "Core Agent assignment changed", operation);
          if (!target.child.assertLiveGeneration)
            fail(
              "target_not_found",
              "Core Agent generation cannot be checked at publication",
              operation,
            );
          target.child.assertLiveGeneration();
          runtime.steeringUncertain = requestId;
          publish();
        });
        if (!requestWritten)
          fail(
            "internal_failure",
            "Core steering was not published under current authority",
            operation,
          );
      } else {
        if (coreTerminal) {
          const child = await verifyFreshAssignment(runtime, context);
          await child.verifyLive(signal);
        }
        // Native verification is asynchronous; the authority-locked write must stay synchronous.
        await submitOptions.beforeWrite?.(publish);
        if (!requestWritten) publish();
      }
    } catch (error) {
      if (runtime.steeringUncertain === requestId)
        fail(
          "internal_failure",
          "Steering publication is indeterminate for request " + requestId,
          operation,
        );
      if (String(error).toLowerCase().includes("too large"))
        fail("invalid_request", "Request exceeds the mailbox size limit", operation);
      if (error instanceof OperationError) throw error;
      fail("internal_failure", String(error), operation);
    } finally {
      release();
    }
    const acceptedInterrupt = (state: ManagedAgentState): boolean =>
      kind === "interrupt" &&
      state.pendingInterrupt?.requestId === requestId &&
      state.pendingInterrupt.assignmentRequestId === submitOptions.controlAssignmentRequestId;
    const acknowledgement = (state: ManagedAgentState) =>
      coreTerminal && kind === "steer" ? state.steeringAck : state.lastAck;
    let acknowledgementObserved = false;
    options.onChanged();
    try {
      let state: ManagedAgentState;
      try {
        state = await waitForState(
          runtime.mailboxPath,
          (candidate) =>
            acknowledgement(candidate)?.requestId === requestId || acceptedInterrupt(candidate),
          { timeoutMs: 5000, signal },
        );
      } catch (error) {
        if (coreTerminal && kind === "steer")
          fail(
            "internal_failure",
            "Steering outcome is indeterminate for request " + requestId,
            operation,
          );
        if (kind === "interrupt") {
          let current: ManagedAgentState | undefined;
          try {
            current = readAgentState(runtime.mailboxPath);
          } catch {
            // Unreadable state cannot prove either acceptance or non-delivery.
          }
          if (current && (current.lastAck?.requestId === requestId || acceptedInterrupt(current)))
            state = current;
          else
            fail(
              "internal_failure",
              "Interruption outcome is indeterminate for request " +
                requestId +
                "; do not submit another interrupt",
              operation,
              {
                nextAction:
                  "Refresh list_agents to reconcile the exact request. An acknowledgement timeout does not prove non-delivery.",
              },
            );
        } else if (
          kind === "steer" &&
          ["TimeoutError", "AbortError"].includes((error as Error)?.name)
        ) {
          const reconcileRelease = tryClaimAssignmentLock(runtime.mailboxPath);
          if (!reconcileRelease)
            fail(
              "internal_failure",
              "Steering outcome is indeterminate; the assignment lock is occupied",
              operation,
            );
          try {
            const current = readAgentState(runtime.mailboxPath);
            if (
              !current ||
              !sameIdentity(current, {
                version: current.version,
                build: options.build,
                runId: runtime.runId,
                ownerSessionId: runtime.ownerSessionId,
                workspaceId: runtime.workspaceId,
                agentLabel: runtime.label,
                paneId: runtime.paneId,
                rootSessionId: runtime.rootSessionId,
                piSessionId: runtime.piSessionId ?? "",
                piSessionFile: runtime.piSessionFile,
                cwd: runtime.cwd,
                updatedAt: current.updatedAt,
              })
            )
              fail(
                "internal_failure",
                "Steering outcome is indeterminate; agent identity changed",
                operation,
              );
            if (current.lastAck?.requestId === requestId) state = current;
            else {
              const pending = readRequest(runtime.mailboxPath, requestId);
              if (!pending || !isDeepStrictEqual(pending, request))
                fail(
                  "internal_failure",
                  "Steering outcome is indeterminate; the exact request is no longer present",
                  operation,
                );
              removeRequest(runtime.mailboxPath, requestId);
              fail(
                "agent_busy",
                "Steering request was cancelled before receiver acknowledgement",
                operation,
                {
                  nextAction:
                    "The instruction was not confirmed; refresh list_agents before deciding whether to steer again.",
                },
              );
            }
          } finally {
            reconcileRelease();
          }
        } else throw error;
      }
      if (acknowledgement(state)?.requestId !== requestId && !acceptedInterrupt(state))
        fail("internal_failure", "Agent acknowledgement identity did not match", operation);
      if (kind === "interrupt" || (coreTerminal && kind === "steer"))
        requireCompatibleBuild(options.build, state.build, operation, "Agent " + state.agentLabel);
      if (
        coreTerminal &&
        kind === "steer" &&
        (state.activeRequestId ?? state.completedRequestId) !==
          submitOptions.controlAssignmentRequestId
      )
        fail("internal_failure", "Steering acknowledgement assignment did not match", operation);
      const observedAck = acknowledgement(state);
      const ack = observedAck?.requestId === requestId ? observedAck : undefined;
      if (
        !sameIdentity(state, {
          version: state.version,
          build: options.build,
          runId: runtime.runId,
          ownerSessionId: runtime.ownerSessionId,
          workspaceId: runtime.workspaceId,
          agentLabel: runtime.label,
          paneId: runtime.paneId,
          rootSessionId: runtime.rootSessionId,
          piSessionId: runtime.piSessionId ?? "",
          piSessionFile: runtime.piSessionFile,
          cwd: runtime.cwd,
          updatedAt: state.updatedAt,
        })
      ) {
        const error = new Error("Acknowledged request identity changed after acknowledgement");
        runtime.cleanupError = error.message;
        options.appendError(context, "pi_herdsman_cleanup_error", error);
        fail("target_not_found", error.message, operation);
      }
      acknowledgementObserved = true;
      if (runtime.steeringUncertain === requestId) runtime.steeringUncertain = undefined;
      if (ack && !ack.accepted && !acceptedInterrupt(state)) {
        const category =
          ack.code === "busy" || ack.code === "idle"
            ? "agent_busy"
            : ack.code === "ambiguous"
              ? "target_ambiguous"
              : ack.code === "invalid"
                ? "invalid_request"
                : ack.code === "identity"
                  ? "target_not_found"
                  : ack.code === "incompatible"
                    ? "incompatible_build"
                    : "internal_failure";
        fail(category, ack.message ?? "Agent rejected request", operation);
      }
      if (kind === "task") {
        runtime.activeRequestId = requestId;
        runtime.task = text;
        runtime.startedAt = Date.now();
        runtime.contextPercent = undefined;
        watchResult(runtime, context, coreTerminal ? sessionAbortController?.signal : signal);
        if (!coreTerminal && runtime.activeRequestId === requestId) {
          watchAsk(runtime, context, signal);
          watchOwnerMessages(runtime, context, signal);
        }
      }
      return requestId;
    } finally {
      if (acknowledgementObserved) {
        try {
          const cleanupRelease = tryClaimAssignmentLock(runtime.mailboxPath);
          if (cleanupRelease) {
            try {
              const current = readAgentState(runtime.mailboxPath);
              if (
                current &&
                sameIdentity(current, {
                  version: current.version,
                  build: options.build,
                  runId: runtime.runId,
                  ownerSessionId: runtime.ownerSessionId,
                  workspaceId: runtime.workspaceId,
                  agentLabel: runtime.label,
                  paneId: runtime.paneId,
                  rootSessionId: runtime.rootSessionId,
                  piSessionId: runtime.piSessionId ?? "",
                  piSessionFile: runtime.piSessionFile,
                  cwd: runtime.cwd,
                  updatedAt: current.updatedAt,
                }) &&
                acknowledgement(current)?.requestId === requestId &&
                current.pendingInterrupt?.requestId !== requestId
              ) {
                removeRequest(runtime.mailboxPath, requestId);
                if (runtime.cleanupError?.startsWith("Acknowledged request could not be removed:"))
                  runtime.cleanupError = undefined;
              }
            } finally {
              cleanupRelease();
            }
          }
        } catch (error) {
          const message = `Acknowledged request could not be removed: ${String(error)}`;
          runtime.cleanupError = message;
          try {
            options.appendError(context, "pi_herdsman_cleanup_error", error);
          } catch {
            // Cleanup reporting must not override the acknowledged outcome.
          }
        }
      }
    }
  };
  const controlAction = async (
    context: ExtensionContext,
    params: Extract<Params, { action: "steer" | "interrupt" | "reply" | "inspect" }>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const resolved =
      coreTerminal && params.action === "steer"
        ? await verifyCoreSteeringTarget(context, params.agent, signal).then(({ runtime }) => ({
            runtime,
            agent: { steerable: true },
            assignmentRequestId: runtime.activeRequestId,
            controlState: "working" as const,
          }))
        : await resolveRuntime(context, params.agent, params.action, signal);
    const { runtime, agent, assignmentRequestId, controlState } = resolved;
    if (params.action === "inspect") {
      const snapshot = await inspectHerdrAgent(
        pi,
        context,
        {
          workspaceId: runtime.workspaceId,
          paneId: runtime.paneId,
          piSessionId: runtime.piSessionId!,
          piSessionFile: runtime.piSessionFile,
        },
        signal,
        (candidate) => {
          const current = readAgentState(runtime.mailboxPath);
          return (
            !!current &&
            sameIdentity(current, {
              version: current.version,
              build: options.build,
              runId: runtime.runId,
              ownerSessionId: runtime.ownerSessionId,
              workspaceId: runtime.workspaceId,
              agentLabel: runtime.label,
              paneId: runtime.paneId,
              rootSessionId: runtime.rootSessionId,
              piSessionId: runtime.piSessionId!,
              piSessionFile: runtime.piSessionFile,
              cwd: runtime.cwd,
              updatedAt: current.updatedAt,
            }) &&
            candidate.workspace_id === runtime.workspaceId &&
            candidate.pane_id === runtime.paneId
          );
        },
      );
      return {
        ok: true,
        action: "inspect",
        agent: runtime.label,
        presentation_agent_definition: runtime.agentDefinition,
        session_id: runtime.piSessionId,
        pane_id: runtime.paneId,
        captured_at: snapshot.capturedAt,
        recent_output_truncated: snapshot.recentOutputTruncated,
        ...(snapshot.recentOutput ? { recent_output: snapshot.recentOutput } : {}),
        ...(snapshot.process ? { process: snapshot.process } : {}),
      };
    }
    const operation = params.action;
    const fallbackToSteer =
      operation === "interrupt" && controlState === "blocked" && agent.steerable === true;
    const kind = fallbackToSteer ? "steer" : operation;
    if (kind === "steer" && agent.steerable !== true) {
      const current = readAgentState(runtime.mailboxPath);
      const pendingRequest = current
        ? readUnacknowledgedRequest(runtime.mailboxPath, current)
        : undefined;
      const nextAction = current?.pendingAskId
        ? "Answer the pending await_owner question with reply_agent."
        : controlState === "settling" || current?.pendingInterrupt || pendingRequest
          ? "Allow the current control or completion transition to finish."
          : controlState === "unknown"
            ? "Diagnose or recover the exact managed session before steering."
            : "Refresh list_agents after the underlying state changes and use steer_agent only when available_tools includes it.";
      fail("agent_busy", `Agent is not currently accepting steering: ${controlState}`, "steer", {
        nextAction,
      });
    }
    if (kind === "steer" && !runtime.activeRequestId)
      fail("agent_busy", "Agent has no active assignment", operation);
    if (operation === "interrupt" && controlState !== "working" && !fallbackToSteer)
      fail(
        "agent_busy",
        `Agent has no interruptible active operation: ${controlState}`,
        "interrupt",
        {
          nextAction:
            "Use interrupt_agent only when available_tools includes it. Use steer_agent for non-preemptive assignment changes.",
        },
      );
    if (operation === "interrupt" && !runtime.activeRequestId)
      fail("agent_busy", "Agent has no active assignment", operation);
    let askId: string | undefined;
    let createdAt = Date.now();
    let requestId = randomUUID();
    if (operation === "reply") {
      const current = readAgentState(runtime.mailboxPath);
      askId = current?.pendingAskId;
      let ask: AskRecord | undefined;
      try {
        ask = current ? readPendingAsk(runtime.mailboxPath, current) : undefined;
      } catch (error) {
        fail("internal_failure", `Agent ask is malformed or oversized: ${String(error)}`, "reply");
      }
      if (!current?.activeRequestId || !askId || !ask)
        fail("agent_busy", "Agent is not waiting for an owner reply", "reply", {
          nextAction:
            "Use reply_agent only for an outstanding await_owner question; otherwise continue normal control or refresh with list_agents.",
        });
      if (
        ask.askId !== askId ||
        ask.requestId !== current.activeRequestId ||
        ask.runId !== current.runId ||
        ask.ownerSessionId !== current.ownerSessionId ||
        ask.workspaceId !== current.workspaceId ||
        ask.agentLabel !== current.agentLabel ||
        ask.paneId !== current.paneId ||
        ask.piSessionId !== current.piSessionId
      )
        fail("target_not_found", "Agent ask identity did not match", "reply");
      if (
        !sameIdentity(current, {
          version: current.version,
          build: options.build,
          runId: runtime.runId,
          ownerSessionId: runtime.ownerSessionId,
          workspaceId: runtime.workspaceId,
          agentLabel: runtime.label,
          paneId: runtime.paneId,
          rootSessionId: runtime.rootSessionId,
          piSessionId: runtime.piSessionId!,
          piSessionFile: runtime.piSessionFile,
          cwd: runtime.cwd,
          updatedAt: current.updatedAt,
        })
      )
        fail("target_not_found", "Agent identity changed before reply", "reply");
    }
    const limits = readConfig();
    const manager = coreTerminal
      ? undefined
      : await options.managerEvidence?.(context, params.files ?? []);
    const input = prepareMessageInput(
      params.message,
      resolveMessageFiles(context, params.files, operation, manager?.retained, manager?.roots),
      context.cwd,
      operation,
      operation === "reply" ? "Reply" : operation === "interrupt" ? "Interrupt" : "Steer",
      {
        inlineLimitBytes: limits.inlineAttachmentLimitBytes,
        mailboxLimitBytes: limits.mailboxPayloadLimitBytes,
        requireInline: true,
        fits: (text, resultBindings) =>
          mailboxRecordBytes({
            version: 5,
            build: options.build,
            runId: runtime.runId,
            requestId,
            ownerSessionId: runtime.ownerSessionId,
            workspaceId: runtime.workspaceId,
            agentLabel: runtime.label,
            paneId: runtime.paneId,
            kind,
            ...(kind === "reply" ? { askId } : {}),
            text,
            ...(resultBindings.length ? { resultBindings: [...resultBindings] } : {}),
            createdAt,
          }) <= limits.mailboxPayloadLimitBytes,
      },
    );
    const sentRequestId = await submit(
      runtime,
      kind,
      input.text,
      context,
      signal,
      askId,
      createdAt,
      requestId,
      operation,
      input.resultBindings,
      {
        controlAssignmentRequestId: assignmentRequestId,
        ...(manager ? { beforeWrite: (publish: () => void) => manager.revalidate(publish) } : {}),
      },
    );
    return {
      ok: true,
      action: operation,
      ...(fallbackToSteer
        ? {
            delivered_as: "steer",
            note: "Agent was waiting for child work. Message delivered via steering; nothing was interrupted.",
          }
        : {}),
      ...(kind === "interrupt" ? { recovery_pending: true } : {}),
      agent: runtime.label,
      presentation_agent_definition: runtime.agentDefinition,
      request_id: sentRequestId,
      ...(operation === "reply" ? { ask_id: askId } : {}),
      ...(operation === "reply" ? { assignment_request_id: runtime.activeRequestId } : {}),
      session_id: runtime.piSessionId,
      ...(operation !== "reply" ? { assignment_request_id: runtime.activeRequestId } : {}),
    };
  };
  const verifyCoreTranscriptTarget = async (
    context: ExtensionContext,
    agentLabel: string,
    signal?: AbortSignal,
  ) => {
    const runtime = runtimes.get(agentLabel);
    if (!active || !runtime || runtime.ownerSessionId !== context.sessionManager.getSessionId())
      fail("target_not_found", "No directly owned Core Agent matched", "transcript");
    const child = await verifyFreshAssignment(runtime, context);
    await child.verifyLive(signal);
    const state = readAgentState(runtime.mailboxPath);
    if (
      !active ||
      runtimes.get(agentLabel) !== runtime ||
      !state ||
      !sameIdentity(state, recordDependencies.runtimeIdentityState(runtime)) ||
      !persistedTranscriptReady(state)
    )
      fail("agent_busy", "Exact Core Agent transcript unavailable", "transcript");
    return { state, runtime };
  };
  const listAction = async (
    context: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const scope = options.scope;
    const core = coreTerminal
      ? projectPendingStarts(await controller.observeFreshAgentStatus(context), [
          ...pendingStarts.values(),
        ])
      : undefined;
    const snapshot = core ? undefined : await snapshots(context, signal);
    const visible = snapshot
      ? visibleAgentSnapshots(snapshot, scope, context.sessionManager.getSessionId())
      : [];
    const unknown =
      scope?.kind === "root"
        ? (snapshot?.stateIssues ?? []).map(({ diagnostic }) => ({
            state: "unknown",
            available_tools: [],
            managed: true,
            diagnostic,
          }))
        : [];
    const agents = snapshot
      ? visible.map((item) =>
          listRecord(
            { ...snapshot, visible },
            item,
            context.sessionManager.getSessionId(),
            scope,
            unknown.length > 0,
          ),
        )
      : await Promise.all(
          core!.agents.map(async ({ label, definition, state, parentLabel }) => {
            const availableTools: string[] = [];
            if (state !== "unknown" && state !== "done" && !parentLabel && runtimes.has(label)) {
              try {
                await verifyCoreTranscriptTarget(context, label, signal);
                availableTools.push("read_agent_transcript");
                if (pi.getActiveTools().includes("steer_agent")) {
                  await verifyCoreSteeringTarget(context, label, signal);
                  availableTools.push("steer_agent");
                }
              } catch {
                // An ineligible row remains visible without a transcript action.
              }
            }
            return {
              agent: label,
              agent_definition: definition,
              state,
              parent_label: parentLabel,
              available_tools: availableTools,
              managed: true,
            };
          }),
        );
    const definitions = scope
      ? visibleAgentCapabilities(
          await options.agentDefinitions(context),
          scope,
          options.rootDelegationPolicy?.() ?? new Set<string>(),
        )
      : [];
    const models = scope ? agentModelCatalog(context, readConfig()) : undefined;
    return {
      ok: true,
      agents: [...agents, ...unknown],
      ...(core?.unavailable ? { warning: "Some Agent status could not be verified" } : {}),
      agent_definitions: definitions,
      execution_inheritance: executionInheritance(context, pi.getThinkingLevel()),
      ...(models === undefined ? {} : { agent_models: models }),
    };
  };
  const closeAction = async (
    context: ExtensionContext,
    agentLabel: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const scope = options.scope;
    const snapshot = await snapshots(context, signal);
    const visible = visibleAgentSnapshots(snapshot, scope, context.sessionManager.getSessionId());
    const candidates = visible.filter(({ listed }) => listed.label === agentLabel);
    if (!candidates.length) fail("target_not_found", "No exact agent identity matched", "close");
    if (candidates.length > 1)
      fail("target_ambiguous", "Agent identity matched multiple live agents", "close");
    const candidate = candidates[0]!;
    const state = candidate.state;
    if (state.ownerSessionId !== context.sessionManager.getSessionId())
      fail("target_not_found", "Agent belongs to another owner session", "close");
    const warnings = new Map<string, string>();
    let descendantContinuationWarning: string | undefined;
    const closed: { state: ManagedAgentState; definition: string }[] = [];
    const report: StopReport = {
      onClosed: (outcome) => closed.push(outcome),
      onCleanupFailure: (label, message) => warnings.set(label, message),
    };
    try {
      await withQuiescedTree(
        context,
        state.piSessionId,
        state.workspaceId,
        async (heldLocks) => closeCascade(context, state, signal, undefined, report, heldLocks),
        signal,
      );
    } catch (error) {
      const failure = normalizeCloseFailure(error, {
        label: agentLabel,
        paneId: candidate.listed.pane_id,
      });
      const warning = [...warnings.values()].at(-1);
      if (warning)
        failure.detail.cleanup = {
          category: "internal_failure",
          message: warning,
          operation: "close",
        };
      if (failure.detail.category !== "agent_busy" && !warnings.size)
        options.appendError(context, "pi_herdsman_cleanup_error", failure);
      throw failure;
    }
    const descendants = closed.filter(
      ({ state: closedState }) => !sameIdentity(closedState, state),
    );
    if (descendants.length && options.persistClosedDescendants) {
      try {
        for (const warning of await options.persistClosedDescendants(context, descendants, state)) {
          descendantContinuationWarning = warning;
          break;
        }
      } catch {
        descendantContinuationWarning =
          "Descendant continuation proof could not be safely persisted";
      }
    }
    const ownerSessionId = context.sessionManager.getSessionId();
    const closedAssignment = !warnings.size
      ? acceptedCloseProof(context.sessionManager.getEntries(), ownerSessionId, {
          state,
          definition: candidate.agentDefinition,
        })
      : undefined;
    return {
      ok: true,
      action: "stop",
      agent: agentLabel,
      ...(closedAssignment ? { closed_assignment: closedAssignment } : {}),
      presentation_agent_definition: candidate.agentDefinition,
      ...(warnings.size === 1 ? { cleanup_error: [...warnings.values()][0] } : {}),
      ...(warnings.size > 1 ? { cleanup_errors: Object.fromEntries(warnings) } : {}),
      ...(descendantContinuationWarning
        ? { descendant_continuation_warning: descendantContinuationWarning }
        : {}),
    };
  };
  const transcriptAction = async (
    context: ExtensionContext,
    agentLabel: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (coreTerminal) {
      const { state, runtime } = await verifyCoreTranscriptTarget(context, agentLabel, signal);
      return readVerifiedTranscript(state, runtime.agentDefinition);
    }
    const scope = options.scope;
    const view = {
      ...(await snapshots(context, signal)),
      visible: [] as VisibleManagedAgentSnapshot[],
    };
    view.visible = visibleAgentSnapshots(view, scope, context.sessionManager.getSessionId());
    const candidates = view.visible.filter(({ listed }) => listed.label === agentLabel);
    if (!candidates.length)
      fail("target_not_found", "No exact agent identity matched", "transcript");
    if (candidates.length > 1)
      fail("target_ambiguous", "Agent identity matched multiple managed agents", "transcript");
    const candidate = candidates[0]!;
    const state = candidate.state;
    if (state.ownerSessionId !== context.sessionManager.getSessionId())
      fail("target_not_found", "Agent belongs to another owner session", "transcript");
    const unresolved = scope?.kind === "root" && view.stateIssues.length > 0;
    const actions = listedAgentRecord(
      view,
      candidate,
      context.sessionManager.getSessionId(),
      scope,
      unresolved,
      recordDependencies,
    ).available_tools as string[];
    if (!actions.includes("read_agent_transcript")) {
      if (candidate.presence.kind === "unknown")
        fail("target_ambiguous", "Agent transcript availability cannot be proved", "transcript");
      if (
        candidate.presence.kind === "live" &&
        !candidate.listed.recovery_only &&
        state.piSessionId &&
        state.piSessionFile
      )
        fail(
          "agent_busy",
          "Agent transcript is not available yet because Pi has not persisted this agent's session file",
          "transcript",
          {
            nextAction:
              "This is expected briefly after delegation. Do not poll or retry immediately; use read_agent_transcript later only when it is listed in available_tools and persisted transcript evidence is needed.",
          },
        );
      fail("agent_busy", "Agent transcript is not currently available", "transcript", {
        nextAction: "Use read_agent_transcript only when it is listed in available_tools.",
      });
    }
    return readVerifiedTranscript(state, candidate.agentDefinition);
  };
  const readVerifiedTranscript = (state: ManagedAgentState, definition: string) => {
    const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
    const result = options.readTranscript(state);
    let current: ManagedAgentState | undefined;
    try {
      current = readAgentState(mailbox);
    } catch (error) {
      fail(
        "internal_failure",
        `Agent mailbox state is malformed or oversized: ${String(error)}`,
        "transcript",
        { ids: { label: state.agentLabel, paneId: state.paneId } },
      );
    }
    if (!current || !sameIdentity(current, state))
      fail(
        "target_ambiguous",
        "Managed agent identity changed during transcript read",
        "transcript",
      );
    return {
      ok: true,
      action: "transcript",
      agent: state.agentLabel,
      presentation_agent_definition: definition,
      session_id: state.piSessionId,
      transcript: result.transcript,
      transcript_truncated: result.truncated,
    };
  };
  const normalizeCloseFailure = (
    error: unknown,
    ids: { label?: string; paneId?: string },
    details: Record<string, unknown> = {},
  ): OperationError =>
    error instanceof OperationError
      ? new OperationError({
          ...error.detail,
          operation: "close",
          ids: { ...ids, ...error.detail.ids },
          details: { ...error.detail.details, ...details },
        })
      : new OperationError({
          category: "internal_failure",
          message: String(error),
          operation: "close",
          rollbackOccurred: false,
          retryAttempted: false,
          ids,
          details,
        });

  const persistedOwnerEntries = (parent: ManagedAgentState) => {
    const entries = readPersistedSessionEntries(
      parent,
      (file) => readFileSync(file, "utf8"),
      (file) => canonicalSessionPath(file) === file && statSync(file).isFile(),
    );
    const identity = sessionAgentIdentity(entries, parent.piSessionId);
    const latest = entries
      .filter(
        (entry) =>
          entry.type === "custom" && entry.customType === "pi-herdsman-agent-required-evidence",
      )
      .at(-1);
    const assignment =
      latest?.type === "custom" ? (latest.data as Record<string, unknown>) : undefined;
    if (
      !identity ||
      identity.label !== parent.agentLabel ||
      (parent.agentDefinition && identity.definition !== parent.agentDefinition) ||
      !assignment ||
      assignment.sessionId !== parent.piSessionId ||
      assignment.requestId !== (parent.activeRequestId ?? parent.completedRequestId) ||
      assignment.runId !== parent.runId ||
      assignment.ownerSessionId !== parent.ownerSessionId ||
      assignment.workspaceId !== parent.workspaceId ||
      assignment.agentLabel !== parent.agentLabel ||
      assignment.paneId !== parent.paneId
    )
      throw new Error("Saved direct owner identity changed before result cleanup");
    return entries;
  };

  const verifyCompletion = (
    context: ExtensionContext,
    state: ManagedAgentState,
    requestId: string,
    receiptOwner?: ManagedAgentState | "current",
  ) => {
    const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
    const current = readAgentState(mailbox);
    if (
      !current ||
      !sameIdentity(current, state) ||
      current.activeRequestId ||
      current.completedRequestId !== requestId ||
      current.resultError ||
      current.pendingInterrupt ||
      current.pendingAskId
    )
      throw new Error("Managed agent changed before result cleanup");
    const handoff = readUnacknowledgedRequest(mailbox, current);
    if (handoff && handoff.requestId !== requestId)
      throw new Error("Managed agent has newer mailbox work");
    if (
      readdirSync(mailbox).some(
        (name) => /^result-.*\.json$/.test(name) && name !== `result-${requestId}.json`,
      )
    )
      throw new Error("Managed agent has a conflicting durable result");
    const result = readResult(mailbox, requestId);
    if (
      result &&
      (!sameAgentLaunch(result, current) || result.rootSessionId !== current.rootSessionId)
    )
      throw new Error("Durable result identity changed before cleanup");
    const parent = receiptOwner === "current" ? undefined : receiptOwner;
    const entries = parent ? persistedOwnerEntries(parent) : context.sessionManager.getEntries();
    if ((parent?.piSessionId ?? context.sessionManager.getSessionId()) !== current.ownerSessionId)
      throw new Error("Direct owner changed before result cleanup");
    if (receiptOwner) {
      const expected = resultIdentity({ ...current, label: current.agentLabel }, requestId);
      const receipts = entries.filter(
        (entry) => agentResultDetails(entry)?.requestId === requestId,
      );
      const status = result?.status ?? agentResultDetails(receipts[0])?.status;
      if (
        !receipts.length ||
        (status !== "completed" && status !== "failed") ||
        receipts.some((entry) => !matchesResult(entry, { ...expected, status }))
      )
        throw new Error("Nested result has no matching direct-owner receipt");
    }
    if (!confirmedOwnerMessages(mailbox, current, entries))
      throw new Error("Owner notification receipt is still unconfirmed");
    return current;
  };

  const finalizeDeliveredRoot = async (
    context: ExtensionContext,
    state: ManagedAgentState,
    requestId: string,
    signal?: AbortSignal,
    assignmentLockHeld = false,
    receiptOwner?: ManagedAgentState | "current",
  ): Promise<void> => {
    if (isFreshTerminalScope(state.workspaceId))
      fail("target_ambiguous", "Herdr TUI cannot settle this execution", "cleanup");
    const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
    const release = assignmentLockHeld
      ? undefined
      : claimAssignmentLock(mailbox, "cleanup", {
          label: state.agentLabel,
          paneId: state.paneId,
        });
    try {
      const current = verifyCompletion(context, state, requestId, receiptOwner);
      const presence = managedAgentPresence(
        current,
        await herdrSessionSnapshot(pi, context, signal),
      );
      if (presence.kind === "unknown")
        throw new Error("Managed agent presence is unresolved during result cleanup");
      if (presence.kind === "live") {
        if (
          receiptOwner &&
          receiptOwner !== "current" &&
          (!current.build || !sameRuntimeBuild(current.build, options.build))
        )
          throw new Error("Nested live agent build changed before cleanup");
        const expected = {
          id: current.piSessionId,
          path: current.piSessionFile,
        };
        if (!matchesExpectedSession(presence.agent.agent_session, expected))
          throw new Error("Managed agent session changed during result cleanup");
        await closeHerdrPane(
          pi,
          context,
          herdrAgentAlias(current.workspaceId, current.agentLabel, current.runId),
          {
            paneId: current.paneId,
            workspaceId: current.workspaceId,
            cwd: current.cwd,
            session: expected,
            allowPostCompletionTransition: true,
          },
          signal,
        );
      }
      verifyCompletion(context, state, requestId, receiptOwner);
      removeResult(mailbox, requestId);
      verifyCompletion(context, state, requestId, receiptOwner);
      removeAgentMailbox(mailbox);
      const runtime = runtimes.get(state.agentLabel);
      if (runtime && sameIdentity(recordDependencies.runtimeIdentityState(runtime), state))
        invalidateRuntime(state.agentLabel);
    } finally {
      release?.();
    }
  };

  type StopReport = {
    onClosed?: (closed: { state: ManagedAgentState; definition: string }) => void;
    onCleanupFailure?: (label: string, message: string) => void;
  };
  const closeSnapshot = async (
    context: ExtensionContext,
    snapshot: ManagedAgentSnapshot,
    signal?: AbortSignal,
    report?: StopReport,
    assignmentLockHeld = false,
    preserveOwnerMessages = false,
  ): Promise<void> => {
    const state = snapshot.state;
    if (isFreshTerminalScope(state.workspaceId))
      fail("target_ambiguous", "Herdr TUI cannot close this execution", "close");
    const pending = pendingStarts.get(state.agentLabel);
    const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
    const release = assignmentLockHeld
      ? undefined
      : claimAssignmentLock(mailbox, "close", {
          label: state.agentLabel,
          paneId: state.paneId,
        });
    try {
      if (snapshot.presence.kind === "unknown")
        fail("target_ambiguous", "Managed agent presence cannot be proved safely", "close");
      let current = readAgentState(mailbox);
      if (!current || !sameIdentity(current, state))
        fail("target_ambiguous", "Managed agent changed before close", "close");
      const assertUnfinished = () => {
        if (!preserveOwnerMessages) return;
        const latest = readAgentState(mailbox);
        if (
          !latest ||
          !sameIdentity(latest, state) ||
          latest.completedRequestId ||
          latest.activeRequestId !== state.activeRequestId ||
          latest.resultError ||
          readOwnerMessages(mailbox).length
        )
          throw new Error("Descendant mailbox has unresolved work");
      };
      assertUnfinished();
      if (hasDurableResult(mailbox, current))
        fail(
          "target_ambiguous",
          "Managed agent has a durable result; close result delivery first",
          "close",
        );
      const inventory = await herdrSessionSnapshot(pi, context, signal);
      let presence = managedAgentPresence(current, inventory);
      const currentPaneId = current.paneId;
      const currentWorkspaceId = current.workspaceId;
      if (
        presence.kind === "unknown" &&
        current.terminalId &&
        current.launchShellPid !== undefined &&
        inventory.panes.some(
          (pane) => pane.pane_id === currentPaneId && pane.workspace_id === currentWorkspaceId,
        ) &&
        (await verifyRetainedHerdrPane(
          pi,
          context,
          {
            workspaceId: current.workspaceId,
            paneId: current.paneId,
            terminalId: current.terminalId,
            launchShellPid: current.launchShellPid,
            cwd: current.cwd,
            alias: herdrAgentAlias(current.workspaceId, current.agentLabel, current.runId),
            session: { id: current.piSessionId, path: current.piSessionFile },
          },
          signal,
        ))
      )
        presence = { kind: "lost", retainedPane: true };
      if (presence.kind === "unknown")
        fail("target_ambiguous", "Managed agent presence cannot be proved safely", "close");
      if (presence.kind === "live") {
        const agent = presence.agent;
        if (
          agent.workspace_id !== current.workspaceId ||
          agent.pane_id !== current.paneId ||
          (agent.cwd && !sameCwd(agent.cwd, current.cwd)) ||
          !matchesExpectedSession(agent.agent_session, {
            id: current.piSessionId,
            path: current.piSessionFile,
          })
        )
          fail("target_not_found", "Agent identity does not match managed state", "close");
        await closeHerdrPane(
          pi,
          context,
          herdrAgentAlias(current.workspaceId, current.agentLabel, current.runId),
          {
            paneId: current.paneId,
            workspaceId: current.workspaceId,
            cwd: current.cwd,
            session: { id: current.piSessionId, path: current.piSessionFile },
          },
          signal,
        );
        const after = readAgentState(mailbox);
        if (!after || !sameIdentity(after, current) || hasDurableResult(mailbox, after))
          fail("target_ambiguous", "Managed agent produced a durable result during close", "close");
      } else {
        current = readAgentState(mailbox);
        if (!current || !sameIdentity(current, state))
          fail("target_ambiguous", "Managed agent changed before close", "close");
        if (hasDurableResult(mailbox, current))
          fail(
            "target_ambiguous",
            "Managed agent has a durable result; close result delivery first",
            "close",
          );
        if (presence.kind === "lost" && presence.retainedPane) {
          if (
            current.terminalId !== state.terminalId ||
            current.launchShellPid !== state.launchShellPid ||
            !current.terminalId ||
            current.launchShellPid === undefined
          )
            fail(
              "target_ambiguous",
              "Original retained pane identity changed before close",
              "close",
            );
          await closeRetainedHerdrPane(
            pi,
            context,
            {
              workspaceId: current.workspaceId,
              paneId: current.paneId,
              terminalId: current.terminalId,
              launchShellPid: current.launchShellPid,
              cwd: current.cwd,
              alias: herdrAgentAlias(current.workspaceId, current.agentLabel, current.runId),
              session: { id: current.piSessionId, path: current.piSessionFile },
            },
            signal,
          );
          const after = readAgentState(mailbox);
          if (
            !after ||
            !sameIdentity(after, current) ||
            after.terminalId !== current.terminalId ||
            after.launchShellPid !== current.launchShellPid ||
            hasDurableResult(mailbox, after)
          )
            fail(
              "target_ambiguous",
              "Managed agent changed or produced a result during retained-pane close",
              "close",
            );
          current = after;
        }
      }
      try {
        assertUnfinished();
        removeAgentMailbox(mailbox);
      } catch (error) {
        const message = `Agent pane closed but mailbox cleanup failed: ${String(error)}`;
        const runtime = runtimes.get(state.agentLabel);
        if (runtime?.workspaceId === state.workspaceId) runtime.cleanupError = message;
        if (!report?.onCleanupFailure) throw error;
        options.appendError(context, "pi_herdsman_cleanup_error", error);
        report.onCleanupFailure(state.agentLabel, message);
        return;
      }
      const runtime = runtimes.get(state.agentLabel);
      if (
        pending?.requestId !== undefined &&
        pendingStarts.get(state.agentLabel) === pending &&
        runtime &&
        sameIdentity(recordDependencies.runtimeIdentityState(runtime), current) &&
        (runtime.activeRequestId === pending.requestId ||
          (current.lastAck?.accepted && current.lastAck.requestId === pending.requestId))
      )
        pendingStarts.delete(state.agentLabel);
      if (runtime && sameIdentity(recordDependencies.runtimeIdentityState(runtime), current))
        invalidateRuntime(state.agentLabel, state.workspaceId, true);
      report?.onClosed?.({
        state: current,
        definition: snapshot.agentDefinition,
      });
    } finally {
      release?.();
    }
  };
  const closeCascade = async (
    context: ExtensionContext,
    expected: ManagedAgentState,
    signal?: AbortSignal,
    deliveredRootResultId?: string,
    report?: StopReport,
    heldLocks?: ReadonlySet<string>,
  ): Promise<void> => {
    if (isFreshTerminalScope(expected.workspaceId))
      fail("target_ambiguous", "Herdr TUI cannot close this execution", "close");
    const lockKey = `${expected.workspaceId}\0${expected.piSessionId}`;
    const release = heldLocks?.has(lockKey)
      ? undefined
      : claimDelegationLock(expected.workspaceId, expected.piSessionId);
    const parentMailbox = agentMailboxPath(expected.workspaceId, expected.agentLabel);
    let parentRelease: (() => void) | undefined;
    try {
      parentRelease = claimAssignmentLock(parentMailbox, "close", {
        label: expected.agentLabel,
        paneId: expected.paneId,
      });
      const current = readAgentState(parentMailbox);
      if (!current || !sameIdentity(current, expected))
        fail("target_ambiguous", "Managed agent changed before close", "close");
      if (listAgentStateIssues().length)
        fail("target_ambiguous", "A managed mailbox has unresolved state", "close");
      const inventory = await herdrSessionSnapshot(pi, context, signal);
      const snapshot = await managedAgentSnapshots(
        pi,
        context,
        options.snapshotDependencies,
        signal,
        false,
        true,
        inventory,
      );
      if (!snapshot.agents.some(({ state }) => sameIdentity(state, current)))
        fail("target_ambiguous", "Managed agent changed before close", "close");
      const plan = managedAgentCascadePlanFromSnapshot(snapshot, current, sameIdentity);
      const tree = [plan.parent, ...plan.descendants];
      const parents = new Map(tree.map(({ state }) => [state.piSessionId, state]));
      const nestedResults = plan.descendants.some(({ state }) => state.completedRequestId);
      const receiptOwner = (item: ManagedAgentSnapshot): ManagedAgentState | "current" => {
        if (item === plan.parent) return "current";
        const parent = parents.get(item.state.ownerSessionId);
        if (!parent) throw new Error("Managed agent direct owner is unresolved");
        return parent;
      };
      const preflight = (remaining: readonly ManagedAgentSnapshot[]) => {
        if (!deliveredRootResultId || !nestedResults) {
          assertManagedAgentCascadeSafe(remaining, sameIdentity, deliveredRootResultId);
          return;
        }
        const root =
          options.scope?.kind === "managed-agent"
            ? options.managedAgentRootSessionId?.(context)
            : context.sessionManager.getSessionId();

        for (const item of remaining) {
          const { state } = item;
          if (!root || state.rootSessionId !== root || !heldLocks?.has(durableIdentityKey(state)))
            throw new Error("Delivered result subtree ownership is unresolved");
          const requestId = item === plan.parent ? deliveredRootResultId : state.completedRequestId;
          if (requestId) {
            if (
              item !== plan.parent &&
              item.presence.kind === "live" &&
              (!state.build || !sameRuntimeBuild(state.build, options.build))
            )
              throw new Error("Nested live agent build changed before cleanup");
            verifyCompletion(context, state, requestId, receiptOwner(item));
          } else if (
            state.resultError ||
            readOwnerMessages(agentMailboxPath(state.workspaceId, state.agentLabel)).length
          )
            throw new Error("Descendant mailbox has unresolved work");
          assertManagedAgentCascadeSafe([item], sameIdentity, requestId);
        }
      };
      preflight(tree);
      for (const [index, child] of plan.descendants.entries()) {
        if (index) preflight([plan.parent, ...plan.descendants.slice(index)]);
        try {
          if (deliveredRootResultId && child.state.completedRequestId)
            await finalizeDeliveredRoot(
              context,
              child.state,
              child.state.completedRequestId,
              signal,
              false,
              receiptOwner(child),
            );
          else
            await closeSnapshot(
              context,
              child,
              signal,
              report,
              false,
              deliveredRootResultId !== undefined,
            );
          if (readAgentState(agentMailboxPath(child.state.workspaceId, child.state.agentLabel)))
            fail("internal_failure", "Descendant mailbox cleanup is unresolved", "close", {
              ids: {
                label: child.state.agentLabel,
                paneId: child.state.paneId,
              },
            });
        } catch (error) {
          throw normalizeCloseFailure(
            error,
            { label: child.state.agentLabel, paneId: child.state.paneId },
            { parentLabel: current.agentLabel },
          );
        }
      }
      if (deliveredRootResultId) {
        await finalizeDeliveredRoot(
          context,
          current,
          deliveredRootResultId,
          signal,
          true,
          nestedResults ? receiptOwner(plan.parent) : undefined,
        );
        return;
      }
      const parentSnapshot = (await snapshots(context, signal, true)).agents.find(({ state }) =>
        sameIdentity(state, current),
      );
      if (!parentSnapshot) fail("target_not_found", "Parent agent changed before close", "close");
      await closeSnapshot(context, parentSnapshot, signal, report, true);
    } catch (error) {
      throw normalizeCloseFailure(
        error,
        { label: expected.agentLabel, paneId: expected.paneId },
        { parentLabel: expected.agentLabel },
      );
    } finally {
      parentRelease?.();
      release?.();
    }
  };

  const stopOwnedAgentsForSession = async (
    context: ExtensionContext,
    owner: string,
    workspaceId: string,
    signal?: AbortSignal,
    heldLocks?: ReadonlySet<string>,
  ): Promise<StopOwnedAgentsResult> => {
    const snapshot = await snapshots(context, signal, true);
    if (snapshot.stateIssues.length)
      throw new Error("Owned Agent mailbox state is unresolved; work was preserved");
    const visible = visibleAgentSnapshots(snapshot, { kind: "root" }, owner).filter(
      ({ state }) => state.workspaceId === workspaceId,
    );
    if (
      owner !== context.sessionManager.getSessionId() &&
      visible.some((agent) => agent.presence.kind === "unknown")
    )
      throw new Error("Owned Agent presence is ambiguous; Lead and work were preserved");
    const reportable = [...visible]
      .sort((a, b) => a.state.agentLabel.localeCompare(b.state.agentLabel))
      .filter(
        (agent) =>
          agent.presence.kind !== "unknown" &&
          (agent.presence.kind === "lost" || agent.listed.recovery_only !== true),
      );
    const targets = visible.filter(
      (agent) => agent.presence.kind !== "unknown" && agent.state.ownerSessionId === owner,
    );
    const discarded: string[] = [];
    for (const agent of reportable) {
      const mailbox = agentMailboxPath(agent.state.workspaceId, agent.state.agentLabel);
      if (agent.state.activeRequestId || unacknowledgedRequestExists(mailbox, agent.state))
        discarded.push(`${agent.state.agentLabel}: active assignment`);
      if (
        agent.state.completedRequestId &&
        (() => {
          try {
            return !!readResult(mailbox, agent.state.completedRequestId!);
          } catch {
            return true;
          }
        })()
      )
        discarded.push(`${agent.state.agentLabel}: pending result`);
    }
    const closed: { state: ManagedAgentState; definition: string }[] = [];
    const failures = new Map<string, { label: string; message: string }>();
    const recordFailure = (label: string, message: string) => {
      if (!failures.has(label)) failures.set(label, { label, message });
    };
    for (const target of targets) {
      let cleanupFailureReported = false;
      try {
        const fresh = await snapshots(context, signal, true);
        const matches = fresh.agents.filter(
          (candidate) =>
            candidate.state.workspaceId === target.state.workspaceId &&
            candidate.state.agentLabel === target.state.agentLabel,
        );
        if (matches.length !== 1)
          fail("target_not_found", "No exact agent identity matched", "close", {
            ids: {
              label: target.state.agentLabel,
              paneId: target.state.paneId,
            },
          });
        const current = matches[0]!.state;
        if (!sameIdentity(current, target.state))
          fail("target_not_found", "Agent identity changed after stop inventory", "close", {
            ids: { label: current.agentLabel, paneId: current.paneId },
          });
        if (current.ownerSessionId !== owner)
          fail("target_not_found", "Agent belongs to another owner session", "close", {
            ids: { label: current.agentLabel, paneId: current.paneId },
          });
        await closeCascade(
          context,
          current,
          signal,
          undefined,
          {
            onClosed: (outcome) => {
              if (!closed.some(({ state }) => sameIdentity(state, outcome.state)))
                closed.push(outcome);
            },
            onCleanupFailure: (label, message) => {
              cleanupFailureReported = true;
              recordFailure(label, message);
            },
          },
          heldLocks,
        );
      } catch (error) {
        const failure = normalizeCloseFailure(error, {
          label: target.state.agentLabel,
          paneId: target.state.paneId,
        });
        const label = failure.detail.ids?.label ?? target.state.agentLabel;
        recordFailure(label, failure.detail.message);
        if (label !== target.state.agentLabel)
          recordFailure(target.state.agentLabel, `not closed: ${failure.detail.message}`);
        if (!cleanupFailureReported)
          options.appendError(context, "pi_herdsman_cleanup_error", failure);
      }
    }
    const closedLabels = new Set(closed.map(({ state }) => state.agentLabel));
    for (const agent of reportable)
      if (!closedLabels.has(agent.state.agentLabel) && !failures.has(agent.state.agentLabel))
        recordFailure(agent.state.agentLabel, "not closed");
    options.onChanged();
    let finalSnapshot: ManagedAgentSnapshotCollection;
    try {
      finalSnapshot = await snapshots(context, signal, true);
    } catch (error) {
      return {
        complete: false,
        closures: closed,
        summary: `Stopped ${closed.length} agents; final observation failed: ${String(error)}`,
      };
    }
    const remaining = visibleAgentSnapshots(finalSnapshot, { kind: "root" }, owner).filter(
      ({ state }) => state.workspaceId === workspaceId,
    );
    const trustworthy =
      finalSnapshot.stateIssues.length === 0 &&
      !remaining.some(({ presence }) => presence.kind === "unknown");
    for (const agent of remaining)
      recordFailure(
        agent.state.agentLabel,
        agent.presence.kind === "unknown"
          ? "presence could not be verified"
          : "still present after stop",
      );
    if (!trustworthy && !failures.size)
      recordFailure("owned agents", "ownership state could not be verified");
    const complete = trustworthy && failures.size === 0 && remaining.length === 0;
    if (!targets.length)
      return {
        complete,
        summary: complete
          ? "No owned agents running."
          : `Owned Agent stop incomplete: ${[...failures.values()]
              .map(({ label, message }) => `${label}: ${message}`)
              .join("; ")}`,
        closures: closed,
      };
    const lines =
      closed.length === reportable.length && !failures.size
        ? [`Stopped ${closed.length} agents`]
        : [`Stopped ${closed.length} of ${reportable.length} agents`];
    lines.push(
      ...closed.map(({ state }) => `✓ ${state.agentLabel}`),
      ...[...failures.values()].map(({ label, message }) => `✗ ${label}: ${message}`),
    );
    if (discarded.length) lines.push("Discarded:", ...discarded.map((entry) => `  ${entry}`));
    return {
      complete,
      summary: lines.join("\n"),
      closures: closed,
    };
  };

  const stopResultWatcher = (runtime: Runtime, requestId?: string): void => {
    const id = requestId ?? runtime.activeRequestId ?? runtime.completedRequestId;
    if (!id) return;
    cancelResultRetry(resultDeliveryRetries, runtime, id);
    cancelResultRetry(resultCleanupRetries, runtime, id);
    const path = join(runtime.mailboxPath, `result-${id}.json`);
    resultWatchers.get(path)?.();
    resultWatchers.delete(path);
  };
  const stopAskWatcher = (runtime: Runtime): void => {
    const path = agentStatePath(runtime.mailboxPath);
    askWatchers.get(path)?.();
    askWatchers.delete(path);
  };
  const stopOwnerMessageWatcher = (runtime: Runtime): void => {
    ownerMessageWatchers.get(runtime.mailboxPath)?.();
    ownerMessageWatchers.delete(runtime.mailboxPath);
  };
  const invalidateRuntime = (
    label: string,
    workspaceId?: string,
    retireResultDiagnostics = false,
  ): void => {
    const runtime = runtimes.get(label);
    if (!runtime || (workspaceId !== undefined && runtime.workspaceId !== workspaceId)) return;
    stopResultWatcher(runtime);
    stopAskWatcher(runtime);
    stopOwnerMessageWatcher(runtime);
    for (const key of submittedOwnerMessages)
      if (key.startsWith(`${runtime.mailboxPath}:`)) submittedOwnerMessages.delete(key);
    cancelAskRetries(runtime);
    for (const requestId of [runtime.activeRequestId, runtime.completedRequestId]) {
      if (!requestId) continue;
      const key = resultKey(runtime, requestId);
      resultDeliveryEvidence.delete(key);
      resultDeliverySemanticRefs.delete(key);
    }
    runtime.startedAt = undefined;
    if (retireResultDiagnostics) retireResultReadFailures(runtime);
    runtimes.delete(label);
  };
  const watchResult = (
    runtime: Runtime,
    context: ExtensionContext,
    signal?: AbortSignal,
    requestId = runtime.activeRequestId,
  ): void => {
    if (!requestId) return;
    const filename = `result-${requestId}.json`;
    const path = join(runtime.mailboxPath, filename);
    stopResultWatcher(runtime, requestId);
    const check = () => {
      if (active && context.isIdle() && runtimes.get(runtime.label) === runtime)
        try {
          const result = readResult(runtime.mailboxPath, requestId);
          clearResultReadFailure(runtime, requestId);
          if (result) void deliverResult(runtime, context, result, signal);
        } catch (error) {
          reportResultReadFailure(runtime, requestId, error);
        }
    };
    const stop = observeMailbox(
      runtime.mailboxPath,
      (name) => name === filename,
      check,
      (error) => options.reportWatcherError(context, error),
    );
    resultWatchers.set(path, stop);
    check();
  };
  const watchAsk = (runtime: Runtime, context: ExtensionContext, signal?: AbortSignal): void => {
    const path = agentStatePath(runtime.mailboxPath);
    stopAskWatcher(runtime);
    const check = () => {
      if (!active || runtimes.get(runtime.label) !== runtime) return;
      if (!context.isIdle()) return;
      try {
        deliverPendingAsk(runtime, context, signal);
      } catch (error) {
        if (error instanceof OperationError && error.detail.category === "incompatible_build")
          return;
        options.reportWatcherError(context, error);
      }
    };
    const stop = observeMailbox(
      runtime.mailboxPath,
      (name) => name === "state.json" || name === "ask.json",
      check,
      (error) => options.reportWatcherError(context, error),
    );
    askWatchers.set(path, stop);
    check();
  };
  const watchOwnerMessages = (
    runtime: Runtime,
    context: ExtensionContext,
    signal?: AbortSignal,
  ): void => {
    stopOwnerMessageWatcher(runtime);
    const check = () => {
      if (!active || runtimes.get(runtime.label) !== runtime) return;
      if (!context.isIdle()) return;
      try {
        deliverOwnerMessages(runtime, context, signal);
      } catch (error) {
        options.reportWatcherError(context, error);
      }
    };
    const stop = observeMailbox(
      runtime.mailboxPath,
      (name) => name.startsWith("owner-message-") && name.endsWith(".json"),
      check,
      (error) => options.reportWatcherError(context, error),
    );
    ownerMessageWatchers.set(runtime.mailboxPath, stop);
    check();
  };
  const resultKey = (runtime: Runtime, requestId: string) =>
    JSON.stringify(Object.values(resultIdentity(runtime, requestId)));
  // Session history determines remaining work, not authority to act on a terminal.
  const resultWork = (
    entries: readonly unknown[],
    runtime: Parameters<typeof resultIdentity>[0],
    requestId: string,
    historicalCore = false,
  ) => {
    const expected = resultIdentity(runtime, requestId);
    let delivered = false;
    for (const entry of entries) {
      if (!delivered) {
        if (!matchesResult(entry, expected)) continue;
        if (!historicalCore) return "finalize";
        delivered = true;
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const marker = entry as { type?: string; customType?: string; data?: unknown };
      if (
        marker.type === "custom" &&
        marker.customType === "pi_herdsman_core_settled" &&
        isDeepStrictEqual(marker.data, {
          runId: runtime.runId,
          requestId,
          address: runtime.paneId,
        })
      )
        return "settled";
    }
    return delivered ? "finalize" : "deliver";
  };
  const coreRecoveryProof = (
    state: ManagedAgentState,
    path: string,
    owner: string,
    terminal: FreshTerminalOwner | undefined,
  ) => {
    const startup = readAgentStartupOutcome(path);
    const live = !!state.activeRequestId;
    const recover = live ? terminal?.liveRecovery?.recover : terminal?.recoverSettled;
    if (
      !recover ||
      terminal?.sessionId !== owner ||
      state.rootSessionId !== owner ||
      !state.piSessionFile ||
      !state.piSessionId ||
      !state.agentDefinition ||
      !state.lastAck?.accepted ||
      (live ? !!state.completedRequestId : !state.completedRequestId) ||
      state.lastAck.requestId !== (state.activeRequestId ?? state.completedRequestId) ||
      startup?.status !== "ready" ||
      !sameAgentLaunch(startup, state)
    )
      throw new Error("Incomplete exact Core Agent recovery evidence");
    const target = {
      paneId: state.paneId,
      cwd: state.cwd,
      session: { id: state.piSessionId, path: state.piSessionFile },
    };
    return { startup, live, recover, target, terminal };
  };
  const verifiedHistoricalResult = (
    entries: readonly unknown[],
    runtime: Runtime,
    state: ManagedAgentState,
    { terminal, live, target, startup }: ReturnType<typeof coreRecoveryProof>,
    inventory?: Parameters<typeof assertUniqueCoreMailbox>[1],
  ) => {
    const requestId = state.completedRequestId;
    if (
      live ||
      runtime.activeRequestId ||
      !requestId ||
      requestId !== runtime.completedRequestId ||
      !terminal.verifyHistoricalAssignment ||
      !state.build ||
      !sameRuntimeBuild(startup.build, state.build) ||
      resultWork(entries, runtime, requestId, true) !== "settled"
    )
      return false;
    const current = assertUniqueCoreMailbox(runtime, inventory);
    if (!isDeepStrictEqual(current, state)) return false;
    terminal.verifyHistoricalAssignment(state.workspaceId, target, startup);
    return true;
  };
  const recoverRuntimes = async (context: ExtensionContext, signal: AbortSignal): Promise<void> => {
    recoveryComplete = false;
    if (signal.aborted) return;
    for (const label of runtimes.keys()) invalidateRuntime(label);
    const terminal = coreTerminal?.owner();
    let snapshot: Pick<ManagedAgentSnapshotCollection, "mailboxes" | "stateIssues" | "agents">;
    try {
      if (coreTerminal) {
        if (!terminal) throw new Error("Core recovery requires verified owner admission");
        await terminal.verify(context);
        const { states, issues } = scanAgentStates();
        snapshot = { mailboxes: states, stateIssues: issues, agents: [] };
      } else snapshot = await snapshots(context, signal);
      if (signal.aborted) return;
    } catch (error) {
      if (signal.aborted) return;
      options.appendError(context, "pi_herdsman_recovery_error", error);
      options.onChanged();
      return;
    }
    const owner = context.sessionManager.getSessionId();
    let incomplete = snapshot.stateIssues.length > 0;
    const entries = context.sessionManager.getEntries();
    for (const { path, state } of snapshot.mailboxes.filter(
      ({ state }) => state.ownerSessionId === owner,
    )) {
      if (signal.aborted) return;
      try {
        const core = isFreshTerminalScope(state.workspaceId);
        if (core && !terminal) throw new Error("Herdr TUI cannot recover this execution");
        if (terminal && (!core || !terminal.recoverSettled))
          throw new Error("Agent recovery backend does not match the exact owner");
        if (
          core &&
          snapshot.mailboxes.filter(
            ({ state: candidate }) =>
              candidate.ownerSessionId === owner && candidate.agentLabel === state.agentLabel,
          ).length !== 1
        )
          throw new Error("Agent recovery identity is ambiguous");
        const match = snapshot.agents.find(
          (candidate) =>
            candidate.state.workspaceId === state.workspaceId &&
            candidate.state.agentLabel === state.agentLabel &&
            candidate.state.runId === state.runId &&
            candidate.state.paneId === state.paneId &&
            candidate.state.piSessionId === state.piSessionId &&
            sameSessionPath(candidate.state.piSessionFile, state.piSessionFile),
        );
        if (!core && !match)
          throw new Error(
            `Direct agent ${state.agentLabel} could not be recovered as an exact managed agent`,
          );
        const presentation = parsePresentationTokens(match?.listed.tokens);
        const runtime: Runtime = {
          label: state.agentLabel,
          herdrAgent: herdrAgentAlias(state.workspaceId, state.agentLabel, state.runId),
          workspaceId: state.workspaceId,
          paneId: state.paneId,
          cwd: state.cwd,
          runId: state.runId,
          ownerSessionId: state.ownerSessionId,
          rootSessionId: state.rootSessionId,
          mailboxPath: path,
          piSessionId: state.piSessionId,
          piSessionFile: state.piSessionFile,
          activeRequestId: state.activeRequestId,
          completedRequestId: state.completedRequestId,
          task: presentation.task,
          startedAt: presentation.startedAt,
          contextPercent: presentation.contextPercent,
          model: presentation.model ?? match?.listed.model ?? null,
          thinking: presentation.thinking ?? match?.listed.thinking ?? null,
          agentDefinition: match?.agentDefinition ?? state.agentDefinition ?? "unknown",
        };
        const persistedResultRequestId = runtime.activeRequestId ?? runtime.completedRequestId;
        if (persistedResultRequestId) {
          const failureKey = resultReadFailureKey(runtime, persistedResultRequestId);
          runtime.resultReadFailureKey = failureKey;
          runtime.resultReadError = resultReadFailures.get(failureKey);
        }
        if (core) {
          const proof = coreRecoveryProof(state, path, owner, terminal);
          const { startup, live, recover, target } = proof;
          if (
            verifiedHistoricalResult(entries, runtime, state, proof, {
              states: snapshot.mailboxes,
              issues: snapshot.stateIssues,
            })
          ) {
            // Durable receipts settle historical work but cannot authorize live operations.
            runtime.exitExecution = { settled: true };
            runtimes.set(runtime.label, runtime);
            continue;
          }
          requireCompatibleBuild(
            options.build,
            startup.build,
            "integration",
            "Core managed startup",
          );
          if (live) {
            requireCompatibleBuild(options.build, state.build, "integration", "Core Agent state");
            assertUniqueCoreMailbox(runtime, {
              states: snapshot.mailboxes,
              issues: snapshot.stateIssues,
            });
          }
          runtime.exitExecution = {
            binding: await recover(state.workspaceId, target, startup, signal),
          };
          if (live) {
            const current = assertUniqueCoreMailbox(runtime);
            if (
              !sameIdentity(current, state) ||
              current.activeRequestId !== state.activeRequestId ||
              current.completedRequestId ||
              !isDeepStrictEqual(readAgentStartupOutcome(path), startup) ||
              coreTerminal?.owner() !== terminal
            )
              throw new Error("Core live Agent identity changed during recovery");
            runtime.recoveredLive = true;
          }
        } else if (match?.presence.kind === "live") {
          validateIdentity(runtime, state, match.presence.agent);
          await validateIntegration(runtime, context, { signal });
          if (signal.aborted) return;
        } else validateIdentity(runtime, state);
        if (signal.aborted) return;
        runtimes.set(runtime.label, runtime);
        if (!runtime.recoveredLive) watchOwnerMessages(runtime, context, signal);
        if (runtime.activeRequestId) {
          watchResult(runtime, context, signal);
          if (!runtime.recoveredLive) watchAsk(runtime, context, signal);
          continue;
        }
        if (!runtime.completedRequestId) continue;
        const requestId = runtime.completedRequestId;
        let result: ResultRecord | undefined;
        try {
          result = readResult(runtime.mailboxPath, requestId);
          clearResultReadFailure(runtime, requestId);
        } catch (error) {
          incomplete = true;
          reportResultReadFailure(runtime, requestId, error);
          continue;
        }
        if (result) {
          await deliverResult(runtime, context, result, signal);
          if (signal.aborted) return;
          continue;
        }
        if (resultWork(entries, runtime, requestId) === "deliver")
          throw new Error(`Direct agent ${state.agentLabel} has no matching durable result entry`);
        if (!(await finalizeDeliveredResult(runtime, { requestId }, context, signal))) {
          if (signal.aborted) return;
          scheduleResultCleanupRetry(runtime, { requestId }, context, signal);
        }
        if (signal.aborted) return;
      } catch (error) {
        if (signal.aborted) return;
        incomplete = true;
        invalidateRuntime(state.agentLabel);
        options.appendError(context, "pi_herdsman_recovery_error", error);
      }
    }
    if (signal.aborted) return;
    recoveryComplete = !incomplete;
    options.onChanged();
  };
  const resultStatus = (runtime: Runtime, requestId: string, entries: readonly unknown[]) => {
    try {
      const parent = listAgentStates().find(
        ({ state }) =>
          state.workspaceId === runtime.workspaceId && state.piSessionId === runtime.ownerSessionId,
      )?.state;
      if (!parent && options.scope?.kind === "managed-agent") return undefined;
      const direct = listAgentStates().filter(
        ({ state }) =>
          state.workspaceId === runtime.workspaceId &&
          state.ownerSessionId === runtime.ownerSessionId,
      );
      let activeDirectChildCount = 0;
      let pendingDirectResultCount = 0;
      const excluded = resultIdentity(runtime, requestId);
      for (const { state } of direct) {
        if (state.resultError) {
          pendingDirectResultCount++;
          continue;
        }
        const sameResult = [state.activeRequestId, state.completedRequestId]
          .filter((id): id is string => !!id)
          .some((id) => {
            const candidate = resultIdentity({ ...state, label: state.agentLabel }, id);
            return Object.entries(excluded).every(
              ([key, value]) => candidate[key as keyof typeof candidate] === value,
            );
          });
        if (sameResult) continue;
        if (state.activeRequestId) {
          activeDirectChildCount++;
          continue;
        }
        if (
          state.completedRequestId &&
          resultWork(entries, { ...state, label: state.agentLabel }, state.completedRequestId) ===
            "deliver"
        )
          pendingDirectResultCount++;
      }
      const unresolvedDirectChildCount = activeDirectChildCount + pendingDirectResultCount;
      const active = `${activeDirectChildCount} active direct agent${activeDirectChildCount === 1 ? "" : "s"}`;
      const pending = `${pendingDirectResultCount} pending direct result${pendingDirectResultCount === 1 ? "" : "s"}`;
      const unresolved =
        unresolvedDirectChildCount === 0
          ? "all direct agent assignments are resolved"
          : `${unresolvedDirectChildCount} direct agent assignment${unresolvedDirectChildCount === 1 ? "" : "s"} remain${unresolvedDirectChildCount === 1 ? "s" : ""} unresolved`;
      const content = `Delegation status: ${active}; ${pending}; ${unresolved}.`;
      return {
        content: unresolvedDirectChildCount
          ? `${content} ${AGENT_EXECUTION_OWNERSHIP_GUIDANCE} ${AGENT_UNRESOLVED_NAVIGATION_GUIDANCE}`
          : content,
        activeDirectChildCount,
        pendingDirectResultCount,
        unresolvedDirectChildCount,
      };
    } catch {
      return undefined;
    }
  };
  const nextResultIndex = (entries: readonly unknown[], label: string): number => {
    let max = 0;
    for (const entry of entries) {
      const details = agentResultDetails(entry);
      if (details?.agentLabel === label && Number.isSafeInteger(details.resultIndex))
        max = Math.max(max, details.resultIndex as number);
      if (!entry || typeof entry !== "object") continue;
      const record = entry as {
        type?: unknown;
        customType?: unknown;
        data?: unknown;
      };
      const data = record.data as Record<string, unknown> | undefined;
      if (
        record.type !== "custom" ||
        record.customType !== "pi-herdsman-result-ref" ||
        !isResultBinding(data && { ref: data.ref, canonicalRef: data.canonicalRef })
      )
        continue;
      const semantic = parseSemanticResultRef(data!.ref as string);
      if (semantic?.agent === label) max = Math.max(max, semantic.index);
    }
    return max + 1;
  };
  const clearCleanupError = (runtime: Runtime, prefix?: string) => {
    if (prefix === undefined || runtime.cleanupError?.startsWith(prefix))
      runtime.cleanupError = undefined;
  };
  const resultReadFailureKey = (runtime: Runtime, requestId: string) =>
    `${runtime.workspaceId}\0${runtime.label}\0${runtime.runId}\0${runtime.ownerSessionId}\0${requestId}`;
  const reportResultReadFailure = (runtime: Runtime, requestId: string, error: unknown) => {
    const message = `Result read failed for ${requestId}; retrying: ${String(error)}`;
    const key = resultReadFailureKey(runtime, requestId);
    if (resultReadFailures.get(key) === message) return;
    resultReadFailures.set(key, message);
    runtime.resultReadFailureKey = key;
    runtime.resultReadError = message;
    options.onChanged();
  };
  const clearResultReadFailure = (runtime: Runtime, requestId: string) => {
    const key = resultReadFailureKey(runtime, requestId);
    if (!resultReadFailures.delete(key)) return;
    if (runtime.resultReadFailureKey === key) {
      runtime.resultReadFailureKey = undefined;
      runtime.resultReadError = undefined;
    }
    options.onChanged();
  };
  const retireResultReadFailures = (runtime: Runtime) => {
    let retired = false;
    for (const requestId of [runtime.activeRequestId, runtime.completedRequestId]) {
      if (!requestId) continue;
      retired = resultReadFailures.delete(resultReadFailureKey(runtime, requestId)) || retired;
    }
    runtime.resultReadFailureKey = undefined;
    runtime.resultReadError = undefined;
    if (retired) options.onChanged();
  };
  const cancelAskRetries = (runtime: Runtime) => {
    const prefix = `${runtime.mailboxPath}:`;
    for (const key of askDeliveryRetries.keys())
      if (key.startsWith(prefix)) {
        const timer = askDeliveryRetries.get(key);
        if (timer) clearTimeout(timer);
        askDeliveryRetries.delete(key);
      }
  };
  const cancelAskRetry = (runtime: Runtime, askId: string) => {
    const key = `${runtime.mailboxPath}:${askId}`;
    const timer = askDeliveryRetries.get(key);
    if (timer) clearTimeout(timer);
    askDeliveryRetries.delete(key);
  };
  const scheduleAskRetry = (
    runtime: Runtime,
    context: ExtensionContext,
    ask: AskRecord,
    signal: AbortSignal | undefined,
    error: unknown,
  ) => {
    markRetryAttempted(error);
    const key = `${runtime.mailboxPath}:${ask.askId}`;
    if (askDeliveryRetries.has(key)) return;
    runtime.cleanupError = `Ask delivery failed; retrying: ${String(error)}`;
    askDeliveryRetries.set(
      key,
      setTimeout(() => {
        askDeliveryRetries.delete(key);
        if (!active || runtimes.get(runtime.label) !== runtime) return;
        try {
          deliverPendingAsk(runtime, context, signal);
        } catch (retryError) {
          if (
            retryError instanceof OperationError &&
            retryError.detail.category === "incompatible_build"
          )
            return;
          scheduleAskRetry(runtime, context, ask, signal, retryError);
        }
      }, 250),
    );
  };
  const deliverPendingAsk = (
    runtime: Runtime,
    context: ExtensionContext,
    signal?: AbortSignal,
    triggerTurn = true,
    budget?: DeliveryBudget,
  ): boolean => {
    const state = readAgentState(runtime.mailboxPath);
    if (!state?.pendingAskId) return false;
    try {
      requireCompatibleBuild(options.build, state.build, "ask", `Agent ${state.agentLabel}`);
    } catch (error) {
      if (error instanceof OperationError && error.detail.category === "incompatible_build") {
        runtime.cleanupError = `Incompatible Pi Herdsman build: ${error.detail.message} ${error.detail.nextAction ?? ""}`;
        options.onChanged();
      }
      throw error;
    }
    if (runtime.cleanupError?.startsWith("Incompatible Pi Herdsman build:")) {
      runtime.cleanupError = undefined;
      options.onChanged();
    }
    const ask = readPendingAsk(runtime.mailboxPath, state);
    if (!ask || !active) return false;
    const content = `Agent ${ask.agentLabel} needs your input:\n\n${ask.question}\n\nUse reply_agent with agent="${ask.agentLabel}" to answer this question.`;
    const key = `${runtime.mailboxPath}:${ask.askId}`;
    if (askDeliveryInFlight.has(key)) return false;
    askDeliveryInFlight.add(key);
    try {
      if (
        (triggerTurn && !context.isIdle()) ||
        runtimes.get(runtime.label) !== runtime ||
        context.sessionManager.getSessionId() !== runtime.ownerSessionId ||
        state.runId !== runtime.runId ||
        state.ownerSessionId !== runtime.ownerSessionId ||
        state.workspaceId !== runtime.workspaceId ||
        state.agentLabel !== runtime.label ||
        state.paneId !== runtime.paneId ||
        !sameCwd(state.cwd, runtime.cwd) ||
        state.piSessionId !== runtime.piSessionId ||
        !sameSessionPath(state.piSessionFile, runtime.piSessionFile) ||
        ask.askId !== state.pendingAskId ||
        ask.requestId !== state.activeRequestId ||
        ask.runId !== state.runId ||
        ask.ownerSessionId !== state.ownerSessionId ||
        ask.workspaceId !== state.workspaceId ||
        ask.agentLabel !== state.agentLabel ||
        ask.paneId !== state.paneId ||
        ask.piSessionId !== state.piSessionId
      )
        return false;
      const delivered = hasDeliveredAsk(context.sessionManager.getBranch(), ask);
      if (!delivered) {
        if (options.rootAgentAdmissionBlocked?.()) return false;
        if (budget && !includeFanInMessage({ ...budget }, content)) return false;
        importResultBindings(pi, context, ask.resultBindings, "await_owner");
        options.sendAskMessage(context, ask, triggerTurn);
        if (budget) includeFanInMessage(budget, content);
      }
      cancelAskRetry(runtime, ask.askId);
      clearCleanupError(runtime, "Ask delivery failed");
      return !delivered;
    } catch (error) {
      if (error instanceof OperationError && error.detail.category === "incompatible_build")
        return false;
      scheduleAskRetry(runtime, context, ask, signal, error);
      return false;
    } finally {
      askDeliveryInFlight.delete(key);
    }
  };
  const deliverOwnerMessages = (
    runtime: Runtime,
    context: ExtensionContext,
    signal?: AbortSignal,
    triggerTurn = true,
    budget?: DeliveryBudget,
    receiptsOnly = false,
    retryMessageIds?: ReadonlySet<string>,
  ): boolean => {
    if (!active || runtimes.get(runtime.label) !== runtime) return false;
    let submitted = false;
    let shouldTriggerTurn = triggerTurn;
    try {
      const state = readAgentState(runtime.mailboxPath);
      if (!state) return false;
      validateIdentity(runtime, state);
      if (context.sessionManager.getSessionId() !== runtime.ownerSessionId) return false;
      for (const ownerMessage of readOwnerMessages(runtime.mailboxPath)) {
        if (
          ownerMessage.runId !== runtime.runId ||
          ownerMessage.ownerSessionId !== runtime.ownerSessionId ||
          ownerMessage.workspaceId !== runtime.workspaceId ||
          ownerMessage.agentLabel !== runtime.label ||
          ownerMessage.paneId !== runtime.paneId ||
          ownerMessage.piSessionId !== runtime.piSessionId ||
          (ownerMessage.requestId !== runtime.activeRequestId &&
            ownerMessage.requestId !== runtime.completedRequestId)
        )
          throw new Error(`Owner notification identity did not match Agent ${runtime.label}`);
        const messageKey = `${runtime.mailboxPath}:${ownerMessage.messageId}`;
        if (ownerMessageDeliveryInFlight.has(messageKey)) continue;
        ownerMessageDeliveryInFlight.add(messageKey);
        try {
          const entries = context.sessionManager.getEntries();
          if (hasDeliveredOwnerMessage(entries, ownerMessage)) {
            const release = claimAssignmentLock(runtime.mailboxPath, "notify_owner", {
              label: runtime.label,
              paneId: runtime.paneId,
            });
            try {
              const current = readAgentState(runtime.mailboxPath);
              const matching = readOwnerMessages(runtime.mailboxPath).find(
                (record) => record.messageId === ownerMessage.messageId,
              );
              if (
                !current ||
                !sameIdentity(current, state) ||
                !matching ||
                !isDeepStrictEqual(matching, ownerMessage)
              )
                throw new Error("Owner notification changed before receipt cleanup");
              removeOwnerMessage(runtime.mailboxPath, ownerMessage.messageId);
            } finally {
              release();
            }
            submittedOwnerMessages.delete(messageKey);
            continue;
          }
          if (receiptsOnly || options.rootAgentAdmissionBlocked?.()) continue;
          if (retryMessageIds && !retryMessageIds.has(ownerMessage.messageId)) continue;
          if (submittedOwnerMessages.has(messageKey)) continue;
          const content = `Agent ${ownerMessage.agentLabel} notification:\n\n${ownerMessage.text}`;
          if (budget && !includeFanInMessage({ ...budget }, content)) continue;
          importResultBindings(pi, context, ownerMessage.resultBindings, "notify_owner");
          options.sendOwnerMessage(context, ownerMessage, shouldTriggerTurn);
          shouldTriggerTurn = false;
          submittedOwnerMessages.add(messageKey);
          if (budget) includeFanInMessage(budget, content);
          submitted = true;
        } finally {
          ownerMessageDeliveryInFlight.delete(messageKey);
        }
      }
    } catch (error) {
      if (!(error instanceof OperationError) || error.detail.category !== "incompatible_build")
        options.reportWatcherError(context, error);
    }
    return submitted;
  };
  const confirmedOwnerMessages = (
    mailbox: string,
    state: ManagedAgentState,
    entries: readonly unknown[],
  ): boolean => {
    const ownerMessages = readOwnerMessages(mailbox);
    for (const ownerMessage of ownerMessages) {
      if (
        ownerMessage.runId !== state.runId ||
        ownerMessage.ownerSessionId !== state.ownerSessionId ||
        ownerMessage.workspaceId !== state.workspaceId ||
        ownerMessage.agentLabel !== state.agentLabel ||
        ownerMessage.paneId !== state.paneId ||
        ownerMessage.piSessionId !== state.piSessionId ||
        ![state.activeRequestId, state.completedRequestId].includes(ownerMessage.requestId)
      )
        throw new Error("Owner notification identity changed before cleanup");
      if (!hasDeliveredOwnerMessage(entries, ownerMessage)) return false;
    }
    return true;
  };
  const reconcileDeliveredInterruptResult = (runtime: Runtime, requestId: string): void => {
    const mailbox = runtime.mailboxPath;
    const release = tryClaimAssignmentLock(mailbox);
    if (!release) return;
    try {
      const current = readAgentState(mailbox);
      if (!current || !sameIdentity(current, recordDependencies.runtimeIdentityState(runtime)))
        return;
      const marker = current.pendingInterrupt;
      const accepted =
        current.activeRequestId === requestId && marker?.assignmentRequestId === requestId;
      const published =
        !current.activeRequestId && current.completedRequestId === requestId && !marker
          ? readUnacknowledgedRequest(mailbox, current)
          : undefined;
      if (!accepted && published?.kind !== "interrupt") return;
      requireCompatibleBuild(
        options.build,
        current.build,
        "cleanup",
        `Agent ${current.agentLabel}`,
      );
      const result = readResult(mailbox, requestId);
      if (
        !result ||
        result.runId !== current.runId ||
        result.ownerSessionId !== current.ownerSessionId ||
        result.workspaceId !== current.workspaceId ||
        result.agentLabel !== current.agentLabel ||
        result.paneId !== current.paneId ||
        result.rootSessionId !== current.rootSessionId
      )
        return;
      if (published) {
        // Only the active assignment can admit an interrupt. With this generation
        // completed and no newer active or queued assignment, the lone interrupt
        // has no operation left to interrupt. It is not a new assignment.
        if (
          !published.build ||
          !sameRuntimeBuild(options.build, published.build) ||
          published.requestId === requestId ||
          pendingResultExists(mailbox, published.requestId)
        )
          return;
        removeRequest(mailbox, published.requestId);
        return;
      }
      // The exact delivered result is authoritative, even after a receiver reload.
      // Remove the retained request before retiring its marker so it cannot redeliver.
      removeRequest(mailbox, marker!.requestId);
      writeAgentState(mailbox, {
        ...current,
        activeRequestId: undefined,
        completedRequestId: requestId,
        pendingInterrupt: undefined,
        resultError: undefined,
        lastActivityAt: undefined,
        updatedAt: Date.now(),
      });
    } finally {
      release();
    }
  };
  const resultCleanupReady = (runtime: Runtime, requestId: string, context: ExtensionContext) => {
    if (
      runtime.ownerSessionId !== context.sessionManager.getSessionId() ||
      resultWork(context.sessionManager.getEntries(), runtime, requestId) === "deliver"
    )
      return false;
    let state = readAgentState(runtime.mailboxPath);
    if (
      state?.pendingInterrupt?.assignmentRequestId === requestId ||
      (state?.completedRequestId === requestId &&
        !state.activeRequestId &&
        readUnacknowledgedRequest(runtime.mailboxPath, state)?.kind === "interrupt")
    ) {
      reconcileDeliveredInterruptResult(runtime, requestId);
      state = readAgentState(runtime.mailboxPath);
    }
    let notifications: OwnerMessageRecord[];
    try {
      notifications = readOwnerMessages(runtime.mailboxPath);
    } catch {
      return false;
    }
    return (
      notifications.length === 0 &&
      !!state &&
      state.runId === runtime.runId &&
      state.ownerSessionId === runtime.ownerSessionId &&
      state.workspaceId === runtime.workspaceId &&
      state.agentLabel === runtime.label &&
      state.paneId === runtime.paneId &&
      sameCwd(state.cwd, runtime.cwd) &&
      state.piSessionId === runtime.piSessionId &&
      state.piSessionFile === runtime.piSessionFile &&
      !state.activeRequestId &&
      state.completedRequestId === requestId
    );
  };
  const sameSessionPath = (left?: string, right?: string) => {
    if (left === right) return true;
    if (!left || !right) return false;
    try {
      return realpathSync(left) === realpathSync(right);
    } catch {
      return false;
    }
  };
  const cleanupAfterDeliveredResult = async (
    runtime: Runtime,
    result: Pick<ResultRecord, "requestId">,
    context: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    let release: (() => void) | undefined;
    const managedAgent = options.scope?.kind === "managed-agent";
    try {
      if (managedAgent) release = claimDelegationLock(runtime.workspaceId, runtime.ownerSessionId);
      let state = readAgentState(runtime.mailboxPath);
      if (
        !state ||
        state.activeRequestId === result.requestId ||
        state.completedRequestId !== result.requestId
      )
        state = await waitForState(
          runtime.mailboxPath,
          (candidate) =>
            candidate.runId === runtime.runId &&
            candidate.ownerSessionId === runtime.ownerSessionId &&
            candidate.completedRequestId === result.requestId &&
            !candidate.activeRequestId,
          { timeoutMs: 5000, signal },
        );
      if (state.activeRequestId && state.activeRequestId !== result.requestId)
        throw new Error("agent has a different active assignment");
      if (
        state.runId !== runtime.runId ||
        state.ownerSessionId !== runtime.ownerSessionId ||
        state.workspaceId !== runtime.workspaceId ||
        state.agentLabel !== runtime.label ||
        state.paneId !== runtime.paneId ||
        !sameCwd(state.cwd, runtime.cwd) ||
        state.piSessionId !== runtime.piSessionId ||
        !sameSessionPath(state.piSessionFile, runtime.piSessionFile)
      )
        throw new Error("agent identity changed before result cleanup");
      const handoff = readUnacknowledgedRequest(runtime.mailboxPath, state);
      const requestIds = [
        state.completedRequestId,
        state.activeRequestId,
        handoff?.requestId,
      ].filter((id): id is string => !!id);
      if (requestIds.some((id) => id !== result.requestId))
        throw new Error("agent has newer mailbox work");
      // A delivered Agent that still owns Agents of its own (possible once
      // maxAgentDepth allows more than one delegating level) must take them
      // down with it, exactly as a root controller's cleanup does. An
      // unreadable mailbox might be a descendant, so unresolved state also
      // takes the cascade path, which fails closed on it.
      const ownsDescendants = listAgentStates().some(
        ({ state: candidate }) =>
          candidate.workspaceId === state.workspaceId &&
          candidate.ownerSessionId === state.piSessionId,
      );
      deliverOwnerMessages(runtime, context, signal, false);
      if (readOwnerMessages(runtime.mailboxPath).length) return false;
      if (managedAgent && !ownsDescendants && listAgentStateIssues().length === 0)
        await finalizeDeliveredRoot(context, state, result.requestId, signal);
      else if (ownsDescendants)
        await withQuiescedTree(
          context,
          state.piSessionId,
          state.workspaceId,
          (held) => closeCascade(context, state, signal, result.requestId, undefined, held),
          signal,
        );
      else await closeCascade(context, state, signal, result.requestId);
      return true;
    } catch (error) {
      const message = String(error);
      if (runtime.cleanupError !== message)
        options.appendError(context, "pi_herdsman_cleanup_error", error);
      runtime.cleanupError = message;
      options.onChanged();
      return false;
    } finally {
      release?.();
    }
  };
  const finalizeDeliveredResult = async (
    runtime: Runtime,
    result: Pick<ResultRecord, "requestId">,
    context: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (!resultCleanupReady(runtime, result.requestId, context)) return false;
    const execution = runtime.exitExecution;
    if (execution) {
      if (execution.settled) return true;
      const observed = await execution.binding?.observeExecution(signal);
      if (observed === "live") return false;
      if (observed !== "clean_exit") throw new Error(`Agent exit is not verified (${observed})`);
      if (!execution.settled) {
        // Settlement is non-destructive; retain the exact mailbox and terminal evidence.
        pi.appendEntry("pi_herdsman_core_settled", {
          runId: runtime.runId,
          requestId: result.requestId,
          address: runtime.paneId,
        });
        execution.settled = true;
        options.onChanged();
        options.onWorkChanged(context);
      }
      return true;
    }
    if (!(await cleanupAfterDeliveredResult(runtime, result, context, signal))) return false;
    const key = resultKey(runtime, result.requestId);
    resultDeliveryEvidence.delete(key);
    resultDeliverySemanticRefs.delete(key);
    options.onChanged();
    options.onWorkChanged(context);
    return true;
  };
  const scheduleResultCleanupRetry = (
    runtime: Runtime,
    result: Pick<ResultRecord, "requestId">,
    context: ExtensionContext,
    signal?: AbortSignal,
    error?: unknown,
  ): void => {
    const execution = runtime.exitExecution;
    if (execution && Date.now() >= (execution.settlementDeadline ??= Date.now() + 30_000)) {
      options.appendError(
        context,
        "pi_herdsman_cleanup_error",
        "Core settlement unverified; preserving the exact terminal and mailbox",
      );
      return;
    }
    if (error !== undefined) {
      markRetryAttempted(error);
      runtime.cleanupError = `Result cleanup failed; retrying: ${String(error)}`;
    }
    const key = `${runtime.mailboxPath}:${result.requestId}`;
    if (resultCleanupRetries.has(key)) return;
    resultCleanupRetries.set(
      key,
      setTimeout(async () => {
        resultCleanupRetries.delete(key);
        if (!active || runtimes.get(runtime.label) !== runtime) return;
        try {
          if (!(await finalizeDeliveredResult(runtime, result, context, signal)))
            scheduleResultCleanupRetry(runtime, result, context, signal);
        } catch (retryError) {
          scheduleResultCleanupRetry(runtime, result, context, signal, retryError);
        }
      }, 250),
    );
  };
  const scheduleResultDeliveryRetry = (
    runtime: Runtime,
    result: ResultRecord,
    context: ExtensionContext,
    signal: AbortSignal | undefined,
    error: unknown,
  ): void => {
    const execution = runtime.exitExecution;
    if (execution && Date.now() >= (execution.settlementDeadline ??= Date.now() + 30_000)) {
      const message =
        "Result delivery failed; retry deadline reached. Core settlement unverified; preserving the exact terminal and mailbox";
      if (runtime.cleanupError !== message) {
        options.appendError(context, "pi_herdsman_cleanup_error", message);
        runtime.cleanupError = message;
        options.onChanged();
      }
      return;
    }
    markRetryAttempted(error);
    const key = `${runtime.mailboxPath}:${result.requestId}`;
    if (resultDeliveryRetries.has(key)) return;
    runtime.cleanupError = `Result delivery failed; retrying: ${String(error)}`;
    resultDeliveryRetries.set(
      key,
      setTimeout(() => {
        resultDeliveryRetries.delete(key);
        if (!active || runtimes.get(runtime.label) !== runtime) return;
        if (!context.isIdle()) return;
        try {
          const current = readResult(runtime.mailboxPath, result.requestId);
          if (current) void deliverResult(runtime, context, current, signal);
        } catch (readError) {
          scheduleResultDeliveryRetry(runtime, result, context, signal, readError);
        }
      }, 250),
    );
  };
  const cancelResultRetry = (
    map: Map<string, ReturnType<typeof setTimeout>>,
    runtime: Runtime,
    requestId: string,
  ) => {
    const key = `${runtime.mailboxPath}:${requestId}`;
    const timer = map.get(key);
    if (timer) clearTimeout(timer);
    map.delete(key);
  };
  const deliverResult = async (
    runtime: Runtime,
    context: ExtensionContext,
    result: ResultRecord,
    signal?: AbortSignal,
    triggerTurn = true,
    budget?: DeliveryBudget,
  ): Promise<boolean> => {
    if (!active) return false;
    const key = `${runtime.mailboxPath}:${result.requestId}`;
    if (resultDeliveryInFlight.has(key)) return false;
    resultDeliveryInFlight.add(key);
    let submitted = false;
    try {
      const persistedState = readAgentState(runtime.mailboxPath);
      const identityMismatch =
        runtimes.get(runtime.label) !== runtime ||
        result.runId !== runtime.runId ||
        result.ownerSessionId !== runtime.ownerSessionId ||
        result.workspaceId !== runtime.workspaceId ||
        result.agentLabel !== runtime.label ||
        result.paneId !== runtime.paneId ||
        result.rootSessionId !== runtime.rootSessionId ||
        result.rootSessionId !== persistedState?.rootSessionId ||
        result.requestId !== (runtime.activeRequestId ?? runtime.completedRequestId);
      if (identityMismatch || isFreshTerminalScope(runtime.workspaceId) !== !!coreTerminal)
        return false;
      if (coreTerminal) {
        if (
          !persistedState ||
          !sameIdentity(persistedState, recordDependencies.runtimeIdentityState(runtime)) ||
          persistedState.piSessionFile !== runtime.piSessionFile ||
          persistedState.lastAck?.requestId !== result.requestId ||
          !persistedState.lastAck.accepted
        )
          return false;
        if (runtime.exitExecution?.settled && !runtime.exitExecution.binding) {
          const proof = coreRecoveryProof(
            persistedState,
            runtime.mailboxPath,
            runtime.ownerSessionId,
            coreTerminal.owner(),
          );
          if (
            context.sessionManager.getSessionId() === runtime.ownerSessionId &&
            persistedState.cwd === runtime.cwd &&
            verifiedHistoricalResult(
              context.sessionManager.getEntries(),
              runtime,
              persistedState,
              proof,
            )
          ) {
            clearCleanupError(runtime, "Result delivery failed;");
            cancelResultRetry(resultDeliveryRetries, runtime, result.requestId);
            return false;
          }
        }
        requireCompatibleBuild(options.build, persistedState.build, "result", "Core managed state");
        const child = await verifyFreshAssignment(runtime, context);
        const observed = await child.observeExecution(signal);
        if (observed === "live") throw new Error("Core Agent has not exited naturally yet");
        if (observed !== "clean_exit") throw new Error(`Agent exit is not verified (${observed})`);
        signal?.throwIfAborted();
        if (!active || runtimes.get(runtime.label) !== runtime) return false;
      } else deliverOwnerMessages(runtime, context, signal, false, budget);
      let entries = context.sessionManager.getEntries();
      const evidenceKey = resultKey(runtime, result.requestId);
      if (
        resultWork(entries, runtime, result.requestId) === "deliver" &&
        !resultDeliveryEvidence.has(evidenceKey)
      ) {
        const forwardedResultBindings =
          result.status === "completed" ? (result.resultBindings ?? []) : [];
        if (forwardedResultBindings.length) {
          validateMessageFiles(forwardedResultBindings, runtime.cwd, "result");
          importResultBindings(pi, context, forwardedResultBindings, "result");
          entries = context.sessionManager.getEntries();
        }
        const elapsedMs =
          result.status === "completed" &&
          Number.isFinite(runtime.startedAt) &&
          runtime.startedAt !== undefined &&
          runtime.startedAt >= 0 &&
          Number.isFinite(result.completedAt) &&
          result.completedAt >= 0 &&
          result.completedAt >= runtime.startedAt
            ? result.completedAt - runtime.startedAt
            : undefined;
        const completion = truncateModelText(
          result.status === "completed" ? result.text! : (result.error?.message ?? "Agent failed"),
          {
            keep: "head",
            sessionId: runtime.piSessionId ?? runtime.runId,
            key: result.requestId,
            requestId: result.requestId,
            ...(result.status === "completed"
              ? {
                  persist: "completion" as const,
                  persistText: [
                    `Agent result source: ${JSON.stringify({ agent: result.agentLabel, definition: runtime.agentDefinition, cwd: runtime.cwd, ...(runtime.piSessionId !== undefined ? { piSessionId: runtime.piSessionId } : {}) })}`,
                    result.text!,
                  ].join("\n\n"),
                }
              : {}),
          },
        );
        let semanticResult = completion.resultRef
          ? resultDeliverySemanticRefs.get(evidenceKey)
          : undefined;
        if (completion.resultRef && !semanticResult) {
          if (!result.rootSessionId)
            throw new Error("Completed result has no verified ownership scope");
          semanticResult = publishScopedResult(
            result.agentLabel,
            nextResultIndex(entries, result.agentLabel),
            completion.resultRef,
            result.rootSessionId,
          );
          resultDeliverySemanticRefs.set(evidenceKey, semanticResult);
        }
        if (completion.persistenceError)
          options.appendError(context, "pi_herdsman_result_error", completion.persistenceError);
        const sessionRetired = options.sessionRetired(context, runtime);
        const retirement =
          sessionRetired === true
            ? "Continuation unavailable: session retired after context pressure. If follow-up work remains, use delegate_agent with this result and relevant files."
            : sessionRetired === undefined
              ? "Continuation policy unverified. Continue only from the original trusted project context, or delegate a fresh Agent."
              : undefined;
        const status = resultStatus(runtime, result.requestId, entries);
        let usableSemanticResult: { ref: string } | undefined;
        if (
          result.status === "completed" &&
          sessionRetired === false &&
          semanticResult &&
          validId(runtime.piSessionId) &&
          typeof runtime.piSessionFile === "string"
        ) {
          const parsed = parseSemanticResultRef(semanticResult.ref);
          try {
            if (
              parsed?.agent === result.agentLabel &&
              parsed.index > 0 &&
              canonicalSessionPath(runtime.piSessionFile).length > 0
            )
              usableSemanticResult = semanticResult;
          } catch {
            // Keep the exact-session fallback when persisted provenance is unusable.
          }
        }
        const exactSelector =
          sessionRetired === false && validId(runtime.piSessionId)
            ? runtime.piSessionId
            : undefined;
        const header = [
          "Agent result",
          `agent=${result.agentLabel}`,
          `definition=${runtime.agentDefinition}`,
          ...(exactSelector && !usableSemanticResult
            ? [`session=${runtime.piSessionId ?? "?"}`]
            : []),
          `status=${result.status}`,
        ].join(" · ");
        const content = [
          header,
          ...(semanticResult ? [`Result ref: ${semanticResult.ref}`] : []),
          ...(coreTerminal
            ? []
            : usableSemanticResult
              ? [
                  `To continue this session, use resume_agent with session="${usableSemanticResult.ref}".`,
                ]
              : exactSelector
                ? [`To continue this session, use resume_agent with session="${exactSelector}".`]
                : []),
          ...(forwardedResultBindings.length
            ? [
                `Forwardable result evidence: ${forwardedResultBindings
                  .map((binding) => binding.ref)
                  .join(", ")}`,
              ]
            : []),
          ...(retirement ? [retirement] : []),
          completion.content,
          ...(status ? [status.content] : []),
        ].join("\n\n");
        const details = {
          runId: result.runId,
          requestId: result.requestId,
          ownerSessionId: result.ownerSessionId,
          workspaceId: result.workspaceId,
          agentLabel: result.agentLabel,
          paneId: result.paneId,
          cwd: runtime.cwd,
          ...(runtime.piSessionId !== undefined ? { piSessionId: runtime.piSessionId } : {}),
          ...(runtime.piSessionFile !== undefined ? { piSessionFile: runtime.piSessionFile } : {}),
          agentDefinition: runtime.agentDefinition,
          status: result.status,
          sessionRetired: sessionRetired ?? null,
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          contextUsage: result.contextUsage,
          truncated: completion.truncated,
          ...(semanticResult && completion.resultRef
            ? {
                resultRef: completion.resultRef,
                resultIndex: semanticResult.index,
              }
            : {}),
          ...(completion.fullOutputPath ? { fullOutputPath: completion.fullOutputPath } : {}),
          ...(completion.persistenceError
            ? { resultPersistenceError: completion.persistenceError }
            : {}),
          ...(status
            ? {
                delegationStatus: status.content,
                activeDirectChildCount: status.activeDirectChildCount,
                pendingDirectResultCount: status.pendingDirectResultCount,
                unresolvedDirectChildCount: status.unresolvedDirectChildCount,
              }
            : {}),
          error: result.error,
        };
        if (budget && !includeFanInMessage({ ...budget }, content)) return false;
        if (options.rootAgentAdmissionBlocked?.()) return false;
        options.sendResultMessage(context, runtime, result, content, details, triggerTurn);
        if (budget) includeFanInMessage(budget, content);
        submitted = true;
        resultDeliveryEvidence.add(evidenceKey);
      }
      if (!active || runtimes.get(runtime.label) !== runtime) return false;
      stopResultWatcher(runtime, result.requestId);
      stopAskWatcher(runtime);
      cancelAskRetries(runtime);
      runtime.completedRequestId = result.requestId;
      runtime.activeRequestId = undefined;
      runtime.task = undefined;
      runtime.startedAt = undefined;
      runtime.contextPercent = undefined;
      if (pendingStarts.get(runtime.label)?.requestId === result.requestId)
        pendingStarts.delete(runtime.label);
      if (!(await finalizeDeliveredResult(runtime, result, context, signal)))
        scheduleResultCleanupRetry(runtime, result, context, signal);
      clearCleanupError(runtime, "Result delivery failed;");
      cancelResultRetry(resultDeliveryRetries, runtime, result.requestId);
      return submitted;
    } catch (error) {
      scheduleResultDeliveryRetry(runtime, result, context, signal, error);
      return false;
    } finally {
      resultDeliveryInFlight.delete(key);
    }
  };
  const settleAsks = (context: ExtensionContext, signal?: AbortSignal): void => {
    let ownerId: string;
    try {
      ownerId = context.sessionManager.getSessionId();
    } catch {
      return;
    }
    for (const runtime of runtimes.values())
      if (runtime.ownerSessionId === ownerId) {
        try {
          deliverPendingAsk(runtime, context, signal);
        } catch (error) {
          if (!(error instanceof OperationError && error.detail.category === "incompatible_build"))
            options.appendError(context, "pi_herdsman_cleanup_error", error);
        }
      }
  };
  const settleResults = async (context: ExtensionContext, signal?: AbortSignal): Promise<void> => {
    let ownerId: string;
    try {
      ownerId = context.sessionManager.getSessionId();
    } catch {
      return;
    }
    const entries = context.sessionManager.getEntries();
    for (const runtime of runtimes.values()) {
      if (runtime.ownerSessionId !== ownerId || !runtime.completedRequestId) continue;
      let result: ResultRecord | undefined;
      try {
        result = readResult(runtime.mailboxPath, runtime.completedRequestId);
      } catch (error) {
        reportResultReadFailure(runtime, runtime.completedRequestId, error);
        continue;
      }
      clearResultReadFailure(runtime, runtime.completedRequestId);
      if (!result) continue;
      if (resultWork(entries, runtime, result.requestId) === "deliver")
        resultDeliveryEvidence.delete(resultKey(runtime, result.requestId));
      await deliverResult(runtime, context, result, signal);
    }
  };
  const drainReadyOwnerNotifications = async (
    context: ExtensionContext,
    phase: DeliveryPhase,
    budget: DeliveryBudget,
  ): Promise<number> => {
    if (!active) return 0;
    let ownerId: string;
    try {
      ownerId = context.sessionManager.getSessionId();
    } catch {
      return 0;
    }
    let submitted = 0;
    for (const runtime of runtimes.values()) {
      if (runtime.ownerSessionId !== ownerId || !active) continue;
      if (deliverOwnerMessages(runtime, context, context.signal, false, budget)) submitted++;
      const requestId = runtime.activeRequestId ?? runtime.completedRequestId;
      if (requestId) {
        try {
          const result = readResult(runtime.mailboxPath, requestId);
          clearResultReadFailure(runtime, requestId);
          if (
            result &&
            (await deliverResult(runtime, context, result, context.signal, false, budget))
          )
            submitted++;
        } catch (error) {
          reportResultReadFailure(runtime, requestId, error);
        }
      }
      if (phase === "settle")
        try {
          if (deliverPendingAsk(runtime, context, context.signal, false, budget)) submitted++;
        } catch (error) {
          if (!(error instanceof OperationError && error.detail.category === "incompatible_build"))
            options.reportWatcherError(context, error);
        }
    }
    return submitted;
  };
  const delegationCwdEnabled = (config?: ReturnType<typeof readConfig>) =>
    options.supportsDelegationCwd &&
    options.scope?.kind === "root" &&
    (config ?? readConfig()).allowAgentCwdOverride;
  type LaunchAttempt =
    | { kind: "tui"; terminal: HerdrTuiAgentExecution; started?: StartedHerdrAgent }
    | { kind: "core"; owner: FreshTerminalOwner; dispatch?: ExitVerifiedExecution | "unverified" };
  const actionUnsafe = async (
    attempt: LaunchAttempt,
    ctx: ExtensionContext,
    p: Params,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (p.action === "delegate") p.retentionPersisted = false;
    const scope = options.scope;
    validateAssignmentRequest(p);
    const core = attempt.kind === "core";
    if (core && coreTerminal?.owner() !== attempt.owner)
      fail("invalid_request", "Core requires a verified delegation owner", "delegate");
    if (p.action === "delegate" && scope?.kind === "root" && Object.hasOwn(p, "retain"))
      fail("invalid_request", "retain is available only to managed Agents", p.action);
    const explicitCwd = p.action === "delegate" && Object.hasOwn(p, "cwd");
    if (explicitCwd && !delegationCwdEnabled())
      fail("invalid_request", "Working directory override is unavailable", "delegate");
    const rootAssignment =
      (p.action === "delegate" || p.action === "continue") && scope?.kind === "root";
    if (rootAssignment && (!options.rootDelegationPolicy || !options.rootDelegationGeneration))
      fail(
        "invalid_request",
        "Root delegation authority is unavailable",
        p.action,
        actionDiagnosticDetails("root_delegation_unavailable"),
      );
    const initiatingRootGeneration = rootAssignment
      ? options.rootDelegationGeneration!()
      : undefined;
    const initiatingSessionId = rootAssignment ? ctx.sessionManager.getSessionId() : undefined;
    if (rootAssignment && !initiatingRootGeneration)
      fail(
        "invalid_request",
        "Root delegation authority is unavailable",
        p.action,
        actionDiagnosticDetails("root_delegation_unavailable"),
      );
    if (rootAssignment && initiatingRootGeneration!.sessionId !== initiatingSessionId)
      fail(
        "invalid_request",
        "Root delegation session changed",
        p.action,
        actionDiagnosticDetails("root_session_changed"),
      );
    const limits = await messageLimits();
    const assignment =
      p.action === "delegate" || p.action === "continue"
        ? {
            createdAt: Date.now(),
            requestId: randomUUID(),
            runId: randomUUID(),
            ownerSessionId: initiatingSessionId ?? ctx.sessionManager.getSessionId(),
            workspaceId: core ? options.workspaceId() : (process.env.HERDR_WORKSPACE_ID ?? ""),
          }
        : undefined;
    let assignmentInput: ReturnType<typeof prepareMessageInput> | undefined;
    if (p.action === "delegate" || p.action === "continue") {
      if (!scope)
        fail(
          "not_running_inside_herdr",
          "Only a Herdr controller may start agent assignments",
          p.action,
        );
      // One reading of the user-wide limit governs this whole launch; it is
      // compared again immediately before the Agent starts.
      const maxAgentDepth = readConfig().maxAgentDepth;
      if (scope.kind === "managed-agent") {
        // PI_HERDSMAN_DEPTH is only a startup hint. The durable ownership
        // chain decides, so a hint that disagrees with it is refused.
        let durableDepth: number;
        try {
          const own = options.managedAgentState?.(ctx);
          if (!own) throw new Error("its own ownership record is unavailable");
          durableDepth = durableAgentDepth(
            listAgentStates().map(({ state }) => state),
            own,
          );
        } catch (error) {
          fail(
            "invalid_request",
            `This Agent's depth could not be verified against the durable ownership records (${String(error instanceof Error ? error.message : error).replace(/^Error: /, "")}), so it cannot start another Agent; restart it from its owner or do the work directly`,
            p.action,
            actionDiagnosticDetails("agent_depth_unverifiable"),
          );
        }
        if (durableDepth !== scope.depth)
          fail(
            "invalid_request",
            `This Agent's PI_HERDSMAN_DEPTH is ${scope.depth} but the durable ownership records place it at depth ${durableDepth}; the records are authoritative, so it cannot start another Agent. Restart it from its owner instead of editing its environment`,
            p.action,
            actionDiagnosticDetails("agent_depth_mismatch"),
          );
        if (childAgentDepth(scope) > maxAgentDepth)
          fail(
            "invalid_request",
            `This Agent is at depth ${scope.depth} and maxAgentDepth is ${maxAgentDepth}, so it cannot start another Agent; do the work directly or ask the owner to raise maxAgentDepth in the Herdsman config`,
            p.action,
            actionDiagnosticDetails("agent_depth_limit_exceeded"),
          );
      }
      const resumed =
        p.action === "continue"
          ? resolveAssignmentSession(ctx, p.session, {
              isContextRetired: options.isContextRetired,
              contextRetirementForSession: (context, manager) =>
                sameCwd(context.cwd, manager.getCwd())
                  ? readEffectiveConfig(context).contextRetirement
                  : undefined,
            })
          : undefined;
      if (p.action === "continue" && !resumed)
        fail(
          "target_not_found",
          "The requested Agent continuation could not be resolved",
          "continue",
          actionDiagnosticDetails("continuation_unavailable"),
        );
      const controllerCwd = ctx.cwd;
      const requestedCwd = p.action === "delegate" ? p.cwd : undefined;
      const verifiedCwd = explicitCwd
        ? resolveDelegationCwd(requestedCwd, controllerCwd)
        : undefined;
      const crossDirectory = verifiedCwd !== undefined && !sameCwd(verifiedCwd.cwd, controllerCwd);
      if (
        crossDirectory &&
        (initiatingRootGeneration?.role !== "lead" ||
          initiatingRootGeneration.sessionKind !== "ordinary")
      )
        fail("invalid_request", "Cross-directory delegation requires an ordinary Lead", "delegate");
      if (!core) await herdrVersion(pi, ctx, signal);
      const agentDefinition =
        p.action === "continue"
          ? (
              resumed ??
              fail(
                "target_not_found",
                "The requested Agent continuation could not be resolved",
                "continue",
                actionDiagnosticDetails("continuation_unavailable"),
              )
            ).definition
          : p.definition;
      const agentCwd = resumed?.cwd ?? verifiedCwd?.cwd ?? ctx.cwd;
      const requestedLabel = resumed?.label ?? (p.action === "delegate" ? p.label : undefined);
      const agentContext = await contextAgentDefinitions(ctx);
      const definition = agentContext.definitions.find(
        (candidate) => candidate.name === agentDefinition,
      );
      if (!definition)
        fail(
          "invalid_request",
          `Agent definition ${agentDefinition} was not found`,
          p.action,
          actionDiagnosticDetails("definition_unavailable"),
        );
      if (scope.kind === "managed-agent" && !scope.allowedAgentDefinitions.has(agentDefinition))
        fail(
          "invalid_request",
          `Agent definition ${agentDefinition} is not allowed for this delegating agent`,
          p.action,
          actionDiagnosticDetails("definition_not_allowed"),
        );
      const assertRootDelegationAllowed = (): void => {
        if (
          scope.kind === "root" &&
          (ctx.sessionManager.getSessionId() !== initiatingSessionId ||
            initiatingRootGeneration?.sessionId !== initiatingSessionId)
        )
          fail(
            "invalid_request",
            "Root delegation session changed",
            p.action,
            actionDiagnosticDetails("root_session_changed"),
          );
        if (
          scope.kind === "root" &&
          initiatingRootGeneration &&
          !sameRootDelegationGeneration(
            initiatingRootGeneration,
            options.rootDelegationGeneration?.(),
          )
        )
          fail(
            "invalid_request",
            "Root role or authority changed during Agent assignment preflight",
            p.action,
            actionDiagnosticDetails("root_authority_changed"),
          );
        if (scope.kind === "root") {
          const policy = options.rootDelegationPolicy!();
          if (!policy)
            fail(
              "invalid_request",
              "Root delegation authority is unavailable",
              p.action,
              actionDiagnosticDetails("root_delegation_unavailable"),
            );
          if (!permitsRootDelegation(policy, agentDefinition))
            fail(
              "invalid_request",
              `Agent definition ${agentDefinition} is not allowed`,
              p.action,
              actionDiagnosticDetails("definition_not_allowed"),
            );
        }
      };
      assertRootDelegationAllowed();
      const overrides =
        p.action === "delegate" && (Object.hasOwn(p, "model") || Object.hasOwn(p, "thinking"))
          ? p
          : undefined;
      if (overrides) {
        const selected = validateAgentModelOverridePolicy(ctx, overrides);
        if (Object.hasOwn(overrides, "thinking"))
          validateAgentThinkingOverride(
            ctx,
            overrides.thinking,
            configuredModel(definition.frontmatter),
            selected,
            ctx.model,
          );
      }
      validateAssignmentCwd(
        definition,
        agentCwd,
        ctx.cwd,
        scope,
        p.action,
        verifiedCwd ? crossDirectory : undefined,
      );
      if (resumed && resumed.id === ctx.sessionManager.getSessionId())
        fail(
          "invalid_request",
          "Cannot continue the controller's currently active Pi session.",
          p.action,
          actionDiagnosticDetails("active_session_conflict"),
        );
      const sessionArgs = resumed ? ["--session", resumed.path] : [];
      let releaseSessionActivation: (() => void) | undefined;
      const live = core ? [] : (await snapshots(ctx, signal)).agents.map(({ listed }) => listed);
      if (!agentDefinitionEnabled(definition))
        fail(
          "invalid_request",
          `Agent definition ${agentDefinition} is disabled; enable it through /herdsman → Definitions or choose another enabled definition`,
          p.action,
          {
            nextAction: `Enable ${agentDefinition} through /herdsman → Definitions or choose another enabled definition.`,
            ...actionDiagnosticDetails("definition_disabled"),
          },
        );
      try {
        validateAgentDefinitionReferences(definition, agentContext.definitions);
      } catch (error) {
        fail(
          "invalid_request",
          error instanceof Error ? error.message : String(error),
          p.action,
          actionDiagnosticDetails("definition_references_unavailable"),
        );
      }
      const labels = new Set(
        live
          .map((agent) => agent.label)
          .filter((agent): agent is string => typeof agent === "string"),
      );
      if (core) {
        for (const label of pendingStarts.keys()) labels.add(label);
        for (const label of runtimes.keys()) labels.add(label);
      }
      let reusableCompletedState: ManagedAgentState | undefined;
      try {
        if (resumed) {
          releaseSessionActivation = claimSessionActivationLock(resumed.path);
          const snapshot = await snapshots(ctx, signal);
          const savedStates = listAgentStates().filter(
            ({ state }) =>
              state.piSessionId === resumed.id ||
              (state.piSessionFile !== undefined &&
                samePersistedSessionPath(state.piSessionFile, resumed.path)),
          );
          if (savedStates.some(({ state }) => isFreshTerminalScope(state.workspaceId)))
            fail("invalid_request", "Herdr TUI cannot continue this execution", "continue");
          const exactState = savedStates.length === 1 ? savedStates[0]!.state : undefined;
          if (savedStates.length > 1)
            fail(
              "target_ambiguous",
              "Saved assignment has multiple authoritative managed states",
              p.action,
            );
          if (
            exactState &&
            !exactState.activeRequestId &&
            exactState.completedRequestId &&
            exactState.lastAck?.accepted &&
            exactState.lastAck.requestId === exactState.completedRequestId
          )
            reusableCompletedState = exactState;
          const states = savedStates.filter(({ state }) => !!state.activeRequestId);
          const representations = new Set(
            states.map(
              ({ state }) =>
                `${state.workspaceId}\0${state.agentLabel}\0${state.runId}\0${state.paneId}`,
            ),
          );
          const statePanes = new Set(
            savedStates.map(({ state }) => `${state.workspaceId}\0${state.paneId}`),
          );
          const closedReceipt = closedAssignmentReceipt(
            ctx.sessionManager.getBranch(),
            ctx.sessionManager.getSessionId(),
            resumed,
          );
          const ownerEntries = ctx.sessionManager.getBranch();
          const latestAccepted = acceptedAssignmentReceipts(
            ownerEntries,
            ctx.sessionManager.getSessionId(),
            resumed,
          ).at(-1);
          const terminalResults = latestAccepted
            ? ownerEntries.flatMap((entry, index) => {
                const details = agentResultDetails(entry);
                return details?.requestId === latestAccepted.requestId ? [{ index, details }] : [];
              })
            : [];
          const terminal = terminalResults[0];
          const historicalTerminal =
            states.length === 0 &&
            latestAccepted !== undefined &&
            terminalResults.length === 1 &&
            terminal!.index > latestAccepted.index &&
            terminal!.details.status === "failed" &&
            (terminal!.details.error as Record<string, unknown> | undefined)?.code === "aborted" &&
            terminal!.details.ownerSessionId === ctx.sessionManager.getSessionId() &&
            terminal!.details.piSessionId === resumed.id &&
            typeof terminal!.details.piSessionFile === "string" &&
            samePersistedSessionPath(terminal!.details.piSessionFile, resumed.path) &&
            terminal!.details.agentLabel === resumed.label &&
            terminal!.details.agentDefinition === resumed.definition &&
            validId(terminal!.details.runId as string) &&
            typeof terminal!.details.workspaceId === "string" &&
            terminal!.details.workspaceId.length > 0 &&
            typeof terminal!.details.paneId === "string" &&
            terminal!.details.paneId.length > 0;
          for (const agent of snapshot.liveAgents)
            if (
              herdrSessionsMatch(agent, expectedSession(resumed.id, resumed.path)) &&
              !savedStates.some(
                ({ state }) => !state.activeRequestId && state.completedRequestId,
              ) &&
              !statePanes.has(`${agent.workspace_id ?? ""}\0${agent.pane_id ?? ""}`)
            ) {
              if (
                historicalTerminal &&
                terminal!.details.workspaceId === agent.workspace_id &&
                terminal!.details.paneId === agent.pane_id &&
                agent.name ===
                  herdrAgentAlias(
                    terminal!.details.workspaceId as string,
                    resumed.label,
                    terminal!.details.runId as string,
                  ) &&
                typeof agent.pane_id === "string"
              ) {
                try {
                  const observed = await paneProcess(
                    pi,
                    ctx,
                    agent.pane_id,
                    signal,
                    undefined,
                    true,
                  );
                  if (observed && settledShell(observed, observed)) continue;
                } catch (error) {
                  if (
                    error instanceof OperationError &&
                    error.detail.operation === "herdr pane process-info" &&
                    error.detail.details?.herdrCode === "pane_not_found"
                  )
                    continue;
                  throw error;
                }
              }
              if (
                closedReceipt &&
                closedReceipt.workspace_id === agent.workspace_id &&
                closedReceipt.pane_id === agent.pane_id &&
                typeof agent.pane_id === "string"
              ) {
                try {
                  await paneProcess(pi, ctx, agent.pane_id, signal);
                } catch (error) {
                  if (
                    error instanceof OperationError &&
                    error.detail.operation === "herdr pane process-info" &&
                    error.detail.details?.herdrCode === "pane_not_found"
                  )
                    continue;
                  throw error;
                }
              }
              representations.add(
                `${agent.workspace_id ?? ""}\0${agent.name ?? ""}\0${agent.pane_id ?? ""}`,
              );
            }
          if (representations.size > 1)
            fail(
              "target_ambiguous",
              "The assignment session matched multiple managed agents",
              p.action,
            );
          if (representations.size === 1)
            fail(
              "agent_busy",
              "The exact Pi session is already represented by active managed work",
              p.action,
              {
                nextAction:
                  "Let that assignment finish, or close its exact agent if abandoning it, then retry.",
              },
            );
        }
        if (
          requestedLabel &&
          labels.has(requestedLabel) &&
          !(resumed && requestedLabel === resumed.label)
        )
          fail("agent_label_exists", `Agent label already exists: ${requestedLabel}`, p.action);
        const workspaceId = assignment!.workspaceId;
        if (isFreshTerminalScope(workspaceId) !== core)
          fail(
            "invalid_request",
            "Managed workspace does not match the terminal execution mode",
            p.action,
          );
        let label = requestedLabel ?? chooseLabel(agentDefinition, labels);
        if (!validAgentLabel(label))
          fail(
            "invalid_request",
            'Agent label must start with a lowercase letter, contain only lowercase letters, digits, "_" or "-", and be at most 32 characters',
            p.action,
          );
        requireCurrentLaunchArtifact(options.build, options.extensionPath, p.action);
        const continuationEvidence = resumed?.evidence;
        let nestedEvidence =
          scope.kind === "managed-agent" ? currentManagedEvidence(ctx) : undefined;
        if (
          scope.kind === "managed-agent" &&
          continuationEvidence?.projectAssignmentId &&
          continuationEvidence.projectAssignmentId !== nestedEvidence?.projectAssignmentId
        )
          fail(
            "invalid_request",
            "Historical Agent belongs to a different project assignment",
            "continue",
          );
        const projectAssignmentId =
          nestedEvidence?.projectAssignmentId ?? continuationEvidence?.projectAssignmentId;
        const projectEvidence =
          scope.kind === "root"
            ? await options.projectEvidence?.(ctx, signal)
            : nestedEvidence && projectAssignmentId
              ? await options.managedProjectEvidence?.(
                  ctx,
                  nestedEvidence.workspaceId,
                  projectAssignmentId,
                )
              : undefined;
        if (
          (scope.kind === "root" && continuationEvidence?.projectAssignmentId) ||
          (scope.kind === "managed-agent" && nestedEvidence?.projectAssignmentId)
        ) {
          if (!projectEvidence || projectEvidence.assignment.id !== projectAssignmentId)
            fail(
              "invalid_request",
              "Saved project evidence no longer has current assignment authority",
              "continue",
            );
        }
        const projectAssignment = projectEvidence?.assignment;
        const managerEvidence =
          scope.kind === "root" ? await options.managerEvidence?.(ctx, p.files ?? []) : undefined;
        const evidenceProjectAssignmentId = projectAssignmentId ?? projectAssignment?.id;
        let requiredEvidence = continuationEvidence
          ? [...continuationEvidence.inheritedEvidence, ...continuationEvidence.localEvidence]
          : scope.kind === "managed-agent"
            ? [
                ...(nestedEvidence?.inheritedEvidence ?? []),
                ...(nestedEvidence?.localEvidence ?? []),
              ]
            : (projectAssignment?.requiredEvidence ?? []);
        const currentEvidenceIds =
          continuationEvidence?.currentEvidenceIds ??
          nestedEvidence?.currentEvidenceIds ??
          (scope.kind === "root" ? projectAssignment?.currentEvidenceIds : undefined) ??
          [];
        let handoffAdditions: RequiredEvidence[] = [];
        let retainedSelections: MessageFileInput[] = [];
        const promoteMatchingEvidence = (file: string): MessageFileInput => {
          try {
            const [snapshot] = snapshotTextFiles([file], ctx.cwd, p.action, {
              maxBytes: 1024 * 1024,
            });
            if (!snapshot) return file;
            const digest = createHash("sha256").update(snapshot.text, "utf8").digest("hex");
            const matches = requiredEvidence.filter(
              (entry): entry is Extract<RequiredEvidence, { path: string }> =>
                "path" in entry && entry.sha256 === digest,
            );
            const named = matches.filter((entry) => entry.name === basename(file));
            const matched =
              named.length === 1 ? named[0] : matches.length === 1 ? matches[0] : undefined;
            if (!matched) return file;
            verifySemanticEvidenceReservation(matched.id, matched.ref!);
            readRequiredEvidenceSnapshot(matched.sourceAssignmentId, matched);
            return {
              kind: "retainedEvidence",
              ref: semanticEvidenceRef(matched),
              name: matched.name,
              path: matched.path,
              sha256: matched.sha256,
            };
          } catch {
            return file;
          }
        };
        if (p.action === "delegate" && p.retain === true) {
          const retainedEvidenceScope = nestedEvidence;
          if (scope.kind !== "managed-agent" || !retainedEvidenceScope)
            fail("invalid_request", "Managed-Agent evidence scope is unavailable", p.action);
          if (!retainedEvidenceScope.evidenceAssignmentId)
            fail(
              "invalid_request",
              "Managed-Agent evidence assignment identity is unavailable",
              p.action,
            );
          if (!retainedEvidenceScope.workspaceId || !retainedEvidenceScope.inheritedEvidence)
            fail("invalid_request", "Managed-Agent evidence scope is incomplete", p.action);
          if (!p.files?.length)
            fail(
              "invalid_request",
              "retain: true requires at least one file or result reference",
              p.action,
            );
          const state = readAgentState(process.env.PI_HERDSMAN_MAILBOX ?? "");
          if (
            !state?.activeRequestId ||
            state.projectAssignmentId !== retainedEvidenceScope.projectAssignmentId
          )
            fail(
              "invalid_request",
              "Managed-Agent assignment changed before evidence retention",
              p.action,
            );
          const supplied = resolveMessageFiles(ctx, p.files, p.action, requiredEvidence).map(
            (file) => (typeof file === "string" ? promoteMatchingEvidence(file) : file),
          );
          const existingPaths = new Set(
            requiredEvidence
              .filter(
                (entry): entry is Exclude<RequiredEvidence, { result: ResultBinding }> =>
                  !("result" in entry),
              )
              .map((entry) => resolve(entry.path)),
          );
          const existingRefs = new Set(
            requiredEvidence
              .filter(
                (entry): entry is Extract<RequiredEvidence, { result: ResultBinding }> =>
                  "result" in entry,
              )
              .map((entry) => entry.result.ref),
          );
          const additions: RequiredEvidence[] = [];
          const retainedPaths = new Set<string>();
          retainedSelections = supplied.flatMap<MessageFileInput>((file): MessageFileInput[] => {
            if (typeof file === "string") {
              let canonicalPath: string | undefined;
              try {
                canonicalPath = realpathSync(resolve(ctx.cwd, file));
              } catch {
                // Let snapshot validation report invalid paths as before.
              }
              if (
                canonicalPath &&
                (existingPaths.has(canonicalPath) || retainedPaths.has(canonicalPath))
              )
                return [];
              const [addition] = persistRequiredTextFiles(
                retainedEvidenceScope.evidenceAssignmentId,
                [file],
                ctx.cwd,
                p.action,
              );
              if (!addition || "result" in addition) return [];
              if (canonicalPath) retainedPaths.add(canonicalPath);
              additions.push(addition);
              return [
                {
                  kind: "retainedEvidence" as const,
                  ref: semanticEvidenceRef(addition),
                  name: addition.name,
                  path: addition.path,
                  sha256: addition.sha256,
                },
              ];
            }
            if ("kind" in file || existingRefs.has(file.ref)) return [file];
            const addition = {
              id: randomUUID(),
              name: file.ref,
              result: file,
            };
            additions.push(addition);
            return [file];
          });
          handoffAdditions = additions;
          const localEvidence = [...retainedEvidenceScope.localEvidence];
          for (const addition of additions)
            if (
              !localEvidence.some((entry) =>
                "result" in entry && "result" in addition
                  ? entry.result.ref === addition.result.ref
                  : "path" in entry && "path" in addition
                    ? entry.path === addition.path ||
                      (entry.sourceAssignmentId === addition.sourceAssignmentId &&
                        entry.name === addition.name &&
                        entry.sha256 === addition.sha256)
                    : false,
              )
            )
              localEvidence.push(addition);
          pi.appendEntry("pi-herdsman-agent-required-evidence", {
            version: 1,
            sessionId: ctx.sessionManager.getSessionId(),
            requestId: state.activeRequestId,
            runId: state.runId,
            ownerSessionId: state.ownerSessionId,
            workspaceId: state.workspaceId,
            agentLabel: state.agentLabel,
            paneId: state.paneId,
            projectAssignmentId: retainedEvidenceScope.projectAssignmentId,
            evidenceAssignmentId: retainedEvidenceScope.evidenceAssignmentId,
            taskEvidenceId: retainedEvidenceScope.taskEvidenceId,
            inheritedEvidence: retainedEvidenceScope.inheritedEvidence,
            localEvidence,
            ...(retainedEvidenceScope.currentEvidenceIds !== undefined
              ? {
                  currentEvidenceIds: [...retainedEvidenceScope.currentEvidenceIds],
                }
              : {}),
          });
          nestedEvidence = { ...retainedEvidenceScope, localEvidence };
          requiredEvidence = [...nestedEvidence.inheritedEvidence, ...localEvidence];
          p.retentionPersisted = true;
        }
        if (
          scope.kind === "managed-agent" &&
          readAgentState(process.env.PI_HERDSMAN_MAILBOX ?? "")?.projectAssignmentId &&
          !nestedEvidence
        )
          fail(
            "invalid_request",
            "Cannot verify this managed Agent's project evidence assignment",
            p.action,
          );
        const evidenceAssignmentId =
          continuationEvidence?.evidenceAssignmentId ?? assignment!.requestId;
        const agentDir = resolve(getAgentDir());
        if (!core) requireHerdrPiIntegration(agentDir);
        const taskEvidence = persistRequiredEvidenceSnapshot(
          evidenceAssignmentId,
          "work-assignment.md",
          p.task,
        );
        const inheritedEvidence = continuationEvidence
          ? continuationEvidence.inheritedEvidence
          : requiredEvidence;
        const localEvidence = [...(continuationEvidence?.localEvidence ?? []), taskEvidence];
        const evidenceMetadata = {
          ...(evidenceProjectAssignmentId
            ? { projectAssignmentId: evidenceProjectAssignmentId }
            : {}),
          evidenceAssignmentId,
          taskEvidenceId: taskEvidence.id,
          requiredEvidence: [...inheritedEvidence, ...localEvidence],
          inheritedEvidence,
          localEvidence,
          currentEvidenceIds,
        };
        const requiredFiles: MessageFileInput[] = requiredEvidence.map((entry) => {
          if ("result" in entry) return entry.result;
          try {
            verifySemanticEvidenceReservation(entry.id, entry.ref!);
            readRequiredEvidenceSnapshot(entry.sourceAssignmentId, entry);
          } catch {
            fail("invalid_request", `Required evidence ${entry.name} is unavailable`, p.action);
          }
          return {
            kind: "retainedEvidence",
            ref: semanticEvidenceRef(entry),
            name: entry.name,
            path: entry.path,
            sha256: entry.sha256,
          };
        });
        const verifiedEvidence = requiredEvidence.filter(
          (entry): entry is Extract<RequiredEvidence, { path: string }> => "path" in entry,
        );
        const explicitFiles = (
          p.action === "delegate" && p.retain === true
            ? retainedSelections
            : resolveMessageFiles(
                ctx,
                p.files,
                p.action,
                [...requiredEvidence, ...(managerEvidence?.retained ?? [])],
                managerEvidence?.roots,
              )
        ).map((file) => {
          if (typeof file !== "string") return file;
          try {
            const path = realpathSync(resolve(ctx.cwd, file));
            const result = requiredEvidence.find((entry) => {
              if (!("result" in entry)) return false;
              const resultPath = resolveResultRef(entry.result.canonicalRef);
              return resultPath && realpathSync(resultPath) === path;
            });
            if (result && "result" in result) return result.result;
          } catch {
            // Keep ordinary attachment validation in prepareMessageInput.
          }
          return promoteMatchingEvidence(file);
        });
        const selectedEvidenceIds = new Set<string>();
        for (const file of explicitFiles) {
          if (typeof file === "string") continue;
          const matched =
            "kind" in file
              ? requiredEvidence.find((entry) => !("result" in entry) && entry.ref === file.ref)
              : requiredEvidence.find(
                  (entry) => "result" in entry && entry.result.ref === file.ref,
                );
          if (matched) selectedEvidenceIds.add(matched.id);
        }
        for (const addition of handoffAdditions) selectedEvidenceIds.add(addition.id);
        const representedEvidenceIds = new Set<string>();
        const assignmentFiles = explicitFiles.flatMap((file) => {
          const index =
            typeof file === "string"
              ? -1
              : requiredEvidence.findIndex((entry) =>
                  "kind" in file
                    ? !("result" in entry) && entry.ref === file.ref
                    : "result" in entry && entry.result.ref === file.ref,
                );
          if (index < 0) return [file];
          const entry = requiredEvidence[index]!;
          if (!selectedEvidenceIds.has(entry.id)) return [file];
          if (representedEvidenceIds.has(entry.id)) return [];
          representedEvidenceIds.add(entry.id);
          return [requiredFiles[index]!];
        });
        for (const addition of handoffAdditions) {
          if (representedEvidenceIds.has(addition.id)) continue;
          const index = requiredEvidence.findIndex((entry) => entry.id === addition.id);
          if (index >= 0) {
            assignmentFiles.push(requiredFiles[index]!);
            representedEvidenceIds.add(addition.id);
          }
        }
        const parentTask =
          !continuationEvidence && nestedEvidence?.taskEvidenceId
            ? requiredEvidence.find((entry) => entry.id === nestedEvidence.taskEvidenceId)
            : undefined;
        if (!continuationEvidence && nestedEvidence?.taskEvidenceId && !parentTask)
          fail("invalid_request", "Owner work assignment is unavailable", p.action);
        const currentEvidence = currentEvidenceIds.map((id) => {
          const entry = requiredEvidence.find((item) => item.id === id);
          const inherited =
            continuationEvidence?.inheritedEvidence ??
            nestedEvidence?.inheritedEvidence ??
            requiredEvidence;
          if (!entry || !inherited.some((item) => item.id === id))
            fail("invalid_request", "Current evidence selection is invalid", p.action);
          return entry;
        });
        const automaticEvidence = [
          ...(parentTask ? [parentTask] : []),
          ...currentEvidence.filter((entry) => entry.id !== parentTask?.id),
        ];
        const automaticCurrentFiles: MessageFileInput[] = [];
        for (const entry of automaticEvidence) {
          if (selectedEvidenceIds.has(entry.id) || representedEvidenceIds.has(entry.id)) continue;
          const index = requiredEvidence.findIndex((item) => item.id === entry.id);
          automaticCurrentFiles.push(requiredFiles[index]!);
          representedEvidenceIds.add(entry.id);
        }
        const historicalEvidence = requiredEvidence.filter(
          (entry) =>
            !selectedEvidenceIds.has(entry.id) &&
            !currentEvidenceIds.includes(entry.id) &&
            entry.id !== parentTask?.id,
        );
        const manifest = historicalEvidence.length
          ? `\n\nEarlier retained evidence (available on demand):\n${historicalEvidence
              .map((entry) => `- ${semanticEvidenceRef(entry)} — ${entry.name}`)
              .join(
                "\n",
              )}\nConsult relevant entries with read_evidence when needed. You do not need to read every reference.`
          : "";
        const assignmentTask = `${p.task}${parentTask ? "\n\nThe owner work assignment supplied as evidence is context only; follow your current Task and do not expand its scope." : ""}`;
        let automaticReferenceFallback = false;
        let assignmentTaskToSend = assignmentTask;
        const referenceOnlyTask = () =>
          `${assignmentTask}\n\nCurrent evidence — reference-only batch:\n${automaticEvidence
            .filter((entry) => !selectedEvidenceIds.has(entry.id))
            .map((entry) => `- ${semanticEvidenceRef(entry)} — ${entry.name}`)
            .join(
              "\n",
            )}\nThis batch was not embedded. Use read_evidence to retrieve the items relevant to your task.`;
        const useReferenceOnlyBatch = () => {
          automaticReferenceFallback = true;
          assignmentTaskToSend = referenceOnlyTask();
        };
        const prepareAssignmentInput = (assignmentLabel: string, includeAutomatic = true) => {
          const fallbackManifest =
            includeAutomatic || !automaticCurrentFiles.length
              ? ""
              : `\n\nCurrent evidence — reference-only batch:\n${automaticEvidence
                  .filter((entry) => !selectedEvidenceIds.has(entry.id))
                  .map((entry) => `- ${semanticEvidenceRef(entry)} — ${entry.name}`)
                  .join(
                    "\n",
                  )}\nThis batch was not embedded. Use read_evidence to retrieve the items relevant to your task.`;
          const input = prepareMessageInput(
            `${assignmentTask}${fallbackManifest}`,
            [...(includeAutomatic ? automaticCurrentFiles : []), ...assignmentFiles],
            ctx.cwd,
            p.action,
            "Task",
            {
              inlineLimitBytes: limits.inline.bytes,
              verifiedEvidence,
              fileOrder: "textFirst",
              requireInline: true,
              fits: (text, resultBindings) => {
                const bindings = [...resultBindings];
                if (automaticReferenceFallback)
                  for (const entry of currentEvidence)
                    if (
                      "result" in entry &&
                      !bindings.some((binding) => binding.ref === entry.result.ref)
                    )
                      bindings.push(entry.result);
                return prospectiveAssignmentFits(
                  options.build,
                  assignment!.runId,
                  assignment!.ownerSessionId,
                  assignment!.workspaceId,
                  assignmentLabel,
                  text + manifest,
                  "",
                  assignment!.createdAt,
                  assignment!.requestId,
                  limits.mailbox.bytes,
                  bindings,
                  evidenceMetadata,
                );
              },
            },
          );
          if (!includeAutomatic) {
            const bindings = [...input.resultBindings];
            for (const entry of currentEvidence)
              if (
                !selectedEvidenceIds.has(entry.id) &&
                "result" in entry &&
                !bindings.some((binding) => binding.ref === entry.result.ref)
              )
                bindings.push(entry.result);
            if (
              !prospectiveAssignmentFits(
                options.build,
                assignment!.runId,
                assignment!.ownerSessionId,
                assignment!.workspaceId,
                assignmentLabel,
                input.text + manifest,
                "",
                assignment!.createdAt,
                assignment!.requestId,
                limits.mailbox.bytes,
                bindings,
                evidenceMetadata,
              )
            )
              fail(
                "invalid_request",
                "Current evidence references exceed the configured mailbox limit",
                p.action,
              );
            return {
              ...input,
              text: input.text + manifest,
              resultBindings: bindings,
            };
          }
          return { ...input, text: input.text + manifest };
        };
        const prepareAssignmentForLabel = (assignmentLabel: string) => {
          automaticReferenceFallback = false;
          assignmentTaskToSend = assignmentTask;
          try {
            return prepareAssignmentInput(assignmentLabel);
          } catch (error) {
            if (
              !(error instanceof OperationError) ||
              error.detail.details?.capacity !== true ||
              !automaticCurrentFiles.length
            )
              throw error;
            useReferenceOnlyBatch();
            return prepareAssignmentInput(assignmentLabel, false);
          }
        };
        // The label is knowable until a mailbox collision changes it; only Herdr's
        // pane identity remains unknown until startup returns.
        assignmentInput = prepareAssignmentForLabel(label);
        const preparedBody = expandAgentBodyFiles(
          definition.body,
          assignmentInput.canonicalPaths,
          p.action,
        );
        const preparedDefinition =
          preparedBody === definition.body ? definition : { ...definition, body: preparedBody };
        const childDepth = childAgentDepth(scope);
        const effectiveDefinition = projectAgentDefinition(
          preparedDefinition,
          agentScopeAtDepth(childDepth, maxAgentDepth),
        );
        const delegationEnabled = agentDefinitionDelegationEnabled(effectiveDefinition);
        const runId = assignment!.runId;
        const owner = assignment!.ownerSessionId;
        const verifiedRootSessionId =
          scope.kind === "managed-agent"
            ? options.managedAgentRootSessionId?.(ctx)
            : ctx.sessionManager.getSessionId();
        if (!verifiedRootSessionId?.trim())
          throw new Error("Verified ownership root session is unavailable");
        const forwardingSession =
          scope.kind === "managed-agent"
            ? (process.env.PI_SUBAGENT_PARENT_SESSION ?? owner)
            : owner;
        const configuredPlacement = readConfig().spawnPlacement;
        const placement = core
          ? undefined
          : await physicalPlacement(ctx, label, configuredPlacement, signal);
        const placementRevalidator =
          scope?.kind !== "managed-agent" && configuredPlacement === "tab"
            ? async (current: HerdrStartPlacement): Promise<HerdrStartPlacement> => {
                if (current.kind !== "tab") return current;
                const candidate = await reusableLeadTab(ctx, signal);
                return {
                  kind: "tab",
                  label: current.label,
                  ...(candidate ? { tabId: candidate } : {}),
                };
              }
            : undefined;
        let mailbox = agentMailboxPath(workspaceId, label);
        let releaseClaim: (() => void) | undefined;
        while (true) {
          try {
            releaseClaim = claimAgentMailbox(mailbox);
          } catch (error) {
            if (!(error instanceof MailboxClaimOccupiedError)) {
              throw error;
            }
            if (resumed) labels.delete(resumed.label);
            else labels.add(label);
            if (requestedLabel) {
              fail("agent_label_exists", `Agent label already exists: ${label}`, p.action);
            }
            labels.add(label);
            label = chooseLabel(agentDefinition, labels);
            if (!validAgentLabel(label))
              fail(
                "invalid_request",
                'Agent label must start with a lowercase letter, contain only lowercase letters, digits, "_" or "-", and be at most 32 characters',
                p.action,
              );
            assignmentInput = prepareAssignmentForLabel(label);
            mailbox = agentMailboxPath(workspaceId, label);
            continue;
          }
          try {
            if (!requestedLabel && guardMailboxOccupancy(mailbox, label, p.action, false)) {
              releaseClaim();
              releaseClaim = undefined;
              labels.add(label);
              label = chooseLabel(agentDefinition, labels);
              if (!validAgentLabel(label))
                fail(
                  "invalid_request",
                  'Agent label must start with a lowercase letter, contain only lowercase letters, digits, "_" or "-", and be at most 32 characters',
                  p.action,
                );
              assignmentInput = prepareAssignmentForLabel(label);
              mailbox = agentMailboxPath(workspaceId, label);
              continue;
            }
            if (
              requestedLabel &&
              !(
                resumed &&
                reusableCompletedState &&
                mailbox ===
                  agentMailboxPath(
                    reusableCompletedState.workspaceId,
                    reusableCompletedState.agentLabel,
                  ) &&
                (() => {
                  const current = readAgentState(mailbox);
                  return (
                    !!current &&
                    current.piSessionId === resumed.id &&
                    !current.activeRequestId &&
                    current.completedRequestId === reusableCompletedState.completedRequestId &&
                    current.lastAck?.accepted === true &&
                    current.lastAck.requestId === current.completedRequestId &&
                    !unacknowledgedRequestExists(mailbox, current) &&
                    !readPendingAsk(mailbox, current) &&
                    !readResult(mailbox, current.completedRequestId!)
                  );
                })()
              )
            )
              guardMailboxOccupancy(mailbox, label, p.action, true);
            break;
          } catch (error) {
            if (releaseClaim) releaseClaim();
            releaseClaim = undefined;
            throw error;
          }
        }
        const pendingStart: PendingStart = {
          label,
          runId,
          definition: agentDefinition,
          requestId: assignment!.requestId,
          ...(p.task !== undefined ? { task: p.task } : {}),
          startedAt: Date.now(),
          ...(scope.kind === "managed-agent" && process.env.PI_HERDSMAN_LABEL
            ? { parentLabel: process.env.PI_HERDSMAN_LABEL }
            : {}),
        };
        pendingStarts.set(label, pendingStart);
        options.onChanged();
        let promptPaths: string[] = [];
        let promptWriteFailed = false;
        let accepted = false;
        const preparedBootstrap: Array<{
          id: string;
          commit?: () => void | Promise<void>;
        }> = [];
        let historicalMailboxPreflightFailed = false;
        try {
          try {
            promptPaths = writePrivatePromptSnapshots([
              ...(preparedDefinition.body ? [preparedDefinition.body] : []),
              core ? sharedAgentInstructions(false) : SHARED_AGENT_INSTRUCTIONS,
            ]);
          } catch (error) {
            promptWriteFailed = true;
            throw error;
          }
          invalidateRuntime(label);
          const resetRelease = claimAssignmentLock(mailbox, p.action, {
            label,
          });
          try {
            if (resumed && !reusableCompletedState) {
              try {
                requireHistoricalMailboxCleared(mailbox, true);
              } catch (error) {
                historicalMailboxPreflightFailed = true;
                throw error;
              }
            }
            if (core) {
              if (readdirSync(mailbox).some((name) => name !== ".starting"))
                throw new Error("Core requires a fresh mailbox; preserving existing evidence");
            } else resetAgentMailbox(mailbox);
          } finally {
            resetRelease();
          }
          let ownerDisplay = scope.kind === "root" ? initiatingRootGeneration?.role : undefined;
          if (scope.kind === "managed-agent") {
            const definition = process.env.PI_HERDSMAN_AGENT_DEFINITION;
            const parentLabel = process.env.PI_HERDSMAN_LABEL;
            if (!definition || !parentLabel)
              throw new Error("Managed-Agent launch is missing its definition or label");
            ownerDisplay = displayIdentity(definition, parentLabel);
          }
          if (!ownerDisplay) throw new Error("Verified direct owner role is unavailable");
          let reservedChildSessionId: string | undefined;
          if (p.action === "delegate") {
            const registrations = new Map<string, ManagedAgentBootstrapPrepare>();
            let open = true;
            let preparing = true;
            let registrationError: Error | undefined;
            const participants: Array<{ id: string; payload: string }> = [];
            try {
              pi.events.emit(MANAGED_AGENT_BOOTSTRAP_EVENT, {
                protocol: 1,
                phase: "prepare",
                context: ctx,
                agent: label,
                reserveChildSessionId() {
                  if (!preparing) throw new Error("Managed-Agent bootstrap preparation is closed");
                  return (reservedChildSessionId ??= randomUUID());
                },
                register(id: string, prepare: ManagedAgentBootstrapPrepare) {
                  if (!open) throw new Error("Managed-agent bootstrap registration is closed");
                  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)) {
                    registrationError ??= new Error(
                      "Invalid managed-agent bootstrap participant ID",
                    );
                    return;
                  }
                  if (registrations.has(id)) {
                    registrationError ??= new Error(
                      `Duplicate managed-agent bootstrap participant ID: ${id}`,
                    );
                    return;
                  }
                  if (typeof prepare !== "function") {
                    registrationError ??= new Error(
                      "Invalid managed-agent bootstrap prepare callback",
                    );
                    return;
                  }
                  registrations.set(id, prepare);
                },
              });
              open = false;
              if (registrationError) throw registrationError;
              if (core && (registrations.size || reservedChildSessionId))
                fail(
                  "invalid_request",
                  "Core does not support external bootstrap participants",
                  p.action,
                );
              for (const [id, prepare] of registrations) {
                const result = await prepare();
                if (result !== undefined) {
                  if (
                    !result ||
                    typeof result.payload !== "string" ||
                    (result.commit !== undefined && typeof result.commit !== "function")
                  )
                    throw new Error(
                      `Invalid preparation from managed-agent bootstrap participant "${id}"`,
                    );
                  participants.push({ id, payload: result.payload });
                  preparedBootstrap.push({
                    id,
                    ...(result.commit ? { commit: result.commit } : {}),
                  });
                }
              }
            } finally {
              open = false;
              preparing = false;
            }
            if (participants.length)
              writeAgentBootstrap(mailbox, {
                version: 5,
                build: options.build,
                runId,
                ownerSessionId: owner,
                workspaceId,
                agentLabel: label,
                ...(reservedChildSessionId ? { childSessionId: reservedChildSessionId } : {}),
                participants,
              });
          }
          const env = [
            `PI_HERDSMAN_MAILBOX=${mailbox}`,
            `PI_HERDSMAN_RUN_ID=${runId}`,
            `PI_HERDSMAN_OWNER_SESSION_ID=${owner}`,
            `PI_HERDSMAN_ROOT_SESSION_ID=${verifiedRootSessionId}`,
            `PI_HERDSMAN_OWNER_DISPLAY=${ownerDisplay}`,
            `PI_SUBAGENT_PARENT_SESSION=${forwardingSession}`,
            `PI_HERDSMAN_LABEL=${label}`,
            `PI_HERDSMAN_WORKSPACE_ID=${workspaceId}`,
            `PI_HERDSMAN_AGENT_DEFINITION=${agentDefinition}`,
            `PI_HERDSMAN_DEPTH=${childDepth}`,
            `PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS=${JSON.stringify(
              delegationEnabled ? effectiveDefinition.frontmatter.agents : [],
            )}`,
            ...(effectiveDefinition.frontmatter.extensions?.some((source) =>
              source.startsWith("npm:"),
            )
              ? []
              : ["PI_OFFLINE=1"]),
          ];
          const configured = configuredModel(effectiveDefinition.frontmatter);
          // Use the same controller snapshot for validation, argv, and verification.
          const inheritedModel = ctx.model;
          const inheritedThinking = pi.getThinkingLevel();
          const assignmentModel = overrides && validateAgentModelOverridePolicy(ctx, overrides);
          const childModel = resolveChildModel({
            assignment: assignmentModel
              ? {
                  provider: assignmentModel.provider,
                  token: modelToken(assignmentModel),
                }
              : undefined,
            configured,
            inherited: inheritedModel
              ? {
                  provider: inheritedModel.provider,
                  token: modelToken(inheritedModel),
                }
              : undefined,
          });
          const thinkingOverrideModel =
            overrides && Object.hasOwn(overrides, "thinking")
              ? validateAgentThinkingOverride(
                  ctx,
                  overrides.thinking,
                  configured,
                  assignmentModel,
                  inheritedModel,
                )
              : undefined;
          const assignmentThinking =
            overrides?.thinking ?? (overrides?.model === undefined ? undefined : null);
          const thinking = resolveLaunchThinking(
            effectiveDefinition,
            inheritedThinking,
            assignmentThinking,
          ) as (typeof VALID_THINKING_LEVELS)[number] | undefined;
          const thinkingMode =
            thinking !== undefined && overrides?.thinking === undefined ? "clamp" : undefined;
          let expectedStartupModel: StartupModelExpectation | undefined;
          const exactOverrideModel = thinkingOverrideModel ?? assignmentModel;
          if (exactOverrideModel) {
            expectedStartupModel = {
              provider: exactOverrideModel.provider,
              id: exactOverrideModel.id,
              requireCatalog: true,
              thinking,
              thinkingMode,
            };
          } else if (childModel.kind === "use" && childModel.provider === undefined) {
            expectedStartupModel = { selector: childModel.model, thinking, thinkingMode };
          } else if (inheritedModel) {
            expectedStartupModel = {
              ...inheritedStartupModelExpectation(ctx.modelRegistry, inheritedModel),
              thinking,
              thinkingMode,
            };
          } else if (thinking !== undefined) {
            expectedStartupModel = { thinking, thinkingMode };
          }
          if (expectedStartupModel)
            env.push(`${EXPECTED_STARTUP_MODEL_ENV}=${JSON.stringify(expectedStartupModel)}`);
          const launchArgs = agentLaunchArgs(effectiveDefinition, {
            ...(effectiveDefinition.body ? { bodyPromptPath: promptPaths[0] } : {}),
            sharedPromptPath: promptPaths[effectiveDefinition.body ? 1 : 0],
            cwd: agentCwd,
            managedAgent: true,
            approveProject: verifiedCwd
              ? !crossDirectory && agentContext.projectTrusted
              : sameCwd(agentCwd, ctx.cwd)
                ? agentContext.projectTrusted
                : undefined,
            inheritedThinking,
            modelDecision: childModel,
            assignmentThinking,
          });
          const expectedBuildArgs = [
            `--${AGENT_EXPECTED_BUILD_FLAG}`,
            formatExpectedBuildArgument(options.build),
          ];
          // Role/profile preflight may have changed while this assignment was prepared.
          assertRootDelegationAllowed();
          const launchConfig = readConfig();
          if (launchConfig.maxAgentDepth !== maxAgentDepth)
            fail(
              "invalid_request",
              `maxAgentDepth changed from ${maxAgentDepth} to ${launchConfig.maxAgentDepth} while this Agent was being prepared, so it was not started; retry the delegation under the new limit`,
              p.action,
            );
          const checkLaunchAuthority = (launchCwd: string) => {
            const legacy = new Map<string, Set<string>>();
            if (!verifiedCwd) return legacy;
            assertRootDelegationAllowed();
            if (!delegationCwdEnabled())
              fail(
                "invalid_request",
                "Working directory override was disabled during preflight; retry delegation",
                "delegate",
              );
            const assignments = crossDirectory ? readDelegationProjectAssignments() : undefined;
            const current = resolveDelegationCwd(requestedCwd, ctx.cwd);
            const stillCrossDirectory = !sameCwd(current.cwd, ctx.cwd);
            if (
              launchCwd !== verifiedCwd.cwd ||
              current.cwd !== verifiedCwd.cwd ||
              current.dev !== verifiedCwd.dev ||
              current.ino !== verifiedCwd.ino ||
              stillCrossDirectory !== crossDirectory
            )
              fail(
                "invalid_request",
                "Working directory changed during preflight; retry delegation",
                "delegate",
              );
            for (const matches of assignments?.values() ?? []) {
              for (const { assignment } of matches) {
                // Manager publication records the verified canonical checkout
                // path. Compare against the physical target, without following
                // a redirect at a stale recorded path.
                if (assignment.checkoutPath) {
                  if (cwdIsWithin(assignment.checkoutPath, current.cwd)) rejectAssignedCheckout();
                  continue;
                }
                const checkout = legacyAssignmentCheckout(assignment);
                if (!checkout || !cwdIsWithin(checkout, current.cwd)) continue;
                const repositories = legacy.get(checkout) ?? new Set<string>();
                repositories.add(assignment.repoKey);
                legacy.set(checkout, repositories);
              }
            }
            return legacy;
          };
          const rejectAssignedCheckout = (): never =>
            fail(
              "invalid_request",
              "Working directory is inside a Manager-assigned checkout",
              "delegate",
            );
          const recheckModelPolicy = () => {
            if (!overrides) return;
            const current = validateAgentModelOverridePolicy(ctx, overrides);
            if (
              current &&
              (current.provider !== assignmentModel?.provider || current.id !== assignmentModel.id)
            )
              fail(
                "invalid_request",
                "Requested model changed during preparation; retry delegation",
                "delegate",
              );
          };
          const assertLaunchAuthorized = (launchCwd: string) => {
            const legacy = checkLaunchAuthority(launchCwd);
            if (!legacy.size) {
              recheckModelPolicy();
              return;
            }
            return (async () => {
              // Probe only exact legacy session cwd candidates containing the target,
              // once per checkout, not every repository or branch in authority.
              const observed = new Map<string, string | undefined>();
              for (const checkout of legacy.keys()) {
                const topology = await runHerdr(pi, ctx, ["worktree", "list", "--cwd", checkout], {
                  signal,
                  timeout: 10_000,
                }).catch(() => undefined);
                if (
                  typeof topology?.source?.repo_key !== "string" ||
                  !Array.isArray(topology.worktrees)
                )
                  fail(
                    "invalid_request",
                    "Unable to verify the legacy Manager checkout; retry delegation",
                    "delegate",
                  );
                const placement = resolveAssignmentCheckout({}, topology.worktrees, checkout);
                if (placement.status === "conflict")
                  fail(
                    "invalid_request",
                    "Legacy Manager checkout placement is ambiguous; retry delegation",
                    "delegate",
                  );
                observed.set(
                  checkout,
                  placement.status === "matched" ? topology.source.repo_key : undefined,
                );
              }
              // No assignment-authority lock spans a Herdr call. Recheck all
              // authority and cwd after the probes and reject unseen candidates.
              for (const [checkout, repositories] of checkLaunchAuthority(launchCwd)) {
                if (!observed.has(checkout))
                  fail(
                    "invalid_request",
                    "Manager checkout assignments changed during preflight; retry delegation",
                    "delegate",
                  );
                const repo = observed.get(checkout);
                if (repo !== undefined && repositories.has(repo)) rejectAssignedCheckout();
              }
              recheckModelPolicy();
            })();
          };
          const invocation: PreparedAgentInvocation = {
            label,
            runId,
            cwd: agentCwd,
            extensionPath: options.extensionPath,
            build: options.build,
            agentArgs: [...launchArgs, ...expectedBuildArgs],
            env,
            signal,
          };
          if (attempt.kind === "core") {
            const freshOwner = attempt.owner;
            await freshOwner.verify(ctx);
            const reservation = reservePiSession(agentCwd, freshOwner.sessionDirectory());
            reservedChildSessionId = reservation.id;
            releaseSessionActivation = claimSessionActivationLock(reservation.path);
            requireCurrentLaunchArtifact(options.build, options.extensionPath, p.action);
            assertRootDelegationAllowed();
            try {
              attempt.dispatch = await freshOwner.launch(ctx, {
                ...invocation,
                session: reservation,
                assertAuthorized() {
                  signal?.throwIfAborted();
                  if (
                    !active ||
                    coreTerminal?.owner() !== freshOwner ||
                    options.rootAgentAdmissionBlocked?.() ||
                    !sameCwd(agentCwd, ctx.cwd) ||
                    ctx.isProjectTrusted() !== agentContext.projectTrusted ||
                    readConfig().maxAgentDepth !== maxAgentDepth
                  )
                    fail(
                      "invalid_request",
                      "Launch authority changed during preparation",
                      p.action,
                    );
                  assertRootDelegationAllowed();
                  recheckModelPolicy();
                  requireCurrentLaunchArtifact(options.build, options.extensionPath, p.action);
                },
              });
            } catch (error) {
              if (error instanceof TerminalLaunchUnverified) attempt.dispatch = "unverified";
              throw error;
            }
          } else
            attempt.started = await attempt.terminal.launch(ctx, {
              ...invocation,
              agentDir,
              ...(verifiedCwd || overrides ? { assertLaunchAuthorized } : {}),
              placement: placement!,
              ...(placementRevalidator ? { placementRevalidator } : {}),
              agentArgs: [
                ...launchArgs,
                ...(reservedChildSessionId && preparedBootstrap.length
                  ? ["--session-id", reservedChildSessionId]
                  : []),
                ...sessionArgs,
                ...expectedBuildArgs,
              ],
            });
          const exitBinding =
            core && attempt.dispatch !== "unverified" ? attempt.dispatch : undefined;
          const startedPane = core ? exitBinding?.paneId : attempt.started?.paneId;
          if (!startedPane) fail("pane_not_ready", "Launch did not identify a terminal", p.action);
          const outcome = await waitForStartupOutcome(mailbox, {
            timeoutMs: 30_000,
            signal,
          }).catch((error: unknown) => {
            if (error instanceof DOMException && error.name === "TimeoutError") return undefined;
            throw error;
          });
          if (!outcome) {
            if (core)
              fail("pane_not_ready", "Core Agent did not report a startup outcome", p.action);
            let startupDiagnostic: string | undefined;
            let startupProcess: Record<string, unknown> | undefined;
            try {
              const result = await pi.exec(
                "herdr",
                ["pane", "read", startedPane, "--source", "recent-unwrapped", "--lines", "40"],
                { cwd: ctx.cwd, signal, timeout: 5_000 },
              );
              if (result.code === 0 && !result.killed) {
                const bytes = Buffer.from(
                  `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim(),
                  "utf8",
                );
                if (bytes.length) {
                  let start = Math.max(0, bytes.length - 4096);
                  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
                  startupDiagnostic = bytes.subarray(start).toString("utf8");
                }
              }
            } catch {
              // Startup evidence is advisory; preserve the original failure.
            }
            try {
              const process = await paneProcess(
                pi,
                ctx,
                startedPane,
                undefined,
                undefined,
                true,
                2_000,
              );
              if (process?.pane_id === startedPane)
                startupProcess = {
                  pane_id: process.pane_id,
                  shell_pid: process.shell_pid,
                  foreground_processes: (process.foreground_processes ?? []).map(
                    ({ argv0, state }) => ({
                      ...(argv0 ? { argv0 } : {}),
                      ...(state ? { state } : {}),
                    }),
                  ),
                };
            } catch {
              // Process evidence is optional; preserve the original failure.
            }
            fail(
              "pane_not_ready",
              "Agent did not report a startup outcome",
              p.action,
              startupDiagnostic || startupProcess
                ? {
                    details: {
                      ...(startupDiagnostic ? { startupDiagnostic } : {}),
                      ...(startupProcess ? { startupProcess } : {}),
                    },
                  }
                : {},
            );
          }
          if (
            !sameAgentLaunch(outcome, {
              runId,
              ownerSessionId: owner,
              workspaceId,
              agentLabel: label,
              paneId: startedPane,
            })
          )
            fail("target_not_found", "Managed Agent startup identity did not match", p.action);
          requireCompatibleBuild(options.build, outcome.build, p.action, `Agent ${label} startup`);
          if (outcome.status === "failed")
            fail(
              "pane_not_ready",
              `Managed Agent initialization failed: ${outcome.error}`,
              p.action,
              { details: { stage: outcome.stage } },
            );
          const state = readAgentState(mailbox);
          if (!state)
            fail("internal_failure", "Agent reported ready without managed state", p.action);
          if (
            state.runId !== runId ||
            state.ownerSessionId !== owner ||
            state.workspaceId !== workspaceId ||
            state.agentLabel !== label ||
            state.paneId !== startedPane
          )
            fail(
              "target_not_found",
              "Managed Agent state identity did not match startup",
              p.action,
            );
          if (reservedChildSessionId && state.piSessionId !== reservedChildSessionId)
            fail(
              "target_not_found",
              "Managed Agent started with an unexpected Pi session ID",
              p.action,
            );
          requireCompatibleBuild(
            options.build,
            state.build,
            p.action,
            `Agent ${label} in pane ${startedPane}`,
          );
          const expectedHerdrAgent = core
            ? undefined
            : herdrAgentAlias(workspaceId, label, state.runId);
          let launch: LaunchProof;
          if (core) {
            if (!exitBinding)
              fail("pane_not_ready", "Core launch binding is unavailable", p.action);
            exitBinding.verifyStartup(outcome);
            if (
              state.piSessionFile !== exitBinding.session.path ||
              state.rootSessionId !== verifiedRootSessionId
            )
              fail(
                "target_not_found",
                "Core reserved session file or ownership root mismatch",
                p.action,
              );
            launch = { kind: "core", owner: attempt.owner, binding: exitBinding };
          } else {
            const identity = attempt.terminal.verifyLaunch(attempt.started, expectedHerdrAgent, {
              label,
              paneId: startedPane,
              operation: p.action,
            });
            launch = { kind: "tui", identity };
          }
          const started = core ? undefined : attempt.started;
          const runtime: Runtime = {
            label,
            ...(expectedHerdrAgent && { herdrAgent: expectedHerdrAgent }),
            workspaceId,
            paneId: startedPane,
            ...(launch.kind === "core" && { exitExecution: { binding: launch.binding } }),
            cwd: started?.cwd ?? agentCwd,
            runId: state.runId,
            ownerSessionId: owner,
            rootSessionId: state.rootSessionId,
            mailboxPath: mailbox,
            piSessionId: state.piSessionId,
            piSessionFile: state.piSessionFile,
            agentDefinition,
            model: started?.agent?.model ?? null,
            thinking: started?.agent?.thinking ?? null,
          };
          validateIdentity(runtime, state);
          // Herdr chooses the pane only while starting. Re-render now that the
          // authoritative final envelope identity is known.
          const prepareFinalAssignment = () => {
            const input = prepareMessageInput(
              assignmentTaskToSend,
              [...(!automaticReferenceFallback ? automaticCurrentFiles : []), ...assignmentFiles],
              ctx.cwd,
              p.action,
              "Task",
              {
                inlineLimitBytes: limits.inline.bytes,
                mailboxLimitBytes: limits.mailbox.bytes,
                verifiedEvidence,
                fileOrder: "textFirst",
                requireInline: true,
                serializedBytes: (text, resultBindings) => {
                  const bindings = [...resultBindings];
                  if (automaticReferenceFallback)
                    for (const entry of currentEvidence)
                      if (
                        "result" in entry &&
                        !bindings.some((binding) => binding.ref === entry.result.ref)
                      )
                        bindings.push(entry.result);
                  return requestRecordBytesFor(
                    options.build,
                    runtime,
                    "task",
                    text + manifest,
                    undefined,
                    assignment!.createdAt,
                    assignment!.requestId,
                    bindings,
                    evidenceMetadata,
                  );
                },
              },
            );
            return { ...input, text: input.text + manifest };
          };
          try {
            assignmentInput = prepareFinalAssignment();
          } catch (error) {
            if (
              automaticReferenceFallback ||
              !automaticCurrentFiles.length ||
              !(error instanceof OperationError) ||
              error.detail.details?.capacity !== true
            )
              throw error;
            useReferenceOnlyBatch();
            assignmentInput = prepareFinalAssignment();
          }
          if (automaticReferenceFallback) {
            const bindings = [...assignmentInput.resultBindings];
            for (const entry of currentEvidence)
              if (
                "result" in entry &&
                !bindings.some((binding) => binding.ref === entry.result.ref)
              )
                bindings.push(entry.result);
            assignmentInput = { ...assignmentInput, resultBindings: bindings };
          }
          if (!core)
            await validateIntegration(runtime, ctx, {
              signal,
              waitForSession: true,
            });
          for (const participant of preparedBootstrap) await participant.commit?.();
          runtimes.set(label, runtime);
          options.onChanged();
          const requestId = await submit(
            runtime,
            "task",
            assignmentInput!.text,
            ctx,
            signal,
            undefined,
            assignment!.createdAt,
            assignment!.requestId,
            p.action,
            assignmentInput!.resultBindings,
            {
              waitForLock: true,
              launch,
              evidence: evidenceMetadata,
              beforeWrite: async (publish) => {
                assertRootDelegationAllowed();
                if (nestedEvidence) {
                  const current = currentManagedEvidence(ctx);
                  if (
                    !current ||
                    current.projectAssignmentId !== nestedEvidence.projectAssignmentId ||
                    current.evidenceAssignmentId !== nestedEvidence.evidenceAssignmentId ||
                    current.taskEvidenceId !== nestedEvidence.taskEvidenceId ||
                    JSON.stringify(current.inheritedEvidence) !==
                      JSON.stringify(nestedEvidence.inheritedEvidence) ||
                    JSON.stringify(current.currentEvidenceIds ?? []) !==
                      JSON.stringify(nestedEvidence.currentEvidenceIds ?? []) ||
                    JSON.stringify(current.localEvidence) !==
                      JSON.stringify(nestedEvidence.localEvidence)
                  )
                    throw new Error(
                      "Managed-Agent project assignment or required evidence changed during child startup; retry delegation",
                    );
                }
                if (continuationEvidence && resumed) {
                  const savedPath = canonicalSessionPath(resumed.path);
                  const saved = SessionManager.open(savedPath);
                  const identity = sessionAgentIdentity(saved.getEntries(), saved.getSessionId());
                  if (
                    savedPath !== resumed.path ||
                    saved.getSessionId() !== resumed.id ||
                    identity?.definition !== resumed.definition ||
                    identity.label !== resumed.label
                  )
                    throw new Error(
                      "The exact saved assignment identity changed during continuation; retry",
                    );
                  const branch = saved.getBranch();
                  const entries = requiredEvidenceEntriesForRequest(
                    branch,
                    continuationEvidence.requestId,
                  );
                  const latestEvidence = [...branch]
                    .reverse()
                    .find(
                      (entry: any) =>
                        entry?.type === "custom" &&
                        entry.customType === "pi-herdsman-agent-required-evidence",
                    ) as any;
                  const record = entries.at(-1)?.data;
                  if (
                    !consistentRequiredEvidenceUpdates(entries) ||
                    (continuationEvidence.terminal &&
                      latestEvidence?.data?.requestId !== continuationEvidence.requestId) ||
                    !record ||
                    record.requestId !== continuationEvidence.requestId ||
                    record.projectAssignmentId !== continuationEvidence.projectAssignmentId ||
                    record.evidenceAssignmentId !== continuationEvidence.evidenceAssignmentId ||
                    record.taskEvidenceId !== continuationEvidence.taskEvidenceId ||
                    JSON.stringify(record.inheritedEvidence) !==
                      JSON.stringify(continuationEvidence.inheritedEvidence) ||
                    JSON.stringify(record.currentEvidenceIds ?? []) !==
                      JSON.stringify(continuationEvidence.currentEvidenceIds ?? []) ||
                    JSON.stringify(record.localEvidence) !==
                      JSON.stringify(continuationEvidence.localEvidence)
                  )
                    throw new Error("Saved assignment evidence changed during continuation; retry");
                  if (
                    continuationEvidence.terminal &&
                    (() => {
                      const expected = continuationEvidence.terminal!;
                      const records = ctx.sessionManager
                        .getEntries()
                        .map(agentResultDetails)
                        .filter(
                          (details): details is Record<string, unknown> =>
                            !!details &&
                            (details.requestId === expected.requestId ||
                              details.runId === expected.runId),
                        );
                      return (
                        !records.length ||
                        records.some((details) => !sameTerminalProvenance(details, expected))
                      );
                    })()
                  )
                    throw new Error(
                      "Saved assignment terminal proof changed during continuation; retry",
                    );
                }
                if (!projectEvidence || !projectAssignment) {
                  if (
                    continuationEvidence?.projectAssignmentId ||
                    nestedEvidence?.projectAssignmentId
                  )
                    throw new Error(
                      "Project assignment authority is no longer current; retry delegation",
                    );
                  if (managerEvidence) await managerEvidence.revalidate(publish);
                  return;
                }
                await projectEvidence.revalidate(async () => {
                  if (scope.kind === "root") {
                    const current = await options.projectEvidence?.(ctx, signal);
                    if (
                      !current ||
                      current.assignment.id !== projectAssignment.id ||
                      (!resumed &&
                        (JSON.stringify(current.assignment.requiredEvidence ?? []) !==
                          JSON.stringify(requiredEvidence) ||
                          JSON.stringify(current.assignment.currentEvidenceIds ?? []) !==
                            JSON.stringify(projectAssignment.currentEvidenceIds ?? [])))
                    )
                      throw new Error(
                        "Project assignment or required evidence changed during Agent startup; retry delegation",
                      );
                    await current.publishIfCurrent((latest) => {
                      if (
                        !latest ||
                        latest.id !== current.assignment.id ||
                        (!resumed &&
                          (JSON.stringify(latest.requiredEvidence ?? []) !==
                            JSON.stringify(current.assignment.requiredEvidence ?? []) ||
                            JSON.stringify(latest.currentEvidenceIds ?? []) !==
                              JSON.stringify(current.assignment.currentEvidenceIds ?? [])))
                      )
                        throw new Error(
                          "Project assignment or required evidence changed during Agent startup; retry delegation",
                        );
                      publish();
                    });
                  } else {
                    const current =
                      nestedEvidence && projectAssignmentId
                        ? await options.managedProjectEvidence?.(
                            ctx,
                            nestedEvidence.workspaceId,
                            projectAssignmentId,
                          )
                        : undefined;
                    if (!current || current.assignment.id !== projectAssignment.id)
                      throw new Error(
                        "Project assignment or required evidence changed during Agent startup; retry delegation",
                      );
                  }
                });
              },
            },
          );
          accepted = true;
          let historyWarning: string | undefined;
          try {
            if (ctx.sessionManager.getSessionId() !== runtime.ownerSessionId)
              throw new Error("Owner session changed");
            pi.appendEntry(ACCEPTED_ASSIGNMENT_ENTRY, {
              version: 1,
              action: p.action,
              owner_session_id: runtime.ownerSessionId,
              session_id: runtime.piSessionId,
              session_path: runtime.piSessionFile,
              request_id: requestId,
              agent: label,
              definition: agentDefinition,
            });
          } catch {
            historyWarning =
              "Assignment accepted, but its history receipt could not be saved. Historical continuation may be unavailable.";
          }
          options.onChanged();
          const inlineNames = new Set(
            (assignmentInput?.attachments ?? [])
              .filter((attachment) => attachment.inline && attachment.ref)
              .map((attachment) => attachment.ref!),
          );
          const currentRefs = automaticEvidence.map(semanticEvidenceRef);
          const historicalRefs = historicalEvidence.map(semanticEvidenceRef);
          const evidenceReceipt = {
            currentInline: currentRefs.filter((ref) => inlineNames.has(ref)),
            explicitInline: (assignmentInput?.attachments ?? [])
              .filter(
                (attachment) => attachment.inline && !currentRefs.includes(attachment.ref ?? ""),
              )
              .map((attachment) => attachment.name),
            referenced: [...currentRefs.filter((ref) => !inlineNames.has(ref)), ...historicalRefs],
          };
          return {
            ok: true,
            action: p.action,
            agent: label,
            definition: agentDefinition,
            ...(p.action === "delegate" ? { cwd: runtime.cwd } : {}),
            ...(overrides?.model === undefined ? {} : { requested_model: overrides.model }),
            ...(overrides?.thinking === undefined
              ? {}
              : { requested_thinking: overrides.thinking }),
            owner_session_id: runtime.ownerSessionId,
            pane_id: runtime.paneId,
            session_id: runtime.piSessionId,
            session_path: runtime.piSessionFile,
            request_id: requestId,
            evidence: evidenceReceipt,
            ...(historyWarning ? { history_warning: historyWarning } : {}),
          };
        } catch (caught) {
          if (historicalMailboxPreflightFailed) throw caught;
          if (promptWriteFailed) throw caught;
          const startupFailure = !core && caught instanceof HerdrStartFailure ? caught : undefined;
          const error = startupFailure?.cause ?? caught;
          const started = core
            ? undefined
            : startupFailure
              ? startupFailure.attempt
              : attempt.started;
          if (startupFailure) {
            if (error instanceof OperationError)
              error.detail.details = {
                ...error.detail.details,
                stage: startupFailure.stage,
              };
            if (startupFailure.retryAttempted && error instanceof OperationError)
              error.detail.retryAttempted = true;
          }
          let rollbackError: unknown;
          const embeddedDetails =
            error instanceof OperationError && error.detail.details
              ? error.detail.details
              : undefined;
          const embeddedPrimary = embeddedDetails?.primary as
            | {
                category?: string;
                message?: string;
                operation?: string;
              }
            | undefined;
          const primaryCause =
            embeddedPrimary?.category && embeddedPrimary.message
              ? {
                  category: embeddedPrimary.category as any,
                  message: embeddedPrimary.message,
                  operation: embeddedPrimary.operation ?? p.action,
                }
              : error instanceof OperationError
                ? {
                    category: error.detail.category,
                    message: error.detail.message,
                    operation: error.detail.operation,
                  }
                : {
                    category: "internal_failure" as const,
                    message: String(error),
                    operation: p.action,
                  };
          const embeddedIds = embeddedDetails?.ids as
            | { label?: string; paneId?: string; tabId?: string }
            | undefined;
          const ids = {
            label,
            ...(core &&
              attempt.dispatch &&
              attempt.dispatch !== "unverified" && { paneId: attempt.dispatch.paneId }),
            ...(started?.paneId ? { paneId: started.paneId } : {}),
            ...(started?.tabId ? { tabId: started.tabId } : {}),
            ...(embeddedIds?.paneId ? { paneId: embeddedIds.paneId } : {}),
            ...(embeddedIds?.tabId ? { tabId: embeddedIds.tabId } : {}),
          };
          const failedRuntime = runtimes.get(label);
          if (failedRuntime)
            for (const requestId of [
              failedRuntime.activeRequestId,
              failedRuntime.completedRequestId,
            ])
              if (requestId) {
                const key = resultKey(failedRuntime, requestId);
                resultDeliveryEvidence.delete(key);
                resultDeliverySemanticRefs.delete(key);
              }
          invalidateRuntime(label);
          if (core) {
            pendingStart.unsettledLaunch = attempt.dispatch;
            options.onChanged();
            fail(
              "internal_failure",
              "Core refused assignment; preserving lane evidence without rollback: " +
                primaryCause.message,
              p.action,
              { ids },
            );
          }
          try {
            if (started) {
              await rollbackStartedAgent(ctx, started, label, workspaceId, runId, mailbox);
            } else {
              await rollbackUnknownStartedAgent(ctx, label, mailbox);
            }
          } catch (rollbackFailure) {
            rollbackError = rollbackFailure;
            markRetryAttempted(rollbackFailure);
            const cleanupCause = {
              category: "internal_failure" as const,
              message: String(rollbackFailure),
              operation: "rollback",
            };
            const cleanupDetail = JSON.stringify({
              primary: primaryCause,
              cleanup: cleanupCause,
              ids,
            });
            options.appendError(ctx, "pi_herdsman_cleanup_error", cleanupDetail);
          }
          if (rollbackError) {
            options.onChanged();
            fail(
              "rollback_failure",
              `Agent launch failed and rollback was incomplete. Primary: ${primaryCause.message}. Cleanup: ${String(rollbackError)}`,
              p.action,
              {
                rollbackOccurred: true,
                retryAttempted: true,
                ids,
                primary: primaryCause,
                cleanup: {
                  category: "internal_failure",
                  message: String(rollbackError),
                  operation: "rollback",
                },
                ...(error instanceof OperationError && error.detail.details
                  ? { details: error.detail.details }
                  : startupFailure
                    ? { details: { stage: startupFailure.stage } }
                    : {}),
                nextAction: "Resolve the reported cleanup failure before retrying.",
              },
            );
          }
          options.onChanged();
          if (embeddedDetails && !rollbackError) {
            const durableDetail = JSON.stringify({
              primary: primaryCause,
              cleanup: embeddedDetails.cleanup,
              ids,
            });
            options.appendError(ctx, "pi_herdsman_cleanup_error", durableDetail);
          }
          if (error instanceof OperationError) {
            error.detail.rollbackOccurred = true;
            if (startupFailure?.retryAttempted) error.detail.retryAttempted = true;
            error.detail.ids = ids;
            throw error;
          }
          fail("internal_failure", String(error), p.action, {
            rollbackOccurred: true,
            retryAttempted: startupFailure?.retryAttempted ?? false,
            ids: {
              label,
              ...(started?.paneId ? { paneId: started.paneId } : {}),
              ...(started?.tabId ? { tabId: started.tabId } : {}),
            },
            ...(startupFailure ? { details: { stage: startupFailure.stage } } : {}),
          });
        } finally {
          if (
            !accepted &&
            !pendingStart.unsettledLaunch &&
            pendingStarts.get(label) === pendingStart
          ) {
            pendingStarts.delete(label);
            options.onChanged();
          }
          // A Core child may still be starting and need its prompt files after a lost reply.
          if (!pendingStart.unsettledLaunch || accepted)
            for (const promptPath of promptPaths)
              if (statSync(promptPath, { throwIfNoEntry: false })) unlinkSync(promptPath);
          if (releaseClaim) releaseClaim();
        }
      } finally {
        if (releaseSessionActivation) releaseSessionActivation();
      }
    }
    fail("invalid_request", `Unsupported agent action: ${p.action}`, "controller");
  };

  let refreshDelegateSchema = () => {};

  const registerTools = (onAssignmentStarted?: (ctx: ExtensionContext) => void): void => {
    const controllerScope = options.scope;
    if (!controllerScope) return;
    const FILES_SCHEMA = Type.Optional(
      Type.Array(
        Type.String({
          minLength: 1,
          description: "Readable regular local file path or exact result ref returned by Herdsman.",
        }),
        {
          description:
            "File or result evidence transferred to the recipient. Copy result refs exactly. Files do not grant runtime capabilities.",
        },
      ),
    );
    const emptyParameters = Type.Object({}, { additionalProperties: false });
    if (controllerScope.kind === "root" && !coreTerminal) {
      pi.registerTool({
        name: "read_evidence",
        label: "Read accepted evidence",
        exposure: "direct",
        description: "Read a bounded page from evidence accepted by this assigned project Lead.",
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
            const scope = await options.projectEvidence?.(ctx);
            const manager = await options.managerEvidence?.(ctx, [params.ref]);
            const { evidencePageContent, readEvidencePage, authorizedScopedResult } =
              await import("./managed-agent-runtime.ts");
            const accepted = [
              ...(scope?.assignment.requiredEvidence ?? []),
              ...(manager?.retained ?? []),
            ];
            const scoped = authorizedScopedResult(
              params.ref,
              ctx.sessionManager.getSessionId(),
              accepted,
              ctx.sessionManager.getBranch(),
              ctx.sessionManager.getSessionId(),
              manager?.roots,
            );
            let page;
            const read = () => {
              page = readEvidencePage(accepted, params.ref, params, scoped);
            };
            if (manager) await manager.revalidate(read);
            else if (scope) await scope.revalidate(read);
            else read();
            if (!page) throw new Error();
            return {
              content: [{ type: "text", text: evidencePageContent(page) }],
              details: page,
            };
          } catch {
            throw new Error("Evidence reference unavailable or invalid");
          }
        },
      });
    }
    const agentListParameters = emptyParameters;
    const agentDelegateParameters = (exposeCwd: boolean, exposeModelOverrides: boolean) =>
      Type.Object(
        {
          definition:
            controllerScope.kind === "managed-agent"
              ? {
                  ...StringEnum([...controllerScope.allowedAgentDefinitions]),
                  description: "Allowed Agent definition.",
                }
              : Type.String({
                  description: "Agent definition for a fresh Agent.",
                  minLength: 1,
                }),
          task: Type.String({
            description: "Non-empty assignment.",
            minLength: 1,
          }),
          label: Type.Optional(
            Type.String({
              description:
                "Optional concise, task-specific logical Agent label (e.g. review-auth-tokens), without sensitive details. Must match ^[a-z][a-z0-9_-]{0,31}$; Herdsman chooses a definition-based label when omitted.",
              pattern: AGENT_LABEL_PATTERN.source,
            }),
          ),
          files: FILES_SCHEMA,
          ...(exposeModelOverrides
            ? {
                model: Type.Optional(
                  Type.String({
                    minLength: 1,
                    description: "Exact permitted provider/model ID for this assignment.",
                  }),
                ),
                thinking: Type.Optional(StringEnum([...VALID_THINKING_LEVELS])),
              }
            : {}),
          ...(exposeCwd
            ? {
                cwd: Type.Optional(
                  Type.String({
                    minLength: 1,
                    description:
                      "Optional execution directory for this fresh Agent. Relative paths resolve against the controller cwd. Only ordinary Leads can select a different directory.",
                  }),
                ),
              }
            : {}),
          ...(!coreTerminal && controllerScope.kind === "managed-agent"
            ? {
                retain: Type.Optional(
                  Type.Boolean({
                    description:
                      "Retain supplied files as continuing requirements for your own descendants only. Project-wide requirements are controlled by the Manager.",
                  }),
                ),
              }
            : {}),
        },
        { additionalProperties: false },
      );
    const agentContinueParameters = Type.Object(
      {
        session: Type.String({
          description:
            "Semantic result ref (result:<agent>#<index>), exact saved managed-Agent Pi session path, or full UUID.",
          minLength: 1,
        }),
        task: Type.String({
          description: "Non-empty assignment.",
          minLength: 1,
        }),
        files: FILES_SCHEMA,
      },
      { additionalProperties: false },
    );
    const agentMessageParameters = Type.Object(
      {
        agent: Type.String({ pattern: AGENT_LABEL_PATTERN.source }),
        message: Type.String({ minLength: 1 }),
        files: FILES_SCHEMA,
      },
      { additionalProperties: false },
    );
    const agentTargetParameters = Type.Object(
      { agent: Type.String({ pattern: AGENT_LABEL_PATTERN.source }) },
      { additionalProperties: false },
    );
    const agentExposure: ToolExposure = "direct";
    const agentExecutionMode: ToolExecutionMode = "sequential";
    const agentTool = {
      name: "list_agents",
      label: "list agents",
      exposure: agentExposure,
      promptSnippet: "Delegate and coordinate work with owned asynchronous agents",
      promptGuidelines: [
        ...(controllerScope.kind === "managed-agent" ? [AGENT_DELEGATION_GUIDANCE] : []),
        AGENT_EXECUTION_OWNERSHIP_GUIDANCE,
        agentHandoffGuidance(!coreTerminal),
        coreTerminal
          ? `Use list_agents for material status or definition discovery, not polling. ${AGENT_UNRESOLVED_NAVIGATION_GUIDANCE} ${AGENT_STATUS_SAFETY_GUIDANCE}`
          : AGENT_UNRESOLVED_GUIDANCE,
      ],
      description:
        "List current owned Agent state and refresh the Agent-definition roster. Definition model and thinking are launch preferences; omitted fields inherit independently from this controller. When Agent model overrides are enabled, agent_models shows current choices. Do not use for progress polling.",
      executionMode: agentExecutionMode,
      parameters: agentListParameters,
      execute: async (
        _id: string,
        raw: unknown,
        signal: AbortSignal | undefined,
        _update: unknown,
        ctx: ExtensionContext,
      ) => {
        let p: Params = { action: "list" };
        let presentationAction =
          raw &&
          typeof raw === "object" &&
          typeof (raw as Record<string, unknown>).action === "string"
            ? ((raw as Record<string, unknown>).action as string)
            : p.action;
        try {
          p = raw as Params;
          presentationAction = p.action;
          const value = await action(ctx, p, signal);
          if (
            p.action === "stop" &&
            value.ok === true &&
            value.closed_assignment &&
            value.cleanup_error === undefined &&
            value.cleanup_errors === undefined
          ) {
            try {
              pi.appendEntry(STOP_CLOSURE_ENTRY, {
                version: 1,
                proof: value.closed_assignment,
              });
            } catch {
              value.history_warning =
                "Agent stopped, but its clean-stop receipt could not be saved.";
            }
          }
          options.onChanged();
          if (
            controllerScope.kind === "root" &&
            (p.action === "delegate" || p.action === "continue") &&
            value.ok === true
          )
            onAssignmentStarted?.(ctx);
          if (
            (p.action === "delegate" || p.action === "continue") &&
            value.ok === true &&
            !assignGuidanceSent &&
            !options.rootAgentAdmissionBlocked?.()
          ) {
            try {
              pi.sendMessage(
                {
                  customType: "pi-herdsman-delegation-guidance",
                  content: `${AGENT_EXECUTION_OWNERSHIP_GUIDANCE} ${AGENT_UNRESOLVED_NAVIGATION_GUIDANCE}`,
                  display: false,
                },
                { triggerTurn: true, deliverAs: "steer" },
              );
              assignGuidanceSent = true;
            } catch {}
          }
          const presentationAgentDefinition =
            typeof value.presentation_agent_definition === "string"
              ? value.presentation_agent_definition
              : typeof value.definition === "string"
                ? value.definition
                : undefined;
          const bounded = truncateModelText(formatToolModelResult(p.action, value), {
            keep: "head",
            sessionId: ctx.sessionManager.getSessionId(),
            key: _id,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: bounded.content,
              },
            ],
            details: {
              ...value,
              ...(presentationAgentDefinition
                ? {
                    presentation_agent_definition: presentationAgentDefinition,
                  }
                : {}),
              truncated: bounded.truncated,
              ...(bounded.fullOutputPath ? { full_output_path: bounded.fullOutputPath } : {}),
            },
          };
        } catch (e) {
          if (!(e instanceof OperationError)) throw e;
          const detail = e.detail;
          const bounded = truncateModelText(
            formatToolModelResult(presentationAction, {
              ok: false,
              error: detail,
            }),
            {
              keep: "head",
              sessionId: ctx.sessionManager.getSessionId(),
              key: _id,
            },
          );
          return {
            content: [
              {
                type: "text" as const,
                text: bounded.content,
              },
            ],
            details: {
              ok: false,
              error: detail,
              truncated: bounded.truncated,
              ...(bounded.fullOutputPath ? { full_output_path: bounded.fullOutputPath } : {}),
            },
          };
        }
      },
      renderCall: (args: unknown, theme: any, context: any) => {
        const call = (context?.args ?? args ?? {}) as Record<string, unknown>;
        const agentDefinition =
          call.action !== "delegate" && typeof call.agent === "string"
            ? runtimes.get(call.agent)?.agentDefinition
            : undefined;
        return renderCoordinationCall("agent", "list", args, theme, {
          ...context,
          agentDefinition,
        });
      },
      renderResult: (result: any, options: any, theme: any, context: any) =>
        renderCoordinationResult("agent", "list", result, options, theme, context),
    };
    if (!coreTerminal || controllerScope.kind === "root")
      pi.registerTool({
        ...agentTool,
        execute: (
          id: string,
          _params: unknown,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => agentTool.execute(id, { action: "list" }, signal, update, ctx),
      });
    const registerDelegate = (exposeCwd: boolean, exposeModelOverrides: boolean) =>
      pi.registerTool({
        ...agentTool,
        name: "delegate_agent",
        label: "delegate agent",
        exposure: "direct",
        description:
          "Start one fresh bounded assignment. Choose the most focused eligible Agent definition capable of completing the full task using its effective tools. The Agent roster describes potential child capabilities, not your own callable tools. Parent and child tool permissions are independent; delegation does not grant either session the other's tools. Prefer the most focused definition; use a general-purpose definition when broader capabilities are needed or no focused definition fits.",
        parameters: agentDelegateParameters(exposeCwd, exposeModelOverrides),
        promptSnippet: undefined,
        promptGuidelines: [FILE_HANDOFF_GUIDANCE],
        execute: (
          id: string,
          params: any,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => agentTool.execute(id, { ...params, action: "delegate" }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("agent", "delegate", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("agent", "delegate", r, o, t, c),
      });
    const readDelegateGates = () => {
      const config = readConfig();
      return {
        cwd: delegationCwdEnabled(config),
        model:
          (!coreTerminal || controllerScope.kind === "root") && config.allowAgentModelOverrides,
      };
    };
    let advertisedGates = readDelegateGates();
    registerDelegate(advertisedGates.cwd, advertisedGates.model);

    refreshDelegateSchema = () => {
      const gates = readDelegateGates();
      if (isDeepStrictEqual(gates, advertisedGates)) return;

      // Replacing a schema must not change the current role's active tools.
      const activeTools = pi.getActiveTools();
      try {
        registerDelegate(gates.cwd, gates.model);
      } finally {
        if (!isDeepStrictEqual(pi.getActiveTools(), activeTools)) pi.setActiveTools(activeTools);
      }
      advertisedGates = gates;
    };
    const registerTranscript = () =>
      pi.registerTool({
        ...agentTool,
        name: "read_agent_transcript",
        label: "read agent transcript",
        description: "Read bounded persisted Pi conversation/tool evidence for an eligible Agent.",
        parameters: agentTargetParameters,
        promptSnippet: undefined,
        promptGuidelines: undefined,
        execute: (
          id: string,
          p: any,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => agentTool.execute(id, { ...p, action: "transcript" }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("agent", "transcript", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("agent", "transcript", r, o, t, c),
      });
    const registerSteer = () =>
      pi.registerTool({
        ...agentTool,
        name: "steer_agent",
        label: "steer agent",
        description: "Cooperatively change a live direct Agent's current assignment.",
        parameters: agentMessageParameters,
        promptSnippet: undefined,
        promptGuidelines: [FILE_HANDOFF_GUIDANCE],
        execute: (
          id: string,
          params: any,
          signal: AbortSignal | undefined,
          update: unknown,
          ctx: ExtensionContext,
        ) => agentTool.execute(id, { action: "steer", ...params }, signal, update, ctx),
        renderCall: (a: unknown, t: any, c: any) =>
          renderCoordinationCall("agent", "steer", a, t, c),
        renderResult: (r: any, o: any, t: any, c: any) =>
          renderCoordinationResult("agent", "steer", r, o, t, c),
      });
    if (coreTerminal) {
      if (controllerScope.kind === "root") {
        registerTranscript();
        if (coreTerminal.restoredOrdinary) registerSteer();
      }
      return;
    }
    pi.registerTool({
      ...agentTool,
      name: "resume_agent",
      label: "resume agent",
      exposure: "direct",
      description:
        "Start one bounded assignment from an eligible historical managed-Agent Pi session selected by a directly owned result ref, exact path, or UUID. Retired sessions cannot be continued while context retirement is enabled.",
      parameters: agentContinueParameters,
      promptSnippet: undefined,
      promptGuidelines: [FILE_HANDOFF_GUIDANCE],
      execute: (
        id: string,
        params: any,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ) => agentTool.execute(id, { action: "continue", ...params }, signal, update, ctx),
      renderCall: (a: unknown, t: any, c: any) =>
        renderCoordinationCall("agent", "continue", a, t, c),
      renderResult: (r: any, o: any, t: any, c: any) =>
        renderCoordinationResult("agent", "continue", r, o, t, c),
    });
    registerSteer();
    pi.registerTool({
      ...agentTool,
      name: "interrupt_agent",
      label: "interrupt agent",
      description:
        "Request cancellation of a live Agent's current Pi operation and continuation of the same assignment with replacement direction. Acceptance does not prove settlement or continuation. If the Agent is blocked waiting for verified direct-child work, the message is delivered via steering instead; no operation is interrupted.",
      parameters: agentMessageParameters,
      promptSnippet: undefined,
      promptGuidelines: [FILE_HANDOFF_GUIDANCE],
      execute: (
        id: string,
        params: any,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ) => agentTool.execute(id, { action: "interrupt", ...params }, signal, update, ctx),
      renderCall: (a: unknown, t: any, c: any) =>
        renderCoordinationCall("agent", "interrupt", a, t, c),
      renderResult: (r: any, o: any, t: any, c: any) =>
        renderCoordinationResult("agent", "interrupt", r, o, t, c),
    });
    pi.registerTool({
      ...agentTool,
      name: "reply_agent",
      label: "reply agent",
      description: "Answer the exact pending await_owner question for a direct Agent.",
      parameters: agentMessageParameters,
      promptSnippet: undefined,
      promptGuidelines: [FILE_HANDOFF_GUIDANCE],
      execute: (
        id: string,
        params: any,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ) => agentTool.execute(id, { action: "reply", ...params }, signal, update, ctx),
      renderCall: (a: unknown, t: any, c: any) => renderCoordinationCall("agent", "reply", a, t, c),
      renderResult: (r: any, o: any, t: any, c: any) =>
        renderCoordinationResult("agent", "reply", r, o, t, c),
    });
    pi.registerTool({
      ...agentTool,
      name: "stop_agent",
      label: "stop agent",
      description:
        "Stop an eligible directly owned Agent and its owned descendants, abandoning unfinished assignments. Saved Pi history may remain eligible for explicit continuation. Does not complete or automatically restart the work.",
      parameters: agentTargetParameters,
      promptSnippet: undefined,
      promptGuidelines: undefined,
      execute: (
        id: string,
        p: any,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ) => agentTool.execute(id, { action: "stop", ...p }, signal, update, ctx),
      renderCall: (a: unknown, t: any, c: any) => renderCoordinationCall("agent", "stop", a, t, c),
      renderResult: (r: any, o: any, t: any, c: any) =>
        renderCoordinationResult("agent", "stop", r, o, t, c),
    });
    pi.registerTool({
      ...agentTool,
      name: "inspect_agent",
      label: "inspect agent",
      description: "Read bounded live terminal/process evidence for an eligible Agent.",
      parameters: agentTargetParameters,
      promptSnippet: undefined,
      promptGuidelines: undefined,
      execute: (
        id: string,
        p: any,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ) => agentTool.execute(id, { action: "inspect", ...p }, signal, update, ctx),
      renderCall: (a: unknown, t: any, c: any) =>
        renderCoordinationCall("agent", "inspect", a, t, c),
      renderResult: (r: any, o: any, t: any, c: any) =>
        renderCoordinationResult("agent", "inspect", r, o, t, c),
    });
    registerTranscript();
  };
  const resetAssignmentGuidance = (): void => {
    assignGuidanceSent = false;
  };
  const action = async (
    ctx: ExtensionContext,
    params: Params,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const scope = options.scope;
    const actionUnsafeWithRetentionOutcome = async () => {
      if (
        coreTerminal &&
        [...pendingStarts.values()].some((start) => start.unsettledLaunch === "unverified")
      )
        fail(
          "agent_busy",
          "Core has an unverified launch; preserve its evidence and do not retry",
          "delegate",
        );
      try {
        return await actionUnsafe(attempt, ctx, params, signal);
      } catch (error) {
        if (
          params.action === "delegate" &&
          params.retain === true &&
          params.retentionPersisted &&
          error instanceof OperationError &&
          !error.detail.message.startsWith(
            "Required evidence was retained, but Agent delegation failed:",
          )
        )
          error.detail.message = `Required evidence was retained, but Agent delegation failed: ${error.detail.message}`;
        throw error;
      }
    };
    if (!scope)
      fail(
        "invalid_request",
        "The agent tool is available only to the lead controller or a delegation-enabled agent controller",
        "controller",
        {
          nextAction:
            "Run this action from the lead controller or an authorized delegation-enabled agent controller",
        },
      );
    if (coreTerminal && scope.kind === "root") {
      if (params.action === "list") return listAction(ctx, signal);
      if (params.action === "transcript") return transcriptAction(ctx, params.agent, signal);
      if (params.action === "steer" && coreTerminal.owner()?.liveRecovery)
        return controlAction(ctx, params, signal);
    }
    if (
      coreTerminal &&
      (params.action !== "delegate" ||
        (scope.kind === "root" ? ["cwd", "retain"] : ["cwd", "retain", "model", "thinking"]).some(
          (key) => Object.hasOwn(params, key),
        ))
    )
      fail("invalid_request", "Operation not supported by Core", "controller");
    let attempt: LaunchAttempt;
    if (execution.kind === "core") {
      // Refuse an unavailable launch before claiming a mailbox or reserving a Pi session.
      try {
        execution.terminal.assertLaunchSupported();
      } catch (error) {
        fail("invalid_request", String(error), "delegate");
      }
      const owner = execution.terminal.owner();
      if (!active || !owner || owner.sessionId !== ctx.sessionManager.getSessionId())
        fail("invalid_request", "Core requires a verified delegation owner", "delegate");
      attempt = { kind: "core", owner };
    } else attempt = { ...execution };
    if (scope.kind === "root") {
      if (params.action === "list") return listAction(ctx, signal);
      if (params.action === "stop") return closeAction(ctx, params.agent, signal);
      if (params.action === "transcript") return transcriptAction(ctx, params.agent, signal);
      if (
        params.action === "steer" ||
        params.action === "interrupt" ||
        params.action === "reply" ||
        params.action === "inspect"
      )
        return controlAction(ctx, params, signal);
      if (params.action === "delegate" || params.action === "continue") {
        const release = claimDelegationLock(
          options.workspaceId(),
          ctx.sessionManager.getSessionId(),
        );
        try {
          if (options.rootAgentAdmissionBlocked?.())
            fail("agent_busy", "A hierarchy shutdown or role switch is in progress", "lifecycle");
          return await actionUnsafeWithRetentionOutcome();
        } finally {
          release();
        }
      }
      return actionUnsafeWithRetentionOutcome();
    }
    if (!ready)
      fail(
        "target_not_found",
        "Delegation controller is not initialized as an exact managed agent",
        "controller",
      );
    if (params.action === "list" || params.action === "inspect" || params.action === "transcript")
      return params.action === "list"
        ? listAction(ctx, signal)
        : params.action === "inspect"
          ? controlAction(ctx, params, signal)
          : transcriptAction(ctx, params.agent, signal);
    const release = claimDelegationLock(options.workspaceId(), ctx.sessionManager.getSessionId());
    try {
      if (params.action === "stop") return await closeAction(ctx, params.agent, signal);
      if (params.action === "steer" || params.action === "interrupt" || params.action === "reply")
        return await controlAction(ctx, params, signal);
      return await actionUnsafeWithRetentionOutcome();
    } finally {
      release();
    }
  };
  const attentionDue = (runId: string, episode: string, now: number): boolean => {
    const reminder = attentionReminders.get(runId);
    return reminder?.episode !== episode || now >= reminder.nextAt;
  };
  const nextAttentionInterval = (runId: string, episode: string): number => {
    const reminder = attentionReminders.get(runId);
    return reminder?.episode === episode
      ? Math.max(HEALTH_ATTENTION_REPEAT_MIN_MS, reminder.intervalMs / 2)
      : HEALTH_ATTENTION_FIRST_REPEAT_MS;
  };
  const recordAttention = (runId: string, episode: string, intervalMs: number): void => {
    const sentAt = Date.now();
    attentionReminders.set(runId, {
      episode,
      intervalMs,
      nextAt: sentAt + intervalMs,
    });
  };
  const currentOwnedState = (
    state: ManagedAgentState,
    ownerSessionId: string,
  ): ManagedAgentState | undefined => {
    const current = listAgentStates().find(({ state: candidate }) =>
      sameIdentity(candidate, state),
    )?.state;
    return current?.ownerSessionId === ownerSessionId ? current : undefined;
  };
  const currentAvailableActions = (
    agent: ManagedAgentSnapshot,
    view: ManagedAgentSnapshotView,
    ownerSessionId: string,
    unresolvedMailboxState: boolean,
  ): string[] =>
    (
      (listedAgentRecord(
        view,
        agent,
        ownerSessionId,
        options.scope,
        unresolvedMailboxState,
        recordDependencies,
      ).available_tools as string[]) ?? []
    ).flatMap((tool) => {
      switch (tool) {
        case "list_agents":
          return ["list"];
        case "delegate_agent":
          return ["delegate"];
        case "resume_agent":
          return ["continue"];
        case "steer_agent":
          return ["steer"];
        case "interrupt_agent":
          return ["interrupt"];
        case "reply_agent":
          return ["reply"];
        case "stop_agent":
          return ["stop"];
        case "inspect_agent":
          return ["inspect"];
        case "read_agent_transcript":
          return ["transcript"];
        default:
          return [];
      }
    });
  const prepareAgentLoss = (
    ctx: ExtensionContext,
    state: ManagedAgentState,
    snapshotAgentDefinition: string,
    availableActions: string[],
    nextReminderMs: number,
    signal: AbortSignal,
    retainedPane = false,
  ): (Parameters<ExtensionAPI["sendMessage"]>[0] & { content: string }) | undefined => {
    const mailbox = agentMailboxPath(state.workspaceId, state.agentLabel);
    const current = readAgentState(mailbox);
    if (
      !current ||
      !sameIdentity(current, state) ||
      current.ownerSessionId !== ctx.sessionManager.getSessionId()
    )
      return undefined;
    const currentHandoff = readUnacknowledgedRequest(mailbox, current);
    const requestIds = [
      current.completedRequestId,
      current.activeRequestId,
      currentHandoff?.requestId,
    ].filter((value): value is string => !!value);
    try {
      if (requestIds.some((requestId) => readResult(mailbox, requestId))) return undefined;
    } catch {
      return undefined;
    }
    const latest = readAgentState(mailbox);
    if (!latest || !sameIdentity(latest, current)) return undefined;
    const latestHandoff = readUnacknowledgedRequest(mailbox, latest);
    const latestRequestId =
      latest.completedRequestId ?? latest.activeRequestId ?? latestHandoff?.requestId;
    const latestRequestIds = [
      latest.completedRequestId,
      latest.activeRequestId,
      latestHandoff?.requestId,
    ].filter((value): value is string => !!value);
    try {
      if (latestRequestIds.some((requestId) => readResult(mailbox, requestId))) return undefined;
    } catch {
      return undefined;
    }
    if (signal.aborted || !ctx.isIdle()) return undefined;
    const stopAvailable = availableActions.includes("stop");
    return {
      customType: "pi-herdsman-agent-lost",
      content: [
        retainedPane
          ? `Agent ${current.agentLabel}'s managed execution is lost. Its original pane is verified as settled, but the assignment remains unresolved.`
          : `Agent ${current.agentLabel} is still lost and its assignment remains unresolved.`,
        ...(latestRequestId ? [`Request: ${latestRequestId}`] : []),
        `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
        `Next reminder if unresolved: ~${formatHealthAttentionDuration(nextReminderMs)}`,
        "",
        "Use read_agent_transcript only when persisted work materially affects the recovery decision.",
        ...(stopAvailable
          ? [
              "Use stop_agent to stop this lost generation before replacing it or continuing its saved session.",
            ]
          : [
              "stop_agent is not currently available; resolve the condition blocking its stop preflight before replacing or continuing it.",
            ]),
        "Physical disappearance is not task completion.",
      ].join("\n"),
      display: true,
      details: {
        runId: current.runId,
        ownerSessionId: current.ownerSessionId,
        workspaceId: current.workspaceId,
        agentLabel: current.agentLabel,
        paneId: current.paneId,
        piSessionId: current.piSessionId,
        piSessionFile: current.piSessionFile,
        agentDefinition: current.agentDefinition ?? snapshotAgentDefinition ?? "unknown",
        requestId: latestRequestId,
        availableActions,
        nextReminderMs,
      },
    };
  };
  const scanAgentHealth = async (
    ctx: ExtensionContext,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> => {
    if (signal.aborted || generation !== healthGeneration) return;
    const ownerSessionId = ctx.sessionManager.getSessionId();
    const { states: mailboxes, issues: stateIssues } = scanAgentStates();
    const workspaceId = agentWorkspaceId(ctx);
    const unresolvedMailboxState = options.scope?.kind === "root" && stateIssues.length > 0;
    if (
      !unresolvedMailboxState &&
      !mailboxes.some(
        ({ state }) => state.workspaceId === workspaceId && state.ownerSessionId === ownerSessionId,
      )
    ) {
      attentionReminders.clear();
      return;
    }
    // Interactive status already projects the same health during busy runs.
    // Do not request a second inventory just to suppress model delivery.
    if (!ctx.isIdle() && ctx.mode === "tui" && ctx.hasUI) return;
    const inventory = await herdrSessionSnapshot(pi, ctx, signal);
    if (signal.aborted || generation !== healthGeneration) return;
    const snapshot = await project(ctx, { inventory, mailboxes, stateIssues }, signal, {
      allowTranscriptDefinitionFallback: false,
    });
    if (signal.aborted || generation !== healthGeneration || !ctx.isIdle()) return;
    const view: ManagedAgentSnapshotView = {
      ...snapshot,
      visible: visibleAgentSnapshots(snapshot, options.scope, ownerSessionId),
    };
    const now = Date.now();
    const ownedRuns = new Set(
      snapshot.agents
        .filter(({ state }) => state.ownerSessionId === ownerSessionId)
        .map(({ state }) => state.runId),
    );
    for (const runId of attentionReminders.keys())
      if (!ownedRuns.has(runId)) attentionReminders.delete(runId);
    type PendingAttention = {
      state: ManagedAgentState;
      condition:
        | "result_error"
        | "lost"
        | "unknown"
        | "ask"
        | "blocked"
        | "handoff"
        | "stale"
        | "interrupt";
      recovery?: InterruptRecovery;
      message: Parameters<ExtensionAPI["sendMessage"]>[0] & { content: string };
      stillEligible: (latest: ManagedAgentSnapshot, view: ManagedAgentSnapshotView) => boolean;
      onSubmitted: () => void;
    };
    const pending: PendingAttention[] = [];
    const budget = recipientFanInBudget();
    const stageAttention = (item: PendingAttention): boolean => {
      if (!includeFanInMessage(budget, item.message.content)) return false;
      pending.push(item);
      return true;
    };
    for (const agent of snapshot.agents) {
      if (signal.aborted || generation !== healthGeneration || !ctx.isIdle()) return;
      const { state, listed } = agent;
      if (state.ownerSessionId !== ownerSessionId) continue;
      const availableActions = currentAvailableActions(
        agent,
        view,
        ownerSessionId,
        unresolvedMailboxState,
      );
      if (state.resultError) {
        const error = state.resultError;
        const episode = `result-error:${error.failedAt}:${error.requestId}`;
        if (!attentionDue(state.runId, episode, now)) continue;
        const intervalMs = nextAttentionInterval(state.runId, episode);
        const current = currentOwnedState(state, ownerSessionId);
        if (
          !current?.resultError ||
          current.resultError.failedAt !== error.failedAt ||
          current.resultError.requestId !== error.requestId ||
          !ctx.isIdle()
        )
          continue;
        stageAttention({
          state,
          condition: "result_error",
          message: {
            customType: "pi-herdsman-agent-attention",
            content: [
              `Agent ${current.agentLabel} could not persist its terminal result.`,
              `Request: ${error.requestId}`,
              `Failure: ${error.message}`,
              `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
              `Next reminder if unresolved: ~${formatHealthAttentionDuration(intervalMs)}`,
              "",
              error.nextAction,
              "Do not start overlapping replacement work while this assignment remains unresolved.",
            ].join("\n"),
            display: true,
            details: {
              reason: "result_error",
              summary: error.message,
              runId: current.runId,
              requestId: error.requestId,
              ownerSessionId: current.ownerSessionId,
              workspaceId: current.workspaceId,
              agentLabel: current.agentLabel,
              paneId: current.paneId,
              piSessionId: current.piSessionId,
              availableActions,
              nextReminderMs: intervalMs,
              nextAction: error.nextAction,
            },
          },
          stillEligible: () => {
            const latest = currentOwnedState(state, ownerSessionId);
            if (
              !latest?.resultError ||
              latest.resultError.failedAt !== error.failedAt ||
              latest.resultError.requestId !== error.requestId
            )
              return false;
            try {
              return !readResult(
                agentMailboxPath(latest.workspaceId, latest.agentLabel),
                error.requestId,
              );
            } catch {
              return false;
            }
          },
          onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
        });
        continue;
      }
      if (agent.presence.kind === "lost" && !state.completedRequestId) {
        const episode = "lost";
        const retainedPane = agent.presence.retainedPane === true;
        if (!attentionDue(state.runId, episode, now)) continue;
        const intervalMs = nextAttentionInterval(state.runId, episode);
        const message = prepareAgentLoss(
          ctx,
          state,
          agent.agentDefinition,
          availableActions,
          intervalMs,
          signal,
          retainedPane,
        );
        if (message)
          stageAttention({
            state,
            condition: "lost",
            message,
            stillEligible: () =>
              !!prepareAgentLoss(
                ctx,
                state,
                agent.agentDefinition,
                availableActions,
                intervalMs,
                signal,
                retainedPane,
              ),
            onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
          });
        continue;
      }
      if (agent.presence.kind === "unknown") {
        const episode = "unknown";
        if (!attentionDue(state.runId, episode, now)) continue;
        const current = currentOwnedState(state, ownerSessionId);
        if (!current || !ctx.isIdle()) continue;
        stageAttention({
          state,
          condition: "unknown",
          message: {
            customType: "pi-herdsman-agent-attention",
            content: [
              `Agent ${current.agentLabel} has unresolved physical identity.`,
              `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
              "",
              "No safe direct control action is currently available.",
              "Do not infer loss, guess a pane or process, or target ambiguous execution.",
              "Herdsman will continue reconciling physical identity automatically.",
            ].join("\n"),
            display: true,
            details: {
              reason: "unknown",
              runId: current.runId,
              ownerSessionId: current.ownerSessionId,
              workspaceId: current.workspaceId,
              agentLabel: current.agentLabel,
              paneId: current.paneId,
              piSessionId: current.piSessionId,
              availableActions,
            },
          },
          stillEligible: () => !!currentOwnedState(state, ownerSessionId),
          onSubmitted: () =>
            attentionReminders.set(state.runId, {
              episode,
              intervalMs: Number.POSITIVE_INFINITY,
              nextAt: Number.POSITIVE_INFINITY,
            }),
        });
        continue;
      }
      if (agent.interruptRecovery) {
        const recovery = agent.interruptRecovery;
        const episode = [
          "interrupt",
          state.activeRequestId,
          recovery.request_id,
          recovery.phase,
        ].join(":");
        if (!recovery.overdue || !attentionDue(state.runId, episode, now)) continue;
        const intervalMs = nextAttentionInterval(state.runId, episode);
        const summary =
          "Interrupt overdue: " +
          recovery.phase +
          " for " +
          formatHealthAttentionDuration(recovery.pending_ms) +
          ".";
        const nextAction = [
          "Acknowledgement is not proof of settlement or continuation. Do not send another interrupt or steer.",
          ...(availableActions.includes("stop")
            ? [
                "stop_agent abandons this generation, including its applicable descendant cascade. A subsequent resume is a new bounded assignment, not automatic replay.",
              ]
            : []),
        ].join(" ");
        stageAttention({
          state,
          condition: "interrupt",
          recovery,
          message: {
            customType: "pi-herdsman-agent-attention",
            content: [
              "Agent " + state.agentLabel + " needs interruption recovery attention.",
              summary,
              "Request: " + recovery.request_id,
              "Available tools: " + (availableActions.map(agentToolName).join(", ") || "none"),
              ...(recovery.diagnostic ? [recovery.diagnostic] : []),
              nextAction,
            ].join("\n"),
            display: true,
            details: {
              reason: "interrupt_overdue",
              summary,
              diagnostic: recovery.diagnostic,
              requestId: recovery.request_id,
              runId: state.runId,
              agentLabel: state.agentLabel,
              piSessionId: state.piSessionId,
              paneId: state.paneId,
              availableActions,
              nextReminderMs: intervalMs,
              nextAction,
            },
          },
          stillEligible: () =>
            currentOwnedState(state, ownerSessionId)?.activeRequestId === state.activeRequestId,
          onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
        });
        continue;
      }
      if (attentionReminders.get(state.runId)?.episode.startsWith("interrupt:"))
        attentionReminders.delete(state.runId);
      if (state.pendingAskId) {
        let ask: AskRecord | undefined;
        try {
          ask = readPendingAsk(agentMailboxPath(state.workspaceId, state.agentLabel), state);
        } catch {}
        if (ask && hasDeliveredAsk(ctx.sessionManager.getBranch(), ask)) {
          const episode = `ask:${ask.askId}`;
          const reminder = attentionReminders.get(state.runId);
          if (!reminder || reminder.episode !== episode) {
            attentionReminders.set(state.runId, {
              episode,
              intervalMs: HEALTH_ATTENTION_FIRST_REPEAT_MS,
              nextAt: now + HEALTH_ATTENTION_FIRST_REPEAT_MS,
            });
            continue;
          }
          if (!attentionDue(state.runId, episode, now)) continue;
          const intervalMs = nextAttentionInterval(state.runId, episode);
          const current = currentOwnedState(state, ownerSessionId);
          if (!current?.pendingAskId || !ctx.isIdle()) continue;
          let currentAsk: AskRecord | undefined;
          try {
            currentAsk = readPendingAsk(
              agentMailboxPath(current.workspaceId, current.agentLabel),
              current,
            );
          } catch {
            continue;
          }
          if (
            !currentAsk ||
            currentAsk.askId !== ask.askId ||
            !hasDeliveredAsk(ctx.sessionManager.getBranch(), currentAsk)
          )
            continue;
          stageAttention({
            state,
            condition: "ask",
            message: {
              customType: "pi-herdsman-agent-ask",
              content: [
                `Agent ${currentAsk.agentLabel} is still waiting for your answer:`,
                "",
                currentAsk.question,
                "",
                `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
                `Next reminder if unresolved: ~${formatHealthAttentionDuration(intervalMs)}`,
                "",
                "Use reply_agent to reply to this exact pending ask if the required decision is available.",
                "Do not delegate around or duplicate the blocked assignment.",
              ].join("\n"),
              display: true,
              details: {
                askId: currentAsk.askId,
                question: currentAsk.question,
                requestId: currentAsk.requestId,
                runId: currentAsk.runId,
                agentLabel: currentAsk.agentLabel,
                workspaceId: currentAsk.workspaceId,
                paneId: currentAsk.paneId,
                piSessionId: currentAsk.piSessionId,
                availableActions,
                nextReminderMs: intervalMs,
              },
            },
            stillEligible: () => {
              const latest = currentOwnedState(state, ownerSessionId);
              if (!latest?.pendingAskId || latest.pendingAskId !== ask.askId) return false;
              try {
                const latestAsk = readPendingAsk(
                  agentMailboxPath(latest.workspaceId, latest.agentLabel),
                  latest,
                );
                return (
                  !!latestAsk &&
                  latestAsk.askId === ask.askId &&
                  hasDeliveredAsk(ctx.sessionManager.getBranch(), latestAsk)
                );
              } catch {
                return false;
              }
            },
            onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
          });
        } else {
          attentionReminders.delete(state.runId);
        }
        continue;
      }
      if (
        agent.presence.kind === "live" &&
        agent.lifecycleState === "blocked" &&
        state.activeRequestId
      ) {
        const episode = `blocked:${state.activeRequestId}`;
        if (!attentionDue(state.runId, episode, now)) continue;
        const intervalMs = nextAttentionInterval(state.runId, episode);
        const current = currentOwnedState(state, ownerSessionId);
        if (!current?.activeRequestId || current.pendingAskId || !ctx.isIdle()) continue;
        stageAttention({
          state,
          condition: "blocked",
          message: {
            customType: "pi-herdsman-agent-attention",
            content: [
              `Agent ${current.agentLabel} is blocked in its live runtime, but no Herdsman await_owner question exists.`,
              `Request: ${current.activeRequestId}`,
              `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
              `Next reminder if unresolved: ~${formatHealthAttentionDuration(intervalMs)}`,
              "",
              "Use read_agent_transcript for persisted conversation/tool evidence.",
              "Use inspect_agent only when the live blocking state matters.",
              "Do not invent an owner reply or send guessed terminal input.",
              "Use stop_agent only when abandoning the assignment is the intended recovery.",
            ].join("\n"),
            display: true,
            details: {
              reason: "blocked",
              runId: current.runId,
              requestId: current.activeRequestId,
              ownerSessionId: current.ownerSessionId,
              workspaceId: current.workspaceId,
              agentLabel: current.agentLabel,
              paneId: current.paneId,
              piSessionId: current.piSessionId,
              availableActions,
              nextReminderMs: intervalMs,
            },
          },
          stillEligible: () => {
            const latest = currentOwnedState(state, ownerSessionId);
            return (
              !!latest?.activeRequestId &&
              latest.activeRequestId === state.activeRequestId &&
              !latest.pendingAskId
            );
          },
          onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
        });
        continue;
      }
      let request: RequestRecord | undefined;
      try {
        request = readUnacknowledgedRequest(
          agentMailboxPath(state.workspaceId, state.agentLabel),
          state,
        );
      } catch {
        continue;
      }
      if (
        request &&
        request.createdAt <= now &&
        now - request.createdAt >= HANDOFF_ATTENTION_AFTER_MS
      ) {
        const interruptHasResult = (latest: ManagedAgentState) => {
          if (request.kind !== "interrupt") return false;
          const mailbox = agentMailboxPath(latest.workspaceId, latest.agentLabel);
          return pendingResultExists(mailbox, latest.activeRequestId ?? latest.completedRequestId);
        };
        if (interruptHasResult(state)) continue;
        const episode = `handoff:${request.requestId}`;
        if (!attentionDue(state.runId, episode, now)) continue;
        const intervalMs = nextAttentionInterval(state.runId, episode);
        const current = currentOwnedState(state, ownerSessionId);
        if (!current || interruptHasResult(current) || !ctx.isIdle()) continue;
        let currentRequest: RequestRecord | undefined;
        try {
          currentRequest = readUnacknowledgedRequest(
            agentMailboxPath(current.workspaceId, current.agentLabel),
            current,
          );
        } catch {
          continue;
        }
        if (!currentRequest || currentRequest.requestId !== request.requestId || !ctx.isIdle())
          continue;
        stageAttention({
          state,
          condition: "handoff",
          message: {
            customType: "pi-herdsman-agent-attention",
            content: [
              `Agent ${current.agentLabel} still has an unacknowledged ${currentRequest.kind} request.`,
              `Request: ${currentRequest.requestId}`,
              `Pending for: ${formatHealthAttentionDuration(now - currentRequest.createdAt)}`,
              `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
              `Next reminder if unresolved: ~${formatHealthAttentionDuration(intervalMs)}`,
              "",
              "The durable request is still retained.",
              "Do not submit the same intent again: acknowledgement timeout does not prove non-delivery.",
              "Herdsman will continue reconciling this exact request.",
            ].join("\n"),
            display: true,
            details: {
              reason: "handoff",
              runId: current.runId,
              requestId: currentRequest.requestId,
              ownerSessionId: current.ownerSessionId,
              workspaceId: current.workspaceId,
              agentLabel: current.agentLabel,
              paneId: current.paneId,
              piSessionId: current.piSessionId,
              availableActions,
              nextReminderMs: intervalMs,
            },
          },
          stillEligible: () => {
            const latest = currentOwnedState(state, ownerSessionId);
            if (!latest || interruptHasResult(latest)) return false;
            try {
              return (
                readUnacknowledgedRequest(
                  agentMailboxPath(latest.workspaceId, latest.agentLabel),
                  latest,
                )?.requestId === request.requestId
              );
            } catch {
              return false;
            }
          },
          onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
        });
        continue;
      }
      if (!listed.stale) {
        attentionReminders.delete(state.runId);
        continue;
      }
      const episode = staleEpisode(state);
      if (!attentionDue(state.runId, episode, now)) continue;
      const intervalMs = HEALTH_ATTENTION_FIRST_REPEAT_MS;
      const inactiveMs = listed.inactive_ms;
      stageAttention({
        state,
        condition: "stale",
        message: {
          customType: "pi-herdsman-agent-stale",
          content: [
            `Agent ${state.agentLabel} has had no qualifying execution progress for ${formatHealthAttentionDuration(inactiveMs)}.`,
            `Request: ${state.activeRequestId}`,
            `Available tools: ${availableActions.map(agentToolName).join(", ") || "none"}`,
            `Next reminder if unresolved: ~${formatHealthAttentionDuration(intervalMs)}`,
            "",
            "This is advisory inactivity, not proof of a hang.",
            "Use an available inspection or transcript tool if diagnosis is needed. Do not repeat a read solely because this advisory recurs.",
            "steer_agent queues a cooperative correction; it does not preempt the current operation.",
            SAME_STALE_EPISODE_GUIDANCE,
            "Use interrupt_agent only when the current operation itself must be abandoned. It requests cancellation and replacement direction for the same assignment, superseding earlier undelivered steering. Acknowledgement does not prove settlement or continuation.",
            "Use stop_agent only to abandon the assignment or as destructive fallback.",
          ].join("\n"),
          display: true,
          details: {
            runId: state.runId,
            requestId: state.activeRequestId,
            agentLabel: state.agentLabel,
            ownerSessionId: state.ownerSessionId,
            workspaceId: state.workspaceId,
            paneId: state.paneId,
            piSessionId: state.piSessionId,
            lastActivityAt: state.lastActivityAt,
            inactiveMs,
            thresholdMs: GENERAL_INACTIVITY_MS,
            availableActions,
            nextReminderMs: intervalMs,
          },
        },
        stillEligible: (fresh, freshView) => {
          const latest = currentOwnedState(state, ownerSessionId);
          return (
            !!latest &&
            staleEpisode(latest) === episode &&
            !latest.pendingInterrupt &&
            !latest.pendingAskId &&
            !latest.resultError &&
            currentAvailableActions(
              fresh,
              freshView,
              ownerSessionId,
              options.scope?.kind === "root" && freshView.stateIssues.length > 0,
            ).join(",") === availableActions.join(",")
          );
        },
        onSubmitted: () => recordAttention(state.runId, episode, intervalMs),
      });
    }
    if (!pending.length) return;
    let finalSnapshot: ManagedAgentSnapshotCollection;
    try {
      finalSnapshot = await snapshots(ctx, signal, false, false);
    } catch {
      return;
    }
    if (signal.aborted || generation !== healthGeneration || !ctx.isIdle()) return;
    if (ctx.sessionManager.getSessionId() !== ownerSessionId) return;
    const finalView: ManagedAgentSnapshotView = {
      ...finalSnapshot,
      visible: visibleAgentSnapshots(finalSnapshot, options.scope, ownerSessionId),
    };
    const ready = pending.filter((item) => {
      const latest = finalSnapshot.agents.find(({ state: candidate }) =>
        sameIdentity(candidate, item.state),
      );
      if (
        !latest ||
        latest.state.ownerSessionId !== ownerSessionId ||
        latest.state.activeRequestId !== item.state.activeRequestId ||
        !item.stillEligible(latest, finalView)
      )
        return false;
      if (
        item.condition !== "result_error" &&
        item.condition !== "handoff" &&
        latest.listed.state === "settling"
      )
        return false;
      if (
        item.condition !== "interrupt" &&
        latest.interruptRecovery &&
        latest.presence.kind === "live"
      )
        return false;
      switch (item.condition) {
        case "lost":
          return latest.presence.kind === "lost" && !latest.state.completedRequestId;
        case "stale":
          return (
            latest.listed.stale === true && staleEpisode(latest.state) === staleEpisode(item.state)
          );
        case "interrupt":
          return (
            latest.interruptRecovery?.overdue === true &&
            latest.interruptRecovery.request_id === item.recovery?.request_id &&
            latest.interruptRecovery.phase === item.recovery.phase &&
            latest.interruptRecovery.diagnostic === item.recovery.diagnostic
          );
        case "ask":
          return latest.presence.kind !== "lost" && latest.presence.kind !== "unknown";
        case "unknown":
          return latest.presence.kind === "unknown";
        case "blocked":
          return latest.presence.kind === "live" && latest.lifecycleState === "blocked";
        case "handoff":
          return latest.presence.kind !== "lost" && latest.presence.kind !== "unknown";
        case "result_error":
          return true;
      }
    });
    if (!ready.length || options.rootAgentAdmissionBlocked?.()) return;
    const submitted: PendingAttention[] = [];
    let triggerSubmitted = false;
    for (const [index, item] of ready.entries()) {
      try {
        pi.sendMessage(item.message, {
          triggerTurn: index === ready.length - 1,
        });
        submitted.push(item);
        if (index === ready.length - 1) triggerSubmitted = true;
      } catch {
        if (index === ready.length - 1) {
          try {
            pi.sendMessage(item.message, { triggerTurn: true });
            submitted.push(item);
            triggerSubmitted = true;
          } catch {
            // Best-effort submission; due reminders remain eligible next scan.
          }
        }
      }
    }
    if (triggerSubmitted) for (const item of submitted) item.onSubmitted();
  };
  let healthScanOnSettlement: ((ctx: ExtensionContext) => void) | undefined;
  const runAgentHealthScanner = (ctx: ExtensionContext, signal: AbortSignal): void => {
    const generation = ++healthGeneration;
    let healthInFlight = false;
    let healthRescanRequested = false;
    const requestHealthScan = (): void => {
      healthRescanRequested = true;
      if (healthInFlight || signal.aborted) return;
      healthInFlight = true;
      void (async () => {
        while (healthRescanRequested && !signal.aborted) {
          healthRescanRequested = false;
          await scanAgentHealth(ctx, signal, generation);
        }
      })()
        .catch(() => {})
        .finally(() => {
          healthInFlight = false;
          if (healthRescanRequested && !signal.aborted) requestHealthScan();
        });
    };
    healthScanOnSettlement = undefined;
    try {
      const ownerSessionId = ctx.sessionManager.getSessionId();
      healthScanOnSettlement = (current) => {
        if (current.isIdle() && current.sessionManager.getSessionId() === ownerSessionId)
          requestHealthScan();
      };
    } catch {
      // Session identity may be temporarily unavailable; retain the periodic scan.
    }
    if (healthTimer) clearTimeout(healthTimer);
    const schedule = (): void => {
      if (signal.aborted || generation !== healthGeneration) return;
      healthTimer = setTimeout(() => {
        if (signal.aborted || generation !== healthGeneration) return;
        healthTimer = undefined;
        requestHealthScan();
        if (generation === healthGeneration) schedule();
      }, HEALTH_STALE_SCAN_MS);
      healthTimer.unref?.();
    };
    requestHealthScan();
    if (process.env.HERDR_SOCKET_PATH) {
      watchHerdrLifecycle(
        process.env.HERDR_SOCKET_PATH,
        signal,
        (
          removed: RemovedHerdrWorktree | undefined,
          category?: "lifecycle" | "presentation" | "reconcile",
        ) => {
          options.onChanged();
          if (category !== "presentation") requestHealthScan();
          if (removed) options.onWorktreeRemoved?.(removed, ctx, signal);
        },
      );
    }
    schedule();
  };

  if (options.registerRecipientFanIn !== false)
    registerRecipientFanIn(pi, (ctx, phase, budget) =>
      drainReadyOwnerNotifications(ctx, phase, budget),
    );
  pi.on("agent_settled", (_event, context) => {
    if (!active) return;
    let ownerId: string;
    try {
      ownerId = context.sessionManager.getSessionId();
    } catch {
      return;
    }
    for (const runtime of runtimes.values()) {
      if (runtime.ownerSessionId !== ownerId) continue;
      const prefix = `${runtime.mailboxPath}:`;
      const retryMessageIds = new Set<string>();
      for (const key of submittedOwnerMessages) {
        if (!key.startsWith(prefix)) continue;
        retryMessageIds.add(key.slice(prefix.length));
        submittedOwnerMessages.delete(key);
      }
      // Only retry messages previously submitted by this exact owner runtime.
      deliverOwnerMessages(runtime, context, undefined, true, undefined, false, retryMessageIds);
    }
    healthScanOnSettlement?.(context);
  });
  const controller = {
    listAgentStates,
    observeManagedAgents: observe,
    projectManagedAgentSnapshots: project,
    managedAgentSnapshots: snapshot,
    agentSnapshotView: snapshotView,
    listedAgentRecord: listRecord,
    hasPendingDirectChildWork,
    allDirectChildrenAskBlocked,
    hasUndeliveredDirectChildWork: (parent: ManagedAgentState, entries: readonly unknown[]) =>
      (coreTerminal !== undefined &&
        [...pendingStarts.values()].some((start) => start.unsettledLaunch !== undefined)) ||
      hasUndeliveredDirectChildWork(parent, entries),
    listedAgents(
      context: ExtensionContext,
      scope: ControllerScope | undefined,
      signal?: AbortSignal,
    ) {
      return snapshotView(context, scope, signal).then((view) =>
        view.visible.map(({ listed }) => listed),
      );
    },
    async observeFreshAgentStatus(ctx: ExtensionContext): Promise<StatusSnapshot> {
      const owner = coreTerminal?.owner();
      if (!active || !owner || owner.sessionId !== ctx.sessionManager.getSessionId())
        throw new Error("Fresh Agent owner is unavailable");
      const root =
        options.scope?.kind === "managed-agent"
          ? options.managedAgentRootSessionId?.(ctx)
          : owner.sessionId;
      if (!root) throw new Error("Fresh Agent ownership root is unavailable");
      const inventory = scanAgentStates();
      const workspaceId = options.workspaceId();
      const candidates = inventory.states.filter(
        ({ path, state }) =>
          state.workspaceId === workspaceId &&
          state.rootSessionId === root &&
          path === agentMailboxPath(state.workspaceId, state.agentLabel),
      );
      const visible = visibleAgentSnapshots(
        {
          agents: candidates.filter(({ state }) => {
            const runtime = runtimes.get(state.agentLabel);
            return !(
              runtime?.exitExecution?.settled &&
              !state.activeRequestId &&
              state.completedRequestId === runtime.completedRequestId &&
              sameIdentity(state, recordDependencies.runtimeIdentityState(runtime))
            );
          }),
        },
        options.scope,
        owner.sessionId,
      );
      const agents = await Promise.all(
        visible.map(async ({ state, path, parentLabel }): Promise<StatusAgent> => {
          let lifecycle: StatusAgent["state"] = "unknown";
          const runtime = runtimes.get(state.agentLabel);
          try {
            const startup = readAgentStartupOutcome(path);
            if (
              startup?.status === "ready" &&
              !!state.build &&
              sameRuntimeBuild(startup.build, state.build) &&
              sameAgentLaunch(startup, state) &&
              !!state.piSessionFile &&
              candidates.filter(
                (candidate) =>
                  candidate.state.piSessionId === state.piSessionId ||
                  candidate.state.paneId === state.paneId,
              ).length === 1
            ) {
              const target = {
                paneId: state.paneId,
                cwd: state.cwd,
                session: { id: state.piSessionId, path: state.piSessionFile },
              };
              const acknowledged = state.lastAck?.accepted && state.lastAck.requestId;
              const completed =
                !state.activeRequestId && state.completedRequestId === acknowledged
                  ? state.completedRequestId
                  : undefined;
              if (completed && owner.verifyHistoricalAssignment) {
                try {
                  const parents = candidates.filter(
                    ({ state: candidate }) => candidate.piSessionId === state.ownerSessionId,
                  );
                  const parent = parents.length === 1 ? parents[0]?.state : undefined;
                  const entries =
                    state.ownerSessionId === owner.sessionId
                      ? ctx.sessionManager.getEntries()
                      : parentLabel && parent?.agentLabel === parentLabel && parent.piSessionFile
                        ? readPersistedSessionEntries(
                            parent,
                            (file) => readFileSync(file, "utf8"),
                            (file) =>
                              canonicalSessionPath(file) === file && statSync(file).isFile(),
                          )
                        : [];
                  if (
                    resultWork(entries, { ...state, label: state.agentLabel }, completed, true) ===
                    "settled"
                  ) {
                    assertUniqueCoreMailbox(
                      { ...state, label: state.agentLabel, mailboxPath: path },
                      inventory,
                    );
                    owner.verifyHistoricalAssignment(workspaceId, target, startup);
                    lifecycle = "done";
                  }
                } catch {
                  // Fall back to observation when exact historical evidence is unavailable.
                }
              }
              if (lifecycle !== "done" && sameRuntimeBuild(startup.build, options.build)) {
                const execution = await owner.observe(
                  target,
                  startup,
                  sessionAbortController?.signal,
                );
                if (execution === "lost") lifecycle = "lost";
                else if (completed && (execution === "live" || execution === "clean_exit"))
                  lifecycle = "settling";
                else if (execution === "live")
                  lifecycle =
                    state.activeRequestId && state.activeRequestId === acknowledged
                      ? "working"
                      : "starting";
              }
            }
          } catch {
            // Durable state is not evidence that the exact execution is live.
          }
          return {
            label: state.agentLabel,
            definition: stateAgentDefinition(state),
            state: lifecycle,
            parentLabel,
            task: runtime?.task,
            startedAt: runtime?.startedAt,
            activeRequestId: lifecycle === "working" ? state.activeRequestId : undefined,
          };
        }),
      );
      if (
        !active ||
        coreTerminal?.owner() !== owner ||
        ctx.sessionManager.getSessionId() !== owner.sessionId
      )
        throw new Error("Fresh Agent status observation is obsolete");
      return { agents, stale: false, unavailable: inventory.issues.length > 0 };
    },
    pendingStartEntries: () => [...pendingStarts.values()],
    hasPendingStarts: () => pendingStarts.size > 0,
    canFinalizeOwnedHerd(context: ExtensionContext, ownerSessionId: string) {
      if (pendingStarts.size) return false;
      if (coreTerminal) {
        if (!active || coreTerminal.owner()?.sessionId !== ownerSessionId) return false;
        for (const runtime of runtimes.values()) {
          if (runtime.ownerSessionId === ownerSessionId && !runtime.exitExecution?.settled)
            return false;
        }
      } else if (!recoveryComplete) return false;
      try {
        const inventory = scanAgentStates();
        return (
          inventory.issues.length === 0 &&
          !inventory.states.some(({ state }) => {
            if (state.ownerSessionId !== ownerSessionId) return false;
            const runtime = coreTerminal && runtimes.get(state.agentLabel);
            return (
              !runtime?.exitExecution?.settled ||
              !!state.activeRequestId ||
              !state.completedRequestId ||
              state.completedRequestId !== runtime.completedRequestId ||
              !sameIdentity(state, recordDependencies.runtimeIdentityState(runtime))
            );
          })
        );
      } catch (error) {
        options.appendError(context, "pi_herdsman_recovery_error", error);
        return false;
      }
    },
    clearPendingStart(label: string, expected: PendingStart): boolean {
      if (pendingStarts.get(label) !== expected) return false;
      return pendingStarts.delete(label);
    },
    clearPendingStarts: () => pendingStarts.clear(),
    startHealthScanner: runAgentHealthScanner,
    stopHealthScanner() {
      if (healthTimer) clearTimeout(healthTimer);
      healthTimer = undefined;
      ++healthGeneration;
      attentionReminders.clear();
    },
    registerTools,
    refreshDelegateSchema: () => refreshDelegateSchema(),
    resetAssignmentGuidance,
    action,
    reusableLeadTab,
    physicalPlacement,
    validateIdentity,
    validateIntegration,
    rollbackStartedAgent,
    rollbackUnknownStartedAgent,
    watchResult,
    watchAsk,
    watchOwnerMessages,
    stopResultWatcher,
    stopAskWatcher,
    stopOwnerMessageWatcher,
    deliverResult,
    cleanupDeliveredResult(
      runtime: Runtime,
      result: Pick<ResultRecord, "requestId">,
      context: ExtensionContext,
      signal?: AbortSignal,
    ) {
      return finalizeDeliveredResult(runtime, result, context, signal);
    },
    finalizeDeliveredRoot(
      context: ExtensionContext,
      state: ManagedAgentState,
      requestId: string,
      signal?: AbortSignal,
      assignmentLockHeld = false,
    ) {
      return finalizeDeliveredRoot(context, state, requestId, signal, assignmentLockHeld);
    },
    closeSnapshot,
    closeCascade,
    stopOwnedAgentsForSession,
    withQuiescedTree,
    workspaceId: options.workspaceId,
    recoverRuntimes,
    resolveRuntime,
    submit,
    cancelAskRetries,
    scheduleResultCleanupRetry,
    sessionTreeChanged(context: ExtensionContext, signal?: AbortSignal) {
      active = true;
      for (const runtime of runtimes.values()) {
        if (runtime.activeRequestId) {
          watchAsk(runtime, context, signal);
          watchOwnerMessages(runtime, context, signal);
        }
      }
    },
    abortSession() {
      sessionAbortController?.abort();
    },
    beginSession() {
      recoveryComplete = false;
      sessionAbortController = new AbortController();
      return sessionAbortController.signal;
    },
    sessionStart() {
      active = true;
    },
    sessionSignal() {
      return sessionAbortController?.signal;
    },
    clearSession() {
      recoveryComplete = false;
      sessionAbortController = undefined;
    },
    sessionActive() {
      return active;
    },
    markSessionInactive() {
      active = false;
    },
    settleAsks(context: ExtensionContext, signal?: AbortSignal) {
      settleAsks(context, signal);
    },
    settleResults(context: ExtensionContext, signal?: AbortSignal) {
      return settleResults(context, signal);
    },
    drainReadyOwnerNotifications,
    shutdown() {
      active = false;
      recoveryComplete = false;
      for (const watcher of resultWatchers.values()) watcher();
      for (const watcher of askWatchers.values()) watcher();
      for (const watcher of ownerMessageWatchers.values()) watcher();
      resultWatchers.clear();
      askWatchers.clear();
      ownerMessageWatchers.clear();
      for (const timer of resultDeliveryRetries.values()) clearTimeout(timer);
      for (const timer of resultCleanupRetries.values()) clearTimeout(timer);
      for (const timer of askDeliveryRetries.values()) clearTimeout(timer);
      resultDeliveryRetries.clear();
      resultCleanupRetries.clear();
      askDeliveryRetries.clear();
      resultDeliveryInFlight.clear();
      askDeliveryInFlight.clear();
      ownerMessageDeliveryInFlight.clear();
      submittedOwnerMessages.clear();
      resultDeliveryEvidence.clear();
      resultDeliverySemanticRefs.clear();
      resultReadFailures.clear();
      runtimes.clear();
    },
    setRuntime(runtime: Runtime) {
      runtimes.set(runtime.label, runtime);
    },
    removeRuntime(label: string) {
      runtimes.delete(label);
    },
    currentRuntimes() {
      return runtimes.values();
    },
    runtimeForLabel(label: string) {
      return runtimes.get(label);
    },
    clearRuntimes() {
      for (const label of runtimes.keys()) invalidateRuntime(label);
    },
    invalidateRuntime,
    clearResultDeliveryState(runtime: Runtime) {
      for (const requestId of [runtime.activeRequestId, runtime.completedRequestId])
        if (requestId) {
          const key = resultKey(runtime, requestId);
          resultDeliveryEvidence.delete(key);
          resultDeliverySemanticRefs.delete(key);
        }
    },
    async runResultDelivery(key: string, deliver: () => Promise<void>) {
      if (resultDeliveryInFlight.has(key)) return false;
      resultDeliveryInFlight.add(key);
      try {
        await deliver();
        return true;
      } finally {
        resultDeliveryInFlight.delete(key);
      }
    },
    runAskDelivery(key: string, deliver: () => void) {
      if (askDeliveryInFlight.has(key)) return false;
      askDeliveryInFlight.add(key);
      try {
        deliver();
        return true;
      } finally {
        askDeliveryInFlight.delete(key);
      }
    },
    visibleAgentSnapshots,
    managedAgentPresence,
    setReady(value: boolean) {
      ready = value;
    },
  } as const;
  return controller;
}

type UsageTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};
type UsageBreakdown = Map<string, UsageTotals>;

function emptyUsageTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function addUsage(
  totals: UsageTotals,
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: { total: number };
  },
): void {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.cost += usage.cost.total;
}

function sessionUsageTotals(
  entries: readonly SessionEntry[],
  breakdown: UsageBreakdown,
): UsageTotals {
  const totals = emptyUsageTotals();
  for (const entry of entries) {
    let key: string | undefined;
    let usage;
    if (entry.type === "usage") {
      key = `${entry.provider}/${entry.model}`;
      usage = entry.usage;
    } else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
      key = "Tools/summaries";
      usage = entry.usage;
    } else if (entry.type === "message") {
      if (entry.message.role === "assistant") {
        key = `${entry.message.provider}/${entry.message.responseModel ?? entry.message.model}`;
        usage = entry.message.usage;
      } else if (entry.message.role === "toolResult" && entry.message.usage) {
        key = "Tools/summaries";
        usage = entry.message.usage;
      }
    }
    if (!key || !usage) continue;
    addUsage(totals, usage);
    if (!breakdown.has(key)) breakdown.set(key, emptyUsageTotals());
    addUsage(breakdown.get(key)!, usage);
  }
  return totals;
}

export function collectSessionUsage(
  ctx: ExtensionContext,
  ownedChildren: (
    entries: readonly unknown[],
    ownerSessionId: string,
    includeReceipts: boolean,
    unavailable: () => void,
  ) => { id: string; path: string; definition: string; label: string }[],
  openOwnedSession: (child: {
    id: string;
    path: string;
    definition: string;
    label: string;
  }) => SessionManager | undefined,
  leadRoots: readonly SessionManager[] = [],
  leadCoverageComplete = true,
) {
  const rootId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  const breakdown: UsageBreakdown = new Map();
  const current = sessionUsageTotals(entries, breakdown);
  const leads = emptyUsageTotals();
  const agents = emptyUsageTotals();
  const visited = new Set([rootId]);
  const roots: { id: string; entries: SessionEntry[] }[] = [];
  let leadSessions = 0;
  let agentSessions = 0;
  let complete = leadCoverageComplete;
  const addUsageTotals = (target: UsageTotals, source: UsageTotals) => {
    target.input += source.input;
    target.output += source.output;
    target.cacheRead += source.cacheRead;
    target.cacheWrite += source.cacheWrite;
    target.cost += source.cost;
  };
  for (const manager of leadRoots) {
    let id: string;
    try {
      id = manager.getSessionId();
    } catch {
      complete = false;
      continue;
    }
    if (id === rootId) {
      complete = false;
      continue;
    }
    if (visited.has(id)) continue;
    try {
      const leadEntries = manager.getEntries();
      visited.add(id);
      roots.push({ id, entries: leadEntries });
      leadSessions++;
      addUsageTotals(leads, sessionUsageTotals(leadEntries, breakdown));
    } catch {
      complete = false;
    }
  }
  const walk = (ownerId: string, ownerEntries: readonly SessionEntry[]): void => {
    const children = ownedChildren(ownerEntries, ownerId, true, () => {
      complete = false;
    });
    const byId = new Map<string, (typeof children)[number][]>();
    for (const child of children) {
      const matches = byId.get(child.id) ?? [];
      matches.push(child);
      byId.set(child.id, matches);
    }
    for (const matches of byId.values()) {
      const child = matches[0]!;
      if (
        matches.some(
          ({ path, label, definition }) =>
            path !== child.path || label !== child.label || definition !== child.definition,
        )
      ) {
        complete = false;
        continue;
      }
      if (visited.has(child.id)) continue;
      let manager: SessionManager | undefined;
      try {
        manager = openOwnedSession(child);
      } catch {
        complete = false;
        continue;
      }
      if (!manager) {
        complete = false;
        continue;
      }
      let childEntries: SessionEntry[];
      try {
        childEntries = manager.getEntries();
      } catch {
        complete = false;
        continue;
      }
      visited.add(child.id);
      agentSessions++;
      const usage = sessionUsageTotals(childEntries, breakdown);
      addUsageTotals(agents, usage);
      walk(child.id, childEntries);
    }
  };
  walk(rootId, entries);
  for (const root of roots) walk(root.id, root.entries);
  return {
    current,
    leads,
    leadSessions,
    agents,
    agentSessions,
    complete,
    breakdown,
  };
}
