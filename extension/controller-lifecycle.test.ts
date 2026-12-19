import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mock, test } from "node:test";
import type { TestContext } from "node:test";
import { Value } from "typebox/value";
import type {
  BeforeAgentStartEvent,
  ExtensionContext,
  BuildSystemPromptOptions,
  InputEventResult,
  NormalizedBuildSystemPromptOptions,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { RequestRecord, ManagedAgentState } from "./mailbox.ts";

import { acquireProcessLock, claimProcessLock, readProcessLockStatus } from "./lock.ts";
import {
  semanticEvidenceRef,
  persistRequiredEvidenceSnapshot,
  readRequiredEvidenceSnapshot,
  resultPath,
  resultRef,
  publishScopedResult,
  herdsmanDataRoot,
  herdsmanConfigPath,
} from "./storage.ts";
import {
  listProjectAssignments,
  listProjectMessages,
  listProjectMessageHeaders,
  projectAssignmentPath,
  projectAssignmentAuthorityLockPath,
  managerDescriptorPath,
  type ProjectAssignment,
  type ProjectMessage,
  readSessionKind,
  readProjectAssignment,
  readManagerDescriptor,
  removeProjectAssignment,
  migrateProjectAssignmentEvidence,
  migrateProjectAssignmentEvidenceAfter,
  findProjectAssignmentBySession,
  globalProjectAssignmentSnapshot,
  supervisionRuntime,
  writeProjectAssignment,
  writeProjectMessage,
} from "./supervision.ts";
import { legacyAgentExecution, worktreeGroupScope } from "./herdr.ts";
import support from "./support.ts";

test("local header activity follows Pi lifecycle and session-scoped prompts", async () => {
  const { observeLocalHeaderActivity } = await import("./agent-controller.ts");
  const handlers = new Map<string, (...args: any[]) => void>();
  const pi = {
    on: (event: string, handler: (...args: any[]) => void) => handlers.set(event, handler),
  };
  let session = "session-a";
  let idle = true;
  let invalidations = 0;
  const ctx = {
    isIdle: () => idle,
    sessionManager: { getSessionId: () => session },
  } as any;
  const activity = observeLocalHeaderActivity(pi as any, () => invalidations++);
  assert.equal(activity(ctx), "idle");
  idle = false;
  handlers.get("agent_start")!();
  assert.equal(activity(ctx), "working");
  handlers.get("ui_prompt_start")!({}, ctx);
  assert.equal(activity(ctx), "blocked");
  handlers.get("agent_end")?.({}, ctx);
  assert.equal(activity(ctx), "blocked");
  handlers.get("ui_prompt_end")!({}, ctx);
  assert.equal(activity(ctx), "working");
  idle = true;
  handlers.get("agent_settled")!();
  assert.equal(activity(ctx), "idle");
  handlers.get("ui_prompt_start")!({}, ctx);
  assert.equal(activity(ctx), "idle");
  handlers.get("ui_prompt_end")!({}, ctx);
  idle = false;
  handlers.get("ui_prompt_start")!({}, ctx);
  session = "session-b";
  assert.equal(activity(ctx), "working");
  handlers.get("session_start")!({}, ctx);
  assert.equal(activity(ctx), "working");
  assert.equal(
    activity({
      ...ctx,
      isIdle: () => {
        throw new Error("unavailable");
      },
    }),
    "unknown",
  );
  assert.ok(invalidations >= 6);
});

function projectMessageResult(text = "Published project message"): ProjectMessage {
  return {
    version: 2,
    id: randomUUID(),
    repoKey: "repo-key",
    branch: "assigned-branch",
    fromSessionId: LEAD_SESSION_ID,
    text,
    createdAt: Date.now(),
  };
}

type HerdRunTestEntry = {
  customType: "pi-herdsman-herd-run";
  data: Record<string, unknown>;
};
type HerdRunTestEntryWithReportId = HerdRunTestEntry & {
  data: Record<string, unknown> & { reportId: string };
};

function isHerdRunEntry(entry: unknown): entry is HerdRunTestEntry {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "customType" in entry &&
    entry.customType === "pi-herdsman-herd-run" &&
    "data" in entry &&
    typeof entry.data === "object" &&
    entry.data !== null &&
    !Array.isArray(entry.data)
  );
}

test("saved-session model selection respects native branch chronology and virtual models", async () => {
  const { resolveSavedSessionModelSelection } = await import("./agent-controller.ts");
  const change = (provider: string, modelId: string) => ({
    type: "model_change",
    provider,
    modelId,
  });
  const response = (provider: string, model: string) => ({
    type: "message",
    message: { role: "assistant", provider, model, stopReason: "stop" },
  });
  const resolve = (branch: unknown[], catalog: Record<string, string> = {}) =>
    resolveSavedSessionModelSelection(
      {
        getBranch: () => branch,
        buildSessionContext: () => ({ model: null }),
      } as any,
      (provider, id) =>
        catalog[`${provider}/${id}`] ? { api: catalog[`${provider}/${id}`]! } : undefined,
    );
  assert.deepEqual(resolve([]), { kind: "none" });
  assert.deepEqual(
    resolve([change("physical", "old"), response("physical", "new")], {
      "physical/old": "openai-completions",
    }),
    { kind: "resolved", model: { provider: "physical", modelId: "new" } },
  );
  assert.deepEqual(
    resolve([change("virtual", "router"), response("physical", "routed")], {
      "virtual/router": "pi-virtual",
    }),
    { kind: "resolved", model: { provider: "virtual", modelId: "router" } },
  );
  assert.deepEqual(resolve([change("missing", "router"), response("physical", "routed")]), {
    kind: "unresolved",
    candidates: [
      { provider: "missing", modelId: "router" },
      { provider: "physical", modelId: "routed" },
    ],
  });
  assert.deepEqual(resolve([response("physical", "old"), change("new", "selected")]), {
    kind: "resolved",
    model: { provider: "new", modelId: "selected" },
  });
});

test("Managed Lead restoration rejects a different model unless the trusted definition overrides it", async () => {
  const { assertManagedLeadModelRestored } = await import("./lead-runtime.ts");
  const saved = { provider: "mistral-native", modelId: "zai-glm-5-3" };
  assert.throws(
    () =>
      assertManagedLeadModelRestored(saved, {
        provider: "mistral",
        modelId: "devstral-medium-latest",
      }),
    /Managed Lead model restoration failed: saved model mistral-native\/zai-glm-5-3 was not restored/u,
  );
  assert.doesNotThrow(() =>
    assertManagedLeadModelRestored(
      saved,
      { provider: "mistral", modelId: "devstral-medium-latest" },
      true,
    ),
  );
});

test("Agent status observer publishes freshness and invalidates old refreshes", async (t) => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  const runtime = createAgentStatusRuntime();
  let resolveSnapshot: ((value: any) => void) | undefined;
  let fail = false;
  const widgets: unknown[] = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: { setWidget: (_name: string, value: unknown) => widgets.push(value) },
  } as any;
  runtime.configure({
    loadSnapshot: () =>
      fail
        ? Promise.reject(new Error("unavailable"))
        : new Promise((resolve) => {
            resolveSnapshot = resolve;
          }),
    pendingStartEntries: () => [],
    clearPendingStart: () => false,
    runtimeForLabel: () => undefined,
    ownToolsSnapshot: () => ({}),
  });
  let changes = 0;
  runtime.prepareSession(ctx);
  runtime.startObserver(ctx, () => changes++);
  assert.equal(widgets.length, 0);
  assert.equal(runtime.getSnapshot().unavailable, true);
  resolveSnapshot!({ agents: [], stale: false, unavailable: false });
  await t.waitFor(() => assert.equal(runtime.getSnapshot().unavailable, false));
  fail = true;
  runtime.requestRefresh();
  await t.waitFor(() => assert.equal(runtime.getSnapshot().stale, true));
  fail = false;
  runtime.startObserver(ctx, () => changes++);
  assert.equal(runtime.getSnapshot().stale, true);
  const oldResolve = resolveSnapshot!;
  runtime.clear();
  const afterClear = changes;
  oldResolve({ agents: [], stale: false, unavailable: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(changes, afterClear);
  assert.equal(runtime.getSnapshot().unavailable, true);
  runtime.startObserver(ctx, () => changes++);
  assert.equal(runtime.getSnapshot().unavailable, true);
  assert.equal(runtime.getSnapshot().stale, false);
  resolveSnapshot!({ agents: [], stale: false, unavailable: false });
  await t.waitFor(() => assert.equal(runtime.getSnapshot().unavailable, false));
  runtime.start(ctx);
  assert.equal(typeof widgets.at(-1), "function");
  runtime.shutdown();
});

test("Agent status observer requires TUI mode and UI availability", async (t) => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  const runtime = createAgentStatusRuntime();
  t.after(() => runtime.shutdown());
  let loads = 0;
  runtime.configure({
    loadSnapshot: async () => {
      loads++;
      return {
        agents: [{ label: "scout", definition: "scout", state: "working" }],
        stale: false,
        unavailable: false,
      };
    },
    pendingStartEntries: () => [],
    clearPendingStart: () => false,
    runtimeForLabel: () => undefined,
    ownToolsSnapshot: () => ({}),
  });
  for (const ctx of [
    { mode: "rpc", hasUI: false },
    { mode: "rpc", hasUI: true },
    { mode: "tui", hasUI: false },
  ]) {
    runtime.startObserver(ctx as ExtensionContext, () => {});
    runtime.requestRefresh();
    assert.equal(loads, 0);
  }
});

test("clearing status before same-session restart prevents Chief fallback", async (t) => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  const runtime = createAgentStatusRuntime();
  const pending: {
    resolve(snapshot: any): void;
    reject(error: Error): void;
  }[] = [];
  let widget: { render(width: number): string[] } | undefined;
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      setWidget: (_key: string, content: any) => {
        if (typeof content === "function")
          widget = content(
            { requestRender: () => undefined },
            {
              fg: (_color: string, text: string) => text,
              bold: (text: string) => text,
            },
          );
      },
    },
  } as any;
  runtime.configure({
    loadSnapshot: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    pendingStartEntries: () => [],
    clearPendingStart: () => false,
    runtimeForLabel: () => undefined,
    ownToolsSnapshot: () => ({}),
  });
  t.after(() => runtime.shutdown());

  runtime.prepareSession(ctx);
  runtime.start(ctx);
  pending[0]!.resolve({
    agents: [],
    stale: false,
    unavailable: false,
    breadcrumb: [{ text: "chief" }],
  });
  await flush();
  assert.match(widget!.render(160).join("\n"), /chief/u);

  runtime.requestRefresh();
  runtime.clear();
  runtime.start(ctx);
  assert.doesNotMatch(widget!.render(160).join("\n"), /chief/u);
  pending[1]!.resolve({
    agents: [],
    stale: false,
    unavailable: false,
    breadcrumb: [{ text: "chief" }],
  });
  pending[2]!.reject(new Error("Lead status unavailable"));
  await flush();
  assert.match(widget!.render(160).join("\n"), /unavailable/u);
  assert.doesNotMatch(widget!.render(160).join("\n"), /chief/u);

  runtime.requestRefresh();
  pending[3]!.resolve({
    agents: [],
    stale: false,
    unavailable: false,
    breadcrumb: [{ text: "lead" }],
  });
  await flush();
  assert.match(widget!.render(160).join("\n"), /lead/u);
  assert.doesNotMatch(widget!.render(160).join("\n"), /chief/u);
});

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const mailboxRootDirectory = () => dirname(agentMailboxPath("w-descendant", "probe"));
const watchingMailboxRoot = () =>
  (watchedMailboxDirectories.get(mailboxRootDirectory())?.size ?? 0) > 0;

async function descendantStatusRuntime(t: TestContext) {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  t.mock.timers.enable({ apis: ["setInterval", "setImmediate"] });
  const runtime = createAgentStatusRuntime();
  const notices: string[] = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      setWidget() {},
      notify: (message: string) => notices.push(message),
    },
  } as any;
  const state = { loads: 0, live: false, afterLoad: () => {} };
  runtime.configure({
    loadSnapshot: async () => {
      state.loads++;
      const snapshot = {
        agents: state.live
          ? [{ label: "child", definition: "child", state: "working" as const }]
          : [],
        stale: false,
        unavailable: false,
      };
      state.afterLoad();
      return snapshot;
    },
    pendingStartEntries: () => [],
    clearPendingStart: () => false,
    runtimeForLabel: () => undefined,
    ownToolsSnapshot: () => ({}),
  });
  const paths: string[] = [];
  t.after(() => {
    runtime.shutdown();
    for (const path of paths) rmSync(path, { recursive: true, force: true });
  });
  const publish = (label: string) => {
    const path = agentMailboxPath("w-descendant", label);
    paths.push(path);
    writeAgentState(path, {
      ...managedState(label),
      workspaceId: "w-descendant",
    });
  };
  const refreshNow = async () => {
    runtime.requestRefresh();
    await flush();
  };
  // Starts the observer with one live Agent and the watcher running.
  const startLive = async () => {
    state.live = true;
    runtime.prepareSession(ctx);
    runtime.startObserver(ctx, () => {});
    await flush();
    assert.equal(watchingMailboxRoot(), true);
  };
  return { runtime, ctx, state, notices, publish, refreshNow, startLive };
}

test("Agent status observer watches for descendants only while Agents are live", async (t) => {
  const { runtime, ctx, state, publish, refreshNow } = await descendantStatusRuntime(t);
  runtime.prepareSession(ctx);
  runtime.startObserver(ctx, () => {});
  await flush();
  assert.equal(state.loads, 1);
  assert.equal(watchingMailboxRoot(), false, "no Agents, so no watcher");
  publish("a");
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(state.loads, 1, "an idle controller does not reload for state");

  state.live = true;
  await refreshNow();
  assert.equal(watchingMailboxRoot(), true, "a live Agent starts the watcher");
  t.mock.timers.tick(2_000);
  await flush();
  const settled = state.loads;
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(state.loads, settled, "state present at start is not new");
  publish("b");
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(state.loads, settled + 1, "a descendant's state.json refreshes");

  state.live = false;
  await refreshNow();
  assert.equal(watchingMailboxRoot(), false, "all Agents finished stops it");
  const stopped = state.loads;
  publish("c");
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(state.loads, stopped);

  state.live = true;
  await refreshNow();
  assert.equal(watchingMailboxRoot(), true, "a later launch restarts it");
  runtime.shutdown();
  assert.equal(watchingMailboxRoot(), false, "shutdown stops it");
});

test("Agent status observer catches a state published before the watcher starts", async (t) => {
  const { runtime, ctx, state, publish } = await descendantStatusRuntime(t);
  state.live = true;
  // Published after the snapshot is read and before the watcher's baseline scan.
  state.afterLoad = () => {
    if (state.loads === 1) publish("racing");
  };
  runtime.prepareSession(ctx);
  runtime.startObserver(ctx, () => {});
  await flush();
  assert.equal(state.loads, 2, "watcher start requests one catch-up refresh");
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(state.loads, 2, "the catch-up does not repeat");
});

test("Agent status observer stops its watcher on clear and on session preparation", async (t) => {
  const { runtime, ctx, startLive } = await descendantStatusRuntime(t);
  await startLive();
  runtime.clear();
  assert.equal(watchingMailboxRoot(), false, "clear stops it");
  await startLive();
  runtime.prepareSession(ctx);
  assert.equal(watchingMailboxRoot(), false, "prepareSession stops it");
});

test("Agent status observer surfaces a watcher error once per message", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0)
    return t.skip("POSIX permission bits are not enforced here");
  const { startLive, publish, notices } = await descendantStatusRuntime(t);
  publish("seed");
  const root = mailboxRootDirectory();
  await startLive();
  const warnings: string[] = [];
  try {
    chmodSync(root, 0o000);
    t.mock.timers.tick(3_000);
    await flush();
    warnings.push(...notices.filter((message) => message.includes("cannot watch for new agents")));
  } finally {
    chmodSync(root, 0o700);
  }
  assert.equal(warnings.length, 1, "repeated identical errors notify once");
  assert.match(warnings[0]!, /EACCES|EPERM/);
  assert.match(warnings[0]!, /refreshes every 10 seconds/);
});

test("Agent status observer retains unavailable with pending starts", async (t) => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  const runtime = createAgentStatusRuntime();
  const ctx = { mode: "tui", hasUI: true, ui: { setWidget() {} } } as any;
  const pending = {
    label: "scout",
    definition: "scout",
    task: "inspect",
    runId: randomUUID(),
    startedAt: 123,
  };
  runtime.configure({
    loadSnapshot: async () => {
      throw new Error("unavailable");
    },
    pendingStartEntries: () => [pending],
    clearPendingStart: () => false,
    runtimeForLabel: () => undefined,
    ownToolsSnapshot: () => ({}),
  });
  runtime.prepareSession(ctx);
  let changes = 0;
  runtime.startObserver(ctx, () => changes++);
  await t.waitFor(() => assert.ok(changes >= 2));
  assert.equal(runtime.getSnapshot().unavailable, true);
  assert.deepEqual(runtime.getSnapshot().agents, [
    {
      label: pending.label,
      definition: pending.definition,
      task: pending.task,
      startedAt: pending.startedAt,
      state: "starting",
    },
  ]);
  runtime.shutdown();
});

test("Agent status reconciles active startup only for the pending request", async (t) => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  const status = createAgentStatusRuntime();
  t.after(status.shutdown);
  const ctx = fakeContext() as any;
  ctx.mode = "tui";
  ctx.hasUI = true;
  const pending = {
    label: "scout",
    definition: "scout",
    requestId: randomUUID(),
    runId: randomUUID(),
    startedAt: 123,
  };
  const runtime = {
    label: pending.label,
    agentDefinition: pending.definition,
    herdrAgent: "scout-runtime",
    workspaceId: WORKSPACE,
    paneId: "scout-pane",
    cwd: "/tmp",
    runId: pending.runId,
    ownerSessionId: LEAD_SESSION_ID,
    mailboxPath: "/tmp/scout-mailbox",
    activeRequestId: randomUUID(),
  };
  let cleared = 0;
  let observed = 0;
  status.configure({
    loadSnapshot: async () => ({
      agents: [
        {
          label: pending.label,
          definition: pending.definition,
          state: "working",
          activeRequestId: pending.requestId,
        },
      ],
      stale: false,
      unavailable: false,
    }),
    pendingStartEntries: () => (cleared ? [] : [pending]),
    clearPendingStart: (label, expected) => {
      assert.equal(label, pending.label);
      assert.equal(expected, pending);
      cleared++;
      return true;
    },
    runtimeForLabel: () => runtime,
    ownToolsSnapshot: () => ({}),
  });
  status.startObserver(ctx, () => observed++);
  await t.waitFor(() => assert.equal(status.getSnapshot().agents[0]?.state, "working"));
  assert.equal(cleared, 0);

  runtime.activeRequestId = pending.requestId;
  const beforeRefresh = observed;
  status.requestRefresh();
  await t.waitFor(() => assert.ok(observed > beforeRefresh));
  assert.equal(cleared, 1);
});

import {
  CHILD_SESSION_ID,
  DEFAULT_PI_SESSION_ID,
  MAILBOX_PROTOCOL_LIMIT_BYTES,
  PARENT_SESSION_ID,
  PI_AGENTS_DIR,
  PI_AGENT_ROOT,
  REQUEST_ID,
  OTHER_HERDSMAN_BUILD,
  HERDSMAN_BUILD,
  HERDSMAN_EXTENSION_PATH,
  LEAD_SESSION_ID,
  AGENT_ID,
  WORKSPACE,
  agentFromState,
  cascadeExecutor,
  controlMarker,
  createStagedAssignmentFixture,
  defaultFixtureIdentity,
  delegatedLifecycleExecutor,
  delegationLockPathForTest,
  assignmentLockPathForTest,
  fakeContext,
  fakePi,
  fakeAgentContext,
  isApiSnapshot,
  isAgentList,
  isHerdrList,
  isPaneClose,
  isPaneList,
  isPreservePaneStop,
  isTabClose,
  isTabList,
  listResponse,
  listAgentStates,
  managedState,
  nativeSessions,
  agentControllerExecutor,
  promptLaunchContents,
  promptLaunchPaths,
  readPendingAsk,
  readRequest,
  removeRequest,
  readUnacknowledgedRequest,
  readResult,
  readAgentState,
  readAgentStartupOutcome,
  MANAGED_AGENT_BOOTSTRAP_EVENT,
  readAgentBootstrap,
  removeAgentBootstrap,
  writeAgentBootstrap,
  realFs,
  recoveryIdentity,
  registerExtension,
  registerExtensionForTest,
  requestRecordBytes,
  resetAgentMailbox,
  seedLeadRole,
  resultEntryDetails,
  leadExec,
  publicationCapture,
  respondToPublished,
  driveResponses,
  driveGenerationResponses,
  acceptPublicationTransition,
  createMailboxGeneration,
  type MailboxGeneration,
  runScopedHerdrAlias,
  seedAncestors,
  setLeadEnvironment,
  setAgentEnvironment,
  startupExecutor,
  watchedMailboxDirectories,
  emitMailboxChange,
  agentMailboxPath,
  writeAsk,
  writePromptDefinition,
  writeRequest,
  writeResult,
  writeAgentState,
  writeAgentStartupOutcome,
  type ExecHandler,
  type FixtureIdentity,
  testTmpRoot,
  testGate,
  writeMetadataTask,
  afterTestCleanup,
} from "./support.ts";

test("Lead startup requests status refresh after execution profile initialization", async () => {
  const { createLeadSessionStartRuntime } = await import("./lead-runtime.ts");
  const calls: string[] = [];
  let release!: () => void;
  let preparing!: () => void;
  const entered = new Promise<void>((resolve) => (preparing = resolve));
  const deferred = new Promise<void>((resolve) => (release = resolve));
  const signal = new AbortController().signal;
  let restorationFailure = false;
  let prepareCalls = 0;
  const previousHerdrSocketPath = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/tmp/test-herdr.sock";
  const host = {
    diagnostic() {},
    controller: {
      abortSession() {},
      clearPendingStarts() {},
      beginSession: () => signal,
      sessionStart() {},
      async recoverRuntimes() {},
      startHealthScanner() {},
    },
    leadInboxRuntime: {
      beginSession() {},
      start: () => calls.push("inbox"),
    },
    leadStatusRuntime: {
      prepareSession() {},
      prime: () => calls.push("prime"),
      setSnapshot: (snapshot: { unavailable: boolean }) => {
        assert.equal(snapshot.unavailable, true);
        calls.push("snapshot");
      },
      start() {},
      requestRefresh: () => calls.push("refresh"),
    },
    isRoot: () => true,
    isManagedAgent: () => false,
    clearLeadExecution() {},
    setLeadExecutionPending: (pending: boolean) => calls.push(`pending:${pending}`),
    clearDefinitionRoster() {},
    clearChiefStartPreflight() {},
    roleTransitions: {
      beginSessionRole: () => ({}),
      reconcileRoleTools: () => calls.push("reconcile"),
      coordinatorStartIntent: () => undefined,
      suspendMalformedRole() {},
      canRestoreChiefState: () => false,
      async resolveControllerRole() {},
      shouldRestoreChief: () => false,
      mayPublishLeadPresence: () => false,
      canStartChiefInbox: () => true,
      chiefModeInactive: () => true,
      chiefModeActive: () => false,
      activeManager: () => false,
      currentRoleGeneration: () => 0,
    },
    herdRun: { restoreSession() {}, finishIfIdle() {} },
    sessionLeadRoleState: () => undefined,
    hasLeadExecutionState: () => false,
    normalizeBaseTools: (tools: string[]) => tools,
    activeTools: () => [],
    setLeadTools() {},
    autoActivateManager: () => false,
    setOwnTools() {},
    queueLeadPresentation() {},
    initialStatusBreadcrumb: () => [],
    ownToolsSnapshot: () => ({}),
    discoverSessionDefinitions: async () => ({
      definitions: [],
      roleDefinitions: [],
      projectTrusted: true,
    }),
    verifyManagedLeadModelRestoration: async () => {
      calls.push("restore model");
      if (restorationFailure) throw new Error("model mismatch");
    },
    prepareLeadExecution: async () => {
      prepareCalls++;
      calls.push("prepare start");
      preparing();
      await deferred;
      calls.push("prepared");
    },
    failClosedRole: async (_ctx: unknown, error: Error) => {
      calls.push(`failclosed:${error.message}`);
    },
    publishLeadRole() {},
    visibleAgentCapabilities: async () => [],
    setDefinitionRoster() {},
  } as unknown as Parameters<typeof createLeadSessionStartRuntime>[0];
  const startup = createLeadSessionStartRuntime(host).sessionStart(fakeContext());
  await entered;
  assert.ok(calls.indexOf("restore model") >= 0);
  assert.ok(calls.indexOf("restore model") < calls.indexOf("inbox"));
  assert.ok(calls.indexOf("restore model") < calls.indexOf("prepare start"));
  assert.ok(calls.includes("prime"));
  assert.ok(calls.includes("snapshot"));
  assert.equal(calls.includes("refresh"), false);
  release();
  await startup;
  assert.deepEqual(calls.slice(-4), ["prepared", "pending:false", "reconcile", "refresh"]);
  assert.equal(calls.filter((call) => call === "refresh").length, 1);
  restorationFailure = true;
  await createLeadSessionStartRuntime(host).sessionStart(fakeContext());
  assert.equal(prepareCalls, 1, "failed restoration must not prepare Lead work");
  assert.ok(calls.includes("failclosed:model mismatch"));
  assert.equal(calls.filter((call) => call === "inbox").length, 1);
  if (previousHerdrSocketPath === undefined) delete process.env.HERDR_SOCKET_PATH;
  else process.env.HERDR_SOCKET_PATH = previousHerdrSocketPath;
});

test("read_evidence is added only to assigned project Lead tools", async () => {
  const { createLeadToolState } = await import("./lead-runtime.ts");
  const tools = ["read", "bash", "read_evidence", "delegate_agent"];
  const state = createLeadToolState(() => tools.map((name) => ({ name })), ["delegate_agent"], []);
  const definition = {
    name: "project-lead",
    path: "/project-lead.md",
    body: "",
    frontmatter: { tools: ["read"] },
  } as any;
  assert.deepEqual(state.projectRoleTools(["read", "bash"], definition, ["read_evidence"]), [
    "read",
    "read_evidence",
  ]);
  const patterned = {
    ...definition,
    frontmatter: { tools: ["read*"], excludeTools: ["read_secret"] },
  };
  assert.deepEqual(
    state.projectRoleTools(["read", "bash", "read_secret"], patterned, ["read_evidence"]),
    ["read", "read_evidence"],
  );
  assert.deepEqual(state.projectRoleTools(["read", "bash"], definition, []), ["read"]);
  assert.deepEqual(state.normalizeLeadTools(["read", "bash"]), ["read", "bash"]);
  assert.deepEqual(state.normalizeLeadTools(["read"]), ["read"]);
});
const { claimAgentMailbox, removeAgentMailbox } = await import("./mailbox.ts");

async function observeLifecycleStage<T>(stage: string, observation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      observation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${stage}`)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function holdProjectAuthorityInChild(lockPath: string, onFirstContention?: () => void) {
  const name = "project assignment authority";
  const lockModule = pathToFileURL(join(process.cwd(), "extension/lock.ts"));
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `import { acquireProcessLock, readProcessLockStatus, ProcessLockOccupiedError } from ${JSON.stringify(lockModule.href)};
       import { setTimeout as delay } from "node:timers/promises";
       const path = process.argv[1];
       const name = ${JSON.stringify(name)};
       try {
         const deadline = performance.now() + 2_000;
         let lease;
         let reportedContention = false;
         while (true) {
           try {
             lease = acquireProcessLock(path, { name });
             break;
           } catch (error) {
             if (!(error instanceof ProcessLockOccupiedError)) throw error;
             if (!reportedContention) {
               console.log("CONTENDED");
               reportedContention = true;
             }
             const remaining = deadline - performance.now();
             if (remaining <= 0) throw error;
             await delay(Math.min(25, remaining));
             if (performance.now() >= deadline) throw error;
           }
         }
         console.log("LOCKED");
         process.stdin.once("end", () => { lease.release(); console.log("RELEASED"); });
         process.stdin.resume();
       } catch (error) {
         console.error(error.name + ": " + error.message);
         if (error instanceof ProcessLockOccupiedError) {
           try { console.error(JSON.stringify(readProcessLockStatus(path, name))); }
           catch { console.error("Conflicting lock claim no longer readable"); }
         }
         process.exitCode = 1;
       }`,
      lockPath,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  let errors = "";
  let childError: Error | undefined;
  const locked = testGate();
  const contended = testGate();
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
    if (onFirstContention && /^CONTENDED\r?$/m.test(output)) contended.resolve();
    if (/^LOCKED\r?$/m.test(output)) locked.resolve();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => (errors += chunk));
  child.on("error", (error) => (childError = error));
  child.stdin.on("error", (error) => (childError = error));
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const closeFailure = (code: number | null, signal: string | null) =>
    new Error(`authority child closed (${code ?? signal}): ${errors.trim()}`, {
      cause: childError,
    });
  const timeout = setTimeout(() => {
    errors += "\nauthority child did not acknowledge lock acquisition";
    stop();
  }, 5_000);
  try {
    await Promise.race([
      onFirstContention
        ? Promise.all([contended.promise.then(onFirstContention), locked.promise])
        : locked.promise,
      closed.then(({ code, signal }) => {
        throw closeFailure(code, signal);
      }),
    ]);
    const status = readProcessLockStatus(lockPath, name);
    assert.equal(status.claim.pid, child.pid);
    assert.equal(status.live, true);
  } catch (error) {
    stop();
    await closed;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  return {
    release: async () => {
      const timeout = setTimeout(() => {
        errors += "\nauthority child did not close after release";
        stop();
      }, 5_000);
      try {
        child.stdin.end();
        const { code, signal } = await closed;
        if (code !== 0 || childError) throw closeFailure(code, signal);
        assert.match(output, /^RELEASED\r?$/m);
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

test("authority child waits for a parent-held native lock before acknowledging ownership", async (t) => {
  const root = realFs.mkdtempSync(join(PI_AGENT_ROOT, "authority-contention-"));
  t.after(() => realFs.rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "project-assignment-authority.lock");
  const name = "project assignment authority";
  const parent = acquireProcessLock(lockPath, { name });
  let parentHolding = true;
  try {
    const child = await holdProjectAuthorityInChild(lockPath, () => {
      const status = readProcessLockStatus(lockPath, name);
      assert.deepEqual(status.claim, parent.claim);
      assert.equal(status.live, true);
      parent.release();
      parentHolding = false;
    });
    await child.release();
  } finally {
    if (parentHolding) parent.release();
  }
});

const ownedSessionContext = (id: string, label: string, terminal?: Record<string, unknown>) =>
  fakeContext([
    {
      type: "custom_message",
      message: {
        customType: "pi-herdsman-agent-result",
        details: {
          piSessionId: id,
          piSessionFile: nativeSessions.get(id)?.path,
          ownerSessionId: LEAD_SESSION_ID,
          runId: randomUUID(),
          requestId: randomUUID(),
          agentLabel: label,
          agentDefinition:
            (
              nativeSessions
                .get(id)
                ?.entries?.find(
                  (entry: any) => entry?.customType === "pi-herdsman-agent-definition",
                ) as any
            )?.data?.definition ?? "agent",
          status: "completed",
          ...terminal,
        },
      },
    },
  ]);
function seedSessionKind(
  context: ReturnType<typeof fakeContext>,
  kind: "ordinary" | "managed",
  repoKey?: string,
  branch?: string,
): void {
  const sessionId = context.sessionManager.getSessionId();
  const data =
    kind === "managed"
      ? { version: 1, sessionId, kind, repoKey, branch }
      : { version: 1, sessionId, kind };
  (context.sessionManager.getEntries() as any[]).push({
    type: "custom",
    customType: "pi-herdsman-session-kind",
    data,
  });
  seedLeadRole(context, kind === "ordinary");
}

function assignedWorktree(branch: string) {
  return {
    path: tmpdir(),
    branch,
    is_linked_worktree: true,
    open_workspace_id: WORKSPACE,
  };
}

test("parent delegates two same-definition children with exact ownership", async (t) => {
  const { AGENT_EXPECTED_BUILD_FLAG } = await import("./agent-controller.ts");
  setAgentEnvironment("multiplicity-parent", ["child"]);
  const previousForwardingSession = process.env.PI_SUBAGENT_PARENT_SESSION;
  process.env.PI_SUBAGENT_PARENT_SESSION = LEAD_SESSION_ID;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const parent = managedState("multiplicity-parent");
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  const files = [
    ["parent.md", '---\nname: parent\nagents: ["child"]\n---\nparent\n'],
    ["child.md", "---\nname: child\n---\nchild\n"],
  ];
  for (const [name, content] of files)
    realFs.writeFileSync(join(PI_AGENTS_DIR, name), content, "utf8");
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  const starts: string[][] = [];
  const reservations: string[] = [];
  const order: string[] = [];
  let duplicateRegistration = false;
  let throwDuringPrepareDispatch = false;
  let retainedPrepareEvent: any;
  let commitFails = false;
  let pi: ReturnType<typeof fakePi>;
  pi = fakePi({
    thinkingLevel: "high",
    exec: (command, args) => {
      const starting = command === "herdr" && args[0] === "agent" && args[1] === "start";
      if (starting) {
        starts.push([...args]);
        const label = lifecycle.paneEnvironment.PI_HERDSMAN_LABEL;
        const mailbox = agentMailboxPath(WORKSPACE, label);
        const record = readAgentBootstrap(mailbox);
        if (record) {
          for (const participant of record.participants) {
            order.push(`child initialize ${participant.id}`);
            pi.pi.events.emit(MANAGED_AGENT_BOOTSTRAP_EVENT, {
              protocol: 1,
              phase: "initialize",
              context: fakeAgentContext([]),
              agent: label,
              participant,
              accept(initialize: () => void) {
                initialize();
              },
            });
          }
          removeAgentBootstrap(mailbox);
        }
      }
      if (
        command === "herdr" &&
        args[0] === "agent" &&
        args[1] === "send-keys" &&
        args[3] === "ctrl+c"
      ) {
        const state = [...lifecycle.live.values()].find(({ paneId }) => paneId === args[2]);
        if (state) lifecycle.live.delete(state.agentLabel);
      }
      const result = lifecycle.exec(command, args);
      if (starting) {
        const label = lifecycle.paneEnvironment.PI_HERDSMAN_LABEL;
        const state = lifecycle.live.get(label);
        const sessionArg = args.indexOf("--session-id");
        if (sessionArg >= 0 && state) {
          state.piSessionId = args[sessionArg + 1]!;
          writeAgentState(agentMailboxPath(WORKSPACE, label), state);
          const launchedGeneration = lifecycle.generationForLabel(label);
          if (launchedGeneration) launchedGeneration.state = { ...state };
        }
        assert.equal(
          readAgentBootstrap(
            agentMailboxPath(WORKSPACE, lifecycle.paneEnvironment.PI_HERDSMAN_LABEL),
          ),
          undefined,
        );
        order.push("child readiness");
      }
      return result;
    },
  });
  pi.pi.events.on(MANAGED_AGENT_BOOTSTRAP_EVENT, (event: any) => {
    if (event.phase === "prepare") {
      order.push("prepare");
      const firstReservation = event.reserveChildSessionId();
      reservations.push(firstReservation);
      event.register("test/participant", async () => ({
        payload: "opaque",
        commit: () => {
          if (commitFails) throw new Error("parent commit failed");
          order.push("parent commit test/participant");
        },
      }));
      event.register("test/observer", async () => {
        const secondReservation = event.reserveChildSessionId();
        reservations.push(secondReservation);
        return {
          payload: "observed",
          commit: () => {
            if (commitFails) throw new Error("parent commit failed");
            order.push("parent commit test/observer");
          },
        };
      });
    } else if (event.phase === "initialize") {
      event.accept(() => {
        order.push("child initializer");
      });
    }
  });
  pi.pi.events.on(MANAGED_AGENT_BOOTSTRAP_EVENT, (event: any) => {
    if (event.phase !== "prepare") return;
    if (duplicateRegistration) event.register("test/participant", async () => undefined);
    if (throwDuringPrepareDispatch) {
      retainedPrepareEvent = event;
      throw new Error("synchronous prepare listener failed");
    }
  });
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = fakeAgentContext([
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "parent",
        label: process.env.PI_HERDSMAN_LABEL ?? "parent",
      },
    },
  ]);
  (context as any).model = {
    provider: "parent-provider",
    id: "parent-model",
  };
  (context as any).thinkingLevel = "high";
  const mailboxes: string[] = [];
  const childSessionIds: string[] = [];
  const childSessionFiles: string[] = [];
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    for (const task of ["first child", "second child"]) {
      const started: any = await driveGenerationResponses(
        (signal) =>
          pi.tools
            .find((tool) => tool.name === "delegate_agent")!
            .execute("start", { definition: "child", task }, signal, undefined, context),
        capture,
        undefined,
        { expect: { kind: "task" }, freshLaunch: true },
      );
      assert.equal(started.details.ok, true, JSON.stringify(started.details));
      assert.ok(typeof started.details.agent === "string");
      context.sessionManager.getEntries().push({
        id: `delegate-${started.details.agent}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: started.details.agent,
          toolName: "delegate_agent",
          content: [{ type: "text", text: JSON.stringify(started.details) }],
          details: started.details,
          timestamp: Date.now(),
          isError: false,
        },
      });
      const childMailbox = agentMailboxPath(WORKSPACE, started.details.agent as string);
      if (task === "first child") {
        order.push("first task delivered");
        assert.equal(reservations.length, 2);
        assert.match(reservations[0]!, /^[0-9a-f-]{36}$/u);
        assert.equal(reservations[1], reservations[0]);
        assert.deepEqual(starts[0]!.slice(starts[0]!.indexOf("--session-id")), [
          "--session-id",
          reservations[0],
          `--${AGENT_EXPECTED_BUILD_FLAG}`,
          `${HERDSMAN_BUILD.version}:${HERDSMAN_BUILD.sha256}`,
        ]);
        assert.deepEqual(order, [
          "prepare",
          "child initialize test/participant",
          "child initializer",
          "child initialize test/observer",
          "child initializer",
          "child readiness",
          "parent commit test/participant",
          "parent commit test/observer",
          "first task delivered",
        ]);
      }
      assert.equal(readAgentBootstrap(childMailbox), undefined);
      mailboxes.push(childMailbox);
    }
    duplicateRegistration = true;
    const duplicate = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "duplicate-bootstrap",
        { definition: "child", task: "must not launch" },
        undefined,
        undefined,
        context,
      );
    assert.equal(duplicate.details.ok, false);
    assert.match(
      JSON.stringify(duplicate.details),
      /Duplicate managed-agent bootstrap participant ID/u,
    );
    assert.equal(starts.length, 2);
    duplicateRegistration = false;
    throwDuringPrepareDispatch = true;
    const dispatchFailure = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "failed-prepare-dispatch",
        { definition: "child", task: "must not launch" },
        undefined,
        undefined,
        context,
      );
    assert.equal(dispatchFailure.details.ok, false);
    assert.match(JSON.stringify(dispatchFailure.details), /synchronous prepare listener failed/u);
    assert.throws(
      () => retainedPrepareEvent.reserveChildSessionId(),
      /Managed-Agent bootstrap preparation is closed/u,
    );
    assert.equal(starts.length, 2);
    throwDuringPrepareDispatch = false;
    commitFails = true;
    const commitFailure = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "failed-bootstrap-commit",
        { definition: "child", task: "must not be delivered" },
        undefined,
        undefined,
        context,
      );
    assert.equal(commitFailure.details.ok, false);
    assert.match(JSON.stringify(commitFailure.details), /parent commit failed/u);
    assert.equal(starts.length, 3);
    const guidance = pi.sentMessageCalls.filter(
      ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
    );
    assert.equal(guidance.length, 1);
    const content = String((guidance[0].message as any).content);
    for (const phrase of [
      "Each unresolved unit of work has one executor.",
      "end the turn without concluding",
      "Do not poll or actively wait solely for those Agent results.",
    ])
      assert.ok(content.includes(phrase), phrase);
    assert.doesNotMatch(content, /Stale health attention/u);
    assert.doesNotMatch(content, /A proven lost Agent/u);
    const sharedGuidance = pi.tools
      .find((tool) => tool.name === "list_agents")!
      .promptGuidelines!.join(" ");
    for (const phrase of [
      "When delegating a bounded task, prefer resume_agent if a known exact historical managed-Agent Pi session carries substantial context relevant to that task and remains eligible; otherwise use delegate_agent to start fresh from a definition.",
      "Retired sessions cannot be continued while context retirement is enabled. If further work is needed, delegate a fresh Agent with the prior handoff and relevant files.",
      "Each live Agent generation exists for one assignment; after its terminal result is delivered, Herdsman cleans up that generation.",
      "Agent labels identify the current live generation; exact Pi sessions identify historical context and continuation.",
      "Do not attach or mention agent instruction files such as AGENTS.md, CLAUDE.md, GEMINI.md, or equivalents merely because they exist.",
      "A proven lost Agent remains unresolved; physical disappearance is not completion. A physically unknown Agent remains fail-closed: do not control, close, replace, or infer completion of that generation.",
      "Do not take over or replace unresolved delegated work until the current generation is resolved or explicitly closed.",
    ])
      assert.ok(sharedGuidance.includes(phrase), phrase);
    const labels = mailboxes.map((mailbox) => readAgentState(mailbox)!.agentLabel);
    assert.equal(new Set(labels).size, 2);
    assert.equal(starts.length, 3);
    for (const args of starts) {
      assert.equal(args[args.indexOf("--model") + 1], "parent-provider/parent-model");
      assert.equal(args[args.indexOf("--thinking") + 1], "high");
    }
    const states = mailboxes.map((mailbox) => readAgentState(mailbox)!);
    assert.deepEqual(
      states.map((state) => state.ownerSessionId),
      [parent.piSessionId, parent.piSessionId],
    );
    assert.equal(new Set(states.map((state) => state.paneId)).size, 2);
    assert.equal(
      lifecycle.environmentCommands.filter((command) =>
        command.includes("PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS=[]"),
      ).length,
      3,
    );
    assert.equal(
      lifecycle.environmentCommands.filter(
        (command) =>
          command === `PI_HERDSMAN_OWNER_SESSION_ID=${context.sessionManager.getSessionId()}`,
      ).length,
      3,
    );
    assert.equal(
      lifecycle.environmentCommands.filter(
        (command) => command === "PI_HERDSMAN_OWNER_DISPLAY=parent:multiplicity-parent",
      ).length,
      3,
    );
    assert.equal(
      lifecycle.environmentCommands.filter(
        (command) => command === `PI_SUBAGENT_PARENT_SESSION=${LEAD_SESSION_ID}`,
      ).length,
      3,
    );
    assert.equal(lifecycle.createdTabs(), 0);
    for (const state of mailboxes.map((mailbox) => readAgentState(mailbox)!)) {
      childSessionIds.push(state.piSessionId);
      childSessionFiles.push(state.piSessionFile!);
      writeValidPiSessionFile({
        id: state.piSessionId,
        path: state.piSessionFile!,
        cwd: state.cwd,
      });
      registerNativeAgentSession(state);
    }
    for (const label of labels) {
      const beforeClose = readAgentState(agentMailboxPath(WORKSPACE, label))!;
      const closed = await pi.tools
        .find((tool) => tool.name === "stop_agent")!
        .execute("stop", { agent: label }, undefined, undefined, context);
      assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
      assert.deepEqual(closed.details.closed_assignment, {
        owner_session_id: beforeClose.ownerSessionId,
        session_id: beforeClose.piSessionId,
        session_path: beforeClose.piSessionFile,
        run_id: beforeClose.runId,
        request_id: beforeClose.activeRequestId,
        agent: beforeClose.agentLabel,
        definition: "child",
        pane_id: beforeClose.paneId,
        workspace_id: beforeClose.workspaceId,
      });
      assert.equal(readAgentState(agentMailboxPath(WORKSPACE, label)), undefined);
    }
    assert.equal(
      pi.entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run").length,
      0,
    );
    assert.deepEqual(lifecycle.closeOrder, labels);
  } finally {
    if (previousForwardingSession === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION;
    else process.env.PI_SUBAGENT_PARENT_SESSION = previousForwardingSession;
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    resetAgentMailbox(parentMailbox);
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
    for (const sessionId of childSessionIds) nativeSessions.delete(sessionId);
    for (const sessionFile of childSessionFiles) realFs.rmSync(sessionFile, { force: true });
    for (const [name] of files) realFs.unlinkSync(join(PI_AGENTS_DIR, name));
  }
});

function writePlacementSetting(placement: "tab" | "subtree" | "split") {
  realFs.mkdirSync(join(PI_AGENT_ROOT, "pi-herdsman"), { recursive: true });
  realFs.writeFileSync(
    join(PI_AGENT_ROOT, "pi-herdsman", "config.json"),
    JSON.stringify({ spawnPlacement: placement }),
  );
}

function writeValidPiSessionFile(session: {
  id: string;
  path: string;
  cwd: string;
  entries?: readonly Record<string, unknown>[];
}): void {
  let parentId: string | null = null;
  const entries = (session.entries ?? []).map((entry) => {
    const persisted = {
      ...entry,
      id: randomUUID(),
      parentId,
      timestamp: new Date().toISOString(),
    };
    parentId = persisted.id;
    return persisted;
  });
  realFs.writeFileSync(
    session.path,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: session.id,
      timestamp: new Date().toISOString(),
      cwd: session.cwd,
    })}\n${entries.map((entry) => JSON.stringify(entry)).join("\n")}${entries.length ? "\n" : ""}`,
    "utf8",
  );
}

function registerNativeAgentSession(state: ManagedAgentState): void {
  nativeSessions.set(state.piSessionId, {
    id: state.piSessionId,
    path: state.piSessionFile!,
    cwd: state.cwd,
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: state.piSessionId,
          definition: "agent",
          label: state.agentLabel,
        },
      },
    ],
  });
}

async function liveAgentList(pi: ReturnType<typeof fakePi>) {
  const response = await pi.pi.exec("herdr", ["agent", "list"]);
  return JSON.parse(response.stdout).result.agents as Record<string, unknown>[];
}

const registeredAgentTool = (pi: ReturnType<typeof fakePi>, operation: string) =>
  pi.tools.find(
    (tool) =>
      tool.name ===
      (
        {
          list: "list_agents",
          delegate: "delegate_agent",
          continue: "resume_agent",
          steer: "steer_agent",
          interrupt: "interrupt_agent",
          reply: "reply_agent",
          stop: "stop_agent",
          inspect: "inspect_agent",
          transcript: "read_agent_transcript",
        } as Record<string, string>
      )[operation],
  )!;

async function assertManagedLeadRole(
  pi: ReturnType<typeof fakePi>,
  context: ReturnType<typeof fakeContext>,
): Promise<void> {
  const menus: { title: string; options: string[] }[] = [];
  context.mode = "rpc";
  context.ui.select = async (title, options) => {
    menus.push({ title, options: [...options] });
    return undefined;
  };
  await pi.commandOptions.get("herdsman")!.handler("", context);
  assert.equal(
    menus[0]?.options.some((option) => option.startsWith("Lead mode")),
    false,
  );
  assert.deepEqual(menus[0]?.options.slice(0, 4), [
    "Agents & definitions",
    "Stop hierarchy…",
    "Project management  Inactive",
    "Chief coordination  Inactive",
  ]);
  await pi.commandOptions.get("lead")!.handler("", context);
  assert.equal(menus[1]?.title, "Managed orchestration");
  context.mode = "tui";
}

test("manager and chief root generations set launch owner without changing ownership", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  const { discoverAgent } = await import("./agent-definitions.ts");
  for (const role of ["manager", "chief"] as const) {
    setLeadEnvironment();
    const parent = managedState(`root-owner-${role}-parent`);
    const lifecycle = delegatedLifecycleExecutor(t, parent);
    const capture = publicationCapture({
      generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
    });
    const pi = fakePi({ exec: lifecycle.exec });
    const context = fakeContext();
    const ownerSessionId = context.sessionManager.getSessionId();
    const label = `root-owner-${role}`;
    const mailbox = agentMailboxPath(WORKSPACE, label);
    const controller = createAgentController(
      pi.pi as never,
      {
        legacyTerminal: legacyAgentExecution(pi.pi as never),
        scope: { kind: "root" },
        rootDelegationPolicy: () => "all",
        rootDelegationGeneration: () => ({
          sessionId: ownerSessionId,
          roleGeneration: 1,
          role,
          authority: undefined,
          profile: undefined,
        }),
        build: HERDSMAN_BUILD,
        extensionPath: HERDSMAN_EXTENSION_PATH,
        isContextRetired: () => false,
        snapshotDependencies: {
          runtimeForLabel: () => undefined,
          readRootOwners: () => [],
        },
        persistedTranscriptReady: () => false,
        agentDefinitions: async () => [discoverAgent("agent")],
        readTranscript: () => ({ transcript: "", truncated: false }),
        workspaceId: () => WORKSPACE,
        sendResultMessage: () => undefined,
        sendAskMessage: () => undefined,
        sessionRetired: () => false,
        appendError: () => undefined,
        onChanged: () => undefined,
        onWorkChanged: () => undefined,
        reportWatcherError: () => undefined,
        afterRequestPublishedForTest: capture.hook,
      } as any,
    );
    resetAgentMailbox(mailbox);
    try {
      const result: any = await driveGenerationResponses(
        () =>
          controller.action(
            context as any,
            {
              action: "delegate",
              definition: "agent",
              label,
              task: "verify root owner",
            } as any,
          ),
        capture,
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok(lifecycle.environmentCommands.includes(`PI_HERDSMAN_OWNER_DISPLAY=${role}`));
      assert.ok(
        lifecycle.environmentCommands.includes(`PI_HERDSMAN_OWNER_SESSION_ID=${ownerSessionId}`),
      );
      assert.equal(readAgentState(mailbox)?.ownerSessionId, ownerSessionId);
    } finally {
      controller.abortSession();
      resetAgentMailbox(mailbox);
    }
  }
});

test("lead direct placement modes use real controller delegation", async (t) => {
  for (const placement of ["tab", "subtree"] as const) {
    setLeadEnvironment();
    writePlacementSetting(placement);
    const parent = {
      ...managedState(`placement-parent-${placement}`),
      paneId: `placement-parent-pane-${placement}`,
    };
    const callerPane =
      placement === "tab"
        ? {
            paneId: `placement-lead-pane-${placement}`,
            tabId: `placement-lead-tab-${placement}`,
          }
        : undefined;
    if (callerPane) process.env.HERDR_PANE_ID = callerPane.paneId;
    else delete process.env.HERDR_PANE_ID;
    const mailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, parent);
    registerNativeAgentSession(parent);
    const lifecycle = delegatedLifecycleExecutor(t, parent, [], "/tmp", callerPane);
    const capture = publicationCapture({
      generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
    });
    const pi = fakePi({ exec: lifecycle.exec });
    registerExtensionForTest!(pi.pi as never, {
      afterRequestPublished: capture.hook,
    });
    await pi.events.get("session_start")![0](undefined, fakeContext());
    const childMailboxes: string[] = [];
    try {
      const start = async (label: string) => {
        const result: any = await driveGenerationResponses(
          (signal) =>
            registeredAgentTool(pi, "delegate").execute(
              `start-${label}`,
              { definition: "agent", label, task: "placement" },
              signal,
              undefined,
              fakeContext(),
            ),
          capture,
          undefined,
          {
            expect: { kind: "task", mailbox: agentMailboxPath(WORKSPACE, label) },
            freshLaunch: true,
          },
        );
        assert.equal(result.details.ok, true, JSON.stringify(result.details));
        const childMailbox = agentMailboxPath(WORKSPACE, result.details.agent);
        childMailboxes.push(childMailbox);
        return readAgentState(childMailbox)!;
      };
      const first = await start(`placement-${placement}-one`);
      const second = await start(`placement-${placement}-two`);
      assert.equal(
        lifecycle.environmentCommands.filter(
          (command) => command === "PI_HERDSMAN_OWNER_DISPLAY=lead",
        ).length,
        2,
      );
      assert.equal(
        lifecycle.environmentCommands.filter(
          (command) => command === `PI_HERDSMAN_OWNER_SESSION_ID=${LEAD_SESSION_ID}`,
        ).length,
        2,
      );
      assert.equal(first.ownerSessionId, LEAD_SESSION_ID);
      assert.equal(second.ownerSessionId, LEAD_SESSION_ID);
      const firstTab = lifecycle.tabForPane(first.paneId);
      const secondTab = lifecycle.tabForPane(second.paneId);
      assert.ok(firstTab);
      assert.ok(secondTab);
      if (placement === "tab") {
        assert.equal(lifecycle.createdTabs(), 0);
        assert.equal(firstTab, lifecycle.tabForPane(parent.paneId));
        assert.equal(secondTab, firstTab);
        assert.equal(
          pi.calls.filter((args) => args[0] === "pane" && args[1] === "split").length,
          2,
        );
      } else {
        assert.equal(lifecycle.createdTabs(), 2);
        assert.notEqual(firstTab, secondTab);
        assert.equal(
          pi.calls.filter((args) => args[0] === "tab" && args[1] === "create").length,
          2,
        );
      }
      const agents = await liveAgentList(pi);
      assert.deepEqual(
        agents
          .filter((agent) =>
            [first, second].some(
              (state) =>
                agent.name ===
                runScopedHerdrAlias(state.workspaceId, state.agentLabel, state.runId),
            ),
          )
          .map((agent) => agent.tab_id),
        [firstTab, secondTab],
      );
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
      for (const childMailbox of childMailboxes) resetAgentMailbox(childMailbox);
      nativeSessions.delete(parent.piSessionId);
      realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
        force: true,
      });
    }
  }
});

test("delegation only forces offline mode without an explicit npm extension", async (t) => {
  for (const [definition, extensions, offline] of [
    ["researcher", ["builtin:codemode", "npm:pi-web-access"], undefined],
    ["scout", ["builtin:codemode"], "1"],
  ] as const) {
    setLeadEnvironment();
    const parent = {
      ...managedState(`extension-launch-parent-${definition}`),
      cwd: testTmpRoot,
      paneId: `extension-launch-parent-${definition}-pane`,
    };
    const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
    const lifecycle = delegatedLifecycleExecutor(t, parent, [], testTmpRoot, {
      paneId: parent.paneId,
      tabId: "delegated-tab",
    });
    const capture = publicationCapture({
      generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
    });
    const pi = fakePi({ exec: lifecycle.exec });
    const context = { ...fakeContext(), cwd: testTmpRoot };
    const label = `extension-launch-${definition}`;
    const childMailbox = agentMailboxPath(WORKSPACE, label);
    try {
      resetAgentMailbox(parentMailbox);
      writeAgentState(parentMailbox, parent);
      registerNativeAgentSession(parent);
      process.env.HERDR_PANE_ID = parent.paneId;
      resetAgentMailbox(childMailbox);
      registerExtensionForTest!(pi.pi as never, {
        afterRequestPublished: capture.hook,
      });
      await pi.events.get("session_start")![0](undefined, context);
      const result: any = await driveGenerationResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            `start-${label}`,
            { definition, label, task: "verify launch environment" },
            undefined,
            undefined,
            context,
          ),
        capture,
      );
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      const start = pi.calls.find((args) => args[0] === "agent" && args[1] === "start");
      assert.ok(start);
      assert.deepEqual(
        start
          .slice(start.indexOf("--") + 1)
          .flatMap((arg, index, args) => (arg === "--extension" ? [args[index + 1]] : []))
          .slice(-extensions.length),
        extensions,
      );
      assert.equal(lifecycle.paneEnvironment.PI_OFFLINE, offline);
      assert.equal(lifecycle.paneEnvironment.PI_HERDSMAN_MAILBOX, childMailbox);
      assert.equal(lifecycle.paneEnvironment.PI_HERDSMAN_OWNER_SESSION_ID, LEAD_SESSION_ID);
      assert.equal(readAgentState(childMailbox)?.ownerSessionId, LEAD_SESSION_ID);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(parentMailbox);
      resetAgentMailbox(childMailbox);
      nativeSessions.delete(parent.piSessionId);
    }
  }
});

test("lead split-to-tab placement creates a dedicated agents tab", async (t) => {
  setLeadEnvironment();
  const parent = {
    ...managedState("split-to-tab-parent"),
    paneId: "split-to-tab-parent-pane",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  registerNativeAgentSession(parent);
  const callerPane = { paneId: parent.paneId, tabId: "delegated-tab" };
  process.env.HERDR_PANE_ID = parent.paneId;
  const lifecycle = delegatedLifecycleExecutor(t, parent, [], "/tmp", callerPane);
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  await pi.events.get("session_start")![0](undefined, fakeContext());
  const childMailboxes: string[] = [];
  try {
    const placements = ["split", "tab"] as const;
    for (const [index, placement] of placements.entries()) {
      writePlacementSetting(placement);
      const label = `split-to-tab-${placement}-${index}`;
      const result: any = await driveGenerationResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            `start-${label}`,
            { definition: "agent", label, task: placement },
            undefined,
            undefined,
            fakeContext(),
          ),
        capture,
      );
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      childMailboxes.push(agentMailboxPath(WORKSPACE, result.details.agent));
      const state = readAgentState(childMailboxes.at(-1)!);
      assert.ok(state);
      if (placement === "split") assert.equal(lifecycle.tabForPane(state.paneId), "delegated-tab");
      else {
        assert.equal(lifecycle.createdTabs(), 1);
        assert.notEqual(lifecycle.tabForPane(state.paneId), "delegated-tab");
      }
    }
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    for (const mailbox of childMailboxes) resetAgentMailbox(mailbox);
    nativeSessions.delete(parent.piSessionId);
    realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
      force: true,
    });
  }
});

test("lead tab reuse vetoes ambiguous direct roots and foreign-herd evidence", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  setLeadEnvironment();
  const caller = { paneId: "lead-pane", tabId: "lead-tab" };
  process.env.HERDR_PANE_ID = caller.paneId;
  const direct = managedState("direct-root");
  const foreign = {
    ...managedState("foreign-root", undefined, {
      ...recoveryIdentity("foreign-root"),
      piSessionId: randomUUID(),
    }),
    ownerSessionId: randomUUID(),
  };
  for (const state of [direct, foreign]) {
    const mailbox = agentMailboxPath(WORKSPACE, state.agentLabel);
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
    registerNativeAgentSession(state);
    t.after(() => {
      resetAgentMailbox(mailbox);
      nativeSessions.delete(state.piSessionId);
    });
  }
  const lifecycle = delegatedLifecycleExecutor(t, direct, [foreign], "/tmp", caller);
  let duplicate: string | undefined;
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = lifecycle.exec(command, args, options);
      if (!duplicate || command !== "herdr" || !isApiSnapshot(args)) return result;
      const value = JSON.parse(result.stdout);
      const agents = value.result.snapshot.agents;
      const match = agents.find((agent: any) => agent.pane_id === duplicate);
      assert.ok(match);
      agents.push(match);
      return { ...result, stdout: JSON.stringify(value) };
    },
  });
  const controller = createAgentController(
    pi.pi as never,
    {
      scope: { kind: "root" },
      build: HERDSMAN_BUILD,
      workspaceId: () => WORKSPACE,
      snapshotDependencies: { runtimeForLabel: () => undefined, readRootOwners: () => [] },
    } as any,
  );
  t.after(() => controller.abortSession());
  const context = fakeContext() as any;
  assert.equal(await controller.reusableLeadTab(context), "delegated-tab");
  for (const state of [direct, foreign]) {
    duplicate = state.paneId;
    assert.equal(await controller.reusableLeadTab(context), undefined, state.agentLabel);
  }
});

test("lead tab placement rejects old shared tabs and only changes future starts", async (t) => {
  setLeadEnvironment();
  const parent = {
    ...managedState("future-placement-parent"),
    paneId: "future-placement-parent-pane",
  };
  const sibling = {
    ...managedState(
      "future-placement-sibling",
      undefined,
      recoveryIdentity("future-placement-sibling"),
    ),
    ownerSessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    piSessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    piSessionFile: "/tmp/future-placement-sibling.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const siblingMailbox = agentMailboxPath(WORKSPACE, sibling.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(siblingMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(siblingMailbox, sibling);
  registerNativeAgentSession(parent);
  registerNativeAgentSession(sibling);
  writePlacementSetting("tab");
  const lifecycle = delegatedLifecycleExecutor(t, parent, [sibling]);
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  await pi.events.get("session_start")![0](undefined, fakeContext());
  const childMailboxes: string[] = [];
  try {
    const start = async (label: string) => {
      const result: any = await driveGenerationResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            `start-${label}`,
            { definition: "agent", label, task: "placement" },
            undefined,
            undefined,
            fakeContext(),
          ),
        capture,
      );
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      const childMailbox = agentMailboxPath(WORKSPACE, result.details.agent);
      childMailboxes.push(childMailbox);
      return readAgentState(childMailbox)!;
    };
    const first = await start("future-placement-first");
    assert.equal(lifecycle.createdTabs(), 1);
    const firstTab = lifecycle.tabForPane(first.paneId);
    assert.notEqual(firstTab, lifecycle.tabForPane(parent.paneId));
    assert.equal(lifecycle.tabForPane(sibling.paneId), lifecycle.tabForPane(parent.paneId));

    writePlacementSetting("subtree");
    const second = await start("future-placement-second");
    assert.equal(lifecycle.createdTabs(), 2);
    assert.notEqual(lifecycle.tabForPane(second.paneId), firstTab);
    assert.equal(lifecycle.tabForPane(first.paneId), firstTab);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(siblingMailbox);
    for (const childMailbox of childMailboxes) resetAgentMailbox(childMailbox);
    nativeSessions.delete(parent.piSessionId);
    nativeSessions.delete(sibling.piSessionId);
    realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
      force: true,
    });
  }
});

test("lead tab revalidation rejects a newly contaminated candidate under the lock", async (t) => {
  setLeadEnvironment();
  writePlacementSetting("tab");
  const parent = {
    ...managedState("revalidation-parent"),
    paneId: "revalidation-parent-pane",
  };
  const sibling = {
    ...managedState("revalidation-sibling", undefined, recoveryIdentity("revalidation-sibling")),
    ownerSessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    piSessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    piSessionFile: "/tmp/revalidation-sibling.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const siblingMailbox = agentMailboxPath(WORKSPACE, sibling.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(siblingMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(siblingMailbox, sibling);
  registerNativeAgentSession(parent);
  registerNativeAgentSession(sibling);
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  let agentLists = 0;
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = lifecycle.exec(command, args, options);
      if (command !== "herdr" || !isApiSnapshot(args)) return result;
      agentLists++;
      if (agentLists < 3) return result;
      const value = JSON.parse(result.stdout);
      value.result.snapshot.agents.push({
        ...agentFromState(sibling),
        tab_id: lifecycle.tabForPane(parent.paneId),
      });
      return { ...result, stdout: JSON.stringify(value) };
    },
  });
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  await pi.events.get("session_start")![0](undefined, fakeContext());
  const childMailbox = agentMailboxPath(WORKSPACE, "revalidation-child");
  try {
    const result: any = await driveGenerationResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "revalidation-start",
          {
            definition: "agent",
            task: "reject contaminated candidate",
          },
          undefined,
          undefined,
          fakeContext(),
        ),
      capture,
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(agentLists >= 3, true);
    assert.equal(lifecycle.createdTabs(), 1);
    assert.notEqual(lifecycle.tabForPane(parent.paneId), lifecycle.tabForPane("delegated-slot-1"));
    assert.equal(
      pi.calls.some((args) => args[0] === "pane" && args[1] === "split"),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(siblingMailbox);
    resetAgentMailbox(childMailbox);
    nativeSessions.delete(parent.piSessionId);
    nativeSessions.delete(sibling.piSessionId);
    realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
      force: true,
    });
  }
});

test("managed-agent delegation splits in its current pane despite subtree placement", async (t) => {
  setLeadEnvironment();
  writePlacementSetting("subtree");
  const parent = {
    ...managedState("nested-placement-parent"),
    paneId: "nested-placement-parent-pane",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  process.env.PI_HERDSMAN_MAILBOX = parentMailbox;
  process.env.PI_HERDSMAN_RUN_ID = parent.runId;
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = parent.ownerSessionId;
  process.env.PI_HERDSMAN_ROOT_SESSION_ID = parent.rootSessionId!;
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_LABEL = parent.agentLabel;
  process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
  process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = JSON.stringify(["agent"]);
  process.env.HERDR_PANE_ID = parent.paneId;
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = fakeAgentContext([
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: process.env.PI_HERDSMAN_LABEL ?? "agent",
      },
    },
  ]);
  const childMailbox = agentMailboxPath(WORKSPACE, "agent");
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const result: any = await driveGenerationResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "nested",
          {
            definition: "agent",
            task: "nested placement",
          },
          undefined,
          undefined,
          context,
        ),
      capture,
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(lifecycle.createdTabs(), 0);
    assert.equal(lifecycle.tabForPane(parent.paneId), lifecycle.tabForPane("delegated-slot-1"));
    assert.ok(
      pi.calls.some(
        (args) =>
          args[0] === "pane" &&
          args[1] === "split" &&
          args[args.indexOf("--pane") + 1] === parent.paneId,
      ),
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
      force: true,
    });
  }
});

test("ordinary Lead task ancestry presents only the direct owner and isolates siblings", async (t) => {
  setLeadEnvironment();
  const aLabel = `ancestry-a-${randomUUID().slice(0, 6)}`;
  let a: RequestRecord | undefined;
  const startup = startupExecutor(t, aLabel, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const lead = fakePi({ exec: startup.exec });
  const leadContext = fakeContext(lead.entries);
  seedSessionKind(leadContext, "ordinary");
  const leadCapture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(lead.pi as never, {
    afterRequestPublished: leadCapture.hook,
  });
  try {
    for (const handler of lead.events.get("session_start") ?? [])
      await handler(undefined, leadContext);
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(lead, "delegate").execute(
          "ancestry-a",
          { definition: "agent", label: aLabel, task: "Implement JWT validation" },
          undefined,
          undefined,
          leadContext,
        ),
      leadCapture,
      async (cap) => {
        a = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(a);
  } finally {
    lead.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }

  const delegateFrom = async (
    parentRequest: RequestRecord,
    childLabel: string,
    task: string,
    referenceOnly = false,
  ) => {
    const parentLabel = parentRequest.agentLabel;
    setAgentEnvironment(parentLabel, ["agent"]);
    realFs.writeFileSync(
      join(PI_AGENTS_DIR, "agent.md"),
      '---\nname: agent\nagents: ["agent"]\n---\nagent instructions\n',
    );
    // Each Agent has its own Pi session; the durable ownership chain rejects an
    // Agent whose owner session is its own.
    const parentSessionId =
      parentLabel === aLabel ? "dddddddd-dddd-4ddd-8ddd-dddddddddddd" : randomUUID();
    const parent = {
      ...managedState(parentLabel, parentRequest.requestId),
      runId: parentRequest.runId,
      ownerSessionId: parentRequest.ownerSessionId,
      paneId: parentRequest.paneId,
      piSessionId: parentSessionId,
    };
    const mailbox = agentMailboxPath(WORKSPACE, parentLabel);
    writeAgentState(mailbox, parent);
    // The owning Agent's record must exist for the durable ownership chain.
    const ownerMailbox = agentMailboxPath(WORKSPACE, aLabel);
    const ownsRecord = parent.ownerSessionId !== parent.rootSessionId;
    // b is the second delegating generation, which needs a limit above the
    // default and a depth hint that matches the ownership chain.
    if (ownsRecord) {
      realFs.mkdirSync(dirname(herdsmanConfigPath()), { recursive: true });
      realFs.writeFileSync(herdsmanConfigPath(), JSON.stringify({ maxAgentDepth: 3 }));
      process.env.PI_HERDSMAN_DEPTH = "2";
    }
    if (ownsRecord)
      writeAgentState(ownerMailbox, {
        ...managedState(aLabel, a!.requestId),
        runId: a!.runId,
        paneId: a!.paneId,
        piSessionId: parent.ownerSessionId,
      });
    Object.assign(process.env, {
      PI_HERDSMAN_MAILBOX: mailbox,
      PI_HERDSMAN_RUN_ID: parent.runId,
      PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
      PI_HERDSMAN_LABEL: parentLabel,
      HERDR_PANE_ID: parent.paneId,
    });
    const lifecycle = delegatedLifecycleExecutor(t, parent);
    let published: RequestRecord | undefined;
    const pi = fakePi({
      exec: (command, args, options) => lifecycle.exec(command, args, options),
    });
    const identity = {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: parent.piSessionId,
        definition: "agent",
        label: parentLabel,
      },
    };
    const accepted = {
      type: "custom",
      customType: "pi-herdsman-agent-required-evidence",
      data: {
        version: 1,
        sessionId: parent.piSessionId,
        requestId: parentRequest.requestId,
        runId: parent.runId,
        ownerSessionId: parent.ownerSessionId,
        workspaceId: parent.workspaceId,
        agentLabel: parentLabel,
        paneId: parent.paneId,
        evidenceAssignmentId: parentRequest.evidenceAssignmentId,
        taskEvidenceId: parentRequest.taskEvidenceId,
        inheritedEvidence: parentRequest.inheritedEvidence,
        localEvidence: parentRequest.localEvidence,
        currentEvidenceIds: parentRequest.currentEvidenceIds,
      },
    };
    const context = fakeAgentContext([identity, accepted]);
    context.sessionManager.getSessionId = () => parentSessionId;
    const childCapture = publicationCapture({
      generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
    });
    const capture = publicationCapture({
      generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
    });
    registerExtensionForTest!(pi.pi as never, {
      afterRequestPublished: (mailboxPath, request) => {
        capture.hook(mailboxPath, request);
        childCapture.hook(mailboxPath, request);
        published = request;
      },
    });
    try {
      for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
      if (parentLabel === "ancestry-b") {
        const inherited = parentRequest.inheritedEvidence![0]!;
        assert.ok("path" in inherited && inherited.ref);
        const read = await pi.tools
          .find((tool) => tool.name === "read_evidence")!
          .execute("read-ancestor", { ref: inherited.ref }, undefined, undefined, context);
        assert.match(read.content[0].text, /Implement JWT validation/);
        const { createManagedAgentEvidenceUpdater } = await import("./managed-agent-runtime.ts");
        const update = createManagedAgentEvidenceUpdater(pi.pi as never);
        await assert.rejects(
          () =>
            update("remove-inherited", { remove: [inherited.id] }, undefined, undefined, context),
          /inherited/,
        );
      }
      const result: any = await driveResponses(
        () =>
          pi.tools
            .find((tool) => tool.name === "delegate_agent")!
            .execute(
              "ancestry-child",
              { definition: "agent", label: childLabel, task },
              undefined,
              undefined,
              context,
            ),
        childCapture,
        async (cap) => {
          const generation = lifecycle.generationForMailbox(cap.mailbox);
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      const parentTask = parentRequest.localEvidence!.find(
        (entry) => entry.id === parentRequest.taskEvidenceId,
      )!;
      assert.ok("path" in parentTask && parentTask.ref);
      assert.deepEqual(
        result.details.evidence.currentInline,
        referenceOnly ? [] : [parentTask.ref],
      );
      assert.deepEqual(result.details.evidence.explicitInline, []);
      assert.equal(result.details.evidence.referenced.includes(parentTask.ref), referenceOnly);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.ok(published);
      return published;
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
      if (ownsRecord) {
        resetAgentMailbox(ownerMailbox);
        realFs.rmSync(herdsmanConfigPath(), { force: true });
        delete process.env.PI_HERDSMAN_DEPTH;
      }
      resetAgentMailbox(agentMailboxPath(WORKSPACE, childLabel));
    }
  };
  const b = await delegateFrom(a!, "ancestry-b", "Write validation tests");
  const d = await delegateFrom(a!, "ancestry-d", "Review error handling");
  const c = await delegateFrom(b, "ancestry-c", "Verify expiry edge cases");
  for (const request of [a!, b, c, d]) {
    assert.equal(request.projectAssignmentId, undefined);
    const task = request.localEvidence?.find((item) => item.id === request.taskEvidenceId);
    assert.ok(task && "path" in task);
    assert.equal(task.sourceAssignmentId, request.evidenceAssignmentId);
    assert.ok(request.text.startsWith(request === a ? "Implement JWT validation" : "Task:\n"));
  }
  const aTask = a!.localEvidence![0]!;
  const bTask = b.localEvidence![0]!;
  assert.deepEqual(b.inheritedEvidence, [aTask]);
  assert.deepEqual(d.inheritedEvidence, [aTask]);
  assert.deepEqual(c.inheritedEvidence, [aTask, bTask]);
  assert.match(b.text, /Implement JWT validation/);
  assert.match(d.text, /Implement JWT validation/);
  assert.doesNotMatch(d.text, /Write validation tests/);
  assert.match(c.text, /Write validation tests/);
  assert.doesNotMatch(c.text, /Implement JWT validation/);
  assert.ok("path" in aTask && "path" in bTask);
  assert.match(c.text, new RegExp(aTask.ref!));
  assert.equal(
    readRequiredEvidenceSnapshot(aTask.sourceAssignmentId, aTask),
    "Implement JWT validation",
  );
  assert.equal(
    readRequiredEvidenceSnapshot(bTask.sourceAssignmentId, bTask),
    "Write validation tests",
  );
  assert.match(c.text, /context only/);
  assert.ok(c.text.indexOf("Verify expiry edge cases") < c.text.indexOf("Write validation tests"));
  assert.ok(c.text.indexOf("Write validation tests") < c.text.indexOf(aTask.ref!));
  const cTask = c.localEvidence![0]!;
  assert.ok("path" in cTask);
  assert.equal(
    readRequiredEvidenceSnapshot(cTask.sourceAssignmentId, cTask),
    "Verify expiry edge cases",
  );
  const oversized = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "work-assignment.md",
    "large owner task ".repeat(10000),
  );
  assert.ok("path" in oversized);
  const largeParent = {
    ...a!,
    agentLabel: "ancestry-large",
    evidenceAssignmentId: oversized.sourceAssignmentId,
    taskEvidenceId: oversized.id,
    localEvidence: [oversized],
  };
  const largeChild = await delegateFrom(
    largeParent,
    "ancestry-large-child",
    "Narrow child task",
    true,
  );
  assert.match(largeChild.text, /reference-only batch/);
  assert.ok(largeChild.text.includes(oversized.ref!));
  assert.doesNotMatch(largeChild.text, /large owner task/);
});

test("nested managed-Agent delegation publishes inherited and local evidence as child requirements", async (t) => {
  const label = `evidence-parent-${randomUUID().slice(0, 8)}`;
  t.after(setLeadEnvironment);
  setAgentEnvironment(label, ["agent"]);
  const projectAssignmentId = LEAD_SESSION_ID;
  const socket = join(tmpdir(), `nested-project-authority-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const projectRuntime = supervisionRuntime(socket);
  const projectBranch = `nested-${randomUUID()}`;
  const laterProjectRequirement = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "later-project.md",
    "project requirement not accepted by parent",
  );
  t.after(() => {
    removeProjectAssignment(projectRuntime, "repo-key", projectBranch);
    realFs.rmSync(laterProjectRequirement.path, { force: true });
  });
  writeProjectAssignment(projectRuntime, {
    version: 2,
    id: projectAssignmentId,
    repoKey: "repo-key",
    branch: projectBranch,
    text: "Parent project",
    requiredEvidence: [laterProjectRequirement],
  });
  const parentRequestId = randomUUID();
  const inherited = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "plan.md",
    "parent plan body",
  );
  t.after(() => realFs.rmSync(inherited.path, { force: true }));
  const local = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "review.md",
    "parent review body",
  );
  t.after(() => realFs.rmSync(local.path, { force: true }));
  // Session startup cleans testTmpRoot; keep the retained sources outside it.
  const retainedDir = realFs.mkdtempSync(join(PI_AGENT_ROOT, "retained-evidence-"));
  t.after(() => realFs.rmSync(retainedDir, { recursive: true, force: true }));
  const retainedFile = join(retainedDir, `agent-local-${randomUUID()}.md`);
  realFs.writeFileSync(retainedFile, "agent-local reviewer note");
  const retainedFileAfterResult = join(retainedDir, `agent-local-after-result-${randomUUID()}.md`);
  realFs.writeFileSync(retainedFileAfterResult, "agent-local note after result");
  const resultCanonicalRef = resultRef(randomUUID());
  const resultSemanticRef = "result:reviewer#2";
  const resultArtifact = resultPath(resultCanonicalRef.slice("result:".length));
  t.after(() => realFs.rmSync(resultArtifact, { force: true }));
  realFs.mkdirSync(resolve(resultArtifact, ".."), { recursive: true });
  realFs.writeFileSync(resultArtifact, "interleaved result content");
  const acceptedResultCanonicalRef = resultRef(randomUUID());
  const acceptedResultArtifact = resultPath(acceptedResultCanonicalRef.slice("result:".length));
  t.after(() => realFs.rmSync(acceptedResultArtifact, { force: true }));
  realFs.mkdirSync(resolve(acceptedResultArtifact, ".."), { recursive: true });
  realFs.writeFileSync(acceptedResultArtifact, "already accepted result");
  const acceptedResult = {
    id: randomUUID(),
    name: "result:reviewer#1",
    result: {
      ref: "result:reviewer#1",
      canonicalRef: acceptedResultCanonicalRef,
    },
  } as const;
  const parent = {
    ...managedState(label, parentRequestId),
    cwd: testTmpRoot,
    projectAssignmentId,
  };
  const parentDefinition = join(PI_AGENTS_DIR, "parent.md");
  t.after(() => realFs.rmSync(parentDefinition, { force: true }));
  realFs.writeFileSync(parentDefinition, '---\nname: parent\nagents: ["agent"]\n---\nparent\n');
  const parentMailbox = agentMailboxPath(WORKSPACE, label);
  let childMailbox = agentMailboxPath(WORKSPACE, "agent");
  t.after(() => {
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  });
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  Object.assign(process.env, {
    PI_HERDSMAN_MAILBOX: parentMailbox,
    PI_HERDSMAN_RUN_ID: parent.runId,
    PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
    PI_HERDSMAN_OWNER_DISPLAY: "lead",
    PI_HERDSMAN_LABEL: label,
    PI_HERDSMAN_WORKSPACE_ID: WORKSPACE,
    PI_HERDSMAN_AGENT_DEFINITION: "parent",
    PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS: JSON.stringify(["agent"]),
    HERDR_PANE_ID: parent.paneId,
  });
  const lifecycle = delegatedLifecycleExecutor(t, parent, [], testTmpRoot);
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  const captured: { published: RequestRecord | undefined } = { published: undefined };
  const getPublished = (): RequestRecord | undefined => captured.published;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [],
            },
          }),
          stderr: "",
          code: 0,
        };
      return lifecycle.exec(command, args, options);
    },
  });
  const identity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      definition: "parent",
      label,
    },
  };
  const acceptedContext = {
    type: "custom",
    customType: "pi-herdsman-agent-required-evidence",
    data: {
      version: 1,
      sessionId: identity.data.sessionId,
      requestId: parentRequestId,
      runId: parent.runId,
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: label,
      paneId: parent.paneId,
      projectAssignmentId,
      evidenceAssignmentId: parentRequestId,
      inheritedEvidence: [inherited],
      localEvidence: [local, acceptedResult],
    },
  };
  const { ref: _inheritedRef, ...legacyInherited } = inherited;
  const { ref: _localRef, ...legacyLocal } = local;
  const legacyContext = {
    ...acceptedContext,
    data: {
      ...acceptedContext.data,
      inheritedEvidence: [legacyInherited],
      localEvidence: [legacyLocal, acceptedResult],
    },
  };
  const contextEntries: any[] = [
    identity,
    legacyContext,
    acceptedContext,
    {
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: acceptedResult.result,
    },
    {
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: {
        ref: resultSemanticRef,
        canonicalRef: resultCanonicalRef,
        requesterSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      },
    },
  ];
  const context = { ...fakeAgentContext(contextEntries), cwd: testTmpRoot };
  const appendEntry = pi.pi.appendEntry.bind(pi.pi);
  pi.pi.appendEntry = ((customType: string, data: unknown) => {
    appendEntry(customType, data);
    contextEntries.push({ type: "custom", customType, data });
  }) as typeof pi.pi.appendEntry;
  try {
    registerExtensionForTest!(pi.pi as never, {
      afterRequestPublished: (mailboxPath, request) => {
        capture.hook(mailboxPath, request);
        captured.published = request;
      },
    });
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const nestedDelegate = pi.tools.find((tool) => tool.name === "delegate_agent")!;
    assert.ok(nestedDelegate.parameters.properties.retain);
    for (const retain of [true, false])
      assert.equal(
        Value.Check(nestedDelegate.parameters, {
          definition: "agent",
          task: "child task",
          retain,
        }),
        true,
      );
    assert.equal(
      Value.Check(nestedDelegate.parameters, {
        definition: "agent",
        task: "child task",
        retain: "true",
      }),
      false,
    );
    const evidenceReader = pi.tools.find((tool) => tool.name === "read_evidence")!;
    const acceptedRead = await evidenceReader.execute(
      "read-upgraded-session-evidence",
      { ref: inherited.ref },
      undefined,
      undefined,
      context,
    );
    assert.match(acceptedRead.content[0].text, /parent plan body/);
    assert.ok(realFs.existsSync(retainedFile), `fixture missing before retain: ${retainedFile}`);
    const result: any = await driveGenerationResponses(
      () =>
        pi.tools
          .find((tool) => tool.name === "delegate_agent")!
          .execute(
            "nested-project-evidence",
            {
              definition: "agent",
              task: "child task",
              files: [
                retainedFile,
                `${dirname(retainedFile)}${sep}.${sep}${basename(retainedFile)}`,
                resultSemanticRef,
                retainedFileAfterResult,
              ],
              retain: true,
            },
            undefined,
            undefined,
            context,
          ),
      capture,
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    childMailbox = agentMailboxPath(WORKSPACE, result.details.agent as string);
    assert.ok(getPublished());
    assert.equal(getPublished()!.requiredEvidence?.length, 7);
    assert.equal(
      getPublished()!.requiredEvidence!.filter(
        (entry) =>
          "path" in entry &&
          readRequiredEvidenceSnapshot(entry.sourceAssignmentId, entry) ===
            "agent-local reviewer note",
      ).length,
      1,
    );
    assert.equal(
      readRequiredEvidenceSnapshot(parentRequestId, getPublished()!.requiredEvidence![3]!),
      "agent-local reviewer note",
    );
    assert.equal(getPublished()!.projectAssignmentId, projectAssignmentId);
    assert.equal(getPublished()!.evidenceAssignmentId, getPublished()!.requestId);
    assert.ok(
      getPublished()!.text.indexOf("Task:") <
        getPublished()!.text.indexOf("agent-local reviewer note"),
      getPublished()!.text,
    );
    assert.equal(getPublished()!.text.match(/agent-local reviewer note/g)?.length, 1);
    const orderedCurrent = [
      "agent-local reviewer note",
      "result:reviewer#2",
      "interleaved result content",
      "agent-local note after result",
    ].map((content) => getPublished()!.text.indexOf(content));
    assert.ok(
      orderedCurrent.every((index) => index >= 0),
      getPublished()!.text,
    );
    assert.deepEqual(
      orderedCurrent,
      [...orderedCurrent].sort((a, b) => a - b),
      getPublished()!.text,
    );
    for (const ref of [inherited.ref!, local.ref!]) {
      assert.ok(getPublished()!.text.indexOf(ref) > orderedCurrent.at(-1)!);
      assert.equal(getPublished()!.text.split(ref).length - 1, 1);
    }
    assert.equal(getPublished()!.text.split("result:reviewer#2").length - 1, 1);
    assert.match(getPublished()!.text, /evidence:plan#1 — plan\.md/);
    assert.match(getPublished()!.text, /evidence:review#1 — review\.md/);
    assert.doesNotMatch(getPublished()!.text, /parent plan body|parent review body/);
    const retained = getPublished()!.requiredEvidence![3]!;
    assert.ok(!("result" in retained));
    assert.ok(!getPublished()!.text.includes(retained.path));
    realFs.rmSync(retainedFile, { force: true });
    realFs.rmSync(retainedFileAfterResult, { force: true });
    realFs.rmSync(resultArtifact, { force: true });

    const retainedBeforeAcceptedResult = join(
      retainedDir,
      `agent-local-before-existing-result-${randomUUID()}.md`,
    );
    const retainedAfterAcceptedResult = join(
      retainedDir,
      `agent-local-after-existing-result-${randomUUID()}.md`,
    );
    realFs.writeFileSync(retainedBeforeAcceptedResult, "text before accepted result");
    realFs.writeFileSync(retainedAfterAcceptedResult, "text after accepted result");
    captured.published = undefined;

    captured.published = undefined;
    assert.deepEqual(
      listProjectAssignments(projectRuntime, "repo-key").find(
        (item) => item.branch === projectBranch,
      )?.requiredEvidence,
      [laterProjectRequirement],
    );
    captured.published = undefined;
    const ordinaryChild: any = await driveGenerationResponses(
      () =>
        pi.tools
          .find((tool) => tool.name === "delegate_agent")!
          .execute(
            "nested-project-evidence-ordinary-child",
            {
              definition: "agent",
              task: "ordinary child task",
              files: [
                retainedBeforeAcceptedResult,
                "result:reviewer#1",
                retainedAfterAcceptedResult,
              ],
              retain: true,
            },
            undefined,
            undefined,
            context,
          ),
      capture,
    );
    assert.equal(ordinaryChild.details.ok, true, JSON.stringify(ordinaryChild.details));
    childMailbox = agentMailboxPath(WORKSPACE, ordinaryChild.details.agent as string);
    assert.ok(getPublished());
    const mixedOrder = [
      "text before accepted result",
      "result:reviewer#1",
      "already accepted result",
      "text after accepted result",
    ].map((content) => getPublished()!.text.indexOf(content));
    assert.ok(
      mixedOrder.every((index) => index >= 0),
      getPublished()!.text,
    );
    assert.deepEqual(
      mixedOrder,
      [...mixedOrder].sort((a, b) => a - b),
    );
    assert.equal(getPublished()!.text.split("result:reviewer#1").length - 1, 1);
    assert.equal(getPublished()!.text.split("already accepted result").length - 1, 1);
    realFs.rmSync(retainedBeforeAcceptedResult, { force: true });
    realFs.rmSync(retainedAfterAcceptedResult, { force: true });
    realFs.rmSync(acceptedResultArtifact, { force: true });
    assert.deepEqual(getPublished()!.requiredEvidence?.slice(0, 2), [inherited, local]);
    assert.equal(getPublished()!.requiredEvidence?.length, 9);
    assert.ok(
      getPublished()!.requiredEvidence?.some(
        (entry) => "result" in entry && entry.result.ref === "result:reviewer#1",
      ),
    );
    assert.doesNotMatch(getPublished()!.text, /agent-local reviewer note/);
    assert.ok(!getPublished()!.text.includes(retained.path));
    assert.match(getPublished()!.text, /evidence:plan#1 — plan\.md/);
    assert.match(getPublished()!.text, /evidence:review#1 — review\.md/);
    assert.doesNotMatch(getPublished()!.text, /parent plan body|parent review body/);
    assert.doesNotMatch(getPublished()!.text, /project requirement not accepted by parent/);

    const clearedRequestId = randomUUID();
    const clearedParent = {
      ...parent,
      projectAssignmentId: undefined,
      activeRequestId: clearedRequestId,
    };
    writeAgentState(parentMailbox, clearedParent);
    contextEntries.push({
      type: "custom",
      customType: "pi-herdsman-agent-required-evidence",
      data: {
        version: 1,
        sessionId: identity.data.sessionId,
        requestId: clearedRequestId,
        runId: parent.runId,
        ownerSessionId: parent.ownerSessionId,
        workspaceId: parent.workspaceId,
        agentLabel: label,
        paneId: parent.paneId,
        inheritedEvidence: [],
        localEvidence: [],
      },
    });
    captured.published = undefined;
    const unavailableRetention = await nestedDelegate.execute(
      "nested-without-evidence-authority",
      {
        definition: "agent",
        task: "must not retain",
        files: [retainedFile],
        retain: true,
      },
      undefined,
      undefined,
      context,
    );
    assert.equal(unavailableRetention.details.ok, false);
    assert.match(
      JSON.stringify(unavailableRetention.details),
      /Managed-Agent evidence scope is unavailable/,
    );
    assert.equal(getPublished(), undefined);
    const cleared: any = await driveGenerationResponses(
      () =>
        pi.tools
          .find((tool) => tool.name === "delegate_agent")!
          .execute(
            "nested-after-unscoped",
            { definition: "agent", task: "unscoped follow-up" },
            undefined,
            undefined,
            context,
          ),
      capture,
    );
    assert.equal(cleared.details.ok, true, JSON.stringify(cleared.details));
    childMailbox = agentMailboxPath(WORKSPACE, cleared.details.agent as string);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(getPublished());
    assert.equal(getPublished()!.projectAssignmentId, undefined);
    assert.equal(getPublished()!.requiredEvidence?.length, 1);
    assert.equal(getPublished()!.taskEvidenceId, getPublished()!.localEvidence?.[0]?.id);
    assert.doesNotMatch(getPublished()!.text, /parent plan body|parent review body/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
  }
});

test("nested delegation rejects parent evidence changes during child startup", async (t) => {
  const label = `evidence-race-parent-${randomUUID().slice(0, 8)}`;
  setAgentEnvironment(label, ["agent"]);
  const projectAssignmentId = LEAD_SESSION_ID;
  const socket = join(tmpdir(), `nested-project-race-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const projectRuntime = supervisionRuntime(socket);
  const projectBranch = `nested-race-${randomUUID()}`;
  writeProjectAssignment(projectRuntime, {
    version: 2,
    id: projectAssignmentId,
    repoKey: "repo-key",
    branch: projectBranch,
    text: "Parent project",
  });
  const parentRequestId = randomUUID();
  const inherited = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "plan.md",
    "parent plan body",
  );
  const local = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "review.md",
    "parent review body",
  );
  const replacementProjectAssignmentId = randomUUID();
  const parent = {
    ...managedState(label, parentRequestId),
    projectAssignmentId,
  };
  realFs.writeFileSync(
    join(PI_AGENTS_DIR, "parent.md"),
    '---\nname: parent\nagents: ["agent"]\n---\nparent\n',
  );
  const parentMailbox = agentMailboxPath(WORKSPACE, label);
  let childMailbox = agentMailboxPath(WORKSPACE, "agent");
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  Object.assign(process.env, {
    PI_HERDSMAN_MAILBOX: parentMailbox,
    PI_HERDSMAN_RUN_ID: parent.runId,
    PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
    PI_HERDSMAN_LABEL: label,
    PI_HERDSMAN_OWNER_DISPLAY: "lead",
    PI_HERDSMAN_WORKSPACE_ID: WORKSPACE,
    PI_HERDSMAN_AGENT_DEFINITION: "parent",
    PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS: JSON.stringify(["agent"]),
    HERDR_PANE_ID: parent.paneId,
  });
  let published: RequestRecord | undefined;
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  const identity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      definition: "parent",
      label,
    },
  };
  const acceptedContext = {
    type: "custom",
    customType: "pi-herdsman-agent-required-evidence",
    data: {
      version: 1,
      sessionId: identity.data.sessionId,
      requestId: parentRequestId,
      runId: parent.runId,
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: label,
      paneId: parent.paneId,
      projectAssignmentId,
      evidenceAssignmentId: parentRequestId,
      inheritedEvidence: [inherited],
      localEvidence: [local],
    },
  };
  const contextEntries: any[] = [identity, acceptedContext];
  const context = fakeAgentContext(contextEntries);
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        writeProjectAssignment(projectRuntime, {
          version: 2,
          id: replacementProjectAssignmentId,
          repoKey: "repo-key",
          branch: projectBranch,
          text: "Replacement project",
        });
      }
      if (
        command === "herdr" &&
        args[0] === "agent" &&
        args[1] === "send-keys" &&
        args[3] === "ctrl+c"
      ) {
        const state = [...lifecycle.live.values()].find(({ paneId }) => paneId === args[2]);
        if (state) lifecycle.live.delete(state.agentLabel);
      }
      return lifecycle.exec(command, args, options);
    },
  });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (_mailboxPath, request) => {
      published = request;
    },
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const result = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "nested-project-evidence-race",
        { definition: "agent", task: "must not publish stale evidence" },
        undefined,
        undefined,
        context,
      );
    childMailbox = agentMailboxPath(WORKSPACE, result.details.agent as string);
    assert.notEqual(result.details.ok, true);
    assert.equal(published, undefined);
    assert.match(
      JSON.stringify(result.details),
      /project assignment changed|authority|foreign|conflicting/i,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    for (const evidence of [inherited, local]) realFs.rmSync(evidence.path, { force: true });
    realFs.rmSync(join(PI_AGENTS_DIR, "parent.md"), { force: true });
    removeProjectAssignment(projectRuntime, "repo-key", projectBranch);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("parent delegation lock makes concurrent close and delegate fail fast", async (t) => {
  setLeadEnvironment();
  const parent = managedState("race-parent");
  const child = {
    ...managedState("race-child", undefined, recoveryIdentity("race-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/race-child.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const files = [
    ["parent.md", '---\nname: parent\nagents: ["child"]\n---\nparent\n'],
    ["child.md", "---\nname: child\n---\nchild\n"],
  ];
  for (const [name, content] of files)
    realFs.writeFileSync(join(PI_AGENTS_DIR, name), content, "utf8");

  const lifecycle = delegatedLifecycleExecutor(t, parent, [child]);
  let closeEnteredResolve!: () => void;
  const closeEntered = new Promise<void>((resolve) => (closeEnteredResolve = resolve));
  let releaseCloseResolve!: () => void;
  const releaseClose = new Promise<void>((resolve) => (releaseCloseResolve = resolve));
  const sharedExec: ExecHandler = async (command, args, options) => {
    if (command === "herdr" && isPaneClose(args)) {
      closeEnteredResolve();
      await releaseClose;
    }
    return lifecycle.exec(command, args, options);
  };

  const leadPi = fakePi({ exec: sharedExec });
  registerExtension!(leadPi.pi as never);
  setAgentEnvironment("race-parent", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const parentPi = fakePi({ exec: sharedExec });
  registerExtension!(parentPi.pi as never);
  const parentContext = fakeAgentContext([
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "parent",
        label: process.env.PI_HERDSMAN_LABEL ?? "parent",
      },
    },
  ]);
  const leadContext = fakeContext();

  try {
    for (const handler of parentPi.events.get("session_start") ?? [])
      await handler(undefined, parentContext);
    assert.equal(
      parentPi.entries.filter((entry: any) => entry.type === "custom").length,
      0,
      JSON.stringify(parentPi.entries),
    );

    const closePromise = registeredAgentTool(leadPi, "stop").execute(
      "stop",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      leadContext,
    );
    await closeEntered;

    const started = await registeredAgentTool(parentPi, "delegate").execute(
      "start",
      {
        definition: "child",
        task: "must not start during parent close",
      },
      undefined,
      undefined,
      parentContext,
    );
    assert.equal(started.details.error.category, "agent_busy", JSON.stringify(started.details));
    assert.equal(
      parentPi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );

    releaseCloseResolve();
    const closed = await closePromise;
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel, parent.agentLabel]);
  } finally {
    releaseCloseResolve();
    for (const handler of leadPi.events.get("session_shutdown") ?? []) handler();
    for (const handler of parentPi.events.get("session_shutdown") ?? []) handler();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    resetAgentMailbox(agentMailboxPath(WORKSPACE, "race-new-child"));
    for (const [name] of files) realFs.rmSync(join(PI_AGENTS_DIR, name), { force: true });
  }
});

test("managed Agent close quiesces and closes the target subtree child-first", async (t) => {
  setLeadEnvironment();
  setAgentEnvironment("close-subtree-parent", ["subtree-child"]);
  const parent = managedState("close-subtree-parent");
  const child = {
    ...managedState("close-subtree-child", undefined, recoveryIdentity("close-subtree-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/close-subtree-child.jsonl",
  };
  const grandchild = {
    ...managedState(
      "close-subtree-grandchild",
      undefined,
      recoveryIdentity("close-subtree-grandchild"),
    ),
    ownerSessionId: child.piSessionId,
    piSessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    piSessionFile: "/tmp/close-subtree-grandchild.jsonl",
  };
  const states = [parent, child, grandchild];
  const files = [
    ["subtree-parent.md", '---\nname: subtree-parent\nagents: ["subtree-child"]\n---\nparent\n'],
    ["subtree-child.md", '---\nname: subtree-child\nagents: ["subtree-grandchild"]\n---\nchild\n'],
    ["subtree-grandchild.md", "---\nname: subtree-grandchild\n---\ngrandchild\n"],
  ];
  for (const state of states) {
    const mailbox = agentMailboxPath(WORKSPACE, state.agentLabel);
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
  }
  for (const [name, content] of files)
    realFs.writeFileSync(join(PI_AGENTS_DIR, name), content, "utf8");
  const lifecycle = delegatedLifecycleExecutor(t, parent, [child, grandchild]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "subtree-parent";
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext([
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "subtree-parent",
        label: process.env.PI_HERDSMAN_LABEL ?? "close-subtree-parent",
      },
    },
  ]);
  let releaseChildLock: (() => void) | undefined = claimProcessLock(
    delegationLockPathForTest(WORKSPACE, child.piSessionId),
    { name: "test delegation lifecycle" },
  );
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const closing = registeredAgentTool(pi, "stop").execute(
      "close-subtree-child",
      { agent: child.agentLabel },
      undefined,
      undefined,
      context,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const competingDelegation = await registeredAgentTool(pi, "delegate").execute(
      "during-close",
      { definition: "subtree-child", task: "must not start during close" },
      undefined,
      undefined,
      context,
    );
    assert.equal(
      competingDelegation.details.error.category,
      "agent_busy",
      JSON.stringify(competingDelegation.details),
    );
    releaseChildLock();
    releaseChildLock = undefined;
    const closed = await closing;
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.deepEqual(lifecycle.closeOrder, [grandchild.agentLabel, child.agentLabel]);
    assert.ok(readAgentState(agentMailboxPath(WORKSPACE, parent.agentLabel)));
  } finally {
    releaseChildLock?.();
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    for (const state of states) resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
    for (const [name] of files) realFs.rmSync(join(PI_AGENTS_DIR, name), { force: true });
  }
});

test("zero-child close waits for the parent delegation lock", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("zero-child-parent", undefined, recoveryIdentity("zero-child-parent")),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: "/tmp/zero-child-parent.jsonl",
  };
  const mailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, parent);
  const lifecycle = cascadeExecutor([parent]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  let releaseLock: (() => void) | undefined = claimProcessLock(
    delegationLockPathForTest(WORKSPACE, parent.piSessionId),
    { name: "test delegation lifecycle" },
  );

  try {
    const closing = registeredAgentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(lifecycle.closeOrder.length, 0);
    releaseLock();
    releaseLock = undefined;
    const closed = await closing;
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.deepEqual(lifecycle.closeOrder, [parent.agentLabel]);
    assert.equal(
      pi.calls.some((args) => isPaneClose(args)),
      true,
    );
    assert.equal(
      pi.entries.some((entry: any) => entry.customType === "pi_herd_cleanup_error"),
      false,
    );
    assert.equal(readAgentState(mailbox), undefined);
    const listed = await registeredAgentTool(pi, "list").execute(
      "list-after-busy-close",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(listed.details.cleanup_errors, undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    releaseLock?.();
    resetAgentMailbox(mailbox);
  }
});

test("close maps an expired delegation-lock wait to actionable agent_busy", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("expired-lock-parent", undefined, recoveryIdentity("expired-lock-parent")),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: "/tmp/expired-lock-parent.jsonl",
  };
  const mailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, parent);
  const pi = fakePi({ exec: cascadeExecutor([parent]).exec });
  registerExtension!(pi.pi as never);
  const releaseLock = claimProcessLock(delegationLockPathForTest(WORKSPACE, parent.piSessionId), {
    name: "test delegation lifecycle",
  });
  let now = 0;
  const clock = mock.method(Date, "now", () => now);
  try {
    const closing = registeredAgentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    now = 30_000;
    const result = await closing;
    assert.equal(result.details.error.category, "agent_busy");
    assert.equal(result.details.error.operation, "close");
    assert.deepEqual(result.details.error.details, {
      workspaceId: WORKSPACE,
      parentSessionId: parent.piSessionId,
    });
    assert.match(result.details.error.nextAction, /retry/i);
    assert.equal(readAgentState(mailbox)?.piSessionId, parent.piSessionId);
  } finally {
    clock.mock.restore();
    releaseLock();
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("lead close maps assignment-lock contention to agent_busy", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "assignment-lock-close-parent",
      undefined,
      recoveryIdentity("assignment-lock-close-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: join(testTmpRoot, "assignment-lock-close-parent.jsonl"),
  };
  const mailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, parent);
  const pi = fakePi({ exec: cascadeExecutor([]).exec });
  registerExtension!(pi.pi as never);
  const release = claimProcessLock(assignmentLockPathForTest(mailbox), {
    name: "test assignment transition",
  });
  try {
    const result = await registeredAgentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "agent_busy", result.details.error.message);
    assert.match(result.details.error.message, /managed assignment/i);
    assert.match(result.details.error.nextAction, /retry/i);
    assert.ok(readAgentState(mailbox));
  } finally {
    release();
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("cascade close revalidates the parent generation under its assignment lock", async () => {
  setLeadEnvironment();
  const parent = managedState("close-generation-parent");
  const replacement = {
    ...managedState(parent.agentLabel, undefined, recoveryIdentity("close-generation-replacement")),
    runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    piSessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  const lifecycle = cascadeExecutor([parent]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  const parentStatePath = join(parentMailbox, "state.json");
  let parentStateReads = 0;

  try {
    support.agentStateReadHook = (path) => {
      if (path !== parentStatePath) return;
      parentStateReads++;
      // The snapshot has captured generation A; replace it after the close
      // action's targeted state read, before cascade planning begins.
      if (parentStateReads === 2) {
        support.agentStateReadHook = undefined;
        writeAgentState(parentMailbox, replacement);
      }
    };
    const closed = await registeredAgentTool(pi, "stop").execute(
      "close-generation-race",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );

    assert.equal(closed.details.error.category, "target_ambiguous");
    assert.match(closed.details.error.message, /changed before close/);
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.deepEqual(readAgentState(parentMailbox), replacement);
  } finally {
    support.agentStateReadHook = undefined;
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
  }
});

test("cascade close keeps the parent when descendant mailbox cleanup is unresolved", async () => {
  setLeadEnvironment();
  const parent = managedState("cleanup-cascade-parent", undefined, {
    ...defaultFixtureIdentity,
    paneId: "cleanup-cascade-parent-pane",
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: "/tmp/cleanup-cascade-parent.jsonl",
  });
  const child = {
    ...managedState("cleanup-cascade-child", undefined, {
      ...defaultFixtureIdentity,
      paneId: "cleanup-cascade-child-pane",
      piSessionId: "22222222-2222-4222-8222-222222222222",
      piSessionFile: "/tmp/cleanup-cascade-child.jsonl",
    }),
    ownerSessionId: parent.piSessionId,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeRequest(childMailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    kind: "task",
    text: "unrelated cleanup artifact",
    createdAt: Date.now(),
  });
  const lifecycle = cascadeExecutor([parent, child]);
  let childRemovedBeforeParentClose = false;
  const pi = fakePi({
    exec: (command, args) => {
      if (
        command === "herdr" &&
        args[0] === "pane" &&
        args[1] === "close" &&
        args[2] === parent.paneId
      ) {
        assert.equal(readAgentState(childMailbox), undefined);
        childRemovedBeforeParentClose = true;
      }
      return lifecycle.exec(command, args);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    support.failNextRequestRemoval = true;
    const first = await registeredAgentTool(pi, "stop").execute(
      "close-parent-with-child-cleanup-failure",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(first.details.ok, false);
    assert.equal(first.details.error.category, "internal_failure");
    assert.match(first.details.error.message, /Descendant mailbox cleanup is unresolved/);
    assert.match(first.details.error.cleanup.message, /injected request removal failure/);
    assert.equal(first.details.error.ids.label, child.agentLabel);
    assert.equal(
      pi.entries.filter((entry: any) => entry.customType === "pi_herdsman_cleanup_error").length,
      1,
    );
    assert.ok(readAgentState(childMailbox));
    assert.ok(readAgentState(parentMailbox));
    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel]);

    const retried = await registeredAgentTool(pi, "stop").execute(
      "retry-parent-close-after-child-cleanup",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(retried.details.ok, true, JSON.stringify(retried.details));
    assert.equal(readAgentState(childMailbox), undefined);
    assert.equal(readAgentState(parentMailbox), undefined);
    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel, parent.agentLabel]);
    assert.equal(childRemovedBeforeParentClose, true);
  } finally {
    support.failNextRequestRemoval = false;
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("owner-stopped startup consumer does not accept-write after gated callback resumes past mailbox reuse", async (t) => {
  setLeadEnvironment();
  const label = "gated-consumer-agent";
  const entered = testGate();
  const release = testGate();
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  t.after(async () => {
    release.resolve();
  });
  startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const generation = startup.generation();
  assert.ok(generation);
  const launched = readAgentState(startup.mailbox);
  assert.ok(launched);
  const request = writeMetadataTask(startup.mailbox, "gated task");
  const responding = respondToPublished(
    { mailbox: startup.mailbox, request },
    generation,
    acceptPublicationTransition,
    {
      gate: (async () => {
        entered.resolve();
        await release.promise;
      })(),
    },
  );
  await observeLifecycleStage("gated startup response", entered.promise);
  startup.retireGeneration();
  setLeadEnvironment();
  writeAgentState(startup.mailbox, launched);
  release.resolve();
  await assert.rejects(responding, /retired/);
  const state = readAgentState(startup.mailbox);
  assert.ok(state);
  assert.equal(state.activeRequestId, undefined);
  assert.equal(state.lastAck, undefined);
  assert.notEqual(request.requestId, state.activeRequestId);
});

test("retired delegated generation does not acknowledge after mailbox reuse before first poll", async (t) => {
  setLeadEnvironment();
  const parent = managedState("delegated-retire-parent");
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  const label = "delegated-retire-child";
  Object.assign(lifecycle.paneEnvironment, {
    PI_HERDSMAN_LABEL: label,
    PI_HERDSMAN_RUN_ID: parent.runId,
    PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
    PI_HERDSMAN_WORKSPACE_ID: WORKSPACE,
  });
  const started = lifecycle.exec("herdr", ["agent", "start", "--pane", "delegated-slot-1"]);
  assert.equal(JSON.parse(started.stdout).result.agent.pane_id, "delegated-slot-1");
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const launched = readAgentState(mailbox);
  assert.ok(launched);
  const generation = lifecycle.generationForLabel(label);
  assert.ok(generation);
  lifecycle.exec("herdr", ["pane", "close", "delegated-slot-1"]);
  assert.equal(generation.retired, true);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, launched);
  const reused = writeMetadataTask(mailbox, "reused task", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox, request: reused }, generation, acceptPublicationTransition),
    /retired/,
  );
  const state = readAgentState(mailbox);
  assert.ok(state);
  assert.equal(state.lastAck, undefined);
  assert.equal(state.activeRequestId, undefined);
});

test("driver does not ack a captured publication after generation replacement", async (t) => {
  setLeadEnvironment();
  const parent = managedState("delegated-reuse-parent");
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  const label = "delegated-reuse-child";
  Object.assign(lifecycle.paneEnvironment, {
    PI_HERDSMAN_LABEL: label,
    PI_HERDSMAN_RUN_ID: parent.runId,
    PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
    PI_HERDSMAN_WORKSPACE_ID: WORKSPACE,
  });
  lifecycle.exec("herdr", ["agent", "start", "--pane", "delegated-slot-1"]);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const launched = readAgentState(mailbox);
  assert.ok(launched);
  const generationA = lifecycle.generationForLabel(label);
  assert.ok(generationA);
  const requestA = writeMetadataTask(mailbox, "task A", randomUUID());
  const capture = publicationCapture({
    generationForMailbox: (mb) => lifecycle.generationForMailbox(mb),
  });
  const releaseLock = claimProcessLock(assignmentLockPathForTest(mailbox));
  t.after(() => releaseLock());
  const producerGate = testGate<void>();
  const driving = driveGenerationResponses(async () => {
    capture.hook(mailbox, requestA);
    await producerGate.promise;
    return "done";
  }, capture);
  await new Promise<void>((resolve) => setImmediate(resolve));
  lifecycle.exec("herdr", ["pane", "close", "delegated-slot-1"]);
  assert.equal(generationA.retired, true);
  lifecycle.exec("herdr", ["agent", "start", "--pane", "delegated-slot-1"]);
  writeAgentState(mailbox, launched);
  lifecycle.live.set(label, launched);
  const generationB = lifecycle.generationForLabel(label);
  assert.ok(generationB);
  assert.notEqual(generationB, generationA);
  generationB.state = { ...launched };
  producerGate.resolve();
  releaseLock();
  await assert.rejects(driving, /retired/);
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
  removeRequest(mailbox, requestA.requestId);
  const fresh = writeMetadataTask(mailbox, "task B", randomUUID());
  await driveGenerationResponses(async () => {
    capture.hook(mailbox, fresh);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return "done";
  }, capture);
  assert.equal(readAgentState(mailbox)?.lastAck?.requestId, fresh.requestId);
});

test("response rejects a request or state with an incompatible build", async (_t) => {
  setLeadEnvironment();
  const label = "build-check-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  const task = writeMetadataTask(mailbox, "build task", randomUUID());
  const foreignBuild = { ...task, build: OTHER_HERDSMAN_BUILD };
  writeRequest(mailbox, foreignBuild);
  await assert.rejects(
    respondToPublished({ mailbox, request: foreignBuild }, generation, acceptPublicationTransition),
    /build/i,
  );
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
  removeRequest(mailbox, task.requestId);
  writeAgentState(mailbox, { ...stateA, build: OTHER_HERDSMAN_BUILD });
  const task2 = writeMetadataTask(mailbox, "build task 2", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox, request: task2 }, generation, acceptPublicationTransition),
    /build/i,
  );
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
});

test("delegated generation ignores a foreign replacement on the reused mailbox", async (t) => {
  setLeadEnvironment();
  const parent = managedState("delegated-foreign-parent");
  const lifecycle = delegatedLifecycleExecutor(t, parent);
  const label = "delegated-foreign-child";
  Object.assign(lifecycle.paneEnvironment, {
    PI_HERDSMAN_LABEL: label,
    PI_HERDSMAN_RUN_ID: parent.runId,
    PI_HERDSMAN_OWNER_SESSION_ID: parent.ownerSessionId,
    PI_HERDSMAN_WORKSPACE_ID: WORKSPACE,
  });
  const started = lifecycle.exec("herdr", ["agent", "start", "--pane", "delegated-slot-1"]);
  assert.equal(JSON.parse(started.stdout).result.agent.pane_id, "delegated-slot-1");
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const generation = lifecycle.generationForLabel(label);
  assert.ok(generation);
  const foreign = { ...managedState(label), runId: randomUUID(), paneId: "delegated-slot-2" };
  writeAgentState(mailbox, foreign);
  const task = writeMetadataTask(mailbox, "foreign task", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox, request: task }, generation, acceptPublicationTransition),
    /identity changed/,
  );
  const state = readAgentState(mailbox);
  assert.ok(state);
  assert.equal(state.runId, foreign.runId);
  assert.equal(state.lastAck, undefined);
  assert.equal(state.activeRequestId, undefined);
});

test("startup pane close retires its generation and restart recovers from a failed response", async (t) => {
  setLeadEnvironment();
  const label = "startup-close-agent";
  const accepting = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    closePaneOnClose: true,
  });
  accepting.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const acceptGen = accepting.generation();
  assert.ok(acceptGen);
  const closeTask = writeMetadataTask(accepting.mailbox, "close before response", randomUUID());
  accepting.exec("herdr", ["pane", "close", "startup-pane"]);
  assert.equal(acceptGen.retired, true);
  await assert.rejects(
    respondToPublished(
      { mailbox: accepting.mailbox, request: closeTask },
      acceptGen,
      acceptPublicationTransition,
    ),
    /retired/,
  );
  assert.equal(readAgentState(accepting.mailbox)?.lastAck, undefined);
  const failing = startupExecutor(t, "startup-boom-agent", () => DEFAULT_PI_SESSION_ID, {
    closePaneOnClose: true,
  });
  failing.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const failGen = failing.generation();
  assert.ok(failGen);
  const doomed = writeMetadataTask(failing.mailbox, "doomed task", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox: failing.mailbox, request: doomed }, failGen, () => {
      throw new Error("startup callback boom");
    }),
    /startup callback boom/,
  );
  assert.equal(readAgentState(failing.mailbox)?.lastAck, undefined);
  removeRequest(failing.mailbox, doomed.requestId);
  failing.exec("herdr", ["pane", "close", "startup-pane"]);
  failing.exec("herdr", ["tab", "create"]);
  failing.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const retryGen = failing.generation();
  assert.ok(retryGen);
  assert.notEqual(retryGen, failGen);
  const retryTask = writeMetadataTask(failing.mailbox, "retry task", randomUUID());
  await respondToPublished(
    { mailbox: failing.mailbox, request: retryTask },
    retryGen,
    acceptPublicationTransition,
  );
  assert.equal(readAgentState(failing.mailbox)?.lastAck?.requestId, retryTask.requestId);
});

test("inventory controller executor starts no responders; explicit response acks only its target", async (_t) => {
  setLeadEnvironment();
  const parent = managedState("inventory-parent");
  const child = managedState("inventory-child", undefined, recoveryIdentity("inventory-child"));
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  agentControllerExecutor(parent, [child]);
  const passiveTask = writeMetadataTask(childMailbox, "inventory child task", randomUUID());
  const parentTask = writeMetadataTask(parentMailbox, "inventory parent task", randomUUID());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(childMailbox)?.lastAck, undefined);
  assert.equal(readAgentState(parentMailbox)?.lastAck, undefined);
  removeRequest(childMailbox, passiveTask.requestId);
  const childGen = createMailboxGeneration(child);
  const childTask = writeMetadataTask(childMailbox, "explicit child task", randomUUID());
  await respondToPublished(
    { mailbox: childMailbox, request: childTask },
    childGen,
    acceptPublicationTransition,
  );
  assert.equal(readAgentState(childMailbox)?.lastAck?.requestId, childTask.requestId);
  assert.equal(readAgentState(parentMailbox)?.lastAck, undefined);
  assert.equal(readAgentState(parentMailbox)?.activeRequestId, undefined);
  void parentTask;
});

test("startup receiver rejects foreign replacements before its first tick", async (t) => {
  setLeadEnvironment();
  for (const variant of ["run", "pane", "owner"] as const) {
    const label = `startup-foreign-${variant}-agent`;
    const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
    startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
    const generation = startup.generation();
    assert.ok(generation, variant);
    const launched = readAgentState(startup.mailbox);
    assert.ok(launched, variant);
    const foreign = {
      ...launched,
      ...(variant === "run" ? { runId: randomUUID() } : {}),
      ...(variant === "pane" ? { paneId: "foreign-pane" } : {}),
      ...(variant === "owner" ? { ownerSessionId: randomUUID() } : {}),
    };
    writeAgentState(startup.mailbox, foreign);
    const task = writeMetadataTask(startup.mailbox, "foreign task", randomUUID());
    await assert.rejects(
      respondToPublished(
        { mailbox: startup.mailbox, request: task },
        generation,
        acceptPublicationTransition,
      ),
      /identity changed/,
      variant,
    );
    assert.equal(readAgentState(startup.mailbox)?.lastAck, undefined, variant);
  }
});

test("marker writer responder ignores foreign and already-acknowledged requests", async (_t) => {
  setLeadEnvironment();
  const label = "marker-writer-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  let calls = 0;
  const writeAck = (state: ManagedAgentState, request: RequestRecord) => {
    calls++;
    writeAgentState(mailbox, {
      ...state,
      lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
    });
  };
  const foreign = { ...stateA, runId: randomUUID() };
  writeAgentState(mailbox, foreign);
  const foreignTask = writeMetadataTask(mailbox, "foreign task", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox, request: foreignTask }, generation, writeAck),
    /identity changed/,
  );
  assert.equal(calls, 0);
  removeRequest(mailbox, foreignTask.requestId);
  writeAgentState(mailbox, stateA);
  const acked = writeMetadataTask(mailbox, "already acked", randomUUID());
  writeAgentState(mailbox, {
    ...stateA,
    lastAck: { requestId: acked.requestId, accepted: true, acknowledgedAt: Date.now() },
  });
  await assert.rejects(
    respondToPublished({ mailbox, request: acked }, generation, writeAck),
    /no longer pending/,
  );
  assert.equal(calls, 0);
  removeRequest(mailbox, acked.requestId);
  writeAgentState(mailbox, stateA);
  const fresh = writeMetadataTask(mailbox, "fresh task", randomUUID());
  await respondToPublished({ mailbox, request: fresh }, generation, writeAck);
  assert.equal(calls, 1);
  assert.equal(readAgentState(mailbox)?.lastAck?.requestId, fresh.requestId);
});

test("marker writer ignores requests whose identity differs from bound state", async (_t) => {
  setLeadEnvironment();
  const label = "marker-writer-foreign-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  let calls = 0;
  const writeAck = (state: ManagedAgentState, request: RequestRecord) => {
    calls++;
    writeAgentState(mailbox, {
      ...state,
      lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
    });
  };
  const variants = [
    ["runId", randomUUID()],
    ["paneId", "foreign-pane"],
    ["ownerSessionId", randomUUID()],
    ["workspaceId", "foreign-workspace"],
    ["agentLabel", "foreign-label"],
  ] as const;
  for (const [field, value] of variants) {
    const task = writeMetadataTask(mailbox, "foreign request", randomUUID());
    writeRequest(mailbox, { ...task, [field]: value });
    await assert.rejects(
      respondToPublished({ mailbox, request: task }, generation, writeAck),
      /did not match|identity changed|differs/,
      field,
    );
    assert.equal(calls, 0, field);
    removeRequest(mailbox, task.requestId);
  }
  const fresh = writeMetadataTask(mailbox, "fresh task", randomUUID());
  await respondToPublished({ mailbox, request: fresh }, generation, writeAck);
  assert.equal(calls, 1);
  assert.equal(readAgentState(mailbox)?.lastAck?.requestId, fresh.requestId);
});

test("direct-seeded generation rejects a foreign replacement on the same mailbox", async (_t) => {
  setLeadEnvironment();
  const label = "startup-seeded-foreign-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const seeded = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, seeded);
  const generation = createMailboxGeneration(seeded);
  writeAgentState(mailbox, { ...seeded, runId: randomUUID() });
  const task = writeMetadataTask(mailbox, "foreign task", randomUUID());
  await assert.rejects(
    respondToPublished({ mailbox, request: task }, generation, acceptPublicationTransition),
    /identity changed/,
  );
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
});

test("ignored response failure produces no unhandled rejection and retains its failure", async (t) => {
  setLeadEnvironment();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });
  const label = "startup-unhandled-agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const generation = startup.generation();
  assert.ok(generation);
  const task = writeMetadataTask(startup.mailbox, "doomed task", randomUUID());
  const responding = respondToPublished(
    { mailbox: startup.mailbox, request: task },
    generation,
    () => {
      throw new Error("startup callback boom");
    },
  );
  responding.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  await assert.rejects(responding, /startup callback boom/);
});

test("startup stays passive across launch until an explicit response", async (t) => {
  setLeadEnvironment();
  const label = "startup-optout-agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
  const launched = readAgentState(startup.mailbox);
  assert.ok(launched);
  const task = writeMetadataTask(startup.mailbox, "must stay pending", randomUUID());
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(startup.mailbox)?.lastAck, undefined);
  const generation = startup.generation();
  assert.ok(generation);
  await respondToPublished(
    { mailbox: startup.mailbox, request: task },
    generation,
    acceptPublicationTransition,
  );
  assert.equal(readAgentState(startup.mailbox)?.lastAck?.requestId, task.requestId);
});

test("staged acknowledgement aborted during lock wait writes nothing after release", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  await observeLifecycleStage("initial status request", fixture.initialStatusReached);
  await fixture.sessionStart;
  const starting = registeredAgentTool(fixture.pi, "delegate").execute(
    "id",
    { definition: "agent", task: "ack lock wait task" },
    fixture.signal,
    undefined,
    fixture.context,
  );
  fixture.trackOperation(starting);
  void starting.catch(() => {});
  await observeLifecycleStage("agent start", fixture.startReached);
  fixture.releaseInitialStatus();
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.releaseStart();
  await observeLifecycleStage("pre-submit validation", fixture.preSubmitValidationReached);
  fixture.releasePreSubmitValidation();
  await observeLifecycleStage("request handoff", fixture.requestReached);
  const releaseLock = claimProcessLock(assignmentLockPathForTest(fixture.mailbox));
  const acknowledging = fixture.releaseAcknowledgement();
  acknowledging.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.abortOperation();
  releaseLock();
  await acknowledging.catch(() => {});
  assert.equal(readAgentState(fixture.mailbox)?.lastAck, undefined);
  await fixture.shutdown();
  assert.equal(readAgentState(fixture.mailbox), undefined);
});

test("staged cleanup retains a pre-disposal tracked rejection alongside shutdown failure", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  fixture.pi.events.get("session_shutdown")!.push(async () => {
    throw new Error("async shutdown boom");
  });
  const operation = Promise.reject(new Error("operation boom"));
  fixture.trackOperation(operation);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const error = await fixture.shutdown().then(
    () => undefined,
    (caught) => caught,
  );
  assert.ok(error instanceof AggregateError, String(error));
  assert.deepEqual(error.errors.map((entry) => String((entry as Error).message)).sort(), [
    "async shutdown boom",
    "operation boom",
  ]);
  assert.equal(readAgentState(fixture.mailbox), undefined);
});

test("staged shutdown awaits async session shutdown handlers and preserves their failure", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  fixture.pi.events.get("session_shutdown")!.push(async () => {
    throw new Error("async shutdown boom");
  });
  await assert.rejects(fixture.shutdown(), /async shutdown boom/);
  assert.equal(readAgentState(fixture.mailbox), undefined);
});

test("drive responds once and fails on duplicate publications", async (_t) => {
  setLeadEnvironment();
  const label = "drive-duplicate-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  const capture = publicationCapture({ generationForMailbox: () => generation });
  let transitions = 0;
  await assert.rejects(
    driveGenerationResponses(
      async () => {
        const first = writeMetadataTask(mailbox, "first", randomUUID());
        capture.hook(mailbox, first);
        for (let attempt = 0; attempt < 200 && transitions === 0; attempt++)
          await new Promise<void>((resolve) => setImmediate(resolve));
        const second = writeMetadataTask(mailbox, "second", randomUUID());
        capture.hook(mailbox, second);
        return "done";
      },
      capture,
      (state, request) => {
        transitions++;
        acceptPublicationTransition(state, request);
      },
    ),
    /Unexpected publication/,
  );
  assert.equal(transitions, 1);
});

test("response lock wait is cancelled when the operation settles", async (t) => {
  setLeadEnvironment();
  const label = "lock-settle-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  const capture = publicationCapture({ generationForMailbox: () => generation });
  const releaseLock = claimProcessLock(assignmentLockPathForTest(mailbox));
  t.after(() => releaseLock());
  const task = writeMetadataTask(mailbox, "contended task", randomUUID());
  // The producer settles before any lock attempt: the response is
  // skipped entirely (no lock wait, no late write after release).
  const result = await driveGenerationResponses(
    async () => {
      capture.hook(mailbox, task);
      return "done";
    },
    capture,
    acceptPublicationTransition,
  );
  assert.equal(result, "done");
  releaseLock();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
});

test("response aborted during lock wait writes nothing and holds no claim", async (t) => {
  setLeadEnvironment();
  const label = "lock-abort-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  const releaseLock = claimProcessLock(assignmentLockPathForTest(mailbox));
  t.after(() => releaseLock());
  const task = writeMetadataTask(mailbox, "contended abort task", randomUUID());
  const controller = new AbortController();
  const responding = respondToPublished(
    { mailbox, request: task },
    generation,
    acceptPublicationTransition,
    { signal: controller.signal },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  releaseLock();
  await assert.rejects(responding, /Timed out|aborted|cancelled/i);
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
  const reclaim = claimProcessLock(assignmentLockPathForTest(mailbox));
  reclaim();
});

test("fresh-launch drive rejects a publication bound to a pre-existing generation", async (_t) => {
  setLeadEnvironment();
  const label = "fresh-launch-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const staleGeneration = createMailboxGeneration(stateA);
  const capture = publicationCapture({ generationForMailbox: () => staleGeneration });
  const task = writeMetadataTask(mailbox, "stale generation task", randomUUID());
  await assert.rejects(
    driveGenerationResponses(
      async (signal) => {
        capture.hook(mailbox, task);
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return "done";
      },
      capture,
      acceptPublicationTransition,
      { expect: { kind: "task", mailbox }, freshLaunch: true },
    ),
    /Unexpected publication/,
  );
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
});

test("unexpected publication wakes the drive owner without responding", async (_t) => {
  setLeadEnvironment();
  const label = "unexpected-wake-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const stateA = { ...managedState(label), paneId: "startup-pane" };
  writeAgentState(mailbox, stateA);
  const generation = createMailboxGeneration(stateA);
  const capture = publicationCapture({ generationForMailbox: () => generation });
  const wrong = writeMetadataTask(mailbox, "wrong kind task", randomUUID());
  let producerAborted = false;
  await assert.rejects(
    driveResponses(
      async (signal) => {
        capture.hook(mailbox, wrong);
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener(
              "abort",
              () => {
                producerAborted = true;
                resolve();
              },
              { once: true },
            );
        });
        return "done";
      },
      capture,
      async (cap, signal) => {
        await respondToPublished(cap, generation, acceptPublicationTransition, {
          signal,
          kind: "reply",
        });
      },
      { expect: { kind: "reply", generation, mailbox } },
    ),
    /Unexpected publication/,
  );
  assert.equal(producerAborted, true);
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
});

test("ignored staged acknowledgement failure surfaces at shutdown without unhandled rejection", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
  });
  const fixture = createStagedAssignmentFixture(t, "agent");
  await observeLifecycleStage("initial status request", fixture.initialStatusReached);
  await fixture.sessionStart;
  const starting = registeredAgentTool(fixture.pi, "delegate").execute(
    "id",
    { definition: "agent", label: "agent", task: "ignored ack task" },
    fixture.signal,
    undefined,
    fixture.context,
  );
  fixture.trackOperation(starting);
  void starting.catch(() => {});
  await observeLifecycleStage("agent start", fixture.startReached);
  fixture.releaseInitialStatus();
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.releaseStart();
  await observeLifecycleStage("pre-submit validation", fixture.preSubmitValidationReached);
  fixture.releasePreSubmitValidation();
  await observeLifecycleStage("request handoff", fixture.requestReached);
  fixture.startup.retireGeneration();
  void fixture.releaseAcknowledgement();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  await assert.rejects(fixture.shutdown(), /retired/);
  assert.equal(readAgentState(fixture.mailbox), undefined);
  await starting.catch(() => {});
});

test("staged fixture automatic teardown settles gated scenarios without manual shutdown", async (t) => {
  for (const stage of ["start", "handoff"] as const) {
    const label = `staged-auto-${stage}-agent`;
    let startingSettled: Promise<unknown> | undefined;
    await t.test(`interrupt at ${stage}`, async (st) => {
      const fixture = createStagedAssignmentFixture(st, label);
      await observeLifecycleStage("initial status request", fixture.initialStatusReached);
      await fixture.sessionStart;
      const starting = registeredAgentTool(fixture.pi, "delegate").execute(
        "id",
        { definition: "agent", label, task: "interrupted staged task" },
        fixture.signal,
        undefined,
        fixture.context,
      );
      fixture.trackOperation(starting);
      void starting.catch(() => {});
      startingSettled = starting;
      await observeLifecycleStage("agent start", fixture.startReached);
      if (stage === "handoff") {
        fixture.releaseInitialStatus();
        await new Promise<void>((resolve) => setImmediate(resolve));
        fixture.releaseStart();
        await observeLifecycleStage("pre-submit validation", fixture.preSubmitValidationReached);
        fixture.releasePreSubmitValidation();
        await observeLifecycleStage("request handoff", fixture.requestReached);
      }
      fixture.abortOperation();
    });
    await startingSettled?.catch(() => {});
    const mailbox = agentMailboxPath(WORKSPACE, label);
    assert.equal(readAgentState(mailbox), undefined, stage);
    writeAgentState(mailbox, managedState(label));
    const probe = writeMetadataTask(mailbox, "survivor probe", randomUUID());
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    assert.equal(readAgentState(mailbox)?.lastAck, undefined, stage);
    void probe;
  }
});

test("restarted startup generation needs an explicit response after automatic teardown", async (t) => {
  let restartedGeneration: MailboxGeneration | undefined;
  let restartedMailbox = "";
  await t.test("restart generations", async (st) => {
    setLeadEnvironment();
    const label = "startup-restart-agent";
    const startup = startupExecutor(st, label, () => DEFAULT_PI_SESSION_ID, {
      closePaneOnClose: true,
    });
    restartedMailbox = startup.mailbox;
    startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
    const firstGen = startup.generation();
    assert.ok(firstGen);
    const first = writeMetadataTask(startup.mailbox, "first task", randomUUID());
    await respondToPublished(
      { mailbox: startup.mailbox, request: first },
      firstGen,
      acceptPublicationTransition,
    );
    startup.exec("herdr", ["pane", "close", "startup-pane"]);
    assert.equal(firstGen.retired, true);
    startup.exec("herdr", ["tab", "create"]);
    startup.exec("herdr", ["agent", "start", "--pane", "startup-pane"]);
    restartedGeneration = startup.generation();
    assert.ok(restartedGeneration);
    assert.notEqual(restartedGeneration, firstGen);
    removeRequest(startup.mailbox, first.requestId);
    const second = writeMetadataTask(startup.mailbox, "second task", randomUUID());
    await respondToPublished(
      { mailbox: startup.mailbox, request: second },
      restartedGeneration,
      acceptPublicationTransition,
    );
    assert.equal(readAgentState(startup.mailbox)?.lastAck?.requestId, second.requestId);
  });
  assert.ok(restartedGeneration);
  const probe = writeMetadataTask(restartedMailbox, "survivor probe", randomUUID());
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.notEqual(readAgentState(restartedMailbox)?.lastAck?.requestId, probe.requestId);
});

test("staged fixture shutdown releases gates before draining gated work", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  await observeLifecycleStage("initial status request", fixture.initialStatusReached);
  await fixture.sessionStart;
  const starting = registeredAgentTool(fixture.pi, "delegate").execute(
    "id",
    { definition: "agent", task: "gate the handoff" },
    fixture.signal,
    undefined,
    fixture.context,
  );
  fixture.trackOperation(starting);
  void starting.catch(() => {});
  await observeLifecycleStage("agent start", fixture.startReached);
  fixture.releaseInitialStatus();
  await new Promise<void>((resolve) => setImmediate(resolve));
  fixture.releaseStart();
  await observeLifecycleStage("pre-submit validation", fixture.preSubmitValidationReached);
  fixture.releasePreSubmitValidation();
  await observeLifecycleStage("request handoff", fixture.requestReached);
  await fixture.shutdown();
  assert.equal(readAgentState(fixture.mailbox), undefined);
  await starting.catch(() => {});
});

test("staged fresh assignment bridges pending start through working", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  let starting: ReturnType<ReturnType<typeof registeredAgentTool>["execute"]> | undefined;
  const list = () =>
    registeredAgentTool(fixture.pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fixture.context,
    );
  try {
    await observeLifecycleStage("initial status request", fixture.initialStatusReached);
    await fixture.sessionStart;
    starting = registeredAgentTool(fixture.pi, "delegate").execute(
      "id",
      {
        definition: "agent",
        task: "bridge the staged lifecycle",
      },
      fixture.signal,
      undefined,
      fixture.context,
    );
    fixture.trackOperation(starting);
    void starting.catch(() => {});
    await observeLifecycleStage("agent start", fixture.startReached);
    fixture.releaseInitialStatus();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(readAgentState(fixture.mailbox), undefined);
    assert.equal(/agent/.test(fixture.widgetValue.render(160).join("\n")), true);

    fixture.releaseStart();
    await observeLifecycleStage("pre-submit validation", fixture.preSubmitValidationReached);
    const beforeAck = await list();
    assert.equal(fixture.requestObserved, false);
    assert.equal(beforeAck.details.agents[0].state, "settling");
    const renderedBeforeAck = fixture.widgetValue.render(160).join("\n");
    assert.match(renderedBeforeAck, /flexible.*◌ 1/);
    assert.doesNotMatch(renderedBeforeAck, /settling/);
    assert.match(renderedBeforeAck, /agent/);

    // The exact session is already visible, but the native lifecycle and
    // interactive readiness have not arrived and no controller runtime exists.
    const rendersBeforeRuntime = fixture.renderRequests;
    const unknownBeforeRuntime = fixture.unknownObservations;
    fixture.observe("unknown");
    const beforeRuntime = (await list()).details.agents[0];
    assert.equal(fixture.requestObserved, false);
    const durableBeforeRuntime = readAgentState(fixture.mailbox);
    assert.ok(durableBeforeRuntime);
    assert.equal(durableBeforeRuntime.activeRequestId, undefined);
    assert.equal(beforeRuntime.state, "unknown");
    assert.equal(beforeRuntime.recovery_only, undefined);
    await t.waitFor(
      () => {
        assert.ok(fixture.unknownObservations >= unknownBeforeRuntime + 2);
        assert.ok(fixture.renderRequests > rendersBeforeRuntime);
      },
      { timeout: 3_000 },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Capture before releasing the gate; assert after the assignment settles
    // so a rendering mismatch cannot interrupt the gated handoff.
    const [beforeRuntimeHeader, ...beforeRuntimeRows] = fixture.widgetValue.render(160);
    const assertUnknownHandoff = async (marker: RegExp) => {
      const observation = (await list()).details.agents[0];
      assert.equal(observation.state, "unknown");
      await t.waitFor(() => assert.match(fixture.widgetValue.render(160).join("\n"), marker), {
        timeout: 3_000,
      });
      return observation;
    };

    // Herdr already reports the exact session but has not reported interactive
    // readiness or a known lifecycle. Only the matching launch may bridge it.
    writeAgentState(fixture.mailbox, {
      ...durableBeforeRuntime,
      runId: randomUUID(),
    });
    assert.equal((await assertUnknownHandoff(/flexible.*\? 1/)).recovery_only, undefined);
    writeAgentState(fixture.mailbox, durableBeforeRuntime);
    fixture.observe("working");
    await assertUnknownHandoff(/flexible.*◌ 1/);

    fixture.observe("unknown", undefined, true);
    assert.equal((await assertUnknownHandoff(/flexible.*\? 1/)).recovery_only, undefined);
    fixture.observe("working");
    await assertUnknownHandoff(/flexible.*◌ 1/);

    fixture.observe("unknown", randomUUID());
    assert.equal((await assertUnknownHandoff(/flexible.*\? 1/)).recovery_only, true);
    fixture.observe();

    fixture.releasePreSubmitValidation();
    await observeLifecycleStage("request handoff", fixture.requestReached);
    fixture.releaseAcknowledgement();
    const result = await starting;
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    const requestId = result.details.request_id;
    assert.match(requestId, /^[0-9a-f-]{36}$/);
    assert.equal(requestId, fixture.requestId);
    assert.equal(requestId, fixture.acceptedRequestIdWritten);
    assert.equal(readAgentState(fixture.mailbox)?.lastAck?.requestId, requestId);
    assert.equal(readAgentState(fixture.mailbox)?.activeRequestId, undefined);

    const afterAck = await list();
    assert.equal(afterAck.details.agents[0].state, "settling");

    const renderedAfterAck = fixture.widgetValue.render(160).join("\n");
    assert.match(renderedAfterAck, /flexible.*◌ 1/);
    assert.doesNotMatch(renderedAfterAck, /settling/);

    fixture.observe("working");
    assert.equal((await assertUnknownHandoff(/flexible.*◌ 1/)).recovery_only, undefined);

    fixture.observe("working", randomUUID());
    assert.equal((await assertUnknownHandoff(/flexible.*\? 1/)).recovery_only, true);

    fixture.observe("idle");
    fixture.markWorking(requestId);
    await assertUnknownHandoff(/flexible.*◌ 1/);

    const otherRequest = randomUUID();
    fixture.observe("working");
    fixture.markWorking(otherRequest);
    const otherWorking = (await list()).details.agents[0];
    assert.equal(otherWorking.state, "working");
    assert.equal(otherWorking.active_request_id, otherRequest);
    await t.waitFor(() =>
      assert.match(fixture.widgetValue.render(160).join("\n"), /flexible.*● 1/),
    );

    fixture.observe("idle");
    await assertUnknownHandoff(/flexible.*\? 1/);

    fixture.markWorking(requestId);
    await assertUnknownHandoff(/flexible.*◌ 1/);

    fixture.observe();
    const working = await list();
    assert.equal(working.details.agents[0].state, "working");
    assert.equal(working.details.agents[0].active_request_id, requestId);
    assert.equal(working.details.agents[0].available_tools.includes("delegate_agent"), false);
    await t.waitFor(
      () => {
        const rendered = fixture.widgetValue.render(160).join("\n");
        assert.match(rendered, /flexible.*● 1/);
        assert.doesNotMatch(rendered, /starting/);
      },
      { timeout: 3_000 },
    );
    assert.equal(working.details.agents.length, 1);
    assert.ok(fixture.workingObservations > 0);

    assert.match(
      beforeRuntimeHeader,
      /flexible.*◌ 1/,
      [beforeRuntimeHeader, ...beforeRuntimeRows].join("\n"),
    );
    const beforeRuntimeRow = beforeRuntimeRows.find((row) => /agent/.test(row));
    assert.ok(beforeRuntimeRow);
    assert.doesNotMatch(beforeRuntimeRow, /unknown/);
  } finally {
    fixture.abortOperation();
    fixture.releaseInitialStatus();
    fixture.releaseStart();
    fixture.releasePreSubmitValidation();
    await Promise.allSettled([fixture.sessionStart, ...(starting ? [starting] : [])]);
    await fixture.shutdown();
  }
});

test("staged fresh assignment removes its pending start when stopped before working", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  t.after(async () => {
    await fixture.shutdown();
  });
  await fixture.sessionStart;
  fixture.releaseInitialStatus();
  fixture.releaseStart();
  fixture.releasePreSubmitValidation();
  fixture.releaseAcknowledgement();

  const delegatedPromise = registeredAgentTool(fixture.pi, "delegate").execute(
    "delegate",
    { definition: "agent", task: "stop before working" },
    fixture.signal,
    undefined,
    fixture.context,
  );
  fixture.trackOperation(delegatedPromise);
  const delegated = await delegatedPromise;
  assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
  assert.equal(readAgentState(fixture.mailbox)?.activeRequestId, undefined);
  const render = () => fixture.widgetValue.render(160).join("\n");
  await t.waitFor(() => assert.match(render(), /flexible.*◌ 1/));

  const stopped = await registeredAgentTool(fixture.pi, "stop").execute(
    "stop",
    { agent: "agent" },
    undefined,
    undefined,
    fixture.context,
  );
  assert.equal(stopped.details.ok, true, JSON.stringify(stopped.details));
  assert.equal(readAgentState(fixture.mailbox), undefined);
  await t.waitFor(() => {
    assert.doesNotMatch(render(), /◌ 1|└─/);
  });
});

test("fresh path sessions remain controllable after controller cache loss", async (t) => {
  setLeadEnvironment();
  const label = "agent";
  const sessionPath = join(testTmpRoot, "registered-agent.jsonl");
  realFs.rmSync(sessionPath, { force: true });
  realFs.writeFileSync(
    sessionPath,
    JSON.stringify({ type: "session", id: DEFAULT_PI_SESSION_ID }),
    "utf8",
  );
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
    sessionFile: sessionPath,
  });
  const pathSession = (result: { stdout: string; stderr: string; code: number }) => {
    const payload = JSON.parse(result.stdout);
    const agents = [payload.result?.agent, ...(payload.result?.agents ?? [])];
    for (const agent of agents)
      if (agent?.agent_session)
        agent.agent_session = {
          source: "herdr:pi",
          agent: "pi",
          kind: "path",
          value: sessionPath,
        };
    return { ...result, stdout: JSON.stringify(payload) };
  };
  const pi = fakePi({
    exec: async (command, args, options) => {
      const result = await startup.exec(command, args, options);
      return command === "herdr" && args[0] === "agent" ? pathSession(result) : result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = fakeContext();
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  try {
    const delegated: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task: "fresh path" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
    assert.equal(delegated.details.action, "delegate");
    assert.equal(
      pi.calls.some(
        (args) => args[0] === "agent" && args[1] === "start" && args.includes("--fork"),
      ),
      false,
    );
    assert.equal(readAgentState(startup.mailbox)?.lastAck?.accepted, true);
    assert.equal(readAgentState(startup.mailbox)?.agentDefinition, "agent");
    realFs.rmSync(sessionPath, { force: true });
    assert.equal(realFs.existsSync(sessionPath), false);

    support.sessionOpenError = new Error("child session is not materialized");
    for (const handler of pi.events.get("session_shutdown") ?? [])
      await handler(undefined, context);
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const recovered = readAgentState(startup.mailbox)!;
    assert.ok(recovered.activeRequestId);
    assert.ok(watchedMailboxDirectories.has(startup.mailbox));
    const listed = await pi.tools
      .find((tool) => tool.name === "list_agents")!
      .execute("list", {}, undefined, undefined, context);
    assert.equal(listed.details.agents[0]?.agent, label, JSON.stringify(listed.details));

    const inspected = await registeredAgentTool(pi, "inspect").execute(
      "inspect",
      { agent: label },
      undefined,
      undefined,
      context,
    );
    assert.equal(inspected.details.ok, true, JSON.stringify(inspected.details));

    const closed = await registeredAgentTool(pi, "stop").execute(
      "stop",
      { agent: label },
      undefined,
      undefined,
      context,
    );
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.equal(readAgentState(startup.mailbox), undefined);
    assert.equal(realFs.existsSync(startup.mailbox), false);
    assert.ok(pi.calls.some((args) => isPaneClose(args) && args[2] === "startup-pane"));
  } finally {
    support.sessionOpenError = undefined;
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(sessionPath, { force: true });
  }
});

for (const mismatch of [false, true]) {
  test(`staged fresh assignment ${mismatch ? "ignores mismatched" : "delivers exact"} completion during initial result check`, async (t) => {
    const fixture = createStagedAssignmentFixture(t, "agent", true, mismatch);
    try {
      await observeLifecycleStage("initial status request", fixture.initialStatusReached);
      await fixture.sessionStart;
      if (mismatch) fixture.releaseInitialStatus();
      fixture.releaseStart();
      fixture.releasePreSubmitValidation();
      fixture.releaseAcknowledgement();
      const resultPromise = registeredAgentTool(fixture.pi, "delegate").execute(
        "id",
        { definition: "agent", task: "complete before the working snapshot" },
        fixture.signal,
        undefined,
        fixture.context,
      );
      fixture.trackOperation(resultPromise);
      const result = await resultPromise;
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      assert.equal(result.details.request_id, fixture.acceptedRequestIdWritten);
      const delivered = () =>
        fixture.pi.sent
          .filter((message: any) => message.customType === "pi-herdsman-agent-result")
          .map((message: any) => message.details.requestId);
      const render = () => fixture.widgetValue.render(160).join("\n");
      if (mismatch) {
        await t.waitFor(() => assert.match(render(), /● 1/), { timeout: 5_000 });
        assert.equal(readAgentState(fixture.mailbox)?.activeRequestId, fixture.requestId);
        assert.deepEqual(delivered(), []);
      } else {
        fixture.markCompleted(fixture.requestId);
        fixture.releaseInitialStatus();
        await t.waitFor(() => assert.deepEqual(delivered(), [fixture.requestId]), {
          timeout: 5_000,
        });
        assert.equal(watchedMailboxDirectories.has(fixture.mailbox), false);
        assert.equal(fixture.workingObservations, 0);
        await t.waitFor(() => assert.doesNotMatch(render(), /starting/), { timeout: 5_000 });
      }
    } finally {
      fixture.releaseInitialStatus();
      fixture.releaseStart();
      fixture.releasePreSubmitValidation();
      await fixture.sessionStart.catch(() => {});
      await fixture.shutdown();
    }
  });
}

test("lead herd runs start once and stay open through intermediate settlement", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const label = "agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
  });
  const pi = fakePi({ exec: startup.exec });
  const context = fakeContext(pi.entries);
  let contextPercent: number | null = 61;
  context.getContextUsage = () => ({
    tokens: 2,
    contextWindow: 10,
    percent: contextPercent,
  });
  const metadataCalls = () =>
    pi.calls.filter((args) => args[0] === "pane" && args[1] === "report-metadata");
  const herdEntries = () =>
    pi.entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run") as any[];
  const emit = async (name: string) => {
    if (name === "agent_settled") {
      for (const handler of pi.events.get("turn_end") ?? [])
        await handler(
          {
            outcome: "completed",
            message: { role: "assistant", content: [] },
            messageEntryId: "test-response",
          },
          context,
        );
      for (const handler of pi.events.get("agent_before_settle") ?? [])
        await handler({ outcome: "completed" }, context);
    }
    for (const handler of pi.events.get(name) ?? [])
      await handler(name === "agent_settled" ? { aborted: false } : undefined, context);
  };
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    await pi.events.get("session_start")![0](undefined, context);
    await t.waitFor(() =>
      assert.ok(metadataCalls().some((args) => args.includes("pi_herdsman_context_percent=61"))),
    );
    await emit("turn_end");
    contextPercent = null;
    await emit("session_compact");
    await t.waitFor(() =>
      assert.ok(
        metadataCalls().some(
          (args) => args.includes("--clear-token") && args.includes("pi_herdsman_context_percent"),
        ),
      ),
    );
    await emit("agent_start");
    const first: any = await driveResponses(
      (signal) =>
        registeredAgentTool(pi, "delegate").execute(
          "first-delegate",
          { definition: "agent", label, task: "first task" },
          signal,
          undefined,
          context,
        ),
      capture,
      async (cap, signal) => {
        const generation = cap.generation;
        assert.ok(generation, "publication must bind its launch generation");
        await respondToPublished(cap, generation, acceptPublicationTransition, {
          signal,
          kind: "task",
        });
      },
      { expect: { kind: "task", mailbox: startup.mailbox } },
    );
    assert.equal(first.details.ok, true, JSON.stringify(first.details));
    const started = herdEntries().filter((entry) => entry.data?.phase === "started");
    assert.equal(started.length, 1);
    assert.equal(started[0].data.sessionId, LEAD_SESSION_ID);
    assert.equal(Number.isFinite(started[0].data.startedAt), true);
    await t.waitFor(() =>
      assert.ok(
        metadataCalls().some((args) =>
          args.includes(`pi_herdsman_herd_run_started_at=${started[0].data.startedAt}`),
        ),
      ),
    );

    await emit("agent_settled");
    assert.equal(herdEntries().filter((entry) => entry.data?.phase === "finished").length, 0);
    resetAgentMailbox(startup.mailbox);
    await emit("agent_start");
    const second: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "second-delegate",
          { definition: "agent", label, task: "second task" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(second.details.ok, true, JSON.stringify(second.details));
    assert.equal(herdEntries().filter((entry) => entry.data?.phase === "started").length, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }

  const invalidPi = fakePi();
  registerExtension!(invalidPi.pi as never);
  for (const invalidLabel of ["Ainvalid", "invalid.label", "a" + "b".repeat(32)]) {
    const result = await registeredAgentTool(invalidPi, "delegate").execute(
      "id",
      {
        definition: "agent",
        label: invalidLabel,
        task: "reject invalid label",
      },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.ok(
      invalidPi.calls.every(
        (args) => (args[0] === "status" && args[1] === "--json") || isApiSnapshot(args),
      ),
      `invalid label made unexpected calls: ${JSON.stringify(invalidPi.calls)}`,
    );
  }
});

test("restored herd run keeps its start and closes after settlement", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const socket = join(tmpdir(), `restored-handoff-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `restored-${randomUUID()}`;
  writeProjectAssignment(runtime, {
    version: 2,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
  });
  const startedAt = 1_700_000_000_000;
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt,
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        timestamp: startedAt + 1,
        content: [{ type: "text", text: "UNVERIFIED_RESTORED_SUMMARY" }],
      },
    },
  ];
  const label = "agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
  });
  const exec = async (command: string, args: string[]) => {
    if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            source: {
              repo_key: "repo-key",
              repo_name: "project",
              source_workspace_id: WORKSPACE,
            },
            worktrees: [assignedWorktree(branch)],
          },
        }),
        stderr: "",
        code: 0,
      };
    return startup.exec(command, args);
  };
  const pi = fakePi({ entries, exec });
  const context = fakeContext(entries);
  context.cwd = tmpdir();
  const herdEntries = () =>
    entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run") as any[];
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "finished"),
      false,
    );
    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "report_pending"),
      false,
    );
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 0);
    assert.equal(
      listProjectAssignments(runtime, "repo-key").some(
        (assignment) => assignment.id === LEAD_SESSION_ID,
      ),
      true,
      "restored handoff must not resolve the project assignment",
    );
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    const second: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "second-run",
          { definition: "agent", label, task: "second run" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(second.details.ok, true, JSON.stringify(second.details));
    assert.equal(herdEntries().filter((entry) => entry.data?.phase === "started").length, 2);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    rmSync(projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"), {
      recursive: true,
      force: true,
    });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("registered managed Lead fails closed if its worktree scope disappears", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const socket = join(tmpdir(), `managed-scope-loss-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `managed-${randomUUID()}`;
  writeProjectAssignment(runtime, {
    version: 2,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
  });
  const startedAt = Date.now();
  const runReportId = randomUUID();
  const reportId = runReportId;
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-session-kind",
      data: {
        version: 1,
        sessionId: LEAD_SESSION_ID,
        kind: "managed",
        repoKey: "repo-key",
        branch,
      },
    },
  ];
  let scopeUnavailable = false;
  const scopePlans: {
    gate?: Promise<void>;
    started?: () => void;
    unavailable?: boolean;
  }[] = [];
  const startup = startupExecutor(t, "agent", () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
  });
  const pi = fakePi({
    entries,
    allTools: [{ name: "read_evidence" }, { name: "message_manager" }],
    exec: async (command, args) => {
      if (command === "herdr" && isApiSnapshot(args) && !readAgentState(startup.mailbox))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { snapshot: { agents: [], panes: [], workspaces: [] } },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list") {
        const plan = scopePlans.shift();
        plan?.started?.();
        if (plan?.gate) await plan.gate;
        return (plan?.unavailable ?? scopeUnavailable)
          ? {
              stdout: JSON.stringify({
                id: AGENT_ID,
                error: {
                  code: "not_git_worktree",
                  message: "Workspace is not a Git worktree",
                },
              }),
              stderr: "",
              code: 1,
            }
          : {
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: {
                  source: {
                    repo_key: "repo-key",
                    repo_name: "project",
                    source_workspace_id: WORKSPACE,
                  },
                  worktrees: [
                    {
                      path: tmpdir(),
                      branch,
                      is_linked_worktree: true,
                      open_workspace_id: WORKSPACE,
                    },
                  ],
                },
              }),
              stderr: "",
              code: 0,
            };
      }
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(entries);
  context.cwd = tmpdir();
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.hasUI = true;
  context.isIdle = () => false;
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  t.after(async () => {
    for (const handler of pi.events.get("session_shutdown") ?? [])
      await handler(undefined, context);
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    delete process.env.HERDR_SOCKET_PATH;
  });
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
  const assignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch },
    timestamp: Date.now(),
    content: "Project assignment for branch\nImplement the assigned project",
  };
  (context.sessionManager.getBranch as () => any[])().push({
    type: "custom_message",
    customType: assignmentMessage.customType,
    message: assignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: assignmentMessage }, context);
  await assertManagedLeadRole(pi, context);
  for (const handler of pi.events.get("before_agent_start") ?? [])
    await handler({ systemPromptOptions: { sections: {}, contextFiles: [] } }, context);
  assert.ok(pi.tools.some((tool) => tool.name === "read_evidence"));
  assert.ok(pi.pi.getActiveTools().includes("read_evidence"));
  assert.ok(pi.pi.getActiveTools().includes("message_manager"));

  entries.push(
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId: runReportId,
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "report_pending",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId,
        runReportId,
        message: "Existing assigned handoff",
        target: "project",
      },
    },
  );
  scopePlans.push({});
  await pi.events.get("session_start")![0](undefined, context);
  scopeUnavailable = true;
  for (const handler of pi.events.get("agent_settled") ?? [])
    await handler({ aborted: false }, context);
  assert.equal(
    entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-project_message" &&
        entry.data?.text === "Existing assigned handoff",
    ),
    false,
    "unknown settlement does not publish an unverified handoff",
  );
  assert.equal(
    entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "finished" &&
        entry.data?.startedAt === startedAt,
    ),
    false,
    "a managed Lead must not finish when assignment scope cannot be verified",
  );
  assert.ok(
    entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_pending" &&
        entry.data?.reportId === runReportId,
    ),
    "the pending handoff remains durable",
  );
  scopeUnavailable = false;

  // Emergency stop refreshes managed scope before asking for confirmation.
  context.ui.confirm = async () => false;
  const refreshManagedScope = () => pi.commandOptions.get("herdsman-stop")!.handler("", context);

  scopePlans.push({});
  await refreshManagedScope();

  let releaseRefresh!: () => void;
  let refreshStarted!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const refreshStartedPromise = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  scopePlans.push({ gate: refreshGate, started: refreshStarted });
  const refreshing = refreshManagedScope();
  await refreshStartedPromise;
  assert.ok(pi.pi.getActiveTools().includes("read_evidence"), "reader before refresh");
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "pending-verification",
          {
            definition: "agent",
            label: "agent",
            task: "verify delegation during pending scope check",
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    releaseRefresh();
    await refreshing;
  } finally {
    releaseRefresh();
    await Promise.allSettled([refreshing]);
  }
  assert.ok(
    pi.pi.getActiveTools().includes("read_evidence"),
    "successful exact scope verification restores Managed Lead tools",
  );
  assert.ok(
    pi.pi.getActiveTools().includes("message_manager"),
    "successful exact scope verification restores supervisor tools",
  );

  scopeUnavailable = true;
  scopePlans.push({ unavailable: true });
  await refreshManagedScope();
  assert.ok(
    !pi.pi.getActiveTools().includes("read_evidence"),
    "completed unavailable verification revokes Lead tools before overlapping checks",
  );
  scopeUnavailable = false;

  let releaseOlder!: () => void;
  let olderStarted!: () => void;
  const olderGate = new Promise<void>((resolve) => (releaseOlder = resolve));
  const olderStartedPromise = new Promise<void>((resolve) => (olderStarted = resolve));
  scopePlans.push({ gate: olderGate, started: olderStarted });
  let olderStatus: Promise<void> | undefined;
  let newerStatus: Promise<void> | undefined;
  try {
    olderStatus = refreshManagedScope();
    await olderStartedPromise;
    scopePlans.push({ unavailable: true });
    newerStatus = refreshManagedScope();
    await newerStatus;
    assert.ok(!pi.pi.getActiveTools().includes("read_evidence"));
    releaseOlder();
    await olderStatus;
    assert.ok(
      !pi.pi.getActiveTools().includes("read_evidence"),
      "older successful verification cannot restore tools after a newer unavailable result",
    );
  } finally {
    releaseOlder();
    await Promise.allSettled(
      [olderStatus, newerStatus].filter((status): status is Promise<void> => status !== undefined),
    );
  }

  let releaseSessionChange!: () => void;
  let sessionCheckStarted!: () => void;
  const sessionChangeGate = new Promise<void>((resolve) => (releaseSessionChange = resolve));
  const sessionCheckStartedPromise = new Promise<void>(
    (resolve) => (sessionCheckStarted = resolve),
  );
  scopePlans.push({});
  await pi.events.get("session_start")![0](undefined, context);
  assert.ok(pi.pi.getActiveTools().includes("read_evidence"));
  scopePlans.push({ gate: sessionChangeGate, started: sessionCheckStarted });
  const originalSessionId = context.sessionManager.getSessionId;
  let sessionStatus: Promise<void> | undefined;
  try {
    sessionStatus = refreshManagedScope();
    await sessionCheckStartedPromise;
    context.sessionManager.getSessionId = () => "different-session";
    releaseSessionChange();
    await sessionStatus;
    assert.ok(
      pi.pi.getActiveTools().includes("read_evidence"),
      "session change leaves the previously active Lead tools unchanged",
    );
  } finally {
    releaseSessionChange();
    context.sessionManager.getSessionId = originalSessionId;
    if (sessionStatus) await Promise.allSettled([sessionStatus]);
  }

  scopeUnavailable = true;
  scopePlans.push({ unavailable: true });
  await pi.events.get("session_start")![0](undefined, context);
  assert.ok(
    !pi.pi.getActiveTools().includes("read_evidence"),
    "unavailable verification revokes Lead tools",
  );
  const denied: any = await driveResponses(
    () =>
      registeredAgentTool(pi, "delegate").execute(
        "unavailable-scope-delegate",
        {
          definition: "agent",
          label: "unavailable-scope",
          task: "must fail closed",
        },
        undefined,
        undefined,
        context,
      ),
    capture,
    async (cap) => {
      const generation = startup.generation();
      assert.ok(generation);
      await respondToPublished(cap, generation, acceptPublicationTransition);
    },
  );
  assert.notEqual(denied.details.ok, true, "unverifiable scope must deny fresh work");
  assert.ok(
    entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_pending" &&
        entry.data?.reportId === reportId,
    ),
    "the pending handoff remains durable",
  );
  scopeUnavailable = false;
});

test("unassigned Lead does not activate read_evidence", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const socket = join(tmpdir(), `unassigned-scope-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  supervisionRuntime(socket);
  const startedAt = Date.now();
  const runReportId = randomUUID();
  const reportId = randomUUID();
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId: runReportId,
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "report_pending",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId,
        runReportId,
        message: "Existing assigned handoff",
        target: "project",
      },
    },
  ];
  let scopeUnavailable = false;
  const startup = startupExecutor(t, "agent", () => DEFAULT_PI_SESSION_ID, {});
  const pi = fakePi({
    entries,
    allTools: [{ name: "read_evidence" }],
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return scopeUnavailable
          ? {
              stdout: JSON.stringify({
                id: AGENT_ID,
                error: {
                  code: "not_git_worktree",
                  message: "Workspace is not a Git worktree",
                },
              }),
              stderr: "",
              code: 1,
            }
          : {
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: {
                  source: {
                    repo_key: "repo-key",
                    repo_name: "project",
                    source_workspace_id: WORKSPACE,
                  },
                  worktrees: [],
                },
              }),
              stderr: "",
              code: 0,
            };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(entries);
  context.isIdle = () => false;
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  t.after(async () => {
    for (const handler of pi.events.get("session_shutdown") ?? [])
      await handler(undefined, context);
  });
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
  assert.ok(pi.tools.some((tool) => tool.name === "read_evidence"));
  assert.ok(!pi.pi.getActiveTools().includes("read_evidence"));
});

test("aborted Lead settlement waits for active child work before finishing the herd", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let childActive = true;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => !childActive,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => projectMessageResult(),
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  const finished = () =>
    pi.entries.filter(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
    ).length;

  herd.agentStarted();
  herd.begin(context);
  await herd.agentSettled(context, true);
  assert.equal(finished(), 0, "aborted Lead settlement must not finish while child work is active");

  childActive = false;
  await herd.maybeFinish(context);
  assert.equal(finished(), 1, "settling child work should allow the herd to finish");
});

test("aborted completed settlement is reported as cancellation, not herd success", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const publishedKinds: (string | undefined)[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async (
      _ctx,
      _assignment,
      _message,
      _files,
      _operation,
      _reportId,
      kind,
    ) => {
      publishedKinds.push(kind);
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "completed output" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, true);
  await herd.maybeFinish(context);

  assert.ok(publishedKinds.length > 0);
  assert.ok(publishedKinds.every((kind) => kind === "execution_cancelled"));
  assert.ok(
    !pi.entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_sent" &&
        entry.data?.kind === "herd_settlement",
    ),
  );
});

test("restored successful herd handoff retries after Manager availability returns", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let available = false;
  const published: string[] = [];
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => (available ? ({} as any) : undefined),
      publishProjectMessage: async (_ctx, _assignment, message) => {
        published.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const first = createRuntime();
  first.agentStarted();
  first.begin(context);
  first.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "settled response" },
    messageEntryId: "settled-response",
  });
  pi.entries.push({
    type: "message",
    id: "settled-response",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "settled response" }],
    },
  } as any);
  first.beforeSettle({ outcome: "completed" });
  await first.agentSettled(context, false);
  const intent = pi.entries.find((entry: any) => entry.data?.kind === "herd_settlement") as any;
  assert.ok(intent, "the successful handoff remains durably pending");
  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  available = true;
  await restored.maybeFinish(context);
  assert.deepEqual(published, ["Herd run settled.\n\nsettled response"]);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === intent.data.reportId,
    ).length,
    1,
  );
});

test("legacy synthetic failure cannot shadow a reported cancellation", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const herdId = randomUUID();
  const cancelId = randomUUID();
  const syntheticId = randomUUID();
  const startedAt = Date.now();
  pi.entries.push(
    ...([
      { phase: "started", reportId: herdId },
      {
        phase: "report_pending",
        reportId: syntheticId,
        runReportId: herdId,
        kind: "execution_failure",
        message:
          "Lead execution outcome was not preserved across restoration; work remains unresolved.",
        target: "project",
      },
      {
        phase: "report_pending",
        reportId: cancelId,
        runReportId: herdId,
        kind: "execution_cancelled",
        message: "Lead execution was cancelled before a completed response.",
        target: "project",
      },
      { phase: "report_sent", reportId: cancelId, runReportId: herdId },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { ...data, sessionId: LEAD_SESSION_ID, startedAt },
    })) as any[]),
  );
  const publications: string[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async (_ctx, _assignment, message) => {
      publications.push(message);
      return projectMessageResult(message);
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    publications.includes(
      "Lead execution outcome was not preserved across restoration; work remains unresolved.",
    ),
    false,
  );
  assert.equal(
    pi.entries.some(
      (entry: any) => entry.data?.phase === "finished" && entry.data?.reportId === herdId,
    ),
    true,
    "the receipted cancellation permits finalization after child cleanup",
  );
});

test("non-aborted Lead settlement without a verified response is reported", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const publications: string[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async (_ctx, _assignment, message) => {
      publications.push(message);
      return projectMessageResult(message);
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  await herd.agentSettled(context, false);
  const report = pi.entries.find((entry: any) => entry.data?.phase === "report_pending") as any;
  assert.equal(report.data.kind, "execution_failure");
  assert.match(report.data.message, /settled without verified completion/);
  assert.deepEqual(publications, [report.data.message]);
});

test("failed active Lead reports before child completion and does not hand off success", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let childActive = true;
  const reports: string[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => !childActive,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async (_ctx, _assignment, message) => {
      reports.push(message);
      return undefined;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "error",
    message: { role: "assistant", content: "partial output".repeat(500) },
    messageEntryId: "failed-response",
  });
  herd.beforeSettle({ outcome: "error" });
  await herd.agentSettled(context, false);
  assert.ok(
    pi.entries.some((entry: any) => entry.data?.phase === "report_pending"),
    "the failure report is durably pending for delivery",
  );
  assert.equal(reports.length, 1);
  assert.match(reports[0], /failed before completion/);
  assert.match(reports[0], /partial output/);
  assert.ok(reports[0].length < 1200, "partial failure detail stays bounded");
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
    ),
    false,
    "child ownership keeps the herd active",
  );
  childActive = false;
  await herd.maybeFinish(context);
  assert.equal(
    reports.length,
    2,
    "a false publication return is recorded as returned and remains retryable",
  );
});

test("unassigned Lead and Manager failure reports replay the exact Chief payload", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const roles: string[] = [];
  for (const role of ["lead", "manager"] as const) {
    const pi = fakePi();
    const context = fakeContext(pi.entries);
    context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
    context.isIdle = () => true;
    const published = new Map<string, { message: string; createdAt: number }>();
    let writes = 0;
    const herd = createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => role,
      isVerifiedActiveLead: () => true,
      isManagedLead: () => role === "manager",
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => undefined,
      publishProjectMessage: async () => {
        throw new Error("unassigned work must not use project handoff");
      },
      publishChiefFailure: async (_ctx, message, reportId, targetRole, createdAt) => {
        writes++;
        assert.match(message, /failed before completion/);
        assert.ok(message.length < 1200, "Chief failure detail stays bounded");
        assert.ok(reportId);
        assert.ok(Number.isFinite(createdAt));
        assert.equal(
          pi.entries.find(
            (entry): entry is HerdRunTestEntry =>
              isHerdRunEntry(entry) &&
              entry.data?.phase === "report_pending" &&
              entry.data?.reportId === reportId,
          )?.data?.createdAt,
          createdAt,
          "publication timestamp must be persisted before the Chief write",
        );
        const prior = published.get(reportId);
        if (prior) assert.deepEqual(prior, { message, createdAt });
        else published.set(reportId, { message, createdAt });
        roles.push(targetRole);
        return true;
      },
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
    herd.agentStarted();
    herd.turnEnd({
      outcome: "error",
      message: {
        role: "assistant",
        content: role === "lead" ? "partial".repeat(500) : "partial",
      },
      messageEntryId: "failed-response",
    });
    herd.beforeSettle({ outcome: "error" });
    await herd.agentSettled(context, false);
    const reportId = pi.entries.find(
      (entry): entry is HerdRunTestEntry =>
        isHerdRunEntry(entry) && entry.data.phase === "report_pending",
    )?.data?.reportId;
    for (let i = pi.entries.length - 1; i >= 0; i--) {
      if ((pi.entries[i] as any).data?.phase === "report_sent") pi.entries.splice(i, 1);
    }
    herd.restoreSession(pi.entries, LEAD_SESSION_ID);
    herd.finishIfIdle(context);
    await t.waitFor(() => assert.equal(writes, 2));
    assert.equal(published.size, 1);
    assert.ok(reportId);
  }
  assert.deepEqual(roles, ["lead", "lead", "manager", "manager"]);
});

test("Lead failure report keeps its assigned-project destination across retirement", async (_t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  pi.entries.push({
    type: "custom",
    customType: "pi-herdsman-session-kind",
    data: {
      version: 1,
      sessionId: LEAD_SESSION_ID,
      kind: "managed",
      repoKey: "repo-key",
      branch: "assigned-branch",
    },
  });
  let role: "lead" | "manager" = "lead";
  let assignment: ProjectAssignment | undefined = {
    version: 2,
    id: "assigned",
    repoKey: "repo-key",
    branch: "assigned-branch",
    text: "assigned",
  };
  let chiefFailures = 0;
  let projectPublications = 0;
  const isManagedLead = () =>
    readSessionKind(pi.entries, context.sessionManager.getSessionId())?.kind === "managed";
  assert.equal(isManagedLead(), true);
  context.sessionManager.getSessionId = () => "different-session";
  assert.equal(isManagedLead(), false, "identity is bound to the exact session");
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => role,
      isVerifiedActiveLead: () => true,
      isManagedLead,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => assignment,
      publishProjectMessage: async () => {
        projectPublications++;
        return undefined;
      },
      publishChiefFailure: async () => {
        chiefFailures++;
        return true;
      },
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });

  const first = createRuntime();
  first.agentStarted();
  first.turnEnd({
    outcome: "error",
    message: { role: "assistant", content: "failed" },
    messageEntryId: "failed-response",
  });
  first.beforeSettle({ outcome: "error" });
  await first.agentSettled(context, false);
  const pending = pi.entries.find((entry: any) => entry.data?.phase === "report_pending") as any;
  assert.equal(pending.data.target, "project");
  assert.equal(chiefFailures, 0);

  // Simulate retirement: remove the live assignment.
  assignment = undefined;
  role = "manager";
  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chiefFailures, 0);
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === pending.data.reportId,
    ),
    false,
    "a removed project assignment must not reroute an old report to Chief",
  );

  role = "manager";
  const legacyReportId = randomUUID();
  pi.entries.push({
    type: "custom",
    customType: "pi-herdsman-herd-run",
    data: {
      phase: "report_pending",
      sessionId: LEAD_SESSION_ID,
      startedAt: Date.now(),
      reportId: legacyReportId,
      message: "Legacy report without a proven destination",
      kind: "execution_failure",
      createdAt: Date.now(),
    },
  } as any);
  const legacyRestore = createRuntime();
  const projectPublicationsBeforeLegacyRestore = projectPublications;
  legacyRestore.restoreSession(pi.entries, LEAD_SESSION_ID);
  legacyRestore.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(chiefFailures, 0);
  assert.equal(
    projectPublications,
    projectPublicationsBeforeLegacyRestore,
    "legacy Manager report must not be published to a project",
  );
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === legacyReportId,
    ),
    false,
    "legacy report without a persisted destination fails closed",
  );

  role = "lead";
  restored.agentStarted();
  restored.turnEnd({
    outcome: "error",
    message: { role: "assistant", content: "new failure" },
    messageEntryId: "new-failed-response",
  });
  restored.beforeSettle({ outcome: "error" });
  await restored.agentSettled(context, false);
  assert.equal(chiefFailures, 0, "Managed identity never falls back to Chief");
  const newPending = pi.entries.find(
    (entry: any) =>
      entry.data?.phase === "report_pending" &&
      entry.data?.reportId !== pending.data.reportId &&
      entry.data?.target === "project",
  ) as any;
  assert.equal(newPending.data.target, "project");
});

test("idle restored herd without execution evidence does not create a failure report", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const startedAt = 1_700_000_000_000;
  const reportId = randomUUID();
  pi.entries.push({
    type: "custom",
    customType: "pi-herdsman-herd-run",
    data: { phase: "started", sessionId: LEAD_SESSION_ID, startedAt, reportId },
  } as any);
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => false,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => undefined,
    publishProjectMessage: async () => undefined,
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
  );
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "report_pending"),
    false,
  );
});

test("restored sent Lead failure report retains its herd-run linkage", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let publications = 0;
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => false,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => undefined,
      publishProjectMessage: async () => undefined,
      publishChiefFailure: async () => {
        publications++;
        return true;
      },
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });

  const herd = createRuntime();
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "error",
    message: { role: "assistant", content: "partial" },
    messageEntryId: "failed-response",
  });
  herd.beforeSettle({ outcome: "error" });
  await herd.agentSettled(context, false);
  const started = pi.entries.find((entry: any) => entry.data?.phase === "started") as any;
  const sent = pi.entries.find((entry: any) => entry.data?.phase === "report_sent") as any;
  assert.equal(sent.data.runReportId, started.data.reportId);

  for (let i = pi.entries.length - 1; i >= 0; i--) {
    if ((pi.entries[i] as any).data?.phase === "finished") pi.entries.splice(i, 1);
  }

  const recovered = createRuntime();
  recovered.restoreSession(pi.entries, LEAD_SESSION_ID);
  recovered.finishIfIdle(context);
  await t.waitFor(() =>
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
      ),
    ),
  );
  assert.equal(
    publications,
    1,
    "the linked failure report is not duplicated as an unresolved-herd report",
  );
});

test("concurrent herd finalization publishes and finishes only once", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      await blocked;
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "completed" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  const settling = herd.agentSettled(context, false);
  await Promise.resolve();
  const second = herd.maybeFinish(context);
  release();
  await Promise.all([settling, second]);

  assert.equal(publications, 1);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
    ).length,
    1,
  );
});

test("concurrent idle recovery publishes and finishes only once", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const reportId = randomUUID();
  const pendingReportId = randomUUID();
  const startedAt = Date.now();
  pi.entries.push(
    ...([
      { phase: "started", sessionId: LEAD_SESSION_ID, startedAt, reportId },
      {
        phase: "report_pending",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId: pendingReportId,
        runReportId: reportId,
        message: "Recover this report",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "project",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data,
    })) as any[]),
  );
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const publicationEntered = new Promise<void>((resolve) => (entered = resolve));
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      entered();
      await blocked;
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.restoreSession(pi.entries, LEAD_SESSION_ID);

  herd.finishIfIdle(context);
  herd.finishIfIdle(context);
  await publicationEntered;
  assert.equal(publications, 1);
  release();
  await t.waitFor(() => {
    assert.equal(
      pi.entries.filter(
        (entry: any) =>
          entry.data?.phase === "report_sent" &&
          entry.data?.reportId === pendingReportId &&
          entry.data?.runReportId === reportId,
      ).length,
      1,
    );
    assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1);
  });
  assert.equal(publications, 1, "concurrent recovery publishes the failure report only once");
});

test("Chief-directed failure stays pending across a new Manager assignment", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const reportId = randomUUID();
  const startedAt = Date.now();
  let projectPublications = 0;
  let assignment: object | undefined;
  pi.entries.push(
    ...([
      {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId,
      },
      {
        phase: "report_pending",
        sessionId: LEAD_SESSION_ID,
        startedAt,
        reportId: randomUUID(),
        runReportId: reportId,
        message: "Recover this report",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "chief",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data,
    })) as any[]),
  );
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => assignment as any,
    publishProjectMessage: async () => {
      projectPublications++;
      return {} as any;
    },
    publishChiefFailure: async () => {
      publications++;
      return true;
    },
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  const pending = pi.entries.find((entry: any) => entry.data?.phase === "report_pending") as any;
  assignment = { project: "new exact Manager assignment" };
  herd.finishIfIdle(context);
  herd.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(publications, 0);
  assert.equal(projectPublications, 0);
  assert.equal(
    pi.entries.filter((entry: any) => entry.data?.phase === "finished").length,
    0,
    "the failed report remains recoverable rather than finalizing the run",
  );
  assert.equal(
    pi.entries.filter((entry: any) => entry.data?.phase === "report_sent").length,
    0,
    "authority change leaves the saved Chief report pending",
  );
  assignment = undefined;
  const recovered = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => assignment as any,
    publishProjectMessage: async () => {
      projectPublications++;
      return {} as any;
    },
    publishChiefFailure: async (_ctx, message, id) => {
      publications++;
      assert.equal(id, pending.data.reportId);
      assert.equal(message, pending.data.message);
      return true;
    },
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  recovered.restoreSession(pi.entries, LEAD_SESSION_ID);
  recovered.finishIfIdle(context);
  await t.waitFor(() => assert.equal(publications, 1));
  assert.equal(projectPublications, 0);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === pending.data.reportId,
    ).length,
    1,
    "the original report is acknowledged once after Chief authority is restored",
  );
});

test("failed successful-handoff publication keeps herd finalization retryable", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let published = false;
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      return published ? projectMessageResult() : undefined;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "completed summary" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  const report = pi.entries.find(
    (entry: any) =>
      entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "report_pending",
  ) as any;
  assert.ok(report, "failed publication leaves the report intent durable");
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
    "failed required publication must not finish the herd",
  );
  assert.ok(herd.startedAt(), "failed publication keeps the herd active");

  published = true;
  await herd.maybeFinish(context);
  assert.equal(publications, 2, "a later finalization retries publication");
  assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1);
  assert.equal(report.data.message, "Herd run settled.\n\ncompleted summary");
});

test("managed success waits for its exact assignment after persisting the report", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const assignment = {
    version: 2 as const,
    id: "original-assignment",
    repoKey: "repo-key",
    branch: "assigned-branch",
    text: "original assignment",
  };
  let authorityAvailable = false;
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => {
      assert.ok(
        pi.entries.some((entry: any) => entry.data?.phase === "report_pending"),
        "authority is checked only after the report intent is durable",
      );
      return authorityAvailable ? assignment : undefined;
    },
    publishProjectMessage: async (_ctx, currentAssignment, message, _files, _kind, reportId) => {
      publications++;
      assert.equal(currentAssignment, assignment);
      assert.equal(reportId, report.data.reportId);
      assert.equal(message, report.data.message);
      return projectMessageResult(message);
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "completed summary" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  const report = pi.entries.find(
    (entry: any) =>
      entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "report_pending",
  ) as any;
  assert.ok(report, "the project report intent is retained");
  assert.equal(publications, 0);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "report_sent"),
    false,
  );
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
  );

  authorityAvailable = true;
  await herd.maybeFinish(context);
  assert.equal(publications, 1);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === report.data.reportId,
    ).length,
    1,
  );
  assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1);
});

test("successful unassigned Lead herd finishes without a project handoff", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const chiefFailures: string[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => false,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => undefined,
    publishProjectMessage: async () => {
      throw new Error("unassigned success has no project recipient");
    },
    publishChiefFailure: async (_ctx, message) => {
      chiefFailures.push(message);
      return true;
    },
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Integrated work" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "report_pending"),
    false,
  );
  assert.deepEqual(chiefFailures, []);
});

test("managed Lead herd fails closed when its worktree scope is unavailable", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let durableErrors = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => {
      throw new Error("Cannot verify the current project assignment");
    },
    publishProjectMessage: async () => undefined,
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: (_pi, _ctx, category) => {
      assert.equal(category, "pi_herdsman_state_error");
      durableErrors++;
    },
  });
  herd.agentStarted();
  herd.begin(context);
  const started = pi.entries.find((entry: any) => entry.data?.phase === "started") as any;
  pi.entries.push({
    type: "custom",
    customType: "pi-herdsman-herd-run",
    data: {
      phase: "report_pending",
      sessionId: LEAD_SESSION_ID,
      startedAt: started.data.startedAt,
      reportId: randomUUID(),
      runReportId: started.data.reportId,
      message: "Existing handoff",
      target: "project",
    },
  } as any);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Completed" },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  assert.ok(durableErrors > 0);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
  );
  assert.ok(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" && entry.data?.message === "Existing handoff",
    ),
  );
});

test("direct assigned Lead success records and replays a failed handoff", async () => {
  const { createLeadAgentEventRuntime, createLeadHerdRunRuntime } =
    await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let publicationAttempts = 0;
  let durableErrors = 0;
  let settledResults = 0;
  const assignment = { project: "assigned" } as any;
  const herdRun = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => assignment,
    publishProjectMessage: async () => {
      publicationAttempts++;
      if (publicationAttempts === 1) throw new Error("publication failed");
      return {} as any;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: (_pi, _ctx, category) => {
      assert.equal(category, "pi_herdsman_state_error");
      durableErrors++;
    },
  });
  const events = createLeadAgentEventRuntime({
    drainRetirementNotices: async () => 0,
    isCurrentChief: () => false,
    setActiveTools: () => {},
    chiefTools: [],
    leadInboxRuntime: { holdStartPreflight: () => 0, agentSettled: () => {} },
    prepareSupervisionMessage: async () => undefined,
    sendMessage: () => {},
    chiefSystemPrompt: (_options, body) => body,
    isActiveManager: () => false,
    roleCharter: () => "",
    currentChiefAllowedTools: () => undefined,
    supervisoryProfileBody: () => "",
    isActiveLead: () => true,
    executionPrompt: () => undefined,
    prepareLeadSupervisorStateMessage: async () => undefined,
    definitionRoster: () => undefined,
    isRoleSuspended: () => false,
    consumeChiefStartPreflight: () => {},
    herdRun,
    controller: {
      settleAsks: () => {},
      sessionSignal: () => new AbortController().signal,
      settleResults: async () => {
        settledResults++;
      },
    },
  });
  events.agentStart(context);
  herdRun.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Direct completed summary" },
    messageEntryId: "direct-completed-response",
  });
  herdRun.beforeSettle({ outcome: "completed" });
  await events.agentSettled(context, false);

  const pending = pi.entries.find((entry: any) => entry.data?.phase === "report_pending") as any;
  assert.ok(pending);
  assert.equal(pending.data.message, "Direct completed summary");
  assert.equal(pending.data.kind, "direct_response");
  assert.equal(durableErrors, 1);
  assert.equal(settledResults, 1);
  assert.equal(publicationAttempts, 1);

  herdRun.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(publicationAttempts, 2);
  assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "report_sent").length, 1);
});

test("direct managed Lead preserves success before authority verification and replays after restart", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let authorityLookups = 0;
  let publications = 0;
  const createRuntime = (restored: boolean) =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => {
        authorityLookups++;
        if (!restored) throw new Error("assignment temporarily unavailable");
        return {
          version: 2,
          id: "assigned",
          repoKey: "repo-key",
          branch: "assigned-branch",
          text: "assigned",
        };
      },
      publishProjectMessage: async (_ctx, _assignment, message) => {
        publications++;
        assert.equal(message, "Original direct summary");
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const first = createRuntime(false);
  first.agentStarted();
  first.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Original direct summary" },
    messageEntryId: "direct-original-summary",
  });
  first.beforeSettle({ outcome: "completed" });
  await first.agentSettled(context, false);

  const intent = pi.entries.find((entry: any) => entry.data?.phase === "report_pending") as any;
  assert.equal(intent?.data?.message, "Original direct summary");
  assert.equal(publications, 0, "failed authority verification must not publish");

  const restored = createRuntime(true);
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(authorityLookups, 2);
  assert.equal(publications, 1);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === intent.data.reportId,
    ).length,
    1,
  );
});

test("only active Lead assignments begin Lead herd-run tracking and an existing run settles after a role switch", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let role: "lead" | "manager" = "manager";
  let verifiedActiveLead = false;
  const herdRun = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => role,
    isVerifiedActiveLead: () => verifiedActiveLead,
    isManagedLead: () => false,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => undefined,
    publishProjectMessage: async () => undefined,
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herdRun.begin(context);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "started"),
    false,
    "supervisor-owned work must not start Lead tracking",
  );

  role = "lead";
  herdRun.begin(context);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "started"),
    false,
    "a suspended or unverified Lead must not start tracking",
  );

  verifiedActiveLead = true;
  herdRun.agentStarted();
  herdRun.begin(context);
  assert.equal(
    pi.entries.filter((entry: any) => entry.data?.phase === "started").length,
    1,
    "active Lead work still starts tracking",
  );
  herdRun.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Lead run completed" },
    messageEntryId: "role-switch-completed-response",
  });
  herdRun.beforeSettle({ outcome: "completed" });

  role = "manager";
  assert.equal(
    pi.entries.filter((entry: any) => entry.data?.phase === "started").length,
    1,
    "a later role switch does not discard the already-started Lead run",
  );
  await herdRun.agentSettled(context, false);

  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" && entry.data?.kind === "execution_failure",
    ),
    false,
    "the completed response is preserved as a successful Lead outcome",
  );
  assert.equal(
    pi.entries.filter((entry: any) => entry.data?.phase === "finished").length,
    1,
    "the original Lead run still settles after switching to Manager",
  );
});

test("managed Lead herd preserves success before authority verification and replays after restart", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let authorityLookups = 0;
  let publications = 0;
  const publishedKinds: unknown[] = [];
  const kindlessProjectMessages = new Set<string>();
  const createRuntime = (restored: boolean) =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => {
        authorityLookups++;
        if (!restored) throw new Error("assignment temporarily unavailable");
        return { project: "assigned" } as any;
      },
      publishProjectMessage: async (
        _ctx,
        _assignment,
        message,
        _attachments,
        _source,
        reportId,
        kind,
      ) => {
        publications++;
        publishedKinds.push(kind);
        if (reportId && kindlessProjectMessages.has(reportId))
          assert.equal(kind, undefined, "legacy message identity stays kindless");
        assert.equal(message, "Herd run settled.\n\nOriginal herd summary");
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const first = createRuntime(false);
  first.agentStarted();
  first.begin(context);
  first.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Original herd summary" },
    messageEntryId: "herd-original-summary",
  });
  pi.entries.push({
    type: "message",
    id: "herd-original-summary",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Original herd summary" }],
    },
  });
  first.beforeSettle({ outcome: "completed" });
  await first.agentSettled(context, false);

  const intent = pi.entries.find(
    (entry: any) =>
      entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "report_pending",
  ) as any;
  assert.equal(intent?.data?.message, "Herd run settled.\n\nOriginal herd summary");
  assert.equal(intent?.data?.kind, "herd_settlement");
  assert.equal(publications, 0, "failed authority verification must not publish");

  // Reproduce a pre-semantics pending intent whose ProjectMessage was already
  // written without a kind, but whose report_sent marker was not persisted.
  intent.data.kind = "successful_handoff";
  kindlessProjectMessages.add(intent.data.reportId);

  const restored = createRuntime(true);
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(authorityLookups, 2);
  assert.equal(publications, 1);
  assert.deepEqual(publishedKinds, [undefined]);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === intent.data.reportId,
    ).length,
    1,
  );
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" &&
        /outcome was not preserved/.test(entry.data.message),
    ),
    false,
  );
});

test("maybeFinish replays historical successful handoff with kindless ProjectMessage identity", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let herdId: string;
  const existingProjectMessages = new Map<string, { text: string; kind: string | undefined }>();
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({ project: "assigned" }) as any,
    publishProjectMessage: async (
      _ctx,
      _assignment,
      message,
      _attachments,
      _source,
      reportId,
      kind,
    ) => {
      assert.equal(reportId, herdId);
      const existing = existingProjectMessages.get(reportId);
      assert.ok(existing, "legacy ProjectMessage exists before retry");
      assert.equal(existing.text, message);
      assert.equal(existing.kind, kind, "do not change persisted message identity");
      return projectMessageResult(message);
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herd.agentStarted();
  herd.begin(context);
  const started = pi.entries.find((entry: any) => entry.data?.phase === "started") as any;
  herdId = started.data.reportId;
  const reportMessage = "Herd run settled.\n\nVerified summary";
  existingProjectMessages.set(herdId, { text: reportMessage, kind: undefined });
  pi.entries.push({
    type: "custom",
    customType: "pi-herdsman-herd-run",
    data: {
      phase: "report_pending",
      sessionId: LEAD_SESSION_ID,
      startedAt: started.data.startedAt,
      reportId: herdId,
      message: reportMessage,
      target: "project",
      kind: "successful_handoff",
    },
  } as any);
  // The matching ProjectMessage was already written before process exit.
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Verified summary" },
    messageEntryId: "legacy-maybe-finish-summary",
  });
  pi.entries.push({
    type: "message",
    id: "legacy-maybe-finish-summary",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Verified summary" }],
    },
  } as any);
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  assert.equal(
    pi.entries.filter(
      (entry: any) => entry.data?.phase === "report_sent" && entry.data?.reportId === herdId,
    ).length,
    1,
  );
});

test("restored report with an unsupported kind remains pending and is diagnosed", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const pending = {
    type: "custom",
    customType: "pi-herdsman-herd-run",
    data: {
      phase: "report_pending",
      sessionId: LEAD_SESSION_ID,
      startedAt: Date.now(),
      reportId: randomUUID(),
      message: "Persisted report must not be discarded",
      target: "project",
      kind: "invalid_report_kind",
    },
  } as any;
  pi.entries.push(pending);
  const originalPendingEntry = structuredClone(pending);
  const stateErrors: Error[] = [];
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({ project: "assigned" }) as any,
    publishProjectMessage: async () => {
      publications++;
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: (_pi, _ctx, category, error) => {
      assert.equal(category, "pi_herdsman_state_error");
      stateErrors.push(error as Error);
    },
  });

  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(stateErrors.length, 1);
  assert.match(
    stateErrors[0].message,
    /Unsupported persisted Lead report kind: invalid_report_kind/,
  );
  assert.equal(publications, 0);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "report_sent"),
    false,
  );
  assert.deepEqual(pending, originalPendingEntry);
});

test("restored verified Lead settlement waits for children and hands off once", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.isIdle = () => true;
  let childActive = true;
  const messages: string[] = [];
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => !childActive,
      currentProjectAssignment: async () => ({ project: "assigned" }) as any,
      publishProjectMessage: async (_ctx, _assignment, message) => {
        messages.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const first = createRuntime();
  first.agentStarted();
  first.begin(context);
  const reportId = (pi.entries.find((entry: any) => entry.data?.phase === "started") as any).data
    .reportId;
  first.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Verified original summary" },
    messageEntryId: "verified-response",
  });
  pi.entries.push({
    type: "message",
    id: "verified-response",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Verified original summary" }],
    },
  });
  first.beforeSettle({ outcome: "completed" });
  await first.agentSettled(context, false);
  assert.ok(pi.entries.some((entry: any) => entry.data?.phase === "lead_settled"));

  for (let reload = 0; reload < 2; reload++) {
    const restored = createRuntime();
    restored.restoreSession(pi.entries, LEAD_SESSION_ID);
    restored.finishIfIdle(context);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(messages.length, 0);
    assert.equal(
      pi.entries.some((entry: any) => entry.data?.phase === "finished"),
      false,
    );
    assert.equal(
      pi.entries.some((entry: any) => entry.data?.kind === "execution_failure"),
      false,
    );
  }

  childActive = false;
  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(messages, ["Herd run settled.\n\nVerified original summary"]);
  assert.equal(
    pi.entries.filter(
      (entry: any) => entry.data?.phase === "finished" && entry.data?.reportId === reportId,
    ).length,
    1,
  );
});

test("legacy herd-ID recovery failure receipt does not suppress later successful handoff", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.isIdle = () => true;
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const herdId = randomUUID();
  const startedAt = 1_700_000_000_000;
  pi.entries.push(
    ...([
      { phase: "started", reportId: herdId },
      {
        phase: "report_pending",
        reportId: herdId,
        message: "Earlier recovery failure",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "project",
      },
      { phase: "report_sent", reportId: herdId },
      {
        phase: "lead_settled",
        reportId: herdId,
        responseEntryId: "new-response",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { ...data, sessionId: LEAD_SESSION_ID, startedAt },
    })) as any),
    {
      type: "message",
      id: "new-response",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "New verified summary" }],
      },
    } as any,
  );
  let childActive = true;
  const messages: string[] = [];
  const projectMessages = new Map<string, { text: string; kind: string | undefined }>([
    [herdId, { text: "Earlier recovery failure", kind: "execution_failure" }],
  ]);
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => !childActive,
      currentProjectAssignment: async () => ({ project: "assigned" }) as any,
      publishProjectMessage: async (
        _ctx,
        _assignment,
        message,
        _attachments,
        _channel,
        reportId,
        kind,
      ) => {
        const payload = {
          text: message,
          kind: kind ?? "herd_run",
        };
        if (reportId) {
          const existing = projectMessages.get(reportId);
          if (existing && (existing.text !== payload.text || existing.kind !== payload.kind))
            throw new Error("Project message identity conflicts with durable payload");
          if (!existing) projectMessages.set(reportId, payload);
        }
        messages.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });

  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(messages, [], "the untyped receipt represents the earlier failure");
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
  );

  childActive = false;
  const finalRestore = createRuntime();
  finalRestore.restoreSession(pi.entries, LEAD_SESSION_ID);
  finalRestore.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(messages, ["Herd run settled.\n\nNew verified summary"]);
  const successIntent = pi.entries.find(
    (entry): entry is HerdRunTestEntryWithReportId =>
      isHerdRunEntry(entry) &&
      entry.data?.phase === "report_pending" &&
      (entry.data?.kind === "herd_settlement" ||
        entry.data?.kind === "successful_handoff" ||
        entry.data?.kind === undefined) &&
      entry.data?.runReportId === herdId &&
      typeof entry.data.reportId === "string",
  );
  assert.ok(successIntent);
  assert.notEqual(successIntent.data.reportId, herdId);
  assert.equal(
    projectMessages.get(successIntent.data.reportId)?.text,
    "Herd run settled.\n\nNew verified summary",
  );
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_pending" &&
        entry.data?.reportId === successIntent.data.reportId &&
        entry.data?.kind !== "execution_failure",
    ).length,
    1,
  );
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === successIntent.data.reportId,
    ).length,
    1,
  );
  assert.ok(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" &&
        entry.data?.reportId === herdId &&
        entry.data?.kind === "execution_failure",
    ),
  );
});

test("cancelled Lead report stays separate from later successful herd handoff", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let childActive = true;
  const messages: string[] = [];
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => !childActive,
      currentProjectAssignment: async () => ({ project: "assigned" }) as any,
      publishProjectMessage: async (_ctx, _assignment, message) => {
        messages.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });

  const first = createRuntime();
  first.agentStarted();
  first.begin(context);
  await first.agentSettled(context, true);
  const cancellation = pi.entries.find(
    (entry: any) =>
      entry.data?.phase === "report_pending" &&
      entry.data?.message === "Lead execution was cancelled before a completed response.",
  ) as any;
  assert.ok(cancellation);
  assert.ok(cancellation.data.runReportId);
  assert.deepEqual(messages, [cancellation.data.message]);

  // Keep the open herd across turns: the cancellation and success must share
  // the same run linkage for the regression to exercise the collision.
  const resumed = first;
  resumed.agentStarted(context);
  resumed.begin(context);
  resumed.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Verified later summary" },
    messageEntryId: "cancel-then-success-response",
  });
  pi.entries.push({
    type: "message",
    id: "cancel-then-success-response",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Verified later summary" }],
    },
  } as any);
  resumed.beforeSettle({ outcome: "completed" });
  await resumed.agentSettled(context, false);

  childActive = false;
  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(messages, [
    cancellation.data.message,
    "Herd run settled.\n\nVerified later summary",
  ]);
  assert.ok(pi.entries.includes(cancellation), "cancellation remains durable");
  const successful = pi.entries.find(
    (entry: any) =>
      entry.data?.phase === "report_pending" && entry.data?.kind === "herd_settlement",
  ) as any;
  assert.ok(successful, "success intent has an explicit durable discriminator");
  const herdReportId = cancellation.data.runReportId;
  assert.equal(successful.data.runReportId ?? successful.data.reportId, herdReportId);
  assert.equal(
    herdReportId,
    pi.entries.find(
      (entry): entry is HerdRunTestEntry => isHerdRunEntry(entry) && entry.data.phase === "started",
    )?.data.reportId,
  );
  assert.notEqual(successful.data.reportId, cancellation.data.reportId);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === successful.data.reportId,
    ).length,
    1,
  );
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === cancellation.data.reportId,
    ).length,
    1,
  );
});

test("failed Lead-start marker does not restore an older settlement", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.isIdle = () => true;
  const messages: string[] = [];
  let childActive = true;
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => !childActive,
      currentProjectAssignment: async () => ({ project: "assigned" }) as any,
      publishProjectMessage: async (_ctx, _assignment, message) => {
        messages.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const runtime = createRuntime();
  runtime.agentStarted();
  runtime.begin(context);
  runtime.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Old successful summary" },
    messageEntryId: "old-response",
  });
  pi.entries.push({
    type: "message",
    id: "old-response",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Old successful summary" }],
    },
  });
  runtime.beforeSettle({ outcome: "completed" });
  await runtime.agentSettled(context, false);

  const appendEntry = pi.pi.appendEntry.bind(pi.pi);
  let fail = true;
  (pi.pi as any).appendEntry = (type: string, data: any) => {
    if (fail && data?.phase === "lead_started") {
      fail = false;
      throw new Error("simulated lead_started append failure");
    }
    appendEntry(type, data);
  };
  runtime.agentStarted(context as any);
  assert.ok(pi.entries.some((entry: any) => entry.data?.phase === "lead_start_unpersisted"));

  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(messages.includes("Herd run settled.\n\nOld successful summary"), false);
  childActive = false;
  const finalRestore = createRuntime();
  finalRestore.restoreSession(pi.entries, LEAD_SESSION_ID);
  finalRestore.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(messages.includes("Herd run settled.\n\nOld successful summary"), false);
});

test("malformed assistant content cannot restore a verified Lead settlement", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.isIdle = () => true;
  const messages: string[] = [];
  let childActive = true;
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => !childActive,
      currentProjectAssignment: async () => ({ project: "assigned" }) as any,
      publishProjectMessage: async (_ctx, _assignment, message) => {
        messages.push(message);
        return projectMessageResult(message);
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const runtime = createRuntime();
  runtime.agentStarted();
  runtime.begin(context);
  runtime.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Valid at settlement" },
    messageEntryId: "malformed-response",
  });
  pi.entries.push({
    type: "message",
    id: "malformed-response",
    message: { role: "assistant", content: [{ type: "unknown" }] },
  });
  runtime.beforeSettle({ outcome: "completed" });
  await runtime.agentSettled(context, false);

  const restored = createRuntime();
  restored.restoreSession(pi.entries, LEAD_SESSION_ID);
  restored.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    messages.some((message) => message.startsWith("Herd run settled.")),
    false,
  );
  childActive = false;
  const finalRestore = createRuntime();
  finalRestore.restoreSession(pi.entries, LEAD_SESSION_ID);
  finalRestore.finishIfIdle(context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(
    messages.some((message) => message.startsWith("Herd run settled.")),
    false,
  );
});

test("direct unassigned Lead success creates no report intent", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let projectWrites = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => false,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => undefined,
    publishProjectMessage: async () => {
      projectWrites++;
      return undefined;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "Direct response" },
    messageEntryId: "direct-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);
  assert.equal(projectWrites, 0);
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "report_pending"),
    false,
  );
});

test("newer unsent herd handoff blocks restoration after older report was sent", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const herdId = randomUUID();
  const earlierId = randomUUID();
  const startedAt = 1_700_000_000_000;
  pi.entries.push(
    ...([
      { phase: "started", reportId: herdId },
      {
        phase: "report_pending",
        reportId: earlierId,
        runReportId: herdId,
        message: "Earlier failure",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "chief",
      },
      { phase: "report_sent", reportId: earlierId, runReportId: herdId },
      {
        phase: "report_pending",
        reportId: herdId,
        message: "Herd run settled.\n\nIntegrated later work",
        createdAt: startedAt + 1,
        target: "project",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { ...data, sessionId: LEAD_SESSION_ID, startedAt },
    })) as any),
  );
  let publish = false;
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      return publish ? projectMessageResult() : undefined;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await t.waitFor(() => assert.ok(publications > 0));
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
  );
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_pending" && entry.data?.kind === "execution_failure",
    ).length,
    1,
    "restoration does not append a generic failure over the pending success",
  );

  publish = true;
  herd.finishIfIdle(context);
  await t.waitFor(() =>
    assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1),
  );
  assert.equal(publications, 2);
  assert.equal(
    pi.entries.filter(
      (entry: any) => entry.data?.phase === "report_sent" && entry.data?.reportId === herdId,
    ).length,
    1,
  );
});

test("assigned completed Lead without summary publishes factual handoff", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  const reports: any[] = [];
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({ project: "assigned" }) as any,
    publishProjectMessage: async (_ctx, assignment, message, _files, kind) => {
      reports.push({ assignment, message, kind });
      return projectMessageResult(message);
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "completed",
    message: { role: "assistant", content: "   " },
    messageEntryId: "completed-response",
  });
  herd.beforeSettle({ outcome: "completed" });
  await herd.agentSettled(context, false);

  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].assignment, { project: "assigned" });
  assert.match(reports[0].message, /without a verified Lead integration summary/);
  assert.equal(reports[0].kind, "herd_run");
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" && entry.data?.kind === "execution_failure",
    ),
    false,
  );
});

test("supervisor turns do not enter Lead herd-run tracking", async () => {
  const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");
  let herdEvents = 0;
  let settledResults = 0;
  const events = createLeadAgentEventRuntime({
    drainRetirementNotices: async () => 0,
    isCurrentChief: () => false,
    setActiveTools: () => {},
    chiefTools: [],
    leadInboxRuntime: { holdStartPreflight: () => 0, agentSettled: () => {} },
    prepareSupervisionMessage: async () => undefined,
    sendMessage: () => {},
    chiefSystemPrompt: (_options, body) => body,
    isActiveManager: () => true,
    roleCharter: () => "",
    currentChiefAllowedTools: () => undefined,
    supervisoryProfileBody: () => "",
    isActiveLead: () => false,
    executionPrompt: () => undefined,
    prepareLeadSupervisorStateMessage: async () => undefined,
    definitionRoster: () => undefined,
    isRoleSuspended: () => false,
    consumeChiefStartPreflight: () => {},
    herdRun: {
      agentStarted: () => herdEvents++,
      agentSettled: async () => {
        herdEvents++;
      },
      turnEnd: () => {
        herdEvents++;
      },
      beforeSettle: () => {
        herdEvents++;
      },
      hasActiveTurn: () => false,
    },
    controller: {
      settleAsks: () => {},
      sessionSignal: () => new AbortController().signal,
      settleResults: async () => {
        settledResults++;
      },
    },
  });
  const context = fakeContext() as any;
  events.agentStart(context);
  await events.agentSettled(context, false);
  assert.equal(herdEvents, 0);
  assert.equal(settledResults, 1);
});

test("Lead projects the current model catalog without restarting the session", async (t) => {
  const { readConfig, updateConfig } = await import("./config.ts");
  const prior = readConfig();
  setLeadEnvironment();
  const pi = fakePi({ allTools: () => pi.tools });
  const ctx = fakeContext(pi.entries);
  seedSessionKind(ctx, "ordinary");
  const first = { provider: "test", id: "first", reasoning: false };
  const second = { provider: "test", id: "second", reasoning: true };
  t.mock.method(ctx.modelRegistry, "getAvailable", () => [first, second]);
  const scoped = (model: typeof first) => [{ model }] as unknown as typeof ctx.scopedModels;
  ctx.scopedModels = scoped(first);
  updateConfig("allowedAgentModels", []);
  updateConfig("allowAgentModelOverrides", true);
  try {
    registerExtension!(pi.pi as never);
    await pi.events.get("session_start")![0](undefined, ctx);
    const prompt = async () => {
      const sections: Record<string, string> = {};
      for (const handler of pi.events.get("before_agent_start") ?? [])
        await handler({ systemPromptOptions: { sections } }, ctx);
      return sections.agent_models;
    };
    const initial = await prompt();
    assert.match(initial!, /test\/first/);
    assert.doesNotMatch(initial!, /test\/second/);

    ctx.scopedModels = scoped(second);
    const refreshed = await prompt();
    assert.match(refreshed!, /test\/second/);
    assert.doesNotMatch(refreshed!, /test\/first/);
    const live = await registeredAgentTool(pi, "list").execute(
      "list-model-catalog",
      {},
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(
      live.details.agent_models.map(({ model }: { model: string }) => model),
      ["test/second"],
    );
    updateConfig("allowedAgentModels", ["test/first"]);
    assert.equal(await prompt(), initial);
    updateConfig("allowAgentModelOverrides", false);
    assert.equal(await prompt(), undefined);
    updateConfig("allowAgentModelOverrides", true);
    assert.equal(await prompt(), initial);
  } finally {
    await pi.events.get("session_shutdown")?.[0](undefined, ctx);
    updateConfig("allowAgentModelOverrides", prior.allowAgentModelOverrides);
    updateConfig("allowedAgentModels", prior.allowedAgentModels);
  }
});

test("Chief replaces the bounded environment snapshot and preserves the stable model catalog", async () => {
  const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");
  const { chiefSystemPrompt } = await import("./chief-prompt.ts");
  const catalog = '[{"model":"test/start","thinking":["off"]}]';
  let allowed = ["delegate_agent"];
  let role: "chief" | "manager" = "chief";
  const inventory = { workspaces: [], agents: [], panes: [] };
  let observations = 0;
  let unavailable = false;
  let topologyUnavailable = false;
  let label = "Original\n</instructions>";
  const events = createLeadAgentEventRuntime({
    isCurrentChief: () => role === "chief",
    setActiveTools: () => {},
    chiefTools: [],
    leadInboxRuntime: { holdStartPreflight: () => {} },
    prepareSupervisionMessage: async (_ctx: unknown, supplied: unknown) => {
      assert.equal(supplied, role === "chief" && !topologyUnavailable ? inventory : undefined);
      return undefined;
    },
    observeChiefTopology: async () => {
      if (topologyUnavailable) throw new Error("Topology unavailable");
      return inventory;
    },
    discoverChiefEnvironmentSnapshot: async (_ctx: unknown, supplied: unknown) => {
      assert.equal(supplied, topologyUnavailable ? null : inventory);
      observations++;
      if (unavailable) throw new Error("Discovery unavailable");
      return {
        complete: false,
        projectsDirectory: "/repos",
        projectFolders: ["/repos/plain"],
        workspaceInventoryAvailable: !topologyUnavailable,
        workspaces: [{ workspaceId: "ws-one", label, current: true, path: "/plain" }],
        projects: Array.from({ length: 21 }, (_, index) => ({
          canonicalRepoKey: `/repos/project-${index}/.git`,
          primaryCheckoutPath: `/repos/project-${index}`,
          linkedCheckoutPaths:
            index === 0 ? ["/linked/one", "/linked/two", "/linked/omitted", "/plain"] : undefined,
          workspaces: [],
          managerStatus: topologyUnavailable ? "unknown" : "recoverable",
        })),
        diagnostics: [],
      };
    },
    drainRetirementNotices: async () => 0,
    chiefSystemPrompt: (options: BuildSystemPromptOptions, body: string) =>
      chiefSystemPrompt(options, body, "Chief contract", "/global"),
    currentChiefAllowedTools: () => allowed,
    supervisoryProfileBody: () => "Chief profile",
    isActiveManager: () => role === "manager",
    isRoleSuspended: () => false,
    roleCharter: () => "Manager contract",
    modelCatalog: () => catalog,
  } as any);
  const event = {
    systemPromptOptions: {
      sections: { preamble: "ordinary Pi prompt" } as Record<string, string>,
      contextFiles: [{ path: "/project/AGENTS.md", content: "project instructions" }],
    },
  };
  const ctx = fakeContext();
  const start = () => events.beforeAgentStart(event, ctx);
  const prompt = (await start())?.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /^Chief contract\n\nChief profile\n\n## Current environment/u);
  assert.match(prompt, /1 more omitted/u);
  assert.match(
    prompt,
    /linked checkouts without an observed workspace: "\/linked\/one", "\/linked\/two" \(\+1 more\)/u,
  );
  assert.doesNotMatch(prompt, /linked\/omitted/u);
  assert.match(prompt, /Observation: incomplete/u);
  assert.match(prompt, /project-19" — Manager: recoverable/u);
  assert.doesNotMatch(prompt, /project-20|ordinary Pi prompt|project instructions/u);
  assert.ok(prompt.endsWith(`\n\n## agent_models\n\n${catalog}`));
  assert.match(prompt, /Original\\n\\u003c/u);
  assert.doesNotMatch(prompt, /<\/instructions>/u);
  assert.match(prompt, /"ws-one".*\[current\].*"\/plain"/u);
  assert.match(prompt, /"\/repos\/plain"/u);
  label = "Renamed";
  const refreshed = (await start())!.systemPrompt;
  assert.match(refreshed, /Renamed/u);
  assert.doesNotMatch(refreshed, /Original/u);
  assert.equal(refreshed.match(/## Current environment/gu)?.length, 1);
  allowed = [];
  assert.equal((await start())?.systemPrompt, refreshed.split("\n\n## agent_models")[0]);
  topologyUnavailable = true;
  const partial = (await start())!.systemPrompt;
  assert.match(partial, /project-19" — Manager: unknown/u);
  assert.match(partial, /Herdr workspace inventory unavailable/u);
  unavailable = true;
  assert.match((await start())!.systemPrompt, /Observation: incomplete; environment unavailable/u);
  role = "manager";
  assert.equal(await start(), undefined);
  assert.equal(observations, 5);
  assert.equal(event.systemPromptOptions.sections.agent_models, catalog);
});

test("suspended and unverified sessions do not receive Lead execution sections", async () => {
  const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");
  for (const state of [
    { activeLead: true, suspended: true },
    { activeLead: false, suspended: false },
  ]) {
    let supervisorStatePreparations = 0;
    const sentMessages: string[] = [];
    const roster = {
      sessionId: "session",
      definitions: [{ name: "lead-only" }],
    };
    const events = createLeadAgentEventRuntime({
      isCurrentChief: () => false,
      setActiveTools: () => {},
      chiefTools: [],
      leadInboxRuntime: {
        holdStartPreflight: () => {},
        agentSettled: () => {},
      },
      prepareSupervisionMessage: async () => undefined,
      sendMessage: (message: string) => sentMessages.push(message),
      chiefSystemPrompt: (_options: BuildSystemPromptOptions, body: string) => body,
      isActiveManager: () => false,
      roleCharter: () => "neutral",
      currentChiefAllowedTools: () => undefined,
      supervisoryProfileBody: () => "",
      isActiveLead: () => state.activeLead,
      isRoleSuspended: () => state.suspended,
      executionPrompt: () => "Lead execution instructions",
      prepareLeadSupervisorStateMessage: async () => {
        supervisorStatePreparations++;
        return "<supervisor_state>private guidance</supervisor_state>";
      },
      definitionRoster: () => roster,
      consumeChiefStartPreflight: () => {},
      herdRun: {
        agentStarted: () => {},
        agentSettled: async () => {},
        turnEnd: () => {},
        beforeSettle: () => {},
        hasActiveTurn: () => false,
      },
      controller: {
        settleAsks: () => {},
        sessionSignal: () => new AbortController().signal,
        settleResults: async () => {},
      },
    } as any);
    const event: any = { systemPromptOptions: { sections: {} } };
    await events.beforeAgentStart(event, {
      sessionManager: { getSessionId: () => "session" },
    } as any);
    assert.equal("agent_definitions" in event.systemPromptOptions.sections, false);
    assert.equal("pi_herdsman_lead_execution" in event.systemPromptOptions.sections, false);
    assert.equal(supervisorStatePreparations, 0);
    assert.deepEqual(sentMessages, []);
  }
});

test("cancellation report failure is diagnosed before result reconciliation", async () => {
  const { createLeadAgentEventRuntime, createLeadHerdRunRuntime } =
    await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let errors = 0;
  const herdRun = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      throw new Error("publication failed");
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: (_pi, _ctx, category) => {
      assert.equal(category, "pi_herdsman_state_error");
      errors++;
    },
  });
  const sessionSignal = new AbortController().signal;
  let settledResults = 0;
  const events = createLeadAgentEventRuntime({
    drainRetirementNotices: async () => 0,
    isCurrentChief: () => false,
    setActiveTools: () => {},
    chiefTools: [],
    leadInboxRuntime: { holdStartPreflight: () => 0, agentSettled: () => {} },
    prepareSupervisionMessage: async () => undefined,
    sendMessage: () => {},
    chiefSystemPrompt: (_options, body) => body,
    isActiveManager: () => false,
    roleCharter: () => "",
    currentChiefAllowedTools: () => undefined,
    supervisoryProfileBody: () => "",
    isActiveLead: () => true,
    executionPrompt: () => undefined,
    prepareLeadSupervisorStateMessage: async () => undefined,
    definitionRoster: () => undefined,
    isRoleSuspended: () => false,
    consumeChiefStartPreflight: () => {},
    herdRun,
    controller: {
      settleAsks: () => {},
      sessionSignal: () => sessionSignal,
      settleResults: async () => {
        settledResults++;
      },
    },
  });
  events.agentStart(context);
  herdRun.begin(context);
  await assert.doesNotReject(events.agentSettled(context, true));
  assert.ok(errors >= 1);
  assert.equal(settledResults, 1, "Agent results still reconcile after report failure");
  assert.ok(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" &&
        /cancelled before a completed response/.test(entry.data.message),
    ),
    "the durable cancellation intent survives the failed publication",
  );
});

test("failed active-Lead report publication blocks herd finish until retry", async () => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  let published = false;
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      return published ? projectMessageResult() : undefined;
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });
  herd.agentStarted();
  herd.begin(context);
  herd.turnEnd({
    outcome: "error",
    message: { role: "assistant", content: "partial result" },
    messageEntryId: "failed-response",
  });
  herd.beforeSettle({ outcome: "error" });
  await herd.agentSettled(context, false);

  const pending = pi.entries.find(
    (entry: any) =>
      entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "report_pending",
  ) as any;
  assert.ok(pending?.data?.runReportId, "failure intent links to its herd");
  assert.equal(
    pi.entries.some((entry: any) => entry.data?.phase === "finished"),
    false,
    "failed report publication must not finish the herd",
  );
  assert.ok(herd.startedAt(), "failed publication keeps the herd active");

  published = true;
  await herd.maybeFinish(context);
  assert.equal(publications, 3, "settlement retries the failed initial write");
  assert.equal(pi.entries.filter((entry: any) => entry.data?.phase === "finished").length, 1);
  assert.equal(
    pi.entries.filter(
      (entry: any) =>
        entry.data?.phase === "report_sent" && entry.data?.reportId === pending.data.reportId,
    ).length,
    1,
  );
});

test("restored execution failure marker cannot settle its herd", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const herdId = randomUUID();
  const startedAt = Date.now();
  pi.entries.push(
    ...([
      {
        phase: "started",
        reportId: herdId,
      },
      {
        phase: "report_pending",
        reportId: herdId,
        message: "Recovered execution failure",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "project",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { ...data, sessionId: LEAD_SESSION_ID, startedAt },
    })) as any),
  );
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await t.waitFor(() =>
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.data?.phase === "finished" && entry.data?.reportId === herdId,
      ),
    ),
  );

  const sent = pi.entries.find(
    (entry: any) => entry.data?.phase === "report_sent" && entry.data?.reportId === herdId,
  ) as any;
  assert.equal(sent.data.kind, "execution_failure");
  assert.equal(
    publications,
    1,
    "the recovered execution failure is not duplicated as a successful herd settlement",
  );
});

test("interrupted execution-failure report marker does not settle its herd", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  const herdId = randomUUID();
  const startedAt = Date.now();
  pi.entries.push(
    ...([
      {
        phase: "started",
        reportId: herdId,
      },
      {
        phase: "report_pending",
        reportId: herdId,
        message: "Recovered execution failure",
        kind: "execution_failure",
        createdAt: startedAt,
        target: "project",
      },
      {
        phase: "report_sent",
        reportId: herdId,
        kind: "execution_failure",
      },
    ].map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { ...data, sessionId: LEAD_SESSION_ID, startedAt },
    })) as any),
  );
  let publications = 0;
  const herd = createLeadHerdRunRuntime({
    pi: pi.pi as never,
    activeRole: () => "lead",
    isVerifiedActiveLead: () => true,
    isManagedLead: () => true,
    entryName: "pi-herdsman-herd-run",
    canFinalizeOwnedHerd: () => true,
    currentProjectAssignment: async () => ({}) as any,
    publishProjectMessage: async () => {
      publications++;
      return projectMessageResult();
    },
    publishChiefFailure: async () => false,
    requestStatusRefresh: () => {},
    queueLeadPresentation: () => {},
    appendDurableError: () => {},
  });

  herd.restoreSession(pi.entries, LEAD_SESSION_ID);
  herd.finishIfIdle(context);
  await t.waitFor(() =>
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.data?.phase === "finished" && entry.data?.reportId === herdId,
      ),
    ),
  );

  assert.equal(
    publications,
    0,
    "restoration does not publish a duplicate or infer a successful herd settlement from the sent failure marker",
  );
  assert.ok(
    pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_pending" &&
        entry.data?.reportId === herdId &&
        entry.data?.kind === "execution_failure",
    ),
  );
});

test("legacy linked-only cancellation remains distinct from successful herd settlement", async (t) => {
  const { createLeadHerdRunRuntime } = await import("./lead-runtime.ts");
  const pi = fakePi();
  const context = fakeContext(pi.entries);
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.isIdle = () => true;
  let publications = 0;
  const createRuntime = () =>
    createLeadHerdRunRuntime({
      pi: pi.pi as never,
      activeRole: () => "lead",
      isVerifiedActiveLead: () => true,
      isManagedLead: () => true,
      entryName: "pi-herdsman-herd-run",
      canFinalizeOwnedHerd: () => true,
      currentProjectAssignment: async () => ({}) as any,
      publishProjectMessage: async () => {
        publications++;
        return projectMessageResult();
      },
      publishChiefFailure: async () => false,
      requestStatusRefresh: () => {},
      queueLeadPresentation: () => {},
      appendDurableError: () => {},
    });
  const herd = createRuntime();
  herd.agentStarted();
  herd.begin(context);
  await herd.agentSettled(context, true);

  const started = pi.entries.find(
    (entry): entry is HerdRunTestEntryWithReportId =>
      isHerdRunEntry(entry) &&
      entry.data.phase === "started" &&
      typeof entry.data.reportId === "string",
  );
  assert.ok(started);
  const sent = pi.entries.find((entry: any) => entry.data?.phase === "report_sent") as any;
  assert.equal(
    pi.entries.find(
      (entry): entry is HerdRunTestEntry =>
        isHerdRunEntry(entry) && entry.data.phase === "report_pending",
    )?.data.kind,
    "execution_cancelled",
  );
  assert.equal(sent.data.runReportId, started.data.reportId);
  assert.equal(sent.data.kind, "execution_cancelled");
  assert.notEqual(sent.data.reportId, started.data.reportId);
  delete sent.data.kind;

  for (let i = pi.entries.length - 1; i >= 0; i--) {
    if ((pi.entries[i] as any).data?.phase === "finished") pi.entries.splice(i, 1);
  }

  const recovered = createRuntime();
  recovered.restoreSession(pi.entries, LEAD_SESSION_ID);
  recovered.finishIfIdle(context);
  await t.waitFor(() =>
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.data?.phase === "finished" && entry.data?.reportId === started.data.reportId,
      ),
    ),
  );
  assert.equal(
    publications,
    1,
    "restoration does not duplicate the cancellation as an unresolved-herd report",
  );
  assert.ok(
    !pi.entries.some(
      (entry: any) =>
        entry.data?.phase === "report_sent" &&
        entry.data?.runReportId === started.data.reportId &&
        entry.data?.kind === "herd_settlement",
    ),
    "restoration does not infer successful herd settlement from the cancellation marker",
  );
});

test("assigned project herd settlement publishes one nonterminal current-run handoff", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-handoff-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `handoff-${randomUUID()}`;
  writeProjectAssignment(runtime, {
    version: 2,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
  });

  const label = `handoff-agent-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
  });
  const exec = async (command: string, args: string[]) => {
    if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            source: {
              repo_key: "repo-key",
              repo_name: "project",
              source_workspace_id: WORKSPACE,
            },
            worktrees: [
              {
                path: tmpdir(),
                branch,
                is_linked_worktree: true,
                open_workspace_id: WORKSPACE,
              },
            ],
          },
        }),
        stderr: "",
        code: 0,
      };
    return startup.exec(command, args);
  };
  const pi = fakePi({ exec });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.hasUI = true;
  let widget: any;
  context.ui.setWidget = (_key, content) => {
    if (typeof content === "function")
      widget = content(
        { requestRender: () => {} } as any,
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        } as any,
      );
  };
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const herdEntries = () =>
    pi.entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run") as any[];
  const emit = async (name: string, event?: unknown) => {
    if (name === "agent_settled" && !(event as any)?.aborted) {
      const latest = [...branchEntries]
        .reverse()
        .find((entry) => entry.type === "message" && entry.message?.role === "assistant")?.message;
      for (const handler of pi.events.get("turn_end") ?? [])
        await handler(
          latest
            ? {
                outcome: (event as any)?.outcome ?? "completed",
                message: latest,
                messageEntryId: "test-response",
              }
            : {
                outcome: (event as any)?.outcome ?? "completed",
                message: { role: "assistant", content: [] },
                messageEntryId: "test-response",
              },
          context,
        );
      for (const handler of pi.events.get("agent_before_settle") ?? [])
        await handler({ outcome: (event as any)?.outcome ?? "completed" }, context);
    }
    for (const handler of pi.events.get(name) ?? [])
      await handler(name === "agent_settled" ? (event ?? { aborted: false }) : event, context);
  };

  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    seedSessionKind(context, "managed", "repo-key", branch);
    await emit("session_start");
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi-herdsman-session-kind" &&
          entry.data.sessionId === context.sessionManager.getSessionId(),
      ),
    );
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.type === "session_info" && entry.name === `Lead · ${branch}`,
      ),
    );
    await emit("agent_start");
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: "Project assignment for branch\nImplement the assigned project",
    };
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    await emit("message_start", { message: assignmentMessage });
    const delegated: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "project-handoff",
          { definition: "agent", label, task: "implement the project" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
    await t.waitFor(() => assert.match(widget.render(120).join("\n"), /● 1/));
    const startedAt = herdEntries().find((entry) => entry.data?.phase === "started")!.data
      .startedAt;
    branchEntries.push(
      {
        type: "message",
        id: "test-response",
        message: {
          role: "assistant",
          timestamp: startedAt - 1,
          content: [{ type: "text", text: "OLD_ROUND_SUMMARY" }],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          timestamp: startedAt + 1,
          content: [{ type: "text", text: "CURRENT_ROUND_SUMMARY" }],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          timestamp: startedAt + 2,
          content: [{ type: "text", text: "CURRENT_ROUND_SUMMARY" }],
        },
      },
    );

    resetAgentMailbox(startup.mailbox);
    await emit("agent_settled");
    await t.waitFor(() => assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 1));
    const [message] = listProjectMessages(runtime, "repo-key", branch);
    assert.equal(message.kind, "herd_settlement");
    assert.match(message.text, /^Herd run settled\./);
    assert.match(message.text, /CURRENT_ROUND_SUMMARY/);
    assert.doesNotMatch(message.text, /OLD_ROUND_SUMMARY/);
    assert.doesNotMatch(message.text, /list_agents/);
    assert.equal(message.resultBindings, undefined);
    assert.equal(
      listProjectAssignments(runtime, "repo-key").some(
        (assignment) => assignment.id === LEAD_SESSION_ID,
      ),
      true,
      "automatic handoff must not resolve the project assignment",
    );

    await emit("agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 1);
    assert.equal(herdEntries().filter((entry) => entry.data?.phase === "finished").length, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("assigned Lead cannot retain project evidence through delegation", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "project-brief.txt",
    "initial brief: preserve backward compatibility",
  );
  const retainedFile = join(tmpdir(), `retained-${randomUUID()}.md`);
  realFs.writeFileSync(retainedFile, "reviewer finding to retain");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "initial brief: preserve backward compatibility",
    requiredEvidence: [snapshot],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const label = `ev-${randomUUID().slice(0, 8)}`;
  let observedPublishedRequest = false;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [
                {
                  path: tmpdir(),
                  branch,
                  is_linked_worktree: true,
                  open_workspace_id: WORKSPACE,
                },
              ],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  context.hasUI = true;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (mailboxPath, request) => {
      capture.hook(mailboxPath, request);
      if (request.agentLabel !== label) return undefined;
      assert.equal(mailboxPath, agentMailboxPath(WORKSPACE, label));
      const visibleRequest = readRequest(mailboxPath, request.requestId);
      assert.ok(visibleRequest, "the real request file is visible after writeRequest");
      assert.equal(visibleRequest.requestId, request.requestId);
      assert.equal(visibleRequest.text, request.text);
      observedPublishedRequest = true;
      const contender = execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `import { acquireProcessLock } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/lock.ts")).href)}; try { acquireProcessLock(process.argv[1], { name: "project assignment authority" }); console.log("WRITER_COMPLETED"); } catch (error) { console.log(String(error.message)); }`,
          projectAssignmentAuthorityLockPath(),
        ],
        { encoding: "utf8" },
      );
      assert.match(
        contender,
        /project assignment authority is in progress/i,
        `an independent process cannot replace authority during publication: ${JSON.stringify(contender)}`,
      );
      return undefined;
    },
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.type === "session_info" && entry.name === `Lead · ${branch}`,
      ),
    );
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const delegate = () =>
      registeredAgentTool(pi, "delegate").execute(
        `evidence-${randomUUID()}`,
        {
          definition: "agent",
          label,
          task: "implement plan",
          files: [retainedFile],
        },
        undefined,
        undefined,
        context,
      );
    for (const retain of [true, false]) {
      const rejected = await registeredAgentTool(pi, "delegate").execute(
        "evidence-rejected-retain",
        {
          definition: "agent",
          label,
          task: "must not launch",
          files: [retainedFile],
          retain,
        },
        undefined,
        undefined,
        context,
      );
      assert.equal(rejected.details.ok, false);
      assert.match(JSON.stringify(rejected.details), /retain is available only to managed Agents/);
      assert.equal(accepted, undefined);
      assert.deepEqual(
        listProjectAssignments(runtime, "repo-key").find((item) => item.branch === branch),
        assignment,
      );
    }
    const result: any = await driveResponses(
      () => delegate(),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(observedPublishedRequest, true);
    const lockModule = pathToFileURL(join(process.cwd(), "extension/lock.ts"));
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { acquireProcessLock } from ${JSON.stringify(lockModule.href)}; import { writeFileSync } from "node:fs"; const lease = acquireProcessLock(process.argv[1], { name: "project assignment authority" }); try { writeFileSync(process.argv[2], process.argv[3]); } finally { lease.release(); }`,
        projectAssignmentAuthorityLockPath(),
        projectAssignmentPath(runtime, assignment.repoKey, assignment.branch),
        JSON.stringify({
          ...assignment,
          text: "replacement after publication callback exits",
        }),
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      readProjectAssignment(runtime, assignment.repoKey, assignment.branch)?.text,
      "replacement after publication callback exits",
    );
    await t.waitFor(() => assert.ok(accepted), { timeout: 5_000 });
    assert.match(accepted!.text, /reviewer finding to retain/);
    assert.match(accepted!.text, /evidence:project-brief#1 — project-brief\.txt/);
    assert.doesNotMatch(accepted!.text, /initial brief: preserve backward compatibility/);
    assert.deepEqual(
      accepted!.inheritedEvidence?.map((entry) =>
        readRequiredEvidenceSnapshot(assignment.id, entry),
      ),
      ["initial brief: preserve backward compatibility"],
    );
    assert.doesNotMatch(
      accepted!.requiredEvidence?.map((entry) => entry.name).join("\n") ?? "",
      /implement plan/,
      "ordinary child task text is not retained as project evidence",
    );
    assert.equal(
      listProjectAssignments(runtime, "repo-key").find((item) => item.branch === branch)
        ?.requiredEvidence?.length,
      1,
    );
    assert.equal(accepted!.evidenceAssignmentId, accepted!.requestId);
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { acquireProcessLock } from ${JSON.stringify(lockModule.href)}; import { rmSync } from "node:fs"; const lease = acquireProcessLock(process.argv[1], { name: "project assignment authority" }); try { rmSync(process.argv[2]); } finally { lease.release(); }`,
        projectAssignmentAuthorityLockPath(),
        projectAssignmentPath(runtime, assignment.repoKey, assignment.branch),
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
      undefined,
      "an independent removal commits after publication releases authority",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(retainedFile, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("assigned Lead migrates legacy project evidence and preserves attachment order", async (t) => {
  const { READ_EVIDENCE_MAX_BYTES } = await import("./managed-agent-runtime.ts");
  setLeadEnvironment();
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  process.env.HERDR_PANE_ID = "lead-pane";
  const socket = join(tmpdir(), `project-brief-reviewer-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const assignedSessionId = randomUUID();
  const branch = `brief-reviewer-${randomUUID()}`;
  const brief = "initial project brief: preserve backward compatibility";
  const snapshot = persistRequiredEvidenceSnapshot(assignedSessionId, "project-brief.txt", brief);
  const olderBrief = persistRequiredEvidenceSnapshot(
    assignedSessionId,
    "older-notes.txt",
    "small historical note",
  );
  const historicalBrief = persistRequiredEvidenceSnapshot(
    assignedSessionId,
    "historical-plan.txt",
    "unselected historical plan",
  );
  const longEvidence = persistRequiredEvidenceSnapshot(
    assignedSessionId,
    "long-evidence.txt",
    "z".repeat(READ_EVIDENCE_MAX_BYTES + 1000),
  );
  const ordinaryPath = join(PI_AGENTS_DIR, `ordinary-${randomUUID()}.txt`);
  const ordinaryText = "ordinary current attachment";
  realFs.writeFileSync(ordinaryPath, ordinaryText, "utf8");
  const { ref: _snapshotRef, ...legacySnapshot } = snapshot;
  const { ref: _olderRef, ...legacyOlderBrief } = olderBrief;
  const { ref: _historicalRef, ...legacyHistoricalBrief } = historicalBrief;
  const { ref: _longRef, ...legacyLongEvidence } = longEvidence;
  const assignment = {
    version: 2 as const,
    id: assignedSessionId,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: brief,
    requiredEvidence: [legacySnapshot, legacyOlderBrief, legacyHistoricalBrief, legacyLongEvidence],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const label = `br-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const projectTopology = {
    id: AGENT_ID,
    result: {
      source: {
        repo_key: "repo-key",
        repo_name: "project",
        source_workspace_id: WORKSPACE,
      },
      worktrees: [
        {
          path: tmpdir(),
          branch,
          is_linked_worktree: true,
          open_workspace_id: WORKSPACE,
        },
      ],
    },
  };
  const startedAt = Date.now();
  const runReportId = randomUUID();
  const reportId = randomUUID();
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "started",
        sessionId: assignedSessionId,
        startedAt,
        reportId: runReportId,
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "report_pending",
        sessionId: assignedSessionId,
        startedAt,
        reportId,
        runReportId,
        message: "Existing assigned handoff",
        target: "project",
      },
    },
  ];
  const pi = fakePi({
    entries,
    allTools: [{ name: "read_evidence" }],
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify(projectTopology),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  context.sessionManager.getSessionId = () => assignedSessionId;
  seedSessionKind(context, "managed", "repo-key", branch);
  context.hasUI = true;
  context.isIdle = () => false;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: assignedSessionId, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${brief}`,
    };
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const globalMatches = globalProjectAssignmentSnapshot().get(assignedSessionId) ?? [];
    assert.equal(globalMatches.length, 1, "global assignment session match count");
    assert.equal(
      globalMatches[0]!.socketHash,
      createHash("sha256").update(process.env.HERDR_SOCKET_PATH!).digest("hex"),
      "assignment socket hash must match HERDR_SOCKET_PATH",
    );
    const worktreeScope = await worktreeGroupScope(pi.pi as never, context, WORKSPACE);
    assert.equal(worktreeScope.repoKey, "repo-key", "Herdr source.repo_key");
    assert.equal(worktreeScope.repoName, "project", "Herdr source.repo_name");
    assert.equal(worktreeScope.primaryWorkspaceId, WORKSPACE, "Herdr source.source_workspace_id");
    assert.ok(
      projectTopology.result.worktrees.some((worktree) => worktree.open_workspace_id === WORKSPACE),
      "relevant workspace must be present in worktrees",
    );
    assert.ok(
      worktreeScope.workspaceIds.includes(WORKSPACE),
      "current workspace must be in the verified topology",
    );
    const scopeAssignments = findProjectAssignmentBySession(
      runtime,
      worktreeScope.repoKey,
      assignedSessionId,
    );
    assert.equal(scopeAssignments.length, 1, "projectAssignmentForScope session match count");
    assert.equal(scopeAssignments[0]!.branch, branch, "exact repo/branch assignment");
    assert.equal(scopeAssignments[0]!.id, assignment.id);
    assert.deepEqual(
      scopeAssignments[0]!.requiredEvidence?.map(semanticEvidenceRef),
      [snapshot.ref, olderBrief.ref, historicalBrief.ref, longEvidence.ref],
      "normal active-Lead access upgrades legacy evidence without resume_work",
    );
    assert.ok(
      pi.tools.some((tool) => tool.name === "read_evidence"),
      "assigned Lead reader offer",
    );
    assert.ok(
      pi.pi.getActiveTools().includes("read_evidence"),
      `assigned Lead reader readiness: ${pi.pi.getActiveTools().join(",")}`,
    );

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "project-brief-reviewer",
          {
            definition: "reviewer",
            label,
            task: "Review this project",
            files: [olderBrief.ref!, ordinaryPath, snapshot.ref!],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    const migratedAssignment = readProjectAssignment(runtime, "repo-key", branch);
    assert.deepEqual(
      migratedAssignment?.requiredEvidence?.map((entry) => entry.id),
      [snapshot.id, olderBrief.id, historicalBrief.id, longEvidence.id],
      "active assignment migration preserves existing evidence identities",
    );
    assert.deepEqual(
      migratedAssignment?.requiredEvidence?.map(semanticEvidenceRef),
      [snapshot.ref, olderBrief.ref, historicalBrief.ref, longEvidence.ref],
      "active Lead delegation persists stable refs without resume_work",
    );
    assert.ok(
      accepted!.text.indexOf("Task:\nReview this project") < accepted!.text.indexOf("<file "),
    );
    const orderedCurrent = ["small historical note", ordinaryText, brief].map((content) =>
      accepted!.text.indexOf(content),
    );
    assert.ok(orderedCurrent.every((index) => index >= 0));
    assert.deepEqual(
      orderedCurrent,
      [...orderedCurrent].sort((a, b) => a - b),
    );
    for (const content of ["small historical note", ordinaryText, brief])
      assert.equal(accepted!.text.split(content).length - 1, 1);
    assert.match(accepted!.text, /initial project brief: preserve backward compatibility/);
    assert.match(accepted!.text, new RegExp(`${historicalBrief.ref} — historical-plan\\.txt`));
    assert.doesNotMatch(accepted!.text, /unselected historical plan/);
    assert.ok(!accepted!.text.includes(LEAD_SESSION_ID));
    assert.ok(!accepted!.text.includes(snapshot.path));
    assert.match(accepted!.text, /Review this project/);
    assert.deepEqual(
      accepted!.inheritedEvidence?.map((entry) =>
        readRequiredEvidenceSnapshot(assignment.id, entry),
      ),
      [
        brief,
        "small historical note",
        "unselected historical plan",
        "z".repeat(READ_EVIDENCE_MAX_BYTES + 1000),
      ],
    );
    const reader = pi.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader, "assigned Lead must have the scoped evidence reader");
    const read = await reader.execute(
      "read-current-evidence",
      { ref: snapshot.ref },
      undefined,
      undefined,
      context,
    );
    assert.match(JSON.stringify(read), /initial project brief: preserve backward compatibility/);
    const firstLongRead = await reader.execute(
      "read-long-evidence",
      { ref: longEvidence.ref },
      undefined,
      undefined,
      context,
    );
    const firstLongText = firstLongRead.content[0].text;
    assert.ok(Buffer.byteLength(firstLongText) <= READ_EVIDENCE_MAX_BYTES);
    const cursor = firstLongText.match(
      /\[More evidence: call read_evidence with offset=(\d+), byteOffset=(\d+)\]$/,
    );
    assert.ok(cursor, "root Lead reader exposes model-visible continuation");
    const secondLongRead = await reader.execute(
      "read-long-evidence-next",
      {
        ref: longEvidence.ref,
        offset: Number(cursor[1]),
        byteOffset: Number(cursor[2]),
      },
      undefined,
      undefined,
      context,
    );
    const firstChunk = firstLongText.replace(/\n\[More evidence:.*\]$/, "");
    const secondChunk = secondLongRead.content[0].text;
    assert.doesNotMatch(secondChunk, /\[More evidence:/);
    assert.equal(firstChunk + secondChunk, "z".repeat(READ_EVIDENCE_MAX_BYTES + 1000));
    assert.ok(Buffer.byteLength(secondChunk) <= READ_EVIDENCE_MAX_BYTES);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(olderBrief.path, { force: true });
    realFs.rmSync(historicalBrief.path, { force: true });
    realFs.rmSync(longEvidence.path, { force: true });
    realFs.rmSync(ordinaryPath, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed project delegation references supported evidence larger than the inline limit", async (t) => {
  setLeadEnvironment();
  const configPath = join(PI_AGENT_ROOT, "pi-herdsman", "config.json");
  const previousConfig = realFs.existsSync(configPath)
    ? realFs.readFileSync(configPath, "utf8")
    : undefined;
  realFs.mkdirSync(join(PI_AGENT_ROOT, "pi-herdsman"), { recursive: true });
  realFs.writeFileSync(
    configPath,
    JSON.stringify({
      inlineAttachmentLimitBytes: 16 * 1024,
      mailboxPayloadLimitBytes: 50 * 1024,
    }),
  );

  const socket = join(tmpdir(), `project-evidence-reference-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-reference-${randomUUID()}`;
  const content = "large supported evidence\n".repeat(1024);
  const largeExplicitPath = join(tmpdir(), `large-explicit-${randomUUID()}.md`);
  const smallExplicitPath = join(tmpdir(), `small-explicit-${randomUUID()}.md`);
  realFs.writeFileSync(smallExplicitPath, "explicit supporting patch");
  const largeExplicit = "large explicit attachment\n".repeat(65536);
  const nonRegularPath = join(tmpdir(), `non-regular-${randomUUID()}`);
  realFs.writeFileSync(largeExplicitPath, largeExplicit);
  realFs.mkdirSync(nonRegularPath);
  const fifoPath = join(tmpdir(), `non-regular-fifo-${randomUUID()}`);
  if (process.platform !== "win32") execFileSync("mkfifo", [fifoPath]);
  const snapshot = persistRequiredEvidenceSnapshot(LEAD_SESSION_ID, "plan.md", content);
  const collisionPath = join(tmpdir(), snapshot.ref);
  realFs.writeFileSync(collisionPath, "unrelated inline file");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
    currentEvidenceIds: [snapshot.id],
  };
  writeProjectAssignment(runtime, assignment);
  const captured: { accepted: RequestRecord | undefined } = {
    accepted: undefined,
  };
  const getAccepted = (): RequestRecord | undefined => captured.accepted;
  const label = `er-${randomUUID().slice(0, 8)}`;
  const finalPaneId = "pane-" + "p".repeat(1_000);
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
    testPaneId: finalPaneId,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  context.hasUI = true;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.type === "session_info" && entry.name === `Lead · ${branch}`,
      ),
    );
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const nonRegular: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-evidence-non-regular",
          {
            definition: "agent",
            label,
            task: "reject non-regular input",
            files: [nonRegularPath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        captured.accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(nonRegular.details.ok, false);
    if (process.platform !== "win32") {
      const fifo: any = await driveResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            "required-evidence-fifo",
            {
              definition: "agent",
              label,
              task: "reject FIFO input",
              files: [fifoPath],
            },
            undefined,
            undefined,
            context,
          ),
        capture,
        async (cap) => {
          captured.accepted = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(fifo.details.ok, false);
    }

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-evidence-reference",
          {
            definition: "agent",
            label,
            task: "use the retained plan",
            files: [largeExplicitPath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        captured.accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(
      result.details.ok,
      false,
      "unretained current attachments must not degrade to path-only delivery",
    );
    assert.match(JSON.stringify(result.details), /per-file inline limit is/);
    assert.equal(
      getAccepted(),
      undefined,
      "failed current delivery must not be advertised as accepted",
    );
    const automatic: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "automatic-reference-fallback",
          {
            definition: "agent",
            label,
            task: "use the current retained plan " + "p".repeat(45_000),
            files: [smallExplicitPath, collisionPath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        captured.accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(automatic.details.ok, true, JSON.stringify(automatic.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(getAccepted());
    assert.equal(getAccepted()!.paneId, finalPaneId);
    assert.match(getAccepted()!.text, /Current evidence — reference-only batch/);
    assert.ok(getAccepted()!.text.includes(`- ${snapshot.ref} — plan.md`));
    assert.ok(getAccepted()!.text.includes(`<file name="${realpathSync(collisionPath)}"`));
    assert.ok(getAccepted()!.text.includes("unrelated inline file"));
    assert.match(getAccepted()!.text, /explicit supporting patch/);
    assert.deepEqual(automatic.details.evidence, {
      currentInline: [],
      explicitInline: [basename(smallExplicitPath), snapshot.ref],
      referenced: [snapshot.ref],
    });
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(collisionPath, { force: true });
    realFs.rmSync(largeExplicitPath, { force: true });
    realFs.rmSync(smallExplicitPath, { force: true });
    realFs.rmSync(nonRegularPath, { recursive: true, force: true });
    if (process.platform !== "win32") realFs.rmSync(fifoPath, { force: true });
    if (previousConfig === undefined) realFs.rmSync(configPath, { force: true });
    else realFs.writeFileSync(configPath, previousConfig);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed project delegation keeps small changed content and deduplicates matching evidence", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-duplicate-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-duplicate-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "plan.md",
    "duplicate plan body",
  );
  const originalRelativePath = `retained-plan-${LEAD_SESSION_ID}.md`;
  const originalPath = join(tmpdir(), originalRelativePath);
  const matchingRelativePath = `matching-plan-${LEAD_SESSION_ID}.md`;
  const matchingPath = join(tmpdir(), matchingRelativePath);
  realFs.writeFileSync(originalPath, "newer plan body");
  realFs.writeFileSync(matchingPath, "duplicate plan body");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const label = `ed-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  context.hasUI = true;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.type === "session_info" && entry.name === `Lead · ${branch}`,
      ),
    );
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-evidence-duplicate",
          {
            definition: "agent",
            label,
            task: "implement plan",
            files: [originalRelativePath, matchingRelativePath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.match(accepted!.text, /newer plan body/);
    assert.match(accepted!.text, /duplicate plan body/);
    assert.match(accepted!.text, /<file name="evidence:plan#\d+" label="plan\.md"/);
    assert.doesNotMatch(accepted!.text, /evidence:plan#\d+ — plan\.md/);
    assert.equal(accepted!.text.match(/duplicate plan body/g)?.length, 1);
    assert.deepEqual(accepted!.inheritedEvidence, [snapshot]);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(originalPath, { force: true });
    realFs.rmSync(matchingPath, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed project delegation keeps changed original-path content alongside retained evidence", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-changed-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-changed-${randomUUID()}`;
  const inheritedContent = `Inherited evidence body ${"i".repeat(75000)}`;
  const currentContent = `Current review evidence ${"c".repeat(75000)}`;
  const originalRelativePath = `retained-plan-${LEAD_SESSION_ID}.md`;
  const originalPath = join(tmpdir(), originalRelativePath);
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    originalRelativePath,
    inheritedContent,
  );
  realFs.writeFileSync(originalPath, currentContent);
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const label = `ec-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  context.hasUI = true;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-evidence-changed-original",
          {
            definition: "agent",
            label,
            task: "implement newer plan",
            files: [originalRelativePath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.ok(
      accepted!.text.includes(
        `<file name="${realpathSync(originalPath)}" bytes="${Buffer.byteLength(currentContent)}">\n${currentContent}\n</file>`,
      ),
      "current explicit evidence must be embedded in full",
    );
    assert.ok(
      accepted!.text.includes(`${snapshot.ref} — ${originalRelativePath}`),
      "inherited required evidence remains available by semantic reference",
    );
    assert.deepEqual(accepted!.inheritedEvidence, [snapshot]);
    assert.equal(readRequiredEvidenceSnapshot(assignment.id, snapshot), inheritedContent);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(originalPath, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed project delegation preserves inherited semantic result identity over an explicit path", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-result-alias-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `result-alias-${randomUUID()}`;
  const canonicalRef = resultRef(randomUUID());
  const artifactPath = resultPath(canonicalRef.slice("result:".length));
  const semanticRef = "result:reviewer#1";
  const inherited = {
    id: randomUUID(),
    name: semanticRef,
    result: { ref: semanticRef, canonicalRef },
  } as const;
  realFs.mkdirSync(resolve(artifactPath, ".."), { recursive: true });
  realFs.writeFileSync(artifactPath, "persisted review evidence");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [inherited],
    currentEvidenceIds: [inherited.id],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const label = `er-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  context.hasUI = true;
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    for (const handler of pi.events.get("agent_start") ?? []) await handler(undefined, context);
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-result-alias",
          {
            definition: "agent",
            label,
            task: "Review this result",
            files: [artifactPath],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.match(accepted!.text, /<file name="result:reviewer#1"/);
    assert.match(accepted!.text, /persisted review evidence/);
    assert.deepEqual(accepted!.inheritedEvidence, [inherited]);
    assert.deepEqual(accepted!.resultBindings, [{ ref: semanticRef, canonicalRef }]);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(artifactPath, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed Lead prepares upgraded evidence while another process holds global authority", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-authority-fast-path-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `fast-path-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(LEAD_SESSION_ID, "plan.md", "current plan");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
  };
  let accepted = 0;
  let starts = 0;
  let published = 0;
  let started!: () => void;
  const startupReached = new Promise<void>((resolve) => (started = resolve));
  const label = `fp-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: () => {
      starts++;
      started();
    },
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  const branchEntries = context.sessionManager.getBranch() as any[];
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (mailboxPath, request) => {
      capture.hook(mailboxPath, request);
      if (request.agentLabel !== label) return undefined;
      assert.ok(readRequest(mailboxPath, request.requestId));
      published++;
      return undefined;
    },
  });
  let authority: Awaited<ReturnType<typeof holdProjectAuthorityInChild>> | undefined;
  const abort = new AbortController();
  let pending: ReturnType<ReturnType<typeof registeredAgentTool>["execute"]> | undefined;
  afterTestCleanup(
    t,
    () => abort.abort(),
    () => authority?.release(),
    () => pending?.catch(() => {}),
    () => pi.events.get("session_shutdown")?.[0](undefined, context),
    () => resetAgentMailbox(startup.mailbox),
    () => removeProjectAssignment(runtime, assignment.repoKey, branch),
    () => realFs.rmSync(snapshot.path, { force: true }),
    () => {
      delete process.env.HERDR_SOCKET_PATH;
    },
  );
  writeProjectAssignment(runtime, assignment);
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  const assignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch },
    timestamp: Date.now(),
    content: `Project assignment for branch\n${assignment.text}`,
  };
  branchEntries.push({
    type: "custom_message",
    customType: assignmentMessage.customType,
    message: assignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: assignmentMessage }, context);
  const { projectAssignmentAuthorityLockPath } = await import("./supervision.ts");
  authority = await holdProjectAuthorityInChild(projectAssignmentAuthorityLockPath());
  pending = driveResponses(
    () =>
      registeredAgentTool(pi, "delegate").execute(
        "global-authority-fast-path",
        { definition: "agent", label, task: "use the current plan" },
        abort.signal,
        undefined,
        context,
      ),
    capture,
    async (cap) => {
      const generation = startup.generation();
      assert.ok(generation);
      await respondToPublished(cap, generation, acceptPublicationTransition);
      accepted++;
    },
  );
  const reachedStartup = await Promise.race([
    startupReached.then(() => true),
    pending.then(() => false),
  ]);
  assert.equal(reachedStartup, true, "delegation failed before Agent startup");
  assert.equal(published, 0, "final publication still requires global authority");
  const settledWhileOccupied = await Promise.race([
    pending.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 75)),
  ]);
  assert.equal(
    settledWhileOccupied,
    false,
    "final publication should wait rather than fail while authority is briefly occupied",
  );
  await authority.release();
  authority = undefined;
  const result = await pending;
  assert.equal(result.details.ok, true, JSON.stringify(result.details));
  await t.waitFor(() => assert.equal(accepted, 1), { timeout: 5_000 });
  assert.equal(starts, 1);
  assert.equal(published, 1);
});

test("managed Lead cancellation during final authority wait publishes and accepts nothing", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-authority-cancel-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `cancel-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "cancel-plan.md",
    "current plan",
  );
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
  };
  let accepted = 0;
  const startupIdentityObserved = testGate();
  let started!: () => void;
  const startupReached = new Promise<void>((resolve) => (started = resolve));
  const label = `cancel-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    onGet: (count) => {
      if (count >= 2) startupIdentityObserved.resolve();
    },
    reportNullSession: false,
    onStart: started,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  let rollbackStopped = false;
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (rollbackStopped && command === "herdr" && args[0] === "agent" && args[1] === "list")
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { agents: [] } }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  const branchEntries = context.sessionManager.getBranch() as any[];
  let published = 0;
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (_mailboxPath, request) => {
      capture.hook(_mailboxPath, request);
      if (request.agentLabel === label) published++;
      return undefined;
    },
  });
  let authority: Awaited<ReturnType<typeof holdProjectAuthorityInChild>> | undefined;
  const abort = new AbortController();
  let pending: ReturnType<ReturnType<typeof registeredAgentTool>["execute"]> | undefined;
  afterTestCleanup(
    t,
    () => {
      rollbackStopped = true;
      abort.abort();
    },
    // Release even if the test detected that cancellation did not settle.
    () => authority?.release(),
    () => pending?.catch(() => {}),
    () => pi.events.get("session_shutdown")?.[0](undefined, context),
    () => resetAgentMailbox(startup.mailbox),
    () => removeProjectAssignment(runtime, assignment.repoKey, branch),
    () => realFs.rmSync(snapshot.path, { force: true }),
    () => {
      delete process.env.HERDR_SOCKET_PATH;
    },
  );
  writeProjectAssignment(runtime, assignment);
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  const assignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch },
    timestamp: Date.now(),
    content: `Project assignment for branch\n${assignment.text}`,
  };
  branchEntries.push({
    type: "custom_message",
    customType: assignmentMessage.customType,
    message: assignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: assignmentMessage }, context);
  authority = await holdProjectAuthorityInChild(projectAssignmentAuthorityLockPath());
  pending = driveResponses(
    () =>
      registeredAgentTool(pi, "delegate").execute(
        "cancel-final-publication",
        { definition: "agent", label, task: "use the current plan" },
        abort.signal,
        undefined,
        context,
      ),
    capture,
    async (cap) => {
      const generation = startup.generation();
      assert.ok(generation);
      await respondToPublished(cap, generation, acceptPublicationTransition);
      accepted++;
    },
  );
  void pending.catch(() => {});
  await observeLifecycleStage(
    "Agent startup before final publication",
    Promise.race([
      startupReached,
      pending.then(() => {
        throw new Error("delegation ended before reaching final publication");
      }),
    ]),
  );
  await observeLifecycleStage(
    "startup identity observation",
    Promise.race([
      startupIdentityObserved.promise,
      pending.then(() => {
        throw new Error("delegation ended before startup identity was observed");
      }),
    ]),
  );
  assert.equal(published, 0);
  const settledWhileOccupied = await Promise.race([
    pending.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 75)),
  ]);
  assert.equal(
    settledWhileOccupied,
    false,
    "final publication must not bypass the held global authority lock",
  );
  rollbackStopped = true;
  abort.abort();
  await observeLifecycleStage(
    "cancelled delegation and startup rollback to settle",
    pending.then(
      () => {},
      () => {},
    ),
  );
  assert.equal(published, 0, "cancelled delegation must not publish a request");
  assert.equal(accepted, 0, "cancelled delegation must not be accepted");
});

test("legacy evidence migration does not overwrite a changed assignment after contention", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-race-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `legacy-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "legacy-plan.md",
    "legacy plan",
  );
  const { ref: _ref, ...legacySnapshot } = snapshot;
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [legacySnapshot],
  };
  const path = projectAssignmentPath(runtime, assignment.repoKey, branch);
  try {
    for (const mode of ["text-change", "removal", "replacement", "evidence-change"] as const) {
      await t.test(mode, async () => {
        writeProjectAssignment(runtime, assignment);
        let authority: Awaited<ReturnType<typeof holdProjectAuthorityInChild>> | undefined =
          await holdProjectAuthorityInChild(projectAssignmentAuthorityLockPath());
        let migrating: ReturnType<typeof migrateProjectAssignmentEvidenceAfter> | undefined;
        try {
          migrating = migrateProjectAssignmentEvidenceAfter(runtime, assignment);
          const replacementId = randomUUID();
          const changed =
            mode === "text-change"
              ? { ...assignment, text: "same ID, changed assignment" }
              : mode === "replacement"
                ? {
                    ...assignment,
                    id: replacementId,
                    requiredEvidence: [{ ...legacySnapshot, sourceAssignmentId: replacementId }],
                  }
                : mode === "evidence-change"
                  ? {
                      ...assignment,
                      requiredEvidence: [{ ...legacySnapshot, name: "changed-plan.md" }],
                    }
                  : undefined;
          if (mode === "removal") realFs.unlinkSync(path);
          else writeFileSync(path, JSON.stringify(changed));

          await authority.release();
          authority = undefined;
          assert.equal(await migrating, undefined);
          assert.deepEqual(readProjectAssignment(runtime, assignment.repoKey, branch), changed);
        } finally {
          try {
            await authority?.release();
          } finally {
            await migrating?.catch(() => {});
          }
        }
      });
    }
  } finally {
    removeProjectAssignment(runtime, assignment.repoKey, branch);
    realFs.rmSync(snapshot.path, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("managed Lead keeps legacy evidence migration authority-locked and recovers after release", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-authority-legacy-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `legacy-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "legacy-plan.md",
    "legacy plan",
  );
  const { ref: _ref, ...legacySnapshot } = snapshot;
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [legacySnapshot],
  };
  let accepted = 0;
  let starts = 0;
  const label = `lg-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: () => starts++,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  const branchEntries = context.sessionManager.getBranch() as any[];
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  let authority: Awaited<ReturnType<typeof holdProjectAuthorityInChild>> | undefined;
  const abort = new AbortController();
  let migrating: ReturnType<ReturnType<typeof registeredAgentTool>["execute"]> | undefined;
  afterTestCleanup(
    t,
    () => abort.abort(),
    () => authority?.release(),
    () => migrating?.catch(() => {}),
    () => pi.events.get("session_shutdown")?.[0](undefined, context),
    () => resetAgentMailbox(startup.mailbox),
    () => removeProjectAssignment(runtime, assignment.repoKey, branch),
    () => realFs.rmSync(snapshot.path, { force: true }),
    () => {
      delete process.env.HERDR_SOCKET_PATH;
    },
  );
  writeProjectAssignment(runtime, {
    ...assignment,
    requiredEvidence: [snapshot],
  });
  for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
  const assignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch },
    timestamp: Date.now(),
    content: `Project assignment for branch\n${assignment.text}`,
  };
  branchEntries.push({
    type: "custom_message",
    customType: assignmentMessage.customType,
    message: assignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: assignmentMessage }, context);
  writeFileSync(
    projectAssignmentPath(runtime, assignment.repoKey, branch),
    JSON.stringify(assignment),
  );
  const legacyEvidence = readProjectAssignment(runtime, assignment.repoKey, branch)
    ?.requiredEvidence?.[0];
  assert.ok(legacyEvidence && !("result" in legacyEvidence));
  assert.equal(
    legacyEvidence.ref,
    undefined,
    "the authority-lock case starts from legacy evidence",
  );
  authority = await holdProjectAuthorityInChild(projectAssignmentAuthorityLockPath());
  migrating = driveResponses(
    () =>
      registeredAgentTool(pi, "delegate").execute(
        "legacy-evidence-contention",
        { definition: "agent", label, task: "use the legacy plan" },
        abort.signal,
        undefined,
        context,
      ),
    capture,
    async (cap) => {
      const generation = startup.generation();
      assert.ok(generation);
      await respondToPublished(cap, generation, acceptPublicationTransition);
      accepted++;
    },
  );
  void migrating.catch(() => {});
  const settledWhileHeld = await Promise.race([
    migrating.then(
      (result: Awaited<typeof migrating>) => ({ settled: true, result }),
      (error: unknown) => ({ settled: true, error: String(error) }),
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 75)),
  ]);
  assert.equal(
    settledWhileHeld,
    false,
    `migration must remain pending while authority is held; observed ${JSON.stringify(settledWhileHeld)}`,
  );
  assert.equal(starts, 0);
  assert.equal(accepted, 0);
  await authority.release();
  authority = undefined;
  const recovered = await migrating;
  assert.equal(recovered.details.ok, true, JSON.stringify(recovered.details));
  await t.waitFor(() => assert.equal(accepted, 1), { timeout: 5_000 });
  assert.equal(starts, 1);
  const recoveredEvidence = readProjectAssignment(runtime, assignment.repoKey, branch)
    ?.requiredEvidence?.[0];
  assert.ok(
    recoveredEvidence && !("result" in recoveredEvidence) && recoveredEvidence.ref,
    "recovery persists the semantic evidence reference",
  );
});

test("managed project delegation rejects cross-process replacement, removal, and same-ID evidence changes", async (t) => {
  for (const mode of ["replacement", "removal", "evidence-change"] as const)
    await t.test(mode, async (t) => exerciseManagedLeadInvalidation(t, mode));
});

async function exerciseManagedLeadInvalidation(
  t: TestContext,
  mode: "replacement" | "removal" | "evidence-change",
) {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-stale-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-stale-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(LEAD_SESSION_ID, "plan.md", "stale plan body");
  const changedSnapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "changed-plan.md",
    "changed plan body",
  );
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
    requiredEvidence: [snapshot],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  let published: RequestRecord | undefined;
  const replacementId = randomUUID();
  const label = `es-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: () => {
      const supervisionModule = pathToFileURL(join(process.cwd(), "extension/supervision.ts"));
      const mutationOutput = execFileSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `import { supervisionRuntime, writeProjectAssignment, removeProjectAssignment } from ${JSON.stringify(supervisionModule.href)}; const runtime = supervisionRuntime(); const [mode, repoKey, branch, raw] = process.argv.slice(1); if (mode === "removal") removeProjectAssignment(runtime, repoKey, branch); else writeProjectAssignment(runtime, JSON.parse(raw));`,
          mode,
          assignment.repoKey,
          assignment.branch,
          JSON.stringify({
            ...assignment,
            ...(mode === "replacement" ? { id: replacementId } : {}),
            requiredEvidence:
              mode === "replacement"
                ? []
                : mode === "evidence-change"
                  ? [changedSnapshot]
                  : assignment.requiredEvidence,
          }),
        ],
        {
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: PI_AGENT_ROOT,
          },
        },
      );
      const current = readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
      if (mode === "removal") assert.equal(current, undefined);
      else if (mode === "replacement") assert.equal(current?.id, replacementId);
      else assert.deepEqual(current?.requiredEvidence, [changedSnapshot]);
      assert.equal(typeof mutationOutput, "string");
    },
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  seedSessionKind(context, "managed", "repo-key", branch);
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: (mailboxPath, request) => {
      capture.hook(mailboxPath, request);
      published = request;
    },
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: `Project assignment for branch\n${assignment.text}`,
    };
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);

    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "required-evidence-stale-authority",
          { definition: "agent", label, task: "use current plan" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.notEqual(result.details.ok, true);
    assert.equal(accepted, undefined, "stale assignment must not be published to the mailbox");
    assert.equal(published, undefined, "no stale request may reach mailbox delivery");
    const current = readProjectAssignment(runtime, "repo-key", branch);
    if (mode === "removal") assert.equal(current, undefined);
    else if (mode === "replacement") assert.equal(current?.id, replacementId);
    else assert.deepEqual(current?.requiredEvidence, [changedSnapshot]);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(snapshot.path, { force: true });
    realFs.rmSync(changedSnapshot.path, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
}

test("unassigned Lead delegation does not receive project evidence implicitly", async (t) => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `ordinary-lead-evidence-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const foreignEvidence = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "other-project.md",
    "unrelated project evidence",
  );
  let accepted: RequestRecord | undefined;
  const label = `ou-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
  });
  const pi = fakePi({ exec: startup.exec });
  const context = fakeContext(pi.entries);
  seedSessionKind(context, "ordinary");
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    for (const retain of [true, false]) {
      const rejected: any = await driveResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            "unassigned-lead-retain",
            {
              definition: "agent",
              label,
              task: "must not launch",
              files: [foreignEvidence.path],
              retain,
            },
            undefined,
            undefined,
            context,
          ),
        capture,
        async (cap) => {
          accepted = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(rejected.details.ok, false);
      assert.match(JSON.stringify(rejected.details), /retain is available only to managed Agents/);
      assert.equal(accepted, undefined);
    }
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "unassigned-lead-delegation",
          { definition: "agent", label, task: "unrelated work" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.doesNotMatch(accepted!.text, /unrelated project evidence/);
    assert.equal(accepted!.projectAssignmentId, undefined);
    assert.equal(accepted!.evidenceAssignmentId, accepted!.requestId);
    assert.equal(accepted!.inheritedEvidence?.length, 0);
    assert.equal(accepted!.localEvidence?.length, 1);
    const task = accepted!.localEvidence![0]!;
    assert.equal(accepted!.taskEvidenceId, task.id);
    assert.ok("path" in task);
    assert.equal(readRequiredEvidenceSnapshot(task.sourceAssignmentId, task), "unrelated work");
    assert.doesNotMatch(accepted!.text, /work-assignment\.md/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(foreignEvidence.path, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("each direct managed Lead turn returns its response", async () => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-zero-agent-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `zero-agent-${randomUUID()}`;
  writeProjectAssignment(runtime, {
    version: 2,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
  });
  const pi = fakePi({
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  const branchEntries: any[] = (context.sessionManager.getBranch as () => any[])();
  const emit = async (name: string, event?: unknown) => {
    if (name === "agent_settled" && !(event as any)?.aborted) {
      const latest = [...branchEntries]
        .reverse()
        .find((entry) => entry.type === "message" && entry.message?.role === "assistant")?.message;
      for (const handler of pi.events.get("turn_end") ?? [])
        await handler(
          latest
            ? {
                outcome: (event as any)?.outcome ?? "completed",
                message: latest,
                messageEntryId: "test-response",
              }
            : {
                outcome: (event as any)?.outcome ?? "completed",
                message: { role: "assistant", content: [] },
                messageEntryId: "test-response",
              },
          context,
        );
      for (const handler of pi.events.get("agent_before_settle") ?? [])
        await handler({ outcome: (event as any)?.outcome ?? "completed" }, context);
    }
    for (const handler of pi.events.get(name) ?? [])
      await handler(name === "agent_settled" ? (event ?? { aborted: false }) : event, context);
  };
  registerExtension!(pi.pi as never);
  try {
    seedSessionKind(context, "managed", "repo-key", branch);
    await emit("session_start");
    const assignmentMessage = {
      customType: "pi-herdsman-project_assignment",
      details: { id: LEAD_SESSION_ID, branch },
      timestamp: Date.now(),
      content: "Project assignment for branch\nImplement the assigned project",
    };
    branchEntries.push({
      type: "custom_message",
      customType: assignmentMessage.customType,
      message: assignmentMessage,
    });
    await emit("message_start", { message: assignmentMessage });
    assert.ok(
      pi.entries.some(
        (entry: any) => entry.type === "session_info" && entry.name === `Lead · ${branch}`,
      ),
    );
    await emit("agent_start");
    branchEntries.push({
      type: "message",
      message: {
        role: "assistant",
        timestamp: Date.now(),
        content: [{ type: "text", text: "The assigned work is complete." }],
      },
    });
    await emit("agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 25));
    const [response] = listProjectMessages(runtime, "repo-key", branch);
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 1);
    assert.equal(response.text, "The assigned work is complete.");

    const acknowledgement = {
      customType: "pi-herdsman-manager_message",
      details: { id: randomUUID() },
      timestamp: Date.now(),
      content: "Acknowledged; thank you.",
    };
    branchEntries.push({
      type: "custom_message",
      customType: acknowledgement.customType,
      message: acknowledgement,
    });
    await emit("message_start", { message: acknowledgement });
    await emit("agent_start");
    branchEntries.push({
      type: "message",
      message: {
        role: "assistant",
        timestamp: Date.now(),
        content: [{ type: "text", text: "You're welcome." }],
      },
    });
    await emit("agent_settled");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      listProjectMessages(runtime, "repo-key", branch).length,
      2,
      "a later direct turn produces another handoff",
    );
    assert.equal(listProjectMessages(runtime, "repo-key", branch)[1].text, "You're welcome.");

    await emit("agent_start");
    branchEntries.push({
      type: "message",
      message: {
        role: "assistant",
        timestamp: Date.now(),
        content: [{ type: "text", text: "partial cancelled response" }],
      },
    });
    await emit("agent_settled", { aborted: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 3);
    assert.equal(
      listProjectMessages(runtime, "repo-key", branch)[2].text,
      "Lead execution was cancelled before a completed response.",
    );
    assert.equal(
      listProjectAssignments(runtime, "repo-key").some(
        (assignment) => assignment.id === LEAD_SESSION_ID,
      ),
      true,
    );

    await emit("agent_start");
    branchEntries.push({
      type: "message",
      message: { role: "assistant", content: [] },
    });
    await emit("agent_settled", { aborted: false, outcome: "error" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 4);
    assert.match(
      listProjectMessages(runtime, "repo-key", branch)[3].text,
      /^Lead model execution failed before completion\./,
    );
    assert.equal(
      listProjectAssignments(runtime, "repo-key").some(
        (assignment) => assignment.id === LEAD_SESSION_ID,
      ),
      true,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, "repo-key", branch);
    rmSync(projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"), {
      recursive: true,
      force: true,
    });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("legacy project evidence gets a durable ref before resume and keeps it across reloads", () => {
  setLeadEnvironment();
  const socket = join(tmpdir(), `project-evidence-migration-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `evidence-${randomUUID()}`;
  const snapshot = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "accepted-plan.md",
    "keep the accepted plan",
  );
  const { ref: _ref, ...legacySnapshot } = snapshot;
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    text: "assigned task",
    requiredEvidence: [legacySnapshot],
  };
  try {
    writeProjectAssignment(runtime, assignment);
    const path = projectAssignmentPath(runtime, "repo-key", branch);
    // Simulate a durable pre-ref assignment created by an earlier version.
    realFs.writeFileSync(path, `${JSON.stringify(assignment)}\n`);
    const upgraded = migrateProjectAssignmentEvidence(runtime, "repo-key", branch)!;
    const upgradedEvidence = upgraded.requiredEvidence![0]!;
    assert.ok(!("result" in upgradedEvidence));
    assert.ok(upgradedEvidence.ref);
    assert.match(upgradedEvidence.ref, /^evidence:accepted-plan#[1-9][0-9]*$/);
    assert.equal(upgradedEvidence.id, snapshot.id);
    assert.equal(upgradedEvidence.sourceAssignmentId, LEAD_SESSION_ID);
    assert.equal(upgradedEvidence.path, snapshot.path);
    assert.equal(upgradedEvidence.sha256, snapshot.sha256);
    assert.deepEqual(readProjectAssignment(runtime, "repo-key", branch), upgraded);
    assert.deepEqual(migrateProjectAssignmentEvidence(runtime, "repo-key", branch), upgraded);
    assert.deepEqual(readProjectAssignment(runtime, "repo-key", branch), upgraded);
  } finally {
    removeProjectAssignment(runtime, "repo-key", branch);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("assigned project handoff remains pending when assignment resolution is locked", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const socket = join(tmpdir(), `project-handoff-race-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `handoff-race-${randomUUID()}`;
  writeProjectAssignment(runtime, {
    version: 2,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Implement the assigned project",
  });
  const label = `handoff-race-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
  });
  const entries: SessionEntry[] = [];
  const appendEntry = (customType: string, data: unknown) => {
    entries.push({
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      type: "custom",
      customType,
      data,
    });
  };
  appendEntry("pi-herdsman-session-kind", {
    version: 1,
    sessionId: LEAD_SESSION_ID,
    kind: "managed",
    repoKey: "repo-key",
    branch,
  });
  const pi = fakePi({
    entries,
    exec: async (command: string, args: string[]) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args);
    },
  });
  pi.pi.appendEntry = appendEntry;
  const context = fakeContext(entries);
  context.cwd = tmpdir();
  context.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  context.sessionManager.getEntries = () => entries;
  appendEntry("pi-herdsman-role", {
    sessionId: LEAD_SESSION_ID,
    role: "lead",
    leadTools: ["read"],
  });
  const assignmentMessage = {
    type: "custom_message",
    id: randomUUID(),
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: "pi-herdsman-project_assignment",
    content: `Project assignment for branch\nImplement the assigned project`,
    display: true,
    details: { id: LEAD_SESSION_ID, branch },
  };
  context.hasUI = true;
  let widget: any;
  context.ui.setWidget = (_key, content) => {
    if (typeof content === "function")
      widget = content(
        { requestRender: () => {} } as any,
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        } as any,
      );
  };
  const emit = async (name: string) => {
    if (name === "agent_settled") {
      for (const handler of pi.events.get("turn_end") ?? [])
        await handler(
          {
            outcome: "completed",
            message: { role: "assistant", content: [] },
            messageEntryId: "test-response",
          },
          context,
        );
      for (const handler of pi.events.get("agent_before_settle") ?? [])
        await handler({ outcome: "completed" }, context);
    }
    for (const handler of pi.events.get(name) ?? [])
      await handler(name === "agent_settled" ? { aborted: false } : undefined, context);
  };
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    await emit("session_start");
    for (const handler of pi.events.get("message_start") ?? [])
      await handler({ message: assignmentMessage }, context);
    await assertManagedLeadRole(pi, context);
    await emit("agent_start");
    const delegated: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "project-handoff-race",
          { definition: "agent", label, task: "resolve project assignment" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
    await t.waitFor(() => assert.match(widget.render(120).join("\n"), /● 1/));
    resetAgentMailbox(startup.mailbox);

    const releaseResolutionLock = claimProcessLock(
      `${projectAssignmentPath(runtime, "repo-key", branch)}.lock`,
      { name: "test project assignment resolution" },
    );
    try {
      await emit("agent_settled");
      assert.equal(
        pi.entries.filter(
          (entry: any) =>
            entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
        ).length,
        0,
        "required assigned handoff failure keeps the herd pending",
      );
      assert.ok(
        pi.entries.some(
          (entry: any) =>
            entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "report_pending",
        ),
        "the project handoff remains recoverable",
      );
      assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 0);
      // Contention is fail-fast: settling cannot leave a publication retry
      // waiting to recreate messages after assignment resolution.
      removeProjectAssignment(runtime, "repo-key", branch);
      rmSync(projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"), {
        recursive: true,
        force: true,
      });
      releaseResolutionLock();
    } finally {
      releaseResolutionLock();
    }
    assert.equal(listProjectAssignments(runtime, "repo-key").length, 0);
    assert.equal(listProjectMessages(runtime, "repo-key", branch).length, 0);
    assert.equal(
      realFs.existsSync(
        projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"),
      ),
      false,
      "publication must not recreate a message directory after resolution",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    rmSync(projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"), {
      recursive: true,
      force: true,
    });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("replacement Manager wakes once for exact-assignment failure backlog only", async (t) => {
  setLeadEnvironment();
  const repoKey = realpathSync(process.cwd());
  process.env.HERDR_PANE_ID = "root-pane";
  process.env.HERDR_TAB_ID = "root-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `manager-failure-backlog-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  const branch = `manager-failure-${randomUUID()}`;
  const leadId = randomUUID();
  writeProjectAssignment(runtime, {
    version: 2,
    id: leadId,
    repoKey,
    branch,
    text: "current assignment",
  });
  const oldTimestamp = Date.now() - 10_000;
  const failure = {
    version: 2 as const,
    id: randomUUID(),
    repoKey,
    branch,
    fromSessionId: leadId,
    text: "Lead execution failed; inspect before resuming.",
    kind: "execution_failure" as const,
    createdAt: oldTimestamp,
  };
  const corrupt = {
    ...failure,
    id: randomUUID(),
    text: "x".repeat(29_764),
    createdAt: oldTimestamp - 1,
  };
  writeProjectMessage(corrupt, runtime);
  writeFileSync(
    `${projectAssignmentPath(runtime, repoKey, branch).replace(/\.json$/, ".messages")}/${corrupt.id}.json.body`,
    "corrupt overflow payload",
  );
  writeProjectMessage(failure, runtime);

  const managerSessionFile = join(tmpdir(), `pi-herdsman-manager-${randomUUID()}.jsonl`);
  const managerAgent: any = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: managerSessionFile,
    },
    pane_id: "root-pane",
    tab_id: "root-tab",
    workspace_id: WORKSPACE,
  };
  const exec = async (command: string, args: string[]) => {
    if (command === "git") return { stdout: repoKey, stderr: "", code: 0 };
    let result: unknown = {};
    if (args[0] === "workspace" && args[1] === "get")
      result = { workspace: { workspace_id: WORKSPACE, worktree: null } };
    else if (args[0] === "worktree" && args[1] === "list")
      result = {
        source: {
          repo_key: repoKey,
          repo_name: "project",
          source_workspace_id: WORKSPACE,
        },
        worktrees: [],
      };
    else if (isAgentList(args)) result = { agents: [managerAgent] };
    else if (args[0] === "agent" && args[1] === "get") result = { agent: managerAgent };
    else if (isApiSnapshot(args))
      result = {
        snapshot: { agents: [managerAgent], panes: [], workspaces: [] },
      };
    return {
      stdout: JSON.stringify({ id: AGENT_ID, result }),
      stderr: "",
      code: 0,
    };
  };
  const pi = fakePi({ exec, persistMessages: true });
  registerExtension!(pi.pi as never);
  const ctx = fakeContext(pi.entries) as any;
  seedSessionKind(ctx, "ordinary");
  ctx.sessionManager = {
    ...ctx.sessionManager,
    getSessionFile: () => managerSessionFile,
  };
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    await pi.commandOptions.get("manager").handler("", ctx);
    const canonicalRepoKey = realpathSync.native(repoKey);
    const manager = readManagerDescriptor(runtime, canonicalRepoKey)!;
    assert.ok(manager.createdAt > failure.createdAt);
    assert.ok(realFs.existsSync(managerDescriptorPath(canonicalRepoKey)));

    const deliveries = (id: string) =>
      pi.sentMessageCalls.filter(({ message }: any) => message?.details?.id === id);
    await t.waitFor(() => assert.equal(deliveries(failure.id).length, 1));
    assert.equal(deliveries(corrupt.id).length, 0, "a corrupt overflow candidate is not delivered");
    assert.ok(
      listProjectMessageHeaders(runtime, repoKey, branch).some(
        (message) => message.id === corrupt.id,
      ),
      "the corrupt candidate remains pending while the valid message delivers",
    );
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_state_error" &&
          String(entry.data?.error ?? "").includes(corrupt.id),
      ),
      "the corrupt candidate is reported as a durable state error",
    );
    assert.equal(
      (deliveries(failure.id)[0].options as any).triggerTurn,
      true,
      "an actionable failure predating this Manager wakes it",
    );
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(deliveries(failure.id).length, 1, "receipt prevents a second wake");

    const progress = {
      ...failure,
      id: randomUUID(),
      text: "ordinary historical progress",
      kind: undefined,
    };
    writeProjectMessage(progress, runtime);
    await t.waitFor(() => assert.equal(deliveries(progress.id).length, 1));
    assert.equal(
      (deliveries(progress.id)[0].options as any).triggerTurn,
      false,
      "ordinary historical progress does not wake the replacement Manager",
    );

    const activeFailure = {
      ...failure,
      id: randomUUID(),
      text: "failure arrived during active Manager work",
      // Keep this current-generation failure distinct from the prior backlog fixture.
      createdAt: Date.now(),
    };
    writeProjectMessage(activeFailure, runtime);
    assert.equal(
      ctx.sessionManager.getSessionId(),
      manager.piSessionId,
      "the active transcript is the exact authorized Manager session",
    );
    ctx.isIdle = () => false;
    const customStartup = {
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "pi-herdsman-project_message",
        content: "Project coordination message",
        display: true,
        timestamp: Date.now(),
      },
      systemPrompt: "base",
      systemPromptOptions: {
        cwd: ctx.cwd,
        selectedTools: [],
        hiddenTools: [],
        toolSnippets: {},
        toolGuidelines: {},
        promptGuidelines: [],
        appendSystemPrompt: "",
        sections: {},
        contextFiles: [],
        skills: [],
      } satisfies NormalizedBuildSystemPromptOptions,
    } satisfies BeforeAgentStartEvent;
    for (const handler of pi.events.get("before_agent_start") ?? [])
      await handler(customStartup, ctx);
    assert.equal(deliveries(activeFailure.id).length, 0);
    assert.deepEqual(
      listProjectMessageHeaders(runtime, repoKey, branch).map(({ id }) => id),
      [corrupt.id, activeFailure.id],
      "busy custom startup preserves the authorized durable message",
    );
    assert.ok(
      "pi_herdsman_role" in customStartup.systemPromptOptions.sections &&
        customStartup.systemPromptOptions.sections.pi_herdsman_role,
      "custom startup applies the Manager role projection",
    );

    ctx.isIdle = () => true;
    await pi.events.get("agent_settled")![0]({ aborted: false }, ctx);
    await t.waitFor(() => assert.equal(deliveries(activeFailure.id).length, 1));
    assert.equal((deliveries(activeFailure.id)[0].options as any).triggerTurn, true);
    const [activeDelivery] = deliveries(activeFailure.id);
    assert.equal(
      (activeDelivery.message as any).details.fromSessionId,
      leadId,
      "receipt identifies the authorized assigned Lead",
    );
    assert.equal(
      pi.entries.filter(
        (entry: any) =>
          entry.customType === "pi-herdsman-project_message" &&
          entry.details?.id === activeFailure.id &&
          entry.details?.fromSessionId === leadId,
      ).length,
      1,
      "the exact owner transcript contains one delivery receipt",
    );
    assert.equal(
      listProjectMessageHeaders(runtime, repoKey, branch).some(({ id }) => id === activeFailure.id),
      false,
      "receipt-backed delivery consumes the durable message",
    );
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(deliveries(activeFailure.id).length, 1);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, "repo-key", branch);
    rmSync(projectAssignmentPath(runtime, "repo-key", branch).replace(/\.json$/, ".messages"), {
      recursive: true,
      force: true,
    });
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("Manager read_evidence reads only retained project evidence", async () => {
  setLeadEnvironment();
  const repoKey = realpathSync(process.cwd());
  process.env.HERDR_PANE_ID = "root-pane";
  process.env.HERDR_TAB_ID = "root-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `manager-evidence-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  const branch = `manager-evidence-${randomUUID()}`;
  const managerSessionFile = join(tmpdir(), `pi-herdsman-manager-${randomUUID()}.jsonl`);
  const assignmentId = randomUUID();
  const retained = persistRequiredEvidenceSnapshot(
    assignmentId,
    "retained.txt",
    "retained evidence",
  );
  const unreferenced = persistRequiredEvidenceSnapshot(
    assignmentId,
    "unreferenced.txt",
    "must not be disclosed",
  );
  writeProjectAssignment(runtime, {
    version: 2,
    id: assignmentId,
    repoKey,
    branch,
    text: "current assignment",
    requiredEvidence: [retained],
  });
  const managerAgent: any = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: managerSessionFile,
    },
    pane_id: "root-pane",
    tab_id: "root-tab",
    workspace_id: WORKSPACE,
  };
  const exec = async (command: string, args: string[]) => {
    if (command === "git") return { stdout: repoKey, stderr: "", code: 0 };
    let result: unknown = {};
    if (args[0] === "workspace" && args[1] === "get")
      result = { workspace: { workspace_id: WORKSPACE, worktree: null } };
    else if (args[0] === "worktree" && args[1] === "list")
      result = {
        source: {
          repo_key: repoKey,
          repo_name: "project",
          source_workspace_id: WORKSPACE,
        },
        worktrees: [],
      };
    else if (isAgentList(args)) result = { agents: [managerAgent] };
    else if (args[0] === "agent" && args[1] === "get") result = { agent: managerAgent };
    else if (isApiSnapshot(args))
      result = {
        snapshot: { agents: [managerAgent], panes: [], workspaces: [] },
      };
    return {
      stdout: JSON.stringify({ id: AGENT_ID, result }),
      stderr: "",
      code: 0,
    };
  };
  const pi = fakePi({
    exec,
    persistMessages: true,
    allTools: [{ name: "read_evidence" }],
  });
  registerExtension!(pi.pi as never);
  const ctx = fakeContext(pi.entries) as any;
  seedSessionKind(ctx, "ordinary");
  ctx.sessionManager = {
    ...ctx.sessionManager,
    getSessionFile: () => managerSessionFile,
  };
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    await pi.commandOptions.get("manager").handler("", ctx);
    const reader = pi.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader);
    const allowed = await reader.execute(
      "retained",
      { ref: retained.ref },
      undefined,
      undefined,
      ctx,
    );
    assert.match(JSON.stringify(allowed), /retained evidence/);
    const before = JSON.stringify(readProjectAssignment(runtime, repoKey, branch));
    await assert.rejects(
      reader.execute("unreferenced", { ref: unreferenced.ref }, undefined, undefined, ctx),
      /Evidence reference unavailable or invalid/,
    );
    assert.equal(
      JSON.stringify(readProjectAssignment(runtime, repoKey, branch)),
      before,
      "denial does not rewrite assignment metadata",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, repoKey, branch);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("Manager read_evidence follows retained evidence in a saved child session", async () => {
  setLeadEnvironment();
  const repoKey = realpathSync(process.cwd());
  process.env.HERDR_PANE_ID = "root-pane";
  process.env.HERDR_TAB_ID = "root-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `manager-nested-evidence-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  const branch = `manager-nested-evidence-${randomUUID()}`;
  const managerSessionFile = join(tmpdir(), `pi-herdsman-manager-${randomUUID()}.jsonl`);
  const leadSessionFile = join(tmpdir(), `pi-herdsman-lead-${randomUUID()}.jsonl`);
  const childSessionFile = join(tmpdir(), `pi-herdsman-child-${randomUUID()}.jsonl`);
  const childSessionId = randomUUID();
  const childLabel = `evidence-child-${randomUUID().slice(0, 8)}`;
  const childDefinition = "scout";
  const assignmentId = randomUUID();
  const requestId = randomUUID();
  const runId = randomUUID();
  const retained = persistRequiredEvidenceSnapshot(
    requestId,
    "nested-retained.txt",
    "nested retained evidence",
  );
  const assignmentEvidence = persistRequiredEvidenceSnapshot(
    assignmentId,
    "assignment.txt",
    "assignment evidence",
  );
  const resultAgentLabel = `reviewer-${randomUUID().slice(0, 8)}`;
  const publishedResultRef = `result:${resultAgentLabel}#1`;
  const canonicalResultRef = resultRef(randomUUID());
  const resultArtifactPath = resultPath(canonicalResultRef.slice("result:".length));
  realFs.mkdirSync(dirname(resultArtifactPath), { recursive: true });
  realFs.writeFileSync(resultArtifactPath, "published Lead result");
  publishScopedResult(resultAgentLabel, 1, canonicalResultRef, assignmentId);
  writeProjectAssignment(runtime, {
    version: 2,
    id: assignmentId,
    piSessionFile: leadSessionFile,
    repoKey,
    branch,
    text: "current assignment",
    requiredEvidence: [
      assignmentEvidence,
      {
        id: randomUUID(),
        name: publishedResultRef,
        result: { ref: publishedResultRef, canonicalRef: canonicalResultRef },
      },
    ],
  });
  const managerAgent: any = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: managerSessionFile,
    },
    pane_id: "root-pane",
    tab_id: "root-tab",
    workspace_id: WORKSPACE,
  };
  const exec = async (command: string, args: string[]) => {
    if (command === "git") return { stdout: repoKey, stderr: "", code: 0 };
    let result: unknown = {};
    if (args[0] === "workspace" && args[1] === "get")
      result = { workspace: { workspace_id: WORKSPACE, worktree: null } };
    else if (args[0] === "worktree" && args[1] === "list")
      result = {
        source: {
          repo_key: repoKey,
          repo_name: "project",
          source_workspace_id: WORKSPACE,
        },
        worktrees: [],
      };
    else if (isAgentList(args)) result = { agents: [managerAgent] };
    else if (args[0] === "agent" && args[1] === "get") result = { agent: managerAgent };
    else if (isApiSnapshot(args))
      result = {
        snapshot: { agents: [managerAgent], panes: [], workspaces: [] },
      };
    return {
      stdout: JSON.stringify({ id: AGENT_ID, result }),
      stderr: "",
      code: 0,
    };
  };
  const pi = fakePi({
    exec,
    persistMessages: true,
    allTools: [{ name: "read_evidence" }],
  });
  registerExtension!(pi.pi as never);
  const ctx = fakeContext(pi.entries) as any;
  seedSessionKind(ctx, "ordinary");
  ctx.sessionManager = {
    ...ctx.sessionManager,
    getSessionFile: () => managerSessionFile,
  };
  const childEntries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: childSessionId,
        definition: childDefinition,
        label: childLabel,
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-agent-required-evidence",
      data: {
        version: 1,
        sessionId: childSessionId,
        requestId,
        runId,
        ownerSessionId: assignmentId,
        workspaceId: WORKSPACE,
        agentLabel: childLabel,
        paneId: "child-pane",
        projectAssignmentId: assignmentId,
        evidenceAssignmentId: requestId,
        inheritedEvidence: [],
        localEvidence: [retained],
      },
    },
  ];
  writeValidPiSessionFile({
    id: childSessionId,
    path: childSessionFile,
    cwd: repoKey,
    entries: childEntries,
  });
  nativeSessions.set(childSessionId, {
    id: childSessionId,
    path: childSessionFile,
    cwd: repoKey,
    entries: childEntries,
  });
  const managerOwnerId = assignmentId;
  const childResultEdge = {
    type: "custom",
    customType: "pi-herdsman-agent-result",
    details: {
      ownerSessionId: managerOwnerId,
      piSessionId: childSessionId,
      piSessionFile: childSessionFile,
      runId,
      requestId,
      agentLabel: childLabel,
      agentDefinition: childDefinition,
      workspaceId: WORKSPACE,
      paneId: "child-pane",
      status: "completed",
    },
  };
  const leadEntries = [childResultEdge];
  writeValidPiSessionFile({
    id: assignmentId,
    path: leadSessionFile,
    cwd: repoKey,
    entries: leadEntries,
  });
  nativeSessions.set(assignmentId, {
    id: assignmentId,
    path: leadSessionFile,
    cwd: repoKey,
    entries: leadEntries,
  });
  const leadBranch = leadEntries as any[];
  const childEvidence = childEntries[1]!.data as Record<string, any>;
  assert.equal(childEvidence.projectAssignmentId, assignmentId);
  assert.equal(childEvidence.evidenceAssignmentId, requestId);
  assert.equal(childEvidence.localEvidence[0].sourceAssignmentId, requestId);
  assert.ok(
    leadBranch.includes(childResultEdge),
    "child result edge is in the assigned Lead's branch",
  );
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    await pi.commandOptions.get("manager").handler("", ctx);
    const reader = pi.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader);
    const allowed = await reader.execute(
      "nested retained",
      { ref: retained.ref },
      undefined,
      undefined,
      ctx,
    );
    assert.match(JSON.stringify(allowed), /nested retained evidence/);

    const unavailableChildEdge = {
      type: "custom",
      customType: "pi-herdsman-agent-result",
      details: {
        ownerSessionId: assignmentId,
        piSessionId: randomUUID(),
        piSessionFile: join(tmpdir(), `missing-agent-${randomUUID()}.jsonl`),
        runId: randomUUID(),
        requestId: randomUUID(),
        agentLabel: `missing-${randomUUID().slice(0, 8)}`,
        agentDefinition: "scout",
        workspaceId: WORKSPACE,
        paneId: "missing-pane",
        status: "completed",
      },
    };
    leadBranch.push(unavailableChildEdge);
    const retainedWithUnavailableSibling = await reader.execute(
      "nested retained with unavailable sibling",
      { ref: retained.ref },
      undefined,
      undefined,
      ctx,
    );
    assert.match(JSON.stringify(retainedWithUnavailableSibling), /nested retained evidence/);
    const published = await reader.execute(
      "published result only",
      { ref: publishedResultRef },
      undefined,
      undefined,
      ctx,
    );
    assert.match(JSON.stringify(published), /published Lead result/);

    const reservations = () => {
      const root = join(herdsmanDataRoot(), "evidence-ref-reservations");
      const files: [string, string][] = [];
      const visit = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) visit(path);
          else if (entry.isFile())
            files.push([path.slice(root.length), readFileSync(path, "utf8")]);
        }
      };
      try {
        visit(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return files.sort(([a], [b]) => a.localeCompare(b));
    };
    const localEvidenceRecord = childEntries[1]!.data as Record<string, any>;
    const legacy = { ...retained, id: randomUUID() };
    delete (legacy as any).ref;
    const deniedAttempts = [
      {
        label: "legacy evidence without a prior semantic reservation",
        ref: retained.ref,
        localEvidence: [legacy],
        edge: {},
      },
      {
        label: "stale ancestry edge",
        ref: retained.ref,
        localEvidence: [retained],
        edge: { runId: randomUUID() },
      },
      {
        label: "conflicting ancestry owner",
        ref: retained.ref,
        localEvidence: [retained],
        edge: { ownerSessionId: randomUUID() },
      },
      {
        label: "missing ownership edge",
        ref: retained.ref,
        localEvidence: [retained],
        missingEdge: true,
      },
    ];
    for (const attempt of deniedAttempts) {
      localEvidenceRecord.localEvidence = attempt.localEvidence;
      writeValidPiSessionFile({
        id: childSessionId,
        path: childSessionFile,
        cwd: repoKey,
        entries: childEntries,
      });
      nativeSessions.get(childSessionId)!.entries = childEntries;
      const edgeIndex = leadBranch.indexOf(childResultEdge);
      if (attempt.missingEdge) leadBranch.splice(edgeIndex, 1);
      else {
        childResultEdge.details = {
          ...childResultEdge.details,
          ...attempt.edge,
        };
        if (!leadBranch.includes(childResultEdge)) leadBranch.push(childResultEdge);
      }
      const before = JSON.stringify({
        managerEntries: pi.entries,
        leadBranch,
        childEntries,
        childSession: readFileSync(childSessionFile, "utf8"),
        reservations: reservations(),
      });
      await assert.rejects(
        reader.execute(attempt.label, { ref: attempt.ref }, undefined, undefined, ctx),
        /Evidence reference unavailable or invalid/,
        attempt.label,
      );
      assert.equal(
        JSON.stringify({
          managerEntries: pi.entries,
          leadBranch,
          childEntries,
          childSession: readFileSync(childSessionFile, "utf8"),
          reservations: reservations(),
        }),
        before,
        `${attempt.label}: denial does not write sessions or allocate reservations`,
      );
      childResultEdge.details = {
        ownerSessionId: managerOwnerId,
        piSessionId: childSessionId,
        piSessionFile: childSessionFile,
        runId,
        requestId,
        agentLabel: childLabel,
        agentDefinition: childDefinition,
        workspaceId: WORKSPACE,
        paneId: "child-pane",
        status: "completed",
      };
      if (!leadBranch.includes(childResultEdge)) leadBranch.splice(edgeIndex, 0, childResultEdge);
      localEvidenceRecord.localEvidence = [retained];
    }
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, repoKey, branch);
    nativeSessions.delete(childSessionId);
    realFs.rmSync(childSessionFile, { force: true });
    nativeSessions.delete(assignmentId);
    realFs.rmSync(leadSessionFile, { force: true });
    realFs.rmSync(resultArtifactPath, { force: true });
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", resultAgentLabel, "1"), {
      force: true,
    });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("recovery cleanup keeps an idle restored herd open when failure reporting is unavailable", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `recovered-completed-${randomUUID()}.sock`);
  const startedAt = 1_700_000_000_000;
  const requestId = randomUUID();
  const label = `recovered-completed-${randomUUID().slice(0, 8)}`;
  const identity = {
    paneId: "startup-pane",
    tabId: "startup-tab",
    piSessionId: DEFAULT_PI_SESSION_ID,
    piSessionFile: "/tmp/registered-agent.jsonl",
  };
  const state = {
    ...managedState(label, requestId, identity),
    activeRequestId: undefined,
    completedRequestId: requestId,
  };
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
  });
  let processInfoCount = 0;
  const execWithSettlement = async (command: string, args: string[], options?: any) => {
    if (command === "herdr" && args[0] === "pane" && args[1] === "process-info") {
      processInfoCount++;
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            process_info: {
              pane_id: "startup-pane",
              shell_pid: 123,
              foreground_process_group_id: 123,
              foreground_processes:
                processInfoCount === 1
                  ? [
                      { pid: 123, argv0: "/bin/zsh" },
                      { pid: 999, argv0: "/usr/local/bin/pi" },
                    ]
                  : [{ pid: 123, argv0: "/bin/zsh" }],
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    }
    return startup.exec(command, args, options);
  };
  resetAgentMailbox(startup.mailbox);
  writeAgentState(startup.mailbox, state);
  writeResult(startup.mailbox, {
    version: 5,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "already delivered",
    completedAt: startedAt + 1,
  });
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: { phase: "started", sessionId: LEAD_SESSION_ID, startedAt },
    },
    {
      type: "custom",
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(state, requestId),
    },
  ];
  const pi = fakePi({ entries, exec: execWithSettlement });
  const context = fakeContext(entries);
  const herdEntries = () =>
    entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run") as any[];
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const finished = herdEntries().filter((entry) => entry.data?.phase === "finished");
    assert.equal(finished.length, 0);
    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "report_pending"),
      false,
      "mailbox cleanup without Lead execution evidence creates no failure report",
    );
    assert.equal(readAgentState(startup.mailbox), undefined);
    assert.equal(readResult(startup.mailbox, requestId), undefined);
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-result").length,
      0,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("Lead delegation holds the shared lifecycle lock through gated startup", async (t) => {
  const fixture = createStagedAssignmentFixture(t, "agent");
  seedLeadRole(fixture.context);
  let starting: Promise<any> | undefined;
  // The fixture's single ordered finalizer owns cancellation, gate
  // release, shutdown, join, and reset for this scenario.
  await fixture.sessionStart;
  fixture.context.ui.notify = () => {};
  await observeLifecycleStage("initial status request", fixture.initialStatusReached);
  starting = registeredAgentTool(fixture.pi, "delegate").execute(
    "id",
    { definition: "agent", task: "hold stop while startup is unresolved" },
    fixture.signal,
    undefined,
    fixture.context,
  );
  fixture.trackOperation(starting!);
  const reached = (gate: Promise<void>, name: string) =>
    observeLifecycleStage(
      name,
      Promise.race([
        gate,
        starting!.then((result) => {
          throw new Error(`delegation settled before ${name}: ${JSON.stringify(result.details)}`);
        }),
      ]),
    );
  await reached(fixture.startReached, "Agent start");
  let busy: unknown;
  try {
    const release = claimProcessLock(delegationLockPathForTest(WORKSPACE, LEAD_SESSION_ID), {
      name: "test delegation lifecycle",
    });
    release();
  } catch (error) {
    busy = error;
  }
  assert.match(String(busy), /delegation lifecycle is in progress/i);
  fixture.releaseInitialStatus();
  assert.equal(readAgentState(fixture.mailbox), undefined);
  fixture.widgetValue.render(160);
  fixture.releaseStart();
  await reached(fixture.preSubmitValidationReached, "pre-submit validation");
  fixture.releasePreSubmitValidation();
  await reached(fixture.requestReached, "request observation");
  fixture.releaseAcknowledgement();
  const result = await starting;
  assert.equal(result.details.ok, true, JSON.stringify(result.details));

  const release = claimProcessLock(delegationLockPathForTest(WORKSPACE, LEAD_SESSION_ID), {
    name: "test delegation lifecycle",
  });
  release();
});

test("completed and mismatched herd history does not resurrect", async () => {
  for (const history of [
    [
      {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt: 1_000,
      },
      {
        phase: "finished",
        sessionId: LEAD_SESSION_ID,
        startedAt: 1_000,
        completedAt: 2_000,
      },
    ],
    [
      {
        phase: "started",
        sessionId: "other-session",
        startedAt: 1_000,
      },
    ],
  ]) {
    setLeadEnvironment();
    const entries = history.map((data) => ({
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data,
    }));
    const pi = fakePi({ entries });
    const context = fakeContext(entries);
    registerExtension!(pi.pi as never);
    try {
      for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
      for (const handler of pi.events.get("agent_settled") ?? [])
        await handler({ aborted: false }, context);
      assert.equal(
        entries.filter(
          (entry: any) =>
            entry.customType === "pi-herdsman-herd-run" && entry.data?.phase === "finished",
        ).length,
        history.filter((data) => data.phase === "finished").length,
      );
    } finally {
      pi.events.get("session_shutdown")?.[0]();
    }
  }
});

test("restored herd waits for direct durable cleanup before finishing", async (t) => {
  setLeadEnvironment();
  const label = `recovered-herd-${randomUUID().slice(0, 8)}`;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  let failRecoverySnapshot = true;
  const herdReportId = randomUUID();
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "started",
        sessionId: LEAD_SESSION_ID,
        startedAt: 1_000,
        reportId: herdReportId,
      },
    },
    {
      type: "message",
      id: "verified-lead-response",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Verified checkpoint" }],
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-herd-run",
      data: {
        phase: "lead_settled",
        sessionId: LEAD_SESSION_ID,
        reportId: herdReportId,
        responseEntryId: "verified-lead-response",
      },
    },
  ];
  const state = managedState(label);
  resetAgentMailbox(startup.mailbox);
  writeAgentState(startup.mailbox, state);
  const exec = async (command: string, args: string[], options?: any) => {
    if (failRecoverySnapshot && command === "herdr" && isApiSnapshot(args))
      return { stdout: "", stderr: "temporary snapshot failure", code: 1 };
    return startup.exec(command, args, options);
  };
  const pi = fakePi({ entries, exec });
  const context = fakeContext(entries);
  const herdEntries = () =>
    entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run") as any[];
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.equal(herdEntries().filter((entry) => entry.data?.phase === "finished").length, 0);
    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "report_pending"),
      false,
      "the verified checkpoint does not create a report before recovery is complete",
    );

    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "finished"),
      false,
      "incomplete child recovery blocks a valid saved Lead checkpoint",
    );

    resetAgentMailbox(startup.mailbox);
    failRecoverySnapshot = false;
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    await t.waitFor(() =>
      assert.ok(herdEntries().some((entry) => entry.data?.phase === "finished")),
    );
    assert.equal(
      herdEntries().filter((entry) => entry.data?.phase === "finished").length,
      1,
      "a complete subsequent recovery allows finalization after owned work is resolved",
    );
    assert.equal(
      herdEntries().some((entry) => entry.data?.phase === "report_pending"),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
});

test("registered extensions preserve adjacent ask escalation and assignment results", async (t) => {
  setLeadEnvironment();
  const parentLabel = "escalation-parent";
  const childLabel = "escalation-child";
  const parentRequestId = randomUUID();
  const childRequestId = randomUUID();
  const parentIdentity = defaultFixtureIdentity;
  const childIdentity: FixtureIdentity = {
    paneId: "escalation-child-pane",
    tabId: "escalation-child-tab",
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/escalation-child.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, childLabel);
  const parent = {
    ...managedState(parentLabel, parentRequestId, parentIdentity),
    piSessionId: parentIdentity.piSessionId,
    piSessionFile: parentIdentity.piSessionFile,
  };
  const child = {
    ...managedState(childLabel, childRequestId, childIdentity),
    ownerSessionId: parent.piSessionId,
  };
  const setNestedAgentEnv = (
    label: string,
    ownerSessionId: string,
    definition: string,
    allowedAgentDefinitions: string[],
  ): void => {
    process.env.HERDR_ENV = "1";
    process.env.HERDR_WORKSPACE_ID = WORKSPACE;
    process.env.PI_HERDSMAN_MAILBOX = agentMailboxPath(WORKSPACE, label);
    process.env.PI_HERDSMAN_RUN_ID = AGENT_ID;
    process.env.PI_HERDSMAN_OWNER_SESSION_ID = ownerSessionId;
    process.env.PI_HERDSMAN_ROOT_SESSION_ID = LEAD_SESSION_ID;
    process.env.PI_HERDSMAN_OWNER_DISPLAY = `${definition}:${label}`;
    process.env.PI_HERDSMAN_LABEL = label;
    process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
    process.env.PI_HERDSMAN_AGENT_DEFINITION = definition;
    process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = JSON.stringify(allowedAgentDefinitions);
    process.env.HERDR_PANE_ID =
      label === parentLabel ? parentIdentity.paneId : childIdentity.paneId;
  };
  const childDefinition = join(PI_AGENTS_DIR, "child.md");
  writeFileSync(childDefinition, "---\nname: child\n---\nchild\n");
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);

  let childAgent: ReturnType<typeof fakePi> | undefined;
  let parentAgent: ReturnType<typeof fakePi> | undefined;
  let leadAgent: ReturnType<typeof fakePi> | undefined;
  let leadReply: RequestRecord | undefined;
  let parentReply: RequestRecord | undefined;
  try {
    setNestedAgentEnv(childLabel, parent.piSessionId, "child", []);
    childAgent = fakePi();
    registerExtension!(childAgent.pi as never);
    const childBranch: SessionEntry[] = [
      {
        type: "message",
        id: "child-ask-owner-entry",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          api: "test",
          provider: "test",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
          content: [
            {
              type: "toolCall",
              id: "child-ask-owner",
              name: "await_owner",
              arguments: { question: "Which implementation should I use?" },
            },
          ],
        },
      },
    ];
    const childContext = fakeAgentContext(
      [
        {
          type: "custom",
          id: "child-agent-definition",
          parentId: null,
          timestamp: new Date().toISOString(),
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            definition: "child",
            label: process.env.PI_HERDSMAN_LABEL ?? "child",
          },
        },
      ],
      childBranch,
    );
    childContext.sessionManager.getSessionId = () => child.piSessionId;
    childContext.sessionManager.getSessionFile = () => child.piSessionFile!;
    await childAgent.events.get("session_start")![0](undefined, childContext);
    const childAskTool = childAgent.tools.find((tool) => tool.name === "await_owner");
    assert.ok(childAskTool);
    await childAskTool.execute(
      "child-ask",
      { question: "Which implementation should I use?" },
      undefined,
      undefined,
      childContext,
    );
    const childWaiting = readAgentState(childMailbox)!;
    assert.equal(childWaiting.activeRequestId, childRequestId);
    assert.ok(childWaiting.pendingAskId);
    assert.equal(childWaiting.ownerSessionId, parent.piSessionId);
    assert.equal(childWaiting.workspaceId, parent.workspaceId);
    const childAsk = readPendingAsk(childMailbox, childWaiting)!;
    childAgent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(childMailbox);

    setNestedAgentEnv(parentLabel, LEAD_SESSION_ID, "agent", ["child"]);
    const parentBase = agentControllerExecutor(parent, [child]);
    const parentEntries: SessionEntry[] = [
      {
        type: "custom",
        id: "parent-agent-definition",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "agent",
          label: process.env.PI_HERDSMAN_LABEL ?? "agent",
        },
      },
    ];
    parentAgent = fakePi({ exec: parentBase, entries: parentEntries });
    registerExtension!(parentAgent.pi as never);
    const parentBranch: SessionEntry[] = [
      {
        type: "message",
        id: "parent-ask-owner-entry",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          api: "test",
          provider: "test",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: "toolUse",
          timestamp: Date.now(),
          content: [
            {
              type: "toolCall",
              id: "parent-ask-owner",
              name: "await_owner",
              arguments: { question: "Which implementation should I use?" },
            },
          ],
        },
      },
    ];
    const parentContext = fakeAgentContext(parentEntries, parentBranch);
    parentContext.sessionManager.getBranch = () => parentBranch;
    writeAgentState(childMailbox, childWaiting);
    for (const handler of parentAgent.events.get("session_start") ?? [])
      await handler(undefined, parentContext);
    assert.equal(
      readAgentState(parentMailbox)?.activeRequestId,
      parentRequestId,
      parentEntries.map(String).join("\n"),
    );
    parentContext.isIdle = () => false;
    writeAsk(childMailbox, childAsk);
    await parentAgent.events.get("agent_before_settle")![0](
      { outcome: "completed" },
      parentContext,
    );
    assert.ok(
      parentAgent.sentMessageCalls.some(
        ({ message, options }) =>
          (message as { customType?: string }).customType === "pi-herdsman-agent-ask" &&
          (options as { triggerTurn?: boolean }).triggerTurn === false,
      ),
      "active managed owner receives its direct child's question at settlement without another trigger",
    );
    parentContext.isIdle = () => true;
    const parentAskTool = parentAgent.tools.find((tool) => tool.name === "await_owner");
    assert.ok(parentAskTool);
    await parentAskTool.execute(
      "parent-ask",
      { question: "How should I answer the child?" },
      undefined,
      undefined,
      parentContext,
    );
    const parentWaiting = readAgentState(parentMailbox)!;
    assert.equal(parentWaiting.activeRequestId, parentRequestId);
    assert.ok(parentWaiting.pendingAskId);
    assert.equal(readAgentState(childMailbox)?.pendingAskId, childWaiting.pendingAskId);
    parentAgent.events.get("session_shutdown")?.[0]();

    delete process.env.PI_HERDSMAN_MAILBOX;
    delete process.env.PI_HERDSMAN_RUN_ID;
    delete process.env.PI_HERDSMAN_OWNER_SESSION_ID;
    delete process.env.PI_HERDSMAN_OWNER_DISPLAY;
    delete process.env.PI_HERDSMAN_LABEL;
    delete process.env.PI_HERDSMAN_WORKSPACE_ID;
    delete process.env.PI_HERDSMAN_AGENT_DEFINITION;
    delete process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS;
    delete process.env.HERDR_PANE_ID;
    process.env.HERDR_ENV = "1";
    process.env.HERDR_WORKSPACE_ID = WORKSPACE;
    const leadBase = leadExec(
      parentLabel,
      "working",
      parent.piSessionId,
      parent.piSessionId,
      parentIdentity,
    );
    const leadCapture = publicationCapture({ generationForMailbox: () => leadGeneration });
    const leadGeneration = createMailboxGeneration(readAgentState(parentMailbox)!);
    let failInitialAskDelivery = true;
    leadAgent = fakePi({
      exec: leadBase,
      sendMessage: (message) => {
        if (failInitialAskDelivery && (message as any)?.customType === "pi-herdsman-agent-ask") {
          failInitialAskDelivery = false;
          throw new Error("temporary ask delivery failure");
        }
      },
    });
    registerExtensionForTest!(leadAgent.pi as never, {
      afterRequestPublished: leadCapture.hook,
    });
    const leadContext = fakeContext();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await leadAgent.events.get("session_start")![0](undefined, leadContext);
    const askWatcher = watchedMailboxDirectories.get(parentMailbox);
    assert.equal(askWatcher?.size, 3, "pending ask keeps its mailbox observers");
    assert.equal(
      failInitialAskDelivery,
      false,
      "initial compatible ask delivery should schedule a retry",
    );
    const retryingList = await registeredAgentTool(leadAgent, "list").execute(
      "list-retrying-ask",
      {},
      undefined,
      undefined,
      leadContext,
    );
    assert.match(
      String(retryingList.details.agents[0].cleanup_error),
      /Ask delivery failed; retrying/i,
    );
    writeAgentState(parentMailbox, {
      ...readAgentState(parentMailbox)!,
      build: OTHER_HERDSMAN_BUILD,
    });
    emitMailboxChange(parentMailbox, "state.json");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const incompatibleList = await registeredAgentTool(leadAgent, "list").execute(
      "list-incompatible-ask",
      {},
      undefined,
      undefined,
      leadContext,
    );
    assert.match(
      String(incompatibleList.details.agents[0].cleanup_error),
      /incompatible pi herdsman build/i,
    );
    const errorsBefore = leadAgent.entries.filter(
      (entry: any) => entry.customType === "pi_herdsman_cleanup_error",
    ).length;
    for (let attempt = 0; attempt < 3; attempt++)
      for (const handler of leadAgent.events.get("agent_settled") ?? [])
        await handler({ aborted: false }, leadContext);
    assert.equal(
      leadAgent.entries.filter((entry: any) => entry.customType === "pi_herdsman_cleanup_error")
        .length,
      errorsBefore,
      "repeated settle checks must not persist stable build mismatch errors",
    );
    const stillIncompatibleList = await registeredAgentTool(leadAgent, "list").execute(
      "list-still-incompatible-ask",
      {},
      undefined,
      undefined,
      leadContext,
    );
    assert.match(
      String(stillIncompatibleList.details.agents[0].cleanup_error),
      /incompatible pi herdsman build/i,
      "transient incompatibility status remains visible",
    );
    t.mock.timers.tick(2_000);
    assert.equal(
      leadAgent.entries.filter((entry: any) => entry.customType === "pi_herdsman_cleanup_error")
        .length,
      errorsBefore,
      "stable build mismatch must not persist retry errors",
    );
    const afterRetryList = await registeredAgentTool(leadAgent, "list").execute(
      "list-after-mismatch-retry",
      {},
      undefined,
      undefined,
      leadContext,
    );
    assert.match(
      String(afterRetryList.details.agents[0].cleanup_error),
      /incompatible pi herdsman build/i,
      "scheduled retry must stop without replacing the transient mismatch status",
    );
    const incompatibleState = readAgentState(parentMailbox)!;
    writeAgentState(parentMailbox, {
      ...incompatibleState,
      build: HERDSMAN_BUILD,
    });
    emitMailboxChange(parentMailbox, "state.json");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const compatibleList = await registeredAgentTool(leadAgent, "list").execute(
      "list-compatible-ask",
      {},
      undefined,
      undefined,
      leadContext,
    );
    assert.equal(compatibleList.details.agents[0].cleanup_error, undefined);
    assert.equal(leadAgent.sent.length, 2, "existing watcher resumes ask delivery");
    assert.equal(readAgentState(parentMailbox)?.runId, parent.runId);
    assert.equal(readAgentState(parentMailbox)?.pendingAskId, parentWaiting.pendingAskId);
    const leadReplyResult: any = await driveResponses(
      (signal) =>
        registeredAgentTool(leadAgent!, "reply").execute(
          "lead-reply",
          {
            agent: parentLabel,
            message: "Tell the child ALPHA.",
          },
          signal,
          undefined,
          leadContext,
        ),
      leadCapture,
      async (cap, signal) => {
        leadReply = cap.request;
        await respondToPublished(
          cap,
          leadGeneration,
          (state, request) => {
            writeAgentState(parentMailbox, {
              ...state,
              lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
              updatedAt: Date.now(),
            });
          },
          { signal, kind: "reply" },
        );
      },
      { expect: { kind: "reply", generation: leadGeneration } },
    );
    assert.equal(leadReplyResult.details.ok, true);
    assert.equal(leadReply?.kind, "reply");
    assert.equal(leadReply?.askId, parentWaiting.pendingAskId);
    assert.equal(leadReply?.requestId === parentRequestId, false);
    assert.equal(readAgentState(parentMailbox)?.activeRequestId, parentRequestId);
    assert.equal(readAgentState(parentMailbox)?.pendingAskId, parentWaiting.pendingAskId);
    leadAgent.events.get("session_shutdown")?.[0]();

    const parentReady = readAgentState(parentMailbox)!;
    writeAgentState(parentMailbox, {
      ...parentReady,
      lastAck: undefined,
      updatedAt: Date.now(),
    });
    setNestedAgentEnv(parentLabel, LEAD_SESSION_ID, "agent", ["child"]);
    parentAgent = fakePi({ exec: parentBase });
    registerExtension!(parentAgent.pi as never);
    const parentReplyContext = fakeAgentContext([
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "agent",
          label: process.env.PI_HERDSMAN_LABEL ?? "agent",
        },
      },
    ]);
    for (const handler of parentAgent.events.get("session_start") ?? [])
      await handler(undefined, parentReplyContext);
    assert.ok(leadReply);
    writeRequest(parentMailbox, leadReply!);
    assert.deepEqual(
      parentAgent.events.get("input")![0](
        { text: controlMarker(leadReply!.requestId) },
        parentReplyContext,
      ),
      {
        action: "transform",
        text: "Owner reply:\n\nTell the child ALPHA.\n\nContinue the original assignment using this answer.",
      },
    );
    assert.equal(readAgentState(parentMailbox)?.activeRequestId, parentRequestId);
    assert.equal(readAgentState(parentMailbox)?.pendingAskId, undefined);
    const childCapture = publicationCapture({ generationForMailbox: () => childGeneration });
    const childGeneration = createMailboxGeneration(childWaiting);
    parentAgent.events.get("session_shutdown")?.[0]();
    parentAgent = fakePi({ exec: parentBase });
    registerExtensionForTest!(parentAgent.pi as never, {
      afterRequestPublished: childCapture.hook,
    });
    const parentReplyBranch: unknown[] = [];
    const parentReplyAgentContext = fakeAgentContext(
      [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            definition: "agent",
            label: process.env.PI_HERDSMAN_LABEL ?? "agent",
          },
        },
      ],
      parentReplyBranch,
    );
    for (const handler of parentAgent.events.get("session_start") ?? [])
      await handler(undefined, parentReplyAgentContext);
    const childReplyResult: any = await driveResponses(
      (signal) =>
        registeredAgentTool(parentAgent!, "reply").execute(
          "parent-reply",
          {
            agent: childLabel,
            message: "Use ALPHA and finish.",
          },
          signal,
          undefined,
          parentReplyAgentContext,
        ),
      childCapture,
      async (cap, signal) => {
        parentReply = cap.request;
        await respondToPublished(
          cap,
          childGeneration,
          (state, request) => {
            writeAgentState(childMailbox, {
              ...state,
              lastAck: {
                requestId: request.requestId,
                accepted: true,
                acknowledgedAt: Date.now(),
              },
              updatedAt: Date.now(),
            });
          },
          { signal, kind: "reply" },
        );
      },
      { expect: { kind: "reply", generation: childGeneration } },
    );
    assert.equal(childReplyResult.details.ok, true, JSON.stringify(childReplyResult.details));
    assert.equal(childReplyResult.details.assignment_request_id, childRequestId);
    assert.equal(parentReply?.kind, "reply");
    assert.equal(parentReply?.askId, childWaiting.pendingAskId);
    assert.equal(readAgentState(parentMailbox)?.activeRequestId, parentRequestId);
    parentAgent.events.get("session_shutdown")?.[0]();
    writeAgentState(childMailbox, childWaiting);
    writeAsk(childMailbox, childAsk);

    setNestedAgentEnv(childLabel, parent.piSessionId, "child", []);
    childAgent = fakePi();
    registerExtension!(childAgent.pi as never);
    const childResultContext = fakeAgentContext([
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "child",
          label: process.env.PI_HERDSMAN_LABEL ?? "child",
        },
      },
    ]);
    childResultContext.sessionManager.getSessionId = () => child.piSessionId;
    childResultContext.sessionManager.getSessionFile = () => child.piSessionFile!;
    await childAgent.events.get("session_start")![0](undefined, childResultContext);
    assert.ok(parentReply);
    assert.equal(readAgentState(childMailbox)?.activeRequestId, childRequestId);
    assert.equal(readAgentState(childMailbox)?.pendingAskId, childWaiting.pendingAskId);
    assert.ok(readPendingAsk(childMailbox, readAgentState(childMailbox)!));
    writeRequest(childMailbox, parentReply!);
    assert.equal(
      (
        childAgent.events.get("input")![0](
          { text: controlMarker(parentReply!.requestId) },
          childResultContext,
        ) as InputEventResult
      ).action,
      "transform",
    );
    assert.equal(readAgentState(childMailbox)?.activeRequestId, childRequestId);
    assert.equal(readAgentState(childMailbox)?.pendingAskId, undefined);
    childAgent.events.get("message_end")![0](
      { message: { role: "assistant", content: "ALPHA" } },
      childResultContext,
    );
    await childAgent.events.get("turn_end")![0](
      {
        outcome: "completed",
        message: { role: "assistant", content: "ALPHA" },
        messageEntryId: "child-response",
      },
      childResultContext,
    );
    await childAgent.events.get("agent_before_settle")![0](
      { outcome: "completed" },
      childResultContext,
    );
    await childAgent.events.get("agent_settled")![0]({ aborted: false }, childResultContext);
    assert.equal(readResult(childMailbox, childRequestId)?.text, "ALPHA");
    assert.equal(readAgentState(childMailbox)?.completedRequestId, childRequestId);
    childAgent.events.get("session_shutdown")?.[0]();

    setNestedAgentEnv(parentLabel, LEAD_SESSION_ID, "agent", ["child"]);
    parentAgent = fakePi({ exec: parentBase });
    registerExtension!(parentAgent.pi as never);
    const parentResultEntries: SessionEntry[] = [
      {
        type: "custom",
        id: "parent-result-agent-definition",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "agent",
          label: process.env.PI_HERDSMAN_LABEL ?? "agent",
        },
      },
    ];
    const parentResultContext = fakeAgentContext(parentResultEntries);
    parentResultContext.isIdle = () => false;
    for (const handler of parentAgent.events.get("session_start") ?? [])
      await handler(undefined, parentResultContext);
    const firstBoundary = await parentAgent.events.get("turn_end")![0](
      { outcome: "completed" },
      parentResultContext,
    );
    assert.deepEqual(firstBoundary, { continue: true });
    assert.ok(
      parentAgent.sentMessageCalls.some(
        ({ message, options }) =>
          (message as { customType?: string }).customType === "pi-herdsman-agent-result" &&
          (options as { triggerTurn?: boolean }).triggerTurn === false,
      ),
      "managed owner receives its nested result through the shared active boundary",
    );
    parentResultEntries.push({
      type: "custom_message",
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-herdsman-agent-result",
      content: "ALPHA",
      display: true,
      details: resultEntryDetails(child, childRequestId),
    });
    parentResultContext.isIdle = () => true;
    parentAgent.events.get("message_end")![0](
      { message: { role: "assistant", content: "Parent completed." } },
      parentResultContext,
    );
    for (const handler of parentAgent.events.get("turn_end") ?? [])
      await handler(
        {
          outcome: "completed",
          message: { role: "assistant", content: "Parent completed." },
          messageEntryId: "parent-response",
        },
        parentResultContext,
      );
    for (const handler of parentAgent.events.get("agent_before_settle") ?? [])
      await handler({ outcome: "completed" }, parentResultContext);
    for (const handler of parentAgent.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, parentResultContext);
    assert.equal(readResult(parentMailbox, parentRequestId)?.text, "Parent completed.");
    assert.equal(readAgentState(parentMailbox)?.completedRequestId, parentRequestId);
    assert.deepEqual(
      listAgentStates()
        .filter(({ state }) => [parentLabel, childLabel].includes(state.agentLabel))
        .map(({ state }) => state.activeRequestId ?? state.completedRequestId)
        .sort(),
      [childRequestId, parentRequestId].sort(),
    );
    parentAgent.events.get("session_shutdown")?.[0]();
  } finally {
    childAgent?.events.get("session_shutdown")?.[0]();
    parentAgent?.events.get("session_shutdown")?.[0]();
    leadAgent?.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    assert.equal(readAgentState(parentMailbox), undefined);
    assert.equal(readAgentState(childMailbox), undefined);
    realFs.unlinkSync(childDefinition);
    setLeadEnvironment();
  }
});

test("one failed child recovery does not clear valid sibling runtimes", async (_t) => {
  setAgentEnvironment("recovery-parent", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const parent = managedState("recovery-parent");
  const badChild = {
    ...managedState("recovery-bad", undefined, recoveryIdentity("recovery-bad")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: join(testTmpRoot, "recovery-bad.jsonl"),
  };
  const goodChild = {
    ...managedState("recovery-good", undefined, recoveryIdentity("recovery-good")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: join(testTmpRoot, "recovery-good.jsonl"),
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const badMailbox = agentMailboxPath(WORKSPACE, badChild.agentLabel);
  const goodMailbox = agentMailboxPath(WORKSPACE, goodChild.agentLabel);
  for (const mailbox of [parentMailbox, badMailbox, goodMailbox]) resetAgentMailbox(mailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(badMailbox, badChild);
  writeAgentState(goodMailbox, goodChild);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "parent",
        label: process.env.PI_HERDSMAN_LABEL ?? "parent",
      },
    },
  ];
  const base = agentControllerExecutor(parent, [badChild, goodChild]);
  const pi = fakePi({
    entries,
    exec: (command, args, options) => {
      const result = base(command, args, options);
      if (command === "herdr" && isApiSnapshot(args)) {
        const value = JSON.parse(result.stdout);
        const bad = value.result.snapshot.agents.find(
          (agent: any) => agent.pane_id === badChild.paneId,
        );
        if (bad)
          bad.agent_session = {
            source: "herdr:pi",
            agent: "pi",
            kind: "id",
            value: "22222222-2222-4222-8222-222222222222",
          };
        return { ...result, stdout: JSON.stringify(value) };
      }
      return result;
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries);
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const listed = await registeredAgentTool(pi, "list").execute(
      "list",
      {},
      undefined,
      undefined,
      context,
    );
    assert.equal(listed.details.ok, true, JSON.stringify(listed.details));
    assert.deepEqual(
      listed.details.agents.map((agent: any) => agent.agent).sort(),
      [goodChild.agentLabel, badChild.agentLabel].sort(),
    );
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    for (const mailbox of [parentMailbox, badMailbox, goodMailbox]) resetAgentMailbox(mailbox);
  }
});

test("historical session with its inherited label rejects an active managed representation", async () => {
  setLeadEnvironment();
  const name = `active-session-${randomUUID().slice(0, 8)}`;
  const label = name;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const chiefDefinitionPath = join(PI_AGENT_ROOT, "coordinators", "chief.md");
  realFs.mkdirSync(dirname(chiefDefinitionPath), { recursive: true });
  const previousChiefDefinition = realFs.existsSync(chiefDefinitionPath)
    ? realFs.readFileSync(chiefDefinitionPath, "utf8")
    : undefined;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousTab = process.env.HERDR_TAB_ID;
  process.env.HERDR_PANE_ID = "active-session-pane";
  process.env.HERDR_TAB_ID = "active-session-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `active-session-${randomUUID()}.sock`);
  const identity = {
    ...recoveryIdentity(label),
    piSessionFile: join(testTmpRoot, `${label}-session.jsonl`),
  };
  const aliasPath = `${identity.piSessionFile}-alias`;
  const liveIdentity = { ...identity, piSessionFile: aliasPath };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const session = {
    id: identity.piSessionId,
    path: identity.piSessionFile,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId: identity.piSessionId, definition: name, label },
      },
    ],
  };
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\nenabled active session test\n`);
  realFs.writeFileSync(chiefDefinitionPath, `---\nname: chief\nagents: [${name}]\n---\n`);
  writeValidPiSessionFile(session);
  realFs.symlinkSync(identity.piSessionFile, aliasPath);
  nativeSessions.set(session.id, session);
  const active = {
    ...managedState(label, REQUEST_ID, liveIdentity),
    piSessionId: identity.piSessionId,
    piSessionFile: aliasPath,
    agentDefinition: name,
  };
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, active);
  const pi = fakePi({
    exec: leadExec(label, "working", session.id, session.id, liveIdentity),
  });
  registerExtension!(pi.pi as never);
  try {
    const activationContext = fakeContext(pi.entries);
    seedLeadRole(activationContext);
    await pi.events.get("session_start")?.[0](undefined, activationContext);
    await pi.commandOptions.get("chief")!.handler("", activationContext);
    const controllerContext = fakeContext();
    controllerContext.sessionManager.getSessionId = () => session.id;
    const ownSession = await pi.tools
      .find((tool) => tool.name === "resume_agent")!
      .execute(
        "controller-session",
        {
          session: session.id,
          task: "must not self-delegate",
        },
        undefined,
        undefined,
        controllerContext,
      );
    assert.equal(ownSession.details.error.category, "invalid_request");
    const before = pi.calls.length;
    const result = await pi.tools
      .find((tool) => tool.name === "resume_agent")!
      .execute(
        "id",
        { session: session.path, task: "must wait" },
        undefined,
        undefined,
        ownedSessionContext(session.id, label),
      );
    assert.equal(result.details.error.category, "agent_busy");
    assert.match(result.details.error.message, /exact Pi session|represented/i);
    assert.equal(
      pi.calls
        .slice(before)
        .some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
    assert.deepEqual(readAgentState(mailbox), active);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(aliasPath, { force: true });
    realFs.rmSync(identity.piSessionFile, { force: true });
    if (previousChiefDefinition === undefined) realFs.rmSync(chiefDefinitionPath, { force: true });
    else realFs.writeFileSync(chiefDefinitionPath, previousChiefDefinition);
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousTab === undefined) delete process.env.HERDR_TAB_ID;
    else process.env.HERDR_TAB_ID = previousTab;
  }
});

test("exact requested session IDs remain busy when persisted paths are stale", async (t) => {
  setLeadEnvironment();
  const name = `stale-id-resume-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: `${name}-agent`,
        },
      },
    ],
  };
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\nexact stale ID test\n`);
  writeValidPiSessionFile(session);
  nativeSessions.set(session.id, session);
  const staleLabel = `${name}-stale`;
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, {
    ...managedState(staleLabel, REQUEST_ID),
    piSessionId: session.id,
    piSessionFile: join(PI_AGENT_ROOT, `${name}-deleted-session.jsonl`),
  });
  const startup = startupExecutor(t, `${name}-agent`, () => session.id, {});
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: session.id, task: "must wait" },
          undefined,
          undefined,
          ownedSessionContext(session.id, `${name}-agent`),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "agent_busy", result.details.error.message);
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("concurrent session activation permits one generation", async (t) => {
  setLeadEnvironment();
  const name = `concurrent-session-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: join(PI_AGENT_ROOT, `${name}-session.jsonl`),
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
    ],
  };
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\nconcurrent activation test\n`);
  writeValidPiSessionFile(session);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, name, () => session.id, {});
  let release!: () => void;
  let startEntered!: () => void;
  const entered = new Promise<void>((resolve) => (startEntered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        startEntered();
        await gate;
      }
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const first: any = driveGenerationResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "first",
          { session: session.path, task: "first assignment" },
          undefined,
          undefined,
          ownedSessionContext(session.id, name),
        ),
      capture,
    );
    await entered;
    const second: any = await registeredAgentTool(pi, "continue").execute(
      "second",
      { session: session.id, task: "duplicate assignment" },
      undefined,
      undefined,
      ownedSessionContext(session.id, name),
    );
    assert.equal(second.details.error.category, "agent_busy");
    release();
    const firstResult = await first;
    assert.equal(firstResult.details.ok, true, JSON.stringify(firstResult.details));
  } finally {
    release();
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(session.path, { force: true });
  }
});

test("session assignment reports a pane mismatch from the agent state producer", async () => {
  const label = "agent";
  const producerMismatchPath = join(testTmpRoot, "producer-mismatch.jsonl");
  const registeredAgentPath = join(testTmpRoot, "registered-agent.jsonl");
  const mailbox = setAgentEnvironment(label);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const agentStart = agent.events.get("session_start")![0];
  const paneEnvironment: Record<string, string> = {};
  const producerMismatchSession = {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    path: producerMismatchPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "agent",
          label,
        },
      },
    ],
  };
  nativeSessions.set(producerMismatchSession.id, producerMismatchSession);
  writeValidPiSessionFile(producerMismatchSession);
  realFs.writeFileSync(registeredAgentPath, "{}", "utf8");
  setLeadEnvironment();
  const lead = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "--version")
        return { stdout: "0.8.0", stderr: "", code: 0 };
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: [],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "create")
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator > 0)
            paneEnvironment[assignment.slice(0, separator)] = assignment.slice(separator + 1);
        }
      if (args[0] === "tab" && args[1] === "create")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tab: {
                tab_id: "producer-tab",
                label: "agents",
                workspace_id: WORKSPACE,
              },
              root_pane: {
                pane_id: "helper-pane",
                terminal_id: "helper-terminal",
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (isPaneList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: [
                {
                  pane_id: "helper-pane",
                  tab_id: "producer-tab",
                  workspace_id: WORKSPACE,
                  terminal_id: "helper-terminal",
                  cwd: "/tmp",
                  foreground_cwd: "/tmp",
                  agent_status: "unknown",
                },
              ],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: "helper-pane",
                shell_pid: 123,
                foreground_process_group_id: 123,
                foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && (args[1] === "run" || args[1] === "wait-output")) {
        if (args[1] === "run")
          for (const match of (args.at(-1) ?? "").matchAll(/([A-Z][A-Z0-9_]*)='([^']*)'/g))
            paneEnvironment[match[1]] = match[2];
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents: JSON.parse(listResponse(label, "idle", null)).agents,
                panes: [
                  {
                    pane_id: "registered-pane",
                    workspace_id: WORKSPACE,
                    cwd: "/tmp",
                  },
                ],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      const previous = { ...process.env };
      Object.assign(process.env, paneEnvironment, {
        HERDR_PANE_ID: "agent-pane",
      });
      await agentStart(undefined, fakeAgentContext(agent.entries));
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            agent: {
              name: runScopedHerdrAlias(
                WORKSPACE,
                label,
                paneEnvironment.PI_HERDSMAN_RUN_ID ?? AGENT_ID,
              ),
              pane_id: "agent-pane",
              tab_id: "producer-tab",
              workspace_id: WORKSPACE,
              cwd: "/tmp",
              agent_session: {
                source: "herdr:pi",
                agent: "pi",
                kind: "id",
                value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              },
            },
          },
          runtime_identity: {
            herdr_agent: runScopedHerdrAlias(
              WORKSPACE,
              label,
              paneEnvironment.PI_HERDSMAN_RUN_ID ?? AGENT_ID,
            ),
            herdr_kind: "pi",
            agent_definition: "agent",
            model: null,
            thinking: null,
            cwd: "/tmp",
            resumed: true,
            session_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            session_name: null,
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  });
  registerExtension!(lead.pi as never);
  seedLeadRole(fakeContext(lead.entries));
  await lead.events.get("session_start")![0](undefined, fakeContext(lead.entries));
  try {
    const result = await registeredAgentTool(lead, "continue").execute(
      "id",
      {
        session: producerMismatchPath,
        task: "continue the mismatched session",
      },
      undefined,
      undefined,
      ownedSessionContext(DEFAULT_PI_SESSION_ID, label),
    );
    assert.equal(result.details.ok, false);
    assert.match(result.details.error.message, /startup identity did not match/);
  } finally {
    lead.events.get("session_shutdown")?.[0]();
    agent.events.get("session_shutdown")?.[0]();
    nativeSessions.clear();
    resetAgentMailbox(mailbox);
    realFs.rmSync(producerMismatchPath, { force: true });
    realFs.rmSync(registeredAgentPath, { force: true });
  }
});

test("fresh assignment transports automatic prompt snapshots and cleans them up", async (t) => {
  const { WORK_CONTINUATION_GUIDANCE } = await import("./agent-controller.ts");
  setLeadEnvironment();
  const name = `prompt-fresh-${randomUUID().slice(0, 8)}`;
  const label = name;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  realFs.writeFileSync(promptPath, "automatic prompt snapshot");
  writePromptDefinition(definitionPath, name, promptPath);
  const launched: { args: string[]; contents: string[] }[] = [];
  let assignedText = "";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: (args) => {
      launched.push({ args: [...args], contents: promptLaunchContents(args) });
    },
  });
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: name, label, task: "fresh task" },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        assignedText = cap.request.text;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(launched.length, 1);
    assert.deepEqual(
      launched[0].args.filter(
        (arg, index, args) =>
          (arg === "--system-prompt" || arg === "--append-system-prompt") &&
          !args[index + 1]?.startsWith("<active_agent "),
      ),
      ["--append-system-prompt", "--append-system-prompt"],
    );
    assert.equal(launched[0].contents.length, 2);
    assert.match(launched[0].contents[0]!, /definition body/);
    assert.match(launched[0].contents[0]!, /automatic prompt snapshot/);
    assert.match(launched[0].contents[1]!, /await_owner/);
    assert.equal(launched[0].contents[1]!.split(WORK_CONTINUATION_GUIDANCE).length - 1, 1);
    assert.match(
      launched[0].contents[1]!.replaceAll(/\s+/g, " ").trim(),
      /canonical result:<request-id> refs already supplied as file evidence exactly\s+when forwarding them/,
    );
    assert.match(
      launched[0].contents[1]!,
      /pass reusable direct-agent result refs through `files`/,
    );
    assert.match(
      launched[0].contents[1]!,
      /Do not overlap writers in a worktree or file-ownership boundary/,
    );
    assert.match(
      launched[0].contents[1]!,
      /Preserve\s+canonical result:<request-id> refs already supplied as file evidence exactly\s+when forwarding them/,
    );
    assert.match(assignedText, /fresh task/);
    assert.equal(realFs.existsSync(mailbox), true);
    for (const path of promptLaunchPaths(launched[0].args))
      assert.equal(realFs.existsSync(path), false, `prompt leaked: ${path}`);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
  }
});

test("startup failure cleans private prompt snapshots", async (t) => {
  setLeadEnvironment();
  const name = `failure-${randomUUID().slice(0, 8)}`;
  const label = `${name}-agent`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  realFs.writeFileSync(promptPath, "startup failure prompt");
  writePromptDefinition(definitionPath, name, promptPath);
  const launched: string[][] = [];
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: (args) => launched.push(promptLaunchPaths(args)),
  });
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start")
        throw new Error("injected startup failure");
      return result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const context = fakeContext(pi.entries);
    await pi.events.get("agent_start")![0](undefined, context);
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          {
            definition: name,
            task: "must fail at startup",
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.notEqual(result.details.ok, true);
    assert.equal(
      pi.entries.filter((entry: any) => entry.customType === "pi-herdsman-herd-run").length,
      0,
    );
    assert.equal(launched.length, 1);
    assert.ok(launched[0].length > 0);
    for (const path of launched[0])
      assert.equal(realFs.existsSync(path), false, `prompt leaked: ${path}`);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
  }
});

test("caller assignment files suppress canonical-overlapping automatic prompts", async (t) => {
  setLeadEnvironment();
  const name = `prompt-overlap-${randomUUID().slice(0, 8)}`;
  const label = name;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const callerPath = join(PI_AGENT_ROOT, `${name}-caller.md`);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  realFs.writeFileSync(promptPath, "caller wins canonical overlap");
  realFs.symlinkSync(promptPath, callerPath);
  writePromptDefinition(definitionPath, name, promptPath);
  const launched: { args: string[]; contents: string[] }[] = [];
  let assignedText = "";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    onStart: (args) => {
      launched.push({ args: [...args], contents: promptLaunchContents(args) });
    },
  });
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          {
            definition: name,
            files: [callerPath],
            task: "use caller context",
          },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        assignedText = cap.request.text;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(launched[0].contents.length, 2);
    assert.match(launched[0].contents[0]!, /definition body/);
    assert.match(launched[0].contents[1]!, /await_owner/);
    assert.deepEqual(
      launched[0].args.filter(
        (arg, index, args) =>
          (arg === "--system-prompt" || arg === "--append-system-prompt") &&
          !args[index + 1]?.startsWith("<active_agent "),
      ),
      ["--append-system-prompt", "--append-system-prompt"],
    );
    assert.match(assignedText, /caller wins canonical overlap/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
    realFs.rmSync(callerPath, { force: true });
  }
});

test("automatic prompt failures happen before topology or mailbox mutation", async (t) => {
  setLeadEnvironment();
  const name = `prompt-invalid-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const directoryPath = join(PI_AGENT_ROOT, `${name}-directory`);
  const invalidPath = join(PI_AGENT_ROOT, `${name}-invalid.md`);
  const nulPath = join(PI_AGENT_ROOT, `${name}-nul.md`);
  realFs.mkdirSync(directoryPath);
  realFs.writeFileSync(invalidPath, Buffer.from([0xff, 0xfe]));
  realFs.writeFileSync(nulPath, Buffer.from("prompt\0content"));
  const cases = [
    ["missing", join(PI_AGENT_ROOT, `${name}-missing.md`)],
    ["directory", directoryPath],
    ["invalid utf8", invalidPath],
    ["nul", nulPath],
  ] as const;
  try {
    for (const [kind, promptPath] of cases) {
      const label = `${name}-${kind.replaceAll(" ", "-")}`;
      const mailbox = agentMailboxPath(WORKSPACE, label);
      writePromptDefinition(definitionPath, name, promptPath);
      const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
      const pi = fakePi({ exec: startup.exec });
      const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
      registerExtensionForTest!(pi.pi as never, {
        afterRequestPublished: capture.hook,
      });
      try {
        const result: any = await driveResponses(
          () =>
            registeredAgentTool(pi, "delegate").execute(
              "id",
              { definition: name, label, task: "must fail" },
              undefined,
              undefined,
              fakeContext(pi.entries),
            ),
          capture,
          async (cap) => {
            const generation = startup.generation();
            assert.ok(generation);
            await respondToPublished(cap, generation, acceptPublicationTransition);
          },
        );
        assert.equal(result.details.error.category, "invalid_request", kind);
        assert.equal(startup.getCount(), 0, kind);
        assert.equal(realFs.existsSync(mailbox), false, kind);
        assert.equal(
          pi.calls.some(
            (args) =>
              args[0] === "pane" ||
              (args[0] === "agent" && ["start", "stop"].includes(args[1] ?? "")),
          ),
          false,
          kind,
        );
      } finally {
        pi.events.get("session_shutdown")?.[0]();
        resetAgentMailbox(mailbox);
      }
    }
  } finally {
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(directoryPath, { recursive: true, force: true });
    realFs.rmSync(invalidPath, { force: true });
    realFs.rmSync(nulPath, { force: true });
  }
});

test("Lead allowlist rejects direct continuation of a historical session", async (t) => {
  setLeadEnvironment();
  const role = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(role), { recursive: true });
  realFs.writeFileSync(role, "---\nname: flexible-lead\nagents: []\n---\n");
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: join(PI_AGENT_ROOT, `denied-session-${randomUUID()}.jsonl`),
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: "agent",
          label: "denied-agent",
        },
      },
    ],
  };
  writeValidPiSessionFile(session);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, "denied-agent", () => session.id, {});
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = ownedSessionContext(session.id, "denied-agent");
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: session.path, task: "must not start" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.match(result.details.error.message, /not allowed/);
    assert.equal(startup.getCount(), 0);
    assert.equal(realFs.existsSync(startup.mailbox), false);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    realFs.rmSync(session.path, { force: true });
    realFs.rmSync(role, { force: true });
  }
});

test("fresh and non-live historical assignments reject disabled definitions", async (t) => {
  setLeadEnvironment();
  const freshName = `disabled-fresh-${randomUUID().slice(0, 8)}`;
  const freshLabel = `${freshName}-agent`;
  const freshDefinitionPath = join(PI_AGENTS_DIR, `${freshName}.md`);
  realFs.writeFileSync(
    freshDefinitionPath,
    `---\nname: ${freshName}\nenabled: false\n---\nfresh\n`,
  );
  const freshStartup = startupExecutor(t, freshLabel, () => DEFAULT_PI_SESSION_ID, {});
  const freshPi = fakePi({ exec: freshStartup.exec });
  registerExtension!(freshPi.pi as never);
  const freshContext = fakeContext(freshPi.entries);
  await freshPi.events.get("session_start")![0](undefined, freshContext);
  seedLeadRole(fakeContext(freshPi.entries));
  try {
    const result = await registeredAgentTool(freshPi, "delegate").execute(
      "id",
      {
        definition: freshName,
        task: "must remain disabled",
      },
      undefined,
      undefined,
      freshContext,
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.match(result.details.error.message, /disabled/);
    assert.match(result.details.error.message, new RegExp(freshName));
    assert.equal(freshStartup.getCount(), 0);
    assert.equal(realFs.existsSync(freshStartup.mailbox), false);
  } finally {
    freshPi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(freshDefinitionPath, { force: true });
  }

  setLeadEnvironment();
  const historicalName = `disabled-session-${randomUUID().slice(0, 8)}`;
  const historicalDefinitionPath = join(PI_AGENTS_DIR, `${historicalName}.md`);
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: join(PI_AGENT_ROOT, `${historicalName}-session.jsonl`),
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: historicalName,
          label: `${historicalName}-agent`,
        },
      },
    ],
  };
  realFs.writeFileSync(
    historicalDefinitionPath,
    `---\nname: ${historicalName}\nenabled: false\n---\nhistorical\n`,
  );
  nativeSessions.set(session.id, session);
  const historicalStartup = startupExecutor(t, `${historicalName}-agent`, () => session.id, {});
  const historicalPi = fakePi({ exec: historicalStartup.exec });
  registerExtension!(historicalPi.pi as never);
  const historicalContext = ownedSessionContext(session.id, `${historicalName}-agent`);
  await historicalPi.events.get("session_start")![0](undefined, historicalContext);
  try {
    const result = await registeredAgentTool(historicalPi, "continue").execute(
      "id",
      {
        session: session.path,
        task: "must remain disabled",
      },
      undefined,
      undefined,
      historicalContext,
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.match(result.details.error.message, /disabled/);
    assert.equal(historicalStartup.getCount(), 0);
    assert.equal(realFs.existsSync(historicalStartup.mailbox), false);
  } finally {
    historicalPi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    realFs.rmSync(historicalDefinitionPath, { force: true });
  }
});

test("assigning a parent with a disabled child fails with an explicit reason", async () => {
  setLeadEnvironment();
  const parentPath = join(PI_AGENTS_DIR, "disabled-child-parent.md");
  const childPath = join(PI_AGENTS_DIR, "disabled-child.md");
  realFs.writeFileSync(
    parentPath,
    '---\nname: disabled-child-parent\nagents: ["disabled-child"]\n---\nparent\n',
  );
  realFs.writeFileSync(childPath, "---\nname: disabled-child\nenabled: false\n---\nchild\n");
  const pi = fakePi({
    exec: (command, args) =>
      command === "herdr" && args[0] === "--version"
        ? { stdout: "0.8.0", stderr: "", code: 0 }
        : command === "herdr" && isApiSnapshot(args)
          ? {
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: { snapshot: { agents: [], panes: [], workspaces: [] } },
              }),
              stderr: "",
              code: 0,
            }
          : {
              stdout: JSON.stringify({ id: AGENT_ID, result: { agents: [] } }),
              stderr: "",
              code: 0,
            },
  });
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await registeredAgentTool(pi, "delegate").execute(
      "id",
      {
        definition: "disabled-child-parent",
        task: "must reject disabled child",
      },
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.match(
      result.details.error.message,
      /references disabled agent definition disabled-child/,
    );
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(parentPath, { force: true });
    realFs.rmSync(childPath, { force: true });
  }
});

test("session continuation starts a new agent generation with current prompt contents", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const name = `prompt-resume-${randomUUID().slice(0, 8)}`;
  const label = name;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const savedRequestId = randomUUID();
  const projectAssignmentId = LEAD_SESSION_ID;
  const evidenceAssignmentId = randomUUID();
  const inheritedEvidence = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "plan.md",
    "continued plan",
  );
  const localEvidence = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "review.md",
    "continued review",
  );
  const projectSocket = join(tmpdir(), `resume-authority-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = projectSocket;
  const projectRuntime = supervisionRuntime(projectSocket);
  const projectBranch = `resume-${randomUUID()}`;
  const currentAssignment = {
    version: 2 as const,
    id: projectAssignmentId,
    repoKey: "repo-key",
    branch: projectBranch,
    checkoutPath: tmpdir(),
    text: "Current project",
    requiredEvidence: [inheritedEvidence, localEvidence],
  };
  writeProjectAssignment(projectRuntime, currentAssignment);
  const savedState = {
    ...managedState(name),
    piSessionId: DEFAULT_PI_SESSION_ID,
    piSessionFile: join(PI_AGENT_ROOT, `${name}-session.jsonl`),
    agentDefinition: name,
    projectAssignmentId,
    completedRequestId: savedRequestId,
    lastAck: {
      requestId: savedRequestId,
      accepted: true,
      acknowledgedAt: Date.now(),
    },
  };
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: join(PI_AGENT_ROOT, `${name}-session.jsonl`),
    cwd: tmpdir(),
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: {
          version: 1,
          sessionId: DEFAULT_PI_SESSION_ID,
          requestId: savedRequestId,
          runId: savedState.runId,
          ownerSessionId: savedState.ownerSessionId,
          workspaceId: savedState.workspaceId,
          agentLabel: name,
          paneId: savedState.paneId,
          projectAssignmentId,
          evidenceAssignmentId,
          inheritedEvidence: [inheritedEvidence],
          localEvidence: [localEvidence],
        },
      },
    ],
  };
  realFs.writeFileSync(promptPath, "current saved-session prompt");
  writeValidPiSessionFile(session);
  writePromptDefinition(definitionPath, name, promptPath);
  nativeSessions.set(session.id, session);
  const savedMailbox = agentMailboxPath(WORKSPACE, name);
  resetAgentMailbox(savedMailbox);
  writeAgentState(savedMailbox, savedState);
  assert.equal(readUnacknowledgedRequest(savedMailbox, savedState), undefined);
  assert.equal(readPendingAsk(savedMailbox, savedState), undefined);
  assert.equal(readResult(savedMailbox, savedRequestId), undefined);
  const staleLabel = `${name}-stale`;
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, {
    ...managedState(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: join(PI_AGENT_ROOT, `${name}-deleted-session.jsonl`),
  });
  const launched: { args: string[]; contents: string[] }[] = [];
  const launchedEnvironment: string[] = [];
  const startup = startupExecutor(t, label, () => session.id, {
    reportNullSession: false,
    onStart: (args) => {
      launched.push({ args: [...args], contents: promptLaunchContents(args) });
    },
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: false,
    countStartup: false,
  });
  let continuedRequest: RequestRecord | undefined;
  const pi = fakePi({
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-session-kind",
        data: {
          version: 1,
          sessionId: LEAD_SESSION_ID,
          kind: "managed",
          repoKey: "repo-key",
          branch: projectBranch,
        },
      },
    ],
    exec: (command, args, options) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(projectBranch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
        for (let index = 0; index < args.length - 1; index++)
          if (args[index] === "--env") launchedEnvironment.push(args[index + 1]!);
      }
      return startup.exec(command, args, options);
    },
  });
  let bootstrapPrepares = 0;
  pi.pi.events.on(MANAGED_AGENT_BOOTSTRAP_EVENT, (event: any) => {
    if (event.phase === "prepare") bootstrapPrepares++;
  });
  pi.entries.push({
    type: "custom_message",
    message: {
      customType: "pi-herdsman-agent-result",
      details: {
        piSessionId: savedState.piSessionId,
        piSessionFile: savedState.piSessionFile,
        ownerSessionId: savedState.ownerSessionId,
        runId: savedState.runId,
        requestId: savedRequestId,
        workspaceId: savedState.workspaceId,
        agentLabel: savedState.agentLabel,
        paneId: savedState.paneId,
        agentDefinition: name,
        status: "completed",
      },
    },
  });

  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const projectAssignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch: projectBranch },
    timestamp: Date.now(),
    content: `Project assignment for branch\n${currentAssignment.text}`,
  };
  const projectAssignmentContext = fakeContext(pi.entries) as any;
  projectAssignmentContext.cwd = tmpdir();
  projectAssignmentContext.sessionManager.getSessionId = () => LEAD_SESSION_ID;
  seedLeadRole(projectAssignmentContext, false);
  await pi.events.get("session_start")![0](undefined, projectAssignmentContext);
  await pi.events.get("agent_start")?.[0](undefined, projectAssignmentContext);
  (projectAssignmentContext.sessionManager.getBranch() as any[]).push({
    type: "custom_message",
    customType: projectAssignmentMessage.customType,
    message: projectAssignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: projectAssignmentMessage }, projectAssignmentContext);
  try {
    for (const pending of ["request", "ask", "result"] as const) {
      resetAgentMailbox(savedMailbox);
      const askId = randomUUID();
      writeAgentState(
        savedMailbox,
        pending === "ask"
          ? {
              ...savedState,
              completedRequestId: undefined,
              lastAck: undefined,
              activeRequestId: savedRequestId,
              pendingAskId: askId,
            }
          : savedState,
      );
      if (pending === "request")
        writeRequest(savedMailbox, {
          version: 5,
          runId: savedState.runId,
          requestId: randomUUID(),
          ownerSessionId: savedState.ownerSessionId,
          workspaceId: savedState.workspaceId,
          agentLabel: savedState.agentLabel,
          paneId: savedState.paneId,
          kind: "task",
          text: "unacknowledged request",
          createdAt: Date.now(),
        });
      if (pending === "ask")
        writeAsk(savedMailbox, {
          version: 5,
          askId,
          requestId: savedRequestId,
          runId: savedState.runId,
          ownerSessionId: savedState.ownerSessionId,
          workspaceId: savedState.workspaceId,
          agentLabel: savedState.agentLabel,
          paneId: savedState.paneId,
          piSessionId: session.id,
          question: "pending owner answer",
          createdAt: Date.now(),
        });
      if (pending === "result")
        writeResult(savedMailbox, {
          version: 5,
          runId: savedState.runId,
          requestId: savedRequestId,
          ownerSessionId: savedState.ownerSessionId,
          workspaceId: savedState.workspaceId,
          agentLabel: savedState.agentLabel,
          paneId: savedState.paneId,
          status: "completed",
          text: "undelivered result",
          completedAt: Date.now(),
        });
      const blocked = await driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "id",
            { session: session.path, task: `reject pending ${pending}` },
            undefined,
            undefined,
            projectAssignmentContext,
          ),
        capture,
        async (cap) => {
          continuedRequest = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(blocked.details.ok, false, JSON.stringify(blocked.details));
      assert.equal(
        blocked.details.error?.category,
        pending === "ask" ? "target_ambiguous" : "agent_label_exists",
        JSON.stringify(blocked.details),
      );
      if (pending === "request")
        assert.match(blocked.details.error.message, /unacknowledged request/i);
      if (pending === "ask")
        assert.match(blocked.details.error.message, /multiple managed agents/i);
      if (pending === "result")
        assert.match(blocked.details.error.message, /Agent label already exists/i);
      assert.equal(
        pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
        false,
        `pending ${pending} must prevent startup`,
      );
    }
    resetAgentMailbox(savedMailbox);
    writeAgentState(savedMailbox, savedState);
    const savedEvidenceRecord = session.entries.find(
      (entry: any) => entry.customType === "pi-herdsman-agent-required-evidence",
    ) as any;
    const originalInheritedEvidence = savedEvidenceRecord.data.inheritedEvidence[0];
    for (const forgedRef of ["evidence:unreserved-continuation#1", localEvidence.ref]) {
      savedEvidenceRecord.data.inheritedEvidence[0] = {
        ...originalInheritedEvidence,
        ref: forgedRef,
      };
      writeValidPiSessionFile(session);
      const persistedEvidenceRecord = realFs
        .readFileSync(session.path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((entry: any) => entry.customType === "pi-herdsman-agent-required-evidence");
      assert.equal(persistedEvidenceRecord.data.inheritedEvidence[0].ref, forgedRef);
      const forged = await driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "id",
            { session: session.path, task: "do not accept forged evidence" },
            undefined,
            undefined,
            ownedSessionContext(session.id, name),
          ),
        capture,
        async (cap) => {
          continuedRequest = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(forged.details.ok, false, JSON.stringify(forged.details));
      assert.equal(forged.details.error?.category, "invalid_request");
      assert.equal(
        forged.details.error.message,
        "Saved assignment evidence is unavailable or invalid",
      );
      assert.ok(!JSON.stringify(forged).includes("continued plan"));
      assert.ok(!JSON.stringify(forged).includes(originalInheritedEvidence.path));
      assert.ok(!JSON.stringify(forged).includes(forgedRef));
    }
    savedEvidenceRecord.data.inheritedEvidence[0] = originalInheritedEvidence;
    writeValidPiSessionFile(session);
    const unavailableEvidencePath = `${inheritedEvidence.path}.unavailable`;
    realFs.renameSync(inheritedEvidence.path, unavailableEvidencePath);
    try {
      const unavailableEvidence = await driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "id",
            { session: session.path, task: "must reject missing saved evidence" },
            undefined,
            undefined,
            projectAssignmentContext,
          ),
        capture,
        async (cap) => {
          continuedRequest = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(
        unavailableEvidence.details.error?.category,
        "invalid_request",
        JSON.stringify(unavailableEvidence.details),
      );
      assert.match(
        unavailableEvidence.details.error.message,
        /Saved assignment evidence is unavailable or invalid/,
      );
    } finally {
      realFs.renameSync(unavailableEvidencePath, inheritedEvidence.path);
    }
    removeProjectAssignment(projectRuntime, "repo-key", projectBranch);
    await assert.rejects(
      driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "id",
            { session: session.path, task: "must not revive retired scope" },
            undefined,
            undefined,
            projectAssignmentContext,
          ),
        capture,
        async (cap) => {
          continuedRequest = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      ),
      /Managed project execution requires a current exact assignment/,
    );
    writeProjectAssignment(projectRuntime, currentAssignment);
    // An update to the parent assignment must not rewrite this saved Agent snapshot.
    writeProjectAssignment(projectRuntime, {
      ...currentAssignment,
      requiredEvidence: [],
    });
    const { ref: _savedRef, ...preReferenceEvidence } =
      savedEvidenceRecord.data.inheritedEvidence[0];
    savedEvidenceRecord.data.inheritedEvidence[0] = preReferenceEvidence;
    writeValidPiSessionFile(session);
    const persistedLegacyRecord = realFs
      .readFileSync(session.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry: any) => entry.customType === "pi-herdsman-agent-required-evidence");
    assert.equal("ref" in persistedLegacyRecord.data.inheritedEvidence[0], false);
    await pi.events.get("session_start")![0](undefined, projectAssignmentContext);
    removeAgentMailbox(savedMailbox);
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          {
            session: session.path,
            task: "resume current prompt",
          },
          undefined,
          undefined,
          projectAssignmentContext,
        ),
      capture,
      async (cap) => {
        continuedRequest = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(launched[0].contents.length, 2);
    assert.equal(bootstrapPrepares, 0);
    assert.equal(result.details.session_id, session.id);
    assert.equal(result.details.owner_session_id, LEAD_SESSION_ID);
    assert.ok(launchedEnvironment.includes(`PI_HERDSMAN_OWNER_SESSION_ID=${LEAD_SESSION_ID}`));
    assert.ok(launchedEnvironment.includes("PI_HERDSMAN_OWNER_DISPLAY=lead"));
    assert.equal(result.details.session_path, "/tmp/registered-agent.jsonl");
    assert.ok(!JSON.stringify(result.content).includes("/tmp/registered-agent.jsonl"));
    assert.equal((result.details as any).reusable, undefined);
    assert.equal((result.details as any).keepAlive, undefined);
    const state = readAgentState(startup.mailbox)!;
    assert.equal(state.version, 5);
    assert.equal(state.piSessionId, session.id);
    assert.match(launched[0].contents[0]!, /definition body/);
    assert.match(launched[0].contents[0]!, /current saved-session prompt/);
    assert.match(launched[0].contents[1]!, /await_owner/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(continuedRequest);
    assert.notEqual(continuedRequest!.requestId, savedRequestId);
    assert.notEqual(continuedRequest!.runId, savedState.runId);
    assert.equal(continuedRequest!.projectAssignmentId, projectAssignmentId);
    assert.equal(continuedRequest!.evidenceAssignmentId, evidenceAssignmentId);
    const continuedTask = continuedRequest!.localEvidence!.at(-1)!;
    assert.equal(continuedRequest!.taskEvidenceId, continuedTask.id);
    assert.deepEqual(continuedRequest!.requiredEvidence, [
      inheritedEvidence,
      localEvidence,
      continuedTask,
    ]);
    assert.deepEqual(continuedRequest!.inheritedEvidence, [inheritedEvidence]);
    assert.deepEqual(continuedRequest!.localEvidence, [localEvidence, continuedTask]);
    assert.ok(continuedRequest!.text.includes(`${inheritedEvidence.ref} — plan.md`));
    assert.ok(continuedRequest!.text.includes(`${localEvidence.ref} — review.md`));
    assert.doesNotMatch(continuedRequest!.text, /continued plan|continued review/);
    const sessionIndex = launched[0].args.indexOf("--session");
    assert.equal(launched[0].args[sessionIndex + 1], realFs.realpathSync(session.path));
    for (const path of promptLaunchPaths(launched[0].args))
      assert.equal(realFs.existsSync(path), false, `prompt leaked: ${path}`);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(startup.mailbox);
    resetAgentMailbox(savedMailbox);
    resetAgentMailbox(staleMailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
    realFs.rmSync(session.path, { force: true });
    realFs.rmSync(inheritedEvidence.path, { force: true });
    realFs.rmSync(localEvidence.path, { force: true });
    removeProjectAssignment(projectRuntime, "repo-key", projectBranch);
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("scoped assignment result delivery persists terminal ownership and removes its mailbox", async (t) => {
  setLeadEnvironment();
  const label = `cleanup-resume-${randomUUID().slice(0, 8)}`;
  const sessionPath = join(PI_AGENT_ROOT, `${label}-session.jsonl`);
  const socket = join(tmpdir(), `cleanup-authority-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = socket;
  const runtime = supervisionRuntime(socket);
  const branch = `cleanup-${randomUUID()}`;
  const inherited = persistRequiredEvidenceSnapshot(
    LEAD_SESSION_ID,
    "plan.md",
    "accepted inherited plan",
  );
  const localFile = join(tmpdir(), `${label}-review.md`);
  realFs.writeFileSync(localFile, "accepted local review", "utf8");
  const assignment = {
    version: 2 as const,
    id: LEAD_SESSION_ID,
    repoKey: "repo-key",
    branch,
    checkoutPath: tmpdir(),
    text: "Current cleanup project",
    requiredEvidence: [inherited],
    currentEvidenceIds: [inherited.id],
  };
  writeProjectAssignment(runtime, assignment);
  let accepted: RequestRecord | undefined;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: tmpdir(),
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
    countStartup: false,
    sessionFile: sessionPath,
  });
  const pi = fakePi({
    persistMessages: true,
    exec: async (command, args, options) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [assignedWorktree(branch)],
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args, options);
    },
  });
  const context = fakeContext(pi.entries);
  context.cwd = tmpdir();
  context.hasUI = true;
  const branchEntries = context.sessionManager.getBranch() as any[];
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const assignmentMessage = {
    customType: "pi-herdsman-project_assignment",
    details: { id: LEAD_SESSION_ID, branch },
    timestamp: Date.now(),
    content: `Project assignment for branch\n${assignment.text}`,
  };
  await pi.events.get("session_start")![0](undefined, context);
  await pi.events.get("agent_start")?.[0](undefined, context);
  branchEntries.push({
    type: "custom_message",
    customType: assignmentMessage.customType,
    message: assignmentMessage,
  });
  for (const handler of pi.events.get("message_start") ?? [])
    await handler({ message: assignmentMessage }, context);
  await assertManagedLeadRole(pi, context);
  try {
    const delegated: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "cleanup-scoped-delegate",
          {
            definition: "agent",
            label,
            task: "review the accepted plan",
            files: [localFile],
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
        const session = {
          id: DEFAULT_PI_SESSION_ID,
          path: sessionPath,
          cwd: tmpdir(),
          entries: [
            {
              type: "custom",
              customType: "pi-herdsman-agent-definition",
              data: { sessionId: DEFAULT_PI_SESSION_ID, definition: "agent", label },
            },
            {
              type: "custom",
              customType: "pi-herdsman-agent-required-evidence",
              data: {
                version: 1,
                sessionId: DEFAULT_PI_SESSION_ID,
                requestId: cap.request.requestId,
                runId: cap.request.runId,
                ownerSessionId: cap.request.ownerSessionId,
                workspaceId: cap.request.workspaceId,
                agentLabel: cap.request.agentLabel,
                paneId: cap.request.paneId,
                projectAssignmentId: cap.request.projectAssignmentId,
                evidenceAssignmentId: cap.request.evidenceAssignmentId,
                taskEvidenceId: cap.request.taskEvidenceId,
                inheritedEvidence: cap.request.inheritedEvidence ?? [],
                localEvidence: cap.request.localEvidence ?? [],
                currentEvidenceIds: cap.request.currentEvidenceIds,
              },
            },
          ],
        };
        nativeSessions.set(DEFAULT_PI_SESSION_ID, session);
        writeValidPiSessionFile(session);
      },
    );
    assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
    const sessionId = delegated.details.session_id;
    assert.equal(sessionId, DEFAULT_PI_SESSION_ID);
    assert.equal(delegated.details.session_path, sessionPath);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted, "delegated task should be accepted by the child mailbox");
    assert.equal(accepted!.projectAssignmentId, assignment.id);
    const taskEvidence = accepted!.localEvidence![0]!;
    assert.equal(taskEvidence.id, accepted!.taskEvidenceId);
    assert.deepEqual(accepted!.requiredEvidence, [inherited, taskEvidence]);
    assert.deepEqual(accepted!.inheritedEvidence, [inherited]);
    assert.deepEqual(accepted!.localEvidence, [taskEvidence]);
    assert.deepEqual(accepted!.currentEvidenceIds, [inherited.id]);
    const sessionEntries = nativeSessions.get(sessionId)?.entries;
    assert.ok(sessionEntries, "Agent session entries are available");
    const acceptedEvidenceEntry = sessionEntries.find(
      (entry: any) => entry?.customType === "pi-herdsman-agent-required-evidence",
    ) as any;
    assert.ok(acceptedEvidenceEntry, "Agent persists accepted evidence");
    assert.deepEqual(acceptedEvidenceEntry.data.inheritedEvidence, [inherited]);
    assert.deepEqual(acceptedEvidenceEntry.data.localEvidence, [taskEvidence]);
    assert.deepEqual(acceptedEvidenceEntry.data.currentEvidenceIds, [inherited.id]);

    const mailbox = agentMailboxPath(WORKSPACE, label);
    const acceptedState = readAgentState(mailbox)!;
    writeAgentState(mailbox, {
      ...acceptedState,
      activeRequestId: undefined,
      completedRequestId: accepted!.requestId,
      updatedAt: Date.now(),
    });
    writeResult(mailbox, {
      version: 5,
      runId: accepted!.runId,
      requestId: accepted!.requestId,
      ownerSessionId: accepted!.ownerSessionId,
      workspaceId: accepted!.workspaceId,
      agentLabel: accepted!.agentLabel,
      paneId: accepted!.paneId,
      status: "completed",
      text: "completed review result",
      completedAt: Date.now(),
    });
    context.isIdle = () => false;
    emitMailboxChange(mailbox);
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, context);
    for (let attempt = 0; attempt < 100 && realFs.existsSync(mailbox); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    context.isIdle = () => true;
    const terminal = pi.entries.find(
      (entry: any) => entry?.customType === "pi-herdsman-agent-result",
    ) as any;
    assert.ok(terminal, "owner should persist delivered terminal result");
    assert.ok(
      pi.sentMessageCalls.some(
        ({ message, options }) =>
          (message as { customType?: string }).customType === "pi-herdsman-agent-result" &&
          (options as { triggerTurn?: boolean }).triggerTurn === false,
      ),
      "active owner result is delivered non-triggeringly at its turn boundary",
    );
    assert.equal(terminal.details.requestId, accepted!.requestId);
    assert.equal(terminal.details.runId, accepted!.runId);
    assert.equal(terminal.details.piSessionId, sessionId);
    assert.equal(terminal.details.piSessionFile, sessionPath);
    assert.equal(
      realFs.existsSync(mailbox),
      false,
      `normal delivery cleans mailbox: ${JSON.stringify(pi.entries.filter((entry: any) => entry?.customType === "pi_herdsman_cleanup_error"))}`,
    );

    const firstRequest = accepted!;
    const resumed = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "cleanup-scoped-continue",
          {
            session: delegated.details.session_path,
            task: "continue after result delivery cleanup",
          },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        accepted = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
        const session = {
          id: DEFAULT_PI_SESSION_ID,
          path: sessionPath,
          cwd: tmpdir(),
          entries: [
            {
              type: "custom",
              customType: "pi-herdsman-agent-definition",
              data: { sessionId: DEFAULT_PI_SESSION_ID, definition: "agent", label },
            },
            {
              type: "custom",
              customType: "pi-herdsman-agent-required-evidence",
              data: {
                version: 1,
                sessionId: DEFAULT_PI_SESSION_ID,
                requestId: cap.request.requestId,
                runId: cap.request.runId,
                ownerSessionId: cap.request.ownerSessionId,
                workspaceId: cap.request.workspaceId,
                agentLabel: cap.request.agentLabel,
                paneId: cap.request.paneId,
                projectAssignmentId: cap.request.projectAssignmentId,
                evidenceAssignmentId: cap.request.evidenceAssignmentId,
                taskEvidenceId: cap.request.taskEvidenceId,
                inheritedEvidence: cap.request.inheritedEvidence ?? [],
                localEvidence: cap.request.localEvidence ?? [],
                currentEvidenceIds: cap.request.currentEvidenceIds,
              },
            },
          ],
        };
        nativeSessions.set(DEFAULT_PI_SESSION_ID, session);
        writeValidPiSessionFile(session);
      },
    );
    assert.equal(resumed.details.ok, true, JSON.stringify(resumed.details));
    assert.equal(resumed.details.session_id, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted, "continued task should be accepted by the child mailbox");
    assert.notEqual(accepted!.requestId, firstRequest.requestId);
    assert.notEqual(accepted!.runId, firstRequest.runId);
    assert.equal(accepted!.projectAssignmentId, firstRequest.projectAssignmentId);
    assert.equal(accepted!.evidenceAssignmentId, firstRequest.evidenceAssignmentId);
    assert.deepEqual(accepted!.requiredEvidence?.slice(0, -1), firstRequest.requiredEvidence);
    assert.deepEqual(accepted!.localEvidence?.slice(0, -1), firstRequest.localEvidence);
    assert.equal(accepted!.localEvidence?.at(-1)?.id, accepted!.taskEvidenceId);

    assert.equal(
      readRequiredEvidenceSnapshot(LEAD_SESSION_ID, inherited),
      "accepted inherited plan",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(DEFAULT_PI_SESSION_ID);
    resetAgentMailbox(startup.mailbox);
    removeProjectAssignment(runtime, "repo-key", branch);
    realFs.rmSync(inherited.path, { force: true });
    realFs.rmSync(localFile, { force: true });
    realFs.rmSync(sessionPath, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
  }
});

// Runs at `depth` 1 (started by the root) and at depth 3 with the limit
// raised to 4, so continuation is exercised for a nested Agent too.
async function exerciseManagedParentResume(t: TestContext, depth: number) {
  const ancestors = seedAncestors(depth);
  if (depth > 1) {
    realFs.mkdirSync(dirname(herdsmanConfigPath()), { recursive: true });
    realFs.writeFileSync(herdsmanConfigPath(), JSON.stringify({ maxAgentDepth: 4 }));
  }
  const parentLabel = `resume-parent-${randomUUID().slice(0, 8)}`;
  const childLabel = `resume-child-${randomUUID().slice(0, 8)}`;
  const parentMailbox = agentMailboxPath(WORKSPACE, parentLabel);
  const parentSessionPath = join(PI_AGENT_ROOT, `${parentLabel}.jsonl`);
  const childSessionPath = resolve(tmpdir(), `${childLabel}.jsonl`);
  const parentSessionId = PARENT_SESSION_ID;
  const parentRequestId = randomUUID();
  const projectAssignmentId = LEAD_SESSION_ID;
  const authoritySocket = join(tmpdir(), `resume-authority-${randomUUID()}.sock`);
  process.env.HERDR_SOCKET_PATH = authoritySocket;
  const authorityRuntime = supervisionRuntime(authoritySocket);
  const authorityBranch = `resume-${randomUUID()}`;
  const inherited = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "inherited-plan.md",
    "accepted inherited plan contents",
  );
  const local = persistRequiredEvidenceSnapshot(
    projectAssignmentId,
    "local-review.md",
    "accepted local review contents",
  );
  writeProjectAssignment(authorityRuntime, {
    version: 2,
    id: projectAssignmentId,
    repoKey: "repo-key",
    branch: authorityBranch,
    text: "Current parent project",
    requiredEvidence: [inherited],
  });
  const parent = {
    ...managedState(parentLabel, parentRequestId, {
      paneId: `parent-${randomUUID()}`,
      tabId: "parent-tab",
      piSessionId: parentSessionId,
      piSessionFile: parentSessionPath,
    }),
    projectAssignmentId,
    ownerSessionId: ancestors.owner,
  };
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  writeFileSync(join(PI_AGENTS_DIR, "agent.md"), "---\nname: agent\n---\nagent\n");
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_MAILBOX = parentMailbox;
  process.env.PI_HERDSMAN_RUN_ID = parent.runId;
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = parent.ownerSessionId;
  process.env.PI_HERDSMAN_ROOT_SESSION_ID = parent.rootSessionId!;
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_LABEL = parentLabel;
  process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
  process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = JSON.stringify(["agent"]);
  process.env.HERDR_PANE_ID = parent.paneId;
  if (depth > 1) process.env.PI_HERDSMAN_DEPTH = String(depth);
  else delete process.env.PI_HERDSMAN_DEPTH;

  const identity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId: parentSessionId,
      definition: "agent",
      label: parentLabel,
    },
  };
  const parentEvidence = {
    type: "custom",
    customType: "pi-herdsman-agent-required-evidence",
    data: {
      version: 1,
      sessionId: parentSessionId,
      requestId: parentRequestId,
      runId: parent.runId,
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: parentLabel,
      paneId: parent.paneId,
      projectAssignmentId,
      evidenceAssignmentId: parentRequestId,
      inheritedEvidence: [inherited],
      localEvidence: [local],
      currentEvidenceIds: [inherited.id],
    },
  };
  const parentEntries: any[] = [identity, parentEvidence];
  const lifecycle = delegatedLifecycleExecutor(t, parent, [], "/tmp", {
    paneId: "lead-pane",
    tabId: "lead-tab",
  });
  let accepted: RequestRecord | undefined;
  let childSessionId: string | undefined;
  let childStartCount = 0;
  let childContext: ReturnType<typeof fakeAgentContext> | undefined;
  let firstDelivery: Promise<void> | undefined;
  let firstDeliveryError: unknown;
  let firstInputPromise: Promise<unknown> | undefined;
  const firstDeliveryController = new AbortController();
  const producerSettled = testGate<void>();
  const baseExec = lifecycle.exec;
  const parentPi = fakePi({
    entries: parentEntries,
    persistMessages: true,
    exec: async (command, args, options) => {
      if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: "repo-key",
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [],
            },
          }),
          stderr: "",
          code: 0,
        };
      const result = baseExec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        const label = lifecycle.paneEnvironment.PI_HERDSMAN_LABEL;
        if (label === childLabel) {
          childStartCount++;
          if (childStartCount === 1) {
            const parentEnvironment = { ...process.env };
            childSessionId = CHILD_SESSION_ID;
            Object.assign(process.env, lifecycle.paneEnvironment);
            process.env.PI_HERDSMAN_MAILBOX = agentMailboxPath(WORKSPACE, childLabel);
            process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
            process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = "[]";
            process.env.HERDR_PANE_ID = lifecycle.live.get(childLabel)!.paneId;
            const childEntries: any[] = [
              {
                type: "custom",
                customType: "pi-herdsman-agent-definition",
                data: {
                  sessionId: childSessionId,
                  definition: "agent",
                  label: childLabel,
                },
              },
            ];
            realFs.writeFileSync(
              childSessionPath,
              `${JSON.stringify({
                type: "session",
                version: 3,
                id: childSessionId,
                timestamp: new Date().toISOString(),
                cwd: "/tmp",
              })}\n${childEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
              "utf8",
            );
            nativeSessions.set(childSessionId, {
              id: childSessionId,
              path: childSessionPath,
              cwd: "/tmp",
              entries: childEntries,
            });
            childPi = fakePi({ entries: childEntries });
            registerExtension!(childPi.pi as never);
            // Native Pi clamps thinking to off when no model is selected.
            childContext = { ...fakeAgentContext(childEntries), thinkingLevel: "off" };
            childContext.sessionManager.getSessionId = () => childSessionId!;
            childContext.sessionManager.getSessionFile = () => childSessionPath;
            for (const handler of childPi.events.get("session_start") ?? [])
              await handler(undefined, childContext);
            const childMailbox = agentMailboxPath(WORKSPACE, childLabel);
            // Owned first delivery: await the known first publication
            // (captured by the parent hook) and deliver it to the real
            // child input exactly once, outside the hook. Environment
            // is restored in finally; failures join the scenario.
            firstDelivery = (async () => {
              for (;;) {
                const waitController = new AbortController();
                let captured: Awaited<ReturnType<typeof capture.next>> | undefined;
                try {
                  captured = await Promise.race([
                    capture.next(
                      AbortSignal.any([firstDeliveryController.signal, waitController.signal]),
                    ),
                    producerSettled.promise.then(() => undefined),
                  ]);
                } finally {
                  waitController.abort();
                }
                if (!captured) return;
                if (captured.mailbox !== childMailbox) continue;
                accepted = captured.request;
                const currentEnvironment = { ...process.env };
                try {
                  Object.assign(process.env, lifecycle.paneEnvironment);
                  process.env.PI_HERDSMAN_MAILBOX = childMailbox;
                  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
                  process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = "[]";
                  process.env.HERDR_PANE_ID = lifecycle.live.get(childLabel)!.paneId;
                  const inputResult = childPi!.events.get("input")![0](
                    { text: controlMarker(captured.request.requestId) },
                    childContext!,
                  ) as unknown;
                  if (
                    inputResult &&
                    typeof (inputResult as { then?: unknown }).then === "function"
                  ) {
                    firstInputPromise = inputResult as Promise<unknown>;
                    firstInputPromise.catch((error) => {
                      firstDeliveryError ??= error;
                    });
                  }
                } finally {
                  for (const key of Object.keys(process.env))
                    if (!(key in currentEnvironment)) delete process.env[key];
                  Object.assign(process.env, currentEnvironment);
                }
                return;
              }
            })();
            firstDelivery.catch(() => {});
            for (const key of Object.keys(process.env))
              if (!(key in parentEnvironment)) delete process.env[key];
            Object.assign(process.env, parentEnvironment);
          }
          if (childStartCount > 1 && childSessionId) {
            const current = lifecycle.live.get(childLabel)!;
            const sameSession = {
              ...current,
              piSessionId: childSessionId,
              piSessionFile: childSessionPath,
            };
            lifecycle.live.set(childLabel, sameSession);
            writeAgentState(agentMailboxPath(WORKSPACE, childLabel), sameSession);
            const launchedGeneration = lifecycle.generationForLabel(childLabel);
            if (launchedGeneration) launchedGeneration.state = { ...sameSession };
            const envelope = JSON.parse(result.stdout);
            envelope.result.agent.agent_session.value = childSessionId;
            result.stdout = JSON.stringify(envelope);
          }
          const mailbox = agentMailboxPath(WORKSPACE, childLabel);
          void mailbox;
        }
      }
      return result;
    },
  });
  const capture = publicationCapture({
    generationForMailbox: (mailbox) => lifecycle.generationForMailbox(mailbox),
  });
  registerExtensionForTest!(parentPi.pi as never, {
    afterRequestPublished: (mailboxPath, request) => {
      capture.hook(mailboxPath, request);
      accepted = request;
    },
  });
  const parentContext = fakeAgentContext(parentEntries);
  parentContext.sessionManager.getSessionId = () => parentSessionId;
  parentContext.sessionManager.getSessionFile = () => parentSessionPath;
  parentContext.sessionManager.getBranch = () => parentEntries;
  let childPi: ReturnType<typeof fakePi> | undefined;
  const failures: unknown[] = [];
  let primaryError: unknown;
  try {
    await parentPi.events.get("session_start")![0](undefined, parentContext);
    const delegate = parentPi.tools.find((tool) => tool.name === "delegate_agent");
    const continuation = parentPi.tools.find((tool) => tool.name === "resume_agent");
    const persistToolResult = (toolName: string, result: { details: unknown; isError?: boolean }) =>
      parentContext.sessionManager.getEntries().push({
        type: "message",
        id: randomUUID(),
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "toolResult",
          toolCallId: `${toolName}-call`,
          toolName,
          content: [{ type: "text", text: JSON.stringify(result.details) }],
          details: result.details as JsonValue,
          timestamp: Date.now(),
          isError: result.isError ?? false,
        },
      });
    assert.ok(delegate);
    assert.ok(continuation);
    const delegated = await delegate
      .execute(
        "managed-parent-delegation",
        {
          definition: "agent",
          label: childLabel,
          task: "review plan",
          files: [local.path],
          retain: true,
        },
        undefined,
        undefined,
        parentContext,
      )
      .finally(() => producerSettled.resolve());
    await firstDelivery;
    if (firstDeliveryError !== undefined) throw firstDeliveryError;
    assert.equal(delegated.details.ok, true, JSON.stringify(delegated.details));
    persistToolResult("delegate_agent", delegated);
    assert.equal(delegated.details.session_id, childSessionId);
    assert.equal(delegated.details.session_path, childSessionPath);
    const childMailbox = agentMailboxPath(WORKSPACE, childLabel);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.equal(accepted!.ownerSessionId, parentSessionId);
    assert.equal(accepted!.projectAssignmentId, projectAssignmentId);
    const firstTask = accepted!.localEvidence![0]!;
    assert.equal(accepted!.taskEvidenceId, firstTask.id);
    assert.ok("path" in firstTask);
    assert.equal(
      readRequiredEvidenceSnapshot(firstTask.sourceAssignmentId, firstTask),
      "review plan",
    );
    assert.deepEqual(accepted!.requiredEvidence, [inherited, local, firstTask]);
    assert.deepEqual(accepted!.inheritedEvidence, [inherited, local]);
    assert.deepEqual(accepted!.currentEvidenceIds, [inherited.id]);
    assert.deepEqual(accepted!.localEvidence, [firstTask]);
    assert.ok(
      accepted!.text.includes("accepted inherited plan contents") ||
        accepted!.text.includes("Current evidence — reference-only batch"),
      "nested Agent receives the current batch inline or as a truthful reference fallback",
    );
    const firstRequest = structuredClone(accepted!);
    const childState = readAgentState(childMailbox)!;
    assert.ok(childPi && childContext);
    const childEntries = childPi.entries as any[];
    childSessionId = childSessionId!;
    process.env.PI_HERDSMAN_MAILBOX = childMailbox;
    process.env.PI_HERDSMAN_RUN_ID = childState.runId;
    process.env.PI_HERDSMAN_OWNER_SESSION_ID = childState.ownerSessionId;
    process.env.PI_HERDSMAN_OWNER_DISPLAY = `${parentLabel}:agent`;
    process.env.PI_HERDSMAN_LABEL = childLabel;
    process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
    process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = "[]";
    process.env.HERDR_PANE_ID = childState.paneId;
    const activeChildContext = childContext;
    const acceptedEvidence = childEntries.find(
      (entry) => entry?.customType === "pi-herdsman-agent-required-evidence",
    );
    assert.ok(acceptedEvidence, "child runtime persists accepted evidence");
    assert.equal(acceptedEvidence.data.requestId, firstRequest.requestId);
    const { createManagedAgentEvidenceUpdater } = await import("./managed-agent-runtime.ts");
    const updateEvidence = createManagedAgentEvidenceUpdater(childPi.pi as never);
    const firstLocal = await updateEvidence(
      "remove-local-evidence",
      { text: "retain this local note" },
      undefined,
      undefined,
      activeChildContext,
    );
    const removedLocal = await updateEvidence(
      "add-local-evidence",
      { text: "remove this local note" },
      undefined,
      undefined,
      activeChildContext,
    );
    const removedItem = removedLocal.details.evidence.find(
      (item) => !firstLocal.details.evidence.some((previous) => previous.id === item.id),
    )!;
    await updateEvidence(
      "remove-local-evidence",
      { remove: [removedItem.id] },
      undefined,
      undefined,
      activeChildContext,
    );
    const updatedAcceptedEvidence = [...(childPi.entries as any[])]
      .reverse()
      .find((entry) => entry?.customType === "pi-herdsman-agent-required-evidence")!.data;
    assert.deepEqual(
      updatedAcceptedEvidence.currentEvidenceIds,
      [inherited.id],
      "local evidence retention preserves the inherited current batch",
    );
    for (const handler of childPi.events.get("agent_start") ?? [])
      await handler(undefined, activeChildContext);
    const control = childPi.events.get("input")![0](
      { text: controlMarker(firstRequest.requestId) },
      activeChildContext,
    ) as InputEventResult;
    assert.ok(["handled", "transform"].includes(control.action));
    childPi.events.get("message_end")![0](
      { message: { role: "assistant", content: "Reviewed." } },
      activeChildContext,
    );
    await childPi.events.get("turn_end")![0](
      {
        outcome: "completed",
        message: { role: "assistant", content: "Reviewed." },
        messageEntryId: "review-result",
      },
      activeChildContext,
    );
    await childPi.events.get("agent_before_settle")![0](
      { outcome: "completed" },
      activeChildContext,
    );
    await childPi.events.get("agent_settled")![0]({ aborted: false }, activeChildContext);
    if (firstInputPromise) await firstInputPromise;
    for (
      let attempt = 0;
      attempt < 50 && !readResult(childMailbox, firstRequest.requestId);
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      readResult(childMailbox, firstRequest.requestId)?.text,
      "Reviewed.",
      JSON.stringify({
        state: readAgentState(childMailbox),
        result: readResult(childMailbox, firstRequest.requestId),
        control,
      }),
    );
    for (let attempt = 0; attempt < 100 && realFs.existsSync(childMailbox); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      realFs.existsSync(childMailbox),
      false,
      "parent watcher should deliver and remove the child mailbox",
    );
    const terminal = parentEntries.find(
      (entry) => entry?.customType === "pi-herdsman-agent-result",
    );
    assert.ok(terminal, "registered managed parent persists child terminal result");
    assert.equal(terminal.details.ownerSessionId, parentSessionId);
    assert.equal(terminal.details.requestId, firstRequest.requestId);
    assert.equal(terminal.details.runId, firstRequest.runId);
    assert.equal(terminal.details.piSessionId, childSessionId);
    assert.equal(terminal.details.piSessionFile, childSessionPath);

    let parentEntryId: string | null = null;
    const persistedChildEntries = childEntries.map((entry) => {
      const persisted = {
        ...entry,
        id: randomUUID(),
        parentId: parentEntryId,
        timestamp: new Date().toISOString(),
      };
      parentEntryId = persisted.id;
      return persisted;
    });
    realFs.writeFileSync(
      childSessionPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: childSessionId,
        timestamp: new Date().toISOString(),
        cwd: "/tmp",
      })}\n${persistedChildEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );

    process.env.PI_HERDSMAN_MAILBOX = parentMailbox;
    process.env.PI_HERDSMAN_RUN_ID = parent.runId;
    process.env.PI_HERDSMAN_OWNER_SESSION_ID = parent.ownerSessionId;
    process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
    process.env.PI_HERDSMAN_LABEL = parentLabel;
    process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
    process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = JSON.stringify(["agent"]);
    process.env.HERDR_PANE_ID = parent.paneId;
    const resumed: any = await driveGenerationResponses(
      (signal) =>
        continuation.execute(
          "managed-parent-continuation",
          {
            session: childSessionPath,
            task: "continue with the same accepted plan",
          },
          signal,
          undefined,
          parentContext,
        ),
      capture,
    );
    assert.equal(resumed.details.ok, true, JSON.stringify(resumed.details));
    persistToolResult("resume_agent", resumed);
    assert.equal(resumed.details.session_id, childSessionId);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(accepted);
    assert.notEqual(accepted!.requestId, firstRequest.requestId);
    assert.notEqual(accepted!.runId, firstRequest.runId);
    assert.equal(accepted!.ownerSessionId, parentSessionId);
    assert.equal(accepted!.projectAssignmentId, firstRequest.projectAssignmentId);
    const retainedNote = firstLocal.details.evidence.find(
      (item) => item.id !== inherited.id && item.id !== local.id && item.id !== firstTask.id,
    )!;
    const nextTask = accepted!.localEvidence!.find((item) => item.id === accepted!.taskEvidenceId)!;
    assert.ok("path" in nextTask);
    assert.notEqual(nextTask.id, firstTask.id);
    assert.equal(
      readRequiredEvidenceSnapshot(nextTask.sourceAssignmentId, nextTask),
      "continue with the same accepted plan",
    );
    assert.deepEqual(accepted!.requiredEvidence, [
      inherited,
      local,
      firstTask,
      retainedNote,
      nextTask,
    ]);
    assert.deepEqual(accepted!.inheritedEvidence, [inherited, local]);
    assert.deepEqual(accepted!.localEvidence, [firstTask, retainedNote, nextTask]);
    assert.deepEqual(
      accepted!.currentEvidenceIds,
      [inherited.id],
      "continuation preserves access to the inherited current batch",
    );
    assert.ok(
      accepted!.localEvidence?.some((item) => item.id === retainedNote.id),
      "continued request retains the remaining local note",
    );
    assert.ok(
      !accepted!.localEvidence?.some((item) => item.id === removedItem.id),
      "continued request excludes the removed local note",
    );
    assert.ok(
      !accepted!.requiredEvidence.some((item) => item.id === removedItem.id),
      "removed local evidence is not revived in inherited evidence",
    );
    const interruptedState = readAgentState(childMailbox)!;
    const resultError = {
      code: "write_failure" as const,
      message: "simulated result persistence failure",
      requestId: accepted!.requestId,
      runId: accepted!.runId,
      ownerSessionId: accepted!.ownerSessionId,
      workspaceId: accepted!.workspaceId,
      agentLabel: accepted!.agentLabel,
      paneId: accepted!.paneId,
      originalStatus: "completed" as const,
      attempts: 1,
      failedAt: Date.now(),
      retrySafe: false as const,
      cleanupSafe: true as const,
      nextAction: "close the Agent before continuing",
    };
    writeAgentState(childMailbox, {
      ...interruptedState,
      activeRequestId: undefined,
      completedRequestId: undefined,
      resultError,
      updatedAt: Date.now(),
    });
    childEntries.push({
      type: "custom",
      customType: "pi-herdsman-agent-required-evidence",
      data: {
        version: 1,
        sessionId: childSessionId,
        requestId: accepted!.requestId,
        runId: accepted!.runId,
        ownerSessionId: accepted!.ownerSessionId,
        workspaceId: accepted!.workspaceId,
        agentLabel: accepted!.agentLabel,
        paneId: accepted!.paneId,
        projectAssignmentId: accepted!.projectAssignmentId,
        evidenceAssignmentId: accepted!.evidenceAssignmentId,
        inheritedEvidence: accepted!.inheritedEvidence ?? [],
        localEvidence: accepted!.localEvidence ?? [],
      },
    });
    let childEntryId: string | null = null;
    const latestSessionEntries = childEntries.map((entry) => {
      const persisted = {
        ...entry,
        id: randomUUID(),
        parentId: childEntryId,
        timestamp: new Date().toISOString(),
      };
      childEntryId = persisted.id;
      return persisted;
    });
    realFs.writeFileSync(
      childSessionPath,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: childSessionId,
        timestamp: new Date().toISOString(),
        cwd: "/tmp",
      })}\n${latestSessionEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
    const closed = await parentPi.tools
      .find((tool) => tool.name === "stop_agent")!
      .execute(
        "close-after-result-error",
        { agent: childLabel },
        undefined,
        undefined,
        parentContext,
      );
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.equal(closed.details.closed_assignment.request_id, resultError.requestId);
    persistToolResult("stop_agent", closed);
    const continuedAfterClose: any = await driveGenerationResponses(
      (signal) =>
        continuation.execute(
          "continue-after-result-error-close",
          {
            session: childSessionId!,
            task: "continue without replaying the abandoned assignment",
          },
          signal,
          undefined,
          parentContext,
        ),
      capture,
    );
    assert.equal(continuedAfterClose.details.ok, true, JSON.stringify(continuedAfterClose.details));
    assert.equal(continuedAfterClose.details.session_id, childSessionId);
    assert.notEqual(continuedAfterClose.details.request_id, resultError.requestId);
    assert.equal(accepted!.evidenceAssignmentId, firstRequest.evidenceAssignmentId);
    assert.equal(
      readRequiredEvidenceSnapshot(projectAssignmentId, inherited),
      "accepted inherited plan contents",
    );
    assert.equal(
      readRequiredEvidenceSnapshot(projectAssignmentId, local),
      "accepted local review contents",
    );
    assert.ok(firstRequest.evidenceAssignmentId);
    assert.equal(
      readRequiredEvidenceSnapshot(firstRequest.evidenceAssignmentId, retainedNote),
      "retain this local note",
    );
  } catch (error) {
    primaryError = error;
  } finally {
    firstDeliveryController.abort();

    const attempt = async (step: () => unknown) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    if (firstDelivery)
      await attempt(async () => {
        try {
          await firstDelivery;
        } catch (error) {
          // AbortError from cleanup cancellation is expected; real
          // delivery failures surface through the scenario join.
          if ((error as { name?: string })?.name !== "AbortError") throw error;
        }
        if (firstDeliveryError !== undefined) throw firstDeliveryError;
      });
    await attempt(async () => childPi?.events.get("session_shutdown")?.[0]?.());
    await attempt(async () => parentPi.events.get("session_shutdown")?.[0]?.());
    await attempt(async () => resetAgentMailbox(parentMailbox));
    await attempt(async () => resetAgentMailbox(agentMailboxPath(WORKSPACE, childLabel)));
    await attempt(async () => {
      nativeSessions.delete(CHILD_SESSION_ID);
      nativeSessions.delete("11111111-1111-4111-111111111111");
    });
    await attempt(async () => realFs.rmSync(inherited.path, { force: true }));
    await attempt(async () => realFs.rmSync(local.path, { force: true }));
    await attempt(async () => realFs.rmSync(parentSessionPath, { force: true }));
    await attempt(async () => realFs.rmSync(childSessionPath, { force: true }));
    await attempt(async () =>
      removeProjectAssignment(authorityRuntime, "repo-key", authorityBranch),
    );
    await attempt(async () => {
      delete process.env.HERDR_SOCKET_PATH;
      delete process.env.PI_HERDSMAN_DEPTH;
    });
    await attempt(async () => ancestors.cleanup());
    if (depth > 1) await attempt(async () => realFs.rmSync(herdsmanConfigPath(), { force: true }));
  }
  if (primaryError !== undefined && failures.length > 0)
    throw new AggregateError(
      [primaryError, ...failures],
      "Managed parent resume failed with cleanup failures",
    );
  if (primaryError !== undefined) throw primaryError;
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Managed parent resume cleanup failed");
}

test("managed parent resumes its completed scoped child after normal cleanup with accepted evidence", async (t) => {
  await exerciseManagedParentResume(t, 1);
});

test("a depth-3 Agent continues its completed child with the limit at 4", async (t) => {
  await exerciseManagedParentResume(t, 3);
});

test("continuation after a later unscoped assignment does not revive prior required evidence", async (t) => {
  setLeadEnvironment();
  const name = `unscoped-resume-${randomUUID().slice(0, 8)}`;
  const sessionId = DEFAULT_PI_SESSION_ID;
  const path = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const scopedRequestId = randomUUID();
  const unscopedRequestId = randomUUID();
  const scopedProjectId = randomUUID();
  const scopedEvidenceId = randomUUID();
  const plan = persistRequiredEvidenceSnapshot(
    scopedProjectId,
    "old-plan.md",
    "obsolete plan must not return",
  );
  const review = persistRequiredEvidenceSnapshot(
    scopedProjectId,
    "old-review.md",
    "obsolete review must not return",
  );
  const state = managedState(name);
  const currentState = {
    ...state,
    piSessionId: sessionId,
    piSessionFile: path,
    agentDefinition: name,
    completedRequestId: unscopedRequestId,
    projectAssignmentId: undefined,
    lastAck: {
      requestId: unscopedRequestId,
      accepted: true,
      acknowledgedAt: Date.now(),
    },
  };
  const session = {
    id: sessionId,
    path,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId, definition: name, label: name },
      },
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: {
          version: 1,
          sessionId,
          requestId: scopedRequestId,
          runId: state.runId,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: name,
          paneId: state.paneId,
          projectAssignmentId: scopedProjectId,
          evidenceAssignmentId: scopedEvidenceId,
          inheritedEvidence: [plan],
          localEvidence: [review],
        },
      },
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: {
          version: 1,
          sessionId,
          requestId: unscopedRequestId,
          runId: state.runId,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: name,
          paneId: state.paneId,
          inheritedEvidence: [],
          localEvidence: [],
        },
      },
      // A stale scoped entry after the clearing marker must not override mailbox identity.
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: {
          version: 1,
          sessionId,
          requestId: randomUUID(),
          runId: state.runId,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: name,
          paneId: state.paneId,
          projectAssignmentId: scopedProjectId,
          evidenceAssignmentId: scopedEvidenceId,
          inheritedEvidence: [plan],
          localEvidence: [review],
        },
      },
    ],
  };
  writeValidPiSessionFile(session);
  realFs.writeFileSync(promptPath, "saved prompt", "utf8");
  writePromptDefinition(definitionPath, name, promptPath);
  nativeSessions.set(sessionId, session);
  const savedMailbox = agentMailboxPath(WORKSPACE, name);
  resetAgentMailbox(savedMailbox);
  writeAgentState(savedMailbox, currentState);
  let continued: RequestRecord | undefined;
  const startup = startupExecutor(t, name, () => sessionId, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: false,
    countStartup: false,
  });
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    resetAgentMailbox(savedMailbox);
    const missingAuthority = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "reject-missing-scoped-history",
          { session: path, task: "must fail closed" },
          undefined,
          undefined,
          ownedSessionContext(sessionId, name),
        ),
      capture,
      async (cap) => {
        continued = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(missingAuthority.details.ok, false, JSON.stringify(missingAuthority.details));
    assert.equal(missingAuthority.details.error?.category, "invalid_request");
    assert.match(
      missingAuthority.details.error.message,
      /Cannot verify the current accepted assignment/,
    );
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
    writeAgentState(savedMailbox, currentState);
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "continue-after-unscoped",
          { session: path, task: "continue unrelated work" },
          undefined,
          undefined,
          ownedSessionContext(sessionId, name),
        ),
      capture,
      async (cap) => {
        continued = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(continued);
    assert.equal(continued!.projectAssignmentId, undefined);
    assert.equal(continued!.evidenceAssignmentId, continued!.requestId);
    assert.deepEqual(continued!.inheritedEvidence, []);
    assert.equal(continued!.requiredEvidence?.length, 1);
    assert.equal(continued!.taskEvidenceId, continued!.localEvidence?.[0]?.id);
    assert.doesNotMatch(continued!.text, /obsolete plan|obsolete review/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(sessionId);
    resetAgentMailbox(startup.mailbox);
    resetAgentMailbox(savedMailbox);
    realFs.rmSync(path, { force: true });
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
    realFs.rmSync(plan.path, { force: true });
    realFs.rmSync(review.path, { force: true });
  }
});

test("verified stop proof continues the exact accepted saved session", async (t) => {
  setLeadEnvironment();
  const cases = [
    {
      name: "legacy pair",
      tool: "close_agent",
      action: "close",
      expected: true,
    },
    { name: "new pair", tool: "stop_agent", action: "stop", expected: true },
    {
      name: "legacy name/new action",
      tool: "close_agent",
      action: "stop",
      expected: false,
    },
    {
      name: "new name/legacy action",
      tool: "stop_agent",
      action: "close",
      expected: false,
    },
    {
      name: "missing accepted request",
      tool: "stop_agent",
      action: "stop",
      expected: false,
      missingRequest: true,
    },
    {
      name: "partial cleanup",
      tool: "stop_agent",
      action: "stop",
      expected: false,
      partial: true,
    },
    {
      name: "conflicting request proof",
      tool: "stop_agent",
      action: "stop",
      expected: false,
      conflictRequest: true,
    },
    {
      name: "conflicting session proof",
      tool: "stop_agent",
      action: "stop",
      expected: false,
      conflictSession: true,
    },
  ];
  for (const testCase of cases) {
    const name = `stop-proof-${randomUUID().slice(0, 8)}`;
    const sessionId = DEFAULT_PI_SESSION_ID;
    const path = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
    const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
    const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
    const requestId = randomUUID();
    const state = managedState(name);
    const session = {
      id: sessionId,
      path,
      cwd: "/tmp",
      entries: [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: { sessionId, definition: name, label: name },
        },
        {
          type: "custom",
          customType: "pi-herdsman-agent-required-evidence",
          data: {
            version: 1,
            sessionId,
            requestId,
            runId: state.runId,
            ownerSessionId: state.ownerSessionId,
            workspaceId: state.workspaceId,
            agentLabel: name,
            paneId: state.paneId,
            inheritedEvidence: [],
            localEvidence: [],
          },
        },
      ],
    };
    writeValidPiSessionFile(session);
    realFs.writeFileSync(promptPath, "saved prompt", "utf8");
    writePromptDefinition(definitionPath, name, promptPath);
    nativeSessions.set(sessionId, session);
    const savedMailbox = agentMailboxPath(WORKSPACE, name);
    resetAgentMailbox(savedMailbox);
    let continued: RequestRecord | undefined;
    const startup = startupExecutor(t, name, () => sessionId, {
      reportNullSession: false,
      testCwd: "/tmp",
      testRunId: AGENT_ID,
      includeResult: false,
      closePaneOnClose: false,
      countStartup: false,
    });
    const proof = {
      owner_session_id: state.ownerSessionId,
      session_id: sessionId,
      session_path: path,
      run_id: state.runId,
      request_id: requestId,
      agent: name,
      definition: name,
      pane_id: state.paneId,
      workspace_id: state.workspaceId,
    };
    const pi = fakePi({
      exec: startup.exec,
      entries: [
        {
          type: "message",
          message: {
            role: "toolResult",
            toolName: "delegate_agent",
            isError: false,
            details: {
              ok: true,
              owner_session_id: state.ownerSessionId,
              session_id: sessionId,
              session_path: path,
              ...(testCase.missingRequest ? {} : { request_id: requestId }),
              agent: name,
              definition: name,
            },
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolName: testCase.tool,
            details: {
              ok: true,
              action: testCase.action,
              ...(testCase.partial ? { cleanup_error: "cleanup incomplete" } : {}),
              closed_assignment: {
                ...proof,
                ...(testCase.conflictRequest ? { request_id: randomUUID() } : {}),
                ...(testCase.conflictSession ? { session_id: randomUUID() } : {}),
              },
            },
          },
        },
      ],
    });
    const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
    registerExtensionForTest!(pi.pi as never, {
      afterRequestPublished: capture.hook,
    });
    seedLeadRole(fakeContext(pi.entries));
    await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
    try {
      const result = await driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "continue-after-verified-stop",
            { session: path, task: "continue the accepted assignment" },
            undefined,
            undefined,
            fakeContext(pi.entries),
          ),
        capture,
        async (cap) => {
          continued = cap.request;
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      assert.equal(
        result.details.ok,
        testCase.expected,
        `${testCase.name}: ${JSON.stringify(result.details)}`,
      );
      if (testCase.expected) {
        assert.equal(result.details.session_id, sessionId);
        assert.notEqual(result.details.run_id, state.runId);
        assert.notEqual(result.details.request_id, requestId);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.ok(continued, testCase.name);
        assert.equal(continued!.ownerSessionId, state.ownerSessionId);
        assert.equal(continued!.agentLabel, name);
        assert.notEqual(continued!.runId, state.runId);
      } else {
        assert.equal(continued, undefined, testCase.name);
      }
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      nativeSessions.delete(sessionId);
      resetAgentMailbox(startup.mailbox);
      resetAgentMailbox(savedMailbox);
      realFs.rmSync(path, { force: true });
      realFs.rmSync(definitionPath, { force: true });
      realFs.rmSync(promptPath, { force: true });
    }
  }
});

test("ordinary unscoped accepted session continues after mailbox cleanup", async (t) => {
  setLeadEnvironment();
  const name = `unscoped-retired-${randomUUID().slice(0, 8)}`;
  const sessionId = DEFAULT_PI_SESSION_ID;
  const path = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const requestId = randomUUID();
  const state = managedState(name);
  const markerData = {
    version: 1,
    sessionId,
    requestId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: name,
    paneId: state.paneId,
    inheritedEvidence: [] as ReturnType<typeof persistRequiredEvidenceSnapshot>[],
    localEvidence: [],
  };
  const session = {
    id: sessionId,
    path,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId, definition: name, label: name },
      },
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: markerData,
      },
    ],
  };
  writeValidPiSessionFile(session);
  realFs.writeFileSync(promptPath, "saved prompt", "utf8");
  writePromptDefinition(definitionPath, name, promptPath);
  nativeSessions.set(sessionId, session);
  const savedMailbox = agentMailboxPath(WORKSPACE, name);
  resetAgentMailbox(savedMailbox); // Normal cleanup leaves no authoritative mailbox state.
  let continued: RequestRecord | undefined;
  const startup = startupExecutor(t, name, () => sessionId, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: false,
    countStartup: false,
  });
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  let malformedEvidence: ReturnType<typeof persistRequiredEvidenceSnapshot> | undefined;
  try {
    malformedEvidence = persistRequiredEvidenceSnapshot(
      randomUUID(),
      "malformed.txt",
      "must not be ignored",
    );
    markerData.inheritedEvidence = [malformedEvidence];
    writeValidPiSessionFile(session);
    const malformed = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "reject-malformed-unscoped",
          { session: path, task: "must fail closed" },
          undefined,
          undefined,
          ownedSessionContext(sessionId, name),
        ),
      capture,
      async (cap) => {
        continued = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(malformed.details.ok, false, JSON.stringify(malformed.details));
    assert.equal(malformed.details.error?.category, "invalid_request");
    assert.match(malformed.details.error.message, /malformed required-evidence metadata/);
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
    markerData.inheritedEvidence = [];
    writeValidPiSessionFile(session);
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "continue-retired-unscoped",
          { session: path, task: "continue ordinary work" },
          undefined,
          undefined,
          ownedSessionContext(sessionId, name),
        ),
      capture,
      async (cap) => {
        continued = cap.request;
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(continued);
    assert.equal(continued!.projectAssignmentId, undefined);
    assert.equal(continued!.requiredEvidence?.length, 1);
    assert.equal(continued!.taskEvidenceId, continued!.localEvidence?.[0]?.id);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(sessionId);
    resetAgentMailbox(startup.mailbox);
    resetAgentMailbox(savedMailbox);
    realFs.rmSync(path, { force: true });
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
    if (malformedEvidence) realFs.rmSync(malformedEvidence.path, { force: true });
  }
});

async function continueAfterTerminalResult(
  t: TestContext,
  physical:
    | "pane_not_found"
    | "settled_shell"
    | "active"
    | "incomplete"
    | "active_saved"
    | "newer_request",
): Promise<void> {
  setLeadEnvironment();
  const name = `terminal-live-${randomUUID().slice(0, 8)}`;
  const sessionId = DEFAULT_PI_SESSION_ID;
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const promptPath = join(PI_AGENT_ROOT, `${name}-prompt.md`);
  const requestId = randomUUID();
  const state = managedState(name);
  const savedMailbox = agentMailboxPath(WORKSPACE, name);
  const session = {
    id: sessionId,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId, definition: name, label: name },
      },
      {
        type: "custom",
        customType: "pi-herdsman-agent-required-evidence",
        data: {
          version: 1,
          sessionId,
          requestId,
          runId: state.runId,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: name,
          paneId: state.paneId,
          inheritedEvidence: [],
          localEvidence: [],
        },
      },
    ],
  };
  const liveAgent = {
    ...agentFromState(state),
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: sessionPath,
    },
  };
  const history = [
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "delegate_agent",
        details: {
          ok: true,
          owner_session_id: state.ownerSessionId,
          session_id: sessionId,
          session_path: sessionPath,
          request_id: requestId,
          agent: name,
          definition: name,
        },
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-agent-result",
      details: {
        ownerSessionId: state.ownerSessionId,
        piSessionId: sessionId,
        piSessionFile: sessionPath,
        runId: state.runId,
        requestId,
        agentLabel: name,
        agentDefinition: name,
        workspaceId: state.workspaceId,
        paneId: state.paneId,
        status: "failed",
        error: { code: "aborted", message: "Agent execution was cancelled" },
      },
    },
  ];
  if (physical === "newer_request")
    history.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "resume_agent",
        details: {
          ok: true,
          owner_session_id: state.ownerSessionId,
          session_id: sessionId,
          session_path: sessionPath,
          request_id: randomUUID(),
          agent: name,
          definition: name,
        },
      },
    });
  writeValidPiSessionFile(session);
  realFs.writeFileSync(promptPath, "saved prompt", "utf8");
  writePromptDefinition(definitionPath, name, promptPath);
  nativeSessions.set(sessionId, session);
  resetAgentMailbox(savedMailbox);
  const startup = startupExecutor(t, name, () => sessionId, {});
  let paneObservations = 0;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: { agents: [liveAgent], panes: [], workspaces: [] },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (
        command === "herdr" &&
        args[0] === "pane" &&
        args[1] === "process-info" &&
        paneObservations++ === 0
      ) {
        if (physical === "active")
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                process_info: {
                  pane_id: state.paneId,
                  shell_pid: 123,
                  foreground_processes: [
                    { pid: 123, argv0: "/bin/zsh" },
                    { pid: 456, argv0: "/usr/local/bin/pi" },
                  ],
                },
              },
            }),
            stderr: "",
            code: 0,
          };
        if (physical === "settled_shell")
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                process_info: {
                  pane_id: state.paneId,
                  shell_pid: 123,
                  foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
                },
              },
            }),
            stderr: "",
            code: 0,
          };
        if (physical === "incomplete")
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                process_info: { pane_id: state.paneId, shell_pid: 123 },
              },
            }),
            stderr: "",
            code: 0,
          };
        return {
          stdout: JSON.stringify({
            id: "cli:pane:process_info",
            error: { code: "pane_not_found", message: "pane not found" },
          }),
          stderr: "",
          code: 1,
        };
      }
      return startup.exec(command, args, options);
    },
  });
  pi.entries.push(...history);
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    if (physical === "active_saved")
      writeAgentState(savedMailbox, {
        ...state,
        piSessionId: sessionId,
        piSessionFile: sessionPath,
        activeRequestId: randomUUID(),
      });
    const matchingSavedStates = listAgentStates().filter(
      ({ state: saved }) => saved.piSessionId === sessionId || saved.piSessionFile === sessionPath,
    );
    assert.equal(matchingSavedStates.length, physical === "active_saved" ? 1 : 0);
    if (physical === "active_saved") assert.ok(matchingSavedStates[0]!.state.activeRequestId);
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "terminal-live",
          { session: sessionPath, task: "continue after terminal result" },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(
      result.details.ok,
      physical === "pane_not_found" || physical === "settled_shell",
      JSON.stringify(result.details),
    );
    if (physical === "pane_not_found" || physical === "settled_shell")
      assert.equal(result.details.session_id, sessionId);
    else if (physical === "active" || physical === "incomplete")
      assert.equal(result.details.error?.category, "agent_busy");
    else assert.equal(result.details.ok, false);
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      physical === "pane_not_found" || physical === "settled_shell",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(sessionId);
    resetAgentMailbox(startup.mailbox);
    resetAgentMailbox(savedMailbox);
    realFs.rmSync(sessionPath, { force: true });
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(promptPath, { force: true });
  }
}

test("terminal result excludes only an exact Herdr record with proven physical absence", async (t) => {
  await continueAfterTerminalResult(t, "pane_not_found");
  await continueAfterTerminalResult(t, "settled_shell");
  await continueAfterTerminalResult(t, "active");
  await continueAfterTerminalResult(t, "incomplete");
  await continueAfterTerminalResult(t, "active_saved");
  await continueAfterTerminalResult(t, "newer_request");
});

test("session continuation ignores an unrelated missing live session path", async (t) => {
  setLeadEnvironment();
  const name = `stale-live-resume-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const staleLabel = `${name}-stale`;
  const staleExpectedPath = join(PI_AGENT_ROOT, `${name}-stale.jsonl`);
  const staleObservedPath = join(PI_AGENT_ROOT, `${name}-deleted.jsonl`);
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
    ],
  };
  const staleState = managedState(staleLabel, undefined, {
    ...recoveryIdentity(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: staleExpectedPath,
  });
  const staleAgent = {
    ...agentFromState(staleState),
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: staleObservedPath,
    },
  };
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\nmissing live session test\n`);
  writeValidPiSessionFile(session);
  realFs.writeFileSync(staleExpectedPath, "{}", "utf8");
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, staleState);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, name, () => session.id, {});
  let started = false;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args) && !started)
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: { agents: [staleAgent], panes: [], workspaces: [] },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") started = true;
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: sessionPath, task: "continue" },
          undefined,
          undefined,
          ownedSessionContext(session.id, name),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(result.details.session_id, session.id);
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      true,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(staleExpectedPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("session continuation keeps an exact live ID busy despite a missing path observation", async (t) => {
  setLeadEnvironment();
  const name = `stale-secondary-resume-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const staleObservedPath = join(PI_AGENT_ROOT, `${name}-deleted.jsonl`);
  const staleLabel = `${name}-stale`;
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
    ],
  };
  const staleState = managedState(staleLabel, undefined, {
    ...recoveryIdentity(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: join(PI_AGENT_ROOT, `${name}-stale.jsonl`),
  });
  const staleAgent = {
    ...agentFromState(staleState),
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: session.id,
    },
    session_path: staleObservedPath,
  };
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  realFs.writeFileSync(
    definitionPath,
    `---\nname: ${name}\n---\nexact live ID with stale path test\n`,
  );
  writeValidPiSessionFile(session);
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, staleState);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, name, () => session.id, {});
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: { agents: [staleAgent], panes: [], workspaces: [] },
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: sessionPath, task: "must wait" },
          undefined,
          undefined,
          ownedSessionContext(session.id, name),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "agent_busy");
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("session continuation keeps an exact live ID busy despite contradictory live observations", async (t) => {
  setLeadEnvironment();
  const name = `contradictory-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const unrelatedObservedPath = join(PI_AGENT_ROOT, `${name}-other.jsonl`);
  const staleLabel = `${name}-stale`;
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
    ],
  };
  const staleState = managedState(staleLabel, undefined, {
    ...recoveryIdentity(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: join(PI_AGENT_ROOT, `${name}-stale.jsonl`),
  });
  const staleAgent = {
    ...agentFromState(staleState),
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: session.id,
    },
    session_id: "22222222-2222-4222-8222-222222222222",
    session_path: unrelatedObservedPath,
  };
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  realFs.writeFileSync(
    definitionPath,
    `---\nname: ${name}\n---\nexact live ID with contradictory observations test\n`,
  );
  writeValidPiSessionFile(session);
  realFs.writeFileSync(unrelatedObservedPath, "{}", "utf8");
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, staleState);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, name, () => session.id, {});
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: { agents: [staleAgent], panes: [], workspaces: [] },
            },
          }),
          stderr: "",
          code: 0,
        };
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: sessionPath, task: "must wait" },
          undefined,
          undefined,
          ownedSessionContext(session.id, name),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "agent_busy", JSON.stringify(result.details));
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(unrelatedObservedPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("session continuation ignores removed secondary session fields", async (t) => {
  setLeadEnvironment();
  const name = `error-live-resume-${randomUUID().slice(0, 8)}`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const notDirectoryPath = join(PI_AGENT_ROOT, `${name}-not-directory`);
  const staleObservedPath = `${notDirectoryPath}/deleted.jsonl`;
  const staleExpectedPath = join(PI_AGENT_ROOT, `${name}-stale.jsonl`);
  const staleLabel = `${name}-stale`;
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: name,
        },
      },
    ],
  };
  const staleState = managedState(staleLabel, undefined, {
    ...recoveryIdentity(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: staleExpectedPath,
  });
  const staleAgent = {
    ...agentFromState(staleState),
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: session.id,
    },
    session_path: staleObservedPath,
  };
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\nlive session path error test\n`);
  writeValidPiSessionFile(session);
  realFs.writeFileSync(notDirectoryPath, "not a directory", "utf8");
  realFs.writeFileSync(staleExpectedPath, "{}", "utf8");
  resetAgentMailbox(staleMailbox);
  writeAgentState(staleMailbox, staleState);
  nativeSessions.set(session.id, session);
  const startup = startupExecutor(t, name, () => session.id, {});
  let started = false;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args) && !started)
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: { agents: [staleAgent], panes: [], workspaces: [] },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") started = true;
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await driveResponses(
      () =>
        registeredAgentTool(pi, "continue").execute(
          "id",
          { session: sessionPath, task: "must wait" },
          undefined,
          undefined,
          ownedSessionContext(session.id, name),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "agent_busy");
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(notDirectoryPath, { force: true });
    realFs.rmSync(staleExpectedPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("session continuation fails closed on an unrelated malformed persisted mailbox path", async (t) => {
  setLeadEnvironment();
  const name = `error-resume-${randomUUID().slice(0, 8)}`;
  const label = `${name}-agent`;
  const definitionPath = join(PI_AGENTS_DIR, `${name}.md`);
  const sessionPath = join(PI_AGENT_ROOT, `${name}-session.jsonl`);
  const invalidPersistedPath = `${join(
    PI_AGENT_ROOT,
    `${name}-invalid-session`,
  )}\u0000/session.jsonl`;
  const session = {
    id: DEFAULT_PI_SESSION_ID,
    path: sessionPath,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: DEFAULT_PI_SESSION_ID,
          definition: name,
          label: `${name}-agent`,
        },
      },
    ],
  };
  const identity = {
    ...recoveryIdentity(label),
    piSessionId: session.id,
    piSessionFile: session.path,
  };
  realFs.writeFileSync(definitionPath, `---\nname: ${name}\n---\npersisted path error test\n`);
  writeValidPiSessionFile(session);
  nativeSessions.set(session.id, session);
  const staleLabel = `${name}-stale`;
  const staleMailbox = agentMailboxPath(WORKSPACE, staleLabel);
  resetAgentMailbox(staleMailbox);
  // A regular-file child is ENOENT on Windows and intentionally treated as
  // stale; the NUL path is the host-independent malformed input rejected by
  // realpathSync without adding a platform-specific mock seam.
  // Continuation scans all managed states and fails closed on malformed
  // persisted paths, even when the malformed state is unrelated to the target.
  writeAgentState(staleMailbox, {
    ...managedState(staleLabel),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: invalidPersistedPath,
  });
  const startup = startupExecutor(t, label, () => session.id, {});
  const pi = fakePi({
    exec: leadExec(label, "idle", session.id, session.id, identity),
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    await assert.rejects(
      driveResponses(
        () =>
          registeredAgentTool(pi, "continue").execute(
            "id",
            { session: sessionPath, task: "must fail closed" },
            undefined,
            undefined,
            ownedSessionContext(session.id, label),
          ),
        capture,
        async (cap) => {
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      ),
      (error: unknown) => {
        assert.match(String(error), /could not canonicalize/);
        return true;
      },
    );
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && ["start", "prompt"].includes(args[1] ?? "")),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(session.id);
    resetAgentMailbox(staleMailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(definitionPath, { force: true });
    realFs.rmSync(sessionPath, { force: true });
  }
});

test("rejects known generated-label envelope overflow before startup", async (t) => {
  setLeadEnvironment();
  const label = "agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  realFs.rmSync(startup.mailbox, { recursive: true, force: true });
  const mailboxLimit = 64 * 1024;
  realFs.mkdirSync(join(PI_AGENT_ROOT, "pi-herdsman"), { recursive: true });
  realFs.writeFileSync(
    join(PI_AGENT_ROOT, "pi-herdsman", "config.json"),
    JSON.stringify({ mailboxPayloadLimitBytes: mailboxLimit }),
  );
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const emptyEnvelope = requestRecordBytes(label, "", "");
  const task = "x".repeat(mailboxLimit - emptyEnvelope + 1);
  assert.equal(requestRecordBytes(label, "", task) > mailboxLimit, true);
  assert.equal(requestRecordBytes(label, "", task) <= MAILBOX_PROTOCOL_LIMIT_BYTES, true);
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", task },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.notEqual(result.details.error.rollbackOccurred, true);
    assert.equal(startup.getCount(), 0);
    assert.equal(realFs.existsSync(startup.mailbox), false);
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(join(PI_AGENT_ROOT, "pi-herdsman", "config.json"), {
      force: true,
    });
  }
});

test("revalidates automatic-label collision sizing before startup", async () => {
  setLeadEnvironment();
  const occupiedLabel = "agent";
  const occupiedMailbox = agentMailboxPath(WORKSPACE, occupiedLabel);
  const replacementMailbox = agentMailboxPath(WORKSPACE, "agent-2");
  const occupiedState = managedState(occupiedLabel);
  const pi = fakePi({
    exec: leadExec("other-agent", "idle", DEFAULT_PI_SESSION_ID),
  });
  registerExtension!(pi.pi as never);
  realFs.rmSync(replacementMailbox, { recursive: true, force: true });
  writeAgentState(occupiedMailbox, occupiedState);
  writeRequest(occupiedMailbox, {
    version: 5,
    runId: occupiedState.runId,
    requestId: REQUEST_ID,
    ownerSessionId: occupiedState.ownerSessionId,
    workspaceId: occupiedState.workspaceId,
    agentLabel: occupiedState.agentLabel,
    paneId: occupiedState.paneId,
    kind: "task",
    text: "occupied request",
    createdAt: Date.now(),
  });
  const occupiedSnapshot = readFileSync(`${occupiedMailbox}/state.json`, "utf8");
  const initialEnvelope = requestRecordBytes(occupiedLabel, "", "");
  // This fits the initial `agent` identity but exceeds the envelope after
  // the collision selects `agent-2`.
  const task = "x".repeat(MAILBOX_PROTOCOL_LIMIT_BYTES - initialEnvelope);
  assert.equal(requestRecordBytes(occupiedLabel, "", task) <= MAILBOX_PROTOCOL_LIMIT_BYTES, true);
  assert.equal(requestRecordBytes("agent-2", "", task) > MAILBOX_PROTOCOL_LIMIT_BYTES, true);
  try {
    const result = await registeredAgentTool(pi, "delegate").execute(
      "id",
      { definition: "agent", task },
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.notEqual(result.details.error.rollbackOccurred, true);
    assert.equal(pi.calls.filter((args) => args[0] === "agent" && args[1] === "start").length, 0);
    assert.equal(realFs.existsSync(replacementMailbox), false);
    assert.equal(readFileSync(`${occupiedMailbox}/state.json`, "utf8"), occupiedSnapshot);
    assert.ok(readRequest(occupiedMailbox, REQUEST_ID));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(occupiedMailbox);
    resetAgentMailbox(replacementMailbox);
  }
});

test("fresh mailbox claim collision retries without touching the occupied mailbox", async (t) => {
  setLeadEnvironment();
  const occupiedMailbox = agentMailboxPath(WORKSPACE, "agent");
  const replacementMailbox = agentMailboxPath(WORKSPACE, "agent-2");
  resetAgentMailbox(occupiedMailbox);
  resetAgentMailbox(replacementMailbox);
  const releaseOccupiedClaim = claimAgentMailbox(occupiedMailbox);
  const occupiedContents = realFs.readdirSync(occupiedMailbox).sort();
  const startup = startupExecutor(t, "agent-2", () => DEFAULT_PI_SESSION_ID, {});
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = fakeContext(pi.entries);
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", task: "retry after claim collision" },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error, undefined);
    assert.equal(startup.getCount(), 2);
    assert.deepEqual(realFs.readdirSync(occupiedMailbox).sort(), occupiedContents);
    assert.equal(readAgentState(occupiedMailbox), undefined);
    assert.equal(readRequest(occupiedMailbox, REQUEST_ID), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    releaseOccupiedClaim();
    resetAgentMailbox(occupiedMailbox);
    resetAgentMailbox(replacementMailbox);
  }
});

test("lost mailbox labels remain reserved until explicit close", async () => {
  setLeadEnvironment();
  const label = "lost-reserved-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const state = managedState(label, REQUEST_ID, recoveryIdentity(label));
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  const pi = fakePi({ exec: cascadeExecutor([]).exec });
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result = await registeredAgentTool(pi, "delegate").execute(
      "id",
      { definition: "agent", label, task: "replace" },
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    assert.equal(result.details.error.category, "agent_label_exists");
    assert.ok(readAgentState(mailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("rolls back fresh assignment when the authoritative pane makes the request too large", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const label = "agent";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: false,
    countStartup: true,
  });
  realFs.rmSync(startup.mailbox, { recursive: true, force: true });
  let started = false;
  let stopped = false;
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: "startup-pane",
                shell_pid: 123,
                foreground_process_group_id: started && !stopped ? 999 : 123,
                foreground_processes:
                  started && !stopped
                    ? [
                        { pid: 123, argv0: "/bin/zsh" },
                        { pid: 999, argv0: "/usr/local/bin/pi" },
                      ]
                    : [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && isPreservePaneStop(args)) stopped = true;
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") started = true;
      return result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  const context = fakeContext(pi.entries);
  await pi.events.get("session_start")![0](undefined, context);
  const sample = persistRequiredEvidenceSnapshot(randomUUID(), "work-assignment.md", "");
  assert.ok("path" in sample && sample.ref);
  const nextRef = sample.ref.replace(/#(\d+)$/, (_, n) => `#${Number(n) + 1}`);
  const snapshot = { ...sample, ref: nextRef };
  const metadata = {
    evidenceAssignmentId: snapshot.sourceAssignmentId,
    taskEvidenceId: snapshot.id,
    requiredEvidence: [snapshot],
    inheritedEvidence: [],
    localEvidence: [snapshot],
    currentEvidenceIds: [],
  };
  const evidenceBytes = Buffer.byteLength(JSON.stringify(metadata)) - 1;
  const preflightEnvelope = requestRecordBytes(label, "", "") + evidenceBytes;
  const task = "x".repeat(131072 - preflightEnvelope);
  assert.equal(requestRecordBytes(label, "", task) + evidenceBytes <= 131072, true);
  assert.equal(requestRecordBytes(label, "startup-pane", task) + evidenceBytes > 131072, true);
  realFs.rmSync(sample.path, { force: true });
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task },
          undefined,
          undefined,
          context,
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.category, "rollback_failure");
    assert.equal(result.details.error.rollbackOccurred, true);
    assert.ok(startup.getCount() > 0, "overflow must reach authoritative pane");
    assert.deepEqual(
      realFs.existsSync(startup.mailbox) ? realFs.readdirSync(startup.mailbox) : [],
      ["startup.json", "state.json"],
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }

  const reuse = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  const reuseCapture = publicationCapture({ generationForMailbox: () => reuse.generation() });
  const reusePi = fakePi({ exec: reuse.exec });
  registerExtensionForTest!(reusePi.pi as never, {
    afterRequestPublished: reuseCapture.hook,
  });
  const reuseContext = fakeContext(reusePi.entries);
  try {
    await reusePi.events.get("session_start")![0](undefined, reuseContext);
    const result: any = await driveGenerationResponses(
      () =>
        registeredAgentTool(reusePi, "delegate").execute(
          "id",
          {
            definition: "agent",
            task: "retry after rollback",
          },
          undefined,
          undefined,
          reuseContext,
        ),
      reuseCapture,
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
  } finally {
    reusePi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(reuse.mailbox);
  }
});

test("rejects invalid assignment prerequisites before lifecycle mutation", async () => {
  setLeadEnvironment();
  const pi = fakePi();
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  const callsAfterActivation = pi.calls.length;
  const cases = [
    {
      operation: "delegate",
      params: {},
      message: "delegate requires definition",
    },
    {
      operation: "continue",
      params: { task: "missing session" },
      message: "continue requires session",
    },
    {
      operation: "delegate",
      params: { definition: " \t", task: " \t" },
      message: "Agent definition  \t was not found",
    },
    {
      operation: "delegate",
      params: { definition: "agent" },
      message: "delegate requires task",
    },
    {
      operation: "delegate",
      params: { definition: "agent", task: " \t" },
      message: "Message must not be empty",
    },
  ];

  for (const { operation, params, message } of cases) {
    const result = await registeredAgentTool(pi, operation).execute(
      "id",
      params,
      undefined,
      undefined,
      fakeContext(pi.entries),
    );

    assert.equal(result.details.error.category, "invalid_request");
    assert.equal(result.details.error.message, message);
    assert.ok(
      pi.calls
        .slice(callsAfterActivation)
        .every((args) => (args[0] === "status" && args[1] === "--json") || isApiSnapshot(args)),
      `invalid assignment prerequisite made unexpected calls: ${JSON.stringify(pi.calls.slice(callsAfterActivation))}`,
    );
  }
});

test("delegate keeps an explicit human-readable label", async (t) => {
  setLeadEnvironment();
  const label = "review-map";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  const pi = fakePi({ exec: startup.exec });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task: "map" },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(result.details.agent, label);
    assert.equal(readAgentState(startup.mailbox)?.agentLabel, label);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
});

test("rejects an invalid generated collision label after releasing its claim", async () => {
  setLeadEnvironment();
  const label = "a" + "b".repeat(31);
  const definitionPath = join(PI_AGENTS_DIR, `${label}.md`);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const visibleMailbox = agentMailboxPath(WORKSPACE, "other-agent");
  realFs.writeFileSync(definitionPath, `---\nname: ${label}\n---\nlong-name collision test\n`);
  writeAgentState(visibleMailbox, managedState("other-agent"));
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "--version")
        return { stdout: "0.8.0", stderr: "", code: 0 };
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents: JSON.parse(listResponse("other-agent")).agents,
                panes: [
                  {
                    pane_id: "registered-pane",
                    workspace_id: WORKSPACE,
                    cwd: "/tmp",
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: DEFAULT_PI_SESSION_ID,
                    },
                  },
                ],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const capture = publicationCapture();
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  const context = fakeContext(pi.entries);
  context.isProjectTrusted = () => {
    // Simulate the mailbox becoming visible after the assignment snapshot.
    writeAgentState(mailbox, managedState(label));
    return true;
  };

  try {
    const result = await registeredAgentTool(pi, "delegate").execute(
      "id",
      {
        definition: label,
        task: "reject the oversized generated collision label",
      },
      undefined,
      undefined,
      context,
    );
    assert.equal(result.details.error.category, "invalid_request");
    assert.equal(result.details.error.operation, "delegate");
    assert.equal(result.details.error.rollbackOccurred, false);
    assert.match(result.details.error.message, /Agent label must start/);
    assert.equal(realFs.existsSync(join(mailbox, ".starting")), false);
    assert.equal(
      pi.calls.some((args) => args[0] === "pane"),
      false,
      "generated-label rejection must not mutate Herdr topology",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(mailbox, { recursive: true, force: true });
    realFs.rmSync(visibleMailbox, { recursive: true, force: true });
    realFs.unlinkSync(definitionPath);
  }
});

for (const mode of ["delayed", "null", "missing", "aborted", "wrong-generation"]) {
  test(`assignment launch settles official Pi session identity: ${mode}`, async (t) => {
    setLeadEnvironment();
    const label = `session-${mode}`;
    const controller = new AbortController();
    const succeeds = mode === "delayed" || mode === "null";
    let elapsed = 0;
    let advance: NodeJS.Immediate | undefined;
    const startup = startupExecutor(
      t,
      label,
      (count) => {
        if (mode === "wrong-generation" || (succeeds && count > (mode === "null" ? 1 : 2)))
          return DEFAULT_PI_SESSION_ID;
        if (mode === "aborted") {
          advance = setImmediate(() => controller.abort());
          return null;
        }
        if (elapsed === 0) {
          t.mock.timers.enable({ apis: ["setTimeout"] });
          // The controller imports its promise delay by name.
          syncBuiltinESMExports();
        }
        elapsed += 250;
        assert.ok(elapsed <= 3_000, "identity grace did not end");
        advance = setImmediate(() => t.mock.timers.tick(250));
        return null;
      },
      {
        reportNullSession: mode === "null",
        testCwd: "/tmp",
        testRunId: AGENT_ID,
        includeResult: false,
        closePaneOnClose: true,
      },
    );
    let started = false;
    let stopped = false;
    const pi = fakePi({
      exec: (command, args, options) => {
        if (options?.signal?.aborted) throw new Error("aborted executor signal");
        if (command === "herdr" && isPreservePaneStop(args)) stopped = true;
        if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                process_info: {
                  pane_id: "startup-pane",
                  shell_pid: 123,
                  foreground_process_group_id: started && !stopped ? 999 : 123,
                  foreground_processes:
                    started && !stopped
                      ? [
                          { pid: 123, argv0: "/bin/zsh" },
                          { pid: 999, argv0: "/usr/local/bin/pi" },
                        ]
                      : [{ pid: 123, argv0: "/bin/zsh" }],
                },
              },
            }),
            stderr: "",
            code: 0,
          };
        const result = startup.exec(command, args, options);
        if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
          started = true;
          if (mode === "wrong-generation") {
            const outcome = readAgentStartupOutcome(startup.mailbox);
            assert.ok(outcome);
            writeAgentStartupOutcome(startup.mailbox, { ...outcome, runId: randomUUID() });
          }
        }
        return result;
      },
    });
    const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
    registerExtensionForTest!(pi.pi as never, {
      afterRequestPublished: capture.hook,
    });
    seedLeadRole(fakeContext(pi.entries));
    await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
    try {
      const result: any = await driveResponses(
        () =>
          registeredAgentTool(pi, "delegate").execute(
            "id",
            { definition: "agent", label, task: mode },
            controller.signal,
            undefined,
            fakeContext(pi.entries),
          ),
        capture,
        async (cap) => {
          const generation = startup.generation();
          assert.ok(generation);
          await respondToPublished(cap, generation, acceptPublicationTransition);
        },
      );
      if (succeeds) {
        assert.ok(elapsed > 0);
        assert.equal(result.details.ok, true, JSON.stringify(result.details));
        assert.equal(result.details.session_id, DEFAULT_PI_SESSION_ID);
        assert.equal(stopped, false);
        return;
      }
      assert.equal(result.details.ok, false, JSON.stringify(result.details));
      if (mode === "aborted") {
        assert.equal(controller.signal.aborted, true);
        assert.equal(result.details.error.category, "internal_failure");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(startup.getCount(), 1);
      } else if (mode === "missing") {
        assert.equal(result.details.error.category, "invalid_request");
        assert.match(
          result.details.error.message,
          /official Pi integration did not report its session identity/,
        );
        assert.equal(result.details.error.retryAttempted, true);
      } else {
        assert.equal(result.details.error.category, "target_not_found");
        assert.match(result.details.error.message, /startup identity did not match/);
      }
      assert.equal(pi.calls.filter((args) => isPreservePaneStop(args)).length, 1);
      assert.equal(pi.calls.filter((args) => isPaneClose(args) || isTabClose(args)).length, 1);
      const firstCleanupIndex = pi.calls.findIndex((args) => isPreservePaneStop(args));
      assert.equal(
        pi.execOptions
          .filter((_options, index) => {
            if (index < firstCleanupIndex) return false;
            const args = pi.calls[index];
            return (
              isPreservePaneStop(args) || isPaneClose(args) || isTabClose(args) || isHerdrList(args)
            );
          })
          .some((options) => options.signal?.aborted === true),
        false,
      );
      assert.equal(readAgentState(startup.mailbox), undefined);
    } finally {
      clearImmediate(advance);
      if (elapsed) {
        t.mock.timers.reset();
        syncBuiltinESMExports();
      }
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(startup.mailbox);
    }
  });
}

test("managed startup reports the validated child initialization stage", async (t) => {
  setLeadEnvironment();
  const label = "failed-child-stage";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  let started = false;
  let stopped = false;
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && isPreservePaneStop(args)) stopped = true;
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: "startup-pane",
                shell_pid: 123,
                foreground_process_group_id: started && !stopped ? 999 : 123,
                foreground_processes:
                  started && !stopped
                    ? [
                        { pid: 123, argv0: "/bin/zsh" },
                        { pid: 999, argv0: "/usr/local/bin/pi" },
                      ]
                    : [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        started = true;
        const outcome = readAgentStartupOutcome(startup.mailbox);
        assert.ok(outcome);
        writeAgentStartupOutcome(startup.mailbox, {
          ...outcome,
          status: "failed",
          error: "Managed Agent initialization failed",
          stage: "bootstrap",
        });
      }
      return result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task: "fail child initialization" },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(result.details.error.details.stage, "bootstrap");
    assert.match(result.details.error.message, /Managed Agent initialization failed/);
    assert.doesNotMatch(result.details.error.message, /sensitive|custom-validator/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
});

async function exerciseStartupLock(t: TestContext, failObservation = false) {
  setLeadEnvironment();
  const label = failObservation ? "startup-lock-failure-cleanup" : "startup-lock-held";
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {});
  const abort = new AbortController();
  let releaseChildLock: (() => void) | undefined;
  let agentGetCount = 0;
  let started = false;
  let stopped = false;
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && isPreservePaneStop(args)) stopped = true;
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: "startup-pane",
                shell_pid: 123,
                foreground_process_group_id: started && !stopped ? 999 : 123,
                foreground_processes:
                  started && !stopped
                    ? [
                        { pid: 123, argv0: "/bin/zsh" },
                        { pid: 999, argv0: "/usr/local/bin/pi" },
                      ]
                    : [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") started = true;
      if (
        command === "herdr" &&
        args[0] === "agent" &&
        args[1] === "start" &&
        !abort.signal.aborted
      )
        releaseChildLock = claimProcessLock(assignmentLockPathForTest(startup.mailbox));
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") agentGetCount++;
      return result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  let pending: ReturnType<ReturnType<typeof registeredAgentTool>["execute"]> | undefined;
  let observationError: unknown;
  let injectedObservationFailure = false;
  try {
    pending = driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task: "wait for child startup lock" },
          abort.signal,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    void pending.catch(() => {});
    try {
      await t.waitFor(
        () => {
          assert.ok(releaseChildLock, "child did not hold its startup lock");
          assert.ok(
            agentGetCount >= 2,
            "initial submit must finish integration validation before acquiring the held lock",
          );
        },
        { timeout: 5_000 },
      );
    } catch (error) {
      t.diagnostic(
        `startup lock held=${Boolean(releaseChildLock)}, ` + `agent get count=${agentGetCount}`,
      );
      throw error;
    }
    if (failObservation) {
      try {
        await t.waitFor(
          () => {
            injectedObservationFailure = true;
            assert.fail("injected startup observation failure");
          },
          { timeout: 20 },
        );
      } catch (error) {
        observationError = error;
      }
      if (!observationError) throw new Error("observation unexpectedly passed");
    } else {
      releaseChildLock?.();
      releaseChildLock = undefined;
      const result = await pending;
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
    }
  } finally {
    abort.abort();
    releaseChildLock?.();
    if (pending) await pending.catch(() => {});
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
  return {
    mailbox: startup.mailbox,
    observationError,
    injectedObservationFailure,
  };
}

test("managed startup waits for the child assignment lock before first submit", async (t) => {
  await exerciseStartupLock(t);
});

test("managed startup cleanup releases delegation lock after observation failure", async (t) => {
  const { mailbox, observationError, injectedObservationFailure } = await exerciseStartupLock(
    t,
    true,
  );
  assert.equal(injectedObservationFailure, true);
  assert.match(String(observationError), /waitFor\(\) timed out/);
  const releaseDelegationLock = claimProcessLock(
    delegationLockPathForTest(WORKSPACE, LEAD_SESSION_ID),
  );
  releaseDelegationLock();
  assert.equal(
    readAgentState(mailbox),
    undefined,
    "fixture cleanup must leave no mailbox state after delegation settles",
  );
});

test("managed startup rejects a mismatched Agent before its first task and rolls back", async (t) => {
  setLeadEnvironment();
  const label = "incompatible-startup";
  let taskAccepted = false;
  const startup = startupExecutor(t, label, () => DEFAULT_PI_SESSION_ID, {
    reportNullSession: false,
    testCwd: "/tmp",
    testRunId: AGENT_ID,
    includeResult: false,
    closePaneOnClose: true,
  });
  let started = false;
  let stopped = false;
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && isPreservePaneStop(args)) stopped = true;
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: "startup-pane",
                shell_pid: 123,
                foreground_process_group_id: started && !stopped ? 999 : 123,
                foreground_processes:
                  started && !stopped
                    ? [
                        { pid: 123, argv0: "/bin/zsh" },
                        { pid: 999, argv0: "/usr/local/bin/pi" },
                      ]
                    : [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        started = true;
        const state = readAgentState(startup.mailbox)!;
        writeAgentState(startup.mailbox, {
          ...state,
          build: OTHER_HERDSMAN_BUILD,
        });
      }
      return result;
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  try {
    const result: any = await driveResponses(
      () =>
        registeredAgentTool(pi, "delegate").execute(
          "id",
          { definition: "agent", label, task: "must not be submitted" },
          undefined,
          undefined,
          fakeContext(pi.entries),
        ),
      capture,
      async (cap) => {
        const generation = startup.generation();
        assert.ok(generation);
        await respondToPublished(cap, generation, acceptPublicationTransition);
      },
    );
    assert.equal(
      result.details.error.category,
      "incompatible_build",
      JSON.stringify(result.details.error),
    );
    assert.match(result.details.error.nextAction, /session that remained running/i);
    assert.match(result.details.error.nextAction, /any still-running target session/i);
    assert.doesNotMatch(result.details.error.nextAction, /restart both this session and Agent /i);
    assert.doesNotMatch(result.details.error.nextAction, /^Restart Lead /);
    assert.equal(taskAccepted, false);
    assert.equal(
      pi.calls.some((args) => isPreservePaneStop(args)),
      true,
      "incompatible newly-started Agent should be rolled back",
    );
    assert.equal(readAgentState(startup.mailbox), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
});

test("empty early launch cleans exact resources and same-label retry creates one agent", async (t) => {
  setLeadEnvironment();
  const label = "agent";
  const startup = startupExecutor(t, label, () => "dddddddd-dddd-4ddd-8ddd-dddddddddddd", {});
  let starts = 0;
  let splits = 0;
  let closes = 0;
  let tabCloses = 0;
  let panePresent = false;
  let closeProvedByList = false;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isPaneList(args)) {
        if ((closes > 0 || tabCloses > 0) && !panePresent) closeProvedByList = true;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: panePresent
                ? [
                    {
                      pane_id: "startup-pane",
                      tab_id: "startup-tab",
                      workspace_id: WORKSPACE,
                      terminal_id: "startup-terminal",
                      cwd: "/tmp",
                      foreground_cwd: "/tmp",
                      agent_status: "unknown",
                    },
                  ]
                : [],
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command === "herdr" && args[0] === "tab" && args[1] === "create") {
        panePresent = true;
        return startup.exec(command, args, options);
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "split") {
        assert.equal(panePresent, false);
        panePresent = true;
        splits++;
        return startup.exec(command, args, options);
      }
      if (command === "herdr" && isPaneClose(args)) {
        assert.equal(panePresent, true);
        assert.equal(args[2], "startup-pane");
        panePresent = false;
        closes++;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (command === "herdr" && args[0] === "tab" && args[1] === "close") {
        assert.equal(panePresent, true);
        panePresent = false;
        tabCloses++;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (command === "herdr" && isTabList(args) && tabCloses > 0)
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { tabs: [] } }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: args[3],
                shell_pid: 123,
                foreground_process_group_id: 123,
                foreground_processes: [{ pid: 123, argv0: "/bin/zsh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        starts++;
        if (starts === 1) return { stdout: "", stderr: "", code: 0 };
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "read")
        return {
          stdout: "Unknown extension: /tmp/broken-extension.ts",
          stderr: "",
          code: 0,
          killed: false,
        };
      return startup.exec(command, args, options);
    },
  });
  const capture = publicationCapture({ generationForMailbox: () => startup.generation() });
  registerExtensionForTest!(pi.pi as never, {
    afterRequestPublished: capture.hook,
  });
  seedLeadRole(fakeContext(pi.entries));
  await pi.events.get("session_start")![0](undefined, fakeContext(pi.entries));
  const tool = registeredAgentTool(pi, "delegate");
  const context = fakeContext(pi.entries);
  const failed = await tool.execute(
    "id",
    { definition: "agent", label, task: "first attempt" },
    undefined,
    undefined,
    context,
  );
  assert.equal(failed.details.error.category, "internal_failure");
  assert.equal(failed.details.error.details.stage, "agent_start");
  assert.equal(failed.details.error.details.result.classification, "empty");
  assert.equal(failed.details.error.details.paneSnapshotAttempted, true);
  assert.equal(failed.details.error.details.paneSnapshotStatus, "captured");
  assert.equal(failed.details.error.details.paneSnapshotReason, undefined);
  assert.ok(failed.details.error.details.paneSnapshot.length <= 8192);
  assert.match(failed.details.error.message, /Unknown extension.*broken-extension/);
  assert.equal(failed.details.error.ids.paneId, "startup-pane");
  assert.equal(failed.details.error.ids.tabId, "startup-tab");
  assert.equal(readAgentState(startup.mailbox), undefined);
  assert.equal(pi.calls.filter((args) => args[0] === "pane" && args[1] === "read").length, 1);
  assert.equal(tabCloses, 1);
  assert.equal(closeProvedByList, true);
  assert.equal(panePresent, false);

  const listed = await registeredAgentTool(pi, "list").execute(
    "id",
    {},
    undefined,
    undefined,
    context,
  );
  assert.deepEqual(listed.details.agents, []);
  const retried: any = await driveGenerationResponses(
    () =>
      tool.execute(
        "id",
        {
          definition: "agent",
          task: "corrected attempt",
        },
        undefined,
        undefined,
        context,
      ),
    capture,
  );
  assert.equal(retried.details.ok, true);
  assert.equal(starts, 2);
  assert.equal(splits, 0);
  assert.equal(panePresent, true);
  assert.equal(readAgentState(startup.mailbox)?.agentLabel, label);
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(startup.mailbox);
});

test("missing child bootstrap initializer prevents managed readiness", async () => {
  const label = `bootstrap-missing-child-${randomUUID().slice(0, 8)}`;
  const envKeys = [
    "HERDR_ENV",
    "HERDR_WORKSPACE_ID",
    "PI_HERDSMAN_MAILBOX",
    "PI_HERDSMAN_RUN_ID",
    "PI_HERDSMAN_OWNER_SESSION_ID",
    "PI_HERDSMAN_OWNER_DISPLAY",
    "PI_HERDSMAN_LABEL",
    "PI_HERDSMAN_WORKSPACE_ID",
    "PI_HERDSMAN_AGENT_DEFINITION",
    "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
    "HERDR_PANE_ID",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const mailbox = agentMailboxPath(WORKSPACE, label);
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_MAILBOX = mailbox;
  process.env.PI_HERDSMAN_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_LABEL = label;
  process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
  process.env.HERDR_PANE_ID = "registered-pane";
  const runId = process.env.PI_HERDSMAN_RUN_ID!;
  const ownerSessionId = process.env.PI_HERDSMAN_OWNER_SESSION_ID!;
  resetAgentMailbox(mailbox);
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId,
    ownerSessionId,
    workspaceId: WORKSPACE,
    agentLabel: label,
    participants: [{ id: "test/required", payload: "opaque" }],
  });
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext([]);
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);
    assert.equal(readAgentState(mailbox), undefined);
    assert.deepEqual(
      realFs.readdirSync(mailbox).filter((name) => /^request-.*\.json$/.test(name)),
      [],
    );
    assert.equal(
      pi.sent.some((message: any) => message.customType === "pi-herdsman-agent-result"),
      false,
    );
    assert.ok(readAgentBootstrap(mailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    for (const key of envKeys) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("child bootstrap initializer is awaited before readiness and sidecar removal", async () => {
  const label = `bootstrap-ready-child-${randomUUID().slice(0, 8)}`;
  const envKeys = [
    "HERDR_ENV",
    "HERDR_WORKSPACE_ID",
    "PI_HERDSMAN_MAILBOX",
    "PI_HERDSMAN_RUN_ID",
    "PI_HERDSMAN_OWNER_SESSION_ID",
    "PI_HERDSMAN_OWNER_DISPLAY",
    "PI_HERDSMAN_LABEL",
    "PI_HERDSMAN_WORKSPACE_ID",
    "PI_HERDSMAN_AGENT_DEFINITION",
    "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
    "HERDR_PANE_ID",
  ];
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const mailbox = agentMailboxPath(WORKSPACE, label);
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_MAILBOX = mailbox;
  process.env.PI_HERDSMAN_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_LABEL = label;
  process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
  process.env.HERDR_PANE_ID = "registered-pane";
  resetAgentMailbox(mailbox);
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: process.env.PI_HERDSMAN_RUN_ID!,
    ownerSessionId: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
    workspaceId: WORKSPACE,
    agentLabel: label,
    participants: [{ id: "test/required", payload: "opaque" }],
  });
  const observed: string[] = [];
  const pi = fakePi();
  pi.pi.events.on(MANAGED_AGENT_BOOTSTRAP_EVENT, (event: any) => {
    if (event.phase !== "initialize") return;
    assert.equal(event.participant.id, "test/required");
    assert.equal(event.participant.payload, "opaque");
    event.accept(async () => {
      assert.equal(readAgentState(mailbox), undefined);
      assert.ok(readAgentBootstrap(mailbox));
      await Promise.resolve();
      observed.push("initialized");
    });
  });
  registerExtension!(pi.pi as never);
  try {
    for (const handler of pi.events.get("session_start") ?? [])
      await handler(undefined, fakeAgentContext([]));
    for (const handler of pi.events.get("resources_discover") ?? [])
      await handler(undefined, fakeAgentContext([]));
    assert.deepEqual(observed, ["initialized"]);
    assert.equal(readAgentBootstrap(mailbox), undefined);
    assert.ok(readAgentState(mailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    for (const key of envKeys) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("child bootstrap fails closed on identity, build, duplicate, and initializer errors", async (t) => {
  for (const scenario of [
    "identity mismatch",
    "build mismatch",
    "multiple initializers",
    "initializer throws",
  ] as const) {
    await t.test(scenario, async () => {
      const label = `bootstrap-fail-${randomUUID().slice(0, 8)}`;
      const envKeys = [
        "HERDR_ENV",
        "HERDR_WORKSPACE_ID",
        "PI_HERDSMAN_MAILBOX",
        "PI_HERDSMAN_RUN_ID",
        "PI_HERDSMAN_OWNER_SESSION_ID",
        "PI_HERDSMAN_OWNER_DISPLAY",
        "PI_HERDSMAN_LABEL",
        "PI_HERDSMAN_WORKSPACE_ID",
        "PI_HERDSMAN_AGENT_DEFINITION",
        "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
        "HERDR_PANE_ID",
      ];
      const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
      const mailbox = agentMailboxPath(WORKSPACE, label);
      process.env.HERDR_ENV = "1";
      process.env.HERDR_WORKSPACE_ID = WORKSPACE;
      process.env.PI_HERDSMAN_MAILBOX = mailbox;
      process.env.PI_HERDSMAN_RUN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      process.env.PI_HERDSMAN_OWNER_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
      process.env.PI_HERDSMAN_LABEL = label;
      process.env.PI_HERDSMAN_WORKSPACE_ID = WORKSPACE;
      process.env.PI_HERDSMAN_AGENT_DEFINITION = "agent";
      process.env.PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS = "[]";
      process.env.HERDR_PANE_ID = "registered-pane";
      resetAgentMailbox(mailbox);
      writeAgentBootstrap(mailbox, {
        version: 5,
        build: scenario === "build mismatch" ? OTHER_HERDSMAN_BUILD : HERDSMAN_BUILD,
        runId:
          scenario === "identity mismatch"
            ? "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
            : process.env.PI_HERDSMAN_RUN_ID,
        ownerSessionId: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
        workspaceId: WORKSPACE,
        agentLabel: label,
        participants: [{ id: "test/required", payload: "opaque" }],
      });
      const pi = fakePi();
      if (scenario === "multiple initializers" || scenario === "initializer throws")
        pi.pi.events.on(MANAGED_AGENT_BOOTSTRAP_EVENT, (event: any) => {
          if (event.phase !== "initialize") return;
          event.accept(() => {
            if (scenario === "initializer throws") throw new Error("initializer failed");
          });
          if (scenario === "multiple initializers") event.accept(() => undefined);
        });
      registerExtension!(pi.pi as never);
      try {
        for (const handler of pi.events.get("session_start") ?? [])
          await handler(undefined, fakeAgentContext([]));
        for (const handler of pi.events.get("resources_discover") ?? [])
          await handler(undefined, fakeAgentContext([]));
        assert.equal(readAgentState(mailbox), undefined);
        assert.ok(readAgentBootstrap(mailbox));
      } finally {
        pi.events.get("session_shutdown")?.[0]();
        resetAgentMailbox(mailbox);
        for (const key of envKeys) {
          const value = previousEnv.get(key);
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
});
