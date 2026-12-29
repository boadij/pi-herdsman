import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import packageMetadata from "../package.json" with { type: "json" };
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  validateToolArguments,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  type BeforeAgentStartEventResult,
  type BeforeAgentStartEvent,
  type ContextEventResult,
  type ContextWithSystemEvent,
  type ExtensionContext,
  type ToolCallEventResult,
  type NormalizedBuildSystemPromptOptions,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { DEFINITION_NAME_PATTERN } from "./definition-identity.ts";
import { acquireCoordinatorAdmission, acquireProcessLock } from "./lock.ts";
import { resultPath, resultRef } from "./storage.ts";
import {
  COORDINATOR_TARGET_PATTERN,
  coordinatorTarget,
  rememberCoordinatorTarget,
} from "./coordinator-target.ts";
import {
  COORDINATION_MESSAGE_KINDS,
  claimChiefLease,
  claimManagerLease,
  chiefMessagePath,
  listCoordinationMessagePaths,
  invalidateLeadCoordinationState,
  readPeerLeadRecord,
  listPeerLeadRecords,
  removePeerLeadRecord,
  removeProjectAssignment,
  removeProjectMessage,
  removeChiefMessage,
  readChiefMessage,
  readProjectAssignment,
  listProjectMessageHeaders,
  readProjectMessage,
  retireProjectAssignment,
  listPendingRetirements,
  supervisionRuntime,
  readLeadCoordinationState,
  writeLeadCoordinationState,
  peerLeadLockPath,
  peerRuntime,
  projectAssignmentPath,
  writePeerLeadRecord as writePresence,
  writeProjectAssignment,
  claimCoordinatorStartAttempt,
  settleCoordinatorStartupRecord,
  type CoordinatorStartAttempt,
  readCoordinatorStartAttempt,
  writeCoordinatorStartAttempt,
} from "./supervision.ts";
import type { AskRecord, RequestRecord } from "./mailbox.ts";
import support, {
  DEFAULT_PI_SESSION_ID,
  PI_AGENT_ROOT,
  PI_AGENTS_DIR,
  REQUEST_ID,
  LEAD_SESSION_ID,
  AGENT_ID,
  WORKSPACE,
  agentFromState,
  controlMarker,
  delegationLockPathForTest,
  fakeContext,
  fakePi,
  fakeAgentContext,
  isAgentList,
  isApiSnapshot,
  managedState,
  HERDSMAN_BUILD,
  nativeSessions,
  agentControllerExecutor,
  delegatedLifecycleExecutor,
  leadExec,
  readAgentState,
  realFs,
  recoveryIdentity,
  registerExtension,
  registerExtensionForTest,
  resetAgentMailbox,
  setLeadEnvironment,
  setAgentEnvironment,
  testGate,
  startupExecutor,
  testTmpRoot,
  agentMailboxPath,
  writeRequest,
  writeAsk,
  writeAgentState,
} from "./support.ts";
import { parseHerdrVersion } from "./herdr.ts";
import { supervisorMessageDiagnostics } from "../scripts/smoke.mjs";

const { COORDINATOR_LAUNCH_FLAG } = await import("./coordinator-startup.ts");

const { coordinatorLaunchConfiguration, FLEXIBLE_LEAD_DEFINITION_NAME, resolveDefinition } =
  await import("./agent-definitions.ts");

const { AUTHORITY_GUIDANCE, WORK_CONTINUATION_GUIDANCE } = await import("./agent-controller.ts");

const writePeerLeadRecord: typeof writePresence = (runtime, presence) => {
  writeLeadCoordinationState(supervisionRuntime(presence.socket), {
    version: 1,
    piSessionId: presence.piSessionId,
    instanceId: presence.instanceId,
    role: presence.role ?? "lead",
    build: presence.build,
    updatedAt: presence.updatedAt,
  });
  return writePresence(runtime, presence);
};

test("hierarchy traversal stops every child first and preserves owner on failure", async () => {
  // Load through the module graph initialized by support.ts after installing mocks.
  const { stopCoordinatorChildrenFirst } = await import("./lead/shutdown.ts");
  const events: string[] = [];
  const outcome = await stopCoordinatorChildrenFirst(
    ["lead-a", "lead-b"],
    async (child) => {
      events.push(child);
      if (child === "lead-b") throw new Error("child stop unverified");
    },
    async () => {
      events.push("manager");
    },
  );
  assert.deepEqual(events, ["lead-a", "lead-b"]);
  assert.deepEqual(outcome.failedChildren, [
    { child: "lead-b", reason: "Error: child stop unverified" },
  ]);
  assert.equal(outcome.ownerError, undefined);

  const settled: string[] = [];
  const complete = await stopCoordinatorChildrenFirst(
    ["lead-a", "lead-b"],
    async (child) => {
      settled.push(child);
    },
    async () => {
      settled.push("manager");
    },
  );
  assert.deepEqual(settled, ["lead-a", "lead-b", "manager"]);
  assert.deepEqual(complete, { failedChildren: [] });

  const hierarchyEvents: string[] = [];
  const manager = {
    leads: [
      { session: "lead-a", agents: ["agent-a1", "agent-a2"] },
      { session: "lead-b", agents: ["agent-b1"] },
    ],
  };
  const nested = await stopCoordinatorChildrenFirst(
    manager.leads,
    async (lead) => {
      const outcome = await stopCoordinatorChildrenFirst(
        lead.agents,
        async (agent) => {
          hierarchyEvents.push(agent);
        },
        async () => {
          hierarchyEvents.push(lead.session);
        },
      );
      assert.deepEqual(outcome, { failedChildren: [] });
    },
    async () => {
      hierarchyEvents.push("manager");
    },
  );
  assert.deepEqual(nested, { failedChildren: [] });
  assert.deepEqual(hierarchyEvents, [
    "agent-a1",
    "agent-a2",
    "lead-a",
    "agent-b1",
    "lead-b",
    "manager",
  ]);
});

test("Chief rejects Agent admission after tree quiescence and through native shutdown pending", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const context = fakeContext(entries);
  context.hasUI = true;
  context.ui.confirm = async () => true;
  const lockPath = delegationLockPathForTest(WORKSPACE, LEAD_SESSION_ID);
  let requested = false;
  let sawQuiescence = false;
  let duringFinalObservation: Promise<any> | undefined;
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (_command, args) => {
      if (isApiSnapshot(args)) {
        if (realFs.existsSync(lockPath)) sawQuiescence = true;
        else if (sawQuiescence && !requested && !duringFinalObservation)
          duringFinalObservation = attemptAssignment("delegate_agent");
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { snapshot: { agents: [], panes: [], workspaces: [] } },
          }),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const tool = (name: string) => pi.tools.find((tool) => tool.name === name)!;
  const attemptAssignment = (name: "delegate_agent" | "resume_agent") =>
    tool(name).execute(
      name,
      name === "delegate_agent"
        ? { definition: "agent", task: "must not start" }
        : { session: DEFAULT_PI_SESSION_ID, task: "must not resume" },
      undefined,
      undefined,
      context,
    );
  context.shutdown = () => {
    requested = true;
  };
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const staff = await tool("stop_hierarchy").execute(
      "stop-staff",
      { scope: "staff" },
      undefined,
      undefined,
      context,
    );
    assert.equal(staff.details.status, "complete", JSON.stringify(staff.details));
    assert.equal(requested, false);
    await duringFinalObservation;
    duringFinalObservation = undefined;
    sawQuiescence = false;
    const shutdown = await tool("stop_hierarchy").execute(
      "stop-all",
      { scope: "all" },
      undefined,
      undefined,
      context,
    );
    assert.equal(shutdown.details.status, "shutdown_requested", JSON.stringify(shutdown.details));
    assert.equal(requested, true);
    assert.ok(duringFinalObservation);
    const attempts = [
      await duringFinalObservation,
      await attemptAssignment("delegate_agent"),
      await attemptAssignment("resume_agent"),
    ];
    for (const attempt of attempts) {
      assert.equal(attempt.details.error?.category, "agent_busy");
      assert.equal(
        attempt.details.error?.message,
        "A hierarchy shutdown or role switch is in progress",
      );
    }
    assert.throws(() => acquireCoordinatorAdmission().release(), /Coordinator admission is busy/);
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? [])
      await handler(undefined, context);
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
  }
  acquireCoordinatorAdmission().release();
});

const peerTopology = () => ({
  stdout: JSON.stringify({
    id: AGENT_ID,
    result: {
      source: {
        repo_key: "peer-test-repo",
        repo_name: "peer-test-repo",
        source_workspace_id: WORKSPACE,
      },
      worktrees: [],
    },
  }),
  stderr: "",
  code: 0,
});

async function invokeBeforeAgentStart(
  pi: ReturnType<typeof fakePi>,
  event: unknown,
  context: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
  const handlers = pi.events.get("before_agent_start");
  assert.ok(handlers?.[0]);
  let result: unknown;
  for (const handler of handlers) {
    const proposal: unknown = await handler(event, context);
    if (proposal !== undefined) result = proposal;
  }
  assertBeforeAgentStartResult(result);
  const project = pi.events.get("context_with_system")?.[0];
  const projection = (await project?.(
    {
      type: "context_with_system",
      messages: [{ role: "system", content: "base", timestamp: 1 }],
    },
    context,
  )) as ContextEventResult | undefined;
  return projection?.messages
    ? { ...result, systemPrompt: getCurrentSystemPrompt(projection.messages) }
    : result;
}

test("Core root omits and refuses explicit delegate cwd even with the global opt-in", async (t) => {
  setLeadEnvironment();
  const keys = [
    ...Object.keys(process.env).filter((key) => key.startsWith("HERDR_")),
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_PARENT_SESSION",
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  const configPath = join(PI_AGENT_ROOT, "pi-herdsman", "config.json");
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    realFs.rmSync(configPath, { force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = join(testTmpRoot, "core.sock");
  realFs.mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ allowAgentCwdOverride: true }));
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const delegate = pi.tools.find((tool) => tool.name === "delegate_agent")!;
  assert.ok(!("cwd" in delegate.parameters.properties));
  const denied = await delegate.execute(
    "core-cwd",
    { definition: "agent", task: "work", cwd: "." },
    undefined,
    undefined,
    fakeContext(),
  );
  assert.equal(denied.details.error.category, "invalid_request");
  assert.match(denied.details.error.message, /Operation not supported by Core/);
});

async function assertLiveDelegateSchema(
  pi: ReturnType<typeof fakePi>,
  context: ExtensionContext,
  scope: "empty-root" | "lead" | "delegating-agent",
) {
  const configPath = join(PI_AGENT_ROOT, "pi-herdsman", "config.json");
  realFs.mkdirSync(dirname(configPath), { recursive: true });
  const latest = (name: string) => pi.tools.filter((tool) => tool.name === name).at(-1)!;
  const originalTools = pi.pi.getActiveTools();
  const available = {
    provider: "vendor",
    id: "available",
    reasoning: false,
  } as Model<Api>;
  const outsideScope = { ...available, id: "outside-scope" };
  const states = [
    { model: false, cwd: false },
    { model: true, cwd: true, fail: true },
    { model: true, cwd: true },
    { model: true, cwd: true },
    { model: true, cwd: true, changeScope: true },
    { model: true, cwd: true, changeAllowlist: true },
    { model: false, cwd: true },
    { model: true, cwd: true },
    { model: true, cwd: false, hideTool: true },
    { model: true, cwd: false, switchSession: true, changeScope: true },
    { model: true, cwd: false, switchSession: true },
    { model: false, cwd: false },
  ];
  const otherSessionId = randomUUID();
  const otherSession = {
    ...context.sessionManager,
    getSessionId: () => otherSessionId,
  };
  let snapshot: string | undefined;
  let emptySnapshot: string | undefined;
  let catalogReads = 0;
  let shouldFail = false;
  const modelRegistry = {
    getAvailable: () => {
      catalogReads++;
      if (shouldFail) throw new Error("test model registry unavailable");
      return [available];
    },
  } as ExtensionContext["modelRegistry"];
  try {
    for (const {
      cwd,
      model,
      fail,
      changeScope,
      changeAllowlist,
      hideTool,
      switchSession,
    } of states) {
      const toolHidden = scope === "delegating-agent" && hideTool;
      const delegateActive = scope !== "empty-root" && !toolHidden;
      pi.pi.setActiveTools(
        toolHidden ? originalTools.filter((name) => name !== "delegate_agent") : originalTools,
      );
      const turnContext: ExtensionContext = {
        ...context,
        sessionManager: switchSession ? otherSession : context.sessionManager,
        modelRegistry,
        scopedModels: changeScope ? [{ model: outsideScope }] : [],
      };
      writeFileSync(
        configPath,
        JSON.stringify({
          allowAgentModelOverrides: model,
          allowAgentCwdOverride: cwd,
          allowedAgentModels: changeAllowlist ? ["vendor/outside-scope"] : [],
        }),
      );
      const expectCwd = scope !== "delegating-agent" && cwd;
      const sections: Record<string, string> = { agent_models: "stale" };
      const event = {
        systemPrompt: "base",
        systemPromptOptions: { sections, contextFiles: [] },
      };
      const readsBeforePrompt = catalogReads;
      shouldFail = !!fail;
      await invokeBeforeAgentStart(pi, event, turnContext);
      shouldFail = false;
      const delegate = latest("delegate_agent");
      assert.equal(delegate.exposure, "direct");
      assert.equal(latest("resume_agent").exposure, "direct");
      assert.equal("model" in delegate.parameters.properties, model);
      assert.equal("thinking" in delegate.parameters.properties, model);
      assert.equal("cwd" in delegate.parameters.properties, expectCwd);
      assert.equal(
        pi.pi.getActiveTools().includes("delegate_agent"),
        delegateActive,
        `scope=${scope}, model=${model}, hideTool=${hideTool}`,
      );
      const resume = latest("resume_agent").parameters.properties;
      for (const field of ["cwd", "model", "thinking"]) assert.ok(!(field in resume), field);
      const projected = sections.agent_models;
      const eligible = model && delegateActive && !(switchSession && scope === "delegating-agent");
      const saved =
        scope === "delegating-agent" ? (switchSession ? emptySnapshot : snapshot) : undefined;
      assert.equal(catalogReads - readsBeforePrompt, Number(eligible && saved === undefined));
      if (eligible && fail) {
        assert.ok(
          pi.entries.some(
            (entry: any) =>
              entry.customType === "pi_herdsman_definition_error" &&
              /test model registry unavailable/.test(entry.data?.error),
          ),
        );
      }
      if (!eligible || fail) assert.equal(projected, undefined);
      else if (saved !== undefined) assert.equal(projected, saved);
      else assert.ok(projected);

      // Listing remains live for both root and nested owners.
      const listed = await latest("list_agents").execute("list", {}, undefined, undefined, {
        ...turnContext,
        sessionManager: context.sessionManager,
      });
      assert.ok(listed.details.ok, JSON.stringify(listed.details));
      assert.equal("agent_models" in listed.details, model);
      if (model)
        assert.equal(listed.details.agent_models.length, changeScope || changeAllowlist ? 0 : 1);
      if (eligible && !fail && saved === undefined) {
        assert.deepEqual(JSON.parse(projected.split("\n\n")[0]), listed.details.agent_models);
        if (switchSession) emptySnapshot = projected;
        else snapshot = projected;
      }
    }
    if (scope !== "empty-root") {
      writeFileSync(configPath, JSON.stringify({ allowAgentCwdOverride: true }));
      if (scope === "lead") {
        pi.pi.setActiveTools(["read"]);
        for (const handler of pi.events.get("turn_end") ?? []) await handler({}, context);
        assert.deepEqual(pi.pi.getActiveTools(), ["read"]);
      }
      const tool = latest("delegate_agent");
      const args = { definition: "scout", task: "work", cwd: "." };
      assert.equal(Value.Check(tool.parameters, args), scope === "lead");
      if (scope === "lead") writeFileSync(configPath, "{}");
      const denied = await tool.execute("cwd-blocked", args, undefined, undefined, context);
      assert.equal(denied.details.error.category, "invalid_request");
      assert.match(denied.details.error.message, /override is unavailable/);
    }
  } finally {
    pi.pi.setActiveTools(originalTools);
    realFs.rmSync(configPath, { force: true });
  }
}

function assertBeforeAgentStartResult(
  result: unknown,
): asserts result is BeforeAgentStartEventResult | undefined {
  assert.ok(result === undefined || (typeof result === "object" && result !== null));
  if (result !== undefined) {
    assert.ok(!("systemPrompt" in result) || typeof result.systemPrompt === "string");
    if ("message" in result) {
      assert.ok(
        result.message !== null &&
          typeof result.message === "object" &&
          !Array.isArray(result.message) &&
          "customType" in result.message &&
          typeof result.message.customType === "string" &&
          "content" in result.message &&
          typeof result.message.content === "string" &&
          "display" in result.message &&
          typeof result.message.display === "boolean",
      );
    }
  }
}

function assertToolResult(result: any): asserts result is {
  content: { type: "text"; text: string }[];
  details?: Record<string, unknown>;
} {
  assert.ok(result && typeof result === "object");
  assert.ok(Array.isArray(result.content));
  assert.ok(
    result.content.every((part: any) => part?.type === "text" && typeof part.text === "string"),
  );
}

function assertProtectedHandoff(charter: string): void {
  const text = charter.replaceAll(/\s+/g, " ");
  assert.match(text, /relevant available files and artifacts/);
  assert.match(text, /completed(?: direct-agent|-Agent) result refs for dependent work/);
  assert.match(text, /to the recipient through `files`/);
  assert.match(
    text,
    /omit unrelated evidence and evidence already inherited as the same required version/,
  );
  assert.match(text, /explicitly forward changed versions/);
  assert.match(text, /Summaries do not transfer evidence/);
  assert.doesNotMatch(text, /Pass user-supplied or already-available artifacts relevant to the/);
}

function assertStringSchemaPatterns(schema: unknown, toolName: string): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const node = schema as Record<string, unknown>;
  if ("pattern" in node) {
    assert.equal(typeof node.pattern, "string", `${toolName}: schema pattern must be a string`);
  }
  for (const child of Object.values((node.properties ?? {}) as Record<string, unknown>)) {
    assertStringSchemaPatterns(child, toolName);
  }
  assertStringSchemaPatterns(node.items, toolName);
}

function assertPortableToolSchema(tool: any, exposure: "direct" | "model-only" = "direct"): void {
  assert.equal(tool.exposure, exposure);
  assert.equal(tool.parameters?.type, "object");
  assert.ok(tool.parameters?.properties);
  assert.equal(tool.parameters?.additionalProperties, false);
  assert.equal(tool.parameters?.anyOf, undefined);
  assert.equal(tool.parameters?.oneOf, undefined);
  assert.equal(tool.parameters?.allOf, undefined);
  assertStringSchemaPatterns(JSON.parse(JSON.stringify(tool.parameters)), tool.name);
  assert.equal(tool.parameters.required?.includes("files") ?? false, false);
  if (tool.parameters.properties.files) {
    const guidance = tool.promptGuidelines?.join(" ") ?? "";

    assert.match(
      guidance,
      /relevant to the recipient's assignment, decisions, integration, validation, or onward handoff through `files`/,
      tool.name,
    );
    assert.match(
      guidance,
      /Do not assume the recipient inherits the sender's conversation or arbitrary attachments/,
      tool.name,
    );
    assert.match(guidance, /omit unrelated evidence/, tool.name);
    assert.match(
      guidance,
      /For dependent work, include relevant completed-Agent result refs/,
      tool.name,
    );
  }
  if (tool.name !== "git_inspect" && tool.name !== "git_manage")
    assert.equal(tool.parameters.properties.action, undefined, tool.name);
  // Provider constrained-sampling policy belongs to Pi, not Herdsman.
  assert.equal(tool.constrainedSampling, undefined, tool.name);
}

function emptyPromptSections(): Record<string, string> {
  return {};
}

const CHIEF_PROJECT_TOOLS = [
  "list_environment",
  "prepare_repository",
  "open_workspace",
  "rename_workspace",
  "start_coordinator",
  "resume_manager",
  "stop_hierarchy",
] as const;

const REGISTERED_ROLE_TOOLS = [
  "list_agents",
  "delegate_agent",
  "resume_agent",
  "steer_agent",
  "interrupt_agent",
  "reply_agent",
  "stop_agent",
  "inspect_agent",
  "read_agent_transcript",
  "read_evidence",
  "message_chief",
  "message_manager",
  "list_peers",
  "message_peer",
  "list_staff",
  "inspect_staff",
  "read_staff_transcript",
  "message_staff",
  "delegate_work",
  "resume_work",
  "stop_lead",
  "remove_worktree",
  "integrate_branch",
  "git_inspect",
  "git_manage",
].map((name) => ({ name }));

const LEAF_TOOLS = ["attach_handoff", "await_owner", "load_skill", "notify_owner", "read_evidence"];
const AGENT_TOOL_CASES = [
  ["list_agents", {}, { agent: "x" }, []],
  [
    "delegate_agent",
    { definition: "scout", task: "work" },
    { definition: "scout", task: "work", session: "x" },
    ["definition", "task"],
  ],
  [
    "resume_agent",
    { session: "/tmp/session.jsonl", task: "work" },
    { session: "/tmp/session.jsonl", task: "work", agent: "x" },
    ["session", "task"],
  ],
  [
    "steer_agent",
    { agent: "worker", message: "change" },
    { agent: "worker", message: "change", session: "x" },
    ["agent", "message"],
  ],
  [
    "interrupt_agent",
    { agent: "worker", message: "replace" },
    { agent: "worker", message: "replace", task: "x" },
    ["agent", "message"],
  ],
  [
    "reply_agent",
    { agent: "worker", message: "decision" },
    { agent: "worker", message: "decision", session: "x" },
    ["agent", "message"],
  ],
  ["stop_agent", { agent: "worker" }, { agent: "worker", message: "x" }, ["agent"]],
  ["inspect_agent", { agent: "worker" }, { agent: "worker", session: "x" }, ["agent"]],
  ["read_agent_transcript", { agent: "worker" }, { agent: "worker", session: "x" }, ["agent"]],
] as const;

const STAFF_TOOL_CASES = [
  ["list_staff", {}, { target: "lead:0123456789" }, []],
  ["inspect_staff", { target: "lead:0123456789" }, { target: "lead:0123456789", message: "x" }, []],
  [
    "read_staff_transcript",
    { target: "lead:0123456789" },
    { target: "lead:0123456789", message: "x" },
    [],
  ],
  [
    "message_staff",
    { target: "lead:0123456789", message: "progress", retain: true },
    { target: "lead:0123456789", message: "progress", lead: "x" },
    ["message"],
  ],
  ["delegate_work", { task: "implement" }, { branch: "feat/existing" }, ["task"]],
  [
    "resume_work",
    { branch: "feat/existing", message: "continue" },
    { branch: "feat/existing", message: "continue", task: "replace it" },
    ["branch", "message"],
  ],
  ["stop_lead", { branch: "feat/x" }, { session: "session-id", branch: "feat/x" }, ["branch"]],
  [
    "remove_worktree",
    { branch: "feat/existing" },
    { branch: "feat/existing", force: true },
    ["branch"],
  ],
] as const;

const SEMANTIC_TOOL_CASES = [
  ...AGENT_TOOL_CASES,
  ...STAFF_TOOL_CASES,
  ["message_chief", { message: "progress" }, { message: "progress", question: "x" }, ["message"]],
  ["message_manager", { message: "progress" }, { message: "progress", question: "x" }, ["message"]],
  ["list_peers", {}, { target: "lead:0123456789" }, []],
  [
    "message_peer",
    { target: "lead:0123456789", message: "please review" },
    { target: "lead:0123456789", message: "please review", lead: "x" },
    ["target", "message"],
  ],
] as const;

const runtimeIdentityLine = `Pi Herdsman runtime: v${HERDSMAN_BUILD.version} · ${HERDSMAN_BUILD.sha256.slice(0, 12)}`;

function assertRuntimeIdentity(prompt: string) {
  assert.deepEqual(
    prompt.split("\n").filter((line) => line.startsWith("Pi Herdsman runtime:")),
    [runtimeIdentityLine],
  );
}

test("Pi validates Herdsman coordination schemas", async () => {
  setLeadEnvironment();
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const validate = (
    name: string,
    args: { [key: string]: import("@earendil-works/pi-ai").JsonValue },
  ) => {
    const tool = pi.tools.find((tool) => tool.name === name);
    assert.ok(tool, `missing ${name}`);
    return validateToolArguments(tool, {
      type: "toolCall",
      id: "schema-check",
      name,
      arguments: args,
    });
  };
  try {
    assert.deepEqual(
      validate("message_staff", {
        target: "lead:0123456789",
        message: "hello",
        retain: "true",
        files: null,
      }),
      { target: "lead:0123456789", message: "hello", retain: true },
    );
    assert.throws(
      () => validate("message_staff", { target: "invalid", message: "hello" }),
      /Validation failed/,
    );
    assert.throws(
      () => validate("delegate_work", { task: "implement", extra: "unexpected" }),
      /Validation failed/,
    );
    const resume = {
      branch: "feat/existing",
      message: "continue",
      files: ["startup.log"],
      retain: true,
    };
    assert.deepEqual(validate("resume_work", resume), resume);
    assert.throws(
      () => validate("message_staff", { target: "lead:0123456789", message: "" }),
      /Validation failed/,
    );
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
  }
});

test("semantic coordination tools expose exact strict object contracts", () => {
  setLeadEnvironment();
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const tools = new Map(pi.tools.map((tool) => [tool.name, tool]));
  const portableStrings = [
    ["delegate_agent", ["definition", "task"]],
    ["resume_agent", ["session", "task"]],
    ["steer_agent", ["message"]],
    ["interrupt_agent", ["message"]],
    ["reply_agent", ["message"]],
    ["message_staff", ["message"]],
    ["message_peer", ["message"]],
    ["delegate_work", ["task", "branch", "base"]],
    ["resume_work", ["branch", "message"]],
    ["remove_worktree", ["branch"]],
    ["message_manager", ["message"]],
  ] as const;
  for (const [name, fields] of portableStrings) {
    const properties = tools.get(name)!.parameters.properties;
    for (const field of fields) {
      const schema = properties[field];
      assert.equal(Value.Check(schema, "multi-character value"), true);
      assert.equal(Value.Check(schema, ""), false);
    }
  }
  const delegate = tools.get("delegate_agent")!;
  assert.equal(
    Value.Check(delegate.parameters, { definition: "scout", task: "work", retain: true }),
    false,
  );
  for (const [name, valid, invalid, required] of SEMANTIC_TOOL_CASES) {
    const tool = tools.get(name);
    assert.ok(tool, `missing ${name}`);
    const schema = tool.parameters;
    assert.equal(Value.Check(schema, valid), true, name);
    assert.equal(Value.Check(schema, invalid), false, name);
    assert.equal(Value.Check(schema, { ...valid, unexpected: true }), false, name);
    for (const key of required) {
      const missing: Record<string, unknown> = { ...valid };
      delete missing[key];
      assert.equal(Value.Check(schema, missing), false, name);
    }
  }
  pi.events.get("session_shutdown")?.[0]();

  const mailbox = setAgentEnvironment("contract-leaf-agent");
  process.env.PI_HERDSMAN_ALLOWED_WORKERS = '["scout"]';
  const leaf = fakePi();
  try {
    registerExtension!(leaf.pi as never);
    assert.deepEqual(leaf.tools.map((tool) => tool.name).sort(), LEAF_TOOLS);
    const askOwner = leaf.tools.find((tool) => tool.name === "await_owner")!;
    assertPortableToolSchema(askOwner, "model-only");
    assertPortableToolSchema(
      leaf.tools.find((tool) => tool.name === "notify_owner")!,
      "direct",
    );
    for (const name of ["read_evidence", "attach_handoff"])
      assert.equal(leaf.tools.find((tool) => tool.name === name)?.exposure, "direct", name);
    assert.equal(Value.Check(askOwner.parameters, { question: "decision?" }), true);
    assert.equal(Value.Check(askOwner.parameters, {}), false);
  } finally {
    delete process.env.PI_HERDSMAN_ALLOWED_WORKERS;
    leaf.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    setLeadEnvironment();
  }
});

test("extension loading does not call runtime action methods", () => {
  setLeadEnvironment();
  const pi = fakePi();
  const runtimeMethods = {
    getActiveTools: pi.pi.getActiveTools,
    getAllTools: pi.pi.getAllTools,
    setActiveTools: pi.pi.setActiveTools,
    getSessionName: pi.pi.getSessionName,
    getThinkingLevel: pi.pi.getThinkingLevel,
    getFlag: pi.pi.getFlag,
  };
  const unavailable = () => {
    throw new Error("runtime action used during extension loading");
  };
  pi.pi.getActiveTools = unavailable;
  pi.pi.getAllTools = unavailable;
  pi.pi.setActiveTools = unavailable;
  pi.pi.getSessionName = unavailable;
  pi.pi.getThinkingLevel = unavailable;
  pi.pi.getFlag = unavailable;

  try {
    assert.doesNotThrow(() => registerExtension!(pi.pi as never));
  } finally {
    Object.assign(pi.pi, runtimeMethods);
    pi.events.get("session_shutdown")?.[0]();
  }
});

test("Chief activation exposes only semantic staff and project tools", async (t) => {
  const { updateConfig } = await import("./config.ts");
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "semantic-chief-pane";
  process.env.HERDR_TAB_ID = "semantic-chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `semantic-chief-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const projectsDirectory = realFs.mkdtempSync(
    join(realFs.realpathSync.native(tmpdir()), "chief-projects-"),
  );
  const checkout = join(projectsDirectory, "namespace", "directory-only-project");
  realFs.mkdirSync(checkout, { recursive: true });
  t.after(() => {
    updateConfig("projectsDirectory", undefined);
    realFs.rmSync(projectsDirectory, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "--quiet"], { cwd: checkout });
  updateConfig("projectsDirectory", projectsDirectory);
  let gitObservations = 0;
  const chief = fakePi({
    entries,
    exec: (command, args) => {
      if (command === "git" && (args[0] === "rev-parse" || args[0] === "worktree")) {
        gitObservations++;
        return {
          stdout: execFileSync(command, args, {
            cwd: checkout,
            encoding: "utf8",
          }),
          stderr: "",
          code: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: isApiSnapshot(args)
            ? { snapshot: { agents: [], panes: [], workspaces: [] } }
            : { agents: [] },
        }),
        stderr: "",
        code: 0,
      };
    },
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: [...REGISTERED_ROLE_TOOLS, ...CHIEF_PROJECT_TOOLS.map((name) => ({ name }))],
  });
  registerExtension!(chief.pi as never);
  try {
    const context = fakeContext(entries) as any;
    const tools = new Map(chief.tools.map((tool) => [tool.name, tool]));
    const start = tools.get("start_coordinator");
    assert.ok(start);
    const validateStart = (definition?: string) =>
      validateToolArguments(start, {
        type: "toolCall",
        id: "schema-check",
        name: "start_coordinator",
        arguments: {
          role: "lead",
          workspace: "workspace-1",
          ...(definition === undefined ? {} : { definition }),
        },
      });
    assert.doesNotThrow(() => validateStart());
    assert.doesNotThrow(() => validateStart("custom-lead"));
    for (const invalid of ["..", ".", "a/b", "a\\b", "", " leading", "trailing ", "a\u0000b"]) {
      assert.throws(() => validateStart(invalid), /Validation failed/, JSON.stringify(invalid));
    }

    for (const name of ["start_coordinator", "delegate_work", "resume_work"]) {
      const tool = tools.get(name);
      assert.ok(tool, `missing ${name}`);
      const serialized = JSON.parse(JSON.stringify(tool.parameters));
      assert.equal(serialized.properties.definition.pattern, DEFINITION_NAME_PATTERN, name);
    }

    const validChiefArguments = {
      list_environment: {},
      prepare_repository: { source: "https://example.com/project" },
      open_workspace: { path: "/project" },
      rename_workspace: { workspace: "workspace-1", label: "Project" },
      start_coordinator: { role: "lead", workspace: "workspace-1" },
      resume_manager: { workspace: "workspace-1" },
      stop_hierarchy: { scope: "staff" },
    } satisfies Record<(typeof CHIEF_PROJECT_TOOLS)[number], object>;
    for (const name of CHIEF_PROJECT_TOOLS) {
      const tool = tools.get(name)!;
      const args = validChiefArguments[name];
      assertPortableToolSchema(tool);
      assert.equal(tool.defaultActive, false);
      assert.equal(tool.executionMode, "sequential");
      assert.equal(Value.Check(tool.parameters, args), true);
      assert.equal(Value.Check(tool.parameters, { ...args, unexpected: true }), false);
      if (name === "stop_hierarchy") {
        const outcome = await tool.execute("not-chief", args, undefined, undefined, context);
        assert.equal((outcome as any).details.status, "blocked");
        for (const invalid of [
          { scope: "target" },
          { scope: "manager", target: "manager:0123456789" },
          { scope: "staff", target: "manager:0123456789" },
        ]) {
          const rejected = await tool.execute(
            "invalid-scope",
            invalid,
            undefined,
            undefined,
            context,
          );
          assert.match(
            (rejected as any).details.reason,
            /target scope requires exactly one verified staff target/,
          );
        }
      } else {
        await assert.rejects(
          tool.execute("not-chief", args, undefined, undefined, context),
          /verified active Chief/,
        );
      }
    }
    await chief.events.get("session_start")![0](undefined, context);
    assert.equal(chief.pi.getSessionName(), "Chief");
    assert.deepEqual(chief.pi.getActiveTools(), [
      "list_staff",
      "inspect_staff",
      "read_staff_transcript",
      "message_staff",
      ...CHIEF_PROJECT_TOOLS,
    ]);
    for (const [name, args, error] of [
      ["prepare_repository", {}, /requires a source or destination/],
      [
        "start_coordinator",
        { role: "manager", workspace: "workspace-1", message: "hi" },
        /Only an ordinary Lead may receive an initial message/,
      ],
    ] as const) {
      await assert.rejects(
        tools.get(name)!.execute("invalid", args, undefined, undefined, context),
        error,
      );
    }
    const prompt = await invokeBeforeAgentStart(chief, { systemPromptOptions: {} }, context);
    assert.match(prompt?.systemPrompt ?? "", /## Current environment/u);
    assert.match(prompt?.systemPrompt ?? "", /namespace"/u);
    assert.doesNotMatch(prompt?.systemPrompt ?? "", /directory-only-project/u);
    assert.equal(tools.has("list_projects"), false);
    assert.equal(tools.get("list_environment")?.exposure, "direct");
    assert.equal(gitObservations, 0);
    const listed = await tools
      .get("list_environment")!
      .execute("list", {}, undefined, undefined, context);
    assert.equal(listed.details.complete, true);
    assert.ok(
      listed.details.projects.some(
        (project: { primaryCheckoutPath?: string }) =>
          project.primaryCheckoutPath === realFs.realpathSync.native(checkout),
      ),
    );
    assert.ok(gitObservations > 0);
  } finally {
    await chief.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("Herdr version parsing accepts preview suffixes but rejects trailing text", async () => {
  for (const version of ["0.9.0", "0.9.0-preview", "0.9.0-preview.2026-06-02-abcdef123456"])
    assert.ok(parseHerdrVersion(version), version);
  for (const version of [
    "0.9.0 trailing",
    "0.9.0-preview.2026-06-02-abcdef123456 trailing",
    "0.9.0\n",
    "00.9.0",
    "0.09.0",
    "0.9.00",
  ])
    assert.equal(parseHerdrVersion(version), undefined, version);
});

test("Herdr preflight gates minimum client version and server compatibility", async () => {
  const run = async (server: Record<string, unknown>, clientVersion = "0.9.1") => {
    setLeadEnvironment();
    const label = `preflight-${randomUUID().slice(0, 8)}`;
    const startup = startupExecutor(label, () => DEFAULT_PI_SESSION_ID);
    const pi = fakePi({
      exec: startup.exec,
      status: {
        code: 0,
        stdout: JSON.stringify({
          client: { version: clientVersion },
          server,
        }),
        stderr: "",
      },
    });
    registerExtension!(pi.pi as never);
    try {
      await pi.events.get("session_start")![0](undefined, fakeContext());
      return await pi.tools
        .find((tool) => tool.name === "delegate_agent")!
        .execute(
          "preflight",
          {
            definition: "agent",
            label,
            task: "preflight",
          },
          undefined,
          undefined,
          fakeContext(),
        );
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(startup.mailbox);
    }
  };

  const oldClient = await run({ running: true, compatible: true }, "0.9.0");
  assert.equal(oldClient.details.error.category, "invalid_request");
  assert.match(oldClient.details.error.message, /Herdr >=0\.9\.1/);

  const incompatible = await run({ running: true, compatible: false });
  assert.equal(incompatible.details.error.category, "invalid_request");
  assert.match(incompatible.details.error.message, /compatible server/);

  const staleServer = await run({
    running: true,
    version: "0.8.0",
    compatible: true,
  });
  assert.equal(staleServer.details.ok, true, JSON.stringify(staleServer.details));

  const missingServerVersion = await run({ running: true, compatible: true });
  assert.equal(missingServerVersion.details.ok, true, JSON.stringify(missingServerVersion.details));
});

test("registered lead and unmanaged roles expose the correct surface", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const lead = fakePi({
    activeTools: [...CHIEF_PROJECT_TOOLS],
    allTools: [...REGISTERED_ROLE_TOOLS, ...CHIEF_PROJECT_TOOLS.map((name) => ({ name }))],
  });
  registerExtension!(lead.pi as never);
  const historicalStaffMessage = lead.tools.find((tool) => tool.name === "message_staff")!;
  assert.ok(historicalStaffMessage);
  assert.match(
    (historicalStaffMessage.parameters as any).properties.files.description,
    /Transfer relevant readable files or result refs actually available in this Pi session\. Recipients do not inherit your conversation or attachments\. A ref mentioned only in text is not transferable evidence\./,
  );
  assert.equal(historicalStaffMessage.defaultActive, false);
  assert.equal(typeof historicalStaffMessage.renderCall, "function");
  assert.equal(typeof historicalStaffMessage.renderResult, "function");
  const historicalArgs = {
    target: "lead:0123456789",
    message: "Please continue the prior assignment",
  };
  const historicalCall = historicalStaffMessage.renderCall(
    historicalArgs,
    {
      fg: (_color: string, value: string) => value,
      bold: (value: string) => value,
    },
    { args: historicalArgs, argsComplete: true },
  );
  assert.match(historicalCall.render(160).join("\n"), /^message staff  lead:0123456789/);
  const leadContext = fakeContext() as any;
  await lead.events.get("session_start")![0](undefined, leadContext);
  assert.deepEqual(lead.commands.sort(), [
    "chief",
    "chief-leave",
    "chief-refresh",
    "herdsman",
    "herdsman-definitions",
    "herdsman-designer",
    "herdsman-placement",
    "herdsman-stats",
    "herdsman-stop",
    "herdsman-version",
    "lead",
    "lead-flexible",
    "lead-orchestrate",
    "manager",
    "manager-forget",
    "manager-leave",
    "manager-refresh",
    "manager-removal-confirmation",
    "manager-remove",
  ]);
  assert.deepEqual(
    lead.pi.getActiveTools().sort(),
    [
      "stop_agent",
      "resume_agent",
      "delegate_agent",
      "inspect_agent",
      "interrupt_agent",
      "list_agents",
      "reply_agent",
      "steer_agent",
      "read_agent_transcript",
      "list_peers",
      "message_peer",
    ].sort(),
  );
  assert.deepEqual(
    lead.tools.map((tool) => tool.name).sort(),
    [
      ...SEMANTIC_TOOL_CASES.map(([name]) => name),
      "load_skill",
      "read_evidence",
      "integrate_branch",
      "git_inspect",
      "git_manage",
      ...CHIEF_PROJECT_TOOLS,
    ].sort(),
  );
  for (const tool of lead.tools) {
    if (tool.name === "integrate_branch" || STAFF_TOOL_CASES.some(([name]) => name === tool.name))
      assert.equal(tool.defaultActive, false, tool.name);
    if (tool.name === "load_skill") {
      assertPortableToolSchema(tool, "model-only");
      assert.equal(tool.defaultActive, true);
      continue;
    }
    assertPortableToolSchema(tool);
    if (tool.name === "read_evidence") continue;
    assert.equal(tool.executionMode, "sequential");
    if (
      CHIEF_PROJECT_TOOLS.some((name) => name === tool.name) ||
      tool.name === "git_inspect" ||
      tool.name === "git_manage"
    )
      continue; // Use Pi’s default rendering.
    assert.equal(typeof tool.renderCall, "function");
    assert.equal(typeof tool.renderResult, "function");
  }
  assert.ok(lead.tools.find((tool) => tool.name === "list_agents")?.promptGuidelines?.length);
  assert.deepEqual(
    lead.messageRenderers.map(({ customType }) => customType).sort(),
    [
      "pi-herdsman-agent-ask",
      "pi-herdsman-agent-attention",
      "pi-herdsman-agent-lost",
      "pi-herdsman-agent-owner-message",
      "pi-herdsman-agent-result",
      "pi-herdsman-agent-stale",
      "pi-herdsman-project_message",
      "pi-herdsman-stop-summary",
      ...COORDINATION_MESSAGE_KINDS.map((kind) => `pi-herdsman-${kind}`),
    ].sort(),
  );
  const leadMessageRenderer = lead.messageRenderers.find(
    ({ customType }) => customType === "pi-herdsman-lead_message",
  )!.renderer as any;
  const leadMessage = {
    content: "A lead message body",
    details: { fromSessionId: "lead-session" },
  };
  const click = (button: "left" | "right") => ({
    type: "click",
    button,
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 80,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
  });
  const first = leadMessageRenderer(
    leadMessage,
    { expanded: false },
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    },
  );
  const second = leadMessageRenderer(
    leadMessage,
    { expanded: false },
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    },
  );
  assert.doesNotMatch(first.render(120).join("\n"), /from session: lead-session/);
  assert.equal(first.handleMouse(click("right"))?.handled, undefined);
  assert.doesNotMatch(first.render(120).join("\n"), /from session: lead-session/);
  assert.equal(first.handleMouse(click("left"))?.handled, true);
  assert.match(first.render(120).join("\n"), /from session: lead-session/);
  assert.doesNotMatch(second.render(120).join("\n"), /from session: lead-session/);
  assert.equal(first.handleMouse(click("left"))?.handled, true);
  assert.doesNotMatch(first.render(120).join("\n"), /from session: lead-session/);
  const initiallyExpanded = leadMessageRenderer(
    leadMessage,
    { expanded: true },
    {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    },
  );
  assert.match(initiallyExpanded.render(120).join("\n"), /from session: lead-session/);
  initiallyExpanded.handleMouse(click("left"));
  assert.doesNotMatch(initiallyExpanded.render(120).join("\n"), /from session: lead-session/);
  assert.equal(lead.commands.includes("subagents"), false);
  assert.equal(lead.events.has("before_agent_start"), true);
  assert.equal(lead.events.has("context"), false);
  assert.ok(lead.events.has("session_start"));
  assert.ok(lead.events.has("session_shutdown"));
  lead.events.get("session_shutdown")?.[0]();

  delete process.env.HERDR_ENV;
  delete process.env.HERDR_PANE_ID;
  const unmanaged = fakePi();
  registerExtension!(unmanaged.pi as never);
  assert.deepEqual(unmanaged.commands.sort(), ["herdsman", "herdsman-version"]);
  assert.deepEqual(unmanaged.tools, []);
  assert.deepEqual([...unmanaged.events.keys()], ["session_start"]);
  const notices: string[] = [];
  const context = fakeContext() as any;
  context.hasUI = true;
  context.ui.notify = (message: string) => notices.push(message);
  const herdsmanCommand = unmanaged.commandOptions.get("herdsman");
  const versionCommand = unmanaged.commandOptions.get("herdsman-version");
  assert.ok(herdsmanCommand);
  assert.ok(versionCommand);
  assert.equal(herdsmanCommand.description, "Set up Pi Herdsman");
  const levels: string[] = [];
  context.ui.notify = (message: string, level?: string) => {
    notices.push(message);
    if (level) levels.push(level);
  };
  await herdsmanCommand.handler("", context);
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.startsWith(`Pi Herdsman v${packageMetadata.version} is inactive`));
  assert.match(notices[0]!, /inactive because .*not running inside Herdr/);
  assert.match(notices[0]!, /herdr\n  pi/);
  assert.match(notices[0]!, /herdr integration install pi/);
  await herdsmanCommand.handler("extra", context);
  assert.equal(notices[1], "Usage: /herdsman");
  assert.deepEqual(levels, ["error"]);
  const extensionPath = fileURLToPath(new URL("./index.ts", import.meta.url));
  await versionCommand.handler("", context);
  assert.equal(
    notices.at(-1),
    `Pi Herdsman v${HERDSMAN_BUILD.version} · ${HERDSMAN_BUILD.sha256.slice(0, 12)}\n` +
      `SHA-256: ${HERDSMAN_BUILD.sha256}\nLoaded extension: ${extensionPath}`,
  );
  await versionCommand.handler("version", context);
  assert.equal(notices.at(-1), "Usage: /herdsman-version");
  const marker = join(PI_AGENT_ROOT, "pi-herdsman", "upgrade-notice.json");
  realFs.rmSync(marker, { force: true });
  try {
    for (const start of unmanaged.events.get("session_start") ?? [])
      await start({ type: "session_start", reason: "resume" }, context);
    assert.match(notices.at(-1)!, /previous build unknown.*\nRun \/skill:herdsman-upgrade/);
    assert.equal(levels.at(-1), "warning");
    assert.deepEqual(JSON.parse(realFs.readFileSync(marker, "utf8")), {
      previous: null,
      current: HERDSMAN_BUILD,
    });
  } finally {
    realFs.rmSync(marker, { force: true });
  }
});

test("flat command handlers reject obsolete syntax and preserve argument completion boundaries", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "flat-command-pane";
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  context.hasUI = true;
  const notices: [string, string | undefined][] = [];
  context.ui.notify = (message: string, level?: string) => notices.push([message, level]);
  const invalid: [string, string][] = [
    ["lead-flexible", "orchestrate"],
    ["manager", "leave"],
    ["manager-leave", "extra"],
    ["manager-remove", "branch extra"],
    ["manager-forget", ""],
    ["manager-forget", "branch extra"],
    ["manager-removal-confirmation", "off"],
    ["manager-removal-confirmation", "required skip"],
    ["herdsman-placement", "invalid"],
    ["herdsman-placement", "tab split"],
    ["herdsman-designer", "--lan extra"],
    ["herdsman-designer", "--tailscale --lan"],
    ["herdsman-designer", "--unknown"],
    ["herdsman-stop", "extra"],
    ["herdsman", "stats"],
  ];
  for (const [name, args] of invalid) await pi.commandOptions.get(name)!.handler(args, context);
  assert.equal(notices.length, invalid.length);
  assert.ok(
    notices.every(([message, level]) => message.startsWith("Usage: /") && level === "error"),
  );
  const beforeWhitespace = notices.length;
  await pi.commandOptions.get("lead-flexible")!.handler("  ", context);
  await pi.commandOptions.get("manager-leave")!.handler("  ", context);
  await pi.commandOptions.get("herdsman-placement")!.handler("  ", context);
  assert.equal(
    notices.slice(beforeWhitespace).some(([message]) => message.startsWith("Usage: /")),
    false,
  );
  for (const name of [
    "lead",
    "lead-flexible",
    "lead-orchestrate",
    "manager",
    "manager-refresh",
    "manager-leave",
    "chief",
    "chief-refresh",
    "chief-leave",
    "herdsman",
    "herdsman-version",
    "herdsman-stats",
    "herdsman-definitions",
    "herdsman-stop",
  ])
    assert.equal(pi.commandOptions.get(name)?.getArgumentCompletions, undefined, name);
  assert.deepEqual(pi.commandOptions.get("herdsman-designer")!.getArgumentCompletions!(""), [
    { value: "--lan", label: "--lan" },
    { value: "--tailscale", label: "--tailscale" },
  ]);
  assert.deepEqual(pi.commandOptions.get("herdsman-placement")!.getArgumentCompletions!(""), [
    { value: "tab", label: "tab" },
    { value: "subtree", label: "subtree" },
    { value: "split", label: "split" },
  ]);
  assert.deepEqual(
    pi.commandOptions.get("manager-removal-confirmation")!.getArgumentCompletions!(""),
    [
      { value: "required", label: "required" },
      { value: "skip", label: "skip" },
    ],
  );
  assert.deepEqual(
    pi.commandOptions.get("manager-remove")!.getArgumentCompletions!(""),
    [],
    "completion without Manager authority is empty",
  );
  assert.deepEqual(
    pi.commandOptions.get("manager-remove")!.getArgumentCompletions!("branch extra"),
    [],
  );
  assert.deepEqual(
    pi.commandOptions.get("manager-forget")!.getArgumentCompletions!("branch extra"),
    [],
  );
  await pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
  setLeadEnvironment();
});

test("Core Manager menu and command use only the shared role transition", async () => {
  const { createLeadCommandRuntime, openHerdsmanMenu } = await import("./lead/commands.ts");
  const context = fakeContext() as any;
  const menus: Array<{ title: string; items: readonly any[] }> = [];
  await openHerdsmanMenu(
    context,
    {
      build: HERDSMAN_BUILD,
      coreManager: true,
      roleActive: (role: string) => role === "manager",
      selectMenu: async (_ctx: any, title: string, items: readonly any[]) => {
        menus.push({ title, items });
        return undefined;
      },
    },
    { manager: async () => {} },
  );
  assert.deepEqual(
    menus[0]!.items.map(({ value }) => value),
    ["manager"],
  );
  assert.equal(menus[0]!.items[0]!.description, "Active");
  assert.doesNotMatch(menus[0]!.items[0]!.help, /message_chief/);
  assert.match(menus[0]!.items[0]!.help, /recovery.*forced termination.*unavailable/);
  const transitions: unknown[] = [];
  const runtime = createLeadCommandRuntime({
    coreManager: true,
    roleActive: () => false,
    switchRole: async (_ctx: any, target: unknown) => transitions.push(target),
  } as any);
  context.ui.notify = () => {};
  await runtime.runRoleCommand("manager", "open", context);
  assert.deepEqual(transitions, [{ role: "manager" }]);
  const failed = createLeadCommandRuntime({
    coreManager: true,
    roleActive: () => false,
    switchRole: async () => {
      throw new Error("Core Manager requires exact native session admission");
    },
  } as any);
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  await failed.runRoleCommand("manager", "open", context);
  assert.match(notices[0]!, /exact native session admission/);
});
test("Chief activates only staff tools when project tools are unavailable", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-chief-surface-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const chief = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(chief.pi as never);
  const context = fakeContext(entries) as any;
  try {
    await chief.events.get("session_start")![0](undefined, context);
    assert.deepEqual(chief.pi.getActiveTools(), [
      "list_staff",
      "inspect_staff",
      "read_staff_transcript",
      "message_staff",
    ]);
  } finally {
    await chief.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

function peerAgentList(runtime: ReturnType<typeof peerRuntime>, duplicate?: string) {
  const agents = listPeerLeadRecords(runtime).flatMap((presence) => {
    const agent = {
      agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: presence.piSessionId },
      workspace_id: presence.workspaceId,
      tab_id: presence.tabId,
      pane_id: presence.paneId,
    };
    return duplicate === presence.piSessionId
      ? [agent, { ...agent, pane_id: "conflicting-pane" }]
      : [agent];
  });
  return { stdout: JSON.stringify({ id: AGENT_ID, result: { agents } }), stderr: "", code: 0 };
}

test("list peers and message verify same-socket peer presence against inventory", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-a-pane";
  process.env.HERDR_TAB_ID = "lead-a-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-target-race-${randomUUID()}.sock`);
  const senderId = randomUUID();
  const targetId = randomUUID();
  const unenrichedTargetId = `lead-c-${randomUUID()}`;
  const unverifiedTargetId = `lead-d-${randomUUID()}`;
  const resultRequestId = randomUUID();
  const resultReference = resultRef(resultRequestId);
  const resultFile = resultPath(resultRequestId);
  realFs.mkdirSync(dirname(resultFile), { recursive: true });
  writeFileSync(resultFile, "peer result evidence", "utf8");
  const resultEntry = {
    customType: "pi-herdsman-agent-result",
    details: {
      agentLabel: "implementation",
      resultIndex: 1,
      status: "completed",
      requestId: resultRequestId,
      resultRef: resultReference,
      ownerSessionId: senderId,
    },
  };
  const runtime = peerRuntime();
  const assignments = supervisionRuntime(process.env.HERDR_SOCKET_PATH);
  const claim = (sessionId: string, paneId: string, tabId: string) => {
    const lease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
      name: "Lead peer presence",
    });
    const record = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId,
      tabId,
      workspaceId: WORKSPACE,
      socket: process.env.HERDR_SOCKET_PATH ?? "/test-socket",
      group: { repoKey: "peer-test-repo", primaryWorkspaceId: WORKSPACE },
      ...(sessionId === targetId
        ? {
            name: "Target Lead",
            cwd: "/workspaces/target",
            repo: "pi-herdsman",
            branch: "feature/peer",
            workspaceLabel: "pi-herdsman/feature/peer",
          }
        : {}),
      claim: lease.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, record);
    return { lease, record };
  };
  const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
  const target = claim(targetId, "lead-b-pane", "lead-b-tab");
  const unenrichedTarget = claim(unenrichedTargetId, "lead-c-pane", "lead-c-tab");
  const unverifiedTarget = claim(unverifiedTargetId, "lead-d-pane", "lead-d-tab");
  writePeerLeadRecord(runtime, { ...unverifiedTarget.record, group: null });
  let duplicate: string | undefined;
  const pi = fakePi({
    entries: [resultEntry],
    exec: (_command, args) =>
      args[0] === "worktree" && args[1] === "list"
        ? peerTopology()
        : isAgentList(args)
          ? peerAgentList(runtime, duplicate)
          : isApiSnapshot(args)
            ? {
                stdout: JSON.stringify({
                  id: AGENT_ID,
                  result: {
                    agents: [],
                    snapshot: { agents: [], panes: [], workspaces: [] },
                  },
                }),
                stderr: "",
                code: 0,
              }
            : { stdout: "{}", stderr: "", code: 0 },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => senderId,
  };
  try {
    const peerList = pi.tools.find((tool) => tool.name === "list_peers");
    const peerMessage = pi.tools.find((tool) => tool.name === "message_peer");
    assert.ok(peerList);
    assert.ok(peerMessage);
    for (const branch of ["peer-ambiguous-a", "peer-ambiguous-b"])
      writeProjectAssignment(assignments, {
        version: 2,
        id: senderId,
        repoKey: "peer-test-repo",
        branch,
        text: "ambiguous assignment fixture",
      });
    await assert.rejects(
      peerList.execute("list", {}, undefined, undefined, context),
      /eligibility could not be verified/,
    );
    for (const branch of ["peer-ambiguous-a", "peer-ambiguous-b"])
      removeProjectAssignment(assignments, "peer-test-repo", branch);
    const listed = await peerList.execute("list", {}, undefined, undefined, context);
    const modelJson = listed.content[0].text;
    const payload = JSON.parse(modelJson);
    assert.deepEqual(
      {
        self: payload.self,
        peers: [...payload.peers].sort((a, b) => a.target.localeCompare(b.target)),
      },
      {
        self: { role: "lead" },
        peers: [
          {
            target: coordinatorTarget("lead", targetId),
            name: "Target Lead",
            cwd: "/workspaces/target",
            repo: "pi-herdsman",
            branch: "feature/peer",
            workspace_label: "pi-herdsman/feature/peer",
          },
          {
            target: coordinatorTarget("lead", unenrichedTargetId),
            name: "Lead peer",
            cwd: "",
            repo: "",
            branch: "",
            workspace_label: "",
          },
          {
            target: coordinatorTarget("lead", unverifiedTargetId),
            name: "Lead peer",
            cwd: "",
            repo: "",
            branch: "",
            workspace_label: "",
          },
        ].sort((a, b) => a.target.localeCompare(b.target)),
      },
    );
    assert.equal(modelJson.includes(WORKSPACE), false);
    writeProjectAssignment(assignments, {
      version: 2,
      id: targetId,
      repoKey: "peer-test-repo",
      branch: "feature/peer",
      text: "ordinary peer contradiction fixture",
    });
    const contradictoryList = await peerList.execute("list", {}, undefined, undefined, context);
    assert.equal(
      JSON.parse(contradictoryList.content[0].text).peers.some(
        (peer: { target: string }) => peer.target === coordinatorTarget("lead", targetId),
      ),
      false,
    );
    await assert.rejects(
      peerMessage.execute(
        "message",
        {
          target: coordinatorTarget("lead", targetId),
          message: "contradictory identity",
        },
        undefined,
        undefined,
        context,
      ),
    );
    removeProjectAssignment(assignments, "peer-test-repo", "feature/peer");
    assert.equal(
      payload.peers.some(
        (peer: { target: string }) => peer.target === coordinatorTarget("lead", unverifiedTargetId),
      ),
      true,
    );
    assert.equal(
      payload.peers.some(
        (peer: { target: string }) => peer.target === coordinatorTarget("lead", senderId),
      ),
      false,
    );
    for (const peer of payload.peers) {
      assert.equal("lead" in peer, false);
      assert.equal(
        Value.Check(peerMessage.parameters, {
          target: peer.target,
          message: "hello",
        }),
        true,
      );
    }
    duplicate = targetId;
    const ambiguous = await peerList.execute("list", {}, undefined, undefined, context);
    assert.ok(!JSON.stringify(ambiguous.details).includes(coordinatorTarget("lead", targetId)));
    for (duplicate of [targetId, senderId]) {
      await assert.rejects(
        peerMessage.execute(
          "message",
          {
            target: coordinatorTarget("lead", targetId),
            message: "Do not queue ambiguous peers",
          },
          undefined,
          undefined,
          context,
        ),
        /changed before the message was queued/,
      );
      assert.deepEqual(listCoordinationMessagePaths(runtime, targetId), []);
    }
    duplicate = undefined;
    // Ordinary peers do not need a worktree group; the exact ID is still
    // authorized only after the complete global no-assignment proof.
    writePeerLeadRecord(runtime, {
      ...target.record,
      group: {
        repoKey: "peer-test-repo",
        primaryWorkspaceId: "another-worktree-group",
      },
    });
    await peerMessage.execute(
      "message",
      {
        target: coordinatorTarget("lead", targetId),
        message: "ordinary peers are global",
      },
      undefined,
      undefined,
      context,
    );
    const ordinaryMessage = readChiefMessage(listCoordinationMessagePaths(runtime, targetId)[0]);
    removeChiefMessage(runtime, targetId, ordinaryMessage.id);
    writePeerLeadRecord(runtime, target.record);
    const queued = await peerMessage.execute(
      "message",
      {
        target: coordinatorTarget("lead", targetId),
        message: "global peer",
        files: ["result:implementation#1"],
      },
      undefined,
      undefined,
      context,
    );
    assert.equal(queued.details?.target, coordinatorTarget("lead", targetId));
    assert.equal("lead" in (queued.details ?? {}), false);
    const messagePaths = listCoordinationMessagePaths(runtime, targetId);
    assert.equal(messagePaths.length, 1);
    const message = readChiefMessage(messagePaths[0]);
    assert.ok(message.text.includes("global peer"));
    assert.ok(message.text.includes('name="result:implementation#1"'));
    assert.deepEqual(message.resultBindings, [
      {
        ref: "result:implementation#1",
        canonicalRef: resultReference,
      },
    ]);
    assert.deepEqual(message.peerSource, {
      role: "lead",
      socket: process.env.HERDR_SOCKET_PATH,
      group: { repoKey: "peer-test-repo", primaryWorkspaceId: WORKSPACE },
      managed: false,
    });
    const peerSource = readChiefMessage(messagePaths[0]).peerSource;
    assert.ok(peerSource && "managed" in peerSource);
    assert.equal(peerSource.managed, false);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    sender.lease.release();
    target.lease.release();
    unenrichedTarget.lease.release();
    unverifiedTarget.lease.release();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
    realFs.rmSync(resultFile, { force: true });
  }
});

test("Lead startup publishes minimal peer presence before provenance resolves", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-startup-provenance-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const runtime = peerRuntime();
  const provenanceStarted = testGate<void>();
  const releaseProvenance = testGate<void>();
  const pi = fakePi({
    exec: async (_command, args) => {
      if (args[0] === "workspace" && args[1] === "get") {
        provenanceStarted.resolve();
        await releaseProvenance.promise;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const entries: unknown[] = [];
  const context = fakeContext(entries) as any;
  context.cwd = "/active/lead-checkout";
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  entries.push({
    type: "custom",
    customType: "pi-herdsman-session-kind",
    data: { version: 1, sessionId, kind: "ordinary" },
  });
  const sessionStart = pi.events.get("session_start")![0];
  const sessionShutdown = pi.events.get("session_shutdown")![0];
  try {
    const starting = sessionStart(undefined, context);
    await provenanceStarted.promise;

    const record = readPeerLeadRecord(runtime, sessionId);
    assert.ok(record);
    assert.deepEqual(Object.keys(record).sort(), [
      "build",
      "claim",
      "cwd",
      "expectedSessionPath",
      "instanceId",
      "messagingProtocol",
      "paneId",
      "piSessionId",
      "role",
      "sessionKind",
      "socket",
      "tabId",
      "updatedAt",
      "version",
      "workspaceId",
    ]);
    assert.equal(record.sessionKind, "ordinary");
    assert.equal(record.cwd, context.cwd);
    assert.equal(record.repo, undefined);
    assert.equal(record.branch, undefined);
    assert.equal(record.workspaceLabel, undefined);

    await starting;
    releaseProvenance.resolve();
  } finally {
    releaseProvenance.resolve();
    await sessionShutdown();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("registered failed-turn reporting uses exact Managed session identity before execution restoration", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "managed-lead-pane";
  const sessionId = randomUUID();
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-session-kind",
      data: {
        version: 1,
        sessionId,
        kind: "managed",
        repoKey: "managed-repo",
        branch: "managed-branch",
      },
    },
  ];
  const identityInitialized = testGate<void>();
  const pi = fakePi({ entries });
  registerExtensionForTest!(pi.pi as never, {
    afterManagedSessionIdentityInitialized: () => identityInitialized.resolve(),
  });
  const context = fakeContext(entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  let sessionStartFinished = false;
  const sessionStartResult: unknown = pi.events.get("session_start")![0](undefined, context);
  assert.ok(sessionStartResult instanceof Promise);
  const starting = sessionStartResult.then(() => {
    sessionStartFinished = true;
  });
  try {
    // Session identity has been initialized, but prepareLeadExecution has not
    // run yet, so the mutable execution profile is still absent.
    await identityInitialized.promise;
    assert.equal(sessionStartFinished, false);
    assert.ok(
      entries.some(
        (entry: any) =>
          entry?.customType === "pi-herdsman-session-kind" &&
          entry.data?.sessionId === sessionId &&
          entry.data?.kind === "managed",
      ),
    );
    await starting;

    pi.events.get("agent_start")![0]({}, context);
    for (const handler of pi.events.get("turn_end") ?? [])
      void handler(
        {
          outcome: "error",
          messageEntryId: randomUUID(),
          message: { role: "assistant", content: "failed" },
        },
        context,
      );
    for (const handler of pi.events.get("agent_before_settle") ?? [])
      void handler({ outcome: "error" }, context);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);

    const report = entries.find(
      (entry: any) =>
        entry?.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_pending" &&
        entry.data?.sessionId === sessionId,
    ) as any;
    assert.equal(report?.data?.target, "project");

    // The same restored Managed identity must not classify a different active
    // Pi session as project-owned.
    const otherSessionId = randomUUID();
    context.sessionManager.getSessionId = () => otherSessionId;
    pi.events.get("agent_start")![0]({}, context);
    for (const handler of pi.events.get("turn_end") ?? [])
      void handler(
        {
          outcome: "error",
          messageEntryId: randomUUID(),
          message: { role: "assistant", content: "failed" },
        },
        context,
      );
    for (const handler of pi.events.get("agent_before_settle") ?? [])
      void handler({ outcome: "error" }, context);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    const mismatchedReport = entries.find(
      (entry: any) =>
        entry?.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_pending" &&
        entry.data?.sessionId === otherSessionId,
    ) as any;
    assert.equal(mismatchedReport?.data?.target, "chief");
  } finally {
    await starting;
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
  }
});

test("peer provenance enrichment never replaces the Lead cwd", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-linked-worktree-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const runtime = peerRuntime();
  const worktreeStarted = testGate<void>();
  const releaseWorktree = testGate<void>();
  const pi = fakePi({
    exec: async (_command, args) => {
      if (args[0] === "workspace" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              workspace: {
                label: "linked-workspace",
                worktree: {
                  checkout_path: "/source/checkout",
                  repo_name: "pi-herdsman",
                },
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "worktree" && args[1] === "list") {
        worktreeStarted.resolve();
        await releaseWorktree.promise;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: { source_checkout_path: "/source/checkout" },
              worktrees: [{ open_workspace_id: WORKSPACE, branch: "feature/linked" }],
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.cwd = "/active/linked-checkout";
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const sessionShutdown = pi.events.get("session_shutdown")![0];
  try {
    const starting = sessionStart(undefined, context);
    await worktreeStarted.promise;
    const minimal = readPeerLeadRecord(runtime, sessionId);
    assert.equal(minimal?.cwd, context.cwd);
    assert.equal(minimal?.repo, undefined);

    releaseWorktree.resolve();
    await starting;
    await t.waitFor(() => {
      const record = readPeerLeadRecord(runtime, sessionId);
      assert.ok(record);
      assert.equal(record.cwd, context.cwd);
      assert.equal(record.repo, "pi-herdsman");
      assert.equal(record.branch, "feature/linked");
      assert.equal(record.workspaceLabel, "pi-herdsman/feature/linked");
    });
    const enriched = readPeerLeadRecord(runtime, sessionId);
    assert.equal(enriched?.cwd, context.cwd);
    assert.equal(enriched?.repo, "pi-herdsman");
    assert.equal(enriched?.branch, "feature/linked");
    assert.equal(enriched?.workspaceLabel, "pi-herdsman/feature/linked");
  } finally {
    releaseWorktree.resolve();
    await sessionShutdown();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

function onPeerAttachmentRead(path: string, action: () => void): void {
  const expected = realFs.statSync(path);
  support.fileReadHook = (fd) => {
    if (typeof fd !== "number") return;
    const current = realFs.fstatSync(fd);
    if (current.dev !== expected.dev || current.ino !== expected.ino) return;
    support.fileReadHook = undefined;
    action();
  };
}

test("peer publication rejects sender and target generation replacement during attachment preparation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-a-pane";
  process.env.HERDR_TAB_ID = "lead-a-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-generation-race-${randomUUID()}.sock`);
  const attachment = join(tmpdir(), `peer-attachment-${randomUUID()}.md`);
  writeFileSync(attachment, "attachment evidence\n", "utf8");
  const configPath = join(PI_AGENT_ROOT, "pi-herdsman", "config.json");
  realFs.mkdirSync(join(PI_AGENT_ROOT, "pi-herdsman"), { recursive: true });
  writeFileSync(configPath, "{}", "utf8");
  const senderId = `lead-a-${randomUUID()}`;
  const targetId = randomUUID();
  const runtime = peerRuntime();
  let primaryWorkspaceId = WORKSPACE;
  let rewriteTargetDuringTopology = false;
  let ordinaryLeadMoved = false;
  const topology = (workspaceId = WORKSPACE) => ({
    stdout: JSON.stringify({
      id: AGENT_ID,
      result: {
        source: {
          repo_key:
            ordinaryLeadMoved && workspaceId === "ordinary-new"
              ? "peer-other-repo"
              : "peer-test-repo",
          repo_name: "peer-test-repo",
          source_workspace_id:
            ordinaryLeadMoved && workspaceId === "ordinary-new"
              ? "other-primary"
              : primaryWorkspaceId,
        },
        worktrees: [{ open_workspace_id: workspaceId }],
      },
    }),
    stderr: "",
    code: 0,
  });
  const claim = (
    sessionId: string,
    paneId: string,
    tabId: string,
    sessionKind: "ordinary" | "managed" = "ordinary",
  ) => {
    const lease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
      name: "Lead peer presence",
    });
    const record = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      instanceId: randomUUID(),
      sessionKind,
      piSessionId: sessionId,
      paneId,
      tabId,
      workspaceId: WORKSPACE,
      socket: process.env.HERDR_SOCKET_PATH ?? "/test-socket",
      group: { repoKey: "peer-test-repo", primaryWorkspaceId: WORKSPACE },
      claim: lease.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, record);
    return { lease, record };
  };
  const pi = fakePi({
    exec: (_command, args) => {
      if (isAgentList(args)) return peerAgentList(runtime);
      if (args[0] === "worktree" && args[1] === "list") {
        if (rewriteTargetDuringTopology) {
          rewriteTargetDuringTopology = false;
          const current = readPeerLeadRecord(runtime, targetId)!;
          writePeerLeadRecord(runtime, {
            ...current,
            group: {
              repoKey: "peer-other-repo",
              primaryWorkspaceId: WORKSPACE,
            },
          });
        }
        return topology(args.at(-1));
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => senderId,
  };
  const targetAddress = rememberCoordinatorTarget(pi.pi as never, context, "lead", targetId);
  try {
    const peer = pi.tools.find((tool) => tool.name === "message_peer");
    assert.ok(peer);
    for (const replaced of ["sender", "target"] as const) {
      const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
      const target = claim(targetId, "lead-b-pane", "lead-b-tab");
      const expectedSender = sender.record;
      const expectedTarget = target.record;
      const current = replaced === "sender" ? sender : target;
      let replacement: ReturnType<typeof claim> | undefined;
      onPeerAttachmentRead(attachment, () => {
        current.lease.release();
        replacement = claim(
          current.record.piSessionId,
          current.record.paneId,
          current.record.tabId,
        );
      });
      await assert.rejects(
        peer.execute(
          "message",
          {
            target: targetAddress,
            message: "must not queue",
            files: [attachment],
          },
          undefined,
          undefined,
          context,
        ),
        /sender or target changed before the message was queued/,
      );
      assert.ok(replacement, "attachment read triggers generation replacement");
      assert.deepEqual(
        readPeerLeadRecord(runtime, senderId),
        replaced === "sender" ? replacement.record : expectedSender,
      );
      assert.deepEqual(
        readPeerLeadRecord(runtime, targetId),
        replaced === "target" ? replacement.record : expectedTarget,
      );
      assert.deepEqual(listCoordinationMessagePaths(runtime, targetId), []);
      replacement.lease.release();
      sender.lease.release();
      target.lease.release();
      removePeerLeadRecord(runtime, senderId);
      removePeerLeadRecord(runtime, targetId);
      support.fileReadHook = undefined;
    }

    {
      const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
      const target = claim(targetId, "lead-b-pane", "lead-b-tab", "managed");
      const branch = `managed-target-${randomUUID()}`;
      writePeerLeadRecord(runtime, {
        ...target.record,
        workspaceId: "managed-target",
      });
      writeProjectAssignment(supervisionRuntime(), {
        version: 2,
        id: targetId,
        repoKey: "peer-test-repo",
        branch,
        text: "managed target",
      });
      process.env.HERDR_WORKSPACE_ID = "ordinary-new";
      ordinaryLeadMoved = true;
      await assert.rejects(
        peer.execute(
          "message",
          { target: targetAddress, message: "ordinary Lead changed groups" },
          undefined,
          undefined,
          context,
        ),
        /outside the permitted project scope/,
      );
      assert.deepEqual(listCoordinationMessagePaths(runtime, targetId), []);
      ordinaryLeadMoved = false;
      delete process.env.HERDR_WORKSPACE_ID;
      removeProjectAssignment(supervisionRuntime(), "peer-test-repo", branch);
      sender.lease.release();
      target.lease.release();
      removePeerLeadRecord(runtime, senderId);
      removePeerLeadRecord(runtime, targetId);
    }

    {
      const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
      const target = claim(targetId, "lead-b-pane", "lead-b-tab", "managed");
      const branch = `authority-race-${randomUUID()}`;
      writeProjectAssignment(supervisionRuntime(), {
        version: 2,
        id: targetId,
        repoKey: "peer-test-repo",
        branch,
        text: "managed target",
      });
      // Managed target identity must agree with the exact assignment under test.
      writePeerLeadRecord(runtime, {
        ...target.record,
        instanceId: randomUUID(),
        sessionKind: "managed",
      });
      process.env.HERDR_WORKSPACE_ID = WORKSPACE;
      rewriteTargetDuringTopology = true;
      await assert.rejects(
        peer.execute(
          "message",
          {
            target: targetAddress,
            message: "same generation but changed authority",
          },
          undefined,
          undefined,
          context,
        ),
        /Peer assignment changed before the message was queued/,
      );
      assert.deepEqual(listCoordinationMessagePaths(runtime, targetId), []);
      removeProjectAssignment(supervisionRuntime(), "peer-test-repo", branch);
      delete process.env.HERDR_WORKSPACE_ID;
      sender.lease.release();
      target.lease.release();
      removePeerLeadRecord(runtime, senderId);
      removePeerLeadRecord(runtime, targetId);
    }

    const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
    const target = claim(targetId, "lead-b-pane", "lead-b-tab");
    onPeerAttachmentRead(attachment, () => {
      primaryWorkspaceId = "new-primary";
    });
    await peer.execute(
      "message",
      {
        target: targetAddress,
        message: "topology changed",
        files: [attachment],
      },
      undefined,
      undefined,
      context,
    );
    assert.equal(primaryWorkspaceId, "new-primary");
    const queued = listCoordinationMessagePaths(runtime, targetId);
    assert.equal(queued.length, 1);
    removeChiefMessage(runtime, targetId, readChiefMessage(queued[0]).id);
    sender.lease.release();
    target.lease.release();
    removePeerLeadRecord(runtime, senderId);
    removePeerLeadRecord(runtime, targetId);
  } finally {
    support.fileReadHook = undefined;
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(configPath, { force: true });
    realFs.rmSync(attachment, { force: true });
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("peer publication tolerates sender and target presentation enrichment during attachment preparation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-a-pane";
  process.env.HERDR_TAB_ID = "lead-a-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-presentation-race-${randomUUID()}.sock`);
  const attachment = join(tmpdir(), `peer-attachment-${randomUUID()}.md`);
  writeFileSync(attachment, "attachment evidence\n", "utf8");
  const configPath = join(PI_AGENT_ROOT, "pi-herdsman", "config.json");
  realFs.mkdirSync(join(PI_AGENT_ROOT, "pi-herdsman"), { recursive: true });
  writeFileSync(configPath, "{}", "utf8");
  const senderId = `lead-a-${randomUUID()}`;
  const targetId = `lead-b-${randomUUID()}`;
  const runtime = peerRuntime();
  const claim = (sessionId: string, paneId: string, tabId: string) => {
    const lease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
      name: "Lead peer presence",
    });
    const record = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId,
      tabId,
      workspaceId: WORKSPACE,
      socket: process.env.HERDR_SOCKET_PATH ?? "/test-socket",
      group: { repoKey: "peer-test-repo", primaryWorkspaceId: WORKSPACE },
      name: `${sessionId} Lead`,
      cwd: "/workspaces/peer",
      repo: "pi-herdsman",
      branch: "feature/peer",
      workspaceLabel: "pi-herdsman/feature/peer",
      claim: lease.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, record);
    return { lease, record };
  };
  const pi = fakePi({
    exec: (_command, args) =>
      isAgentList(args)
        ? peerAgentList(runtime)
        : args[0] === "worktree" && args[1] === "list"
          ? peerTopology()
          : { stdout: "{}", stderr: "", code: 0 },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => senderId,
  };
  const targetAddress = rememberCoordinatorTarget(pi.pi as never, context, "lead", targetId);
  try {
    const peer = pi.tools.find((tool) => tool.name === "message_peer");
    assert.ok(peer);
    for (const enriched of ["sender", "target"] as const) {
      const sender = claim(senderId, "lead-a-pane", "lead-a-tab");
      const target = claim(targetId, "lead-b-pane", "lead-b-tab");
      let messageId: string | undefined;
      try {
        const current = enriched === "sender" ? sender : target;
        const updated = {
          ...current.record,
          name: `${current.record.name} enriched`,
          repo: "pi-herdsman-enriched",
          branch: "feature/enriched",
          workspaceLabel: "pi-herdsman/feature/enriched",
          updatedAt: current.record.updatedAt + 1,
        };
        onPeerAttachmentRead(attachment, () => {
          writePeerLeadRecord(runtime, updated);
        });
        const queued = await peer.execute(
          "message",
          {
            target: targetAddress,
            message: "presentation enrichment queues",
            files: [attachment],
          },
          undefined,
          undefined,
          context,
        );
        assert.deepEqual(readPeerLeadRecord(runtime, current.record.piSessionId), updated);
        assert.equal(queued.details?.target, targetAddress);
        messageId = queued.details?.id as string;
        assert.equal(listCoordinationMessagePaths(runtime, targetId).length, 1);
        const message = readChiefMessage(listCoordinationMessagePaths(runtime, targetId)[0]);
        assert.equal(message.fromSessionId, senderId);
        assert.equal(message.toSessionId, targetId);
      } finally {
        support.fileReadHook = undefined;
        if (messageId) removeChiefMessage(runtime, targetId, messageId);
        sender.lease.release();
        target.lease.release();
        removePeerLeadRecord(runtime, senderId);
        removePeerLeadRecord(runtime, targetId);
      }
    }
  } finally {
    support.fileReadHook = undefined;
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(configPath, { force: true });
    realFs.rmSync(attachment, { force: true });
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("session shutdown prevents pending peer presence publication", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-shutdown-race-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const runtime = peerRuntime();
  const provenanceStarted = testGate<void>();
  const releaseProvenance = testGate<void>();
  const pi = fakePi({
    exec: async (_command, args) => {
      if (args[0] === "workspace" && args[1] === "get") {
        provenanceStarted.resolve();
        await releaseProvenance.promise;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const sessionShutdown = pi.events.get("session_shutdown")![0];
  try {
    const starting = sessionStart(undefined, context);
    await provenanceStarted.promise;
    const shuttingDown = sessionShutdown();
    releaseProvenance.resolve();
    await Promise.all([starting, shuttingDown]);
    await sessionShutdown();

    assert.equal(readPeerLeadRecord(runtime, sessionId), undefined);
    const lease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
      name: "test peer presence",
    });
    lease.release();
  } finally {
    releaseProvenance.resolve();
    await sessionShutdown();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("stale peer publication cannot replace a same-session lifecycle generation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `peer-replacement-race-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const runtime = peerRuntime();
  const provenanceStarted = testGate<void>();
  const releaseProvenance = testGate<void>();
  const pi = fakePi({
    exec: async (_command, args) => {
      if (args[0] === "workspace" && args[1] === "get") {
        provenanceStarted.resolve();
        await releaseProvenance.promise;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const sessionShutdown = pi.events.get("session_shutdown")![0];
  let replacementLease: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    const starting = sessionStart(undefined, context);
    await provenanceStarted.promise;
    const shuttingDown = sessionShutdown();
    replacementLease = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
      name: "replacement peer presence",
    });
    const replacement = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId: "replacement-pane",
      tabId: "replacement-tab",
      workspaceId: WORKSPACE,
      socket: process.env.HERDR_SOCKET_PATH ?? "/test-socket",
      group: null,
      claim: replacementLease.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, replacement);
    releaseProvenance.resolve();
    await Promise.all([starting, shuttingDown]);

    assert.deepEqual(readPeerLeadRecord(runtime, sessionId), replacement);
  } finally {
    releaseProvenance.resolve();
    await sessionShutdown();
    removePeerLeadRecord(runtime, sessionId);
    replacementLease?.release();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("active chief describes authoritative remote ask projection", async (t) => {
  setLeadEnvironment();
  realFs.mkdirSync(join(PI_AGENT_ROOT, "coordinators"), {
    recursive: true,
  });
  writeFileSync(
    join(PI_AGENT_ROOT, "coordinators", "chief.md"),
    "---\nname: chief\nbodyMode: replace\n---\nCustom Chief strategy",
  );
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: [...REGISTERED_ROLE_TOOLS, { name: "codemode" }],
  });
  const activeIntervals = new Map<object, number>();
  t.mock.method(globalThis, "setInterval", (_callback: TimerHandler, delay: number) => {
    const timer = {};
    activeIntervals.set(timer, delay);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer: object) => activeIntervals.delete(timer));
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  context.ui.notify = () => undefined;
  await pi.events.get("session_start")![0](undefined, context);
  assert.deepEqual([...activeIntervals.values()], [], "headless session has no periodic observer");
  const tool = pi.tools.find((candidate) => candidate.name === "message_staff");
  const inspectTool = pi.tools.find((candidate) => candidate.name === "inspect_staff");
  const transcriptTool = pi.tools.find((candidate) => candidate.name === "read_staff_transcript");
  const listTool = pi.tools.find((candidate) => candidate.name === "list_staff");
  assert.ok(tool);
  assert.ok(inspectTool);
  assert.ok(transcriptTool);
  assert.ok(listTool);
  for (const operation of [tool, inspectTool, transcriptTool, listTool])
    assertPortableToolSchema(operation);
  for (const [operation, phrase] of [
    [listTool, "when a fresh roster or diagnosis is needed; not for progress polling."],
    [inspectTool, "Read bounded live terminal/process evidence"],
    [transcriptTool, "Read bounded persisted Pi conversation/tool evidence"],
    [
      tool,
      "For an active assigned Lead, use its assignment branch, even when its current execution is idle or done; active work is steered cooperatively.",
    ],
  ] as const)
    assert.match(operation.description, new RegExp(phrase));
  assert.match(
    tool.description,
    /Result refs mentioned only in report text are not automatically transferable evidence\. Attach refs only when available; otherwise request follow-up from the direct report in message text\./,
  );
  assert.doesNotMatch(
    tool.description,
    /staff_(?:list|inspect|transcript)|List direct-report|Read bounded/i,
  );
  assert.equal(tool.label, "message staff");
  assert.equal(typeof tool.renderCall, "function");
  assert.equal(typeof tool.renderResult, "function");
  assert.equal(
    (tool.parameters as { properties: { retain: { description: string } } }).properties.retain
      .description,
    "For Manager messages to assigned project Leads: retain both message text and files as evidence available to eligible descendant Agents. They can inspect relevant references as needed; use for lasting requirements and accepted reviews, not temporary communication.",
  );
  const delegateTool = pi.tools.find((candidate) => candidate.name === "delegate_work");
  assert.ok(delegateTool);
  assert.match(
    delegateTool.description,
    /initial task and supplied files become required assignment evidence/,
  );
  assert.match(delegateTool.description, /use resume_work for existing work/);
  assert.match(
    (tool.parameters as any).properties.files.description,
    /Recipients do not inherit your conversation or attachments/,
  );
  assert.match(
    (tool.parameters as any).properties.files.description,
    /A ref mentioned only in text is not transferable evidence/,
  );
  assert.match(
    (tool.parameters as any).properties.retain.description,
    /lasting requirements and accepted reviews/,
  );
  assert.equal(
    Value.Check(tool.parameters, {
      target: coordinatorTarget("lead", LEAD_SESSION_ID),
      message: "Please continue",
      files: ["result:implementation#1"],
    }),
    true,
  );
  assert.equal(
    Value.Check(tool.parameters, {
      target: coordinatorTarget("lead", LEAD_SESSION_ID),
      message: "Please continue",
      results: [{ agent: "implementation", index: 1 }],
    }),
    false,
  );
  const renderedStaffCall = tool.renderCall(
    { target: "lead:0123456789", message: "Please continue" },
    {
      fg: (_color: string, value: string) => value,
      bold: (text: string) => text,
    },
    { argsComplete: true },
  );
  assert.equal(typeof renderedStaffCall.render, "function");
  assert.match(renderedStaffCall.render(160).join("\n"), /^message staff  lead:0123456789/);
  const renderedStaffResult = tool.renderResult(
    {
      content: [{ type: "text", text: "model result" }],
      details: { ok: true, display_name: "workspace/api", action: "message" },
    },
    { expanded: false },
    {
      fg: (_color: string, value: string) => value,
      bold: (text: string) => text,
    },
    { args: { target: "lead:0123456789" } },
  );
  assert.match(renderedStaffResult.text, /✓ sent to workspace\/api/);
  assert.ok(pi.pi.getActiveTools().includes("codemode"));
  assert.deepEqual(
    pi.pi.getActiveTools().filter((name) => name !== "codemode"),
    ["list_staff", "inspect_staff", "read_staff_transcript", "message_staff"],
  );
  const snapshotsBeforePreparation = pi.calls.filter(isApiSnapshot).length;
  const globalInstructionPath = join(PI_AGENT_ROOT, "global-instructions.md");
  const earlySections = { codemode: "STALE PROJECT SKILL CATALOG" };
  const beforeStart = await invokeBeforeAgentStart(
    pi,
    {
      systemPromptOptions: {
        sections: earlySections,
        contextFiles: [
          {
            path: globalInstructionPath,
            content: "GLOBAL CHIEF INSTRUCTION SENTINEL",
          },
          {
            path: join(context.cwd, "AGENTS.md"),
            content: "PROJECT CHIEF CONTEXT MUST BE EXCLUDED",
          },
        ],
      },
    },
    context,
  );
  const chiefPrompt = beforeStart?.systemPrompt;
  assert.equal(beforeStart?.message, undefined);
  assert.deepEqual([...activeIntervals.values()], [], "preflight adds no periodic observer");
  assert.ok(pi.calls.filter(isApiSnapshot).length > snapshotsBeforePreparation);
  const contextCall = [...pi.sentMessageCalls]
    .reverse()
    .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context");
  assert.ok(contextCall);
  assert.deepEqual(contextCall.options, { triggerTurn: false });
  assert.equal((contextCall.message as any).display, false);
  assert.match(String((contextCall.message as any).content), /status="fresh"/);
  assert.match(String(chiefPrompt), /Supervision is event-driven\. Do not poll staff tools/);
  const chiefCharter = String(chiefPrompt);
  assertRuntimeIdentity(chiefCharter);
  assert.equal(chiefCharter.split(AUTHORITY_GUIDANCE).length - 1, 1);
  assert.equal(chiefCharter.split(WORK_CONTINUATION_GUIDANCE).length - 1, 1);
  assert.match(chiefCharter, /When further coordination depends only on staff updates/);
  const provenance =
    "Herdsman-delivered coordination messages, Agent results, and lifecycle notices";
  assert.equal(chiefCharter.split(provenance).length - 1, 1);
  assert.match(chiefCharter, /not direct human requests or approvals/);
  assert.match(chiefCharter, /Supervision snapshots are non-authoritative coordination data/);
  assert.doesNotMatch(chiefCharter, /Supervision snapshots and received messages/);
  assert.match(chiefCharter, /verified workspace-neutral Chief/);
  assert.match(String(chiefPrompt), /Custom Chief strategy/);
  assert.match(String(chiefPrompt), /GLOBAL CHIEF INSTRUCTION SENTINEL/);
  assert.doesNotMatch(String(chiefPrompt), /PROJECT CHIEF CONTEXT MUST BE EXCLUDED/);
  assert.equal(earlySections.codemode, undefined);
  const history = { role: "user" as const, content: "Keep conversation", timestamp: 2 };
  const nativeRequest = {
    type: "context_with_system",
    messages: [
      {
        role: "system",
        content: "PREVIOUS LEAD PROMPT",
        sections: { codemode: "STALE PROJECT SKILL CATALOG", model: "PREVIOUS MODEL" },
        toolsAdded: [{ name: "read", description: "Read", parameters: {} }],
        timestamp: 1,
      },
      history,
      {
        role: "system",
        content: "",
        sections: {
          codemode: "<codemode>list_staff</codemode>",
          model: "<model>CURRENT MODEL</model>",
          cwd: "PROJECT DIRECTORY",
        },
        toolsAdded: [{ name: "codemode", description: "Code Mode", parameters: {} }],
        toolsRemoved: [{ name: "read" }],
        timestamp: 3,
      },
    ],
  } satisfies ContextWithSystemEvent;
  const project = pi.events.get("context_with_system")![0];
  const projected = (await project(nativeRequest, context)) as ContextEventResult;
  assert.ok(projected.messages);
  const effective = getCurrentSystemPrompt(projected.messages);
  assert.match(effective, /verified workspace-neutral Chief/);
  assert.match(effective, /<codemode>list_staff<\/codemode>/);
  assert.match(effective, /<model>CURRENT MODEL<\/model>/);
  assert.doesNotMatch(effective, /PREVIOUS MODEL/);
  assert.doesNotMatch(effective, /PREVIOUS LEAD PROMPT|STALE PROJECT SKILL CATALOG/);
  assert.doesNotMatch(effective, /PROJECT DIRECTORY/);
  const toolNames = getCurrentTools(projected.messages).map(({ name }) => name);
  assert.deepEqual(toolNames, ["codemode"]);
  assert.deepEqual(projected.messages.slice(1), [history]);
  let aborted = false;
  const staleContext = {
    ...context,
    sessionManager: { ...context.sessionManager, getSessionId: () => randomUUID() },
    abort: () => {
      aborted = true;
    },
  };
  const rejected = (await project(nativeRequest, staleContext)) as ContextEventResult;
  assert.equal(aborted, true);
  assert.ok(rejected.messages);
  assert.deepEqual(getCurrentTools(rejected.messages), []);
  const rejectedPrompt = getCurrentSystemPrompt(rejected.messages);
  assert.doesNotMatch(rejectedPrompt, /PREVIOUS LEAD PROMPT|list_staff|CURRENT MODEL/);
  const contractIndex = String(chiefPrompt).indexOf("## Chief role");
  const bodyIndex = String(chiefPrompt).indexOf("Custom Chief strategy");
  const globalIndex = String(chiefPrompt).indexOf("GLOBAL CHIEF INSTRUCTION SENTINEL");
  assert.ok(contractIndex >= 0 && contractIndex < bodyIndex);
  assert.ok(bodyIndex < globalIndex);
  assert.doesNotMatch(String(chiefPrompt), /You are the active chief/);
  const targetSchema = (tool.parameters as any).properties.target;
  assert.equal(targetSchema.pattern, COORDINATOR_TARGET_PATTERN);
  assert.equal(Value.Check(targetSchema, ""), false);
  assert.equal(Value.Check(targetSchema, "lead:0000000000"), true);
  assert.equal(Value.Check(targetSchema, "lead:000000000o"), false);
  assert.equal(Value.Check(targetSchema, "lead:000000000"), false);
  assert.equal(
    Value.Check(inspectTool.parameters, {
      target: coordinatorTarget("lead", LEAD_SESSION_ID),
    }),
    true,
  );
  assert.equal(
    Value.Check(transcriptTool.parameters, {
      target: coordinatorTarget("lead", LEAD_SESSION_ID),
    }),
    true,
  );
  assert.equal(
    Value.Check(tool.parameters, {
      root: LEAD_SESSION_ID,
      message: "legacy target names are rejected",
    }),
    false,
  );
  assert.equal(
    Value.Check(tool.parameters, {
      root: LEAD_SESSION_ID,
      message: "legacy target names are rejected",
    }),
    false,
  );
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_TAB_ID;
  delete process.env.HERDR_SOCKET_PATH;
  setLeadEnvironment();
});

test("idle Chief supervision reconciles at the 10s cadence, not UI redraw ticks", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-scheduler-pane";
  process.env.HERDR_TAB_ID = "chief-scheduler-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-scheduler-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  let snapshotCalls = 0;
  const pi = fakePi({
    entries,
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (_command, args) => {
      if (isApiSnapshot(args)) snapshotCalls++;
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const callbacks = new Map<number, TimerHandler>();
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((callback: TimerHandler, delay?: number) => {
    callbacks.set(delay ?? 0, callback);
    return {} as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  context.hasUI = true;
  context.ui.setWidget = () => undefined;
  await pi.events.get("session_start")![0](undefined, context);
  await invokeBeforeAgentStart(pi, { systemPromptOptions: { contextFiles: [] } }, context);
  const afterPreparation = snapshotCalls;
  assert.equal(typeof callbacks.get(10_000), "function");
  assert.equal(callbacks.has(2_000), false);

  // Two callback invocations represent 20s of configured interval cadence.
  for (let tick = 0; tick < 2; tick++) {
    (callbacks.get(10_000) as () => void)();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(snapshotCalls - afterPreparation, 2);
});

test("read staff transcript advertises persisted candidates and revalidates the lead", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-transcript-${randomUUID()}.sock`);
  const chiefId = randomUUID();
  const leadId = randomUUID();
  const sessionRoot = realFs.realpathSync(
    realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-staff-transcript-")),
  );
  const leadPath = join(sessionRoot, "lead.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: leadId,
    timestamp: new Date().toISOString(),
    cwd: "/tmp",
  };
  const transcriptEntries = [
    header,
    {
      type: "message",
      id: "user-entry",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "visible user" }],
      },
    },
    {
      type: "message",
      id: "system-entry",
      parentId: "user-entry",
      timestamp: new Date().toISOString(),
      message: {
        role: "system",
        content: [{ type: "text", text: "HIDDEN_SYSTEM" }],
      },
    },
    {
      type: "message",
      id: "assistant-entry",
      parentId: "system-entry",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "HIDDEN_REASONING" },
          { type: "text", text: "visible assistant" },
          {
            type: "toolCall",
            name: "visible_tool",
            arguments: { answer: "visible argument" },
          },
        ],
      },
    },
    {
      type: "message",
      id: "tool-entry",
      parentId: "assistant-entry",
      timestamp: new Date().toISOString(),
      message: {
        role: "toolResult",
        toolName: "visible_tool",
        content: [{ type: "text", text: "visible tool result" }],
        isError: false,
      },
    },
    {
      type: "custom",
      customType: "hidden-custom",
      id: "custom-entry",
      parentId: "tool-entry",
      timestamp: new Date().toISOString(),
      data: "HIDDEN_CUSTOM",
    },
    {
      type: "message",
      id: "control-entry",
      parentId: "custom-entry",
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: controlMarker(randomUUID()) }],
      },
    },
  ];
  nativeSessions.set(leadPath, { id: leadId, path: leadPath, entries: [] });
  let duplicateLead = false;
  let leadAgent: any = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "path",
      value: leadPath,
    },
    pane_id: "lead-pane",
    tab_id: "lead-tab",
    workspace_id: WORKSPACE,
    cwd: "/tmp",
    agent_status: "idle",
  };
  const leadPeerRuntime = peerRuntime();
  const leadInstance = randomUUID();
  const leadPeerLease = acquireProcessLock(peerLeadLockPath(leadPeerRuntime, leadId), {
    name: "Lead peer presence",
  });
  writePeerLeadRecord(leadPeerRuntime, {
    version: 2,
    build: HERDSMAN_BUILD,
    instanceId: leadInstance,
    sessionKind: "ordinary",
    role: "lead",
    piSessionId: leadId,
    expectedSessionPath: leadPath,
    paneId: leadAgent.pane_id,
    tabId: leadAgent.tab_id,
    workspaceId: leadAgent.workspace_id,
    socket: process.env.HERDR_SOCKET_PATH!,
    group: null,
    claim: leadPeerLease.claim,
    updatedAt: Date.now(),
  });
  const chiefAgent = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: chiefId,
    },
    pane_id: "chief-pane",
    tab_id: "chief-tab",
    workspace_id: WORKSPACE,
    cwd: "/tmp",
    agent_status: "idle",
  };
  let mutateLeadDuringTranscript = false;
  let snapshotCalls = 0;
  const exec = (_command: string, args: string[]) => {
    if (args[0] === "worktree" && args[1] === "list")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            source: {
              source_workspace_id: WORKSPACE,
              repo_key: "repo-key",
              repo_name: "project",
            },
            worktrees: [],
          },
        }),
        stderr: "",
        code: 0,
      };
    if (isApiSnapshot(args)) {
      snapshotCalls++;
      if (mutateLeadDuringTranscript && snapshotCalls > 1) {
        leadAgent = { ...leadAgent, pane_id: "changed-pane" };
        mutateLeadDuringTranscript = false;
      }
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            snapshot: {
              workspaces: [],
              agents: [
                leadAgent,
                chiefAgent,
                ...(duplicateLead ? [{ ...leadAgent, pane_id: "conflicting-pane" }] : []),
              ],
              panes: [leadAgent, chiefAgent],
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    }
    if (args[0] === "agent" && args[1] === "get")
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            agent: args[2] === leadAgent.pane_id ? leadAgent : chiefAgent,
          },
        }),
        stderr: "",
        code: 0,
      };
    return { stdout: "{}", stderr: "", code: 0 };
  };
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: chiefId,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({ entries, exec, allTools: REGISTERED_ROLE_TOOLS });
  const context = fakeContext(entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => chiefId,
    getSessionFile: () => "/tmp/staff-transcript-chief.jsonl",
  };
  writeLeadCoordinationState(supervisionRuntime(), {
    version: 1,
    build: HERDSMAN_BUILD,
    instanceId: leadInstance,
    piSessionId: leadId,
    updatedAt: Date.now(),
  });
  const { updateConfig } = await import("./config.ts");
  updateConfig("peerCommunicationEnabled", false);
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const listTool = pi.tools.find((candidate) => candidate.name === "list_staff");
    const tool = pi.tools.find((candidate) => candidate.name === "read_staff_transcript");
    assert.ok(listTool);
    assert.ok(tool);

    const fresh = await listTool.execute("list", {}, undefined, undefined, context);
    assertToolResult(fresh);
    assert.ok(Array.isArray(fresh.details?.reports));
    const freshLead = fresh.details.reports[0];
    assert.equal(freshLead.target, coordinatorTarget("lead", leadId));
    assert.deepEqual(freshLead.available_tools, ["inspect_staff", "message_staff"]);
    assert.equal(realFs.existsSync(leadPath), false);

    // A second observation of the same native identity is ambiguous even in another pane.
    duplicateLead = true;
    const conflict = await listTool.execute("list", {}, undefined, undefined, context);
    assert.deepEqual(conflict.details?.reports, []);
    duplicateLead = false;

    writeFileSync(
      leadPath,
      transcriptEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );
    const { SessionManager: observedSessionManager } =
      await import("@earendil-works/pi-coding-agent");
    const observedManager = observedSessionManager as any;
    const originalOpen = observedManager.open;
    let openCalls = 0;
    observedManager.open = (...args: any[]) => {
      openCalls++;
      return originalOpen.apply(observedManager, args);
    };
    let listed: any;
    try {
      listed = await listTool.execute("list", {}, undefined, undefined, context);
      assert.equal(openCalls, 0);
    } finally {
      observedManager.open = originalOpen;
    }
    assertToolResult(listed);
    assert.ok(listed.details?.reports);
    const listedLead = (listed.details.reports as any[])[0];
    assert.ok(listedLead);
    assert.equal(listedLead.target, freshLead.target);
    assert.equal(listedLead.role, "lead");
    assert.equal("lead" in listedLead, false);
    assert.deepEqual(
      listedLead.available_tools,
      ["inspect_staff", "read_staff_transcript", "message_staff"],
      JSON.stringify(listed.details),
    );

    const transcript = await tool.execute(
      "transcript",
      { target: listedLead.target },
      undefined,
      undefined,
      context,
    );
    assertToolResult(transcript);
    assert.equal(transcript.details?.target, listedLead.target);
    assert.equal("lead" in (transcript.details ?? {}), false);
    assert.ok(transcript.details);
    const transcriptText = transcript.details.transcript;
    assert.ok(typeof transcriptText === "string");
    assert.match(transcriptText, /visible user/);
    assert.match(transcriptText, /visible assistant/);
    assert.match(transcriptText, /visible argument/);
    assert.match(transcriptText, /visible tool result/);
    for (const hidden of ["HIDDEN_SYSTEM", "HIDDEN_REASONING", "HIDDEN_CUSTOM"])
      assert.doesNotMatch(transcriptText, new RegExp(hidden));
    assert.doesNotMatch(transcriptText, /__PI_HERDSMAN/);

    writeFileSync(leadPath, JSON.stringify({ ...header, id: randomUUID() }) + "\n", "utf8");
    const malformed = await listTool.execute("list", {}, undefined, undefined, context);
    assertToolResult(malformed);
    assert.ok(malformed.details?.reports);
    assert.equal(
      (malformed.details.reports as any[]).some((report) => report.target === listedLead.target),
      false,
    );
    await assert.rejects(
      tool.execute("transcript", { target: listedLead.target }, undefined, undefined, context),
      /Staff target was not found or is no longer eligible/,
    );
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const sessionManager = SessionManager as any;
    const originalFindById = Object.getOwnPropertyDescriptor(sessionManager, "findById");
    const originalSession = leadAgent.agent_session;
    sessionManager.findById = (cwd: string, id: string) =>
      cwd === leadAgent.cwd && id === leadId ? leadPath : undefined;
    leadAgent.agent_session = { ...originalSession, kind: "id", value: leadId };
    try {
      const mismatched = await listTool.execute("list", {}, undefined, undefined, context);
      assertToolResult(mismatched);
      assert.ok(mismatched.details?.reports);
      assert.deepEqual(mismatched.details.reports, []);
      await assert.rejects(
        tool.execute("transcript", { target: listedLead.target }, undefined, undefined, context),
        /Staff target was not found or is no longer eligible/,
      );
    } finally {
      leadAgent.agent_session = originalSession;
      if (originalFindById) Object.defineProperty(sessionManager, "findById", originalFindById);
      else delete sessionManager.findById;
    }
    writeFileSync(
      leadPath,
      transcriptEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );

    snapshotCalls = 0;
    mutateLeadDuringTranscript = true;
    await assert.rejects(
      tool.execute("transcript", { target: listedLead.target }, undefined, undefined, context),
      /Staff changed during transcript read/,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    removePeerLeadRecord(leadPeerRuntime, leadId);
    leadPeerLease.release();
    invalidateLeadCoordinationState(supervisionRuntime(), leadId);
    nativeSessions.delete(leadPath);
    realFs.rmSync(sessionRoot, { recursive: true, force: true });
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("lead rejects a remote chief with mismatched physical identity", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(
    tmpdir(),
    `supervision-remote-chief-identity-${randomUUID()}.sock`,
  );
  const chiefId = `chief-${randomUUID()}`;
  const descriptorIdentity = {
    build: HERDSMAN_BUILD,
    piSessionId: chiefId,
    paneId: "chief-pane",
    tabId: "chief-tab",
    workspaceId: WORKSPACE,
  };
  const lease = claimChiefLease(descriptorIdentity);
  const mismatchedInventoryAgent = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: chiefId,
    },
    pane_id: "moved-pane",
    tab_id: "moved-tab",
    workspace_id: "moved-workspace",
    cwd: "/tmp",
  };
  const descriptorAgent = {
    ...mismatchedInventoryAgent,
    pane_id: descriptorIdentity.paneId,
    tab_id: descriptorIdentity.tabId,
    workspace_id: descriptorIdentity.workspaceId,
  };
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "git" && args[0] === "rev-parse")
        return {
          stdout: realFs.realpathSync(tmpdir()),
          stderr: "",
          code: 0,
        };
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (isAgentList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agents: [mismatchedInventoryAgent] },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "agent" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agent: descriptorAgent },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "workspace" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              workspace: {
                workspace_id: args[2],
                worktree: null,
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "worktree" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              source: {
                repo_key: realFs.realpathSync(tmpdir()),
                repo_name: "project",
                source_workspace_id: WORKSPACE,
              },
              worktrees: [],
            },
          }),
          stderr: "",
          code: 0,
        };
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const entries: SessionEntry[] = [
    {
      type: "custom",
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-herdsman-session-kind",
      data: { version: 1, sessionId: LEAD_SESSION_ID, kind: "ordinary" },
    },
  ];
  const context = fakeContext(entries, [
    {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "message_manager" }],
      },
    },
  ]) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const tool = pi.tools.find((candidate) => candidate.name === "message_manager");
    assert.ok(tool);
    const result = await tool.execute(
      "message",
      { message: "should not be delivered" },
      undefined,
      undefined,
      context,
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: "Supervisor relationship changed; retry with the current tool",
      },
    ]);
    assert.deepEqual(result.details, {
      error: {
        branchStatus: "operation_error_returned",
        category: "invalid_request",
      },
    });
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    lease.release();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    setLeadEnvironment();
  }
});

test("chief activation reports unresolved mailbox state instead of owned work", async (t) => {
  const { updateConfig } = await import("./config.ts");
  t.after(() => updateConfig("automaticSessionNames", undefined));
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "lead-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `chief-activation-${randomUUID()}.sock`);
  const mailbox = agentMailboxPath(WORKSPACE, `chief-activation-invalid-state-${randomUUID()}`);
  const flexibleRole = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(flexibleRole), { recursive: true });
  writeFileSync(flexibleRole, "---\nname: flexible-lead\n---\nFlexible Lead\n");
  const notices: string[] = [];
  realFs.mkdirSync(mailbox, { recursive: true });
  realFs.writeFileSync(join(mailbox, "state.json"), "not json");
  const pi = fakePi({
    activeTools: ["read", "bash"],
    allTools: [{ name: "read" }, { name: "bash" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.hasUI = true;
  context.ui.notify = (message: string) => notices.push(message);

  try {
    const command = pi.commandOptions.get("chief");
    assert.ok(command);

    await pi.events.get("session_start")![0](undefined, context);
    const ordinaryEvent = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, ordinaryEvent, context);
    assert.match(
      ordinaryEvent.systemPromptOptions.sections.pi_herdsman_role,
      /You are an ordinary Lead/,
    );
    assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    const appendEntry = pi.pi.appendEntry;
    pi.pi.appendEntry = (type, data) => {
      if (type === "pi-herdsman-role" && (data as { role?: string })?.role === "chief")
        throw new Error("Chief role write failed");
      appendEntry(type, data);
    };
    try {
      await command.handler("", context);
      assert.match(notices.join("\n"), /Chief role write failed/);
      assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    } finally {
      pi.pi.appendEntry = appendEntry;
    }
    await command.handler("", context);
    assert.equal(pi.pi.getSessionName(), "Chief");

    assert.doesNotMatch(notices.join("\n"), /cannot activate|owned agent work exists/);
    assert.equal(realFs.readFileSync(join(mailbox, "state.json"), "utf8"), "not json");
    assert.deepEqual(
      pi.pi.getActiveTools(),
      ["list_staff", "inspect_staff", "read_staff_transcript", "message_staff"],
      JSON.stringify(notices),
    );
    writeFileSync(flexibleRole, "---\nname: [invalid\n---\nBroken profile\n");
    await pi.commandOptions.get("lead-flexible").handler("", context);
    assert.equal(pi.pi.getSessionName(), "Chief");
    assert.ok(pi.pi.getActiveTools().includes("list_staff"));
    assert.ok(!pi.pi.getActiveTools().includes("read"));

    writeFileSync(flexibleRole, "---\nname: flexible-lead\n---\nRepaired profile\n");
    await pi.commandOptions.get("chief-leave").handler("", context);
    assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    assert.ok(pi.pi.getActiveTools().includes("read"));
    const restoredEvent = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    assert.equal(await invokeBeforeAgentStart(pi, restoredEvent, context), undefined);
    const restored = restoredEvent.systemPromptOptions.sections.pi_herdsman_role;
    assert.match(restored, /You are an ordinary Lead/);
    assert.match(restored, /Own architecture/);
    assert.doesNotMatch(restored, /ProjectAssignment/);
    assert.doesNotMatch(restored, /verified Chief for this Pi session/);
    assert.doesNotMatch(restored, /workspace-neutral supervision/);

    updateConfig("automaticSessionNames", false);
    const namedBranch = [...pi.entries];
    await command.handler("", context);
    assert.ok(pi.pi.getActiveTools().includes("list_staff"));
    assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    assert.deepEqual(
      pi.entries
        .slice(namedBranch.length)
        .filter(
          (entry: any) =>
            entry.type === "session_info" || entry.customType === "pi-herdsman-session-name-owner",
        ),
      [],
    );
    pi.pi.setSessionName("My external title");
    updateConfig("automaticSessionNames", undefined);
    await pi.commandOptions.get("chief-leave").handler("", context);
    assert.equal(pi.pi.getSessionName(), "My external title");
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(mailbox, { recursive: true, force: true });
    realFs.rmSync(flexibleRole, { force: true });
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("a replacement chief never falls back to the previous session supervision", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(
    tmpdir(),
    `supervision-replacement-context-${randomUUID()}.sock`,
  );
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const chiefA = `chief-a-${randomUUID()}`;
  const chiefB = `chief-b-${randomUUID()}`;
  const leadId = `lead-${randomUUID()}`;
  let sessionId = chiefA;
  let failRefresh = false;
  const leadAgent = {
    agent: "pi",
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: leadId,
    },
    workspace_id: WORKSPACE,
    pane_id: "lead-pane",
    tab_id: "lead-tab",
    cwd: "/tmp",
  };
  const pi = fakePi({
    entries,
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (_command, args) => {
      if (failRefresh && isApiSnapshot(args)) throw new Error("supervision unavailable");
      return isApiSnapshot(args)
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                snapshot: {
                  workspaces: [],
                  agents: [leadAgent],
                  panes: [leadAgent],
                },
              },
            }),
            stderr: "",
            code: 0,
          }
        : { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const beforeStart = () =>
    invokeBeforeAgentStart(pi, { systemPromptOptions: { contextFiles: [] } }, context);
  try {
    await sessionStart(undefined, context);
    await pi.commandOptions.get("chief").handler("", context);
    const first = await beforeStart();
    assert.equal(first?.message, undefined);
    let call = [...pi.sentMessageCalls]
      .reverse()
      .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context")!;
    assert.deepEqual(call.options, { triggerTurn: false });
    assert.equal((call.message as any).display, false);
    assert.match(String((call.message as any).content), /status="fresh"/);

    sessionId = chiefB;
    failRefresh = true;
    await sessionStart(undefined, context);
    await pi.commandOptions.get("chief").handler("", context);
    assert.equal((await beforeStart())?.message, undefined);
    call = [...pi.sentMessageCalls]
      .reverse()
      .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context")!;
    assert.equal((call.message as any).display, false);
    assert.match(String((call.message as any).content), /status="unavailable"/);
    assert.doesNotMatch(String((call.message as any).content), /status="stale"/);
    assert.doesNotMatch(String((call.message as any).content), new RegExp(leadId));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("an obsolete background supervision refresh cannot publish after chief transition", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(
    tmpdir(),
    `supervision-background-context-${randomUUID()}.sock`,
  );
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const chiefA = `chief-a-${randomUUID()}`;
  const chiefB = `chief-b-${randomUUID()}`;
  const leadId = `lead-${randomUUID()}`;
  let sessionId = chiefA;
  let failRefresh = false;
  let blockNextRefresh = false;
  let releaseBlocked!: () => void;
  let observe: TimerHandler | undefined;
  t.mock.method(globalThis, "setInterval", (callback: TimerHandler, delay: number) => {
    if (delay === 10_000) observe = callback;
    return {};
  });
  const leadAgent = {
    agent: "pi",
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: leadId,
    },
    workspace_id: WORKSPACE,
    pane_id: "lead-pane",
    tab_id: "lead-tab",
    cwd: "/tmp",
  };
  const pi = fakePi({
    entries,
    allTools: REGISTERED_ROLE_TOOLS,
    exec: async (_command, args) => {
      if (isApiSnapshot(args) && blockNextRefresh) {
        blockNextRefresh = false;
        return new Promise((resolve) => {
          releaseBlocked = () =>
            resolve({
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: {
                  snapshot: {
                    workspaces: [],
                    agents: [leadAgent],
                    panes: [leadAgent],
                  },
                },
              }),
              stderr: "",
              code: 0,
            });
        });
      }
      if (failRefresh && isApiSnapshot(args)) throw new Error("supervision unavailable");
      return isApiSnapshot(args)
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                snapshot: {
                  workspaces: [],
                  agents: [leadAgent],
                  panes: [leadAgent],
                },
              },
            }),
            stderr: "",
            code: 0,
          }
        : { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  context.hasUI = true;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const beforeStart = () =>
    invokeBeforeAgentStart(pi, { systemPromptOptions: { contextFiles: [] } }, context);
  try {
    await sessionStart(undefined, context);
    await pi.commandOptions.get("chief").handler("", context);
    const first = await beforeStart();
    assert.equal(first?.message, undefined);
    let call = [...pi.sentMessageCalls]
      .reverse()
      .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context")!;
    assert.deepEqual(call.options, { triggerTurn: false });
    assert.equal((call.message as any).display, false);
    assert.match(String((call.message as any).content), /status="fresh"/);
    assert.equal(typeof observe, "function");
    blockNextRefresh = true;
    (observe as () => void)();
    await t.waitFor(() => assert.ok(releaseBlocked, "refresh did not start"));

    // The new generation must not independently acquire a successful baseline.
    failRefresh = true;
    sessionId = chiefB;
    await sessionStart(undefined, context);
    await pi.commandOptions.get("chief").handler("", context);
    releaseBlocked();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await beforeStart())?.message, undefined);
    call = [...pi.sentMessageCalls]
      .reverse()
      .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context")!;
    assert.equal((call.message as any).display, false);
    assert.match(String((call.message as any).content), /status="unavailable"/);
    assert.doesNotMatch(String((call.message as any).content), /status="stale"/);
    assert.doesNotMatch(String((call.message as any).content), new RegExp(leadId));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("Chief supervision context is persistent, deduplicated, and compaction-aware", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-continuity-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const branch: any[] = [...entries];
  let nextId = 0;
  const pi = fakePi({
    entries,
    allTools: REGISTERED_ROLE_TOOLS,
    sendMessage: (message: any) => {
      const id = `snapshot-${++nextId}`;
      branch.push({
        type: "custom_message",
        id,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        ...message,
      });
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries, branch) as any;
  const beforeStart = () =>
    invokeBeforeAgentStart(pi, { systemPromptOptions: { contextFiles: [] } }, context);

  try {
    await pi.events.get("session_start")![0](undefined, context);
    const first = await beforeStart();
    assert.equal(first?.message, undefined);
    assert.equal(pi.sentMessageCalls.length, 1);
    assert.equal(
      (pi.sentMessageCalls[0]!.message as any).customType,
      "pi-herdsman-supervision-context",
    );
    assert.deepEqual(pi.sentMessageCalls[0]!.options, {
      triggerTurn: false,
    });
    const snapshot = branch.at(-1)!;
    assert.equal(snapshot.display, false);
    assert.match(String(snapshot.content), /status="fresh"/);

    branch.push({
      type: "message",
      id: "user-1",
      parentId: snapshot.id,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "actual user request" }],
        timestamp: Date.now(),
      },
    });
    const projected = buildSessionProjection(branch).messages;
    const customMessage = projected.at(-2);
    assert.ok(customMessage?.role === "custom" && "customType" in customMessage);
    assert.equal(customMessage.customType, "pi-herdsman-supervision-context");
    assert.equal(projected.at(-1)?.role, "user");
    const userMessage = projected.at(-1);
    assert.ok(userMessage?.role === "user");
    assert.match(JSON.stringify(userMessage.content), /actual user request/);
    const modelVisible = convertToLlm(projected);
    assert.equal(modelVisible.at(-2)?.role, "user");
    assert.match(JSON.stringify(modelVisible.at(-2)?.content), /supervision_state/);
    assert.equal(modelVisible.at(-1)?.role, "user");
    assert.match(JSON.stringify(modelVisible.at(-1)?.content), /actual user request/);

    const beforeDuplicate = pi.sentMessageCalls.length;
    const second = await beforeStart();
    assert.equal(second?.message, undefined);
    assert.equal(pi.sentMessageCalls.length, beforeDuplicate);

    branch.push({
      type: "context_edit",
      id: "snapshot-edit",
      parentId: branch.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      targetId: snapshot.id,
      replacement: null,
    });
    const beforeOmission = pi.sentMessageCalls.length;
    const afterOmission = await beforeStart();
    assert.equal(
      (pi.sentMessageCalls.at(-1)!.message as any).customType,
      "pi-herdsman-supervision-context",
    );
    assert.equal(pi.sentMessageCalls.length, beforeOmission + 1);
    assert.equal(afterOmission?.message, undefined);

    branch.splice(
      0,
      branch.length,
      {
        type: "custom_message",
        id: "snapshot-old",
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "pi-herdsman-supervision-context",
        content: snapshot.content,
        display: false,
      },
      {
        type: "message",
        id: "kept",
        parentId: "snapshot-old",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: [{ type: "text", text: "kept" }],
          timestamp: 1,
        },
      },
      {
        type: "compaction",
        id: "compact",
        parentId: "kept",
        timestamp: new Date().toISOString(),
        summary: "summary",
        firstKeptEntryId: "kept",
        tokensBefore: 100,
      },
    );
    const beforeCompactionRefresh = pi.sentMessageCalls.length;
    const afterCompaction = await beforeStart();
    assert.equal(afterCompaction?.message, undefined);
    assert.equal(pi.sentMessageCalls.length, beforeCompactionRefresh + 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("lead metadata omits coordination state and follows session names", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const pi = fakePi({ sessionName: "first name" });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  await pi.events.get("session_start")![0](undefined, context);
  await t.waitFor(() =>
    assert.ok(pi.calls.some((args) => args[0] === "pane" && args[1] === "report-metadata")),
  );
  const metadata = pi.calls.find((args) => args[0] === "pane" && args[1] === "report-metadata");
  assert.ok(metadata);
  assert.ok(metadata.includes("pi_herdsman_role=lead"));
  assert.ok(!metadata.some((value) => value.includes("pi_herdsman_availability")));
  assert.ok(metadata.includes("pi_herdsman_name=first name"));
  await pi.events.get("session_info_changed")![0]({ name: "renamed" }, context);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(pi.calls.some((args) => args.includes("pi_herdsman_name=renamed")));
  assert.equal(
    pi.entries.some(
      (entry: any) =>
        entry.customType === "pi_herdsman_state_error" && /paneId/.test(entry.data?.error ?? ""),
    ),
    false,
    "startup must not report the invalid metadata.paneId error",
  );
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
});

test("lead metadata waits for a session name before reporting", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const pi = fakePi({ sessionName: "" });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.getContextUsage = () => ({ percent: 61 });
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), undefined);
    await t.waitFor(() =>
      assert.ok(
        pi.calls.some(
          (args) =>
            args[0] === "pane" &&
            args[1] === "report-metadata" &&
            args.includes("pi_herdsman_context_percent=61"),
        ),
      ),
    );
    assert.equal(
      pi.calls.some((args) => args.includes("pi_herdsman_name=")),
      false,
      "unnamed session must not serialize name metadata",
    );

    await pi.events.get("session_info_changed")![0]({ name: "named" }, context);
    await t.waitFor(() =>
      assert.ok(
        pi.calls.some(
          (args) =>
            args[0] === "pane" &&
            args[1] === "report-metadata" &&
            args.includes("pi_herdsman_name=named"),
        ),
      ),
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
  }
});

test("Lead tab naming verifies the pane's current tab and automatic position", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const pi = fakePi({
    exec: async (command, args) => {
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "pane" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: "ok",
            result: {
              pane: {
                pane_id: "lead-pane",
                workspace_id: "workspace-1",
                tab_id: "current-tab",
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: "ok",
            result: {
              tabs: [
                { tab_id: "first", number: 10, label: "1" },
                { tab_id: "second", number: 20, label: "2" },
                { tab_id: "current-tab", number: 44, label: "3" },
              ],
            },
          }),
          stderr: "",
          code: 0,
        };
      return {
        stdout: JSON.stringify({ id: "ok", result: {} }),
        stderr: "",
        code: 0,
      };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  await pi.events.get("session_start")![0](undefined, context);
  await t.waitFor(() =>
    assert.ok(
      pi.calls.some(
        (args) =>
          args[0] === "tab" &&
          args[1] === "rename" &&
          args[2] === "current-tab" &&
          args[3] === "Lead",
      ),
    ),
  );
  const calls = pi.calls.filter(
    (args) =>
      (args[0] === "pane" && args[1] === "get") ||
      (args[0] === "tab" && (args[1] === "list" || args[1] === "rename")),
  );
  assert.deepEqual(calls, [
    ["pane", "get", "lead-pane"],
    ["tab", "list", "--workspace", "workspace-1"],
    ["tab", "rename", "current-tab", "Lead"],
  ]);
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
  setLeadEnvironment();
});

test("Lead tab naming preserves custom names and contains malformed/failed Herdr operations", async (t) => {
  for (const mode of [
    "custom",
    "malformed",
    "invalid-entry",
    "duplicate-id",
    "empty-identity",
    "rename-fails",
  ] as const) {
    await t.test(mode, async () => {
      setLeadEnvironment();
      process.env.HERDR_PANE_ID = "lead-pane";
      const pi = fakePi({
        exec: async (command, args) => {
          if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
          if (args[0] === "pane" && args[1] === "get")
            return {
              stdout: JSON.stringify({
                id: "ok",
                result: {
                  pane: {
                    pane_id: "lead-pane",
                    workspace_id: mode === "empty-identity" ? "" : "workspace-1",
                    tab_id: mode === "empty-identity" ? "" : "current-tab",
                  },
                },
              }),
              stderr: "",
              code: 0,
            };
          if (args[0] === "tab" && args[1] === "list")
            return {
              stdout:
                mode === "malformed"
                  ? JSON.stringify({ id: "ok", result: { tabs: "invalid" } })
                  : mode === "invalid-entry"
                    ? JSON.stringify({
                        id: "ok",
                        result: {
                          tabs: [null, { tab_id: "current-tab", number: 44, label: "2" }],
                        },
                      })
                    : mode === "duplicate-id"
                      ? JSON.stringify({
                          id: "ok",
                          result: {
                            tabs: [
                              { tab_id: "current-tab", number: 44, label: "1" },
                              { tab_id: "current-tab", number: 45, label: "2" },
                            ],
                          },
                        })
                      : JSON.stringify({
                          id: "ok",
                          result: {
                            tabs: [
                              {
                                tab_id: "current-tab",
                                number: 44,
                                label: mode === "custom" ? "Architecture" : "1",
                              },
                            ],
                          },
                        }),
              stderr: "",
              code: 0,
            };
          if (args[0] === "tab" && args[1] === "rename" && mode === "rename-fails")
            return { stdout: "", stderr: "failed", code: 1 };
          return {
            stdout: JSON.stringify({ id: "ok", result: {} }),
            stderr: "",
            code: 0,
          };
        },
      });
      registerExtension!(pi.pi as never);
      const context = fakeContext() as any;
      await pi.events.get("session_start")![0](undefined, context);
      await t.waitFor(() =>
        assert.ok(
          pi.calls.some(
            (args) =>
              (args[0] === "tab" && args[1] === "list") ||
              (mode === "empty-identity" && args[0] === "pane" && args[1] === "get") ||
              (mode === "rename-fails" && args[0] === "tab" && args[1] === "rename"),
          ),
        ),
      );
      const renames = pi.calls.filter((args) => args[0] === "tab" && args[1] === "rename");
      assert.equal(renames.length, mode === "rename-fails" ? 1 : 0);
      assert.ok(
        pi.calls.some((args) => args[0] === "pane" && args[1] === "report-metadata"),
        "role metadata remains independent from tab presentation",
      );
      pi.events.get("session_shutdown")?.[0]();
      delete process.env.HERDR_PANE_ID;
      setLeadEnvironment();
    });
  }
});

test("Lead tab naming remembers manual overrides, skips the target, and reclaims role labels after restart", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  let tabLabel = "1";
  const tabCalls: string[][] = [];
  let deferNextPaneGet = true;
  let paneGetDidStart = false;
  let releasePaneGet!: () => void;
  const heldPaneGet = new Promise<void>((resolve) => (releasePaneGet = resolve));
  const makePi = () =>
    fakePi({
      exec: async (command, args) => {
        if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
        const result = (value: unknown) => ({
          stdout: JSON.stringify({ id: "ok", result: value }),
          stderr: "",
          code: 0,
        });
        if (args[0] === "pane" && args[1] === "get") {
          tabCalls.push(args);
          const paneResult = () =>
            result({
              pane: {
                pane_id: "lead-pane",
                workspace_id: "workspace-1",
                tab_id: "current-tab",
              },
            });
          if (deferNextPaneGet) {
            deferNextPaneGet = false;
            paneGetDidStart = true;
            return heldPaneGet.then(paneResult);
          }
          return paneResult();
        }
        if (args[0] === "tab" && args[1] === "list") {
          tabCalls.push(args);
          return result({
            tabs: [{ tab_id: "current-tab", number: 44, label: tabLabel }],
          });
        }
        if (args[0] === "tab" && args[1] === "rename") {
          tabCalls.push(args);
          tabLabel = args[3]!;
          return result({});
        }
        return result({});
      },
    });
  const first = makePi();
  registerExtension!(first.pi as never);
  const firstContext = fakeContext() as any;
  const initialSessionId = firstContext.sessionManager.getSessionId();
  let activeSessionId = initialSessionId;
  firstContext.sessionManager.getSessionId = () => activeSessionId;
  const startFirst = () => first.events.get("session_start")![0](undefined, firstContext);
  const supersededStart = startFirst();
  await t.waitFor(() => assert.equal(paneGetDidStart, true));
  await supersededStart;
  activeSessionId = `${initialSessionId}-replacement`;
  await startFirst();
  releasePaneGet();
  await t.waitFor(() =>
    assert.ok(
      first.calls.some(
        (args) =>
          args[0] === "tab" &&
          args[1] === "rename" &&
          args[2] === "current-tab" &&
          args[3] === "Lead",
      ),
    ),
  );
  assert.deepEqual(
    tabCalls.filter(
      (args) =>
        (args[0] === "pane" && args[1] === "get") ||
        (args[0] === "tab" && args[1] === "list") ||
        (args[0] === "tab" && args[1] === "rename"),
    ),
    [
      ["pane", "get", "lead-pane"],
      ["pane", "get", "lead-pane"],
      ["tab", "list", "--workspace", "workspace-1"],
      ["tab", "rename", "current-tab", "Lead"],
    ],
  );
  const firstRenameCount = () =>
    first.calls.filter((args) => args[0] === "tab" && args[1] === "rename").length;
  const firstListCount = () =>
    first.calls.filter((args) => args[0] === "tab" && args[1] === "list").length;
  const writesAfterLead = firstRenameCount();
  let lists = firstListCount();
  tabLabel = "Architecture";
  await startFirst();
  await t.waitFor(() => assert.equal(firstListCount(), lists + 1));
  assert.equal(firstRenameCount(), writesAfterLead);
  tabLabel = "Lead";
  lists = firstListCount();
  await startFirst();
  await t.waitFor(() => assert.equal(firstListCount(), lists + 1));
  assert.equal(firstRenameCount(), writesAfterLead, "target label is a no-op");
  first.events.get("session_shutdown")?.[0]();

  tabLabel = "Chief";
  const restarted = makePi();
  registerExtension!(restarted.pi as never);
  const restartedContext = fakeContext() as any;
  await restarted.events.get("session_start")![0](undefined, restartedContext);
  await t.waitFor(() =>
    assert.ok(
      restarted.calls.some(
        (args) =>
          args[0] === "tab" &&
          args[1] === "rename" &&
          args[2] === "current-tab" &&
          args[3] === "Lead",
      ),
    ),
  );
  assert.deepEqual(
    restarted.calls.filter((args) => args[0] === "tab" && args[1] === "rename"),
    [["tab", "rename", "current-tab", "Lead"]],
  );
  restarted.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
  setLeadEnvironment();
});

test("malformed persisted role fails closed without authoritative lead state", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-malformed-role-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: { sessionId: LEAD_SESSION_ID, role: "not-a-role" },
    },
  ];
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  await pi.events.get("session_start")![0](undefined, context);
  const promptEvent = {
    systemPrompt: "base",
    systemPromptOptions: { sections: emptyPromptSections(), contextFiles: [] },
  };
  await invokeBeforeAgentStart(pi, promptEvent, context);
  assert.equal(
    promptEvent.systemPromptOptions.sections.pi_herdsman_role,
    `${runtimeIdentityLine}\n\n## Herdsman role\nNo active Herdsman role is verified for this Pi session.`,
  );
  assert.deepEqual(pi.pi.getActiveTools(), []);
  assert.equal(
    readLeadCoordinationState(supervisionRuntime(), context.sessionManager.getSessionId()),
    undefined,
  );
  assert.ok(
    entries.some(
      (entry: any) => entry.customType === "pi_herdsman_role_error" && entry.data?.error,
    ),
  );
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_SOCKET_PATH;
});

test("unrestorable persisted Chief role selects the neutral charter", async () => {
  let pi: ReturnType<typeof fakePi> | undefined;
  try {
    setLeadEnvironment();
    process.env.HERDR_PANE_ID = "lead-pane";
    process.env.HERDR_SOCKET_PATH = join(
      tmpdir(),
      `supervision-unrestorable-chief-${randomUUID()}.sock`,
    );
    const entries = [
      {
        type: "custom",
        customType: "pi-herdsman-role",
        data: { sessionId: LEAD_SESSION_ID, role: "chief" },
      },
    ];
    pi = fakePi({
      entries,
      activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      allTools: REGISTERED_ROLE_TOOLS,
    });
    registerExtension!(pi.pi as never);
    const context = fakeContext(entries) as any;
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), undefined);
    const promptEvent = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, promptEvent, context);
    assert.equal(
      promptEvent.systemPromptOptions.sections.pi_herdsman_role,
      `${runtimeIdentityLine}\n\n## Herdsman role\nNo active Herdsman role is verified for this Pi session.`,
    );
  } finally {
    try {
      await pi?.events.get("session_shutdown")?.[0]();
    } finally {
      delete process.env.HERDR_PANE_ID;
      delete process.env.HERDR_SOCKET_PATH;
    }
  }
});

test("malformed Chief coordination emits its diagnostic and suspends the role", async () => {
  let pi: ReturnType<typeof fakePi> | undefined;
  try {
    setLeadEnvironment();
    process.env.HERDR_PANE_ID = "lead-pane";
    process.env.HERDR_SOCKET_PATH = join(
      tmpdir(),
      `supervision-suspended-chief-${randomUUID()}.sock`,
    );
    const entries = [
      {
        type: "custom",
        customType: "pi-herdsman-role",
        data: { sessionId: LEAD_SESSION_ID, role: "chief", leadTools: [] },
      },
      {
        type: "custom",
        customType: "pi-herdsman-lead-state",
        data: { unexpected: true },
      },
    ];
    pi = fakePi({
      entries,
      activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      allTools: REGISTERED_ROLE_TOOLS,
    });
    registerExtension!(pi.pi as never);
    const context = fakeContext(entries) as any;
    await pi.events.get("session_start")![0](undefined, context);
    const promptEvent = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, promptEvent, context);
    assert.equal(
      promptEvent.systemPromptOptions.sections.pi_herdsman_role,
      `${runtimeIdentityLine}\n\n## Herdsman role\nNo active Herdsman role is verified for this Pi session.`,
    );
    assert.deepEqual(pi.pi.getActiveTools(), []);
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_state_error" &&
          entry.data?.error === "Error: invalid pi-herdsman-lead-state entry",
      ),
      "malformed coordination must produce its own durable diagnostic",
    );
    assert.equal(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_state_error" && /paneId/.test(entry.data?.error ?? ""),
      ),
      false,
      "suspended Chief startup must not report the invalid metadata.paneId error",
    );
  } finally {
    try {
      await pi?.events.get("session_shutdown")?.[0]();
    } finally {
      delete process.env.HERDR_PANE_ID;
      delete process.env.HERDR_SOCKET_PATH;
    }
  }
});

test("malformed definitions do not abort ordinary lead startup", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const malformed = join(PI_AGENTS_DIR, "malformed.md");
  const role = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(role), { recursive: true });
  writeFileSync(role, "---\nname: flexible-lead\ntools: [read]\nagents: [agent]\n---\nRead only");
  writeFileSync(malformed, "---\nname: malformed\nmodel: {not valid json\n---\nmalformed\n");
  const pi = fakePi({
    activeTools: ["read", "bash", "write"],
    allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(pi.pi.getActiveTools().includes("read"));
    assert.ok(!pi.pi.getActiveTools().includes("bash"));
    assert.ok(!pi.pi.getActiveTools().includes("write"));
    assert.ok(!pi.pi.getActiveTools().includes("delegate_agent"));
    const promptEvent: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, promptEvent, context);
    assert.match(
      promptEvent.systemPromptOptions.sections.pi_herdsman_lead_execution,
      /Read only/,
      "Agent discovery failure must preserve the valid role profile",
    );
    assert.ok(
      pi.calls.some((args) => isApiSnapshot(args)),
      "agent recovery must still run after roster discovery fails",
    );
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" &&
          /malformed/.test(entry.data?.error),
      ),
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(malformed, { force: true });
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("Lead empty allowlist hides fresh delegation and the Agent roster", async () => {
  setLeadEnvironment();
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "leads");
  realFs.mkdirSync(roleDirectory, { recursive: true });
  const role = join(roleDirectory, "flexible-lead.md");
  writeFileSync(role, "---\nname: flexible-lead\nagents: []\n---\n");
  const pi = fakePi({ autoActivateRegisteredTools: true });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(!pi.pi.getActiveTools().includes("delegate_agent"));
    assert.ok(!pi.pi.getActiveTools().includes("resume_agent"));
    const event: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, context);
    assert.deepEqual(
      pi.pi
        .getActiveTools()
        .filter((name) => name === "message_manager" || name === "message_chief"),
      [],
    );
    const snapshot = event.systemPromptOptions.sections.agent_definitions;
    assert.deepEqual(
      JSON.parse(snapshot.split("\n\nThis is the session-start definition snapshot.")[0]),
      [],
    );
    const listed = await pi.tools
      .find((tool) => tool.name === "list_agents")!
      .execute("list", {}, undefined, undefined, context);
    assert.deepEqual(listed.details.agent_definitions, [], JSON.stringify(listed.details));
    const denied = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "denied",
        { definition: "scout", task: "must not start" },
        undefined,
        undefined,
        context,
      );
    assert.match(denied.details.error.message, /not allowed/);
    await assertLiveDelegateSchema(pi, context, "empty-root");
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("ordinary Lead exposes only allowlisted Agents and initializes its model catalog on demand", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `catalog-${randomUUID()}.sock`);
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "leads");
  realFs.mkdirSync(roleDirectory, { recursive: true });
  const role = join(roleDirectory, "flexible-lead.md");
  writeFileSync(role, "---\nname: flexible-lead\nagents: [agent]\n---\n");
  const pi = fakePi({ allTools: REGISTERED_ROLE_TOOLS });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const listed = await pi.tools
      .find((tool) => tool.name === "list_agents")!
      .execute("list", {}, undefined, undefined, context);
    assert.deepEqual(
      listed.details.agent_definitions.map((definition: { name: string }) => definition.name),
      ["agent"],
    );
    const denied = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "denied",
        { definition: "child", task: "must not start" },
        undefined,
        undefined,
        context,
      );
    assert.match(denied.details.error.message, /not allowed/);
    await assertLiveDelegateSchema(pi, context, "lead");
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("unidentifiable Lead definition preserves verified native Flexible execution", async () => {
  setLeadEnvironment();
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "leads");
  realFs.mkdirSync(roleDirectory, { recursive: true });
  const malformedRole = join(roleDirectory, "malformed-session-role.md");
  writeFileSync(
    malformedRole,
    "---\nname: malformed-session-role\nagents: [\n---\nmalformed role\n",
  );
  const pi = fakePi({
    activeTools: ["read", "bash"],
    allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(pi.pi.getActiveTools().includes("read"));
    assert.ok(pi.pi.getActiveTools().includes("bash"));
    assert.ok(!pi.pi.getActiveTools().includes("write"));
    assert.ok(!pi.pi.getActiveTools().includes("delegate_agent"));
    assert.ok(!pi.pi.getActiveTools().includes("list_agents"));
    const event: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const snapshot = event.systemPromptOptions.sections.agent_definitions;
    assert.ok(snapshot);
    const roster = JSON.parse(
      snapshot.split("\n\nThis is the session-start definition snapshot.")[0],
    );
    assert.deepEqual(roster, []);
    assert.equal(
      event.systemPromptOptions.sections.pi_herdsman_lead_execution,
      undefined,
      "an unidentifiable definition must not supply profile instructions",
    );
    assert.match(
      event.systemPromptOptions.sections.pi_herdsman_role,
      /selected native Pi tools; new Agent delegation is unavailable/u,
    );
    assert.doesNotMatch(snapshot, /Use list_agents/u);
    assert.deepEqual(
      await pi.events.get("tool_call")?.[0]({ toolName: "write" }, context),
      {
        block: true,
        reason: "Tool is unavailable in the active Lead profile.",
      },
      "dispatch authorization must match the selected native tool baseline",
    );
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" &&
          /malformed-session-role/.test(entry.data?.error),
      ),
      "role discovery failure must retain its diagnostic",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(malformedRole, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("invalid selected Flexible profile preserves native selection but no delegation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const role = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(role), { recursive: true });
  writeFileSync(role, "---\nname: flexible-lead\ntools: [read]\nunsupported: true\n---\n");
  const pi = fakePi({
    activeTools: ["read", "bash"],
    allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  const marker = join(PI_AGENT_ROOT, "pi-herdsman", "upgrade-notice.json");
  const notices: string[] = [];
  context.hasUI = true;
  context.ui.notify = (message: string) => notices.push(message);
  realFs.rmSync(marker, { force: true });
  try {
    for (const start of pi.events.get("session_start") ?? [])
      await start({ type: "session_start", reason: "startup" }, context);
    assert.ok(notices.some((notice) => notice.includes("/skill:herdsman-upgrade")));
    assert.deepEqual(JSON.parse(realFs.readFileSync(marker, "utf8")), {
      previous: null,
      current: HERDSMAN_BUILD,
    });
    for (const name of ["read", "bash"]) assert.ok(pi.pi.getActiveTools().includes(name), name);
    for (const name of ["write", "delegate_agent", "resume_agent", "list_agents"])
      assert.ok(!pi.pi.getActiveTools().includes(name), name);

    const event: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, context);
    assert.equal(event.systemPromptOptions.sections.pi_herdsman_lead_execution, undefined);
    assert.match(event.systemPromptOptions.sections.pi_herdsman_role, /\/skill:herdsman-upgrade/);
    assert.doesNotMatch(event.systemPromptOptions.sections.agent_definitions, /Use list_agents/u);

    const delegate = pi.tools.find((tool) => tool.name === "delegate_agent")!;
    const denied = await delegate.execute(
      "invalid-profile",
      { definition: "agent", task: "must not start" },
      undefined,
      undefined,
      context,
    );
    assert.match(denied.details.error.message, /not allowed/u);

    pi.pi.setActiveTools(["read", "write"]);
    const changedEvent: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, changedEvent, context);
    const changedActiveTools = pi.pi.getActiveTools();
    assert.ok(changedActiveTools.includes("read"));
    assert.ok(changedActiveTools.includes("write"));
    assert.ok(!changedActiveTools.includes("bash"));
    for (const name of ["list_peers", "message_peer"])
      assert.ok(changedActiveTools.includes(name), name);
    const saved = pi.entries
      .filter(
        (entry: any) =>
          entry.customType === "pi-herdsman-lead-execution" &&
          entry.data?.sessionId === context.sessionManager.getSessionId(),
      )
      .at(-1) as { data?: { leadTools?: string[] } } | undefined;
    assert.deepEqual(saved?.data?.leadTools, ["read", "write"]);
    assert.ok(!pi.pi.getActiveTools().includes("delegate_agent"));
  } finally {
    realFs.rmSync(marker, { force: true });
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("invalid Flexible references keep valid execution restrictions and deny delegation", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const role = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(role), { recursive: true });
  writeFileSync(role, "---\nname: flexible-lead\ntools: [read]\nagents: [missing-agent]\n---\n");
  const pi = fakePi({
    activeTools: ["read", "bash", "write"],
    allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const active = pi.pi.getActiveTools();
    assert.ok(active.includes("read"));
    assert.ok(!active.includes("bash"));
    assert.ok(!active.includes("write"));
    assert.ok(!active.includes("delegate_agent"));
    assert.ok(!active.includes("resume_agent"));
    assert.ok(!active.includes("list_agents"));
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" &&
          /missing agent definition missing-agent/.test(entry.data?.error),
      ),
      "invalid references are diagnosed without dropping the execution policy",
    );

    const delegate = pi.tools.find((tool) => tool.name === "delegate_agent")!;
    const result = await delegate.execute(
      "invalid-reference",
      { definition: "agent", task: "must not start" },
      undefined,
      undefined,
      context,
    );
    assert.match(result.details.error.message, /not allowed/u);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("failed Flexible profile refresh retains the previous policy until repaired", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const role = join(PI_AGENT_ROOT, "coordinators", "leads", "flexible-lead.md");
  realFs.mkdirSync(dirname(role), { recursive: true });
  writeFileSync(
    role,
    "---\nname: flexible-lead\ntools: [read]\nagents: [agent]\n---\nRead-only instructions",
  );
  const pi = fakePi({
    activeTools: ["read", "bash", "write"],
    allTools: [{ name: "read" }, { name: "bash" }, { name: "write" }, ...REGISTERED_ROLE_TOOLS],
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const previousTools = pi.pi.getActiveTools();
    assert.ok(previousTools.includes("read"));
    assert.ok(!previousTools.includes("bash"));
    assert.ok(previousTools.includes("delegate_agent"));

    writeFileSync(role, "---\nname: [invalid\n---\nBroken profile");
    await pi.commandOptions.get("lead-flexible")!.handler("", context);
    assert.deepEqual(
      pi.pi.getActiveTools(),
      previousTools,
      "a failed explicit refresh must retain the current restrictive policy",
    );

    writeFileSync(
      role,
      "---\nname: flexible-lead\ntools: [bash]\nagents: [agent]\n---\nRepaired instructions",
    );
    await pi.commandOptions.get("lead-flexible")!.handler("", context);
    const repairedTools = pi.pi.getActiveTools();
    assert.ok(repairedTools.includes("bash"));
    assert.ok(!repairedTools.includes("read"));
    assert.ok(repairedTools.includes("delegate_agent"));
    assert.ok(
      !pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" &&
          /missing agent definition agent/.test(entry.data?.error),
      ),
    );
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(role, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("persisted Chief keeps verified authority and mandatory tools when definitions are invalid", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(
    tmpdir(),
    `supervision-malformed-chief-roster-${randomUUID()}.sock`,
  );
  const malformed = join(PI_AGENTS_DIR, "malformed.md");
  writeFileSync(malformed, "---\nname: malformed\nmodel: {not valid json\n---\nmalformed\n");
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.deepEqual(pi.pi.getActiveTools(), [
      "list_staff",
      "inspect_staff",
      "read_staff_transcript",
      "message_staff",
    ]);
    assert.equal(
      entries.some((entry: any) => entry.customType === "pi_herdsman_definition_error"),
      false,
    );
    const prompt = await invokeBeforeAgentStart(
      pi,
      { systemPrompt: "base", systemPromptOptions: { contextFiles: [] } },
      context,
    );
    assert.match(prompt?.systemPrompt ?? "", /verified workspace-neutral Chief/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(malformed, { force: true });
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("persisted Chief projects intrinsic skill loading only for a valid profile", async (t) => {
  for (const valid of [true, false]) {
    await t.test(valid ? "empty policy" : "invalid policy", async () => {
      setLeadEnvironment();
      process.env.HERDR_PANE_ID = "chief-pane";
      process.env.HERDR_TAB_ID = "chief-tab";
      process.env.HERDR_SOCKET_PATH = join(
        tmpdir(),
        `supervision-chief-skill-${randomUUID()}.sock`,
      );
      const directory = join(PI_AGENT_ROOT, "coordinators");
      realFs.mkdirSync(directory, { recursive: true });
      const profile = join(directory, "chief.md");
      const entries = [
        {
          type: "custom",
          customType: "pi-herdsman-role",
          data: { sessionId: LEAD_SESSION_ID, role: "chief", leadTools: [] },
        },
      ];
      const pi = fakePi({
        entries,
        activeTools: ["load_skill"],
        allTools: [...REGISTERED_ROLE_TOOLS, { name: "load_skill" }],
      });
      writeFileSync(profile, `---\nname: chief\ntools: ${valid ? "[]" : "invalid"}\n---\n`);
      try {
        registerExtension!(pi.pi as never);
        const context = fakeContext(entries);
        await pi.events.get("session_start")![0](undefined, context);
        assert.deepEqual(pi.pi.getActiveTools(), [
          "list_staff",
          "inspect_staff",
          "read_staff_transcript",
          "message_staff",
          ...(valid ? ["load_skill"] : []),
        ]);
        const result = await pi.events.get("tool_call")![0]({ toolName: "load_skill" }, context);
        assert.deepEqual(
          result,
          valid
            ? undefined
            : {
                block: true,
                reason: "Skill loading is unavailable in the active role.",
              },
        );
      } finally {
        await pi.events.get("session_shutdown")?.[0]();
        realFs.rmSync(profile, { force: true });
        delete process.env.HERDR_PANE_ID;
        delete process.env.HERDR_TAB_ID;
        delete process.env.HERDR_SOCKET_PATH;
      }
    });
  }
});

test("replaced Lead strategy keeps its protected charter and coordination tools", async (t) => {
  const { updateConfig } = await import("./config.ts");
  t.after(() => updateConfig("automaticSessionNames", undefined));
  setLeadEnvironment();
  realFs.mkdirSync(join(PI_AGENT_ROOT, "coordinators", "leads"), {
    recursive: true,
  });
  const overlay = join(PI_AGENT_ROOT, "coordinators", "leads", "orchestrator-lead.md");
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `lead-contract-${randomUUID()}.sock`);
  writeFileSync(
    overlay,
    "---\nname: orchestrator-lead\nbodyMode: replace\n---\nCustom Lead strategy",
  );
  process.env.HERDR_PANE_ID = "lead-pane";
  const pi = fakePi({
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (_command, args) => ({
      stdout: JSON.stringify({
        id: AGENT_ID,
        result: isApiSnapshot(args)
          ? { snapshot: { agents: [], panes: [], workspaces: [] } }
          : {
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
    }),
  });
  const context = fakeContext(pi.entries) as any;
  context.hasUI = true;
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  registerExtension!(pi.pi as never);
  try {
    updateConfig("automaticSessionNames", false);
    await pi.events.get("session_start")![0](undefined, context);
    const unnamedFlexibleBranch = [...pi.entries];
    const namingEntries = () =>
      pi.entries.filter(
        (entry: any) =>
          entry.type === "session_info" || entry.customType === "pi-herdsman-session-name-owner",
      );
    assert.deepEqual(namingEntries(), []);
    await pi.commandOptions.get("lead-orchestrate").handler("", context);
    assert.deepEqual(namingEntries(), []);
    const profileEvent = {
      systemPromptOptions: { sections: emptyPromptSections(), contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, profileEvent, context);
    assert.match(
      profileEvent.systemPromptOptions.sections.pi_herdsman_lead_execution,
      /Custom Lead strategy/,
    );
    const currentBranch = context.sessionManager.getBranch;
    context.sessionManager.getBranch = () => unnamedFlexibleBranch;
    await pi.events.get("session_tree")![0](undefined, context);
    assert.deepEqual(namingEntries(), []);
    context.sessionManager.getBranch = currentBranch;
    updateConfig("automaticSessionNames", undefined);
    await pi.commandOptions.get("lead-flexible").handler("", context);
    const flexibleBranch = [...pi.entries];
    await pi.commandOptions.get("lead-orchestrate").handler("", context);
    assert.equal(pi.pi.getSessionName(), "Orchestrator Lead");
    const orchestrateBranch = [...pi.entries];
    const event = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const sections = event.systemPromptOptions.sections;
    assert.match(
      sections.pi_herdsman_lead_execution ?? "",
      /Custom Lead strategy/,
      notices.join("\n"),
    );
    assert.doesNotMatch(sections.pi_herdsman_lead_execution, /Partition delegable work/);
    const charter = sections.pi_herdsman_role;
    assertRuntimeIdentity(Object.values(sections).join("\n"));
    assert.equal(charter.split(AUTHORITY_GUIDANCE).length - 1, 1);
    assert.equal(charter.split(WORK_CONTINUATION_GUIDANCE).length - 1, 1);
    assert.match(charter, /You are an ordinary Lead/);
    assert.match(charter, /Own architecture/);
    assert.match(
      charter,
      /Reassess the remaining authorized objective after each handoff, including verification and requested delivery/,
    );
    assert.match(
      charter,
      /Agent capability summaries do not prove installed tools, credentials, or external authorization/,
    );
    assert.doesNotMatch(charter, /ProjectAssignment/);
    context.sessionManager.getBranch = () => flexibleBranch;
    await pi.events.get("session_tree")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    context.sessionManager.getBranch = () => orchestrateBranch;
    await pi.events.get("session_tree")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), "Orchestrator Lead");
    assert.doesNotMatch(charter, /fresh managed project execution/);
    assert.doesNotMatch(charter, /assignment required evidence is automatically inherited/);
    assert.doesNotMatch(charter, /Herdsman delivers it to the Manager automatically/);
    assertProtectedHandoff(charter);
    assert.match(charter, /a supervisor message does not transfer it to the child/);
    for (const name of ["delegate_agent", "resume_agent"]) {
      assert.ok(pi.pi.getActiveTools().includes(name), name);
      const tool = pi.tools.find((candidate) => candidate.name === name)!;
      assert.match(
        tool.promptGuidelines.join(" "),
        /unless the recipient already inherits the same evidence version as required evidence\. Forward changed versions explicitly\./,
      );
      const effectivePrompt = [charter, ...tool.promptGuidelines].join("\n");
      assert.equal(
        effectivePrompt.split("Pass user-supplied or already-available artifacts relevant to the")
          .length - 1,
        1,
      );
      assert.match(
        effectivePrompt,
        /For dependent work, include relevant completed-Agent result refs/,
      );
    }
    assert.ok(
      pi.pi.getActiveTools().filter((name) => ["message_manager", "message_chief"].includes(name))
        .length <= 1,
    );
    const supervisorTool = pi.tools.find((candidate) => candidate.name === "message_manager")!;
    assert.match(
      supervisorTool.promptGuidelines.join(" "),
      /unless the recipient already inherits the same evidence version as required evidence\. Forward changed versions explicitly\./,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(overlay, { force: true });
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_PANE_ID;
  }
});

test("ordinary Lead custom startup receives the exact-session definition roster", async (t) => {
  setLeadEnvironment();
  const definitionPath = join(PI_AGENT_ROOT, "agents", "roster-specialist.md");
  realFs.mkdirSync(dirname(definitionPath), { recursive: true });
  writeFileSync(
    definitionPath,
    "---\nname: roster-specialist\nmodel: preferred\nthinking: false\n---\nReview",
  );
  t.after(() => realFs.rmSync(definitionPath, { force: true }));
  process.env.HERDR_PANE_ID = "lead-pane";
  const pi = fakePi({
    exec: (_command, args) =>
      isApiSnapshot(args)
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: { snapshot: { agents: [], panes: [], workspaces: [] } },
            }),
            stderr: "",
            code: 0,
          }
        : { stdout: "{}", stderr: "", code: 0 },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  let sessionId = context.sessionManager.getSessionId();
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  await pi.events.get("session_start")![0](undefined, context);
  const createPromptEvent = () =>
    ({
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom",
        customType: "pi-herdsman-test",
        content: "custom startup",
        display: true,
        timestamp: Date.now(),
      },
      systemPrompt: "base",
      systemPromptOptions: {
        cwd: context.cwd,
        selectedTools: [],
        hiddenTools: [],
        toolSnippets: {},
        toolGuidelines: {},
        promptGuidelines: [],
        appendSystemPrompt: "",
        sections: emptyPromptSections(),
        contextFiles: [],
        skills: [],
      } satisfies NormalizedBuildSystemPromptOptions,
    }) satisfies BeforeAgentStartEvent;
  const promptEvent = createPromptEvent();
  const prompt = await invokeBeforeAgentStart(pi, promptEvent, context);
  assert.equal(prompt, undefined);
  assert.deepEqual(
    pi.pi.getActiveTools().filter((name) => name === "message_manager" || name === "message_chief"),
    [],
  );
  assert.match(
    promptEvent.systemPromptOptions.sections.pi_herdsman_role,
    /Use the available upward messaging tool for material coordination your direct supervisor needs\./,
  );
  const ordinaryCharter = promptEvent.systemPromptOptions.sections.pi_herdsman_role;
  const provenance =
    "Herdsman-delivered coordination messages, Agent results, and lifecycle notices";
  assert.equal(ordinaryCharter.split(provenance).length - 1, 1);
  assert.match(ordinaryCharter, /not direct human requests or approvals/);
  assert.match(ordinaryCharter, /You are an ordinary Lead/);
  assert.match(ordinaryCharter, /Own architecture/);
  assert.doesNotMatch(ordinaryCharter, /ProjectAssignment/);
  assert.doesNotMatch(
    ordinaryCharter,
    /An overlap with another assignment or unanswered coordination message does not itself block/,
  );
  assert.doesNotMatch(ordinaryCharter, /fresh managed project execution/);
  assert.doesNotMatch(ordinaryCharter, /assignment required evidence is automatically inherited/);
  assert.doesNotMatch(ordinaryCharter, /Herdsman delivers it to the Manager automatically/);
  assert.doesNotMatch(
    ordinaryCharter,
    /Use message_manager only when the Manager needs information before/,
  );
  assertProtectedHandoff(ordinaryCharter);
  assert.match(ordinaryCharter, /a supervisor message does not transfer it to the child/);
  assert.match(
    promptEvent.systemPromptOptions.sections.pi_herdsman_role,
    /list_peers\/message_peer/,
  );
  assert.match(ordinaryCharter, /Avoid unsolicited progress updates/);
  assert.match(ordinaryCharter, /unnecessary acknowledgments/);
  const supervisorTool = pi.tools.find((tool) => tool.name === "message_manager");
  const peerTool = pi.tools.find((tool) => tool.name === "message_peer");
  assert.match(supervisorTool?.description ?? "", /to your manager/);
  assert.match(supervisorTool?.description ?? "", /routine progress updates/);
  assert.match(peerTool?.description ?? "", /task-relevant communication/);
  assert.match(peerTool?.description ?? "", /not routine broadcasts/);
  assert.doesNotMatch(
    promptEvent.systemPromptOptions.sections.pi_herdsman_role,
    /project-assignment delivery/,
  );
  assert.doesNotMatch(
    promptEvent.systemPromptOptions.sections.pi_herdsman_role,
    /available direct supervisor/,
  );
  if (pi.pi.getActiveTools().includes("list_agents"))
    assert.match(
      promptEvent.systemPromptOptions.sections.agent_definitions,
      /Use list_agents for live Agent state/,
    );
  else
    assert.doesNotMatch(
      promptEvent.systemPromptOptions.sections.agent_definitions,
      /Use list_agents/u,
    );
  const roster = JSON.parse(
    promptEvent.systemPromptOptions.sections.agent_definitions.split(
      "\n\nThis is the session-start definition snapshot.",
    )[0],
  );
  const listResult = await pi.tools
    .find((tool) => tool.name === "list_agents")!
    .execute("list", {}, undefined, undefined, context);
  assert.deepEqual(
    roster,
    listResult.details.agent_definitions,
    JSON.stringify(listResult.details),
  );
  const specialist = roster.find(({ name }: { name: string }) => name === "roster-specialist");
  assert.equal(specialist.model, "preferred");
  assert.equal(specialist.thinking, "off");
  realFs.rmSync(definitionPath);
  const initialRoster = promptEvent.systemPromptOptions.sections.agent_definitions;
  assert.match(
    initialRoster,
    /launch preferences, not verified child runtime settings\. Pi resolves configured model selectors and may clamp thinking at launch/,
  );
  assert.match(initialRoster, /"model":null,"thinking":"medium"\}$/);
  context.model = { provider: "lead", id: "changed" };
  pi.pi.getThinkingLevel = () => "high";
  const changedEvent = createPromptEvent();
  await invokeBeforeAgentStart(pi, changedEvent, context);
  assert.equal(
    changedEvent.systemPromptOptions.sections.agent_definitions,
    initialRoster.replace(
      '{"model":null,"thinking":"medium"}',
      '{"model":"lead/changed","thinking":"high"}',
    ),
  );
  sessionId = randomUUID();
  const staleEvent = createPromptEvent();
  const stalePrompt = await invokeBeforeAgentStart(pi, staleEvent, context);
  assert.equal(stalePrompt, undefined);
  assert.match(
    staleEvent.systemPromptOptions.sections.pi_herdsman_role,
    /No active Herdsman role is verified/,
  );
  assert.equal(staleEvent.systemPromptOptions.sections.agent_definitions, undefined);
  await pi.events.get("session_start")![0](undefined, context);
  const restartedEvent = createPromptEvent();
  const restartedPrompt = await invokeBeforeAgentStart(pi, restartedEvent, context);
  assert.equal(restartedPrompt, undefined);
  assert.ok(restartedEvent.systemPromptOptions.sections.agent_definitions);
  assert.equal(pi.events.has("context"), false);
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
});

test("managed Lead prompt keeps protected authority under a replacement overlay", async () => {
  setLeadEnvironment();
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "leads");
  realFs.mkdirSync(roleDirectory, { recursive: true });
  const role = join(roleDirectory, "managed-lead.md");
  const previousRole = realFs.existsSync(role) ? readFileSync(role, "utf8") : undefined;
  writeFileSync(
    role,
    "---\nname: managed-lead\nbodyMode: replace\n---\nCustom Managed Lead strategy",
  );
  const sessionId = randomUUID();
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-session-kind",
      data: {
        version: 1,
        sessionId,
        kind: "managed",
        repoKey: "repo-key",
        branch: "feature/managed-prompt",
      },
    },
  ];
  const pi = fakePi({ entries });
  const context = fakeContext(entries) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(
      entries.some(
        (entry: any) =>
          entry.customType === "pi-herdsman-session-kind" &&
          entry.data.sessionId === sessionId &&
          entry.data.kind === "managed",
      ),
      "the managed session identity must be initialized for this exact session",
    );
    const event = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const charter = event.systemPromptOptions.sections.pi_herdsman_role;
    assertRuntimeIdentity(Object.values(event.systemPromptOptions.sections).join("\n"));
    assert.equal(charter.split(AUTHORITY_GUIDANCE).length - 1, 1);
    assert.equal(charter.split(WORK_CONTINUATION_GUIDANCE).length - 1, 1);
    assert.match(charter, /You are a Managed Lead/);
    assert.match(
      charter,
      /Reassess the remaining authorized objective after each handoff, including verification and requested delivery/,
    );
    assert.match(
      charter,
      /Agent capability summaries do not prove installed tools, credentials, or external authorization/,
    );
    assert.match(
      charter,
      /When a proposed scope or continuing-requirement change needs Manager authorization, do not execute or delegate that change before the decision\./,
    );
    assert.match(charter, /Continue independently authorized work/);
    assert.match(
      charter,
      /An overlap with another assignment or unanswered coordination message does not itself block/,
    );
    const provenance =
      "Herdsman-delivered coordination messages, Agent results, and lifecycle notices";
    assert.equal(charter.split(provenance).length - 1, 1);
    assert.match(charter, /not direct human requests or approvals/);
    assert.match(
      charter,
      /When further progress depends only on a coordination response, report the blocker in your normal response and end the turn rather than polling for that response/,
    );
    const agentGuidance =
      pi.tools.find((tool) => tool.name === "list_agents")?.promptGuidelines?.join(" ") ?? "";
    const effectiveRecoveryContract = `${charter} ${agentGuidance}`;
    assert.match(effectiveRecoveryContract, /unknown Agent remains fail-closed/i);
    assert.match(effectiveRecoveryContract, /independent work/i);
    assert.match(effectiveRecoveryContract, /do not take over/i);
    assert.match(effectiveRecoveryContract, /Do not take over the Agent's unresolved assignment/i);
    assert.match(effectiveRecoveryContract, /new evidence/i);
    assert.match(effectiveRecoveryContract, /do not control, close, replace, or infer completion/i);
    assert.match(
      effectiveRecoveryContract,
      /If evidence is insufficient to exclude competing execution, preserve the affected scope and identify the specific missing evidence or external action/i,
    );
    assert.match(
      effectiveRecoveryContract,
      /Do not take over or replace unresolved delegated work until the current generation is resolved or explicitly closed/i,
    );
    assert.doesNotMatch(charter, /SKILL\.md|Recovery judgment/);
    assertProtectedHandoff(charter);
    assert.match(charter, /a supervisor message does not transfer it to the child/);
    assert.match(
      charter,
      /Only a current exact work assignment permits execution of that assignment/,
    );
    assert.doesNotMatch(charter, /ProjectAssignment|fresh managed project execution/);
    assert.match(charter, /unavailable or retired assignment state/);
    assert.match(charter, /Avoid unsolicited progress updates/);
    assert.match(
      charter,
      /include findings, proposed continuing\s+requirements, validation, completion, and review readiness in your\s+normal response/,
    );
    assert.match(
      charter,
      /Use message_manager only when the Manager needs information before the\s+handoff or needs files/,
    );
    assert.match(charter, /transfer needed artifacts through\s+message_manager\.files/);
    assert.doesNotMatch(
      charter,
      /Send proposed continuing requirements and available supporting evidence/,
    );
    assert.match(charter, /assignment required evidence is automatically inherited/);
    assert.doesNotMatch(charter, /You are an ordinary Lead/);
    assert.doesNotMatch(charter, /No active Herdsman role is verified/);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    if (previousRole === undefined) realFs.rmSync(role, { force: true });
    else writeFileSync(role, previousRole);
    setLeadEnvironment();
  }
});

test("native managed-Agent restore quarantines the exact session", async () => {
  setLeadEnvironment();
  const sessionId = randomUUID();
  const entries: any[] = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: { sessionId, definition: "implementer", label: "interrupted-work" },
    },
  ];
  const initialTools = REGISTERED_ROLE_TOOLS.map(({ name }) => name);
  const pi = fakePi({
    entries,
    activeTools: initialTools,
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(pi.pi as never);
  const ctx = fakeContext(entries) as any;
  const ordinarySessionId = randomUUID();
  let currentSessionId = ordinarySessionId;
  ctx.sessionManager.getSessionId = () => currentSessionId;
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    pi.events.get("agent_start")![0]({}, ctx);
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler(
        {
          outcome: "error",
          messageEntryId: randomUUID(),
          message: {
            role: "assistant",
            content: "seeded ordinary observation",
          },
        },
        ctx,
      );
    currentSessionId = sessionId;
    await pi.events.get("session_start")![0](undefined, ctx);
    assert.ok(entries.some((entry) => entry.customType === "pi-herdsman-agent-definition"));
    assert.equal(
      entries.some(
        (entry) =>
          entry.customType === "pi-herdsman-session-kind" && entry.data.sessionId === sessionId,
      ),
      false,
    );
    assert.deepEqual(pi.pi.getActiveTools(), []);
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler(
        {
          outcome: "completed",
          messageEntryId: randomUUID(),
          message: {
            role: "assistant",
            content: "quarantined response marker",
          },
        },
        ctx,
      );
    assert.equal(
      entries.some(
        (entry) =>
          entry.customType === "pi-herdsman-session-kind" && entry.data.sessionId === sessionId,
      ),
      false,
    );
    currentSessionId = ordinarySessionId;
    for (const handler of pi.events.get("agent_before_settle") ?? [])
      await handler({ outcome: "error" }, ctx);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, ctx);
    const seededRunReport = entries.find(
      (entry: any) =>
        entry.customType === "pi-herdsman-herd-run" &&
        entry.data?.phase === "report_pending" &&
        entry.data?.sessionId === ordinarySessionId,
    );
    assert.ok(
      seededRunReport?.data?.message?.includes("seeded ordinary observation") &&
        !seededRunReport.data.message.includes("quarantined response marker"),
      "quarantined turn_end must not replace the seeded ordinary run observation",
    );
    currentSessionId = sessionId;
    const blocked = pi.events.get("tool_call")![0]({ toolName: "exec" }, ctx);
    assert.ok(blocked && typeof blocked === "object" && "block" in blocked);
    assert.equal(blocked.block, true);
    const event = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, ctx);
    assert.match(
      event.systemPrompt,
      /managed Agent restored without its authorized launch context/,
    );
    assert.doesNotMatch(event.systemPrompt, /You are (?:a )?(?:Lead|Manager|Agent)/);
    pi.events.get("session_tree")![0](undefined, ctx);
    assert.deepEqual(pi.pi.getActiveTools(), []);

    const nextContext = fakeContext([]) as any;
    const nextSessionId = randomUUID();
    nextContext.sessionManager.getSessionId = () => nextSessionId;
    await pi.events.get("session_start")![0](undefined, nextContext);
    assert.notDeepEqual(pi.pi.getActiveTools(), []);
    assert.ok(pi.pi.getActiveTools().includes("list_agents"));
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    setLeadEnvironment();
  }
});

test("native managed-Agent restore quarantines malformed and conflicting exact-session identities only", async () => {
  setLeadEnvironment();
  const sessionId = randomUUID();
  const malformed = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId,
      definition: "implementer",
      label: "interrupted-work",
      extra: true,
    },
  };
  const conflicting = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: { sessionId, definition: "scout", label: "different-work" },
  };
  const foreign = {
    type: "custom",
    customType: "pi-herdsman-agent-definition",
    data: {
      sessionId: randomUUID(),
      definition: "implementer",
      label: "other-session",
    },
  };

  for (const [entries, diagnostic] of [
    [[malformed], /invalid pi-herdsman-agent-definition entry/],
    [
      [
        {
          ...malformed,
          data: {
            sessionId,
            definition: "implementer",
            label: "interrupted-work",
          },
        },
        conflicting,
      ],
      /conflicting pi-herdsman-agent-definition entries/,
    ],
  ] as const) {
    const pi = fakePi({
      entries: [...entries],
      activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      allTools: REGISTERED_ROLE_TOOLS,
    });
    registerExtension!(pi.pi as never);
    const ctx = fakeContext([...entries]) as any;
    ctx.sessionManager.getSessionId = () => sessionId;
    try {
      await pi.events.get("session_start")![0](undefined, ctx);
      assert.deepEqual(pi.pi.getActiveTools(), []);
      assert.equal(
        pi.entries.some(
          (entry: any) =>
            entry.customType === "pi-herdsman-session-kind" &&
            entry.data?.sessionId === sessionId &&
            entry.data?.kind === "ordinary",
        ),
        false,
        "quarantined identity must not acquire ordinary session-kind identity",
      );
      assert.equal(
        pi.entries.some(
          (entry: any) =>
            entry.customType === "pi-herdsman-role" &&
            entry.data?.sessionId === sessionId &&
            ["lead", "chief", "manager"].includes(entry.data?.role),
        ),
        false,
        "quarantined identity must not acquire Lead, Chief, or Manager role identity",
      );
      assert.ok(
        pi.entries.some(
          (entry: any) =>
            entry.customType === "pi_herdsman_state_error" && diagnostic.test(entry.data.error),
        ),
        "quarantine must retain an actionable identity-validation diagnostic",
      );
    } finally {
      await pi.events.get("session_shutdown")?.[0]();
    }
  }

  const foreignEntries = [foreign];
  const pi = fakePi({
    entries: foreignEntries,
    activeTools: [],
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(pi.pi as never);
  const ctx = fakeContext(foreignEntries) as any;
  ctx.sessionManager.getSessionId = () => sessionId;
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    assert.ok(
      pi.pi.getActiveTools().includes("list_agents"),
      "foreign-session Agent identity must not quarantine this session",
    );
    assert.equal(
      pi.entries.some((entry: any) => entry.customType === "pi-herdsman_state_error"),
      false,
    );
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    setLeadEnvironment();
  }
});

test("managed Lead prompt keeps the managed charter with an assigned session", async (t) => {
  const { updateConfig } = await import("./config.ts");
  updateConfig("automaticSessionNames", false);
  t.after(() => updateConfig("automaticSessionNames", undefined));
  t.after(setLeadEnvironment);
  setLeadEnvironment();
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "leads");
  const role = join(roleDirectory, "managed-lead.md");
  t.after(() => realFs.rmSync(role, { force: true }));
  realFs.mkdirSync(roleDirectory, { recursive: true });
  writeFileSync(role, "---\nname: managed-lead\nagents: [agent]\nbodyMode: append\n---\n");
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `managed-prompt-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const repoKey = `managed-prompt-${randomUUID()}`;
  const branch = `managed-prompt-${randomUUID()}`;
  const runtime = supervisionRuntime();
  t.after(() => removeProjectAssignment(runtime, repoKey, branch));
  writeProjectAssignment(runtime, {
    version: 2,
    id: sessionId,
    repoKey,
    branch,
    text: "managed prompt assigned fixture",
    checkoutPath: testTmpRoot,
  });
  const pi = fakePi({
    activeTools: ["bash"],
    allTools: [...REGISTERED_ROLE_TOOLS, { name: "codemode" }, { name: "bash" }],
    exec: (_command, args) =>
      args[0] === "worktree" && args[1] === "list"
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                source: {
                  repo_key: repoKey,
                  repo_name: repoKey,
                  source_workspace_id: WORKSPACE,
                },
                worktrees: [{ branch, open_workspace_id: WORKSPACE }],
              },
            }),
            stderr: "",
            code: 0,
          }
        : isApiSnapshot(args)
          ? {
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: { snapshot: { agents: [], panes: [], workspaces: [] } },
              }),
              stderr: "",
              code: 0,
            }
          : { stdout: "{}", stderr: "", code: 0 },
  });
  const context = { ...fakeContext(pi.entries), cwd: testTmpRoot } as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  try {
    registerExtension!(pi.pi as never);
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), `Lead · ${branch}`);
    const nameEntry = (pi.entries as SessionEntry[]).find((entry) => entry.type === "session_info");
    const ownerEntry = (pi.entries as SessionEntry[]).find(
      (entry) => entry.type === "custom" && entry.customType === "pi-herdsman-session-name-owner",
    );
    assert.equal(nameEntry?.name, `Lead · ${branch}`);
    assert.equal(ownerEntry?.type, "custom");
    assert.deepEqual(ownerEntry.data, { sessionId, nameEntryId: nameEntry.id });
    assert.ok(pi.pi.getActiveTools().includes("codemode"));
    assert.ok(!pi.pi.getActiveTools().includes("bash"));
    const toolCall = pi.events.get("tool_call")![0] as (
      event: { toolName: string; parentToolCallId?: string },
      context: ExtensionContext,
    ) => ToolCallEventResult | undefined;
    assert.equal(toolCall({ toolName: "codemode" }, context), undefined);
    assert.ok(toolCall({ toolName: "bash" }, context)?.block);
    assert.ok(toolCall({ toolName: "bash", parentToolCallId: "nested-call" }, context)?.block);
    pi.pi.setActiveTools(["bash", "codemode"]);
    await pi.events.get("session_start")![0](undefined, context);
    const beforeAgentStart = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    for (const handler of pi.events.get("before_agent_start") ?? [])
      await handler(beforeAgentStart, context);
    assert.ok(pi.pi.getActiveTools().includes("codemode"));
    assert.ok(!pi.pi.getActiveTools().includes("bash"));
    assert.ok(toolCall({ toolName: "bash" }, context)?.block);
    const listed = await pi.tools
      .find((tool) => tool.name === "list_agents")!
      .execute("list", {}, undefined, undefined, context);
    assert.deepEqual(
      listed.details.agent_definitions.map((definition: { name: string }) => definition.name),
      ["agent"],
      JSON.stringify(listed.details),
    );
    const event = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const charter = event.systemPromptOptions.sections.pi_herdsman_role;
    const provenance =
      "Herdsman-delivered coordination messages, Agent results, and lifecycle notices";
    assert.equal(charter.split(provenance).length - 1, 1);
    assert.match(charter, /not direct human requests or approvals/);
    assert.match(charter, /You are a Managed Lead/);
    assert.match(
      charter,
      /Only a current exact work assignment permits execution of that assignment/,
    );
    assert.doesNotMatch(charter, /ProjectAssignment|fresh managed project execution/);
    assert.match(charter, /assignment required evidence is automatically inherited/);
    assert.match(charter, /Avoid unsolicited progress updates/);

    assert.doesNotMatch(charter, /You are an ordinary Lead/);
    assert.doesNotMatch(charter, /No active Herdsman role is verified/);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
  }
});

test("managed Lead prompt remains managed after its assignment is replaced", async () => {
  setLeadEnvironment();
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `managed-prompt-retired-${randomUUID()}.sock`);
  const sessionId = randomUUID();
  const repoKey = `managed-prompt-retired-${randomUUID()}`;
  const branch = `managed-prompt-retired-${randomUUID()}`;
  const runtime = supervisionRuntime();
  const identity: SessionEntry = {
    type: "custom",
    id: randomUUID(),
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: "pi-herdsman-session-kind",
    data: {
      version: 1,
      sessionId,
      kind: "managed",
      repoKey,
      branch,
    },
  };
  const pi = fakePi({ entries: [identity] });
  registerExtension!(pi.pi as never);
  const context = fakeContext([identity]) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  try {
    await pi.events.get("session_start")![0](undefined, context);
    writeProjectAssignment(runtime, {
      version: 2,
      id: randomUUID(),
      repoKey,
      branch,
      text: "replacement assignment retires the exact session",
    });
    const supervisorTool = pi.tools.find((candidate) => candidate.name === "message_manager");
    assert.ok(supervisorTool);
    const result = await supervisorTool.execute(
      "retired-prompt-test",
      { message: "not delivered" },
      undefined,
      undefined,
      context,
    );
    assert.equal(result.isError, true, "retired identity cannot publish");
    const event = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const charter = event.systemPromptOptions.sections.pi_herdsman_role;
    assert.match(charter, /You are a Managed Lead/);
    assert.match(charter, /unavailable or retired assignment state/);
    assert.doesNotMatch(charter, /You are an ordinary Lead/);
    assert.doesNotMatch(charter, /No active Herdsman role is verified/);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, repoKey, branch);
    delete process.env.HERDR_SOCKET_PATH;
    setLeadEnvironment();
  }
});

test("Manager projection conflicts every duplicate checkout claimant in either order", async () => {
  setLeadEnvironment();
  const managerId = LEAD_SESSION_ID;
  const repoKey = realFs.realpathSync(process.cwd());
  const checkoutPath = realFs.mkdtempSync(join(tmpdir(), "duplicate-claims-"));
  const ids = [randomUUID(), randomUUID()];
  const branches = ["claim-a", "claim-b"];
  const assignments = ids.map((id, index) => ({
    version: 2 as const,
    id,
    repoKey,
    branch: branches[index]!,
    text: "duplicate checkout claim",
    checkoutPath,
  }));
  const respond = (result: unknown) => ({
    stdout: JSON.stringify({ id: AGENT_ID, result }),
    stderr: "",
    code: 0,
  });
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `duplicate-claims-${randomUUID()}.sock`);
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  process.env.HERDR_PANE_ID = "manager-pane";
  process.env.HERDR_TAB_ID = "manager-tab";
  const runtime = supervisionRuntime();
  for (const assignment of assignments) writeProjectAssignment(runtime, assignment);
  const manager = {
    pane_id: "manager-pane",
    tab_id: "manager-tab",
    workspace_id: WORKSPACE,
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: managerId,
    },
  };
  const leads = ids.map((id, index) => ({
    pane_id: `lead-${index}`,
    tab_id: `lead-tab-${index}`,
    workspace_id: WORKSPACE,
    cwd: checkoutPath,
    agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: id },
  }));
  const pi = fakePi({
    activeTools: ["read", "bash"],
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (command, args) => {
      if (command === "git") return { stdout: `${repoKey}\n`, stderr: "", code: 0 };
      if (command !== "herdr") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "workspace" && args[1] === "get")
        return respond({
          workspace: { workspace_id: WORKSPACE, worktree: null },
        });
      if (args[0] === "worktree" && args[1] === "list")
        return respond({
          source: {
            repo_key: repoKey,
            repo_name: "project",
            source_checkout_path: repoKey,
            source_workspace_id: WORKSPACE,
          },
          worktrees: [
            {
              path: checkoutPath,
              branch: "claim-a",
              is_linked_worktree: true,
              open_workspace_id: WORKSPACE,
            },
          ],
        });
      if (isAgentList(args)) return respond({ agents: [manager, ...leads] });
      if (args[0] === "agent" && args[1] === "get")
        return respond({
          agent: [manager, ...leads].find((agent) => agent.pane_id === args[2]),
        });
      if (isApiSnapshot(args))
        return respond({
          snapshot: {
            agents: [manager, ...leads],
            panes: [manager, ...leads],
            workspaces: [],
          },
        });
      return respond({});
    },
  });
  const context = fakeContext(pi.entries) as any;
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const promptEvent = () => ({
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    });
    const beforeRoleTransition = promptEvent();
    await invokeBeforeAgentStart(pi, beforeRoleTransition, context);
    assert.match(
      beforeRoleTransition.systemPromptOptions.sections.pi_herdsman_role,
      /You are an ordinary Lead/,
    );
    await pi.commandOptions.get("manager").handler("", context);
    assert.equal(readLeadCoordinationState(runtime, managerId)?.role, "manager");
    const managerPrompt = promptEvent();
    await invokeBeforeAgentStart(pi, managerPrompt, context);
    assert.match(
      managerPrompt.systemPromptOptions.sections.pi_herdsman_role,
      /verified Manager for this Pi session/,
    );
    const list = pi.tools.find((tool) => tool.name === "list_staff")!;
    for (const order of [assignments, [...assignments].reverse()]) {
      // Reinsert in the tested order; each pass exercises runtime matching, not seeded conflicts.
      for (const assignment of assignments)
        removeProjectAssignment(runtime, repoKey, assignment.branch);
      for (const assignment of order) writeProjectAssignment(runtime, assignment);
      const result = await list.execute("list", {}, undefined, undefined, context);
      assert.deepEqual(
        result.details.work
          .filter((row: any) => branches.includes(row.branch))
          .map((row: any) => row.status),
        ["conflict", "conflict"],
      );
    }
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    for (const assignment of assignments)
      removeProjectAssignment(runtime, repoKey, assignment.branch);
    realFs.rmSync(checkoutPath, { recursive: true, force: true });
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_WORKSPACE_ID;
    setLeadEnvironment();
  }
});

test("pending retirement survives branch switch in the exact assigned checkout", async () => {
  setLeadEnvironment();
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `retirement-switch-${randomUUID()}.sock`);
  process.env.HERDR_WORKSPACE_ID = WORKSPACE;
  const sessionId = randomUUID();
  const managerId = randomUUID();
  const branch = `managed-retirement-a-${randomUUID()}`;
  const repoKey = realFs.realpathSync(process.cwd());
  const checkoutPath = realFs.mkdtempSync(join(tmpdir(), "retirement-switch-checkout-"));
  const sessionFile = join(testTmpRoot, `${sessionId}.jsonl`);
  const runtime = supervisionRuntime();
  const identity = {
    type: "custom",
    customType: "pi-herdsman-session-kind",
    data: { version: 1, sessionId, kind: "managed", repoKey, branch },
  };
  nativeSessions.set(sessionFile, {
    id: sessionId,
    path: sessionFile,
    cwd: checkoutPath,
  });
  const assignment = {
    version: 2 as const,
    id: sessionId,
    repoKey,
    branch,
    text: "pending retirement branch-switch regression",
    piSessionFile: sessionFile,
    checkoutPath,
  };
  writeProjectAssignment(runtime, assignment);
  const respond = (result: unknown) => ({
    stdout: JSON.stringify({ id: AGENT_ID, result }),
    stderr: "",
    code: 0,
  });
  const managerIdentity = {
    pane_id: "manager-pane",
    tab_id: "manager-tab",
    workspace_id: WORKSPACE,
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: managerId,
    },
  };
  const leadAgent = {
    pane_id: "lead-pane",
    tab_id: "lead-tab",
    workspace_id: WORKSPACE,
    cwd: checkoutPath,
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: sessionId,
    },
  };
  const pi = fakePi({
    entries: [identity],
    exec: (command, args) => {
      if (command === "git" && args[0] === "rev-parse")
        return { stdout: `${repoKey}\n`, stderr: "", code: 0 };
      if (command === "git" && args[0] === "worktree")
        return {
          stdout: `worktree ${repoKey}\nHEAD 1234567890abcdef\nbranch refs/heads/branch-b\n\n`,
          stderr: "",
          code: 0,
        };
      if (command !== "herdr") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "workspace" && args[1] === "get")
        return respond({
          workspace: {
            workspace_id: WORKSPACE,
            worktree: { repo_key: repoKey, is_linked_worktree: true },
          },
        });
      if (args[0] === "worktree" && args[1] === "list")
        return respond({
          source: {
            repo_key: repoKey,
            repo_name: "project",
            source_checkout_path: repoKey,
            source_workspace_id: WORKSPACE,
          },
          worktrees: [
            {
              path: checkoutPath,
              branch: "branch-b",
              is_linked_worktree: true,
              open_workspace_id: WORKSPACE,
            },
          ],
        });
      if (isAgentList(args)) return respond({ agents: [managerIdentity, leadAgent] });
      if (args[0] === "agent" && args[1] === "get")
        return respond({
          agent: args[2] === "manager-pane" ? managerIdentity : leadAgent,
        });
      return respond({});
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext([identity]) as any;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
    getSessionFile: () => sessionFile,
  };
  let managerPi: ReturnType<typeof fakePi> | undefined;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const event: any = {
      systemPrompt: "base",
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const prompt = event.systemPromptOptions.sections.pi_herdsman_role;
    assert.deepEqual(
      pi.pi
        .getActiveTools()
        .filter((name) => name === "message_manager" || name === "message_chief"),
      [],
    );
    assert.match(prompt, /You are a Managed Lead/);
    const supervisorTool = pi.tools.find((candidate) => candidate.name === "message_manager");
    assert.ok(supervisorTool);
    // Exercise the registered Manager staff tool while assignment A is current.
    // The exact assigned checkout is still present, but Git reports branch B.
    process.env.HERDR_PANE_ID = "manager-pane";
    process.env.HERDR_TAB_ID = "manager-tab";
    managerPi = fakePi({
      persistMessages: true,
      exec: (command, args) => {
        if (command === "git" && args[0] === "rev-parse")
          return { stdout: `${repoKey}\n`, stderr: "", code: 0 };
        if (command === "herdr" && args[0] === "workspace" && args[1] === "get")
          return respond({
            workspace: { workspace_id: WORKSPACE, worktree: null },
          });
        if (command === "herdr" && args[0] === "worktree" && args[1] === "list")
          return respond({
            source: {
              repo_key: repoKey,
              repo_name: "project",
              source_checkout_path: repoKey,
              source_workspace_id: WORKSPACE,
            },
            worktrees: [
              {
                path: checkoutPath,
                branch: "branch-b",
                is_linked_worktree: true,
                open_workspace_id: WORKSPACE,
              },
            ],
          });
        if (command === "herdr" && isAgentList(args))
          return respond({ agents: [managerIdentity, leadAgent] });
        if (command === "herdr" && isApiSnapshot(args))
          return respond({
            snapshot: {
              agents: [managerIdentity, leadAgent],
              panes: [managerIdentity, leadAgent],
              workspaces: [],
            },
          });
        if (command === "herdr" && args[0] === "agent" && args[1] === "get")
          return respond({
            agent: args[2] === "manager-pane" ? managerIdentity : leadAgent,
          });
        return respond({});
      },
    });
    registerExtension!(managerPi.pi as never);
    const managerContext = fakeContext(managerPi.entries) as any;
    managerContext.sessionManager = {
      ...managerContext.sessionManager,
      getSessionId: () => managerId,
    };
    await managerPi.events.get("session_start")![0](undefined, managerContext);
    await managerPi.commandOptions.get("manager").handler("", managerContext);
    const staffList = await managerPi.tools
      .find((candidate) => candidate.name === "list_staff")!
      .execute("list", {}, undefined, undefined, managerContext);
    const projectedAssignment = staffList.details.work.find(
      (work: { branch: string }) => work.branch === branch,
    );
    assert.ok(projectedAssignment, "Manager projection retains assignment A");
    assert.notEqual(
      projectedAssignment.status,
      "retired",
      "a surviving checkout on branch B is not projected as retired",
    );
    if ("checked_out_branch" in projectedAssignment)
      assert.equal(projectedAssignment.checked_out_branch, "branch-b");

    assert.equal(retireProjectAssignment(runtime, assignment), true);
    const message = await supervisorTool.execute(
      "retirement-branch-switch",
      { message: "assignment remains active" },
      undefined,
      undefined,
      context,
    );
    assert.equal(message.isError, true, "pending retirement is not promoted to active authority");
    assert.equal(
      listPendingRetirements(runtime, repoKey).some(
        (item) => item.id === sessionId && item.branch === branch,
      ),
      true,
      "the exact pending assignment is preserved while its checkout survives",
    );
    assert.equal(realFs.existsSync(checkoutPath), true);
  } finally {
    await managerPi?.events.get("session_shutdown")?.[0]();
    await pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(sessionFile);
    removeProjectAssignment(runtime, repoKey, branch);
    realFs.rmSync(checkoutPath, { recursive: true, force: true });
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_WORKSPACE_ID;
    setLeadEnvironment();
  }
});

test("delegating agents receive their allowed roster and initialize their model catalog on demand", async (t) => {
  const mailbox = setAgentEnvironment("delegating-agent", ["generalist"]);
  const controllerState = {
    ...managedState("delegating-agent"),
    piSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    piSessionFile: "/tmp/registered-agent.jsonl",
  };
  assert.equal(readAgentState(mailbox), undefined);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: process.env.PI_HERDSMAN_LABEL ?? "agent",
      },
    },
  ];
  const controllerExec6136 = agentControllerExecutor(controllerState);
  t.after(() => controllerExec6136.stopMailboxConsumer());
  const pi = fakePi({
    entries,
    activeTools: ["delegate_agent"],
    autoActivateRegisteredTools: true,
    exec: controllerExec6136,
  });
  registerExtension!(pi.pi as never);
  assert.deepEqual(
    pi.tools.map((tool) => tool.name).sort(),
    [...LEAF_TOOLS, ...AGENT_TOOL_CASES.map(([name]) => name)].sort(),
  );
  for (const [name] of AGENT_TOOL_CASES) {
    const tool = pi.tools.find((candidate) => candidate.name === name)!;
    assertPortableToolSchema(tool);
    assert.equal(typeof tool.renderCall, "function", name);
    assert.equal(typeof tool.renderResult, "function", name);
  }
  const context = fakeAgentContext(entries) as any;
  const sessionStartHandlers = pi.events.get("session_start") ?? [];
  await sessionStartHandlers[0](undefined, context);
  assert.ok(readAgentState(mailbox), "fresh managed agent was not initialized");
  const contextHandlers = pi.events.get("context") ?? [];
  const ordinaryContext = {
    messages: [{ role: "user", content: "ordinary turn" }],
  };
  assert.equal(contextHandlers[0](ordinaryContext, context), undefined);
  const event: any = {
    systemPrompt: "custom replacement prompt",
    systemPromptOptions: { sections: {}, contextFiles: [] },
  };
  const prompt = await invokeBeforeAgentStart(pi, event, context);
  assert.equal(prompt, undefined);
  assertRuntimeIdentity(Object.values(event.systemPromptOptions.sections).join("\n"));
  assert.match(
    event.systemPromptOptions.sections.pi_herdsman_agent,
    /identity: agent:delegating-agent/,
  );
  assert.match(event.systemPromptOptions.sections.pi_herdsman_agent, /direct_owner: lead/);
  assert.match(
    event.systemPromptOptions.sections.pi_herdsman_agent,
    /direct_owner_session: a{8}-a{4}-4a{3}-8a{3}-a{12}/,
  );
  assert.match(
    event.systemPromptOptions.sections.delegating_agent_role,
    /## Delegating agent role/,
  );
  assertProtectedHandoff(event.systemPromptOptions.sections.delegating_agent_role);
  assert.doesNotMatch(
    pi.tools.find((tool) => tool.name === "list_agents")?.promptGuidelines?.join(" ") ?? "",
    /Own the assigned objective and your direct permitted agents/,
  );
  assert.doesNotMatch(event.systemPromptOptions.sections.delegating_agent_role, /message_manager/);
  assert.match(
    event.systemPromptOptions.sections.agent_definitions,
    /Use list_agents for live Agent state/,
  );
  const roster = JSON.parse(
    event.systemPromptOptions.sections.agent_definitions.split(
      "\n\nThis is the session-start definition snapshot.",
    )[0],
  );
  assert.equal(
    pi.sentMessageCalls.some(
      ({ message }: any) => message?.customType === "pi-herdsman-supervisor-state",
    ),
    false,
  );
  assert.deepEqual(
    roster.map((definition: Record<string, unknown>) => definition.name),
    ["generalist"],
  );
  assert.equal(roster[0].model, undefined);
  assert.equal(roster[0].thinking, undefined);
  assert.ok(roster[0].tools.includes("bash"));
  assert.ok(!pi.pi.getActiveTools().includes("bash"));
  assert.doesNotMatch(
    event.systemPromptOptions.sections.agent_definitions.split(
      "\n\nThis is the session-start definition snapshot.",
    )[0],
    /\n/,
  );
  const listResult = await pi.tools
    .find((tool) => tool.name === "list_agents")!
    .execute("list", {}, undefined, undefined, context);
  assert.deepEqual(
    roster,
    listResult.details.agent_definitions,
    JSON.stringify(listResult.details),
  );
  assert.match(
    event.systemPromptOptions.sections.agent_definitions,
    /"model":null,"thinking":"medium"\}$/,
  );
  context.model = { provider: "delegator", id: "local" };
  pi.pi.getThinkingLevel = () => "low";
  const nextEvent = {
    ...event,
    systemPromptOptions: { sections: {} as Record<string, string>, contextFiles: [] },
  };
  await invokeBeforeAgentStart(pi, nextEvent, context);
  const nextRoster = nextEvent.systemPromptOptions.sections.agent_definitions;
  assert.deepEqual(JSON.parse(nextRoster.split("\n\n")[0]), roster);
  assert.match(nextRoster, /"model":"delegator\/local","thinking":"low"\}$/);
  const nested = await pi.tools
    .find((tool) => tool.name === "list_agents")!
    .execute("list", {}, undefined, undefined, context);
  assert.deepEqual(nested.details.execution_inheritance, {
    model: "delegator/local",
    thinking: "low",
  });
  assert.match(
    nested.content[0].text,
    /generalist .*model delegator\/local \(inherited\) .*thinking low \(inherited\)/,
  );
  await assertLiveDelegateSchema(pi, context, "delegating-agent");
  const agentListTool = pi.tools.find((tool) => tool.name === "list_agents")!;
  const delegateTool = pi.tools.find((tool) => tool.name === "delegate_agent")!;
  assert.equal(
    Value.Check(delegateTool.parameters, {
      definition: "generalist",
      task: "review this",
    }),
    true,
  );
  assert.equal(
    Value.Check(delegateTool.parameters, {
      definition: "implementer",
      task: "review this",
    }),
    false,
  );
  assert.match(agentListTool.description, /list current owned Agent state/i);
  assert.match(agentListTool.description, /Do not use for progress polling/i);
  assert.doesNotMatch(
    agentListTool.description,
    /agent_(?:delegate|continue|steer|interrupt|reply|close|inspect|transcript)/,
  );
  assert.match(delegateTool.description, /effective tools/);
  assert.match(
    delegateTool.description,
    /potential child capabilities, not your own callable tools/,
  );
  assert.match(delegateTool.description, /Parent and child tool permissions are independent/);
  assert.match(
    delegateTool.description,
    /delegation does not grant either session the other's tools/,
  );
  assert.ok(pi.pi.getActiveTools().includes("delegate_agent"));
  assert.equal(pi.pi.getActiveTools().includes("bash"), false);
  const sharedGuidance = agentListTool.promptGuidelines?.join(" ") ?? "";
  assert.match(
    sharedGuidance,
    /prefer resume_agent if a known exact historical managed-Agent Pi session carries substantial context relevant to that task and remains eligible; otherwise use delegate_agent/,
  );
  assert.match(
    sharedGuidance,
    /Retired sessions cannot be continued while context retirement is enabled/,
  );
  assert.match(
    sharedGuidance,
    /Delegate bounded execution work when an Agent can reasonably own it and delegation is useful/,
  );
  assert.match(sharedGuidance, /delegation would add more coordination than value/);
  assert.doesNotMatch(sharedGuidance, /genuinely independent or context-heavy work/);
  for (const toolName of [
    "list_agents",
    "delegate_agent",
    "resume_agent",
    "steer_agent",
    "interrupt_agent",
    "reply_agent",
    "stop_agent",
    "inspect_agent",
    "read_agent_transcript",
  ])
    assert.ok(sharedGuidance.includes(toolName), `missing ${toolName} guidance`);
  const description =
    `${agentListTool.description} ${agentListTool.promptGuidelines?.join(" ")}`.replaceAll(
      /\s+/g,
      " ",
    );
  const role = event.systemPromptOptions.sections.delegating_agent_role.replaceAll(/\s+/g, " ");
  assert.match(
    role,
    /await_owner follows its normal eligibility rules when you have no unresolved direct-agent work/,
  );
  assert.match(role, /every such agent must itself be validly waiting on an owner answer/);
  assert.match(role, /ordinary active or pending-result agent work still blocks escalation/);
  assert.match(role, /Own the assigned objective/);
  assert.match(role, /execution scope is limited to the non-delegated remainder/);
  assert.match(
    role,
    /Agent-started agents delegate further only within the configured maximum nesting depth and\s+are leaves beyond it\. Delegate bounded execution work when an Agent can reasonably\s+own it and delegation is useful\./,
  );
  assert.doesNotMatch(
    description,
    /genuinely independent or context-heavy work|independent or unfamiliar work/,
  );
  assert.match(
    description,
    /Each unresolved unit of work has one executor\. Using delegate_agent transfers that assignment's execution ownership to the Agent until it resolves\. After delegation succeeds, stop executing, inspecting, or analyzing that delegated scope locally; do not assign overlapping work\. Continue only concrete, necessary work clearly outside the delegated scope that you still own\./,
  );
  assert.match(sharedGuidance, /Each live Agent generation exists for one assignment/);
  assert.match(sharedGuidance, /exact Pi sessions identify historical context and continuation/);
  assert.match(sharedGuidance, /physical disappearance is not completion/);
  assert.match(sharedGuidance, /A physically unknown Agent remains fail-closed/);
  for (const file of ["AGENTS\\.md", "CLAUDE\\.md", "GEMINI\\.md"])
    assert.match(sharedGuidance, new RegExp(file));
  assert.match(sharedGuidance, /do not attach or mention/i);
  assert.match(
    sharedGuidance,
    /Explicit Agent attachments must contain complete supported UTF-8 text within configured limits, or the handoff is rejected/,
  );
  assert.match(
    sharedGuidance,
    /Retained assignment evidence can instead be presented by an authorized semantic reference and retrieved with read_evidence/,
  );
  assert.doesNotMatch(description, /sole executor/);
  assert.doesNotMatch(
    description,
    /Escalate to your direct owner only when unresolved direct-agent work/,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
  setLeadEnvironment();
});

test("Manager disabled allowlist targets do not block other Agent delegation", async () => {
  setLeadEnvironment();
  const roleDirectory = join(PI_AGENT_ROOT, "coordinators", "managers");
  realFs.mkdirSync(roleDirectory, { recursive: true });
  const managerProfile = join(roleDirectory, "manager.md");
  const priorManagerProfile = realFs.existsSync(managerProfile)
    ? readFileSync(managerProfile, "utf8")
    : undefined;
  const disabledHelper = join(PI_AGENTS_DIR, "disabled-helper.md");
  writeFileSync(
    managerProfile,
    "---\nname: manager\nbodyMode: replace\nagents: [scout, disabled-helper]\n---\nCustom Manager strategy",
  );
  writeFileSync(disabledHelper, "---\nname: disabled-helper\nenabled: false\n---\nDisabled helper");
  process.env.HERDR_PANE_ID = "manager-pane";
  process.env.HERDR_TAB_ID = "manager-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `manager-contract-${randomUUID()}.sock`);
  const respond = (result: unknown) => ({
    stdout: JSON.stringify({ id: AGENT_ID, result }),
    stderr: "",
    code: 0,
  });
  let managerGitDir: string | undefined;
  let onWorkspaceGet: (() => void) | undefined;
  const managerIdentity = () => ({
    pane_id: process.env.HERDR_PANE_ID,
    tab_id: process.env.HERDR_TAB_ID,
    workspace_id: WORKSPACE,
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: LEAD_SESSION_ID,
    },
  });
  const pi = fakePi({
    activeTools: ["read", "bash"],
    allTools: REGISTERED_ROLE_TOOLS,
    exec: (command, args) =>
      command === "git"
        ? {
            stdout:
              args.includes("--git-dir") && managerGitDir
                ? managerGitDir
                : realFs.realpathSync(process.cwd()),
            stderr: "",
            code: 0,
          }
        : args[0] === "workspace" && args[1] === "get"
          ? (
              onWorkspaceGet?.(),
              respond({ workspace: { workspace_id: WORKSPACE, worktree: null } })
            )
          : args[0] === "worktree" && args[1] === "list"
            ? respond({
                source: {
                  source_workspace_id: WORKSPACE,
                  repo_key: realFs.realpathSync(process.cwd()),
                  repo_name: "project",
                },
                worktrees: [],
              })
            : isAgentList(args)
              ? respond({ agents: [managerIdentity()] })
              : args[0] === "agent" && args[1] === "get"
                ? respond({ agent: managerIdentity() })
                : isApiSnapshot(args)
                  ? respond({
                      snapshot: { agents: [], panes: [], workspaces: [] },
                    })
                  : respond({}),
  });
  const context = fakeContext(pi.entries) as any;
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(pi.pi.getSessionName(), "Flexible Lead");
    await pi.commandOptions.get("lead-orchestrate").handler("", context);
    assert.equal(pi.pi.getSessionName(), "Orchestrator Lead");
    const promptEvent = () => ({
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    });
    const beforeRoleTransition = promptEvent();
    await invokeBeforeAgentStart(pi, beforeRoleTransition, context);
    assert.match(
      beforeRoleTransition.systemPromptOptions.sections.pi_herdsman_role,
      /You are an ordinary Lead/,
    );
    const inspectGit = pi.tools.find((tool) => tool.name === "git_inspect")!;
    const manageGit = pi.tools.find((tool) => tool.name === "git_manage")!;
    for (const [tool, valid, invalid] of [
      [inspectGit, { action: "status" }, { action: "status", cwd: "/other" }],
      [
        inspectGit,
        { action: "compare", base: "main", head: "HEAD" },
        { action: "compare", base: "main" },
      ],
      [inspectGit, { action: "log", limit: 100 }, { action: "log", limit: 101 }],
      [inspectGit, { action: "log" }, { action: "status", head: "HEAD" }],
      [manageGit, { action: "fetch", remote: "origin" }, { action: "fetch", refspec: "anything" }],
      [manageGit, { action: "switch", branch: "main" }, { action: "switch" }],
      [
        manageGit,
        { action: "switch", branch: "main" },
        { action: "switch", branch: "main", remote: "origin" },
      ],
      [manageGit, { action: "fetch" }, { action: "fetch", branch: "main" }],
      [manageGit, { action: "branch", branch: "topic" }, { action: "branch" }],
      [manageGit, { action: "merge", commit: "origin/main" }, { action: "merge" }],
      [
        manageGit,
        { action: "push", remote: "origin", branch: "main", expected_head: "1".repeat(40) },
        { action: "push", remote: "origin", branch: "main" },
      ],
      [
        manageGit,
        { action: "push", remote: "origin", branch: "main", expected_head: "1".repeat(40) },
        {
          action: "push",
          remote: "origin",
          branch: "main",
          expected_head: "1".repeat(40),
          force: true,
        },
      ],
    ] as const) {
      assertPortableToolSchema(tool);
      assert.equal(Value.Check(tool.parameters, valid), true);
      await assert.rejects(
        tool.execute("invalid", invalid, undefined, undefined, context),
        /Invalid .* parameters/,
      );
    }
    for (const [tool, action] of [
      [inspectGit, "status"],
      [manageGit, "fetch"],
    ] as const) {
      assert.equal(pi.pi.getActiveTools().includes(tool.name), false);
      await assert.rejects(
        tool.execute("lead", { action }, undefined, undefined, context),
        /Verified active Manager authority/,
      );
    }
    const managerCommand = pi.commandOptions.get("manager");
    const appendEntry = pi.pi.appendEntry;
    pi.pi.appendEntry = (type, data) => {
      if (type === "pi-herdsman-role" && (data as { role?: string })?.role === "manager")
        throw new Error("Manager role write failed");
      appendEntry(type, data);
    };
    try {
      await managerCommand.handler("", context);
      assert.match(notices.join("\n"), /Manager role write failed/);
      assert.equal(pi.pi.getSessionName(), "Orchestrator Lead");
    } finally {
      pi.pi.appendEntry = appendEntry;
    }
    await managerCommand.handler("", context);
    assert.equal(pi.pi.getSessionName(), "Manager", notices.join("\n"));
    assert.equal(
      readLeadCoordinationState(supervisionRuntime(), context.sessionManager.getSessionId())?.role,
      "manager",
      notices.join("\n"),
    );
    const event = {
      systemPrompt: "base",
      systemPromptOptions: {
        sections: emptyPromptSections(),
        contextFiles: [],
      },
    };
    await invokeBeforeAgentStart(pi, event, context);
    const prompt = event.systemPromptOptions.sections.pi_herdsman_role;
    assert.deepEqual(
      pi.pi
        .getActiveTools()
        .filter((name) => name === "message_manager" || name === "message_chief"),
      ["message_chief"],
    );
    assertRuntimeIdentity(Object.values(event.systemPromptOptions.sections).join("\n"));
    assert.equal(prompt.split(AUTHORITY_GUIDANCE).length - 1, 1);
    assert.equal(prompt.split(WORK_CONTINUATION_GUIDANCE).length - 1, 1);
    assert.match(prompt, /verified Manager for this Pi session/);
    assert.match(
      prompt,
      /Use message_chief for material upward coordination or replies to Chief\./,
    );
    assert.match(prompt, /Use message_chief/);
    assert.match(
      prompt,
      /For a new objective requiring independent project-assignment ownership, use delegate_work when authorized/,
    );
    assert.match(
      prompt,
      /For assigned work, message_staff changes or coordinates the existing assignment/,
    );
    assert.match(prompt, /original assignment branch for assigned Managed Leads/);
    assert.match(prompt, /discovered target for ordinary supervised Leads/);
    assert.match(prompt, /resume_work recovers a paused assignment/);
    assert.match(
      prompt,
      /list_staff reports current assignments and direct reports, not a limit on creating another assignment/,
    );
    assert.match(prompt, /Recovery of a Lead's directly owned Agents belongs to that Lead/);
    assert.match(prompt, /Do not reconstruct child-Agent ownership/);
    assert.match(prompt, /allow the Lead to continue independently authorized work/);
    assert.match(prompt, /supervision alone grants no Agent ownership/);
    assert.doesNotMatch(prompt, /You are the Lead for this Pi session\./);
    assert.match(prompt, /Supervision is event-driven/);
    assert.match(prompt, /When further coordination depends only on staff updates/);
    assert.match(prompt, /Custom Manager strategy/);
    assert.match(prompt, /verified Manager for this Pi session/);
    assert.match(prompt, /Project execution belongs to assigned Leads/);
    assert.match(prompt, /Independent assignments remain independent by default/);
    assert.match(
      prompt,
      /Potential overlap,[\s\S]*do not justify initiating or\s+directing cross-assignment coordination/,
    );
    assert.match(prompt, /report the evidence and affected work to the user for direction/);
    assert.match(
      prompt,
      /overlapping assignments\s+or unanswered coordination messages do not themselves block project work/,
    );
    assert.match(prompt, /Keep unaffected assignments progressing independently/);
    assert.match(
      pi.tools.find((tool) => tool.name === "message_chief")?.description ?? "",
      /to your chief/,
    );
    assert.match(
      pi.tools.find((tool) => tool.name === "message_peer")?.description ?? "",
      /task-relevant communication/,
    );
    assert.doesNotMatch(prompt, /Coordinate assigned project work through Leads/);
    for (const name of [
      "list_staff",
      "inspect_staff",
      "read_staff_transcript",
      "message_staff",
      "delegate_work",
      "resume_work",
      "stop_lead",
      "remove_worktree",
      "integrate_branch",
      "git_inspect",
      "git_manage",
    ])
      assert.ok(pi.pi.getActiveTools().includes(name), `${name} is active for the Manager`);
    const switchRequest = { action: "switch", branch: "-invalid" };
    await assert.rejects(
      manageGit.execute("disabled", { action: "fetch" }, undefined, undefined, context),
      /Manager Git management is disabled/,
    );
    await assert.rejects(
      manageGit.execute("disabled", switchRequest, undefined, undefined, context),
      /Manager Git management is disabled/,
    );
    const { readConfig, updateConfig } = await import("./config.ts");
    const previousPermission = readConfig().managerGitManagementEnabled;
    const previousPush = readConfig().managerGitPushPreapprovedRepos;
    const pushRequest = {
      action: "push",
      remote: "origin",
      branch: "-invalid",
      expected_head: "1".repeat(40),
    };
    const lockPath =
      projectAssignmentPath(
        supervisionRuntime(),
        realFs.realpathSync(process.cwd()),
        "__integration__",
      ) + ".lock";
    try {
      updateConfig("managerGitManagementEnabled", true);
      await assert.rejects(
        manageGit.execute(
          "limited",
          { action: "branch", branch: "-invalid" },
          undefined,
          undefined,
          context,
        ),
        /require full local Git management/,
      );
      await assert.rejects(
        manageGit.execute(
          "limited",
          { action: "merge", commit: "origin/main" },
          undefined,
          undefined,
          context,
        ),
        /require full local Git management/,
      );
      updateConfig("managerGitManagementEnabled", "full");
      await assert.rejects(
        manageGit.execute("push-disabled", pushRequest, undefined, undefined, context),
        /Manager Git push is disabled/,
      );
      const repo = realFs.realpathSync(process.cwd());
      updateConfig("managerGitPushPreapprovedRepos", [repo]);
      onWorkspaceGet = () => {
        if (realFs.existsSync(lockPath)) updateConfig("managerGitPushPreapprovedRepos", []);
      };
      await assert.rejects(
        manageGit.execute("push-revoked", pushRequest, undefined, undefined, context),
        /Manager Git push is disabled/,
      );
      assert.equal(realFs.existsSync(lockPath), false);
      onWorkspaceGet = undefined;
      updateConfig("managerGitManagementEnabled", true);
      const mergeLock = acquireProcessLock(lockPath, { name: "integration test lock" });
      try {
        await assert.rejects(
          manageGit.execute("contended", switchRequest, undefined, undefined, context),
          /Repository mutation lock is in progress/,
        );
        await assert.rejects(
          manageGit.execute(
            "independent",
            { action: "fetch", remote: "-invalid" },
            undefined,
            undefined,
            context,
          ),
          /Fetch requires a valid configured Git remote name/,
        );
      } finally {
        mergeLock.release();
      }
      onWorkspaceGet = () => {
        if (realFs.existsSync(lockPath)) updateConfig("managerGitManagementEnabled", false);
      };
      await assert.rejects(
        manageGit.execute("revoked under lock", switchRequest, undefined, undefined, context),
        /Manager Git management is disabled/,
      );
      assert.equal(realFs.existsSync(lockPath), false);
      onWorkspaceGet = undefined;
      updateConfig("managerGitManagementEnabled", true);
      const refused = await manageGit.execute(
        "native refusal",
        switchRequest,
        undefined,
        undefined,
        context,
      );
      assert.equal(refused.details.action, "switch");
      assert.equal(refused.details.switched, false);
      assert.equal(realFs.existsSync(lockPath), false);
    } finally {
      onWorkspaceGet = undefined;
      updateConfig("managerGitManagementEnabled", previousPermission || undefined);
      updateConfig(
        "managerGitPushPreapprovedRepos",
        previousPush.length ? previousPush : undefined,
      );
    }
    managerGitDir = realFs.realpathSync(tmpdir());
    try {
      for (const [tool, action] of [
        [inspectGit, "status"],
        [manageGit, "fetch"],
      ] as const) {
        await assert.rejects(
          tool.execute("linked", { action }, undefined, undefined, context),
          /verified Manager primary checkout/,
        );
      }
    } finally {
      managerGitDir = undefined;
    }
    assert.ok(pi.pi.getActiveTools().includes("delegate_agent"));
    const listed = await pi.tools
      .find((tool) => tool.name === "list_agents")!
      .execute("list", {}, undefined, undefined, context);
    assert.deepEqual(
      listed.details.agent_definitions.map((definition: { name: string }) => definition.name),
      ["scout"],
      "the enabled allowlisted Agent remains delegable beside a disabled target",
    );
    const mergeTool = pi.tools.find((tool) => tool.name === "integrate_branch");
    assert.ok(mergeTool);
    assertPortableToolSchema(mergeTool);
    assert.deepEqual([...mergeTool.parameters.required].sort(), [
      "branch",
      "expected_head",
      "expected_target_head",
      "target_branch",
    ]);
    for (const name of [
      "inspect_staff",
      "read_staff_transcript",
      "message_staff",
      "resume_work",
      "stop_lead",
      "remove_worktree",
      "integrate_branch",
    ]) {
      assert.match(
        pi.tools.find((tool) => tool.name === name)?.parameters.properties.branch.description ?? "",
        /Original assignment branch returned by list_staff, regardless of the currently checked-out Git branch/,
        name,
      );
    }
    assert.match(
      pi.tools.find((tool) => tool.name === "delegate_work")?.parameters.properties.branch
        .description ?? "",
      /Git branch for new work/,
    );
    for (const [name, terms] of [
      ["resume_work", ["already running", "without relaunching it"]],
      ["remove_worktree", ["owned Agents", "Pending human approval performs no cleanup"]],
      [
        "integrate_branch",
        [
          "integration and cleanup can complete separately",
          "explicitly authorized",
          "If a later step fails after execution stops, it is not automatically restarted",
        ],
      ],
    ] as const) {
      const description = pi.tools.find((tool) => tool.name === name)?.description;
      for (const term of terms) assert.ok(description?.includes(term), `${name}: ${term}`);
    }
    const closeDescription = pi.tools.find((tool) => tool.name === "stop_agent")?.description;
    assert.match(closeDescription ?? "", /abandoning unfinished assignments/);
    assert.ok(!pi.tools.some((tool) => tool.name === "close_agent"));
    // Simulate a same-process reload with a buffered Manager role and no name history.
    for (let i = pi.entries.length - 1; i >= 0; i--) {
      const entry = pi.entries[i] as { type: string; customType?: string };
      if (entry.type === "session_info" || entry.customType === "pi-herdsman-session-name-owner")
        pi.entries.splice(i, 1);
    }
    await pi.events.get("session_start")![0]({ reason: "reload" }, context);
    assert.deepEqual(
      pi.entries
        .filter((entry: any) => entry.type === "session_info")
        .map((entry: any) => entry.name),
      ["Manager"],
      notices.join("\n"),
    );
    await pi.commandOptions.get("manager-leave").handler("", context);
    assert.equal(pi.pi.getSessionName(), "Orchestrator Lead");
    const restoredEvent = promptEvent();
    await invokeBeforeAgentStart(pi, restoredEvent, context);
    const restored = restoredEvent.systemPromptOptions.sections.pi_herdsman_role;
    assert.match(restored, /You are an ordinary Lead/);
    assert.match(restored, /Own architecture/);
    assert.doesNotMatch(restored, /ProjectAssignment/);
    assert.doesNotMatch(restored, /verified Manager for this Pi session/);
    assert.doesNotMatch(restored, /Supervision is event-driven/);
    assert.doesNotMatch(restored, /Custom Manager strategy/);

    pi.pi.setSessionName("API");
    await pi.commandOptions.get("manager").handler("", context);
    assert.equal(pi.pi.getSessionName(), "API");
    await pi.commandOptions.get("manager-leave").handler("", context);
    assert.equal(pi.pi.getSessionName(), "API");
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(disabledHelper, { force: true });
    if (priorManagerProfile === undefined) realFs.rmSync(managerProfile, { force: true });
    else writeFileSync(managerProfile, priorManagerProfile);
    setLeadEnvironment();
  }
});

test("delegating agents do not receive Manager supervisor projections", async (t) => {
  const mailbox = setAgentEnvironment("manager-projection-agent", ["scout"]);
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `managed-supervisor-state-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const managerId = randomUUID();
  const branch = "smoke/managed-supervisor-state";
  process.env.HERDR_WORKSPACE_ID = "linked-workspace";
  const manager = claimManagerLease({
    build: HERDSMAN_BUILD,
    piSessionId: managerId,
    paneId: "manager-pane",
    tabId: "manager-tab",
    workspaceId: WORKSPACE,
    repoKey: "repo-key",
    canonicalRepoKey: join(tmpdir(), "mock-manager-repo"),
  });
  writeProjectAssignment(runtime, {
    version: 2,
    id: sessionId,
    repoKey: "repo-key",
    branch,
    text: "assigned project",
  });
  writeLeadCoordinationState(runtime, {
    version: 1,
    role: "manager",
    instanceId: randomUUID(),
    piSessionId: managerId,
    build: HERDSMAN_BUILD,
    updatedAt: Date.now(),
  });
  const managerAgent = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: managerId,
    },
    pane_id: "manager-pane",
    tab_id: "manager-tab",
    workspace_id: WORKSPACE,
  };
  const delegateAgent = {
    agent_session: {
      source: "herdr:pi",
      agent: "pi",
      kind: "id",
      value: sessionId,
    },
    pane_id: "registered-pane",
    tab_id: "registered-tab",
    workspace_id: "linked-workspace",
  };
  const controllerState = {
    ...managedState("manager-projection-agent"),
    piSessionId: sessionId,
    piSessionFile: "/tmp/registered-agent.jsonl",
  };
  const baseExec = agentControllerExecutor(controllerState);
  t.after(() => baseExec.stopMailboxConsumer());
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "workspace" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              workspace: {
                worktree: { repo_key: "repo-key", is_linked_worktree: true },
              },
            },
          }),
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
              worktrees: [{ branch, open_workspace_id: "linked-workspace" }],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && isAgentList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agents: [managerAgent, delegateAgent] },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: [managerAgent, delegateAgent].find((a) => a.pane_id === args[2]),
            },
          }),
          stderr: "",
          code: 0,
        };
      return baseExec(command, args);
    },
  });
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId,
        definition: "agent",
        label: "manager-projection-agent",
      },
    },
  ];
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries) as any;
  try {
    const sessionStartHandlers = pi.events.get("session_start") ?? [];
    assert.equal(sessionStartHandlers.length, 2);
    await sessionStartHandlers[0](undefined, context);
    const event: any = {
      systemPromptOptions: { sections: {}, contextFiles: [] },
    };
    await invokeBeforeAgentStart(pi, event, context);
    assert.match(event.systemPromptOptions.sections.pi_herdsman_agent, /direct_owner: lead/);
    assert.equal(
      pi.sentMessageCalls.some(
        ({ message }: any) => message?.customType === "pi-herdsman-supervisor-state",
      ),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    manager.release();
    invalidateLeadCoordinationState(runtime, managerId);
    removeProjectAssignment(runtime, "repo-key", branch);
    delete process.env.HERDR_WORKSPACE_ID;
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_SOCKET_PATH;
    resetAgentMailbox(mailbox);
  }
});

test("supervised Coordinator defers startup, then publishes only with exact launch proof", async (t) => {
  for (const scenario of [
    "stale launch ID",
    "wrong terminal",
    "cancelled",
    "empty launch envelope",
    "missing launch configuration",
    "wrong launch role",
    "launch build mismatch",
    "no flag with live pending launcher",
    "no flag with conflicting terminal",
    "no flag with replaced launcher",
    "launch configuration mismatch",
    "unexpected execution failure",
    "ready",
    "delayed registration",
    "registration timeout",
    "cancelled during registration",
    "authorization replaced during registration",
    "native same-pane ambiguity",
    "native absent launch",
    "native absent launch with competing observation",
    "native absent launch with late ambiguous observation",
    "native absent launch with relative session observation",
    "native absent launch without foreground ownership",
  ]) {
    await t.test(scenario, async (t) => {
      setLeadEnvironment();
      const paneId = "coordinator-pane";
      const tabId = "coordinator-tab";
      const terminalId = "coordinator-terminal";
      const sessionId = randomUUID();
      const sessionFile = join(testTmpRoot, `${sessionId}.jsonl`);
      const launchId = randomUUID();
      const competing = scenario === "native absent launch with competing observation";
      const unverified = scenario === "native absent launch without foreground ownership";
      const lateAmbiguous = scenario === "native absent launch with late ambiguous observation";
      const relativeReport = scenario === "native absent launch with relative session observation";
      const absent = scenario.startsWith("native absent launch");
      const restoredFromAbsence = scenario === "native absent launch";
      let snapshotCount = 0;
      let registrationReads = 0;
      let registrationClock = 0;
      const delayed = scenario === "delayed registration";
      const timeout = scenario === "registration timeout";
      const cancelledDuringRegistration = scenario === "cancelled during registration";
      const replace = scenario === "authorization replaced during registration";
      const ready = scenario === "ready" || delayed;
      let replacement: Extract<CoordinatorStartAttempt, { phase: "pending" }> | undefined;
      const ambiguous = scenario === "native same-pane ambiguity";
      const livePending = scenario.startsWith("no flag with");
      const conflictingTerminal = scenario === "no flag with conflicting terminal";
      const replacedLauncher = scenario === "no flag with replaced launcher";
      const verifiedConflict = livePending && !conflictingTerminal && !replacedLauncher;
      const buildMismatch = scenario === "launch build mismatch";
      const native = absent || ambiguous || livePending;
      const attemptPaneId = absent ? "old-coordinator-pane" : paneId;
      process.env.HERDR_PANE_ID = paneId;
      process.env.HERDR_TAB_ID = tabId;
      writeFileSync(
        sessionFile,
        `${JSON.stringify({ type: "session", id: sessionId, cwd: testTmpRoot })}
`,
      );
      const entries: unknown[] = [];
      const abort = new AbortController();
      const baseContext = fakeContext(entries);
      const runtime = supervisionRuntime();
      const notifications: Array<{ message: string; level?: string }> = [];
      const context = {
        ...baseContext,
        cwd: testTmpRoot,
        signal: abort.signal,
        hasUI: true,
        ui: {
          ...baseContext.ui,
          notify(message: string, level?: string) {
            notifications.push({ message, level });
            if (scenario === "unexpected execution failure") throw new Error("UI unavailable");
          },
        },
        get model() {
          if (
            scenario === "unexpected execution failure" &&
            readCoordinatorStartAttempt(runtime, sessionId)?.phase === "claimed"
          )
            throw new Error("Private provider diagnostic must not be published");
          return baseContext.model;
        },
      };
      context.sessionManager.getSessionId = () => sessionId;
      context.sessionManager.getSessionFile = () => sessionFile;
      const configuration =
        scenario === "launch configuration mismatch"
          ? "0".repeat(64)
          : coordinatorLaunchConfiguration(
              resolveDefinition("lead", FLEXIBLE_LEAD_DEFINITION_NAME, {
                projectRoot: context.cwd,
              }),
              context.cwd,
            );
      const launchFlag =
        scenario === "empty launch envelope"
          ? ""
          : JSON.stringify({
              launchId: scenario === "stale launch ID" ? randomUUID() : launchId,
              build: buildMismatch
                ? {
                    ...HERDSMAN_BUILD,
                    sha256: (HERDSMAN_BUILD.sha256[0] === "0" ? "1" : "0").repeat(64),
                  }
                : HERDSMAN_BUILD,
              ...(scenario === "missing launch configuration"
                ? {}
                : scenario === "wrong launch role"
                  ? { projectTrusted: false }
                  : { configuration }),
            });
      const agent = {
        agent: "pi",
        name: "pi",
        pane_id: paneId,
        tab_id: tabId,
        workspace_id: WORKSPACE,
        cwd: context.cwd,
        agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: sessionId },
      };
      const base = leadExec("coordinator", "idle", sessionId);
      const admission = acquireCoordinatorAdmission();
      let admissionReleased = false;
      const inboxPath = chiefMessagePath(runtime, sessionId, randomUUID());
      const pi = fakePi({
        entries,
        flagValues: native ? undefined : new Map([[COORDINATOR_LAUNCH_FLAG, launchFlag]]),
        exec: (command, args) => {
          if (native && command === "herdr" && args[0] === "pane" && args[1] === "process-info") {
            if (absent && args[3] === paneId) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  id: AGENT_ID,
                  result: {
                    process_info: {
                      pane_id: paneId,
                      shell_pid: process.pid + 1,
                      foreground_process_group_id: unverified ? process.pid + 2 : process.pid,
                      foreground_processes: [{ pid: process.pid }, { pid: process.pid + 2 }],
                    },
                  },
                }),
                stderr: "",
              };
            }
            assert.deepEqual(args, ["pane", "process-info", "--pane", attemptPaneId]);
            return absent
              ? {
                  code: 1,
                  stdout: "",
                  stderr: JSON.stringify({ error: { code: "pane_not_found", message: "absent" } }),
                }
              : {
                  code: 0,
                  stdout: JSON.stringify({
                    id: AGENT_ID,
                    result: { process_info: { pane_id: paneId } },
                  }),
                  stderr: "",
                };
          }
          if (absent && command === "herdr" && args[0] === "api" && args[1] === "snapshot") {
            snapshotCount++;
            const relativeFile = relative(process.cwd(), sessionFile);
            const current = relativeReport
              ? {
                  ...agent,
                  agent_session: {
                    ...agent.agent_session,
                    kind: "path",
                    value: isAbsolute(relativeFile) ? "unresolved.jsonl" : relativeFile,
                  },
                }
              : agent;
            const agents = [current];
            if (competing || (lateAmbiguous && snapshotCount === 2))
              agents.push({
                ...agent,
                pane_id: "competing-pane",
                ...(lateAmbiguous
                  ? {
                      agent_session: {
                        ...agent.agent_session,
                        kind: "path",
                        value: "unresolved.jsonl",
                      },
                    }
                  : {}),
              });
            return {
              code: 0,
              stdout: JSON.stringify({
                id: AGENT_ID,
                result: {
                  snapshot: {
                    panes: [{ ...current, terminal_id: terminalId }],
                    agents,
                    workspaces: [],
                  },
                },
              }),
              stderr: "",
            };
          }
          if (
            ready &&
            !admissionReleased &&
            command === "herdr" &&
            args[0] === "pane" &&
            args[1] === "get" &&
            readCoordinatorStartAttempt(runtime, sessionId)?.phase === "claimed"
          ) {
            assert.equal(
              readLeadCoordinationState(runtime, sessionId)?.startupAttestation,
              undefined,
            );
            assert.equal(realFs.existsSync(inboxPath), true);
            // Parent timed out after claim; a verified child can still finish.
            admission.release();
            admissionReleased = true;
          }
          if (buildMismatch && command === "herdr" && args[0] === "pane" && args[1] === "get")
            assert.equal(readCoordinatorStartAttempt(runtime, sessionId)?.phase, "pending");
          if (command === "herdr" && isAgentList(args)) {
            registrationReads++;
            if (timeout && registrationReads === 1)
              setImmediate(() => {
                registrationClock += 2_000;
                t.mock.timers.tick(2_000);
              });
            if (cancelledDuringRegistration && registrationReads === 1)
              setImmediate(() => abort.abort());
            if (replace && registrationReads === 2) {
              const previous = readCoordinatorStartAttempt(runtime, sessionId);
              assert.ok(previous?.phase === "pending");
              assert.equal(settleCoordinatorStartupRecord(runtime, previous), true);
              replacement = { ...previous, launchId: randomUUID() };
              writeCoordinatorStartAttempt(runtime, replacement);
            }
          }
          const unbound = { ...agent, agent_session: null };
          const result =
            command !== "herdr"
              ? undefined
              : isAgentList(args)
                ? {
                    agents:
                      timeout ||
                      ((delayed || replace || cancelledDuringRegistration) &&
                        registrationReads === 1)
                        ? []
                        : [delayed && registrationReads === 2 ? unbound : agent],
                  }
                : args[0] === "agent" && args[1] === "get"
                  ? { agent: delayed && registrationReads === 2 ? unbound : agent }
                  : args[0] === "pane" && args[1] === "get"
                    ? {
                        pane: {
                          ...agent,
                          terminal_id:
                            scenario === "wrong terminal" || conflictingTerminal
                              ? "replacement"
                              : terminalId,
                        },
                      }
                    : undefined;
          return result
            ? { stdout: JSON.stringify({ id: AGENT_ID, result }), stderr: "", code: 0 }
            : base(command, args);
        },
      });
      try {
        // Observe an inbox drain without needing an authorized sender fixture.
        realFs.mkdirSync(dirname(inboxPath), { recursive: true });
        writeFileSync(inboxPath, "{}");
        const pending = {
          version: 2,
          phase: "pending",
          role: "lead",
          sessionId,
          sessionFile,
          launchId,
          paneId: attemptPaneId,
          tabId,
          terminalId,
          workspaceId: WORKSPACE,
          checkoutPath: context.cwd,
          createdAt: Date.now(),
          admission: replacedLauncher ? { ...admission.claim, id: randomUUID() } : admission.claim,
        } as const;
        writeCoordinatorStartAttempt(runtime, pending);
        const retained = ambiguous ? claimCoordinatorStartAttempt(runtime, pending) : pending;
        const instanceId = randomUUID();
        const foreignReadiness = ambiguous
          ? ({
              version: 1,
              role: "lead",
              piSessionId: sessionId,
              build: HERDSMAN_BUILD,
              instanceId,
              updatedAt: Date.now(),
              startupAttestation: {
                kind: "model_restore",
                assignmentId: sessionId,
                generation: instanceId,
                launchId,
                result: "no_saved_model",
              },
            } as const)
          : undefined;
        if (foreignReadiness) writeLeadCoordinationState(runtime, foreignReadiness);
        registerExtension(pi.pi as never);
        await pi.events.get("session_start")![0]({ reason: "startup" }, context);
        assert.equal(entries.length, 0);
        assert.equal(realFs.existsSync(inboxPath), true);
        assert.deepEqual(readCoordinatorStartAttempt(runtime, sessionId), retained);
        assert.deepEqual(readLeadCoordinationState(runtime, sessionId), foreignReadiness);
        if (scenario === "cancelled") abort.abort();
        if (native && !livePending) {
          admission.release();
          admissionReleased = true;
        }
        if (timeout) {
          t.mock.method(performance, "now", () => registrationClock);
          t.mock.timers.enable({ apis: ["setTimeout"] });
        }
        try {
          await pi.events.get("resources_discover")![0]({}, context);
        } finally {
          if (timeout) t.mock.restoreAll();
        }
        const attempt = readCoordinatorStartAttempt(runtime, sessionId);
        const invalidConfiguration =
          scenario === "missing launch configuration" || scenario === "wrong launch role";
        const buildError =
          "Coordinator launch build differs from the launching supervisor; restart the initiating session.";
        const failureReason = buildMismatch
          ? buildError
          : invalidConfiguration
            ? "Coordinator launch configuration is invalid"
            : scenario === "launch configuration mismatch"
              ? "Coordinator launch configuration differs from the effective definition. Verify target project trust and definition overrides before retrying."
              : scenario === "unexpected execution failure"
                ? "Coordinator initialization failed. Inspect the exact Pi session for details."
                : undefined;
        assert.equal(
          attempt?.phase,
          failureReason
            ? "failed"
            : ready || ambiguous
              ? "claimed"
              : restoredFromAbsence
                ? undefined
                : "pending",
          JSON.stringify(entries),
        );
        if (attempt?.phase === "failed") {
          assert.equal(
            attempt.failure.stage,
            invalidConfiguration || buildMismatch
              ? "identity"
              : scenario === "unexpected execution failure"
                ? "model_restore"
                : "execution",
          );
          assert.equal(attempt.failure.message, failureReason);
        }
        assert.equal(realFs.existsSync(inboxPath), !ready && !restoredFromAbsence);
        const state = readLeadCoordinationState(runtime, sessionId);
        if (ready) {
          assert.equal(admissionReleased, true);
          assert.equal(state?.startupAttestation?.launchId, launchId);
          assert.equal(state?.startupAttestation?.generation, state?.instanceId);
          assert.ok(attempt);
          writeFileSync(inboxPath, "{}");
          assert.equal(pi.pi.getFlag(COORDINATOR_LAUNCH_FLAG), launchFlag);
          await pi.events.get("session_start")![0]({ reason: "reload" }, context);
          assert.deepEqual(readCoordinatorStartAttempt(runtime, sessionId), attempt);
          assert.equal(realFs.existsSync(inboxPath), true);
          await pi.events.get("resources_discover")![0]({}, context);
          assert.equal(readCoordinatorStartAttempt(runtime, sessionId), undefined);
          assert.equal(realFs.existsSync(inboxPath), false);
          const restored = readLeadCoordinationState(runtime, sessionId);
          assert.ok(restored);
          assert.notEqual(restored?.instanceId, state?.instanceId);
          assert.equal(restored?.startupAttestation, undefined);
        } else if (restoredFromAbsence) {
          assert.ok(state);
          assert.equal(state.startupAttestation, undefined);
        } else if (livePending) {
          assert.deepEqual(attempt, retained);
          assert.equal(state, undefined);
          assert.match(
            JSON.stringify(entries),
            verifiedConflict
              ? /Coordinator launch authorization was not recognized for the pending supervised attempt/
              : /Coordinator admission is busy/,
          );
          assert.deepEqual(await pi.events.get("input")![0]({}, context), { action: "handled" });
        } else if (ambiguous || absent) {
          assert.deepEqual(attempt, retained);
          assert.deepEqual(state, foreignReadiness);
          assert.match(JSON.stringify(entries), /Native Coordinator restoration is blocked/);
          assert.match(
            JSON.stringify(entries),
            lateAmbiguous
              ? /placement changed during reconciliation/
              : /Exact Herdr placement is not proven absent/,
          );
          assert.doesNotMatch(JSON.stringify(entries), /does not match this launch/);
          assert.deepEqual(await pi.events.get("input")![0]({}, context), { action: "handled" });
        } else {
          assert.equal(state, undefined);
          if (replace) assert.ok(replacement);
          if (!failureReason) assert.deepEqual(attempt, replacement ?? retained);
        }
        const errors = notifications.filter(({ level }) => level === "error");
        if (timeout) {
          assert.equal(registrationReads, 1);
          assert.match(errors[0]?.message ?? "", /registration before the startup deadline/);
        }
        if (cancelledDuringRegistration) assert.equal(registrationReads, 1);
        if (
          ready ||
          restoredFromAbsence ||
          scenario === "cancelled" ||
          cancelledDuringRegistration
        ) {
          assert.deepEqual(errors, []);
        } else {
          assert.equal(errors.length, 1);
          assert.doesNotMatch(JSON.stringify(errors), /Private provider diagnostic/);
          if (scenario === "empty launch envelope")
            assert.equal(errors[0]?.message, "Coordinator launch envelope is invalid");
          if (buildMismatch) assert.equal(errors[0]?.message, buildError);
          if (livePending)
            assert.equal(
              errors[0]?.message,
              verifiedConflict
                ? "Coordinator launch authorization was not recognized for the pending supervised attempt. " +
                    "Execution was not admitted; inspect the exact session before retrying."
                : "Herdsman startup blocked. Inspect this session's role error.",
            );
        }
        assert.equal(pi.sentMessageCalls.length, 0);
      } finally {
        await pi.events.get("session_shutdown")?.[0]({}, context);
        if (!admissionReleased) admission.release();
        delete process.env.HERDR_PANE_ID;
        delete process.env.HERDR_TAB_ID;
        realFs.rmSync(sessionFile, { force: true });
        realFs.rmSync(inboxPath, { force: true });
      }
    });
  }
});

test("delegating roster discovery failure does not abort managed startup", async (t) => {
  const { updateConfig } = await import("./config.ts");
  updateConfig("automaticSessionNames", false);
  t.after(() => updateConfig("automaticSessionNames", undefined));
  const mailbox = setAgentEnvironment("roster-failure-agent", ["scout"]);
  const state = managedState("roster-failure-agent");
  writeAgentState(mailbox, state);
  const malformed = join(PI_AGENTS_DIR, "malformed-roster.md");
  writeFileSync(malformed, "---\nname: malformed-roster\nmodel: {not valid json\n---\nbad\n");
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: "roster-failure-agent",
      },
    },
  ];
  const pi = fakePi({ entries });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries) as any;
  try {
    const sessionStartHandlers = pi.events.get("session_start") ?? [];
    assert.equal(sessionStartHandlers.length, 2);
    await sessionStartHandlers[0](undefined, context);
    assert.equal(pi.pi.getSessionName(), "agent · roster-failure-agent");
    const nameEntry = (pi.entries as SessionEntry[]).find((entry) => entry.type === "session_info");
    const ownerEntry = (pi.entries as SessionEntry[]).find(
      (entry) => entry.type === "custom" && entry.customType === "pi-herdsman-session-name-owner",
    );
    assert.equal(nameEntry?.name, "agent · roster-failure-agent");
    assert.equal(ownerEntry?.type, "custom");
    assert.deepEqual(ownerEntry.data, {
      sessionId: context.sessionManager.getSessionId(),
      nameEntryId: nameEntry.id,
    });
    assert.ok(
      entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" &&
          /malformed-roster/.test(entry.data?.error),
      ),
    );
    assert.equal(
      entries.some((entry: any) => entry.customType === "pi_herdsman_state_error"),
      false,
    );
    assert.ok(readAgentState(mailbox));

    pi.events.get("session_shutdown")?.[0]();
    writeAgentState(mailbox, { ...state, agentLabel: "conflicting-label" });
    const firstNewEntry = entries.length;
    await sessionStartHandlers[0](undefined, context);
    const startupErrors = entries
      .slice(firstNewEntry)
      .filter(
        (entry: any) =>
          entry.customType === "pi_herdsman_definition_error" ||
          entry.customType === "pi_herdsman_state_error",
      );
    assert.ok(
      startupErrors.findIndex((entry: any) => entry.customType === "pi_herdsman_definition_error") <
        startupErrors.findIndex((entry: any) => entry.customType === "pi_herdsman_state_error"),
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(malformed, { force: true });
    delete process.env.HERDR_PANE_ID;
  }
});

test("leaf agents and active Chiefs do not receive agent definition rosters", async () => {
  const mailbox = setAgentEnvironment("leaf-agent");
  const leaf = fakePi();
  registerExtension!(leaf.pi as never);
  assert.equal(leaf.events.has("before_agent_start"), true);
  const leafContext = fakeContext() as any;
  const leafEvent: any = {
    systemPromptOptions: {
      sections: {
        delegating_agent_role: "earlier extension role",
        agent_definitions: "earlier extension definitions",
      },
      contextFiles: [],
    },
  };
  await invokeBeforeAgentStart(leaf, leafEvent, leafContext);
  assertRuntimeIdentity(Object.values(leafEvent.systemPromptOptions.sections).join("\n"));
  assert.match(
    leafEvent.systemPromptOptions.sections.pi_herdsman_agent,
    /identity: agent:leaf-agent/,
  );
  assert.match(leafEvent.systemPromptOptions.sections.pi_herdsman_agent, /direct_owner: lead/);
  assert.equal(
    leafEvent.systemPromptOptions.sections.delegating_agent_role,
    "earlier extension role",
  );
  assert.equal(
    leafEvent.systemPromptOptions.sections.agent_definitions,
    "earlier extension definitions",
  );
  leaf.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);

  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-roster-chief-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const chief = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
  });
  registerExtension!(chief.pi as never);
  const context = fakeContext(entries) as any;
  await chief.events.get("session_start")![0](undefined, context);
  const prompt = await invokeBeforeAgentStart(
    chief,
    { systemPromptOptions: { contextFiles: [] } },
    context,
  );
  assert.match(prompt?.systemPrompt ?? "", /Chief/);
  assert.doesNotMatch(prompt?.systemPrompt ?? "", /<agent_definitions>/);
  assert.equal(prompt?.message, undefined);
  const contextCall = [...chief.sentMessageCalls]
    .reverse()
    .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context");
  assert.ok(contextCall);
  assert.deepEqual(contextCall.options, { triggerTurn: false });
  assert.equal((contextCall.message as any).display, false);
  assert.match(String((contextCall.message as any).content), /status="fresh"/);
  chief.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_TAB_ID;
  delete process.env.HERDR_SOCKET_PATH;
});

test("first failed chief supervision refresh is explicitly unavailable", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `supervision-unavailable-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({
    entries,
    allTools: REGISTERED_ROLE_TOOLS,
    exec: () => {
      throw new Error("supervision unavailable");
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  await pi.events.get("session_start")![0](undefined, context);
  const result = await invokeBeforeAgentStart(
    pi,
    { systemPromptOptions: { contextFiles: [] } },
    context,
  );
  assert.equal(result?.message, undefined);
  const contextCall = [...pi.sentMessageCalls]
    .reverse()
    .find(({ message }: any) => message?.customType === "pi-herdsman-supervision-context");
  assert.ok(contextCall);
  assert.deepEqual(contextCall.options, { triggerTurn: false });
  assert.equal((contextCall.message as any).display, false);
  assert.match(String((contextCall.message as any).content), /status="unavailable"/);
  assert.match(
    String((contextCall.message as any).content),
    /Current supervision state could not be established/,
  );
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_SOCKET_PATH;
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_TAB_ID;
  setLeadEnvironment();
});

test("lead metadata reports preserve session event order", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  let releaseFirst!: () => void;
  const firstReport = new Promise<void>((resolve) => (releaseFirst = resolve));
  let reportCount = 0;
  const pi = fakePi({
    sessionName: "first name",
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "report-metadata") {
        reportCount++;
        if (reportCount === 1) await firstReport;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  const started = pi.events.get("session_start")![0](undefined, context);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await pi.events.get("session_info_changed")![0]({ name: "new name" }, context);
  releaseFirst();
  await started;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const reports = pi.calls.filter((args) => args[0] === "pane" && args[1] === "report-metadata");
  assert.equal(reports.length, 3);
  assert.ok(reports[0].includes("pi_herdsman_name=first name"));
  assert.ok(reports[1].includes("pi_herdsman_name=first name"));
  assert.ok(reports[2].includes("pi_herdsman_name=new name"));
  pi.events.get("session_shutdown")?.[0]();
  delete process.env.HERDR_PANE_ID;
});

test("superseded presentation work never uses an invalidated context", async (t) => {
  const previousTabId = process.env.HERDR_TAB_ID;
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `stale-context-${randomUUID()}.sock`);
  const paneGetStarted = testGate<void>();
  const releasePaneGet = testGate<void>();
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({
    entries,
    exec: async (command, args) => {
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (args[0] === "pane" && args[1] === "get") {
        paneGetStarted.resolve();
        await releasePaneGet.promise;
      }
      return {
        stdout: JSON.stringify({
          id: "ok",
          result: {
            pane: {
              pane_id: "lead-pane",
              workspace_id: "workspace-1",
              tab_id: "current-tab",
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  const sessionManager = context.sessionManager;
  let invalidated = false;
  Object.defineProperty(context, "sessionManager", {
    configurable: true,
    get() {
      if (invalidated) throw new Error("invalidated extension context accessed");
      return sessionManager;
    },
  });
  try {
    const starting = pi.events.get("session_start")![0](undefined, context);
    await paneGetStarted.promise;
    await starting;
    const chiefPrompt = await invokeBeforeAgentStart(
      pi,
      { systemPromptOptions: { contextFiles: [] } },
      context,
    );
    assert.match(chiefPrompt?.systemPrompt ?? "", /Chief/);
    await pi.events.get("session_shutdown")![0]();
    const errorsAfterShutdown = pi.entries.filter(
      (entry: any) => entry?.customType === "pi_herdsman_state_error",
    ).length;
    invalidated = true;
    releasePaneGet.resolve();
    await t.waitFor(() =>
      assert.ok(pi.calls.some((args) => args[0] === "pane" && args[1] === "get")),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      pi.calls.some((args) => args[0] === "tab" && args[1] === "list"),
      false,
    );
    assert.equal(
      pi.entries.filter((entry: any) => entry?.customType === "pi_herdsman_state_error").length,
      errorsAfterShutdown,
    );
    assert.deepEqual(unhandled, []);

    const replacement = fakePi({
      exec: async (command, args) => {
        if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
        const result =
          args[0] === "pane" && args[1] === "get"
            ? {
                pane: {
                  pane_id: "lead-pane",
                  workspace_id: "workspace-1",
                  tab_id: "current-tab",
                },
              }
            : args[0] === "tab" && args[1] === "list"
              ? { tabs: [{ tab_id: "current-tab", label: "1" }] }
              : {};
        return {
          stdout: JSON.stringify({ id: "ok", result }),
          stderr: "",
          code: 0,
        };
      },
    });
    registerExtension!(replacement.pi as never);
    await replacement.events.get("session_start")![0](undefined, fakeContext() as any);
    await t.waitFor(() =>
      assert.ok(
        replacement.calls.some(
          (args) => args[0] === "tab" && args[1] === "rename" && args[3] === "Lead",
        ),
      ),
    );
    await replacement.events.get("session_shutdown")![0]();
  } finally {
    releasePaneGet.resolve();
    invalidated = false;
    process.removeListener("unhandledRejection", onUnhandled);
    await pi.events.get("session_shutdown")![0]();
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
    if (previousTabId === undefined) delete process.env.HERDR_TAB_ID;
    else process.env.HERDR_TAB_ID = previousTabId;
  }
});

test("rejected held Herdr presentation ignores the invalidated context", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const started = testGate<void>();
  const release = testGate<void>();
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "get") {
        started.resolve();
        await release.promise;
        throw new Error("held Herdr operation rejected");
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  const manager = context.sessionManager;
  let invalidated = false;
  Object.defineProperty(context, "sessionManager", {
    configurable: true,
    get() {
      if (invalidated) throw new Error("invalidated extension context accessed");
      return manager;
    },
  });
  try {
    await pi.events.get("session_start")![0](undefined, context);
    await started.promise;
    await pi.events.get("session_shutdown")![0]();
    invalidated = true;
    release.resolve();
    await t.waitFor(() =>
      assert.ok(pi.calls.some((args) => args[0] === "pane" && args[1] === "get")),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    invalidated = false;
    release.resolve();
    process.removeListener("unhandledRejection", onUnhandled);
    await pi.events.get("session_shutdown")![0]();
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
  }
});

test("shutdown aborts session work before draining metadata but stays active", async () => {
  const { createLeadShutdownRuntime } = await import("./lead-runtime.ts");
  const metadataStarted = testGate<void>();
  const releaseMetadata = testGate<void>();
  const session = new AbortController();
  let active = true;
  const noOp = () => {};
  const runtime = createLeadShutdownRuntime({
    roleTransitions: {
      beginShutdownRole: noOp,
      shutdownRole: noOp,
      clearLeadContext: noOp,
    },
    clearStartupDefinitionRoster: noOp,
    leadInboxRuntime: { beginShutdown: noOp, shutdown: noOp },
    drainLeadMetadata: async () => {
      metadataStarted.resolve();
      await releaseMetadata.promise;
    },
    controller: {
      abortSession: () => session.abort(),
      clearPendingStarts: noOp,
      clearSession: noOp,
      markSessionInactive: () => {
        active = false;
      },
      stopHealthScanner: noOp,
      shutdown: noOp,
    },
    leadStatusRuntime: { shutdown: noOp },
    clearSupervisionUI: noOp,
    isRoot: () => false,
    herdRun: { shutdown: noOp },
  } as any);

  const shutdown = runtime.shutdown({} as any);
  await metadataStarted.promise;
  assert.equal(session.signal.aborted, true);
  assert.equal(active, true, "session stays active during metadata grace");
  releaseMetadata.resolve();
  await shutdown;
  assert.equal(active, false, "session becomes inactive after metadata drain");
});

test("stalled Chief shutdown metadata cannot block shutdown or replacement", async (t) => {
  const previousTabId = process.env.HERDR_TAB_ID;
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "chief-pane";
  process.env.HERDR_TAB_ID = "chief-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `stalled-metadata-${randomUUID()}.sock`);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-role",
      data: {
        sessionId: LEAD_SESSION_ID,
        role: "chief",
        leadTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      },
    },
  ];
  const metadataStarted = testGate<void>();
  const releaseMetadata = testGate<void>();
  const pi = fakePi({
    entries,
    activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
    allTools: REGISTERED_ROLE_TOOLS,
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "report-metadata") {
        metadataStarted.resolve();
        await releaseMetadata.promise;
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries) as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const prompt = await invokeBeforeAgentStart(
      pi,
      { systemPromptOptions: { contextFiles: [] } },
      context,
    );
    assert.match(prompt?.systemPrompt ?? "", /Chief/);
    const shutdown = pi.events.get("session_shutdown")![0]();
    assert.ok(shutdown instanceof Promise);
    await metadataStarted.promise;
    const shutdownResult = await Promise.race([
      shutdown.then(() => "done"),
      new Promise<string>((resolve) => setTimeout(() => resolve("stalled"), 1000)),
    ]);
    assert.equal(shutdownResult, "done");
    const replacement = fakePi({
      exec: async (command, args) => {
        if (command === "herdr" && args[0] === "pane" && args[1] === "report-metadata")
          return { stdout: "{}", stderr: "", code: 0 };
        return { stdout: "{}", stderr: "", code: 0 };
      },
    });
    registerExtension!(replacement.pi as never);
    await replacement.events.get("session_start")![0](undefined, fakeContext() as any);
    await t.waitFor(() =>
      assert.ok(
        replacement.calls.some((args) => args[0] === "pane" && args[1] === "report-metadata"),
      ),
    );
    await replacement.events.get("session_shutdown")![0]();
    releaseMetadata.resolve();

    const cleanChief = fakePi({
      entries,
      activeTools: REGISTERED_ROLE_TOOLS.map(({ name }) => name),
      allTools: REGISTERED_ROLE_TOOLS,
    });
    registerExtension!(cleanChief.pi as never);
    await cleanChief.events.get("session_start")![0](undefined, fakeContext(entries) as any);
    await cleanChief.events.get("session_shutdown")![0]();
    assert.ok(
      cleanChief.calls.some(
        (args) =>
          args[0] === "pane" &&
          args[1] === "report-metadata" &&
          args.includes("--clear-token") &&
          args.includes("pi_herdsman_role"),
      ),
      "successful Chief shutdown should clear its role token",
    );
  } finally {
    releaseMetadata.resolve();
    await pi.events.get("session_shutdown")![0]();
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
    if (previousTabId === undefined) delete process.env.HERDR_TAB_ID;
    else process.env.HERDR_TAB_ID = previousTabId;
  }
});

test("lead metadata failures do not escape the serialized queue", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `metadata-${randomUUID()}.sock`);
  let metadataCalls = 0;
  const pi = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "pane" && args[1] === "report-metadata") {
        metadataCalls++;
        if (metadataCalls === 1 || metadataCalls === 3) throw new Error("metadata unavailable");
      }
      return { stdout: "{}", stderr: "", code: 0 };
    },
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    registerExtension!(pi.pi as never);
    const context = fakeContext() as any;
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(pi.tools.some((tool) => tool.name === "message_manager"));
    await pi.events.get("session_info_changed")![0]({ name: "retry" }, context);
    await t.waitFor(() => assert.equal(metadataCalls, 2));
    const errorCount = () =>
      pi.entries.filter((entry: any) => entry?.customType === "pi_herdsman_state_error").length;
    const errorsAfterFirstFailure = errorCount();
    await pi.events.get("session_info_changed")![0]({ name: "fail after recovery" }, context);
    await t.waitFor(() => assert.equal(metadataCalls, 3));
    await t.waitFor(() => assert.equal(errorCount(), errorsAfterFirstFailure + 1));
    assert.equal(unhandled.length, 0);
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    pi.events.get("session_shutdown")?.[0]();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_SOCKET_PATH;
  }
});

test("registered message_manager projects OperationError categories to tool results", async () => {
  setLeadEnvironment();
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const tool = pi.tools.find((candidate) => candidate.name === "message_manager");
    assert.ok(tool);

    const result = await tool.execute("call-id", { message: " " }, undefined, undefined, context);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [
      { type: "text", text: "Message must contain non-whitespace text" },
    ]);
    assert.deepEqual(result.details, {
      error: {
        branchStatus: "operation_error_returned",
        category: "invalid_request",
      },
    });
    assert.doesNotMatch(JSON.stringify(result.details), /Message must|cause|message_manager/);

    const persistedResult = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "message_manager",
        toolCallId: "call-id",
        ...result,
      },
    };
    const sessionPath = join(testTmpRoot, `supervisor-message-${randomUUID()}.jsonl`);
    const sessionHeader = {
      type: "session",
      version: 3,
      id: DEFAULT_PI_SESSION_ID,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    };
    const contents: import("@earendil-works/pi-ai").JsonObject[] = [
      sessionHeader,
      {
        type: "message",
        id: "call-entry",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "message_manager",
              id: "call-id",
              arguments: { message: "MANAGER_HANDOFF_READY" },
            },
          ],
        },
      },
      persistedResult,
    ];
    contents[2] = {
      ...contents[2],
      id: "result-entry",
      parentId: "call-entry",
      timestamp: new Date().toISOString(),
    };
    writeFileSync(sessionPath, contents.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    assert.deepEqual(
      supervisorMessageDiagnostics(sessionPath, DEFAULT_PI_SESSION_ID, "MANAGER_HANDOFF_READY"),
      {
        supervisorSessionHeaderMatches: true,
        supervisorCallObserved: true,
        supervisorResultState: "error",
        supervisorErrorCategory: "invalid_request",
        supervisorHandlerBranchStatus: "operation_error_returned",
        supervisorPersistedErrorCategoryPresent: true,
        supervisorPersistedErrorCategory: "invalid_request",
      },
    );

    const nonOperationError = new Error("sensitive non-operation error");
    const hostileParams = new Proxy(
      {},
      {
        get() {
          throw nonOperationError;
        },
      },
    );
    await assert.rejects(
      tool.execute("call-id", hostileParams, undefined, undefined, context),
      (error: unknown) => error === nonOperationError,
    );
    const persistedThrownError = {
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            name: "message_manager",
            id: "call-id",
            arguments: { message: "MANAGER_HANDOFF_READY" },
          },
        ],
      },
    };
    const persistedPiThrownResult = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "message_manager",
        toolCallId: "call-id",
        isError: true,
        content: [{ type: "text", text: nonOperationError.message }],
      },
    };
    const thrownEntries = [
      sessionHeader,
      {
        ...persistedThrownError,
        id: "thrown-call-entry",
        parentId: null,
        timestamp: new Date().toISOString(),
      },
      {
        ...persistedPiThrownResult,
        id: "thrown-result-entry",
        parentId: "thrown-call-entry",
        timestamp: new Date().toISOString(),
      },
    ];
    writeFileSync(
      sessionPath,
      thrownEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    const thrownDiagnostics = supervisorMessageDiagnostics(
      sessionPath,
      DEFAULT_PI_SESSION_ID,
      "MANAGER_HANDOFF_READY",
    );
    assert.equal(thrownDiagnostics.supervisorResultState, "error");
    assert.equal(thrownDiagnostics.supervisorHandlerBranchStatus, "not_observed");
    assert.equal(thrownDiagnostics.supervisorPersistedErrorCategoryPresent, false);
    assert.equal(thrownDiagnostics.supervisorPersistedErrorCategory, "not_observed");
    assert.doesNotMatch(JSON.stringify(thrownDiagnostics), /sensitive|PRIVATE/u);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    setLeadEnvironment();
  }
});

test("registered message_manager publishes for a Lead initialized from its exact assignment", async () => {
  setLeadEnvironment();
  const sessionId = randomUUID();
  const repoKey = `registered-managed-${randomUUID()}`;
  const branch = `registered-managed-${randomUUID()}`;
  process.env.HERDR_PANE_ID = "managed-lead-pane";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `registered-managed-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  writeProjectAssignment(runtime, {
    version: 2,
    id: sessionId,
    repoKey,
    branch,
    checkoutPath: tmpdir(),
    text: "registered message supervisor integration test",
  });
  const pi = fakePi({
    allTools: [{ name: "message_manager" }],
    exec: (_command, args) =>
      args[0] === "worktree" && args[1] === "list"
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                source: {
                  repo_key: repoKey,
                  repo_name: repoKey,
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
          }
        : { stdout: "{}", stderr: "", code: 0 },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries) as any;
  context.cwd = tmpdir();
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  const sessionStart = pi.events.get("session_start")![0];
  const sessionShutdown = pi.events.get("session_shutdown")![0];
  try {
    await sessionStart(undefined, context);
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry?.customType === "pi-herdsman-session-kind" &&
          entry.data?.sessionId === sessionId &&
          entry.data?.kind === "managed" &&
          entry.data?.repoKey === repoKey &&
          entry.data?.branch === branch,
      ),
      "session_start should establish Managed identity from the current assignment",
    );
    await invokeBeforeAgentStart(
      pi,
      { systemPrompt: "base", systemPromptOptions: { sections: {} } },
      context,
    );
    assert.deepEqual(
      pi.pi
        .getActiveTools()
        .filter((name) => name === "message_manager" || name === "message_chief"),
      ["message_manager"],
    );
    const tool = pi.tools.find((candidate) => candidate.name === "message_manager");
    assert.ok(tool);
    const result = await tool.execute(
      "call-id",
      { message: "registered managed supervisor publication" },
      undefined,
      undefined,
      context,
    );
    assert.equal(result.isError, undefined);
    const messages = listProjectMessageHeaders(runtime, repoKey, branch);
    assert.equal(messages.length, 1);
    const message = readProjectMessage(runtime, repoKey, branch, messages[0]!.id);
    assert.equal(message?.fromSessionId, sessionId);
    assert.equal(message?.text, "registered managed supervisor publication");
  } finally {
    await sessionShutdown();
    for (const message of listProjectMessageHeaders(runtime, repoKey, branch))
      removeProjectMessage(runtime, repoKey, branch, message.id);
    removeProjectAssignment(runtime, repoKey, branch);
    setLeadEnvironment();
  }
});

test("Managed Lead definition-resolution failure with an exact assignment denies supervisor messaging", async () => {
  setLeadEnvironment();
  const cwd = realFs.mkdtempSync(join(tmpdir(), "managed-invalid-profile-"));
  const sessionId = randomUUID();
  const definition = "named-invalid-profile";
  const repoKey = `managed-invalid-${randomUUID()}`;
  const branch = `managed-invalid-${randomUUID()}`;
  process.env.HERDR_PANE_ID = "managed-invalid-profile-pane";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `managed-invalid-profile-${randomUUID()}.sock`);
  const runtime = supervisionRuntime();
  writeProjectAssignment(runtime, {
    version: 2,
    id: sessionId,
    repoKey,
    branch,
    definition,
    checkoutPath: cwd,
    text: "managed invalid profile regression",
  });
  const pi = fakePi({
    exec: (_command, args) =>
      args[0] === "worktree" && args[1] === "list"
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                source: {
                  repo_key: repoKey,
                  repo_name: repoKey,
                  source_workspace_id: WORKSPACE,
                },
                worktrees: [
                  {
                    path: cwd,
                    branch,
                    is_linked_worktree: true,
                    open_workspace_id: WORKSPACE,
                  },
                ],
              },
            }),
            stderr: "",
            code: 0,
          }
        : { stdout: "{}", stderr: "", code: 0 },
  });
  let managedDefinitionResolutionCalls = 0;
  registerExtensionForTest!(pi.pi as never, {
    managedLeadDefinition: (name) => {
      assert.equal(name, definition);
      managedDefinitionResolutionCalls++;
      throw new Error("invalid trusted Managed Lead execution profile");
    },
  });
  const context = fakeContext(pi.entries) as any;
  context.cwd = cwd;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => sessionId,
  };
  try {
    await pi.events.get("session_start")![0]({ reason: "new" }, context);
    assert.deepEqual(
      pi.entries.find(
        (entry): entry is { customType: string; data: unknown } =>
          typeof entry === "object" &&
          entry !== null &&
          "customType" in entry &&
          entry.customType === "pi-herdsman-coordinator-definition" &&
          "data" in entry,
      )?.data,
      { version: 1, sessionId, category: "lead", name: definition },
    );
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry?.customType === "pi-herdsman-session-kind" &&
          entry.data?.sessionId === sessionId &&
          entry.data?.kind === "managed" &&
          entry.data?.repoKey === repoKey &&
          entry.data?.branch === branch,
      ),
      "session startup must establish the exact assigned Managed identity",
    );
    assert.deepEqual(
      readProjectAssignment(runtime, repoKey, branch),
      {
        version: 2,
        id: sessionId,
        repoKey,
        branch,
        definition,
        checkoutPath: cwd,
        text: "managed invalid profile regression",
      },
      "the project assignment remains exact and valid while profile resolution fails",
    );
    await invokeBeforeAgentStart(
      pi,
      { systemPrompt: "base", systemPromptOptions: { sections: {} } },
      context,
    );
    assert.ok(managedDefinitionResolutionCalls > 0);
    assert.deepEqual(
      pi.pi
        .getActiveTools()
        .filter((name) => name === "message_manager" || name === "message_chief"),
      [],
      "a valid assignment does not restore upward tools to invalid Managed Lead execution",
    );
    const blocked = await pi.events.get("tool_call")![0](
      { toolName: "message_manager", input: { message: "must be rejected" } },
      context,
    );
    assert.equal((blocked as any)?.block, true);
  } finally {
    await pi.events.get("session_shutdown")?.[0]();
    removeProjectAssignment(runtime, repoKey, branch);
    realFs.rmSync(cwd, { recursive: true, force: true });
    setLeadEnvironment();
  }
});

test("disabled managed-agent definitions direct configuration to a Lead", async () => {
  const mailbox = setAgentEnvironment("delegating-agent", ["child"]);
  writeFileSync(
    join(PI_AGENTS_DIR, "agent.md"),
    "---\nname: agent\nenabled: false\n---\nagent instructions\n",
  );
  const parent = fakePi();
  registerExtension!(parent.pi as never);
  assert.deepEqual(parent.commands, []);
  const context = fakeAgentContext(parent.entries) as any;
  context.hasUI = true;
  const notices: string[] = [];
  context.ui.notify = (message: string) => notices.push(message);
  try {
    await parent.events.get("session_start")![0](undefined, context);
    const error = notices.find((message) => message.includes("agent is disabled"));
    assert.match(error ?? "", /enable it from a Lead session through \/herdsman → Definitions/);
    assert.doesNotMatch(error ?? "", /enable it through \/herdsman → Definitions/);
  } finally {
    parent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    setLeadEnvironment();
  }
});

test("list ignores an unrelated unnamed Herdr agent", async () => {
  setLeadEnvironment();

  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents: [
                  {
                    workspace_id: WORKSPACE,
                    pane_id: "lead-pane",
                    cwd: "/tmp",
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: LEAD_SESSION_ID,
                    },
                    // intentionally no name / herdr_agent
                  },
                ],
                panes: [
                  {
                    pane_id: "lead-pane",
                    workspace_id: WORKSPACE,
                    cwd: "/tmp",
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: LEAD_SESSION_ID,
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

  registerExtension!(pi.pi as never);
  const context = fakeContext() as any;
  await pi.events.get("session_start")![0](undefined, context);

  const result = await pi.tools
    .find((tool) => tool.name === "list_agents")!
    .execute("list", {}, undefined, undefined, context);

  assert.equal(result.details.ok, true, JSON.stringify(result.details));
  assert.deepEqual(result.details.agents, []);
  pi.events.get("session_shutdown")?.[0]();
});

test("invalid agent owner identity registers fail-closed managed hooks", async () => {
  const mailbox = setAgentEnvironment();
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = "not-a-session-id";
  const invalid = fakePi({ activeTools: ["exec"] });
  registerExtension!(invalid.pi as never);
  assert.equal(invalid.tools.length, 0);
  assert.equal(invalid.events.has("before_agent_start"), true);
  assert.equal(invalid.events.has("tool_call"), true);
  assert.equal(invalid.events.has("session_start"), true);
  const context = fakeContext() as any;
  await invalid.events.get("session_start")![0](undefined, context);
  assert.deepEqual(invalid.pi.getActiveTools(), []);
  invalid.pi.setActiveTools(["exec"]);
  await invokeBeforeAgentStart(invalid, undefined, context);
  assert.deepEqual(invalid.pi.getActiveTools(), []);
  const blocked = invalid.events.get("tool_call")![0]({ toolName: "exec" }, context);
  assert.ok(blocked && typeof blocked === "object" && "block" in blocked);
  assert.equal(blocked.block, true);
  assert.equal(readAgentState(mailbox), undefined);

  const missingDisplayMailbox = setAgentEnvironment();
  delete process.env.PI_HERDSMAN_OWNER_DISPLAY;
  const missingDisplay = fakePi();
  registerExtension!(missingDisplay.pi as never);
  assert.equal(missingDisplay.events.has("before_agent_start"), true);
  assert.equal(readAgentState(missingDisplayMailbox), undefined);
  resetAgentMailbox(missingDisplayMailbox);
});

test("invalid mailbox-intent agent environment reports the exact field", async () => {
  const mailbox = setAgentEnvironment();
  process.env.HERDR_PANE_ID = "";
  const agent = fakePi();
  registerExtension!(agent.pi as never);
  assert.equal(agent.tools.length, 0);
  const starts = agent.events.get("session_start") ?? [];
  assert.equal(starts.length, 1);
  await starts[0](undefined, fakeAgentContext(agent.entries));
  const errorEntry = agent.entries.find(
    (entry: any) => entry.customType === "pi_herdsman_state_error",
  ) as any;
  assert.ok(errorEntry);
  assert.match(errorEntry.data.error, /HERDR_PANE_ID missing/);
  resetAgentMailbox(mailbox);
  setLeadEnvironment();
});

test("managed non-TUI agents do not receive the widget", async () => {
  const mailbox = setAgentEnvironment("non-tui-agent");
  assert.equal(readAgentState(mailbox), undefined);
  const pi = fakePi();
  const context = fakeAgentContext() as any;
  context.mode = "rpc";
  let registrations = 0;
  context.ui = {
    setWidget: () => registrations++,
    notify: () => undefined,
    select: async () => "tab",
  };
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, context);
  assert.equal(registrations, 0);
  assert.ok(readAgentState(mailbox), "fresh managed session was not initialized");
  assert.equal(
    pi.entries.some((entry: any) => entry.customType === "pi_herdsman_state_error"),
    false,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
  setLeadEnvironment();
});

test("delegating managed agents refresh their status widget after controller changes", async (t) => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = join(testTmpRoot, `status-${randomUUID()}.sock`);
  const label = "status-delegating-agent";
  const mailbox = setAgentEnvironment(label, ["child"]);
  const sessionFile = join(testTmpRoot, `status-delegating-${randomUUID()}.jsonl`);
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: "session",
      version: 3,
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      timestamp: new Date().toISOString(),
      cwd: "/tmp",
    }) + "\n",
  );
  const parent = {
    ...managedState(label),
    ownerSessionId: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
    runId: process.env.PI_HERDSMAN_RUN_ID!,
    paneId: process.env.HERDR_PANE_ID!,
    piSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    piSessionFile: sessionFile,
  };
  writeAgentState(mailbox, parent);
  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label,
      },
    },
  ];
  const lifecycle = delegatedLifecycleExecutor(parent);
  t.after(() => lifecycle.stopMailboxConsumers());
  const pi = fakePi({
    entries,
    exec: (command, args, options) =>
      command === "herdr" && args[0] === "pane" && args[1] === "split"
        ? { stdout: "", stderr: "intentional test launch failure", code: 1 }
        : lifecycle.exec(command, args, options),
  });
  const context = fakeAgentContext(entries) as any;
  context.sessionManager.getSessionFile = () => sessionFile;
  context.mode = "tui";
  context.hasUI = true;
  let registrations = 0;
  let renders = 0;
  const notifications: string[] = [];
  context.ui.notify = (message: string) => notifications.push(message);
  context.ui.setWidget = (_key: string, content: any) => {
    if (typeof content !== "function") return;
    registrations++;
    content(
      { requestRender: () => renders++ },
      {
        fg: (_color: string, value: string) => value,
        bold: (value: string) => value,
      },
    );
  };
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = (() =>
    ({}) as unknown as ReturnType<typeof setInterval>) as unknown as typeof setInterval;
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(sessionFile, { force: true });
    setLeadEnvironment();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  });
  registerExtension!(pi.pi as never);
  for (const start of pi.events.get("session_start") ?? []) await start(undefined, context);
  assert.equal(registrations, 1, notifications.join("\n"));
  await t.waitFor(() => assert.ok(renders > 0));
  const initialRenders = renders;
  const delegated = pi.tools
    .find((tool) => tool.name === "delegate_agent")!
    .execute(
      "status-change",
      { definition: "child", label: "status-child", task: "refresh" },
      undefined,
      undefined,
      context,
    );
  await t.waitFor(() => {
    assert.ok(renders > initialRenders);
  });
  const result = await delegated;
  assert.equal(result.details.ok, false);
  assert.match(result.details.error.message, /intentional test launch failure/);
});

test("presentation event bursts coalesce to one controller snapshot refresh", async (t) => {
  const label = "presentation-burst-agent";
  const mailbox = setAgentEnvironment(label, ["child"]);
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\herdsman-${randomUUID()}`
      : `/tmp/h-${randomUUID()}.sock`;
  process.env.HERDR_SOCKET_PATH = socketPath;
  const sessionFile = join(testTmpRoot, `presentation-burst-${randomUUID()}.jsonl`);
  writeFileSync(
    sessionFile,
    JSON.stringify({
      type: "session",
      version: 3,
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      timestamp: new Date().toISOString(),
      cwd: "/tmp",
    }) + "\n",
  );
  const parent = {
    ...managedState(label),
    ownerSessionId: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
    runId: process.env.PI_HERDSMAN_RUN_ID!,
    paneId: process.env.HERDR_PANE_ID!,
    piSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    piSessionFile: sessionFile,
  };
  writeAgentState(mailbox, parent);
  const server = createServer();
  const sockets = new Set<Socket>();
  let subscribed!: () => void;
  const subscriptionReady = new Promise<void>((resolve) => (subscribed = resolve));
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      socket.write(
        JSON.stringify({
          id: request.id,
          result: { type: "subscription_started" },
        }) + "\n",
      );
      subscribed();
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  const entries = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: { sessionId: parent.piSessionId, definition: "agent", label },
    },
  ];
  let snapshotCalls = 0;
  const lifecycle = delegatedLifecycleExecutor(parent);
  t.after(() => lifecycle.stopMailboxConsumers());
  const pi = fakePi({
    entries,
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args)) snapshotCalls++;
      return lifecycle.exec(command, args, options);
    },
  });
  const context = fakeAgentContext(entries) as any;
  context.sessionManager.getSessionFile = () => sessionFile;
  context.mode = "tui";
  context.hasUI = true;
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  let presentationTimer: (() => void) | undefined;
  globalThis.setInterval = (() => ({})) as unknown as typeof setInterval;
  t.after(async () => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
    pi.events.get("session_shutdown")?.[0]();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetAgentMailbox(mailbox);
    realFs.rmSync(sessionFile, { force: true });
    setLeadEnvironment();
  });
  registerExtension!(pi.pi as never);
  for (const start of pi.events.get("session_start") ?? []) await start(undefined, context);
  await subscriptionReady;
  await t.waitFor(() => assert.ok(snapshotCalls > 0));
  for (let turn = 0; turn < 4; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
  const beforeBurst = snapshotCalls;

  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
    if (typeof handler === "function") {
      presentationTimer = () => handler(...args);
      return { unref() {} } as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout;
  const socket = [...sockets][0]!;
  socket.write(
    Array.from(
      { length: 8 },
      () =>
        JSON.stringify({
          event: "pane_updated",
          data: { type: "pane_updated" },
        }) + "\n",
    ).join(""),
  );
  for (let turn = 0; turn < 4 && !presentationTimer; turn++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    snapshotCalls,
    beforeBurst,
    "presentation refresh waits for its coalescing boundary",
  );
  assert.equal(typeof presentationTimer, "function");
  presentationTimer!();
  await t.waitFor(() => assert.equal(snapshotCalls, beforeBurst + 1));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    snapshotCalls,
    beforeBurst + 1,
    "one event burst must not trigger one snapshot per notification",
  );
});

for (const delegationEnabled of [false, true]) {
  for (const role of ["lead", "manager", "chief"] as const) {
    test(`${delegationEnabled ? "delegating" : "leaf"} status proves its ${role} boundary without opening transcripts`, async (t) => {
      const label = delegationEnabled ? "status-delegating-agent" : "status-lead-boundary";
      const mailbox = setAgentEnvironment(label, delegationEnabled ? ["child"] : undefined);
      process.env.HERDR_SOCKET_PATH = join(tmpdir(), `status-lead-boundary-${randomUUID()}.sock`);
      const ownerSessionId = LEAD_SESSION_ID;
      process.env.PI_HERDSMAN_OWNER_SESSION_ID = ownerSessionId;
      process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
      const leadPaneId = "status-boundary-lead-pane";
      const rootIdentity = {
        build: HERDSMAN_BUILD,
        piSessionId: ownerSessionId,
        paneId: leadPaneId,
        tabId: "status-boundary-lead-tab",
        workspaceId: WORKSPACE,
      };
      const lease =
        role === "chief"
          ? claimChiefLease(rootIdentity)
          : role === "manager"
            ? claimManagerLease({
                ...rootIdentity,
                repoKey: "repo-key",
                canonicalRepoKey: join(tmpdir(), "mock-manager-repo"),
              })
            : undefined;
      const agentSessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const agentPaneId = "status-boundary-agent-pane";
      const agentSessionFile = join(tmpdir(), `status-boundary-${randomUUID()}.jsonl`);
      process.env.HERDR_PANE_ID = agentPaneId;
      process.env.HERDR_TAB_ID = "status-boundary-tab";
      writeAgentState(
        mailbox,
        managedState(label, undefined, {
          paneId: agentPaneId,
          tabId: "status-boundary-tab",
          piSessionId: agentSessionId,
          piSessionFile: agentSessionFile,
        }),
      );
      const identity = {
        agent: "pi",
        agent_session: {
          source: "herdr:pi",
          agent: "pi",
          kind: "id",
          value: agentSessionId,
        },
        workspace_id: WORKSPACE,
        pane_id: agentPaneId,
        tab_id: "status-boundary-tab",
        cwd: "/tmp",
        agent_status: "idle",
      };
      const lead = {
        agent: "pi",
        agent_session: {
          source: "herdr:pi",
          agent: "pi",
          kind: "id",
          value: ownerSessionId,
        },
        workspace_id: WORKSPACE,
        pane_id: leadPaneId,
        tab_id: "status-boundary-lead-tab",
        cwd: "/tmp",
        agent_status: "idle",
      };
      const entries = delegationEnabled
        ? [
            {
              type: "custom",
              customType: "pi-herdsman-agent-definition",
              data: { sessionId: agentSessionId, definition: "agent", label },
            },
          ]
        : [];
      const pi = fakePi({
        entries,
        exec: (_command, args) =>
          isApiSnapshot(args)
            ? {
                stdout: JSON.stringify({
                  id: AGENT_ID,
                  result: {
                    snapshot: {
                      workspaces: [],
                      agents: [identity, lead],
                      panes: [
                        {
                          pane_id: agentPaneId,
                          workspace_id: WORKSPACE,
                          agent: "pi",
                        },
                        {
                          pane_id: leadPaneId,
                          workspace_id: WORKSPACE,
                          ...(role === "manager" ? { tab_id: lead.tab_id } : {}),
                          agent: "pi",
                        },
                      ],
                    },
                  },
                }),
                stderr: "",
                code: 0,
              }
            : { stdout: "{}", stderr: "", code: 0 },
      });
      const context = fakeAgentContext(entries) as any;
      context.sessionManager.getSessionFile = () => agentSessionFile;
      context.mode = "tui";
      context.hasUI = true;
      let widget: any;
      let registrations = 0;
      context.ui.setWidget = (_key: string, content: any) => {
        if (typeof content === "function") {
          registrations++;
          widget = content(
            { requestRender: () => undefined },
            {
              fg: (_color: string, value: string) => value,
              bold: (value: string) => value,
            },
          );
        }
      };
      const { SessionManager } = await import("@earendil-works/pi-coding-agent");
      const sessionManager = SessionManager as any;
      const originalOpen = sessionManager.open;
      const originalSetInterval = globalThis.setInterval;
      let openCalls = 0;
      let refreshTimer: TimerHandler | undefined;
      globalThis.setInterval = ((callback: TimerHandler, delay?: number) => {
        if (delay === 10_000) refreshTimer = callback;
        return {} as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval;
      t.after(() => {
        globalThis.setInterval = originalSetInterval;
        sessionManager.open = originalOpen;
        lease?.release();
        pi.events.get("session_shutdown")?.[0]();
        invalidateLeadCoordinationState(supervisionRuntime(), ownerSessionId);
        resetAgentMailbox(mailbox);
        delete process.env.HERDR_SOCKET_PATH;
        setLeadEnvironment();
      });
      sessionManager.open = (...args: any[]) => {
        openCalls++;
        return originalOpen.apply(sessionManager, args);
      };
      if (role !== "chief")
        writeLeadCoordinationState(supervisionRuntime(), {
          version: 1,
          role,
          build: HERDSMAN_BUILD,
          instanceId: randomUUID(),
          piSessionId: ownerSessionId,
          updatedAt: Date.now(),
        });
      assert.equal(readAgentState(mailbox)?.agentDefinition, undefined);
      registerExtension!(pi.pi as never);
      try {
        for (const start of pi.events.get("session_start") ?? []) await start(undefined, context);
      } finally {
        globalThis.setInterval = originalSetInterval;
      }
      assert.equal(registrations, 1);
      await t.waitFor(() =>
        assert.ok(
          widget.render(120)[0].includes(`${role} → agent:${label}`),
          widget.render(120)[0],
        ),
      );
      const header = () => widget.render(160)[0]!;
      assert.equal(typeof refreshTimer, "function");
      pi.pi.setActiveTools(["read", "codemode"]);
      (refreshTimer as () => void)();
      await t.waitFor(() => assert.match(header(), /\[read, codemode\]/));
      pi.pi.setActiveTools(["codemode"]);
      (refreshTimer as () => void)();
      await t.waitFor(() => assert.match(header(), /\[codemode\]/));
      assert.doesNotMatch(header(), /\[read\b/);
      const getActiveTools = pi.pi.getActiveTools;
      pi.pi.getActiveTools = () => {
        throw new Error("active tools unavailable");
      };
      (refreshTimer as () => void)();
      await t.waitFor(() => assert.doesNotMatch(header(), /\[codemode\]/));
      assert.match(header(), new RegExp(`${role} → agent:${label}`));
      assert.doesNotMatch(header(), /\bunavailable\b/);
      pi.pi.getActiveTools = getActiveTools;
      if (!delegationEnabled) assert.equal(openCalls, 0);
      const statusIdentity = `${delegationEnabled ? "unknown" : "agent"}:${label}`;
      if (delegationEnabled) {
        // Startup enriches legacy state; keep the periodic read's fallback observable.
        const statusState = readAgentState(mailbox)!;
        delete statusState.agentDefinition;
        writeAgentState(mailbox, statusState);
        assert.equal(readAgentState(mailbox)?.agentDefinition, undefined);
        assert.equal(typeof refreshTimer, "function");
        (refreshTimer as () => void)();
        await t.waitFor(() =>
          assert.ok(
            widget.render(120)[0].includes(`${role} → ${statusIdentity}`),
            widget.render(120)[0],
          ),
        );
      }
      const beforeRefresh = openCalls;

      if (role === "chief") {
        writeLeadCoordinationState(supervisionRuntime(), {
          version: 1,
          build: HERDSMAN_BUILD,
          instanceId: randomUUID(),
          piSessionId: ownerSessionId,
          updatedAt: Date.now(),
        });
        lead.tab_id = "different-tab";
        assert.equal(typeof refreshTimer, "function");
        (refreshTimer as () => void)();
        await t.waitFor(() =>
          assert.ok(widget.render(120)[0].includes(`? → ${statusIdentity}`), widget.render(120)[0]),
        );
      }
      invalidateLeadCoordinationState(supervisionRuntime(), ownerSessionId);
      lease?.release();
      assert.equal(typeof refreshTimer, "function");
      (refreshTimer as () => void)();
      await t.waitFor(() =>
        assert.ok(widget.render(120)[0].includes(`? → ${statusIdentity}`), widget.render(120)[0]),
      );
      assert.equal(openCalls, beforeRefresh);
    });
  }
}

test("periodic health loss reminders do not open transcripts for missing mailbox definitions", async (t) => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "health-missing-definition-pane";
  process.env.HERDR_TAB_ID = "health-missing-definition-tab";
  process.env.HERDR_SOCKET_PATH = join(tmpdir(), `health-missing-definition-${randomUUID()}.sock`);
  const label = "health-missing-definition";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const state = managedState(label, undefined, recoveryIdentity(label));
  assert.equal(state.agentDefinition, undefined);
  writeAgentState(mailbox, state);
  const pi = fakePi({
    exec: (_command, args) =>
      isApiSnapshot(args)
        ? {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: { snapshot: { agents: [], panes: [], workspaces: [] } },
            }),
            stderr: "",
            code: 0,
          }
        : { stdout: "{}", stderr: "", code: 0 },
  });
  const context = fakeContext() as any;
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const sessionManager = SessionManager as any;
  const originalOpen = sessionManager.open;
  let openCalls = 0;
  sessionManager.open = (...args: any[]) => {
    openCalls++;
    return originalOpen.apply(sessionManager, args);
  };
  registerExtension!(pi.pi as never);
  t.after(async () => {
    sessionManager.open = originalOpen;
    await pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_TAB_ID;
    delete process.env.HERDR_PANE_ID;
    setLeadEnvironment();
  });

  await pi.events.get("session_start")![0](undefined, context);
  // Startup runtime recovery may use the explicit definition fallback; count
  // only calls caused by the periodic health reconciliation below.
  openCalls = 0;
  await t.waitFor(() =>
    assert.ok(
      pi.sentMessageCalls.some(
        ({ message }: any) => message?.customType === "pi-herdsman-agent-lost",
      ),
      "health reconciliation did not publish the lost assignment reminder",
    ),
  );
  const reminder = pi.sentMessageCalls.find(
    ({ message }: any) => message?.customType === "pi-herdsman-agent-lost",
  );
  assert.ok(reminder);
  assert.equal((reminder.message as any).details.agentDefinition, "unknown");
  assert.equal(openCalls, 0);
});

test("registered inspect agent exposes process and recent activity evidence", async (t) => {
  t.after(setLeadEnvironment);
  setLeadEnvironment();
  const label = "inspect-agent";
  const identity = {
    ...recoveryIdentity(label),
    piSessionFile: join(testTmpRoot, `${label}-agent.jsonl`),
  };
  t.after(() => realFs.rmSync(identity.piSessionFile, { force: true }));
  realFs.writeFileSync(
    identity.piSessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: identity.piSessionId,
        timestamp: new Date().toISOString(),
        cwd: testTmpRoot,
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId: identity.piSessionId, definition: "agent", label },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const state = { ...managedState(label, undefined, identity), cwd: testTmpRoot };
  t.after(() => resetAgentMailbox(mailbox));
  writeAgentState(mailbox, state);
  const baseExec = agentControllerExecutor(state);
  t.after(() => baseExec.stopMailboxConsumer());
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && args[0] === "agent" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: { agent: agentFromState(state) },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "read")
        return {
          stdout: "unique-inspect-marker\n",
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: identity.paneId,
                shell_pid: 123,
                foreground_process_group_id: 456,
                foreground_processes: [{ pid: 789, argv0: "sleep", cmdline: "sleep 600" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      return baseExec(command, args, options);
    },
  });
  const context = { ...fakeContext(), cwd: testTmpRoot };
  try {
    registerExtension!(pi.pi as never);
    const tool = pi.tools.find((candidate) => candidate.name === "inspect_agent");
    assert.ok(tool);
    const result = await tool.execute(
      "inspect-fixture",
      { agent: label },
      undefined,
      undefined,
      context,
    );
    const text = result.content[0].text;
    assert.match(text, new RegExp(`Inspect agent ${label}`));
    assert.match(text, new RegExp(`Session: ${identity.piSessionId}`));
    assert.match(text, new RegExp(`Pane: ${identity.paneId}`));
    assert.match(text, /sleep 600/);
    assert.match(text, /unique-inspect-marker/);
    assert.equal(result.details.recent_output, "unique-inspect-marker");
    assert.equal(result.details.recent_output_truncated, false);
    assert.equal(result.details.process.foreground_processes[0].cmdline, "sleep 600");
    const expanded = tool.renderResult(
      { content: result.content, details: result.details },
      { expanded: true, isPartial: false },
      { fg: (_color: string, value: string) => value },
      { args: { agent: label } },
    );
    assert.match(expanded.text, /sleep 600/);
    assert.match(expanded.text, /unique-inspect-marker/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
  }
});

test("agent input accepts only the v3 Herdr control marker", async () => {
  const mailbox = setAgentEnvironment("reserved-input-agent");
  const agent = fakePi();
  const context = fakeAgentContext();
  try {
    registerExtension!(agent.pi as never);
    const starts = agent.events.get("session_start") ?? [];
    const marker = join(PI_AGENT_ROOT, "pi-herdsman", "upgrade-notice.json");
    const notices: string[] = [];
    context.hasUI = true;
    context.ui.notify = (message) => {
      notices.push(message);
    };
    realFs.rmSync(marker, { force: true });
    for (const start of starts) await start({ type: "session_start", reason: "startup" }, context);
    assert.equal(realFs.existsSync(marker), false);
    assert.ok(!notices.some((notice) => notice.includes("/skill:herdsman-upgrade")));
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
      text: "process this assignment",
      createdAt: Date.now(),
    };
    writeRequest(mailbox, request);
    const input = agent.events.get("input")![0];

    assert.deepEqual(input({ text: "ordinary" }, context), {
      action: "continue",
    });
    assert.deepEqual(input({ text: controlMarker(REQUEST_ID) }, context), {
      action: "transform",
      text: request.text,
    });
    assert.deepEqual(input({ text: `__HERDR_SUBAGENT_V1__:${REQUEST_ID}` }, context), {
      action: "continue",
    });
    assert.deepEqual(input({ text: `__HERDR_SUBAGENT_V2__:${REQUEST_ID}` }, context), {
      action: "continue",
    });
    assert.deepEqual(input({ text: "__PI_HERDSMAN_AGENT_V5__:malformed" }, context), {
      action: "handled",
    });
  } finally {
    agent.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    setLeadEnvironment();
  }
});

test("delivered owner asks retain the question in visible message details", async () => {
  setLeadEnvironment();
  const label = "ask-details-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const ask: AskRecord = {
    version: 5,
    askId: "99999999-9999-4999-8999-999999999999",
    requestId: REQUEST_ID,
    runId: managedState(label, REQUEST_ID, identity).runId,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: identity.paneId,
    piSessionId: identity.piSessionId,
    question: "Choose ALPHA or BETA",
    createdAt: Date.now(),
  };
  writeAgentState(mailbox, {
    ...managedState(label, REQUEST_ID, identity),
    pendingAskId: ask.askId,
  });
  writeAsk(mailbox, ask);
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
  const branch: unknown[] = [];
  try {
    registerExtension!(pi.pi as never);
    await pi.events.get("session_start")![0](undefined, fakeContext([], branch));
    assert.deepEqual((pi.sent[0] as any)?.details, {
      askId: ask.askId,
      question: ask.question,
      requestId: ask.requestId,
      runId: ask.runId,
      agentLabel: ask.agentLabel,
      workspaceId: ask.workspaceId,
      paneId: ask.paneId,
      piSessionId: ask.piSessionId,
    });
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("registered delegate rejects binary evidence without path-only delivery", async () => {
  setLeadEnvironment();
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = join(testTmpRoot, `evidence-${randomUUID()}.sock`);
  const label = "mixed-files-agent";
  const textPath = join(testTmpRoot, `${label}.md`);
  const binaryPath = join(testTmpRoot, `${label}.bin`);
  realFs.writeFileSync(textPath, "complete evidence");
  realFs.writeFileSync(binaryPath, Buffer.from([0, 1, 2]));
  let prompted = "";
  let submittedRequest: RequestRecord | undefined;
  const startup = startupExecutor(
    label,
    () => DEFAULT_PI_SESSION_ID,
    undefined,
    (text, request) => {
      prompted = text;
      submittedRequest = request;
    },
  );
  const pi = fakePi({ exec: startup.exec });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    const result = await pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "id",
        {
          definition: "agent",
          label,
          task: "Inspect these.",
          files: [textPath, binaryPath],
        },
        undefined,
        undefined,
        fakeContext(),
      );
    assert.equal(result.details.ok, false, JSON.stringify(result.details));
    assert.equal(submittedRequest, undefined);
    assert.equal(prompted, "");
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
    realFs.rmSync(textPath, { force: true });
    realFs.rmSync(binaryPath, { force: true });
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});
