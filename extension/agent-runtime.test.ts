import { legacyAgentExecution } from "./herdr.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AskRecord, RequestRecord, ManagedAgentState } from "./mailbox.ts";
import { claimProcessLock, tryClaimAssignmentLock } from "./lock.ts";
import {
  herdsmanDataRoot,
  persistRequiredEvidenceSnapshot,
  resultPath,
  resultRef,
  publishScopedResult,
  resolveScopedResult,
  persistPeerResultArtifact,
} from "./storage.ts";
import support, {
  CHILD_SESSION_ID,
  REQUEST_ID,
  LEAD_SESSION_ID,
  AGENT_ID,
  HERDSMAN_BUILD,
  OTHER_HERDSMAN_BUILD,
  WORKSPACE,
  controlMarker,
  fakeContext,
  fakePi,
  fakeAgentContext,
  invokeEventHandlers,
  isTabList,
  isApiSnapshot,
  managedState,
  agentControllerExecutor,
  assignmentLockPathForTest,
  readPendingAsk,
  readOwnerMessages,
  readRequest,
  readResult,
  readAgentState,
  readAgentStartupOutcome,
  writeAgentStartupOutcome,
  realFs,
  recoveryIdentity,
  removeAsk,
  registerExtension,
  removeRequest,
  removeResult,
  resetAgentMailbox,
  resultEntryDetails,
  leadExec,
  sessionAgentIdentity,
  sessionContextRetired,
  registerManagedAgentContextHandlers,
  setLeadEnvironment,
  setAgentEnvironment,
  watchedMailboxDirectories,
  emitMailboxChange,
  emitMailboxWatchError,
  agentMailboxPath,
  listAgentStates,
  DEFAULT_PI_SESSION_ID,
  startupExecutor,
  writeAsk,
  writeOwnerMessage,
  writeMetadataTask,
  writeRequest,
  writeResult,
  writeAgentState,
  testTmpRoot,
  nativeSessions,
  seedLeadRole,
} from "./support.ts";
const { EXPECTED_STARTUP_MODEL_ENV } = await import("./agent-model-overrides.ts");
const { readConfig, updateConfig } = await import("./config.ts");

test("Pi tree navigation preserves a late inherited direct tool", async () => {
  setLeadEnvironment();
  const faux = fauxProvider({
    provider: `tree-inheritance-${randomUUID()}`,
    models: [{ id: "test", reasoning: false, input: ["text"] }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  let api: any;
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (extensionApi) => {
        api = extensionApi;
        extensionApi.on("session_start", () =>
          extensionApi.setActiveTools(
            extensionApi.getActiveTools().filter((name) => name !== "late_tree_tool"),
          ),
        );
        registerExtension!(extensionApi);
      },
      (extensionApi) => {
        extensionApi.registerTool({
          name: "late_tree_tool",
          label: "late tree tool",
          description: "A direct tool activated after Herdsman startup.",
          exposure: "direct",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text", text: "unused" }],
            details: undefined,
          }),
        });
        extensionApi.on("session_start", () =>
          extensionApi.setActiveTools([...extensionApi.getActiveTools(), "late_tree_tool"]),
        );
      },
    ],
  });
  await resourceLoader.reload();
  const declarations: string[][] = [];
  faux.setResponses(
    Array.from({ length: 3 }, () => (context: any) => {
      declarations.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return fauxAssistantMessage("done");
    }),
  );
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    await (session as any)._extensionRunner.emit({
      type: "session_start",
      reason: "startup",
    });
    const checkpoint = session.sessionManager
      .getBranch()
      .reverse()
      .find(
        (entry: any) =>
          entry.type === "custom" && entry.customType === "pi-herdsman-lead-execution",
      ) as any;
    assert.ok(checkpoint);
    assert.ok(!checkpoint.data.leadTools.includes("late_tree_tool"));
    await session.prompt("first");
    assert.ok(declarations[0]!.includes("late_tree_tool"));
    const firstTurn = session.sessionManager.getLeafId()!;
    assert.ok(
      session.sessionManager
        .getBranch()
        .some(
          (entry: any) =>
            entry.type === "message" &&
            entry.message.role === "system" &&
            entry.message.toolsAdded?.some((tool: any) => tool.name === "late_tree_tool"),
        ),
    );
    await session.prompt("second");
    const result = await session.navigateTree(firstTurn);
    assert.equal(result.cancelled, false);
    assert.ok(
      api.getActiveTools().includes("late_tree_tool"),
      "late tool remains active after navigation",
    );
    await session.prompt("after navigation");
    assert.ok(
      declarations[2]!.includes("late_tree_tool"),
      "late tool is declared on the next request",
    );
  } finally {
    await session.dispose();
  }
});

test("Pi 1.5.0 includes non-triggering startup messages in the first provider request", async () => {
  const faux = fauxProvider({
    provider: "herdsman-startup-fan-in-test",
    models: [{ id: "startup", contextWindow: 4096, maxTokens: 128 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) => {
        api.on("before_agent_start", async () => {
          await api.sendMessage(
            {
              customType: "fan-in-test",
              content: "startup sibling",
              display: false,
            },
            { triggerTurn: false },
          );
        });
      },
    ],
  });
  await resourceLoader.reload();
  let request: any[] = [];
  faux.setResponses([
    (context) => {
      request = context.messages as any[];
      return fauxAssistantMessage("done");
    },
  ]);
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    await session.prompt("start");
    assert.match(JSON.stringify(request), /startup sibling/, JSON.stringify(request));
  } finally {
    await session.dispose();
  }
});

test("Pi dispatches all session_start handlers before resources_discover", async () => {
  const faux = fauxProvider({
    provider: "dispatcher-test",
    models: [{ id: "test", contextWindow: 4096, maxTokens: 128 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const order: string[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) =>
        api.on("session_start", async () => {
          order.push("other-start");
        }),
      (api) => {
        api.on("session_start", async () => {
          order.push("last-start");
        });
        api.on("resources_discover", async () => {
          order.push("resources");
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    faux.setResponses([() => fauxAssistantMessage("done")]);
    const runner = (session as any)._extensionRunner;
    await runner.emit({ type: "session_start", reason: "startup" });
    await runner.emitResourcesDiscover(WORKSPACE, "startup");
    assert.deepEqual(order, ["other-start", "last-start", "resources"]);
  } finally {
    await session.dispose();
  }
});

test("batched health attention reaches one faux-provider request with startup fan-in", async () => {
  setLeadEnvironment();
  const { includeFanInMessage, registerRecipientFanIn } = await import("./recipient-fan-in.ts");
  const states = ["provider-health-one", "provider-health-two"].map((label) => {
    const identity = recoveryIdentity(label);
    const state = managedState(label, undefined, identity);
    state.ownerSessionId = LEAD_SESSION_ID;
    state.resultError = {
      code: "write_failure",
      message: `${label} result persistence failed`,
      requestId: randomUUID(),
      runId: state.runId,
      ownerSessionId: LEAD_SESSION_ID,
      workspaceId: WORKSPACE,
      agentLabel: label,
      paneId: identity.paneId,
      originalStatus: "completed",
      attempts: 8,
      failedAt: Date.now() - 1_000,
      retrySafe: false,
      cleanupSafe: true,
      nextAction: `Inspect ${label} recovery evidence before intervention.`,
    };
    writeAgentState(agentMailboxPath(WORKSPACE, label), state);
    return state;
  });
  const parent = managedState("provider-health-owner");
  parent.ownerSessionId = LEAD_SESSION_ID;
  let health: ReturnType<typeof fakePi> | undefined;

  const requests: any[][] = [];
  const faux = fauxProvider({
    provider: "herdsman-health-fan-in-test",
    models: [{ id: "health", contextWindow: 4096, maxTokens: 128 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  let healthScanStarted = false;
  let deliveries = 0;
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    extensionFactories: [
      (api) => {
        health = fakePi({ exec: agentControllerExecutor(parent, states) });
        const sendToFakePi = health.pi.sendMessage.bind(health.pi);
        health.pi.sendMessage = (message, options) => {
          sendToFakePi(message, options);
          api.sendMessage(
            message as Parameters<typeof api.sendMessage>[0],
            options as Parameters<typeof api.sendMessage>[1],
          );
          deliveries++;
        };
        registerExtension!(health.pi as never);
        api.on("before_agent_start", async () => {
          if (healthScanStarted) return;
          healthScanStarted = true;
          for (const handler of health!.events.get("session_start") ?? [])
            await handler(undefined, fakeContext());
          for (let attempt = 0; attempt < 100 && health!.sentMessageCalls.length < 2; attempt++)
            await new Promise((resolve) => setImmediate(resolve));
        });
      },
      (api) => {
        registerRecipientFanIn(api, async (_ctx, phase, budget) => {
          if (phase !== "startup") return 0;
          const message = {
            customType: "startup-sibling",
            content: "independent startup fan-in sibling",
            display: false,
          };
          if (!includeFanInMessage(budget, message.content)) return 0;
          await api.sendMessage(message, { triggerTurn: false });
          return 1;
        });
      },
    ],
  });
  await resourceLoader.reload();
  faux.setResponses([
    (context) => {
      requests.push(context.messages as any[]);
      return fauxAssistantMessage("recovered");
    },
  ]);
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    await session.prompt("start");
    assert.equal(health?.sentMessageCalls.length, 2);
    assert.equal(deliveries, 2);
    assert.deepEqual(
      health?.sentMessageCalls
        .filter(({ message }: any) => message.customType === "pi-herdsman-agent-attention")
        .map(({ options }: any) => options.triggerTurn),
      [false, true],
    );
    for (let attempt = 0; attempt < 100 && requests.length === 0; attempt++)
      await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1);
    const providerInput = JSON.stringify(requests[0]);
    for (const state of states) {
      assert.match(providerInput, new RegExp(state.agentLabel));
      assert.match(providerInput, new RegExp(state.resultError!.requestId));
    }
    assert.match(providerInput, /independent startup fan-in sibling/);
  } finally {
    await session.dispose();
    health?.events.get("session_shutdown")?.[0]?.();
    for (const state of states) resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
    resetAgentMailbox(agentMailboxPath(WORKSPACE, parent.agentLabel));
  }
});

test("two Chief inbox records reach one continued provider request from a turn-boundary drain", async () => {
  const { drainCoordinationInbox, supervisionRuntime, writeChiefMessage } =
    await import("./supervision.ts");
  const faux = fauxProvider({
    provider: "herdsman-turn-fan-in-test",
    models: [{ id: "turn", contextWindow: 4096, maxTokens: 128 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory();
  const inboxRuntime = supervisionRuntime(join(testTmpRoot, `chief-fan-in-${randomUUID()}.sock`));
  const sessionId = randomUUID();
  const messages = [
    { id: randomUUID(), text: `Chief downlink one ${randomUUID()}` },
    { id: randomUUID(), text: `Chief downlink two ${randomUUID()}` },
  ];
  for (const { id, text } of messages)
    writeChiefMessage(
      {
        version: 2,
        build: HERDSMAN_BUILD,
        id,
        leaseId: randomUUID(),
        kind: "chief_message",
        fromSessionId: randomUUID(),
        toSessionId: sessionId,
        leadSessionId: sessionId,
        text,
        createdAt: Date.now(),
      },
      inboxRuntime,
    );
  const delivered = new Set<string>();
  const submissions: { id: string; triggerTurn: boolean }[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) => {
        api.on("turn_end", async (event) => {
          if (event.outcome !== "completed") return;
          const count = await drainCoordinationInbox({
            runtime: inboxRuntime,
            sessionId,
            isAuthorized: () => true,
            isDelivered: (id) => delivered.has(id),
            deliveryMode: (record) => (record.kind === "chief_message" ? "steer" : undefined),
            forceNonTriggering: true,
            sendMessage: async (message, options, record) => {
              await api.sendMessage(message, options);
              submissions.push({
                id: record.id,
                triggerTurn: options.triggerTurn,
              });
              delivered.add(record.id);
            },
          });
          return count ? { continue: true } : undefined;
        });
      },
    ],
  });
  await resourceLoader.reload();
  const requests: any[][] = [];
  faux.setResponses([
    (context) => {
      requests.push(context.messages as any[]);
      return fauxAssistantMessage("first response");
    },
    (context) => {
      requests.push(context.messages as any[]);
      return fauxAssistantMessage("second response");
    },
  ]);
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    await session.prompt("start");
    assert.equal(requests.length, 2);
    for (const { text } of messages) {
      assert.doesNotMatch(JSON.stringify(requests[0]), new RegExp(text));
      assert.match(JSON.stringify(requests[1]), new RegExp(text));
    }
    assert.deepEqual(
      submissions.sort((a, b) => a.id.localeCompare(b.id)),
      messages
        .map(({ id }) => ({ id, triggerTurn: false }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  } finally {
    await session.dispose();
    realFs.rmSync(inboxRuntime.root, { recursive: true, force: true });
  }
});
const {
  AGENT_REQUIRED_EVIDENCE_ENTRY,
  createManagedAgentEvidenceUpdater,
  createManagedAgentRequestState,
  managedAgentIdentity,
  managedAgentRequiredEvidence,
  sameManagedAgentIdentity,
  readEvidencePage,
  authorizedScopedResult,
  READ_EVIDENCE_MAX_BYTES,
  READ_EVIDENCE_MAX_LINES,
} = await import("./managed-agent-runtime.ts");
const {
  AUTHORITY_GUIDANCE,
  SHARED_AGENT_INSTRUCTIONS,
  rootStatusBreadcrumb,
  assembleManagedAgentSnapshots,
  createAgentController,
  managedAgentIdentitySnapshot,
  observeManagedAgents,
  projectManagedAgentSnapshots,
  resolveMessageFiles,
  importResultBindings,
  statusBreadcrumb,
  visibleAgentSnapshots,
  validateIdentity,
} = await import("./agent-controller.ts");

test("leaf identity observes ancestry without reading requests, results or retained pane processes", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("identity-parent", undefined, recoveryIdentity("identity-parent")),
    agentDefinition: "researcher",
    completedRequestId: REQUEST_ID,
    terminalId: "retained-terminal",
    launchShellPid: 1,
  };
  const child = {
    ...managedState("identity-child", undefined, recoveryIdentity("identity-child")),
    piSessionId: randomUUID(),
    ownerSessionId: parent.piSessionId,
    agentDefinition: "scout",
  };
  for (const state of [parent, child])
    writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  const parentPath = agentMailboxPath(WORKSPACE, parent.agentLabel);
  for (const kind of ["request", "result"])
    realFs.writeFileSync(join(parentPath, `${kind}-${REQUEST_ID}.json`), "{}");
  const pi = fakePi({
    exec: () => ({
      stdout: JSON.stringify({
        id: AGENT_ID,
        result: {
          snapshot: {
            agents: [],
            panes: [{ pane_id: parent.paneId, workspace_id: WORKSPACE }],
            workspaces: [],
          },
        },
      }),
      stderr: "",
      code: 0,
    }),
  });
  const fileReads: unknown[] = [];
  const rootCandidates: string[][] = [];
  support.fileReadHook = (path) => fileReads.push(path);
  try {
    const snapshot = await managedAgentIdentitySnapshot(pi.pi as never, fakeContext(), {
      runtimeForLabel: () => {
        assert.fail("Persisted definitions do not need a runtime lookup");
      },
      readRootOwners: (_inventory, mailboxes) => {
        rootCandidates.push(mailboxes.map(({ state }) => state.ownerSessionId));
        return [{ sessionId: LEAD_SESSION_ID, role: "lead" }];
      },
    });
    assert.deepEqual(pi.calls, [["api", "snapshot"]]);
    assert.deepEqual(rootCandidates, [[LEAD_SESSION_ID]]);
    assert.equal(snapshot.mailboxes.length, 2);
    assert.deepEqual(
      fileReads.filter((path) => String(path).startsWith(parentPath)),
      [join(parentPath, "state.json")],
    );
    assert.deepEqual(
      statusBreadcrumb(snapshot, child, {}, sameManagedAgentIdentity).map(({ text }) => text),
      ["lead", "researcher:identity-parent", "scout:identity-child"],
    );
  } finally {
    support.fileReadHook = undefined;
  }
});

test("workspace projections reuse one observation and assemble in mailbox order", async () => {
  setLeadEnvironment();
  const make = (label: string, workspaceId: string) => ({
    ...managedState(label, undefined, recoveryIdentity(label)),
    workspaceId,
    agentDefinition: "scout",
  });
  const parent = make("project-parent", WORKSPACE);
  const foreign = make("project-foreign", "foreign");
  const child = make("project-child", WORKSPACE);
  for (const state of [parent, foreign, child])
    writeAgentState(agentMailboxPath(state.workspaceId, state.agentLabel), state);
  const pi = fakePi();
  const ctx = fakeContext();
  const dependencies = {
    runtimeForLabel: () => undefined,
    readRootOwners: () => [],
  };
  const reads: string[] = [];
  support.agentStateReadHook = (path) => reads.push(path);
  try {
    const observation = await observeManagedAgents(pi.pi as never, ctx);
    const ordered = [parent, foreign, child].map((state) =>
      observation.mailboxes.find(
        ({ state: observed }) => observed.agentLabel === state.agentLabel,
      )!,
    );
    const orderedObservation = { ...observation, mailboxes: ordered };
    const current = await projectManagedAgentSnapshots(
      pi.pi as never,
      ctx,
      dependencies,
      orderedObservation,
    );
    const other = await projectManagedAgentSnapshots(
      pi.pi as never,
      ctx,
      dependencies,
      orderedObservation,
      undefined,
      {
        mailboxes: ordered.filter(({ state }) => state.workspaceId !== WORKSPACE),
      },
    );
    const combined = assembleManagedAgentSnapshots(orderedObservation, other, current);
    assert.deepEqual(combined.agents, [current.agents[0], other.agents[0], current.agents[1]]);
    assert.equal(combined.mailboxes, ordered);
    assert.equal(combined.stateIssues, observation.stateIssues);
    assert.deepEqual(
      reads
        .filter((path) => ordered.some((mailbox) => path === join(mailbox.path, "state.json")))
        .sort(),
      ordered.map((mailbox) => join(mailbox.path, "state.json")).sort(),
    );
    assert.equal(pi.calls.filter(isApiSnapshot).length, 1);
  } finally {
    support.agentStateReadHook = undefined;
    resetAgentMailbox(agentMailboxPath(foreign.workspaceId, foreign.agentLabel));
  }
});

test("health scans skip Herdr when only foreign ownership exists", async () => {
  setLeadEnvironment();
  const state = { ...managedState("foreign-health"), ownerSessionId: randomUUID() };
  const mailbox = agentMailboxPath(WORKSPACE, state.agentLabel);
  writeAgentState(mailbox, state);
  const pi = fakePi();
  const controller = createAgentController(pi.pi as never, {
    legacyTerminal: legacyAgentExecution(pi.pi as never),
    scope: { kind: "root" },
    registerRecipientFanIn: false,
    build: HERDSMAN_BUILD,
    extensionPath: "test",
    isContextRetired: () => false,
    snapshotDependencies: {
      runtimeForLabel: () => undefined,
      readRootOwners: () => [],
    },
    persistedTranscriptReady: () => false,
    agentDefinitions: async () => [],
    readTranscript: () => ({ transcript: "", truncated: false }),
    workspaceId: () => WORKSPACE,
    sendResultMessage: () => undefined,
    sendAskMessage: () => undefined,
    sendOwnerMessage: () => undefined,
    sessionRetired: () => false,
    appendError: () => undefined,
    onChanged: () => undefined,
    onWorkChanged: () => undefined,
    reportWatcherError: () => undefined,
  });
  const socket = process.env.HERDR_SOCKET_PATH!;
  delete process.env.HERDR_SOCKET_PATH;
  const abort = new AbortController();
  const reads: string[] = [];
  support.agentStateReadHook = (path) => {
    if (path === join(mailbox, "state.json")) reads.push(path);
  };
  try {
    controller.startHealthScanner(fakeContext(), abort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(reads.length, 1);
    assert.equal(pi.calls.filter(isApiSnapshot).length, 0);
  } finally {
    support.agentStateReadHook = undefined;
    process.env.HERDR_SOCKET_PATH = socket;
    abort.abort();
    controller.abortSession();
  }
});

test("root status breadcrumb uses only the supplied verified role", () => {
  assert.deepEqual(rootStatusBreadcrumb("manager"), [{ text: "manager", role: "manager" }]);
  assert.deepEqual(rootStatusBreadcrumb("chief"), [{ text: "chief", role: "chief" }]);
  assert.deepEqual(rootStatusBreadcrumb("lead"), [{ text: "lead", role: "lead" }]);
  assert.deepEqual(rootStatusBreadcrumb(undefined), [{ text: "owner/controller" }]);
});

function emitAgentTurn(
  agent: ReturnType<typeof fakePi>,
  context: ReturnType<typeof fakeContext>,
  message: {
    role: string;
    content: unknown;
    stopReason?: string;
    errorMessage?: unknown;
    provider?: string;
    model?: string;
  },
  outcome: "completed" | "aborted" | "error" = "completed",
) {
  agent.events.get("turn_end")![0](
    {
      message,
      outcome,
      messageEntryId: randomUUID(),
    },
    context,
  );
}

test("cancelled control requests cannot be acknowledged by a later receiver", () => {
  const label = "cancelled-receiver-request";
  const mailbox = setAgentEnvironment(label);
  const assignment = managedState(label, REQUEST_ID);
  writeAgentState(mailbox, assignment);
  let current = assignment;
  const requestId = randomUUID();
  const request: RequestRecord = {
    version: 5,
    runId: assignment.runId,
    requestId,
    ownerSessionId: assignment.ownerSessionId,
    workspaceId: assignment.workspaceId,
    agentLabel: assignment.agentLabel,
    paneId: assignment.paneId,
    kind: "steer",
    text: "cancelled instruction",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  const pi = fakePi();
  const requestState = createManagedAgentRequestState(pi.pi as never, {
    state: () => current,
    setState: (state) => (current = state),
    initialized: () => true,
    mutateState: (update) => {
      const release = tryClaimAssignmentLock(mailbox);
      if (!release) return undefined;
      try {
        const latest = readAgentState(mailbox);
        if (!latest || !sameManagedAgentIdentity(latest, current)) return undefined;
        current = update(latest);
        writeAgentState(mailbox, current);
        return current;
      } finally {
        release();
      }
    },
    pendingResult: () => false,
    pendingStateTransition: () => false,
    allDirectChildrenAskBlocked: () => false,
    tryClaimAssignmentLock,
    sameIdentity: sameManagedAgentIdentity,
    appendError: () => {},
    activeContext: () => undefined,
  });

  try {
    removeRequest(mailbox, requestId);
    assert.equal(requestState.acknowledge(requestId, true), false);
    assert.equal(readAgentState(mailbox)?.lastAck, undefined);
    assert.equal(current.lastAck, undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("Lead visibility follows only uniquely proven workspace-scoped ancestry", () => {
  const state = (
    label: string,
    piSessionId: string,
    ownerSessionId: string,
    workspaceId = WORKSPACE,
  ) => ({
    ...managedState(label),
    piSessionId,
    ownerSessionId,
    workspaceId,
  });
  const make = (state: ManagedAgentState) =>
    ({ state, listed: { label: state.agentLabel } }) as any;
  const direct = make(state("direct", "lead-child", LEAD_SESSION_ID));
  const ambiguous = make(state("ambiguous-a", "ambiguous", LEAD_SESSION_ID));
  const duplicate = make(state("ambiguous-b", "ambiguous", LEAD_SESSION_ID));
  const ambiguousDescendant = make(
    state("ambiguous-descendant", "ambiguous-descendant", "ambiguous"),
  );
  const child = make(state("child", "child-session", "lead-child"));
  const grandchild = make(state("grandchild", "grandchild-session", "child-session"));
  const foreignWorkspace = make(state("foreign-child", "foreign-session", "lead-child", "foreign"));
  const orphan = make(state("orphan", "orphan-session", "missing"));
  const cycleA = make(state("cycle-a", "cycle-a-session", "cycle-b-session"));
  const cycleB = make(state("cycle-b", "cycle-b-session", "cycle-a-session"));
  const visible = visibleAgentSnapshots(
    {
      agents: [
        grandchild,
        foreignWorkspace,
        orphan,
        cycleA,
        cycleB,
        child,
        ambiguous,
        duplicate,
        ambiguousDescendant,
        direct,
      ],
    },
    { kind: "root" },
    LEAD_SESSION_ID,
  );
  assert.deepEqual(
    visible.map(({ state: item }) => item.agentLabel),
    ["ambiguous-a", "ambiguous-b", "direct", "child", "grandchild"],
  );
});

test("status breadcrumb trusts only validated root ancestry", () => {
  const state = managedState("scout");
  const agent = { state, agentDefinition: "scout" } as any;
  const base = { agents: [agent], mailboxes: [] };
  const sameIdentity = (left: ManagedAgentState, right: ManagedAgentState) =>
    left.piSessionId === right.piSessionId;
  for (const role of ["lead", "manager", "chief"] as const)
    assert.deepEqual(
      statusBreadcrumb(
        { ...base, rootOwners: [{ sessionId: LEAD_SESSION_ID, role }] },
        state,
        { definition: "scout", label: "scout" },
        sameIdentity,
      ),
      [
        { text: role, sessionId: LEAD_SESSION_ID, role },
        { text: "scout:scout", sessionId: state.piSessionId, role: "scout" },
      ],
    );
  assert.deepEqual(
    statusBreadcrumb(
      { ...base, rootOwners: [] },
      state,
      { definition: "scout", label: "scout" },
      sameIdentity,
    ),
    [{ text: "?" }, { text: "scout:scout", sessionId: state.piSessionId, role: "scout" }],
  );
  const ambiguousParent = {
    ...managedState("parent"),
    piSessionId: state.ownerSessionId,
    ownerSessionId: LEAD_SESSION_ID,
  };
  assert.deepEqual(
    statusBreadcrumb(
      {
        agents: [
          agent,
          { state: ambiguousParent, agentDefinition: "worker" },
          { state: { ...ambiguousParent }, agentDefinition: "worker" },
        ],
        mailboxes: [],
        rootOwners: [{ sessionId: LEAD_SESSION_ID, role: "lead" }],
      },
      state,
      { definition: "scout", label: "scout" },
      sameIdentity,
    ),
    [{ text: "?" }, { text: "scout:scout", sessionId: state.piSessionId, role: "scout" }],
  );
  assert.deepEqual(
    statusBreadcrumb(
      {
        ...base,
        rootOwners: [
          { sessionId: LEAD_SESSION_ID, role: "lead" },
          { sessionId: LEAD_SESSION_ID, role: "chief" },
        ],
      },
      state,
      { definition: "scout", label: "scout" },
      sameIdentity,
    ),
    [{ text: "?" }, { text: "scout:scout", sessionId: state.piSessionId, role: "scout" }],
  );
  const parent = {
    ...managedState("research"),
    piSessionId: "11111111-1111-4111-8111-111111111111",
    ownerSessionId: LEAD_SESSION_ID,
  };
  const child = { ...state, ownerSessionId: parent.piSessionId };
  assert.deepEqual(
    statusBreadcrumb(
      {
        agents: [
          { state: child, agentDefinition: "scout" },
          { state: parent, agentDefinition: "researcher" },
        ] as any,
        mailboxes: [],
        rootOwners: [{ sessionId: LEAD_SESSION_ID, role: "manager" }],
      },
      child,
      { definition: "scout", label: "scout" },
      sameIdentity,
    ),
    [
      { text: "manager", sessionId: LEAD_SESSION_ID, role: "manager" },
      {
        text: "researcher:research",
        sessionId: parent.piSessionId,
        role: "researcher",
      },
      { text: "scout:scout", sessionId: child.piSessionId, role: "scout" },
    ],
  );
});
const agentTool = (pi: ReturnType<typeof fakePi>, name: string) =>
  pi.tools.find(
    (candidate) =>
      candidate.name ===
      (
        {
          list: "list_agents",
          delegate: "delegate_agent",
          continue: "resume_agent",
          steer: "steer_agent",
          interrupt: "interrupt_agent",
          attach: "attach_handoff",
          reply: "reply_agent",
          stop: "stop_agent",
          inspect: "inspect_agent",
          transcript: "read_agent_transcript",
        } as Record<string, string>
      )[name],
  )!;

function assertAgentStartExpectedBuild(calls: readonly string[][]): void {
  const start = calls.find(([command, action]) => command === "agent" && action === "start");
  assert.ok(start, "expected a native Herdr Agent start");
  const separator = start.indexOf("--");
  assert.notEqual(separator, -1, "expected Pi arguments after the native separator");
  const piArgs = start.slice(separator + 1);
  const expectedBuilds = piArgs.flatMap((arg, index) =>
    arg === "--herdsman-expected-build" ? [JSON.parse(piArgs[index + 1]!)] : [],
  );
  assert.deepEqual(expectedBuilds, [HERDSMAN_BUILD]);
}

test("managed agents cancel native session replacement", () => {
  setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  assert.deepEqual(agent.events.get("session_before_switch")![0](undefined, fakeContext()), {
    cancel: true,
  });
  assert.deepEqual(agent.events.get("session_before_fork")![0](undefined, fakeContext()), {
    cancel: true,
  });
  agent.events.get("session_shutdown")?.[0]();
});

test("managed requests pump through Pi semantic input", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mailbox = setAgentEnvironment("pump-agent");
  let context: ReturnType<typeof fakeAgentContext>;
  let transformed: unknown;
  let aborted = 0;
  const agent = fakePi({
    sendUserMessage(content) {
      transformed = agent.events.get("input")![0]({ text: content }, context);
    },
  });
  registerExtension!(agent.pi as never);
  context = fakeAgentContext();
  context.mode = "rpc";
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    assert.deepEqual(state.build, HERDSMAN_BUILD);
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "pump this task",
      resultBindings: [
        {
          ref: "result:researcher#1",
          canonicalRef: "result:850e8400-e29b-41d4-a716-446655440000",
        },
      ],
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    emitMailboxChange(mailbox);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(transformed, { action: "transform", text: request.text });
    assert.ok(
      agent.entries.some(
        (entry: any) =>
          entry.type === "custom" &&
          entry.customType === "pi-herdsman-result-ref" &&
          entry.data?.ref === "result:researcher#1" &&
          entry.data?.canonicalRef === request.resultBindings![0].canonicalRef,
      ),
    );
    assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, request.requestId);
    assert.equal(
      agent.calls.some((args) => args[0] === "agent" && args[1] === "prompt"),
      false,
    );
    assert.deepEqual(agent.sentUsers, [controlMarker(request.requestId)]);
    emitMailboxChange(mailbox, `request-${request.requestId}.json`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(agent.sentUsers, [controlMarker(request.requestId)]);
    removeRequest(mailbox, request.requestId);
    (context as any).isIdle = () => false;
    const steer: RequestRecord = {
      ...request,
      requestId: randomUUID(),
      kind: "steer",
      text: "pump this steer",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, steer);
    emitMailboxWatchError(mailbox);
    support.failNextMailboxWatch = true;
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, steer.requestId);
    assert.deepEqual(transformed, {
      action: "transform",
      text: steer.text,
    });
    assert.deepEqual(agent.sentUserCalls, [
      {
        content: controlMarker(request.requestId),
        options: { deliverAs: "steer" },
      },
      {
        content: controlMarker(steer.requestId),
        options: { deliverAs: "steer" },
      },
    ]);
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    context.isIdle = () => false;
    beginManagedPiRun(agent, context);
    (context as any).abort = () => {
      aborted++;
    };
    const interrupt: RequestRecord = {
      ...steer,
      requestId: randomUUID(),
      kind: "interrupt",
      text: "pump this interrupt",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, interrupt);
    emitMailboxChange(mailbox, `request-${interrupt.requestId}.json`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, interrupt.requestId);
    assert.equal(aborted, 1);
    assert.deepEqual(agent.sentUserCalls, [
      {
        content: controlMarker(request.requestId),
        options: { deliverAs: "steer" },
      },
      {
        content: controlMarker(steer.requestId),
        options: { deliverAs: "steer" },
      },
      {
        content: controlMarker(interrupt.requestId),
        options: { deliverAs: "steer" },
      },
    ]);
  } finally {
    support.failNextMailboxWatch = false;
    agent.events.get("session_shutdown")?.[0]();
    assert.equal(watchedMailboxDirectories.has(mailbox), false);
    resetAgentMailbox(mailbox);
  }
});

test("fresh delegation verifies explicit cwd before launching in the owner workspace", async (t) => {
  for (const scenario of [
    "inherit",
    "relative",
    "absolute",
    "alias",
    "file",
    "missing",
    "invalid",
    "project-overlay",
    "revoked",
    "replaced",
    "assigned-root",
    "assigned-descendant",
    "assigned-neighbor",
    "legacy-assigned",
    "legacy-wrong-session",
  ] as const) {
    await t.test(scenario, async () => {
      setLeadEnvironment();
      const root = realFs.mkdtempSync(join(testTmpRoot, "delegate-cwd-"));
      const source = join(root, "source");
      const target = join(root, "target");
      const link = join(root, "link");
      realFs.mkdirSync(source);
      realFs.mkdirSync(target);
      realFs.writeFileSync(join(source, "owner.txt"), "attachment from the owner");
      if (scenario === "project-overlay") {
        const definitions = join(source, ".pi", "agents");
        realFs.mkdirSync(definitions, { recursive: true });
        realFs.writeFileSync(
          join(definitions, "agent.md"),
          "---\nname: agent\n---\nproject instructions",
        );
      }
      realFs.symlinkSync(scenario === "alias" ? source : target, link, "junction");
      const descendant = join(target, "child");
      const neighbor = join(root, "target-neighbor");
      realFs.mkdirSync(descendant);
      realFs.mkdirSync(neighbor);
      const expected = realFs.realpathSync.native(
        scenario === "assigned-neighbor"
          ? neighbor
          : scenario === "inherit" || scenario === "alias"
            ? source
            : target,
      );
      const assignments = await import("./supervision.ts");
      const manager = assignments.supervisionRuntime(join(root, "different-herdr.sock"));
      const legacy = scenario === "legacy-assigned" || scenario === "legacy-wrong-session";
      const sessionId = randomUUID();
      const sessionFile = join(root, "assigned.jsonl");
      if (legacy)
        realFs.writeFileSync(
          sessionFile,
          `${JSON.stringify({
            type: "session",
            version: 3,
            id: sessionId,
            timestamp: new Date().toISOString(),
            cwd: target,
          })}\n`,
        );
      const assignment = {
        version: 2 as const,
        id: scenario === "legacy-assigned" ? sessionId : randomUUID(),
        repoKey: root,
        branch: "assigned",
        text: "Owned by the Manager",
        ...(legacy
          ? { piSessionFile: sessionFile }
          : { checkoutPath: realFs.realpathSync.native(target) }),
      };
      let published = false;
      const publishAssignment = () => {
        assignments.writeProjectAssignment(manager, assignment);
        published = true;
      };
      const label = "cwd-child";
      const launchCalls: string[][] = [];
      let submitted: RequestRecord | undefined;
      const startup = startupExecutor(
        label,
        () => DEFAULT_PI_SESSION_ID,
        undefined,
        (_text, request) => {
          submitted = request;
        },
        false,
        undefined,
        expected,
      );
      let preparing = false;
      const topologyProbes: string[][] = [];
      const controller = fakePi({
        exec: (command, args, options) => {
          if (command === "herdr") {
            if (args[0] === "worktree" && args[1] === "list" && args[2] === "--cwd") {
              topologyProbes.push(args);
              return {
                stdout: JSON.stringify({
                  id: AGENT_ID,
                  result: {
                    source: { repo_key: root },
                    worktrees: [{ path: target, is_linked_worktree: true }],
                  },
                }),
                stderr: "",
                code: 0,
              };
            }
            if (isTabList(args) && preparing) {
              preparing = false;
              if (scenario === "revoked") updateConfig("allowAgentCwdOverride", false);
              if (scenario === "replaced") {
                realFs.renameSync(target, join(root, "original-target"));
                realFs.mkdirSync(target);
              }
              if (
                scenario === "assigned-root" ||
                scenario === "assigned-descendant" ||
                scenario === "legacy-assigned"
              )
                publishAssignment();
            }
            if (
              (args[0] === "tab" && args[1] === "create") ||
              (args[0] === "pane" && args[1] === "split") ||
              (args[0] === "agent" && args[1] === "start")
            )
              launchCalls.push(args);
          }
          return startup.exec(command, args, options);
        },
      });
      const context = fakeContext(controller.entries);
      context.cwd = source;
      seedLeadRole(context);
      const previous = readConfig();
      const lateMutation =
        scenario === "revoked" ||
        scenario === "replaced" ||
        scenario === "assigned-root" ||
        scenario === "assigned-descendant" ||
        scenario === "legacy-assigned";
      try {
        updateConfig("allowAgentCwdOverride", true);
        if (lateMutation) {
          updateConfig("spawnPlacement", "split");
          process.env.HERDR_PANE_ID = "startup-pane";
        }
        if (scenario === "assigned-neighbor" || scenario === "legacy-wrong-session")
          publishAssignment();
        registerExtension!(controller.pi as never);
        await controller.events.get("session_start")![0](undefined, context);
        // The split's tab lookup runs inside Herdr startup, after the lifecycle lock.
        preparing = lateMutation;
        const requested = {
          inherit: undefined,
          relative: "../target",
          absolute: target,
          alias: link,
          file: "owner.txt",
          missing: "missing",
          invalid: "target\n",
          "project-overlay": target,
          revoked: link,
          replaced: link,
          "assigned-root": link,
          "assigned-descendant": join(link, "child"),
          "assigned-neighbor": neighbor,
          "legacy-assigned": join(link, "child"),
          "legacy-wrong-session": target,
        }[scenario];
        const result = await agentTool(controller, "delegate").execute(
          "cwd-delegation",
          {
            definition: "agent",
            label,
            task: "Read the evidence",
            files: ["owner.txt"],
            ...(requested === undefined ? {} : { cwd: requested }),
          },
          undefined,
          undefined,
          context,
        );
        const rejection = {
          file: /readable directory/,
          missing: /readable directory/,
          invalid: /without control characters/,
          "project-overlay": /Project agent agent belongs to/,
          revoked: /disabled during preflight/,
          replaced: /changed during preflight/,
          "assigned-root": /inside a Manager-assigned checkout/,
          "assigned-descendant": /inside a Manager-assigned checkout/,
          "legacy-assigned": /inside a Manager-assigned checkout/,
        };
        if (legacy)
          assert.deepEqual(
            topologyProbes,
            scenario === "legacy-assigned"
              ? [["worktree", "list", "--cwd", realFs.realpathSync.native(target)]]
              : [],
          );
        if (Object.hasOwn(rejection, scenario)) {
          assert.equal(
            result.details.error?.category,
            "invalid_request",
            JSON.stringify(result.details),
          );
          assert.match(result.details.error.message, rejection[scenario as keyof typeof rejection]);
          assert.equal(preparing, false, "late mutation reached placement");
          assert.deepEqual(launchCalls, []);
        } else {
          assert.equal(result.details.ok, true, JSON.stringify(result.details));
          assert.equal(result.details.cwd, expected);
          const placement = launchCalls.find((args) => args.includes("--cwd"))!;
          assert.ok(placement);
          assert.equal(placement[placement.indexOf("--cwd") + 1], expected);
          const start = launchCalls.find((args) => args[0] === "agent")!;
          assert.ok(start);
          if (
            scenario === "relative" ||
            scenario === "absolute" ||
            scenario === "assigned-neighbor" ||
            scenario === "legacy-wrong-session"
          ) {
            assert.ok(start.includes("--no-approve"), JSON.stringify(start));
            assert.ok(!start.includes("--approve"));
          } else {
            assert.ok(start.includes("--approve"), JSON.stringify(start));
          }
          assert.equal(submitted?.ownerSessionId, LEAD_SESSION_ID);
          assert.equal(submitted?.workspaceId, WORKSPACE);
          assert.match(submitted?.text ?? "", /attachment from the owner/);
        }
      } finally {
        controller.events.get("session_shutdown")?.[0]();
        startup.stopMailboxConsumer();
        resetAgentMailbox(startup.mailbox);
        if (published)
          assignments.removeProjectAssignment(manager, assignment.repoKey, assignment.branch);
        updateConfig("allowAgentCwdOverride", previous.allowAgentCwdOverride);
        if (lateMutation) {
          updateConfig("spawnPlacement", previous.spawnPlacement);
          delete process.env.HERDR_PANE_ID;
        }
        realFs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test("private-repository definitions cannot cross cwd on fresh delegation", async () => {
  const { validateAssignmentCwd } = await import("./agent-controller.ts");
  const definition = { name: "agent", privateRepositorySource: "private.md" };
  const scope = { kind: "root" } as const;
  const controllerCwd = testTmpRoot;
  const foreignCwd = join(controllerCwd, "foreign");

  assert.throws(
    () => validateAssignmentCwd(definition, foreignCwd, controllerCwd, scope, "delegate"),
    /private-repository definition configuration/,
  );
  validateAssignmentCwd(definition, controllerCwd, controllerCwd, scope, "delegate");
  validateAssignmentCwd(definition, foreignCwd, controllerCwd, scope, "continue");
});

test("imported semantic result refs remain usable in the next handoff", async () => {
  const mailbox = setAgentEnvironment("forwarding-child", ["agent"]);
  process.env.HERDR_PANE_ID = "startup-pane";
  const requestId = randomUUID();
  const canonicalRef = resultRef(requestId);
  const artifact = resultPath(requestId);
  realFs.mkdirSync(resolve(artifact, ".."), { recursive: true });
  realFs.writeFileSync(artifact, "persisted review evidence", "utf8");
  const semanticRef = "result:researcher#1";
  let grandchildTask = "";
  let grandchildRequest: RequestRecord | undefined;
  const startup = startupExecutor(
    "agent",
    () => DEFAULT_PI_SESSION_ID,
    undefined,
    (text, request) => {
      grandchildTask = text;
      grandchildRequest = request;
    },
  );
  const startupExec = (command: string, args: string[]) => {
    const result = startup.exec(command, args);
    if (command === "herdr" && args[0] === "pane" && args[1] === "split") {
      const response = JSON.parse(result.stdout);
      response.result.pane.terminal_id = "startup-terminal";
      return { ...result, stdout: JSON.stringify(response) };
    }
    return result;
  };
  const agent = fakePi({ exec: startupExec });
  let forwardingChild: ReturnType<typeof fakePi> | undefined;
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "Review the attached evidence.",
      resultBindings: [{ ref: semanticRef, canonicalRef }],
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);

    assert.deepEqual(
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context),
      { action: "transform", text: request.text },
    );
    assert.ok(
      agent.entries.some(
        (entry: any) =>
          entry.type === "custom" &&
          entry.customType === "pi-herdsman-result-ref" &&
          entry.data?.ref === semanticRef &&
          entry.data?.canonicalRef === canonicalRef,
      ),
      "accepted request must persist the imported binding on the child branch",
    );

    agent.events.get("session_shutdown")?.[0]();
    setAgentEnvironment("forwarding-child", ["agent"]);
    process.env.HERDR_PANE_ID = "startup-pane";
    forwardingChild = fakePi({ exec: startupExec });
    registerExtension!(forwardingChild.pi as never);
    await forwardingChild.events.get("session_start")![0](
      undefined,
      fakeAgentContext(agent.entries),
    );
    const result = await agentTool(forwardingChild, "delegate").execute(
      "forward-result",
      { definition: "agent", task: "Continue review.", files: [semanticRef] },
      undefined,
      undefined,
      fakeAgentContext(agent.entries),
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assertAgentStartExpectedBuild(forwardingChild.calls);
    assert.match(grandchildTask, /<file name="result:researcher#1"/);
    assert.match(grandchildTask, /persisted review evidence/);
    assert.deepEqual(grandchildRequest?.resultBindings, [{ ref: semanticRef, canonicalRef }]);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    forwardingChild?.events.get("session_shutdown")?.[0]();
    startup.stopMailboxConsumer();
    resetAgentMailbox(mailbox);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(artifact, { force: true });
  }
});

test("managed completion forwards only explicitly selected branch evidence", async () => {
  const mailbox = setAgentEnvironment("handoff-agent");
  const sourceRequestId = randomUUID();
  const canonicalRef = resultRef(sourceRequestId);
  const artifact = resultPath(sourceRequestId);
  realFs.mkdirSync(resolve(artifact, ".."), { recursive: true });
  realFs.writeFileSync(artifact, "persisted Scout finding", "utf8");
  const semanticRef = "result:scout#21";
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  const input = () => agent.events.get("input")![0];
  const attach = agentTool(agent, "attach");
  assert.ok(attach, "managed Agent registers attach_handoff");
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const firstRequest: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "Complete the review and forward the supporting Scout result.",
      resultBindings: [{ ref: semanticRef, canonicalRef }],
      createdAt: Date.now(),
    };
    writeRequest(mailbox, firstRequest);
    assert.deepEqual(input()({ text: controlMarker(firstRequest.requestId) }, context), {
      action: "transform",
      text: firstRequest.text,
    });
    await assert.rejects(
      attach.execute(
        "missing-result",
        { files: ["result:missing#1"] },
        undefined,
        undefined,
        context,
      ),
      /not available on the current branch/,
    );
    await assert.rejects(
      attach.execute("ordinary-file", { files: ["notes.txt"] }, undefined, undefined, context),
      /semantic result references only/,
    );
    agent.entries.push({
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: {
        ref: semanticRef,
        canonicalRef: resultRef(randomUUID()),
      },
    });
    await assert.rejects(
      attach.execute("conflicting-result", { files: [semanticRef] }, undefined, undefined, context),
      /conflicting canonical results/,
    );
    agent.entries.pop();
    const selection = await attach.execute(
      "select-result",
      { files: [semanticRef] },
      undefined,
      undefined,
      context,
    );
    agent.entries.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "attach_handoff",
        isError: false,
        details: selection.details,
      },
    });
    agent.entries.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "attach_handoff",
        isError: false,
        details: {
          ...selection.details,
          assignmentRequestId: randomUUID(),
          resultBindings: [],
        },
      },
    });
    emitAgentTurn(agent, context, {
      role: "assistant",
      content: `Review complete; supporting evidence is ${semanticRef}.`,
    });
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    assert.deepEqual(readResult(mailbox, firstRequest.requestId)?.resultBindings, [
      { ref: semanticRef, canonicalRef },
    ]);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(artifact, { force: true });
  }
});

test("a text-only result mention does not create a completion binding", async () => {
  const mailbox = setAgentEnvironment("mention-only-agent");
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "Mention the supplied result without forwarding it.",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    assert.deepEqual(
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context),
      { action: "transform", text: request.text },
    );
    emitAgentTurn(agent, context, {
      role: "assistant",
      content: "The result:scout#21 reference appeared only in prose.",
    });
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    assert.equal(readResult(mailbox, request.requestId)?.resultBindings, undefined);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

function beginManagedPiRun(
  agent: ReturnType<typeof fakePi>,
  context: ReturnType<typeof fakeAgentContext>,
) {
  agent.events.get("before_agent_start")![0]({ systemPromptOptions: { sections: {} } }, context);
  agent.events.get("agent_start")![0]({}, context);
}

test("managed interrupt continues the same assignment after abort settlement", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mailbox = setAgentEnvironment("interrupt-agent");
  const assignmentRequestId = REQUEST_ID;
  const initial = managedState("interrupt-agent", assignmentRequestId);
  writeAgentState(mailbox, initial);
  let aborted = 0;
  let editorText = "manual unsent draft";
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  context.isIdle = () => false;
  const editor = context.ui as typeof context.ui & {
    getEditorText: () => string;
    setEditorText: (text: string) => void;
  };
  editor.getEditorText = () => editorText;
  editor.setEditorText = (text: string) => {
    editorText = text;
  };
  context.abort = () => {
    aborted++;
    // Simulate Pi interactive-mode abort restoring queued user text.
    editorText = "OLD QUEUED STEERING THAT SHOULD BE SUPERSEDED\n\n" + editorText;
  };
  const input = () => agent.events.get("input")![0];
  try {
    agent.events.get("session_start")![0](undefined, context);
    beginManagedPiRun(agent, context);
    const interrupt: RequestRecord = {
      version: 5,
      runId: initial.runId,
      requestId: randomUUID(),
      ownerSessionId: initial.ownerSessionId,
      workspaceId: initial.workspaceId,
      agentLabel: initial.agentLabel,
      paneId: initial.paneId,
      kind: "interrupt",
      text: "Stop this operation and continue differently.",
      createdAt: Date.now(),
    };
    const steer: RequestRecord = {
      ...interrupt,
      requestId: randomUUID(),
      kind: "steer",
      text: "Ordinary steer.",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, steer);
    assert.deepEqual(input()({ text: controlMarker(steer.requestId) }, context), {
      action: "transform",
      text: steer.text,
    });
    assert.equal(aborted, 0);

    writeRequest(mailbox, interrupt);
    const blockedAcceptance = claimProcessLock(assignmentLockPathForTest(mailbox));
    try {
      input()({ text: controlMarker(interrupt.requestId) }, context);
      assert.equal(aborted, 0);
      assert.equal(readAgentState(mailbox)?.pendingInterrupt, undefined);
    } finally {
      blockedAcceptance();
    }
    support.failNextMailboxWrite = true;
    input()({ text: controlMarker(interrupt.requestId) }, context);
    assert.equal(aborted, 0);
    assert.equal(readAgentState(mailbox)?.pendingInterrupt, undefined);
    const handled = input()({ text: controlMarker(interrupt.requestId) }, context);
    assert.equal(aborted, 1);
    assert.equal(editorText, "manual unsent draft");
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, interrupt.requestId);
    assert.equal(readAgentState(mailbox)?.activeRequestId, assignmentRequestId);
    assert.deepEqual(handled, { action: "handled" });
    assert.deepEqual(readAgentState(mailbox)?.pendingInterrupt, {
      requestId: interrupt.requestId,
      assignmentRequestId,
      acceptedAt: readAgentState(mailbox)?.lastAck?.acknowledgedAt,
    });

    const replacementSteer: RequestRecord = {
      ...steer,
      requestId: randomUUID(),
      text: "This steer must be rejected while the interrupt settles.",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, replacementSteer);
    assert.deepEqual(input()({ text: controlMarker(replacementSteer.requestId) }, context), {
      action: "handled",
    });
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, replacementSteer.requestId);
    assert.equal(readAgentState(mailbox)?.lastAck?.accepted, false);
    assert.equal(readAgentState(mailbox)?.lastAck?.code, "busy");
    assert.equal(aborted, 1);

    agent.events.get("message_end")![0](
      {
        message: {
          role: "assistant",
          content: "partial output from the aborted operation",
          stopReason: "aborted",
        },
      },
      context,
    );
    input()({ text: controlMarker(interrupt.requestId) }, context);
    assert.equal(aborted, 1);
    assert.ok(readRequest(mailbox, interrupt.requestId));
    // Pi can start another low-level loop within the same session run.
    agent.events.get("agent_start")![0]({}, context);
    context.isIdle = () => true;
    const blockedSettlement = claimProcessLock(assignmentLockPathForTest(mailbox));
    try {
      await agent.events.get("agent_settled")![0]({ aborted: true }, context);
      assert.equal(readAgentState(mailbox)?.pendingInterrupt?.settledAt, undefined);
      assert.equal(agent.sentUserCalls.length, 0);
    } finally {
      blockedSettlement();
    }
    support.failNextMailboxWrite = true;
    t.mock.timers.tick(250);
    assert.equal(readAgentState(mailbox)?.pendingInterrupt?.settledAt, undefined);
    assert.equal(agent.sentUserCalls.length, 0);
    t.mock.timers.tick(250);
    assert.equal(readResult(mailbox, assignmentRequestId), undefined);
    assert.equal(readAgentState(mailbox)?.activeRequestId, assignmentRequestId);
    assert.equal(readAgentState(mailbox)?.completedRequestId, undefined);
    assert.deepEqual(agent.sentUserCalls, [
      {
        content:
          "Owner interrupt (request " +
          interrupt.requestId +
          "):\n\n" +
          "Stop this operation and continue differently.\n\n" +
          "The previous in-flight operation was intentionally aborted. " +
          "Continue the original assignment using this replacement instruction.",
        options: undefined,
      },
    ]);

    assert.ok(readAgentState(mailbox)?.pendingInterrupt?.settledAt);
    const replacement = agent.sentUserCalls[0]!.content;
    const messageStart = (content: unknown) =>
      agent.events.get("message_start")![0]({ message: { role: "user", content } }, context);
    messageStart(replacement);
    assert.ok(readAgentState(mailbox)?.pendingInterrupt);
    context.isIdle = () => false;
    // An already-submitted deferred direct-child notification can consume a
    // full session run before Pi processes the replacement user message.
    agent.events.get("before_agent_start")![0]({ systemPromptOptions: { sections: {} } }, context);
    agent.events.get("agent_start")![0]({}, context);
    messageStart([{ type: "text", text: "Deferred direct-child notification" }]);
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    assert.ok(readAgentState(mailbox)?.pendingInterrupt);
    assert.equal(readResult(mailbox, assignmentRequestId), undefined);
    // The exact replacement starts at a later run; Pi emits agent_start before
    // the correlated user message.
    agent.events.get("before_agent_start")![0]({ systemPromptOptions: { sections: {} } }, context);
    agent.events.get("agent_start")![0]({}, context);
    messageStart([{ type: "text", text: "Unrelated user input" }]);
    assert.ok(readAgentState(mailbox)?.pendingInterrupt);
    const blockedCleanup = claimProcessLock(assignmentLockPathForTest(mailbox));
    try {
      messageStart([{ type: "text", text: replacement }]);
      assert.ok(readRequest(mailbox, interrupt.requestId));
      assert.ok(readAgentState(mailbox)?.pendingInterrupt);
    } finally {
      blockedCleanup();
    }
    support.failNextRequestRemoval = true;
    support.failNextMailboxWrite = true;
    // Advance one millisecond at a time until the injected unlink failure is
    // consumed. Assert synchronously before advancing to the next retry, whose
    // successful cleanup may legitimately remove the request and marker.
    for (let elapsed = 0; elapsed < 250 && support.failNextRequestRemoval; elapsed++)
      t.mock.timers.tick(1);
    assert.equal(support.failNextRequestRemoval, false);
    assert.ok(
      agent.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_state_error" &&
          JSON.stringify(entry).includes("injected request removal failure"),
      ),
      "the retry must observe the injected unlink failure",
    );
    const requestAfterFailedRemoval = readRequest(mailbox, interrupt.requestId);
    const pendingAfterFailedRemoval = readAgentState(mailbox)?.pendingInterrupt;
    assert.ok(pendingAfterFailedRemoval);
    if (requestAfterFailedRemoval) {
      assert.equal(support.failNextMailboxWrite, true);
      for (let elapsed = 0; elapsed < 250 && support.failNextMailboxWrite; elapsed++)
        t.mock.timers.tick(1);
    } else {
      // The next one-shot retry may already have removed the payload; the
      // injected state-write failure must still preserve the marker.
      assert.equal(support.failNextMailboxWrite, false);
    }
    assert.equal(support.failNextMailboxWrite, false);
    assert.ok(readAgentState(mailbox)?.pendingInterrupt);
    agent.events.get("message_end")![0](
      { message: { role: "assistant", content: "completed after interrupt" } },
      context,
    );
    emitAgentTurn(agent, context, {
      role: "assistant",
      content: "completed after interrupt",
    });
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    assert.equal(readResult(mailbox, assignmentRequestId)?.status, "completed");
    assert.equal(readResult(mailbox, assignmentRequestId)?.text, "completed after interrupt");
    assert.equal(readRequest(mailbox, interrupt.requestId), undefined);
    assert.equal(readAgentState(mailbox)?.completedRequestId, assignmentRequestId);
    t.mock.timers.tick(250);
    assert.equal(readRequest(mailbox, interrupt.requestId), undefined);
    assert.equal(readAgentState(mailbox)?.pendingInterrupt, undefined);
    assert.equal(agent.sentUserCalls.length, 1);

    assert.equal(aborted, 1);

    const idleInterrupt: RequestRecord = {
      ...interrupt,
      requestId: randomUUID(),
      text: "Too late.",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, idleInterrupt);
    context.isIdle = () => true;
    assert.deepEqual(input()({ text: controlMarker(idleInterrupt.requestId) }, context), {
      action: "handled",
    });
    assert.equal(readAgentState(mailbox)?.lastAck?.accepted, false);
    assert.equal(readAgentState(mailbox)?.lastAck?.code, "idle");
    assert.equal(aborted, 1);
  } finally {
    support.failNextRequestRemoval = false;
    support.failNextMailboxWrite = false;
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed interrupt cannot replay across shutdown or over a durable result", async (t) => {
  for (const scenario of ["shutdown", "result", "different run", "abort throws"] as const) {
    await t.test(scenario, async () => {
      const label = "interrupt-" + scenario.replace(" ", "-");
      const mailbox = setAgentEnvironment(label);
      const initial = managedState(label, REQUEST_ID);
      writeAgentState(mailbox, initial);
      const request: RequestRecord = {
        version: 5,
        runId: initial.runId,
        requestId: randomUUID(),
        ownerSessionId: initial.ownerSessionId,
        workspaceId: initial.workspaceId,
        agentLabel: initial.agentLabel,
        paneId: initial.paneId,
        kind: "interrupt",
        text: "Must not replay",
        createdAt: Date.now(),
      };
      const agent = fakePi();
      registerExtension!(agent.pi as never);
      const context = fakeAgentContext();
      context.isIdle = () => false;
      context.abort = () => {
        if (scenario === "abort throws") throw new Error("native abort handler failed");
      };
      context.ui.getEditorText = () => "";
      context.ui.setEditorText = () => {};
      let restored: ReturnType<typeof fakePi> | undefined;
      try {
        await agent.events.get("session_start")![0](undefined, context);
        beginManagedPiRun(agent, context);
        if (scenario === "abort throws")
          emitAgentTurn(agent, context, { role: "assistant", content: "Completed before abort" });
        writeRequest(mailbox, request);
        const receive = (receiver: ReturnType<typeof fakePi>, id: string) =>
          receiver.events.get("input")![0]({ text: controlMarker(id) }, context);
        receive(agent, request.requestId);
        const marker = readAgentState(mailbox)?.pendingInterrupt;
        assert.ok(marker);
        if (scenario === "result") {
          writeResult(mailbox, {
            version: 5,
            runId: request.runId,
            ownerSessionId: request.ownerSessionId,
            workspaceId: request.workspaceId,
            agentLabel: request.agentLabel,
            paneId: request.paneId,
            requestId: REQUEST_ID,
            status: "completed",
            text: "Already completed",
            completedAt: Date.now(),
          });
        } else if (scenario === "shutdown") {
          agent.events.get("session_shutdown")![0]();
          restored = fakePi();
          registerExtension!(restored.pi as never);
          await restored.events.get("session_start")![0](undefined, context);
          const steer = { ...request, kind: "steer" as const, requestId: randomUUID() };
          writeRequest(mailbox, steer);
          assert.deepEqual(receive(restored, steer.requestId), { action: "handled" });
          assert.equal(readAgentState(mailbox)?.lastAck?.code, "busy");
          await restored.events.get("agent_settled")![0]({ aborted: true }, context);
          assert.deepEqual(restored.sentUserCalls, []);
        } else if (scenario === "different run") {
          beginManagedPiRun(agent, context);
        }
        context.isIdle = () => true;
        await agent.events.get("agent_settled")![0](
          { aborted: scenario !== "abort throws" },
          context,
        );
        assert.deepEqual(agent.sentUserCalls, []);
        if (scenario === "abort throws") {
          assert.equal(readResult(mailbox, REQUEST_ID)?.text, "Completed before abort");
          assert.equal(readAgentState(mailbox)?.completedRequestId, REQUEST_ID);
          assert.equal(readAgentState(mailbox)?.pendingInterrupt, undefined);
          assert.equal(readRequest(mailbox, request.requestId), undefined);
          return;
        }
        assert.deepEqual(readAgentState(mailbox)?.pendingInterrupt, marker);
        assert.equal(
          readResult(mailbox, REQUEST_ID)?.text,
          scenario === "result" ? "Already completed" : undefined,
        );
      } finally {
        (restored ?? agent).events.get("session_shutdown")![0]();
        resetAgentMailbox(mailbox);
      }
    });
  }
});

test("Pi starts a deferred interrupt replacement run before its user message", async () => {
  const faux = fauxProvider({
    provider: "interrupt-event-order",
    models: [{ id: "test", reasoning: false, input: ["text"] }],
  });
  faux.setResponses([fauxAssistantMessage("first attempt"), fauxAssistantMessage("done")]);
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const events: string[] = [];
  let first = true;
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) => {
        api.on("before_agent_start", () => {
          events.push("before");
        });
        api.on("agent_start", (_event, ctx) => {
          events.push("start");
          if (first && events.filter((event) => event === "start").length === 2) ctx.abort();
        });
        api.on("message_start", (event) => {
          if (event.message.role !== "user") return;
          events.push(first ? "original" : "replacement");
        });
        api.on("agent_before_settle", () =>
          first
            ? {
                entries: [
                  {
                    type: "custom_message",
                    customType: "test",
                    content: "Continue.",
                    display: false,
                  },
                ],
                continue: true,
              }
            : undefined,
        );
        api.on("agent_settled", (event) => {
          events.push(event.aborted ? "aborted" : "settled");
          if (first) {
            first = false;
            api.sendUserMessage("replacement");
            events.push("send returned");
          }
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  try {
    await session.prompt("original");
    await session.waitForIdle();
    assert.deepEqual(events, [
      "before",
      "start",
      "original",
      "start",
      "aborted",
      "send returned",
      "before",
      "start",
      "replacement",
      "settled",
    ]);
  } finally {
    session.dispose();
  }
});

test("managed session start immediately recovers a durable request", async (t) => {
  const mailbox = setAgentEnvironment("pump-recovery-agent");
  const persisted = managedState("pump-recovery-agent");
  writeAgentState(mailbox, persisted);
  const request: RequestRecord = {
    version: 5,
    runId: persisted.runId,
    requestId: randomUUID(),
    ownerSessionId: persisted.ownerSessionId,
    workspaceId: persisted.workspaceId,
    agentLabel: persisted.agentLabel,
    paneId: persisted.paneId,
    kind: "task",
    text: "recover this task",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  let context: ReturnType<typeof fakeAgentContext>;
  const agent = fakePi({
    sendUserMessage(content) {
      agent.events.get("input")![0]({ text: content }, context);
    },
  });
  registerExtension!(agent.pi as never);
  context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.ok(
      agent.entries.some(
        (entry: any) =>
          entry.type === "session_info" && entry.name === "agent · pump-recovery-agent",
      ),
    );
    await t.waitFor(() =>
      assert.equal(
        readAgentState(mailbox)?.lastAck?.requestId,
        request.requestId,
        "session-start recovery did not consume the request",
      ),
    );
    assert.deepEqual(agent.sentUsers, [controlMarker(request.requestId)]);
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, request.requestId);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed session start does not recreate a mailbox removed after preflight", async () => {
  const mailbox = setAgentEnvironment("removed-before-session-start");
  const persisted = managedState("removed-before-session-start");
  writeAgentState(mailbox, persisted);
  support.agentStateReadHook = (path) => {
    support.agentStateReadHook = undefined;
    realFs.rmSync(path.replace(/[/\\]state\.json$/, ""), {
      recursive: true,
      force: true,
    });
  };
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.equal(readAgentState(mailbox), undefined);
    assert.equal(realFs.existsSync(mailbox), false);
  } finally {
    support.agentStateReadHook = undefined;
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed session start does not overwrite a same-identity mailbox transition", async () => {
  const mailbox = setAgentEnvironment("changed-before-session-start");
  const persisted = managedState("changed-before-session-start");
  writeAgentState(mailbox, persisted);
  const intervening = {
    ...persisted,
    activeRequestId: REQUEST_ID,
    lastAck: {
      requestId: REQUEST_ID,
      accepted: true,
      acknowledgedAt: Date.now(),
    },
    updatedAt: Date.now(),
  };
  support.agentStateReadHook = () => {
    support.agentStateReadHook = undefined;
    writeAgentState(mailbox, intervening);
  };
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.deepEqual(readAgentState(mailbox), intervening);
  } finally {
    support.agentStateReadHook = undefined;
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed input handles duplicate markers before and after cleanup idempotently", async () => {
  const mailbox = setAgentEnvironment("duplicate-marker-agent");
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "accept once",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    const input = agent.events.get("input")![0];
    assert.deepEqual(input({ text: controlMarker(request.requestId) }, context), {
      action: "transform",
      text: request.text,
    });
    const accepted = readAgentState(mailbox)!;
    assert.equal(accepted.lastAck?.requestId, request.requestId);
    assert.deepEqual(input({ text: controlMarker(request.requestId) }, context), {
      action: "handled",
    });
    assert.deepEqual(readAgentState(mailbox)?.lastAck, accepted.lastAck);
    removeRequest(mailbox, request.requestId);
    assert.deepEqual(input({ text: controlMarker(request.requestId) }, context), {
      action: "handled",
    });
    assert.deepEqual(readAgentState(mailbox)?.lastAck, accepted.lastAck);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed pump retransmits an unacknowledged marker", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mailbox = setAgentEnvironment("pump-in-flight-agent");
  const agent = fakePi({ sendUserMessage: () => undefined });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "retry this marker",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    const marker = controlMarker(request.requestId);
    emitMailboxChange(mailbox, `request-${request.requestId}.json`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(agent.sentUsers, [marker]);
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(agent.sentUsers, [marker, marker]);
    assert.ok(readRequest(mailbox, request.requestId));
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("managed pump retries a request after acknowledgement persistence fails", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mailbox = setAgentEnvironment("pump-retry-agent");
  let context: ReturnType<typeof fakeContext>;
  let forcedFailures = 0;
  const agent = fakePi({
    sendUserMessage(content) {
      if (forcedFailures < 3) {
        forcedFailures++;
        support.failNextMailboxWrite = true;
      }
      agent.events.get("input")![0]({ text: content }, context);
    },
  });
  registerExtension!(agent.pi as never);
  context = fakeContext();
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "retry this task",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    for (let attempt = 0; attempt < 3; attempt++) {
      t.mock.timers.tick(1_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(readAgentState(mailbox)?.lastAck, undefined);
    }
    assert.ok(readRequest(mailbox, request.requestId));
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(agent.sentUsers.length, 4);
    assert.equal(
      agent.entries.filter((entry: any) => entry.customType === "pi_herdsman_state_error").length,
      1,
    );
    assert.equal(readAgentState(mailbox)?.lastAck?.requestId, request.requestId);
    removeRequest(mailbox, request.requestId);
  } finally {
    support.failNextMailboxWrite = false;
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("delegating Agent retains the model catalog for its verified session", async (t) => {
  const mailbox = setAgentEnvironment("catalog-parent", ["child"]);
  const prior = readConfig();
  const agent = fakePi({ autoActivateRegisteredTools: true });
  const context = fakeContext(agent.entries);
  const model = { provider: "test", id: "startup", reasoning: false };
  t.mock.method(context.modelRegistry, "getAvailable", () => [model]);
  updateConfig("allowedAgentModels", []);
  updateConfig("allowAgentModelOverrides", true);
  try {
    registerExtension!(agent.pi as never);
    const prompt = async (ctx = context) => {
      const sections: Record<string, string> = {};
      for (const handler of agent.events.get("before_agent_start") ?? [])
        await handler({ systemPromptOptions: { sections } }, ctx);
      return sections.agent_models;
    };
    assert.equal(await prompt(), undefined);
    await agent.events.get("session_start")![0](undefined, context);
    await new Promise((resolve) => setImmediate(resolve));
    const initial = await prompt();
    assert.match(initial!, /test\/startup/);
    updateConfig("allowedAgentModels", ["test/unavailable"]);
    assert.equal(await prompt(), initial);
    const differentSession = {
      ...context,
      sessionManager: {
        ...context.sessionManager,
        getSessionId: () => randomUUID(),
      },
    };
    assert.equal(await prompt(differentSession), undefined);
  } finally {
    await agent.events.get("session_shutdown")?.[0](undefined, context);
    updateConfig("allowAgentModelOverrides", prior.allowAgentModelOverrides);
    updateConfig("allowedAgentModels", prior.allowedAgentModels);
    resetAgentMailbox(mailbox);
  }
});

test("registered agent writes state, handles input, and settles one result", async () => {
  const mailbox = setAgentEnvironment();
  process.env.PI_HERDSMAN_ROOT_SESSION_ID = LEAD_SESSION_ID;
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  assert.equal(agent.tools.filter((tool) => tool.name === "await_owner").length, 1);
  assert.equal(agent.tools.filter((tool) => tool.name === "read_evidence").length, 1);
  const askSchema = agent.tools.find((tool) => tool.name === "await_owner")!.parameters;
  assert.equal(Value.Check(askSchema, { question: "choose", files: ["options.md"] }), true);
  assert.equal(agent.events.has("before_agent_start"), true);
  assert.ok(agent.events.has("input"));
  assert.ok(agent.events.has("message_end"));
  assert.ok(agent.events.has("agent_settled"));
  assert.ok(agent.events.has("agent_before_settle"));

  const context = fakeContext();
  const validCandidateEvent: any = {
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  await agent.events.get("before_agent_start")![0](validCandidateEvent, context as any);
  assert.doesNotMatch(
    validCandidateEvent.systemPromptOptions.sections.pi_herdsman_agent,
    /direct_owner_session:/,
  );
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "not-a-session-id";
  const uninitializedEvent: any = {
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  await agent.events.get("before_agent_start")![0](uninitializedEvent, context as any);
  assert.doesNotMatch(
    uninitializedEvent.systemPromptOptions.sections.pi_herdsman_agent,
    /direct_owner_session:/,
  );

  const nestedOwnerSessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = nestedOwnerSessionId;
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "agent:delegating-parent";
  await agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const initialized = readAgentState(mailbox);
  assert.equal(initialized?.ownerSessionId, nestedOwnerSessionId);
  assert.notEqual(initialized?.ownerSessionId, initialized?.rootSessionId);
  const promptEvent: any = {
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  await agent.events.get("before_agent_start")![0](promptEvent, context as any);
  assert.match(
    promptEvent.systemPromptOptions.sections.pi_herdsman_agent,
    /identity: agent:registered-agent/,
  );
  assert.match(
    promptEvent.systemPromptOptions.sections.pi_herdsman_agent,
    /direct_owner: agent:delegating-parent/,
  );
  assert.match(
    promptEvent.systemPromptOptions.sections.pi_herdsman_agent,
    new RegExp(`direct_owner_session: ${nestedOwnerSessionId}`),
  );

  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const staleCandidateEvent: any = {
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  await agent.events.get("before_agent_start")![0](staleCandidateEvent, context as any);
  assert.match(
    staleCandidateEvent.systemPromptOptions.sections.pi_herdsman_agent,
    new RegExp(`direct_owner_session: ${nestedOwnerSessionId}`),
  );
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "not-a-session-id";
  const invalidIdentityEvent: any = {
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  await agent.events.get("before_agent_start")![0](invalidIdentityEvent, context as any);
  assert.match(
    invalidIdentityEvent.systemPromptOptions.sections.pi_herdsman_agent,
    new RegExp(`direct_owner_session: ${nestedOwnerSessionId}`),
  );
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = nestedOwnerSessionId;
  for (const owner of ["manager", "chief", "researcher:research"]) {
    process.env.PI_HERDSMAN_OWNER_DISPLAY = owner;
    const event: any = {
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await agent.events.get("before_agent_start")![0](event, context as any);
    assert.ok(
      event.systemPromptOptions.sections.pi_herdsman_agent.includes(`direct_owner: ${owner}`),
    );
  }
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  assert.equal("delegating_agent_role" in promptEvent.systemPromptOptions.sections, false);
  assert.equal("agent_definitions" in promptEvent.systemPromptOptions.sections, false);
  const started = readAgentState(mailbox);
  assert.equal(started?.agentLabel, "registered-agent");
  assert.equal(started?.ownerSessionId, nestedOwnerSessionId);
  assert.equal(started?.rootSessionId, LEAD_SESSION_ID);
  assert.equal(started?.activeRequestId, undefined);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  const idleAfterStartup = readAgentState(mailbox);
  assert.equal(idleAfterStartup?.activeRequestId, undefined);
  assert.equal(idleAfterStartup?.completedRequestId, undefined);
  assert.equal(
    agent.calls.some((args) => args.some((arg) => arg.startsWith("pi-herdsman:"))),
    true,
  );

  const request: RequestRecord = {
    version: 5,
    runId: started!.runId,
    requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ownerSessionId: started!.ownerSessionId,
    workspaceId: started!.workspaceId,
    agentLabel: started!.agentLabel,
    paneId: started!.paneId,
    kind: "task",
    text: "do the deterministic work",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  const legacyMarker = agent.events.get("input")![0](
    { text: `__HERDR_SUBAGENT_V2__:${request.requestId}` },
    context,
  );
  assert.deepEqual(
    legacyMarker,
    { action: "continue" },
    "the removed v2 marker must not be accepted as an agent request",
  );
  assert.equal(readAgentState(mailbox)?.activeRequestId, undefined);
  assert.ok(readRequest(mailbox, request.requestId));
  const ordinary = agent.events.get("input")![0]({ text: "ordinary" }, context);
  assert.deepEqual(ordinary, { action: "continue" });
  const accepted = agent.events.get("input")![0](
    { text: controlMarker(request.requestId) },
    context,
  );
  assert.deepEqual(accepted, {
    action: "transform",
    text: request.text,
  });
  agent.events.get("message_end")![0]({ message: { role: "user", content: "ignored" } }, context);
  agent.events.get("message_end")![0](
    {
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "done" },
          { type: "image", data: "ignored" },
          { type: "toolCall", name: "await_owner" },
        ],
      },
    },
    context,
  );
  emitAgentTurn(agent, context, {
    role: "assistant",
    content: [
      { type: "text", text: "done" },
      { type: "image", data: "ignored" },
      { type: "toolCall", name: "await_owner" },
    ],
  });
  agent.events.get("agent_before_settle")![0]({ outcome: "completed" }, context);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  const result = readResult(mailbox, request.requestId);
  assert.equal(result?.status, "completed");
  assert.equal(result?.text, "done");
  assert.equal(readAgentState(mailbox)?.completedRequestId, request.requestId);
  assert.equal(readAgentState(mailbox)?.lastActivityAt, undefined);
});

test("terminal Pi execution error discards partial text as an execution failure", async () => {
  const mailbox = setAgentEnvironment("execution-error-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const request = writeMetadataTask(mailbox, "do the work", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  const failedMessage = {
    role: "assistant",
    content: "partial output before provider failure",
  };
  agent.events.get("message_end")![0]({ message: failedMessage }, context);
  emitAgentTurn(agent, context, failedMessage, "error");
  agent.events.get("agent_before_settle")![0]({ outcome: "error" }, context);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  const result = readResult(mailbox, request.requestId);
  assert.equal(result?.status, "failed");
  assert.deepEqual(result?.error, {
    code: "execution_error",
    message: "Agent model execution failed",
  });
  assert.equal(result?.text, undefined);
  assert.equal(readAgentState(mailbox)?.completedRequestId, request.requestId);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("terminal Pi execution error preserves a text-free 429 cause and actual model", async () => {
  const mailbox = setAgentEnvironment("provider-error-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const request = writeMetadataTask(mailbox, "do the work", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  emitAgentTurn(
    agent,
    context,
    {
      role: "assistant",
      content: [],
      stopReason: "error",
      provider: "synthetic-provider",
      model: "failed-model",
      errorMessage: "429 Too Many Requests: rate limit exceeded",
    },
    "error",
  );
  agent.events.get("agent_before_settle")![0]({ outcome: "error" }, context);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  const result = readResult(mailbox, request.requestId);
  assert.equal(result?.status, "failed");
  assert.deepEqual(result?.error, {
    code: "execution_error",
    message:
      "Agent model execution failed (synthetic-provider/failed-model): 429 Too Many Requests: rate limit exceeded",
  });
  assert.equal(result?.text, undefined);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("terminal Pi execution causes are bounded, redacted, and replaced per turn", async (t) => {
  const sensitive = [
    "Bearer synthetic-bearer",
    "Basic c3ludGhldGljOnBhc3M=",
    '"api_key":"synthetic-key"',
    "token=synthetic-token",
    "secret='synthetic secret'",
    "authorization=synthetic-auth",
    "password=synthetic-password",
    "cookie=synthetic-cookie",
    "sk-syntheticprefix123456789",
    "ghp_synthetictoken123456789",
    "https://synthetic-user:synthetic-pass@example.invalid/?access_token=synthetic-query&ok=yes",
  ].join("; ");
  for (const variant of [
    { name: "missing", cause: undefined },
    { name: "blank", cause: " \n\t " },
    { name: "malformed", cause: { message: "not a string" } },
    { name: "long Unicode", cause: "限😀".repeat(2000), truncated: true },
    {
      name: "credentials and controls",
      cause: `\u001b[31m429\u001b[0m\u0007\n${sensitive}`,
      redacted: true,
    },
    {
      name: "credential crosses cutoff",
      cause: "x".repeat(900) + " token=" + "s".repeat(2000),
      redacted: true,
    },
    {
      name: "sensitive identity",
      cause: "429",
      provider: "Bearer synthetic-bearer",
      model: "password=synthetic-password",
      redacted: true,
    },
    {
      name: "long Unicode identity",
      cause: "限😀".repeat(2000),
      provider: "模".repeat(2000),
      model: "😀".repeat(2000),
      truncated: true,
    },
    {
      name: "later failed turn without cause",
      cause: "obsolete 429 cause",
      replace: true,
    },
  ]) {
    await t.test(variant.name, async () => {
      const mailbox = setAgentEnvironment("cause-variants-agent");
      const agent = fakePi();
      const context = fakeContext();
      registerExtension!(agent.pi as never);
      agent.events.get("session_start")![0](undefined, context);
      await new Promise((resolve) => setImmediate(resolve));
      const request = writeMetadataTask(
        mailbox,
        "do the work",
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      );
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
      emitAgentTurn(
        agent,
        context,
        {
          role: "assistant",
          content: [],
          errorMessage: variant.cause,
          provider: variant.provider ?? "synthetic-provider",
          model: variant.model ?? "failed-model",
        },
        "error",
      );
      if (variant.replace)
        emitAgentTurn(agent, context, { role: "assistant", content: [] }, "error");
      agent.events.get("agent_before_settle")![0]({ outcome: "error" }, context);
      await agent.events.get("agent_settled")![0]({ aborted: false }, context);
      const result = readResult(mailbox, request.requestId)!;
      assert.equal(result.error?.code, "execution_error");
      const message = result.error!.message;
      assert.ok(Buffer.byteLength(message, "utf8") <= 1024);
      assert.doesNotMatch(message, /\p{Cc}/u);
      if (variant.truncated) assert.match(message, /… \[truncated\]$/);
      else if (variant.redacted) {
        assert.match(message, /\[REDACTED\]/);
        assert.doesNotMatch(
          message,
          /synthetic-(?:bearer|key|token|auth|password|cookie|user|pass|query)|synthetic secret|c3ludGhldGlj|sk-synthetic|ghp_synthetic|s{20}/,
        );
      } else assert.equal(message, "Agent model execution failed");
      assert.equal(result.text, undefined);
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    });
  }
});

test("a subsequent Pi run does not leak an earlier failed run cause", async (t) => {
  for (const outcome of ["completed", "aborted", "error"] as const) {
    await t.test(outcome, async () => {
      const mailbox = setAgentEnvironment("subsequent-run-agent");
      const agent = fakePi();
      const context = fakeContext();
      registerExtension!(agent.pi as never);
      agent.events.get("session_start")![0](undefined, context);
      await new Promise((resolve) => setImmediate(resolve));
      const request = writeMetadataTask(mailbox, "do the work");
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
      emitAgentTurn(
        agent,
        context,
        { role: "assistant", content: [], errorMessage: "obsolete cause" },
        "error",
      );
      agent.events.get("agent_start")![0](undefined, context);
      if (outcome !== "aborted")
        emitAgentTurn(
          agent,
          context,
          {
            role: "assistant",
            content: outcome === "completed" ? "successful result" : [],
          },
          outcome,
        );
      agent.events.get("agent_before_settle")![0]({ outcome }, context);
      await agent.events.get("agent_settled")![0]({ aborted: outcome === "aborted" }, context);
      const result = readResult(mailbox, request.requestId)!;
      if (outcome === "completed") {
        assert.equal(result.text, "successful result");
        assert.equal(result.error, undefined);
      } else
        assert.deepEqual(
          result.error,
          outcome === "aborted"
            ? { code: "aborted", message: "Agent execution was cancelled" }
            : {
                code: "execution_error",
                message: "Agent model execution failed",
              },
        );
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    });
  }
});

test("a completed retry supersedes an earlier Pi error candidate", async () => {
  const mailbox = setAgentEnvironment("retry-outcome-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const request = writeMetadataTask(
    mailbox,
    "retry the work",
    "ffffffff-ffff-4fff-8fff-ffffffffffff",
  );
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  emitAgentTurn(
    agent,
    context,
    {
      role: "assistant",
      content: "partial failed attempt",
      errorMessage: "obsolete provider cause",
    },
    "error",
  );
  agent.events.get("agent_before_settle")![0]({ outcome: "error" }, context);
  const finalMessage = { role: "assistant", content: "recovered result" };
  agent.events.get("message_end")![0]({ message: finalMessage }, context);
  emitAgentTurn(agent, context, finalMessage, "completed");
  agent.events.get("agent_before_settle")![0]({ outcome: "completed" }, context);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(readResult(mailbox, request.requestId)?.status, "completed");
  assert.equal(readResult(mailbox, request.requestId)?.text, "recovered result");
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("aborted settlement fails an assignment despite meaningful assistant text", async () => {
  const mailbox = setAgentEnvironment("aborted-result-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const request = writeMetadataTask(mailbox, "do the work", "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  emitAgentTurn(
    agent,
    context,
    {
      role: "assistant",
      content: [],
      errorMessage: "cancelled provider cause",
    },
    "error",
  );
  agent.events.get("message_end")![0](
    { message: { role: "assistant", content: "apparently successful answer" } },
    context,
  );
  await agent.events.get("agent_settled")![0]({ aborted: true }, context);
  assert.equal(readResult(mailbox, request.requestId)?.status, "failed");
  assert.deepEqual(readResult(mailbox, request.requestId)?.error, {
    code: "aborted",
    message: "Agent execution was cancelled",
  });
  assert.equal(readResult(mailbox, request.requestId)?.text, undefined);
  assert.equal(readResult(mailbox, request.requestId)?.requestId, request.requestId);
  assert.equal(readResult(mailbox, request.requestId)?.runId, request.runId);
  assert.equal(readResult(mailbox, request.requestId)?.ownerSessionId, request.ownerSessionId);
  assert.equal(readResult(mailbox, request.requestId)?.workspaceId, request.workspaceId);
  assert.equal(readResult(mailbox, request.requestId)?.agentLabel, request.agentLabel);
  assert.equal(readResult(mailbox, request.requestId)?.paneId, request.paneId);
  assert.equal(readAgentState(mailbox)?.completedRequestId, request.requestId);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("result persistence waits for the assignment lock", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const mailbox = setAgentEnvironment("locked-result-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "wait for the close lock",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0]({ message: { role: "assistant", content: "done" } }, context);
  emitAgentTurn(agent, context, { role: "assistant", content: "done" });
  const release = claimProcessLock(assignmentLockPathForTest(mailbox));
  try {
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    assert.equal(readResult(mailbox, request.requestId), undefined);
    assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
  } finally {
    release();
  }
  t.mock.timers.tick(250);
  assert.equal(readResult(mailbox, request.requestId)?.text, "done");
  assert.equal(readAgentState(mailbox)?.completedRequestId, request.requestId);
  agent.events.get("session_shutdown")?.[0]();
  realFs.rmSync(mailbox, { recursive: true, force: true });
});

test("assignment-lock contention does not consume result write attempts", async (t) => {
  const mailbox = setAgentEnvironment("locked-result-retry-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "retry after the assignment lock",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0]({ message: { role: "assistant", content: "done" } }, context);
  emitAgentTurn(agent, context, { role: "assistant", content: "done" });
  let release: (() => void) | undefined = claimProcessLock(assignmentLockPathForTest(mailbox));
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    support.failNextMailboxWrite = false;
  });
  try {
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    for (let attempt = 0; attempt < 10; attempt++) {
      t.mock.timers.tick(250);
      await Promise.resolve();
    }
    assert.equal(readResult(mailbox, request.requestId), undefined);
    assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
    assert.equal(readAgentState(mailbox)?.resultError, undefined);

    release();
    release = undefined;
    support.failNextMailboxWrite = true;
    t.mock.timers.tick(250);
    await Promise.resolve();
    assert.equal(readResult(mailbox, request.requestId), undefined);
    assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
    assert.equal(readAgentState(mailbox)?.resultError, undefined);

    t.mock.timers.tick(250);
    await Promise.resolve();
    assert.equal(readResult(mailbox, request.requestId)?.text, "done");
    assert.equal(readAgentState(mailbox)?.completedRequestId, request.requestId);
    assert.equal(readAgentState(mailbox)?.resultError, undefined);
  } finally {
    release?.();
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("result persistence does not recreate a removed mailbox", async () => {
  const mailbox = setAgentEnvironment("removed-result-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "do not recreate the mailbox",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0]({ message: { role: "assistant", content: "lost" } }, context);
  realFs.rmSync(mailbox, { recursive: true, force: true });
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(realFs.existsSync(mailbox), false);
  assert.equal(readResult(mailbox, request.requestId), undefined);
  agent.events.get("session_shutdown")?.[0]();
  realFs.rmSync(mailbox, { recursive: true, force: true });
});

test("managed task acceptance retains its request during assignment contention", async () => {
  const mailbox = setAgentEnvironment("locked-task-agent");
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "wait for the assignment lock",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  const release = claimProcessLock(assignmentLockPathForTest(mailbox));
  try {
    assert.deepEqual(
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context),
      { action: "handled" },
    );
    assert.equal(readAgentState(mailbox)?.activeRequestId, undefined);
    assert.ok(readRequest(mailbox, request.requestId));
  } finally {
    release();
  }
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
  agent.events.get("session_shutdown")?.[0]();
  realFs.rmSync(mailbox, { recursive: true, force: true });
});

test("agent bounds result persistence failure and exposes owner recovery evidence", async (t) => {
  const label = "result-write-failure-agent";
  const mailbox = setAgentEnvironment(label);
  const agent = fakePi();
  const context = fakeContext();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "preserve the failed result evidence",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0](
    { message: { role: "assistant", content: "unpersisted result" } },
    context,
  );
  realFs.mkdirSync(join(mailbox, `result-${request.requestId}.json`));
  t.mock.timers.enable({ apis: ["setInterval"] });
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  for (let attempt = 0; attempt < 7; attempt++) {
    t.mock.timers.tick(250);
    await Promise.resolve();
  }

  const recovered = readAgentState(mailbox)!;
  assert.equal(recovered.activeRequestId, undefined);
  assert.equal(recovered.completedRequestId, undefined);
  assert.equal(recovered.resultError?.code, "write_failure");
  assert.equal(recovered.resultError?.requestId, request.requestId);
  assert.equal(recovered.resultError?.runId, request.runId);
  assert.equal(recovered.resultError?.ownerSessionId, request.ownerSessionId);
  assert.equal(recovered.resultError?.agentLabel, request.agentLabel);
  assert.equal(recovered.resultError?.attempts, 8);
  assert.equal(recovered.resultError?.retrySafe, false);
  assert.equal(recovered.resultError?.cleanupSafe, true);
  assert.match(
    recovered.resultError?.nextAction ?? "",
    /mailbox persistence failure described by result_error/,
  );
  assert.match(recovered.resultError?.nextAction ?? "", /stop_agent/);

  agent.events.get("session_shutdown")?.[0]();
  const root = fakePi({
    exec: leadExec(label, "working", LEAD_SESSION_ID, undefined, LEAD_SESSION_ID, {
      paneId: "registered-pane",
      tabId: "registered-tab",
      piSessionId: LEAD_SESSION_ID,
      piSessionFile: "/tmp/root.jsonl",
    }),
  });
  for (const key of [
    "PI_HERDSMAN_MAILBOX",
    "PI_HERDSMAN_RUN_ID",
    "PI_HERDSMAN_OWNER_SESSION_ID",
    "PI_HERDSMAN_LABEL",
    "PI_HERDSMAN_WORKSPACE_ID",
    "PI_HERDSMAN_AGENT_DEFINITION",
    "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
    "HERDR_PANE_ID",
  ])
    delete process.env[key];
  process.env.HERDR_ENV = "1";
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  registerExtension!(root.pi as never);
  const listed = await agentTool(root, "list").execute(
    "id",
    {},
    undefined,
    undefined,
    fakeContext(),
  );
  const listedAgent = (listed.details.agents as any[]).find((item) => item.agent === label);
  assert.equal(listedAgent?.state, "settling");
  assert.equal(listedAgent?.result_error.requestId, request.requestId);
  assert.equal(listedAgent?.result_error.code, "write_failure");
  root.events.get("session_shutdown")?.[0]();
  realFs.rmSync(join(mailbox, `result-${request.requestId}.json`), {
    recursive: true,
    force: true,
  });
  resetAgentMailbox(mailbox);
});

test("agent rejects task replay while result persistence recovery is present", () => {
  const label = "result-error-task-replay-agent";
  const mailbox = setAgentEnvironment(label);
  const recovery: NonNullable<ManagedAgentState["resultError"]> = {
    code: "write_failure",
    message: "Could not persist agent result after 8 attempts",
    requestId: REQUEST_ID,
    runId: AGENT_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: "registered-pane",
    originalStatus: "completed",
    attempts: 8,
    failedAt: Date.now(),
    retrySafe: false,
    cleanupSafe: true,
    nextAction:
      "Resolve the mailbox persistence failure described by result_error, then use stop_agent before starting another assignment.",
  };
  writeAgentState(mailbox, { ...managedState(label), resultError: recovery });

  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  agent.events.get("session_start")![0](undefined, context);
  const before = readAgentState(mailbox)!;
  const requestId = "99999999-9999-4999-8999-999999999999";
  const request: RequestRecord = {
    version: 5,
    runId: before.runId,
    requestId,
    ownerSessionId: before.ownerSessionId,
    workspaceId: before.workspaceId,
    agentLabel: before.agentLabel,
    paneId: before.paneId,
    kind: "task",
    text: "must not overwrite recovery state",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);

  assert.deepEqual(agent.events.get("input")![0]({ text: controlMarker(requestId) }, context), {
    action: "handled",
  });
  const after = readAgentState(mailbox)!;
  assert.equal(after.lastAck?.accepted, false);
  assert.equal(after.lastAck?.code, "busy");
  assert.equal(after.lastAck?.message, recovery.nextAction);
  assert.equal(after.activeRequestId, undefined);
  assert.equal(after.completedRequestId, undefined);
  assert.deepEqual(after.resultError, recovery);
  assert.deepEqual(
    { ...after, lastAck: undefined, updatedAt: undefined },
    { ...before, lastAck: undefined, updatedAt: undefined },
  );
  assert.equal(readRequest(mailbox, requestId), undefined);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

// The second monotonic clock read follows a failed synchronous lock attempt.
async function duringAssignmentContention<T>(
  t: TestContext,
  mailbox: string,
  requestId: string,
  execute: () => T,
  onWait?: () => void,
): Promise<Awaited<T>> {
  const before = readAgentState(mailbox);
  assert.equal(before?.lastAck?.requestId, requestId);
  assert.equal(before?.lastAck?.accepted, true);
  assert.equal(before?.activeRequestId, requestId);
  assert.equal(before?.pendingAskId, undefined);
  const release = claimProcessLock(assignmentLockPathForTest(mailbox));
  let observed!: () => void;
  const contention = new Promise<void>((resolve) => {
    observed = resolve;
  });
  const now = performance.now.bind(performance);
  let calls = 0;
  const clock = t.mock.method(performance, "now", () => {
    if (++calls === 2) observed();
    return now();
  });
  try {
    const publication = Promise.resolve(execute());
    const outcome = await Promise.race([
      contention.then(() => "waiting"),
      publication.then(() => "published"),
    ]);
    assert.equal(outcome, "waiting");
    assert.deepEqual(readAgentState(mailbox), before);
    assert.equal(realFs.existsSync(join(mailbox, "ask.json")), false);
    assert.deepEqual(readOwnerMessages(mailbox), []);
    assert.equal(readResult(mailbox, requestId), undefined);
    onWait?.();
    return publication;
  } finally {
    clock.mock.restore();
    release();
  }
}

test("agent await_owner blocks settlement and reply resumes the same assignment", async (t) => {
  const mailbox = setAgentEnvironment();
  let context: ReturnType<typeof fakeAgentContext>;
  let pumpReply = false;
  let transformed: unknown;
  const agent = fakePi({
    sendUserMessage(content) {
      if (pumpReply) transformed = agent.events.get("input")![0]({ text: content }, context);
    },
  });
  registerExtension!(agent.pi as never);
  const askTool = agent.tools.find((tool) => tool.name === "await_owner");
  assert.ok(askTool);
  const branch: unknown[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "await_owner" }],
      },
    },
  ];
  context = fakeAgentContext([], branch);
  await agent.events.get("session_start")![0](undefined, context);
  const assignment: RequestRecord = {
    version: 5,
    runId: AGENT_ID,
    requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "registered-agent",
    paneId: "registered-pane",
    kind: "task",
    text: "choose",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, assignment);
  assert.deepEqual(
    agent.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
    { action: "transform", text: assignment.text },
  );
  branch[0] = {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", name: "await_owner" },
        { type: "toolCall", name: "read" },
      ],
    },
  };
  await assert.rejects(
    askTool.execute("mixed", { question: "Do not persist this" }, undefined, undefined, context),
    /call await_owner alone as the final tool call/i,
  );
  assert.equal(readAgentState(mailbox)?.pendingAskId, undefined);
  assert.equal(readPendingAsk(mailbox, readAgentState(mailbox)!), undefined);
  const askFile = join(testTmpRoot, "registered-ask-options.md");
  realFs.writeFileSync(askFile, "owner options");
  branch[0] = {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", name: "await_owner" }],
    },
  };
  await assert.rejects(
    askTool.execute(
      "missing-file",
      {
        question: "Should remain unpersisted",
        files: ["missing-ask-evidence.md"],
      },
      undefined,
      undefined,
      context,
    ),
    /does not exist|ENOENT|not found/i,
  );
  const invalidAskState = readAgentState(mailbox);
  assert.equal(invalidAskState?.pendingAskId, undefined);
  assert.equal(readPendingAsk(mailbox, readAgentState(mailbox)!), undefined);
  assert.equal(invalidAskState?.activeRequestId, assignment.requestId);
  assert.equal(realFs.existsSync(join(mailbox, "ask.json")), false);
  const previous = readAgentState(mailbox)!;
  const competingAsk: AskRecord = {
    version: 5,
    askId: randomUUID(),
    requestId: assignment.requestId,
    runId: previous.runId,
    ownerSessionId: previous.ownerSessionId,
    workspaceId: previous.workspaceId,
    agentLabel: previous.agentLabel,
    paneId: previous.paneId,
    piSessionId: previous.piSessionId,
    question: "Another owner question",
    createdAt: Date.now(),
  };
  const waitingElsewhere = { ...previous, pendingAskId: competingAsk.askId };
  await assert.rejects(
    duringAssignmentContention(
      t,
      mailbox,
      assignment.requestId,
      () =>
        askTool.execute(
          "competing",
          { question: "Do not replace it" },
          undefined,
          undefined,
          context,
        ),
      () => {
        writeAsk(mailbox, competingAsk);
        writeAgentState(mailbox, waitingElsewhere);
      },
    ),
    /already waiting for an owner reply/,
  );
  assert.deepEqual(readPendingAsk(mailbox, readAgentState(mailbox)!), competingAsk);
  removeAsk(mailbox);
  writeAgentState(mailbox, previous);

  const ask = await duringAssignmentContention(t, mailbox, assignment.requestId, () =>
    askTool.execute(
      "ask",
      {
        question: "Should the token be ALPHA or BETA?",
        files: [askFile],
      },
      undefined,
      undefined,
      context,
    ),
  );
  assert.equal(ask.terminate, true);
  assert.deepEqual(ask.details, {
    askId: readAgentState(mailbox)?.pendingAskId,
    assignmentRequestId: assignment.requestId,
  });
  assert.match(
    (ask.content[0] as { text: string }).text,
    /assignment is blocked until the reply; the reply will resume it automatically/,
  );
  const waiting = readAgentState(mailbox);
  assert.equal(waiting?.activeRequestId, assignment.requestId);
  assert.ok(waiting?.pendingAskId);
  assert.match(readPendingAsk(mailbox, waiting!)?.question ?? "", /owner options/);
  assert.match(readPendingAsk(mailbox, waiting!)?.question ?? "", /registered-ask-options\.md/);
  const originalAsk = readPendingAsk(mailbox, waiting!);
  await assert.rejects(
    askTool.execute(
      "ask-again",
      { question: "Do not replace the pending question" },
      undefined,
      undefined,
      context,
    ),
    /cannot ask its owner: already waiting for an owner reply/i,
  );
  assert.equal(readAgentState(mailbox)?.pendingAskId, waiting!.pendingAskId);
  assert.deepEqual(readPendingAsk(mailbox, readAgentState(mailbox)!), originalAsk);
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(readResult(mailbox, assignment.requestId), undefined);

  const reply: RequestRecord = {
    version: 5,
    runId: AGENT_ID,
    requestId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    ownerSessionId: assignment.ownerSessionId,
    workspaceId: WORKSPACE,
    agentLabel: assignment.agentLabel,
    paneId: assignment.paneId,
    kind: "reply",
    askId: waiting!.pendingAskId,
    text: "Use ALPHA.",
    createdAt: Date.now(),
  };
  pumpReply = true;
  writeRequest(mailbox, reply);
  emitMailboxChange(mailbox, `request-${reply.requestId}.json`);
  await t.waitFor(() =>
    assert.equal(
      readAgentState(mailbox)?.lastAck?.requestId,
      reply.requestId,
      "mailbox pump did not deliver the reply",
    ),
  );
  assert.deepEqual(transformed, {
    action: "transform",
    text: "Owner reply:\n\nUse ALPHA.\n\nContinue the original assignment using this answer.",
  });
  const resumed = readAgentState(mailbox);
  assert.equal(resumed?.activeRequestId, assignment.requestId);
  assert.equal(resumed?.pendingAskId, undefined);
  agent.events.get("message_end")![0](
    { message: { role: "assistant", content: "ALPHA" } },
    context,
  );
  emitAgentTurn(agent, context, { role: "assistant", content: "ALPHA" });
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(readResult(mailbox, assignment.requestId)?.text, "ALPHA");
  realFs.rmSync(askFile, { force: true });
});

test("await_owner rolls back an uncommitted question but preserves a committed one", async () => {
  const { createManagedAgentAskOwnerHandler } = await import("./managed-agent-runtime.ts");
  const { readAsk } = await import("./mailbox.ts");
  const mailbox = setAgentEnvironment();
  const context = fakeAgentContext();
  const state = {
    ...managedState("registered-agent", randomUUID()),
    piSessionId: context.sessionManager.getSessionId(),
    piSessionFile: context.sessionManager.getSessionFile(),
    ownerSessionId: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
  };
  const failure = new Error("Injected state publication failure");
  for (const committed of [false, true]) {
    writeAgentState(mailbox, state);
    const execute = createManagedAgentAskOwnerHandler({
      state: () => state,
      setState: () => assert.fail("State persistence threw"),
      sameIdentity: (left, right) => left.piSessionId === right.piSessionId,
      eligible: () => true,
      rejectionReason: () => "not eligible",
      isSoleToolCall: () => true,
      messageLimits: async () => ({ inline: { bytes: 1024 }, mailbox: { bytes: 1024 } }),
      prepare: async (_ctx, question) => ({ text: question, resultBindings: [] }),
      checkMailboxSize: () => {},
      withPublication: async (_mailbox, _expected, _ctx, _signal, publish) => publish(state),
      readState: readAgentState,
      readAsk,
      writeState: (path, next) => {
        if (committed) writeAgentState(path, next);
        throw failure;
      },
      writeAsk,
      removeAsk,
      latest: () => assert.fail("Question did not complete"),
    });
    await assert.rejects(
      execute("test", { question: "Keep the committed question?" }, undefined, undefined, context),
      (error) => error === failure,
    );
    const stored = readAgentState(mailbox)!;
    if (committed) assert.equal(readPendingAsk(mailbox, stored)?.requestId, state.activeRequestId);
    else {
      assert.equal(stored.pendingAskId, undefined);
      assert.equal(readAsk(mailbox), undefined);
    }
  }
  resetAgentMailbox(mailbox);
});

test("notify_owner publishes before shutdown queued by final validation", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const notify = agent.tools.find((tool) => tool.name === "notify_owner")!;
  const context = fakeAgentContext();
  await agent.events.get("session_start")![0](undefined, context);
  const state = readAgentState(mailbox)!;
  const assignment: RequestRecord = {
    version: 5,
    runId: state.runId,
    requestId: randomUUID(),
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "continue",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, assignment);
  assert.deepEqual(
    agent.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
    { action: "transform", text: assignment.text },
  );
  let publishedAtShutdown: boolean | undefined;
  support.agentStateReadHook = () => {
    if (!realFs.existsSync(assignmentLockPathForTest(mailbox))) return;
    support.agentStateReadHook = undefined;
    queueMicrotask(() => {
      agent.events.get("session_shutdown")![0]();
      publishedAtShutdown = readOwnerMessages(mailbox).length === 1;
    });
  };
  try {
    await notify.execute("notice", { message: "Before shutdown" }, undefined, undefined, context);
    assert.equal(publishedAtShutdown, true, "publication must not run after shutdown");
  } finally {
    support.agentStateReadHook = undefined;
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("notify_owner durably queues nonblocking notices without blocking assignment completion", async (t) => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const notify = agent.tools.find((tool) => tool.name === "notify_owner");
  assert.ok(notify);
  assert.equal(notify.exposure, "direct");
  const context = fakeAgentContext();
  await agent.events.get("session_start")![0](undefined, context);
  const assignment: RequestRecord = {
    version: 5,
    runId: AGENT_ID,
    requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "registered-agent",
    paneId: "registered-pane",
    kind: "task",
    text: "continue this work",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, assignment);
  assert.deepEqual(
    agent.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
    { action: "transform", text: assignment.text },
  );
  const before = readAgentState(mailbox)!;
  const controller = new AbortController();
  const publish = (signal?: AbortSignal) =>
    notify.execute("guarded", { message: "Do not publish this" }, signal, undefined, context);
  await assert.rejects(
    duringAssignmentContention(
      t,
      mailbox,
      assignment.requestId,
      () => publish(controller.signal),
      () => controller.abort(),
    ),
    { name: "AbortError" },
  );
  await assert.rejects(publish(controller.signal), { name: "AbortError" });
  for (const change of ["assignment", "mailbox"] as const) {
    try {
      await assert.rejects(
        duringAssignmentContention(
          t,
          mailbox,
          assignment.requestId,
          () => publish(),
          () => {
            if (change === "assignment")
              writeAgentState(mailbox, { ...before, activeRequestId: randomUUID() });
            else process.env.PI_HERDSMAN_MAILBOX = join(mailbox, "wrong-mailbox");
          },
        ),
        /assignment changed during owner-message publication/,
      );
    } finally {
      process.env.PI_HERDSMAN_MAILBOX = mailbox;
      writeAgentState(mailbox, before);
    }
    assert.deepEqual(readOwnerMessages(mailbox), []);
  }

  const lockPath = assignmentLockPathForTest(mailbox);
  const release = claimProcessLock(lockPath);
  let clockCalls = 0;
  const clock = t.mock.method(performance, "now", () => clockCalls++ * 30_000);
  try {
    const { OperationError } = await import("./errors.ts");
    await assert.rejects(publish(), (error) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.message, "Managed assignment is already changing");
      assert.equal(error.detail.category, "agent_busy");
      assert.equal(error.detail.operation, "notify_owner");
      return true;
    });
    assert.equal(clockCalls, 2);
  } finally {
    clock.mock.restore();
    release();
  }
  realFs.mkdirSync(lockPath);
  realFs.writeFileSync(join(lockPath, "unrecognized"), "");
  try {
    await assert.rejects(publish(), /Unable to verify managed assignment/);
  } finally {
    realFs.rmSync(lockPath, { recursive: true, force: true });
  }

  const filePath = join(testTmpRoot, "notify-owner-evidence.md");
  realFs.writeFileSync(filePath, "confirmed finding");
  const result = await duringAssignmentContention(t, mailbox, assignment.requestId, () =>
    notify.execute(
      "notice",
      { message: "The behavior changed; I am adapting.", files: [filePath] },
      undefined,
      undefined,
      context,
    ),
  );
  assert.equal(result.terminate, undefined);
  assert.deepEqual(readAgentState(mailbox)?.pendingAskId, undefined);
  assert.equal(readAgentState(mailbox)?.activeRequestId, assignment.requestId);
  const messages = readOwnerMessages(mailbox);
  assert.equal(messages.length, 1);
  const [saved] = messages;
  assert.ok(saved);
  assert.equal(saved.text.includes("confirmed finding"), true);
  assert.equal(saved.requestId, assignment.requestId);
  for (let index = 1; index < 8; index++)
    await notify.execute(
      `notice-${index}`,
      { message: `Additional durable notice ${index}` },
      undefined,
      undefined,
      context,
    );
  const invalidOwner = join(lockPath, "unexpected-owner");
  support.agentStateReadHook = () => {
    if (!realFs.existsSync(lockPath)) return;
    support.agentStateReadHook = undefined;
    realFs.writeFileSync(invalidOwner, "");
  };
  try {
    await assert.rejects(
      notify.execute(
        "over-capacity",
        { message: "This ninth notice must not be accepted." },
        undefined,
        undefined,
        context,
      ),
      /Eight owner notifications are already awaiting confirmed delivery/,
    );
    assert.ok(
      agent.entries.some((entry) => {
        const record = entry as { customType?: string; data?: { error?: string } };
        return (
          record.customType === "pi_herdsman_state_error" &&
          record.data?.error?.includes("Unable to verify managed assignment ownership")
        );
      }),
    );
  } finally {
    support.agentStateReadHook = undefined;
    if (realFs.existsSync(invalidOwner)) {
      // This test deliberately invalidated its own lease.
      const owners = realFs.readdirSync(lockPath).filter((name) => name !== "unexpected-owner");
      assert.equal(owners.length, 1);
      realFs.unlinkSync(invalidOwner);
      realFs.unlinkSync(join(lockPath, owners[0]!));
      realFs.rmdirSync(lockPath);
    }
  }
  agent.events.get("message_end")![0](
    { message: { role: "assistant", content: "Finished without waiting." } },
    context,
  );
  emitAgentTurn(agent, context, {
    role: "assistant",
    content: "Finished without waiting.",
  });
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(readResult(mailbox, assignment.requestId)?.status, "completed");
  assert.equal(readOwnerMessages(mailbox).length, 8);
  realFs.rmSync(filePath, { force: true });
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("agent await_owner rejects oversized semantic results without persisting an ask", async () => {
  const mailbox = setAgentEnvironment();
  const requestId = randomUUID();
  const canonicalRef = resultRef(requestId);
  const artifact = resultPath(requestId);
  let agent: ReturnType<typeof fakePi> | undefined;
  try {
    realFs.mkdirSync(resolve(artifact, ".."), { recursive: true });
    realFs.writeFileSync(artifact, Buffer.alloc(512 * 1024, 97));
    const semanticRef = "result:reviewer#1";
    agent = fakePi();
    registerExtension!(agent.pi as never);
    const askTool = agent.tools.find((tool) => tool.name === "await_owner");
    assert.ok(askTool);
    const resultEntry = {
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: {
        ref: semanticRef,
        canonicalRef,
        requesterSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      },
    };
    const branch: unknown[] = [
      resultEntry,
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "await_owner" }],
        },
      },
    ];
    const context = fakeAgentContext([resultEntry], branch);
    await agent.events.get("session_start")![0](undefined, context);
    const assignment: RequestRecord = {
      version: 5,
      runId: AGENT_ID,
      requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: WORKSPACE,
      agentLabel: "registered-agent",
      paneId: "registered-pane",
      kind: "task",
      text: "choose",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, assignment);
    assert.deepEqual(
      agent.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
      { action: "transform", text: assignment.text },
    );
    removeRequest(mailbox, assignment.requestId);

    await assert.rejects(
      askTool.execute(
        "oversized-result",
        {
          question: "Review this result",
          files: [semanticRef],
        },
        undefined,
        undefined,
        context,
      ),
      /per-file inline limit/i,
    );
    assert.equal(readAgentState(mailbox)?.pendingAskId, undefined);
    assert.equal(realFs.existsSync(join(mailbox, "ask.json")), false);
  } finally {
    agent?.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(artifact, { force: true });
  }
});

test("agent await_owner capacity rejection is reported when execution completes empty", async () => {
  const mailbox = setAgentEnvironment();
  const previousInlineLimit = readConfig().inlineAttachmentLimitBytes;
  const previousMailboxLimit = readConfig().mailboxPayloadLimitBytes;
  updateConfig("inlineAttachmentLimitBytes", 4096);
  updateConfig("mailboxPayloadLimitBytes", 4096);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const branch: unknown[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "await_owner" }],
      },
    },
  ];
  const context = fakeAgentContext([], branch);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const initial = readAgentState(mailbox)!;
    const assignment: RequestRecord = {
      version: 5,
      runId: initial.runId,
      requestId: randomUUID(),
      ownerSessionId: initial.ownerSessionId,
      workspaceId: initial.workspaceId,
      agentLabel: initial.agentLabel,
      paneId: initial.paneId,
      kind: "task",
      text: "Ask the owner for a decision.",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, assignment);
    assert.deepEqual(
      agent.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
      { action: "transform", text: assignment.text },
    );
    removeRequest(mailbox, assignment.requestId);
    agent.events.get("agent_start")![0]();

    const first = join(testTmpRoot, "ask-capacity-first.md");
    const second = join(testTmpRoot, "ask-capacity-second.md");
    realFs.writeFileSync(first, "a".repeat(3000));
    realFs.writeFileSync(second, "b".repeat(3000));
    const current = readAgentState(mailbox)!;
    const expectedPayloadBytes = Buffer.byteLength(
      JSON.stringify({
        version: 5,
        askId: "00000000-0000-4000-8000-000000000000",
        requestId: assignment.requestId,
        runId: current.runId,
        ownerSessionId: current.ownerSessionId,
        workspaceId: current.workspaceId,
        agentLabel: current.agentLabel,
        paneId: current.paneId,
        piSessionId: current.piSessionId,
        question: `<file name="${realFs.realpathSync(first)}" bytes="3000">\n${"a".repeat(3000)}\n</file>\n\n<file name="${realFs.realpathSync(second)}" bytes="3000">\n${"b".repeat(3000)}\n</file>\n\nQuestion:\nWhich option?`,
        createdAt: 1_000_000_000_000,
      }),
      "utf8",
    );
    let reportedPayloadBytes: number | undefined;
    await assert.rejects(
      agent.tools
        .find((tool) => tool.name === "await_owner")!
        .execute(
          "capacity-rejected",
          { question: "Which option?", files: [first, second] },
          undefined,
          undefined,
          context,
        ),
      (error: unknown) => {
        const match =
          error instanceof Error &&
          error.message.match(/Mailbox payload is (\d+) bytes; configured limit is 4096 bytes/i);
        if (!match) return false;
        reportedPayloadBytes = Number(match[1]);
        return true;
      },
    );
    assert.equal(reportedPayloadBytes, expectedPayloadBytes);
    assert.equal(readAgentState(mailbox)?.pendingAskId, undefined);
    assert.equal(realFs.existsSync(join(mailbox, "ask.json")), false);

    emitAgentTurn(agent, context, { role: "assistant", content: "" });
    agent.events.get("agent_before_settle")![0]({ outcome: "completed" }, context);
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    const result = readResult(mailbox, assignment.requestId);
    assert.equal(result?.status, "failed");
    assert.equal(result?.error?.code, "empty_result");
    assert.match(result?.error?.message ?? "", /Agent produced no assistant text/i);
    assert.match(
      result?.error?.message ?? "",
      new RegExp(
        `Mailbox payload is ${expectedPayloadBytes} bytes; configured limit is 4096 bytes`,
        "i",
      ),
    );
    assert.match(result?.error?.message ?? "", /The question was not sent/i);
  } finally {
    updateConfig("inlineAttachmentLimitBytes", previousInlineLimit);
    updateConfig("mailboxPayloadLimitBytes", previousMailboxLimit);
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(join(testTmpRoot, "ask-capacity-first.md"), { force: true });
    realFs.rmSync(join(testTmpRoot, "ask-capacity-second.md"), { force: true });
  }
});

test("message limits do not consult project trust", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const branch: unknown[] = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "await_owner" }],
      },
    },
  ];
  const context = fakeAgentContext([], branch);
  const assignment: RequestRecord = {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: "registered-agent",
    paneId: "registered-pane",
    kind: "task",
    text: "choose",
    createdAt: Date.now(),
  };
  try {
    await agent.events.get("session_start")![0](undefined, context);
    writeRequest(mailbox, assignment);
    assert.deepEqual(agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context), {
      action: "transform",
      text: assignment.text,
    });
    context.isProjectTrusted = () => {
      throw new Error("message limits must not consult project trust");
    };
    const askTool = agent.tools.find((tool) => tool.name === "await_owner");
    assert.ok(askTool);
    await askTool.execute(
      "global-only-limits",
      { question: "Which option?" },
      undefined,
      undefined,
      context,
    );
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("await_owner eligibility permits no children or only ask-blocked children", async () => {
  const cases = [
    { name: "no child", children: [], allowed: true },
    {
      name: "active child",
      children: [{ kind: "active" as const }],
      allowed: false,
    },
    {
      name: "pending-result child",
      children: [{ kind: "pending-result" as const }],
      allowed: false,
    },
    {
      name: "one ask-blocked child",
      children: [{ kind: "ask-blocked" as const }],
      allowed: true,
    },
    {
      name: "multiple ask-blocked children",
      children: [{ kind: "ask-blocked" as const }, { kind: "ask-blocked" }],
      allowed: true,
    },
    {
      name: "ask-blocked plus active child",
      children: [{ kind: "ask-blocked" as const }, { kind: "active" }],
      allowed: false,
    },
    {
      name: "ask-blocked plus pending-result child",
      children: [{ kind: "ask-blocked" as const }, { kind: "pending-result" }],
      allowed: false,
    },
  ] as const;

  for (const [index, scenario] of cases.entries()) {
    const parentLabel = "ask-gate-parent-" + index;
    const mailbox = setAgentEnvironment(parentLabel);
    const parent = managedState(parentLabel, REQUEST_ID);
    writeAgentState(mailbox, parent);
    for (const [childIndex, childCase] of scenario.children.entries()) {
      const childLabel = "ask-gate-child-" + index + "-" + childIndex;
      const childMailbox = agentMailboxPath(WORKSPACE, childLabel);
      const childRequestId = randomUUID();
      const askId = randomUUID();
      const child: ManagedAgentState = {
        ...managedState(childLabel, childRequestId, {
          ...recoveryIdentity(childLabel),
          paneId: childLabel + "-pane",
        }),
        ownerSessionId: parent.piSessionId,
        ...(childCase.kind === "ask-blocked" ? { pendingAskId: askId } : {}),
        ...(childCase.kind === "pending-result"
          ? {
              activeRequestId: undefined,
              completedRequestId: childRequestId,
            }
          : {}),
      };
      resetAgentMailbox(childMailbox);
      writeAgentState(childMailbox, child);
      if (childCase.kind === "ask-blocked")
        writeAsk(childMailbox, {
          version: 5,
          askId,
          requestId: childRequestId,
          runId: child.runId,
          ownerSessionId: child.ownerSessionId,
          workspaceId: child.workspaceId,
          agentLabel: child.agentLabel,
          paneId: child.paneId,
          piSessionId: child.piSessionId,
          question: "Need the parent's decision",
          createdAt: Date.now(),
        });
      if (childCase.kind === "pending-result")
        writeResult(childMailbox, {
          version: 5,
          runId: child.runId,
          requestId: childRequestId,
          ownerSessionId: child.ownerSessionId,
          workspaceId: child.workspaceId,
          agentLabel: child.agentLabel,
          paneId: child.paneId,
          status: "completed",
          text: "child result",
          completedAt: Date.now(),
        });
    }

    const branch: unknown[] = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "await_owner" }],
        },
      },
    ];
    const agent = fakePi();
    registerExtension!(agent.pi as never);
    const context = fakeAgentContext([], branch);
    await agent.events.get("session_start")![0](undefined, context);
    const askTool = agent.tools.find((tool) => tool.name === "await_owner");
    assert.ok(askTool);
    if (scenario.allowed) {
      const result = await askTool.execute(
        "ask",
        { question: "Escalate: " + scenario.name },
        undefined,
        undefined,
        context,
      );
      assert.equal(result.terminate, true, scenario.name);
      assert.ok(readAgentState(mailbox)?.pendingAskId, scenario.name);
    } else {
      await assert.rejects(
        askTool.execute(
          "ask",
          { question: "Reject: " + scenario.name },
          undefined,
          undefined,
          context,
        ),
        /cannot ask its owner:/,
        scenario.name,
      );
      assert.equal(readAgentState(mailbox)?.pendingAskId, undefined);
    }
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("idle parent steers through its current input turn while agent work is pending", async () => {
  const parentMailbox = setAgentEnvironment("idle-steer-parent");
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const parent = managedState("idle-steer-parent", REQUEST_ID);
  const child = {
    ...managedState("idle-steer-child", randomUUID(), recoveryIdentity("idle-steer-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/idle-steer-child.jsonl",
  };
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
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
  const input = () => agent.events.get("input")![0];
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const idleSteer: RequestRecord = {
      version: 5,
      runId: parent.runId,
      requestId: randomUUID(),
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: parent.agentLabel,
      paneId: parent.paneId,
      kind: "steer",
      text: "idle steer",
      createdAt: Date.now(),
    };
    writeRequest(parentMailbox, idleSteer);
    const idleResult = input()({ text: controlMarker(idleSteer.requestId) }, context);
    assert.deepEqual(
      idleResult,
      {
        action: "transform",
        text: idleSteer.text,
      },
      JSON.stringify({
        state: readAgentState(parentMailbox),
        request: readRequest(parentMailbox, idleSteer.requestId),
      }),
    );
    assert.equal(agent.sentUsers.length, 0);
    assert.equal(readAgentState(parentMailbox)?.activeRequestId, REQUEST_ID);
    assert.deepEqual(readAgentState(childMailbox), child);

    const staleCompletedRequestId = randomUUID();
    writeAgentState(childMailbox, {
      ...child,
      activeRequestId: undefined,
      completedRequestId: staleCompletedRequestId,
    });
    assert.equal(readResult(childMailbox, staleCompletedRequestId), undefined);
    const staleCompletedSteer: RequestRecord = {
      ...idleSteer,
      requestId: randomUUID(),
      text: "stale completed steer",
      createdAt: Date.now(),
    };
    writeRequest(parentMailbox, staleCompletedSteer);
    assert.deepEqual(input()({ text: controlMarker(staleCompletedSteer.requestId) }, context), {
      action: "handled",
    });
    assert.equal(agent.sentUsers.length, 0);
    assert.equal(readAgentState(parentMailbox)?.lastAck?.accepted, false);

    writeAgentState(childMailbox, child);
    const activeSteer: RequestRecord = {
      ...idleSteer,
      requestId: randomUUID(),
      text: "active steer",
      createdAt: Date.now(),
    };
    writeRequest(parentMailbox, activeSteer);
    (context as any).isIdle = () => false;
    assert.deepEqual(input()({ text: controlMarker(activeSteer.requestId) }, context), {
      action: "transform",
      text: activeSteer.text,
    });
    assert.equal(agent.sentUsers.length, 0);
    assert.deepEqual(agent.sentUserCalls, []);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("parent settlement waits for agent delivery and ignores result cleanup lag", async () => {
  setAgentEnvironment("delegating-parent", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const forwardedRequestId = randomUUID();
  const forwardedCanonicalRef = resultRef(forwardedRequestId);
  const forwardedArtifact = resultPath(forwardedRequestId);
  realFs.mkdirSync(resolve(forwardedArtifact, ".."), { recursive: true });
  realFs.writeFileSync(forwardedArtifact, "persisted Scout finding", "utf8");
  const forwardedBinding = {
    ref: "result:scout#21",
    canonicalRef: forwardedCanonicalRef,
  };
  const parent = managedState("delegating-parent");
  const childOne = {
    ...managedState("child-one", REQUEST_ID, recoveryIdentity("child-one")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/child-one.jsonl",
  };
  const secondRequestId = randomUUID();
  const childTwo = {
    ...managedState("researcher", secondRequestId, recoveryIdentity("researcher")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: "/tmp/child-two.jsonl",
  };
  const thirdRequestId = randomUUID();
  const childThree = {
    ...managedState("child-three", thirdRequestId, recoveryIdentity("child-three")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "22222222-2222-4222-8222-222222222222",
    piSessionFile: "/tmp/child-three.jsonl",
  };
  const foreignChild = {
    ...managedState("foreign-child", randomUUID(), recoveryIdentity("foreign-child")),
    workspaceId: "foreign-workspace",
    ownerSessionId: parent.piSessionId,
    piSessionId: "33333333-3333-4333-8333-333333333333",
    piSessionFile: "/tmp/foreign-child.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childOneMailbox = agentMailboxPath(WORKSPACE, childOne.agentLabel);
  const childTwoMailbox = agentMailboxPath(WORKSPACE, childTwo.agentLabel);
  const childThreeMailbox = agentMailboxPath(WORKSPACE, childThree.agentLabel);
  const foreignChildMailbox = agentMailboxPath(foreignChild.workspaceId, foreignChild.agentLabel);
  for (const mailbox of [
    parentMailbox,
    childOneMailbox,
    childTwoMailbox,
    childThreeMailbox,
    foreignChildMailbox,
  ])
    resetAgentMailbox(mailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childOneMailbox, childOne);
  writeAgentState(childTwoMailbox, childTwo);
  writeAgentState(childThreeMailbox, childThree);
  writeAgentState(foreignChildMailbox, foreignChild);
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: {
        ref: "result:researcher#1",
        canonicalRef: "result:850e8400-e29b-41d4-a716-446655440000",
      },
    },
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
  const pi = fakePi({
    entries,
    exec: agentControllerExecutor(parent, [childOne, childTwo, childThree, foreignChild]),
  });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries);
  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);

    writeAgentState(childTwoMailbox, {
      ...childTwo,
      activeRequestId: undefined,
      completedRequestId: secondRequestId,
      updatedAt: Date.now(),
    });

    const parentRequestId = randomUUID();
    writeRequest(parentMailbox, {
      version: 5,
      runId: parent.runId,
      requestId: parentRequestId,
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: parent.agentLabel,
      paneId: parent.paneId,
      kind: "task",
      text: "integrate the agents",
      createdAt: Date.now(),
    });
    const input = pi.events.get("input")![0];
    assert.deepEqual(input({ text: controlMarker(parentRequestId) }, context), {
      action: "transform",
      text: "integrate the agents",
    });
    pi.events.get("message_end")![0](
      { message: { role: "assistant", content: "premature answer" } },
      context,
    );
    const settle = async (event: unknown, ctx: typeof context) => {
      for (const handler of pi.events.get("agent_settled") ?? []) await handler(event, ctx);
    };
    await settle({ aborted: false }, context);
    assert.equal(readResult(parentMailbox, parentRequestId), undefined);
    assert.equal(readAgentState(parentMailbox)?.activeRequestId, parentRequestId);

    const deliver = (
      child: ManagedAgentState,
      mailbox: string,
      text: string,
      resultBindings?: { ref: string; canonicalRef: string }[],
    ) => {
      const requestId = child.activeRequestId ?? child.completedRequestId;
      assert.ok(requestId);
      writeAgentState(mailbox, {
        ...child,
        activeRequestId: undefined,
        completedRequestId: requestId,
        updatedAt: Date.now(),
      });
      writeResult(mailbox, {
        version: 5,
        runId: child.runId,
        requestId,
        ownerSessionId: child.ownerSessionId,
        workspaceId: child.workspaceId,
        agentLabel: child.agentLabel,
        paneId: child.paneId,
        rootSessionId: child.rootSessionId,
        status: "completed",
        text,
        ...(resultBindings ? { resultBindings } : {}),
        completedAt: Date.now(),
      });
      emitMailboxChange(mailbox, `result-${requestId}.json`);
    };
    const sentContent = (index: number): string =>
      String((pi.sentMessageCalls[index]?.message as any)?.content ?? "");
    let earlyResultStatus: string | undefined;
    deliver(childOne, childOneMailbox, "one", [forwardedBinding]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pi.sent.length, 1);
    assert.match(sentContent(0), /Forwardable result evidence: result:scout#21/);
    assert.deepEqual(resolveMessageFiles(context, [forwardedBinding.ref], "test"), [
      forwardedBinding,
    ]);
    assert.equal((pi.sentMessageCalls[0].message as any).customType, "pi-herdsman-agent-result");
    assert.deepEqual(pi.sentMessageCalls[0].options, {
      triggerTurn: true,
      deliverAs: "steer",
    });
    assert.match(String((pi.sentMessageCalls[0].message as any).content), /Delegation status:/);
    assert.equal((pi.sentMessageCalls[0].message as any).details.unresolvedDirectChildCount, 2);
    assert.equal((pi.sentMessageCalls[0].message as any).details.activeDirectChildCount, 1);
    assert.equal((pi.sentMessageCalls[0].message as any).details.pendingDirectResultCount, 1);
    const unresolvedStatus = String((pi.sentMessageCalls[0].message as any).content);
    assert.match(
      unresolvedStatus,
      /Delegation status: 1 active direct agent; 1 pending direct result; 2 direct agent assignments remain unresolved\./,
    );
    assert.match(unresolvedStatus, /When Agent work is unresolved, handle required control/u);
    assert.doesNotMatch(unresolvedStatus, /physical disappearance is not completion/u);
    assert.equal(readResult(childOneMailbox, childOne.activeRequestId!)?.text, "one");
    entries.push({
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(childOne, childOne.activeRequestId!),
    });
    await settle({ aborted: false }, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      pi.sent.length,
      1,
      pi.sent.length === 1
        ? undefined
        : JSON.stringify(
            pi.sentMessageCalls.map(({ message, options }) => {
              const sentMessage = message as any;
              return {
                customType: sentMessage.customType,
                requestId: sentMessage.details?.requestId,
                agentLabel: sentMessage.details?.agentLabel,
                options,
              };
            }),
          ),
    );
    assert.deepEqual(
      pi.sentMessageCalls.slice(0, 2).map(({ message, options }) => ({
        customType: (message as any).customType,
        options,
      })),
      [
        {
          customType: "pi-herdsman-agent-result",
          options: { triggerTurn: true, deliverAs: "steer" },
        },
      ],
    );
    assert.equal(readResult(parentMailbox, parentRequestId), undefined);

    deliver(childTwo, childTwoMailbox, "two");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pi.sent.length, 2);
    const secondResultIndex = (pi.sentMessageCalls[1].message as any).details.resultIndex;
    assert.ok(
      secondResultIndex >= 2,
      "an imported semantic result index must remain a floor for local allocation",
    );
    assert.match(sentContent(1), new RegExp(`Result ref: result:researcher#${secondResultIndex}`));
    assert.equal((pi.sentMessageCalls[1].message as any).details.activeDirectChildCount, 1);
    assert.equal((pi.sentMessageCalls[1].message as any).details.pendingDirectResultCount, 0);
    assert.equal(readResult(childTwoMailbox, childTwo.activeRequestId!)?.text, "two");
    // Child two was accepted by pi.sendMessage above, but its owner-session
    // result entry is still not observable. Settlement redelivers it while it
    // remains unresolved alongside child three.
    assert.equal(
      entries.some(
        (entry: any) =>
          (entry.customType === "pi-herdsman-agent-result" ||
            entry.message?.customType === "pi-herdsman-agent-result") &&
          (entry.details?.requestId ?? entry.message?.details?.requestId) ===
            childTwo.activeRequestId,
      ),
      false,
    );
    await settle({ aborted: false }, context);
    assert.equal(pi.sent.length, 3);
    entries.push({
      message: {
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(childTwo, childTwo.activeRequestId!),
      },
    });
    await settle({ aborted: false }, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The parent observes durable child delivery but does not own child
    // cleanup; each one-shot child removes its own result after delivery.
    assert.ok(readResult(childOneMailbox, childOne.activeRequestId!));
    assert.ok(readResult(childTwoMailbox, childTwo.activeRequestId!));
    assert.equal(readResult(parentMailbox, parentRequestId), undefined);
    deliver(childThree, childThreeMailbox, "three");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pi.sent.length, 4);
    writeAgentState(childThreeMailbox, {
      ...childThree,
      activeRequestId: undefined,
      completedRequestId: thirdRequestId,
      updatedAt: Date.now(),
    });
    writeResult(childThreeMailbox, {
      version: 5,
      runId: childThree.runId,
      requestId: thirdRequestId,
      ownerSessionId: childThree.ownerSessionId,
      workspaceId: childThree.workspaceId,
      agentLabel: childThree.agentLabel,
      paneId: childThree.paneId,
      rootSessionId: childThree.rootSessionId,
      status: "completed",
      text: "three",
      completedAt: Date.now(),
    });
    assert.equal(readResult(parentMailbox, parentRequestId), undefined);
    entries.push({
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(childThree, thirdRequestId),
    });
    await settle({ aborted: false }, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pi.sent.length, 4);
    assert.ok(
      sentContent(3).endsWith(
        "Delegation status: 0 active direct agents; 0 pending direct results; all direct agent assignments are resolved.",
      ),
    );
    assert.equal((pi.sentMessageCalls[3].message as any).details.unresolvedDirectChildCount, 0);
    assert.equal((pi.sentMessageCalls[3].message as any).details.activeDirectChildCount, 0);
    assert.equal((pi.sentMessageCalls[3].message as any).details.pendingDirectResultCount, 0);
    assert.ok(readResult(childThreeMailbox, thirdRequestId));
    earlyResultStatus = readResult(parentMailbox, parentRequestId)?.status;
    assert.equal(readAgentState(parentMailbox)?.completedRequestId, parentRequestId);
    removeResult(parentMailbox, parentRequestId);
    assert.ok(readResult(childThreeMailbox, thirdRequestId));
    assert.match(sentContent(0), /2 direct agent assignments remain unresolved/);
    assert.match(sentContent(1), /1 direct agent assignment remains unresolved/);
    assert.equal(earlyResultStatus, "failed");
    await settle({ aborted: false }, context);
    assert.deepEqual(
      pi.sentMessageCalls.map(({ message }) => (message as any).customType),
      [
        "pi-herdsman-agent-result",
        "pi-herdsman-agent-result",
        "pi-herdsman-agent-result",
        "pi-herdsman-agent-result",
      ],
    );
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    for (const mailbox of [
      parentMailbox,
      childOneMailbox,
      childTwoMailbox,
      childThreeMailbox,
      foreignChildMailbox,
    ])
      resetAgentMailbox(mailbox);
    realFs.rmSync(forwardedArtifact, { force: true });
  }
});

test("owner delivery fails closed and retries selected evidence idempotently", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parentMailbox = setAgentEnvironment("evidence-owner", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const requestId = randomUUID();
  const parent = managedState("evidence-owner");
  const child = {
    ...managedState("evidence-child", requestId, recoveryIdentity("evidence-child")),
    ownerSessionId: parent.piSessionId,
  };
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);

  const canonicalRef = resultRef(requestId);
  const artifact = resultPath(requestId);
  const semanticRef = "result:scout#21";
  const forwardedBinding = { ref: semanticRef, canonicalRef };
  realFs.mkdirSync(resolve(artifact, ".."), { recursive: true });
  realFs.writeFileSync(artifact, "persisted Scout finding", "utf8");

  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: DEFAULT_PI_SESSION_ID,
        definition: "parent",
        label: parent.agentLabel,
      },
    },
    {
      type: "custom",
      customType: "pi-herdsman-result-ref",
      data: { ref: semanticRef, canonicalRef: resultRef(randomUUID()) },
    },
  ];
  let failNextResultSend = true;
  const pi = fakePi({
    entries,
    exec: agentControllerExecutor(parent, [child]),
    sendMessage(message) {
      if ((message as any)?.customType !== "pi-herdsman-agent-result") return;
      if (failNextResultSend) {
        failNextResultSend = false;
        throw new Error("injected result delivery failure");
      }
      entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries);
  const resultMessages = () =>
    pi.sentMessageCalls.filter(
      ({ message }) => (message as any)?.customType === "pi-herdsman-agent-result",
    );
  const ownerResultEntries = () =>
    entries.filter(
      (entry: any) =>
        (entry.customType ?? entry.message?.customType) === "pi-herdsman-agent-result",
    );
  const bindingEntries = () =>
    entries.filter(
      (entry: any) =>
        entry.customType === "pi-herdsman-result-ref" && entry.data?.ref === semanticRef,
    );
  const notifyResult = async () => {
    emitMailboxChange(childMailbox, `result-${requestId}.json`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  try {
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);

    writeAgentState(childMailbox, {
      ...child,
      activeRequestId: undefined,
      completedRequestId: requestId,
      updatedAt: Date.now(),
    });
    writeResult(childMailbox, {
      version: 5,
      runId: child.runId,
      requestId,
      ownerSessionId: child.ownerSessionId,
      workspaceId: child.workspaceId,
      agentLabel: child.agentLabel,
      paneId: child.paneId,
      rootSessionId: child.rootSessionId,
      status: "completed",
      text: "Review complete.",
      resultBindings: [forwardedBinding],
      completedAt: Date.now(),
    });

    await notifyResult();
    assert.equal(resultMessages().length, 0, "a conflicting owner binding is not delivered");
    assert.equal(ownerResultEntries().length, 0, "conflict must not acknowledge completion");
    assert.equal(readResult(childMailbox, requestId)?.status, "completed");
    assert.equal(bindingEntries().length, 1);
    const conflictingBinding = bindingEntries()[0] as any;
    assert.notEqual(conflictingBinding.data?.canonicalRef, canonicalRef);

    entries.splice(entries.indexOf(conflictingBinding), 1);
    realFs.rmSync(artifact, { force: true });
    await notifyResult();
    assert.equal(resultMessages().length, 0, "an unavailable artifact is not delivered");
    assert.equal(
      ownerResultEntries().length,
      0,
      "missing evidence must not acknowledge completion",
    );
    assert.equal(readResult(childMailbox, requestId)?.status, "completed");
    assert.equal(bindingEntries().length, 0);

    realFs.writeFileSync(artifact, "persisted Scout finding", "utf8");
    await notifyResult();
    assert.equal(resultMessages().length, 1, "the first send fails after importing the evidence");
    assert.equal(ownerResultEntries().length, 0, "a failed send is not a durable acknowledgement");
    assert.equal(readResult(childMailbox, requestId)?.status, "completed");
    assert.equal(bindingEntries().length, 1);
    assert.deepEqual((bindingEntries()[0] as any).data, {
      ...forwardedBinding,
      requesterSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    });

    t.mock.timers.tick(250);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const delivered = resultMessages();
    assert.equal(delivered.length, 2);
    const inventoryLines = delivered.map(({ message }) =>
      String((message as any).content)
        .split("\n")
        .filter((line) => line.startsWith("Forwardable result evidence:")),
    );
    assert.deepEqual(inventoryLines, [
      [`Forwardable result evidence: ${semanticRef}`],
      [`Forwardable result evidence: ${semanticRef}`],
    ]);
    assert.equal(ownerResultEntries().length, 1);
    assert.equal(bindingEntries().length, 1, "retry must not duplicate the imported binding");
    assert.deepEqual(resolveMessageFiles(context, [semanticRef], "test"), [forwardedBinding]);
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    realFs.rmSync(artifact, { force: true });
  }
});

test("independent producer branches publish globally unique semantic refs", async () => {
  const label = `globalref-${randomUUID().slice(0, 8)}`;
  const reservationDirectory = join(herdsmanDataRoot(), "result-ref-reservations", label);
  const published: { ref: string; index: number }[] = [];

  try {
    for (let producer = 0; producer < 2; producer++) {
      setLeadEnvironment();
      process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
      const parent = {
        ...managedState(`parent-${producer}`),
        piSessionId: randomUUID(),
      };
      const requestId = randomUUID();
      const child = {
        ...managedState(label, requestId, recoveryIdentity(`${label}-${producer}`)),
        ownerSessionId: parent.piSessionId,
        piSessionId: randomUUID(),
      };
      const mailbox = agentMailboxPath(WORKSPACE, label);
      resetAgentMailbox(mailbox);
      writeAgentState(mailbox, child);

      // Each producer starts from a distinct, empty Pi branch.
      const entries: unknown[] = [];
      const pi = fakePi({
        entries,
        exec: agentControllerExecutor(parent, [child]),
      });
      registerExtension!(pi.pi as never);
      const context = fakeContext(entries);
      context.sessionManager = {
        ...context.sessionManager,
        getSessionId: () => parent.piSessionId,
      };
      for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);

      writeAgentState(mailbox, {
        ...child,
        activeRequestId: undefined,
        completedRequestId: requestId,
        updatedAt: Date.now(),
      });
      writeResult(mailbox, {
        version: 5,
        runId: child.runId,
        requestId,
        ownerSessionId: child.ownerSessionId,
        workspaceId: child.workspaceId,
        agentLabel: label,
        paneId: child.paneId,
        rootSessionId: child.rootSessionId,
        status: "completed",
        text: `result from producer ${producer}`,
        completedAt: Date.now(),
      });
      emitMailboxChange(mailbox, `result-${requestId}.json`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const message = pi.sentMessageCalls.find(
        ({ message }) => (message as any).customType === "pi-herdsman-agent-result",
      )?.message as any;
      assert.ok(message, `producer ${producer} should publish its result`);
      const match = new RegExp(`Result ref: (result:${label}#([1-9][0-9]*))`).exec(message.content);
      assert.ok(match, `producer ${producer} should publish a semantic ref`);
      published.push({ ref: match[1], index: Number(match[2]) });
      assert.equal(message.details.requestId, requestId);
      for (const handler of pi.events.get("session_shutdown") ?? []) handler(undefined, context);
    }

    assert.notEqual(published[0].ref, published[1].ref);
    assert.notEqual(published[0].index, published[1].index);
  } finally {
    realFs.rmSync(reservationDirectory, { recursive: true, force: true });
  }
});

test("startup and completion metadata omit unavailable model and thinking values", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));

  const startup = agent.calls.find((args) => args.includes("managed=1"));
  assert.ok(startup);
  assert.equal(
    startup.some((arg) => /^(model|thinking)=(undefined|null)$/.test(arg)),
    false,
  );
  const hasClear = (name: string) =>
    startup.some((arg, index) => arg === "--clear-token" && startup[index + 1] === name);
  assert.equal(hasClear("model"), true);
  assert.equal(hasClear("thinking"), true);

  const request = writeMetadataTask(
    mailbox,
    "check unavailable metadata",
    "cccccccc-cccc-4ccc-8ccc-cccccccccccd",
  );
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0]({ message: { role: "assistant", content: "done" } }, context);
  const callsBeforeSettlement = agent.calls.length;
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  await new Promise((resolve) => setImmediate(resolve));

  const completion = agent.calls
    .slice(callsBeforeSettlement)
    .find((args) => args.includes("--clear-token") && args.includes("task"));
  assert.ok(completion);
  assert.equal(
    completion.some((arg) => /^(model|thinking)=(undefined|null)$/.test(arg)),
    false,
  );
  agent.events.get("session_shutdown")?.[0]();
});

test("startup and completion metadata preserve available model and thinking values", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeContext() as any;
  context.model = { provider: "openai", id: "gpt-5" };
  context.thinkingLevel = "high";
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));

  const startup = agent.calls.find((args) => args.includes("managed=1"));
  assert.ok(startup);
  assert.ok(startup.includes("model=openai/gpt-5"));
  assert.ok(startup.includes("thinking=high"));
  assert.equal(
    startup.some(
      (arg, index) => arg === "--clear-token" && ["model", "thinking"].includes(startup[index + 1]),
    ),
    false,
  );

  context.thinkingLevel = "low";
  context.model = { provider: "openai", id: "gpt-5.1" };
  const callsBeforeModelChange = agent.calls.length;
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5.1" } }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const changed = agent.calls
    .slice(callsBeforeModelChange)
    .find((args) => args.includes("model=openai/gpt-5.1"));
  assert.ok(changed?.includes("thinking=low"));

  const request = writeMetadataTask(
    mailbox,
    "check available metadata",
    "cccccccc-cccc-4ccc-8ccc-ccccccccccce",
  );
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  agent.events.get("message_end")![0]({ message: { role: "assistant", content: "done" } }, context);
  const callsBeforeSettlement = agent.calls.length;
  await agent.events.get("agent_settled")![0]({ aborted: false }, context);
  const laterCalls = agent.calls.slice(callsBeforeSettlement);
  assert.equal(
    laterCalls.some(
      (args) => args.includes("model=openai/gpt-5") || args.includes("thinking=high"),
    ),
    false,
  );
  assert.ok(changed?.includes("model=openai/gpt-5.1"));
  assert.ok(changed?.includes("thinking=low"));
  agent.events.get("session_shutdown")?.[0]();
});

test("successful presentation clears are not repeated by unrelated metadata updates", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const startup = agent.calls.find((args) => args.includes("managed=1"));
  assert.ok(startup);
  const hasClear = (args: string[], name: string) =>
    args.some((arg, index) => arg === "--clear-token" && args[index + 1] === name);
  assert.equal(hasClear(startup, "model"), true);
  assert.equal(hasClear(startup, "thinking"), true);
  const request = writeMetadataTask(mailbox, "unrelated metadata update");
  const beforeTask = agent.calls.length;
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const taskPublication = agent.calls
    .slice(beforeTask)
    .find((args) => args.some((arg) => arg === `task=${request.text}`));
  assert.ok(taskPublication);
  assert.equal(hasClear(taskPublication, "model"), false);
  assert.equal(hasClear(taskPublication, "thinking"), false);
  (context as any).thinkingLevel = "high";
  (context as any).model = { provider: "openai", id: "gpt-5.1" };
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5.1" } }, context);
  agent.events.get("thinking_level_select")![0]({ level: "high" }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(agent.calls.some((args) => args.includes("model=openai/gpt-5.1")));
  assert.ok(agent.calls.some((args) => args.includes("thinking=high")));
  agent.events.get("session_shutdown")?.[0]();
});

test("metadata failure retries the latest desired state", async (t) => {
  const mailbox = setAgentEnvironment();
  let metadataAttempts = 0;
  const agent = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "pane") {
        metadataAttempts++;
        if (metadataAttempts === 1) return { stdout: "", stderr: "metadata failed", code: 7 };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5" } }, context);
  await t.waitFor(() => assert.equal(metadataAttempts, 2));
  assert.ok(agent.calls.some((args) => args.includes("managed=1")));
  assert.ok(agent.calls.some((args) => args.includes("role=agent")));
  assert.ok(agent.calls.some((args) => args.includes("model=openai/gpt-5")));
  assert.equal(readAgentState(mailbox)?.agentLabel, "registered-agent");
  agent.events.get("session_shutdown")?.[0]();
});

test("empty agent metadata succeeds and later reports remain usable", async () => {
  setAgentEnvironment();
  let metadataAttempts = 0;
  const agent = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane") {
        metadataAttempts++;
        if (metadataAttempts === 1) return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    registerExtension!(agent.pi as never);
    const context = fakeContext();
    await agent.events.get("session_start")![0](undefined, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(metadataAttempts, 1);
    agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5" } }, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
    assert.equal(metadataAttempts, 2);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    agent.events.get("session_shutdown")?.[0]();
  }
});

test("failed completion metadata cannot be bypassed by presentation updates", async (t) => {
  const label = "failed-completion-metadata-agent";
  const mailbox = setAgentEnvironment(label);
  const taskText = "retry this task metadata";
  let taskMetadataFailures = 0;
  let completionFailures = 0;
  let completionMetadataStarted = false;
  const agent = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "pane") {
        if (
          !completionMetadataStarted &&
          args.includes(`task=${taskText}`) &&
          taskMetadataFailures < 2
        ) {
          taskMetadataFailures++;
          throw new Error("temporary task metadata failure");
        }
        if (completionMetadataStarted && completionFailures < 2 && args.includes("--clear-token")) {
          completionFailures++;
          return {
            stdout: "",
            stderr: "temporary completion metadata failure",
            code: 7,
          };
        }
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  t.after(() => agent.events.get("session_shutdown")?.[0]());
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await t.waitFor(
    () => {
      assert.ok(readAgentState(mailbox), "agent startup did not settle");
      assert.equal(agent.callResults.length, agent.calls.length);
    },
    { timeout: 2_000 },
  );
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: taskText,
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  await t.waitFor(
    () =>
      assert.equal(
        readAgentState(mailbox)?.activeRequestId,
        request.requestId,
        "task request was not accepted",
      ),
    { timeout: 2_000 },
  );
  assert.equal(typeof readAgentState(mailbox)?.lastActivityAt, "number");
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5" } }, context);
  await t.waitFor(
    () =>
      assert.equal(
        agent.callResults.filter(
          ({ args, succeeded }) => !succeeded && args.includes(`task=${taskText}`),
        ).length,
        2,
        "task metadata failures were not observed",
      ),
    { timeout: 2_000 },
  );
  await t.waitFor(
    () =>
      assert.equal(
        agent.callResults.length,
        agent.calls.length,
        "task metadata calls did not settle",
      ),
    { timeout: 2_000 },
  );
  assert.ok(agent.calls.some((args) => args.includes(`task=${request.text}`)));
  assert.ok(agent.calls.some((args) => args.includes(`task=${request.text}`)));

  agent.events.get("turn_end")![0](undefined, context);

  agent.events.get("message_end")![0](
    { message: { role: "assistant", content: "completed" } },
    context,
  );
  emitAgentTurn(agent, context, {
    role: "assistant",
    content: "completed",
  });
  await t.waitFor(
    () =>
      assert.equal(agent.callResults.length, agent.calls.length, "turn metadata did not settle"),
    { timeout: 2_000 },
  );
  const callsBeforeSettlement = agent.calls.length;
  assert.equal(readAgentState(mailbox)?.activeRequestId, request.requestId);
  completionMetadataStarted = true;
  agent.events.get("agent_before_settle")![0]({ outcome: "completed" }, context);
  agent.events.get("agent_settled")![0]({ aborted: false }, context);
  await t.waitFor(
    () =>
      assert.ok(
        agent.callResults
          .slice(callsBeforeSettlement)
          .some(
            ({ args, succeeded }) =>
              args.includes("--clear-token") && args.includes("task") && !succeeded,
          ),
        "first completion metadata clear did not fail",
      ),
    { timeout: 2_000 },
  );
  assert.ok(
    agent.calls
      .slice(callsBeforeSettlement)
      .some((args) => args.includes("--clear-token") && args.includes("task")),
  );
  const completionFailure =
    callsBeforeSettlement +
    agent.calls
      .slice(callsBeforeSettlement)
      .findIndex((args) => args.includes("--clear-token") && args.includes("task"));
  assert.ok(completionFailure >= 0);
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5" } }, context);
  await t.waitFor(
    () =>
      assert.equal(
        agent.callResults.filter(
          ({ args, succeeded }) =>
            args.includes("--clear-token") && args.includes("task") && !succeeded,
        ).length,
        2,
        "second completion metadata clear did not fail",
      ),
    { timeout: 2_000 },
  );
  assert.equal(
    agent.calls
      .slice(completionFailure + 1)
      .some(
        (args) =>
          args.some((arg) => arg.startsWith("model=")) &&
          args.some((arg) => arg.startsWith("task=")),
      ),
    false,
    "a later model event must not resurrect cleared task metadata",
  );
  agent.events.get("model_select")![0]({ model: { provider: "openai", id: "gpt-5.1" } }, context);
  await t.waitFor(
    () =>
      assert.ok(
        agent.callResults.some(
          ({ args, succeeded }) =>
            succeeded &&
            args.includes("--clear-token") &&
            args.includes("task") &&
            args.includes("model=openai/gpt-5.1"),
        ),
        "completion metadata clear did not recover",
      ),
    { timeout: 2_000 },
  );
  assert.equal(completionFailures, 2);
  const completionClears = agent.callResults.filter(
    ({ args }, index) =>
      index >= callsBeforeSettlement &&
      args.includes("--clear-token") &&
      args.includes("request") &&
      args.includes("task") &&
      args.includes("started"),
  );
  assert.equal(
    completionClears.filter(({ succeeded }) => !succeeded).length,
    2,
    "both injected completion-clear failures must be actual failed exec calls",
  );
  assert.equal(completionClears[0].succeeded, false);
  assert.equal(completionClears[1].succeeded, false);
  assert.equal(completionClears[0].code, 7);
  assert.equal(completionClears[1].code, 7);
  for (const { args } of completionClears) {
    assert.ok(args.includes("pane"));
    assert.ok(args.includes("report-metadata"));
    assert.ok(args.includes("--title"));
    assert.ok(args.includes(label));
    assert.ok(args.includes("--display-agent"));
    assert.ok(args.includes("agent"));
    assert.ok(args.includes("managed=1"));
    assert.ok(args.includes("role=agent"));
  }
  const successfulClearRecord = completionClears.find(
    ({ succeeded }, index) => index >= 2 && succeeded,
  );
  assert.ok(successfulClearRecord, "a later completion clear must succeed");
  const firstFailedClear = agent.callResults.indexOf(completionClears[0]);
  const secondFailedClear = agent.callResults.indexOf(completionClears[1]);
  const successfulClear = agent.callResults.indexOf(successfulClearRecord);
  assert.ok(firstFailedClear < secondFailedClear);
  assert.ok(secondFailedClear < successfulClear);
  assert.deepEqual(
    completionClears[2].args.filter(
      (arg) => arg.startsWith("--clear-token") || ["request", "task", "started"].includes(arg),
    ),
    ["--clear-token", "request", "--clear-token", "task", "--clear-token", "started"],
  );
  assert.equal(
    agent.callResults
      .slice(secondFailedClear + 1, successfulClear)
      .some(({ args }) =>
        args.some((arg) => /^(model|thinking|ctx|request|task|started)=/.test(arg)),
      ),
    false,
    "no newer metadata update may drain while the failed clear is pending",
  );
  assert.ok(successfulClearRecord.args.includes("model=openai/gpt-5.1"));
  assert.equal(
    successfulClearRecord.args.some((arg) => /^(task|request|started|ctx)=/.test(arg)),
    false,
    "the recovered completion report must not resurrect completed activity",
  );
  agent.events.get("session_shutdown")?.[0]();
});

test("agent reload preserves an active request", async () => {
  const mailbox = setAgentEnvironment();
  const state = managedState("registered-agent", REQUEST_ID);
  state.build = OTHER_HERDSMAN_BUILD;
  state.lastAck = {
    requestId: REQUEST_ID,
    accepted: true,
    acknowledgedAt: Date.now(),
  };
  writeAgentState(mailbox, state);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  agent.events.get("session_start")![0]({ reason: "reload" }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const reloaded = readAgentState(mailbox)!;
  assert.equal(reloaded.activeRequestId, REQUEST_ID);
  assert.deepEqual(reloaded.build, HERDSMAN_BUILD);
  assert.equal(typeof reloaded.lastActivityAt, "number");
  assert.deepEqual(reloaded.lastAck, state.lastAck);
  agent.events.get("session_shutdown")?.[0]();
  const sameSessionMailbox = setAgentEnvironment();
  writeAgentState(sameSessionMailbox, managedState("registered-agent", REQUEST_ID));
  const sameSessionAgent = fakePi();
  registerExtension!(sameSessionAgent.pi as never);
  sameSessionAgent.events.get("session_start")![0]({ reason: "startup" }, fakeAgentContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(sameSessionMailbox)?.activeRequestId, REQUEST_ID);
  sameSessionAgent.events.get("session_shutdown")?.[0]();
});

test("managed receiver discards mismatched build commands before model input", async () => {
  for (const kind of ["task", "steer", "interrupt"] as const) {
    const mailbox = setAgentEnvironment(`build-${kind}`);
    const agent = fakePi();
    const context = fakeAgentContext();
    try {
      registerExtension!(agent.pi as never);
      await agent.events.get("session_start")![0](undefined, context);
      const state = readAgentState(mailbox)!;
      const request: RequestRecord = {
        version: 5,
        build: OTHER_HERDSMAN_BUILD,
        runId: state.runId,
        requestId: randomUUID(),
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind,
        text: "must not reach the model",
        createdAt: Date.now(),
      };
      writeRequest(mailbox, request);
      assert.deepEqual(
        agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context),
        { action: "handled" },
      );
      assert.equal(readAgentState(mailbox)?.lastAck?.accepted, false);
      assert.equal(readAgentState(mailbox)?.lastAck?.code, "incompatible");
      assert.equal(readRequest(mailbox, request.requestId), undefined);
    } finally {
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("agent reload preserves a completed request awaiting delivery", async () => {
  const mailbox = setAgentEnvironment();
  const state = managedState("registered-agent");
  state.completedRequestId = REQUEST_ID;
  state.lastAck = {
    requestId: REQUEST_ID,
    accepted: true,
    acknowledgedAt: Date.now(),
  };
  writeAgentState(mailbox, state);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  agent.events.get("session_start")![0]({ reason: "reload" }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const reloaded = readAgentState(mailbox)!;
  assert.equal(reloaded.completedRequestId, REQUEST_ID);
  assert.deepEqual(reloaded.lastAck, state.lastAck);
  agent.events.get("session_shutdown")?.[0]();
  const sameSessionMailbox = setAgentEnvironment();
  const sameSessionState = managedState("registered-agent");
  sameSessionState.completedRequestId = REQUEST_ID;
  writeAgentState(sameSessionMailbox, sameSessionState);
  const sameSessionAgent = fakePi();
  registerExtension!(sameSessionAgent.pi as never);
  sameSessionAgent.events.get("session_start")![0]({ reason: "startup" }, fakeAgentContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(sameSessionMailbox)?.completedRequestId, REQUEST_ID);
  sameSessionAgent.events.get("session_shutdown")?.[0]();
});

test("active state plus matching durable result repairs to completed", async () => {
  const mailbox = setAgentEnvironment();
  writeAgentState(mailbox, managedState("registered-agent", REQUEST_ID));
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: "registered-agent",
    paneId: "registered-pane",
    status: "completed",
    text: "recovered",
    completedAt: Date.now(),
  });
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0]({ reason: "startup" }, fakeAgentContext());
  await new Promise((resolve) => setImmediate(resolve));
  const repaired = readAgentState(mailbox)!;
  assert.equal(repaired.activeRequestId, undefined);
  assert.equal(repaired.completedRequestId, REQUEST_ID);
  assert.equal(repaired.lastActivityAt, undefined);
  agent.events.get("session_shutdown")?.[0]();
});

test("agent registers native activity events and coalesces activity writes", async () => {
  const mailbox = setAgentEnvironment();
  writeAgentState(mailbox, managedState("registered-agent", REQUEST_ID));
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  const realNow = Date.now;
  Date.now = () => 2_000_000;
  await agent.events.get("session_start")![0](undefined, context);
  for (const event of [
    "turn_start",
    "message_update",
    "message_end",
    "tool_execution_start",
    "tool_execution_end",
    "turn_end",
  ])
    assert.equal(agent.events.has(event), true, event);
  assert.equal(agent.events.has("tool_execution_update"), false);
  const before = readAgentState(mailbox)!.lastActivityAt!;
  agent.events.get("message_update")![0]({}, context);
  assert.equal(readAgentState(mailbox)!.lastActivityAt, before);
  Date.now = () => 1_000_000;
  agent.events.get("message_update")![0]({}, context);
  assert.equal(readAgentState(mailbox)!.lastActivityAt, 1_000_000);
  const afterMessage = readAgentState(mailbox)!.lastActivityAt;
  agent.events.get("tool_execution_update")?.[0]({}, context);
  assert.equal(readAgentState(mailbox)!.lastActivityAt, afterMessage);
  Date.now = () => 1_006_000;
  agent.events.get("tool_execution_start")![0]({}, context);
  assert.equal(readAgentState(mailbox)!.lastActivityAt, 1_006_000);
  Date.now = () => 1_012_000;
  agent.events.get("tool_execution_end")![0]({}, context);
  assert.equal(readAgentState(mailbox)!.lastActivityAt, 1_012_000);
  Date.now = realNow;
  agent.events.get("session_shutdown")?.[0]();
});

test("shared Agent instructions preserve shell and owner-communication guidance", () => {
  assert.equal(SHARED_AGENT_INSTRUCTIONS.split(AUTHORITY_GUIDANCE).length - 1, 1);
  assert.doesNotMatch(SHARED_AGENT_INSTRUCTIONS, /\b(?:bash|powershell)\b/u);
  assert.match(
    SHARED_AGENT_INSTRUCTIONS,
    /notify_owner only for material information your direct owner needs before\s+the normal final handoff, or for an explicitly requested meaningful\s+checkpoint/u,
  );
  assert.match(
    SHARED_AGENT_INSTRUCTIONS,
    /await_owner only when required input from your direct\s+owner prevents further correct progress/u,
  );
  assert.match(SHARED_AGENT_INSTRUCTIONS, /normal final handoff/u);
});

test("managed agents cap direct built-in shell calls without explicit timeouts", async () => {
  setAgentEnvironment();
  const cases: {
    name: string;
    toolName: string;
    source: "builtin" | "extension";
    input: { command?: string; timeout?: number; value?: string };
    timeout?: number;
    hasTimeoutProperty?: boolean;
  }[] = [
    {
      name: "bash",
      toolName: "bash",
      source: "builtin",
      input: { command: "sleep 1" },
      timeout: 600,
    },
    {
      name: "powershell",
      toolName: "powershell",
      source: "builtin",
      input: { command: "Start-Sleep 1" },
      timeout: 600,
    },
    {
      name: "explicit bash timeout",
      toolName: "bash",
      source: "builtin",
      input: { command: "sleep 1", timeout: 17 },
      timeout: 17,
    },
    {
      name: "built-in bash without timeout schema",
      toolName: "bash",
      source: "builtin",
      input: { command: "sleep 1" },
      timeout: undefined,
      hasTimeoutProperty: false,
    },
    {
      name: "extension-owned bash",
      toolName: "bash",
      source: "extension",
      input: { command: "sleep 1" },
      timeout: undefined,
    },
    {
      name: "unrelated custom tool",
      toolName: "custom",
      source: "extension",
      input: { value: "x" },
      timeout: undefined,
    },
  ] as const;
  for (const scenario of cases) {
    const agent = fakePi({
      allTools: [
        {
          name: scenario.toolName,
          parameters: {
            type: "object",
            properties: scenario.hasTimeoutProperty === false ? {} : { timeout: {} },
          },
          sourceInfo: { source: scenario.source },
        },
      ],
    });
    registerExtension!(agent.pi as never);
    const input = { ...scenario.input };
    await agent.events.get("tool_call")![0](
      { toolName: scenario.toolName, input },
      fakeAgentContext(),
    );
    assert.equal(input.timeout, scenario.timeout, scenario.name);
  }
});

test("agent restart forces an active activity touch within the coalescing window", async () => {
  const mailbox = setAgentEnvironment();
  const state = {
    ...managedState("registered-agent", REQUEST_ID),
    lastActivityAt: Date.now() - 1_000,
  };
  writeAgentState(mailbox, state);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  await agent.events.get("session_start")![0]({ reason: "reload" }, fakeAgentContext());
  assert.ok(readAgentState(mailbox)!.lastActivityAt! > state.lastActivityAt);
  agent.events.get("session_shutdown")?.[0]();
});

test("mismatched result never repairs agent state", async () => {
  const mailbox = setAgentEnvironment();
  writeAgentState(mailbox, managedState("registered-agent", REQUEST_ID));
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: "other-agent",
    paneId: "registered-pane",
    status: "completed",
    text: "wrong",
    completedAt: Date.now(),
  });
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  agent.events.get("session_start")![0]({ reason: "startup" }, fakeAgentContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
  assert.equal(readAgentState(mailbox)?.completedRequestId, undefined);
  agent.events.get("session_shutdown")?.[0]();
  const malformedMailbox = setAgentEnvironment();
  const state = managedState("registered-agent", REQUEST_ID);
  writeAgentState(malformedMailbox, state);
  writeFileSync(join(malformedMailbox, `result-${REQUEST_ID}.json`), "{malformed", "utf8");
  const malformedAgent = fakePi();
  registerExtension!(malformedAgent.pi as never);
  malformedAgent.events.get("session_start")![0]({ reason: "startup" }, fakeAgentContext());
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = readAgentState(malformedMailbox)!;
  assert.equal(recovered.activeRequestId, state.activeRequestId);
  assert.equal(recovered.completedRequestId, undefined);
  malformedAgent.events.get("session_shutdown")?.[0]();
});

test("agent reload rejects a different Pi session identity", () => {
  const mailbox = setAgentEnvironment();
  const state = managedState("registered-agent", REQUEST_ID);
  writeAgentState(mailbox, state);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext();
  (context as any).sessionManager = {
    ...context.sessionManager,
    getSessionId: () => "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  };
  agent.events.get("session_start")![0]({ reason: "reload" }, context);
  assert.deepEqual(readAgentState(mailbox), state);
  agent.events.get("session_shutdown")?.[0]();
});

test("metadata initialization serializes repeats and rejects stale generations", async () => {
  setAgentEnvironment();
  const pending: (() => void)[] = [];
  let active = 0;
  let maximum = 0;
  const agent = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane") {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise<void>((resolve) => pending.push(resolve));
        active--;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maximum, 1);
  assert.equal(agent.calls.length, 1);
  pending.shift()!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agent.calls.length, 2);
  assert.equal(maximum, 1);
  assert.ok(agent.calls[1].includes("registered-agent"));
  assert.ok(agent.calls[1].includes("--clear-token"));
  assert.equal(
    agent.calls[1].some((arg) => arg.includes("old")),
    false,
  );
  pending.shift()!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agent.calls.length, 2);
  agent.events.get("session_shutdown")?.[0]();
  {
    const mailbox = setAgentEnvironment();
    const gates: (() => void)[] = [];
    const agent = fakePi({
      exec: async () => {
        await new Promise<void>((resolve) => gates.push(resolve));
        return { stdout: "{}", stderr: "", code: 0 };
      },
    });
    registerExtension!(agent.pi as never);
    const context = fakeContext();
    agent.events.get("session_start")![0](undefined, context);
    await new Promise((resolve) => setImmediate(resolve));
    gates.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    const request = writeMetadataTask(mailbox, "old generation task");
    agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
    assert.equal(agent.calls.length, 2);
    agent.events.get("session_start")![0](undefined, context);
    assert.equal(agent.calls.length, 2);
    gates.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(agent.calls.length, 3);
    const startup = agent.calls[2];
    assert.ok(startup.includes("registered-agent"));
    assert.ok(startup.includes("--clear-token"));
    assert.equal(
      startup.some((arg) => arg === `task=${request.text}`),
      false,
    );
    gates.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(agent.calls.length, 3);
    agent.events.get("session_shutdown")?.[0]();
  }
});

test("metadata outage retains one latest desired snapshot", async () => {
  const mailbox = setAgentEnvironment();
  let attempts = 0;
  const agent = fakePi({
    exec: async () => {
      attempts++;
      return attempts === 1
        ? { stdout: "", stderr: "outage", code: 7 }
        : { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  const request = writeMetadataTask(
    mailbox,
    "coalesced task",
    "cccccccc-cccc-4ccc-8ccc-ccccccccccdf",
  );
  agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
  const intermediateModels = ["model-0", "model-1", "model-2"];
  for (let i = 0; i < 100; i++) {
    const model = `model-${i}`;
    const thinking = `thinking-${i}`;
    agent.events.get("model_select")![0]({ model: { provider: "test", id: model } }, context);
    agent.events.get("thinking_level_select")![0]({ level: thinking }, context);
    (context as any).getContextUsage = () => ({
      tokens: i + 1,
      contextWindow: 100,
      percent: i + 1,
    });
    agent.events.get("turn_end")![0](undefined, context);
  }
  const finalModel = "test/model-99";
  const finalThinking = "thinking-99";
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = agent.calls.at(-1)!;
  assert.equal(attempts, 3);
  assert.ok(recovered.includes(`model=${finalModel}`));
  assert.ok(recovered.includes(`thinking=${finalThinking}`));
  assert.ok(recovered.includes("ctx=100"));
  for (const value of intermediateModels)
    assert.equal(
      recovered.some((arg) => arg.includes(value)),
      false,
    );
  assert.equal(agent.calls.length, 3);
  agent.events.get("session_shutdown")?.[0]();
});

test("agent shutdown invalidates in-flight metadata", async () => {
  const firstMailbox = setAgentEnvironment();
  let aborted = false;
  const agent = fakePi({
    exec: async (_command, _args, options) => {
      await new Promise<void>((resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("metadata aborted"));
          },
          { once: true },
        );
      });
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agent.calls.length, 1);
  agent.events.get("session_shutdown")?.[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(aborted, true);
  assert.equal(agent.execOptions[0].signal?.aborted, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agent.calls.length, 1);
  const successorMailbox = setAgentEnvironment();
  agent.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(agent.calls.length, 2);
  const successor = agent.calls[1];
  assert.ok(successor.includes("registered-agent"));
  assert.ok(successor.includes("--clear-token"));
  assert.ok(successor.includes("model"));
  assert.ok(successor.includes("thinking"));
  assert.equal(readAgentState(successorMailbox)?.activeRequestId, undefined);
  assert.equal(firstMailbox, successorMailbox);
  agent.events.get("session_shutdown")?.[0]();
});

test("task state-write failure retains the request for an exact retry", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: started.paneId,
    kind: "task",
    text: "retry after durable state recovery",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  support.failNextMailboxWrite = true;
  const failed = agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context);
  assert.deepEqual(failed, { action: "handled" });
  assert.equal(readAgentState(mailbox)?.activeRequestId, undefined);
  assert.ok(readRequest(mailbox, REQUEST_ID));
  const retried = agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context);
  assert.deepEqual(retried, { action: "transform", text: request.text });
  assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
  agent.events.get("session_shutdown")?.[0]();
});

test("acknowledgement state-write failure retains an identity-rejected request", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeContext();
  await agent.events.get("session_start")![0](undefined, context);
  const started = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: started.runId,
    requestId: REQUEST_ID,
    ownerSessionId: started.ownerSessionId,
    workspaceId: started.workspaceId,
    agentLabel: started.agentLabel,
    paneId: "different-pane",
    kind: "task",
    text: "retry after acknowledgement write failure",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  support.failNextMailboxWrite = true;
  assert.deepEqual(agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context), {
    action: "handled",
  });
  assert.equal(readAgentState(mailbox)?.lastAck, undefined);
  assert.ok(readRequest(mailbox, REQUEST_ID));

  assert.deepEqual(agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context), {
    action: "handled",
  });
  assert.deepEqual(readAgentState(mailbox)?.lastAck, {
    requestId: REQUEST_ID,
    accepted: false,
    code: "identity",
    message: "Request identity did not match agent state",
    acknowledgedAt: readAgentState(mailbox)!.lastAck!.acknowledgedAt,
  });
  assert.equal(readRequest(mailbox, REQUEST_ID), undefined);
  agent.events.get("session_shutdown")?.[0]();
});

test("a stray agent variable does not suppress the active Lead tool surface", async () => {
  setLeadEnvironment();
  const lead = fakePi({ activeTools: [], allTools: () => lead.tools });
  registerExtension!(lead.pi as never);
  await lead.events.get("session_start")![0](undefined, fakeContext());
  assert.deepEqual(lead.pi.getActiveTools(), [
    "list_agents",
    "delegate_agent",
    "resume_agent",
    "steer_agent",
    "interrupt_agent",
    "reply_agent",
    "stop_agent",
    "inspect_agent",
    "read_agent_transcript",
    "list_peers",
    "message_peer",
    "load_skill",
  ]);
  assert.deepEqual(lead.commands, [
    "lead",
    "lead-flexible",
    "lead-orchestrate",
    "herdsman",
    "herdsman-version",
    "herdsman-stats",
    "herdsman-definitions",
    "herdsman-stop",
    "herdsman-placement",
  ]);
  lead.events.get("session_shutdown")?.[0]();
});

test("session agent identity reads the session-wide entry array", () => {
  assert.deepEqual(
    sessionAgentIdentity(
      [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "current-session",
            definition: "reviewer",
            label: "reviewer",
          },
        },
        { type: "message" },
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "current-session",
            definition: "reviewer",
            label: "reviewer",
          },
        },
      ],
      "current-session",
    ),
    {
      sessionId: "current-session",
      definition: "reviewer",
      label: "reviewer",
    },
  );
  assert.equal(sessionAgentIdentity([], "current-session"), undefined);
  assert.equal(
    sessionAgentIdentity(
      [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: { name: "reviewer" },
        },
      ],
      "current-session",
    ),
    undefined,
  );
  assert.throws(
    () =>
      sessionAgentIdentity(
        [
          {
            type: "custom",
            customType: "pi-herdsman-agent-definition",
            data: {
              sessionId: "current-session",
              definition: 42,
              label: "reviewer",
            },
          },
        ],
        "current-session",
      ),
    /invalid pi-herdsman-agent-definition entry/,
  );
  assert.throws(
    () =>
      sessionAgentIdentity(
        [
          {
            type: "custom",
            customType: "pi-herdsman-agent-definition",
            data: {
              sessionId: "current-session",
              definition: "reviewer",
              label: "reviewer",
            },
          },
          {
            type: "custom",
            customType: "pi-herdsman-agent-definition",
            data: {
              sessionId: "current-session",
              definition: "implementer",
              label: "reviewer",
            },
          },
        ],
        "current-session",
      ),
    /conflicting pi-herdsman-agent-definition entries/,
  );
  assert.deepEqual(
    sessionAgentIdentity(
      [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "current-session",
            definition: "reviewer",
            label: "reviewer",
          },
        },
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: "other-session",
            definition: "reviewer",
            label: "other",
          },
        },
      ],
      "current-session",
    ),
    {
      sessionId: "current-session",
      definition: "reviewer",
      label: "reviewer",
    },
  );
});

test("required evidence restore verifies the accepted managed assignment identity", async () => {
  const mailbox = setAgentEnvironment("implementer");
  const ctx = fakeAgentContext();
  const sessionId = ctx.sessionManager.getSessionId();
  const assignment = {
    ...managedState("implementer", REQUEST_ID),
    projectAssignmentId: randomUUID(),
    piSessionId: sessionId,
    piSessionFile: ctx.sessionManager.getSessionFile(),
    cwd: ctx.cwd,
  };
  writeAgentState(mailbox, assignment);
  const requirement = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "plan.md",
    sourceAssignmentId: randomUUID(),
    path: "/private/plan",
    sha256: "a".repeat(64),
  };
  const identity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: { sessionId, definition: "implementer", label: "implementer" },
  };
  const evidence = {
    type: "custom",
    customType: AGENT_REQUIRED_EVIDENCE_ENTRY,
    data: {
      version: 1,
      sessionId,
      requestId: REQUEST_ID,
      runId: assignment.runId,
      ownerSessionId: assignment.ownerSessionId,
      workspaceId: assignment.workspaceId,
      agentLabel: "implementer",
      paneId: assignment.paneId,
      projectAssignmentId: assignment.projectAssignmentId,
      evidenceAssignmentId: REQUEST_ID,
      inheritedEvidence: [requirement],
      localEvidence: [],
    },
  };
  const context = (branch: any[]) => fakeAgentContext([identity, evidence], branch);
  assert.deepEqual(managedAgentRequiredEvidence(context([evidence]))?.effectiveEvidence, [
    requirement,
  ]);
  assert.equal(managedAgentRequiredEvidence(context([])), undefined);
  for (const field of ["runId", "ownerSessionId", "workspaceId", "paneId", "requestId"])
    assert.throws(
      () =>
        managedAgentRequiredEvidence(
          context([{ ...evidence, data: { ...evidence.data, [field]: "foreign" } }]),
        ),
      field === "requestId" ? /malformed|foreign/ : /foreign/,
      `reject mismatched ${field}`,
    );
  for (const field of ["runId", "ownerSessionId", "workspaceId", "paneId", "requestId"])
    assert.throws(
      () =>
        managedAgentRequiredEvidence(
          context([{ ...evidence, data: { ...evidence.data, [field]: undefined } }]),
        ),
      /malformed|foreign/,
      `reject missing ${field}`,
    );
  assert.throws(
    () =>
      managedAgentRequiredEvidence(
        context([{ ...evidence, data: { ...evidence.data, sessionId: "foreign" } }]),
      ),
    /malformed/,
  );
  const previous = {
    ...evidence,
    data: {
      ...evidence.data,
      requestId: randomUUID(),
      projectAssignmentId: randomUUID(),
      localEvidence: [
        {
          id: randomUUID(),
          name: "old-review.md",
          sourceAssignmentId: REQUEST_ID,
          path: "/private/old-review",
          sha256: "b".repeat(64),
        },
      ],
    },
  };
  assert.deepEqual(managedAgentRequiredEvidence(context([previous, evidence]))?.effectiveEvidence, [
    requirement,
  ]);
  const task = persistRequiredEvidenceSnapshot(REQUEST_ID, "work-assignment.md", "do the work");
  writeAgentState(mailbox, { ...assignment, projectAssignmentId: undefined });
  const independent = {
    ...evidence,
    data: {
      ...evidence.data,
      projectAssignmentId: undefined,
      inheritedEvidence: [],
      localEvidence: [task],
      taskEvidenceId: task.id,
    },
  };
  const accepted = managedAgentRequiredEvidence(context([independent]))!;
  assert.equal(accepted.projectAssignmentId, undefined);
  assert.equal(accepted.taskEvidenceId, task.id);
  assert.equal(readEvidencePage(accepted.effectiveEvidence, task.ref!).content, "do the work");
  assert.throws(
    () =>
      managedAgentRequiredEvidence(
        context([
          {
            ...independent,
            data: { ...independent.data, ownerSessionId: randomUUID() },
          },
        ]),
      ),
    /foreign/,
  );
  const update = createManagedAgentEvidenceUpdater({
    appendEntry() {},
  } as never);
  await assert.rejects(
    () => update("test", { remove: [task.id] }, undefined, undefined, context([independent])),
    /Current task evidence cannot be removed/,
  );
});

test("read_evidence resolves only one exact supplied reference and hides failures", () => {
  const evidence = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "private-plan.md",
    "secret plan\n",
  );
  const unavailable = "Evidence reference unavailable or invalid";
  assert.equal(readEvidencePage([evidence], evidence.ref!, {}).content, "secret plan\n");
  for (const [set, ref] of [
    [[evidence], "evidence:other#1"],
    [[], evidence.ref!],
    [[evidence, evidence], evidence.ref!],
  ] as const) {
    assert.throws(
      () => readEvidencePage(set, ref),
      (error: Error) => {
        assert.equal(error.message, unavailable);
        assert.doesNotMatch(error.message, /private-plan|secret|[0-9a-f]{8}-[0-9a-f-]{27}/i);
        return true;
      },
    );
  }
});

test("read-time conflicting published result mappings fail closed", () => {
  const canonicalRef = resultRef(randomUUID());
  const conflictingRef = resultRef(randomUUID());
  const semantic = `result:conflict-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const artifact = persistPeerResultArtifact(canonicalRef, "published\n");
  const conflictingArtifact = persistPeerResultArtifact(conflictingRef, "accepted\n");
  publishScopedResult(label, 1, canonicalRef, LEAD_SESSION_ID);
  try {
    assert.equal(
      authorizedScopedResult(
        semantic,
        LEAD_SESSION_ID,
        [
          {
            id: randomUUID(),
            name: "conflict",
            result: { ref: semantic, canonicalRef: conflictingRef },
          },
        ],
        [
          {
            type: "custom",
            customType: "pi-herdsman-result-ref",
            data: {
              ref: semantic,
              canonicalRef: conflictingRef,
              requesterSessionId: LEAD_SESSION_ID,
            },
          },
        ],
        LEAD_SESSION_ID,
      ),
      undefined,
    );
  } finally {
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
    realFs.rmSync(conflictingArtifact, { force: true });
  }
});

test("assigned Lead roots authorize published results only from that Lead root", () => {
  const canonicalRef = resultRef(randomUUID());
  const assignedLeadSessionId = randomUUID();
  const requester = randomUUID();
  const semantic = `result:project-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const artifact = persistPeerResultArtifact(canonicalRef, "project evidence\n");
  publishScopedResult(label, 1, canonicalRef, assignedLeadSessionId);
  try {
    assert.equal(authorizedScopedResult(semantic, requester, [], [], requester), undefined);
    assert.equal(
      authorizedScopedResult(semantic, requester, [], [], requester, new Set([randomUUID()])),
      undefined,
    );
    assert.deepEqual(
      authorizedScopedResult(
        semantic,
        requester,
        [],
        [],
        requester,
        new Set([assignedLeadSessionId]),
      ),
      { ref: semantic, canonicalRef },
    );
    assert.equal(
      authorizedScopedResult(semantic, requester, [], [], requester, new Set([randomUUID()])),
      undefined,
    );
    assert.equal(
      authorizedScopedResult(
        semantic,
        requester,
        [
          {
            id: randomUUID(),
            name: "conflict",
            result: { ref: semantic, canonicalRef: resultRef(randomUUID()) },
          },
        ],
        [],
        requester,
        new Set([assignedLeadSessionId]),
      ),
      undefined,
    );
  } finally {
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
  }
});

test("copied branch result bindings do not authorize foreign-root reads", () => {
  const canonicalRef = resultRef(randomUUID());
  const foreignSessionId = randomUUID();
  const semantic = `result:copied-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const artifact = persistPeerResultArtifact(canonicalRef, "copied history\n");
  publishScopedResult(label, 1, canonicalRef, LEAD_SESSION_ID);
  try {
    const copiedBinding = {
      ref: semantic,
      canonicalRef,
      requesterSessionId: LEAD_SESSION_ID,
    };
    assert.equal(
      authorizedScopedResult(
        semantic,
        foreignSessionId,
        [],
        [
          {
            type: "custom",
            customType: "pi-herdsman-result-ref",
            data: copiedBinding,
          },
        ],
        foreignSessionId,
      ),
      undefined,
    );
    assert.deepEqual(
      authorizedScopedResult(
        semantic,
        foreignSessionId,
        [
          {
            id: randomUUID(),
            name: "accepted result",
            result: { ref: semantic, canonicalRef },
          },
        ],
        [
          {
            type: "custom",
            customType: "pi-herdsman-result-ref",
            data: copiedBinding,
          },
        ],
        foreignSessionId,
      ),
      { ref: semantic, canonicalRef },
    );
  } finally {
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
  }
});

test("files reject copied foreign-session results and accept same-root publications", () => {
  const canonicalRef = resultRef(randomUUID());
  const foreignSessionId = randomUUID();
  const semantic = `result:files-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const artifact = persistPeerResultArtifact(canonicalRef, "private result\n");
  const copied = {
    type: "custom",
    customType: "pi-herdsman-result-ref",
    data: { ref: semantic, canonicalRef, requesterSessionId: LEAD_SESSION_ID },
  };
  const context = fakeAgentContext([copied]);
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => foreignSessionId,
  };
  const previousRoot = process.env.PI_HERDSMAN_ROOT_SESSION_ID;
  try {
    process.env.PI_HERDSMAN_ROOT_SESSION_ID = foreignSessionId;
    publishScopedResult(label, 1, canonicalRef, LEAD_SESSION_ID);
    assert.throws(() => resolveMessageFiles(context, [semantic], "files"));
    assert.throws(() =>
      resolveMessageFiles(context, [semantic], "files", [], new Set([randomUUID()])),
    );
    assert.deepEqual(
      resolveMessageFiles(context, [semantic], "files", [], new Set([LEAD_SESSION_ID])),
      [{ ref: semantic, canonicalRef }],
    );
    context.sessionManager = {
      ...context.sessionManager,
      getSessionId: () => LEAD_SESSION_ID,
    };
    process.env.PI_HERDSMAN_ROOT_SESSION_ID = LEAD_SESSION_ID;
    assert.deepEqual(resolveMessageFiles(context, [semantic], "files"), [
      { ref: semantic, canonicalRef },
    ]);
  } finally {
    if (previousRoot === undefined) delete process.env.PI_HERDSMAN_ROOT_SESSION_ID;
    else process.env.PI_HERDSMAN_ROOT_SESSION_ID = previousRoot;
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
  }
});

test("files reject copied mappings that conflict with same-root publications", () => {
  const branchCanonicalRef = resultRef(randomUUID());
  const publishedCanonicalRef = resultRef(randomUUID());
  const semantic = `result:files-conflict-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const branchArtifact = persistPeerResultArtifact(branchCanonicalRef, "copied result\n");
  const publishedArtifact = persistPeerResultArtifact(publishedCanonicalRef, "published result\n");
  const copied = {
    type: "custom",
    customType: "pi-herdsman-result-ref",
    data: {
      ref: semantic,
      canonicalRef: branchCanonicalRef,
      requesterSessionId: randomUUID(),
    },
  };
  const context = fakeAgentContext([copied]);
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => LEAD_SESSION_ID,
  };
  const previousRoot = process.env.PI_HERDSMAN_ROOT_SESSION_ID;
  try {
    process.env.PI_HERDSMAN_ROOT_SESSION_ID = LEAD_SESSION_ID;
    publishScopedResult(label, 1, publishedCanonicalRef, LEAD_SESSION_ID);
    assert.throws(() => resolveMessageFiles(context, [semantic], "files"));
  } finally {
    if (previousRoot === undefined) delete process.env.PI_HERDSMAN_ROOT_SESSION_ID;
    else process.env.PI_HERDSMAN_ROOT_SESSION_ID = previousRoot;
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(branchArtifact, { force: true });
    realFs.rmSync(publishedArtifact, { force: true });
  }
});

test("direct completion result access requires matching owner provenance", () => {
  const requestId = randomUUID();
  const canonicalRef = resultRef(requestId);
  const semantic = `result:completion-${randomUUID().slice(0, 8)}#1`;
  const details = {
    agentLabel: semantic.slice("result:".length, semantic.indexOf("#")),
    resultIndex: 1,
    status: "completed",
    requestId,
    resultRef: canonicalRef,
    ownerSessionId: LEAD_SESSION_ID,
  };
  const completion = {
    message: { customType: "pi-herdsman-agent-result", details },
  };
  assert.deepEqual(
    authorizedScopedResult(semantic, LEAD_SESSION_ID, [], [completion], LEAD_SESSION_ID),
    { ref: semantic, canonicalRef },
  );

  const foreignSessionId = randomUUID();
  assert.equal(
    authorizedScopedResult(semantic, foreignSessionId, [], [completion], foreignSessionId),
    undefined,
  );
});

test("verified imported branch result binding authorizes its exact requester", () => {
  const canonicalRef = resultRef(randomUUID());
  const requesterSessionId = randomUUID();
  const semantic = `result:branch-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const artifact = persistPeerResultArtifact(canonicalRef, "branch result\n");
  try {
    const binding = { ref: semantic, canonicalRef, requesterSessionId };
    const branch = [{ type: "custom", customType: "pi-herdsman-result-ref", data: binding }];
    assert.deepEqual(authorizedScopedResult(semantic, undefined, [], branch, requesterSessionId), {
      ref: semantic,
      canonicalRef,
    });
    assert.equal(authorizedScopedResult(semantic, undefined, [], branch, randomUUID()), undefined);
  } finally {
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
  }
});

test("a tampered mailbox root cannot authorize a result outside the runtime root", () => {
  const state = managedState("tampered-root");
  const runtime = {
    label: state.agentLabel,
    herdrAgent: "tampered-root",
    workspaceId: state.workspaceId,
    paneId: state.paneId,
    cwd: state.cwd,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    rootSessionId: LEAD_SESSION_ID,
    mailboxPath: agentMailboxPath(WORKSPACE, state.agentLabel),
    piSessionId: state.piSessionId,
    piSessionFile: state.piSessionFile,
    agentDefinition: "agent",
  };

  assert.throws(
    () =>
      validateIdentity(runtime, {
        ...state,
        rootSessionId: "foreign-root-session",
      }),
    /rootSessionId=/,
  );
});

test("fresh same-root recipient reads a task-only result after producer cleanup", async () => {
  const requestId = randomUUID();
  const canonicalRef = resultRef(requestId);
  const semantic = `result:same-root-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const text = "diagnosis survives producer cleanup\n";
  const artifact = persistPeerResultArtifact(canonicalRef, text);
  const producerMailbox = setAgentEnvironment(`producer-${randomUUID().slice(0, 8)}`);
  const recipientMailbox = setAgentEnvironment("fresh-result-recipient");
  const unrelatedEvidence = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "task-context.txt",
    "ordinary task context\n",
  );
  const recipient = fakePi();
  registerExtension!(recipient.pi as never);
  const context = fakeAgentContext(recipient.entries);
  try {
    publishScopedResult(label, 1, canonicalRef, LEAD_SESSION_ID);
    const producerRequestId = randomUUID();
    const producerState = {
      ...managedState("producer", producerRequestId),
      activeRequestId: undefined,
      completedRequestId: producerRequestId,
    };
    writeAgentState(producerMailbox, producerState);
    writeResult(producerMailbox, {
      version: 5,
      runId: producerState.runId,
      requestId: producerRequestId,
      ownerSessionId: producerState.ownerSessionId,
      workspaceId: producerState.workspaceId,
      agentLabel: producerState.agentLabel,
      paneId: producerState.paneId,
      rootSessionId: producerState.rootSessionId,
      status: "completed",
      text,
      completedAt: Date.now(),
    });
    assert.equal(readResult(producerMailbox, producerRequestId)?.status, "completed");
    resetAgentMailbox(producerMailbox);

    writeAgentState(recipientMailbox, managedState("fresh-result-recipient"));
    await recipient.events.get("session_start")![0](undefined, context);
    const state = readAgentState(recipientMailbox)!;
    const assignment: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: `Read ${semantic}`,
      projectAssignmentId: randomUUID(),
      evidenceAssignmentId: "",
      requiredEvidence: [unrelatedEvidence],
      createdAt: Date.now(),
    };
    assignment.evidenceAssignmentId = assignment.requestId;
    writeRequest(recipientMailbox, assignment);
    assert.deepEqual(
      recipient.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
      { action: "transform", text: assignment.text },
    );
    const reader = recipient.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader, "managed Agent must register read_evidence");
    const page = await reader.execute(
      "same-root-task-only-read",
      { ref: semantic },
      undefined,
      undefined,
      context,
    );
    assert.equal(page.content[0].text, text);
  } finally {
    recipient.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(producerMailbox);
    resetAgentMailbox(recipientMailbox);
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
    realFs.rmSync(join(herdsmanDataRoot(), "assignments", unrelatedEvidence.sourceAssignmentId), {
      recursive: true,
      force: true,
    });
  }
});

test("fresh foreign-root recipient reads an accepted result after producer cleanup without changing its owner", async () => {
  const requestId = randomUUID();
  const canonicalRef = resultRef(requestId);
  const semantic = `result:cleanup-regression-${randomUUID().slice(0, 8)}#1`;
  const label = semantic.slice("result:".length, semantic.indexOf("#"));
  const text = "diagnosis survives producer cleanup\n";
  const artifact = persistPeerResultArtifact(canonicalRef, text);
  const producerMailbox = setAgentEnvironment(`producer-${randomUUID().slice(0, 8)}`);
  const recipientMailbox = setAgentEnvironment("fresh-result-recipient");
  const foreignRoot = randomUUID();
  const copiedBinding = {
    type: "custom",
    customType: "pi-herdsman-result-ref",
    data: {
      ref: semantic,
      canonicalRef,
      requesterSessionId: LEAD_SESSION_ID,
    },
  };
  const recipient = fakePi({ entries: [copiedBinding] });
  registerExtension!(recipient.pi as never);
  const context = fakeAgentContext(recipient.entries);
  try {
    // Publish the completed result before removing the producer's durable mailbox.
    publishScopedResult(label, 1, canonicalRef, LEAD_SESSION_ID);
    const producerRequestId = randomUUID();
    const producerState = {
      ...managedState("producer", producerRequestId),
      activeRequestId: undefined,
      completedRequestId: producerRequestId,
    };
    writeAgentState(producerMailbox, producerState);
    writeResult(producerMailbox, {
      version: 5,
      runId: producerState.runId,
      requestId: producerRequestId,
      ownerSessionId: producerState.ownerSessionId,
      workspaceId: producerState.workspaceId,
      agentLabel: producerState.agentLabel,
      paneId: producerState.paneId,
      rootSessionId: producerState.rootSessionId,
      status: "completed",
      text,
      completedAt: Date.now(),
    });
    assert.equal(readResult(producerMailbox, producerRequestId)?.status, "completed");
    resetAgentMailbox(producerMailbox);
    assert.equal(readAgentState(producerMailbox), undefined);

    process.env.PI_HERDSMAN_ROOT_SESSION_ID = foreignRoot;
    writeAgentState(recipientMailbox, {
      ...managedState("fresh-result-recipient"),
      rootSessionId: foreignRoot,
    });
    await recipient.events.get("session_start")![0](undefined, context);
    const state = readAgentState(recipientMailbox)!;
    const transferredResult = {
      id: randomUUID(),
      name: "verified transferred result",
      result: { ref: semantic, canonicalRef },
    } as const;
    importResultBindings(
      recipient.pi as never,
      context,
      [{ ref: semantic, canonicalRef }],
      "files",
    );
    assert.equal(
      recipient.entries.some(
        (entry: any) =>
          entry.customType === "pi-herdsman-result-ref" &&
          entry.data?.ref === semantic &&
          entry.data?.requesterSessionId === context.sessionManager.getSessionId(),
      ),
      true,
      "accepted transfer must add requester-scoped authorization despite copied metadata",
    );
    const assignment: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: `Read ${semantic}`,
      projectAssignmentId: randomUUID(),
      evidenceAssignmentId: "",
      requiredEvidence: [transferredResult],
      createdAt: Date.now(),
    };
    assignment.evidenceAssignmentId = assignment.requestId;
    writeRequest(recipientMailbox, assignment);
    const reader = recipient.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader, "managed Agent must register read_evidence");
    await assert.rejects(
      reader.execute("task-only-cross-root-read", { ref: semantic }, undefined, undefined, context),
      /Evidence reference unavailable or invalid/,
    );
    assert.deepEqual(
      recipient.events.get("input")![0]({ text: controlMarker(assignment.requestId) }, context),
      { action: "transform", text: assignment.text },
    );
    assert.equal(readAgentState(recipientMailbox)?.activeRequestId, assignment.requestId);
    assert.ok(
      recipient.entries.some(
        (entry: any) =>
          entry.customType === "pi-herdsman-result-ref" &&
          entry.data?.canonicalRef === canonicalRef,
      ),
      "accepted requiredEvidence must import the exact result binding",
    );
    const transferredPage = await reader.execute(
      "accepted-cross-root-read",
      { ref: semantic },
      undefined,
      undefined,
      context,
    );
    assert.equal(transferredPage.content[0].text, text);
    const resolved = resolveScopedResult(semantic);
    assert.ok(resolved && typeof resolved === "object");
    assert.equal(resolved.rootSessionId, LEAD_SESSION_ID);

    // Legacy valid state has no ownership scope: accepted result access still works,
    // but the arbitrary inherited environment scope is not used for authorization.
    const { rootSessionId: _missingScope, ...legacyState } = readAgentState(recipientMailbox)!;
    writeAgentState(recipientMailbox, legacyState);
    delete process.env.PI_HERDSMAN_ROOT_SESSION_ID;
    assert.equal(managedAgentIdentity(context).rootSessionId, undefined);
    const legacyPage = await reader.execute(
      "legacy-accepted-cross-root-read",
      { ref: semantic },
      undefined,
      undefined,
      context,
    );
    assert.equal(legacyPage.content[0].text, text);

    writeFileSync(join(herdsmanDataRoot(), "result-ref-reservations", label, "1"), "reserved\n");
    assert.equal(resolveScopedResult(semantic), "reserved");
    const reservedPage = await reader.execute(
      "reserved-registry-read",
      { ref: semantic },
      undefined,
      undefined,
      context,
    );
    assert.equal(reservedPage.content[0].text, text);

    writeFileSync(
      join(herdsmanDataRoot(), "result-ref-reservations", label, "1"),
      "{corrupt registry mapping",
    );
    await assert.rejects(
      reader.execute(
        "corrupt-registry-with-accepted-binding",
        { ref: semantic },
        undefined,
        undefined,
        context,
      ),
      /Evidence reference unavailable or invalid/,
    );
    await assert.rejects(
      reader.execute(
        "foreign-root-read",
        { ref: `result:unbound-${randomUUID()}#1` },
        undefined,
        undefined,
        context,
      ),
      /Evidence reference unavailable or invalid/,
    );
  } finally {
    recipient.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(producerMailbox);
    resetAgentMailbox(recipientMailbox);
    realFs.rmSync(join(herdsmanDataRoot(), "result-ref-reservations", label), {
      recursive: true,
      force: true,
    });
    realFs.rmSync(artifact, { force: true });
  }
});

test("read_evidence rejects forged and swapped snapshot references without disclosure", () => {
  const first = persistRequiredEvidenceSnapshot(randomUUID(), "private-first.md", "first secret\n");
  const second = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "private-second.md",
    "second secret\n",
  );
  const unavailable = "Evidence reference unavailable or invalid";
  for (const forged of [
    { ...first, ref: "evidence:unreserved#1" },
    { ...first, ref: second.ref },
  ]) {
    assert.throws(
      () => readEvidencePage([forged], forged.ref!),
      (error: Error) => {
        assert.equal(error.message, unavailable);
        assert.doesNotMatch(
          error.message,
          /private-first|first secret|evidence:unreserved|evidence:private/i,
        );
        return true;
      },
    );
  }
});

test("read_evidence rejects tampered snapshots and invalid page options", () => {
  const evidence = persistRequiredEvidenceSnapshot(randomUUID(), "integrity.md", "original\n");
  writeFileSync(evidence.path, "changed\n");
  assert.throws(
    () => readEvidencePage([evidence], evidence.ref!),
    /Evidence reference unavailable or invalid/,
  );
  const intact = persistRequiredEvidenceSnapshot(randomUUID(), "pages.md", "😀one\ntwo\n");
  for (const options of [
    { offset: 0 },
    { offset: 1.5 },
    { limit: 0 },
    { limit: READ_EVIDENCE_MAX_LINES + 1 },
    { byteOffset: -1 },
  ])
    assert.throws(
      () => readEvidencePage([intact], intact.ref!, options),
      /Evidence page unavailable/,
    );
  assert.throws(
    () => readEvidencePage([intact], intact.ref!, { byteOffset: 1 }),
    /Evidence reference unavailable or invalid/,
  );
});

test("read_evidence bounds pages and safely resumes long UTF-8 lines", () => {
  const large = `${"a".repeat(READ_EVIDENCE_MAX_BYTES - 1)}😀${"b".repeat(1000)}\n${"line\n".repeat(READ_EVIDENCE_MAX_LINES)}`;
  const evidence = persistRequiredEvidenceSnapshot(randomUUID(), "long.md", large);
  const first = readEvidencePage([evidence], evidence.ref!);
  assert.ok(Buffer.byteLength(first.content) <= READ_EVIDENCE_MAX_BYTES);
  assert.equal(first.nextOffset, 1);
  assert.ok(first.nextByteOffset);
  assert.ok(first.nextByteOffset < READ_EVIDENCE_MAX_BYTES);
  const resumed = readEvidencePage([evidence], evidence.ref!, {
    offset: first.nextOffset,
    byteOffset: first.nextByteOffset,
  });
  assert.ok(Buffer.byteLength(resumed.content) <= READ_EVIDENCE_MAX_BYTES);
  assert.ok(!resumed.content.includes("\ufffd"));
  assert.equal(
    (first.content + resumed.content).slice(0, READ_EVIDENCE_MAX_BYTES),
    large.slice(0, READ_EVIDENCE_MAX_BYTES),
  );
  const capped = readEvidencePage([evidence], evidence.ref!, {
    limit: READ_EVIDENCE_MAX_LINES,
  });
  assert.ok(capped.content.split("\n").length - 1 <= READ_EVIDENCE_MAX_LINES);
  const manyLines = persistRequiredEvidenceSnapshot(
    randomUUID(),
    "many-lines.md",
    "x\n".repeat(READ_EVIDENCE_MAX_LINES + 2),
  );
  const linePage = readEvidencePage([manyLines], manyLines.ref!);
  assert.equal(linePage.content, "x\n".repeat(READ_EVIDENCE_MAX_LINES));
  assert.equal(linePage.nextOffset, READ_EVIDENCE_MAX_LINES + 1);
});

test("managed task acceptance rejects unavailable or unreserved required evidence before acceptance", async () => {
  for (const failure of ["missing", "corrupt", "forged", "swapped"] as const) {
    const mailbox = setAgentEnvironment(`evidence-${failure}-agent`);
    const agent = fakePi();
    const context = fakeAgentContext(agent.entries);
    registerExtension!(agent.pi as never);
    try {
      await agent.events.get("session_start")![0](undefined, context);
      const state = readAgentState(mailbox)!;
      const projectAssignmentId = randomUUID();
      let evidence = persistRequiredEvidenceSnapshot(
        projectAssignmentId,
        "plan.md",
        "approved plan\n",
      );
      if (failure === "missing") unlinkSync(evidence.path);
      else writeFileSync(evidence.path, "substituted plan\n");
      if (failure === "forged") evidence = { ...evidence, ref: "evidence:unreserved-acceptance#1" };
      if (failure === "swapped")
        evidence = {
          ...evidence,
          ref: persistRequiredEvidenceSnapshot(randomUUID(), "other-plan.md", "other plan\n").ref,
        };
      const request: RequestRecord = {
        version: 5,
        runId: state.runId,
        requestId: randomUUID(),
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind: "task",
        text: 'Task: see <file name="plan.md">approved plan</file>',
        projectAssignmentId,
        evidenceAssignmentId: "",
        requiredEvidence: [evidence],
        createdAt: Date.now(),
      };
      request.evidenceAssignmentId = request.requestId;
      writeRequest(mailbox, request);
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
      const rejected = readAgentState(mailbox)!;
      assert.equal(rejected.activeRequestId, undefined, failure);
      assert.equal(rejected.lastAck?.requestId, request.requestId, failure);
      assert.equal(rejected.lastAck?.accepted, false, failure);
      assert.equal(
        agent.entries.some((entry: any) => entry.customType === AGENT_REQUIRED_EVIDENCE_ENTRY),
        false,
        failure,
      );
    } finally {
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("managed task acceptance verifies valid inline and reference-only evidence snapshots", async () => {
  for (const mode of ["inline", "reference"] as const) {
    const mailbox = setAgentEnvironment(`evidence-${mode}-agent`);
    const agent = fakePi();
    const context = fakeAgentContext(agent.entries);
    registerExtension!(agent.pi as never);
    try {
      await agent.events.get("session_start")![0](undefined, context);
      const state = readAgentState(mailbox)!;
      const projectAssignmentId = randomUUID();
      const evidence = persistRequiredEvidenceSnapshot(
        projectAssignmentId,
        "plan.md",
        "approved plan\n",
      );
      const request: RequestRecord = {
        version: 5,
        runId: state.runId,
        requestId: randomUUID(),
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind: "task",
        text:
          mode === "inline" ? "Task includes approved plan text" : "Task references preserved plan",
        projectAssignmentId,
        evidenceAssignmentId: "",
        requiredEvidence: [evidence],
        createdAt: Date.now(),
      };
      request.evidenceAssignmentId = request.requestId;
      writeRequest(mailbox, request);
      assert.deepEqual(
        agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context),
        {
          action: "transform",
          text: request.text,
        },
      );
      const accepted = readAgentState(mailbox)!;
      assert.equal(accepted.activeRequestId, request.requestId, mode);
      assert.equal(accepted.lastAck?.accepted, true, mode);
      assert.deepEqual(managedAgentRequiredEvidence(context)?.inheritedEvidence, [evidence]);
    } finally {
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("acceptance upgrades legacy evidence durably without rewriting saved continuation provenance", async () => {
  const mailbox = setAgentEnvironment("legacy-evidence-acceptance");
  const agent = fakePi();
  const context = fakeAgentContext(agent.entries);
  registerExtension!(agent.pi as never);
  let snapshotPath: string | undefined;
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const projectAssignmentId = randomUUID();
    const snapshot = persistRequiredEvidenceSnapshot(
      projectAssignmentId,
      "accepted-plan.md",
      "legacy accepted plan\n",
    );
    snapshotPath = snapshot.path;
    const { ref: _ref, ...legacyEvidence } = snapshot;
    const priorRequestId = randomUUID();
    const priorEntry = {
      type: "custom",
      customType: AGENT_REQUIRED_EVIDENCE_ENTRY,
      data: {
        version: 1,
        sessionId: context.sessionManager.getSessionId(),
        requestId: priorRequestId,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        projectAssignmentId,
        evidenceAssignmentId: priorRequestId,
        inheritedEvidence: [legacyEvidence],
        localEvidence: [],
      },
    };
    agent.entries.push(priorEntry);
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "Continue using the accepted plan",
      projectAssignmentId,
      evidenceAssignmentId: "",
      requiredEvidence: [legacyEvidence],
      inheritedEvidence: [legacyEvidence],
      localEvidence: [],
      createdAt: Date.now(),
    };
    request.evidenceAssignmentId = request.requestId;
    writeRequest(mailbox, request);
    agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);

    assert.equal(readAgentState(mailbox)?.lastAck?.accepted, true);
    assert.deepEqual(request.requiredEvidence, [legacyEvidence]);
    assert.deepEqual(priorEntry.data.inheritedEvidence, [legacyEvidence]);
    const acceptedEntry = agent.entries
      .filter((entry: any) => entry.customType === AGENT_REQUIRED_EVIDENCE_ENTRY)
      .at(-1) as any;
    agent.entries.splice(agent.entries.indexOf(acceptedEntry), 0, {
      ...acceptedEntry,
      data: {
        ...acceptedEntry.data,
        inheritedEvidence: [legacyEvidence],
      },
    });
    assert.deepEqual(acceptedEntry.data.inheritedEvidence, [
      { ...legacyEvidence, ref: snapshot.ref },
    ]);

    const reloaded = fakePi({ entries: agent.entries });
    const reloadedContext = fakeAgentContext(reloaded.entries);
    assert.deepEqual(managedAgentRequiredEvidence(reloadedContext)?.effectiveEvidence, [
      { ...legacyEvidence, ref: snapshot.ref },
    ]);
    const reloadedEvidence = managedAgentRequiredEvidence(reloadedContext)?.effectiveEvidence[0];
    assert.ok(reloadedEvidence && !("result" in reloadedEvidence));
    assert.equal(reloadedEvidence.ref, snapshot.ref);
    const reader = agent.tools.find((tool) => tool.name === "read_evidence");
    assert.ok(reader);
    const read = await reader.execute(
      "read-legacy-upgrade",
      { ref: snapshot.ref },
      undefined,
      undefined,
      reloadedContext,
    );
    assert.match(read.content[0].text, /legacy accepted plan/);
    assert.deepEqual(priorEntry.data.inheritedEvidence, [legacyEvidence]);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    if (snapshotPath) unlinkSync(snapshotPath);
  }
});

test("managed task acceptance validates required result backing files before importing bindings", async () => {
  for (const failure of ["missing", "nonregular", "valid"] as const) {
    const mailbox = setAgentEnvironment(`required-result-${failure}`);
    const agent = fakePi();
    const context = fakeAgentContext(agent.entries);
    registerExtension!(agent.pi as never);
    const resultId = randomUUID();
    const canonicalRef = resultRef(resultId);
    const artifact = resultPath(resultId);
    realFs.mkdirSync(resolve(artifact, ".."), { recursive: true });
    realFs.writeFileSync(artifact, Buffer.alloc(512 * 1024, 97));
    try {
      await agent.events.get("session_start")![0](undefined, context);
      const state = readAgentState(mailbox)!;
      const evidence = {
        id: randomUUID(),
        name: "required-result.txt",
        result: { ref: "result:researcher#1", canonicalRef },
      } as const;
      const request: RequestRecord = {
        version: 5,
        runId: state.runId,
        requestId: randomUUID(),
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind: "task",
        text: "Review the required result",
        projectAssignmentId: randomUUID(),
        evidenceAssignmentId: "",
        requiredEvidence: [evidence],
        createdAt: Date.now(),
      };
      request.evidenceAssignmentId = request.requestId;
      writeRequest(mailbox, request);
      if (failure === "missing") realFs.unlinkSync(artifact);
      if (failure === "nonregular") {
        realFs.unlinkSync(artifact);
        realFs.mkdirSync(artifact);
      }

      let fileContentReads = 0;
      if (failure === "valid") {
        const artifactStat = realFs.statSync(artifact);
        support.fileReadHook = (path) => {
          if (
            path === artifact ||
            (typeof path === "number" &&
              realFs.fstatSync(path).dev === artifactStat.dev &&
              realFs.fstatSync(path).ino === artifactStat.ino)
          )
            fileContentReads++;
        };
      }
      agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
      support.fileReadHook = undefined;

      const accepted = readAgentState(mailbox)!;
      assert.equal(accepted.activeRequestId, failure === "valid" ? request.requestId : undefined);
      assert.equal(accepted.lastAck?.accepted, failure === "valid");
      assert.equal(
        agent.entries.some(
          (entry: any) =>
            entry.customType === "pi-herdsman-result-ref" &&
            entry.data?.canonicalRef === canonicalRef,
        ),
        failure === "valid",
      );
      if (failure === "valid") {
        assert.equal(fileContentReads, 0);
        const acceptedEvidence = managedAgentRequiredEvidence(context)!.effectiveEvidence;
        assert.deepEqual(acceptedEvidence, [evidence]);
        const page = readEvidencePage(acceptedEvidence, evidence.result.ref);
        assert.ok(page.content.length < READ_EVIDENCE_MAX_BYTES);
        assert.equal(page.nextOffset, 1);
        assert.equal(page.nextByteOffset, Buffer.byteLength(page.content));
        const tool = agent.tools.find((candidate) => candidate.name === "read_evidence");
        const toolPage = await tool.execute(
          "read",
          { ref: evidence.result.ref },
          undefined,
          undefined,
          context,
        );
        const firstText = toolPage.content[0].text;
        assert.match(
          firstText,
          new RegExp(`offset=${page.nextOffset}, byteOffset=${page.nextByteOffset}`),
        );
        assert.ok(Buffer.byteLength(firstText) <= READ_EVIDENCE_MAX_BYTES);
        let reconstructed = firstText.replace(/\n\[More evidence:.*\]$/, "");
        let nextCursor = firstText.match(
          /\[More evidence: call read_evidence with offset=(\d+), byteOffset=(\d+)\]$/,
        );
        while (nextCursor) {
          const nextPage = await tool.execute(
            "read-next",
            {
              ref: evidence.result.ref,
              offset: Number(nextCursor[1]),
              byteOffset: Number(nextCursor[2]),
            },
            undefined,
            undefined,
            context,
          );
          const nextText = nextPage.content[0].text;
          assert.ok(Buffer.byteLength(nextText) <= READ_EVIDENCE_MAX_BYTES);
          reconstructed += nextText.replace(/\n\[More evidence:.*\]$/, "");
          nextCursor = nextText.match(
            /\[More evidence: call read_evidence with offset=(\d+), byteOffset=(\d+)\]$/,
          );
        }
        assert.equal(reconstructed, "a".repeat(512 * 1024));
        await assert.rejects(
          tool.execute(
            "read",
            { ref: evidence.result.ref },
            undefined,
            undefined,
            fakeAgentContext(),
          ),
          /Evidence reference unavailable or invalid/,
        );
        const acceptedState = readAgentState(mailbox)!;
        writeAgentState(mailbox, {
          ...acceptedState,
          activeRequestId: randomUUID(),
        });
        await assert.rejects(
          tool.execute("read", { ref: evidence.result.ref }, undefined, undefined, context),
          (error: Error) => {
            assert.equal(error.message, "Evidence reference unavailable or invalid");
            assert.doesNotMatch(
              error.message,
              /required-result|resultPath|[0-9a-f]{8}-[0-9a-f-]{27}/i,
            );
            return true;
          },
        );
      }
    } finally {
      support.fileReadHook = undefined;
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
      realFs.rmSync(artifact, { recursive: true, force: true });
    }
  }
});

test("nested task acceptance makes parent effective evidence inherited and starts local evidence empty", async () => {
  const mailbox = setAgentEnvironment("nested-inherited-evidence");
  const snapshots: string[] = [];
  const agent = fakePi();
  const context = fakeAgentContext(agent.entries);
  registerExtension!(agent.pi as never);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const projectAssignmentId = randomUUID();
    const plan = persistRequiredEvidenceSnapshot(projectAssignmentId, "plan.md", "project plan");
    const parentLocal = persistRequiredEvidenceSnapshot(
      projectAssignmentId,
      "review.md",
      "parent review",
    );
    snapshots.push(plan.path, parentLocal.path);
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: randomUUID(),
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "nested task",
      projectAssignmentId,
      evidenceAssignmentId: "",
      requiredEvidence: [plan, parentLocal],
      inheritedEvidence: [plan, parentLocal],
      localEvidence: [],
      createdAt: Date.now(),
    };
    request.evidenceAssignmentId = request.requestId;
    writeRequest(mailbox, request);
    agent.events.get("input")![0]({ text: controlMarker(request.requestId) }, context);
    const evidence = managedAgentRequiredEvidence(context)!;
    assert.deepEqual(evidence.inheritedEvidence, [plan, parentLocal]);
    assert.deepEqual(evidence.effectiveEvidence, [plan, parentLocal]);
    assert.deepEqual(evidence.localEvidence, []);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    for (const path of snapshots) unlinkSync(path);
  }
});

test("accepting an unscoped task clears prior project evidence scope", async () => {
  const mailbox = setAgentEnvironment("scope-cutover-agent");
  const agent = fakePi();
  const context = fakeAgentContext(agent.entries);
  registerExtension!(agent.pi as never);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const started = readAgentState(mailbox)!;
    const projectAssignmentId = randomUUID();
    const requirement = persistRequiredEvidenceSnapshot(
      projectAssignmentId,
      "plan.md",
      "approved plan\n",
    );
    const scoped: RequestRecord = {
      version: 5,
      runId: started.runId,
      requestId: randomUUID(),
      ownerSessionId: started.ownerSessionId,
      workspaceId: started.workspaceId,
      agentLabel: started.agentLabel,
      paneId: started.paneId,
      kind: "task",
      text: "scoped task",
      projectAssignmentId,
      evidenceAssignmentId: randomUUID(),
      requiredEvidence: [requirement],
      createdAt: Date.now(),
    };
    scoped.evidenceAssignmentId = scoped.requestId;
    writeRequest(mailbox, scoped);
    agent.events.get("input")![0]({ text: controlMarker(scoped.requestId) }, context);
    assert.equal(readAgentState(mailbox)?.projectAssignmentId, projectAssignmentId);
    assert.deepEqual(managedAgentRequiredEvidence(context)?.effectiveEvidence, [requirement]);
    agent.events.get("message_end")![0](
      { message: { role: "assistant", content: "done" } },
      context,
    );
    await agent.events.get("agent_settled")![0]({ aborted: false }, context);
    agent.events.get("session_shutdown")?.[0]();
    writeAgentState(mailbox, {
      ...readAgentState(mailbox)!,
      activeRequestId: undefined,
      completedRequestId: undefined,
      lastAck: undefined,
    });
    const restarted = fakePi({ entries: agent.entries });
    registerExtension!(restarted.pi as never);
    const restartedContext = fakeAgentContext(restarted.entries);
    await restarted.events.get("session_start")![0](undefined, restartedContext);

    const unscoped: RequestRecord = {
      version: 5,
      runId: started.runId,
      requestId: randomUUID(),
      ownerSessionId: started.ownerSessionId,
      workspaceId: started.workspaceId,
      agentLabel: started.agentLabel,
      paneId: started.paneId,
      kind: "task",
      text: "unscoped task",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, unscoped);
    restarted.events.get("input")![0](
      { text: controlMarker(unscoped.requestId) },
      restartedContext,
    );
    assert.equal(readAgentState(mailbox)?.activeRequestId, unscoped.requestId);
    assert.equal(readAgentState(mailbox)?.projectAssignmentId, undefined);
    assert.equal(managedAgentRequiredEvidence(restartedContext), undefined);
    const clearing = restarted.entries
      .filter((entry: any) => entry.customType === AGENT_REQUIRED_EVIDENCE_ENTRY)
      .at(-1) as any;
    assert.equal(clearing.data.requestId, unscoped.requestId);
    assert.equal(clearing.data.sessionId, restartedContext.sessionManager.getSessionId());
    assert.equal(clearing.data.projectAssignmentId, undefined);
    assert.equal(clearing.data.evidenceAssignmentId, undefined);
    assert.deepEqual(clearing.data.inheritedEvidence, []);
    assert.deepEqual(clearing.data.localEvidence, []);
    restarted.events.get("session_shutdown")?.[0]();
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("required evidence history permits removals but rejects changed retained identities", () => {
  const mailbox = setAgentEnvironment("implementer");
  const ctx = fakeAgentContext();
  const sessionId = ctx.sessionManager.getSessionId();
  const assignment = {
    ...managedState("implementer", REQUEST_ID),
    projectAssignmentId: randomUUID(),
    piSessionId: sessionId,
    piSessionFile: ctx.sessionManager.getSessionFile(),
    cwd: ctx.cwd,
  };
  writeAgentState(mailbox, assignment);
  const inherited = {
    id: randomUUID(),
    name: "plan.md",
    sourceAssignmentId: randomUUID(),
    path: "/private/plan",
    sha256: "a".repeat(64),
  };
  const localFile = {
    id: randomUUID(),
    name: "review.md",
    sourceAssignmentId: REQUEST_ID,
    path: "/private/review",
    sha256: "b".repeat(64),
  };
  const localResult = {
    id: randomUUID(),
    name: "result:reviewer#2",
    result: { ref: "result:reviewer#2", canonicalRef: resultRef(randomUUID()) },
  };
  const base = {
    version: 1,
    sessionId,
    requestId: REQUEST_ID,
    runId: assignment.runId,
    ownerSessionId: assignment.ownerSessionId,
    workspaceId: assignment.workspaceId,
    agentLabel: "implementer",
    paneId: assignment.paneId,
    projectAssignmentId: assignment.projectAssignmentId,
    evidenceAssignmentId: REQUEST_ID,
    inheritedEvidence: [inherited],
  };
  const entry = (localEvidence: unknown[]) => ({
    type: "custom",
    customType: AGENT_REQUIRED_EVIDENCE_ENTRY,
    data: { ...base, localEvidence },
  });
  const entryWithInherited = (inheritedEvidence: unknown[], localEvidence: unknown[] = []) => ({
    type: "custom",
    customType: AGENT_REQUIRED_EVIDENCE_ENTRY,
    data: { ...base, inheritedEvidence, localEvidence },
  });
  const identity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: { sessionId, definition: "implementer", label: "implementer" },
  };
  const context = (history: unknown[]) => fakeAgentContext([identity, ...history]);
  const taskEntry = {
    ...entry([localFile]),
    data: { ...base, localEvidence: [localFile], taskEvidenceId: localFile.id },
  };
  assert.equal(managedAgentRequiredEvidence(context([taskEntry]))?.taskEvidenceId, localFile.id);
  assert.throws(
    () => managedAgentRequiredEvidence(context([taskEntry, entry([localFile])])),
    /Conflicting/,
  );
  for (const bad of [
    { ...taskEntry.data, taskEvidenceId: "bad" },
    { ...taskEntry.data, taskEvidenceId: inherited.id },
    {
      ...taskEntry.data,
      localEvidence: [localResult],
      taskEvidenceId: localResult.id,
    },
    {
      ...taskEntry.data,
      localEvidence: [{ ...localFile, sourceAssignmentId: randomUUID() }],
    },
  ])
    assert.throws(
      () => managedAgentRequiredEvidence(context([{ ...taskEntry, data: bad }])),
      /malformed/,
    );
  const afterRemoval = managedAgentRequiredEvidence(
    context([entry([localFile, localResult]), entry([localResult])]),
  )!;
  assert.deepEqual(afterRemoval.effectiveEvidence, [inherited, localResult]);
  const localExtra = {
    ...localResult,
    id: randomUUID(),
    name: "result:reviewer#3",
  };
  assert.deepEqual(
    managedAgentRequiredEvidence(
      context([entry([localFile, localResult]), entry([localFile, localResult, localExtra])]),
    )?.localEvidence,
    [localFile, localResult, localExtra],
  );
  assert.deepEqual(
    managedAgentRequiredEvidence(context([entry([localFile, localResult]), entry([localFile])]))
      ?.localEvidence,
    [localFile],
  );
  assert.throws(
    () =>
      managedAgentRequiredEvidence(
        context([entryWithInherited([inherited]), entryWithInherited([])]),
      ),
    /Conflicting/,
  );
  assert.throws(
    () =>
      managedAgentRequiredEvidence(
        context([
          entryWithInherited([inherited]),
          entryWithInherited([{ ...inherited, sha256: "c".repeat(64) }]),
        ]),
      ),
    /Conflicting/,
  );
  for (const [original, changed] of [
    [localFile, { ...localFile, name: "renamed-after-removal.md" }],
    [localFile, { ...localFile, sha256: "c".repeat(64) }],
    [
      localResult,
      {
        ...localResult,
        result: {
          ...localResult.result,
          canonicalRef: resultRef(randomUUID()),
        },
      },
    ],
  ])
    assert.throws(
      () => managedAgentRequiredEvidence(context([entry([original]), entry([]), entry([changed])])),
      /Conflicting/,
    );
  for (const [original, altered] of [
    [localFile, { ...localFile, name: "renamed.md" }],
    [localFile, { ...localFile, sha256: "c".repeat(64) }],
    [localFile, { ...localFile, path: "/private/other" }],
    [localFile, { ...localFile, sourceAssignmentId: randomUUID() }],
    [
      localResult,
      {
        ...localResult,
        result: {
          ...localResult.result,
          canonicalRef: resultRef(randomUUID()),
        },
      },
    ],
  ]) {
    assert.throws(
      () => managedAgentRequiredEvidence(context([entry([original]), entry([altered])])),
      /Conflicting/,
    );
  }
});

test("retired active sessions suppress threshold compaction until completion", async () => {
  const mailbox = setAgentEnvironment("retirement-agent");
  const entries: any[] = [];
  const agent = fakePi({
    entries,
    sendMessage(message: any) {
      entries.push({ type: "custom_message", ...message });
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  await agent.events.get("session_start")![0](undefined, context);
  const state = readAgentState(mailbox)!;
  const request: RequestRecord = {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "retire this task",
    createdAt: Date.now(),
  };
  writeRequest(mailbox, request);
  assert.deepEqual(agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context), {
    action: "transform",
    text: request.text,
  });

  const compact = agent.events.get("session_before_compact")![0];
  const sentBefore = agent.sentMessageCalls.length;
  const entriesBeforeManual = entries.slice();
  assert.equal(compact({ reason: "manual" }, context), undefined);
  assert.deepEqual(entries, entriesBeforeManual);
  assert.equal(agent.sentMessageCalls.length, sentBefore);
  assert.equal(sessionContextRetired(entries, context.sessionManager.getSessionId()), false);
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.deepEqual(agent.sentMessageCalls.slice(sentBefore), [
    {
      message: {
        customType: "pi-herdsman-agent-context-retired",
        content:
          "Context pressure has retired this session. Do not start new work or new agents. " +
          "Finish the current coherent operation at the next safe point. Avoid nonessential " +
          "tool calls and validation; perform only what is needed for a reliable handoff. " +
          "Resolve already-running dependent work, then complete this assignment with a " +
          "self-contained handoff covering completed work, current state, relevant files, " +
          "validation performed, unresolved issues, and exact next steps. This session " +
          "will not be continued or forked.",
        display: false,
        details: { sessionId: context.sessionManager.getSessionId() },
      },
      options: { triggerTurn: false },
    },
  ]);
  const retiredEntries = entries.slice();
  assert.equal(
    sessionContextRetired(
      context.sessionManager.getEntries(),
      context.sessionManager.getSessionId(),
    ),
    true,
  );
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.equal(
    context.sessionManager
      .getEntries()
      .filter(
        (entry: any) =>
          entry?.type === "custom" && entry.customType === "pi-herdsman-agent-context-retired",
      ).length,
    1,
  );
  assert.deepEqual(entries, retiredEntries);
  assert.equal(agent.sentMessageCalls.length, sentBefore + 1);
  assert.deepEqual(
    entries.filter(
      (entry) =>
        entry.type === "custom" && entry.customType === "pi-herdsman-agent-context-retired",
    ),
    [
      {
        type: "custom",
        customType: "pi-herdsman-agent-context-retired",
        data: { sessionId: context.sessionManager.getSessionId() },
      },
    ],
  );
  assert.equal(compact({ reason: "overflow" }, context), undefined);
  assert.deepEqual(agent.sentMessageCalls.slice(sentBefore + 1), [
    {
      message: {
        customType: "pi-herdsman-agent-context-retired",
        content:
          "This session is retired. Do not start new work or agents. " +
          "Finish the current assignment and return a self-contained handoff.",
        display: false,
        details: { sessionId: context.sessionManager.getSessionId() },
      },
      options: { triggerTurn: false },
    },
  ]);
  assert.deepEqual(entries.slice(0, retiredEntries.length), retiredEntries);
  assert.equal(entries.length, retiredEntries.length + 1);
  assert.equal(compact({ reason: "manual" }, context), undefined);
  assert.equal(agent.sentMessageCalls.length, sentBefore + 2);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("context retirement bypasses compaction behavior when disabled", async () => {
  updateConfig("contextRetirement", false);
  try {
    const mailbox = setAgentEnvironment("retirement-disabled-agent");
    const agent = fakePi();
    registerExtension!(agent.pi as never);
    const context = fakeAgentContext(agent.entries);
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: REQUEST_ID,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "disabled retirement task",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context);
    agent.pi.appendEntry("pi-herdsman-agent-context-retired", {
      sessionId: context.sessionManager.getSessionId(),
    });
    agent.entries.push({
      type: "custom_message",
      customType: "pi-herdsman-agent-context-retired",
      content: "Persisted retirement guidance",
      display: false,
      details: { sessionId: context.sessionManager.getSessionId() },
    });
    const entriesBefore = agent.entries.slice();
    const sentBefore = agent.sentMessageCalls.length;
    assert.equal(
      agent.events.get("session_before_compact")![0]({ reason: "threshold" }, context),
      undefined,
    );
    assert.deepEqual(agent.entries, entriesBefore);
    assert.equal(agent.sentMessageCalls.length, sentBefore);
    assert.equal(
      sessionContextRetired(
        context.sessionManager.getEntries(),
        context.sessionManager.getSessionId(),
      ),
      true,
    );
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  } finally {
    updateConfig("contextRetirement", undefined);
  }
});

test("overflow retires without cancellation and inactive sessions stay untouched", async () => {
  const mailbox = setAgentEnvironment("retirement-overflow-agent");
  const entries: any[] = [];
  const agent = fakePi({
    entries,
    sendMessage(message: any) {
      entries.push({ type: "custom_message", ...message });
    },
  });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const state = readAgentState(mailbox)!;
    const request: RequestRecord = {
      version: 5,
      runId: state.runId,
      requestId: REQUEST_ID,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "recover overflow safely",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    agent.events.get("input")![0]({ text: controlMarker(REQUEST_ID) }, context);
    const compact = agent.events.get("session_before_compact")![0];
    const sentBefore = agent.sentMessageCalls.length;
    assert.equal(compact({ reason: "overflow" }, context), undefined);
    const calls = agent.sentMessageCalls.slice(sentBefore);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { triggerTurn: false });
    assert.ok(
      calls[0].message && typeof calls[0].message === "object" && "content" in calls[0].message,
    );
    assert.ok(typeof calls[0].message.content === "string");
    assert.deepEqual(calls[0].message, {
      customType: "pi-herdsman-agent-context-retired",
      content: calls[0].message.content,
      display: false,
      details: { sessionId: context.sessionManager.getSessionId() },
    });
    assert.match(calls[0].message.content, /^Context pressure has retired this session\./);
    assert.equal(
      entries.filter(
        (entry) =>
          entry.type === "custom" && entry.customType === "pi-herdsman-agent-context-retired",
      ).length,
      1,
    );
    assert.equal(
      entries.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "pi-herdsman-agent-context-retired",
      ).length,
      1,
    );
    assert.deepEqual(compact({ reason: "threshold" }, context), {
      cancel: true,
    });
    assert.equal(agent.sentMessageCalls.length, sentBefore + 1);
    assert.equal(
      sessionContextRetired(
        context.sessionManager.getEntries(),
        context.sessionManager.getSessionId(),
      ),
      true,
    );
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }

  const inactiveMailbox = setAgentEnvironment("retirement-inactive-agent");
  const inactiveAgent = fakePi();
  registerExtension!(inactiveAgent.pi as never);
  const inactiveContext = fakeAgentContext(inactiveAgent.entries);
  try {
    await inactiveAgent.events.get("session_start")![0](undefined, inactiveContext);
    inactiveAgent.pi.appendEntry("pi-herdsman-agent-context-retired", {
      sessionId: inactiveContext.sessionManager.getSessionId(),
    });
    const entriesBefore = inactiveAgent.entries.slice();
    const sentBefore = inactiveAgent.sentMessageCalls.length;
    assert.equal(
      inactiveAgent.events.get("session_before_compact")![0](
        { reason: "threshold" },
        inactiveContext,
      ),
      undefined,
    );
    assert.equal(
      inactiveAgent.events.get("session_before_compact")![0](
        { reason: "overflow" },
        inactiveContext,
      ),
      undefined,
    );
    assert.deepEqual(inactiveAgent.entries, entriesBefore);
    assert.equal(inactiveAgent.sentMessageCalls.length, sentBefore);
  } finally {
    inactiveAgent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(inactiveMailbox);
  }
});

test("overflow retry bridges queued retirement guidance once and only when absent from the active projection", () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const staleGuidance = {
    type: "custom_message",
    customType: "pi-herdsman-agent-context-retired",
    content: "Guidance on an inactive branch",
    display: false,
    details: { sessionId },
  };
  const entries: any[] = [staleGuidance];
  const branch: any[] = [];
  const context = fakeAgentContext(entries, branch);
  const pending: any[] = [];
  let streaming = true;
  const agent = fakePi({
    entries,
    sendMessage(message: any) {
      if (streaming) pending.push(message);
      else entries.push({ type: "custom_message", ...message });
    },
  });
  registerManagedAgentContextHandlers(agent.pi as never, {
    contextRetirementEnabled: () => true,
    hasActiveAssignment: () => true,
    reportConfigError: () => {},
  });

  const compact = agent.events.get("session_before_compact")![0];
  assert.equal(compact({ reason: "overflow", willRetry: true }, context), undefined);
  assert.equal(pending.length, 1);
  assert.equal(entries.includes(staleGuidance), true);
  assert.equal(
    entries.filter((entry) => entry.type === "custom_message").length,
    1,
    "sendMessage remains queued while the Agent is streaming",
  );

  const contextEvent = { messages: [{ role: "user", content: "retry" }] };
  const bridged = agent.events.get("context")![0](contextEvent, context) as any;
  assert.equal(bridged.messages.length, 2);
  assert.equal(bridged.messages[1].content, pending[0].content);
  assert.equal(
    agent.events.get("context")![0](contextEvent, context),
    undefined,
    "the immediate retry consumes the bridge",
  );

  streaming = false;
  const durableGuidance = { type: "custom_message", ...pending.shift() };
  entries.push(durableGuidance);
  branch.push(durableGuidance);
  assert.equal(entries.filter((entry) => entry.type === "custom_message").length, 2);
  assert.equal(agent.events.get("context")![0](contextEvent, context), undefined);

  streaming = true;
  assert.equal(compact({ reason: "overflow", willRetry: true }, context), undefined);
  assert.equal(pending.length, 1);
  agent.events.get("session_compact_failed")![0]({ reason: "overflow" }, context);
  assert.equal(agent.events.get("context")![0](contextEvent, context), undefined);
});

test("overflow reminder is deduplicated only against the effective instruction", () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const fullGuidance = {
    type: "custom_message",
    customType: "pi-herdsman-agent-context-retired",
    content:
      "Context pressure has retired this session. Do not start new work or new agents. Finish the current coherent operation.",
    display: false,
    details: { sessionId },
  };

  for (const effectiveMessages of [
    [
      {
        role: "custom",
        customType: fullGuidance.customType,
        content: fullGuidance.content,
        details: fullGuidance.details,
      },
    ],
    [{ role: "user", content: "retry" }],
  ]) {
    const entries: any[] = [
      {
        type: "custom",
        customType: fullGuidance.customType,
        data: { sessionId },
      },
      fullGuidance,
    ];
    const branch: any[] = [fullGuidance];
    const context = fakeAgentContext(entries, branch);
    const queued: any[] = [];
    const agent = fakePi({
      entries,
      sendMessage: (message: any) => {
        queued.push(message);
      },
    });
    registerManagedAgentContextHandlers(agent.pi as never, {
      contextRetirementEnabled: () => true,
      hasActiveAssignment: () => true,
      reportConfigError: () => {},
    });

    agent.events.get("session_before_compact")![0](
      { reason: "overflow", willRetry: true },
      context,
    );
    assert.equal(queued.length, 1);
    const bridged = agent.events.get("context")![0](
      { messages: effectiveMessages },
      context,
    ) as any;
    assert.ok(bridged, "the overflow reminder remains distinct from full guidance");
    assert.equal(bridged.messages.length, effectiveMessages.length + 1);
    assert.match(bridged.messages.at(-1).content, /This session is retired/);
  }
});

test("agent settlement clears an overflow retry bridge when no retry context runs", () => {
  const entries: any[] = [];
  const context = fakeAgentContext(entries);
  const agent = fakePi({ entries });
  registerManagedAgentContextHandlers(agent.pi as never, {
    contextRetirementEnabled: () => true,
    hasActiveAssignment: () => true,
    reportConfigError: () => {},
  });

  assert.equal(
    agent.events.get("session_before_compact")![0](
      { reason: "overflow", willRetry: true },
      context,
    ),
    undefined,
  );
  agent.events.get("agent_settled")![0]({ aborted: false }, context);
  assert.equal(
    agent.events.get("context")![0](
      { messages: [{ role: "user", content: "later work" }] },
      context,
    ),
    undefined,
  );
});

test("threshold retirement bridges guidance into the next request once", () => {
  const entries: any[] = [];
  const context = fakeAgentContext(entries);
  const queued: any[] = [];
  const agent = fakePi({
    entries,
    sendMessage(message: any) {
      queued.push(message);
    },
  });
  registerManagedAgentContextHandlers(agent.pi as never, {
    contextRetirementEnabled: () => true,
    hasActiveAssignment: () => true,
    reportConfigError: () => {},
  });

  const compact = agent.events.get("session_before_compact")![0];
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.equal(queued.length, 1, "queued guidance is not duplicated");
  const request = { messages: [{ role: "user", content: "after threshold" }] };
  const bridged = agent.events.get("context")![0](request, context) as any;
  assert.equal(bridged.messages.length, 2);
  assert.equal(bridged.messages[1].content, queued[0].content);
  assert.equal(bridged.messages[1].details.sessionId, context.sessionManager.getSessionId());
  assert.equal(agent.events.get("context")![0](request, context), undefined);

  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.equal(
    agent.events.get("context")![0](request, context),
    undefined,
    "a consumed bridge is not re-armed while durable guidance is still queued",
  );
  assert.equal(queued.length, 1);

  entries.push({ type: "custom_message", ...queued[0] });
  assert.deepEqual(compact({ reason: "threshold" }, context), {
    cancel: true,
  });
  assert.equal(queued.length, 1, "durable guidance is not queued twice");
  assert.equal(agent.events.get("context")![0](request, context), undefined);

  const alreadyVisibleEntries: any[] = [];
  const alreadyVisibleContext = fakeAgentContext(alreadyVisibleEntries);
  const alreadyVisibleQueued: any[] = [];
  const alreadyVisibleAgent = fakePi({
    entries: alreadyVisibleEntries,
    sendMessage: (message: any) => {
      alreadyVisibleQueued.push(message);
    },
  });
  registerManagedAgentContextHandlers(alreadyVisibleAgent.pi as never, {
    contextRetirementEnabled: () => true,
    hasActiveAssignment: () => true,
    reportConfigError: () => {},
  });
  alreadyVisibleAgent.events.get("session_before_compact")![0](
    { reason: "threshold" },
    alreadyVisibleContext,
  );
  assert.equal(
    alreadyVisibleAgent.events.get("context")![0](
      {
        messages: [
          {
            role: "custom",
            customType: "pi-herdsman-agent-context-retired",
            content: alreadyVisibleQueued[0].content,
            details: {
              sessionId: alreadyVisibleContext.sessionManager.getSessionId(),
            },
          },
        ],
      },
      alreadyVisibleContext,
    ),
    undefined,
    "already-effective durable guidance is not duplicated",
  );
});

test("invalid retirement config is durably reported once and retires conservatively", () => {
  const entries: any[] = [];
  const context = fakeAgentContext(entries);
  const agent = fakePi({ entries });
  const configError = new Error("invalid project settings");
  const reported: unknown[] = [];
  const notifications: string[] = [];
  context.ui.notify = (message: string) => notifications.push(message);
  registerManagedAgentContextHandlers(agent.pi as never, {
    contextRetirementEnabled: () => {
      throw configError;
    },
    hasActiveAssignment: () => true,
    reportConfigError: (_ctx, error) => reported.push(error),
  });

  const compact = agent.events.get("session_before_compact")![0];
  assert.deepEqual(compact({ reason: "threshold" }, context), { cancel: true });
  assert.deepEqual(compact({ reason: "threshold" }, context), { cancel: true });
  assert.equal(reported.length, 1);
  assert.equal(reported[0], configError);
  assert.deepEqual(notifications, [
    "Herdsman configuration error; context retirement remains enabled for safety.",
  ]);
  assert.equal(sessionContextRetired(entries, context.sessionManager.getSessionId()), true);
});

test("Pi 1.1.0 delivers retirement before an adversarial Agent continues tool use", async () => {
  const faux = fauxProvider({
    provider: "herdsman-retirement-test",
    models: [{ id: "small-context", contextWindow: 4096, maxTokens: 128 }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const model = faux.getModel();
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 0 },
  });
  const thresholdEvents: string[] = [];
  const lifecycle: string[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) => {
        api.on("session_before_compact", (event) => {
          thresholdEvents.push(event.reason);
          lifecycle.push(`compact:${event.reason}`);
        });
        registerManagedAgentContextHandlers(api, {
          contextRetirementEnabled: () => true,
          hasActiveAssignment: () => true,
          reportConfigError: () => {},
        });
      },
    ],
  });
  await resourceLoader.reload();
  const providerRequests: any[][] = [];
  let unnecessaryReads = 0;
  const responseWithUsage = (message: ReturnType<typeof fauxAssistantMessage>) => ({
    ...message,
    usage: {
      input: 32,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 33,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  faux.setResponses([
    () => {
      lifecycle.push("first-provider-request");
      return responseWithUsage(
        fauxAssistantMessage([fauxToolCall("inflate_context", {})], {
          stopReason: "toolUse",
        }),
      );
    },
    (context) => {
      lifecycle.push("continuation-provider-request");
      providerRequests.push(context.messages as any[]);
      return responseWithUsage(
        fauxAssistantMessage([fauxToolCall("read_file", {})], {
          stopReason: "toolUse",
        }),
      );
    },
    (context) => {
      providerRequests.push(context.messages as any[]);
      return responseWithUsage(
        fauxAssistantMessage([fauxToolCall("read_file", {})], {
          stopReason: "toolUse",
        }),
      );
    },
    (context) => {
      providerRequests.push(context.messages as any[]);
      return responseWithUsage(
        fauxAssistantMessage([fauxToolCall("read_file", {})], {
          stopReason: "toolUse",
        }),
      );
    },
    (context) => {
      providerRequests.push(context.messages as any[]);
      return responseWithUsage(fauxAssistantMessage("Incomplete; further investigation required."));
    },
  ]);
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
    tools: ["inflate_context", "read_file"],
    customTools: [
      {
        name: "inflate_context",
        label: "inflate context",
        description: "Return enough text to cross the preventive compaction threshold.",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [{ type: "text", text: "context pressure ".repeat(750) }],
          details: undefined,
        }),
      },
      {
        name: "read_file",
        label: "read file",
        description: "Read a file as ordinary post-retirement work.",
        parameters: Type.Object({}),
        execute: async () => {
          unnecessaryReads++;
          return {
            content: [{ type: "text", text: "file contents" }],
            details: undefined,
          };
        },
      },
    ],
  });
  try {
    await session.prompt("Run the context inflation tool, then finish.");

    assert.ok(thresholdEvents.includes("threshold"));
    assert.ok(thresholdEvents.every((reason) => reason === "threshold"));
    assert.ok(
      lifecycle.indexOf("first-provider-request") < lifecycle.indexOf("compact:threshold") &&
        lifecycle.indexOf("compact:threshold") < lifecycle.indexOf("continuation-provider-request"),
      lifecycle.join(" -> "),
    );
    assert.equal(
      faux.state.callCount,
      5,
      "the adversarial model continues through three unnecessary tool requests before handing off",
    );
    assert.equal(providerRequests.length, 4);
    assert.equal(unnecessaryReads, 3, "ordinary execution tools remain available after retirement");
    assert.ok(
      session.sessionManager
        .buildSessionProjection()
        .messages.some((message: any) => message.role === "toolResult"),
      "the threshold follows completion of the tool batch",
    );
    for (const request of providerRequests) {
      assert.ok(
        request.some((message) =>
          JSON.stringify(message).includes("Context pressure has retired this session."),
        ),
        "every provider request after retirement contains the durable or bridged instruction",
      );
    }
    assert.ok(
      session.sessionManager
        .buildSessionProjection()
        .messages.some(
          (message: any) =>
            message.role === "assistant" &&
            JSON.stringify(message).includes("Incomplete; further investigation required."),
        ),
      "the resulting final response truthfully reports incomplete work",
    );
  } finally {
    await session.dispose();
  }
});

test("retired Agents cannot start fresh assignments but may coordinate children", () => {
  const entries: any[] = [];
  const context = fakeAgentContext(entries);
  const agent = fakePi({ entries });
  let enabled = true;
  let active = true;
  registerManagedAgentContextHandlers(agent.pi as never, {
    contextRetirementEnabled: () => enabled,
    hasActiveAssignment: () => active,
    reportConfigError: () => {},
  });
  const toolCall = agent.events.get("tool_call")![0];
  assert.equal(toolCall({ toolName: "delegate_agent" }, context), undefined);
  agent.pi.appendEntry("pi-herdsman-agent-context-retired", {
    sessionId: context.sessionManager.getSessionId(),
  });
  for (const toolName of ["delegate_agent", "resume_agent"]) {
    assert.deepEqual(toolCall({ toolName }, context), {
      block: true,
      reason: "This Agent session is retired. Complete the current work and return a handoff.",
    });
  }
  for (const toolName of ["steer_agent", "reply_agent", "inspect_agent"]) {
    assert.equal(toolCall({ toolName }, context), undefined);
  }
  enabled = false;
  assert.equal(toolCall({ toolName: "delegate_agent" }, context), undefined);
  enabled = true;
  active = false;
  assert.equal(toolCall({ toolName: "resume_agent" }, context), undefined);
});

test("agent persists one identity entry before mailbox initialization", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  const start = agent.events.get("session_start")![0];
  await start(undefined, context);
  await start({ reason: "reload" }, context);
  const nameEntryId = (agent.entries[1] as { id?: unknown })?.id;
  assert.equal(typeof nameEntryId, "string");
  assert.deepEqual(agent.entries, [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: "registered-agent",
      },
    },
    { type: "session_info", id: nameEntryId, name: "agent · registered-agent" },
    {
      type: "custom",
      customType: "pi-herdsman-session-name-owner",
      data: { sessionId: context.sessionManager.getSessionId(), nameEntryId },
    },
  ]);
  assert.ok(readAgentState(mailbox));
  assert.equal(readAgentStartupOutcome(mailbox)?.status, "ready");
  agent.events.get("session_shutdown")?.[0]();
});

test("explicit Agent startup validates the expected build before binding identity", async (t) => {
  const mismatchedBuild = { ...HERDSMAN_BUILD, sha256: OTHER_HERDSMAN_BUILD.sha256 };
  for (const [name, raw, expectedError] of [
    ["empty", "", /launch build is invalid/],
    ["malformed JSON", "malformed-private-value", /launch build is invalid/],
    ["wrong shape", JSON.stringify({ ...HERDSMAN_BUILD, extra: true }), /launch build is invalid/],
    ["wrong fingerprint", JSON.stringify(mismatchedBuild), /launch build differs/],
  ] as const) {
    await t.test(name, async () => {
      const mailbox = setAgentEnvironment();
      const agent = fakePi({ flagValues: new Map([["herdsman-expected-build", raw]]) });
      registerExtension!(agent.pi as never);
      const existingWatchers = watchedMailboxDirectories.get(mailbox)?.size ?? 0;
      try {
        await agent.events.get("session_start")![0](
          { reason: "startup" },
          fakeAgentContext(agent.entries),
        );
        assert.equal(readAgentState(mailbox), undefined);
        assert.equal(
          agent.entries.some((entry: any) => entry.customType === "pi-herdsman-agent-definition"),
          false,
        );
        assert.equal(watchedMailboxDirectories.get(mailbox)?.size ?? 0, existingWatchers);
        const outcome = readAgentStartupOutcome(mailbox);
        assert.ok(outcome?.status === "failed");
        assert.deepEqual(outcome.build, HERDSMAN_BUILD);
        assert.match(outcome.error, expectedError);
        assert.equal(JSON.stringify(agent.entries).includes("malformed-private-value"), false);

        agent.events.get("session_shutdown")?.[0]({ reason: "reload" });
        const reloaded = fakePi({
          entries: agent.entries,
          flagValues: new Map([["herdsman-expected-build", raw]]),
        });
        registerExtension!(reloaded.pi as never);
        try {
          await reloaded.events.get("session_start")![0](
            { reason: "reload" },
            fakeAgentContext(reloaded.entries),
          );
          assert.equal(readAgentState(mailbox), undefined);
          assert.deepEqual(readAgentStartupOutcome(mailbox), outcome);
          assert.equal(
            reloaded.entries.some(
              (entry: any) => entry.customType === "pi-herdsman-agent-definition",
            ),
            false,
          );
          assert.equal(watchedMailboxDirectories.get(mailbox)?.size ?? 0, existingWatchers);
        } finally {
          reloaded.events.get("session_shutdown")?.[0]();
        }
      } finally {
        agent.events.get("session_shutdown")?.[0]();
        resetAgentMailbox(mailbox);
      }
    });
  }
});

test("flagged Agent reload restores a same-run mailbox refresh during roster preparation", async () => {
  const mailbox = setAgentEnvironment("registered-agent", ["child"]);
  const agent = fakePi({
    flagValues: new Map([["herdsman-expected-build", JSON.stringify(HERDSMAN_BUILD)]]),
  });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  const start = agent.events.get("session_start")![0];
  try {
    await start({ reason: "startup" }, context);
    const state = readAgentState(mailbox);
    assert.ok(state);
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "ready");
    const reloading = start({ reason: "reload" }, context);
    // The early check is synchronous; the roster preparation yields before restore.
    const release = tryClaimAssignmentLock(mailbox);
    assert.ok(release);
    try {
      writeAgentState(mailbox, {
        ...state,
        terminalId: "refreshed-terminal",
        launchShellPid: 123,
      });
    } finally {
      release();
    }
    await reloading;
    assert.equal(readAgentState(mailbox)?.terminalId, "refreshed-terminal");
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "ready");
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("native Pi reload preserves verified Agent startup but cannot retry rejected launches", async (t) => {
  const faux = fauxProvider({ provider: "agent-build-reload-test", models: [{ id: "test" }] });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  for (const [name, expectedBuild] of [
    ["matching", HERDSMAN_BUILD],
    ["mismatched", OTHER_HERDSMAN_BUILD],
  ] as const) {
    await t.test(name, async () => {
      const mailbox = setAgentEnvironment();
      const existingWatchers = watchedMailboxDirectories.get(mailbox)?.size ?? 0;
      const settingsManager = SettingsManager.inMemory();
      const flag = "herdsman-expected-build";
      const observedReloadFlags: unknown[] = [];
      const resourceLoader = new DefaultResourceLoader({
        cwd: WORKSPACE,
        agentDir: testTmpRoot,
        settingsManager,
        noExtensions: true,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          (api) => {
            registerExtension!({
              ...api,
              exec: async () => ({
                stdout: "",
                stderr: "",
                code: 0,
                killed: false,
                truncated: false,
              }),
            });
            api.on("session_start", (event) => {
              if (event.reason === "reload") observedReloadFlags.push(api.getFlag(flag));
            });
          },
        ],
      });
      await resourceLoader.reload();
      const raw = JSON.stringify(expectedBuild);
      resourceLoader.getExtensions().runtime.flagValues.set(flag, raw);
      const sessionManager = SessionManager.inMemory(WORKSPACE);
      const { session } = await createAgentSession({
        cwd: WORKSPACE,
        model: faux.getModel()!,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
      });
      try {
        await session.bindExtensions({ onError: (error) => assert.fail(JSON.stringify(error)) });
        const initial = readAgentStartupOutcome(mailbox);
        assert.equal(initial?.status, name === "matching" ? "ready" : "failed");
        const state = readAgentState(mailbox);
        await session.reload();
        assert.deepEqual(observedReloadFlags, [raw]);
        assert.deepEqual(readAgentStartupOutcome(mailbox), initial);
        if (name === "matching") {
          assert.ok(state);
          assert.equal(readAgentState(mailbox)?.runId, state.runId);
          // Verified restoration is independent of the retained flag's build value.
          const stale = JSON.stringify(OTHER_HERDSMAN_BUILD);
          resourceLoader.getExtensions().runtime.flagValues.set(flag, stale);
          await session.reload();
          assert.deepEqual(observedReloadFlags, [raw, stale]);
          assert.deepEqual(readAgentStartupOutcome(mailbox), initial);
          assert.equal(readAgentState(mailbox)?.runId, state.runId);
        } else {
          assert.equal(state, undefined);
          assert.equal(readAgentState(mailbox), undefined);
          assert.equal(
            sessionAgentIdentity(sessionManager.getEntries(), sessionManager.getSessionId()),
            undefined,
          );
        }
      } finally {
        // The bare Pi session's dispose invalidates its runner without emitting shutdown.
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
        resetAgentMailbox(mailbox);
        assert.equal(watchedMailboxDirectories.get(mailbox)?.size ?? 0, existingWatchers);
      }
    });
  }
});

test("participating fresh startup waits for resources_discover before readiness", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi({
    entries: [
      {
        type: "message",
        id: "setup001",
        parentId: null,
        timestamp: "2025-01-01T00:00:00.000Z",
        message: {
          role: "system",
          content: "",
          sections: { preamble: "Setup prompt" },
          timestamp: 1735689600000,
        },
      },
      {
        type: "custom",
        id: "setup002",
        parentId: "setup001",
        timestamp: "2025-01-01T00:00:01.000Z",
        customType: "test/setup",
        data: {},
      },
    ],
  });
  registerExtension!(agent.pi as never);
  let initialized = false;
  agent.pi.events.on("pi-herdsman:managed-agent-bootstrap", (value: any) => {
    if (value.phase !== "initialize") return;
    value.accept(async () => {
      initialized = true;
    });
  });
  const { writeAgentBootstrap } = await import("./mailbox.ts");
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "registered-agent",
    childSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    participants: [{ id: "test/identity", payload: "opaque" }],
  });
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.equal(initialized, false);
    assert.equal(readAgentState(mailbox), undefined);
    assert.equal(readAgentStartupOutcome(mailbox), undefined);
    await agent.events.get("resources_discover")![0](undefined, context);
    assert.equal(initialized, true);
    assert.equal(readAgentState(mailbox)?.piSessionId, "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "ready");
    assert.equal(agent.events.get("resources_discover")?.length, 1);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("deferred bootstrap rechecks reserved-session freshness after later session_start handlers", async () => {
  const mailbox = setAgentEnvironment("bootstrap-later-start");
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  let initialized = false;
  agent.pi.events.on("pi-herdsman:managed-agent-bootstrap", (value: any) => {
    if (value.phase !== "initialize") return;
    value.accept(() => {
      initialized = true;
    });
  });
  agent.pi.on("session_start", async () => {
    agent.entries.push({
      type: "custom_message",
      id: "later001",
      parentId: null,
      timestamp: "2025-01-01T00:00:01.000Z",
      customType: "test/later-session-start",
      content: "session activity appended after Herdsman preflight",
    });
  });
  const { writeAgentBootstrap } = await import("./mailbox.ts");
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "bootstrap-later-start",
    childSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    participants: [{ id: "test/identity", payload: "opaque" }],
  });
  const context = fakeAgentContext(agent.entries);
  try {
    await invokeEventHandlers(agent, "session_start")(undefined, context);
    assert.ok(agent.entries.some((entry: any) => entry.type === "custom_message"));
    await invokeEventHandlers(agent, "resources_discover")(undefined, context);
    assert.equal(initialized, false);
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "failed");
    assert.equal(readAgentState(mailbox), undefined);
    assert.deepEqual(agent.sentUsers, []);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("reserved child session rejects prior conversational activity", async () => {
  const mailbox = setAgentEnvironment("bootstrap-prior-conversation");
  const agent = fakePi({
    entries: [
      {
        type: "message",
        id: "prior001",
        parentId: null,
        timestamp: "2025-01-01T00:00:00.000Z",
        message: {
          role: "user",
          content: "Prior conversation",
          timestamp: 1735689600000,
        },
      },
    ],
  });
  registerExtension!(agent.pi as never);
  const { writeAgentBootstrap } = await import("./mailbox.ts");
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "bootstrap-prior-conversation",
    childSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    participants: [{ id: "test/identity", payload: "opaque" }],
  });
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "failed");
    assert.equal(readAgentState(mailbox), undefined);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("reserved child session rejects unknown session entry types", async () => {
  const mailbox = setAgentEnvironment("bootstrap-unknown-entry");
  const agent = fakePi({
    entries: [
      {
        type: "future_context_entry",
        id: "unknown001",
        parentId: null,
        timestamp: "2025-01-01T00:00:00.000Z",
      },
    ],
  });
  registerExtension!(agent.pi as never);
  const { writeAgentBootstrap } = await import("./mailbox.ts");
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WORKSPACE,
    agentLabel: "bootstrap-unknown-entry",
    childSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    participants: [{ id: "test/identity", payload: "opaque" }],
  });
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.equal(readAgentStartupOutcome(mailbox)?.status, "failed");
    assert.equal(readAgentState(mailbox), undefined);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("deferred bootstrap failures publish failed outcomes and never become ready", async () => {
  for (const scenario of ["missing", "duplicate", "throwing", "session-mismatch"] as const) {
    const label = `bootstrap-${scenario}`;
    const mailbox = setAgentEnvironment(label);
    const agent = fakePi({ activeTools: ["load_skill"] });
    registerExtension!(agent.pi as never);
    if (scenario !== "missing" && scenario !== "session-mismatch")
      agent.pi.events.on("pi-herdsman:managed-agent-bootstrap", (value: any) => {
        if (value.phase !== "initialize") return;
        if (scenario === "duplicate") {
          value.accept(() => {});
          value.accept(() => {});
        } else
          value.accept(() => {
            throw new Error("initializer failed");
          });
      });
    const { writeAgentBootstrap } = await import("./mailbox.ts");
    writeAgentBootstrap(mailbox, {
      version: 5,
      build: HERDSMAN_BUILD,
      runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: WORKSPACE,
      agentLabel: label,
      childSessionId:
        scenario === "session-mismatch"
          ? "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
          : "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      participants: [{ id: "test/identity", payload: "opaque" }],
    });
    const context = fakeAgentContext(agent.entries);
    try {
      await agent.events.get("session_start")![0](undefined, context);
      if (scenario !== "session-mismatch")
        await agent.events.get("resources_discover")![0](undefined, context);
      assert.equal(readAgentStartupOutcome(mailbox)?.status, "failed", scenario);
      assert.equal(readAgentState(mailbox), undefined, scenario);
      await invokeEventHandlers(agent, "before_agent_start")(
        {
          systemPromptOptions: {
            sections: {},
            skills: [{ name: "guide", description: "Selected skill" }],
          },
        },
        context,
      );
      const loader = agent.tools.find(({ name }) => name === "load_skill");
      assert.ok(loader);
      assert.ok(agent.pi.getActiveTools().includes("load_skill"));
      assert.deepEqual(
        loader.prepareLoadout({
          declared: [],
          getExposure: () => "direct",
        }),
        {
          hiddenDeclarations: ["load_skill"],
        },
      );
      await assert.rejects(
        loader.execute("call", { name: "guide" }, undefined, undefined, context),
        { message: "Skill unavailable in this session" },
      );
    } finally {
      agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("agent reports failure after state publication and stops initialization", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  const original = new Error("metadata setup failed: sensitive-token");
  Object.defineProperty(context, "model", {
    get() {
      throw original;
    },
  });
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.ok(readAgentState(mailbox));
    const outcome = readAgentStartupOutcome(mailbox);
    assert.equal(outcome?.status, "failed");
    if (outcome?.status === "failed")
      assert.equal(outcome.error, "Managed Agent initialization failed");
    if (outcome?.status === "failed") assert.equal(outcome.stage, "metadata");
    assert.ok(notices.some((message) => message.includes(original.message)));
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("failed startup outcome publication preserves the original initialization failure", async () => {
  const mailbox = setAgentEnvironment();
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  const original = new Error("metadata setup failed");
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  Object.defineProperty(context, "model", {
    get() {
      realFs.mkdirSync(join(mailbox, "startup.json"));
      throw original;
    },
  });
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.ok(readAgentState(mailbox));
    assert.ok(notices.some((message) => message.includes(original.message)));
    assert.equal(
      agent.entries.filter((entry: any) => entry.customType === "pi_herdsman_state_error").length,
      2,
    );
    assert.ok(
      agent.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_state_error" &&
          JSON.stringify(entry).includes(original.message),
      ),
    );
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    realFs.rmSync(join(mailbox, "startup.json"), {
      recursive: true,
      force: true,
    });
    resetAgentMailbox(mailbox);
  }
});

test("startup model verification rejects child catalog drift and permits virtual selection", async () => {
  const provider = "extension/provider";
  const id = "fast/model";
  const previous = process.env[EXPECTED_STARTUP_MODEL_ENV];
  for (const [catalogId, selectedId, requireCatalog, thinking, failure] of [
    ["fast/model-preview", "fast/model-preview", true, undefined, /child catalog/u],
    ["other", id, true, undefined, /child catalog/u],
    ["other", id, false, undefined, undefined],
    ["fast/model-preview", "fast/model-preview", false, undefined, /was not selected/u],
    [id, id, true, "high", /thinking level high, but Pi selected off/u],
    [id, id, true, "off", undefined],
    [id, id, true, undefined, undefined],
    [id, id, undefined, undefined, /startup model identity is invalid/u],
  ] as const) {
    const mailbox = setAgentEnvironment("expected-model-agent");
    const agent = fakePi();
    registerExtension!(agent.pi as never);
    const context = fakeAgentContext(agent.entries) as any;
    const entry = { provider, id: catalogId, api: "pi-virtual" };
    const modelRuntime = {
      getModels: () => [entry],
      hasConfiguredAuth: () => true,
    } as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
    context.model = resolveCliModel({
      cliProvider: provider,
      cliModel: `${provider}/${id}`,
      modelRuntime,
    }).model;
    assert.equal(context.model?.id, selectedId);
    context.modelRegistry = {
      find: (p: string, m: string) => (p === provider && m === catalogId ? entry : undefined),
    };
    context.thinkingLevel = "off";
    process.env[EXPECTED_STARTUP_MODEL_ENV] = JSON.stringify({
      provider,
      id,
      requireCatalog,
      thinking,
    });
    try {
      await agent.events.get("session_start")![0](undefined, context);
      const outcome = readAgentStartupOutcome(mailbox);
      assert.equal(process.env[EXPECTED_STARTUP_MODEL_ENV], undefined);
      if (!failure) {
        assert.equal(outcome?.status, "ready");
        if (requireCatalog) assert.equal(context.model, entry);
      } else {
        assert.equal(outcome?.status, "failed");
        assert.equal(outcome.stage, "model_restore");
        assert.match(outcome.error, failure);
        assert.equal(
          agent.calls.some((args) => args[0] === "send_user_message"),
          false,
        );
      }
    } finally {
      if (previous === undefined) delete process.env[EXPECTED_STARTUP_MODEL_ENV];
      else process.env[EXPECTED_STARTUP_MODEL_ENV] = previous;
      await agent.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("deferred bootstrap model change is rejected before request pumping", async () => {
  const label = "bootstrap-model-change";
  const mailbox = setAgentEnvironment(label);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries) as any;
  const selected = { provider: "provider", id: "expected" };
  context.model = selected;
  context.modelRegistry = { find: () => selected };
  agent.pi.events.on("pi-herdsman:managed-agent-bootstrap", (value: any) => {
    if (value.phase !== "initialize") return;
    value.accept(async () => {
      assert.equal(process.env[EXPECTED_STARTUP_MODEL_ENV], undefined);
      context.model = { ...selected, id: "changed" };
    });
  });
  const { writeAgentBootstrap } = await import("./mailbox.ts");
  const state = managedState(label);
  writeAgentBootstrap(mailbox, {
    version: 5,
    build: HERDSMAN_BUILD,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: WORKSPACE,
    agentLabel: label,
    childSessionId: context.sessionManager.getSessionId(),
    participants: [{ id: "test/model", payload: "opaque" }],
  });
  const previous = process.env[EXPECTED_STARTUP_MODEL_ENV];
  process.env[EXPECTED_STARTUP_MODEL_ENV] = JSON.stringify({
    ...selected,
    requireCatalog: true,
  });
  try {
    await agent.events.get("session_start")![0](undefined, context);
    assert.equal(readAgentStartupOutcome(mailbox), undefined);
    await agent.events.get("resources_discover")![0](undefined, context);
    const outcome = readAgentStartupOutcome(mailbox);
    assert.equal(outcome?.status, "failed");
    assert.equal(outcome.stage, "model_restore");
    assert.match(outcome.error, /Pi selected provider\/changed/u);
    assert.equal(
      agent.calls.some((args) => args[0] === "send_user_message"),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env[EXPECTED_STARTUP_MODEL_ENV];
    else process.env[EXPECTED_STARTUP_MODEL_ENV] = previous;
    await agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("late startup model drift rejects the first task across native reload", async () => {
  const mailbox = setAgentEnvironment("late-model-change");
  const selector = "startup-admission-current";
  const faux = fauxProvider({
    provider: "late-startup-test",
    models: [{ id: selector }],
  });
  const replacement = fauxProvider({
    provider: "late-startup-replacement",
    models: [{ id: selector + "-next" }],
  });
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  modelRuntime.registerNativeProvider(replacement.provider);
  const selected = faux.getModel(selector)!;
  const changed = replacement.getModel()!;
  await modelRuntime.refresh({ allowNetwork: false });
  const settingsManager = SettingsManager.inMemory();
  let providerCalls = 0;
  replacement.setResponses([
    () => {
      providerCalls++;
      return fauxAssistantMessage("unexpected task admission");
    },
  ]);
  const extensionPath = join(testTmpRoot, "reload-managed-agent.ts");
  const mainExtension = fileURLToPath(new URL("./index.ts", import.meta.url));
  realFs.writeFileSync(
    extensionPath,
    `
    import register from ${JSON.stringify(mainExtension)};
    let registrations = 0;
    export default (api) => {
      api.on("session_start", () => api.appendEntry("test-managed-reload", ++registrations));
      register({
        ...api,
        exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false, truncated: false }),
      });
    };
  `,
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: [extensionPath],
    extensionFactories: [
      (api) => {
        api.on("resources_discover", async (event) => {
          assert.equal(readAgentStartupOutcome(mailbox)?.status, "ready");
          if (event.reason === "reload") return;
          assert.equal(await api.setModel(changed), true);
          api.unregisterProvider(selected.provider);
          await modelRuntime.refresh({ allowNetwork: false });
        });
      },
    ],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(WORKSPACE);
  sessionManager.appendModelChange("unavailable", "saved-model");
  sessionManager.appendMessage({ role: "user", content: "previous assignment", timestamp: 1 });
  const savedHistory = structuredClone(sessionManager.getEntries());
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    model: selected,
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager,
  });
  const previous = process.env[EXPECTED_STARTUP_MODEL_ENV];
  process.env[EXPECTED_STARTUP_MODEL_ENV] = JSON.stringify({ selector });
  try {
    await session.bindExtensions({
      onError: (error) => {
        assert.fail(JSON.stringify(error));
      },
    });
    assert.equal(process.env[EXPECTED_STARTUP_MODEL_ENV], undefined);
    const ready = readAgentStartupOutcome(mailbox);
    assert.equal(ready?.status, "ready", JSON.stringify(ready));
    assert.equal(session.model?.id, changed.id);
    assert.equal(resolveCliModel({ cliModel: selector, modelRuntime }).model?.id, changed.id);
    const state = readAgentState(mailbox)!;
    const projectAssignmentId = randomUUID();
    const evidence = persistRequiredEvidenceSnapshot(projectAssignmentId, "plan.md", "plan");
    const deliver = async () => {
      const requestId = randomUUID();
      writeRequest(mailbox, {
        version: 5,
        runId: state.runId,
        requestId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind: "task",
        text: "Use the approved plan",
        projectAssignmentId,
        evidenceAssignmentId: requestId,
        requiredEvidence: [evidence],
        createdAt: Date.now(),
      });
      await session.prompt(controlMarker(requestId));
      assert.equal(readAgentState(mailbox)?.lastAck?.requestId, requestId);
      return requestId;
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      const oldRunner = session.extensionRunner;
      await session.reload();
      assert.notEqual(session.extensionRunner, oldRunner);
      assert.equal(session.sessionManager, sessionManager);
      assert.equal(readAgentState(mailbox)?.runId, state.runId);
      assert.equal(process.env[EXPECTED_STARTUP_MODEL_ENV], undefined);
      assert.deepEqual(readAgentStartupOutcome(mailbox), ready);
      const beforeTask = structuredClone(sessionManager.getEntries());
      assert.deepEqual(
        beforeTask.flatMap((entry) =>
          entry.type === "custom" && entry.customType === "test-managed-reload" ? [entry.data] : [],
        ),
        Array<number>(attempt + 1).fill(1),
      );
      const requestId = await deliver();
      const rejected = readAgentState(mailbox)!;
      assert.equal(rejected.lastAck?.accepted, false);
      assert.equal(rejected.lastAck?.code, "delivery");
      assert.ok(
        rejected.lastAck?.message?.includes(`Pi selected ${changed.provider}/${changed.id}`),
      );
      assert.equal(rejected.activeRequestId, undefined);
      assert.equal(readRequest(mailbox, requestId), undefined);
      assert.equal(providerCalls, 0);
      assert.deepEqual(sessionManager.getEntries(), beforeTask);
      assert.deepEqual(sessionManager.getEntries().slice(0, savedHistory.length), savedHistory);
      assert.deepEqual(readAgentStartupOutcome(mailbox), ready);
    }

    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    await session.setModel(selected);
    faux.setResponses([
      () => {
        providerCalls++;
        return fauxAssistantMessage("Done");
      },
    ]);
    await deliver();
    assert.equal(readAgentState(mailbox)?.lastAck?.accepted, true);
    assert.equal(providerCalls, 1);
    const pending = Reflect.get(globalThis, Symbol.for("pi-herdsman.pending-startup-model"));
    assert.equal(pending.has(sessionManager), false);
    await session.setModel(changed);
    await session.reload();
    assert.equal(session.model?.id, changed.id);
    assert.deepEqual(readAgentStartupOutcome(mailbox), ready);
    assert.equal(pending.has(sessionManager), false);
  } finally {
    if (previous === undefined) delete process.env[EXPECTED_STARTUP_MODEL_ENV];
    else process.env[EXPECTED_STARTUP_MODEL_ENV] = previous;
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
      resetAgentMailbox(mailbox);
      realFs.rmSync(extensionPath, { force: true });
    }
  }
});

test("conflicting state preserves the other generation's startup outcome", async () => {
  const mailbox = setAgentEnvironment();
  const state = { ...managedState("registered-agent"), runId: randomUUID() };
  writeAgentState(mailbox, state);
  const outcome = {
    version: 5 as const,
    build: HERDSMAN_BUILD,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "ready" as const,
  };
  writeAgentStartupOutcome(mailbox, outcome);
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  try {
    await agent.events.get("session_start")![0](undefined, fakeAgentContext(agent.entries));
    assert.deepEqual(readAgentStartupOutcome(mailbox), outcome);
    assert.deepEqual(readAgentState(mailbox), state);
    agent.pi.getFlag = () => JSON.stringify(OTHER_HERDSMAN_BUILD);
    await agent.events.get("session_start")![0](
      { reason: "startup" },
      fakeAgentContext(agent.entries),
    );
    assert.deepEqual(readAgentStartupOutcome(mailbox), outcome);
    assert.deepEqual(readAgentState(mailbox), state);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("agent rejects a conflicting persisted session identity", async () => {
  const mailbox = setAgentEnvironment("registered-agent");
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: "other-agent",
      },
    },
  ];
  const agent = fakePi({ entries });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(entries);
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  await agent.events.get("session_start")![0](undefined, context);
  assert.ok(
    notices.some((message) => message.includes("session identity does not match environment")),
  );
  assert.equal(
    entries.some((entry: any) => entry.type === "session_info"),
    false,
  );
  assert.equal(readAgentStartupOutcome(mailbox), undefined);
  agent.pi.getFlag = () => JSON.stringify(OTHER_HERDSMAN_BUILD);
  await agent.events.get("session_start")![0]({ reason: "startup" }, context);
  assert.equal(readAgentStartupOutcome(mailbox), undefined);
  agent.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("a forked session establishes identity for its own Pi session", async () => {
  const mailbox = setAgentEnvironment("forked-agent");
  const copiedIdentity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId: "source-session",
      definition: "agent",
      label: "source-agent",
    },
  };
  const copiedLegacyIdentity = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: { name: "old-agent" },
  };
  const agent = fakePi({ entries: [copiedIdentity, copiedLegacyIdentity] });
  registerExtension!(agent.pi as never);
  const context = fakeAgentContext(agent.entries);
  try {
    await agent.events.get("session_start")![0](undefined, context);
    const nameEntryId = (agent.entries[3] as { id?: unknown })?.id;
    assert.equal(typeof nameEntryId, "string");
    assert.deepEqual(agent.entries, [
      copiedIdentity,
      copiedLegacyIdentity,
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          definition: "agent",
          label: "forked-agent",
        },
      },
      { type: "session_info", id: nameEntryId, name: "agent · forked-agent" },
      {
        type: "custom",
        customType: "pi-herdsman-session-name-owner",
        data: { sessionId: context.sessionManager.getSessionId(), nameEntryId },
      },
    ]);
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("owner ask delivery is branch-local and recovers on tree navigation", async () => {
  setLeadEnvironment();
  const label = "ask-delivery-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = REQUEST_ID;
  const waiting = {
    ...managedState(label, requestId, identity),
    pendingAskId: "99999999-9999-4999-8999-999999999999",
  };
  writeAgentState(mailbox, waiting);
  const ask: AskRecord = {
    version: 5,
    askId: waiting.pendingAskId!,
    requestId,
    runId: waiting.runId,
    ownerSessionId: waiting.ownerSessionId,
    workspaceId: waiting.workspaceId,
    agentLabel: waiting.agentLabel,
    paneId: waiting.paneId,
    piSessionId: waiting.piSessionId,
    question: "Choose ALPHA or BETA",
    createdAt: Date.now(),
  };
  writeAsk(mailbox, ask);
  const branch: unknown[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext([], branch);
  await pi.events.get("session_start")![0](undefined, context);
  assert.equal(pi.sent.length, 1);
  assert.deepEqual((pi.sent[0] as any).details, {
    askId: ask.askId,
    question: ask.question,
    requestId,
    runId: ask.runId,
    agentLabel: label,
    workspaceId: WORKSPACE,
    paneId: identity.paneId,
    piSessionId: identity.piSessionId,
  });
  branch.push({ customType: "pi-herdsman-agent-ask", details: ask });
  await pi.events.get("session_tree")![0](undefined, context);
  assert.equal(pi.sent.length, 1);
  branch.length = 0;
  await pi.events.get("session_tree")![0](undefined, context);
  assert.equal(pi.sent.length, 2);
  assert.deepEqual(pi.sentMessageCalls[0]?.options, {
    triggerTurn: true,
  });
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("owner notification is retained until its exact persisted session receipt", async () => {
  setLeadEnvironment();
  const label = "owner-notification-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = REQUEST_ID;
  const state = managedState(label, requestId, identity);
  writeAgentState(mailbox, state);
  const notification = {
    version: 5 as const,
    messageId: "99999999-9999-4999-8999-999999999999",
    requestId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "The implementation needs one compatibility adjustment.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  writeOwnerMessage(mailbox, {
    ...notification,
    messageId: "88888888-8888-4888-8888-888888888888",
    text: "A second independent notification.",
    createdAt: notification.createdAt + 1,
  });
  const entries: unknown[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  let restartedPi: ReturnType<typeof fakePi> | undefined;
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries, []);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const sent = pi.sent.find(
      (entry: any) => entry.customType === "pi-herdsman-agent-owner-message",
    ) as any;
    assert.ok(sent);
    const sentMessages = pi.sent.filter(
      (entry: any) => entry.customType === "pi-herdsman-agent-owner-message",
    ) as any[];
    assert.equal(sentMessages.length, 2);
    assert.match(sent.content, /nonblocking notification, not a pending await_owner request/u);
    assert.match(sent.content, /Do not use reply_agent to acknowledge it/u);
    assert.deepEqual(pi.sentMessageCalls[0]?.options, {
      triggerTurn: true,
      deliverAs: "steer",
    });
    assert.deepEqual(pi.sentMessageCalls[1]?.options, { triggerTurn: false });
    // Startup and turn fan-in must not release submissions still in flight.
    pi.events.get("session_tree")?.[0](undefined, context);
    await pi.events.get("before_agent_start")?.[0](undefined, context);
    await pi.events.get("agent_before_settle")?.[0]({ outcome: "completed" }, context);
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, context);
    assert.equal(
      pi.sent.filter((entry: any) => entry.customType === "pi-herdsman-agent-owner-message").length,
      2,
    );
    entries.push({
      customType: sent.customType,
      details: { ...sent.details, paneId: "wrong-pane" },
    });
    await pi.events.get("before_agent_start")?.[0](undefined, context);
    assert.equal(readOwnerMessages(mailbox).length, 2);
    // The exact receipt is persisted before settlement; receipt cleanup is
    // first, then the remaining unconfirmed message is retried at empty queue.
    entries.pop();
    entries.push({ customType: sent.customType, details: sent.details });
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    // Receipt cleanup is identity-specific; the second message remains durable.
    assert.deepEqual(
      readOwnerMessages(mailbox).map(({ messageId }) => messageId),
      ["88888888-8888-4888-8888-888888888888"],
    );
    assert.equal(
      pi.sent.filter((entry: any) => entry.customType === "pi-herdsman-agent-owner-message").length,
      3,
      "empty-queue settlement retries the unconfirmed message",
    );
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, context);
    const retried = pi.sent.filter(
      (entry: any) => entry.customType === "pi-herdsman-agent-owner-message",
    );
    assert.equal(retried.length, 3);
    assert.equal(readOwnerMessages(mailbox).length, 1);
    pi.events.get("session_shutdown")?.[0]();
    restartedPi = fakePi({
      exec: leadExec(
        label,
        "working",
        identity.piSessionId,
        undefined,
        identity.piSessionId,
        identity,
      ),
    });
    registerExtension!(restartedPi.pi as never);
    const restartedEntries: unknown[] = [];
    const restartedContext = fakeContext(restartedEntries, []);
    await restartedPi.events.get("session_start")![0](undefined, restartedContext);
    assert.equal(
      restartedPi.sent.filter(
        (entry: any) => entry.customType === "pi-herdsman-agent-owner-message",
      ).length,
      1,
      "a new controller can recover the durable unreceipted notification",
    );
    assert.equal(readOwnerMessages(mailbox).length, 1);
    restartedEntries.push({
      customType: sentMessages[1]!.customType,
      details: sentMessages[1]!.details,
    });
    for (const handler of restartedPi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, restartedContext);
    assert.equal(readOwnerMessages(mailbox).length, 0);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    restartedPi?.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("busy owner notifications wait for completed recipient fan-in", async () => {
  setLeadEnvironment();
  const label = "busy-owner-notification";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const state = managedState(label, REQUEST_ID, identity);
  writeAgentState(mailbox, state);
  const notification = {
    version: 5 as const,
    messageId: "44444444-4444-4444-8444-444444444444",
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "Deliver this after the active turn reaches a boundary.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  const entries: unknown[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries, []);
  context.isIdle = () => false;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.sentMessageCalls.length, 0);
    assert.equal(readOwnerMessages(mailbox).length, 1);

    // Aborted boundaries do not fan in the durable, not-yet-submitted record.
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "aborted" }, context);
    for (const handler of pi.events.get("agent_before_settle") ?? [])
      await handler({ outcome: "aborted" }, context);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: true }, context);
    assert.equal(pi.sentMessageCalls.length, 0);
    assert.equal(readOwnerMessages(mailbox).length, 1);

    // A completed turn boundary sends without steering and asks Pi to continue.
    const turnEndResults = [];
    for (const handler of pi.events.get("turn_end") ?? [])
      turnEndResults.push(await handler({ outcome: "completed" }, context));
    assert.equal(pi.sentMessageCalls.length, 1);
    assert.deepEqual(pi.sentMessageCalls[0]?.options, { triggerTurn: false });
    assert.ok(turnEndResults.some((result: any) => result?.continue === true));
    assert.equal(readOwnerMessages(mailbox).length, 1);

    // The exact persisted receipt is cleaned at the next completed fan-in.
    const sent = pi.sentMessageCalls[0]!.message as any;
    entries.push({ customType: sent.customType, details: sent.details });
    for (const handler of pi.events.get("agent_before_settle") ?? [])
      await handler({ outcome: "completed" }, context);
    assert.equal(readOwnerMessages(mailbox).length, 0);
    assert.equal(pi.sentMessageCalls.length, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("aborted idle notification settlement releases its receipt-first retry", async () => {
  setLeadEnvironment();
  const label = "aborted-idle-owner-notification";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const state = managedState(label, REQUEST_ID, identity);
  writeAgentState(mailbox, state);
  const notification = {
    version: 5 as const,
    messageId: "33333333-3333-4333-8333-333333333333",
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "Retry this idle trigger if no exact receipt was persisted.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  const entries: unknown[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries, []);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.deepEqual(pi.sentMessageCalls[0]?.options, {
      triggerTurn: true,
      deliverAs: "steer",
    });

    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: true }, context);
    assert.equal(pi.sentMessageCalls.length, 2);
    assert.deepEqual(pi.sentMessageCalls[1]?.options, {
      triggerTurn: true,
      deliverAs: "steer",
    });
    assert.equal(readOwnerMessages(mailbox).length, 1);

    const retry = pi.sentMessageCalls[1]!.message as any;
    entries.push({ customType: retry.customType, details: retry.details });
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    assert.equal(readOwnerMessages(mailbox).length, 0);
    assert.equal(pi.sentMessageCalls.length, 2);
    assert.equal(
      entries.filter(
        (entry: any) =>
          entry.customType === "pi-herdsman-agent-owner-message" &&
          entry.details?.messageId === notification.messageId,
      ).length,
      1,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("owner ask resolved while busy is not delivered after settlement", async () => {
  setLeadEnvironment();
  const label = "busy-resolved-ask";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = REQUEST_ID;
  const waiting = {
    ...managedState(label, requestId, identity),
    pendingAskId: "99999999-9999-4999-8999-999999999999",
  };
  writeAgentState(mailbox, waiting);
  writeAsk(mailbox, {
    version: 5,
    askId: waiting.pendingAskId!,
    requestId,
    runId: waiting.runId,
    ownerSessionId: waiting.ownerSessionId,
    workspaceId: waiting.workspaceId,
    agentLabel: waiting.agentLabel,
    paneId: waiting.paneId,
    piSessionId: waiting.piSessionId,
    question: "Choose ALPHA or BETA",
    createdAt: Date.now(),
  });
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext();
  (context as any).isIdle = () => false;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.sent.length, 0);
    writeAgentState(mailbox, { ...waiting, pendingAskId: undefined });
    removeAsk(mailbox);
    (context as any).isIdle = () => true;
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    assert.equal(pi.sent.length, 0);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("owner ask waits while busy or excluded by shutdown and delivers once afterward", async () => {
  setLeadEnvironment();
  const label = "busy-pending-ask";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = REQUEST_ID;
  const waiting = {
    ...managedState(label, requestId, identity),
    pendingAskId: "99999999-9999-4999-8999-999999999999",
  };
  writeAgentState(mailbox, waiting);
  const binding = { ref: `result:${label}#1`, canonicalRef: resultRef(randomUUID()) };
  writeAsk(mailbox, {
    version: 5,
    askId: waiting.pendingAskId!,
    requestId,
    runId: waiting.runId,
    ownerSessionId: waiting.ownerSessionId,
    workspaceId: waiting.workspaceId,
    agentLabel: waiting.agentLabel,
    paneId: waiting.paneId,
    piSessionId: waiting.piSessionId,
    question: "Choose ALPHA or BETA",
    resultBindings: [binding],
    createdAt: Date.now(),
  });
  let abortReached = false;
  let failShutdownObservation = false;
  const exec = leadExec(
    label,
    "working",
    identity.piSessionId,
    undefined,
    identity.piSessionId,
    identity,
  );
  const pi = fakePi({
    exec: async (command, args, options) => {
      if (failShutdownObservation) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throw new Error("end shutdown without stopping the fixture Agent");
      }
      return exec(command, args, options);
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries);
  context.hasUI = true;
  context.ui.confirm = async () => true;
  const bindingImports = () =>
    pi.entries.filter(
      (entry: any) =>
        entry.customType === "pi-herdsman-result-ref" && entry.data?.ref === binding.ref,
    );
  context.abort = () => {
    abortReached = true;
    emitMailboxChange(mailbox, "ask.json");
    failShutdownObservation = true;
  };
  let idle = false;
  (context as any).isIdle = () => idle;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.sent.length, 0);
    idle = true;
    await pi.commandOptions.get("herdsman-stop")!.handler("", context);
    failShutdownObservation = false;
    assert.equal(abortReached, true);
    assert.ok(
      !pi.sentMessageCalls.some(
        ({ options }) => (options as { triggerTurn?: boolean } | undefined)?.triggerTurn,
      ),
      "the pending question must not trigger a new turn during shutdown",
    );
    assert.equal(bindingImports().length, 0);
    assert.equal(readPendingAsk(mailbox, readAgentState(mailbox)!)?.askId, waiting.pendingAskId);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    const delivered = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-ask",
    ) as any;
    assert.ok(delivered);
    assert.match(delivered.content, new RegExp(`Use reply_agent with agent="${label}"`));
    assert.match(delivered.content, /Reply only when you can provide the requested input/u);
    assert.match(delivered.content, /leave the question pending rather than replying/u);
    assert.doesNotMatch(delivered.content, /agent action/i);
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-ask").length,
      1,
    );
    assert.deepEqual(
      pi.sentMessageCalls.find(
        ({ message }) => (message as any).customType === "pi-herdsman-agent-ask",
      )?.options,
      { triggerTurn: true },
    );
    assert.equal(bindingImports().length, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("Pi native nested dispatch executes direct tools and actual staff handler denies Chief project mutation", async () => {
  const { createLeadProjectRuntime } = await import("./lead/project.ts");
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "nested-list-lead-pane";
  const nestedOwnedState = managedState("nested-visible-agent");
  const nestedMailbox = agentMailboxPath(WORKSPACE, nestedOwnedState.agentLabel);
  resetAgentMailbox(nestedMailbox);
  writeAgentState(nestedMailbox, nestedOwnedState);
  const listController = fakePi({
    exec: agentControllerExecutor(nestedOwnedState),
  });
  registerExtension!(listController.pi as never);
  const listAgentsTool = listController.tools.find((tool) => tool.name === "list_agents")!;
  assert.equal(listAgentsTool.exposure, "direct");
  let staffExecutions = 0;
  let projectLaunches = 0;
  const projectRuntime = createLeadProjectRuntime({
    activeRole: () => "chief",
    leadRuntime: { roleSuspended: false },
    currentChiefAuthority: async () => ({}) as any,
    runHerdr: async () => {
      projectLaunches++;
      throw new Error("project launch must not happen");
    },
  } as any);
  const faux = fauxProvider({
    provider: `nested-tools-${randomUUID()}`,
    models: [{ id: "test", reasoning: false, input: ["text"] }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  let nestedAgentList: unknown;
  const requests: any[][] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (api) => {
        // Force the normally inactive Manager tool callable, as a captured
        // registration fallback might, to exercise the execution-time guard.
        api.on("session_start", () =>
          api.setActiveTools(["nested_parent", "list_agents", "integrate_branch"]),
        );
        api.registerTool({
          name: listAgentsTool.name,
          label: listAgentsTool.label,
          description: listAgentsTool.description,
          exposure: listAgentsTool.exposure,
          executionMode: listAgentsTool.executionMode,
          parameters: listAgentsTool.parameters,
          execute: (...args: any[]) => listAgentsTool.execute(...args),
        });
        api.registerTool({
          name: "integrate_branch",
          label: "integrate branch",
          description: "Manager project operation, callable for this guard test.",
          exposure: "direct",
          parameters: Type.Object({
            action: Type.String(),
            branch: Type.String(),
            expected_head: Type.String(),
            target_branch: Type.String(),
            expected_target_head: Type.String(),
          }),
          execute: async (id, params, signal, update, context) => {
            staffExecutions++;
            return projectRuntime.executeStaff(id, params, signal, update, context);
          },
        });
        api.registerTool({
          name: "nested_parent",
          label: "nested parent",
          description: "Run a direct child and attempt Chief project dispatch.",
          parameters: Type.Object({}),
          execute: async (_id, _params, signal, _onUpdate, ctx) => {
            nestedAgentList = await ctx.executeTool("list_agents", {}, { signal });
            const denied = await ctx.executeTool(
              "integrate_branch",
              {
                action: "merge",
                branch: "probe-branch",
                expected_head: "deadbeef",
                target_branch: "main",
                expected_target_head: "1".repeat(40),
              },
              { signal },
            );
            return {
              content: [
                {
                  type: "text",
                  text: `list_agents ${JSON.stringify(nestedAgentList)};${denied.isError ? `project denied: ${JSON.stringify(denied)}` : "project invoked"}`,
                },
              ],
              details: undefined,
            };
          },
        });
      },
    ],
  });
  await resourceLoader.reload();
  faux.setResponses([
    (context) => {
      requests.push(context.messages as any[]);
      return fauxAssistantMessage([fauxToolCall("nested_parent", {})], {
        stopReason: "toolUse",
      });
    },
    (context) => {
      requests.push(context.messages as any[]);
      return fauxAssistantMessage("Finished.");
    },
  ]);
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
  });
  const agentStateInventory = () =>
    listAgentStates()
      .filter(({ state }) => state.workspaceId === WORKSPACE)
      .map(({ path, state }) => ({ path, state }));
  try {
    const statesBefore = agentStateInventory();
    await session.prompt("Invoke the nested parent.");
    assert.equal((nestedAgentList as any)?.isError, false);
    assert.deepEqual((nestedAgentList as any).result.details.agents, []);
    assert.deepEqual(agentStateInventory(), statesBefore);
    assert.equal(staffExecutions, 1);
    assert.equal(projectLaunches, 0);
    const toolResults = requests[1]!.filter((message: any) => message.role === "toolResult");
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].toolName, "nested_parent");
    assert.deepEqual(
      toolResults[0].nestedCalls.calls.map((call: any) => call.name),
      ["list_agents", "integrate_branch"],
    );
    assert.match(
      JSON.stringify(toolResults[0]),
      /list_agents [\s\S]*Agents: 0[\s\S]*project denied:[\s\S]*Only Managers can integrate project branches/,
    );
  } finally {
    await session.dispose();
    listController.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(nestedMailbox);
  }
});

test("native Code Mode preserves accepted Agent lifecycle through reopen and continuation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "native-codemode-lead-pane";
  const label = `native-codemode-${randomUUID().slice(0, 8)}`;
  const childPath = join(testTmpRoot, `${label}.jsonl`);
  const ownerPath = join(testTmpRoot, "native-codemode-owner.jsonl");
  const foreignId = randomUUID();
  const foreignPath = join(testTmpRoot, "native-codemode-foreign.jsonl");
  const foreignEntry = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: { sessionId: foreignId, definition: "agent", label: "foreign" },
  };
  nativeSessions.set(foreignId, {
    id: foreignId,
    path: foreignPath,
    cwd: WORKSPACE,
    entries: [foreignEntry],
  });
  realFs.writeFileSync(
    foreignPath,
    `${JSON.stringify({ type: "session", version: 3, id: foreignId, timestamp: new Date().toISOString(), cwd: WORKSPACE })}\n${JSON.stringify(foreignEntry)}\n`,
    "utf8",
  );
  const ownerEntries: any[] = [];
  const ownerSession = {
    id: LEAD_SESSION_ID,
    path: ownerPath,
    cwd: WORKSPACE,
    entries: ownerEntries,
  };
  nativeSessions.set(LEAD_SESSION_ID, ownerSession);
  const accepted: RequestRecord[] = [];
  const persistChild = (request: RequestRecord) => {
    accepted.push(request);
    const current = nativeSessions.get(DEFAULT_PI_SESSION_ID);
    const session = current ?? {
      id: DEFAULT_PI_SESSION_ID,
      path: childPath,
      cwd: WORKSPACE,
      entries: [
        {
          type: "custom",
          customType: "pi-herdsman-agent-definition",
          data: {
            sessionId: DEFAULT_PI_SESSION_ID,
            definition: "agent",
            label,
          },
        },
      ],
    };
    session.entries = (session.entries ?? []).filter(
      (entry: any) => entry.customType !== AGENT_REQUIRED_EVIDENCE_ENTRY,
    );
    session.entries.push({
      type: "custom",
      customType: AGENT_REQUIRED_EVIDENCE_ENTRY,
      data: {
        version: 1,
        sessionId: DEFAULT_PI_SESSION_ID,
        requestId: request.requestId,
        runId: request.runId,
        ownerSessionId: request.ownerSessionId,
        workspaceId: request.workspaceId,
        agentLabel: request.agentLabel,
        paneId: request.paneId,
        projectAssignmentId: request.projectAssignmentId,
        evidenceAssignmentId: request.evidenceAssignmentId,
        taskEvidenceId: request.taskEvidenceId,
        inheritedEvidence: request.inheritedEvidence ?? [],
        localEvidence: request.localEvidence ?? [],
        currentEvidenceIds: request.currentEvidenceIds ?? [],
      },
    });
    session.path = childPath;
    nativeSessions.set(DEFAULT_PI_SESSION_ID, session);
    const persisted = (session.entries as any[]).map((entry, index) => ({
      ...entry,
      id: `entry-${index}`,
      parentId: index ? `entry-${index - 1}` : null,
      timestamp: new Date().toISOString(),
    }));
    realFs.writeFileSync(
      childPath,
      `${JSON.stringify({ type: "session", version: 3, id: session.id, timestamp: new Date().toISOString(), cwd: session.cwd })}\n${persisted.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
  };
  const startup = startupExecutor(
    label,
    () => DEFAULT_PI_SESSION_ID,
    undefined,
    undefined,
    false,
    undefined,
    WORKSPACE,
    AGENT_ID,
    false,
    true,
    false,
    persistChild,
    childPath,
  );
  const controller = fakePi({
    exec: startup.exec,
    entries: ownerEntries,
    persistMessages: true,
  });
  registerExtension!(controller.pi as never);
  const context = fakeContext(ownerEntries);
  context.cwd = WORKSPACE;
  seedLeadRole(context);
  for (const handler of controller.events.get("session_start") ?? [])
    await handler(undefined, context);
  for (const handler of controller.events.get("agent_start") ?? [])
    await handler(undefined, context);
  let activeContext = context;
  const controllerResults: { name: string; result: unknown }[] = [];
  const controllerTools = ["delegate", "continue", "stop"].map((name) =>
    agentTool(controller, name),
  );
  const faux = fauxProvider({
    provider: `native-codemode-${randomUUID()}`,
    models: [{ id: "test", reasoning: false, input: ["text"] }],
  });
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      createCodemodeExtension(),
      (api) => {
        for (const tool of controllerTools)
          api.registerTool({
            name: tool.name,
            label: tool.label,
            description: tool.description,
            exposure: tool.exposure,
            executionMode: tool.executionMode,
            parameters: tool.parameters,
            execute: async (...args: any[]) => {
              const result = await tool.execute(...args.slice(0, 4), activeContext);
              controllerResults.push({ name: tool.name, result });
              return result;
            },
          });
        api.on("session_start", () => api.setActiveTools(["codemode"]));
      },
    ],
  });
  await resourceLoader.reload();
  const reopenOwnerHistory = () => {
    const serializedOwner =
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: LEAD_SESSION_ID,
          timestamp: new Date().toISOString(),
          cwd: WORKSPACE,
        }),
        ...ownerEntries.map((entry, index) =>
          JSON.stringify({
            ...entry,
            id: `owner-${index}`,
            parentId: index ? `owner-${index - 1}` : null,
            timestamp: new Date().toISOString(),
          }),
        ),
      ].join("\n") + "\n";
    realFs.writeFileSync(ownerPath, serializedOwner, "utf8");
    const reopenedOwnerEntries = realFs
      .readFileSync(ownerPath, "utf8")
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => JSON.parse(line));
    assert.equal(
      reopenedOwnerEntries.filter(
        (entry: any) => entry.customType === "pi-herdsman-agent-accepted-assignment",
      ).length,
      1,
    );
    assert.equal(
      reopenedOwnerEntries.filter(
        (entry: any) => entry.customType === "pi-herdsman-agent-closed-assignment",
      ).length,
      1,
    );
    activeContext = fakeContext(reopenedOwnerEntries);
    activeContext.cwd = WORKSPACE;
  };
  const script = (code: string, before?: () => void) => (providerContext: any) => {
    before?.();
    assert.ok(getCurrentTools(providerContext.messages).some((tool) => tool.name === "codemode"));
    return fauxAssistantMessage([fauxToolCall("codemode", { code })], {
      stopReason: "toolUse",
    });
  };
  const completeRequest = async (request: RequestRecord) => {
    const mailbox = agentMailboxPath(WORKSPACE, label);
    const state = readAgentState(mailbox)!;
    writeAgentState(mailbox, {
      ...state,
      activeRequestId: undefined,
      completedRequestId: request.requestId,
      updatedAt: Date.now(),
    });
    writeResult(mailbox, {
      version: 5,
      runId: request.runId,
      requestId: request.requestId,
      ownerSessionId: request.ownerSessionId,
      workspaceId: request.workspaceId,
      agentLabel: request.agentLabel,
      paneId: request.paneId,
      status: "completed",
      text: "completed result",
      completedAt: Date.now(),
    });
    emitMailboxChange(mailbox, `result-${request.requestId}.json`);
    emitMailboxChange(mailbox, `result-${request.requestId}.json`);
    for (const handler of controller.events.get("agent_start") ?? [])
      await handler(undefined, activeContext);
  };
  const acceptedSessionAt = (
    index: number,
    action: "delegate_agent" | "resume_agent",
  ): { sessionId: string; sessionPath: string } => {
    const controllerResult = controllerResults[index];
    assert.ok(controllerResult);
    assert.equal(controllerResult.name, action);
    const result = controllerResult.result;
    assert.ok(result && typeof result === "object" && "details" in result);
    const details = result.details;
    assert.ok(
      details &&
        typeof details === "object" &&
        "session_id" in details &&
        typeof details.session_id === "string" &&
        "session_path" in details &&
        typeof details.session_path === "string",
    );
    return {
      sessionId: details.session_id,
      sessionPath: details.session_path,
    };
  };
  const { session } = await createAgentSession({
    cwd: WORKSPACE,
    agentDir: testTmpRoot,
    modelRuntime,
    model: faux.getModel()!,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(WORKSPACE),
    tools: ["codemode", "delegate_agent", "resume_agent", "stop_agent"],
  });
  try {
    assert.ok(session.getActiveToolNames().includes("codemode"));
    for (const name of ["delegate_agent", "resume_agent", "stop_agent"])
      assert.ok(session.getCallableToolNames().includes(name));
    const promptCode = async (code: string, before?: () => void) => {
      faux.setResponses([script(code, before), () => fauxAssistantMessage("Finished.")]);
      await session.prompt("Continue the Agent lifecycle using Code Mode.");
    };
    await promptCode(
      `await tools.delegate_agent({ definition: "agent", label: ${JSON.stringify(label)}, task: "first assignment" }); throw new Error("fail after accepted launch");`,
    );
    assert.equal(accepted.length, 1, "accepted launch survives script failure");
    assert.ok(
      watchedMailboxDirectories.get(agentMailboxPath(WORKSPACE, label))?.size,
      "accepted delegation installs a result watcher",
    );
    await promptCode(`await tools.stop_agent({ agent: ${JSON.stringify(label)} });`);
    const callsBeforeResume = controller.calls.length;
    await promptCode(
      `await tools.resume_agent({ session: ${JSON.stringify(childPath)}, task: "continued assignment" });`,
      reopenOwnerHistory,
    );
    assert.equal(accepted.length, 2);
    assertAgentStartExpectedBuild(controller.calls.slice(callsBeforeResume));
    assert.deepEqual(acceptedSessionAt(2, "resume_agent"), acceptedSessionAt(0, "delegate_agent"));
    assert.deepEqual(acceptedSessionAt(2, "resume_agent"), {
      sessionId: DEFAULT_PI_SESSION_ID,
      sessionPath: childPath,
    });
    assert.equal(nativeSessions.get(DEFAULT_PI_SESSION_ID)?.id, DEFAULT_PI_SESSION_ID);
    assert.equal(nativeSessions.get(DEFAULT_PI_SESSION_ID)?.path, childPath);
    await completeRequest(accepted[1]!);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (ownerEntries.some((entry: any) => entry.customType === "pi-herdsman-agent-result")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      ownerEntries.filter((entry: any) => entry.customType === "pi-herdsman-agent-result").length,
      1,
      "duplicate mailbox notifications deliver the continued result exactly once",
    );
    await promptCode(
      `await tools.resume_agent({ session: ${JSON.stringify(foreignPath)}, task: "foreign session must be denied" });`,
    );
    assert.equal(accepted.length, 2, JSON.stringify(controllerResults));
    assert.equal(
      (controllerResults.at(-1)?.result as any)?.details?.ok,
      false,
      "continuation of a valid foreign saved session is denied",
    );
    assert.notEqual(accepted[0]!.requestId, accepted[1]!.requestId);
    const acceptanceReceipts = ownerEntries.filter(
      (entry: any) => entry.customType === "pi-herdsman-agent-accepted-assignment",
    );
    assert.equal(acceptanceReceipts.length, 2);
    assert.equal(
      ownerEntries.filter(
        (entry: any) => entry.customType === "pi-herdsman-agent-closed-assignment",
      ).length,
      1,
      "nested stop persists the clean closure proof",
    );
    assert.equal(
      controller.calls.filter((args) => args[0] === "agent" && args[1] === "start").length,
      2,
      "foreign continuation does not start an Agent",
    );
  } finally {
    await session.dispose();
    controller.events.get("session_shutdown")?.[0]();
    startup.stopMailboxConsumer();
    nativeSessions.delete(LEAD_SESSION_ID);
    nativeSessions.delete(DEFAULT_PI_SESSION_ID);
    nativeSessions.delete(foreignId);
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(childPath, { force: true });
    realFs.rmSync(ownerPath, { force: true });
    realFs.rmSync(foreignPath, { force: true });
  }
});

test("Manager event boundaries enforce actual faux-provider declarations on first and continuation requests", async () => {
  const { createLeadAgentEventRuntime, createLeadToolState } = await import("./lead-runtime.ts");
  const allowedLateTool = "mcp__forgejo__get_issue_by_index";

  for (const explicit of [false, true]) {
    const faux = fauxProvider({
      provider: `manager-policy-${randomUUID()}`,
      models: [{ id: "test", reasoning: false, input: ["text"] }],
    });
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
    });
    const requestDeclarations: string[][] = [];
    let continuationToolsRegistered = false;
    let firstLateToolAutoActivated = false;
    let continuationLateToolAutoActivated = false;
    const definition = {
      name: "manager",
      path: "",
      frontmatter: { tools: explicit ? [allowedLateTool] : [] },
      body: "",
    } as any;
    const resourceLoader = new DefaultResourceLoader({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (api) => {
          api.registerTool({
            name: "manager_probe",
            label: "manager probe",
            description: "Complete one deterministic tool batch.",
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: "text", text: "probe completed" }],
              details: undefined,
            }),
          });
          const toolState = createLeadToolState(() => api.getAllTools(), [], []);
          const permittedTools = () =>
            toolState.projectRoleTools([], definition, ["manager_probe"]);
          const events = createLeadAgentEventRuntime({
            isCurrentChief: () => false,
            isActiveManager: () => true,
            isRoleSuspended: () => false,
            setActiveTools: (tools: readonly string[]) => api.setActiveTools([...tools]),
            managerTools: ["manager_probe"],
            currentManagerAllowedTools: permittedTools,
            reconcileRoleTools: () => api.setActiveTools(permittedTools()),
            roleCharter: () => "Manager profile active.",
            prepareSupervisionMessage: async () => undefined,
            drainRetirementNotices: async () => 0,
            sendMessage: () => {},
          } as any);
          api.on("session_start", () => api.setActiveTools(["manager_probe"]));
          api.on("before_agent_start", () => {
            if (explicit) {
              api.registerTool({
                name: allowedLateTool,
                label: "allowed late tool",
                description: "Explicitly permitted late registration.",
                parameters: Type.Object({}),
                execute: async () => ({
                  content: [{ type: "text", text: "unused" }],
                  details: undefined,
                }),
              });
            }
            api.registerTool({
              name: "late_unallowed_first_request",
              label: "late unallowed tool",
              description: "Automatically activated after Manager activation.",
              parameters: Type.Object({}),
              execute: async () => ({
                content: [{ type: "text", text: "unused" }],
                details: undefined,
              }),
            });
            firstLateToolAutoActivated = api
              .getActiveTools()
              .includes("late_unallowed_first_request");
          });
          api.on("turn_end", () => {
            if (continuationToolsRegistered) return;
            continuationToolsRegistered = true;
            api.registerTool({
              name: "late_continuation_unallowed",
              label: "late continuation tool",
              description: "Registered during the Manager run.",
              parameters: Type.Object({}),
              execute: async () => ({
                content: [{ type: "text", text: "unused" }],
                details: undefined,
              }),
            });
            continuationLateToolAutoActivated = api
              .getActiveTools()
              .includes("late_continuation_unallowed");
          });
          api.on("before_agent_start", (event, ctx) => events.beforeAgentStart(event, ctx as any));
          api.on("turn_end", () => events.turnEnd());
        },
      ],
    });
    await resourceLoader.reload();
    faux.setResponses([
      (context) => {
        requestDeclarations.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage([fauxToolCall("manager_probe", {})], {
          stopReason: "toolUse",
        });
      },
      (context) => {
        requestDeclarations.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage("Finished.");
      },
    ]);
    const { session } = await createAgentSession({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      modelRuntime,
      model: faux.getModel()!,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(WORKSPACE),
    });
    try {
      await session.prompt("Run the deterministic Manager probe.");
      assert.equal(requestDeclarations.length, 2);
      assert.equal(firstLateToolAutoActivated, true);
      assert.equal(continuationLateToolAutoActivated, true);
      for (const [index, declarations] of requestDeclarations.entries()) {
        assert.ok(
          declarations.includes("manager_probe"),
          `manager mandatory tool absent from request ${index + 1}: ${declarations}`,
        );
        assert.ok(
          !declarations.includes("late_unallowed_first_request"),
          `first-run late tool absent from faux-provider request ${index + 1}: ${declarations}`,
        );
        assert.ok(
          !declarations.includes("late_continuation_unallowed"),
          `continuation late tool absent from faux-provider request ${index + 1}: ${declarations}`,
        );
        if (explicit)
          assert.ok(
            declarations.includes(allowedLateTool),
            `explicitly permitted late tool present in faux-provider request ${index + 1}`,
          );
        else assert.ok(!declarations.includes(allowedLateTool));
      }
    } finally {
      await session.dispose();
    }
  }
});

test("relative Lead policy denies only terminal removals and protected owned tools", async () => {
  const { createLeadAgentEventRuntime, createLeadToolState } = await import("./lead-runtime.ts");
  const registered = ["read", "bash", "edit", "write", "codemode"];
  const toolState = createLeadToolState(() => registered.map((name) => ({ name })), [], []);
  assert.deepEqual(
    toolState.projectLeadTools(["read", "bash", "edit", "write"], {
      category: "lead",
      name: "flexible-lead",
      path: "/flexible.md",
      body: "",
      frontmatter: { tools: ["+codemode", "-write"] },
    }),
    ["read", "bash", "edit", "codemode"],
  );
  const events = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadRelativePolicy: () => ({
      excluded: ["write", "secret_*"],
      owned: new Set(["delegate_agent", "message_manager"]),
      allowedOwned: new Set(["message_manager"]),
    }),
    currentLeadAllowedTools: () => undefined,
  } as any);
  const ctx = {} as any;
  assert.equal(events.toolCall({ toolName: "late_native_tool" }, ctx), undefined);
  assert.equal(events.toolCall({ toolName: "codemode" }, ctx), undefined);
  assert.equal(events.toolCall({ toolName: "message_manager" }, ctx), undefined);
  assert.ok(events.toolCall({ toolName: "write" }, ctx)?.block);
  assert.ok(events.toolCall({ toolName: "secret_probe" }, ctx)?.block);
  assert.ok(events.toolCall({ toolName: "delegate_agent" }, ctx)?.block);
});

test("restricted Lead rejects nested tools outside its active profile", async () => {
  const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");
  const events = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => ["codemode", "list_agents"],
  } as any);
  const ctx = {} as any;
  assert.equal(events.toolCall({ toolName: "codemode" }, ctx), undefined);
  assert.equal(events.toolCall({ toolName: "list_agents" }, ctx), undefined);
  assert.deepEqual(events.toolCall({ toolName: "bash", parentToolCallId: "nested" }, ctx), {
    block: true,
    reason: "Tool is unavailable in the active Lead profile.",
  });
  const inherited = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => undefined,
  } as any);
  assert.equal(inherited.toolCall({ toolName: "bash" }, ctx), undefined);
  const managedExplicit = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => ["codemode", "list_agents"],
  } as any);
  assert.ok(managedExplicit.toolCall({ toolName: "bash", parentToolCallId: "nested" }, ctx)?.block);
  const managedOverride = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => ["codemode", "bash"],
  } as any);
  assert.equal(managedOverride.toolCall({ toolName: "bash" }, ctx), undefined);
  const invalidManaged = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => [],
  } as any);
  assert.ok(invalidManaged.toolCall({ toolName: "bash" }, ctx)?.block);
  const unavailablePolicy = createLeadAgentEventRuntime({
    isCurrentChief: () => false,
    isActiveManager: () => false,
    currentLeadAllowedTools: () => {
      throw new Error("invalid managed policy");
    },
  } as any);
  assert.ok(unavailablePolicy.toolCall({ toolName: "bash" }, ctx)?.block);
});

test("root role tool_call guard denies unauthorized native nested dispatch before effects", async () => {
  const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");

  for (const scenario of [
    { role: "manager", allowed: ["nested_parent", "allowed_probe"] },
    { role: "chief", allowed: ["nested_parent", "allowed_probe"] },
    { role: "lead", allowed: ["nested_parent", "allowed_probe"] },
    {
      role: "manager",
      allowed: ["nested_parent", "allowed_probe", "forbidden_probe"],
    },
  ] as const) {
    const faux = fauxProvider({
      provider: `nested-role-policy-${randomUUID()}`,
      models: [{ id: "test", reasoning: false, input: ["text"] }],
    });
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
    });
    let forbiddenExecutions = 0;
    let allowedExecutions = 0;
    let nestedResults: { denied: boolean; allowed: boolean } | undefined;
    const resourceLoader = new DefaultResourceLoader({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (api) => {
          api.registerTool({
            name: "nested_parent",
            label: "nested parent",
            description: "Call two native child tools.",
            parameters: Type.Object({}),
            execute: async (_id, _params, signal, _update, ctx) => {
              const denied = await ctx.executeTool("forbidden_probe", {}, { signal });
              const allowed = await ctx.executeTool("allowed_probe", {}, { signal });
              nestedResults = {
                denied: denied.isError,
                allowed: allowed.isError,
              };
              return {
                content: [{ type: "text", text: JSON.stringify(nestedResults) }],
                details: undefined,
              };
            },
          });
          api.registerTool({
            name: "forbidden_probe",
            label: "forbidden probe",
            description: "Must not execute without role authorization.",
            exposure: "codemode",
            parameters: Type.Object({}),
            execute: async () => {
              forbiddenExecutions++;
              return {
                content: [{ type: "text", text: "forbidden" }],
                details: undefined,
              };
            },
          });
          api.registerTool({
            name: "allowed_probe",
            label: "allowed probe",
            description: "An allowed nested tool.",
            exposure: "codemode",
            parameters: Type.Object({}),
            execute: async () => {
              allowedExecutions++;
              return {
                content: [{ type: "text", text: "allowed" }],
                details: undefined,
              };
            },
          });
          const events = createLeadAgentEventRuntime({
            isCurrentChief: () => scenario.role === "chief",
            chiefTools: ["nested_parent", "allowed_probe"],
            currentChiefAllowedTools: () => scenario.allowed,
            isActiveManager: () => scenario.role === "manager",
            managerTools: ["nested_parent", "allowed_probe"],
            currentManagerAllowedTools: () => scenario.allowed,
            currentLeadAllowedTools: () => scenario.allowed,
          } as any);
          api.on("tool_call", (event, ctx) => events.toolCall(event, ctx as any));
          api.on("session_start", () => api.setActiveTools(["nested_parent"]));
        },
      ],
    });
    await resourceLoader.reload();
    faux.setResponses([
      () =>
        fauxAssistantMessage([fauxToolCall("nested_parent", {})], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage("Finished."),
    ]);
    const { session } = await createAgentSession({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      modelRuntime,
      model: faux.getModel()!,
      settingsManager,
      resourceLoader,
      sessionManager: SessionManager.inMemory(WORKSPACE),
    });
    try {
      assert.ok(session.getCallableToolNames().includes("forbidden_probe"));
      await session.prompt("Invoke the nested parent tool.");
      assert.deepEqual(nestedResults, {
        denied: !scenario.allowed.some((tool) => tool === "forbidden_probe"),
        allowed: false,
      });
      assert.equal(
        forbiddenExecutions,
        Number(scenario.allowed.some((tool) => tool === "forbidden_probe")),
      );
      assert.equal(allowedExecutions, 1);
    } finally {
      await session.dispose();
    }
  }
});

for (const concurrentInbox of [false, true]) {
  test(`Pi 1.3.0 Manager retirement preflight reaches the first model request without waking or steering (concurrent inbox: ${concurrentInbox})`, async () => {
    const { createLeadAgentEventRuntime } = await import("./lead-runtime.ts");
    const { createLeadCoordinationRuntime } = await import("./lead/coordination.ts");
    const storage = await import("./supervision.ts");
    const runtime = storage.supervisionRuntime(`/tmp/retirement-${randomUUID()}.sock`);
    const sessionManager = SessionManager.inMemory(WORKSPACE);
    const manager = {
      piSessionId: sessionManager.getSessionId(),
      repoKey: "runtime-retirement",
      leaseId: randomUUID(),
    };
    const state = {
      managerLease: { descriptor: manager },
      roleSuspended: false,
    };
    const a = {
      version: 2 as const,
      id: randomUUID(),
      repoKey: manager.repoKey,
      branch: "feature\nquoted",
      text: "PRIVATE TASK MUST NOT LEAK",
    };
    storage.writeProjectAssignment(runtime, a);
    const c = { ...a, id: randomUUID(), branch: "other-feature" };
    storage.writeProjectAssignment(runtime, c);
    let coordination: ReturnType<typeof createLeadCoordinationRuntime>;
    let lastContext: any;
    let prepare = true;
    const errors: unknown[] = [];
    let releaseVerification!: () => void;
    const verificationBlocked = new Promise<void>((resolve) => {
      releaseVerification = resolve;
    });
    let branchAcquired!: () => void;
    const idleBranchAcquired = new Promise<void>((resolve) => {
      branchAcquired = resolve;
    });
    let preflightStarted!: () => void;
    const preflightEntered = new Promise<void>((resolve) => {
      preflightStarted = resolve;
    });
    let pauseVerification = concurrentInbox;
    let branchHeld = false;
    const { acquireProcessLock } = await import("./lock.ts");
    const faux = fauxProvider({
      provider: "manager-retirement",
      models: [{ id: "test" }],
    });
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (api) => {
          coordination = createLeadCoordinationRuntime({
            pi: api,
            leadRuntime: state,
            activeRole: () => "manager",
            supervisionRuntime: () => runtime,
            currentManager: async () => {
              if (pauseVerification && branchHeld) {
                pauseVerification = false;
                branchAcquired();
                await verificationBlocked;
              }
              return manager;
            },
            sameManagerDescriptor: (a: any, b: any) => a === b,
            readProjectAssignment: storage.readProjectAssignment,
            withProjectAssignmentLock: async (repo: string, branch: string, operation: any) => {
              const lease = acquireProcessLock(
                `${storage.projectAssignmentPath(runtime, repo, branch)}.lock`,
                { name: "project assignment lock" },
              );
              branchHeld = true;
              try {
                return await operation();
              } finally {
                branchHeld = false;
                lease.release();
              }
            },
            appendDurableError: (_pi: any, _ctx: any, _kind: string, error: unknown) =>
              errors.push(error),
          } as any);
          const events = createLeadAgentEventRuntime({
            isCurrentChief: () => false,
            isActiveManager: () => true,
            roleCharter: () => "Manager",
            prepareSupervisionMessage: async () => {
              if (prepare) {
                storage.retireProjectAssignment(runtime, a);
                storage.retireProjectAssignment(runtime, c);
                prepare = false;
              }
              return undefined;
            },
            drainRetirementNotices: (ctx: any, preflight: boolean) => {
              const pass = coordination.drainRetirementNotices(ctx, preflight);
              preflightStarted();
              return pass;
            },
            sendMessage: (message: any) => api.sendMessage(message, { triggerTurn: false }),
          } as any);
          api.on("before_agent_start", async (event, ctx) => {
            lastContext = ctx;
            return events.beforeAgentStart(event, ctx);
          });
        },
      ],
    });
    await resourceLoader.reload();
    const requests: any[][] = [];
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    faux.setResponses([
      (context) => {
        requests.push(context.messages as any[]);
        return fauxAssistantMessage("first");
      },
      async (context) => {
        requests.push(context.messages as any[]);
        entered();
        await blocked;
        return fauxAssistantMessage("second");
      },
      (context) => {
        requests.push(context.messages as any[]);
        return fauxAssistantMessage("third");
      },
    ]);
    const { session } = await createAgentSession({
      cwd: WORKSPACE,
      agentDir: testTmpRoot,
      modelRuntime,
      model: faux.getModel()!,
      settingsManager,
      resourceLoader,
      sessionManager,
      tools: [],
    });
    try {
      if (concurrentInbox) {
        storage.retireProjectAssignment(runtime, a);
        const backgroundContext = {
          sessionManager,
          isIdle: () => (lastContext ? lastContext.isIdle() : true),
        };
        const background = coordination!.drainRetirementNotices(backgroundContext as any);
        await idleBranchAcquired;
        const starting = session.prompt("first request");
        await preflightEntered;
        assert.equal(requests.length, 0, "preflight waits for the in-flight idle drain");
        releaseVerification();
        assert.equal(await background, 0, "idle drain declines delivery once Pi starts the run");
        await starting;
      } else {
        await session.prompt("first request");
      }
      assert.equal(requests.length, 1);
      assert.match(JSON.stringify(requests[0]), /was verified removed/);
      assert.match(JSON.stringify(requests[0]), new RegExp(a.id));
      assert.match(JSON.stringify(requests[0]), new RegExp(c.id));
      assert.doesNotMatch(JSON.stringify(requests[0]), /PRIVATE TASK MUST NOT LEAK/);
      assert.equal(
        sessionManager
          .getEntries()
          .filter((e: any) => e.customType === "pi-herdsman-project_retired").length,
        2,
      );
      await coordination!.drainRetirementNotices(lastContext);
      await coordination!.drainRetirementNotices(lastContext);
      assert.deepEqual(storage.listPendingRetirements(runtime, manager.repoKey), []);
      const running = session.prompt("active work");
      await started;
      const b = { ...a, id: randomUUID() };
      storage.writeProjectAssignment(runtime, b);
      storage.retireProjectAssignment(runtime, b);
      assert.equal(await coordination!.drainRetirementNotices(lastContext), 0);
      assert.equal(storage.listPendingRetirements(runtime, manager.repoKey).length, 1);
      assert.equal(requests.length, 2, "no autonomous turn or steering while running");
      release();
      await running;
      assert.equal(requests.length, 2);
      await session.prompt("next request");
      assert.equal(requests.length, 3);
      assert.match(JSON.stringify(requests[2]), new RegExp(b.id));
      await coordination!.drainRetirementNotices(lastContext);
      assert.deepEqual(storage.listPendingRetirements(runtime, manager.repoKey), []);
      assert.deepEqual(errors, []);
    } finally {
      releaseVerification();
      release();
      await session.dispose();
    }
  });
}

test("Manager retirement delivery revalidates recipients, exact receipts, cleanup and replacement generations", async () => {
  const { createLeadCoordinationRuntime } = await import("./lead/coordination.ts");
  const storage = await import("./supervision.ts");
  for (const scenario of [
    "notice receipt",
    "tool receipt",
    "failed tool",
    "wrong tool identity",
    "UI only",
    "absent",
    "stale",
    "wrong session",
    "wrong repo",
    "active",
    "suspended",
    "cleanup failure",
    "send failure",
    "deferred receipt",
    "reappeared",
  ] as const) {
    const runtime = storage.supervisionRuntime(`/tmp/retirement-${randomUUID()}.sock`);
    const a = {
      version: 2 as const,
      id: randomUUID(),
      repoKey: "delivery",
      branch: "feature",
      text: "task",
    };
    storage.writeProjectAssignment(runtime, a);
    storage.retireProjectAssignment(runtime, a);
    const b = { ...a, id: randomUUID() };
    storage.writeProjectAssignment(runtime, scenario === "reappeared" ? a : b);
    const handoff = {
      version: 2 as const,
      id: randomUUID(),
      repoKey: a.repoKey,
      branch: a.branch,
      fromSessionId: a.id,
      text: "old",
      createdAt: 1,
    };
    const nextHandoff = { ...handoff, id: randomUUID(), fromSessionId: b.id };
    storage.writeProjectMessage(handoff, runtime);
    storage.writeProjectMessage(nextHandoff, runtime);
    const manager = {
      piSessionId: randomUUID(),
      repoKey: scenario === "wrong repo" ? "other" : a.repoKey,
    };
    const entries: any[] = [];
    const receipt = {
      type: "custom_message",
      customType: "pi-herdsman-project_retired",
      details: { repoKey: a.repoKey, branch: a.branch, assignmentId: a.id },
    };
    if (scenario === "notice receipt") entries.push(receipt);
    if (["tool receipt", "failed tool", "wrong tool identity"].includes(scenario))
      entries.push({
        type: "message",
        message: {
          role: "toolResult",
          toolName: "staff",
          isError: scenario === "failed tool",
          details: {
            ok: true,
            action: "remove",
            checkout_removed: true,
            assignment_retired: true,
            repo_key: a.repoKey,
            assignment_id: scenario === "wrong tool identity" ? b.id : a.id,
          },
        },
      });
    const errors: unknown[] = [];
    const sent: any[] = [];
    let checks = 0;
    let available = scenario !== "absent";
    const coordination = createLeadCoordinationRuntime({
      pi: {
        sendMessage: (message: any, options: any) => {
          assert.deepEqual(options, { triggerTurn: false });
          if (scenario === "send failure") throw new Error("send failed");
          sent.push(message);
          if (scenario !== "deferred receipt") entries.push(receipt);
        },
      },
      leadRuntime: {
        managerLease: { descriptor: manager },
        roleSuspended: scenario === "suspended",
      },
      activeRole: () => "manager",
      supervisionRuntime: () => runtime,
      currentManager: async () =>
        !available || (scenario === "stale" && checks++ > 0) ? undefined : manager,
      sameManagerDescriptor: (a: any, b: any) => a === b,
      readProjectAssignment: storage.readProjectAssignment,
      withProjectAssignmentLock: async (_repo: string, _branch: string, operation: any) =>
        operation(),
      appendDurableError: (_pi: any, _ctx: any, _kind: string, error: unknown) =>
        errors.push(error),
    } as any);
    const ctx: any = {
      isIdle: () => scenario !== "active",
      sessionManager: {
        getSessionId: () => (scenario === "wrong session" ? "wrong" : manager.piSessionId),
        getEntries: () => entries,
      },
    };
    support.failProjectMessageRemoval = scenario === "cleanup failure";
    try {
      await coordination.drainRetirementNotices(ctx);
    } finally {
      support.failProjectMessageRemoval = false;
    }
    const blocked = [
      "absent",
      "stale",
      "wrong session",
      "wrong repo",
      "active",
      "suspended",
      "cleanup failure",
      "send failure",
      "reappeared",
    ].includes(scenario);
    assert.equal(
      sent.length,
      blocked || scenario === "notice receipt" || scenario === "tool receipt" ? 0 : 1,
      scenario,
    );
    assert.equal(
      storage.listPendingRetirements(runtime, a.repoKey).length,
      blocked || scenario === "deferred receipt" ? 1 : 0,
      scenario,
    );
    assert.equal(
      errors.length,
      ["cleanup failure", "send failure", "reappeared"].includes(scenario) ? 1 : 0,
      scenario,
    );
    assert.deepEqual(
      storage.readProjectAssignment(runtime, a.repoKey, a.branch),
      scenario === "reappeared" ? a : b,
    );
    assert.ok(
      storage
        .listProjectMessages(runtime, a.repoKey, a.branch)
        .some((message) => message.id === nextHandoff.id),
    );
    if (scenario === "cleanup failure" || scenario === "absent") {
      // A replacement verified Manager can retry the same durable pending record.
      manager.piSessionId = randomUUID();
      const replacementCtx = {
        ...ctx,
        sessionManager: {
          ...ctx.sessionManager,
          getSessionId: () => manager.piSessionId,
        },
      };
      available = true;
      await coordination.drainRetirementNotices(replacementCtx);
      assert.equal(sent.length, 1);
      assert.deepEqual(storage.listPendingRetirements(runtime, a.repoKey), []);
      assert.deepEqual(storage.listProjectMessages(runtime, a.repoKey, a.branch), [nextHandoff]);
    }
    if (scenario === "deferred receipt") {
      entries.push(receipt);
      await coordination.drainRetirementNotices(ctx);
      assert.equal(sent.length, 1);
      assert.deepEqual(storage.listPendingRetirements(runtime, a.repoKey), []);
    }
  }
});

test("Manager retirement inbox isolates corrupt records and delivers valid notices passively", async () => {
  const { createLeadCoordinationRuntime } = await import("./lead/coordination.ts");
  const storage = await import("./supervision.ts");
  const runtime = storage.supervisionRuntime(`/tmp/retirement-corrupt-${randomUUID()}.sock`);
  const corrupt = {
    version: 2 as const,
    id: randomUUID(),
    repoKey: "corrupt-delivery",
    branch: "corrupt",
    text: "task",
  };
  const valid = { ...corrupt, id: randomUUID(), branch: "valid" };
  for (const assignment of [corrupt, valid]) {
    storage.writeProjectAssignment(runtime, assignment);
    assert.equal(storage.retireProjectAssignment(runtime, assignment), true);
  }
  const repoDirectory = join(
    runtime.root,
    "retirements",
    createHash("sha256").update(corrupt.repoKey).digest("hex"),
  );
  const corruptName = readdirSync(repoDirectory).find((name) => name.includes(corrupt.id))!;
  const corruptPath = join(repoDirectory, corruptName);
  writeFileSync(corruptPath, "{");
  const manager = { piSessionId: randomUUID(), repoKey: corrupt.repoKey };
  const errors: unknown[] = [];
  const sent: any[] = [];
  const entries: any[] = [];
  const coordination = createLeadCoordinationRuntime({
    pi: {
      sendMessage: (message: any, options: any) => {
        assert.deepEqual(options, { triggerTurn: false });
        sent.push(message);
        entries.push({
          type: "custom_message",
          customType: message.customType,
          details: message.details,
        });
      },
    },
    leadRuntime: {
      managerLease: { descriptor: manager },
      roleSuspended: false,
    },
    activeRole: () => "manager",
    supervisionRuntime: () => runtime,
    currentManager: async () => manager,
    sameManagerDescriptor: (a: any, b: any) => a === b,
    readProjectAssignment: storage.readProjectAssignment,
    withProjectAssignmentLock: async (_repo: string, _branch: string, operation: any) =>
      operation(),
    appendDurableError: (_pi: any, _ctx: any, _kind: string, error: unknown) => errors.push(error),
  } as any);
  const ctx: any = {
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => manager.piSessionId,
      getEntries: () => entries,
    },
  };
  await coordination.drainRetirementNotices(ctx);
  await coordination.drainRetirementNotices(ctx);
  await coordination.drainRetirementNotices(ctx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].details.assignmentId, valid.id);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.ok(realFs.lstatSync(corruptPath));
  assert.deepEqual(
    storage.listPendingRetirements(runtime, valid.repoKey, {
      onReadError: () => {},
    }),
    [],
  );
});

test("Manager retirement preflight continues after one assignment handoff fails", async () => {
  const { createLeadCoordinationRuntime } = await import("./lead/coordination.ts");
  const storage = await import("./supervision.ts");
  const runtime = storage.supervisionRuntime(`/tmp/retirement-handoff-${randomUUID()}.sock`);
  const corrupt = {
    version: 2 as const,
    id: randomUUID(),
    repoKey: "retirement-handoff",
    branch: "corrupt",
    text: "task",
  };
  const valid = { ...corrupt, id: randomUUID(), branch: "valid" };
  for (const assignment of [corrupt, valid]) {
    storage.writeProjectAssignment(runtime, assignment);
    assert.equal(storage.retireProjectAssignment(runtime, assignment), true);
    storage.writeProjectMessage(
      {
        version: 2,
        id: randomUUID(),
        repoKey: assignment.repoKey,
        branch: assignment.branch,
        fromSessionId: assignment.id,
        text: "handoff",
        createdAt: 1,
      },
      runtime,
    );
  }
  const activePath = storage.projectAssignmentPath(runtime, corrupt.repoKey, corrupt.branch);
  const handoffDirectory = `${activePath.slice(0, -5)}.messages`;
  const handoffPath = join(handoffDirectory, readdirSync(handoffDirectory)[0]!);
  writeFileSync(handoffPath, "{");

  const manager = { piSessionId: randomUUID(), repoKey: corrupt.repoKey };
  const errors: unknown[] = [];
  const sent: any[] = [];
  const entries: any[] = [];
  const coordination = createLeadCoordinationRuntime({
    pi: {
      sendMessage: (message: any, options: any) => {
        assert.deepEqual(options, { triggerTurn: false });
        sent.push(message);
        entries.push({
          type: "custom_message",
          customType: message.customType,
          details: message.details,
        });
      },
    },
    leadRuntime: {
      managerLease: { descriptor: manager },
      roleSuspended: false,
    },
    activeRole: () => "manager",
    supervisionRuntime: () => runtime,
    currentManager: async () => manager,
    sameManagerDescriptor: (a: any, b: any) => a === b,
    readProjectAssignment: storage.readProjectAssignment,
    withProjectAssignmentLock: async (_repo: string, _branch: string, operation: any) =>
      operation(),
    appendDurableError: (_pi: any, _ctx: any, _kind: string, error: unknown) => errors.push(error),
  } as any);
  const ctx: any = {
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => manager.piSessionId,
      getEntries: () => entries,
    },
  };

  assert.equal(await coordination.drainRetirementNotices(ctx, true), 1);
  assert.deepEqual(
    sent.map((message) => message.details.assignmentId),
    [valid.id],
  );
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.equal(await coordination.drainRetirementNotices(ctx, true), 0);
  assert.equal(errors.length, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(storage.listPendingRetirements(runtime, valid.repoKey), [corrupt]);
  assert.ok(realFs.lstatSync(handoffPath));
  assert.deepEqual(storage.listProjectMessages(runtime, valid.repoKey, valid.branch), []);
});
