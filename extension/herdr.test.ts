import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type Socket } from "node:net";
import nodeTest, { type TestContext, type TestOptions } from "node:test";
import { dirname, join, toNamespacedPath } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sameCwd, sameDirectory } from "./directory-identity.ts";
import { gitManagerRepositoryScope } from "./git.ts";
import {
  HerdrStartFailure,
  herdrAgentAlias,
  listHerdrAgents,
  listAllHerdrAgents,
  awaitCoordinatorRegistration,
  herdrSessionSnapshot,
  coordinatorLaunchPaneAbsent,
  worktreeGroupScope,
  worktreeGroupScopeFromTopology,
  localRepositoryScope,
  watchHerdrLifecycle,
  leadMetadataArgs,
  reportLeadMetadata,
  inspectHerdrAgent,
  runHerdr,
  sameShellProcessOwner,
  sameRunningProcessOwner,
  terminalOccupierSurvived,
  stopHerdrAgentPreservingPane,
  closeHerdrPane,
  closeRetainedHerdrPane,
  verifyRetainedHerdrPane,
  rollbackHerdrStart,
  requireHerdrPiIntegration,
  startHerdrAgent,
  startHerdrAgentInPane,
  prepareHerdrManagerPane,
  startHerdrCoordinatorInPane,
  startHerdrManagerInPane,
  matchesExpectedSession,
  readAssignmentSessionCheckout,
  sameObservedSessionPath,
  sessionIdentity,
  herdrSessionId,
  supervisedSessionFile,
  STARTUP_TIMEOUT_MAX,
  STARTUP_TIMEOUT_MIN,
  startupTimeoutBudget,
  structuredTopologyEnvironment,
  type HerdrStartPlacement,
  type RemovedHerdrWorktree,
} from "./herdr.ts";
import { readPiSessionHeaderId } from "./pi-session-identity.ts";
import { claimProcessLock } from "./lock.ts";
import { runtimeBuild } from "./compatibility.ts";
import { OperationError } from "./errors.ts";
import { herdsmanTempRoot } from "./storage.ts";

nodeTest("Coordinator registration only retries positive incomplete evidence", async (t) => {
  const target = { paneId: "pane", tabId: "tab", workspaceId: "workspace", piSessionId: "session" };
  const agent = {
    pane_id: target.paneId,
    tab_id: target.tabId,
    workspace_id: target.workspaceId,
    agent: "pi",
    agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: target.piSessionId },
  };
  const elsewhere = { ...agent, pane_id: "other-pane" };
  const unbound = { ...agent, agent_session: null };
  const competing = { ...agent, agent_session: { ...agent.agent_session, value: "different" } };
  const response = (result: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result }),
    stderr: "",
  });
  for (const [scenario, inventory, lookup, outcome, calls, freshInventory] of [
    [
      "healthy with optional alias placement",
      [agent],
      { agent: { agent_session: agent.agent_session } },
      "verified",
      ["list", "get"],
    ],
    ["duplicate expected session", [agent, elsewhere], { agent }, "conflict", ["list"]],
    ["session elsewhere and unbound here", [elsewhere, unbound], { agent }, "conflict", ["list"]],
    ["competing pane occupant", [agent, competing], { agent }, "conflict", ["list"]],
    ["wrong alias", [agent], { agent: competing }, "conflict", ["list", "get"]],
    [
      "binds between list and lookup",
      [unbound],
      { agent },
      "verified",
      ["list", "get", "list", "get"],
      [agent],
    ],
    [
      "binding still requires a unique fresh inventory",
      [unbound],
      { agent },
      "conflict",
      ["list", "get", "list"],
      [agent, elsewhere],
    ],
    [
      "wrong bound alias after unbound list",
      [unbound],
      { agent: competing },
      "conflict",
      ["list", "get"],
    ],
    [
      "unbound alias in conflicting tab",
      [agent],
      { agent: { ...unbound, tab_id: "other-tab" } },
      "conflict",
      ["list", "get"],
    ],
    [
      "non-null malformed binding",
      [{ ...agent, agent_session: {} }],
      { agent },
      "conflict",
      ["list"],
    ],
    ["malformed inventory row", [{}], { agent }, "unavailable", ["list"]],
    ["malformed inventory envelope", null, { agent }, "unavailable", ["list"]],
    ["malformed JSON", undefined, { agent }, "unavailable", ["list"]],
    ["failed alias lookup", [unbound], null, "unavailable", ["list", "get"]],
    ["malformed alias lookup", [unbound], {}, "unavailable", ["list", "get"]],
  ] as const) {
    await t.test(scenario, async () => {
      const observed: string[] = [];
      const pi = {
        async exec(_command: string, args: string[]) {
          observed.push(args[1]);
          if (observed.length > calls.length)
            return response(args[1] === "list" ? { agents: [agent] } : { agent });
          if (args[1] === "list")
            return inventory === undefined
              ? { code: 0, stdout: "{", stderr: "" }
              : response({ agents: observed.length > 1 ? freshInventory : inventory });
          return lookup === null
            ? { code: 1, stdout: "", stderr: "unavailable" }
            : response(lookup);
        },
      };
      const registration = awaitCoordinatorRegistration(
        pi as any,
        { cwd: "/tmp" } as any,
        target,
        new AbortController().signal,
        () => true,
      );
      if (outcome === "verified" && !freshInventory) {
        // The healthy mock has no I/O delay; admission must not add a timer.
        const first = await Promise.race([
          registration,
          new Promise((resolve) => setImmediate(() => resolve("next turn"))),
        ]);
        assert.equal(first, "verified");
      }
      assert.equal(await registration, outcome);
      assert.deepEqual(observed, calls);
    });
  }

  for (const scenario of ["late lookup", "abort during lookup"] as const) {
    await t.test(scenario, async (t) => {
      let now = 0;
      t.mock.method(performance, "now", () => now);
      const abort = new AbortController();
      const budgets: number[] = [];
      const pi = {
        async exec(
          _command: string,
          args: string[],
          opts: { timeout: number; signal: AbortSignal },
        ) {
          assert.equal(opts.signal, abort.signal);
          budgets.push(opts.timeout);
          if (args[1] === "list") {
            now += 1_250;
            return response({ agents: [agent] });
          }
          if (scenario === "late lookup") now += 750;
          else abort.abort();
          return response({ agent });
        },
      };
      const registration = awaitCoordinatorRegistration(
        pi as any,
        { cwd: "/tmp" } as any,
        target,
        abort.signal,
        () => true,
      );
      if (scenario === "late lookup") assert.equal(await registration, "timeout");
      else await assert.rejects(registration, { name: "AbortError" });
      assert.deepEqual(budgets, [2_000, 750]);
    });
  }
});

const TEST_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-herdsman profile-"));
const TEST_INTEGRATION_PATH = join(TEST_AGENT_DIR, "extensions", "herdr-agent-state.ts");
mkdirSync(dirname(TEST_INTEGRATION_PATH));
writeFileSync(TEST_INTEGRATION_PATH, "export default function () {}\n");
nodeTest.after(() => rmSync(TEST_AGENT_DIR, { recursive: true, force: true }));

// Settlement-negative fixtures must exercise the 30-second deadline without
// spending 30 seconds in wall-clock polling. Advance only this test's clock.
let advanceHerdrTestClock: ((milliseconds: number) => void) | undefined;
type HerdrTest = {
  (name: string, fn: (context: TestContext) => void | Promise<void>): Promise<void>;
  (
    name: string,
    options: TestOptions,
    fn: (context: TestContext) => void | Promise<void>,
  ): Promise<void>;
};
const test: HerdrTest = (name: string, ...args: any[]) => {
  const fn = args.at(-1);
  const options = args.length > 1 ? args[0] : undefined;
  return nodeTest(name, ...(options ? [options] : []), async (context: TestContext) => {
    if (!/^(preserving stop|.*rollback)/i.test(name)) return fn(context);
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => (now += 500);
    advanceHerdrTestClock = (milliseconds) => {
      now += milliseconds;
    };
    try {
      return await fn(context);
    } finally {
      advanceHerdrTestClock = undefined;
      Date.now = originalNow;
    }
  });
};

test("Core Manager repository scope requires the admitted primary checkout and returns canonical authority identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "core-manager-scope-"));
  const checkout = join(root, "repo");
  let gitDir = join(checkout, ".git");
  mkdirSync(gitDir, { recursive: true });
  let commonDir = gitDir;
  const pi = {
    async exec(_command: string, args: string[]) {
      const argument = args.at(-1);
      const stdout =
        argument === "--show-toplevel" ? checkout : argument === "--git-dir" ? gitDir : commonDir;
      return { code: 0, stdout: `${stdout}\n`, stderr: "" };
    },
  } as any;
  try {
    const primary = await gitManagerRepositoryScope(pi, checkout);
    assert.equal(primary.isPrimary, true);
    assert.equal(primary.repoKey, primary.canonicalRepoKey);
    assert.equal(primary.checkoutPath, realpathSync.native(checkout));
    commonDir = join(root, "other.git");
    mkdirSync(commonDir);
    await assert.rejects(gitManagerRepositoryScope(pi, checkout), /primary checkout/);
    commonDir = gitDir;
    const changedAuthority = join(root, "changed.git");
    mkdirSync(changedAuthority);
    gitDir = changedAuthority;
    commonDir = changedAuthority;
    const changed = await gitManagerRepositoryScope(pi, checkout);
    assert.notEqual(changed.canonicalRepoKey, primary.canonicalRepoKey);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Herdr Pi integration preflight observes filesystem changes", (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-herdsman-preflight-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const path = join(agentDir, "extensions", "herdr-agent-state.ts");
  const missing = (failure: unknown) => {
    assert.ok(failure instanceof OperationError);
    assert.equal(failure.detail.category, "invalid_request");
    assert.equal(failure.detail.operation, "preflight");
    assert.equal(failure.detail.rollbackOccurred, false);
    assert.equal(failure.detail.retryAttempted, false);
    assert.ok(failure.message.includes(path));
    const nextAction = failure.detail.nextAction;
    assert.ok(nextAction);
    assert.ok(nextAction.includes("herdr integration install pi"));
    assert.ok(nextAction.includes(`PI_CODING_AGENT_DIR set to ${agentDir}`));
    assert.ok(failure.message.includes(nextAction));
    return true;
  };
  assert.throws(() => requireHerdrPiIntegration(agentDir), missing);
  mkdirSync(path, { recursive: true });
  assert.throws(() => requireHerdrPiIntegration(agentDir), /not a regular file/);
  rmSync(path, { recursive: true });
  writeFileSync(path, "");
  assert.equal(requireHerdrPiIntegration(agentDir), path);
  unlinkSync(path);
  assert.throws(() => requireHerdrPiIntegration(agentDir), missing);

  const target = join(agentDir, "installed.ts");
  writeFileSync(target, "");
  symlinkSync(target, path, "file");
  assert.equal(requireHerdrPiIntegration(agentDir), path);
  unlinkSync(target);
  assert.throws(() => requireHerdrPiIntegration(agentDir), missing);
});

test("Herdr Pi integration preflight preserves read-access failures", (t) => {
  t.mock.method(fs, "accessSync", (path: string, mode: number) => {
    assert.equal(path, TEST_INTEGRATION_PATH);
    assert.equal(mode, fs.constants.R_OK);
    throw new Error("EACCES: injected read-access failure");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => requireHerdrPiIntegration(TEST_AGENT_DIR),
      (failure) => {
        assert.ok(failure instanceof OperationError);
        assert.equal(failure.detail.category, "invalid_request");
        assert.equal(failure.detail.operation, "preflight");
        assert.match(failure.message, /EACCES: injected read-access failure/);
        return true;
      },
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("both launchers reject a missing Herdr Pi integration before startup", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-herdsman-preflight-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const previousWorkspace = process.env.HERDR_WORKSPACE_ID;
  process.env.HERDR_WORKSPACE_ID = "preflight-workspace";
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.HERDR_WORKSPACE_ID;
    else process.env.HERDR_WORKSPACE_ID = previousWorkspace;
  });
  const exec = t.mock.fn();
  const pi = { exec } as any;
  const ctx = { cwd: agentDir } as any;
  const options = {
    agentDir,
    cwd: agentDir,
    label: "agent",
    runId: "run-id",
    // Reaching the lifecycle lock first would throw the abort reason.
    signal: AbortSignal.abort(),
  };
  await assert.rejects(
    startHerdrAgent(pi, ctx, {
      ...options,
      placement: { kind: "tab", label: "agents" },
    }),
    /Required Herdr Pi integration is missing/,
  );
  await assert.rejects(
    startHerdrAgentInPane(pi, ctx, {
      ...options,
      primaryWorkspaceId: "preflight-workspace",
      workspaceId: "preflight-workspace",
      tabId: "tab",
      paneId: "pane",
    }),
    /Required Herdr Pi integration is missing/,
  );
  assert.equal(exec.mock.callCount(), 0);
});

test("nested topology keeps the Herdr workspace authoritative", () => {
  assert.deepEqual(
    structuredTopologyEnvironment("live-workspace", [
      "PI_HERDSMAN_WORKSPACE_ID=stale-workspace",
      "HERDR_SOCKET_PATH=stale-socket",
      "HERDR_ENV=stale-env",
      "HERDR_WORKSPACE_ID=stale-herdr-workspace",
      "HERDR_TAB_ID=stale-tab",
      "HERDR_PANE_ID=stale-pane",
      "PI_HERDSMAN_LABEL=task20_nested",
    ]),
    ["PI_HERDSMAN_LABEL=task20_nested", "PI_HERDSMAN_WORKSPACE_ID=live-workspace"],
  );

  const env = structuredTopologyEnvironment("workspace", [
    "PI_HERDSMAN_OWNER_SESSION_ID=implementer-session",
    "PI_SUBAGENT_CHILD=stale",
    "PI_SUBAGENT_PARENT_SESSION=lead-session",
    "PI_SUBAGENT_PARENT_SESSION=stale-parent",
    "EXTRA=value",
  ]);
  assert.ok(env.includes("PI_SUBAGENT_CHILD=1"));
  assert.ok(env.includes("PI_SUBAGENT_PARENT_SESSION=lead-session"));
  assert.ok(!env.includes("PI_SUBAGENT_CHILD=stale"));
  assert.ok(!env.includes("PI_SUBAGENT_PARENT_SESSION=stale-parent"));
  assert.ok(env.includes("EXTRA=value"));
  assert.ok(env.includes("PI_HERDSMAN_OWNER_SESSION_ID=implementer-session"));

  assert.deepEqual(
    structuredTopologyEnvironment("workspace", ["PI_HERDSMAN_OWNER_SESSION_ID=owner-session"]),
    [
      "PI_HERDSMAN_OWNER_SESSION_ID=owner-session",
      "PI_SUBAGENT_CHILD=1",
      "PI_SUBAGENT_PARENT_SESSION=owner-session",
      "PI_HERDSMAN_WORKSPACE_ID=workspace",
    ],
  );
});

test("nested topology forwards the controller agent directory when configured", () => {
  assert.ok(
    structuredTopologyEnvironment("workspace", [
      "PI_CODING_AGENT_DIR=/controller/agent-data",
      "PI_HERDSMAN_OWNER_SESSION_ID=owner-session",
    ]).includes("PI_CODING_AGENT_DIR=/controller/agent-data"),
  );
  assert.ok(
    !structuredTopologyEnvironment("workspace", [
      "PI_HERDSMAN_OWNER_SESSION_ID=owner-session",
    ]).some((assignment) => assignment.startsWith("PI_CODING_AGENT_DIR=")),
  );
});

test("lists all Herdr agents without changing the current-workspace view", async () => {
  const pi = {
    exec: async () => ({
      code: 0,
      stdout: JSON.stringify({
        id: 1,
        result: {
          agents: [
            { pane_id: "one", workspace_id: "workspace-one" },
            { pane_id: "two", workspace_id: "workspace-two" },
          ],
        },
      }),
      stderr: "",
    }),
  } as any;
  const all = await listAllHerdrAgents(pi, { cwd: "/tmp" } as any);
  assert.equal(all.agents.length, 2);
  const environment = globalThis.process.env;
  const previous = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-two";
  try {
    assert.deepEqual((await listHerdrAgents(pi, { cwd: "/tmp" } as any)).agents, [
      { pane_id: "two", workspace_id: "workspace-two" },
    ]);
  } finally {
    if (previous === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previous;
  }
});

test("Coordinator pane absence requires ruling out the same Pi session at other paths", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coordinator-absence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = {
    workspaceId: "old-workspace",
    paneId: "old-pane",
    sessionId: randomUUID(),
  };
  const target = { ...identity, sessionFile: join(dir, "exact.jsonl") };
  const header = (id: string) => JSON.stringify({ type: "session", id }) + "\n";
  writeFileSync(target.sessionFile, header(target.sessionId));
  const observedPath = join(dir, "other.jsonl");
  const otherId = randomUUID();
  for (const [name, content, absent] of [
    ["copied UUID", header(target.sessionId), false],
    ["different UUID", header(otherId), true],
    ["empty header", "", false],
    ["invalid header", "not JSON", false],
    ["missing file", undefined, false],
  ] as const) {
    await t.test(name, async () => {
      if (content === undefined) unlinkSync(observedPath);
      else writeFileSync(observedPath, content);
      const agent_session = { source: "herdr:pi", agent: "pi", kind: "path", value: observedPath };
      const pi = {
        exec: async (_command: string, args: string[]) => {
          if (args.join(" ") === "pane process-info --pane old-pane")
            return {
              code: 1,
              stdout: "",
              stderr: JSON.stringify({
                error: { code: "pane_not_found", message: "Pane is absent" },
              }),
            };
          assert.deepEqual(args, ["api", "snapshot"]);
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: 1,
              result: {
                snapshot: {
                  panes: [{ pane_id: "other-pane", agent_session }],
                  agents: [],
                  workspaces: [],
                },
              },
            }),
          };
        },
      } as any;
      assert.equal(
        matchesExpectedSession(agent_session, { id: target.sessionId, path: target.sessionFile }),
        false,
      );
      assert.equal(await coordinatorLaunchPaneAbsent(pi, { cwd: dir } as any, target), absent);
      assert.equal(await coordinatorLaunchPaneAbsent(pi, { cwd: dir } as any, identity), absent);
    });
  }
});

test("list agents fails closed when the native agents array is absent", async () => {
  for (const result of [{}, { agents: null }, { agents: {} }]) {
    const pi = {
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify({ id: 1, result }),
        stderr: "",
      }),
    } as any;
    await assert.rejects(
      listAllHerdrAgents(pi, { cwd: "/tmp" } as any),
      /agent list ownership proof is unavailable/,
    );
  }
});

test("session snapshot accepts only coherent pane, agent, and workspace inventories", async () => {
  for (const snapshot of [
    {
      panes: [{ pane_id: "pane" }],
      agents: [{ name: "agent" }],
      workspaces: [{ workspace_id: "workspace" }],
    },
  ]) {
    const pi = {
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify({ id: 1, result: { snapshot } }),
        stderr: "",
      }),
    } as any;
    assert.deepEqual(await herdrSessionSnapshot(pi, { cwd: "/tmp" } as any), snapshot);
  }
  for (const snapshot of [
    {},
    { panes: [], workspaces: [], agents: null },
    { panes: {}, agents: [] },
    { panes: [], agents: [], workspaces: null },
  ]) {
    const pi = {
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify({ id: 1, result: { snapshot } }),
        stderr: "",
      }),
    } as any;
    await assert.rejects(
      herdrSessionSnapshot(pi, { cwd: "/tmp" } as any),
      /session inventory is unavailable/,
    );
  }
});

test("retained pane proof requires coherent original terminal and complete settled shell", async () => {
  const target = {
    workspaceId: "workspace-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    launchShellPid: 10,
    cwd: "/tmp",
    alias: "agent-run",
    session: { id: "session-1" },
  };
  const session = {
    source: "herdr:pi",
    agent: "pi",
    kind: "id",
    value: "session-1",
  };
  const pane = {
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    terminal_id: "terminal-1",
    cwd: "/tmp",
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const prove = async (
    paneValue: Record<string, unknown>,
    process: unknown,
    agents: unknown[] = [],
    otherPanes: unknown[] = [],
  ) => {
    let inventoryCount = 0;
    const pi = {
      exec: async (_command: string, args: string[]) => {
        if (args[0] === "api" && args[1] === "snapshot") {
          inventoryCount++;
          return response({
            snapshot: {
              panes: [paneValue, ...otherPanes],
              agents,
              workspaces: [{ workspace_id: "workspace-1" }],
            },
          });
        }
        if (args[0] === "pane" && args[1] === "process-info")
          return response({ process_info: process });
        throw new Error("unexpected Herdr call: " + args.join(" "));
      },
    } as any;
    return {
      result: await verifyRetainedHerdrPane(pi, { cwd: "/tmp" } as any, target),
      inventoryCount,
    };
  };

  assert.deepEqual(await prove(pane, shell), {
    result: true,
    inventoryCount: 2,
  });
  assert.equal(
    (await prove(pane, shell, [{ pane_id: "unrelated-pane", workspace_id: "unrelated-workspace" }]))
      .result,
    true,
    "an unrelated Agent without optional name metadata does not block proof",
  );
  assert.equal((await prove({ ...pane, terminal_id: "replacement" }, shell)).result, false);
  assert.equal((await prove(pane, { ...shell, shell_pid: 11 })).result, false);
  assert.equal(
    (
      await prove(pane, {
        pane_id: "pane-1",
        shell_pid: 10,
        foreground_process_group_id: 10,
      })
    ).result,
    false,
    "incomplete foreground observation is not an empty shell",
  );
  assert.equal(
    (await prove(pane, shell, [{ name: "replacement", pane_id: "pane-1", agent_session: session }]))
      .result,
    false,
    "competing pane registration is rejected",
  );
  assert.equal(
    (
      await prove(pane, shell, [
        { name: "elsewhere", pane_id: "other-pane", agent_session: session },
      ])
    ).result,
    false,
    "matching session registered elsewhere is rejected",
  );
  assert.equal(
    (
      await prove(
        pane,
        shell,
        [],
        [
          {
            pane_id: "other-pane",
            workspace_id: "workspace-1",
            terminal_id: "other-terminal",
            cwd: "/tmp",
            agent_session: session,
          },
        ],
      )
    ).result,
    false,
    "matching session evidence on another pane is rejected without an agent registration",
  );
});

test("retained pane proof ignores unrelated inventory changes between observations", async () => {
  const target = {
    workspaceId: "workspace-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    launchShellPid: 10,
    cwd: "/tmp",
    alias: "agent-run",
    session: { id: "session-1" },
  };
  const pane = {
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    terminal_id: "terminal-1",
    cwd: "/tmp",
    focused: true,
    revision: 1,
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  let observation = 0;
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "api" && args[1] === "snapshot") {
        observation++;
        return response({
          snapshot: {
            panes: [
              {
                ...pane,
                ...(observation === 2 ? { focused: false, revision: 2 } : {}),
              },
              ...(observation === 2
                ? [
                    {
                      pane_id: "unrelated-pane",
                      workspace_id: "unrelated-workspace",
                      terminal_id: "unrelated-terminal",
                      cwd: "/other",
                      focused: true,
                      revision: 5,
                    },
                  ]
                : []),
            ],
            agents:
              observation === 2
                ? [
                    {
                      pane_id: "unrelated-pane",
                      workspace_id: "unrelated-workspace",
                      status: "idle",
                      revision: 7,
                    },
                  ]
                : [],
            workspaces: [
              { workspace_id: "workspace-1", revision: observation },
              ...(observation === 2 ? [{ workspace_id: "unrelated-workspace", revision: 3 }] : []),
            ],
            focused_pane_id: observation === 1 ? "pane-1" : "unrelated-pane",
            revision: observation,
          },
        });
      }
      if (args[0] === "pane" && args[1] === "process-info")
        return response({ process_info: shell });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  assert.equal(
    await verifyRetainedHerdrPane(pi, { cwd: "/tmp" } as any, target),
    true,
    "unrelated pane, Agent, workspace, focus, and revision changes are ignored",
  );
  assert.equal(observation, 2);
});

test("retained pane close revalidates and verifies exact pane disappearance", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const target = {
    workspaceId: "workspace-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    launchShellPid: 10,
    cwd: "/tmp",
    alias: "agent-run",
    session: { id: "session-1" },
  };
  const pane = {
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    terminal_id: "terminal-1",
    cwd: "/tmp",
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const calls: string[][] = [];
  let closed = false;
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "snapshot")
        return response({
          snapshot: {
            panes: closed ? [] : [pane],
            agents: [],
            workspaces: [{ workspace_id: "workspace-1" }],
          },
        });
      if (args[0] === "pane" && args[1] === "process-info")
        return response({ process_info: shell });
      if (args[0] === "pane" && args[1] === "close") {
        assert.deepEqual(args, ["pane", "close", "pane-1"]);
        closed = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "agent" && args[1] === "list") return response({ agents: [] });
      if (args[0] === "pane" && args[1] === "list") return response({ panes: [] });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    await closeRetainedHerdrPane(pi, { cwd: "/tmp" } as any, target);
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(closed, true);
  assert.equal(
    calls.filter((args) => args[0] === "api" && args[1] === "snapshot").length,
    2,
    "the locked close proof uses two coherent observations",
  );
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "send-keys"),
    false,
  );
});

test("retained pane close refuses a replacement terminal without destructive action", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const target = {
    workspaceId: "workspace-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    launchShellPid: 10,
    cwd: "/tmp",
    alias: "agent-run",
    session: { id: "session-1" },
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const calls: string[][] = [];
  try {
    await assert.rejects(
      closeRetainedHerdrPane(
        {
          exec: async (_command: string, args: string[]) => {
            calls.push(args);
            if (args[0] === "api" && args[1] === "snapshot")
              return response({
                snapshot: {
                  panes: [
                    {
                      pane_id: "pane-1",
                      workspace_id: "workspace-1",
                      terminal_id: "replacement-terminal",
                      cwd: "/tmp",
                    },
                  ],
                  agents: [],
                  workspaces: [],
                },
              });
            throw new Error("unexpected Herdr call: " + args.join(" "));
          },
        } as any,
        { cwd: "/tmp" } as any,
        target,
      ),
      /ownership is unproven/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    false,
  );
});

test("retained pane session evidence on an unregistered pane blocks proof and close", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const target = {
    workspaceId: "workspace-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    launchShellPid: 10,
    cwd: "/tmp",
    alias: "agent-run",
    session: { id: "session-1" },
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const calls: string[][] = [];
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "snapshot")
        return response({
          snapshot: {
            panes: [
              {
                pane_id: "pane-1",
                workspace_id: "workspace-1",
                terminal_id: "terminal-1",
                cwd: "/tmp",
              },
              {
                pane_id: "other-pane",
                workspace_id: "workspace-1",
                terminal_id: "other-terminal",
                cwd: "/tmp",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session-1",
                },
              },
            ],
            agents: [],
            workspaces: [{ workspace_id: "workspace-1" }],
          },
        });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    assert.equal(
      await verifyRetainedHerdrPane(pi, { cwd: "/tmp" } as any, target),
      false,
      "read-only proof rejects a matching session on another pane",
    );
    await assert.rejects(
      closeRetainedHerdrPane(pi, { cwd: "/tmp" } as any, target),
      /ownership is unproven/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    false,
    "session ambiguity must prevent physical closure",
  );
});

test("lifecycle watcher subscribes, reconciles, reconnects, and aborts", async (t) => {
  const socketPath =
    globalThis.process.platform === "win32"
      ? `\\\\.\\pipe\\pi-herdsman-${randomUUID()}`
      : join(tmpdir(), `pi-herdsman-${randomUUID()}.sock`);
  const server = createServer();
  const sockets = new Set<Socket>();
  let connections = 0;
  let request: any;
  const changes: {
    removed: RemovedHerdrWorktree | undefined;
    category: string | undefined;
  }[] = [];
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    connections++;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      request = JSON.parse(buffer.slice(0, newline));
      socket.write(
        JSON.stringify({
          id: request.id,
          result: { type: "subscription_started" },
        }) + "\n",
      );
      if (connections === 1) {
        socket.write(
          JSON.stringify({
            event: "pane_updated",
            data: { type: "pane_updated" },
          }) + "\n",
        );
        socket.write(
          JSON.stringify({
            id: request.id,
            error: {
              code: "events_lost",
              message:
                "event subscription fell behind retained history; resubscribe and resync with session.snapshot",
            },
          }) + "\n",
        );
        socket.end();
      } else {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const valid = {
          event: "worktree_removed",
          data: {
            type: "worktree_removed",
            workspace_id: "linked",
            workspace: {
              workspace_id: "linked",
              worktree: {
                repo_key: "repo-key",
                checkout_path: "/repo/worktree",
                is_linked_worktree: true,
              },
            },
            worktree: {
              path: "/repo/worktree",
              branch: "feat/example",
              is_linked_worktree: true,
            },
            forced: false,
          },
        };
        socket.write(
          [
            { event: "pane_updated", data: { type: "pane_updated" } },
            valid,
            {
              ...valid,
              data: { ...valid.data, workspace_id: "other" },
            },
            {
              ...valid,
              data: {
                ...valid.data,
                worktree: { ...valid.data.worktree, path: "/other/path" },
              },
            },
          ]
            .map((event) => JSON.stringify(event) + "\n")
            .join(""),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const controller = new AbortController();
  let ready!: () => void;
  let timeout!: ReturnType<typeof setTimeout>;
  const reconnected = new Promise<void>((resolve, reject) => {
    ready = resolve;
    timeout = setTimeout(() => reject(new Error("lifecycle watcher did not resubscribe")), 5_000);
    timeout.unref();
  });
  try {
    watchHerdrLifecycle(socketPath, controller.signal, (removed, category) => {
      changes.push({ removed, category });
      if (changes.length >= 6 && connections >= 2) ready();
    });
    await reconnected;
    assert.equal(request.method, "events.subscribe");
    assert.deepEqual(
      request.params.subscriptions.map((entry: any) => entry.type),
      [
        "workspace.created",
        "workspace.updated",
        "workspace.metadata_updated",
        "workspace.renamed",
        "pane.created",
        "pane.closed",
        "pane.exited",
        "pane.moved",
        "pane.updated",
        "pane.agent_detected",
        "pane.agent_status_changed",
        "tab.created",
        "tab.closed",
        "tab.renamed",
        "workspace.closed",
        "worktree.created",
        "worktree.opened",
        "worktree.removed",
      ],
    );
    assert.equal(connections, 2);
    assert.equal(changes.length, 6);
    assert.deepEqual(
      changes.map((change) => change.category),
      ["reconcile", "reconcile", "reconcile", "lifecycle", "lifecycle", "lifecycle"],
    );
    assert.equal(changes[0]?.removed, undefined);
    assert.equal(changes[1]?.removed, undefined);
    assert.equal(changes[2]?.removed, undefined);
    assert.deepEqual(changes[3]?.removed, {
      repoKey: "repo-key",
      branch: "feat/example",
    });
    assert.equal(changes[4]?.removed, undefined);
    assert.equal(changes[5]?.removed, undefined);
    t.mock.timers.tick(2_100);
    t.mock.timers.reset();
    assert.equal(changes.length, 6);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (globalThis.process.platform !== "win32") rmSync(socketPath, { force: true });
  }
});

test("lifecycle watcher coalesces presentation bursts and cancels on abort", async (t) => {
  const socketPath =
    globalThis.process.platform === "win32"
      ? `\\\\.\\pipe\\pi-herdsman-${randomUUID()}`
      : join(tmpdir(), `pi-herdsman-${randomUUID()}.sock`);
  const server = createServer();
  const sockets = new Set<Socket>();
  const controller = new AbortController();
  let client: Socket | undefined;
  const changes: string[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let presentationTimer: (() => void) | undefined;
  let activePresentationTimer: object | undefined;
  const clearedPresentationTimers = new Set<object>();
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
    if (delay !== undefined && delay > 1_000 && typeof handler === "function") {
      const timer = { unref() {} };
      activePresentationTimer = timer;
      presentationTimer = () => handler(...args);
      return timer as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout> | undefined) => {
    if (timer && timer === activePresentationTimer) {
      clearedPresentationTimers.add(timer);
      activePresentationTimer = undefined;
      presentationTimer = undefined;
      return;
    }
    originalClearTimeout(timer);
  }) as typeof clearTimeout;
  server.on("connection", (socket) => {
    client = socket;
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
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const send = (events: object[]) =>
    client!.write(events.map((event) => JSON.stringify(event) + "\n").join(""));
  const waitForTimer = async () => {
    for (let turn = 0; turn < 10 && !presentationTimer; turn++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(typeof presentationTimer, "function");
  };
  const firePresentationTimer = () => {
    const fire = presentationTimer;
    assert.equal(typeof fire, "function");
    presentationTimer = undefined;
    activePresentationTimer = undefined;
    fire!();
  };
  try {
    watchHerdrLifecycle(socketPath, controller.signal, (_removed, category) => {
      changes.push(category ?? "lifecycle");
    });
    await t.waitFor(() => assert.equal(changes.length, 1));
    send([{ event: "pane_closed", data: { type: "pane_closed" } }]);
    await t.waitFor(() => assert.equal(changes.length, 2));
    assert.deepEqual(changes, ["reconcile", "lifecycle"]);

    send([{ event: "pane_updated" }, { event: "pane_closed", data: { type: "pane_closed" } }]);
    await t.waitFor(() => assert.equal(changes.length, 3));
    assert.deepEqual(changes, ["reconcile", "lifecycle", "lifecycle"]);

    send([
      { event: "pane_updated" },
      { event: "workspace_metadata_updated" },
      { event: "pane_agent_status_changed" },
    ]);
    await waitForTimer();
    assert.equal(changes.length, 3, "presentation burst waits for its timer");
    firePresentationTimer();
    await t.waitFor(() => assert.equal(changes.length, 4));
    assert.deepEqual(changes, ["reconcile", "lifecycle", "lifecycle", "presentation"]);

    send([{ event: "pane_updated" }]);
    await waitForTimer();
    firePresentationTimer();
    await t.waitFor(() => assert.equal(changes.length, 5));
    assert.deepEqual(changes, [
      "reconcile",
      "lifecycle",
      "lifecycle",
      "presentation",
      "presentation",
    ]);

    send([{ event: "pane_updated" }]);
    await waitForTimer();
    const pendingBeforeLifecycle = activePresentationTimer;
    send([{ event: "pane_closed", data: { type: "pane_closed" } }]);
    await t.waitFor(() => assert.equal(changes.length, 6));
    assert.ok(pendingBeforeLifecycle);
    assert.ok(clearedPresentationTimers.has(pendingBeforeLifecycle));
    assert.equal(changes[5], "lifecycle", "lifecycle delivery is immediate");
    assert.equal(changes.length, 6, "lifecycle cancels pending presentation");

    send([{ event: "pane_updated" }]);
    await waitForTimer();
    const pendingBeforeAbort = activePresentationTimer;
    controller.abort();
    assert.ok(pendingBeforeAbort);
    assert.ok(clearedPresentationTimers.has(pendingBeforeAbort));
    assert.equal(changes.length, 6, "abort cancels pending presentation");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (globalThis.process.platform !== "win32") rmSync(socketPath, { force: true });
  }
});

test("lifecycle watcher reconciles once on unexpected disconnect", async (t) => {
  const socketPath =
    globalThis.process.platform === "win32"
      ? `\\\\.\\pipe\\pi-herdsman-${randomUUID()}`
      : join(tmpdir(), `pi-herdsman-${randomUUID()}.sock`);
  const server = createServer();
  const sockets = new Set<Socket>();
  const controller = new AbortController();
  const changes: string[] = [];
  let connections = 0;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const connection = ++connections;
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
      if (connection === 1) socket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    watchHerdrLifecycle(socketPath, controller.signal, (_removed, category) => {
      changes.push(category ?? "lifecycle");
    });
    await t.waitFor(() => assert.equal(changes.length, 3), { timeout: 5_000 });
    assert.equal(connections, 2);
    assert.deepEqual(changes, ["reconcile", "reconcile", "reconcile"]);
  } finally {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (globalThis.process.platform !== "win32") rmSync(socketPath, { force: true });
  }
});

test("lifecycle watcher retries protocol errors and ignores post-abort data", async () => {
  const socketPath =
    globalThis.process.platform === "win32"
      ? `\\\\.\\pipe\\pi-herdsman-${randomUUID()}`
      : join(tmpdir(), `pi-herdsman-${randomUUID()}.sock`);
  const server = createServer();
  const sockets = new Set<Socket>();
  const controller = new AbortController();
  let connections = 0;
  let secondConnection!: () => void;
  let secondClosed!: () => void;
  const reconnected = new Promise<void>((resolve) => {
    secondConnection = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    secondClosed = resolve;
  });
  let callbacks = 0;
  server.on("connection", (socket) => {
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (controller.signal.aborted && error.code === "ECONNRESET") return;
      throw error;
    });
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (connections === 2) secondClosed();
    });
    connections++;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      if (connections === 1) {
        socket.end(
          JSON.stringify({
            id: request.id,
            error: { code: "invalid_request", message: "rejected" },
          }) + "\n",
        );
      } else {
        secondConnection();
        socket.write(
          [
            {
              id: request.id,
              result: { type: "subscription_started" },
            },
            { event: "pane_updated", data: { type: "pane_updated" } },
          ]
            .map((message) => JSON.stringify(message) + "\n")
            .join(""),
        );
        controller.abort();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    watchHerdrLifecycle(socketPath, controller.signal, () => callbacks++);
    await reconnected;
    await closed;
    assert.equal(connections, 2);
    assert.equal(callbacks, 0);
  } finally {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (globalThis.process.platform !== "win32") rmSync(socketPath, { force: true });
  }
});

test("lead metadata is display-only and carries current name and ask", () => {
  assert.deepEqual(
    leadMetadataArgs({
      paneId: "root-pane",
      name: " API root ",
      pendingAskId: "ask-1",
      herdRunStartedAt: 1_700_000_000_000,
      contextPercent: 61,
    }),
    [
      "pane",
      "report-metadata",
      "root-pane",
      "--source",
      "pi-herdsman:lead",
      "--title",
      "API root",
      "--token",
      "pi_herdsman_role=lead",
      "--token",
      "pi_herdsman_ask=ask-1",
      "--token",
      "pi_herdsman_name=API root",
      "--token",
      "pi_herdsman_herd_run_started_at=1700000000000",
      "--token",
      "pi_herdsman_context_percent=61",
    ],
  );
  assert.deepEqual(leadMetadataArgs({ paneId: "root-pane" }).slice(-8), [
    "--clear-token",
    "pi_herdsman_ask",
    "--clear-token",
    "pi_herdsman_name",
    "--clear-token",
    "pi_herdsman_herd_run_started_at",
    "--clear-token",
    "pi_herdsman_context_percent",
  ]);
});

test("lead metadata accepts successful empty Herdr output", async () => {
  let call: { args: string[]; options: Record<string, unknown> } | undefined;
  const pi = {
    exec: async (_command: string, args: string[], options: Record<string, unknown>) => {
      call = { args, options };
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  await reportLeadMetadata(pi, { cwd: "/tmp" } as any, {
    paneId: "root-pane",
  });

  assert.deepEqual(call?.args, leadMetadataArgs({ paneId: "root-pane" }));
  assert.equal(call?.options.timeout, 10_000);
});

test("inspection reads raw bounded text and tolerates unavailable process evidence", async () => {
  const text = "x".repeat(9_000);
  const calls: string[][] = [];
  let gets = 0;
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                tab_id: gets++ === 0 ? "tab-a" : "tab-b",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      if (args[0] === "agent" && args[1] === "read")
        return {
          code: 0,
          stdout: text,
          stderr: "successful CLI diagnostic that is not terminal output",
        };
      if (args[0] === "pane" && args[1] === "process-info")
        return { code: 1, stdout: "", stderr: "unavailable" };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;
  const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
    workspaceId: "workspace",
    paneId: "pane",
    piSessionId: "session",
  });
  assert.equal(snapshot.recentOutput?.length, 9_000);
  assert.equal(snapshot.recentOutput?.at(-1), "x");
  assert.equal(snapshot.recentOutputTruncated, false);
  assert.equal(snapshot.process, undefined);
  assert.equal(snapshot.identity.agent.tab_id, "tab-b");
  assert.deepEqual(calls[1], [
    "agent",
    "read",
    "pane",
    "--source",
    "recent-unwrapped",
    "--format",
    "text",
  ]);
  assert.equal(calls[1].includes("--lines"), false);
  assert.equal(calls[1].includes("--raw"), false);
  assert.equal(calls.filter((args) => args[0] === "agent" && args[1] === "get").length, 2);
});

test("inspection preserves structured Herdr read failures", async () => {
  const message = "cannot read while agent is working; wait and retry or use --source visible";
  const stderr = JSON.stringify({
    id: "cli:agent:read",
    error: {
      code: "agent_not_idle",
      message,
      padding: "x".repeat(9_000),
    },
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          killed: false,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      if (args[0] === "agent" && args[1] === "read")
        return { code: 1, killed: false, stdout: "", stderr };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;

  await assert.rejects(
    inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
      workspaceId: "workspace",
      paneId: "pane",
      piSessionId: "session",
    }),
    (failure: any) => {
      assert.equal(failure.detail.operation, "herdr agent read");
      assert.equal(failure.detail.message, message);
      assert.equal(failure.detail.details.herdrCode, "agent_not_idle");
      assert.equal(failure.detail.details.exitCode, 1);
      assert.equal(failure.detail.details.killed, false);
      assert.ok(Buffer.byteLength(failure.detail.details.stderr) <= 8 * 1024);
      return true;
    },
  );
});

test("inspection keeps partial process evidence when pane identity is absent or different", async () => {
  const processInfo = {
    pane_id: "different-pane",
    shell_pid: 12,
    foreground_processes: Array.from({ length: 20 }, (_, pid) => ({
      pid: pid + 1,
      argv0: `${"a".repeat(300)}-${pid}`,
      cmdline: "b".repeat(5_000),
      state: `${"s".repeat(80)}-${pid}`,
      arbitrary: "must not escape",
    })),
  };
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                tab_id: "tab",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      if (args[0] === "agent" && args[1] === "read")
        return { code: 0, stdout: "recent output", stderr: "" };
      if (args[0] === "pane" && args[1] === "process-info")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: { process_info: processInfo },
          }),
          stderr: "",
        };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;

  const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
    workspaceId: "workspace",
    paneId: "pane",
    piSessionId: "session",
  });
  assert.equal(snapshot.recentOutput, "recent output");
  assert.equal(snapshot.recentOutputTruncated, false);
  assert.equal(snapshot.process?.pane_id, undefined);
  assert.equal("foreground_process_group_id" in (snapshot.process ?? {}), false);
  assert.equal(snapshot.process?.foreground_processes?.length, 8);
  assert.equal(snapshot.process?.foreground_processes?.[0]?.pid, 1);
  assert.ok(Buffer.byteLength(snapshot.process?.foreground_processes?.[0]?.argv0 ?? "") <= 256);
  assert.ok(
    Buffer.byteLength(snapshot.process?.foreground_processes?.[0]?.cmdline ?? "") <= 4 * 1024,
  );
  assert.equal("arbitrary" in (snapshot.process?.foreground_processes?.[0] ?? {}), false);
  assert.equal(Buffer.byteLength(snapshot.process?.foreground_processes?.[0]?.state ?? ""), 64);
});

test("inspection omits malformed process entries without exposing extra fields", async () => {
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      if (args[0] === "agent" && args[1] === "read")
        return { code: 0, stdout: "recent output", stderr: "" };
      if (args[0] === "pane" && args[1] === "process-info")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              process_info: {
                pane_id: "pane",
                shell_pid: 12,
                foreground_process_group_id: 12,
                foreground_processes: [
                  { pid: "bad", argv0: 42, cmdline: null },
                  { pid: 13, argv0: "/bin/zsh", extra: { secret: true } },
                ],
                extra: "must not escape",
              },
            },
          }),
          stderr: "",
        };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;
  const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
    workspaceId: "workspace",
    paneId: "pane",
    piSessionId: "session",
  });
  assert.deepEqual(snapshot.process, {
    pane_id: "pane",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{}, { pid: 13, argv0: "/bin/zsh" }],
  });
  assert.equal(snapshot.recentOutputTruncated, false);
  assert.equal("extra" in (snapshot.process ?? {}), false);
});

test("inspection preserves bounded terminal output", async () => {
  const calls: string[][] = [];
  let output = "界".repeat(7_000);
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      if (args[0] === "agent" && args[1] === "read") return { code: 0, stdout: output, stderr: "" };
      if (args[0] === "pane" && args[1] === "process-info")
        return { code: 1, stdout: "", stderr: "unavailable" };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;
  const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
    workspaceId: "workspace",
    paneId: "pane",
    piSessionId: "session",
  });
  assert.ok(snapshot.recentOutput);
  assert.ok(Buffer.byteLength(snapshot.recentOutput) <= 16 * 1024);
  assert.equal(snapshot.recentOutputTruncated, true);
  assert.equal(snapshot.recentOutput?.includes("\uFFFD"), false);
  assert.equal(calls[1]?.includes("--lines"), false);
  assert.deepEqual(calls[1]?.slice(-2), ["--format", "text"]);
  output = "x".repeat(16 * 1024);
  const exact = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
    workspaceId: "workspace",
    paneId: "pane",
    piSessionId: "session",
  });
  assert.equal(Buffer.byteLength(exact.recentOutput ?? ""), 16 * 1024);
  assert.equal(exact.recentOutputTruncated, false);
  await (async () => {
    const pi = {
      exec: async (_command: string, args: string[]) => {
        if (args[0] === "agent" && args[1] === "get")
          return {
            code: 0,
            stdout: JSON.stringify({
              id: 1,
              result: {
                agent: {
                  workspace_id: "workspace",
                  pane_id: "pane",
                  agent_session: {
                    source: "herdr:pi",
                    agent: "pi",
                    kind: "id",
                    value: "session",
                  },
                },
              },
            }),
            stderr: "",
          };
        if (args[0] === "agent" && args[1] === "read")
          return {
            code: 0,
            stdout: Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n"),
            stderr: "",
          };
        if (args[0] === "pane" && args[1] === "process-info")
          return { code: 1, stdout: "", stderr: "unavailable" };
        throw new Error(`unexpected command: ${args.join(" ")}`);
      },
    } as any;
    const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
      workspaceId: "workspace",
      paneId: "pane",
      piSessionId: "session",
    });
    const lines = snapshot.recentOutput?.split("\n") ?? [];
    assert.equal(lines.length, 80);
    assert.equal(lines[0], "line-20");
    assert.equal(lines.at(-1), "line-99");
    assert.equal(snapshot.recentOutputTruncated, false);
    assert.ok(Buffer.byteLength(snapshot.recentOutput ?? "") <= 16 * 1024);
  })();
});

test("inspection fails closed when the caller's exact ownership generation changes", async () => {
  let gets = 0;
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get") {
        gets++;
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                workspace_id: "workspace",
                pane_id: "pane",
                tab_id: "tab",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session",
                },
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[0] === "agent" && args[1] === "read")
        return { code: 0, stdout: "evidence", stderr: "" };
      if (args[0] === "pane" && args[1] === "process-info")
        return { code: 1, stdout: "", stderr: "unavailable" };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;
  await assert.rejects(
    inspectHerdrAgent(
      pi,
      { cwd: "/tmp" } as any,
      {
        workspaceId: "workspace",
        paneId: "pane",
        piSessionId: "session",
      },
      undefined,
      () => gets < 2,
    ),
    /changed during capture/,
  );
  assert.equal(gets, 2);
});

const NON_PI_AGENT = "legacy-root";

test("startup timeout budget reserves the full bounded diagnostic window", () => {
  for (const [timeout, totalTimeout, childTimeout] of [
    [STARTUP_TIMEOUT_MIN, 5001, 3001],
    [STARTUP_TIMEOUT_MAX, 300_000, 298_000],
    [undefined, 302_000, 300_000],
  ] as const) {
    assert.deepEqual(startupTimeoutBudget(timeout), {
      totalTimeout,
      childTimeout,
      diagnosticTimeout: 2000,
    });
  }
  assert.throws(() => startupTimeoutBudget(5000), /5001 through 300000/);
  assert.throws(() => startupTimeoutBudget(STARTUP_TIMEOUT_MAX + 1), /5001 through 300000/);
});

test("runHerdr enforces stdout success envelopes and preserves diagnostics", async () => {
  const ctx = { cwd: "/tmp" } as any;
  await assert.rejects(
    runHerdr(
      {
        exec: async () => ({
          code: 1,
          killed: true,
          truncated: true,
          stdout: '{"id":1,"result":',
          stderr: "",
        }),
      } as any,
      ctx,
      ["agent", "list"],
    ),
    (failure: any) => {
      assert.match(failure.message, /subprocess capture limit/);
      assert.equal(failure.detail.details.truncated, true);
      return true;
    },
  );
  assert.equal(
    await runHerdr(
      { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any,
      ctx,
      ["pane", "run"],
      { noResult: true },
    ),
    undefined,
  );
  await assert.rejects(
    runHerdr(
      {
        exec: async () => ({
          code: 0,
          killed: true,
          stdout: "",
          stderr: "",
        }),
      } as any,
      ctx,
      ["pane", "run"],
      { noResult: true },
    ),
    (failure: any) => {
      assert.match(failure.message, /killed/i);
      assert.equal(failure.detail.operation, "herdr pane run");
      assert.equal(failure.detail.details.exitCode, 0);
      assert.equal(failure.detail.details.killed, true);
      return true;
    },
  );
  assert.deepEqual(
    await runHerdr(
      {
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify({ id: 1, result: { source: "stdout" } }),
          stderr: JSON.stringify({ result: { source: "stderr" } }),
        }),
      } as any,
      ctx,
      ["agent", "list"],
    ),
    { source: "stdout" },
  );
  assert.equal(
    await runHerdr(
      {
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify({ id: "null-1", result: null }),
          stderr: JSON.stringify({ result: { source: "stderr" } }),
        }),
      } as any,
      ctx,
      ["agent", "list"],
    ),
    null,
  );
  assert.deepEqual(
    await runHerdr(
      {
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify({
            id: "status-1",
            result: { source: "stdout" },
          }),
          stderr: JSON.stringify({ result: { source: "stderr" } }),
        }),
      } as any,
      ctx,
      ["agent", "list"],
    ),
    { source: "stdout" },
  );
  assert.deepEqual(
    await runHerdr(
      {
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify({ client: { version: "0.9.0" } }),
          stderr: "",
        }),
      } as any,
      ctx,
      ["status", "--json"],
    ),
    { client: { version: "0.9.0" } },
  );
  for (const [args, stdout] of [
    [["agent", "list"], { agents: [] }],
    [["agent", "get", "pane-1"], { agent: {} }],
    [["pane", "process-info"], { process_info: {} }],
  ] as const) {
    await assert.rejects(
      runHerdr(
        {
          exec: async () => ({
            code: 0,
            stdout: JSON.stringify(stdout),
            stderr: "",
          }),
        } as any,
        ctx,
        [...args],
      ),
      /without a result envelope/,
    );
  }
  for (const stdout of ["malformed", ""]) {
    await assert.rejects(
      runHerdr(
        {
          exec: async () => ({
            code: 0,
            stdout,
            stderr: JSON.stringify({ result: { source: "stderr" } }),
          }),
        } as any,
        ctx,
        ["agent", "list"],
      ),
      /malformed JSON/,
    );
  }
  for (const [result, expected] of [
    [
      {
        code: 1,
        stdout: JSON.stringify({ error: { message: "stdout structured" } }),
        stderr: JSON.stringify({ error: { message: "stderr structured" } }),
      },
      "stdout structured",
    ],
    [
      {
        code: 1,
        stdout: "not json",
        stderr: JSON.stringify({ error: { message: "stderr structured" } }),
      },
      "stderr structured",
    ],
    [{ code: 1, stdout: "plain stdout", stderr: "plain stderr" }, "plain stderr"],
    [{ code: 1, stdout: "plain stdout", stderr: "" }, "plain stdout"],
    [{ code: 1, stdout: "", stderr: "" }, "exit 1"],
  ] as const) {
    const pi = { exec: async () => result } as any;
    await assert.rejects(runHerdr(pi, ctx, ["agent", "start"]), new RegExp(expected));
  }
  for (const [result, expected, classification] of [
    [{ code: 0, stdout: "", stderr: "" }, /empty output/, "empty"],
    [{ code: 0, stdout: "garbage", stderr: "" }, /malformed JSON: garbage/, "malformed"],
  ] as const) {
    const pi = { exec: async () => result } as any;
    await assert.rejects(runHerdr(pi, ctx, ["agent", "start"]), (failure: any) => {
      assert.match(failure.message, expected);
      assert.notEqual(failure.message.at(-1), ":");
      assert.equal(failure.detail.details.result.classification, classification);
      return true;
    });
  }
});

test("runHerdr rejects a successful result-only envelope", async () => {
  await assert.rejects(
    runHerdr(
      {
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify({ result: { agents: [] } }),
          stderr: "",
        }),
      } as any,
      { cwd: "/tmp" } as any,
      ["agent", "list"],
    ),
    /without a result envelope/,
  );
});

test("lists agents with the supported Herdr command", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-list-test";
  const calls: string[][] = [];
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 1,
          result: {
            agents: [
              { name: "same", workspace_id: "workspace-list-test" },
              { name: "foreign", workspace_id: "other-workspace" },
              { name: "missing" },
            ],
          },
        }),
        stderr: "",
      };
    },
  } as any;

  const originalDateNow = Date.now;
  Date.now = () => 1_000_000;
  try {
    assert.deepEqual(await listHerdrAgents(pi, { cwd: "/tmp" } as any), {
      workspaceId: "workspace-list-test",
      agents: [{ name: "same", workspace_id: "workspace-list-test" }],
    });
    assert.deepEqual(calls, [["agent", "list"]]);
  } finally {
    Date.now = originalDateNow;
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("serializes lifecycle mutations across managed and concrete tab identities", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-lock-test";
  const startAbort = new AbortController();
  const closeAbort = new AbortController();
  const calls: string[][] = [];
  let releaseTabList!: (value: unknown) => void;
  const tabList = new Promise((resolve) => {
    releaseTabList = resolve;
  });
  let firstTabList = true;
  const pi = {
    exec: async (_command: string, args: string[], options: any) => {
      calls.push(args);
      if (args[0] === "tab" && args[1] === "list" && firstTabList) {
        firstTabList = false;
        return tabList;
      }
      if (options.signal?.aborted) throw options.signal.reason;
      if (args[0] === "agent" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({ id: 1, result: { agent: {} } }),
          stderr: "",
        };
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  try {
    const starting = startHerdrAgent(pi, { cwd: "/tmp" } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "agent",
      runId: "run-id",
      cwd: "/tmp",
      placement: { kind: "tab", label: "agents", tabId: "concrete-tab" },
      signal: startAbort.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closing = closeHerdrPane(
      pi,
      { cwd: "/tmp" } as any,
      "agent-run",
      { tabId: "concrete-tab", workspaceId: "workspace-lock-test" },
      closeAbort.signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "get"),
      false,
    );

    startAbort.abort(new Error("release start"));
    releaseTabList({
      code: 0,
      stdout: JSON.stringify({ id: 1, result: { tabs: [] } }),
      stderr: "",
    });
    await assert.rejects(starting);
    await assert.rejects(closing, /ownership is unproven/);
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "get"),
      true,
    );
    assert.equal(
      calls.some(
        (args) =>
          (args[0] === "agent" && args[1] === "send-keys") ||
          (args[0] === "pane" && args[1] === "close"),
      ),
      false,
    );
  } finally {
    startAbort.abort();
    closeAbort.abort();
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("start injects mandatory extensions before definition args and configures the environment", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "root-workspace";
  const cwd = mkdtempSync(join(tmpdir(), "pi-herdsman-agent-space-"));
  const mailbox = join(cwd, "mailbox with $dollar 'quote' `backtick`");
  const definitionExtension = join(cwd, "definition-extension.ts");
  const processInfo = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const contract = [
    `PI_HERDSMAN_MAILBOX=${mailbox}`,
    "PI_HERDSMAN_RUN_ID=run-id",
    "PI_HERDSMAN_OWNER_SESSION_ID=owner-session",
    "PI_SUBAGENT_PARENT_SESSION=lead-session",
    "PI_HERDSMAN_LABEL=agent",
    "PI_HERDSMAN_WORKSPACE_ID=agent-workspace",
    "PI_HERDSMAN_AGENT_DEFINITION=agent",
    "PI_CODING_AGENT_DIR=/stale-profile",
    "PI_OFFLINE=1",
    "PI_CODING_AGENT_DIR=/another-stale-profile",
  ];
  const calls: string[][] = [];
  const execTimeouts: Array<number | undefined> = [];
  const originalDateNow = Date.now;
  Date.now = () => 1_000_000;
  const pi = {
    exec: async (_command: string, args: string[], options: any) => {
      calls.push(args);
      execTimeouts.push(options?.timeout);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: { tabs: [] },
          }),
          stderr: "",
        };
      if (key === "pane list")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              panes: [
                {
                  pane_id: "pane-1",
                  workspace_id: "root-workspace",
                  tab_id: "tab-1",
                  terminal_id: "terminal-1",
                  agent_status: "unknown",
                  cwd,
                  foreground_cwd: cwd,
                },
              ],
            },
          }),
          stderr: "",
        };
      if (key === "pane process-info")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: { process_info: processInfo },
          }),
          stderr: "",
        };
      if (key === "pane wait-output")
        return {
          code: 0,
          stdout: JSON.stringify({ id: 1, result: {} }),
          stderr: "",
        };
      if (key === "tab create")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              tab: { tab_id: "tab-1", label: "agents" },
              root_pane: { pane_id: "pane-1", terminal_id: "terminal-1" },
            },
          }),
          stderr: "",
        };
      if (key === "agent start")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: 1,
            result: {
              agent: {
                name: "agent-run",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "session-id",
                },
              },
            },
          }),
          stderr: "",
        };
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  try {
    const extensionPath = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
    await startHerdrAgent(pi, { cwd } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "agent",
      runId: "run-id",
      cwd,
      placement: { kind: "tab", label: "agents", tabId: "tab-1" },
      extensionPath,
      build: runtimeBuild("test", extensionPath),
      env: contract,
      agentArgs: [
        "--extension",
        definitionExtension,
        "--name",
        "value with spaces",
        "Unicode-路径",
        "--approve",
      ],
    });
  } finally {
    Date.now = originalDateNow;
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }

  const start = calls.findIndex((args) => args[0] === "agent" && args[1] === "start");
  const startArgs = calls[start]!;
  const tabCreate = calls.find((args) => args[0] === "tab" && args[1] === "create")!;
  assert.equal(tabCreate[tabCreate.indexOf("--cwd") + 1], realpathSync.native(cwd));
  assert.equal(tabCreate[tabCreate.indexOf("--label") + 1], "agents");
  assert.deepEqual(
    tabCreate
      .flatMap((arg, index) => (arg === "--env" ? [tabCreate[index + 1]!] : []))
      .filter((arg) =>
        /^(PI_HERDSMAN_(MAILBOX|RUN_ID|OWNER_SESSION_ID|LABEL|WORKSPACE_ID|AGENT_DEFINITION)|PI_CODING_AGENT_DIR|PI_SUBAGENT_PARENT_SESSION|PI_OFFLINE)=/.test(
          arg,
        ),
      ),
    [
      ...contract.filter(
        (arg) =>
          !arg.startsWith("PI_HERDSMAN_WORKSPACE_ID=") &&
          !arg.startsWith("PI_SUBAGENT_PARENT_SESSION=") &&
          !arg.startsWith("PI_CODING_AGENT_DIR="),
      ),
      `PI_CODING_AGENT_DIR=${TEST_AGENT_DIR}`,
      "PI_SUBAGENT_PARENT_SESSION=lead-session",
      "PI_HERDSMAN_WORKSPACE_ID=root-workspace",
    ],
  );
  assert.deepEqual(startArgs.slice(startArgs.indexOf("--") + 1), [
    "--extension",
    TEST_INTEGRATION_PATH,
    "--extension",
    join(dirname(fileURLToPath(import.meta.url)), "index.ts"),
    "--extension",
    definitionExtension,
    "--name",
    "value with spaces",
    "Unicode-路径",
    "--approve",
  ]);
  assert.equal(startArgs[startArgs.indexOf("--timeout") + 1], "300000");
  assert.equal(execTimeouts[start], 302_000);
  assert.equal(
    calls.some(
      (args) => args[0] === "pane" && args[1] === "run" && String(args[3]).startsWith("export "),
    ),
    false,
  );
  const markerRun = calls.find((args) => args[0] === "pane" && args[1] === "run")!;
  assert.match(markerRun[3]!, /^echo __PI_HERDSMAN_READY_[0-9a-f-]{36}__$/);
  const markerWait = calls.find((args) => args[0] === "pane" && args[1] === "wait-output")!;
  assert.match(
    markerWait[markerWait.indexOf("--regex") + 1]!,
    /^\^__PI_HERDSMAN_READY_[0-9a-f-]{36}__\$$/,
  );
  const marker = markerRun[3]!.match(/(__PI_HERDSMAN_READY_[0-9a-f-]{36}__)$/)![1];
  assert.equal(markerWait[markerWait.indexOf("--regex") + 1], `^${marker}$`);
  assert.ok(execTimeouts.every((timeout) => timeout !== undefined && timeout > 0));
});

async function executeFailedStart(
  startResult: { code: number; stdout: string; stderr: string },
  paneReadResult?: { code: number; killed?: boolean; stdout: string; stderr: string } | Error,
  timeoutMs?: number,
  signal?: AbortSignal,
  onPaneRead?: () => void,
  expireBeforeCapture = false,
  advanceAfterStartMs?: number,
  placement: HerdrStartPlacement = { kind: "tab", label: "agents" },
  placementRevalidator?: (placement: HerdrStartPlacement) => Promise<HerdrStartPlacement>,
): Promise<{
  failure: any;
  calls: Array<{ args: string[]; timeout?: number }>;
}> {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  const originalDateNow = Date.now;
  environment.HERDR_WORKSPACE_ID = "root-workspace";
  const cwd = "/tmp/pi-herdsman-agent";
  const calls: Array<{ args: string[]; timeout?: number }> = [];
  const response = (value: unknown) => ({
    code: 0,
    killed: false,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const processInfo = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const pi = {
    exec: async (_command: string, args: string[], options: any) => {
      calls.push({ args, timeout: options.timeout });
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [] });
      if (key === "tab create")
        return response({
          tab: { tab_id: "tab-1", label: "agents" },
          root_pane: { pane_id: "pane-1", terminal_id: "terminal-1" },
        });
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: "pane-1",
              workspace_id: "root-workspace",
              tab_id: "tab-1",
              terminal_id: "terminal-1",
              agent_status: "unknown",
              cwd,
              foreground_cwd: cwd,
            },
          ],
        });
      if (key === "pane process-info") return response({ process_info: processInfo });
      if (key === "pane wait-output") return response({});
      if (key === "agent start") {
        if (expireBeforeCapture) Date.now = () => Number.MAX_SAFE_INTEGER;
        else if (advanceAfterStartMs !== undefined) {
          const startNow = Date.now();
          Date.now = () => startNow + advanceAfterStartMs;
        }
        return startResult;
      }
      if (key === "pane read") {
        onPaneRead?.();
        if (paneReadResult instanceof Error) throw paneReadResult;
        return paneReadResult ?? { code: 0, killed: false, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  let failure: any;
  try {
    try {
      await startHerdrAgent(pi, { cwd } as any, {
        agentDir: TEST_AGENT_DIR,
        label: "agent",
        runId: "run-id",
        cwd,
        placement,
        ...(placementRevalidator ? { placementRevalidator } : {}),
        signal,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    } catch (errorValue) {
      failure = errorValue;
    }
  } finally {
    Date.now = originalDateNow;
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.ok(failure instanceof HerdrStartFailure);
  return { failure, calls };
}

test("exact reusable tab disappearance creates a fresh labeled tab", async () => {
  const { calls } = await executeFailedStart(
    { code: 1, stdout: "", stderr: "start failed" },
    undefined,
    30_000,
    undefined,
    undefined,
    false,
    undefined,
    { kind: "tab", label: "agents · auth", tabId: "exact-tab" },
  );
  const created = calls.find(({ args }) => args[0] === "tab" && args[1] === "create")?.args;
  assert.equal(created?.[created.indexOf("--label") + 1], "agents · auth");
  assert.equal(
    calls.some(({ args }) => args[0] === "pane" && args[1] === "split"),
    false,
  );
});

test("revalidated placement runs under the lifecycle lock and falls back fresh", async () => {
  let revalidated = false;
  let lifecycleLockObserved = false;
  let lifecycleLockError = "";
  const lockPath = join(
    herdsmanTempRoot(),
    "locks",
    createHash("sha256").update("root-workspace").digest("hex"),
  );
  const { calls } = await executeFailedStart(
    { code: 1, stdout: "", stderr: "start failed" },
    undefined,
    30_000,
    undefined,
    undefined,
    false,
    undefined,
    { kind: "tab", label: "agents · auth", tabId: "candidate-tab" },
    async (placement) => {
      revalidated = true;
      try {
        const release = claimProcessLock(lockPath, {
          name: "Herdr lifecycle",
        });
        release();
      } catch (error) {
        lifecycleLockError = String(error);
        lifecycleLockObserved = /Herdr lifecycle is in progress/.test(String(error));
      }
      assert.equal(placement.kind, "tab");
      assert.equal(placement.tabId, "candidate-tab");
      return { kind: "tab", label: placement.label };
    },
  );
  assert.equal(revalidated, true);
  assert.equal(lifecycleLockObserved, true, lifecycleLockError);
  assert.equal(
    calls.some(
      ({ args }) =>
        args[0] === "tab" &&
        args[1] === "create" &&
        args[args.indexOf("--label") + 1] === "agents · auth",
    ),
    true,
  );
});

test("empty agent start captures one bounded exact-pane diagnostic", async () => {
  const originalDateNow = Date.now;
  Date.now = () => 1_000_000;
  try {
    const { failure, calls } = await executeFailedStart(
      { code: 0, stdout: "", stderr: "" },
      {
        code: 0,
        killed: false,
        stdout: `${"x".repeat(9000)}\nUnknown extension: broken.ts`,
        stderr: "",
      },
      30_000,
      undefined,
      undefined,
      false,
      20_000,
    );
    assert.equal(failure.stage, "agent_start");
    assert.equal(failure.attempt.paneId, "pane-1");
    assert.match(failure.cause.message, /Unknown extension: broken\.ts/);
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.ok(failure.cause.detail.details.paneSnapshot.length <= 8192);
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "captured");
    assert.equal(failure.cause.detail.details.paneSnapshotReason, undefined);
    const reads = calls.filter(({ args }) => args[0] === "pane" && args[1] === "read");
    assert.deepEqual(reads[0]?.args, [
      "pane",
      "read",
      "pane-1",
      "--source",
      "recent-unwrapped",
      "--lines",
      "40",
      "--format",
      "text",
      "--raw",
    ]);
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.timeout, 2000);
    const start = calls.find(({ args }) => args[0] === "agent" && args[1] === "start")!;
    assert.equal(Number(start.args[start.args.indexOf("--timeout") + 1]), 28_000);
    assert.equal(start.timeout, 30_000);
  } finally {
    Date.now = originalDateNow;
  }
});

test("structured agent start timeout captures bounded Pi diagnostics", async () => {
  const diagnostic = `${"x".repeat(9000)}\nTool "exec" conflicts`;
  const { failure, calls } = await executeFailedStart(
    {
      code: 1,
      stdout: JSON.stringify({
        error: {
          code: "timeout",
          message: "timed out waiting for agent startup",
        },
      }),
      stderr: "",
    },
    { code: 0, killed: false, stdout: diagnostic, stderr: "" },
    30_000,
  );

  assert.equal(failure.stage, "agent_start");
  assert.equal(failure.cause.detail.details.herdrCode, "timeout");
  const details = failure.cause.detail.details;
  assert.ok(details);
  assert.match(failure.cause.message, /timed out waiting for agent startup/);
  assert.match(failure.cause.message, /Tool "exec" conflicts/);
  assert.ok(Buffer.byteLength(details.paneSnapshot) <= 8192);
  assert.equal(details.paneSnapshotAttempted, true);
  const reads = calls.filter(({ args }) => args[0] === "pane" && args[1] === "read");
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0]?.args, [
    "pane",
    "read",
    "pane-1",
    "--source",
    "recent-unwrapped",
    "--lines",
    "40",
    "--format",
    "text",
    "--raw",
  ]);
  assert.equal(reads[0]!.timeout, 2000);
});

test("structured agent start failure never reads the pane", async () => {
  const { failure, calls } = await executeFailedStart({
    code: 1,
    stdout: JSON.stringify({ error: { message: "actionable start error" } }),
    stderr: "",
  });
  assert.match(failure.cause.message, /actionable start error/);
  assert.equal(
    calls.some(({ args }) => args[0] === "pane" && args[1] === "read"),
    false,
  );
  assert.equal(failure.cause.detail.details?.paneSnapshotAttempted, undefined);
});

test("failed pane snapshots preserve start classification and diagnostic outcomes", async () => {
  const { failure, calls } = await executeFailedStart(
    { code: 0, stdout: "bad", stderr: "" },
    { code: 1, killed: false, stdout: "", stderr: "snapshot failed" },
  );
  assert.equal(failure.cause.detail.details.result.classification, "malformed");
  assert.equal(failure.cause.detail.details.paneSnapshot, undefined);
  assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
  assert.equal(failure.cause.detail.details.paneSnapshotStatus, "unavailable");
  assert.equal(failure.cause.detail.details.paneSnapshotReason, "nonzero");
  assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  await (async () => {
    const { failure, calls } = await executeFailedStart({
      code: 0,
      stdout: "",
      stderr: "",
    });
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshot, undefined);
    assert.equal(failure.cause.detail.details.paneSnapshotReason, undefined);
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  })();
  await (async () => {
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const { failure, calls } = await executeFailedStart({ code: 0, stdout: "", stderr: "" }, abort);
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "unavailable");
    assert.equal(failure.cause.detail.details.paneSnapshotReason, "aborted");
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  })();
  await (async () => {
    const controller = new AbortController();
    const { failure, calls } = await executeFailedStart(
      { code: 0, stdout: "", stderr: "" },
      {
        code: 0,
        killed: true,
        stdout: "partial Failed to load extension diagnostic",
        stderr: "",
      },
      undefined,
      controller.signal,
      () => controller.abort(),
    );
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "unavailable");
    assert.equal(failure.cause.detail.details.paneSnapshotReason, "aborted");
    assert.equal(failure.cause.detail.details.paneSnapshot, undefined);
    assert.doesNotMatch(failure.cause.message, /partial Failed/);
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  })();
  await (async () => {
    const { failure, calls } = await executeFailedStart(
      { code: 0, stdout: "", stderr: "" },
      {
        code: 0,
        killed: true,
        stdout: "partial timeout diagnostic",
        stderr: "",
      },
    );
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "unavailable");
    assert.equal(failure.cause.detail.details.paneSnapshotReason, "exception_or_timeout");
    assert.equal(failure.cause.detail.details.paneSnapshot, undefined);
    assert.doesNotMatch(failure.cause.message, /partial timeout/);
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  })();
  await (async () => {
    const { failure, calls } = await executeFailedStart(
      { code: 0, stdout: "", stderr: "" },
      new Error("pane read timed out"),
    );
    assert.equal(failure.cause.detail.details.result.classification, "empty");
    assert.equal(failure.cause.detail.details.paneSnapshotAttempted, true);
    assert.equal(failure.cause.detail.details.paneSnapshotStatus, "unavailable");
    assert.equal(failure.cause.detail.details.paneSnapshotReason, "exception_or_timeout");
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 1);
  })();
});

test("deadline exhaustion before pane snapshot is observable without a read", async () => {
  const originalDateNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const { failure, calls } = await executeFailedStart(
      { code: 0, stdout: "", stderr: "" },
      undefined,
      5_001,
      undefined,
      undefined,
      false,
      5_001,
    );
    assert.equal(failure.stage, "agent_start");
    const details = failure.cause.detail.details;
    assert.equal(details.result.classification, "empty");
    assert.equal(details.paneSnapshotAttempted, false);
    assert.equal(details.paneSnapshotStatus, "unavailable");
    assert.equal(details.paneSnapshotReason, "deadline");
    assert.equal(calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 1);
    assert.equal(calls.filter(({ args }) => args[0] === "pane" && args[1] === "read").length, 0);
  } finally {
    Date.now = originalDateNow;
  }
});

test("invalid environment assignments are rejected before topology mutation", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "root-workspace";
  const calls: string[][] = [];
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      throw new Error("topology mutation should not run");
    },
  } as any;

  try {
    for (const env of [
      "PI_HERDSMAN_BAD-KEY=value",
      "PI_HERDSMAN_MAILBOX=line\r\nbreak",
      "PI_HERDSMAN_MAILBOX=has\0nul",
    ]) {
      await assert.rejects(
        startHerdrAgent(pi, { cwd: "/tmp" } as any, {
          agentDir: TEST_AGENT_DIR,
          label: "agent",
          runId: "run-id",
          cwd: "/tmp",
          placement: { kind: "tab", label: "agents" },
          env: [env],
        }),
        /invalid environment/,
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.deepEqual(calls, []);
});

test("foreground projection does not veto a ready shell before agent start", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "root-workspace";
  const cwd = "/tmp/pi-herdsman-agent";
  const calls: string[][] = [];
  let paneSplit = false;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [{ tab_id: "tab-1", label: "agents" }] });
      if (key === "pane list") {
        return response({
          panes: [
            {
              pane_id: paneSplit ? "pane-2" : "pane-1",
              workspace_id: "root-workspace",
              tab_id: "tab-1",
              terminal_id: paneSplit ? "terminal-2" : "terminal-1",
              agent_status: "idle",
              foreground_cwd: "/transient-or-wrong",
              cwd,
            },
          ],
        });
      }
      if (key === "pane process-info")
        return response({
          process_info: {
            pane_id: "pane-2",
            shell_pid: 12,
            foreground_process_group_id: 12,
            foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
          },
        });
      if (key === "pane split") {
        paneSplit = true;
        return response({
          pane: { pane_id: "pane-2", terminal_id: "terminal-2" },
        });
      }
      if (key === "pane layout")
        return response({
          layout: {
            workspace_id: "root-workspace",
            tab_id: "tab-1",
            panes: [{ pane_id: "pane-1", rect: { width: 1, height: 1 } }],
          },
        });
      if (key === "pane wait-output") return response({});
      if (key === "agent start") return response({ agent: { name: "agent-run" } });
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  try {
    const started = await startHerdrAgent(pi, { cwd } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "agent",
      runId: "run-id",
      cwd,
      placement: { kind: "tab", label: "agents", tabId: "tab-1" },
      env: ["PI_HERDSMAN_MAILBOX=/tmp/mailbox"],
    });
    assert.equal(started.paneId, "pane-2");
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }

  assert.equal(calls.filter((args) => args[0] === "pane" && args[1] === "split").length, 1);
  assert.equal(
    calls.some((args) => args[0] === "agent" && args[1] === "start"),
    true,
  );
  const splitCall = calls.find((args) => args[0] === "pane" && args[1] === "split")!;
  assert.equal(splitCall.includes("--env"), true);
  assert.equal(splitCall.includes("PI_HERDSMAN_MAILBOX=/tmp/mailbox"), true);
  assert.equal(splitCall.includes("HERDR_ENV=1"), false);
  assert.equal(splitCall.includes("HERDR_WORKSPACE_ID=root-workspace"), false);
  assert.equal(splitCall.includes("PI_HERDSMAN_WORKSPACE_ID=root-workspace"), true);
});

test("fresh panes wait for shell and pane metadata before agent start", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  const workspaceId = "workspace-fresh";
  const tabId = "tab-fresh";
  const paneId = "pane-fresh";
  const cwd = "/tmp/fresh-agent";
  environment.HERDR_WORKSPACE_ID = workspaceId;
  const calls: string[][] = [];
  let paneLists = 0;
  let processInfoCalls = 0;
  let agentStartAt = 0;
  const beganAt = Date.now();
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const processInfo = {
    pane_id: paneId,
    shell_pid: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [] });
      if (key === "tab create")
        return response({
          tab: { tab_id: tabId, label: "agents", workspace_id: workspaceId },
          root_pane: { pane_id: paneId, terminal_id: "terminal-1" },
        });
      if (key === "pane list") {
        paneLists++;
        const ready = true;
        return response({
          panes: [
            {
              pane_id: paneId,
              workspace_id: workspaceId,
              tab_id: tabId,
              terminal_id: "terminal-1",
              agent_status: ready ? "unknown" : "working",
              cwd,
              ...(ready ? {} : { agent: "shell-starting" }),
              foreground_cwd: cwd,
            },
          ],
        });
      }
      if (key === "pane process-info") {
        processInfoCalls++;
        return response({
          process_info: processInfo,
        });
      }
      if (key === "pane run") return response({});
      if (key === "pane wait-output") {
        const run = calls.find((item) => item[0] === "pane" && item[1] === "run")!;
        const marker = String(run[3]).match(/(__PI_HERDSMAN_READY_[0-9a-f-]{36}__)$/)![1];
        assert.equal(args[args.indexOf("--regex") + 1], `^${marker}$`);
        return response({});
      }
      if (key === "agent start") {
        agentStartAt = Date.now();
        return response({
          agent: {
            name: "agent-run",
            agent_session: {
              source: "herdr:pi",
              agent: "pi",
              kind: "id",
              value: "session-id",
            },
          },
        });
      }
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    await startHerdrAgent(pi, { cwd } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "agent",
      runId: "run-id",
      cwd,
      placement: { kind: "tab", label: "agents" },
      env: ["PI_HERDSMAN_MAILBOX=/tmp/mailbox"],
    });
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }

  const paneListCalls = calls
    .map((args, index) => (args[0] === "pane" && args[1] === "list" ? index : -1))
    .filter((index) => index >= 0);
  const start = calls.findIndex((args) => args[0] === "agent" && args[1] === "start");
  assert.ok(paneLists >= 1);
  assert.equal(
    calls.some((args) => args[0] === "tab" && args[1] === "list"),
    false,
  );
  assert.equal(processInfoCalls, 1);
  assert.ok(start > paneListCalls[0]!);
  assert.ok(agentStartAt >= beganAt);
});

test("startup does not launch while the exact readiness marker is pending", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "pending-workspace";
  const calls: string[][] = [];
  let releaseMarker!: () => void;
  let markerStarted!: () => void;
  const markerPending = new Promise<void>((resolve) => (releaseMarker = resolve));
  const markerSeen = new Promise<void>((resolve) => (markerStarted = resolve));
  let processInfo = {
    pane_id: "pending-pane",
    shell_pid: 100,
    foreground_process_group_id: 200,
    foreground_processes: [{ pid: 200, argv0: "child" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [] });
      if (key === "tab create")
        return response({
          tab: { tab_id: "pending-tab", label: "agents" },
          root_pane: {
            pane_id: "pending-pane",
            terminal_id: "pending-terminal",
          },
        });
      if (key === "pane run") {
        markerStarted();
        return response({});
      }
      if (key === "pane wait-output") {
        await markerPending;
        processInfo = {
          pane_id: "pending-pane",
          shell_pid: 100,
          foreground_process_group_id: 100,
          foreground_processes: [{ pid: 100, argv0: "/bin/zsh" }],
        };
        return response({});
      }
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: "pending-pane",
              workspace_id: "pending-workspace",
              tab_id: "pending-tab",
              terminal_id: "pending-terminal",
              agent_status: "unknown",
              cwd: "/tmp/pending-agent",
              foreground_cwd: "/tmp/pending-agent",
            },
          ],
        });
      if (key === "pane process-info") return response({ process_info: processInfo });
      if (key === "agent start") return response({ agent: { name: "pending-agent" } });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;
  try {
    const starting = startHerdrAgent(pi, { cwd: "/tmp/pending-agent" } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "pending",
      runId: "pending-run",
      cwd: "/tmp/pending-agent",
      placement: { kind: "tab", label: "agents" },
    });
    await markerSeen;
    assert.equal(calls.filter((args) => args[0] === "agent" && args[1] === "start").length, 0);
    releaseMarker();
    await starting;
    const readinessCalls = calls.filter(
      (args) =>
        args[0] === "pane" && ["run", "process-info", "wait-output", "list"].includes(args[1]),
    );
    assert.deepEqual(
      readinessCalls.map((args) => args.slice(0, 2).join(" ")),
      ["pane run", "pane wait-output", "pane process-info", "pane list"],
    );
    assert.equal(calls.filter((args) => args[0] === "agent" && args[1] === "start").length, 1);
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("startup readiness failure captures the blocked pane diagnostic", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "blocked-workspace";
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const blocker = "[oh-my-zsh] Would you like to update? [Y/n]";
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [] });
      if (key === "tab create")
        return response({
          tab: { tab_id: "blocked-tab", label: "agents" },
          root_pane: {
            pane_id: "blocked-pane",
            terminal_id: "blocked-terminal",
          },
        });
      if (key === "pane run") return response({});
      if (key === "pane wait-output")
        return { code: 1, stdout: "", stderr: "shell readiness timed out" };
      if (key === "pane read") return { code: 0, stdout: blocker, stderr: "" };
      if (key === "agent start") assert.fail("agent start must not run before shell readiness");
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  let caught: unknown;
  try {
    await startHerdrAgent(pi, { cwd: "/tmp/blocked-agent" } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "blocked",
      runId: "blocked-run",
      cwd: "/tmp/blocked-agent",
      placement: { kind: "tab", label: "agents" },
    });
    assert.fail("startup should fail");
  } catch (failure) {
    caught = failure;
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }

  assert.ok(caught instanceof HerdrStartFailure);
  assert.equal(caught.stage, "pane_readiness");
  const cause = caught.cause as any;
  assert.equal(cause.detail.details.paneSnapshotAttempted, true);
  assert.equal(cause.detail.details.paneSnapshotStatus, "captured");
  assert.ok(cause.detail.details.paneSnapshot.length <= 8192);
  assert.match(cause.detail.details.paneSnapshot, /Would you like to update/);
  assert.equal(
    calls.some((args) => args[0] === "agent" && args[1] === "start"),
    false,
  );
});

type StartAgentCase =
  | "missing-marker"
  | "corrupt-marker"
  | "workspace-mutation"
  | "tab-mutation"
  | "pane-mutation"
  | "extra-pane"
  | "cwd-mutation"
  | "terminal-mutation"
  | "transient-busy"
  | "busy-exhausted"
  | "artifact changed during retry"
  | "malformed-process-info"
  | "mismatched-process-info-pane"
  | "success"
  | "native-failure";

async function startAgentCase(
  kind: StartAgentCase,
  onMarker?: () => void,
  timeoutMs = 30_000,
  paths?: { requested: string; observed: string },
  extensionPath?: string,
) {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "case-workspace";
  const cwd = paths?.requested ?? "/tmp/case-agent";
  const observedCwd = paths?.observed ?? cwd;
  const calls: string[][] = [];
  let agentStarts = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const processInfo = () => ({
    pane_id: kind === "mismatched-process-info-pane" ? "other-pane" : "case-pane",
    shell_pid: kind === "malformed-process-info" ? "unknown" : 12,
    foreground_process_group_id: kind === "transient-busy" ? 99 : 12,
    foreground_processes:
      kind === "transient-busy"
        ? [{ pid: 99, argv0: "/usr/bin/starship" }]
        : [{ pid: 12, argv0: "/bin/zsh" }],
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list") return response({ tabs: [] });
      if (key === "tab create")
        return response({
          tab: { tab_id: "case-tab", label: "agents" },
          root_pane: { pane_id: "case-pane", terminal_id: "case-terminal" },
        });
      if (key === "pane run") return response({});
      if (key === "pane wait-output") {
        if (kind === "missing-marker") throw new Error("wait-output timeout");
        if (kind === "corrupt-marker") {
          const run = calls.find((item) => item[0] === "pane" && item[1] === "run")!;
          const marker = String(run[3]).match(/(__PI_HERDSMAN_READY_[0-9a-f-]{36}__)$/)![1];
          const matchIndex = args.indexOf("--regex");
          assert.deepEqual(args.slice(matchIndex, matchIndex + 2), ["--regex", `^${marker}$`]);
          return {
            code: 1,
            stdout: "__PI_HERDSMAN_READY_wrong__ unrelated terminal text",
            stderr: "marker did not match",
          };
        }
        onMarker?.();
        return response({});
      }
      if (key === "pane list") {
        const mutation =
          kind === "workspace-mutation"
            ? { workspace_id: "other-workspace" }
            : kind === "tab-mutation"
              ? { tab_id: "other-tab" }
              : kind === "pane-mutation"
                ? { pane_id: "other-pane" }
                : kind === "cwd-mutation"
                  ? { cwd: "/tmp/other-agent" }
                  : kind === "terminal-mutation" && agentStarts > 0
                    ? { terminal_id: "replacement-terminal" }
                    : {};
        return response({
          panes: [
            {
              pane_id: "case-pane",
              workspace_id: "case-workspace",
              tab_id: "case-tab",
              terminal_id: "case-terminal",
              agent_status: "unknown",
              cwd: observedCwd,
              foreground_cwd: observedCwd,
              ...mutation,
            },
            ...(kind === "extra-pane"
              ? [
                  {
                    pane_id: "foreign-pane",
                    workspace_id: "case-workspace",
                    tab_id: "case-tab",
                    cwd,
                  },
                ]
              : []),
          ],
        });
      }
      if (key === "pane process-info") {
        return response({ process_info: processInfo() });
      }
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "case-pane",
            terminal_id: kind === "terminal-mutation" ? "replacement-terminal" : "case-terminal",
            workspace_id: "case-workspace",
            tab_id: "case-tab",
            cwd: observedCwd,
          },
        });
      if (key === "pane read") return { code: 0, stdout: "", stderr: "" };
      if (key === "agent start") {
        agentStarts++;
        if (kind === "busy-exhausted" && agentStarts === 2) onMarker?.();
        if (kind === "artifact changed during retry" && agentStarts === 1)
          writeFileSync(extensionPath!, "replacement");
        if (
          kind === "terminal-mutation" ||
          kind === "busy-exhausted" ||
          ((kind === "transient-busy" || kind === "artifact changed during retry") &&
            agentStarts === 1)
        )
          return {
            code: 1,
            stdout: "",
            stderr: JSON.stringify({
              error: {
                code: "agent_pane_busy",
                message: "agent target pane case-pane is not an available shell",
              },
            }),
          };
        return kind === "native-failure"
          ? { code: 1, stdout: "", stderr: "native start failed" }
          : response({
              agent: {
                name: "case-agent",
                agent_session: {
                  source: "herdr:pi",
                  agent: "pi",
                  kind: "id",
                  value: "case-session",
                },
              },
            });
      }
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;
  try {
    let failure: unknown;
    try {
      await startHerdrAgent(pi, { cwd } as any, {
        agentDir: TEST_AGENT_DIR,
        label: "case",
        runId: "case-run",
        cwd,
        placement: { kind: "tab", label: "agents" },
        timeoutMs,
        ...(extensionPath === undefined
          ? { extensionPath: undefined, build: undefined }
          : { extensionPath, build: runtimeBuild("test", extensionPath) }),
      });
    } catch (errorValue) {
      failure = errorValue;
    }
    const startArgs = calls.find((args) => args[0] === "agent" && args[1] === "start");
    return {
      calls,
      failure,
      agentStarts,
      startTimeout: Number(startArgs?.[startArgs.findIndex((arg) => arg === "--timeout") + 1]),
    };
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
}

test("startHerdrAgent rejects unstable readiness observations without starting an agent", async () => {
  for (const kind of [
    "missing-marker",
    "corrupt-marker",
    "workspace-mutation",
    "tab-mutation",
    "pane-mutation",
    "extra-pane",
    "cwd-mutation",
    "malformed-process-info",
    "mismatched-process-info-pane",
  ] as const) {
    {
      const result = await startAgentCase(kind);
      assert.equal(result.agentStarts, 0);
      if (kind === "extra-pane") {
        assert.ok(result.failure instanceof HerdrStartFailure);
        assert.equal(result.failure.stage, "ownership_capture");
        assert.match(String(result.failure.cause), /topology changed before launch/);
      } else {
        assert.ok(result.failure);
      }
    }
  }
});

test("fresh prompt child retries busy only on the same terminal", async () => {
  const result = await startAgentCase("transient-busy");
  assert.equal(result.failure, undefined);
  assert.equal(result.agentStarts, 2);
  assert.equal(
    result.calls.filter((args) => args.slice(0, 2).join(" ") === "tab create").length,
    1,
  );
  assert.equal(result.calls.filter((args) => args.slice(0, 2).join(" ") === "pane run").length, 1);
  assert.equal(
    result.calls.filter((args) => args.slice(0, 2).join(" ") === "pane process-info").length,
    1,
  );
});

test("fresh-pane busy retry refuses a replaced Herdsman artifact before native dispatch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const extensionPath = join(dir, "extension.js");
  writeFileSync(extensionPath, "original");
  const { agentStarts, failure } = await startAgentCase(
    "artifact changed during retry",
    undefined,
    undefined,
    undefined,
    extensionPath,
  );
  assert.equal(agentStarts, 1);
  assertIncompatibleLaunchFailure(failure, true);
});

function assertIncompatibleLaunchFailure(failure: unknown, retryAttempted: boolean): true {
  assert.ok(failure instanceof HerdrStartFailure);
  assert.equal(failure.stage, "agent_start");
  assert.equal(failure.retryAttempted, retryAttempted);
  assert.equal(failure.attempt.launchMayHaveStarted, false);
  assert.ok(failure.cause instanceof OperationError);
  assert.equal(failure.cause.detail.category, "incompatible_build");
  assert.equal(failure.cause.detail.operation, "start");
  return true;
}

test("busy retry refuses replacement terminal", async () => {
  const result = await startAgentCase("terminal-mutation");
  assert.ok(result.failure instanceof HerdrStartFailure);
  assert.equal(result.failure.stage, "agent_start");
  assert.equal(result.failure.retryAttempted, true);
  assert.equal(result.agentStarts, 1);
  assert.match(String(result.failure.cause), /identity changed during startup retry/);
});

test("busy exhaustion preserves pre-launch ownership", async () => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  let markerCalls = 0;
  try {
    const result = await startAgentCase("busy-exhausted", () => {
      if (++markerCalls === 2) now += 2_100;
    });
    assert.ok(result.failure instanceof HerdrStartFailure);
    assert.equal(result.failure.stage, "agent_start");
    assert.equal(result.failure.retryAttempted, true);
    assert.equal(result.failure.attempt.launchMayHaveStarted, false);
    assert.equal(result.agentStarts, 2);
    assert.equal(
      (result.failure.cause as OperationError).detail.details?.herdrCode,
      "agent_pane_busy",
    );
  } finally {
    Date.now = originalNow;
  }
});

test("startHerdrAgent reports a requested cwd mismatch before agent start", async () => {
  const result = await startAgentCase("cwd-mutation");
  const failure = result.failure;
  assert.ok(failure instanceof HerdrStartFailure);
  assert.equal(failure.stage, "ownership_capture");
  assert.match(String(failure.cause), /identity changed before launch/);
  assert.equal(result.agentStarts, 0);
  assert.equal(
    result.calls.some((args) => args[0] === "agent" && args[1] === "start"),
    false,
  );
});

test("startHerdrAgent handles stable readiness and native-start outcomes", async () => {
  const result = await startAgentCase("success");
  assert.equal(result.failure, undefined);
  assert.equal(result.agentStarts, 1);
  assert.equal(
    result.calls.filter((args) => args[0] === "pane" && args[1] === "process-info").length,
    1,
  );
  await (async () => {
    const result = await startAgentCase("native-failure");
    assert.ok(result.failure instanceof HerdrStartFailure);
    assert.equal(result.agentStarts, 1);
    assert.equal(result.failure.attempt.launchMayHaveStarted, true);
    assert.equal(result.failure.retryAttempted, false);
  })();
  await (async () => {
    const originalDateNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const result = await startAgentCase("success", () => {
        now += 2_500;
      });
      assert.equal(result.agentStarts, 1);
      assert.equal(result.startTimeout, 25_500);
      assert.ok(result.startTimeout < 28_000);
      assert.ok(result.startTimeout > 2_000);
    } finally {
      Date.now = originalDateNow;
    }
  })();
});

test("readiness exhaustion preserves the diagnostic reserve and never starts", async () => {
  const originalDateNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const result = await startAgentCase(
      "success",
      () => {
        now += 4_001;
      },
      6_000,
    );
    assert.equal(result.agentStarts, 0);
    assert.ok(result.failure);
    assert.equal(
      result.calls.some((args) => args[0] === "pane" && args[1] === "read"),
      true,
    );
  } finally {
    Date.now = originalDateNow;
  }
});

test("split rejects a stale caller before topology mutation", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  const previousTab = environment.HERDR_TAB_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  environment.HERDR_TAB_ID = "tab-1";
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: "caller",
              workspace_id: "workspace-2",
              tab_id: "tab-1",
            },
          ],
        });
      throw new Error("topology mutation should not run");
    },
  } as any;

  try {
    await assert.rejects(
      startHerdrAgent(pi, { cwd: "/tmp" } as any, {
        agentDir: TEST_AGENT_DIR,
        label: "agent",
        runId: "run-id",
        cwd: "/tmp",
        placement: { kind: "split", paneId: "caller" },
      }),
      /not in workspace/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
    if (previousTab === undefined) delete environment.HERDR_TAB_ID;
    else environment.HERDR_TAB_ID = previousTab;
  }
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "split"),
    false,
  );
});

async function placementCalls(config: {
  placement: "tab" | "split";
  callerPaneId?: string;
  direction?: "right" | "down";
  panes: any[];
  layout?: any;
}): Promise<{ calls: string[][]; cwd: string }> {
  const environment = globalThis.process.env;
  const previous = {
    workspace: environment.HERDR_WORKSPACE_ID,
    tab: environment.HERDR_TAB_ID,
    pane: environment.HERDR_PANE_ID,
  };
  const workspaceId = "workspace-1";
  const tabId = "tab-1";
  const cwd = mkdtempSync(join(tmpdir(), "pi-herdsman-placement-agent-"));
  environment.HERDR_WORKSPACE_ID = workspaceId;
  if (config.placement === "split") {
    environment.HERDR_TAB_ID = "stale-tab";
    environment.HERDR_PANE_ID = config.callerPaneId;
  }
  let split = false;
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "tab list")
        return response({
          tabs: [
            {
              tab_id: tabId,
              label: "agents",
              workspace_id: workspaceId,
            },
          ],
        });
      if (key === "pane list")
        return response({
          panes: split
            ? [
                ...config.panes,
                {
                  pane_id: "new-pane",
                  workspace_id: workspaceId,
                  tab_id: tabId,
                  terminal_id: "new-terminal",
                  agent_status: "unknown",
                  cwd,
                  foreground_cwd: cwd,
                },
              ]
            : config.panes,
        });
      if (key === "pane layout") return response({ layout: config.layout });
      if (key === "pane split") {
        split = true;
        return response({
          pane: { pane_id: "new-pane", terminal_id: "new-terminal" },
        });
      }
      if (key === "pane process-info")
        return response({
          process_info: {
            pane_id: args[3],
            shell_pid: 12,
            foreground_process_group_id: 12,
            foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
          },
        });
      if (key === "pane wait-output") return response({});
      if (key === "agent start")
        return response({
          agent: {
            name: "agent-run",
            agent_session: {
              source: "herdr:pi",
              agent: "pi",
              kind: "id",
              value: "session-id",
            },
          },
        });
      return { code: 0, stdout: "", stderr: "" };
    },
  } as any;

  try {
    await startHerdrAgent(pi, { cwd } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "agent",
      runId: "run-id",
      cwd,
      placement:
        config.placement === "split"
          ? { kind: "split", paneId: config.callerPaneId! }
          : { kind: "tab", label: "agents", tabId },
      direction: config.direction,
    });
  } finally {
    if (previous.workspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previous.workspace;
    if (previous.tab === undefined) delete environment.HERDR_TAB_ID;
    else environment.HERDR_TAB_ID = previous.tab;
    if (previous.pane === undefined) delete environment.HERDR_PANE_ID;
    else environment.HERDR_PANE_ID = previous.pane;
  }
  return { calls, cwd };
}

test("placement validates a non-lead caller and selects the largest agent axis", async () => {
  const caller = await placementCalls({
    placement: "split",
    callerPaneId: "caller",
    direction: "down",
    panes: [
      {
        pane_id: "caller",
        workspace_id: "workspace-1",
        tab_id: "tab-1",
        agent: NON_PI_AGENT,
      },
    ],
  });
  const option = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const callerSplit = caller.calls.find((args) => args[0] === "pane" && args[1] === "split")!;
  assert.equal(option(callerSplit, "--pane"), "caller");
  assert.equal(option(callerSplit, "--ratio"), "0.65");
  assert.equal(option(callerSplit, "--direction"), "down");
  assert.equal(option(callerSplit, "--cwd"), realpathSync.native(caller.cwd));
  assert.equal(callerSplit.includes("--no-focus"), true);
  assert.equal(
    caller.calls.some((args) => args[0] === "pane" && args[1] === "layout"),
    false,
  );

  for (const testCase of [
    {
      layout: {
        workspace_id: "workspace-1",
        tab_id: "tab-1",
        panes: [
          { pane_id: "small", rect: { width: 20, height: 100 } },
          { pane_id: "large", rect: { width: 120, height: 100 } },
        ],
      },
      anchor: "large",
      direction: "right",
    },
    {
      layout: {
        workspace_id: "workspace-1",
        tab_id: "tab-1",
        panes: [
          { pane_id: "wide", rect: { width: 100, height: 40 } },
          { pane_id: "tall", rect: { width: 70, height: 120 } },
        ],
      },
      anchor: "tall",
      direction: "down",
    },
  ]) {
    const placement = await placementCalls({
      placement: "tab",
      panes: testCase.layout.panes.map((item: any) => ({
        pane_id: item.pane_id,
        workspace_id: "workspace-1",
        tab_id: "tab-1",
        agent: "agent",
      })),
      layout: testCase.layout,
    });
    assert.deepEqual(
      placement.calls.find((args) => args[0] === "pane" && args[1] === "layout"),
      ["pane", "layout", "--pane", testCase.layout.panes[0].pane_id],
    );
    const agentSplit = placement.calls.find((args) => args[0] === "pane" && args[1] === "split")!;
    assert.equal(option(agentSplit, "--pane"), testCase.anchor);
    assert.equal(option(agentSplit, "--ratio"), "0.5");
    assert.equal(option(agentSplit, "--direction"), testCase.direction);
    assert.equal(option(agentSplit, "--cwd"), realpathSync.native(placement.cwd));
    assert.equal(agentSplit.includes("--no-focus"), true);
  }
});

test("unnamed pane-targeted stop settles only with exact ownership", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi",
    agent: "pi",
    kind: "id",
    value: "session-1",
  };
  const pane = {
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [
      { pid: 10, argv0: "/bin/zsh" },
      { pid: 20, argv0: "/usr/bin/pi" },
    ],
  };
  const shell = {
    ...running,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  try {
    for (const variant of [
      "valid",
      "pane",
      "session",
      "process",
      "terminal swap",
      "agent terminal mismatch",
      "missing expected pane",
    ]) {
      const calls: string[][] = [];
      let observations = 0;
      let paneReads = 0;
      let stopped = false;
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent get")
            return response({
              agent: {
                ...pane,
                terminal_id:
                  variant === "agent terminal mismatch" ? "replacement-terminal" : pane.terminal_id,
                pane_id: variant === "pane" ? "pane-2" : "pane-1",
                agent_session: variant === "session" ? { ...session, value: "session-2" } : session,
              },
            });
          if (key === "pane get")
            return response({
              pane:
                ++paneReads === 2 && variant === "terminal swap"
                  ? { ...pane, terminal_id: "replacement-terminal" }
                  : pane,
            });
          if (key === "tab list")
            return response({
              tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
            });
          if (key === "pane process-info")
            return response({
              process_info: stopped
                ? shell
                : variant === "process" && observations++ === 1
                  ? { ...running, foreground_process_group_id: 99 }
                  : running,
            });
          if (key === "agent send-keys") {
            stopped = true;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (key === "agent list") return response({ agents: stopped ? [] : [pane] });
          throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
        },
      } as any;
      const stop = stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "pane-1", {
        ...(variant === "missing expected pane" ? {} : { paneId: "pane-1" }),
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
      });
      if (variant === "valid") await stop;
      else await assert.rejects(stop, /ownership is unproven/);
      assert.deepEqual(
        calls.filter((args) => args[0] === "agent" && args[1] === "send-keys"),
        variant === "valid" ? [["agent", "send-keys", "pane-1", "ctrl+c", "ctrl+d"]] : [],
        variant,
      );
      assert.equal(
        calls.some((args) => args[0] === "pane" && args[1] === "close"),
        false,
      );
      if (variant === "valid") {
        assert.equal(calls.filter((args) => args[1] === "get" && args[0] === "agent").length, 2);
        assert.ok(calls.some((args) => args[0] === "pane" && args[1] === "get"));
      }
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("preserving stop settles a shell shared with prompt hook children", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi",
    agent: "pi",
    kind: "id",
    value: "session-1",
  };
  const pane = {
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 99,
    foreground_processes: [{ pid: 99, argv0: "/usr/bin/pi" }],
  };
  // Observed after the agent exits: the shell owns the terminal and its prompt
  // hook runs as a foreground child inside the shell's own process group.
  const preserved = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [
      { pid: 13, argv0: "/opt/homebrew/bin/mise" },
      { pid: 12, argv0: "/bin/zsh" },
    ],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const stopWith = (
    markerObservations: unknown[] = [],
    agentStillListed = false,
    delaySettlement = false,
    takeover?: "terminal" | "agent" | "moved alias",
  ) => {
    const calls: string[][] = [];
    const timeouts: number[] = [];
    let simulatedDelay = 0;
    let stopped = false;
    let markerAsked = false;
    let markerSamples = 0;
    const pi = {
      exec: async (_command: string, args: string[], options: any) => {
        calls.push(args);
        if (options?.timeout !== undefined) timeouts.push(options.timeout);
        const key = args.slice(0, 2).join(" ");
        if (key === "agent get")
          return response({
            agent: takeover === "moved alias" ? { ...pane, name: "original" } : pane,
          });
        if (key === "pane get")
          return response({
            pane:
              markerSamples && takeover === "terminal"
                ? { ...pane, terminal_id: "replacement-terminal" }
                : pane,
          });
        if (key === "tab list")
          return response({
            tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
          });
        if (key === "pane process-info")
          return response({
            process_info: markerAsked
              ? (markerObservations[Math.min(markerSamples++, markerObservations.length - 1)] ??
                preserved)
              : !stopped
                ? running
                : preserved,
          });
        if (key === "agent list") {
          if (stopped && delaySettlement) {
            simulatedDelay = 2_100;
            advanceHerdrTestClock?.(simulatedDelay);
          }
          return response({
            agents:
              markerSamples && takeover === "agent"
                ? [{ ...pane, name: "replacement" }]
                : markerSamples && takeover === "moved alias"
                  ? [{ ...pane, name: "original", pane_id: "other-pane" }]
                  : stopped && !agentStillListed
                    ? []
                    : [pane],
          });
        }
        if (key === "agent send-keys") {
          stopped = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (key === "pane run") {
          markerAsked = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (key === "pane wait-output") return { code: 0, stdout: "{}", stderr: "" };
        throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
      },
    } as any;
    const stop = () =>
      stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "pane-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
      });
    return {
      calls,
      timeouts,
      get simulatedDelay() {
        return simulatedDelay;
      },
      stop,
    };
  };
  try {
    const omitted = { pane_id: "pane-1", shell_pid: 12 };
    const preservedRun = stopWith([
      omitted,
      { ...preserved, foreground_process_group_id: 99 },
      preserved,
    ]);
    await preservedRun.stop();
    assert.ok(
      preservedRun.timeouts.some((timeout) => timeout === 30_000),
      "the first shutdown settlement request receives the shared 30-second budget",
    );
    assert.ok(preservedRun.timeouts.every((timeout) => timeout > 0));
    assert.deepEqual(
      preservedRun.calls.filter((args) => args[0] === "agent" && args[1] === "send-keys"),
      [["agent", "send-keys", "pane-1", "ctrl+c", "ctrl+d"]],
    );
    assert.ok(
      preservedRun.calls.some((args) => args[0] === "pane" && args[1] === "run"),
      "the settled shell still proves readiness",
    );

    const slowRun = stopWith(undefined, false, true);
    await slowRun.stop();
    assert.ok(slowRun.simulatedDelay > 2_000);
    assert.ok(
      slowRun.timeouts.some((timeout) => timeout < 28_000),
      "settlement succeeds after more than two seconds of simulated time",
    );

    // A prompt hook in the shell's group must not hide a takeover: the pane
    // ownership proof still fails closed when the agent keeps the terminal.
    await assert.rejects(
      stopWith([running]).stop(),
      /(did not become an available shell|deadline exhausted)/,
    );

    // A tracked agent that still occupies the pane keeps settlement blocked even
    // when the process observation already looks like a settled shell: the
    // agent-list guard, not the relaxed predicate, is what rules the agent out.
    await assert.rejects(
      stopWith(undefined, true).stop(),
      /did not settle back to its original shell: original agent is still registered/,
    );
    await assert.rejects(
      stopWith([omitted]).stop(),
      /foreground evidence is unavailable or incomplete/,
    );
    for (const takeover of ["terminal", "agent", "moved alias"] as const) {
      const run = stopWith([omitted], false, false, takeover);
      await assert.rejects(run.stop(), /ownership changed/);
      assert.deepEqual(
        run.calls
          .filter((args) => ["send-keys", "run", "close"].includes(args[1]!))
          .map((args) => args[1]),
        ["send-keys", "run"],
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("preserving stop does not interrupt an already-restored shell", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const pane = {
    name: "agent-1",
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });

  try {
    const calls: string[][] = [];
    let processInfoCalls = 0;
    let agentListCalls = 0;
    const pi = {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        const key = args.slice(0, 2).join(" ");
        if (key === "agent get") return response({ agent: pane });
        if (key === "pane get") return response({ pane });
        if (key === "tab list")
          return response({
            tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
          });
        if (key === "pane process-info") {
          processInfoCalls++;
          return response({ process_info: shell });
        }
        if (key === "agent list") {
          agentListCalls++;
          return response({
            agents: agentListCalls > 1 ? [] : [pane],
          });
        }
        throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
      },
    } as any;
    await stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "agent-1", {
      paneId: "pane-1",
      tabId: "tab-1",
      workspaceId: "workspace-1",
      cwd: "/tmp",
      session: { id: "session-1" },
    });
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
      false,
    );
    assert.equal(processInfoCalls >= 2, true);
    assert.equal(agentListCalls > 1, true);
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("preserving stop does not interrupt an ambiguous shell process group", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const pane = {
    name: "agent-1",
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const shellOnly = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const promptStarted = {
    ...shellOnly,
    foreground_processes: [
      { pid: 12, argv0: "/bin/zsh" },
      { pid: 13, argv0: "prompt-helper" },
    ],
  };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get") return response({ agent: pane });
      if (key === "pane get") return response({ pane });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info: processInfoCalls++ === 0 ? shellOnly : promptStarted,
        });
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    await assert.rejects(
      stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "agent-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
      }),
      /foreground shell has unproven occupants/,
    );
    assert.equal(processInfoCalls, 2);
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
      false,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("preserving stop rejects a surviving original agent process", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi",
    agent: "pi",
    kind: "id",
    value: "session-1",
  };
  const pane = {
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  // Captured while the agent owns the terminal: the shell is not among the
  // foreground processes and the foreground group is the agent's own group.
  const running = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 99,
    foreground_processes: [{ pid: 99, argv0: "/usr/bin/pi" }],
  };
  // Herdr no longer lists the agent and the shell owns the terminal again.
  const settled = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [
      { pid: 13, argv0: "/opt/homebrew/bin/mise" },
      { pid: 12, argv0: "/bin/zsh" },
    ],
  };
  const surviving = {
    ...settled,
    foreground_processes: [
      { pid: 13, argv0: "/opt/homebrew/bin/mise" },
      { pid: 99, argv0: "/usr/bin/pi" },
      { pid: 12, argv0: "/bin/zsh" },
    ],
  };
  // A new process running the same executable carries a different pid, so it is
  // not the captured original.
  const respawned = {
    ...settled,
    foreground_processes: [
      { pid: 98, argv0: "/usr/bin/pi" },
      { pid: 12, argv0: "/bin/zsh" },
    ],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const stopWith = (
    beforeMarker: unknown,
    afterMarker?: unknown,
    runningProcess: unknown = running,
    revalidate?: () => Promise<void>,
  ) => {
    const calls: string[][] = [];
    let stopped = false;
    let markerAsked = false;
    const pi = {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        const key = args.slice(0, 2).join(" ");
        if (key === "agent get") return response({ agent: pane });
        if (key === "pane get") return response({ pane });
        if (key === "tab list")
          return response({
            tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
          });
        if (key === "pane process-info")
          return response({
            process_info: markerAsked
              ? (afterMarker ?? beforeMarker)
              : stopped
                ? beforeMarker
                : runningProcess,
          });
        if (key === "agent list") return response({ agents: stopped ? [] : [pane] });
        if (key === "agent send-keys") {
          stopped = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (key === "pane run") {
          markerAsked = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (key === "pane wait-output") return { code: 0, stdout: "{}", stderr: "" };
        throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
      },
    } as any;
    return {
      calls,
      stop: () =>
        stopHerdrAgentPreservingPane(
          pi,
          { cwd: "/tmp" } as any,
          "pane-1",
          {
            paneId: "pane-1",
            tabId: "tab-1",
            workspaceId: "workspace-1",
            cwd: "/tmp",
            session: { id: "session-1" },
          },
          undefined,
          revalidate,
        ),
    };
  };
  try {
    const changed = stopWith(surviving, undefined, running, async () => {
      assert.equal(changed.calls.filter((args) => args[1] === "process-info").length, 2);
      throw new Error("Coordinator generation changed");
    });
    await assert.rejects(changed.stop(), /Coordinator generation changed/);
    assert.equal(
      changed.calls.some((args) => args[1] === "send-keys"),
      false,
    );

    let guardChecks = 0;
    const revokedDuringSettlement = stopWith(settled, undefined, running, async () => {
      if (++guardChecks === 1) return;
      assert.equal(
        revokedDuringSettlement.calls.filter((args) => args[1] === "process-info").length,
        4,
      );
      throw new Error("Coordinator generation changed during settlement");
    });
    await assert.rejects(
      revokedDuringSettlement.stop(),
      /Coordinator generation changed during settlement/,
    );
    assert.equal(guardChecks, 2);
    assert.deepEqual(
      revokedDuringSettlement.calls
        .filter((args) => ["send-keys", "run", "close"].includes(args[1]!))
        .map((args) => args[1]),
      ["send-keys"],
    );

    // The captured original pid is still alive in the restored shell's
    // foreground group, so no observation settles the pane.
    const settlement = stopWith(surviving);
    await assert.rejects(
      settlement.stop(),
      /(did not settle back to its original shell|deadline exhausted)/,
    );
    assert.deepEqual(
      settlement.calls.filter((args) => args[0] === "agent" && args[1] === "send-keys"),
      [["agent", "send-keys", "pane-1", "ctrl+c", "ctrl+d"]],
    );

    // The running snapshot may already contain shell and Pi in the shell's
    // group. Even though that shape skips the marker, Pi must still disappear.
    const sharedGroup = stopWith(surviving, undefined, {
      ...running,
      foreground_process_group_id: 12,
      foreground_processes: [
        { pid: 12, argv0: "/bin/zsh" },
        { pid: 99, argv0: "/usr/bin/pi" },
      ],
    });
    await assert.rejects(sharedGroup.stop(), /foreground shell has unproven occupants/);

    // The same process shows up only after the readiness marker already
    // matched, which is the second arrival window.
    const postMarker = stopWith(settled, surviving);
    await assert.rejects(
      postMarker.stop(),
      /(did not become an available shell|deadline exhausted)/,
    );

    // An unrelated prompt child, even one running the same executable under a
    // different pid, still settles.
    const respawn = stopWith(respawned);
    await respawn.stop();
    assert.ok(
      respawn.calls.some((args) => args[0] === "pane" && args[1] === "run"),
      "the settled shell still proves readiness",
    );
    assert.ok(respawn.calls.some((args) => args[0] === "pane" && args[1] === "wait-output"));
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("preserving stop refuses a process takeover at the destructive boundary", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const agent = {
    name: "agent-1",
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const pane = {
    pane_id: "pane-1",
    terminal_id: "terminal-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
  };
  const takeover = { ...running, foreground_process_group_id: 99 };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get") return response({ agent });
      if (key === "pane get") return response({ pane });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info: processInfoCalls++ === 0 ? running : takeover,
        });
      if (key === "agent send-keys") throw new Error("stop keys should not be sent");
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    await assert.rejects(
      stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "agent-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
      }),
      /process ownership is unproven/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(
    calls.some((args) => args[1] === "send-keys"),
    false,
  );
});

test("preserving stop rejects malformed session identity observations", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const sessionShapes = [
    { value: "session-1" },
    { kind: "unexpected", value: "session-1" },
    {
      source: "other",
      agent: "pi",
      kind: "id",
      value: "session-1",
    },
    {
      source: "herdr:pi",
      agent: "other",
      kind: "id",
      value: "session-1",
    },
  ];
  let sessionShape = sessionShapes[0];
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "agent" && args[1] === "get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: sessionShape,
          },
        });
      throw new Error("destructive observation should not continue");
    },
  } as any;

  try {
    for (const shape of sessionShapes) {
      sessionShape = shape;
      await assert.rejects(
        stopHerdrAgentPreservingPane(pi, { cwd: "/tmp" } as any, "agent-1", {
          paneId: "pane-1",
          tabId: "tab-1",
          workspaceId: "workspace-1",
          cwd: "/tmp",
          session: { id: "session-1" },
        }),
        /ownership is unproven/,
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(
    calls.some((args) => args[1] === "send-keys"),
    false,
  );
});

test("Pi session header reads are bounded, handle short reads, and close descriptors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-header-"));
  const path = join(root, "not-the-header-id.jsonl");
  const limit = 1024 * 1024;
  const chunkSize = 4 * 1024;
  const header = JSON.stringify({ type: "session", id: "header-😀" });
  const fullBudgetHeader = header + " ".repeat(limit - Buffer.byteLength(header));
  const read = fs.readSync;
  const close = fs.closeSync;
  let bytesRead = 0;
  let shortReads = false;
  let readError: NodeJS.ErrnoException | undefined;
  let probeError = false;
  let probes = 0;
  let newlinePosition = -1;
  const closed: number[] = [];
  t.mock.method(
    fs,
    "readSync",
    (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      assert.ok(length <= chunkSize);
      if (position === limit) {
        assert.ok(buffer.length <= chunkSize);
        assert.equal(offset, 0);
        assert.equal(length, 1);
        probes++;
      } else {
        assert.equal(buffer.length, chunkSize);
        assert.equal(offset, 0);
        assert.ok(position + length <= limit);
      }
      if (newlinePosition !== -1 && position !== limit)
        assert.ok(position <= newlinePosition, "no reads after the newline chunk");
      if (readError && (!probeError || position === limit)) throw readError;
      const bytes = read(fd, buffer, offset, shortReads ? Math.min(length, 1) : length, position);
      bytesRead += bytes;
      return bytes;
    },
  );
  t.mock.method(fs, "closeSync", (fd: number) => {
    closed.push(fd);
    close(fd);
  });
  syncBuiltinESMExports();
  try {
    for (const scenario of [
      {
        name: "large body",
        content: `${header}\n${"x".repeat(2 * 1024 * 1024)}`,
      },
      {
        name: "UTF-8 across full chunks",
        content:
          " ".repeat(chunkSize - Buffer.byteLength(header.split("😀")[0]) - 1) +
          `${header}\nignored`,
      },
      {
        name: "short reads through UTF-8 and newline",
        content: `${header}\nignored`,
        short: true,
      },
      { name: "short reads to EOF", content: header, short: true },
      { name: "empty", content: "", empty: true },
      {
        name: "newline in final permitted byte",
        content: `${fullBudgetHeader.slice(0, -1)}\nignored`,
      },
      {
        name: "unterminated at limit",
        content: fullBudgetHeader,
      },
      {
        name: "newline beyond limit",
        content: `${fullBudgetHeader}\n`,
        error: /exceeds 1 MiB/,
      },
      {
        name: "oversized unterminated",
        content: `${fullBudgetHeader} `,
        error: /exceeds 1 MiB/,
      },
      {
        name: "EOF probe read error",
        content: fullBudgetHeader,
        ioError: "EIO",
        probe: true,
        error: /injected read failure/,
      },
      { name: "malformed", content: "not JSON\n", error: /JSON/ },
      {
        name: "read error",
        content: header,
        ioError: "EIO",
        error: /injected read failure/,
      },
      {
        name: "ENOENT during read is not a missing file",
        content: header,
        ioError: "ENOENT",
        error: /injected read failure/,
      },
    ]) {
      writeFileSync(path, scenario.content);
      bytesRead = 0;
      probes = 0;
      newlinePosition = Buffer.from(scenario.content).indexOf(0x0a);
      closed.length = 0;
      shortReads = scenario.short ?? false;
      probeError = scenario.probe ?? false;
      readError = scenario.ioError
        ? Object.assign(new Error("injected read failure"), {
            code: scenario.ioError,
          })
        : undefined;
      if (scenario.error)
        assert.throws(() => readPiSessionHeaderId(path), scenario.error, scenario.name);
      else
        assert.equal(
          readPiSessionHeaderId(path),
          scenario.empty ? undefined : "header-😀",
          scenario.name,
        );
      assert.ok(bytesRead <= limit + 1, scenario.name);
      assert.equal(
        probes,
        Buffer.byteLength(scenario.content.split("\n")[0]) >= limit ? 1 : 0,
        scenario.name,
      );
      if (scenario.name === "large body") assert.equal(bytesRead, chunkSize);
      if (scenario.name === "unterminated at limit") assert.equal(bytesRead, limit);
      if (scenario.name === "newline beyond limit" || scenario.name === "oversized unterminated")
        assert.equal(bytesRead, limit + 1);
      if (scenario.name === "newline in final permitted byte") assert.equal(bytesRead, limit);
      if (scenario.short)
        assert.equal(
          bytesRead,
          Buffer.byteLength(scenario.content.split("\n")[0]) +
            (scenario.content.includes("\n") ? 1 : 0),
        );
      assert.equal(closed.length, 1, scenario.name);
      assert.throws(() => fs.fstatSync(closed[0]), /EBADF/, scenario.name);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("assignment session checkout requires an exact header and absolute persisted CWD", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-assignment-header-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const piSessionFile = join(root, "session.jsonl");
  const id = "assigned-lead";
  const assignment = { id, piSessionFile };
  // The checkout may have already been removed.
  const cwd = join(root, "removed");
  assert.deepEqual(readAssignmentSessionCheckout({ id }), { status: "unrecorded" });
  assert.deepEqual(readAssignmentSessionCheckout(assignment), { status: "unavailable" });
  for (const scenario of [
    { header: { id, cwd }, status: { status: "verified", cwd } },
    { header: { id: "different", cwd }, status: { status: "conflict" } },
    { header: { id }, status: { status: "unavailable" } },
    { header: { id, cwd: "relative" }, status: { status: "unavailable" } },
    { header: { id, cwd: 42 }, status: { status: "unavailable" } },
    { header: { id, cwd: cwd + "\0invalid" }, status: { status: "unavailable" } },
  ]) {
    writeFileSync(
      piSessionFile,
      JSON.stringify({ type: "session", ...scenario.header }) + "\n" + "body\n".repeat(512_000),
    );
    assert.deepEqual(readAssignmentSessionCheckout(assignment), scenario.status);
  }
  assert.deepEqual(readAssignmentSessionCheckout({ id, piSessionFile: "relative.jsonl" }), {
    status: "unavailable",
  });
});

test("session matching keeps id and canonical path observations kind-aware", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-session-"));
  const path = join(root, "agent-session.jsonl");
  const alias = join(root, "alias-session.jsonl");
  const other = join(root, "other-session.jsonl");
  const missing = join(root, "missing-session.jsonl");
  const loop = join(root, "loop-session.jsonl");
  writeFileSync(path, "{}");
  writeFileSync(other, "{}");
  symlinkSync(path, alias);
  symlinkSync(loop, loop);
  try {
    assert.equal(
      matchesExpectedSession(
        {
          source: "herdr:pi",
          agent: "pi",
          kind: "path",
          value: alias,
        },
        { id: "different-id", path },
      ),
      false,
    );
    assert.equal(sameObservedSessionPath(alias, path), true);
    assert.equal(sameObservedSessionPath(missing, path), false);
    assert.equal(sameObservedSessionPath(missing, missing), true);
    assert.equal(sameObservedSessionPath(path, missing), false);
    assert.equal(
      matchesExpectedSession(
        {
          source: "herdr:pi",
          agent: "pi",
          kind: "path",
          value: path,
        },
        { path: missing },
      ),
      false,
    );
    for (const [observed, expected] of [
      [path, loop],
      [loop, path],
    ])
      assert.throws(
        () => sameObservedSessionPath(observed, expected),
        /could not canonicalize exact Pi session path.*ELOOP/,
      );
    assert.equal(
      matchesExpectedSession(
        {
          source: "herdr:pi",
          agent: "pi",
          kind: "path",
          value: other,
        },
        { id: "agent-session", path },
      ),
      false,
    );
    for (const [expected, matches] of [
      [{ id: "different-id", path: missing }, true],
      [{ id: "different-id" }, false],
      [{ id: "different-id", path: join(root, "also-missing.jsonl") }, false],
    ] as const)
      assert.equal(
        matchesExpectedSession(
          { source: "herdr:pi", agent: "pi", kind: "path", value: missing },
          expected,
        ),
        matches,
      );
    assert.equal(readPiSessionHeaderId(missing), undefined);
    writeFileSync(missing, "");
    assert.equal(readPiSessionHeaderId(missing), undefined);
    for (const [expected, matches] of [
      [{ id: "agent-session", path: missing }, true],
      [{ id: "agent-session" }, false],
      [{ id: "agent-session", path }, false],
    ] as const)
      assert.equal(
        matchesExpectedSession(
          { source: "herdr:pi", agent: "pi", kind: "path", value: missing },
          expected,
        ),
        matches,
      );
    assert.deepEqual(readFileSync(missing), Buffer.alloc(0));
    assert.equal(statSync(missing).size, 0);
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id: "agent-session",
      timestamp: new Date().toISOString(),
      cwd: root,
    });
    writeFileSync(missing, header);
    assert.equal(readPiSessionHeaderId(missing), "agent-session");
    for (const [expected, matches] of [
      [{ id: "different-id", path: missing }, false],
      [{ id: "agent-session", path: missing }, true],
      [{ path: missing }, true],
      [{ id: "agent-session" }, true],
      [{ id: "different-id" }, false],
    ] as const)
      assert.equal(
        matchesExpectedSession(
          { source: "herdr:pi", agent: "pi", kind: "path", value: missing },
          expected,
        ),
        matches,
      );
    assert.equal(readFileSync(missing, "utf8"), header);
    for (const content of [
      "{}",
      "not JSON",
      " ",
      JSON.stringify({ type: "session", id: 123 }),
      JSON.stringify({ type: "session", id: "" }),
      JSON.stringify({ type: "message", id: "agent-session" }),
      `not JSON\n${header}\n`,
    ]) {
      writeFileSync(missing, content);
      assert.throws(() => readPiSessionHeaderId(missing));
      for (const expected of [{ id: "agent-session", path: missing }, { id: "agent-session" }])
        assert.equal(
          matchesExpectedSession(
            { source: "herdr:pi", agent: "pi", kind: "path", value: missing },
            expected,
          ),
          false,
        );
      assert.equal(readFileSync(missing, "utf8"), content);
    }
    assert.throws(() => readPiSessionHeaderId(root), /EISDIR/);
    assert.equal(
      matchesExpectedSession(
        { source: "herdr:pi", agent: "pi", kind: "path", value: root },
        { id: "agent-session", path: root },
      ),
      false,
    );
    assert.throws(
      () =>
        matchesExpectedSession(
          { source: "herdr:pi", agent: "pi", kind: "path", value: loop },
          { id: "agent-session", path: loop },
        ),
      /could not canonicalize exact Pi session path.*ELOOP/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(
    matchesExpectedSession(
      {
        source: "herdr:pi",
        agent: "pi",
        kind: "id",
        value: "agent-session",
      },
      { id: "agent-session", path: "/tmp/other-session.jsonl" },
    ),
    true,
  );
});

test("inspection matches canonical native path identities and rejects missing paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-inspection-session-"));
  const path = join(root, "agent-session.jsonl");
  const alias = join(root, "alias-session.jsonl");
  const missing = join(root, "missing-session.jsonl");
  writeFileSync(
    path,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "session",
      timestamp: new Date().toISOString(),
      cwd: "/tmp",
    })}\n`,
  );
  symlinkSync(path, alias);
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  let reads = 0;
  const pi = {
    exec: async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get")
        return response({
          agent: {
            workspace_id: "workspace",
            pane_id: "pane",
            agent_session: {
              source: "herdr:pi",
              agent: "pi",
              kind: "path",
              value: alias,
            },
          },
        });
      if (args[0] === "agent" && args[1] === "read") {
        reads++;
        return { code: 0, stdout: "recent output", stderr: "" };
      }
      if (args[0] === "pane" && args[1] === "process-info")
        return { code: 1, stdout: "", stderr: "unavailable" };
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  } as any;

  try {
    const snapshot = await inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
      workspaceId: "workspace",
      paneId: "pane",
      piSessionId: "session",
      piSessionFile: path,
    });
    assert.equal(snapshot.recentOutput, "recent output");
    assert.equal(reads, 1);

    const originalExec = pi.exec;
    pi.exec = async (_command: string, args: string[]) => {
      if (args[0] === "agent" && args[1] === "get")
        return response({
          agent: {
            workspace_id: "workspace",
            pane_id: "pane",
            agent_session: {
              source: "herdr:pi",
              agent: "pi",
              kind: "path",
              value: missing,
            },
          },
        });
      return originalExec(_command, args);
    };
    await assert.rejects(
      inspectHerdrAgent(pi, { cwd: "/tmp" } as any, {
        workspaceId: "workspace",
        paneId: "pane",
        piSessionId: "session",
      }),
      /Inspection target identity did not match/,
    );
    assert.equal(reads, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session identity requires the native Pi AgentSessionInfo", () => {
  const valid = {
    source: "herdr:pi",
    agent: "pi",
    kind: "id" as const,
    value: "agent-session",
  };
  assert.deepEqual(sessionIdentity(valid), {
    kind: "id",
    value: "agent-session",
  });
  for (const invalid of [
    { ...valid, source: "other" },
    { ...valid, agent: "claude" },
    { ...valid, kind: "other" },
    { ...valid, value: "" },
    { kind: "id", value: valid.value },
  ]) {
    assert.equal(sessionIdentity(invalid), undefined);
    assert.equal(matchesExpectedSession(invalid, { id: "agent-session" }), false);
  }
  assert.deepEqual(sessionIdentity({ ...valid, kind: "path", value: "/tmp/session.jsonl" }), {
    kind: "path",
    value: "/tmp/session.jsonl",
  });
});

test("Herdr session helpers preserve native IDs and canonical exact paths", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-session-helpers-"));
  try {
    const path = join(root, "session.jsonl");
    writeFileSync(path, '{"type":"session","id":"header-id"}\n');
    const pathAgent = {
      agent_session: {
        source: "herdr:pi",
        agent: "pi",
        kind: "path",
        value: path,
      },
    };
    assert.equal(herdrSessionId(pathAgent), "header-id");
    assert.equal(
      supervisedSessionFile(pathAgent, "ignored", () => undefined),
      realpathSync(path),
    );
    assert.equal(
      herdrSessionId({
        agent_session: {
          source: "herdr:pi",
          agent: "pi",
          kind: "id",
          value: "native-id",
        },
      }),
      "native-id",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("close accepts a same-workspace tab move without historical tab identity", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const processInfo = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
  };
  const calls: string[][] = [];
  let closed = false;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-2",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-2",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list") return response({ tabs: [{ tab_id: "tab-2" }] });
      if (key === "pane process-info") return response({ process_info: processInfo });
      if (key === "pane close") {
        closed = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (key === "agent list") return response({ agents: closed ? [] : [] });
      if (key === "pane list") return response({ panes: [] });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    await closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
      paneId: "pane-1",
      workspaceId: "workspace-1",
      cwd: "/tmp",
      session: { id: "session-1" },
    });
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(closed, true);
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    true,
  );
  assert.equal(
    calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
    false,
  );
});

test("close accepts exact pane_not_found after a full server restore", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list") return response({ tabs: [{ tab_id: "tab-1" }] });
      if (key === "pane process-info")
        return {
          code: 1,
          stdout: JSON.stringify({
            id: "cli:pane:process_info",
            error: { code: "pane_not_found", message: "pane not found" },
          }),
          stderr: "",
        };
      throw new Error(`unexpected or destructive Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    await closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
      paneId: "pane-1",
      workspaceId: "workspace-1",
      cwd: "/tmp",
      session: { id: "session-1" },
    });
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.deepEqual(
    calls.map((args) => args.slice(0, 2)),
    [
      ["agent", "get"],
      ["pane", "get"],
      ["tab", "list"],
      ["pane", "process-info"],
    ],
  );
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    false,
    "a missing pane is already physically closed",
  );
});

test("completed agent shell transition closes the pane without stop keys", async (t) => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  let closed = false;
  let conflict = false;
  let reappearedWithoutSession = false;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info:
            processInfoCalls++ === 0
              ? running
              : processInfoCalls === 3
                ? { pane_id: "pane-1", shell_pid: 10 }
                : shell,
        });
      if (key === "pane run" || key === "pane wait-output") return response({});
      if (key === "pane close") {
        closed = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (key === "agent list")
        return response({
          agents:
            !closed && (conflict || reappearedWithoutSession) && processInfoCalls >= 5
              ? [
                  {
                    name: "agent-1",
                    pane_id: "pane-1",
                    terminal_id: "terminal-1",
                    workspace_id: "workspace-1",
                    tab_id: "tab-1",
                    cwd: "/tmp",
                    ...(!reappearedWithoutSession && {
                      agent_session: { ...session, value: "replacement-session" },
                    }),
                  },
                ]
              : [],
        });
      if (key === "pane list") return response({ panes: closed ? [] : [{ pane_id: "pane-1" }] });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    for (const variant of ["disappeared", "conflicting session", "reappeared without session"]) {
      await t.test(variant, async () => {
        conflict = variant === "conflicting session";
        reappearedWithoutSession = variant === "reappeared without session";
        calls.length = 0;
        processInfoCalls = 0;
        closed = false;
        const close = closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
          paneId: "pane-1",
          tabId: "tab-1",
          workspaceId: "workspace-1",
          cwd: "/tmp",
          session: { id: "session-1" },
          allowPostCompletionTransition: true,
        });
        if (!conflict && !reappearedWithoutSession) await close;
        else if (conflict) await assert.rejects(close, /agent ownership changed/);
        else await assert.rejects(close, /agent registration reappeared/);
        assert.equal(closed, !conflict && !reappearedWithoutSession);
        assert.equal(processInfoCalls, 5);
        assert.equal(
          calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
          false,
        );
        assert.match(
          calls.find((args) => args[0] === "pane" && args[1] === "run")?.[3] ?? "",
          /^echo __PI_HERDSMAN_READY_[0-9a-f-]{36}__$/,
        );
        assert.equal(calls.filter((args) => args[0] === "pane" && args[1] === "run").length, 1);
        assert.equal(
          calls.filter((args) => args[0] === "pane" && args[1] === "close").length,
          Number(closed),
        );
      });
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("post-completion cleanup accepts only a complete shell-only initial snapshot", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });

  try {
    for (const initial of ["complete", "incomplete", "multiprocess"] as const) {
      const shellOnly = {
        pane_id: "pane-1",
        shell_pid: 10,
        foreground_process_group_id: 10,
        ...(initial === "incomplete"
          ? {}
          : { foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }] }),
      };
      const afterCompletion =
        initial === "multiprocess"
          ? {
              ...shellOnly,
              foreground_processes: [
                { pid: 10, argv0: "/bin/zsh" },
                { pid: 13, argv0: "prompt-helper" },
              ],
            }
          : shellOnly;
      const calls: string[][] = [];
      let closed = false;
      let processInfoCalls = 0;
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent get")
            return response({
              agent: {
                name: "agent-1",
                pane_id: "pane-1",
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                cwd: "/tmp",
                agent_session: session,
              },
            });
          if (key === "pane get")
            return response({
              pane: {
                pane_id: "pane-1",
                terminal_id: "terminal-1",
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                cwd: "/tmp",
                agent_session: session,
              },
            });
          if (key === "tab list")
            return response({
              tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
            });
          if (key === "pane process-info")
            return response({
              process_info: processInfoCalls++ === 0 ? shellOnly : afterCompletion,
            });
          if (key === "pane run" || key === "pane wait-output")
            return { code: 0, stdout: "", stderr: "" };
          if (key === "pane close") {
            closed = true;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (key === "agent list")
            return response({
              agents: closed
                ? []
                : [
                    {
                      name: "agent-1",
                      pane_id: "pane-1",
                      terminal_id: "terminal-1",
                      workspace_id: "workspace-1",
                      tab_id: "tab-1",
                      cwd: "/tmp",
                      agent_session: session,
                    },
                  ],
            });
          if (key === "pane list")
            return response({ panes: closed ? [] : [{ pane_id: "pane-1" }] });
          throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
        },
      } as any;

      const close = closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
        allowPostCompletionTransition: true,
      });
      if (initial === "complete") await close;
      else await assert.rejects(close, /process ownership is unproven/);
      assert.equal(closed, initial === "complete");
      assert.equal(
        calls.some((args) => args[0] === "pane" && args[1] === "run"),
        initial === "complete",
        "incomplete and multiprocess transition observations fail before readiness",
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("shared process-group equality cannot hide a completed shell transition", async (t) => {
  const now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => now + elapsed);
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [
      { pid: 10, argv0: "/bin/zsh" },
      { pid: 99, argv0: "/usr/bin/pi" },
    ],
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const surviving = {
    ...running,
    foreground_processes: [
      { pid: 10, argv0: "/bin/zsh" },
      { pid: 99, argv0: "/usr/bin/pi" },
    ],
  };
  const calls: string[][] = [];
  let processCalls = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info") {
        if (++processCalls > 3) elapsed += 30_000;
        return response({
          process_info: processCalls === 1 ? running : processCalls === 2 ? shell : surviving,
        });
      }
      if (key === "pane run" || key === "pane wait-output")
        return { code: 0, stdout: "", stderr: "" };
      if (key === "agent list") return response({ agents: [] });
      throw new Error(`unexpected or destructive Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    await assert.rejects(
      closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
        allowPostCompletionTransition: true,
      }),
      /did not become an available shell/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(processCalls, 4, "the shell transition was revalidated after its marker");
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    false,
  );
});

test("strict close rejects a completed agent shell transition", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info: processInfoCalls++ === 0 ? running : shell,
        });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;

  try {
    await assert.rejects(
      closeHerdrPane(pi, { cwd: "/tmp" } as any, "agent-1", {
        paneId: "pane-1",
        tabId: "tab-1",
        workspaceId: "workspace-1",
        cwd: "/tmp",
        session: { id: "session-1" },
      }),
      /process ownership is unproven/,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
  assert.equal(
    calls.some((args) => args[0] === "pane" && args[1] === "close"),
    false,
  );
  assert.equal(
    calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
    false,
  );
});

test("pre-launch rollback closes only its exact terminal without process proof", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  try {
    for (const terminalId of ["terminal-1", "replacement-terminal"]) {
      const calls: string[][] = [];
      let present = true;
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent list") return response({ agents: [] });
          if (key === "tab list")
            return response({
              tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
            });
          if (key === "pane get")
            return response({
              pane: {
                pane_id: "pane-1",
                terminal_id: terminalId,
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                cwd: "/tmp",
              },
            });
          if (key === "pane close") {
            present = false;
            return response({});
          }
          if (key === "pane list")
            return response({ panes: present ? [{ pane_id: "pane-1" }] : [] });
          throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
        },
      } as any;
      const attempt = {
        herdrAgent: "agent-1",
        workspaceId: "workspace-1",
        tabId: "tab-1",
        paneId: "pane-1",
        terminalId: "terminal-1",
        cwd: "/tmp",
        createdTab: false,
        launchMayHaveStarted: false,
      };
      if (terminalId === "terminal-1")
        await rollbackHerdrStart(pi, { cwd: "/tmp" } as any, attempt);
      else
        await assert.rejects(
          rollbackHerdrStart(pi, { cwd: "/tmp" } as any, attempt),
          /ownership is unproven/,
        );
      assert.equal(
        calls.some((args) => args[1] === "process-info" || args[1] === "send-keys"),
        false,
      );
      assert.equal(
        calls.some((args) => args[1] === "close"),
        terminalId === "terminal-1",
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("rollback refuses malformed or taken-over process ownership before cleanup", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const calls: string[][] = [];
  let processObservations: unknown[] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "agent list")
        return response({ agents: [{ name: "agent-1", pane_id: "pane-1" }] });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            terminal_id: "terminal-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({ process_info: processObservations.shift() });
      if (key === "agent send-keys") throw new Error("stop keys should not be sent");
      if (key === "pane close" || key === "tab close")
        throw new Error("created resources should not be closed");
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    for (const observations of [
      [[]],
      [
        {
          pane_id: "pane-1",
          shell_pid: 10,
          foreground_process_group_id: 20,
          foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
        },
        {
          pane_id: "pane-1",
          shell_pid: 99,
          foreground_process_group_id: 99,
          foreground_processes: [{ pid: 99, argv0: "/bin/zsh" }],
        },
      ],
    ]) {
      processObservations = observations;
      calls.length = 0;
      await assert.rejects(
        rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
          herdrAgent: "agent-1",
          workspaceId: "workspace-1",
          tabId: "tab-1",
          paneId: "pane-1",
          terminalId: "terminal-1",
          cwd: "/tmp",
          createdTab: false,
          launchMayHaveStarted: true,
          shellProcess: {
            pane_id: "pane-1",
            shell_pid: 10,
            foreground_process_group_id: 10,
            foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
          },
          sessionReference: { id: session.value },
        }),
        /process ownership is unproven/,
      );
      assert.equal(
        calls.some((args) => args[1] === "send-keys"),
        false,
      );
      assert.equal(
        calls.some((args) => args[1] === "close"),
        false,
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("rollback proves the boundary before keys and resources before close", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-rollback-session-"));
  const sessionPath = join(root, "missing-session.jsonl");
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "path" as const,
    value: sessionPath,
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv0: "/usr/bin/pi" }],
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const pane = {
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    terminal_id: "terminal-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  let panePresent = true;
  let malformedSettlement = true;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent get")
        return response({
          agent: {
            name: "agent-1",
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            cwd: "/tmp",
            agent_session: session,
          },
        });
      if (key === "agent list")
        return response(
          processInfoCalls < 2
            ? { agents: [{ ...pane, name: "agent-1" }] }
            : malformedSettlement
              ? { agents: null }
              : { agents: [] },
        );
      if (key === "pane get") return response({ pane });
      if (key === "pane list") return response({ panes: panePresent ? [pane] : [] });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info: processInfoCalls++ < 2 ? running : shell,
        });
      if (key === "agent send-keys") return { code: 0, stdout: "", stderr: "" };
      if (key === "pane close") {
        assert.equal(panePresent, true);
        panePresent = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;

  const attempt = {
    herdrAgent: "agent-1",
    workspaceId: "workspace-1",
    tabId: "tab-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    cwd: "/tmp",
    createdTab: false,
    launchMayHaveStarted: true,
    shellProcess: shell,
    sessionReference: { path: sessionPath },
  };

  try {
    await assert.rejects(
      rollbackHerdrStart(pi, { cwd: "/tmp" } as any, attempt),
      /agent list ownership proof is unavailable/,
    );
    assert.equal(
      calls.some((args) => args[1] === "send-keys"),
      true,
    );
    assert.equal(
      calls.some((args) => args[1] === "close"),
      false,
    );
    calls.length = 0;
    processInfoCalls = 0;
    malformedSettlement = false;
    await rollbackHerdrStart(pi, { cwd: "/tmp" } as any, attempt);
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
    rmSync(root, { recursive: true, force: true });
  }

  assert.deepEqual(
    calls.map((args) => args.slice(0, 2).join(" ")),
    [
      "agent list",
      "agent get",
      "pane get",
      "tab list",
      "pane process-info",
      "agent get",
      "pane get",
      "tab list",
      "pane process-info",
      "agent send-keys",
      "agent list",
      "pane get",
      "pane process-info",
      "agent list",
      "pane get",
      "pane process-info",
      "tab list",
      "pane get",
      "pane process-info",
      "agent list",
      "pane get",
      "pane process-info",
      "tab list",
      "agent list",
      "pane close",
      "agent list",
      "pane list",
    ],
  );
  assert.equal(panePresent, false);
});

test("rollback cleans an exited created pane", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const calls: string[][] = [];
  let panePresent = true;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent list") return response({ agents: [] });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane list")
        return response({
          panes: panePresent ? [{ pane_id: "pane-1", tab_id: "tab-1" }] : [],
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "pane-1",
            workspace_id: "workspace-1",
            tab_id: "tab-1",
            terminal_id: "terminal-1",
            cwd: "/tmp",
          },
        });
      if (key === "pane process-info") return response({ process_info: shell });
      if (key === "pane close") {
        assert.equal(panePresent, true);
        panePresent = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;
  await rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
    herdrAgent: "agent-1",
    workspaceId: "workspace-1",
    tabId: "tab-1",
    paneId: "pane-1",
    terminalId: "terminal-1",
    cwd: "/tmp",
    createdTab: false,
    launchMayHaveStarted: true,
    shellProcess: shell,
    sessionReference: { id: "session-1" },
  });
  assert.equal(calls.filter((args) => args[0] === "pane" && args[1] === "close").length, 1);
  assert.equal(panePresent, false);
  assert.equal(calls.filter((args) => args[0] === "agent" && args[1] === "list").length, 4);
  assert.equal(
    calls.some((args) => args[1] === "send-keys"),
    false,
  );
  if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
  else environment.HERDR_WORKSPACE_ID = previousWorkspace;
});

test("managed rollback does not interrupt an already-restored shell", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });

  try {
    for (const agentDisappears of [true, false]) {
      const calls: string[][] = [];
      let agentLists = 0;
      let panePresent = true;
      let processInfoCalls = 0;
      const managed = {
        name: "agent-1",
        pane_id: "pane-1",
        workspace_id: "workspace-1",
        tab_id: "tab-1",
        cwd: "/tmp",
        agent_session: session,
      };
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent list") {
            agentLists++;
            if (!agentDisappears && agentLists > 3) advanceHerdrTestClock?.(30_000);
            return response({
              agents: agentDisappears && agentLists > 2 ? [] : [managed],
            });
          }
          if (key === "agent get") return response({ agent: managed });
          if (key === "pane get")
            return response({
              pane: {
                pane_id: "pane-1",
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                terminal_id: "terminal-1",
                cwd: "/tmp",
                agent_session: session,
              },
            });
          if (key === "tab list")
            return response({
              tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
            });
          if (key === "pane process-info") {
            processInfoCalls++;
            return response({ process_info: shell });
          }
          if (key === "pane close") {
            panePresent = false;
            return { code: 0, stdout: "", stderr: "" };
          }
          if (key === "pane list")
            return response({
              panes: panePresent ? [{ pane_id: "pane-1" }] : [],
            });
          throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
        },
      } as any;
      const rollback = rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
        herdrAgent: "agent-1",
        workspaceId: "workspace-1",
        tabId: "tab-1",
        paneId: "pane-1",
        terminalId: "terminal-1",
        cwd: "/tmp",
        createdTab: false,
        launchMayHaveStarted: true,
        shellProcess: shell,
        sessionReference: { id: "session-1" },
      });
      if (agentDisappears) await rollback;
      else
        await assert.rejects(
          rollback,
          /(did not settle back to its original shell|deadline exhausted)/,
        );
      assert.equal(
        calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
        false,
      );
      assert.equal(
        calls.some((args) => args[0] === "pane" && args[1] === "close"),
        agentDisappears,
      );
      assert.equal(agentLists > 2, true);
      assert.equal(processInfoCalls >= 2, true);
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("managed rollback does not interrupt an ambiguous shell process group", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const shellOnly = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const promptStarted = {
    ...shellOnly,
    foreground_processes: [
      { pid: 12, argv0: "/bin/zsh" },
      { pid: 13, argv0: "prompt-helper" },
    ],
  };
  const managed = {
    name: "agent-1",
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const calls: string[][] = [];
  let processInfoCalls = 0;
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "agent list") return response({ agents: [managed] });
      if (key === "agent get") return response({ agent: managed });
      if (key === "pane get")
        return response({
          pane: {
            ...managed,
            terminal_id: "terminal-1",
          },
        });
      if (key === "tab list")
        return response({
          tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
        });
      if (key === "pane process-info")
        return response({
          process_info: processInfoCalls++ === 0 ? shellOnly : promptStarted,
        });
      throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
    },
  } as any;

  try {
    await assert.rejects(
      rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
        herdrAgent: "agent-1",
        workspaceId: "workspace-1",
        tabId: "tab-1",
        paneId: "pane-1",
        terminalId: "terminal-1",
        cwd: "/tmp",
        createdTab: false,
        launchMayHaveStarted: true,
        shellProcess: shellOnly,
        sessionReference: { id: "session-1" },
      }),
      /foreground shell has unproven occupants/,
    );
    assert.equal(processInfoCalls, 2);
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "send-keys"),
      false,
    );
    assert.equal(
      calls.some((args) => (args[0] === "pane" || args[0] === "tab") && args[1] === "close"),
      false,
    );
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("rollback closes an exactly owned exited created tab despite cwd mismatch", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  try {
    for (const launchMayHaveStarted of [true, false]) {
      const calls: string[][] = [];
      let tabPresent = true;
      let panePresent = true;
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent list") return response({ agents: [] });
          if (key === "tab list")
            return response({
              tabs: tabPresent ? [{ tab_id: "tab-1", workspace_id: "workspace-1" }] : [],
            });
          if (key === "pane list")
            return response({
              panes: panePresent ? [{ pane_id: "pane-1", tab_id: "tab-1" }] : [],
            });
          if (key === "pane get")
            return response({
              pane: {
                pane_id: "pane-1",
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                terminal_id: "terminal-1",
                cwd: "/tmp",
              },
            });
          if (key === "pane process-info") return response({ process_info: shell });
          if (key === "pane close")
            throw new Error("created tab must not be closed through its root pane");
          if (key === "tab close") {
            assert.equal(tabPresent, true);
            assert.equal(panePresent, true);
            tabPresent = false;
            panePresent = false;
            return { code: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
        },
      } as any;
      await rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
        herdrAgent: "agent-1",
        workspaceId: "workspace-1",
        tabId: "tab-1",
        paneId: "pane-1",
        terminalId: "terminal-1",
        cwd: "/tmp/requested",
        createdTab: true,
        launchMayHaveStarted,
        shellProcess: shell,
        sessionReference: { id: "session-1" },
      });
      assert.deepEqual(
        calls.filter((args) => args[1] === "close").map((args) => args.slice(0, 3)),
        [["tab", "close", "tab-1"]],
      );
      assert.equal(calls.filter((args) => args[1] === "process-info").length, 2);
      assert.equal(tabPresent, false);
      assert.equal(panePresent, false);
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("rollback carries the captured occupier through settlement and final cleanup", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const session = {
    source: "herdr:pi" as const,
    agent: "pi" as const,
    kind: "id" as const,
    value: "session-1",
  };
  const running = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 99,
    foreground_processes: [{ pid: 99, argv0: "/usr/bin/pi" }],
  };
  const shell = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const surviving = {
    ...shell,
    foreground_processes: [
      { pid: 12, argv0: "/bin/zsh" },
      { pid: 99, argv0: "/usr/bin/pi" },
    ],
  };
  const pane = {
    pane_id: "pane-1",
    workspace_id: "workspace-1",
    tab_id: "tab-1",
    terminal_id: "terminal-1",
    cwd: "/tmp",
    agent_session: session,
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });

  try {
    for (const createdTab of [false, true]) {
      for (const survivingAt of [
        "settlement",
        "final",
        "malformed",
        "truncated",
        "conflict",
        "tab-membership",
      ] as const) {
        if (survivingAt === "tab-membership" && !createdTab) continue;
        const calls: string[][] = [];
        let processCalls = 0;
        let agentLists = 0;
        let paneLists = 0;
        let tabPresent = true;
        let panePresent = true;
        const controller = new AbortController();
        const pi = {
          exec: async (_command: string, args: string[]) => {
            calls.push(args);
            const key = args.slice(0, 2).join(" ");
            if (key === "agent list") {
              agentLists++;
              return response({
                agents:
                  agentLists === 1
                    ? [{ name: "agent-1", pane_id: "pane-1" }]
                    : survivingAt === "conflict" && agentLists === 5
                      ? [{ name: "replacement", pane_id: "pane-1" }]
                      : [],
              });
            }
            if (key === "agent get")
              return response({
                agent: {
                  name: "agent-1",
                  pane_id: "pane-1",
                  workspace_id: "workspace-1",
                  tab_id: "tab-1",
                  cwd: "/tmp",
                  agent_session: session,
                },
              });
            if (key === "agent send-keys") {
              controller.signal.throwIfAborted();
              return { code: 0, stdout: "", stderr: "" };
            }
            if (key === "pane get") return response({ pane });
            if (key === "tab list")
              return response({
                tabs: tabPresent ? [{ tab_id: "tab-1", workspace_id: "workspace-1" }] : [],
              });
            if (key === "pane list") {
              paneLists++;
              return response({
                panes: panePresent
                  ? [
                      { ...pane, tab_id: "tab-1" },
                      ...(survivingAt === "tab-membership" && paneLists === 2
                        ? [{ pane_id: "other-pane", tab_id: "tab-1" }]
                        : []),
                    ]
                  : [],
              });
            }
            if (key === "pane process-info") {
              processCalls++;
              if (survivingAt === "settlement" && processCalls === 3) controller.abort();
              const finalObservation =
                survivingAt === "final"
                  ? surviving
                  : survivingAt === "malformed"
                    ? {
                        ...shell,
                        foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }, { pid: "invalid" }],
                      }
                    : survivingAt === "truncated"
                      ? {
                          ...shell,
                          foreground_processes: [
                            { pid: 12, argv0: "/bin/zsh" },
                            ...Array.from({ length: 8 }, (_, index) => ({
                              pid: index + 20,
                              argv0: "prompt-helper",
                            })),
                          ],
                        }
                      : shell;
              const process =
                processCalls <= 2
                  ? running
                  : survivingAt === "settlement" && processCalls === 3
                    ? surviving
                    : survivingAt !== "settlement" && processCalls === 6
                      ? finalObservation
                      : shell;
              return response({ process_info: process });
            }
            if (key === "pane close") {
              panePresent = false;
              return { code: 0, stdout: "", stderr: "" };
            }
            if (key === "tab close") {
              tabPresent = false;
              panePresent = false;
              return { code: 0, stdout: "", stderr: "" };
            }
            throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
          },
        } as any;

        await assert.rejects(
          rollbackHerdrStart(
            pi,
            { cwd: "/tmp" } as any,
            {
              herdrAgent: "agent-1",
              workspaceId: "workspace-1",
              tabId: "tab-1",
              paneId: "pane-1",
              terminalId: "terminal-1",
              cwd: "/tmp",
              createdTab,
              launchMayHaveStarted: true,
              shellProcess: shell,
              sessionReference: { id: "session-1" },
            },
            controller.signal,
          ),
        );
        if (survivingAt === "conflict") assert.equal(agentLists, 5);
        assert.ok(calls.some((args) => args[1] === "send-keys"));
        assert.equal(
          calls.some((args) => args[0] === "pane" && args[1] === "close"),
          false,
        );
        assert.equal(
          calls.some((args) => args[0] === "tab" && args[1] === "close"),
          false,
        );
      }
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("uncertain rollback requires a complete singleton shell without a captured occupier", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const shell = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
  };
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  try {
    for (const foreground_processes of [
      [
        { pid: 12, argv0: "/bin/zsh" },
        { pid: 13, argv0: "prompt-helper" },
      ],
      [
        { pid: 12, argv0: "/bin/zsh" },
        { pid: 99, argv0: "/usr/bin/pi" },
      ],
    ]) {
      const calls: string[][] = [];
      const pi = {
        exec: async (_command: string, args: string[]) => {
          calls.push(args);
          const key = args.slice(0, 2).join(" ");
          if (key === "agent list") return response({ agents: [] });
          if (key === "tab list")
            return response({
              tabs: [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
            });
          if (key === "pane get")
            return response({
              pane: {
                pane_id: "pane-1",
                workspace_id: "workspace-1",
                tab_id: "tab-1",
                terminal_id: "terminal-1",
                cwd: "/tmp",
              },
            });
          if (key === "pane process-info")
            return response({
              process_info: { ...shell, foreground_processes },
            });
          throw new Error(`unexpected or destructive Herdr call: ${args.join(" ")}`);
        },
      } as any;
      await assert.rejects(
        rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
          herdrAgent: "agent-1",
          workspaceId: "workspace-1",
          tabId: "tab-1",
          paneId: "pane-1",
          terminalId: "terminal-1",
          cwd: "/tmp",
          createdTab: false,
          launchMayHaveStarted: true,
          shellProcess: shell,
        }),
        /process ownership is unproven/,
      );
      assert.equal(
        calls.some((args) => args[1] === "close"),
        false,
      );
    }
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("exited-start rollback refuses agent, process, tab, and foreign-pane ownership changes", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "workspace-1";
  const shell = {
    pane_id: "pane-1",
    shell_pid: 10,
    foreground_process_group_id: 10,
    foreground_processes: [{ pid: 10, argv0: "/bin/zsh" }],
  };
  for (const changed of ["agent", "agent-list", "pid", "group", "tab", "panes"] as const) {
    const calls: string[][] = [];
    let agentLists = 0;
    const response = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify({ id: 1, result: value }),
      stderr: "",
    });
    const pi = {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        const key = args.slice(0, 2).join(" ");
        if (key === "agent list")
          return response(
            changed === "agent-list" && agentLists++ > 0
              ? {}
              : {
                  agents: changed === "agent" ? [{ name: "replacement", pane_id: "pane-1" }] : [],
                },
          );
        if (key === "tab list")
          return response({
            tabs: changed === "tab" ? [] : [{ tab_id: "tab-1", workspace_id: "workspace-1" }],
          });
        if (key === "pane list")
          return response({
            panes: [
              { pane_id: "pane-1", tab_id: "tab-1" },
              { pane_id: "replacement-pane", tab_id: "tab-1" },
            ],
          });
        if (key === "pane get")
          return response({
            pane: {
              pane_id: "pane-1",
              workspace_id: "workspace-1",
              tab_id: "tab-1",
              terminal_id: "terminal-1",
              cwd: "/tmp",
            },
          });
        if (key === "pane process-info")
          return response({
            process_info: {
              ...shell,
              ...(changed === "pid" ? { shell_pid: 11 } : {}),
              ...(changed === "group" ? { foreground_process_group_id: 11 } : {}),
            },
          });
        throw new Error("destructive cleanup must not run");
      },
    } as any;
    await assert.rejects(
      rollbackHerdrStart(pi, { cwd: "/tmp" } as any, {
        herdrAgent: "agent-1",
        workspaceId: "workspace-1",
        tabId: "tab-1",
        paneId: "pane-1",
        terminalId: "terminal-1",
        cwd: "/tmp",
        createdTab: changed === "panes",
        launchMayHaveStarted: true,
        shellProcess: shell,
        sessionReference: { id: "session-1" },
      }),
      /replacement agent|ownership is unproven|ownership proof is unavailable/,
    );
    assert.equal(
      calls.some((args) => args[1] === "close"),
      false,
    );
  }
  if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
  else environment.HERDR_WORKSPACE_ID = previousWorkspace;
});

const processInfo = {
  pane_id: "pane-1",
  shell_pid: 12,
  foreground_process_group_id: 34,
  foreground_processes: [{ pid: 99, argv0: "/usr/bin/pi" }],
};

test("run-scoped aliases are stable and distinct by incarnation", () => {
  assert.equal(herdrAgentAlias("ws", "agent", "run-1"), herdrAgentAlias("ws", "agent", "run-1"));
  assert.notEqual(herdrAgentAlias("ws", "agent", "run-1"), herdrAgentAlias("ws", "agent", "run-2"));
});

test("cwd comparisons accept equivalent symlink paths", () => {
  const real = mkdtempSync(join(tmpdir(), "pi-herdsman-cwd-"));
  const link = `${real}-link`;
  try {
    symlinkSync(real, link);
    assert.equal(sameCwd(real, link), true);
    assert.equal(sameCwd(link, real), true);
    assert.equal(sameCwd(join(real, "missing"), join(real, "missing")), true);
    assert.equal(sameCwd(join(real, "missing"), join(real, "other")), false);
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});

test(
  "cwd comparisons and pane startup accept Windows path representations",
  { skip: process.platform !== "win32" },
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-herdsman-cwd-"));
    try {
      const ordinary = realpathSync(cwd);
      const native = realpathSync.native(cwd);
      for (const observed of [ordinary, toNamespacedPath(cwd)]) {
        assert.equal(sameCwd(observed, native), true);
        const result = await startAgentCase("success", undefined, 30_000, {
          requested: native,
          observed,
        });
        assert.equal(result.failure, undefined);
        assert.equal(result.agentStarts, 1);
      }
      assert.equal(sameCwd(toNamespacedPath(cwd), dirname(cwd)), false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("running ownership includes shell and foreground process group", () => {
  assert.equal(sameRunningProcessOwner(processInfo, processInfo), true);
  assert.equal(sameRunningProcessOwner(processInfo, { ...processInfo, shell_pid: 13 }), false);
  assert.equal(
    sameRunningProcessOwner(processInfo, {
      ...processInfo,
      foreground_process_group_id: 35,
    }),
    false,
  );
});

test("process ownership handles optional foreground process groups", () => {
  const shell = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "pwsh.exe" }],
  };
  const cases = [
    ["Unix PGID and singleton shell", shell, true],
    [
      "Windows-style singleton shell without PGID",
      { ...shell, foreground_process_group_id: undefined },
      true,
    ],
    ["PGID-only shell proof", { ...shell, foreground_processes: undefined }, true],
    [
      "prompt hook child inside the shell process group settles",
      {
        ...shell,
        foreground_processes: [
          { pid: 13, argv0: "/opt/homebrew/bin/starship" },
          { pid: 12, argv0: "pwsh.exe" },
        ],
      },
      true,
    ],
    [
      // Predicate-only acceptance: with no shell allowlist an agent-like child in
      // the shell's own process group is indistinguishable from a prompt hook
      // here. Settlement additionally requires an empty agent list plus the
      // session, pane and lifecycle-lock proofs, which reject tracked agents.
      "agent-like child inside the shell process group is accepted",
      {
        ...shell,
        foreground_processes: [
          { pid: 12, argv0: "pwsh.exe" },
          { pid: 99, argv0: "/usr/bin/pi" },
        ],
      },
      true,
    ],
    [
      "prompt hook child without a reported group fails closed",
      {
        ...shell,
        foreground_process_group_id: undefined,
        foreground_processes: [
          { pid: 13, argv0: "/opt/homebrew/bin/starship" },
          { pid: 12, argv0: "pwsh.exe" },
        ],
      },
      false,
    ],
    [
      "busy foreground fails closed",
      { ...shell, foreground_processes: [{ pid: 99, argv0: "node" }] },
      false,
    ],
    ["empty foreground fails closed", { ...shell, foreground_processes: [] }, false],
    [
      "missing foreground proof fails closed",
      {
        ...shell,
        foreground_process_group_id: undefined,
        foreground_processes: undefined,
      },
      false,
    ],
    ["shell PID changes", { ...shell, shell_pid: 13 }, false],
    ["contradictory PGID fails closed", { ...shell, foreground_process_group_id: 99 }, false],
  ] as const;
  for (const [, observed, expected] of cases)
    assert.equal(sameShellProcessOwner(shell, observed), expected);

  const running = { ...shell, foreground_processes: [{ pid: 99 }] };
  assert.equal(sameShellProcessOwner(shell, { ...shell, shell_pid: undefined } as any), false);
  for (const [expectedProcess, observedProcess, expected] of [
    [
      { ...running, foreground_process_group_id: undefined },
      { ...running, foreground_process_group_id: undefined },
      true,
    ],
    [
      { ...running, foreground_process_group_id: undefined },
      {
        ...running,
        foreground_process_group_id: undefined,
        foreground_processes: [{ pid: 100 }],
      },
      false,
    ],
    [
      { ...running, foreground_process_group_id: undefined },
      {
        ...running,
        foreground_process_group_id: undefined,
        foreground_processes: undefined,
      },
      false,
    ],
    [
      {
        ...running,
        foreground_process_group_id: undefined,
        foreground_processes: undefined,
      },
      { ...running, foreground_process_group_id: undefined },
      false,
    ],
    [running, { ...running, foreground_process_group_id: undefined }, false],
    [{ ...running, foreground_process_group_id: undefined }, running, false],
    [running, { ...running, foreground_process_group_id: 99 }, false],
    [{ ...running, pane_id: undefined }, running, false],
    [running, { ...running, pane_id: "other-pane" }, false],
    [running, { ...running, shell_pid: 13 }, false],
  ] as const)
    assert.equal(sameRunningProcessOwner(expectedProcess, observedProcess), expected);
});

test("shell ownership uses captured identity without a shell allowlist", () => {
  const captured = {
    ...processInfo,
    foreground_process_group_id: 12,
    foreground_processes: [{ pid: 12, argv0: "pwsh.exe" }],
  };
  assert.equal(sameShellProcessOwner(captured, captured), true);
  assert.equal(
    sameShellProcessOwner(captured, {
      ...captured,
      foreground_processes: [{ pid: 12, argv0: "/bin/zsh" }],
    }),
    false,
  );
  assert.equal(
    sameShellProcessOwner({ ...processInfo, foreground_process_group_id: 20 }, captured),
    true,
  );
  // Interactive prompts run transient foreground children in the shell's own
  // process group; the captured shell identity still has to match its entry.
  // This comparison only applies when the expected observation carries a shell
  // capture (rollback and close/post-completion transitions). The stop path
  // passes the running-agent snapshot, which lists the agent, so it proves the
  // original shell through pid, foreground group, foreground presence and the
  // readiness marker rather than through argv0 continuity.
  assert.equal(
    sameShellProcessOwner(captured, {
      ...captured,
      foreground_processes: [
        { pid: 12, argv0: "pwsh.exe" },
        { pid: 13, argv0: "child" },
      ],
    }),
    true,
  );
  assert.equal(
    sameShellProcessOwner(captured, {
      ...captured,
      foreground_processes: [
        { pid: 13, argv0: "child" },
        { pid: 12, argv0: "/bin/zsh" },
      ],
    }),
    false,
  );
});

test("shell ownership rejects a captured terminal occupier that survives", () => {
  const running = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 99,
    foreground_processes: [{ pid: 99, argv0: "/usr/bin/pi" }],
  };
  const restored = {
    pane_id: "pane-1",
    shell_pid: 12,
    foreground_process_group_id: 12,
    foreground_processes: [
      { pid: 13, argv0: "/opt/homebrew/bin/mise" },
      { pid: 12, argv0: "/bin/zsh" },
    ],
  };
  assert.equal(sameShellProcessOwner(running, restored), true);
  assert.equal(terminalOccupierSurvived(running, restored), false);
  // The captured original process is still listed in the restored shell's
  // foreground group, so the pane has not settled.
  assert.equal(
    terminalOccupierSurvived(running, {
      ...restored,
      foreground_processes: [
        { pid: 13, argv0: "/opt/homebrew/bin/mise" },
        { pid: 99, argv0: "/usr/bin/pi" },
        { pid: 12, argv0: "/bin/zsh" },
      ],
    }),
    true,
  );
  // A different pid running the same executable is not the captured process.
  assert.equal(
    terminalOccupierSurvived(running, {
      ...restored,
      foreground_processes: [
        { pid: 98, argv0: "/usr/bin/pi" },
        { pid: 12, argv0: "/bin/zsh" },
      ],
    }),
    false,
  );
  // An occupier snapshot that also lists the pane shell does not turn the
  // settlement target into a surviving occupier.
  const withShell = {
    ...running,
    foreground_processes: [
      { pid: 12, argv0: "/bin/zsh" },
      { pid: 99, argv0: "/usr/bin/pi" },
    ],
  };
  assert.equal(terminalOccupierSurvived(withShell, restored), false);
  assert.equal(
    terminalOccupierSurvived(withShell, {
      ...restored,
      foreground_processes: [
        { pid: 99, argv0: "/usr/bin/pi" },
        { pid: 12, argv0: "/bin/zsh" },
      ],
    }),
    true,
  );
  // The legacy helper reports observed survival only; settlement uses a
  // separate positive disappearance proof for incomplete observations.
  assert.equal(terminalOccupierSurvived(undefined, restored), false);
  assert.equal(
    terminalOccupierSurvived(running, {
      ...restored,
      foreground_processes: undefined,
    }),
    false,
  );
  assert.equal(
    terminalOccupierSurvived(
      {
        ...running,
        foreground_processes: undefined,
      },
      restored,
    ),
    false,
  );
  // A prelaunch shell capture is an expected identity, never an occupier, so a
  // prompt-hook child of that capture is not mistaken for the original agent.
  assert.equal(sameShellProcessOwner(restored, restored), true);
});

test("worktree group scope derives project before linked worktrees exist", async () => {
  const calls: string[][] = [];
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const result = {
        source: {
          repo_key: "repo-key",
          repo_name: "project",
          source_workspace_id: "root",
        },
        worktrees:
          args.at(-1) === "linked"
            ? [
                { open_workspace_id: "root" },
                { open_workspace_id: "linked" },
                { open_workspace_id: "linked" },
                { open_workspace_id: null },
                { open_workspace_id: "" },
              ]
            : [],
      };
      return { code: 0, stdout: JSON.stringify({ id: 1, result }), stderr: "" };
    },
  } as any;
  const ctx = { cwd: "/tmp" } as any;
  const primary = await worktreeGroupScope(pi, ctx, "root");
  assert.deepEqual(primary, {
    repoKey: "repo-key",
    repoName: "project",
    primaryWorkspaceId: "root",
    workspaceIds: ["root"],
  });
  assert.deepEqual(calls, [["worktree", "list", "--workspace", "root"]]);
  const linked = await worktreeGroupScope(pi, ctx, "linked");
  assert.deepEqual(linked, {
    ...primary,
    workspaceIds: ["root", "linked"],
  });
  assert.deepEqual(
    worktreeGroupScopeFromTopology("linked", {
      source: {
        repo_key: "repo-key",
        repo_name: "project",
        source_workspace_id: "root",
      },
      worktrees: [{ open_workspace_id: "root" }, { open_workspace_id: "linked" }],
    }),
    linked,
  );
  assert.notEqual(linked.primaryWorkspaceId, "linked"); // /manager requires the primary workspace.
  assert.deepEqual(calls, [
    ["worktree", "list", "--workspace", "root"],
    ["worktree", "list", "--workspace", "linked"],
  ]);
});

test("worktree group scope fails closed on missing or inconsistent topology evidence", async () => {
  const ctx = { cwd: "/tmp" } as any;
  const scope = (source: any, worktrees: any) =>
    worktreeGroupScope(
      {
        exec: async () => ({
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: 1,
            result: { source, worktrees },
          }),
        }),
      } as any,
      ctx,
      "linked",
    );
  const source = {
    repo_key: "repo-key",
    repo_name: "project",
    source_workspace_id: "root",
  };
  for (const key of Object.keys(source)) {
    for (const value of [undefined, "", 42]) {
      await assert.rejects(
        scope({ ...source, [key]: value }, []),
        /Herdr project topology is unavailable/,
      );
    }
  }
  for (const worktrees of [undefined, null, {}]) {
    await assert.rejects(scope(source, worktrees), /Herdr project topology is unavailable/);
  }
  await assert.rejects(scope(undefined, []), /Herdr project topology is unavailable/);
  await assert.rejects(
    scope(source, [{ open_workspace_id: "other" }]),
    /Herdr project topology changed/,
  );
});

test("worktree group scope propagates native Herdr errors", async () => {
  for (const code of ["not_git_worktree", "workspace_not_found"]) {
    await assert.rejects(
      worktreeGroupScope(
        {
          exec: async () => ({
            code: 1,
            stdout: JSON.stringify({
              error: { code, message: "Native topology failure" },
            }),
            stderr: "",
          }),
        } as any,
        { cwd: "/tmp" } as any,
        "root",
      ),
      (failure: unknown) => {
        assert.ok(failure instanceof OperationError);
        assert.equal(failure.detail.details?.herdrCode, code);
        assert.equal(failure.detail.operation, "herdr worktree list");
        assert.equal(failure.message, "Native topology failure");
        return true;
      },
    );
  }
});

test("local repository discovery ignores inherited topology but checks explicit membership", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-local-repo-"));
  try {
    const checkout = join(root, "checkout");
    const common = join(checkout, ".git");
    const linked = join(root, "linked");
    const linkedGit = join(common, "worktrees", "linked");
    fs.mkdirSync(linkedGit, { recursive: true });
    fs.mkdirSync(linked);
    let membership: unknown = null;
    let cwd = checkout;
    const pathCaseVariant = process.platform === "win32" ? common.toUpperCase() : common;
    let reportedRepo = pathCaseVariant;
    let sourceWorkspace: string | undefined = "unrelated";
    const calls: string[][] = [];
    const pi = {
      exec: async (command: string, args: string[]) => {
        calls.push([command, ...args]);
        if (command === "git") {
          const value =
            args[2] === "--show-toplevel"
              ? cwd
              : args[2] === "--git-dir" && cwd === linked
                ? linkedGit
                : args[2] === "--git-dir" && cwd === checkout
                  ? pathCaseVariant
                  : common;
          return { code: 0, stdout: value, stderr: "" };
        }
        const result =
          args[0] === "workspace"
            ? { workspace: { workspace_id: "w", worktree: membership } }
            : {
                source: {
                  repo_key: reportedRepo,
                  repo_name: "repo",
                  source_workspace_id: sourceWorkspace,
                },
                worktrees: [],
              };
        return {
          code: 0,
          stdout: JSON.stringify({ id: 1, result }),
          stderr: "",
        };
      },
    } as any;
    assert.equal((await localRepositoryScope(pi, { cwd } as any, "w")).isPrimary, true);
    assert.ok(calls.some((call) => call.join(" ") === `herdr worktree list --cwd ${cwd}`));
    sourceWorkspace = undefined;
    for (const variant of [
      { repoKey: common, membership: null },
      { repoKey: toNamespacedPath(common), membership: null },
      {
        repoKey: common,
        membership: {
          repo_key: toNamespacedPath(common),
          checkout_path: toNamespacedPath(checkout),
          is_linked_worktree: false,
        },
      },
    ]) {
      reportedRepo = variant.repoKey;
      membership = variant.membership;
      assert.equal((await localRepositoryScope(pi, { cwd } as any, "w")).repoKey, variant.repoKey);
    }
    reportedRepo = linked;
    await assert.rejects(
      localRepositoryScope(pi, { cwd } as any, "w"),
      /repository does not match/,
    );
    reportedRepo = common;
    membership = {
      repo_key: common,
      checkout_path: linked,
      is_linked_worktree: true,
    };
    await assert.rejects(localRepositoryScope(pi, { cwd } as any, "w"), /association/);
    membership = null;
    cwd = linked;
    assert.equal((await localRepositoryScope(pi, { cwd } as any, "w")).isPrimary, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supplied project topology skips only the redundant local worktree list", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-known-topology-"));
  try {
    const checkout = join(root, "checkout");
    const common = join(checkout, ".git");
    fs.mkdirSync(common, { recursive: true });
    const otherCommon = join(root, "other", ".git");
    fs.mkdirSync(otherCommon, { recursive: true });
    let actualCommon = common;
    let membership: any = {
      repo_key: common,
      checkout_path: checkout,
      is_linked_worktree: false,
    };
    const calls: string[][] = [];
    const pi = {
      exec: async (command: string, args: string[]) => {
        calls.push([command, ...args]);
        if (command === "git") {
          return {
            code: 0,
            stdout:
              args[2] === "--show-toplevel"
                ? checkout
                : args[2] === "--git-dir"
                  ? actualCommon
                  : actualCommon,
            stderr: "",
          };
        }
        const result =
          args[0] === "workspace"
            ? { workspace: { workspace_id: "w", worktree: membership } }
            : {
                source: { repo_key: common, repo_name: "repo" },
                worktrees: [],
              };
        return {
          code: 0,
          stdout: JSON.stringify({ id: 1, result }),
          stderr: "",
        };
      },
    } as any;
    const topology = {
      source: { repo_key: common, repo_name: "repo" },
      worktrees: [],
    };
    await localRepositoryScope(pi, { cwd: checkout } as any, "w", undefined, topology);
    assert.equal(
      calls.some((call) => call.join(" ").includes("worktree list")),
      false,
    );
    assert.equal(calls.filter((call) => call[1] === "workspace").length, 1);

    actualCommon = otherCommon;
    await assert.rejects(
      localRepositoryScope(pi, { cwd: checkout } as any, "w", undefined, topology),
      /repository does not match/,
    );
    actualCommon = common;
    membership = { ...membership, checkout_path: join(root, "other") };
    await assert.rejects(
      localRepositoryScope(pi, { cwd: checkout } as any, "w", undefined, topology),
      /association/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "directory identity accepts Windows case variants",
  { skip: process.platform !== "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "herdsman-directory-identity-"));
    const directory = join(root, "CaseSensitiveDirectory");
    fs.mkdirSync(directory);
    try {
      const caseVariant = directory.toLowerCase();
      assert.notEqual(directory, caseVariant);
      assert.equal(sameDirectory(directory, caseVariant), true);
      assert.equal(sameDirectory(directory, root), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("directory identity fails closed when filesystem IDs are unavailable", (t) => {
  let statCalls = 0;
  t.mock.method(fs.realpathSync, "native", ((path: fs.PathLike) =>
    String(path)) as typeof fs.realpathSync.native);
  t.mock.method(fs, "statSync", (() => {
    statCalls++;
    return {
      dev: 0n,
      ino: 0n,
      isDirectory: () => true,
    } as ReturnType<typeof fs.statSync>;
  }) as typeof fs.statSync);
  syncBuiltinESMExports();
  try {
    assert.equal(sameDirectory("C:\\Repo", "c:\\repo"), false);
    assert.equal(statCalls, 2, "path fallback was reached");
    assert.equal(sameDirectory("C:\\Repo", "C:\\Repo"), true);
    assert.equal(statCalls, 4, "path fallback was reached");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("existing-pane startup waits for shell readiness before starting Pi", async () => {
  const environment = globalThis.process.env;
  const previousWorkspace = environment.HERDR_WORKSPACE_ID;
  environment.HERDR_WORKSPACE_ID = "primary-workspace";
  const calls: string[][] = [];
  const extensionPath = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
  let releaseMarker!: () => void;
  let markerStarted!: () => void;
  const markerPending = new Promise<void>((resolve) => (releaseMarker = resolve));
  const markerSeen = new Promise<void>((resolve) => (markerStarted = resolve));
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "workspace get")
        return response({
          workspace: {
            worktree: { repo_key: "repo", is_linked_worktree: false },
          },
        });
      if (key === "worktree list")
        return response({
          source: {
            repo_key: "repo",
            repo_name: "project",
            source_workspace_id: "primary-workspace",
          },
          worktrees: [{ open_workspace_id: "existing-workspace" }],
        });
      if (key === "pane run") {
        markerStarted();
        return response({});
      }
      if (key === "pane wait-output") {
        await markerPending;
        return response({});
      }
      if (key === "pane process-info")
        return response({
          process_info: {
            pane_id: "existing-pane",
            shell_pid: 33,
            foreground_process_group_id: 33,
            foreground_processes: [{ pid: 33, argv0: "/bin/zsh" }],
          },
        });
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: "existing-pane",
              workspace_id: "existing-workspace",
              tab_id: "existing-tab",
              terminal_id: "existing-terminal",
              cwd: "/tmp/existing-agent",
            },
          ],
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "existing-pane",
            workspace_id: "existing-workspace",
            tab_id: "existing-tab",
            terminal_id: "existing-terminal",
            cwd: "/tmp/existing-agent",
          },
        });
      if (key === "agent start") return response({ agent: { name: "existing-agent" } });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;
  try {
    const starting = startHerdrAgentInPane(pi, { cwd: "/tmp/existing-agent" } as any, {
      agentDir: TEST_AGENT_DIR,
      label: "existing",
      runId: "existing-run",
      cwd: "/tmp/existing-agent",
      extensionPath,
      build: runtimeBuild("test", extensionPath),
      agentArgs: ["--session-id", "lead-session"],
      primaryWorkspaceId: "primary-workspace",
      workspaceId: "existing-workspace",
      tabId: "existing-tab",
      paneId: "existing-pane",
    });
    await markerSeen;
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
    releaseMarker();
    await starting;
    const starts = calls.filter((args) => args[0] === "agent" && args[1] === "start");
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0]!.slice(starts[0]!.indexOf("--") + 1), [
      "--extension",
      extensionPath,
      "--extension",
      TEST_INTEGRATION_PATH,
      "--session-id",
      "lead-session",
    ]);
  } finally {
    if (previousWorkspace === undefined) delete environment.HERDR_WORKSPACE_ID;
    else environment.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("Chief prepares and launches an exact Manager pane across workspaces", async (t) => {
  for (const scenario of [
    "reuse",
    "create",
    "resume",
    "wrong session",
    "duplicates",
    "conflict",
    "wrong workspace checkout",
    "occupied",
    "changed terminal",
    "changed primary workspace",
    "foreground job",
    "initial activity",
    "post-marker activity",
    "transient foreground evidence",
    "native busy",
    "artifact changed before Manager guard",
    "artifact changed while publishing Manager guard",
    "artifact changed before Coordinator dispatch",
    "expired retry",
    "persistent activity",
    "incomplete evidence",
    "incomplete post-marker evidence",
    "replacement shell",
    "replacement executable",
    "missing executable",
    "replacement during wait",
    "registration during wait",
    "session lost during wait",
    "session changed during settled sample",
    "session changed during marker confirmation",
    "session changed during dispatch confirmation",
    "Manager checkpoint budget",
    "Coordinator checkpoint budget",
    "cancelled during wait",
    "authority lost",
    "uncertain",
  ] as const) {
    await t.test(scenario, async (t) => {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "herdr-manager-")));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const commonDir = join(cwd, "git-common");
      fs.mkdirSync(commonDir);
      const workspaceId = "manager-workspace";
      const tabId = "manager-tab";
      const paneId = "manager-pane";
      const sessionId = randomUUID();
      const path = join(cwd, "manager.jsonl");
      writeFileSync(path, JSON.stringify({ type: "session", id: sessionId, cwd }) + "\n");
      let hasWorkspace = scenario !== "create";
      let hasTab = false;
      let markers = 0;
      let samples = 0;
      let markerSample = 0;
      let busy = false;
      let observedJob = false;
      let starts = 0;
      let diagnostics = 0;
      const admission: string[] = [];
      const controller = new AbortController();
      const now = Date.now.bind(Date);
      let elapsed = 0;
      const checkBudget = scenario.endsWith("checkpoint budget");
      const coordinator =
        scenario === "Coordinator checkpoint budget" ||
        scenario === "artifact changed before Coordinator dispatch" ||
        scenario.startsWith("session changed during");
      const checkpointCalls: Array<[string, number | undefined]> = [];
      const inMarkerRecheck = () => checkBudget && samples > 0 && markers === 0;
      const persistentForeground = [
        "foreground job",
        "incomplete evidence",
        "incomplete post-marker evidence",
        "missing executable",
      ].includes(scenario);
      if (
        persistentForeground ||
        scenario === "persistent activity" ||
        scenario === "expired retry"
      )
        t.mock.method(Date, "now", () => now() + elapsed);
      if (checkBudget) {
        const fixed = now();
        t.mock.method(Date, "now", () => fixed + elapsed);
      }
      const worktree = {
        checkout_path: cwd,
        repo_key: scenario === "conflict" ? cwd : commonDir,
        is_linked_worktree: false,
      };
      const pane = {
        pane_id: paneId,
        tab_id: tabId,
        workspace_id: workspaceId,
        terminal_id: "manager-terminal",
        cwd,
      };
      const mutations: string[] = [];
      let startedArgs: string[] | undefined;
      let authorityLost = false;
      const response = (result: unknown) => ({
        code: 0,
        stdout: JSON.stringify({ id: 1, result }),
        stderr: "",
      });
      const pi = {
        exec: async (command: string, args: string[], opts: { cwd: string; timeout?: number }) => {
          if (command === "git") {
            assert.equal(opts.cwd, cwd);
            const value = args.at(-1) === "--show-toplevel" ? cwd : commonDir;
            return { code: 0, stdout: value, stderr: "" };
          }
          const key = args.slice(0, 2).join(" ");
          switch (key) {
            case "api snapshot":
              if (inMarkerRecheck()) {
                checkpointCalls.push([key, opts.timeout]);
                elapsed += 400;
              }
              return response({
                snapshot: {
                  agents: [],
                  panes: [
                    ...(hasWorkspace ? [{ workspace_id: workspaceId, cwd }] : []),
                    ...(scenario === "duplicates" ? [{ workspace_id: "duplicate", cwd }] : []),
                  ],
                  workspaces: [
                    {
                      workspace_id: "chief-workspace",
                      worktree: { repo_key: "stale" },
                    },
                    ...(hasWorkspace
                      ? [
                          {
                            workspace_id: workspaceId,
                            ...(["create", "resume", "wrong workspace checkout"].includes(scenario)
                              ? {}
                              : { worktree }),
                          },
                        ]
                      : []),
                    ...(scenario === "duplicates" ? [{ workspace_id: "duplicate" }] : []),
                  ],
                },
              });
            case "workspace create":
              assert.equal(args.length, 5);
              assert.equal(args[2], "--cwd");
              assert.ok(sameDirectory(args[3]!, cwd));
              assert.equal(args[4], "--no-focus");
              mutations.push(key);
              hasWorkspace = true;
              return response({ workspace: { workspace_id: workspaceId } });
            case "workspace get":
              assert.deepEqual(args.slice(2), [workspaceId]);
              if (inMarkerRecheck()) checkpointCalls.push([key, opts.timeout]);
              return response({ workspace: { workspace_id: workspaceId, worktree } });
            case "worktree list":
              if (inMarkerRecheck()) {
                checkpointCalls.push([key, opts.timeout]);
                elapsed += 400;
              }
              assert.deepEqual(args.slice(2), ["--workspace", workspaceId]);
              const changedPrimary = hasTab && scenario === "changed primary workspace";
              return response({
                source: {
                  repo_key: commonDir,
                  repo_name: "project",
                  source_workspace_id: changedPrimary ? "other-workspace" : workspaceId,
                  source_checkout_path: scenario === "wrong workspace checkout" ? commonDir : cwd,
                },
                worktrees: changedPrimary ? [{ open_workspace_id: workspaceId }] : [],
              });
            case "tab create":
              assert.equal(args[3], workspaceId);
              assert.deepEqual(
                args.flatMap((arg, index) => (arg === "--env" ? [args[index + 1]] : [])),
                [`PI_CODING_AGENT_DIR=${TEST_AGENT_DIR}`],
              );
              mutations.push(key);
              hasTab = true;
              return response({ tab: { tab_id: tabId }, root_pane: pane });
            case "tab list":
              return response({
                tabs: hasTab ? [{ workspace_id: workspaceId, tab_id: tabId }] : [],
              });
            case "pane list":
              return response({ panes: hasTab ? [pane] : [] });
            case "agent list":
              return response({
                agents:
                  (authorityLost && scenario === "occupied") ||
                  (samples > 0 && scenario === "registration during wait")
                    ? [{ pane_id: paneId }]
                    : [],
              });
            case "pane process-info": {
              samples++;
              const initiallyBusy = [
                "initial activity",
                "persistent activity",
                "replacement shell",
                "replacement executable",
                "missing executable",
                "replacement during wait",
                "registration during wait",
                "session lost during wait",
                "cancelled during wait",
              ].includes(scenario);
              const otherGroup =
                !observedJob &&
                ((["post-marker activity", "authority lost"].includes(scenario) && markers === 1) ||
                  (scenario === "native busy" && starts === 1));
              observedJob ||= otherGroup;
              busy =
                otherGroup ||
                (initiallyBusy && samples === 1) ||
                scenario === "persistent activity" ||
                scenario === "replacement shell";
              const shellPid = scenario === "replacement shell" && samples > 1 ? 13 : 12;
              const argv0 =
                samples === 1
                  ? "/bin/sh"
                  : scenario === "replacement executable"
                    ? "/bin/bash"
                    : scenario === "missing executable"
                      ? undefined
                      : "/bin/sh";
              if (samples === 1) {
                if (scenario === "replacement during wait") pane.terminal_id = "replacement";
                if (
                  scenario === "session lost during wait" ||
                  scenario === "session changed during settled sample"
                )
                  writeFileSync(
                    path,
                    JSON.stringify({ type: "session", id: randomUUID(), cwd }) + "\n",
                  );
                if (scenario === "cancelled during wait") controller.abort(new Error("cancelled"));
              }
              if (
                (scenario === "session changed during marker confirmation" && samples === 2) ||
                (scenario === "session changed during dispatch confirmation" &&
                  markers === 1 &&
                  samples - markerSample === 2)
              )
                writeFileSync(
                  path,
                  JSON.stringify({ type: "session", id: randomUUID(), cwd }) + "\n",
                );
              if (scenario === "persistent activity" && samples === 2) elapsed += 2_000;
              if (scenario === "authority lost" && otherGroup) authorityLost = true;
              const incomplete =
                scenario === "incomplete evidence" ||
                (scenario === "incomplete post-marker evidence" && markers > 0);
              const identity = { pane_id: paneId, shell_pid: shellPid };
              if (
                persistentForeground &&
                (incomplete || scenario !== "incomplete post-marker evidence")
              ) {
                if (samples > 1) elapsed += 450;
              }
              if (scenario === "replacement shell") return response({ process_info: identity });
              if (scenario === "transient foreground evidence") {
                const phaseSample = samples - markerSample;
                const shell = { pid: shellPid, argv0 };
                const projections = [
                  undefined,
                  [shell],
                  [],
                  [shell, {}],
                  [shell, shell],
                  [shell],
                  [shell],
                  [shell],
                ];
                return response({
                  process_info: {
                    ...identity,
                    foreground_process_group_id:
                      phaseSample === 1 ? undefined : phaseSample === 6 ? 99 : shellPid,
                    foreground_processes: projections[phaseSample - 1],
                  },
                });
              }
              return response({
                process_info: {
                  ...identity,
                  foreground_process_group_id: otherGroup ? 99 : shellPid,
                  foreground_processes: incomplete
                    ? [{ pid: shellPid }, {}]
                    : scenario === "foreground job" || otherGroup
                      ? [{ pid: 99, argv0: "editor" }]
                      : [{ pid: shellPid, argv0 }, ...(busy ? [{ pid: 99 }] : [])],
                },
              });
            }
            case "pane run":
              assert.equal(busy, false);
              if (scenario === "transient foreground evidence") assert.equal(samples, 8);
              markerSample = samples;
              markers++;
              admission.push("marker");
              return response({});
            case "pane wait-output":
              return response({});
            case "pane get":
              if (inMarkerRecheck()) checkpointCalls.push([key, opts.timeout]);
              return response({ pane });
            case "pane read":
              diagnostics++;
              return response({});
            case "agent start":
              assert.equal(busy, false);
              if (scenario === "transient foreground evidence")
                assert.equal(samples - markerSample, 8);
              admission.push("native");
              starts++;
              startedArgs = args;
              if (scenario === "uncertain") throw new Error("lost launch acknowledgement");
              if (["native busy", "expired retry"].includes(scenario) && starts === 1)
                return {
                  code: 1,
                  stdout: "",
                  stderr: JSON.stringify({ error: { code: "agent_pane_busy", message: "busy" } }),
                };
              return response({ agent: { name: args[2] } });
            default:
              throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
          }
        },
      } as any;
      const ctx = { cwd: tmpdir() } as any;
      const options = {
        agentDir: TEST_AGENT_DIR,
        repository: { canonicalRepoKey: commonDir, checkoutPath: cwd },
        assertCurrentAuthority: async () => {
          if (scenario === "authority lost" && authorityLost)
            throw new Error("Chief authority lost");
        },
      };
      if (
        scenario === "duplicates" ||
        scenario === "conflict" ||
        scenario === "wrong workspace checkout"
      ) {
        await assert.rejects(
          prepareHerdrManagerPane(pi, ctx, options),
          scenario === "duplicates"
            ? /duplicate primary/
            : scenario === "conflict"
              ? /conflicting repository/
              : /primary workspace identity changed/,
        );
        assert.deepEqual(mutations, []);
        return;
      }
      const prepared = await prepareHerdrManagerPane(pi, ctx, options);
      assert.equal(prepared.createdWorkspace, scenario === "create");
      assert.deepEqual(
        mutations,
        scenario === "create" ? ["workspace create", "tab create"] : ["tab create"],
      );
      assert.equal(prepared.workspaceId, workspaceId);
      assert.equal(prepared.tabId, tabId);
      assert.equal(prepared.paneId, paneId);
      assert.equal(prepared.terminalId, pane.terminal_id);
      if (scenario === "occupied") authorityLost = true;
      if (scenario === "changed terminal") pane.terminal_id = "replacement";
      const session =
        coordinator || ["resume", "wrong session", "session lost during wait"].includes(scenario)
          ? { id: scenario === "wrong session" ? randomUUID() : sessionId, path }
          : { id: sessionId };
      const extensionPath = join(cwd, "extension.js");
      writeFileSync(extensionPath, "original");
      const launchOptions = {
        ...options,
        extensionPath,
        build: runtimeBuild("test", extensionPath),
        pane: prepared,
        session,
        signal: controller.signal,
        assertCurrentAuthority: async () => {
          await options.assertCurrentAuthority();
          admission.push("authority");
          if (scenario === "expired retry" && starts === 1) elapsed += 2_000;
          if (
            markers > 0 &&
            (scenario === "artifact changed before Manager guard" ||
              scenario === "artifact changed before Coordinator dispatch")
          )
            writeFileSync(extensionPath, "replacement");
        },
        beforeNativeLaunch: async () => {
          admission.push("commit");
          if (scenario === "artifact changed while publishing Manager guard") {
            await Promise.resolve();
            writeFileSync(extensionPath, "replacement");
          }
        },
      };
      const launching = coordinator
        ? startHerdrCoordinatorInPane(pi, ctx, {
            ...launchOptions,
            ...prepared,
            label: "lead",
            runId: sessionId,
            agentArgs: ["--session", path],
          })
        : startHerdrManagerInPane(pi, ctx, launchOptions);
      switch (scenario) {
        case "artifact changed before Manager guard":
        case "artifact changed while publishing Manager guard":
        case "artifact changed before Coordinator dispatch":
          await assert.rejects(launching, (failure) =>
            assertIncompatibleLaunchFailure(failure, false),
          );
          assert.equal(starts, 0);
          assert.deepEqual(admission, [
            "authority",
            "marker",
            "authority",
            ...(scenario === "artifact changed while publishing Manager guard" ? ["commit"] : []),
          ]);
          break;
        case "changed primary workspace":
          await assert.rejects(launching, /require an existing primary Git workspace/);
          assert.equal(markers, 0);
          assert.equal(startedArgs, undefined);
          break;
        case "wrong session":
        case "changed terminal":
          await assert.rejects(
            launching,
            scenario === "wrong session"
              ? /does not match the exact Manager session/
              : /terminal identity changed/,
          );
          assert.equal(markers, 0);
          assert.equal(startedArgs, undefined);
          break;
        case "occupied":
        case "foreground job":
        case "persistent activity":
        case "incomplete evidence":
        case "incomplete post-marker evidence":
        case "replacement shell":
        case "replacement executable":
        case "missing executable":
        case "replacement during wait":
        case "registration during wait":
        case "session lost during wait":
        case "session changed during settled sample":
        case "session changed during marker confirmation":
        case "session changed during dispatch confirmation":
        case "cancelled during wait":
        case "expired retry":
        case "authority lost":
          await assert.rejects(launching, (error: unknown) => {
            assert.ok(error instanceof HerdrStartFailure);
            assert.equal(error.attempt.launchMayHaveStarted, false);
            assert.match(
              error.message,
              /occupied|identity changed|evidence is unavailable|timed out|authority lost|exact Manager session|exact Pi session|cancelled/,
            );
            assert.equal(error.retryAttempted, scenario === "expired retry");
            if (scenario.startsWith("incomplete"))
              assert.match(
                error.message,
                /timed out: foreground evidence is unavailable or incomplete/,
              );
            if (scenario === "incomplete post-marker evidence")
              assert.deepEqual(error.attempt.shellProcess?.foreground_processes, [
                { pid: 12, argv0: "/bin/sh" },
              ]);
            return true;
          });
          assert.equal(
            markers,
            Number(
              [
                "authority lost",
                "expired retry",
                "incomplete post-marker evidence",
                "session changed during dispatch confirmation",
              ].includes(scenario),
            ),
          );
          if (scenario === "incomplete post-marker evidence") assert.equal(diagnostics, 1);
          assert.equal(starts, Number(scenario === "expired retry"));
          break;
        case "Manager checkpoint budget":
        case "Coordinator checkpoint budget":
          await launching;
          assert.deepEqual(checkpointCalls, [
            ["api snapshot", 2_000],
            [coordinator ? "pane get" : "worktree list", 1_600],
            ...(coordinator ? [] : [["workspace get", 1_200]]),
            ...(coordinator
              ? [
                  ["api snapshot", 1_600],
                  ["pane get", 1_200],
                ]
              : [
                  ["api snapshot", 1_200],
                  ["worktree list", 800],
                  ["workspace get", 400],
                ]),
          ]);
          assert.equal(markers, 1);
          assert.equal(starts, 1);
          break;
        case "uncertain":
          await assert.rejects(launching, (error: unknown) => {
            assert.ok(error instanceof HerdrStartFailure);
            assert.equal(error.attempt.launchMayHaveStarted, true);
            assert.deepEqual(error.attempt.sessionReference, session);
            return true;
          });
          assert.equal(starts, 1);
          break;
        default: {
          const started = await launching;
          assert.equal(started.launchMayHaveStarted, true);
          assert.equal(started.createdTab, true);
          assert.equal(markers, 1);
          assert.equal(starts, scenario === "native busy" ? 2 : 1);
          assert.deepEqual(admission, [
            "authority",
            "marker",
            "authority",
            "commit",
            "native",
            ...(scenario === "native busy" ? ["authority", "commit", "native"] : []),
          ]);
          assert.deepEqual(started.sessionReference, session);
          assert.deepEqual(
            startedArgs?.slice(-2),
            scenario === "resume" ? ["--session", path] : ["--session-id", sessionId],
          );
          assert.ok(!startedArgs?.some((arg) => arg.includes("--trust")));
          break;
        }
      }
    });
  }
});

test("existing-pane structured startup timeout captures pane diagnostics", async () => {
  const previousWorkspace = process.env.HERDR_WORKSPACE_ID;
  process.env.HERDR_WORKSPACE_ID = "primary-workspace";
  const calls: Array<{ args: string[]; timeout?: number }> = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const diagnostic = 'Error: Failed to load extension: Tool "exec" conflicts';
  const pi = {
    exec: async (_command: string, args: string[], options?: { timeout?: number }) => {
      calls.push({ args, timeout: options?.timeout });
      const key = args.slice(0, 2).join(" ");
      if (key === "workspace get")
        return response({
          workspace: {
            worktree: { repo_key: "repo", is_linked_worktree: false },
          },
        });
      if (key === "worktree list")
        return response({
          source: {
            repo_key: "repo",
            repo_name: "project",
            source_workspace_id: "primary-workspace",
          },
          worktrees: [{ open_workspace_id: "target-workspace" }],
        });
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: "target-pane",
              workspace_id: "target-workspace",
              tab_id: "target-tab",
              terminal_id: "target-terminal",
              cwd: "/tmp/target",
            },
          ],
        });
      if (key === "pane run" || key === "pane wait-output") return response({});
      if (key === "pane process-info")
        return response({
          process_info: {
            pane_id: "target-pane",
            shell_pid: 33,
            foreground_process_group_id: 33,
            foreground_processes: [{ pid: 33, argv0: "/bin/zsh" }],
          },
        });
      if (key === "pane get")
        return response({
          pane: {
            pane_id: "target-pane",
            workspace_id: "target-workspace",
            tab_id: "target-tab",
            terminal_id: "target-terminal",
            cwd: "/tmp/target",
          },
        });
      if (key === "agent start")
        return {
          code: 1,
          stdout: JSON.stringify({
            id: 1,
            error: {
              code: "timeout",
              message: "timed out waiting for agent startup",
            },
          }),
          stderr: "",
        };
      if (key === "pane read") return { code: 0, stdout: diagnostic, stderr: "" };
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;
  try {
    await assert.rejects(
      startHerdrAgentInPane(pi, { cwd: "/tmp/target" } as any, {
        agentDir: TEST_AGENT_DIR,
        label: "lead",
        runId: "lead-run",
        cwd: "/tmp/target",
        primaryWorkspaceId: "primary-workspace",
        workspaceId: "target-workspace",
        tabId: "target-tab",
        paneId: "target-pane",
      }),
      (failure: unknown) => {
        assert.ok(failure instanceof HerdrStartFailure);
        assert.equal(failure.stage, "agent_start");
        assert.ok(failure.cause instanceof OperationError);
        const details = failure.cause.detail.details;
        assert.ok(details);
        assert.equal(details.herdrCode, "timeout");
        assert.match(failure.cause.message, /timed out waiting for agent startup/);
        assert.match(failure.cause.message, /Tool "exec" conflicts/);
        assert.equal(details.paneSnapshot, diagnostic);
        return true;
      },
    );

    const reads = calls.filter(({ args }) => args[0] === "pane" && args[1] === "read");
    assert.equal(reads.length, 1);
    assert.equal(reads[0]?.args[2], "target-pane");
    assert.equal(reads[0]?.timeout, 2000);
  } finally {
    if (previousWorkspace === undefined) delete process.env.HERDR_WORKSPACE_ID;
    else process.env.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});

test("existing-pane startup requires group membership and an exact pane", async () => {
  const previousWorkspace = process.env.HERDR_WORKSPACE_ID;
  process.env.HERDR_WORKSPACE_ID = "primary-workspace";
  let targetIsMember = true;
  let exactPane = true;
  const calls: string[][] = [];
  const response = (value: unknown) => ({
    code: 0,
    stdout: JSON.stringify({ id: 1, result: value }),
    stderr: "",
  });
  const pi = {
    exec: async (_command: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "workspace get")
        return response({
          workspace: {
            worktree: { repo_key: "repo", is_linked_worktree: false },
          },
        });
      if (key === "worktree list")
        return response({
          source: {
            repo_key: "repo",
            repo_name: "project",
            source_workspace_id: "primary-workspace",
          },
          worktrees: targetIsMember ? [{ open_workspace_id: "target-workspace" }] : [],
        });
      if (key === "pane list")
        return response({
          panes: [
            {
              pane_id: exactPane ? "target-pane" : "replacement-pane",
              workspace_id: "target-workspace",
              tab_id: "target-tab",
              cwd: "/tmp/target",
            },
          ],
        });
      throw new Error("unexpected Herdr call: " + args.join(" "));
    },
  } as any;
  const options = {
    agentDir: TEST_AGENT_DIR,
    label: "lead",
    runId: "lead-run",
    cwd: "/tmp/target",
    primaryWorkspaceId: "primary-workspace",
    workspaceId: "target-workspace",
    tabId: "target-tab",
    paneId: "target-pane",
  };
  try {
    await assert.rejects(
      startHerdrAgentInPane(pi, { cwd: "/tmp/target" } as any, {
        ...options,
        primaryWorkspaceId: "different-primary",
      }),
      /not in primary workspace/,
    );
    targetIsMember = false;
    await assert.rejects(
      startHerdrAgentInPane(pi, { cwd: "/tmp/target" } as any, options),
      /not in primary workspace/,
    );
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
    targetIsMember = true;
    exactPane = false;
    await assert.rejects(
      startHerdrAgentInPane(pi, { cwd: "/tmp/target" } as any, options),
      /topology changed/,
    );
    assert.equal(
      calls.some((args) => args[0] === "agent" && args[1] === "start"),
      false,
    );
  } finally {
    if (previousWorkspace === undefined) delete process.env.HERDR_WORKSPACE_ID;
    else process.env.HERDR_WORKSPACE_ID = previousWorkspace;
  }
});
