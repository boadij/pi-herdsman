import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  RequestRecord,
  OwnerMessageRecord,
  ManagedAgentState,
  ResultRecord,
} from "./mailbox.ts";
import { claimProcessLock } from "./lock.ts";
import { herdsmanDataRoot, resultPath, resultRef } from "./storage.ts";
import support, {
  CHILD_SESSION_ID,
  DEFAULT_PI_SESSION_ID,
  PARENT_SESSION_ID,
  PI_AGENTS_DIR,
  REQUEST_ID,
  LEAD_SESSION_ID,
  AGENT_ID,
  HERDSMAN_BUILD,
  OTHER_HERDSMAN_BUILD,
  WORKSPACE,
  cascadeExecutor,
  defaultFixtureIdentity,
  delegatedLifecycleExecutor,
  delegationLockPathForTest,
  fakeContext,
  fakePi,
  fakeAgentContext,
  herdrAlias,
  isAgentList,
  isApiSnapshot,
  isHerdrList,
  isPaneClose,
  isPaneList,
  isPreservePaneStop,
  isTabClose,
  isTabList,
  listResponse,
  managedState,
  nativeSessions,
  agentControllerExecutor,
  readRequest,
  readResult,
  readOwnerMessages,
  readAgentState,
  realFs,
  recoveryIdentity,
  registerExtension,
  registerExtensionForTest,
  removeAsk,
  removeRequest,
  removeResult,
  resetAgentMailbox,
  resultEntryDetails,
  leadExec,
  runScopedHerdrAlias,
  setLeadEnvironment,
  setAgentEnvironment,
  startupExecutor,
  testTmpRoot,
  truncateModelText,
  agentMailboxPath,
  writeAsk,
  writeRequest,
  writeResult,
  writeOwnerMessage,
  writeAgentState,
  writeAgentStartupOutcome,
} from "./support.ts";
const { updateConfig } = await import("./config.ts");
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
          reply: "reply_agent",
          stop: "stop_agent",
          inspect: "inspect_agent",
          transcript: "read_agent_transcript",
        } as Record<string, string>
      )[name],
  )!;

const healthReceipt = (message: unknown) => ({ type: "custom_message", ...(message as object) });

test("recovery delivers Manager-owned results and asks only to the exact owner", async () => {
  setLeadEnvironment();
  const managerSessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const managerResult = {
    ...managedState(
      "manager-recovery-result",
      undefined,
      recoveryIdentity("manager-recovery-result"),
    ),
    ownerSessionId: managerSessionId,
    completedRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  };
  const managerAsk = {
    ...managedState("manager-recovery-ask", REQUEST_ID, recoveryIdentity("manager-recovery-ask")),
    ownerSessionId: managerSessionId,
    pendingAskId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  };
  const leadResult = {
    ...managedState("lead-recovery-result", undefined, recoveryIdentity("lead-recovery-result")),
    ownerSessionId: LEAD_SESSION_ID,
    completedRequestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  };
  const parent = {
    ...managedState("manager-recovery-root"),
    piSessionId: managerSessionId,
  };
  const states = [parent, managerResult, managerAsk, leadResult];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const [index, state] of states.entries()) {
    resetAgentMailbox(mailboxes[index]);
    writeAgentState(mailboxes[index], state);
  }
  for (const state of [managerResult, leadResult])
    writeResult(agentMailboxPath(WORKSPACE, state.agentLabel), {
      version: 5,
      runId: state.runId,
      requestId: state.completedRequestId!,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: `result for ${state.agentLabel}`,
      completedAt: Date.now(),
    });
  writeAsk(agentMailboxPath(WORKSPACE, managerAsk.agentLabel), {
    version: 5,
    askId: managerAsk.pendingAskId!,
    requestId: REQUEST_ID,
    runId: managerAsk.runId,
    ownerSessionId: managerSessionId,
    workspaceId: managerAsk.workspaceId,
    agentLabel: managerAsk.agentLabel,
    paneId: managerAsk.paneId,
    piSessionId: managerAsk.piSessionId,
    question: "Choose the Manager-owned option",
    createdAt: Date.now(),
  });
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: agentControllerExecutor(parent, states.slice(1)),
    sendMessage: (message) => {
      entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeAgentContext(entries);
  context.sessionManager.getSessionId = () => managerSessionId;
  try {
    await pi.events.get("session_start")![0](undefined, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const delivered = pi.sentMessageCalls.map(({ message }) => message as any);
    assert.ok(
      delivered.some(
        (message) =>
          message.customType === "pi-herdsman-agent-result" &&
          message.details.agentLabel === managerResult.agentLabel,
      ),
    );
    assert.ok(
      delivered.some(
        (message) =>
          message.customType === "pi-herdsman-agent-ask" &&
          message.details.agentLabel === managerAsk.agentLabel,
      ),
    );
    assert.equal(
      delivered.some(
        (message) =>
          message.customType === "pi-herdsman-agent-result" &&
          message.details.agentLabel === leadResult.agentLabel,
      ),
      false,
      "a Lead-owned result is not delivered to the Manager session",
    );
    assert.ok(readResult(mailboxes[1], managerResult.completedRequestId));
    assert.ok(readResult(mailboxes[3], leadResult.completedRequestId));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("combined status reports a completed agent as pending, not active", async () => {
  setAgentEnvironment("status-pending-parent", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const parent = managedState("status-pending-parent");
  const triggerRequestId = randomUUID();
  const pendingRequestId = triggerRequestId;
  const trigger = {
    ...managedState("status-trigger-child", undefined, recoveryIdentity("status-trigger-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/status-trigger-child.jsonl",
    completedRequestId: triggerRequestId,
  };
  const pending = {
    ...managedState("status-pending-child", undefined, recoveryIdentity("status-pending-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "22222222-2222-4222-8222-222222222222",
    piSessionFile: "/tmp/status-pending-child.jsonl",
    completedRequestId: pendingRequestId,
  };
  const settling = {
    ...managedState("status-settling-child", undefined, recoveryIdentity("status-settling-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: "/tmp/status-settling-child.jsonl",
  };
  const states = [parent, trigger, pending, settling];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  for (const [index, state] of states.entries()) writeAgentState(mailboxes[index], state);
  const writeChildResult = (
    state: ManagedAgentState,
    mailbox: string,
    requestId: string,
    text: string,
  ) =>
    writeResult(mailbox, {
      version: 5,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text,
      completedAt: Date.now(),
    });
  writeChildResult(trigger, mailboxes[1], triggerRequestId, "trigger");
  writeChildResult(pending, mailboxes[2], pendingRequestId, "pending");
  const entries: unknown[] = [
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
    exec: agentControllerExecutor(parent, [trigger, pending, settling]),
    sendMessage: (message) => {
      entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    for (const handler of pi.events.get("session_start") ?? [])
      await handler(undefined, fakeAgentContext(entries));
    const resultMessages = pi.sentMessageCalls.filter(
      ({ message }) => (message as any).customType === "pi-herdsman-agent-result",
    );
    assert.equal(resultMessages.length, 2);
    const statuses = resultMessages.map(({ message }) => (message as any).details);
    assert.deepEqual(
      new Set(statuses.map((details) => details.agentLabel)),
      new Set(["status-trigger-child", "status-pending-child"]),
    );
    assert.deepEqual(
      Object.fromEntries(statuses.map((details) => [details.agentLabel, details.resultIndex])),
      {
        "status-trigger-child": 1,
        "status-pending-child": 1,
      },
      "result indexes are scoped to each logical agent label",
    );
    assert.equal(
      statuses.filter(
        (details) =>
          details.activeDirectChildCount === 0 &&
          details.pendingDirectResultCount === 1 &&
          details.unresolvedDirectChildCount === 1,
      ).length,
      1,
      "the sibling sharing a request ID remains counted while the exact current child is excluded",
    );
    assert.equal(
      statuses.filter(
        (details) =>
          details.activeDirectChildCount === 0 &&
          details.pendingDirectResultCount === 0 &&
          details.unresolvedDirectChildCount === 0,
      ).length,
      1,
      "the exact current child is excluded once its sibling result is delivered",
    );
    assert.equal(
      resultMessages.some(({ message }) => {
        const content = String((message as any).content);
        const status = content.slice(content.lastIndexOf("Delegation status:"));
        return (
          (message as any).details.activeDirectChildCount === 0 &&
          (message as any).details.pendingDirectResultCount === 1 &&
          (message as any).details.unresolvedDirectChildCount === 1 &&
          status.startsWith(
            "Delegation status: 0 active direct agents; 1 pending direct result; 1 direct agent assignment remains unresolved.",
          ) &&
          status.includes("end the turn without concluding")
        );
      }),
      true,
    );
    assert.equal(
      pi.sentMessageCalls.some(
        ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
      ),
      false,
    );
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("conflicting same-request entries do not suppress an exact combined result", async (t) => {
  setLeadEnvironment();
  const child = {
    ...managedState("queued-child", undefined, recoveryIdentity("queued-child")),
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/queued-child.jsonl",
    completedRequestId: REQUEST_ID,
  };
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(childMailbox);
  writeAgentState(childMailbox, child);
  writeResult(childMailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "queued child result",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [
    {
      type: "custom",
      customType: "pi-herdsman-agent-definition",
      data: {
        sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        definition: "agent",
        label: process.env.PI_HERDSMAN_LABEL ?? "agent",
      },
    },
    {
      customType: "pi-herdsman-agent-result",
      details: {
        ...resultEntryDetails(child, REQUEST_ID),
        runId: "11111111-1111-4111-8111-111111111111",
        ownerSessionId: "22222222-2222-4222-8222-222222222222",
        agentLabel: "different-agent",
        paneId: "different-pane",
        piSessionId: "33333333-3333-4333-8333-333333333333",
        piSessionFile: "/tmp/different-agent.jsonl",
      },
    },
    {
      customType: "unrelated-custom-message",
      details: {
        ...resultEntryDetails(child, REQUEST_ID),
        paneId: "conflicting-pane",
        piSessionFile: "/tmp/conflicting-agent.jsonl",
      },
    },
  ];
  let queued = 0;
  const lifecycle = cascadeExecutor([child]);
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") queued++;
      else entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(entries);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(queued, 1);
    assert.ok(readResult(childMailbox, REQUEST_ID));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries((pi.sent[0] as any).details).filter(([key]) =>
          [
            "runId",
            "requestId",
            "ownerSessionId",
            "workspaceId",
            "agentLabel",
            "paneId",
            "cwd",
            "piSessionId",
            "piSessionFile",
          ].includes(key),
        ),
      ),
      resultEntryDetails(child, REQUEST_ID),
      "result persistence details must carry the complete child identity",
    );

    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    assert.equal(queued, 2, "a conflicting entry must not suppress redelivery");
    assert.ok(readResult(childMailbox, REQUEST_ID));

    entries.push({
      message: {
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(child, REQUEST_ID),
      },
    });
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(
      String((pi.sent[0] as any).content).endsWith(
        "Delegation status: 0 active direct agents; 0 pending direct results; all direct agent assignments are resolved.",
      ),
    );
    assert.equal((pi.sent[0] as any).details.unresolvedDirectChildCount, 0);
    assert.equal((pi.sent[0] as any).details.activeDirectChildCount, 0);
    assert.equal((pi.sent[0] as any).details.pendingDirectResultCount, 0);
    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    await t.waitFor(() =>
      assert.equal(
        readResult(childMailbox, REQUEST_ID),
        undefined,
        "exact persisted result did not clean up",
      ),
    );
    assert.equal(
      pi.sentMessageCalls.some(
        ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
      ),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(childMailbox);
  }
});

test("reload result recovery rejects wrong owners and replacement identities", async () => {
  const label = "reload-proof-child";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const resultFor = (state: ManagedAgentState): ResultRecord => ({
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "must not replay",
    completedAt: Date.now(),
  });

  setLeadEnvironment();
  const wrongOwner = {
    ...managedState(label, undefined, identity),
    ownerSessionId: "11111111-1111-4111-8111-111111111111",
    completedRequestId: REQUEST_ID,
  };
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, wrongOwner);
  writeResult(mailbox, resultFor(wrongOwner));
  const noLive = cascadeExecutor([]);
  const wrongOwnerPi = fakePi({ exec: noLive.exec });
  registerExtension!(wrongOwnerPi.pi as never);
  try {
    await wrongOwnerPi.events.get("session_start")![0](
      undefined,
      fakeContext(wrongOwnerPi.entries),
    );
    assert.equal(
      wrongOwnerPi.sent.some((message: any) => message.customType === "pi-herdsman-agent-result"),
      false,
    );
    assert.ok(readResult(mailbox, REQUEST_ID));
  } finally {
    wrongOwnerPi.events.get("session_shutdown")?.[0]();
  }

  setLeadEnvironment();
  const oldState = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
  };
  const replacement = {
    ...managedState(label, undefined, {
      paneId: `${label}-replacement-pane`,
      tabId: `${label}-replacement-tab`,
      piSessionId: "22222222-2222-4222-8222-222222222222",
      piSessionFile: `/tmp/${label}-replacement.jsonl`,
    }),
    runId: "33333333-3333-4333-8333-333333333333",
  };
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, oldState);
  writeResult(mailbox, resultFor(oldState));
  const replacementLifecycle = cascadeExecutor([replacement]);
  const replacementPi = fakePi({
    exec: replacementLifecycle.exec,
    persistMessages: true,
  });
  registerExtension!(replacementPi.pi as never);
  try {
    await replacementPi.events.get("session_start")![0](
      undefined,
      fakeContext(replacementPi.entries),
    );
    assert.equal(
      replacementPi.sent.some((message: any) => message.customType === "pi-herdsman-agent-result"),
      true,
    );
    assert.deepEqual(replacementLifecycle.closeOrder, []);
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    assert.equal(readAgentState(mailbox), undefined);
  } finally {
    replacementPi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("malformed disappearance proof retains failed-launch cleanup evidence", async () => {
  setLeadEnvironment();
  const label = "rollback-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  let agentGetCount = 0;
  let started = false;
  let stopped = false;
  let tabPresent = false;
  let panePresent = false;
  let malformedPostClosePaneList = false;
  let runId = "";
  let ownerSessionId = "";
  const emptyList = () => {
    const value = JSON.parse(listResponse(label));
    value.agents = [];
    return JSON.stringify({ id: AGENT_ID, result: value });
  };
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "--version")
        return { stdout: "0.8.0", stderr: "", code: 0 };
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        const validating = args[2] === "pane-start";
        if (validating) agentGetCount++;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: {
                name: validating
                  ? runScopedHerdrAlias(WORKSPACE, label, runId || AGENT_ID)
                  : args[2],
                pane_id: "pane-start",
                tab_id: "registered-tab",
                workspace_id: WORKSPACE,
                cwd: "/tmp",
                agent_session: {
                  agent: "pi",
                  kind: "id",
                  source: "herdr:pi",
                  value: validating
                    ? "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
                    : "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                },
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: tabPresent
                ? [
                    {
                      tab_id: "registered-tab",
                      label: "agents",
                      workspace_id: WORKSPACE,
                    },
                  ]
                : [],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "create") {
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator > 0) {
            const key = assignment.slice(0, separator);
            const value = assignment.slice(separator + 1);
            if (key === "PI_HERDSMAN_RUN_ID") runId = value;
            if (key === "PI_HERDSMAN_OWNER_SESSION_ID") ownerSessionId = value;
          }
        }
        tabPresent = panePresent = true;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tab: {
                tab_id: "registered-tab",
                label: "agents",
                workspace_id: WORKSPACE,
              },
              root_pane: {
                pane_id: "pane-start",
                terminal_id: "terminal-start",
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (isPaneList(args)) {
        if (malformedPostClosePaneList) {
          malformedPostClosePaneList = false;
          return {
            stdout: JSON.stringify({ id: AGENT_ID, result: {} }),
            stderr: "",
            code: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: panePresent
                ? [
                    {
                      pane_id: "pane-start",
                      tab_id: "registered-tab",
                      workspace_id: WORKSPACE,
                      terminal_id: "terminal-start",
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
      if (args[0] === "pane" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: {
                pane_id: "pane-start",
                tab_id: "registered-tab",
                workspace_id: WORKSPACE,
                terminal_id: "terminal-start",
                cwd: "/tmp",
                ...(stopped
                  ? {}
                  : {
                      agent_session: {
                        agent: "pi",
                        kind: "id",
                        source: "herdr:pi",
                        value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                      },
                    }),
              },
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
                pane_id: "pane-start",
                shell_pid: 123,
                foreground_process_group_id: !started || stopped ? 123 : 456,
                foreground_processes:
                  !started || stopped
                    ? [{ pid: 123, argv0: "/bin/zsh" }]
                    : [{ pid: 456, argv0: "pi" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && (args[1] === "run" || args[1] === "wait-output")) {
        if (args[1] === "run") {
          const value = (key: string) =>
            new RegExp(`${key}='([^']*)'`).exec(args.at(-1) ?? "")?.[1];
          runId = value("PI_HERDSMAN_RUN_ID") ?? runId;
          ownerSessionId = value("PI_HERDSMAN_OWNER_SESSION_ID") ?? ownerSessionId;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isAgentList(args) || isApiSnapshot(args))
        return {
          stdout:
            started && !stopped
              ? (() => {
                  const value = JSON.parse(listResponse(label));
                  const alias = runScopedHerdrAlias(WORKSPACE, label, runId);
                  value.agents[0].herdr_agent = alias;
                  value.agents[0].name = alias;
                  value.agents[0].pane_id = "pane-start";
                  value.agents[0].tab_id = "registered-tab";
                  value.snapshot = {
                    workspaces: [],
                    agents: value.agents,
                    panes: [
                      {
                        pane_id: "pane-start",
                        workspace_id: WORKSPACE,
                        cwd: "/tmp",
                        agent_session: value.agents[0].agent_session,
                      },
                    ],
                  };
                  return JSON.stringify({ id: AGENT_ID, result: value });
                })()
              : JSON.stringify({
                  id: AGENT_ID,
                  result: {
                    ...JSON.parse(emptyList()).result,
                    snapshot: { agents: [], panes: [], workspaces: [] },
                  },
                }),
          stderr: "",
          code: 0,
        };
      if (isPaneClose(args))
        throw new Error("created tab must not be closed through its root pane");
      if (isTabClose(args)) {
        assert.equal(args[2], "registered-tab");
        assert.equal(tabPresent, true);
        assert.equal(panePresent, true);
        tabPresent = false;
        panePresent = false;
        malformedPostClosePaneList = true;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isPreservePaneStop(args)) {
        stopped = true;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      started = true;
      writeAgentState(mailbox, {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: "pane-start",
        piSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        piSessionFile: "/tmp/registered-agent.jsonl",
        cwd: "/tmp",
        updatedAt: Date.now(),
      });
      writeAgentStartupOutcome(mailbox, {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: "pane-start",
        status: "ready",
      });
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            tab_id: "registered-tab",
            tab_label: "agents",
            pane_id: "pane-start",
            cwd: "/tmp",
            herdr_agent: herdrAlias(label),
            created_tab: false,
            created_pane: true,
            agent: {
              name: args[2],
              pane_id: "pane-start",
              tab_id: "registered-tab",
              workspace_id: WORKSPACE,
              cwd: "/tmp",
              agent_session: {
                agent: "pi",
                kind: "id",
                source: "herdr:pi",
                value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              },
            },
            runtime_identity: {
              herdr_agent: herdrAlias(label),
              herdr_kind: "pi",
              agent_definition: null,
              model: null,
              thinking: null,
              cwd: "/tmp",
              resumed: false,
              session_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              session_name: null,
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  const result = await agentTool(pi, "delegate").execute(
    "id",
    {
      definition: "agent",
      label,
      task: "fresh lifecycle task",
    },
    undefined,
    undefined,
    fakeContext(),
  );
  assert.equal(result.details.error.category, "rollback_failure");
  assert.equal(result.details.truncated, false);
  assert.equal(result.details.error.retryAttempted, true);
  assert.equal(result.details.error.primary.category, "target_not_found");
  assert.equal(result.details.error.primary.message, "live Herdr agent Pi session mismatch");
  assert.match(
    result.details.error.cleanup.message,
    /pane list disappearance proof is unavailable/,
  );
  assert.match(
    (result.content[0] as { text: string }).text,
    /Primary:.*category=target_not_found/s,
  );
  assert.match((result.content[0] as { text: string }).text, /Cleanup:.*operation=rollback/s);
  assert.match(
    (result.content[0] as { text: string }).text,
    /Next action: Resolve the reported cleanup failure before retrying\./,
  );
  const rendered = agentTool(pi, "delegate").renderResult(
    { content: result.content, details: result.details },
    { expanded: true, isPartial: false },
    {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    },
    {
      args: {
        definition: "agent",
        task: "fresh lifecycle task",
      },
    },
  );
  assert.match(rendered.text, /category: rollback_failure/);
  assert.match(rendered.text, /message: Agent launch failed and rollback was incomplete\./);
  assert.match(
    rendered.text,
    /identity: label=rollback-agent, paneId=pane-start, tabId=registered-tab/,
  );
  assert.match(rendered.text, /next: Resolve the reported cleanup failure before retrying\./);
  assert.match(
    rendered.text,
    /primary: category=target_not_found, message=live Herdr agent Pi session mismatch/,
  );
  assert.match(rendered.text, /cleanup: .*operation=rollback/);
  assert.equal(agentGetCount, 1);
  assert.equal(
    pi.calls.some((args) => isPreservePaneStop(args)),
    true,
  );
  assert.equal(
    pi.calls.some((args) => isTabClose(args)),
    true,
  );
  assert.equal(
    pi.calls.some((args) => isPaneClose(args)),
    false,
  );
  assert.equal(tabPresent, false);
  assert.equal(panePresent, false);
  assert.equal(readAgentState(mailbox)?.agentLabel, label);
  assert.equal(
    pi.entries.some((entry: any) => entry.customType === "pi_herdsman_cleanup_error"),
    true,
  );
  const listed = await agentTool(pi, "list").execute("id", {}, undefined, undefined, fakeContext());
  assert.equal(listed.details.agents.length, 1);
  assert.equal(listed.details.agents[0].state, "lost");
  assert.deepEqual(listed.details.agents[0].available_tools, ["stop_agent"]);
  assert.equal(listed.details.cleanup_errors, undefined);
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("startup executor identity overrides are explicit and consistent", () => {
  const label = "session-observation-fixture";
  const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const defaultFixture = startupExecutor(label, (count) => (count === 1 ? sessionId : null));
  const explicitFixture = startupExecutor(
    label,
    () => sessionId,
    undefined,
    undefined,
    false,
    undefined,
    "/tmp",
    AGENT_ID,
    false,
    false,
    false,
    undefined,
    "/tmp/registered-agent.jsonl",
    sessionId,
  );
  try {
    const agentSession = (fixture: ReturnType<typeof startupExecutor>) =>
      JSON.parse(fixture.exec("herdr", ["agent", "get", "fixture-alias"]).stdout).result.agent
        .agent_session.value;
    assert.equal(agentSession(defaultFixture), DEFAULT_PI_SESSION_ID);
    assert.equal(agentSession(explicitFixture), sessionId);
    assert.equal(
      JSON.parse(explicitFixture.exec("herdr", ["pane", "get"]).stdout).result.pane.agent_session
        .value,
      sessionId,
    );

    const started = JSON.parse(
      explicitFixture.exec("herdr", ["agent", "start", "fixture-alias"]).stdout,
    ).result;
    assert.equal(started.agent.agent_session.value, sessionId);
    assert.equal(started.runtime_identity.session_id, sessionId);
    assert.equal(readAgentState(mailbox)?.piSessionId, sessionId);
  } finally {
    defaultFixture.stopMailboxConsumer();
    explicitFixture.stopMailboxConsumer();
    resetAgentMailbox(mailbox);
  }
});

test("rollback requires disappearance proof after a successful close", async () => {
  setLeadEnvironment();
  const label = "persistent-close-agent";
  const startup = startupExecutor(
    label,
    (count) => (count === 1 ? "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" : DEFAULT_PI_SESSION_ID),
    undefined,
    undefined,
    false,
    undefined,
    "/tmp",
    AGENT_ID,
  );
  let closeSucceeded = false;
  let paneRemainsAfterClose = false;
  let agentStarted = false;
  let agentInterrupted = false;
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info") {
        const payload = JSON.parse(result.stdout);
        payload.result.process_info.foreground_process_group_id =
          agentStarted && !agentInterrupted ? 456 : 123;
        payload.result.process_info.foreground_processes = agentInterrupted
          ? [{ pid: 123, argv0: "/bin/zsh" }]
          : agentStarted
            ? [
                { pid: 123, argv0: "/bin/zsh" },
                { pid: 456, argv0: "pi" },
              ]
            : [{ pid: 123, argv0: "/bin/zsh" }];
        result.stdout = JSON.stringify(payload);
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") agentStarted = true;
      if (command === "herdr" && isPreservePaneStop(args)) agentInterrupted = true;
      if (command === "herdr" && isTabClose(args)) {
        assert.equal(result.code, 0);
        closeSucceeded = true;
      }
      if (command === "herdr" && isPaneList(args) && closeSucceeded) {
        const payload = JSON.parse(result.stdout);
        paneRemainsAfterClose = payload.result.panes.some(
          (pane: { pane_id?: string }) => pane.pane_id === "startup-pane",
        );
      }
      return result;
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    const result = await agentTool(pi, "delegate").execute(
      "id",
      {
        definition: "agent",
        label,
        task: "leave cleanup evidence",
      },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "rollback_failure");
    assert.equal(result.details.error.primary.category, "target_not_found");
    assert.equal(result.details.error.cleanup.category, "internal_failure");
    assert.match(
      result.details.error.cleanup.message,
      /tab startup-tab did not disappear after close/,
    );
    assert.equal(result.details.error.ids.label, label);
    assert.equal(result.details.error.ids.paneId, "startup-pane");
    assert.equal(result.details.error.ids.tabId, "startup-tab");
    assert.equal(closeSucceeded, true);
    assert.equal(paneRemainsAfterClose, true);
    assert.equal(readAgentState(startup.mailbox)?.agentLabel, label);
    assert.equal(
      pi.entries.some((entry: any) => entry.customType === "pi_herdsman_cleanup_error"),
      true,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(startup.mailbox);
  }
});

test("assignment rollback retains primary failure and actionable cleanup details", async () => {
  setLeadEnvironment();
  const label = "rollback-detail-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  let runId = "";
  let ownerSessionId = "";
  let splitCreated = false;
  let rollbackStarted = false;
  const emptyList = () => {
    const value = JSON.parse(listResponse(label));
    value.agents = [];
    return JSON.stringify({ id: AGENT_ID, result: value });
  };
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "--version")
        return { stdout: "0.8.0", stderr: "", code: 0 };
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        if (args[2] !== "detail-pane") rollbackStarted = true;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: {
                name:
                  args[2] === "detail-pane"
                    ? runScopedHerdrAlias(WORKSPACE, label, runId || AGENT_ID)
                    : args[2],
                pane_id: "detail-pane",
                tab_id: "registered-tab",
                workspace_id: WORKSPACE,
                cwd: "/tmp",
                agent_session: {
                  agent: "pi",
                  kind: "id",
                  source: "herdr:pi",
                  value:
                    args[2] === "detail-pane"
                      ? "wrong-session"
                      : "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                },
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command !== "herdr") return { stdout: "{}", stderr: "", code: 0 };
      if (isTabList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: [
                {
                  tab_id: "registered-tab",
                  label: "agents",
                  workspace_id: WORKSPACE,
                },
              ],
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
                  pane_id: "detail-pane",
                  tab_id: "registered-tab",
                  workspace_id: WORKSPACE,
                  terminal_id: "detail-terminal",
                  cwd: "/tmp",
                  foreground_cwd: "/tmp",
                  agent_status: splitCreated ? "unknown" : "idle",
                },
              ],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "tab" && args[1] === "create") {
        splitCreated = true;
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          if (assignment.startsWith("PI_HERDSMAN_RUN_ID=")) runId = assignment.slice(19);
          if (assignment.startsWith("PI_HERDSMAN_OWNER_SESSION_ID="))
            ownerSessionId = assignment.slice(29);
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tab: { tab_id: "registered-tab" },
              root_pane: {
                pane_id: "detail-pane",
                terminal_id: "detail-terminal",
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "layout")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              layout: {
                workspace_id: WORKSPACE,
                tab_id: "registered-tab",
                panes: [{ pane_id: "detail-pane", rect: { width: 100, height: 40 } }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (args[0] === "pane" && args[1] === "split") {
        splitCreated = true;
        for (let i = 0; i < args.length - 1; i++) {
          if (args[i] !== "--env") continue;
          const assignment = args[i + 1]!;
          const separator = assignment.indexOf("=");
          if (separator <= 0) continue;
          const key = assignment.slice(0, separator);
          const value = assignment.slice(separator + 1);
          if (key === "PI_HERDSMAN_RUN_ID") runId = value;
          if (key === "PI_HERDSMAN_OWNER_SESSION_ID") ownerSessionId = value;
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: { pane_id: "detail-pane", terminal_id: "detail-terminal" },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "pane" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: {
                pane_id: "detail-pane",
                tab_id: "registered-tab",
                workspace_id: WORKSPACE,
                terminal_id: "detail-terminal",
                cwd: "/tmp",
                agent_session: {
                  agent: "pi",
                  kind: "id",
                  source: "herdr:pi",
                  value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                },
              },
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
                pane_id: "detail-pane",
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
        if (args[1] === "run") {
          const value = (key: string) =>
            new RegExp(`${key}='([^']*)'`).exec(args.at(-1) ?? "")?.[1];
          runId = value("PI_HERDSMAN_RUN_ID") ?? runId;
          ownerSessionId = value("PI_HERDSMAN_OWNER_SESSION_ID") ?? ownerSessionId;
        }
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (isAgentList(args) || isApiSnapshot(args)) {
        if (rollbackStarted && isAgentList(args))
          return { stdout: emptyList(), stderr: "", code: 0 };
        return {
          stdout: (() => {
            const value = JSON.parse(listResponse(label));
            const alias = runScopedHerdrAlias(WORKSPACE, label, runId);
            value.agents[0].herdr_agent = alias;
            value.agents[0].name = alias;
            value.agents[0].pane_id = "detail-pane";
            value.agents[0].tab_id = "registered-tab";
            value.agents.push({
              herdr_kind: "pi",
              workspace_id: WORKSPACE,
              pane_id: "unmanaged-root-pane",
              cwd: "/tmp",
            });
            value.snapshot = {
              workspaces: [],
              agents: value.agents,
              panes: [
                {
                  pane_id: "detail-pane",
                  workspace_id: WORKSPACE,
                  cwd: "/tmp",
                  agent_session: value.agents[0].agent_session,
                },
                {
                  pane_id: "unmanaged-root-pane",
                  workspace_id: WORKSPACE,
                  cwd: "/tmp",
                },
              ],
            };
            return JSON.stringify({ id: AGENT_ID, result: value });
          })(),
          stderr: "",
          code: 0,
        };
      }
      if (isPreservePaneStop(args))
        return {
          stdout: "",
          stderr: `error: preserved pane identity did not settle: {"pane_id":"detail-pane","workspace_id":"${WORKSPACE}"}`,
          code: 1,
        };
      writeAgentState(mailbox, {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: "detail-pane",
        piSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        piSessionFile: "/tmp/registered-agent.jsonl",
        cwd: "/tmp",
        updatedAt: Date.now(),
      });
      writeAgentStartupOutcome(mailbox, {
        version: 5,
        build: HERDSMAN_BUILD,
        runId,
        ownerSessionId,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: "detail-pane",
        status: "ready",
      });
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            tab_id: "registered-tab",
            tab_label: "agents",
            pane_id: "detail-pane",
            cwd: "/tmp",
            herdr_agent: herdrAlias(label),
            created_tab: false,
            created_pane: true,
            agent: {
              name: args[2],
              pane_id: "detail-pane",
              tab_id: "registered-tab",
              workspace_id: WORKSPACE,
              cwd: "/tmp",
              agent_session: {
                agent: "pi",
                kind: "id",
                source: "herdr:pi",
                value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              },
            },
            runtime_identity: {
              herdr_agent: herdrAlias(label),
              herdr_kind: "pi",
              agent_definition: null,
              model: null,
              thinking: null,
              cwd: "/tmp",
              resumed: false,
              session_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              session_name: null,
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  const result = await agentTool(pi, "delegate").execute(
    "id",
    {
      definition: "agent",
      label,
      task: "rollback details",
    },
    undefined,
    undefined,
    fakeContext(),
  );
  assert.equal(result.details.error.category, "rollback_failure");
  assert.equal(result.details.error.primary.category, "target_not_found");
  assert.match(result.details.error.primary.message, /integration|session/i);
  assert.equal(result.details.error.cleanup.category, "internal_failure");
  assert.equal(result.details.error.ids.label, label);
  assert.equal(result.details.error.ids.paneId, "detail-pane");
  assert.match(
    result.details.error.cleanup.message,
    /tab registered-tab did not disappear after close/,
  );
  assert.equal(
    pi.calls.some((args) => isPaneClose(args)),
    false,
  );
  assert.equal(readAgentState(mailbox)?.agentLabel, label);
  assert.equal(
    pi.entries.some((entry: any) => entry.customType === "pi_herdsman_cleanup_error"),
    true,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("recovery requires the official session and retries one failed delivery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  setLeadEnvironment();
  const label = "recovery-agent";
  const identity = {
    ...recoveryIdentity(label),
    piSessionFile: join(testTmpRoot, `${label}-session.jsonl`),
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  nativeSessions.set(identity.piSessionFile, {
    id: identity.piSessionId,
    path: identity.piSessionFile,
    cwd: "/tmp",
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: { sessionId: identity.piSessionId, definition: "agent", label },
      },
    ],
  });
  t.after(() => {
    nativeSessions.delete(identity.piSessionFile);
  });
  writeFileSync(identity.piSessionFile, "{}", "utf8");
  resetAgentMailbox(mailbox);
  const retryState = managedState(label, undefined, identity);
  retryState.completedRequestId = REQUEST_ID;
  writeAgentState(mailbox, retryState);
  const scoutText = "scout discovered SECRET implementation details";
  const scoutPresentation = truncateModelText(scoutText, {
    keep: "head",
    sessionId: identity.piSessionId,
    key: REQUEST_ID,
    requestId: REQUEST_ID,
    persist: "completion",
  });
  assert.equal(scoutPresentation.resultRef, `result:${REQUEST_ID}`);
  assert.equal(readFileSync(resultPath(REQUEST_ID), "utf8"), scoutText);
  const result: ResultRecord = {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: identity.paneId,
    status: "completed",
    text: scoutText,
    completedAt: Date.now(),
  };
  writeResult(mailbox, result);
  const mismatch = fakePi({
    exec: leadExec(
      label,
      "working",
      "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      undefined,
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(mismatch.pi as never);
  await mismatch.events.get("session_start")![0](undefined, fakeContext(mismatch.entries));
  t.mock.timers.tick(250);
  await Promise.resolve();
  assert.equal(mismatch.sent.length, 0);
  assert.ok(readResult(mailbox, REQUEST_ID));
  mismatch.events.get("session_shutdown")?.[0]();

  resetAgentMailbox(mailbox);
  const removalState = managedState(label, undefined, identity);
  removalState.completedRequestId = REQUEST_ID;
  writeAgentState(mailbox, removalState);
  writeResult(mailbox, result);
  const lifecycle = cascadeExecutor([removalState]);
  let attempts = 0;
  let delivered = "";
  let deliveredDetails: any;
  const attemptedRefs: string[] = [];
  const transientFailures = 5;
  let successful = 0;
  const previousRequestId = randomUUID();
  const entries: unknown[] = [
    {
      customType: "pi-herdsman-agent-result",
      details: {
        ...resultEntryDetails(removalState, previousRequestId),
        status: "completed",
        resultIndex: 1,
        resultRef: resultRef(previousRequestId),
      },
    },
  ];
  const recovering = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") {
        delivered = String((message as any).content ?? "");
        deliveredDetails = (message as any).details;
        const match = /Result ref: (result:[^\s]+)/.exec(delivered);
        assert.ok(match, "every publication attempt should retain its result ref");
        attemptedRefs.push(match[1]);
        attempts++;
        if (attempts <= transientFailures) throw new Error("transient");
        successful++;
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(removalState, REQUEST_ID),
        });
      } else entries.push(message);
    },
  });
  registerExtension!(recovering.pi as never);
  await recovering.events.get("session_start")![0](undefined, fakeContext(entries));
  assert.equal(attempts, 1);
  assert.ok(
    readResult(mailbox, REQUEST_ID),
    "a rejected send must retain the durable result for retry",
  );
  for (let index = 0; index < transientFailures; index++) {
    t.mock.timers.tick(250);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(attempts, index + 2);
  }
  assert.equal(attempts, transientFailures + 1);
  assert.equal(successful, 1);
  for (let index = 0; index < 5; index++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(recovering.sentUsers.length, 0);
  assert.match(
    delivered,
    new RegExp(`^Agent result · agent=${label} · definition=agent · status=completed`),
  );
  assert.doesNotMatch(delivered.split("\n\n")[0], /\bsession=/);
  assert.match(
    delivered,
    new RegExp(`To continue this session, use resume_agent with session="result:${label}#2"\\.`),
  );
  assert.deepEqual(attemptedRefs, Array(transientFailures + 1).fill(`result:${label}#2`));
  assert.doesNotMatch(delivered, /Agent result source:/);
  assert.equal(
    readFileSync(resultPath(REQUEST_ID), "utf8"),
    [
      `Agent result source: ${JSON.stringify({
        agent: label,
        definition: "agent",
        cwd: removalState.cwd,
        piSessionId: identity.piSessionId,
      })}`,
      scoutText,
    ].join("\n\n"),
  );
  assert.equal(deliveredDetails.agentLabel, label);
  assert.equal(deliveredDetails.agentDefinition, "agent");
  assert.equal(deliveredDetails.resultIndex, 2);
  assert.equal(deliveredDetails.resultRef, `result:${REQUEST_ID}`);
  assert.equal(readResult(mailbox, REQUEST_ID), undefined);
  assert.deepEqual(lifecycle.closeOrder, [label]);
  recovering.events.get("session_shutdown")?.[0]();
  realFs.rmSync(identity.piSessionFile, { force: true });
});

test("in-place branch history does not reuse a result index", async () => {
  setLeadEnvironment();
  const label = "branched-result-agent";
  const identity = {
    ...recoveryIdentity(label),
    piSessionFile: join(testTmpRoot, `${label}.jsonl`),
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const state = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
  };
  realFs.writeFileSync(identity.piSessionFile, "{}", "utf8");
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "new branch result",
    completedAt: Date.now(),
  });
  const firstRequestId = randomUUID();
  const secondRequestId = randomUUID();
  const first = {
    customType: "pi-herdsman-agent-result",
    details: {
      ...resultEntryDetails(state, firstRequestId),
      status: "completed",
      resultIndex: 1,
      resultRef: resultRef(firstRequestId),
    },
  };
  const abandoned = {
    customType: "pi-herdsman-agent-result",
    details: {
      ...resultEntryDetails(state, secondRequestId),
      status: "completed",
      resultIndex: 2,
      resultRef: resultRef(secondRequestId),
    },
  };
  const entries: unknown[] = [first, abandoned];
  let delivered: any;
  const lifecycle = cascadeExecutor([state]);
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") delivered = message;
      entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries, [first]));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(delivered?.details.resultIndex, 3);
    assert.match(String(delivered?.content), /Result ref: result:branched-result-agent#3/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
    realFs.rmSync(identity.piSessionFile, { force: true });
    realFs.rmSync(resultPath(REQUEST_ID), { force: true });
  }
});

test("completed and failed one-shot agents converge after durable delivery", async (t) => {
  setLeadEnvironment();
  const children = [
    ["converge-child-one", REQUEST_ID],
    ["converge-child-two", randomUUID()],
  ].map(([label, requestId], index) => {
    const identity = recoveryIdentity(label);
    identity.piSessionFile = join(testTmpRoot, `${label}.jsonl`);
    if (index === 1) identity.piSessionId = "11111111-1111-4111-8111-111111111111";
    return {
      ...managedState(label, undefined, identity),
      completedRequestId: requestId,
    };
  });
  const mailboxes = children.map((child) => agentMailboxPath(WORKSPACE, child.agentLabel));
  for (const child of children) realFs.writeFileSync(child.piSessionFile!, "{}", "utf8");
  for (const [index, [child, mailbox]] of children
    .map((child, index) => [child, mailboxes[index]] as const)
    .entries()) {
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, child);
    writeResult(mailbox, {
      version: 5,
      runId: child.runId,
      requestId: child.completedRequestId!,
      ownerSessionId: child.ownerSessionId,
      workspaceId: child.workspaceId,
      agentLabel: child.agentLabel,
      paneId: child.paneId,
      status: index === 0 ? "completed" : "failed",
      ...(index === 0
        ? { text: child.agentLabel }
        : {
            error: {
              code: "execution_error" as const,
              message:
                "Agent model execution failed (synthetic-provider/failed-model): 429 Too Many Requests",
            },
          }),
      completedAt: Date.now(),
    });
  }
  const entries: unknown[] = [
    {
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(children[0], children[0].completedRequestId!),
    },
  ];
  const lifecycle = cascadeExecutor(children);
  let deliveries = 0;
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") deliveries++;
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    for (let index = 0; index < 5; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(deliveries, 1);
    const delivered = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-result",
    );
    const expectedFailure =
      "Agent model execution failed (synthetic-provider/failed-model): 429 Too Many Requests";
    assert.equal((delivered as any)?.details.error.message, expectedFailure);
    assert.ok((delivered as any)?.content.includes(expectedFailure));
    assert.deepEqual(lifecycle.closeOrder, [children[0].agentLabel]);
    assert.ok(readResult(mailboxes[1], children[1].completedRequestId!));

    entries.push({
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(children[1], children[1].completedRequestId!),
    });
    t.mock.timers.tick(1000);
    for (let index = 0; index < 10; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(
      new Set(lifecycle.closeOrder),
      new Set(children.map((child) => child.agentLabel)),
      JSON.stringify({
        live: [...lifecycle.live.keys()],
        states: mailboxes.map((mailbox) => readAgentState(mailbox)),
        results: children.map((child, index) =>
          readResult(mailboxes[index], child.completedRequestId!),
        ),
      }),
    );
    for (const mailbox of mailboxes) assert.equal(readAgentState(mailbox), undefined);
    assert.equal(deliveries, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
    for (const child of children) realFs.rmSync(child.piSessionFile!, { force: true });
  }
});

test("one-shot close failure retains the result for exact cleanup retry", async (t) => {
  setLeadEnvironment();
  const label = "close-retry-child";
  const child = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    completedRequestId: REQUEST_ID,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, child);
  writeResult(mailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "retry close",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [];
  const lifecycle = cascadeExecutor([child]);
  let failClose = true;
  let deliveries = 0;
  const pi = fakePi({
    entries,
    exec: (command, args) => {
      if (failClose && isPaneClose(args)) {
        failClose = false;
        return { stdout: "{}", stderr: "close failed", code: 1 };
      }
      return lifecycle.exec(command, args);
    },
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") {
        deliveries++;
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(child, REQUEST_ID),
        });
      }
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    for (let index = 0; index < 5; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(deliveries, 1);
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readResult(mailbox, REQUEST_ID));

    for (let index = 0; index < 4; index++) {
      t.mock.timers.tick(250);
      for (let flush = 0; flush < 10; flush++)
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(deliveries, 1);
    assert.deepEqual(lifecycle.closeOrder, [label]);
    assert.equal(readAgentState(mailbox), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("delivered-result cascade retries descendant mailbox cleanup failure", async (t) => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "cascade-mailbox-retry-parent",
      undefined,
      recoveryIdentity("cascade-mailbox-retry-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: join(testTmpRoot, "cascade-mailbox-retry-parent.jsonl"),
    completedRequestId: REQUEST_ID,
  };
  const child = {
    ...managedState(
      "cascade-mailbox-retry-child",
      undefined,
      recoveryIdentity("cascade-mailbox-retry-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: join(testTmpRoot, "cascade-mailbox-retry-child.jsonl"),
  };
  writeFileSync(parent.piSessionFile, "{}", "utf8");
  writeFileSync(child.piSessionFile, "{}", "utf8");
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  const obstruction = join(childMailbox, "stubborn-directory");
  realFs.mkdirSync(obstruction);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeResult(parentMailbox, {
    version: 5,
    runId: parent.runId,
    requestId: REQUEST_ID,
    ownerSessionId: parent.ownerSessionId,
    workspaceId: parent.workspaceId,
    agentLabel: parent.agentLabel,
    paneId: parent.paneId,
    status: "completed",
    text: "delivered parent result",
    completedAt: Date.now(),
  });
  const lifecycle = cascadeExecutor([parent, child]);
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result")
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(parent, REQUEST_ID),
        });
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));

    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel]);
    assert.ok(readAgentState(parentMailbox), "root must remain anchored");
    assert.deepEqual(
      readAgentState(childMailbox),
      child,
      "failed mailbox cleanup must preserve the durable identity anchor",
    );
    assert.ok(readResult(parentMailbox, REQUEST_ID));
    assert.ok(realFs.existsSync(obstruction), "failed descendant mailbox remains");
    assert.equal(
      entries.filter(
        (entry: any) =>
          entry.customType === "pi_herdsman_cleanup_error" &&
          /stubborn-directory/.test(String(entry.data?.error)),
      ).length,
      1,
    );

    realFs.rmSync(obstruction, { recursive: true, force: true });
    t.mock.timers.tick(250);
    for (let index = 0; index < 10; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel, parent.agentLabel]);
    assert.equal(readAgentState(parentMailbox), undefined);
    assert.equal(readResult(parentMailbox, REQUEST_ID), undefined);
    assert.equal(readAgentState(childMailbox), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    realFs.rmSync(parent.piSessionFile!, { force: true });
    realFs.rmSync(child.piSessionFile!, { force: true });
  }
});

test("recovery redelivers an unpersisted child result and then cleans it safely", async () => {
  setLeadEnvironment();
  const child = {
    ...managedState("reload-result-child", undefined, recoveryIdentity("reload-result-child")),
    completedRequestId: REQUEST_ID,
  };
  const sibling = {
    ...managedState("reload-result-sibling", randomUUID(), {
      ...recoveryIdentity("reload-result-sibling"),
      piSessionId: "11111111-1111-4111-8111-111111111111",
    }),
  };
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  const siblingMailbox = agentMailboxPath(WORKSPACE, sibling.agentLabel);
  resetAgentMailbox(childMailbox);
  resetAgentMailbox(siblingMailbox);
  writeAgentState(childMailbox, child);
  writeAgentState(siblingMailbox, sibling);
  const result: ResultRecord = {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "durable child result",
    completedAt: Date.now(),
  };
  writeResult(childMailbox, result);
  const lifecycle = cascadeExecutor([child, sibling]);
  const firstEntries: unknown[] = [];
  let queued = 0;
  const first = fakePi({
    entries: firstEntries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") queued++;
      else firstEntries.push(message);
    },
  });
  registerExtension!(first.pi as never);
  try {
    await first.events.get("session_start")![0](undefined, fakeContext(firstEntries));
    assert.equal(queued, 1);
    assert.ok(
      readResult(childMailbox, REQUEST_ID),
      "an accepted but not-yet-persisted message must retain its result file",
    );
  } finally {
    first.events.get("session_shutdown")?.[0]();
  }
  lifecycle.live.delete(child.agentLabel);

  const recoveredEntries: unknown[] = [];
  let redeliveries = 0;
  const recovered = fakePi({
    entries: recoveredEntries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") {
        redeliveries++;
        recoveredEntries.push({
          message: {
            role: "custom",
            customType: "pi-herdsman-agent-result",
            details: (message as any).details,
          },
        });
      } else recoveredEntries.push(message);
    },
  });
  registerExtension!(recovered.pi as never);
  const context = fakeContext(recoveredEntries);
  try {
    await recovered.events.get("session_start")![0](undefined, context);
    assert.equal(redeliveries, 1);
    assert.equal(
      recoveredEntries.filter(
        (entry: any) =>
          entry.message?.customType === "pi-herdsman-agent-result" &&
          entry.message.details?.requestId === REQUEST_ID,
      ).length,
      1,
    );
    assert.equal(
      recovered.sentMessageCalls.some(
        ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
      ),
      false,
    );
    const recoveryStatusCall = recovered.sentMessageCalls[0];
    assert.ok(recoveryStatusCall, "recovery should send delegation status");
    assert.equal((recoveryStatusCall.message as any).details.unresolvedDirectChildCount, 1);
    const recoveredContent = String((recoveryStatusCall.message as any).content);
    const recoveredStatus = recoveredContent.slice(
      recoveredContent.lastIndexOf("Delegation status:"),
    );
    assert.ok(
      recoveredStatus.startsWith(
        "Delegation status: 1 active direct agent; 0 pending direct results; 1 direct agent assignment remains unresolved.",
      ),
    );
    assert.ok(recoveredStatus.includes("end the turn without concluding"));
    assert.equal((recoveryStatusCall.message as any).details.activeDirectChildCount, 1);
    assert.equal((recoveryStatusCall.message as any).details.pendingDirectResultCount, 0);
    assert.equal(readResult(childMailbox, REQUEST_ID), undefined);
    assert.equal(readAgentState(childMailbox), undefined);
  } finally {
    recovered.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(childMailbox);
    resetAgentMailbox(siblingMailbox);
  }
});

test("settlement redelivers an unpersisted child result in the same session", async (t) => {
  setLeadEnvironment();

  const label = "settled-redelivery-child";
  const child = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    completedRequestId: REQUEST_ID,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);

  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, child);
  writeResult(mailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "durable child result",
    completedAt: Date.now(),
  });

  const lifecycle = cascadeExecutor([child]);
  const entries: unknown[] = [];
  let deliveries = 0;

  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType !== "pi-herdsman-agent-result") return;

      deliveries++;
      if (deliveries === 1) return;

      entries.push({
        message: {
          role: "custom",
          customType: "pi-herdsman-agent-result",
          details: (message as any).details,
        },
      });
    },
  });

  registerExtension!(pi.pi as never);
  const context = fakeContext(entries);

  try {
    await pi.events.get("session_start")![0](undefined, context);

    assert.equal(deliveries, 1);
    assert.ok(readResult(mailbox, REQUEST_ID));
    assert.equal(
      entries.some((entry: any) => entry.message?.customType === "pi-herdsman-agent-result"),
      false,
    );

    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);

    await t.waitFor(() =>
      assert.equal(deliveries, 2, "settlement did not redeliver the lost child result"),
    );

    await t.waitFor(() =>
      assert.equal(
        readResult(mailbox, REQUEST_ID),
        undefined,
        "redelivered child result did not clean up",
      ),
    );

    assert.equal(deliveries, 2);
    assert.deepEqual(lifecycle.closeOrder, [label]);

    for (const handler of pi.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, context);
    await Promise.resolve();
    assert.equal(deliveries, 2);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("recovered no-live result removal retry never cleans up a replacement", async (t) => {
  setLeadEnvironment();
  const label = "no-live-removal-retry-agent";
  const identity = recoveryIdentity(label);
  const state = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "no live agent",
    completedAt: Date.now(),
  });
  const lifecycle = cascadeExecutor([]);
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      entries.push({
        customType: "pi-herdsman-agent-result",
        details: (message as any).details,
      });
    },
  });
  const replacement = {
    ...state,
    runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    paneId: `${label}-replacement-pane`,
    piSessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    piSessionFile: `/tmp/${label}-replacement.jsonl`,
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const removalAttemptsBefore = support.resultRemovalAttempts;
  support.failNextResultRemoval = true;
  try {
    registerExtension!(pi.pi as never);
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    assert.equal(support.failNextResultRemoval, false);
    assert.equal(support.resultRemovalAttempts, removalAttemptsBefore + 1);
    assert.equal(readResult(mailbox, REQUEST_ID)?.runId, state.runId);
    assert.ok(
      entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_cleanup_error" &&
          /injected result removal failure/.test(String(entry.data?.error)),
      ),
      "the initial removal must fail before the retry is exercised",
    );

    const unresolved = await agentTool(pi, "list").execute(
      "list-unresolved",
      {},
      undefined,
      undefined,
      fakeContext(entries),
    );
    const listed = unresolved.details.agents.find((agent: any) => agent.agent === label);
    assert.match(listed.cleanup_error, /injected result removal failure/);
    assert.equal(unresolved.details.cleanup_errors, undefined);

    const callsBeforeRetry = pi.calls.length;
    lifecycle.live.set(label, replacement);
    assert.notEqual(replacement.runId, state.runId);
    assert.notEqual(replacement.paneId, state.paneId);
    assert.notEqual(replacement.piSessionId, state.piSessionId);
    assert.deepEqual(readAgentState(mailbox), state);
    t.mock.timers.tick(250);
    for (let index = 0; index < 5; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.deepEqual(
      pi.calls
        .slice(callsBeforeRetry)
        .filter(
          (args) =>
            isAgentList(args) ||
            isPaneList(args) ||
            isPaneClose(args) ||
            isPreservePaneStop(args) ||
            isHerdrList(args),
        ),
      [],
      "no-live retry must not inspect or clean up the replacement",
    );
    const callsAfterRetry = pi.calls.length;
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(pi.calls.length, callsAfterRetry);
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);

    writeAgentState(mailbox, replacement);
    const replacementListed = await agentTool(pi, "list").execute(
      "list-after-label-reuse",
      {},
      undefined,
      undefined,
      fakeContext(entries),
    );
    assert.equal(
      replacementListed.details.agents.find((agent: any) => agent.agent === label).cleanup_error,
      undefined,
    );
  } finally {
    support.failNextResultRemoval = false;
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("controller reply submits the normal request and preserves the assignment", async () => {
  setLeadEnvironment();
  const label = "reply-controller-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const waiting = {
    ...managedState(label, REQUEST_ID, identity),
    pendingAskId: "99999999-9999-4999-8999-999999999999",
  };
  writeAgentState(mailbox, waiting);
  writeAsk(mailbox, {
    version: 5,
    askId: waiting.pendingAskId!,
    requestId: REQUEST_ID,
    runId: waiting.runId,
    ownerSessionId: waiting.ownerSessionId,
    workspaceId: waiting.workspaceId,
    agentLabel: waiting.agentLabel,
    paneId: waiting.paneId,
    piSessionId: waiting.piSessionId,
    question: "Choose ALPHA or BETA",
    createdAt: Date.now(),
  });
  const replyFile = join(testTmpRoot, `${label}-decision.md`);
  realFs.writeFileSync(replyFile, "decision evidence");
  let submitted: RequestRecord | undefined;
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      (requestMailbox, marker) => {
        const requestId = marker.slice("__PI_HERDSMAN_AGENT_V5__:".length);
        submitted = readRequest(requestMailbox, requestId);
        const current = readAgentState(requestMailbox)!;
        writeAgentState(requestMailbox, {
          ...current,
          ...(submitted?.kind === "reply" ? { pendingAskId: undefined } : {}),
          lastAck: {
            requestId,
            accepted: true,
            acknowledgedAt: Date.now(),
          },
          updatedAt: Date.now(),
        });
        if (submitted?.kind === "reply") removeAsk(requestMailbox);
      },
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext();
  const waitingList = await agentTool(pi, "list").execute(
    "list",
    {},
    undefined,
    undefined,
    context,
  );
  assert.deepEqual(waitingList.details.agents[0].available_tools, [
    "inspect_agent",
    "reply_agent",
    "stop_agent",
  ]);
  const result = await agentTool(pi, "reply").execute(
    "reply",
    {
      agent: label,
      message: "Use ALPHA.",
      files: [replyFile],
    },
    undefined,
    undefined,
    context,
  );
  assert.equal(result.details.action, "reply");
  assert.doesNotMatch((result.content[0] as { text: string }).text, /Next:/);
  assert.equal(result.terminate, undefined);
  assert.equal(submitted?.kind, "reply");
  assert.equal(submitted?.askId, waiting.pendingAskId);
  assert.match(submitted?.text ?? "", /decision evidence/);
  assert.equal(submitted?.requestId, result.details.request_id);
  assert.notEqual(result.details.request_id, REQUEST_ID);
  assert.equal(result.details.ask_id, waiting.pendingAskId);
  assert.equal(result.details.assignment_request_id, REQUEST_ID);
  assert.equal(result.details.session_id, identity.piSessionId);
  assert.equal(result.details.truncated, false);
  assert.match((result.content[0] as { text: string }).text, /Request: /);
  assert.ok((result.content[0] as { text: string }).text.includes(`Ask: ${waiting.pendingAskId}`));
  assert.match((result.content[0] as { text: string }).text, /Assignment request: /);
  const rendered = agentTool(pi, "reply").renderResult(
    { content: result.content, details: result.details },
    { expanded: true, isPartial: false },
    { fg: (_color: string, text: string) => text },
    { args: { agent: label, message: "Use ALPHA." } },
  );
  assert.match(rendered.text, new RegExp(`request: ${result.details.request_id}`));
  assert.match(rendered.text, new RegExp(`ask: ${waiting.pendingAskId}`));
  assert.match(rendered.text, new RegExp(`session: ${identity.piSessionId}`));
  assert.match(rendered.text, /assignment request: /);
  assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
  assert.equal(readAgentState(mailbox)?.pendingAskId, undefined);
  assert.equal(readRequest(mailbox, submitted!.requestId), undefined);
  const afterReply = await agentTool(pi, "list").execute("list", {}, undefined, undefined, context);
  assert.deepEqual(afterReply.details.agents[0].available_tools, [
    "inspect_agent",
    "steer_agent",
    "interrupt_agent",
    "stop_agent",
  ]);
  const missingAsk = await agentTool(pi, "reply").execute(
    "reply-without-ask",
    { agent: label, message: "No question is pending." },
    undefined,
    undefined,
    fakeContext(),
  );
  assert.equal(missingAsk.details.error.category, "agent_busy");
  assert.match(
    missingAsk.details.error.nextAction,
    /Use reply_agent only for an outstanding await_owner question/,
  );
  resetAgentMailbox(mailbox);
  realFs.rmSync(replyFile, { force: true });
});

test("controller cleanup barrier blocks newer work until stale acknowledgement cleanup succeeds", async () => {
  setLeadEnvironment();
  process.env.HERDR_PANE_ID = "lead-pane";
  const label = "cleanup-barrier-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const staleRequestId = randomUUID();
  const staleState = {
    ...managedState(label, staleRequestId, identity),
    lastAck: {
      requestId: staleRequestId,
      accepted: true,
      acknowledgedAt: Date.now(),
    },
  };
  writeAgentState(mailbox, staleState);
  const stalePath = join(mailbox, `request-${staleRequestId}.json`);
  writeRequest(mailbox, {
    version: 5,
    runId: staleState.runId,
    requestId: staleRequestId,
    ownerSessionId: staleState.ownerSessionId,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: identity.paneId,
    kind: "task",
    text: "already accepted",
    createdAt: Date.now(),
  });
  let submitted: RequestRecord | undefined;
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      identity.piSessionId,
      (requestMailbox, marker) => {
        const requestId = marker.slice("__PI_HERDSMAN_AGENT_V5__:".length);
        submitted = readRequest(requestMailbox, requestId);
        const current = readAgentState(requestMailbox)!;
        writeAgentState(requestMailbox, {
          ...current,
          lastAck: { requestId, accepted: true, acknowledgedAt: Date.now() },
          updatedAt: Date.now(),
        });
      },
      identity.piSessionId,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  const context = fakeContext(pi.entries);
  (context as any).isIdle = () => false;
  try {
    support.failNextRequestRemoval = true;
    const blocked = await agentTool(pi, "steer").execute(
      "id",
      { agent: label, message: "must wait" },
      undefined,
      undefined,
      context,
    );
    assert.equal(blocked.details.error.category, "internal_failure");
    assert.equal(realFs.existsSync(stalePath), true);
    const failedList = await agentTool(pi, "list").execute(
      "list-after-cleanup-failure",
      {},
      undefined,
      undefined,
      context,
    );
    assert.match(
      failedList.details.agents[0].cleanup_error,
      /Acknowledged request could not be removed/,
    );

    const result = await agentTool(pi, "steer").execute(
      "id",
      { agent: label, message: "proceed now" },
      undefined,
      undefined,
      context,
    );
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
    assert.equal(submitted?.kind, "steer");
    assert.equal(realFs.existsSync(stalePath), false);
    const recoveredList = await agentTool(pi, "list").execute(
      "list-after-cleanup-recovery",
      {},
      undefined,
      undefined,
      context,
    );
    assert.equal(recoveredList.details.agents[0].cleanup_error, undefined);
  } finally {
    support.failNextRequestRemoval = false;
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(stalePath, { recursive: true, force: true });
    resetAgentMailbox(mailbox);
  }
});

test("lead recovery integration validation aborts with session shutdown", async () => {
  setLeadEnvironment();
  const label = "signal-recovery-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, managedState(label));
  let integrationSignal: AbortSignal | undefined;
  let integrationAborted = false;
  const recovery = fakePi({
    exec: async (command, args, options) => {
      if (command === "herdr" && (isAgentList(args) || isApiSnapshot(args)))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agents: JSON.parse(listResponse(label, "working")).agents,
              snapshot: {
                workspaces: [],
                agents: JSON.parse(listResponse(label, "working")).agents,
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
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        integrationSignal = options?.signal;
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            integrationAborted = true;
            resolve();
            return;
          }
          options?.signal?.addEventListener(
            "abort",
            () => {
              integrationAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      }
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            agent: {
              name: herdrAlias(label),
              pane_id: "registered-pane",
              workspace_id: WORKSPACE,
              cwd: "/tmp",
              agent_session: {
                kind: "id",
                value: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              },
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    },
  });
  registerExtension!(recovery.pi as never);
  const pending = recovery.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(integrationSignal);
  assert.equal(integrationSignal?.aborted, false);
  recovery.events.get("session_shutdown")?.[0]();
  await pending;
  assert.equal(integrationSignal?.aborted, true);
  assert.equal(integrationAborted, true);
});

test("parent close cascades child-first and reports a structured child failure", async () => {
  for (const failed of [false, true]) {
    setLeadEnvironment();
    const parent = {
      ...managedState("cascade-parent", undefined, recoveryIdentity("cascade-parent")),
      piSessionId: PARENT_SESSION_ID,
      piSessionFile: "/tmp/cascade-parent.jsonl",
    };
    const child = {
      ...managedState("cascade-child", undefined, recoveryIdentity("cascade-child")),
      ownerSessionId: parent.piSessionId,
      piSessionId: CHILD_SESSION_ID,
      piSessionFile: "/tmp/cascade-child.jsonl",
    };
    const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
    const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    writeAgentState(parentMailbox, parent);
    writeAgentState(childMailbox, child);
    const lifecycle = cascadeExecutor([parent, child], {
      failCloseLabel: failed ? child.agentLabel : undefined,
    });
    const pi = fakePi({
      exec: (command, args, options) => {
        const result = lifecycle.exec(command, args, options);
        if (command === "herdr" && isAgentList(args)) {
          const value = JSON.parse(result.stdout);
          const envelope = value.result ?? value;
          envelope.agents.push({
            herdr_kind: "pi",
            workspace_id: WORKSPACE,
            pane_id: "unmanaged-root-pane",
            cwd: "/tmp",
          });
          return { ...result, stdout: JSON.stringify(value) };
        }
        return result;
      },
    });
    registerExtension!(pi.pi as never);
    try {
      const result = await agentTool(pi, "stop").execute(
        "id",
        { agent: parent.agentLabel },
        undefined,
        undefined,
        fakeContext(),
      );
      if (!failed) {
        assert.equal(result.details.ok, true);
        assert.equal(result.details.action, "stop");
        assert.equal(result.details.agent, parent.agentLabel);
        assert.equal(result.details.truncated, false);
        assert.ok(
          (result.content[0] as { text: string }).text.includes(`Stop agent ${parent.agentLabel}.`),
        );
        const rendered = agentTool(pi, "stop").renderResult(
          { content: result.content, details: result.details },
          { expanded: true, isPartial: false },
          { fg: (_color: string, text: string) => text },
          { args: { agent: parent.agentLabel } },
        );
        assert.match(rendered.text, new RegExp(`${parent.agentLabel} stopped`));
        assert.deepEqual(lifecycle.closeOrder, [child.agentLabel, parent.agentLabel]);
        assert.equal(readAgentState(parentMailbox), undefined);
        assert.equal(readAgentState(childMailbox), undefined);
      } else {
        assert.equal(result.details.error.category, "internal_failure");
        assert.equal(result.details.error.ids.label, child.agentLabel);
        assert.equal(result.details.error.details.parentLabel, parent.agentLabel);
        assert.deepEqual(lifecycle.closeOrder, []);
        assert.ok(readAgentState(parentMailbox));
        assert.ok(readAgentState(childMailbox));
      }
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(parentMailbox);
      resetAgentMailbox(childMailbox);
    }
  }
});

test("close returns a structured nonfatal mailbox cleanup warning", async () => {
  setLeadEnvironment();
  const parent = managedState(
    "cleanup-warning-parent",
    undefined,
    recoveryIdentity("cleanup-warning-parent"),
  );
  const mailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, parent);
  realFs.mkdirSync(join(mailbox, "stubborn"));
  const lifecycle = cascadeExecutor([parent]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.ok, true);
    assert.match(result.details.cleanup_error, /mailbox cleanup failed/);
    assert.equal(result.details.cleanup_errors, undefined);
    assert.deepEqual(lifecycle.closeOrder, [parent.agentLabel]);
    assert.deepEqual(
      readAgentState(mailbox),
      parent,
      "incomplete mailbox cleanup must preserve its durable identity anchor",
    );
    assert.ok(pi.entries.some((entry: any) => entry.customType === "pi_herdsman_cleanup_error"));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.rmSync(mailbox, { recursive: true, force: true });
  }
});

test("lost parent pane absence preserves durable child ancestry", async () => {
  for (const parentPresent of [false, true]) {
    setLeadEnvironment();
    const parent = {
      ...managedState("missing-parent", undefined, recoveryIdentity("missing-parent")),
      piSessionId: PARENT_SESSION_ID,
      piSessionFile: join(testTmpRoot, "missing-parent.jsonl"),
    };
    const child = {
      ...managedState("missing-parent-child", undefined, recoveryIdentity("missing-parent-child")),
      ownerSessionId: parent.piSessionId,
      piSessionId: CHILD_SESSION_ID,
      piSessionFile: join(testTmpRoot, "missing-parent-child.jsonl"),
    };
    const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
    const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    writeAgentState(parentMailbox, parent);
    writeAgentState(childMailbox, child);
    const lifecycle = cascadeExecutor(
      parentPresent ? [parent, child] : [child],
      parentPresent ? { omitAgentLabels: [parent.agentLabel] } : {},
    );
    const pi = fakePi({ exec: lifecycle.exec });
    registerExtension!(pi.pi as never);
    try {
      const listed = await agentTool(pi, "list").execute(
        "id",
        {},
        undefined,
        undefined,
        fakeContext(),
      );
      const listedChild = (listed.details.agents as any[]).find(
        (agent) => agent.agent === child.agentLabel,
      );
      assert.equal(listedChild?.parent_label, parent.agentLabel);
      assert.deepEqual(listedChild?.available_tools, []);
      const result = await agentTool(pi, "stop").execute(
        "id",
        { agent: child.agentLabel },
        undefined,
        undefined,
        fakeContext(),
      );
      assert.equal(result.details.error.category, "target_not_found");
      assert.deepEqual(lifecycle.closeOrder, []);
      assert.ok(readAgentState(childMailbox));
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(parentMailbox);
      resetAgentMailbox(childMailbox);
    }
  }
});

test("lead list excludes another lead's durable subtree", async () => {
  setLeadEnvironment();
  const foreignLeadSessionId = PARENT_SESSION_ID;
  const child = {
    ...managedState("foreign-lead-agent", undefined, recoveryIdentity("foreign-lead-agent")),
    ownerSessionId: foreignLeadSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: join(testTmpRoot, "foreign-lead-agent.jsonl"),
  };
  const grandchild = {
    ...managedState(
      "foreign-lead-descendant",
      undefined,
      recoveryIdentity("foreign-lead-descendant"),
    ),
    ownerSessionId: child.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionFile: join(testTmpRoot, "foreign-lead-descendant.jsonl"),
  };
  const mailboxes = [child, grandchild].map((state) => ({
    path: agentMailboxPath(WORKSPACE, state.agentLabel),
    state,
  }));
  for (const { path, state } of mailboxes) {
    resetAgentMailbox(path);
    writeAgentState(path, state);
  }
  const lifecycle = cascadeExecutor([child, grandchild]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const listed = result.details.agents as any[];
    for (const label of [child.agentLabel, grandchild.agentLabel]) {
      assert.equal(
        listed.some((candidate) => candidate.agent === label),
        false,
        `${label} belongs to another lead`,
      );
    }
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const { path } of mailboxes) resetAgentMailbox(path);
  }
});

test("lead list excludes cyclic unrooted durable ancestry", async () => {
  setLeadEnvironment();
  const cycleA = {
    ...managedState("cycle-ancestry-a", undefined, recoveryIdentity("cycle-ancestry-a")),
    ownerSessionId: "11111111-1111-4111-8111-111111111111",
    piSessionId: "22222222-2222-4222-8222-222222222222",
  };
  const cycleB = {
    ...managedState("cycle-ancestry-b", undefined, recoveryIdentity("cycle-ancestry-b")),
    ownerSessionId: cycleA.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
  };
  const descendant = {
    ...managedState(
      "cycle-ancestry-descendant",
      undefined,
      recoveryIdentity("cycle-ancestry-descendant"),
    ),
    ownerSessionId: cycleA.piSessionId,
    piSessionId: "33333333-3333-4333-8333-333333333333",
  };
  const states = [cycleA, cycleB, descendant];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const [mailbox, state] of mailboxes.map(
    (mailbox, index) => [mailbox, states[index]] as const,
  )) {
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
  }
  const pi = fakePi({ exec: cascadeExecutor(states).exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const listed = result.details.agents as any[];
    for (const label of [cycleA.agentLabel, cycleB.agentLabel, descendant.agentLabel]) {
      assert.equal(
        listed.some((candidate) => candidate.agent === label),
        false,
        label,
      );
    }
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("lead list excludes descendants with ambiguous durable parents", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "duplicate-ancestry-parent",
      undefined,
      recoveryIdentity("duplicate-ancestry-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const duplicateParent = {
    ...managedState(
      "duplicate-ancestry-parent-copy",
      undefined,
      recoveryIdentity("duplicate-ancestry-parent-copy"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState(
      "duplicate-ancestry-child",
      undefined,
      recoveryIdentity("duplicate-ancestry-child"),
    ),
    ownerSessionId: PARENT_SESSION_ID,
    piSessionId: CHILD_SESSION_ID,
  };
  const states = [parent, duplicateParent, child];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const [mailbox, state] of mailboxes.map(
    (mailbox, index) => [mailbox, states[index]] as const,
  )) {
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
  }
  const pi = fakePi({ exec: cascadeExecutor(states).exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(
      (result.details.agents as any[]).some((agent) => agent.agent === child.agentLabel),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("lead cannot mutate a child owned by a live parent", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("owned-parent", undefined, recoveryIdentity("owned-parent")),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: "/tmp/owned-parent.jsonl",
  };
  const child = {
    ...managedState("owned-child", undefined, recoveryIdentity("owned-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/owned-child.jsonl",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const lifecycle = cascadeExecutor([parent, child]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: child.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_not_found");
    assert.equal(
      pi.calls.some((args) => args[0] === "agent" && args[1] === "prompt"),
      false,
    );
    assert.ok(readAgentState(childMailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("manual close omits malformed and absent agents", async () => {
  setLeadEnvironment();
  const label = "close-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const pi = fakePi({
    exec: leadExec(label, "idle", identity.piSessionId, undefined, identity.piSessionId, identity),
  });
  registerExtension!(pi.pi as never);
  writeAgentState(mailbox, managedState(label, undefined, identity));
  await pi.events.get("session_start")![0](undefined, fakeContext());
  writeFileSync(join(mailbox, "state.json"), "{malformed", "utf8");
  const tool = pi.tools.find((candidate) => candidate.name === "stop_agent");
  assert.ok(tool);
  const malformed = await tool.execute("id", { agent: label }, undefined, undefined, fakeContext());
  assert.equal(malformed.details.error.category, "target_not_found");
  resetAgentMailbox(mailbox);
  const absent = await tool.execute("id", { agent: label }, undefined, undefined, fakeContext());
  assert.equal(absent.details.error.category, "target_not_found");
  pi.events.get("session_shutdown")?.[0]();
});

test("result cleanup retains durable delivery across agent identity changes", async () => {
  setLeadEnvironment();
  const label = "identity-change-result-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const initial = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
  };
  const changed = {
    ...initial,
    piSessionId: "22222222-2222-4222-8222-222222222222",
    piSessionFile: "/tmp/identity-change-result-agent.jsonl",
  };
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, initial);
  writeResult(mailbox, {
    version: 5,
    runId: initial.runId,
    requestId: REQUEST_ID,
    ownerSessionId: initial.ownerSessionId,
    workspaceId: initial.workspaceId,
    agentLabel: initial.agentLabel,
    paneId: initial.paneId,
    status: "completed",
    text: "retain this result",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [];
  const lifecycle = cascadeExecutor([initial]);
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") {
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(initial, REQUEST_ID),
        });
        writeAgentState(mailbox, changed);
      } else entries.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-result").length,
      1,
    );
    assert.ok(
      readResult(mailbox, REQUEST_ID),
      "changed agent identity must retain the durable result",
    );
    assert.deepEqual(lifecycle.closeOrder, []);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("delivered result remains while agent state is active", async () => {
  setLeadEnvironment();
  const label = "active-result-anchor-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const parent = {
    ...managedState("active-result-anchor-parent"),
    piSessionId: LEAD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  const activeState = managedState(label, REQUEST_ID);
  writeAgentState(mailbox, activeState);
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: "registered-pane",
    status: "completed",
    text: "anchor",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: leadExec(label, "working", "dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
    sendMessage: () => {
      entries.push({
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(activeState, REQUEST_ID),
      });
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    assert.ok(readResult(mailbox, REQUEST_ID));
    assert.equal(
      pi.sentMessageCalls.some(
        ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
      ),
      false,
    );
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    assert.equal(
      pi.sentMessageCalls.some(
        ({ message }) => (message as any).customType === "pi-herdsman-delegation-guidance",
      ),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(mailbox);
  }
});

test("result delivery reports retirement-policy uncertainty without losing results", async () => {
  setLeadEnvironment();
  const deliver = async (
    label: string,
    marker: boolean,
    enabled: boolean,
    targetCwd = "/tmp",
    hasSessionFile = true,
    resultStatus: "completed" | "failed" = "completed",
  ): Promise<any> => {
    const identity = {
      ...recoveryIdentity(label),
      piSessionFile: join(testTmpRoot, `${label}-agent.jsonl`),
    };
    const child = {
      ...managedState(label, undefined, identity),
      ...(hasSessionFile ? {} : { piSessionFile: undefined }),
      completedRequestId: REQUEST_ID,
    };
    const mailbox = agentMailboxPath(WORKSPACE, label);
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, child);
    writeResult(mailbox, {
      version: 5,
      runId: child.runId,
      requestId: REQUEST_ID,
      ownerSessionId: child.ownerSessionId,
      workspaceId: child.workspaceId,
      agentLabel: child.agentLabel,
      paneId: child.paneId,
      status: resultStatus,
      ...(resultStatus === "completed"
        ? { text: "completed child work" }
        : { error: { code: "execution_error", message: "child failed" } }),
      completedAt: Date.now(),
    });
    if (hasSessionFile) {
      realFs.writeFileSync(identity.piSessionFile!, "{}", "utf8");
      nativeSessions.set(identity.piSessionFile!, {
        id: identity.piSessionId,
        path: identity.piSessionFile!,
        cwd: targetCwd,
        entries: [
          {
            type: "custom",
            customType: "pi-herdsman-agent-definition",
            data: {
              sessionId: identity.piSessionId,
              definition: "agent",
              label,
            },
          },
          ...(marker
            ? [
                {
                  type: "custom",
                  customType: "pi-herdsman-agent-context-retired",
                  data: { sessionId: identity.piSessionId },
                },
              ]
            : []),
        ],
      });
    }
    const lifecycle = cascadeExecutor([child]);
    const entries: unknown[] = [];
    let delivered: any;
    const pi = fakePi({
      entries,
      exec: lifecycle.exec,
      sendMessage: (message) => {
        if ((message as any).customType !== "pi-herdsman-agent-result") return;
        delivered = message;
        entries.push({
          message: {
            customType: "pi-herdsman-agent-result",
            details: (message as any).details,
          },
        });
      },
    });
    registerExtension!(pi.pi as never);
    try {
      updateConfig("contextRetirement", enabled);
      await pi.events.get("session_start")![0](undefined, fakeContext(entries));
      return delivered;
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
      nativeSessions.delete(identity.piSessionFile!);
      realFs.rmSync(identity.piSessionFile!, { force: true });
    }
  };

  try {
    const retired = await deliver("retired-delivery-agent", true, true, "/tmp");
    const retiredHeader = retired.content.split("\n\n")[0];
    assert.doesNotMatch(retiredHeader, /\bsession=/);
    assert.match(retired.content, /Continuation unavailable/);
    assert.match(retired.content, /delegate_agent/);
    assert.match(retired.content, /with this result and relevant files/);
    assert.ok(
      retired.content.indexOf("Continuation unavailable") <
        retired.content.indexOf("completed child work"),
    );
    assert.equal(retired.details.sessionRetired, true);
    assert.doesNotMatch(retired.content, /To continue this session/);
    assert.equal(
      retired.details.piSessionId,
      recoveryIdentity("retired-delivery-agent").piSessionId,
    );

    const failedRetired = await deliver(
      "failed-retired-delivery-agent",
      true,
      true,
      "/tmp",
      true,
      "failed",
    );
    assert.match(failedRetired.content.split("\n\n")[0], /status=failed/);
    assert.match(failedRetired.content, /child failed/);
    assert.match(failedRetired.content, /delegate_agent with this result and relevant files/);
    assert.doesNotMatch(failedRetired.content, /completed child work/);
    assert.doesNotMatch(failedRetired.content, /To continue this session/);

    const failed = await deliver("failed-delivery-agent", false, false, "/tmp", true, "failed");
    assert.match(failed.content, /status=failed/);
    assert.doesNotMatch(failed.content, /session="result:/);

    const uncertain = await deliver("uncertain-delivery-agent", true, true, "/tmp/other-project");
    assert.match(uncertain.content, /Continuation policy unverified/);
    assert.doesNotMatch(uncertain.content.split("\n\n")[0], /\bsession=/);
    assert.doesNotMatch(uncertain.content, /To continue this session/);
    assert.equal(uncertain.details.sessionRetired, null);

    const disabled = await deliver("disabled-delivery-agent", true, false);
    assert.doesNotMatch(disabled.content, /retirement policy could not be verified/);
    assert.equal(disabled.details.sessionRetired, false);
    assert.match(disabled.content, /To continue this session/);

    const ordinary = await deliver("ordinary-delivery-agent", false, true);
    assert.doesNotMatch(ordinary.content, /Session retired after context pressure/);
    assert.equal(ordinary.details.sessionRetired, false);
    assert.match(ordinary.content, /To continue this session/);

    const missingFile = await deliver("missing-session-file-agent", false, true, "/tmp", false);
    assert.match(missingFile.content, /Continuation policy unverified/);
    assert.doesNotMatch(missingFile.content.split("\n\n")[0], /\bsession=/);
    assert.doesNotMatch(missingFile.content, /To continue this session/);
    assert.equal(missingFile.details.sessionRetired, null);
  } finally {
    updateConfig("contextRetirement", undefined);
  }
});

test("accepted result delivery survives session identity failure in status guidance", async (t) => {
  setLeadEnvironment();
  const label = "status-identity-failure-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const parent = {
    ...managedState("status-identity-failure-parent"),
    piSessionId: LEAD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  resetAgentMailbox(mailbox);
  resetAgentMailbox(parentMailbox);
  writeAgentState(parentMailbox, parent);
  const resultState = {
    ...managedState(label),
    completedRequestId: REQUEST_ID,
  };
  writeAgentState(mailbox, resultState);
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: "registered-pane",
    status: "completed",
    text: "accepted before status failure",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [];
  const context = fakeContext(entries);
  let identityLookupFailed = false;
  context.sessionManager.getSessionId = () => {
    if (identityLookupFailed) throw new Error("session identity unavailable");
    return LEAD_SESSION_ID;
  };
  let resultAttempts = 0;
  const pi = fakePi({
    entries,
    exec: leadExec(label, "working", DEFAULT_PI_SESSION_ID),
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") {
        resultAttempts++;
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(resultState, REQUEST_ID),
        });
        identityLookupFailed = true;
      } else entries.push(message);
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resultAttempts, 1);
    assert.equal((pi.sent[0] as any).details.status, "completed");
    assert.ok(readResult(mailbox, REQUEST_ID));

    t.mock.timers.tick(250);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(resultAttempts, 1);
    assert.equal(
      pi.sent.some(
        (message: any) =>
          message.customType === "pi-herdsman-agent-result" && message.details?.status === "failed",
      ),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(mailbox);
  }
});

test("result is removed after agent state reaches completed", async (t) => {
  setLeadEnvironment();
  const label = "completed-result-anchor-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const activeState = managedState(label, REQUEST_ID);
  writeAgentState(mailbox, activeState);
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: "registered-pane",
    status: "completed",
    text: "complete",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [];
  const lifecycle = cascadeExecutor([activeState]);
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: () => {
      entries.push({
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(activeState, REQUEST_ID),
      });
    },
  });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext(entries));
  await Promise.resolve();
  await Promise.resolve();
  const completed = managedState(label);
  completed.completedRequestId = REQUEST_ID;
  const delivered = pi.sentMessageCalls.filter(
    ({ message }) => (message as any).customType === "pi-herdsman-agent-result",
  );
  assert.equal(delivered.length, 1);
  const durableResults = entries.filter(
    (entry: any) =>
      entry.customType === "pi-herdsman-agent-result" && entry.details?.requestId === REQUEST_ID,
  );
  assert.equal(durableResults.length, 1);
  assert.ok(
    typeof durableResults[0] === "object" &&
      durableResults[0] !== null &&
      "details" in durableResults[0],
  );
  assert.deepEqual(durableResults[0].details, resultEntryDetails(activeState, REQUEST_ID));
  assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
  const pending = await agentTool(pi, "list").execute(
    "id",
    {},
    undefined,
    undefined,
    fakeContext(entries),
  );
  assert.equal(pending.details.cleanup_errors?.[label], undefined);
  assert.equal(
    entries.some((entry: any) => entry.customType === "pi_herdsman_cleanup_error"),
    false,
  );
  t.mock.timers.tick(250);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
  assert.ok(readResult(mailbox, REQUEST_ID));
  assert.equal(
    pi.sentMessageCalls.filter(
      ({ message }) => (message as any).customType === "pi-herdsman-agent-result",
    ).length,
    1,
  );
  writeAgentState(mailbox, completed);
  t.mock.timers.tick(250);
  await Promise.resolve();
  await Promise.resolve();
  for (let index = 0; index < 5; index++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readResult(mailbox, REQUEST_ID), undefined);
  assert.deepEqual(lifecycle.closeOrder, [label]);
  assert.equal(
    pi.sentMessageCalls.filter(
      ({ message }) => (message as any).customType === "pi-herdsman-agent-result",
    ).length,
    1,
  );
  const settled = await agentTool(pi, "list").execute(
    "id",
    {},
    undefined,
    undefined,
    fakeContext(entries),
  );
  assert.equal(settled.details.cleanup_errors?.[label], undefined);
  pi.events.get("session_shutdown")?.[0]();
});

test("mixed-build notification delivers during active work without enabling control", async (t) => {
  setLeadEnvironment();
  const label = "active-mixed-build-notification-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const state = {
    ...managedState(label, REQUEST_ID, identity),
    build: OTHER_HERDSMAN_BUILD,
  };
  writeAgentState(mailbox, state);
  const notification: OwnerMessageRecord = {
    version: 5,
    messageId: "88888888-8888-4888-8888-888888888888",
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "An active-work update.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  const entries: unknown[] = [];
  const lifecycle = cascadeExecutor([state]);
  const pi = fakePi({ entries, exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const context = fakeContext(entries);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    assert.ok(
      pi.sent.some((message: any) => message.customType === "pi-herdsman-agent-owner-message"),
    );
    assert.equal(readAgentState(mailbox)?.activeRequestId, REQUEST_ID);
    assert.equal(readOwnerMessages(mailbox).length, 1);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("unsupported terminal result is preserved during recovery", async (t) => {
  setLeadEnvironment();
  const label = "unsupported-result-recovery-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = randomUUID();
  const state = {
    ...managedState(label, undefined, identity),
    completedRequestId: requestId,
  };
  writeAgentState(mailbox, state);
  const path = join(mailbox, `result-${requestId}.json`);
  writeFileSync(path, JSON.stringify({ version: 999, runId: state.runId, requestId }));
  writeOwnerMessage(mailbox, {
    version: 5,
    messageId: randomUUID(),
    requestId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "Trigger owner runtime recovery.",
    createdAt: Date.now(),
  });
  const entries: unknown[] = [
    {
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(state, requestId),
    },
  ];
  const pi = fakePi({ entries, exec: cascadeExecutor([state]).exec });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const context = fakeContext(entries);
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 999);
    assert.ok(readAgentState(mailbox));
    const listCleanupError = async () => {
      const listed = await agentTool(pi, "list").execute(
        "list-unsupported-result",
        {},
        undefined,
        undefined,
        context,
      );
      return listed.details.agents.find((agent: any) => agent.agent === label)?.cleanup_error as
        | string
        | undefined;
    };
    const firstDiagnostic = await listCleanupError();
    assert.match(
      firstDiagnostic ?? "",
      /Result read failed.*Invalid mailbox protocol version or record/,
    );
    await pi.events.get("session_start")![0](undefined, context);
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(await listCleanupError(), firstDiagnostic);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 999);

    writeResult(mailbox, {
      version: 5,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: "Recovered after invalid result record.",
      completedAt: Date.now(),
    });
    await pi.events.get("session_start")![0](undefined, context);
    assert.equal(await listCleanupError(), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("repeated watcher result-read failures are bounded and clear after repair", async (t) => {
  setLeadEnvironment();
  const label = "watcher-result-read-failure-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const requestId = randomUUID();
  const state = managedState(label, requestId, identity);
  writeAgentState(mailbox, state);
  const path = join(mailbox, `result-${requestId}.json`);
  writeFileSync(path, JSON.stringify({ version: 999, runId: state.runId, requestId }));
  const entries: unknown[] = [];
  const pi = fakePi({ entries, exec: cascadeExecutor([state]).exec });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const context = fakeContext(entries);
  const currentDiagnostic = async () => {
    const listed = await agentTool(pi, "list").execute(
      "list-watcher-result-error",
      {},
      undefined,
      undefined,
      context,
    );
    return listed.details.agents.find((agent: any) => agent.agent === label)?.cleanup_error as
      | string
      | undefined;
  };
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const first = await currentDiagnostic();
    assert.match(first ?? "", /Result read failed.*Invalid mailbox protocol version or record/);
    for (let attempt = 0; attempt < 3; attempt++) {
      t.mock.timers.tick(1_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(await currentDiagnostic(), first);
      assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 999);
    }
    for (const handler of pi.events.get("before_agent_start") ?? [])
      for (let attempt = 0; attempt < 3; attempt++) await handler({ prompt: "test" }, context);
    assert.equal(
      entries.filter((entry: any) => entry.customType === "pi_herdsman_cleanup_error").length,
      0,
    );
    assert.equal(await currentDiagnostic(), first);
    writeResult(mailbox, {
      version: 5,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: "Repaired result.",
      completedAt: Date.now(),
    });
    t.mock.timers.tick(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.doesNotMatch((await currentDiagnostic()) ?? "", /Result read failed/);
    assert.equal(readAgentState(mailbox)?.activeRequestId, requestId);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("mixed-build startup reconciles a preexisting exact notification receipt", async (t) => {
  setLeadEnvironment();
  const label = "preexisting-notification-receipt-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const state = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
    build: OTHER_HERDSMAN_BUILD,
  };
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "finished normally",
    completedAt: Date.now(),
  });
  const notification: OwnerMessageRecord = {
    version: 5,
    messageId: "77777777-7777-4777-8777-777777777777",
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "Already received before restart.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  const entries: unknown[] = [
    {
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(state, REQUEST_ID),
    },
    {
      customType: "pi-herdsman-agent-owner-message",
      details: {
        messageId: notification.messageId,
        requestId: notification.requestId,
        runId: notification.runId,
        ownerSessionId: notification.ownerSessionId,
        workspaceId: notification.workspaceId,
        agentLabel: notification.agentLabel,
        paneId: notification.paneId,
        piSessionId: notification.piSessionId,
      },
    },
  ];
  const pi = fakePi({ entries, exec: cascadeExecutor([state]).exec });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    for (let index = 0; index < 5; index++) await Promise.resolve();
    assert.equal(
      pi.sentMessageCalls.filter(
        ({ message }) => (message as any).customType === "pi-herdsman-agent-owner-message",
      ).length,
      0,
    );
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    assert.equal(readAgentState(mailbox), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("mixed-build owner notification still gates completed-result mailbox cleanup", async (t) => {
  setLeadEnvironment();
  const label = "notification-cleanup-gate-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const state = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
    build: OTHER_HERDSMAN_BUILD,
  };
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "finished normally",
    completedAt: Date.now(),
  });
  const notification: OwnerMessageRecord = {
    version: 5,
    messageId: "99999999-9999-4999-8999-999999999999",
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: "An important note accepted before completion.",
    createdAt: Date.now(),
  };
  writeOwnerMessage(mailbox, notification);
  const entries: unknown[] = [
    {
      customType: "pi-herdsman-agent-result",
      details: resultEntryDetails(state, REQUEST_ID),
    },
  ];
  const lifecycle = cascadeExecutor([state]);
  const pi = fakePi({ entries, exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const context = fakeContext(entries);
  try {
    await pi.events.get("session_start")![0](undefined, context);
    const sent = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-owner-message",
    ) as any;
    assert.ok(sent);
    assert.ok(readResult(mailbox, REQUEST_ID));
    assert.ok(readAgentState(mailbox));
    assert.equal(readOwnerMessages(mailbox).length, 1);

    entries.push({
      customType: sent.customType,
      details: sent.details,
    });
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, context);
    t.mock.timers.tick(250);
    for (let index = 0; index < 5; index++) await Promise.resolve();
    assert.equal(readAgentState(mailbox), undefined);
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("live result cleanup keeps a later request owned by the mailbox", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const durableSecondResult of [false, true]) {
    setLeadEnvironment();
    const label = `root-result-race-${durableSecondResult ? "result" : "request"}`;
    const state = managedState(label, REQUEST_ID);
    const mailbox = agentMailboxPath(WORKSPACE, label);
    const secondRequestId = randomUUID();
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
    writeResult(mailbox, {
      version: 5,
      runId: state.runId,
      requestId: REQUEST_ID,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: "delivered root result",
      completedAt: Date.now(),
    });
    const lifecycle = cascadeExecutor([state]);
    const entries: unknown[] = [];
    let secondRequestWritten = false;
    const pi = fakePi({
      entries,
      exec: lifecycle.exec,
      sendMessage: (message) => {
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(state, REQUEST_ID),
        });
        if (!secondRequestWritten && (message as any).customType === "pi-herdsman-agent-result") {
          secondRequestWritten = true;
          writeRequest(mailbox, {
            version: 5,
            runId: state.runId,
            requestId: secondRequestId,
            ownerSessionId: state.ownerSessionId,
            workspaceId: state.workspaceId,
            agentLabel: state.agentLabel,
            paneId: state.paneId,
            kind: "task",
            text: "later request",
            createdAt: Date.now(),
          });
          if (durableSecondResult)
            writeResult(mailbox, {
              version: 5,
              runId: state.runId,
              requestId: secondRequestId,
              ownerSessionId: state.ownerSessionId,
              workspaceId: state.workspaceId,
              agentLabel: state.agentLabel,
              paneId: state.paneId,
              status: "completed",
              text: "later result",
              completedAt: Date.now(),
            });
        }
      },
    });
    registerExtension!(pi.pi as never);
    try {
      await pi.events.get("session_start")![0](undefined, fakeContext(entries));
      writeAgentState(mailbox, {
        ...state,
        activeRequestId: undefined,
        completedRequestId: REQUEST_ID,
      });
      t.mock.timers.tick(250);
      for (let index = 0; index < 5; index++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(readAgentState(mailbox));
      assert.ok(readResult(mailbox, REQUEST_ID));
      assert.ok(readRequest(mailbox, secondRequestId));
      assert.deepEqual(lifecycle.closeOrder, []);

      removeRequest(mailbox, secondRequestId);
      if (durableSecondResult) removeResult(mailbox, secondRequestId);
      t.mock.timers.tick(250);
      for (let index = 0; index < 5; index++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(readAgentState(mailbox), undefined);
      assert.equal(readResult(mailbox, REQUEST_ID), undefined);
      assert.deepEqual(lifecycle.closeOrder, [label]);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("lost result cleanup keeps a later request owned by the mailbox", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const durableSecondResult of [false, true]) {
    setLeadEnvironment();
    const label = `lost-result-race-${durableSecondResult ? "result" : "request"}`;
    const state = {
      ...managedState(label, undefined, recoveryIdentity(label)),
      completedRequestId: REQUEST_ID,
    };
    const mailbox = agentMailboxPath(WORKSPACE, label);
    const secondRequestId = randomUUID();
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
    writeResult(mailbox, {
      version: 5,
      runId: state.runId,
      requestId: REQUEST_ID,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: "delivered root result",
      completedAt: Date.now(),
    });
    const entries: unknown[] = [];
    let secondRequestWritten = false;
    const pi = fakePi({
      entries,
      exec: cascadeExecutor([]).exec,
      sendMessage: (message) => {
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(state, REQUEST_ID),
        });
        if (!secondRequestWritten && (message as any).customType === "pi-herdsman-agent-result") {
          secondRequestWritten = true;
          writeRequest(mailbox, {
            version: 5,
            runId: state.runId,
            requestId: secondRequestId,
            ownerSessionId: state.ownerSessionId,
            workspaceId: state.workspaceId,
            agentLabel: state.agentLabel,
            paneId: state.paneId,
            kind: "task",
            text: "later request",
            createdAt: Date.now(),
          });
          if (durableSecondResult)
            writeResult(mailbox, {
              version: 5,
              runId: state.runId,
              requestId: secondRequestId,
              ownerSessionId: state.ownerSessionId,
              workspaceId: state.workspaceId,
              agentLabel: state.agentLabel,
              paneId: state.paneId,
              status: "completed",
              text: "later result",
              completedAt: Date.now(),
            });
        }
      },
    });
    registerExtension!(pi.pi as never);
    try {
      await pi.events.get("session_start")![0](undefined, fakeContext(entries));
      t.mock.timers.tick(250);
      for (let index = 0; index < 8; index++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(readAgentState(mailbox));
      assert.ok(readResult(mailbox, REQUEST_ID));
      assert.ok(readRequest(mailbox, secondRequestId));
      assert.deepEqual(
        (
          await agentTool(pi, "list").execute("id", {}, undefined, undefined, fakeContext(entries))
        ).details.agents.find((agent: any) => agent.agent === label).state,
        "settling",
      );

      removeRequest(mailbox, secondRequestId);
      if (durableSecondResult) removeResult(mailbox, secondRequestId);
      t.mock.timers.tick(250);
      for (let index = 0; index < 8; index++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(readAgentState(mailbox), undefined);
      assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("parent cascade keeps a later parent request during result cleanup", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "cascade-result-race-parent",
      undefined,
      recoveryIdentity("cascade-result-race-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
    piSessionFile: join(testTmpRoot, "cascade-result-race-parent.jsonl"),
    completedRequestId: REQUEST_ID,
  };
  writeFileSync(parent.piSessionFile, "{}", "utf8");
  const child = {
    ...managedState(
      "cascade-result-race-child",
      undefined,
      recoveryIdentity("cascade-result-race-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: randomUUID(),
    piSessionFile: join(testTmpRoot, "cascade-result-race-child.jsonl"),
  };
  writeFileSync(child.piSessionFile, "{}", "utf8");
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  const secondRequestId = randomUUID();
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeResult(parentMailbox, {
    version: 5,
    runId: parent.runId,
    requestId: REQUEST_ID,
    ownerSessionId: parent.ownerSessionId,
    workspaceId: parent.workspaceId,
    agentLabel: parent.agentLabel,
    paneId: parent.paneId,
    status: "completed",
    text: "delivered parent result",
    completedAt: Date.now(),
  });
  const lifecycle = cascadeExecutor([child]);
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      entries.push({
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(parent, REQUEST_ID),
      });
      if ((message as any).customType === "pi-herdsman-agent-result")
        writeRequest(parentMailbox, {
          version: 5,
          runId: parent.runId,
          requestId: secondRequestId,
          ownerSessionId: parent.ownerSessionId,
          workspaceId: parent.workspaceId,
          agentLabel: parent.agentLabel,
          paneId: parent.paneId,
          kind: "task",
          text: "later parent request",
          createdAt: Date.now(),
        });
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readResult(parentMailbox, REQUEST_ID));
    assert.ok(readRequest(parentMailbox, secondRequestId));
    assert.deepEqual(lifecycle.closeOrder, []);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    realFs.rmSync(parent.piSessionFile!, { force: true });
    realFs.rmSync(child.piSessionFile!, { force: true });
  }
});

test("completed lost parent cleanup resolves descendants before its mailbox", async () => {
  for (const childLive of [true, false]) {
    setLeadEnvironment();
    const suffix = childLive ? "live-child" : "lost-child";
    const parent = {
      ...managedState(
        `completed-lost-parent-${suffix}`,
        undefined,
        recoveryIdentity(`completed-lost-parent-${suffix}`),
      ),
      piSessionId: PARENT_SESSION_ID,
      piSessionFile: join(testTmpRoot, `completed-lost-parent-${suffix}.jsonl`),
      completedRequestId: REQUEST_ID,
    };
    writeFileSync(parent.piSessionFile, "{}", "utf8");
    const child = {
      ...managedState(
        `completed-lost-child-${suffix}`,
        undefined,
        recoveryIdentity(`completed-lost-child-${suffix}`),
      ),
      ownerSessionId: parent.piSessionId,
      piSessionId: randomUUID(),
      piSessionFile: join(testTmpRoot, `completed-lost-child-${suffix}.jsonl`),
    };
    writeFileSync(child.piSessionFile, "{}", "utf8");
    const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
    const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
    writeAgentState(parentMailbox, parent);
    writeAgentState(childMailbox, child);
    writeResult(parentMailbox, {
      version: 5,
      runId: parent.runId,
      requestId: REQUEST_ID,
      ownerSessionId: parent.ownerSessionId,
      workspaceId: parent.workspaceId,
      agentLabel: parent.agentLabel,
      paneId: parent.paneId,
      status: "completed",
      text: "completed before the parent pane disappeared",
      completedAt: Date.now(),
    });
    const lifecycle = cascadeExecutor(childLive ? [child] : []);
    const entries: unknown[] = [];
    const pi = fakePi({
      entries,
      exec: lifecycle.exec,
      sendMessage: (message) => {
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: resultEntryDetails(parent, REQUEST_ID),
        });
        void message;
      },
    });
    registerExtension!(pi.pi as never);
    try {
      await pi.events.get("session_start")![0](undefined, fakeContext(entries));
      for (let index = 0; index < 8; index++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(readResult(parentMailbox, REQUEST_ID), undefined);
      assert.equal(readAgentState(parentMailbox), undefined);
      assert.equal(readAgentState(childMailbox), undefined);
      assert.deepEqual(lifecycle.closeOrder, childLive ? [child.agentLabel] : []);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(parentMailbox);
      resetAgentMailbox(childMailbox);
      realFs.rmSync(child.piSessionFile!, { force: true });
      realFs.rmSync(parent.piSessionFile!, { force: true });
    }
  }
});

test("automatic close invokes the exact lifecycle only after live identity proof", async () => {
  setLeadEnvironment();
  const label = "automatic-close-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  const resultState = {
    ...managedState(label, undefined, identity),
    completedRequestId: REQUEST_ID,
  };
  writeAgentState(mailbox, resultState);
  writeResult(mailbox, {
    version: 5,
    runId: AGENT_ID,
    requestId: REQUEST_ID,
    ownerSessionId: LEAD_SESSION_ID,
    workspaceId: WORKSPACE,
    agentLabel: label,
    paneId: identity.paneId,
    status: "completed",
    text: "close me",
    completedAt: Date.now(),
  });
  let live = true;
  let closeCalls = 0;
  let closeArgs: string[] | undefined;
  const entries: unknown[] = [];
  const emptyList = () => {
    const value = JSON.parse(listResponse(label, "working", identity.piSessionId, identity));
    value.agents = [];
    return JSON.stringify({ id: AGENT_ID, result: value });
  };
  const pi = fakePi({
    entries,
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "tab" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              tabs: [{ tab_id: identity.tabId, workspace_id: WORKSPACE }],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "list")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: live ? [{ pane_id: identity.paneId, workspace_id: WORKSPACE }] : [],
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              pane: {
                pane_id: identity.paneId,
                workspace_id: WORKSPACE,
                tab_id: identity.tabId,
                cwd: "/tmp",
                agent_session: {
                  agent: "pi",
                  kind: "id",
                  source: "herdr:pi",
                  value: identity.piSessionId,
                },
              },
            },
          }),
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
                shell_pid: 10,
                foreground_process_group_id: 20,
                foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "close") {
        closeCalls++;
        closeArgs = args;
        live = false;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "list")
        return {
          stdout: live
            ? JSON.stringify({
                id: AGENT_ID,
                result: JSON.parse(listResponse(label, "working", identity.piSessionId, identity)),
              })
            : emptyList(),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: live
            ? JSON.stringify({
                id: AGENT_ID,
                result: {
                  snapshot: {
                    workspaces: [],
                    agents: (() => {
                      const value = JSON.parse(
                        listResponse(label, "working", identity.piSessionId, identity),
                      );
                      value.agents[0].name = runScopedHerdrAlias(WORKSPACE, label, AGENT_ID);
                      return value.agents;
                    })(),
                    panes: [
                      {
                        pane_id: identity.paneId,
                        tab_id: identity.tabId,
                        workspace_id: WORKSPACE,
                        cwd: "/tmp",
                        agent_session: {
                          source: "herdr:pi",
                          agent: "pi",
                          kind: "id",
                          value: identity.piSessionId,
                        },
                      },
                    ],
                  },
                },
              })
            : JSON.stringify({
                id: AGENT_ID,
                result: { snapshot: { agents: [], panes: [], workspaces: [] } },
              }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "agent" && args[1] === "get")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              agent: {
                name: runScopedHerdrAlias(WORKSPACE, label, AGENT_ID),
                pane_id: identity.paneId,
                tab_id: identity.tabId,
                workspace_id: WORKSPACE,
                cwd: "/tmp",
                agent_session: {
                  agent: "pi",
                  kind: "id",
                  source: "herdr:pi",
                  value: identity.piSessionId,
                },
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      return { stdout: "{}", stderr: "", code: 0 };
    },
    sendMessage: () => {
      entries.push({
        customType: "pi-herdsman-agent-result",
        details: resultEntryDetails(resultState, REQUEST_ID),
      });
    },
  });
  realFs.mkdirSync(PI_AGENTS_DIR, { recursive: true });
  realFs.writeFileSync(
    join(PI_AGENTS_DIR, "automatic-close-test.md"),
    "---\nname: automatic-close-test\n---\nagent\n",
    "utf8",
  );
  try {
    registerExtension!(pi.pi as never);
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    assert.equal(closeCalls, 1);
    assert.equal(closeArgs?.[2], identity.paneId);
    assert.equal(readAgentState(mailbox), undefined, JSON.stringify(pi.entries));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    realFs.unlinkSync(join(PI_AGENTS_DIR, "automatic-close-test.md"));
  }
});

test("managed child automatic cleanup respects the parent delegation lock", async () => {
  setAgentEnvironment("cleanup-parent", ["child"]);
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const parent = managedState("cleanup-parent");
  const child = {
    ...managedState("cleanup-child", undefined, recoveryIdentity("cleanup-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    piSessionFile: "/tmp/cleanup-child.jsonl",
    completedRequestId: REQUEST_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeResult(childMailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "close the child",
    completedAt: Date.now(),
  });
  const entries: unknown[] = [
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
  const lifecycle = delegatedLifecycleExecutor(parent, [child]);
  const pi = fakePi({
    entries,
    exec: lifecycle.exec,
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result")
        entries.push({
          customType: "pi-herdsman-agent-result",
          details: (message as any).details,
        });
    },
  });
  const release = claimProcessLock(delegationLockPathForTest(WORKSPACE, parent.piSessionId), {
    name: "test delegation lifecycle",
  });
  const context = fakeAgentContext(entries);
  try {
    registerExtension!(pi.pi as never);
    for (const handler of pi.events.get("session_start") ?? []) await handler(undefined, context);

    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(childMailbox));
    assert.ok(
      pi.entries.some(
        (entry: any) =>
          entry.customType === "pi_herdsman_cleanup_error" &&
          String(entry.data?.error).includes("Delegation lifecycle"),
      ),
    );
  } finally {
    for (const handler of pi.events.get("session_shutdown") ?? []) handler();
    release();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("manual close retains ownership when live session identity is missing or wrong", async () => {
  for (const liveSession of [null, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"]) {
    setLeadEnvironment();
    const label = liveSession ? "wrong-session-close" : "missing-session-close";
    const mailbox = agentMailboxPath(WORKSPACE, label);
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, managedState(label));
    const pi = fakePi({
      exec: leadExec(label, "idle", "dddddddd-dddd-4ddd-8ddd-dddddddddddd", undefined, liveSession),
    });
    registerExtension!(pi.pi as never);
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.ok(readAgentState(mailbox));
    pi.events.get("session_shutdown")?.[0]();
  }
});

test("owner retains the exact interrupt through acknowledgement timeout or an overwritten ACK", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const late of [false, true]) {
    setLeadEnvironment();
    const label = late ? "interrupt-late-ack" : "interrupt-overwritten-ack";
    const state = managedState(label, REQUEST_ID, defaultFixtureIdentity);
    const mailbox = agentMailboxPath(WORKSPACE, label);
    writeAgentState(mailbox, state);
    const pi = fakePi({ exec: leadExec(label, "working", DEFAULT_PI_SESSION_ID, () => {}) });
    const published: RequestRecord[] = [];
    const accept = (request: RequestRecord) => {
      writeAgentState(mailbox, {
        ...state,
        pendingInterrupt: {
          requestId: request.requestId,
          assignmentRequestId: REQUEST_ID,
          acceptedAt: Date.now(),
        },
        lastAck: {
          requestId: randomUUID(),
          accepted: false,
          code: "busy",
          acknowledgedAt: Date.now(),
        },
      });
    };
    registerExtensionForTest(pi.pi as never, {
      afterRequestPublished: (_path, request) => {
        published.push(request);
        if (!late) accept(request);
      },
    });
    const ctx = fakeContext();
    const invoke = (tool: string) =>
      agentTool(pi, tool).execute(
        "id",
        { agent: label, message: "change course" },
        undefined,
        undefined,
        ctx,
      );
    try {
      await pi.events.get("session_start")![0](undefined, ctx);
      const pending = invoke("interrupt");
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(published.length, 1);
      const request = published[0]!;
      if (late) {
        t.mock.timers.tick(5_000);
        const timeout = await pending;
        assert.match(JSON.stringify(timeout), /Interruption outcome is indeterminate/);
        assert.deepEqual(readRequest(mailbox, request.requestId), request);
        const list = await agentTool(pi, "list").execute("id", {}, undefined, undefined, ctx);
        assert.equal(
          list.details.agents.find((row: any) => row.agent === label).interrupt_recovery.phase,
          "awaiting_ack",
        );
        assert.match(JSON.stringify(await invoke("interrupt")), /agent_busy/);
        accept(request);
      } else {
        const result = await pending;
        assert.equal(result.details.recovery_pending, true, JSON.stringify(result));
        assert.equal(result.details.request_id, request.requestId);
      }
      assert.match(JSON.stringify(await invoke("steer")), /agent_busy/);
      assert.match(JSON.stringify(await invoke("interrupt")), /agent_busy/);
      assert.equal(published.length, 1);
      assert.deepEqual(readRequest(mailbox, request.requestId), request);
      const list = await agentTool(pi, "list").execute("id", {}, undefined, undefined, ctx);
      const row = list.details.agents.find((candidate: any) => candidate.agent === label);
      assert.equal(row.interrupt_recovery.phase, "awaiting_settlement");
      assert.equal(row.interrupt_recovery.request_id, request.requestId);
      assert.equal(row.interrupt_recovery.diagnostic, undefined);
      assert.ok(row.available_tools.includes("inspect_agent"));
      assert.ok(row.available_tools.includes("stop_agent"));
      assert.ok(
        !row.available_tools.some((tool: string) =>
          ["steer_agent", "interrupt_agent"].includes(tool),
        ),
      );
      removeRequest(mailbox, request.requestId);
      const missing = await agentTool(pi, "list").execute("id", {}, undefined, undefined, ctx);
      const recovery = missing.details.agents.find(
        (candidate: any) => candidate.agent === label,
      ).interrupt_recovery;
      assert.match(recovery.diagnostic, /could not be verified; do not replay/);
      assert.equal(readAgentState(mailbox)?.pendingInterrupt?.requestId, request.requestId);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      resetAgentMailbox(mailbox);
    }
  }
});

test("completion retires a published interrupt without receiver acknowledgement", async (t) => {
  setLeadEnvironment();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const label = "unacknowledged-interrupt-result";
  const state = managedState(label, REQUEST_ID, defaultFixtureIdentity);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([state]);
  const entries: unknown[] = [];
  const pi = fakePi({
    entries,
    exec: (command, args) => {
      const result = lifecycle.exec(command, args);
      if (command !== "herdr" || !isApiSnapshot(args)) return result;
      const payload = JSON.parse(result.stdout);
      for (const agent of payload.result.snapshot.agents) agent.agent_status = "working";
      for (const pane of payload.result.snapshot.panes) pane.agent_status = "working";
      return { ...result, stdout: JSON.stringify(payload) };
    },
    sendMessage: (message) => {
      if ((message as any).customType === "pi-herdsman-agent-result") entries.push(message);
    },
  });
  let published: RequestRecord | undefined;
  registerExtensionForTest(pi.pi as never, {
    afterRequestPublished: (_path, request) => {
      published = request;
      writeResult(mailbox, {
        version: 5,
        runId: state.runId,
        requestId: REQUEST_ID,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        rootSessionId: state.rootSessionId,
        status: "completed",
        text: "completed before interrupt acceptance",
        completedAt: Date.now(),
      });
      writeAgentState(mailbox, {
        ...state,
        activeRequestId: undefined,
        completedRequestId: REQUEST_ID,
      });
    },
  });
  const ctx = fakeContext(entries);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    const pending = agentTool(pi, "interrupt").execute(
      "id",
      { agent: label, message: "change course" },
      undefined,
      undefined,
      ctx,
    );
    await flush();
    assert.equal(published?.kind, "interrupt");
    for (const handler of pi.events.get("turn_end") ?? [])
      await handler({ outcome: "completed" }, ctx);
    t.mock.timers.tick(5_000);
    assert.match(JSON.stringify(await pending), /Interruption outcome is indeterminate/);
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-result").length,
      1,
    );
    assert.deepEqual(lifecycle.closeOrder, [label]);
    assert.equal(readAgentState(mailbox), undefined);
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    assert.equal(readRequest(mailbox, published!.requestId), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("an already delivered durable result retires a restored interrupt without replay", async (t) => {
  setLeadEnvironment();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const label = "restored-interrupt-result";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const interruptId = randomUUID();
  const state = {
    ...managedState(label, REQUEST_ID, recoveryIdentity(label)),
    pendingInterrupt: {
      requestId: interruptId,
      assignmentRequestId: REQUEST_ID,
      acceptedAt: Date.now() - 61_000,
    },
  };
  writeAgentState(mailbox, state);
  const retainedPath = join(mailbox, "request-" + interruptId + ".json");
  realFs.mkdirSync(retainedPath);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    rootSessionId: state.rootSessionId,
    status: "completed",
    text: "authoritative result",
    completedAt: Date.now(),
  });
  const entries = [
    { customType: "pi-herdsman-agent-result", details: resultEntryDetails(state, REQUEST_ID) },
  ];
  const lifecycle = cascadeExecutor([state]);
  const pi = fakePi({ entries, exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext(entries));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(readAgentState(mailbox)?.pendingInterrupt, state.pendingInterrupt);
    assert.ok(readResult(mailbox, REQUEST_ID));
    assert.deepEqual(lifecycle.closeOrder, []);
    realFs.rmdirSync(retainedPath);
    t.mock.timers.tick(250);
    for (let flush = 0; flush < 8; flush++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lifecycle.closeOrder, [label]);
    assert.equal(readAgentState(mailbox), undefined);
    assert.equal(readResult(mailbox, REQUEST_ID), undefined);
    assert.equal(
      pi.sent.length,
      0,
      "do not duplicate the delivered result or emit recovery attention",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    if (realFs.existsSync(retainedPath)) realFs.rmdirSync(retainedPath);
    resetAgentMailbox(mailbox);
  }
});

test("busy owner observes direct and nested interruption recovery but only delivers current direct attention when idle", async (t) => {
  setLeadEnvironment();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = managedState(
    "interrupt-working-parent",
    REQUEST_ID,
    recoveryIdentity("interrupt-working-parent"),
  );
  const child = {
    ...managedState("interrupt-nested-child", randomUUID(), {
      ...recoveryIdentity("interrupt-nested-child"),
      piSessionId: CHILD_SESSION_ID,
    }),
    ownerSessionId: parent.piSessionId,
  };
  const mailboxes = [parent, child].map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  const markers = [parent, child].map((state, index) => {
    const requestId = randomUUID();
    const timestamp = now - 61_000;
    const marker = {
      requestId,
      assignmentRequestId: state.activeRequestId!,
      acceptedAt: timestamp,
      ...(index ? { settledAt: timestamp } : {}),
    };
    writeAgentState(mailboxes[index]!, {
      ...state,
      pendingInterrupt: marker,
      lastActivityAt: now - 11 * 60_000,
    });
    writeRequest(mailboxes[index]!, {
      version: 5,
      build: HERDSMAN_BUILD,
      requestId,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "interrupt",
      text: "replacement",
      createdAt: timestamp,
    });
    return marker;
  });
  const controller = agentControllerExecutor(parent, [child]);
  let inventories = 0;
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = controller(command, args, options);
      if (command !== "herdr" || !isApiSnapshot(args)) return result;
      inventories++;
      const payload = JSON.parse(result.stdout);
      for (const agent of payload.result.snapshot.agents) agent.agent_status = "working";
      for (const pane of payload.result.snapshot.panes) pane.agent_status = "working";
      return { ...result, stdout: JSON.stringify(payload) };
    },
  });
  const branch: unknown[] = [];
  const ctx = fakeContext(pi.entries, branch);
  let busy = true;
  let widget: { render(width: number): readonly string[] } | undefined;
  ctx.hasUI = true;
  ctx.isIdle = () => !busy;
  ctx.ui.setWidget = (key, content) => {
    if (key === "pi-herdsman" && typeof content === "function")
      widget = content({ requestRender: () => {} } as never, ctx.ui.theme);
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const attention = () =>
    pi.sent.filter((message: any) => message.details?.reason === "interrupt_overdue") as any[];
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, ctx);
    await flush();
    assert.match(
      widget!.render(150).join("\n"),
      /interrupt-nested-child.*interrupt overdue: continuation/,
    );
    assert.equal(attention().length, 0);
    const listed = await agentTool(pi, "list").execute("id", {}, undefined, undefined, ctx);
    const nested = listed.details.agents.find((row: any) => row.agent === child.agentLabel);
    assert.deepEqual(nested.available_tools, []);
    assert.equal(nested.interrupt_recovery.phase, "awaiting_continuation");
    const beforeBusyScan = inventories;
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(
      inventories,
      beforeBusyScan,
      "the busy attention scan does not duplicate the status inventory",
    );
    busy = false;
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 1);
    assert.match(attention()[0].content, /awaiting_settlement/);
    assert.equal(attention()[0].details.requestId, markers[0]!.requestId);
    branch.push(healthReceipt(attention()[0]));
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 1, "same phase deduplicates");
    busy = true;
    writeAgentState(mailboxes[0]!, {
      ...parent,
      lastActivityAt: now,
      pendingInterrupt: { ...markers[0]!, settledAt: now - 60_000 },
    });
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 1, "phase changes do not queue attention into busy owners");
    busy = false;
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 2, "an overdue new phase is independently eligible");
    assert.match(attention()[1].content, /awaiting_continuation/);
    busy = true;
    const nextRequestId = randomUUID();
    const previous = readRequest(mailboxes[0]!, markers[0]!.requestId)!;
    removeRequest(mailboxes[0]!, markers[0]!.requestId);
    writeRequest(mailboxes[0]!, { ...previous, requestId: nextRequestId });
    writeAgentState(mailboxes[0]!, {
      ...parent,
      pendingInterrupt: { ...markers[0]!, requestId: nextRequestId },
    });
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 2);
    removeRequest(mailboxes[0]!, nextRequestId);
    writeAgentState(mailboxes[0]!, { ...parent, lastActivityAt: now });
    busy = false;
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(attention().length, 2, "resolution before idle leaves no pending attention");
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

function enableOwnerAttentionTrace(t: TestContext): void {
  const previous = process.env.PI_HERDSMAN_ATTENTION_TRACE_OWNER;
  process.env.PI_HERDSMAN_ATTENTION_TRACE_OWNER = LEAD_SESSION_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HERDSMAN_ATTENTION_TRACE_OWNER;
    else process.env.PI_HERDSMAN_ATTENTION_TRACE_OWNER = previous;
  });
}

test("stale scanner starts immediately, reschedules, deduplicates, and retries failed publication", async (t) => {
  setLeadEnvironment();
  enableOwnerAttentionTrace(t);
  const label = "scanner-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const staleAt = now - 120_000;
  const branch: unknown[] = [];
  writeAgentState(mailbox, {
    ...managedState(label, REQUEST_ID, defaultFixtureIdentity),
    lastActivityAt: staleAt,
    activityPhase: "assistant",
  });
  let attempts = 0;
  let firstReceipt: unknown;
  const baseExec = leadExec(label, "working", DEFAULT_PI_SESSION_ID);
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = baseExec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        const payload = JSON.parse(result.stdout);
        payload.result.agent.agent_status = "working";
        return { ...result, stdout: JSON.stringify(payload) };
      }
      return result;
    },
    sendMessage: (message) => {
      attempts++;
      if (attempts === 1) throw new Error("transient");
      if (attempts === 2) firstReceipt = healthReceipt(message);
      else branch.push(healthReceipt(message));
    },
  });
  const latestReminderMs = () => {
    const message = pi.sent.at(-1);
    assert.ok(
      message &&
        typeof message === "object" &&
        "details" in message &&
        message.details !== null &&
        typeof message.details === "object" &&
        "nextReminderMs" in message.details &&
        typeof message.details.nextReminderMs === "number",
    );
    return message.details.nextReminderMs;
  };
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext(branch));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
  assert.equal(attempts, 2, "the failed wake-up is retried before the scan ends");
  const details = (pi.sent.at(-1) as { details: { activityPhase: string; thresholdMs: number } })
    .details;
  assert.equal(details.activityPhase, "assistant");
  assert.equal(details.thresholdMs, 120_000);

  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2, "a successfully retried advisory waits for its reminder");
  const directory = join(herdsmanDataRoot(), "attention-traces");
  const [file] = readdirSync(directory);
  assert.ok(file);
  const trace = readFileSync(join(directory, file), "utf8");
  const parseTrace = (text: string) =>
    text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const events = parseTrace(trace);
  assert.deepEqual(
    events
      .filter(({ event }) => event === "attention_send")
      .map(({ outcome, retry }) => [outcome, retry]),
    [
      ["start", false],
      ["throw", false],
      ["start", true],
      ["return", true],
    ],
  );
  assert.ok(
    events.some(
      ({ event, outcome, activityAt }) =>
        event === "scan" && outcome === "eligible" && activityAt === staleAt,
    ),
  );
  const receipt = events.find(({ event }) => event === "attention_receipt");
  assert.equal(receipt?.outcome, "missing");
  assert.equal(receipt?.triggerReceived, false);
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    parseTrace(readFileSync(join(directory, file), "utf8")).filter(
      ({ event, outcome }) => event === "attention_receipt" && outcome === "missing",
    ).length,
    1,
  );
  branch.push(firstReceipt);
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const received = parseTrace(readFileSync(join(directory, file), "utf8")).find(
    ({ event, outcome }) => event === "attention_receipt" && outcome === "received",
  );
  assert.equal(received?.attemptId, receipt?.attemptId);
  assert.equal(received?.triggerReceived, true);
  for (const item of [
    receipt,
    received,
    ...events.filter(({ event }) => event === "attention_send"),
  ]) {
    assert.equal(item?.condition, "stale");
    assert.equal(item?.activityAt, staleAt);
    assert.equal(item?.activityPhase, "assistant");
    const nativeEpisode = (pi.sent.at(-1) as { details: { attentionEpisode: string } }).details
      .attentionEpisode;
    assert.equal(
      nativeEpisode,
      [item?.condition, item?.assignmentId, item?.activityAt, item?.activityPhase].join(":"),
    );
  }
  assert.equal(
    receipt?.attemptId,
    events.find(({ event }) => event === "attention_send")?.attemptId,
  );
  assert.equal(receipt?.assignmentId, REQUEST_ID);
  assert.doesNotMatch(trace, /transient|scanner-agent/);
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2, "a successful episode waits for its reminder");

  now += 5 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 3);
  assert.equal(latestReminderMs(), 5 * 60_000);

  now += 5 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 4);
  assert.equal(latestReminderMs(), 5 * 60_000);

  now += 5 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 5);
  assert.equal(latestReminderMs(), 5 * 60_000);

  writeAgentState(mailbox, {
    ...readAgentState(mailbox)!,
    lastActivityAt: now,
    updatedAt: now,
  });
  writeAgentState(mailbox, {
    ...readAgentState(mailbox)!,
    lastActivityAt: now - 10 * 60_000 - 1_000,
    updatedAt: now,
  });
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 6, "a changed activity timestamp starts a new episode");
  pi.events.get("session_shutdown")?.[0]();
  t.mock.timers.tick(60_000);
  assert.equal(attempts, 6, "shutdown removes the recurring scanner");
});

test("stale scanner skips completion or identity changes before publication", async () => {
  setLeadEnvironment();
  const label = "scanner-race-agent";
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, {
    ...managedState(label, REQUEST_ID),
    lastActivityAt: Date.now() - 11 * 60_000,
  });
  let resolveList!: () => void;
  const listPending = new Promise<void>((resolve) => (resolveList = resolve));
  let sendCount = 0;
  const pi = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && isApiSnapshot(args)) {
        await listPending;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: JSON.parse(listResponse(label, "working")),
          }),
          stderr: "",
          code: 0,
        };
      }
      return leadExec(label, "working", DEFAULT_PI_SESSION_ID)(command, args);
    },
    sendMessage: () => {
      sendCount++;
    },
  });
  registerExtension!(pi.pi as never);
  const startup = pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  writeAgentState(mailbox, {
    ...readAgentState(mailbox)!,
    activeRequestId: undefined,
    completedRequestId: REQUEST_ID,
  });
  resolveList();
  await startup;
  await Promise.resolve();
  assert.equal(sendCount, 0, "completion invalidates the pending advisory");
  pi.events.get("session_shutdown")?.[0]();
});

test("stale scanner skips every replaced identity field before publication", async () => {
  for (const field of [
    "runId",
    "ownerSessionId",
    "workspaceId",
    "agentLabel",
    "paneId",
    "piSessionId",
  ] as const) {
    setLeadEnvironment();
    const label = `identity-race-${field}`;
    const mailbox = agentMailboxPath(WORKSPACE, label);
    writeAgentState(mailbox, {
      ...managedState(label, REQUEST_ID),
      lastActivityAt: Date.now() - 11 * 60_000,
    });
    let resolveList!: () => void;
    const pending = new Promise<void>((resolve) => (resolveList = resolve));
    let sends = 0;
    const pi = fakePi({
      exec: async (command, args) => {
        if (command === "herdr" && isApiSnapshot(args)) {
          await pending;
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: {
                snapshot: {
                  workspaces: [],
                  agents: JSON.parse(listResponse(label, "working")).agents,
                  panes: [
                    {
                      pane_id: `${label}-pane`,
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
        }
        return leadExec(label, "working", DEFAULT_PI_SESSION_ID)(command, args);
      },
      sendMessage: () => {
        sends++;
      },
    });
    registerExtension!(pi.pi as never);
    const startup = pi.events.get("session_start")![0](undefined, fakeContext());
    await new Promise((resolve) => setImmediate(resolve));
    const replacements = {
      runId: "99999999-9999-4999-8999-999999999999",
      ownerSessionId: "88888888-8888-4888-8888-888888888888",
      workspaceId: `${WORKSPACE}-replacement`,
      agentLabel: `${label}-replacement`,
      paneId: "replacement-pane",
      piSessionId: "77777777-7777-4777-8777-777777777777",
    };
    const replacement = {
      ...readAgentState(mailbox)!,
      [field]: replacements[field],
    };
    writeAgentState(mailbox, replacement);
    resolveList();
    await startup;
    assert.equal(sends, 0, field);
    pi.events.get("session_shutdown")?.[0]();
  }
});

test("delegation parent notifies only its direct stale child", async (t) => {
  setAgentEnvironment("stale-parent", ["agent"]);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = managedState("stale-parent");
  const child = {
    ...managedState("stale-child", REQUEST_ID, recoveryIdentity("stale-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    lastActivityAt: now - 11 * 60_000,
  };
  const unrelated = {
    ...managedState("unrelated-child", REQUEST_ID, recoveryIdentity("unrelated-child")),
    ownerSessionId: PARENT_SESSION_ID,
    // A distinct durable identity: stop availability now proves the whole
    // cascade, which rejects states that share a Pi session.
    piSessionId: "99999999-9999-4999-8999-999999999999",
    lastActivityAt: now - 11 * 60_000,
  };
  for (const state of [parent, child, unrelated])
    writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  nativeSessions.set(parent.piSessionFile!, {
    id: parent.piSessionId!,
    path: parent.piSessionFile!,
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: parent.piSessionId,
          definition: "parent",
          label: parent.agentLabel,
        },
      },
    ],
  });
  nativeSessions.set(child.piSessionFile!, {
    id: child.piSessionId!,
    path: child.piSessionFile!,
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: child.piSessionId,
          definition: "agent",
          label: child.agentLabel,
        },
      },
    ],
  });
  nativeSessions.set(unrelated.piSessionFile!, {
    id: unrelated.piSessionId!,
    path: unrelated.piSessionFile!,
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: unrelated.piSessionId,
          definition: "agent",
          label: unrelated.agentLabel,
        },
      },
    ],
  });
  const sent: unknown[] = [];
  const baseExec = agentControllerExecutor(parent, [child, unrelated]);
  let diagnosticReads = 0;
  let resumeOnDiagnostic = false;
  const exec = (command: string, args: string[], options?: any) => {
    if (
      command === "herdr" &&
      args[0] === "agent" &&
      args[1] === "read" &&
      args[2] === child.paneId
    ) {
      diagnosticReads++;
      if (resumeOnDiagnostic) {
        const current = readAgentState(agentMailboxPath(WORKSPACE, child.agentLabel))!;
        writeAgentState(agentMailboxPath(WORKSPACE, child.agentLabel), {
          ...current,
          lastActivityAt: now,
          updatedAt: now,
        });
        return { stdout: "work resumed", stderr: "", code: 0 };
      }
      return {
        stdout: "npm test\n42 passed, still running",
        stderr: "",
        code: 0,
      };
    }
    if (
      command === "herdr" &&
      args[0] === "pane" &&
      args[1] === "process-info" &&
      args.at(-1) === child.paneId
    )
      return {
        stdout: JSON.stringify({
          id: AGENT_ID,
          result: {
            process_info: {
              pane_id: child.paneId,
              shell_pid: 100,
              foreground_process_group_id: 101,
              foreground_processes: [{ pid: 101, argv0: "node", cmdline: "npm test" }],
            },
          },
        }),
        stderr: "",
        code: 0,
      };
    return baseExec(command, args, options);
  };
  process.env.PI_HERDSMAN_RUN_ID = parent.runId;
  process.env.PI_HERDSMAN_OWNER_SESSION_ID = LEAD_SESSION_ID;
  process.env.PI_HERDSMAN_OWNER_DISPLAY = "lead";
  process.env.PI_HERDSMAN_AGENT_DEFINITION = "parent";
  const branch: unknown[] = [];
  const parentPi = fakePi({
    exec,
    sendMessage: (message) => {
      sent.push(message);
      branch.push(healthReceipt(message));
    },
  });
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
  const getBranch = parentContext.sessionManager.getBranch.bind(parentContext.sessionManager);
  t.mock.method(parentContext.sessionManager, "getBranch", () => [...getBranch(), ...branch]);
  for (const handler of parentPi.events.get("session_start") ?? [])
    await handler(undefined, parentContext);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    sent.length,
    1,
    `parent publishes one direct-child advisory: ${JSON.stringify(parentPi.calls)}`,
  );
  const advisory = sent[0] as any;
  assert.equal(advisory.customType, "pi-herdsman-agent-stale");
  assert.match(advisory.content, /Agent stale-child has had no qualifying execution progress/);
  assert.match(advisory.content, /Streaming tool output does not count as qualifying progress/);
  assert.match(advisory.content, /not proof of a hang/);
  assert.doesNotMatch(
    advisory.content,
    /Use read_agent_transcript when .*; use inspect_agent only/,
  );
  assert.match(advisory.content, /Bounded live diagnostic/);
  assert.match(advisory.content, /npm test/);
  assert.match(advisory.content, /42 passed/);
  assert.match(advisory.content, /untrusted observation/);
  assert.equal(diagnosticReads, 1);
  assert.equal(advisory.details.recent_output, "npm test\n42 passed, still running");
  assert.equal(advisory.details.process.foreground_processes[0].cmdline, "npm test");
  assert.match(
    advisory.content,
    /Available tools: inspect_agent, steer_agent, interrupt_agent, stop_agent/,
  );
  assert.match(advisory.content, /steer_agent queues a cooperative correction/);
  assert.match(
    advisory.content,
    /interrupt.*current operation.*replacement direction for the same assignment/,
  );
  assert.match(advisory.content, /Next reminder if unresolved/);
  assert.equal(advisory.details.agentLabel, child.agentLabel);
  assert.equal(advisory.details.ownerSessionId, parent.piSessionId);
  assert.equal(advisory.details.requestId, REQUEST_ID);
  assert.equal(advisory.details.lastActivityAt, child.lastActivityAt);

  parentPi.sent.length = 0;
  now += 5 * 60_000;
  t.mock.timers.tick(5 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  const reminder = parentPi.sent.find(
    (message: any) => message.customType === "pi-herdsman-agent-stale",
  ) as any;
  assert.ok(reminder);
  assert.equal(diagnosticReads, 1);
  assert.match(reminder.content, /same stale episode/i);
  assert.match(reminder.content, /additional elapsed time.*recovery evidence/i);
  assert.match(reminder.content, /no qualifying execution boundary/i);
  assert.match(reminder.content, /steer.*cannot have taken effect/i);
  assert.match(reminder.content, /do not repeat inspect_agent or read_agent_transcript/i);
  assert.match(reminder.content, /otherwise use interrupt_agent/i);
  assert.match(
    reminder.content,
    /Continue waiting only while existing evidence still positively supports a legitimate long-running operation/,
  );
  assert.doesNotMatch(reminder.content, /appears healthy.*leave it alone/i);
  assert.equal(diagnosticReads, 1);

  const nextEpisode = {
    ...readAgentState(agentMailboxPath(WORKSPACE, child.agentLabel))!,
    lastActivityAt: now - 11 * 60_000,
  };
  writeAgentState(agentMailboxPath(WORKSPACE, child.agentLabel), nextEpisode);
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(diagnosticReads, 2);
  const raceEpisode = {
    ...readAgentState(agentMailboxPath(WORKSPACE, child.agentLabel))!,
    lastActivityAt: now - 12 * 60_000,
  };
  writeAgentState(agentMailboxPath(WORKSPACE, child.agentLabel), raceEpisode);
  parentPi.sent.length = 0;
  resumeOnDiagnostic = true;
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(diagnosticReads, 3);
  assert.equal(
    parentPi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-stale").length,
    0,
  );
  parentPi.events.get("session_shutdown")?.[0]();

  setLeadEnvironment();
  for (const state of [parent, child, unrelated])
    writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  const rootSent: unknown[] = [];
  const rootPi = fakePi({
    exec: agentControllerExecutor(parent, [child, unrelated]),
    sendMessage: (message) => {
      rootSent.push(message);
    },
  });
  registerExtension!(rootPi.pi as never);
  await rootPi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    rootSent
      .filter((message: any) => message.customType === "pi-herdsman-agent-stale")
      .map((message: any) => message.details.agentLabel),
    [],
    "lead must not steal a parent's child advisory",
  );
  rootPi.events.get("session_shutdown")?.[0]();
  for (const state of [parent, child, unrelated])
    resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const state of [parent, child, unrelated]) nativeSessions.delete(state.piSessionFile!);
});

test("stale diagnostic failure still publishes advisory without recovery", async () => {
  setLeadEnvironment();
  const label = "stale-diagnostic-failure";
  const state = {
    ...managedState(label, REQUEST_ID, recoveryIdentity(label)),
    lastActivityAt: Date.now() - 11 * 60_000,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const calls: [string, string[]][] = [];
  const baseExec = agentControllerExecutor(state);
  const pi = fakePi({
    exec: (command, args, options) => {
      calls.push([command, args]);
      if (command === "herdr" && args[0] === "agent" && args[1] === "read")
        return { stdout: "", stderr: "inspection unavailable", code: 1 };
      return baseExec(command, args, options);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    await new Promise((resolve) => setImmediate(resolve));
    const staleMessages = pi.sent.filter(
      (message: any) => message.customType === "pi-herdsman-agent-stale",
    ) as any[];
    assert.equal(staleMessages.length, 1);
    assert.match(staleMessages[0].content, /Automatic live diagnostic evidence was unavailable/);
    assert.match(staleMessages[0].content, /at most one currently available diagnostic read/);
    assert.equal(
      calls.some(
        ([, args]) => args[0] === "agent" && ["prompt", "close", "stop"].includes(args[1]!),
      ),
      false,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("stale diagnostic failure refreshes physical state before publication", async () => {
  setLeadEnvironment();
  const label = "stale-diagnostic-physical-race";
  const state = {
    ...managedState(label, REQUEST_ID, recoveryIdentity(label)),
    lastActivityAt: Date.now() - 11 * 60_000,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const baseExec = agentControllerExecutor(state);
  let snapshots = 0;
  let diagnosisFailed = false;
  let lifecycle: "working" | "blocked" = "working";
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args)) {
        snapshots++;
        const result = baseExec(command, args, options);
        if (snapshots < 2) return result;
        const payload = JSON.parse(result.stdout);
        payload.result.snapshot.agents[0].agent_status = lifecycle;
        payload.result.snapshot.panes[0].agent_status = lifecycle;
        return { ...result, stdout: JSON.stringify(payload) };
      }
      if (args[0] === "agent" && args[1] === "get") {
        diagnosisFailed = true;
        lifecycle = "blocked";
        return { stdout: "", stderr: "inspection unavailable", code: 1 };
      }
      return baseExec(command, args, options);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(diagnosisFailed, true);
    assert.equal(snapshots, 3, "diagnostic refresh and final validation re-read physical state");
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-stale").length,
      0,
      "a no-longer-working target must not publish stale-working attention",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("stale working parents remain visible while waiting parents project blocked", async (t) => {
  setLeadEnvironment();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = {
    ...managedState("stale-working-parent", REQUEST_ID, recoveryIdentity("stale-working-parent")),
    lastActivityAt: now - 11 * 60_000,
  };
  const child = {
    ...managedState("active-parent-child", randomUUID(), {
      ...recoveryIdentity("active-parent-child"),
      piSessionId: CHILD_SESSION_ID,
    }),
    ownerSessionId: parent.piSessionId,
  };
  for (const state of [parent, child])
    writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);

  let parentLifecycle: "working" | "idle" = "working";
  const controller = agentControllerExecutor(parent, [child]);
  const exec = (command: string, args: string[], options?: any) => {
    const result = controller(command, args, options);
    if (command !== "herdr" || (!isAgentList(args) && !isApiSnapshot(args))) return result;
    const payload = JSON.parse(result.stdout);
    const agents = isApiSnapshot(args) ? payload.result.snapshot.agents : payload.result.agents;
    agents[0].agent_status = parentLifecycle;
    if (isApiSnapshot(args)) payload.result.snapshot.panes[0].agent_status = parentLifecycle;
    return { ...result, stdout: JSON.stringify(payload) };
  };
  const pi = fakePi({ exec });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-stale").length,
      1,
      "a stale working parent must notify its own owner even with an active child",
    );
    const stale = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-stale",
    ) as any;
    assert.equal(stale.details.agentLabel, parent.agentLabel);
    assert.equal(stale.details.ownerSessionId, LEAD_SESSION_ID);

    pi.sent.length = 0;
    parentLifecycle = "idle";
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    const waiting = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(
      waiting.details.agents.find((agent: any) => agent.agent === parent.agentLabel)?.state,
      "blocked",
      "an idle parent waiting on an unresolved child projects blocked",
    );
    assert.equal(
      waiting.details.agents
        .find((agent: any) => agent.agent === parent.agentLabel)
        ?.available_tools.includes("steer_agent"),
      true,
      "a physically listed waiting parent may attempt steering, but its receiver must acknowledge",
    );
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-stale").length,
      0,
      "a waiting parent must not receive a stale advisory",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const state of [parent, child])
      resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
  }
});

test("mixed stale batch traces the non-stale trigger and its retry", async (t) => {
  setLeadEnvironment();
  enableOwnerAttentionTrace(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stale = {
    ...managedState("a-stale-advisory", REQUEST_ID, recoveryIdentity("a-stale-advisory")),
    lastActivityAt: Date.now() - 11 * 60_000,
  };
  const blocker = {
    ...managedState("z-blocked-trigger", randomUUID(), recoveryIdentity("z-blocked-trigger")),
    piSessionId: CHILD_SESSION_ID,
    runId: randomUUID(),
  };
  const states = [stale, blocker];
  for (const state of states) writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  const branch: unknown[] = [];
  const calls: { customType: string; details: { attentionAttemptId: string } }[] = [];
  const baseExec = agentControllerExecutor(stale, [blocker]);
  const pi = fakePi({
    exec: (command, args, options) => {
      const answer = baseExec(command, args, options);
      if (command !== "herdr" || !isApiSnapshot(args)) return answer;
      const payload = JSON.parse(answer.stdout);
      const { agents, panes } = payload.result.snapshot;
      agents[1].agent_status = "blocked";
      panes[1].agent_status = "blocked";
      return { ...answer, stdout: JSON.stringify(payload) };
    },
    sendMessage: (value) => {
      const message = value as (typeof calls)[number];
      calls.push(message);
      if (message.customType !== "pi-herdsman-agent-stale") throw new Error("trigger failed");
      branch.push(healthReceipt(message));
    },
  });
  t.after(() => {
    pi.events.get("session_shutdown")?.[0]();
    for (const state of states) resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext(branch));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    calls.map(({ customType }) => customType),
    ["pi-herdsman-agent-stale", "pi-herdsman-agent-attention", "pi-herdsman-agent-attention"],
  );
  const staleAttemptId = calls[0]!.details.attentionAttemptId;
  const triggerAttemptId = calls[1]!.details.attentionAttemptId;
  assert.equal(calls[2]!.details.attentionAttemptId, triggerAttemptId);
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const directory = join(herdsmanDataRoot(), "attention-traces");
  const [file] = readdirSync(directory);
  assert.ok(file);
  const trace = readFileSync(join(directory, file), "utf8");
  const records = trace
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const trigger = records.filter(({ attemptId }) => attemptId === triggerAttemptId);
  assert.deepEqual(
    trigger.map(({ event, condition, outcome, retry }) => [event, condition, outcome, retry]),
    [
      ["attention_send", "batch_trigger", "start", false],
      ["attention_send", "batch_trigger", "throw", false],
      ["attention_send", "batch_trigger", "start", true],
      ["attention_send", "batch_trigger", "throw", true],
    ],
  );
  const advisory = records.find(
    ({ event, attemptId }) => event === "attention_receipt" && attemptId === staleAttemptId,
  );
  assert.equal(advisory?.outcome, "received");
  assert.equal(advisory?.triggerReceived, false);
  assert.equal(advisory?.triggerAttemptId, triggerAttemptId);
  assert.doesNotMatch(trace, /trigger failed/);
});

test("health scanner alerts true runtime blocking", async (t) => {
  setLeadEnvironment();
  enableOwnerAttentionTrace(t);
  const label = "runtime-blocked";
  const state = {
    ...managedState(label, REQUEST_ID, recoveryIdentity(label)),
    lastActivityAt: Date.now() - 11 * 60_000,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const sent: any[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      recoveryIdentity(label),
      true,
      "blocked",
    ),
    sendMessage: (message) => {
      sent.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customType, "pi-herdsman-agent-attention");
  assert.equal(sent[0].details.reason, "blocked");
  assert.match(sent[0].content, /no Herdsman await_owner question exists/);
  const directory = join(herdsmanDataRoot(), "attention-traces");
  const [file] = readdirSync(directory);
  assert.ok(file);
  const records = readFileSync(join(directory, file), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(records.some(({ outcome }) => outcome === "competing_attention"));
  assert.ok(!records.some(({ attemptId }) => attemptId === sent[0].details.attentionAttemptId));
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("settling alone does not trigger generic health attention", async () => {
  setLeadEnvironment();
  const label = "settling-health-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, {
    ...managedState(label, REQUEST_ID, identity),
    lastActivityAt: Date.now() - 11 * 60_000,
  });
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      identity,
      true,
      "settling",
    ),
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    pi.sent.some((message: any) => message.customType === "pi-herdsman-agent-attention"),
    false,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("health attention stays idle-only and does not queue resolved stale work", async (t) => {
  setLeadEnvironment();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const label = "busy-health-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, {
    ...managedState(label, REQUEST_ID, identity),
    lastActivityAt: now - 11 * 60_000,
  });
  const sent: any[] = [];
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      identity,
    ),
    sendMessage: (message) => {
      sent.push(message);
    },
  });
  const context = fakeContext();
  (context as any).isIdle = () => false;
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0);
  writeAgentState(mailbox, {
    ...readAgentState(mailbox)!,
    lastActivityAt: now,
    updatedAt: now,
  });
  (context as any).isIdle = () => true;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 0);
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("result errors wake the direct owner with durable recovery evidence", async () => {
  setLeadEnvironment();
  const label = "result-error-health-agent";
  const identity = recoveryIdentity(label);
  const state = {
    ...managedState(label, undefined, identity),
    resultError: {
      code: "write_failure" as const,
      message: "result write failed",
      requestId: REQUEST_ID,
      runId: AGENT_ID,
      ownerSessionId: LEAD_SESSION_ID,
      workspaceId: WORKSPACE,
      agentLabel: label,
      paneId: identity.paneId,
      originalStatus: "completed" as const,
      attempts: 8,
      failedAt: Date.now() - 1_000,
      retrySafe: false as const,
      cleanupSafe: true as const,
      nextAction:
        "Resolve the mailbox persistence failure described by result_error, then use stop_agent before starting another assignment.",
    },
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const pi = fakePi({
    exec: leadExec(
      label,
      "idle",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  const attention = pi.sent.find(
    (message: any) => message.customType === "pi-herdsman-agent-attention",
  ) as any;
  assert.equal(attention?.details.reason, "result_error");
  assert.equal(attention?.details.requestId, REQUEST_ID);
  assert.equal(attention?.details.nextReminderMs, 5 * 60_000);
  assert.doesNotMatch(attention.details.nextAction, /\binspect_agent\b/);
  assert.match(attention.details.nextAction, /\bstop_agent\b/);
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("physical unknown attention is one-shot and fail-closed", async (t) => {
  setLeadEnvironment();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const label = "unknown-health-agent";
  const identity = recoveryIdentity(label);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, managedState(label, REQUEST_ID, identity));
  const mismatched = { ...identity, paneId: "different-pane" };
  const pi = fakePi({
    exec: leadExec(
      label,
      "working",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      mismatched,
    ),
  });
  registerExtension!(pi.pi as never);
  const branch: unknown[] = [];
  await pi.events.get("session_start")![0](undefined, fakeContext(branch));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-attention").length,
    1,
  );
  const attention = pi.sent.find(
    (message: any) => message.customType === "pi-herdsman-agent-attention",
  ) as any;
  assert.equal(attention.details.reason, "unknown");
  assert.deepEqual(attention.details.availableActions, []);
  branch.push(healthReceipt(attention));
  now += 20 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-attention").length,
    1,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("delivered owner asks repeat without duplicating first delivery", async (t) => {
  setLeadEnvironment();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const label = "repeat-owner-ask";
  const identity = recoveryIdentity(label);
  const state = {
    ...managedState(label, REQUEST_ID, identity),
    pendingAskId: "99999999-9999-4999-8999-999999999999",
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  writeAgentState(mailbox, state);
  const ask = {
    version: 5 as const,
    askId: state.pendingAskId!,
    requestId: REQUEST_ID,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    question: "Choose ALPHA or BETA",
    createdAt: now,
  };
  writeAsk(mailbox, ask);
  const entries = [{ customType: "pi-herdsman-agent-ask", details: ask }];
  const pi = fakePi({
    entries,
    persistMessages: true,
    exec: leadExec(
      label,
      "working",
      DEFAULT_PI_SESSION_ID,
      undefined,
      DEFAULT_PI_SESSION_ID,
      identity,
    ),
  });
  registerExtension!(pi.pi as never);
  await pi.events.get("session_start")![0](undefined, fakeContext(entries));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-ask").length,
    0,
  );
  now += 5 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const reminders = pi.sent.filter(
    (message: any) => message.customType === "pi-herdsman-agent-ask",
  ) as any[];
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].details.askId, ask.askId);
  assert.equal(reminders[0].details.requestId, ask.requestId);
  assert.equal(reminders[0].details.nextReminderMs, 150_000);
  assert.match(reminders[0].content, /still waiting/);
  assert.match(reminders[0].content, /Use reply_agent to reply to this exact pending ask/);
  writeAgentState(mailbox, { ...state, pendingAskId: undefined });
  removeAsk(mailbox);
  now += 3 * 60_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-ask").length,
    1,
  );
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

test("old unacknowledged requests get attention without being resubmitted", async () => {
  setLeadEnvironment();
  const label = "old-handoff-health";
  const identity = recoveryIdentity(label);
  const state = managedState(label, REQUEST_ID, identity);
  const mailbox = agentMailboxPath(WORKSPACE, label);
  const request: RequestRecord = {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "retain this exact intent",
    createdAt: Date.now() - 11 * 60_000,
  };
  writeAgentState(mailbox, state);
  writeRequest(mailbox, request);
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents: JSON.parse(listResponse(label, "working", DEFAULT_PI_SESSION_ID, identity))
                  .agents,
                panes: [
                  {
                    pane_id: identity.paneId,
                    workspace_id: WORKSPACE,
                    cwd: "/tmp",
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: identity.piSessionId,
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
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  const attention = pi.sent.find(
    (message: any) => message.customType === "pi-herdsman-agent-attention",
  ) as any;
  assert.equal(attention?.details.reason, "handoff");
  assert.equal(attention?.details.requestId, REQUEST_ID);
  assert.match(attention.content, /Do not submit the same intent again/);
  assert.ok(readRequest(mailbox, REQUEST_ID));
  pi.events.get("session_shutdown")?.[0]();
  resetAgentMailbox(mailbox);
});

for (const missing of [
  "trigger",
  "resolved trigger",
  "sibling",
  "trigger received during final inventory",
] as const) {
  test("health batch reconciles current-branch receipts: " + missing, (t) =>
    exerciseHealthBatch(t, missing),
  );
}

async function exerciseHealthBatch(
  t: TestContext,
  missing: "trigger" | "resolved trigger" | "sibling" | "trigger received during final inventory",
) {
  setLeadEnvironment();
  const states = ["first-health-error", "second-health-error"].map((label) => {
    const identity = recoveryIdentity(label);
    const requestId = randomUUID();
    return {
      ...managedState(label, undefined, identity),
      resultError: {
        code: "write_failure" as const,
        message: `${label} failed`,
        requestId,
        runId: AGENT_ID,
        ownerSessionId: LEAD_SESSION_ID,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: identity.paneId,
        originalStatus: "completed" as const,
        attempts: 8,
        failedAt: Date.now() - 1_000,
        retrySafe: false as const,
        cleanupSafe: true as const,
        nextAction: `Inspect ${label}, then use stop_agent only if recovery requires it.`,
      },
    };
  });
  for (const state of states) {
    state.runId = randomUUID();
    state.resultError!.runId = state.runId;
  }
  for (const state of states) writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  let armed = false;
  let inventories = 0;
  let releaseFinal!: () => void;
  const finalInventory = new Promise<void>((resolve) => {
    releaseFinal = resolve;
  });
  const pi = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && isApiSnapshot(args)) {
        if (armed && ++inventories === 2) await finalInventory;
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
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const branch: unknown[] = [];
  const entries: unknown[] = [];
  registerExtension!(pi.pi as never);
  t.after(() => {
    pi.events.get("session_shutdown")?.[0]();
    for (const state of states) resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext(entries, branch));
  await new Promise((resolve) => setImmediate(resolve));
  const attentions = pi.sentMessageCalls.filter(
    ({ message }: any) => message.customType === "pi-herdsman-agent-attention",
  );
  assert.equal(attentions.length, 2);
  assert.deepEqual(
    attentions.map(({ message }: any) => message.details.runId).sort(),
    states.map((state) => state.runId).sort(),
  );
  for (const state of states) {
    const item = attentions.find(
      ({ message }: any) => message.details.runId === state.runId,
    ) as any;
    assert.equal(item.message.details.requestId, state.resultError!.requestId);
    assert.match(item.message.content, new RegExp(state.resultError!.nextAction));
  }
  assert.deepEqual(
    attentions.map(({ options }: any) => (options as any).triggerTurn),
    [false, true],
  );
  const have = missing === "sibling" ? 1 : 0;
  branch.push(healthReceipt(attentions[have]!.message));
  // The missing message's exact receipt exists, but only on another branch.
  entries.push(...attentions.map(({ message }) => healthReceipt(message)));
  if (missing === "resolved trigger") {
    const trigger = attentions[1]!.message as { details: { runId: string } };
    const state = states.find((candidate) => candidate.runId === trigger.details.runId)!;
    resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
  }
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pi.sentMessageCalls.length, 2, "allow a grace scan for a late receipt");
  armed = missing === "trigger received during final inventory";
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  if (armed) {
    try {
      assert.equal(inventories, 2, "the final revalidation reached the deferred inventory");
      assert.equal(pi.sentMessageCalls.length, 2);
      branch.push(healthReceipt(attentions[1]!.message));
    } finally {
      releaseFinal();
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pi.sentMessageCalls.length, 2, "the late original wake prevents a replay");
    now += 30_000;
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pi.sentMessageCalls.length, 2, "the late receipt starts normal cooldown");
    return;
  }
  assert.equal(pi.sentMessageCalls.length, 3);
  const retried = pi.sentMessageCalls[2]!;
  const previous = attentions[missing === "trigger" ? 1 : 0]!.message as {
    details: { runId: string; attentionAttemptId: string };
  };
  const retryMessage = retried.message as typeof previous;
  assert.equal(retryMessage.details.runId, previous.details.runId);
  assert.notEqual(retryMessage.details.attentionAttemptId, previous.details.attentionAttemptId);
  assert.deepEqual(retried.options, { triggerTurn: true });
  branch.push(healthReceipt(retried.message));
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pi.sentMessageCalls.length, 3, "confirmed item and wake start normal cooldown");
}

test("a full unreceipted health batch does not starve newly due attention", async (t) => {
  setLeadEnvironment();
  const states = Array.from({ length: 65 }, (_, index) => {
    const label = `health-cap-${index.toString().padStart(2, "0")}`;
    const identity = recoveryIdentity(label);
    const state = {
      ...managedState(label, undefined, identity),
      resultError: {
        code: "write_failure" as const,
        message: "result persistence failed",
        requestId: randomUUID(),
        runId: randomUUID(),
        ownerSessionId: LEAD_SESSION_ID,
        workspaceId: WORKSPACE,
        agentLabel: label,
        paneId: identity.paneId,
        originalStatus: "completed" as const,
        attempts: 8,
        failedAt: Date.now() - 1_000,
        retrySafe: false as const,
        cleanupSafe: true as const,
        nextAction: "Inspect the stored result error before recovery.",
      },
    };
    const runId = randomUUID();
    state.runId = runId;
    state.resultError.runId = runId;
    return state;
  });
  const publish = (state: (typeof states)[number]) =>
    writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  for (const state of states.slice(0, -1)) publish(state);
  const newlyDue = states.at(-1)!;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  const attentions = () =>
    pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-attention");
  assert.equal(attentions().length, 32);
  assert.equal(
    pi.sentMessageCalls.filter(({ options }: any) => (options as any).triggerTurn === true).length,
    1,
  );
  publish(newlyDue);
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attentions().length, 64, "the next batch still obeys the fan-in cap");
  assert.ok(!attentions().some((message: any) => message.details.runId === newlyDue.runId));
  now += 30_000;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attentions().length, 96);
  assert.equal(
    new Set(attentions().map((message: any) => message.details.runId)).size,
    states.length,
    "all 65 Agents get a turn despite two full unreceipted batches",
  );
  pi.events.get("session_shutdown")?.[0]();
  for (const state of states) resetAgentMailbox(agentMailboxPath(WORKSPACE, state.agentLabel));
});

test("lost managed agents remain visible and repeatedly notify their owner", async (t) => {
  setLeadEnvironment();
  const label = "lost-controller-agent";
  const identity = {
    ...recoveryIdentity(label),
    piSessionFile: join(testTmpRoot, `${label}.jsonl`),
  };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const state = {
    ...managedState(label, REQUEST_ID, identity),
    lastActivityAt: Date.now(),
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  realFs.writeFileSync(
    identity.piSessionFile,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: identity.piSessionId,
      timestamp: new Date().toISOString(),
      cwd: "/tmp",
    })}\n`,
  );
  nativeSessions.set(state.piSessionId, {
    id: state.piSessionId,
    path: state.piSessionFile!,
    contextEntries: [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "last persisted work" }],
        },
      },
    ],
  });
  realFs.appendFileSync(
    identity.piSessionFile,
    `${JSON.stringify({
      type: "message",
      id: "entry-0",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "last persisted work" }],
      },
    })}\n`,
  );
  writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([state]);
  const branch: unknown[] = [];
  const pi = fakePi({
    sendMessage: (message) => {
      branch.push(healthReceipt(message));
    },
    persistMessages: true,
    exec: lifecycle.exec,
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext([], branch));
    for (let index = 0; index < 5; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    lifecycle.live.delete(label);
    t.mock.timers.tick(30_000);
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));

    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    const agent = listed.details.agents.find((candidate: any) => candidate.agent === label);
    assert.equal(agent.state, "lost");
    assert.deepEqual(agent.available_tools, ["read_agent_transcript", "stop_agent"]);
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-lost").length,
      1,
    );

    const transcript = await agentTool(pi, "transcript").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    assert.equal(transcript.details.ok, true, JSON.stringify(transcript.details));
    assert.match(transcript.details.transcript, /last persisted work/);

    t.mock.timers.tick(30_000);
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-lost").length,
      1,
    );
    now += 5 * 60_000;
    t.mock.timers.tick(30_000);
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-lost").length,
      2,
    );
    assert.ok(readAgentState(mailbox));

    const closed = await agentTool(pi, "stop").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(pi.entries),
    );
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.equal(readAgentState(mailbox), undefined);
    now += 5 * 60_000;
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      pi.sent.filter((message: any) => message.customType === "pi-herdsman-agent-lost").length,
      2,
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    nativeSessions.delete(state.piSessionId);
    realFs.rmSync(identity.piSessionFile, { force: true });
    resetAgentMailbox(mailbox);
  }
});

test("lost parent health attention omits close when a descendant has an unread durable result", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "lost-health-result-parent",
      undefined,
      recoveryIdentity("lost-health-result-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState(
      "lost-health-result-child",
      undefined,
      recoveryIdentity("lost-health-result-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    completedRequestId: REQUEST_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeResult(childMailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "child durable result",
    completedAt: Date.now(),
  });
  const pi = fakePi({ exec: cascadeExecutor([child]).exec });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    for (let index = 0; index < 5; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));

    const attention = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-lost",
    ) as any;
    assert.equal(attention?.details.agentLabel, parent.agentLabel);
    assert.equal(attention?.details.availableActions.includes("stop"), false);
    assert.match(String(attention?.content), /stop_agent is not currently available/);
    assert.doesNotMatch(String(attention?.content), /Close this lost generation|Use close/);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("live agents with an unread durable result do not advertise close", async () => {
  setLeadEnvironment();
  const label = "live-result-agent";
  const state = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    completedRequestId: REQUEST_ID,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "durable result",
    completedAt: Date.now(),
  });
  const pi = fakePi({ exec: cascadeExecutor([state]).exec });
  registerExtension!(pi.pi as never);
  try {
    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const agent = listed.details.agents.find((candidate: any) => candidate.agent === label);
    assert.equal(agent.state, "settling");
    assert.equal(agent.available_tools.includes("stop_agent"), false);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("lead list hides close when a descendant has an unread durable result", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("cascade-result-parent", undefined, recoveryIdentity("cascade-result-parent")),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState("cascade-result-child", undefined, recoveryIdentity("cascade-result-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
    completedRequestId: REQUEST_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  writeResult(childMailbox, {
    version: 5,
    runId: child.runId,
    requestId: REQUEST_ID,
    ownerSessionId: child.ownerSessionId,
    workspaceId: child.workspaceId,
    agentLabel: child.agentLabel,
    paneId: child.paneId,
    status: "completed",
    text: "child durable result",
    completedAt: Date.now(),
  });
  const pi = fakePi({
    exec: cascadeExecutor([parent, child]).exec,
  });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const listedParent = result.details.agents.find(
      (agent: any) => agent.agent === parent.agentLabel,
    );
    assert.equal(listedParent.available_tools.includes("stop_agent"), false);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("lost agents with an unread durable result cannot be closed", async () => {
  setLeadEnvironment();
  const label = "lost-result-agent";
  const state = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    completedRequestId: REQUEST_ID,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  writeResult(mailbox, {
    version: 5,
    runId: state.runId,
    requestId: REQUEST_ID,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "durable result",
    completedAt: Date.now(),
  });
  const pi = fakePi({ exec: cascadeExecutor([]).exec });
  registerExtension!(pi.pi as never);
  try {
    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const agent = listed.details.agents.find((candidate: any) => candidate.agent === label);
    assert.equal(agent.state, "settling");
    assert.deepEqual(agent.available_tools, []);

    const closed = await agentTool(pi, "stop").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(closed.details.error.category, "target_ambiguous");
    assert.ok(readAgentState(mailbox));
    assert.ok(readResult(mailbox, REQUEST_ID));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("cascade preflight keeps descendants when a lost parent has a pending result", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("lost-result-parent", undefined, recoveryIdentity("lost-result-parent")),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState("lost-result-child", REQUEST_ID, recoveryIdentity("lost-result-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, {
    ...parent,
    completedRequestId: REQUEST_ID,
  });
  writeAgentState(childMailbox, child);
  writeResult(parentMailbox, {
    version: 5,
    runId: parent.runId,
    requestId: REQUEST_ID,
    ownerSessionId: parent.ownerSessionId,
    workspaceId: parent.workspaceId,
    agentLabel: parent.agentLabel,
    paneId: parent.paneId,
    status: "completed",
    text: "parent durable result",
    completedAt: Date.now(),
  });
  const lifecycle = cascadeExecutor([child]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const closed = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(closed.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readAgentState(childMailbox));
    assert.ok(readResult(parentMailbox, REQUEST_ID));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("lost close fails closed when a result appears during its final proof", async () => {
  setLeadEnvironment();
  const mailbox = agentMailboxPath(WORKSPACE, "racing-lost-result");
  const state = {
    ...managedState("racing-lost-result", REQUEST_ID, recoveryIdentity("racing-lost-result")),
  };
  writeAgentState(mailbox, state);
  let snapshots = 0;
  const racedState = {
    ...state,
    completedRequestId: REQUEST_ID,
  };
  delete racedState.activeRequestId;
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = cascadeExecutor([]).exec(command, args, options);
      if (command === "herdr" && isApiSnapshot(args) && ++snapshots === 5) {
        writeAgentState(mailbox, racedState);
        writeResult(mailbox, {
          version: 5,
          runId: state.runId,
          requestId: REQUEST_ID,
          ownerSessionId: state.ownerSessionId,
          workspaceId: state.workspaceId,
          agentLabel: state.agentLabel,
          paneId: state.paneId,
          status: "completed",
          text: "raced durable result",
          completedAt: Date.now(),
        });
      }
      return result;
    },
  });
  registerExtension!(pi.pi as never);
  try {
    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    assert.deepEqual(listed.details.agents[0].available_tools, ["stop_agent"]);
    const closed = await agentTool(pi, "stop").execute(
      "id",
      { agent: state.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(closed.details.error.category, "target_ambiguous");
    assert.deepEqual(readAgentState(mailbox), racedState);
    assert.ok(readResult(mailbox, REQUEST_ID));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("retained pane remains unknown when its session is reported on another unregistered pane", async () => {
  setLeadEnvironment();
  const label = "retained-session-relocated";
  const state = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    terminalId: "retained-terminal",
    launchShellPid: 100,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([]);
  const paneCloses: string[][] = [];
  const processInfoCalls: string[][] = [];
  let snapshotCalls = 0;
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args)) {
        snapshotCalls++;
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                agents: [],
                panes: [
                  {
                    pane_id: state.paneId,
                    workspace_id: WORKSPACE,
                    terminal_id: state.terminalId,
                    cwd: state.cwd,
                  },
                  {
                    pane_id: "other-pane-with-session",
                    workspace_id: WORKSPACE,
                    terminal_id: "other-terminal",
                    cwd: state.cwd,
                    agent_session: {
                      source: "herdr:pi",
                      agent: "pi",
                      kind: "id",
                      value: state.piSessionId,
                    },
                  },
                ],
                workspaces: [{ workspace_id: WORKSPACE }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info") {
        processInfoCalls.push(args);
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: state.paneId,
                shell_pid: state.launchShellPid,
                foreground_processes: [{ pid: state.launchShellPid, argv0: "sh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command === "herdr" && isPaneClose(args)) paneCloses.push(args);
      return lifecycle.exec(command, args, options);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const agent = listed.details.agents.find((candidate: any) => candidate.agent === label);
    assert.equal(agent.state, "unknown");
    assert.equal(agent.available_tools.includes("stop_agent"), false);
    assert.ok(snapshotCalls >= 2, "retained-pane proof should re-read Herdr inventory");
    assert.equal(processInfoCalls.length, 0);

    const stopped = await agentTool(pi, "stop").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(stopped.details.error.category, "target_ambiguous");
    assert.ok(readAgentState(mailbox));
    assert.deepEqual(paneCloses, []);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("direct owner can stop a lost Agent with its exact retained pane", async () => {
  setLeadEnvironment();
  const label = "retained-pane-recovery";
  const state = {
    ...managedState(label, undefined, recoveryIdentity(label)),
    terminalId: "original-retained-terminal",
    launchShellPid: 123,
  };
  const mailbox = agentMailboxPath(WORKSPACE, label);
  resetAgentMailbox(mailbox);
  writeAgentState(mailbox, state);
  let paneExists = true;
  const paneCloses: string[][] = [];
  const lifecycle = cascadeExecutor([]);
  const pi = fakePi({
    exec: (command, args, options) => {
      if (command === "herdr" && isApiSnapshot(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                agents: [],
                panes: paneExists
                  ? [
                      {
                        pane_id: state.paneId,
                        workspace_id: WORKSPACE,
                        terminal_id: state.terminalId,
                        cwd: state.cwd,
                      },
                    ]
                  : [],
                workspaces: [{ workspace_id: WORKSPACE }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && args[0] === "pane" && args[1] === "process-info")
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              process_info: {
                pane_id: state.paneId,
                shell_pid: state.launchShellPid,
                foreground_processes: [{ pid: state.launchShellPid, argv0: "sh" }],
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && isPaneClose(args)) {
        paneCloses.push(args);
        assert.equal(args.at(-1), state.paneId);
        paneExists = false;
        return { stdout: "{}", stderr: "", code: 0 };
      }
      if (command === "herdr" && isAgentList(args))
        return {
          stdout: JSON.stringify({ id: AGENT_ID, result: { agents: [] } }),
          stderr: "",
          code: 0,
        };
      if (command === "herdr" && isPaneList(args))
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              panes: paneExists ? [{ pane_id: state.paneId, workspace_id: WORKSPACE }] : [],
            },
          }),
          stderr: "",
          code: 0,
        };
      return lifecycle.exec(command, args, options);
    },
  });
  registerExtension!(pi.pi as never);
  try {
    await pi.events.get("session_start")![0](undefined, fakeContext());
    for (let index = 0; index < 8; index++)
      await new Promise<void>((resolve) => setImmediate(resolve));

    const attention = pi.sent.find(
      (message: any) => message.customType === "pi-herdsman-agent-lost",
    ) as any;
    assert.equal(attention?.details.agentLabel, label);
    assert.ok(attention.details.availableActions.includes("stop"));
    assert.match(String(attention.content), /stop_agent/);
    assert.match(String(attention.content), /original pane is verified as settled/);

    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const agent = listed.details.agents.find((candidate: any) => candidate.agent === label);
    assert.equal(agent.state, "lost");
    assert.ok(agent.available_tools.includes("stop_agent"));

    const stopped = await agentTool(pi, "stop").execute(
      "id",
      { agent: label },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(stopped.details.ok, true, JSON.stringify(stopped.details));
    assert.equal(paneCloses.length, 1);
    assert.equal(paneCloses[0].at(-1), state.paneId);
    assert.equal(paneExists, false, "the exact original pane must disappear");
    assert.equal(readAgentState(mailbox), undefined);
    const afterStop = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(
      afterStop.details.agents.some((candidate: any) => candidate.agent === label),
      false,
      "the stopped generation must no longer block the owner",
    );
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  }
});

test("a lost parent retains its live child ancestry and closes child-first", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("lost-parent", undefined, recoveryIdentity("lost-parent")),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState("lost-parent-child", REQUEST_ID, recoveryIdentity("lost-parent-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const lifecycle = cascadeExecutor([child]);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const listed = await agentTool(pi, "list").execute(
      "id",
      {},
      undefined,
      undefined,
      fakeContext(),
    );
    const parentRow = listed.details.agents.find((agent: any) => agent.agent === parent.agentLabel);
    const childRow = listed.details.agents.find((agent: any) => agent.agent === child.agentLabel);
    assert.equal(parentRow?.state, "lost");
    assert.equal(parentRow?.available_tools.includes("stop_agent"), true);
    assert.equal(childRow?.parent_label, parent.agentLabel);

    const closed = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(closed.details.ok, true, JSON.stringify(closed.details));
    assert.deepEqual(lifecycle.closeOrder, [child.agentLabel]);
    assert.equal(readAgentState(parentMailbox), undefined);
    assert.equal(readAgentState(childMailbox), undefined);
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("unknown descendants refuse a lost-parent cascade", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("unknown-child-parent", undefined, recoveryIdentity("unknown-child-parent")),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState("unknown-child", undefined, recoveryIdentity("unknown-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const lifecycle = cascadeExecutor([child], {
    mismatchSessionLabel: child.agentLabel,
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readAgentState(childMailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("mixed live and unknown descendants preflight before closing", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "mixed-live-unknown-parent",
      undefined,
      recoveryIdentity("mixed-live-unknown-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const liveChild = {
    ...managedState("mixed-live-child", undefined, recoveryIdentity("mixed-live-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const unknownChild = {
    ...managedState("mixed-unknown-child", undefined, recoveryIdentity("mixed-unknown-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const liveMailbox = agentMailboxPath(WORKSPACE, liveChild.agentLabel);
  const unknownMailbox = agentMailboxPath(WORKSPACE, unknownChild.agentLabel);
  for (const mailbox of [parentMailbox, liveMailbox, unknownMailbox]) resetAgentMailbox(mailbox);
  for (const [mailbox, state] of [
    [parentMailbox, parent],
    [liveMailbox, liveChild],
    [unknownMailbox, unknownChild],
  ] as const)
    writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([liveChild, unknownChild], {
    mismatchSessionLabel: unknownChild.agentLabel,
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readAgentState(liveMailbox));
    assert.ok(readAgentState(unknownMailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of [parentMailbox, liveMailbox, unknownMailbox]) resetAgentMailbox(mailbox);
  }
});

test("mixed lost and unknown descendants preflight before removing mailboxes", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "mixed-lost-unknown-parent",
      undefined,
      recoveryIdentity("mixed-lost-unknown-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const lostChild = {
    ...managedState("mixed-lost-child", undefined, recoveryIdentity("mixed-lost-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const unknownChild = {
    ...managedState(
      "mixed-lost-unknown-child",
      undefined,
      recoveryIdentity("mixed-lost-unknown-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const lostMailbox = agentMailboxPath(WORKSPACE, lostChild.agentLabel);
  const unknownMailbox = agentMailboxPath(WORKSPACE, unknownChild.agentLabel);
  for (const mailbox of [parentMailbox, lostMailbox, unknownMailbox]) resetAgentMailbox(mailbox);
  for (const [mailbox, state] of [
    [parentMailbox, parent],
    [lostMailbox, lostChild],
    [unknownMailbox, unknownChild],
  ] as const)
    writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([unknownChild], {
    mismatchSessionLabel: unknownChild.agentLabel,
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readAgentState(lostMailbox));
    assert.ok(readAgentState(unknownMailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of [parentMailbox, lostMailbox, unknownMailbox]) resetAgentMailbox(mailbox);
  }
});

test("nested cascades resolve every descendant deepest-first", async () => {
  for (const childLive of [true, false]) {
    setLeadEnvironment();
    const suffix = childLive ? "live-child" : "lost-child";
    const parent = {
      ...managedState(
        `nested-cascade-parent-${suffix}`,
        undefined,
        recoveryIdentity(`nested-cascade-parent-${suffix}`),
      ),
      piSessionId: PARENT_SESSION_ID,
    };
    const child = {
      ...managedState(
        `nested-cascade-child-${suffix}`,
        undefined,
        recoveryIdentity(`nested-cascade-child-${suffix}`),
      ),
      ownerSessionId: parent.piSessionId,
      piSessionId: CHILD_SESSION_ID,
    };
    const grandchild = {
      ...managedState(
        `nested-cascade-grandchild-${suffix}`,
        undefined,
        recoveryIdentity(`nested-cascade-grandchild-${suffix}`),
      ),
      ownerSessionId: child.piSessionId,
      piSessionId: "11111111-1111-4111-8111-111111111111",
    };
    const states = [parent, child, grandchild];
    const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
    for (const [mailbox, state] of mailboxes.map(
      (mailbox, index) => [mailbox, states[index]] as const,
    ))
      writeAgentState(mailbox, state);
    const lifecycle = cascadeExecutor(childLive ? [child, grandchild] : [grandchild]);
    const pi = fakePi({ exec: lifecycle.exec });
    registerExtension!(pi.pi as never);
    try {
      const result = await agentTool(pi, "stop").execute(
        "id",
        { agent: parent.agentLabel },
        undefined,
        undefined,
        fakeContext(),
      );
      assert.equal(result.details.ok, true, JSON.stringify(result.details));
      assert.deepEqual(
        lifecycle.closeOrder,
        childLive ? [grandchild.agentLabel, child.agentLabel] : [grandchild.agentLabel],
      );
      for (const mailbox of mailboxes) assert.equal(readAgentState(mailbox), undefined);
    } finally {
      pi.events.get("session_shutdown")?.[0]();
      for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
    }
  }
});

test("nested unknown descendants refuse the cascade before any mutation", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState("nested-unknown-parent", undefined, recoveryIdentity("nested-unknown-parent")),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState("nested-unknown-child", undefined, recoveryIdentity("nested-unknown-child")),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const grandchild = {
    ...managedState(
      "nested-unknown-grandchild",
      undefined,
      recoveryIdentity("nested-unknown-grandchild"),
    ),
    ownerSessionId: child.piSessionId,
    piSessionId: "11111111-1111-4111-8111-111111111111",
  };
  const states = [parent, child, grandchild];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  for (const [mailbox, state] of mailboxes.map(
    (mailbox, index) => [mailbox, states[index]] as const,
  ))
    writeAgentState(mailbox, state);
  const lifecycle = cascadeExecutor([child, grandchild], {
    mismatchSessionLabel: grandchild.agentLabel,
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    for (const mailbox of mailboxes) assert.ok(readAgentState(mailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("duplicate durable parent identities refuse cascade before mutation", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "duplicate-cascade-parent",
      undefined,
      recoveryIdentity("duplicate-cascade-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const duplicateParent = {
    ...managedState(
      "duplicate-cascade-parent-copy",
      undefined,
      recoveryIdentity("duplicate-cascade-parent-copy"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState(
      "duplicate-cascade-child",
      undefined,
      recoveryIdentity("duplicate-cascade-child"),
    ),
    ownerSessionId: PARENT_SESSION_ID,
    piSessionId: CHILD_SESSION_ID,
  };
  const states = [parent, duplicateParent, child];
  const mailboxes = states.map((state) => agentMailboxPath(WORKSPACE, state.agentLabel));
  for (const [mailbox, state] of mailboxes.map(
    (mailbox, index) => [mailbox, states[index]] as const,
  )) {
    resetAgentMailbox(mailbox);
    writeAgentState(mailbox, state);
  }
  const lifecycle = cascadeExecutor(states);
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    for (const mailbox of mailboxes) assert.ok(readAgentState(mailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    for (const mailbox of mailboxes) resetAgentMailbox(mailbox);
  }
});

test("cascade preflights the parent before closing descendants", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "unresolved-cascade-parent",
      undefined,
      recoveryIdentity("unresolved-cascade-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState(
      "unresolved-cascade-child",
      undefined,
      recoveryIdentity("unresolved-cascade-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const lifecycle = cascadeExecutor([parent, child], {
    mismatchSessionLabel: parent.agentLabel,
  });
  const pi = fakePi({ exec: lifecycle.exec });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.ok(readAgentState(parentMailbox));
    assert.ok(readAgentState(childMailbox));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("cascade revalidates a live descendant mailbox before closing it", async () => {
  setLeadEnvironment();
  const parent = {
    ...managedState(
      "changed-live-cascade-parent",
      undefined,
      recoveryIdentity("changed-live-cascade-parent"),
    ),
    piSessionId: PARENT_SESSION_ID,
  };
  const child = {
    ...managedState(
      "changed-live-cascade-child",
      undefined,
      recoveryIdentity("changed-live-cascade-child"),
    ),
    ownerSessionId: parent.piSessionId,
    piSessionId: CHILD_SESSION_ID,
  };
  const parentMailbox = agentMailboxPath(WORKSPACE, parent.agentLabel);
  const childMailbox = agentMailboxPath(WORKSPACE, child.agentLabel);
  resetAgentMailbox(parentMailbox);
  resetAgentMailbox(childMailbox);
  writeAgentState(parentMailbox, parent);
  writeAgentState(childMailbox, child);
  const lifecycle = cascadeExecutor([parent, child]);
  let snapshotCalls = 0;
  const changedChild = {
    ...child,
    runId: randomUUID(),
  };
  const pi = fakePi({
    exec: (command, args, options) => {
      const result = lifecycle.exec(command, args, options);
      if (command === "herdr" && isApiSnapshot(args)) {
        snapshotCalls++;
        if (snapshotCalls === 2) writeAgentState(childMailbox, changedChild);
      }
      return result;
    },
  });
  registerExtension!(pi.pi as never);
  try {
    const result = await agentTool(pi, "stop").execute(
      "id",
      { agent: parent.agentLabel },
      undefined,
      undefined,
      fakeContext(),
    );
    assert.equal(result.details.error.category, "target_ambiguous");
    assert.equal(snapshotCalls, 5);
    assert.deepEqual(lifecycle.closeOrder, []);
    assert.deepEqual(readAgentState(parentMailbox), parent);
    assert.deepEqual(readAgentState(childMailbox), changedChild);
    assert.ok(lifecycle.live.has(child.agentLabel));
  } finally {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(parentMailbox);
    resetAgentMailbox(childMailbox);
  }
});

test("stale scanner keeps one inventory in flight and deduplicates observation failures", async (t) => {
  setLeadEnvironment();
  enableOwnerAttentionTrace(t);
  const state = {
    ...managedState("pending-inventory", REQUEST_ID),
    lastActivityAt: Date.now(),
  };
  const mailbox = agentMailboxPath(WORKSPACE, state.agentLabel);
  writeAgentState(mailbox, state);
  let inventoryCalls = 0;
  let resolveList!: () => void;
  let rejectInventory = false;
  let holdInventory = false;
  const branch: unknown[] = [];
  const pending = new Promise<void>((resolve) => (resolveList = resolve));
  let sends = 0;
  const pi = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && isApiSnapshot(args)) {
        inventoryCalls++;
        if (rejectInventory) throw new Error("inventory unavailable");
        if (holdInventory) await pending;
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        const result = leadExec(state.agentLabel, "working", DEFAULT_PI_SESSION_ID)(command, args);
        const payload = JSON.parse(result.stdout);
        payload.result.agent.agent_status = "working";
        return { ...result, stdout: JSON.stringify(payload) };
      }
      return leadExec(state.agentLabel, "working", DEFAULT_PI_SESSION_ID)(command, args);
    },
    sendMessage: (message) => {
      sends++;
      branch.push(healthReceipt(message));
    },
  });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext(branch));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends, 0);
  writeAgentState(mailbox, { ...state, lastActivityAt: Date.now() - 11 * 60_000 });
  holdInventory = true;
  const before = inventoryCalls;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const initialInventoryCalls = inventoryCalls;
  assert.equal(initialInventoryCalls, before + 1, "the scanner reached the held inventory");
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  assert.equal(
    inventoryCalls,
    initialInventoryCalls,
    "the pending inventory remains the sole in-flight scan",
  );
  t.mock.timers.tick(30_000);
  assert.equal(
    inventoryCalls,
    initialInventoryCalls,
    "the pending inventory remains the sole in-flight scan",
  );
  holdInventory = false;
  resolveList();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
  assert.equal(sends, 1);
  const failures = () =>
    pi.entries.filter(
      (entry: any) =>
        entry.customType === "pi_herdsman_cleanup_error" &&
        /inventory unavailable/.test(entry.data?.error),
    );
  const scan = async () => {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  rejectInventory = true;
  await scan();
  await scan();
  assert.equal(failures().length, 1, "the same persistent failure is reported once");
  assert.equal(sends, 1, "failed observation never authorizes fresh guidance");
  rejectInventory = false;
  await scan();
  rejectInventory = true;
  await scan();
  assert.equal(failures().length, 2, "a successful observation resets deduplication");
  rejectInventory = false;
  writeFileSync(join(mailbox, "state.json"), "not readable as state");
  await scan();
  resetAgentMailbox(mailbox);
  await scan();
  const directory = join(herdsmanDataRoot(), "attention-traces");
  const [file] = readdirSync(directory);
  assert.ok(file);
  const trace = readFileSync(join(directory, file), "utf8");
  const events = trace
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const paired = (entry: { scanId: number }) =>
    events.some(
      ({ event, outcome, scanId }) =>
        event === "scan_run" && outcome === "start" && scanId === entry.scanId,
    );
  const errors = events.filter(
    ({ event, outcome }) => event === "scan_run" && outcome === "inventory_error",
  );
  assert.equal(errors.length, 3);
  assert.ok(errors.every(paired));
  for (const outcome of ["no_owned_active_target", "mailbox_issues"])
    assert.ok(
      events.some(
        (entry) => entry.event === "scan_run" && entry.outcome === outcome && paired(entry),
      ),
    );
  assert.ok(
    events.some(
      (entry) =>
        entry.event === "scan" &&
        entry.outcome === "not_stale" &&
        entry.runId === state.runId &&
        paired(entry),
    ),
  );
  assert.doesNotMatch(trace, /inventory unavailable|pending-inventory|not readable as state/);
  pi.events.get("session_shutdown")?.[0]();
});

test("stale scanner records per-Agent rejections after exhausting scan-run quota", async (t) => {
  setLeadEnvironment();
  enableOwnerAttentionTrace(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const assignmentId = randomUUID();
  const state = managedState("scan-quota-agent", assignmentId);
  const mailbox = agentMailboxPath(WORKSPACE, state.agentLabel);
  const context = fakeContext();
  const pi = fakePi();
  registerExtension!(pi.pi as never);
  t.after(() => {
    pi.events.get("session_shutdown")?.[0]();
    resetAgentMailbox(mailbox);
  });
  await pi.events.get("session_start")![0](undefined, context);
  for (let i = 0; i < 128; i++) {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const directory = join(herdsmanDataRoot(), "attention-traces");
  const [file] = readdirSync(directory);
  assert.ok(file);
  const records = () =>
    readFileSync(join(directory, file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const scanRuns = () => records().filter(({ event }) => event === "scan_run");
  assert.equal(scanRuns().length, 256, "scan-run budget is exhausted");

  writeAgentState(mailbox, state);
  context.hasUI = true;
  context.isIdle = () => false;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  const rejection = records().find(
    ({ event, outcome, assignmentId: id }) =>
      event === "scan" && outcome === "owner_busy" && id === assignmentId,
  );
  assert.ok(rejection, "an independently budgeted Agent rejection is still recorded");
  assert.equal(rejection.runId, state.runId);
  assert.equal(rejection.scanId, undefined);
  assert.equal(scanRuns().length, 256, "the scan-run budget stays bounded");
  assert.equal(pi.sent.length, 0, "busy scans still cannot deliver attention");
});

test("stale scanner shutdown invalidates old inventory generation", async (t) => {
  setLeadEnvironment();
  const state = {
    ...managedState("generation-agent", REQUEST_ID),
    lastActivityAt: Date.now() - 11 * 60_000,
  };
  writeAgentState(agentMailboxPath(WORKSPACE, state.agentLabel), state);
  let resolveOld!: () => void;
  const oldInventory = new Promise<void>((resolve) => (resolveOld = resolve));
  let listCalls = 0;
  const sends: unknown[] = [];
  const pi = fakePi({
    exec: async (command, args) => {
      if (command === "herdr" && args[0] === "agent" && args[1] === "list") {
        listCalls++;
        if (listCalls === 2) {
          await oldInventory;
          return {
            stdout: JSON.stringify({
              id: AGENT_ID,
              result: JSON.parse(listResponse(state.agentLabel, "working")),
            }),
            stderr: "",
            code: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: JSON.parse(listResponse(state.agentLabel, "working")),
          }),
          stderr: "",
          code: 0,
        };
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") {
        const result = leadExec(state.agentLabel, "working", DEFAULT_PI_SESSION_ID)(command, args);
        const payload = JSON.parse(result.stdout);
        payload.result.agent.agent_status = "working";
        return { ...result, stdout: JSON.stringify(payload) };
      }
      return leadExec(state.agentLabel, "working", DEFAULT_PI_SESSION_ID)(command, args);
    },
    sendMessage: (message) => {
      sends.push(message);
    },
  });
  registerExtension!(pi.pi as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await Promise.resolve();
  t.mock.timers.tick(30_000);
  await Promise.resolve();
  pi.events.get("session_shutdown")?.[0]();
  resolveOld();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(sends.length, 0);
  await pi.events.get("session_start")![0](undefined, fakeContext());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends.length, 1, "a new generation scans independently");
  pi.events.get("session_shutdown")?.[0]();
});

test("list derives inactivity without changing public state", async () => {
  setLeadEnvironment();
  const now = Date.now();
  const cases = [
    { label: "old-working", status: "working" as const, at: now - 600_000 },
    { label: "assistant-working", status: "working" as const, at: now - 120_000 },
    { label: "assistant-awaiting-owner", status: "working" as const, at: now - 600_000 },
    { label: "tool-working", status: "working" as const, at: now - 120_000 },
    { label: "fresh-working", status: "working" as const, at: now - 1_000 },
    { label: "missing-working", status: "working" as const },
    { label: "future-working", status: "working" as const, at: now + 1_000 },
  ];
  for (const item of cases) {
    const identity = recoveryIdentity(item.label);
    identity.piSessionId = randomUUID();
    const state = managedState(item.label, REQUEST_ID, identity);
    if (item.at !== undefined) state.lastActivityAt = item.at;
    if (item.label.startsWith("assistant-")) state.activityPhase = "assistant";
    const mailbox = agentMailboxPath(WORKSPACE, item.label);
    if (item.label === "assistant-awaiting-owner") {
      state.pendingAskId = randomUUID();
      writeAsk(mailbox, {
        version: 5,
        askId: state.pendingAskId,
        requestId: REQUEST_ID,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        piSessionId: state.piSessionId,
        createdAt: now,
        question: "Can this assignment proceed?",
      });
    }
    writeAgentState(mailbox, state);
  }
  const pi = fakePi({
    exec: (command, args) => {
      if (command === "herdr" && args[0] === "api" && args[1] === "snapshot") {
        const agents = cases.map((item) => {
          const state = readAgentState(agentMailboxPath(WORKSPACE, item.label))!;
          const identity = recoveryIdentity(item.label);
          identity.paneId = state.paneId;
          identity.piSessionId = state.piSessionId;
          return {
            ...JSON.parse(listResponse(item.label, item.status, state.piSessionId, identity))
              .agents[0],
            agent_session: {
              source: "herdr:pi",
              agent: "pi",
              kind: "id",
              value: state.piSessionId,
            },
            workspace_id: state.workspaceId,
            pane_id: state.paneId,
            cwd: state.cwd,
          };
        });
        return {
          stdout: JSON.stringify({
            id: AGENT_ID,
            result: {
              snapshot: {
                workspaces: [],
                agents,
                panes: agents.map((agent) => ({
                  pane_id: agent.pane_id,
                  workspace_id: agent.workspace_id,
                  cwd: agent.cwd,
                  agent_session: agent.agent_session,
                })),
              },
            },
          }),
          stderr: "",
          code: 0,
        };
      }
      return leadExec("old-working", "working", DEFAULT_PI_SESSION_ID)(command, args);
    },
  });
  registerExtension!(pi.pi as never);
  const result = await agentTool(pi, "list").execute("id", {}, undefined, undefined, fakeContext());
  const agents = result.details.agents as any[];
  assert.equal(agents.find((agent) => agent.agent === "old-working")?.stale, true);
  assert.equal(agents.find((agent) => agent.agent === "old-working")?.state, "working");
  assert.ok(agents.find((agent) => agent.agent === "old-working")?.inactive_ms >= 600_000);
  assert.equal(
    typeof agents.find((agent) => agent.agent === "old-working")?.last_activity_at,
    "number",
  );
  const assistant = agents.find((agent) => agent.agent === "assistant-working");
  assert.equal(assistant?.stale, true);
  assert.equal(assistant?.activity_phase, "assistant");
  assert.equal(
    agents.find((agent) => agent.agent === "assistant-awaiting-owner")?.state,
    "working",
  );
  for (const label of [
    "assistant-awaiting-owner",
    "tool-working",
    "fresh-working",
    "missing-working",
    "future-working",
  ]) {
    assert.equal(agents.find((agent) => agent.agent === label)?.stale, undefined);
    const agent = agents.find((candidate) => candidate.agent === label);
    if (label === "missing-working") assert.equal(agent?.last_activity_at, undefined);
    else assert.equal(typeof agent?.last_activity_at, "number");
    assert.equal(agent?.inactive_ms, undefined);
  }
  pi.events.get("session_shutdown")?.[0]();
});
