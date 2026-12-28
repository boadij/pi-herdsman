import { TerminalLaunchUnverified } from "./terminal-backend.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { RequestRecord } from "./mailbox.ts";
import type { AgentControllerOptions, Runtime } from "./agent-controller.ts";
import type { CoreBinding } from "./herdr-core.ts";

const realLock = await import("./lock.ts");
const realMailbox = await import("./mailbox.ts");
const assignmentClaims = new Map<string, { id: string; released: boolean }[]>();
let assignmentMailbox: string | undefined;
let projectPublicationLocks: string[] = [];

const trackClaim = (mailbox: string, release: () => void): (() => void) => {
  const id = realLock.readLiveProcessLock(
    realLock.assignmentLockPath(mailbox),
    "test assignment lock",
  ).id;
  const claim = { id, released: false };
  const claims = assignmentClaims.get(mailbox) ?? [];
  claims.push(claim);
  assignmentClaims.set(mailbox, claims);
  return () => {
    claim.released = true;
    release();
  };
};

mock.module("./lock.ts", {
  namedExports: {
    ...realLock,
    claimAssignmentLock(mailbox: string) {
      return trackClaim(mailbox, realLock.claimAssignmentLock(mailbox));
    },
    tryClaimAssignmentLock(mailbox: string) {
      const release = realLock.tryClaimAssignmentLock(mailbox);
      return release ? trackClaim(mailbox, release) : undefined;
    },
    async waitForAssignmentLock(mailbox: string, signal?: AbortSignal) {
      const release = await realLock.waitForAssignmentLock(mailbox, signal);
      return release ? trackClaim(mailbox, release) : undefined;
    },
  },
});
mock.module("./mailbox.ts", {
  namedExports: {
    ...realMailbox,
    writeRequest(mailbox: string, request: RequestRecord) {
      if (mailbox === assignmentMailbox) {
        const claims = assignmentClaims.get(mailbox) ?? [];
        assert.equal(
          claims.length,
          1,
          "publication must use one acquisition, not release and reacquire",
        );
        assert.equal(
          claims[0]!.released,
          false,
          "the acquired lock must remain held at request publication",
        );
        assert.equal(
          realLock.readLiveProcessLock(realLock.assignmentLockPath(mailbox)).id,
          claims[0]!.id,
          "publication must hold the exact lock claim acquired for submission",
        );
        for (const path of projectPublicationLocks)
          realLock.readLiveProcessLock(path, "project publication lock");
      }
      realMailbox.writeRequest(mailbox, request);
    },
  },
});

const coreId = "a".repeat(32);
const realCore = await import("./herdr-core.ts");
let coreSession: { id: string; path: string } | undefined;
let managedObservation:
  | ((
      ...args: Parameters<typeof realCore.verifyCoreChild>
    ) => ReturnType<typeof realCore.verifyCoreChild>)
  | undefined;
let nativeStatus: ReadonlyMap<string, "live" | "exited" | "lost"> | undefined;
let coreUncertain:
  | { sessionDir: string; attempts: number; retained: string[]; beforeDispatch?: () => void }
  | undefined;
let coordinatorLaunch: typeof realCore.launchCore | undefined;
let assignedObservation: CoreBinding | undefined;
let restoreObservation: import("./herdr-core.ts").OrdinaryCoreBinding | undefined;
let freshChiefObservation: import("./herdr-core.ts").OrdinaryCoreBinding | undefined;
let expectedManagerProof: ReturnType<typeof realCore.coreStartupProof> | undefined;
let coreManagerLive = true;
mock.module("./herdr-core.ts", {
  namedExports: {
    ...realCore,
    assertCoreLaunchSupported() {
      if (!coreUncertain) realCore.assertCoreLaunchSupported();
    },
    coreSessionDirectory() {
      assert.ok(coreUncertain);
      return coreUncertain.sessionDir;
    },
    async launchCore(
      _owner: CoreBinding,
      reservation: { id: string; path: string },
      runId: string,
      _ext: string,
      args: string[],
      env: string[],
      _signal?: AbortSignal,
      authority?: Parameters<typeof realCore.launchCore>[7],
    ) {
      if (coordinatorLaunch) {
        assert.ok(authority);
        return coordinatorLaunch(_owner, reservation, runId, _ext, args, env, _signal, authority);
      }
      assert.ok(coreUncertain);
      const buildFlag = args.indexOf("--herdsman-expected-build");
      assert.notEqual(buildFlag, -1);
      assert.equal(
        args[buildFlag + 1],
        `${support.HERDSMAN_BUILD.version}:${support.HERDSMAN_BUILD.sha256}`,
      );
      assert.ok(authority, "launch must carry exact owner authorization");
      coreUncertain.beforeDispatch?.();
      authority.dispatchIfAuthorized(() => {
        coreUncertain!.attempts++;
      });
      coreUncertain.retained = [
        reservation.path,
        ...args.filter(
          (arg, index) =>
            (args[index - 1] === "--append-system-prompt" ||
              args[index - 1] === "--system-prompt") &&
            support.realFs.existsSync(arg),
        ),
      ];
      assert.ok(coreUncertain.retained.length > 1, "expected launch prompt evidence");
      const mailboxPath = env
        .filter((entry) => entry.startsWith("PI_HERDSMAN_MAILBOX="))
        .at(-1)
        ?.split("=")
        .slice(1)
        .join("=");
      assert.ok(mailboxPath);
      const envValue = (key: string) =>
        env
          .filter((entry) => entry.startsWith(key + "="))
          .at(-1)!
          .slice(key.length + 1);
      const label = envValue("PI_HERDSMAN_LABEL");
      if (label === "core-bound") {
        realMailbox.writeAgentStartupOutcome(mailboxPath, {
          version: 5,
          build: support.HERDSMAN_BUILD,
          status: "failed",
          stage: "definition",
          error: "definition failed",
          agentLabel: label,
          ownerSessionId: envValue("PI_HERDSMAN_OWNER_SESSION_ID"),
          workspaceId: envValue("PI_HERDSMAN_WORKSPACE_ID"),
          runId,
          paneId: "t2",
        });
        return { session: reservation, process: { address: "t2" } };
      }
      const mailboxEvidence = mailboxPath + "/synthetic-launch-evidence";
      support.realFs.writeFileSync(mailboxEvidence, "already-starting child");
      coreUncertain.retained.push(mailboxEvidence);
      throw new TerminalLaunchUnverified(
        "Core launch outcome unverified; preserve reservation and do not retry",
      );
    },
    async verifyCoreLive(...args: Parameters<typeof realCore.verifyCoreLive>) {
      if (!coordinatorLaunch) return realCore.verifyCoreLive(...args);
    },
    async verifyCoreChild(...args: Parameters<typeof realCore.verifyCoreChild>) {
      assert.ok(managedObservation, "unexpected managed Core observation");
      return managedObservation(...args);
    },
    async observeCoreAgent(_owner: CoreBinding, target: { address: string }) {
      const state = nativeStatus?.get(target.address);
      if (!state || state === "lost") throw new Error("native status unavailable");
      return state;
    },
    async observeCoreAgentExecution(
      ...args: Parameters<typeof realCore.observeCoreAgentExecution>
    ) {
      if (!nativeStatus) return realCore.observeCoreAgentExecution(...args);
      const state = nativeStatus.get(args[1].address);
      return state === "exited" ? "clean_exit" : (state ?? "unknown");
    },
    async observeManagedCoreSession() {
      assert.ok(assignedObservation, "unexpected Coordinator observation");
      return assignedObservation;
    },
    async verifyCoreCoordinatorOwner(
      _ctx: unknown,
      proof: ReturnType<typeof realCore.coreStartupProof>,
    ) {
      assert.deepEqual(proof, expectedManagerProof);
      if (!coreManagerLive) throw new Error("Manager native identity changed");
    },
    async verifyCoreCoordinator() {
      assert.ok(assignedObservation);
      return realCore.coreStartupProof(assignedObservation);
    },
    async verifyOrdinaryCoreRestoreExecution(
      ...[, proof, launchId, , signal]: Parameters<
        typeof realCore.verifyOrdinaryCoreRestoreExecution
      >
    ) {
      signal.throwIfAborted();
      assert.deepEqual(proof, realCore.coreStartupProof(restoreObservation!));
      assert.equal(
        realLock.readProcessLockStatus(realLock.sessionActivationLockPath(proof.session.path)).claim
          .id,
        launchId,
      );
    },
    async verifyOrdinaryRestoreLauncher(
      _ctx: unknown,
      owner: ReturnType<typeof realCore.coreStartupProof>,
    ) {
      assert.equal(owner.process.address, "t2");
    },
    async verifyOrdinaryRestorePrior(
      ...[binding, prior]: Parameters<typeof realCore.verifyOrdinaryRestorePrior>
    ) {
      assert.equal(binding, restoreObservation);
      assert.equal(prior.process.address, "t6");
    },
    async observeOrdinaryCoreSession(
      ...[, restore]: Parameters<typeof realCore.observeOrdinaryCoreSession>
    ) {
      if (restore) {
        assert.ok(restoreObservation);
        assert.deepEqual(restore.session, restoreObservation.session);
        return restoreObservation;
      }
      assert.ok(coreSession, "unexpected ordinary Core observation");
      if (freshChiefObservation) return freshChiefObservation;
      return {
        terminal: {},
        session: coreSession,
        server: { id: coreId },
        process: { address: "t1" },
      };
    },
    async verifyOrdinaryCoreSession(binding: CoreBinding, _ctx: unknown, persisted: boolean) {
      if (coordinatorLaunch) return;
      assert.deepEqual(binding.session, coreSession);
      if (freshChiefObservation && persisted) support.realFs.statSync(binding.session.path);
    },
  },
});
const support = await import("./support.ts");
const { COORDINATOR_LAUNCH_FLAG } = await import("./coordinator-startup.ts");

function setCoreEnvironment(t: import("node:test").TestContext) {
  support.setLeadEnvironment();
  const keys = [
    ...Object.keys(process.env).filter((key) => key.startsWith("HERDR_")),
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "PI_SUBAGENT_CHILD",
    "PI_SUBAGENT_PARENT_SESSION",
  ];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = join(support.testTmpRoot, "core.sock");
  t.after(() =>
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }),
  );
}

test("managed project evidence requires the verified Core checkout or unchanged TUI topology", async (t) => {
  const { managedProjectEvidence } = await import("./index.ts");
  const storage = await import("./supervision.ts");
  const id = support.LEAD_SESSION_ID;
  const branch = "project-evidence";
  const fixture = support.realFs.realpathSync.native(
    support.realFs.mkdtempSync(join(support.testTmpRoot, "managed-project-")),
  );
  t.after(() => support.realFs.rmSync(fixture, { recursive: true, force: true }));
  const repoKey = join(fixture, "common");
  const checkoutPath = join(fixture, "checkout");
  const gitDir = join(fixture, "git-dir");
  for (const path of [repoKey, checkoutPath, gitDir]) support.realFs.mkdirSync(path);
  const ctx = { ...support.fakeContext(), cwd: checkoutPath };
  const assignment = { version: 2 as const, id, repoKey, branch, checkoutPath, text: "Project" };
  for (const backend of ["core", "tui"]) {
    await t.test(backend, async (t) => {
      support.setLeadEnvironment();
      const endpoint = join(fixture, "core.sock");
      const runtime =
        backend === "core"
          ? storage.supervisionRuntime({ backend: "core", endpoint, serverId: coreId })
          : storage.supervisionRuntime();
      const workspace = backend === "core" ? realCore.coreWorkspace(coreId, id) : support.WORKSPACE;
      storage.writeProjectAssignment(runtime, assignment);
      t.after(() => storage.removeProjectAssignment(runtime, repoKey, branch));
      let membership = workspace;
      const resolve = managedProjectEvidence(
        {
          async exec(command, args) {
            if (backend === "core") {
              assert.equal(command, "git");
              const paths = {
                "--show-toplevel": checkoutPath,
                "--git-dir": gitDir,
                "--git-common-dir": repoKey,
              };
              const stdout = paths[args[2] as keyof typeof paths];
              assert.ok(stdout);
              return { code: 0, stdout, stderr: "", killed: false, truncated: false };
            }
            assert.equal(command, "herdr");
            assert.deepEqual(args, ["worktree", "list", "--workspace", workspace]);
            return {
              code: 0,
              stderr: "",
              killed: false,
              truncated: false,
              stdout: JSON.stringify({
                id: 1,
                result: {
                  source: {
                    repo_key: repoKey,
                    repo_name: "project",
                    source_workspace_id: "primary",
                  },
                  worktrees: [{ open_workspace_id: membership }],
                },
              }),
            };
          },
        },
        backend === "core"
          ? async () => ({
              server: {
                id: coreId,
                endpoint,
                socket: "socket",
                pid: 1,
                birth: "core",
                peer: "1:1",
              },
              process: {
                argv: [],
                cwd: checkoutPath,
                address: "t2",
                birth: "pi",
                created: 1,
                pid: process.pid,
              },
              session: {
                id: ctx.sessionManager.getSessionId(),
                path: ctx.sessionManager.getSessionFile()!,
              },
            })
          : undefined,
      );
      const evidence = await resolve(ctx, workspace, id);
      assert.deepEqual(evidence?.assignment, assignment);
      const publish = mock.fn();
      await evidence!.revalidate(publish);
      assert.equal(publish.mock.callCount(), 1);
      if (backend === "core") {
        await assert.rejects(resolve(ctx, "wrong-workspace", id), /verified workspace/);
        storage.writeProjectAssignment(runtime, { ...assignment, checkoutPath: gitDir });
        assert.equal(await resolve(ctx, workspace, id), undefined);
        await assert.rejects(evidence!.revalidate(publish), /assignment changed/);
      } else {
        membership = "different-workspace";
        await assert.rejects(resolve(ctx, workspace, id), /topology changed/);
        await assert.rejects(evidence!.revalidate(publish), /topology changed/);
      }
      assert.equal(publish.mock.callCount(), 1);
    });
  }
});

test("fresh Core Chief prepares its first roster without relaxing project tools", async (t) => {
  setCoreEnvironment(t);
  const entries: unknown[] = [];
  const ctx = { ...support.fakeContext(entries), cwd: support.testTmpRoot, hasUI: true };
  const path = join(ctx.cwd, "fresh-chief.jsonl");
  ctx.sessionManager.getSessionFile = () => path;
  coreSession = { id: ctx.sessionManager.getSessionId(), path };
  freshChiefObservation = {
    terminal: { tty: 42, launchPid: process.pid, launchBirth: "pi" },
    installed: { core: "core", pi: "pi", profile: ctx.cwd, proof: "profile", checkout: "checkout" },
    session: coreSession,
    server: {
      id: coreId,
      endpoint: process.env.HC_TERMINAL_SOCKET!,
      socket: "core",
      pid: process.pid,
      birth: "core",
      peer: "core",
    },
    process: { address: "t1", argv: [], cwd: ctx.cwd, pid: process.pid, birth: "pi", created: 1 },
  };
  const lead = support.fakePi({
    entries,
    exec: async (command, args) => {
      assert.equal(command, "herdr");
      assert.deepEqual(args, ["api", "snapshot"]);
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 1,
          result: { snapshot: { panes: [], agents: [], workspaces: [] } },
        }),
        stderr: "",
        killed: false,
      };
    },
  });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    coreSession = undefined;
    freshChiefObservation = undefined;
  });
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  await lead.commandOptions.get("chief").handler("", ctx);
  const notices: string[] = [];
  ctx.ui.notify = (message) => notices.push(message);
  await lead.commandOptions.get("chief").handler("", ctx);
  assert.deepEqual(notices, ["Chief mode is already active."]);
  for (const handler of lead.events.get("before_agent_start")!) await handler({}, ctx);
  const sent = lead.sent.find(
    (message: any) => message.customType === "pi-herdsman-supervision-context",
  );
  assert.match((sent as { content: string }).content, /<supervision_state status="fresh">/);
  assert.equal(support.realFs.existsSync(path), false);
  await assert.rejects(
    lead.tools
      .find(({ name }) => name === "start_coordinator")
      .execute("start", { role: "manager", checkout: ctx.cwd }, undefined, undefined, ctx),
    { code: "ENOENT" },
  );
  const menus: string[][] = [];
  ctx.ui.select = async (_title, items) => {
    menus.push(items.map((item) => item.split("  ")[0]));
    return menus.length === 1
      ? items.find((item) => item.startsWith("Chief coordination"))
      : undefined;
  };
  await lead.commandOptions.get("herdsman").handler("", { ...ctx, mode: "rpc" });
  assert.deepEqual(menus.slice(0, 2), [
    ["Coordinator profiles", "Manager", "Chief coordination"],
    ["Leave Chief mode"],
  ]);
});

test("ordinary Core admission refuses saved supervision or an exact assigned session", async (t) => {
  setCoreEnvironment(t);
  const storage = await import("./supervision.ts");
  const runtime = storage.supervisionRuntime(join(support.testTmpRoot, "legacy-assignment.sock"));
  const base = support.fakeContext();
  const id = base.sessionManager.getSessionId();
  const path = join(support.testTmpRoot, "core-authority-refusal.jsonl");
  coreSession = { id, path };
  t.after(() => {
    coreSession = undefined;
    support.realFs.rmSync(runtime.root, { recursive: true, force: true });
  });
  const refuse = async (ctx: typeof base, expected: RegExp) => {
    const lead = support.fakePi({ exec: async () => assert.fail("unexpected external command") });
    const notices: string[] = [];
    ctx.ui.notify = (message) => {
      notices.push(message);
    };
    support.registerExtension!(lead.pi as never);
    await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
    assert.match(notices.at(-1)!, expected);
    assert.equal(support.realFs.existsSync(realLock.sessionActivationLockPath(path)), false);
    assert.deepEqual(lead.pi.getActiveTools(), []);
    lead.events.get("session_shutdown")![0]!({}, ctx);
  };
  await refuse(
    support.fakeContext(
      [],
      [
        {
          type: "custom",
          customType: "pi-herdsman-role",
          data: { sessionId: id, role: "chief", leadTools: [] },
        },
      ],
    ),
    /saved role/,
  );
  storage.writeProjectAssignment(runtime, {
    version: 2,
    id,
    repoKey: "assigned-repo",
    branch: "assigned-branch",
    text: "exact assignment without checkout provenance",
  });
  await refuse(base, /saved role, assigned session/);
});

test("a partial Core managed launch does not fall back to ordinary admission", async (t) => {
  setCoreEnvironment(t);
  process.env.PI_HERDSMAN_CORE_RESERVATION = "";
  t.after(() => {
    delete process.env.PI_HERDSMAN_CORE_RESERVATION;
  });
  const lead = support.fakePi({ exec: async () => assert.fail("unexpected external command") });
  const ctx = support.fakeContext();
  const notices: string[] = [];
  ctx.ui.notify = (message) => {
    notices.push(message);
  };
  support.registerExtension!(lead.pi as never);
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  assert.match(notices.at(-1)!, /Managed Agent startup rejected/);
  assert.deepEqual(lead.tools, []);
});

test("Core managed admission verifies again before publishing the ready proof", async (t) => {
  for (const scenario of [
    "exact startup",
    "identity lost before ready",
    "stale Manager readiness",
  ]) {
    await t.test(scenario, async (t) => {
      setCoreEnvironment(t);
      support.setAgentEnvironment("core-managed", ["child"]);
      for (const key of Object.keys(process.env))
        if (key.startsWith("HERDR_")) delete process.env[key];
      const workspaceId = realCore.coreWorkspace(coreId, process.env.PI_HERDSMAN_OWNER_SESSION_ID!);
      const mailbox = realMailbox.agentMailboxPath(workspaceId, "core-managed");
      const releaseMailbox = realMailbox.claimAgentMailbox(mailbox);
      process.env.PI_HERDSMAN_WORKSPACE_ID = workspaceId;
      process.env.PI_HERDSMAN_MAILBOX = mailbox;
      process.env.PI_HERDSMAN_ROOT_SESSION_ID = process.env.PI_HERDSMAN_OWNER_SESSION_ID;
      process.env.PI_HERDSMAN_DEPTH = "1";
      process.env.HC_TERMINAL_ID = "t2";
      const entries: unknown[] = [];
      const ctx = support.fakeAgentContext(entries);
      const sessionFile = ctx.sessionManager.getSessionFile();
      assert.ok(sessionFile);
      const binding: CoreBinding = {
        server: {
          id: coreId,
          endpoint: process.env.HC_TERMINAL_SOCKET!,
          socket: "socket-instance",
          pid: 1,
          birth: "core-instance",
          peer: "1:1",
        },
        process: {
          argv: ["native-observed"],
          address: "t2",
          cwd: ctx.cwd,
          birth: "pi-instance",
          created: 1,
          pid: process.pid,
        },
        session: {
          id: ctx.sessionManager.getSessionId(),
          path: sessionFile,
        },
      };
      const storage = await import("./supervision.ts");
      const runtime = storage.supervisionRuntime({
        backend: "core",
        endpoint: binding.server.endpoint,
        serverId: coreId,
      });
      const manager = {
        ...binding,
        session: {
          id: process.env.PI_HERDSMAN_OWNER_SESSION_ID!,
          path: join(ctx.cwd, "manager.jsonl"),
        },
        process: { ...binding.process, address: "t1" },
      };
      if (scenario === "stale Manager readiness")
        storage.writeLeadCoordinationState(runtime, {
          version: 1,
          build: support.HERDSMAN_BUILD,
          role: "manager",
          instanceId: manager.session.id,
          piSessionId: manager.session.id,
          updatedAt: Date.now(),
          startupAttestation: {
            kind: "model_restore",
            assignmentId: manager.session.id,
            generation: manager.session.id,
            result: "verified",
            launchId: "896c26c9-c381-47a5-b76e-3c11d0cb6c64",
            launchConfiguration: "a".repeat(64),
            coreExecution: realCore.coreStartupProof(manager),
          },
        });
      let observations = 0;
      let ownerRefusal: unknown;
      managedObservation = async (
        context,
        runId,
        owner,
        scope,
        root,
        _managedOwner,
        coordinatorOwner,
      ) => {
        assert.equal(context, ctx);
        assert.equal(runId, process.env.PI_HERDSMAN_RUN_ID);
        assert.equal(scope, workspaceId);
        assert.equal(owner, process.env.PI_HERDSMAN_OWNER_SESSION_ID);
        assert.equal(root, owner);
        assert.equal(realMailbox.readAgentState(mailbox), undefined);
        observations++;
        if (scenario === "stale Manager readiness") {
          assert.ok(coordinatorOwner);
          try {
            coordinatorOwner(manager);
          } catch (error) {
            ownerRefusal = error;
            throw error;
          }
        }
        if (observations === 2 && scenario === "identity lost before ready")
          throw new Error("managed binding changed");
        return binding;
      };
      const pi = support.fakePi({ entries });
      t.after(() => {
        for (const shutdown of pi.events.get("session_shutdown") ?? []) shutdown();
        managedObservation = undefined;
        releaseMailbox();
        realMailbox.removeAgentMailbox(mailbox);
      });
      support.registerExtension!(pi.pi as never);
      for (const start of pi.events.get("session_start") ?? [])
        await start({ reason: "startup" }, ctx);
      assert.equal(observations, scenario === "stale Manager readiness" ? 1 : 2);
      const outcome = realMailbox.readAgentStartupOutcome(mailbox);
      if (scenario === "exact startup") {
        assert.equal(outcome?.status, "ready", JSON.stringify(outcome));
        assert.deepEqual(outcome.execution, realCore.coreStartupProof(binding));
        assert.deepEqual((outcome.execution as { server: unknown }).server, binding.server);
        assert.equal(realMailbox.readAgentState(mailbox)?.piSessionId, binding.session.id);
        const tools = new Map(pi.tools.map((tool) => [tool.name, tool]));
        for (const name of ["await_owner", "notify_owner", "resume_agent"])
          assert.equal(tools.has(name), false, name);
        const schema = tools.get("delegate_agent")!.parameters.properties;
        for (const name of ["retain", "model", "thinking"])
          assert.equal(schema[name], undefined, name);
      } else {
        if (scenario === "stale Manager readiness") {
          assert.match(String(ownerRefusal), /Exact Core Manager ownership is unavailable/);
          assert.equal(outcome, undefined);
        } else assert.equal(outcome?.status, "failed");
        assert.equal(realMailbox.readAgentState(mailbox), undefined);
      }
    });
  }
});

test("Core scratch Lead startup takes only the exact session lock and rejects Coordinator intent", async (t) => {
  const { readConfig, updateConfig } = await import("./config.ts");
  const originalMode = readConfig().defaultLeadExecution;
  updateConfig("defaultLeadExecution", "orchestrate");
  t.after(() => updateConfig("defaultLeadExecution", originalMode));
  setCoreEnvironment(t);
  t.after(() => {
    coreSession = undefined;
  });
  const sessionPath = join(support.testTmpRoot, "scratch-lead.jsonl");
  const lock = realLock.sessionActivationLockPath(sessionPath);
  const ctx = { ...support.fakeContext(), cwd: support.testTmpRoot };
  const notices: string[] = [];
  ctx.ui.notify = (message) => {
    notices.push(message);
  };
  const exec = async () => assert.fail("unexpected external command");
  const supervised = support.fakePi({
    exec,
    flagValues: new Map([[COORDINATOR_LAUNCH_FLAG, "intent"]]),
  });
  support.registerExtension!(supervised.pi as never);
  await supervised.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  assert.match(notices.at(-1)!, /does not support supervised Coordinator startup/);
  assert.equal(support.realFs.existsSync(lock), false);

  coreSession = { id: ctx.sessionManager.getSessionId(), path: sessionPath };
  const lead = support.fakePi({ exec, allTools: [{ name: "delegate_agent" }] });
  support.registerExtension!(lead.pi as never);
  const locks = () =>
    support.realFs
      .readdirSync(support.testTmpRoot, { recursive: true })
      .filter((entry) => entry.includes("coordinator-admission-"));
  const before = locks();
  try {
    await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
    assert.match(notices.at(-1)!, /ordinary Lead binding verified/);
    assert.equal(support.realFs.existsSync(lock), true);
    assert.deepEqual(locks(), before);
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
    assert.match(event.systemPromptOptions.sections.agent_definitions!, /"name":"scout"/);
    assert.equal(support.realFs.existsSync(sessionPath), false);
    assert.deepEqual(lead.pi.getActiveTools(), ["delegate_agent"]);
    assert.match(
      event.systemPromptOptions.sections.pi_herdsman_lead_execution!,
      /Run independent assignments in parallel/,
    );
    const start = lead.tools.find((tool) => tool.name === "start_coordinator")!;
    assert.deepEqual(start.parameters.required, ["role", "checkout"]);
    assert.equal(start.parameters.properties.role.const, "manager");
    assert.equal(start.parameters.properties.workspace, undefined);
    assert.deepEqual(
      lead.tools.map((tool) => tool.name),
      [
        "list_staff",
        "message_staff",
        "delegate_work",
        "start_coordinator",
        "list_agents",
        "delegate_agent",
        "read_agent_transcript",
        "message_chief",
        "load_skill",
      ],
    );
  } finally {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
  }
  assert.equal(support.realFs.existsSync(lock), false);
});

test("Core shows the ordinary Lead role separately from its execution mode", async (t) => {
  setCoreEnvironment(t);
  const ctx = {
    ...support.fakeContext(),
    cwd: support.testTmpRoot,
    hasUI: true,
    mode: "tui" as const,
  };
  coreSession = {
    id: ctx.sessionManager.getSessionId(),
    path: join(support.testTmpRoot, "widget-lead.jsonl"),
  };
  let renderHeader: (() => string) | undefined;
  let clickMode: (() => unknown) | undefined;
  ctx.ui.setWidget = (key, factory) => {
    if (key !== "pi-herdsman" || typeof factory !== "function") return;
    const widget = factory({ requestRender() {} } as never, ctx.ui.theme);
    renderHeader = () => stripVTControlCharacters(widget.render(160)[0] ?? "");
    clickMode = () =>
      (widget as import("./presentation.ts").StatusWidget).handleMouse({
        type: "click",
        button: "left",
        width: 160,
        x: 10,
        y: 0,
      });
  };
  const lead = support.fakePi({
    allTools: [{ name: "delegate_agent" }, { name: "read" }],
    activeTools: ["read"],
    exec: async () => assert.fail("Core presentation must not call legacy Herdr"),
  });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    coreSession = undefined;
  });
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  await t.waitFor(() => assert.match(renderHeader?.() ?? "", /^\S+ lead · flexible(?:\s|$)/u));
  await lead.commandOptions.get("lead-orchestrate").handler("", ctx);
  await t.waitFor(() => assert.match(renderHeader?.() ?? "", /^\S+ lead · orchestrate(?:\s|$)/u));
  assert.ok(clickMode);
  assert.equal(clickMode(), undefined, "Core has no legacy pane focus capability");
});

test("Core uses the ordinary widget and settings menu without granting legacy actions", async (t) => {
  setCoreEnvironment(t);
  const entries: unknown[] = [];
  const context = support.fakeContext(entries);
  const ctx = { ...context, cwd: support.testTmpRoot, mode: "rpc" as const, hasUI: true };
  const sessionPath = join(support.testTmpRoot, "menu-lead.jsonl");
  coreSession = { id: ctx.sessionManager.getSessionId(), path: sessionPath };
  const { readConfig, updateConfig } = await import("./config.ts");
  const originalDepth = readConfig().maxAgentDepth;
  const originalOverrides = readConfig().allowAgentModelOverrides;
  const notices: string[] = [];
  ctx.ui.notify = (message) => notices.push(message);
  const lead = support.fakePi({
    allTools: [{ name: "delegate_agent" }, { name: "read" }],
    activeTools: ["read"],
    exec: async () => assert.fail("Core presentation must not call legacy Herdr"),
  });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    coreSession = undefined;
    updateConfig("maxAgentDepth", originalDepth);
    updateConfig("allowAgentModelOverrides", originalOverrides);
  });
  await lead.commandOptions.get("herdsman").handler("", ctx);
  assert.match(notices.at(-1)!, /requires a verified ordinary Lead/);
  ctx.ui.setWidget = (key, content) => {
    assert.equal(key, "pi-herdsman");
    assert.equal(typeof content, "function");
    throw new Error("widget factory unavailable");
  };
  await lead.events.get("session_start")![0]!({ reason: "startup" }, { ...ctx, mode: "tui" });
  assert.ok(
    notices.some((notice) => /status unavailable.*widget factory unavailable/.test(notice)),
  );
  assert.ok(notices.some((notice) => notice.includes("binding verified")));
  assert.ok(support.realFs.existsSync(realLock.sessionActivationLockPath(sessionPath)));
  assert.deepEqual(lead.pi.getActiveTools(), ["read", "delegate_agent"]);

  await lead.commandOptions.get("lead-restore").handler("", ctx);
  assert.ok(notices.at(-1)?.includes("Usage: /lead-restore"));
  await lead.commandOptions
    .get("lead-restore")
    .handler("/saved.jsonl", { ...ctx, isIdle: () => false });
  assert.match(notices.at(-1)!, /requires an idle, admitted ordinary Core Lead/);
  await lead.commandOptions.get("lead-orchestrate").handler("", { ...ctx, isIdle: () => false });
  assert.match(notices.at(-1)!, /Pi is busy/);
  await lead.commandOptions.get("lead-orchestrate").handler("", ctx);
  assert.match(notices.at(-1)!, /Lead execution: orchestrate/);
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
  assert.match(
    event.systemPromptOptions.sections.pi_herdsman_lead_execution!,
    /Run independent assignments in parallel/,
  );
  const keyboardCtx = { ...ctx, mode: "tui" as const, ui: { ...ctx.ui } };
  keyboardCtx.ui.custom = async (factory: any) =>
    new Promise((resolve) => {
      const component = factory(
        { requestRender() {} },
        ctx.ui.theme,
        { matches: (data: string, key: string) => data === key },
        resolve,
      );
      component.handleInput("tui.select.up");
      component.handleInput("tui.select.confirm");
    });
  await lead.commandOptions.get("lead").handler("", keyboardCtx);
  assert.match(notices.at(-1)!, /Lead execution: flexible/);
  const transcript = lead.tools.find(({ name }) => name === "read_agent_transcript")!;
  const unavailable = await transcript.execute(
    "read",
    { agent: "not-owned" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(unavailable.details.error.category, "target_not_found");
  updateConfig("allowAgentModelOverrides", true);
  for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
  const delegate = lead.tools.filter(({ name }) => name === "delegate_agent").at(-1)!;
  assert.ok(delegate.parameters.properties.model);
  assert.equal(delegate.parameters.properties.cwd, undefined);
  const list = lead.tools.find(({ name }) => name === "list_agents")!;
  assert.deepEqual((await list.execute("list", {}, undefined, undefined, ctx)).details.agents, []);
  await lead.commandOptions.get("herdsman-stats").handler("", ctx);
  assert.match(notices.at(-1)!, /Managed agents · 0 sessions/);
  const childPath = join(support.testTmpRoot, "usage-scout.jsonl");
  support.realFs.writeFileSync(childPath, "");
  const child = {
    id: support.PARENT_SESSION_ID,
    path: childPath,
    entries: [
      {
        type: "custom",
        customType: "pi-herdsman-agent-definition",
        data: {
          sessionId: support.PARENT_SESSION_ID,
          definition: "scout",
          label: "usage-scout",
        },
      },
      {
        type: "usage",
        provider: "test",
        model: "usage",
        usage: {
          input: 123,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.125 },
        },
      },
    ],
  };
  support.nativeSessions.set(childPath, child);
  t.after(() => {
    support.nativeSessions.delete(childPath);
    support.realFs.unlinkSync(childPath);
  });
  const receipt = {
    version: 1,
    action: "delegate",
    owner_session_id: ctx.sessionManager.getSessionId(),
    session_id: child.id,
    session_path: childPath,
    request_id: support.REQUEST_ID,
    agent: "usage-scout",
    definition: "scout",
  };
  const entry = {
    type: "custom",
    customType: "pi-herdsman-agent-accepted-assignment",
    data: receipt,
  };
  entries.push({ ...entry, data: { ...receipt, session_id: support.CHILD_SESSION_ID } });
  await lead.commandOptions.get("herdsman-stats").handler("", ctx);
  assert.match(notices.at(-1)!, /Managed agents · 0 sessions/);
  assert.match(notices.at(-1)!, /Coverage incomplete/);
  entries.splice(0, entries.length, entry);
  await lead.commandOptions.get("herdsman-stats").handler("", ctx);
  assert.match(notices.at(-1)!, /Managed agents · 1 session/);
  assert.ok(notices.at(-1)!.includes("test/usage  123  $0.125"));

  let step = 0;
  ctx.ui.select = async (_title, items) => {
    step++;
    if (step === 1) {
      assert.ok(items.includes("Settings"));
      assert.equal(
        items.some((item) => /placement|recovery|stop|remove|termination|destructive/i.test(item)),
        false,
      );
      return "Settings";
    }
    if (step === 2) return items.find((item) => item === "Delegation options");
    if (step === 3) {
      assert.equal(
        items.some((item) => item.includes("other directories")),
        false,
      );
      return items.find((item) => item.startsWith("Agent nesting limit"));
    }
    if (step === 4) return items.find((item) => item.startsWith("4 levels"));
    return undefined;
  };
  await lead.commandOptions.get("herdsman").handler("", ctx);
  assert.equal(readConfig().maxAgentDepth, 4);
  const managerFolder = join(support.PI_AGENT_ROOT, "coordinators", "managers");
  const customProfile = join(managerFolder, "review-manager.md");
  const profile = "---\ndescription: Inspect this Core Manager.\n---\nCustom body.\n";
  support.realFs.mkdirSync(managerFolder, { recursive: true });
  support.realFs.writeFileSync(customProfile, profile);
  t.after(() => support.realFs.unlinkSync(customProfile));
  let definitionScreens = 0;
  ctx.ui.select = async (_title, items) => {
    if (++definitionScreens === 1) return "Coordinator profiles";
    if (definitionScreens === 2) {
      const custom = items.find((item) => item.startsWith("review-manager (manager)"));
      assert.ok(custom);
      return custom;
    }
    if (definitionScreens === 3) {
      assert.deepEqual(
        items.map((item) => item.split("  ")[0]),
        ["Details…"],
      );
      return "Details…";
    }
    return undefined;
  };
  await lead.commandOptions.get("herdsman-definitions").handler("", ctx);
  assert.ok(notices.some((notice) => notice.includes("review-manager")));
  assert.equal(support.realFs.readFileSync(customProfile, "utf8"), profile);
  const placement = readConfig().spawnPlacement;
  for (const requested of ["", "tab", "subtree", "split"]) {
    await lead.commandOptions.get("herdsman-placement").handler(requested, ctx);
    assert.match(notices.at(-1)!, /Exact agent terminal placement is unavailable/);
    assert.equal(readConfig().spawnPlacement, placement);
  }
  for (const handler of lead.events.get("agent_start")!) await handler({}, ctx);
  for (const handler of lead.events.get("agent_before_settle")!) {
    await handler({ outcome: "error" }, ctx);
  }
  for (const handler of lead.events.get("agent_settled")!) await handler({ aborted: false }, ctx);
  assert.equal(
    lead.entries.some(
      (entry) => (entry as { data?: { phase?: string } }).data?.phase === "report_pending",
    ),
    false,
  );
  assert.equal(lead.calls.length, 0);
});

test("ordinary Core restore refuses stale activation and distinguishes cancellation across dispatch", async (t) => {
  const {
    launchOrdinaryCoreRestore,
    readOrdinaryCoreRestoreTarget,
    settleOrdinaryCoreRestoreReady,
  } = await import("./herdr-core-execution.ts");
  const storage = await import("./supervision.ts");
  const cwd = support.realFs.realpathSync(
    support.realFs.mkdtempSync(join(support.testTmpRoot, "restore-stale-")),
  );
  const server = {
    endpoint: join(cwd, "core.sock"),
    id: coreId,
    socket: "core-socket",
    pid: 1,
    birth: "core-birth",
    peer: "1:1",
  };
  const native = { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
  const runtime = storage.supervisionRuntime(native);
  const admission = realLock.acquireCoordinatorAdmission(undefined, native);
  const owner = {
    server,
    session: { id: "restore-launcher", path: join(cwd, "launcher.jsonl") },
    process: {
      address: "t1",
      created: 1,
      pid: process.pid,
      birth: "launcher-birth",
      argv: [],
      cwd,
    },
    terminal: { tty: 1, launchPid: process.pid, launchBirth: "launcher-birth" },
    installed: {
      core: "/core",
      pi: "/pi",
      profile: "/profile",
      proof: "profile",
      checkout: "repo",
    },
  };
  const session = { id: "saved-lead", path: join(cwd, "saved.jsonl") };
  const prior = realCore.coreStartupProof({
    ...owner,
    session,
    process: { ...owner.process, address: "t2", created: 2 },
  });
  const lock = realLock.sessionActivationLockPath(session.path);
  const stale = { pid: 2147483647, id: "bb9a8b48-512f-4f4e-88cd-0aab6c5a1993" };
  const stalePath = join(lock, stale.pid + "-" + stale.id);
  t.after(() => {
    coordinatorLaunch = undefined;
    coreUncertain = undefined;
    admission.release();
    support.realFs.rmSync(runtime.root, { recursive: true, force: true });
    support.realFs.rmSync(lock, { recursive: true, force: true });
    support.realFs.rmSync(cwd, { recursive: true, force: true });
  });
  support.realFs.writeFileSync(
    session.path,
    [
      { type: "session", version: 3, id: session.id, cwd },
      {
        type: "custom",
        customType: "pi-herdsman-session-kind",
        data: { version: 1, sessionId: session.id, kind: "ordinary" },
      },
      { type: "custom", customType: storage.ORDINARY_CORE_EXECUTION_ENTRY, data: prior },
    ]
      .map((value) => JSON.stringify(value))
      .join(String.fromCharCode(10)),
  );
  support.realFs.mkdirSync(lock, { recursive: true, mode: 0o700 });
  support.realFs.writeFileSync(stalePath, JSON.stringify(stale), { flag: "wx", mode: 0o600 });
  coreUncertain = { sessionDir: cwd, attempts: 0, retained: [] };
  coordinatorLaunch = async (_owner, _target, _id, _extension, _args, _env, _signal, authority) => {
    authority.dispatchIfAuthorized(() => assert.fail("a stale claim must prevent dispatch"));
    throw new Error("Expected dispatch refusal");
  };
  assert.deepEqual(readOrdinaryCoreRestoreTarget(owner, session.path), prior);
  const intent = {
    version: 2,
    phase: "pending",
    role: "lead",
    launchId: "adcd7ad9-3cf6-4003-b28a-b69dd22eda73",
    sessionId: session.id,
    sessionFile: session.path,
    checkoutPath: cwd,
    createdAt: Date.now(),
    admission: admission.claim,
    core: {
      owner: realCore.coreStartupProof(owner),
      leaseId: admission.claim.id,
      ordinaryRestore: prior,
    },
  } as const;
  const input = {
    extensionPath: "/fixture.ts",
    withAuthority: <T>(operation: () => T) => operation(),
  };
  await assert.rejects(
    launchOrdinaryCoreRestore(owner, support.fakeContext(), runtime, intent, input),
    /occupied activation path/,
  );
  assert.equal(support.realFs.readFileSync(stalePath, "utf8"), JSON.stringify(stale));
  assert.equal(storage.readCoordinatorStartAttempt(runtime, session.id), undefined);
  support.realFs.unlinkSync(stalePath);
  support.realFs.rmdirSync(lock);

  const before = new AbortController();
  coordinatorLaunch = async (_owner, _target, _id, _extension, _args, _env, _signal, authority) => {
    before.abort(new Error("cancel before submission"));
    authority.dispatchIfAuthorized(() => assert.fail("cancelled restore must not dispatch"));
    throw new Error("Expected cancellation");
  };
  await assert.rejects(
    launchOrdinaryCoreRestore(
      owner,
      { ...support.fakeContext(), signal: before.signal },
      runtime,
      intent,
      input,
    ),
    /cancel before submission/,
  );
  assert.equal(storage.readCoordinatorStartAttempt(runtime, session.id), undefined);

  const after = new AbortController();
  const readiness = new AbortController();
  let submissions = 0;
  coordinatorLaunch = async (_owner, _target, _id, _extension, _args, _env, _signal, authority) => {
    authority.dispatchIfAuthorized(() => {
      submissions++;
    });
    after.abort(new Error("cancel after submission"));
    throw new TerminalLaunchUnverified("reply deadline after submission");
  };
  const context = { ...support.fakeContext(), signal: after.signal };
  assert.equal(await launchOrdinaryCoreRestore(owner, context, runtime, intent, input), undefined);
  const ready = () =>
    settleOrdinaryCoreRestoreReady(owner, context, runtime, intent, {
      ...input,
      signal: readiness.signal,
      admission: admission.claim,
    });
  assert.equal(await ready(), false);
  assert.deepEqual(storage.getPendingCoordinatorStartAttempt(runtime, session.id), intent);
  readiness.abort(new Error("readiness deadline"));
  await assert.rejects(ready(), /readiness deadline/);
  admission.release();
  assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, session.id), intent);
  const fresh = realLock.acquireCoordinatorAdmission(undefined, native);
  try {
    assert.equal(storage.getPendingCoordinatorStartAttempt(runtime, session.id), undefined);
    assert.throws(
      () => storage.claimCoordinatorStartAttempt(runtime, intent),
      /no longer has current admission/,
    );
    assert.equal(submissions, 1);
  } finally {
    fresh.release();
  }
});

test("ordinary Core restore adopts and consumes only its exact retained reservation", async (t) => {
  setCoreEnvironment(t);
  const storage = await import("./supervision.ts");
  const cwd = support.testTmpRoot;
  const id = support.fakeContext().sessionManager.getSessionId();
  const path = join(cwd, "restored-ordinary.jsonl");
  const server = {
    endpoint: process.env.HC_TERMINAL_SOCKET!,
    id: coreId,
    socket: "core-socket",
    pid: 1,
    birth: "core-birth",
    peer: "1:1",
  };
  const native = { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
  const runtime = storage.supervisionRuntime(native);
  const authorization = realLock.acquireCoordinatorAdmission(undefined, native);
  const activation = realLock.acquireSessionActivationLock(path, true);
  const session = { id, path };
  const current = {
    address: "t1",
    birth: "replacement-birth",
    cwd,
    pid: process.pid,
    created: 3,
    argv: [],
  };
  restoreObservation = {
    server,
    process: current,
    session,
    terminal: { tty: 1, launchPid: process.pid, launchBirth: current.birth },
    installed: {
      core: "/core",
      pi: "/pi",
      profile: "/profile",
      proof: "profile",
      checkout: "repo",
    },
  };
  const owner = {
    server,
    process: { ...current, address: "t2", created: 1 },
    session: {
      id: "restore-launcher",
      path: join(cwd, "restore-launcher.jsonl"),
    },
  };
  const prior = {
    server,
    process: { ...current, address: "t6", created: 2, pid: 42, birth: "prior-birth" },
    session,
  };
  const attempt = {
    version: 2,
    role: "lead",
    phase: "pending",
    launchId: activation.claim.id,
    sessionId: id,
    sessionFile: path,
    checkoutPath: cwd,
    createdAt: Date.now(),
    admission: authorization.claim,
    core: {
      owner: realCore.coreStartupProof(owner),
      leaseId: authorization.claim.id,
      ordinaryRestore: realCore.coreStartupProof(prior),
    },
  } as const;
  storage.writeCoordinatorStartAttempt(runtime, attempt);
  t.mock.method(process, "cwd", () => cwd);
  const key = "PI_HERDSMAN_CORE_RESERVATION";
  const saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
    restoreObservation = undefined;
    coreSession = undefined;
    activation.release();
    authorization.release();
    support.realFs.rmSync(runtime.root, { recursive: true, force: true });
  });
  const run = async (runId: string) => {
    process.env[key] = JSON.stringify({ kind: "ordinary-restore", owner, session, runId });
    const fake = support.fakePi({ allTools: () => fake.tools });
    const ctx = support.fakeContext([
      {
        type: "custom",
        customType: "pi-herdsman-session-kind",
        data: { version: 1, sessionId: id, kind: "ordinary" },
      },
    ]);
    Object.assign(ctx, { cwd });
    Object.assign(ctx.sessionManager, { getSessionFile: () => path, getSessionId: () => id });
    support.registerExtension!(fake.pi as never);
    await fake.events.get("session_start")![0]!({ reason: "startup" }, ctx);
    return { fake, ctx };
  };
  await run(authorization.claim.id);
  assert.deepEqual(storage.getPendingCoordinatorStartAttempt(runtime, id), attempt);
  assert.deepEqual(
    realLock.readProcessLockStatus(realLock.sessionActivationLockPath(path)).claim,
    activation.claim,
  );
  coreSession = session;
  const { fake, ctx } = await run(attempt.launchId);
  assert.ok(fake.tools.some(({ name }) => name === "steer_agent"));
  assert.ok(fake.pi.getActiveTools().includes("steer_agent"));
  for (const name of ["interrupt_agent", "reply_agent", "resume_agent"])
    assert.ok(!fake.tools.some((tool) => tool.name === name));
  assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, id), {
    ...attempt,
    phase: "claimed",
    core: { ...attempt.core, execution: realCore.coreStartupProof(restoreObservation) },
  });
  await run(attempt.launchId);
  assert.equal(storage.getPendingCoordinatorStartAttempt(runtime, id), undefined);
  const claimed = storage.readCoordinatorStartAttempt(runtime, id)!;
  const { settleOrdinaryCoreRestoreReady } = await import("./herdr-core-execution.ts");
  authorization.release();
  const reconciliation = realLock.acquireCoordinatorAdmission(undefined, native);
  t.after(() => reconciliation.release());
  coreSession = owner.session;
  coreUncertain = { sessionDir: cwd, attempts: 0, retained: [] };
  t.after(() => {
    coreUncertain = undefined;
  });
  const input = {
    extensionPath: "/fixture.ts",
    signal: new AbortController().signal,
    withAuthority: <T>(operation: () => T) => operation(),
    admission: reconciliation.claim,
  };
  const launcher = { ...restoreObservation, ...owner };
  await assert.rejects(
    settleOrdinaryCoreRestoreReady(
      { ...launcher, process: { ...launcher.process, birth: "wrong" } },
      ctx,
      runtime,
      claimed,
      input,
    ),
    /mismatched managed startup binding/,
  );
  await assert.rejects(
    settleOrdinaryCoreRestoreReady(launcher, ctx, runtime, claimed, {
      ...input,
      admission: authorization.claim,
    }),
    /authority expired/,
  );
  await assert.rejects(
    settleOrdinaryCoreRestoreReady(launcher, ctx, runtime, claimed, {
      ...input,
      withAuthority: () => {
        throw new Error("assignment changed");
      },
    }),
    /assignment changed/,
  );
  assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, id), claimed);
  assert.equal(await settleOrdinaryCoreRestoreReady(launcher, ctx, runtime, claimed, input), true);
  assert.equal(storage.readCoordinatorStartAttempt(runtime, id), undefined);
  await fake.events.get("session_shutdown")![0]!({}, ctx);
});

test("Core recovery recognizes only an exact historical settlement pair after native pruning", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  const entries: unknown[] = [];
  const ctx = support.fakeContext(entries);
  const ownerSessionId = ctx.sessionManager.getSessionId();
  const build = support.HERDSMAN_BUILD;
  const requestId = support.REQUEST_ID;
  const id = support.CHILD_SESSION_ID;
  const path = join(support.testTmpRoot, id + ".jsonl");
  const identity = {
    version: 5 as const,
    ownerSessionId,
    runId: id,
    agentLabel: "core-recovered",
    workspaceId: realCore.coreWorkspace(coreId, ownerSessionId),
    paneId: "t36",
  };
  const mailbox = realMailbox.agentMailboxPath(identity.workspaceId, identity.agentLabel);
  t.after(() => support.realFs.rmSync(mailbox, { recursive: true, force: true }));
  const startup = { ...identity, build, status: "ready" as const, execution: {} };
  const rootSessionId = ownerSessionId;
  realMailbox.writeAgentState(mailbox, {
    ...identity,
    build,
    rootSessionId,
    cwd: ctx.cwd,
    piSessionId: id,
    piSessionFile: path,
    agentDefinition: "scout",
    completedRequestId: requestId,
    updatedAt: Date.now(),
    lastAck: { requestId, accepted: true, acknowledgedAt: Date.now() },
  });
  realMailbox.writeAgentStartupOutcome(mailbox, startup);
  realMailbox.writeResult(mailbox, {
    ...identity,
    rootSessionId,
    requestId,
    status: "completed",
    text: "recovered",
    completedAt: Date.now(),
  });
  let deliveries = 0;
  const errors: unknown[] = [];
  let nativeChecks = 0;
  let durableChecks = 0;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (const scenario of [
    "native",
    "same build",
    "exact",
    "receipt",
    "marker",
    "wrong owner",
    "wrong child",
    "wrong run",
    "wrong request",
    "reverse order",
  ]) {
    errors.length = 0;
    nativeChecks = 0;
    durableChecks = 0;
    const prior = [...entries] as any[];
    if (scenario === "receipt") entries.pop();
    if (scenario === "marker") entries.shift();
    if (scenario === "wrong owner")
      entries[0] = { ...prior[0], details: { ...prior[0].details, ownerSessionId: id } };
    if (scenario === "wrong child")
      entries[0] = { ...prior[0], details: { ...prior[0].details, piSessionFile: ctx.cwd } };
    if (scenario === "wrong run")
      entries[1] = { ...prior[1], data: { ...prior[1].data, runId: ownerSessionId } };
    if (scenario === "wrong request")
      entries[1] = { ...prior[1], data: { ...prior[1].data, requestId: ownerSessionId } };
    if (scenario === "reverse order") entries.reverse();
    const controller = createAgentController(
      support.fakePi({ entries }).pi as never,
      {
        build: scenario === "exact" ? { ...build, sha256: "f".repeat(64) } : build,
        scope: { kind: "root" },
        registerRecipientFanIn: false,
        execution: {
          kind: "core",
          terminal: {
            owner: () => ({
              sessionId: ownerSessionId,
              async verify() {},
              verifyHistoricalAssignment(workspace: string, target: object, observed: object) {
                durableChecks++;
                assert.equal(workspace, identity.workspaceId);
                assert.deepEqual(observed, startup);
                assert.deepEqual(target, {
                  paneId: identity.paneId,
                  cwd: ctx.cwd,
                  session: { id, path },
                });
              },
              async recoverSettled(workspace: string, target: object, observed: object) {
                nativeChecks++;
                if (scenario !== "native") throw new Error("terminal record pruned");
                assert.equal(workspace, identity.workspaceId);
                assert.deepEqual(observed, startup);
                assert.deepEqual(target, {
                  paneId: identity.paneId,
                  cwd: ctx.cwd,
                  session: { id, path },
                });
                return {
                  ...target,
                  verifyStartup() {},
                  async observeExecution() {
                    return "clean_exit";
                  },
                };
              },
            }),
          },
        },
        sessionRetired: () => false,
        onChanged() {},
        onWorkChanged() {},
        appendError: (_ctx: unknown, _kind: string, error: unknown) => errors.push(error),
        sendResultMessage: (
          _ctx: unknown,
          _runtime: unknown,
          _result: unknown,
          _content: string,
          details: object,
        ) => {
          deliveries++;
          entries.push({ customType: "pi-herdsman-agent-result", details });
        },
      } as unknown as AgentControllerOptions,
    );
    try {
      await controller.recoverRuntimes(ctx, new AbortController().signal);
      const historical = scenario === "exact" || scenario === "same build";
      assert.equal(
        controller.canFinalizeOwnedHerd(ctx, ownerSessionId),
        scenario === "native" || historical,
        scenario,
      );
      assert.equal(nativeChecks, historical ? 0 : 1, scenario);
      assert.equal(durableChecks, historical ? 1 : 0, scenario);
      if (historical) {
        const runtime = controller.runtimeForLabel(identity.agentLabel)!;
        assert.equal(runtime.exitExecution?.binding, undefined);
        assert.ok(realMailbox.readResult(mailbox, requestId));
        assert.equal(runtime.cleanupError, undefined);
        await controller.settleResults(ctx);
        assert.equal(runtime.cleanupError, undefined, scenario);
        const submitted = await controller.drainReadyOwnerNotifications(ctx, "turn", {
          count: 0,
          bytes: 0,
        });
        assert.equal(submitted, 0);
        assert.equal(runtime.cleanupError, undefined, scenario);
        assert.deepEqual(entries, prior);
        if (scenario === "same build") {
          // Changing the current history must invalidate the historical shortcut.
          entries.pop();
          await controller.settleResults(ctx);
          assert.match(runtime.cleanupError!, /Core binding refused/);
          entries.push(prior[1]);
          await controller.settleResults(ctx);
          assert.equal(runtime.cleanupError, undefined);
        }
        t.mock.timers.tick(30_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (scenario === "native" || historical) assert.deepEqual(errors, []);
      else assert.match(String(errors[0]), /terminal record pruned/);
      assert.equal(deliveries, 1, scenario);
    } finally {
      controller.shutdown();
      if (scenario !== "native") entries.splice(0, entries.length, ...prior);
    }
  }
});

test("restored Core steering rechecks exact authority and assignment at publication", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  const ctx = support.fakeContext();
  const ownerSessionId = ctx.sessionManager.getSessionId();
  const build = support.HERDSMAN_BUILD;
  const activeRequestId = support.REQUEST_ID;
  const session = {
    id: support.CHILD_SESSION_ID,
    path: join(support.testTmpRoot, "live-core.jsonl"),
  };
  const launch = {
    version: 5 as const,
    build,
    ownerSessionId,
    runId: session.id,
    workspaceId: realCore.coreWorkspace(coreId, ownerSessionId),
    agentLabel: "core-live",
    paneId: "t36",
  };
  const mailbox = realMailbox.agentMailboxPath(launch.workspaceId, launch.agentLabel);
  const duplicate = realMailbox.agentMailboxPath(launch.workspaceId, "duplicate");
  const state = {
    ...launch,
    rootSessionId: ownerSessionId,
    piSessionId: session.id,
    piSessionFile: session.path,
    cwd: ctx.cwd,
    agentDefinition: "scout",
    activeRequestId,
    updatedAt: Date.now(),
    lastAck: { requestId: activeRequestId, accepted: true, acknowledgedAt: Date.now() },
  };
  const startup = { ...launch, status: "ready" as const, execution: { generation: 1 } };
  const fake = support.fakePi();
  let observation = "live";
  let beforePublication = () => {};
  let generationCurrent = true;
  let dispatch = true;
  let publicationUncertain = false;
  let publicationCount = 0;
  let authorityHeld = false;
  const errors: unknown[] = [];
  const assertLive = async () => assert.equal(observation, "live", "unverified native execution");
  const owner = {
    sessionId: ownerSessionId,
    async verify() {},
    async recoverSettled() {
      assert.fail("active assignment must not use settled recovery");
    },
    liveRecovery: {
      async recover(workspace: string, target: object, proof: object) {
        assert.equal(workspace, launch.workspaceId);
        assert.deepEqual(target, { paneId: launch.paneId, cwd: state.cwd, session });
        assert.deepEqual(proof, startup);
        await assertLive();
        return {
          ...target,
          verifyLive: assertLive,
          assertLiveGeneration: () =>
            assert.ok(generationCurrent, "Core server or Agent generation changed"),
          verifyStartup: (current: object) => assert.deepEqual(current, startup),
          async observeExecution() {
            return "live";
          },
        };
      },
      withAuthority(publish: () => void) {
        beforePublication();
        if (!dispatch) return;
        authorityHeld = true;
        try {
          publish();
        } finally {
          authorityHeld = false;
        }
      },
    },
  };
  const controller = createAgentController(
    fake.pi as never,
    {
      build,
      scope: { kind: "root" },
      registerRecipientFanIn: false,
      execution: { kind: "core", terminal: { restoredOrdinary: true, owner: () => owner } },
      onChanged() {},
      onWorkChanged() {},
      appendError: (_ctx: unknown, _kind: string, error: unknown) => errors.push(error),
      afterRequestPublishedForTest(path: string, request: RequestRecord) {
        assert.equal(path, mailbox);
        assert.equal(request.kind, "steer");
        assert.equal(authorityHeld, true);
        assert.ok(realLock.readLiveProcessLock(realLock.assignmentLockPath(mailbox)));
        publicationCount++;
        if (publicationUncertain) throw new Error("post-write failure");
        realMailbox.writeAgentState(mailbox, {
          ...state,
          steeringAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
        });
      },
    } as unknown as AgentControllerOptions,
  );
  t.after(() => {
    controller.shutdown();
    for (const path of [mailbox, duplicate])
      support.realFs.rmSync(path, { recursive: true, force: true });
  });
  realMailbox.writeAgentState(mailbox, state);
  realMailbox.writeAgentStartupOutcome(mailbox, startup);
  controller.registerTools();
  const tool = fake.tools.find(({ name }) => name === "steer_agent");
  assert.ok(tool);
  const steer = () =>
    tool.execute(
      "steer",
      { agent: launch.agentLabel, message: "Updated direction" },
      undefined,
      undefined,
      ctx,
    );
  const recover = () => controller.recoverRuntimes(ctx, new AbortController().signal);
  for (const refusal of ["clean exit", "loss", "unknown", "changed server"]) {
    observation = refusal;
    await recover();
    assert.equal(controller.runtimeForLabel(launch.agentLabel), undefined);
  }
  assert.equal(errors.length, 4);
  observation = "live";
  await recover();
  assert.equal(controller.runtimeForLabel(launch.agentLabel)?.recoveredLive, true);
  for (const race of [
    () => realMailbox.writeAgentState(mailbox, { ...state, activeRequestId: session.id }),
    () => realMailbox.writeAgentState(duplicate, { ...state, agentLabel: "duplicate" }),
    () =>
      realMailbox.writeAgentStartupOutcome(mailbox, { ...startup, execution: { generation: 2 } }),
    () => {
      dispatch = false;
    },
    () => {
      generationCurrent = false;
    },
  ]) {
    beforePublication = race;
    assert.equal((await steer()).details.ok, false);
    assert.equal(publicationCount, 0);
    realMailbox.writeAgentState(mailbox, state);
    realMailbox.writeAgentStartupOutcome(mailbox, startup);
    support.realFs.rmSync(duplicate, { recursive: true, force: true });
    dispatch = true;
    generationCurrent = true;
  }
  beforePublication = () => {};
  const accepted = (await steer()).details;
  assert.equal(accepted.ok, true);
  assert.equal(realMailbox.readAgentState(mailbox)?.steeringAck?.requestId, accepted.request_id);
  assert.deepEqual(realMailbox.readAgentState(mailbox)?.lastAck, state.lastAck);
  assert.equal(publicationCount, 1);
  publicationUncertain = true;
  const uncertain = (await steer()).details;
  assert.equal(uncertain.ok, false);
  assert.match(JSON.stringify(uncertain), /publication is indeterminate/);
  assert.ok(realMailbox.readUnacknowledgedRequest(mailbox, realMailbox.readAgentState(mailbox)));
  assert.equal((await steer()).details.ok, false);
  assert.equal(publicationCount, 2);
});

test("Core result delivery reports retry exhaustion without releasing ownership or evidence", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  const context = support.fakeContext();
  const build = support.HERDSMAN_BUILD;
  const ownerSessionId = context.sessionManager.getSessionId();
  const workspaceId = realCore.coreWorkspace(coreId, ownerSessionId);
  const label = "core-delivery-deadline";
  const mailboxPath = realMailbox.agentMailboxPath(workspaceId, label);
  const requestId = support.REQUEST_ID;
  const piSessionId = support.CHILD_SESSION_ID;
  const piSessionFile = join(support.testTmpRoot, piSessionId + ".jsonl");
  const identity = {
    version: 5 as const,
    workspaceId,
    ownerSessionId,
    runId: piSessionId,
    agentLabel: label,
    paneId: "t35",
  };
  const state = {
    ...identity,
    build,
    rootSessionId: ownerSessionId,
    cwd: context.cwd,
    piSessionId,
    piSessionFile,
    activeRequestId: requestId,
    agentDefinition: "scout",
    updatedAt: Date.now(),
    lastAck: { requestId, accepted: true, acknowledgedAt: Date.now() },
  };
  const startup = { ...identity, build, status: "ready" as const, execution: {} };
  const result = {
    ...identity,
    rootSessionId: ownerSessionId,
    requestId,
    status: "completed" as const,
    text: "retain the result",
    completedAt: Date.now(),
  };
  let probes = 0;
  const runtime: Runtime = {
    ...state,
    label,
    mailboxPath,
    exitExecution: {
      binding: {
        paneId: identity.paneId,
        cwd: context.cwd,
        async verifyLive() {},
        session: { id: piSessionId, path: piSessionFile },
        verifyStartup() {},
        async observeExecution() {
          probes++;
          return "live";
        },
      },
    },
  };
  const errors: unknown[][] = [];
  const controller = createAgentController(
    support.fakePi().pi as never,
    {
      build,
      execution: {
        kind: "core",
        terminal: { owner: () => ({ sessionId: ownerSessionId, async verify() {} }) },
      },
      scope: { kind: "root" },
      registerRecipientFanIn: false,
      appendError: (_ctx: unknown, kind: string, error: unknown) => {
        errors.push([kind, error]);
      },
      onChanged() {},
      sendResultMessage: () => assert.fail("delivery must not precede settlement"),
    } as unknown as AgentControllerOptions,
  );
  t.after(() => {
    controller.shutdown();
    support.realFs.rmSync(mailboxPath, { recursive: true, force: true });
  });
  realMailbox.writeAgentState(mailboxPath, state);
  realMailbox.writeAgentStartupOutcome(mailboxPath, startup);
  realMailbox.writeResult(mailboxPath, result);
  controller.setRuntime(runtime);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });

  assert.equal(await controller.deliverResult(runtime, context as never, result), false);
  assert.match(runtime.cleanupError!, /Result delivery failed; retrying:.*not exited naturally/);
  assert.equal(probes, 1);
  t.mock.timers.tick(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const diagnostic = runtime.cleanupError;
  assert.match(
    diagnostic!,
    /retry deadline reached.*Core settlement unverified.*terminal and mailbox/,
  );
  assert.deepEqual(errors, [["pi_herdsman_cleanup_error", diagnostic]]);
  assert.equal(probes, 2);
  t.mock.timers.tick(250);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(probes, 2, "exhaustion schedules no further retry");
  assert.equal(controller.runtimeForLabel(label), runtime);
  assert.equal(runtime.activeRequestId, requestId);
  assert.equal(runtime.completedRequestId, undefined);
  assert.equal(runtime.exitExecution?.settled, undefined);
  assert.deepEqual(realMailbox.readAgentState(mailboxPath), state);
  assert.deepEqual(realMailbox.readAgentStartupOutcome(mailboxPath), startup);
  assert.deepEqual(realMailbox.readResult(mailboxPath, requestId), result);
});

test("Core status distinguishes nested loss, unknown and durable settlement in both owner views", async (t) => {
  const { createAgentController } = await import("./agent-controller.ts");
  const { StatusWidget } = await import("./presentation.ts");
  const ctx = support.fakeContext();
  const rootSessionId = ctx.sessionManager.getSessionId();
  const workspaceId = realCore.coreWorkspace(coreId, rootSessionId);
  const requestId = support.REQUEST_ID;
  const build = support.HERDSMAN_BUILD;
  const binding = { session: { id: rootSessionId } } as CoreBinding;
  nativeStatus = new Map([
    ["t31", "live"],
    ["t32", "exited"],
  ]);
  const paths: string[] = [];
  const sessionDir = support.realFs.realpathSync(support.testTmpRoot);
  const parentFile = join(sessionDir, support.PARENT_SESSION_ID + ".jsonl");
  const { CURRENT_SESSION_VERSION } = await import("@earendil-works/pi-coding-agent");
  const { coreTerminalOwner } = await import("./herdr-core-execution.ts");

  let historicalProof = true;
  const owner = {
    ...coreTerminalOwner(binding),
    async verify() {},
    verifyHistoricalAssignment() {
      assert.ok(historicalProof, "exact historical startup proof unavailable");
    },
  };
  const pi = support.fakePi().pi as never;
  const controller = createAgentController(pi, {
    build,

    execution: {
      kind: "core",
      terminal: {
        owner: () => owner,
        assertLaunchSupported: realCore.assertCoreLaunchSupported,
      },
    },
    scope: { kind: "root" },
    workspaceId: () => workspaceId,
    agentDefinitions: async () => [],
    registerRecipientFanIn: false,
  } as unknown as AgentControllerOptions);
  const widget = new StatusWidget();
  t.after(() => {
    widget.dispose();
    controller.shutdown();
    nativeStatus = undefined;
    for (const path of paths) support.realFs.rmSync(path, { recursive: true });
    support.realFs.rmSync(parentFile, { force: true });
  });
  const states = [
    {
      ownerSessionId: rootSessionId,
      piSessionId: support.PARENT_SESSION_ID,
      paneId: "t31",
      agentLabel: "widget-parent",
      activeRequestId: requestId,
    },
    {
      ownerSessionId: support.PARENT_SESSION_ID,
      piSessionId: support.CHILD_SESSION_ID,
      paneId: "t32",
      agentLabel: "widget-leaf",
      completedRequestId: requestId,
    },
  ];
  for (const identity of states) {
    const path = realMailbox.agentMailboxPath(workspaceId, identity.agentLabel);
    paths.push(path);
    const now = Date.now();
    const launch = {
      workspaceId,
      build,
      runId: identity.piSessionId,
      version: 5 as const,
      ownerSessionId: identity.ownerSessionId,
      agentLabel: identity.agentLabel,
      paneId: identity.paneId,
    };
    realMailbox.writeAgentState(path, {
      ...launch,
      ...identity,
      rootSessionId,
      cwd: ctx.cwd,
      piSessionFile: join(sessionDir, identity.piSessionId + ".jsonl"),
      agentDefinition: "scout",
      updatedAt: now,
      lastAck: { requestId, accepted: true, acknowledgedAt: now },
    });
    realMailbox.writeAgentStartupOutcome(path, { ...launch, status: "ready", execution: {} });
  }
  const leaf = states[1]!;
  const receipt = {
    type: "custom_message",
    customType: "pi-herdsman-agent-result",
    details: {
      runId: leaf.piSessionId,
      requestId,
      ownerSessionId: leaf.ownerSessionId,
      workspaceId,
      agentLabel: leaf.agentLabel,
      paneId: leaf.paneId,
      cwd: ctx.cwd,
      piSessionId: leaf.piSessionId,
      piSessionFile: join(sessionDir, leaf.piSessionId + ".jsonl"),
      status: "completed",
    },
  };
  const settlement = {
    type: "custom",
    customType: "pi_herdsman_core_settled",
    data: { runId: leaf.piSessionId, requestId, address: leaf.paneId },
  };
  for (const [entries, expected] of [
    [[], "settling"],
    [[receipt], "settling"],
    [[settlement], "settling"],
    [[settlement, receipt], "settling"],
    [
      [{ ...receipt, details: { ...receipt.details, ownerSessionId: rootSessionId } }, settlement],
      "settling",
    ],
    [[receipt, { ...settlement, data: { ...settlement.data, address: "t99" } }], "settling"],
    [[receipt, settlement], "done"],
  ] as const) {
    support.realFs.writeFileSync(
      parentFile,
      [
        {
          type: "session",
          version: CURRENT_SESSION_VERSION,
          id: support.PARENT_SESSION_ID,
          cwd: ctx.cwd,
        },
        ...entries,
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    assert.equal((await controller.observeFreshAgentStatus(ctx)).agents[1]?.state, expected);
  }
  const snapshot = await controller.observeFreshAgentStatus(ctx);
  assert.deepEqual(
    snapshot.agents.map(({ label, state, parentLabel }) => [label, state, parentLabel]),
    [
      ["widget-parent", "working", undefined],
      ["widget-leaf", "done", "widget-parent"],
    ],
  );
  const parentPath = paths[0]!;
  const parent = realMailbox.readAgentState(parentPath)!;
  let childLive = true;
  controller.setRuntime({
    ...parent,
    label: parent.agentLabel,
    agentDefinition: "scout",
    mailboxPath: parentPath,
    exitExecution: {
      binding: {
        paneId: parent.paneId,
        cwd: parent.cwd,
        session: { id: parent.piSessionId, path: parentFile },
        verifyStartup() {},
        async verifyLive() {
          if (!childLive) throw new Error("exact execution no longer live");
        },
        async observeExecution() {
          return childLive ? "live" : "clean_exit";
        },
      },
    },
  });
  const list = () => controller.action(ctx as never, { action: "list" });
  assert.deepEqual((await list()).agents, [
    {
      agent: parent.agentLabel,
      agent_definition: "scout",
      state: "working",
      parent_label: undefined,
      available_tools: ["read_agent_transcript"],
      managed: true,
    },
    {
      agent: leaf.agentLabel,
      agent_definition: "scout",
      state: "done",
      parent_label: parent.agentLabel,
      available_tools: [],
      managed: true,
    },
  ]);
  childLive = false;
  await assert.rejects(
    controller.action(ctx as never, { action: "transcript", agent: parent.agentLabel }),
    /exact execution no longer live/,
  );
  assert.deepEqual(
    ((await list()).agents as { available_tools: string[] }[])[0]?.available_tools,
    [],
  );
  widget.setSnapshot(snapshot);
  assert.equal(widget.render(40)[2], "   └─ ○ scout  widget-leaf");
  assert.match(widget.render(16)[2]!, /^   └─ ○ scout/u);
  const nested = support.fakeContext([receipt, settlement]);
  nested.sessionManager.getSessionId = () => support.PARENT_SESSION_ID;
  const nestedOwner = { ...owner, sessionId: support.PARENT_SESSION_ID };
  const nestedController = createAgentController(pi, {
    build,

    execution: { kind: "core", terminal: { owner: () => nestedOwner } },
    scope: { kind: "managed-agent" },
    managedAgentRootSessionId: () => rootSessionId,
    workspaceId: () => workspaceId,
    registerRecipientFanIn: false,
  } as unknown as AgentControllerOptions);
  t.after(() => nestedController.shutdown());
  for (const [native, proof, expected] of [
    [undefined, true, "done"],
    [undefined, false, "unknown"],
    ["lost", false, "lost"],
    ["exited", false, "settling"],
  ] as const) {
    historicalProof = proof;
    nativeStatus = new Map([["t31", "live"]]);
    if (native) nativeStatus = new Map([...nativeStatus, ["t32", native]]);
    const rootView = await controller.observeFreshAgentStatus(ctx);
    assert.equal(rootView.agents[1]?.state, expected);
    assert.equal(rootView.agents[1]?.parentLabel, "widget-parent");
    const nestedView = await nestedController.observeFreshAgentStatus(nested);
    assert.deepEqual(
      nestedView.agents.map(({ label, state, parentLabel }) => [label, state, parentLabel]),
      [[leaf.agentLabel, expected, undefined]],
    );
  }
  historicalProof = true;
  nativeStatus = new Map([["t31", "live"]]);
  const duplicate = {
    ...realMailbox.readAgentState(paths[1]!)!,
    agentLabel: "duplicate-run",
    paneId: "t33",
    piSessionId: support.DEFAULT_PI_SESSION_ID,
    piSessionFile: join(sessionDir, support.DEFAULT_PI_SESSION_ID + ".jsonl"),
  };
  const duplicatePath = realMailbox.agentMailboxPath(workspaceId, duplicate.agentLabel);
  paths.push(duplicatePath);
  realMailbox.writeAgentState(duplicatePath, duplicate);
  for (const [view, context] of [
    [controller, ctx],
    [nestedController, nested],
  ] as const) {
    const snapshot = await view.observeFreshAgentStatus(context);
    assert.equal(snapshot.unavailable, false);
    assert.equal(snapshot.agents.find(({ label }) => label === leaf.agentLabel)?.state, "unknown");
  }
});

test("Core pending rows preserve unavailable inventory without changing the legacy widget", async () => {
  const { createAgentStatusRuntime } = await import("./agent-controller.ts");
  for (const preserveUnavailableWithPending of [false, true]) {
    const runtime = createAgentStatusRuntime();
    const snapshot = { agents: [], stale: false, unavailable: true };
    runtime.configure({
      preserveUnavailableWithPending,
      loadSnapshot: async () => snapshot,
      pendingStartEntries: () => [
        { label: "pending", definition: "scout", runId: "run", startedAt: Date.now() },
      ],
      clearPendingStart: () => false,
      runtimeForLabel: () => undefined,
      ownToolsSnapshot: () => ({}),
    });
    const ctx = { ...support.fakeContext(), hasUI: true };
    let rows: readonly string[] = [];
    ctx.ui.setWidget = (_key, factory) => {
      if (typeof factory === "function")
        rows = factory({ requestRender() {} } as never, ctx.ui.theme).render(60);
    };
    try {
      runtime.setSnapshot(snapshot);
      runtime.start(ctx);
      assert.equal(rows[0]?.includes("unavailable"), preserveUnavailableWithPending);
      assert.match(rows[1]!, /pending/);
    } finally {
      runtime.shutdown();
    }
  }
});

test("Core keeps valid Flexible tool restrictions when Agent discovery fails", async (t) => {
  setCoreEnvironment(t);
  const cwd = support.realFs.mkdtempSync(join(support.testTmpRoot, "restricted-core-"));
  const entries: unknown[] = [];
  const ctx = { ...support.fakeContext(entries), cwd };
  const path = join(cwd, "lead.jsonl");
  coreSession = { id: ctx.sessionManager.getSessionId(), path };
  const profiles = join(cwd, ".pi", "coordinators", "leads");
  const agents = join(cwd, ".pi", "agents");
  support.realFs.mkdirSync(profiles, { recursive: true });
  support.realFs.mkdirSync(agents, { recursive: true });
  support.realFs.writeFileSync(
    join(profiles, "flexible-lead.md"),
    "---\nname: flexible-lead\ntools: [read]\n---\nrestricted Core profile\n",
  );
  support.realFs.writeFileSync(join(agents, "invalid.md"), "---\nname: [\n---\n");
  const lead = support.fakePi({
    entries,
    activeTools: ["read", "bash", "delegate_agent"],
    allTools: ["read", "bash", "delegate_agent"].map((name) => ({ name })),
    exec: async () => assert.fail("no external command"),
  });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    coreSession = undefined;
    support.realFs.rmSync(cwd, { recursive: true });
  });
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  assert.ok(support.realFs.existsSync(realLock.sessionActivationLockPath(path)));
  assert.deepEqual(lead.pi.getActiveTools(), ["read"]);
  assert.equal(
    (
      (await lead.events.get("tool_call")![0]!({ toolName: "delegate_agent" }, ctx)) as {
        block: boolean;
      }
    ).block,
    true,
  );
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
  assert.match(
    event.systemPromptOptions.sections.pi_herdsman_lead_execution!,
    /restricted Core profile/,
  );
  assert.equal(event.systemPromptOptions.sections.agent_definitions, undefined);
  assert.ok(
    entries.some(
      (entry) => (entry as { customType?: string }).customType === "pi_herdsman_definition_error",
    ),
  );
});

test("nested Core delegation refuses owner revocation while claiming delegation authority", async (t) => {
  const { createAgentController, claimDelegationLock } = await import("./agent-controller.ts");
  const ctx = support.fakeContext();
  const sessionId = ctx.sessionManager.getSessionId();
  const workspaceId = realCore.coreWorkspace(coreId, sessionId);
  let owner: { sessionId: string } | undefined = { sessionId };
  const pi = support.fakePi({ exec: async () => assert.fail("unexpected TUI command") });
  const controller = createAgentController(
    pi.pi as never,
    {
      scope: { kind: "managed-agent" },
      execution: { kind: "core", terminal: { owner: () => owner, assertLaunchSupported() {} } },
      workspaceId() {
        owner = undefined;
        return workspaceId;
      },
      registerRecipientFanIn: false,
    } as unknown as AgentControllerOptions,
  );
  t.after(() => controller.shutdown());
  controller.setReady(true);
  await assert.rejects(
    controller.action(ctx as never, {
      action: "delegate",
      definition: "scout",
      task: "Read only.",
    }),
    /Core requires a verified delegation owner/,
  );
  assert.equal(owner, undefined);
  claimDelegationLock(workspaceId, sessionId)();
});

test("Core launch refusal leaves no delegation locks, mailbox, evidence or reserved session", async (t) => {
  setCoreEnvironment(t);
  const pi = support.fakePi({ exec: async () => assert.fail("unexpected external command") });
  support.registerExtension!(pi.pi as never);
  const delegate = pi.tools.find((tool) => tool.name === "delegate_agent");
  assert.ok(delegate);
  const durablePaths = () =>
    [support.testTmpRoot, support.PI_AGENT_ROOT].map((root) =>
      support.realFs.readdirSync(root, { recursive: true }).sort(),
    );
  const before = durablePaths();
  const result = await delegate.execute(
    "core-refusal",
    { definition: "scout", label: "core-refusal", task: "Read the assignment." },
    undefined,
    undefined,
    support.fakeContext(),
  );
  assert.equal(result.details.ok, false);
  assert.match(result.details.error.message, /native launch transport unavailable/);
  assert.deepEqual(durablePaths(), before);
});

test("ordinary Core shares a checkout, rechecks exact claims, and fences uncertain launches", async (t) => {
  setCoreEnvironment(t);
  const ctx = { ...support.fakeContext(), cwd: support.testTmpRoot };
  const sessionDir = support.realFs.mkdtempSync(join(ctx.cwd, "core-uncertain-"));
  coreSession = { id: ctx.sessionManager.getSessionId(), path: join(sessionDir, "lead.jsonl") };
  coreUncertain = { sessionDir, attempts: 0, retained: [] };
  const lead = support.fakePi({
    allTools: [{ name: "delegate_agent" }],
    exec: async () => assert.fail("unexpected external command"),
  });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    coreUncertain = undefined;
    coreSession = undefined;
  });
  const storage = await import("./supervision.ts");
  const runtime = storage.supervisionRuntime(join(sessionDir, "dispatch-assignment.sock"));
  t.after(() => support.realFs.rmSync(runtime.root, { recursive: true, force: true }));
  for (const checkoutPath of [support.realFs.realpathSync.native(ctx.cwd), undefined]) {
    storage.writeProjectAssignment(runtime, {
      version: 2,
      id: support.PARENT_SESSION_ID,
      repoKey: checkoutPath ? "same-checkout" : "unavailable-unrelated-repository",
      branch: "independent",
      ...(checkoutPath && { checkoutPath }),
      text: "owned by a different session",
    });
  }
  const lateRuntime = storage.supervisionRuntime(join(sessionDir, "late-assignment.sock"));
  t.after(() => support.realFs.rmSync(lateRuntime.root, { recursive: true, force: true }));
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  assert.ok(support.realFs.existsSync(realLock.sessionActivationLockPath(coreSession.path)));
  const tool = lead.tools.find((item) => item.name === "delegate_agent")!;
  const delegate = (label: string) =>
    tool.execute(
      label,
      { definition: "scout", label, task: "Test only." },
      undefined,
      undefined,
      ctx,
    );
  coreUncertain.beforeDispatch = () => {
    storage.writeProjectAssignment(lateRuntime, {
      version: 2,
      id: ctx.sessionManager.getSessionId(),
      repoKey: "late-assignment",
      branch: "late",
      text: "published between preflight and dispatch",
    });
  };
  const refused = await delegate("core-session-claimed");
  assert.match(refused.details.error.message, /This Pi session has a Manager assignment/);
  assert.equal(coreUncertain.attempts, 0);
  coreUncertain.beforeDispatch = undefined;
  support.realFs.rmSync(lateRuntime.root, { recursive: true });
  let prepares = 0;
  lead.pi.events.on("pi-herdsman:managed-agent-bootstrap", (event: any) => {
    if (event.agent === "core-with-bootstrap")
      event.register("test", () => {
        prepares++;
      });
  });
  const unsupported = await delegate("core-with-bootstrap");
  assert.match(
    unsupported.details.error.message,
    /Core does not support external bootstrap participants/,
  );
  assert.equal(prepares, 0);
  assert.equal(coreUncertain.attempts, 0);
  const boundFailure = await delegate("core-bound");
  assert.match(boundFailure.details.error.message, /initialization failed: definition failed/);
  assert.match((await delegate("core-bound")).details.error.message, /label already exists/);
  assert.equal(coreUncertain.attempts, 1);
  const result = await delegate("core-uncertain");
  assert.match(result.details.error.message, /preserving lane evidence.*launch outcome unverified/);
  for (const [index, path] of coreUncertain.retained.entries())
    assert.equal(support.realFs.existsSync(path), true, "retained launch input " + index);
  const list = lead.tools.find(({ name }) => name === "list_agents")!;
  const listed = await list.execute("list", {}, undefined, undefined, ctx);
  assert.deepEqual(
    listed.details.agents.find(({ agent }: { agent: string }) => agent === "core-uncertain"),
    {
      agent: "core-uncertain",
      agent_definition: "scout",
      state: "unknown",
      parent_label: undefined,
      available_tools: [],
      managed: true,
    },
  );
  const retry = await delegate("core-uncertain-retry");
  assert.match(retry.details.error.message, /unverified launch.*do not retry/);
  assert.equal(coreUncertain.attempts, 2);
});

test("startup hands one held assignment-lock claim through task publication", async (t) => {
  support.setLeadEnvironment();
  const label = "deterministic-startup-lock";
  const startup = support.startupExecutor(label, () => support.DEFAULT_PI_SESSION_ID);
  assignmentMailbox = startup.mailbox;
  let releaseChildLock: (() => void) | undefined;
  let agentGetCount = 0;
  const pi = support.fakePi({
    exec: async (command, args, options) => {
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        assignmentClaims.delete(startup.mailbox);
        releaseChildLock = realLock.claimProcessLock(realLock.assignmentLockPath(startup.mailbox));
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") agentGetCount++;
      return result;
    },
  });
  const context = support.fakeContext();
  support.registerExtension!(pi.pi as never);
  const sessionStart = pi.events.get("session_start")?.[0];
  assert.ok(sessionStart, "session_start handler was not registered");
  await sessionStart(undefined, context);
  try {
    const resultPromise = pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "id",
        { definition: "agent", label, task: "publish under retained lock" },
        undefined,
        undefined,
        context,
      );

    await t.waitFor(() => {
      assert.ok(releaseChildLock, "child did not hold its startup lock");
      assert.ok(
        agentGetCount >= 2,
        "initial submission must finish integration validation while the child lock is held",
      );
    });
    assert.throws(() => realLock.claimProcessLock(realLock.assignmentLockPath(startup.mailbox)));
    const release = releaseChildLock;
    assert.ok(release, "child lock release was not captured");
    release();
    releaseChildLock = undefined;

    const result = await resultPromise;
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
  } finally {
    releaseChildLock?.();
    pi.events.get("session_shutdown")?.[0]();
    startup.stopMailboxConsumer();
    support.resetAgentMailbox(startup.mailbox);
    assignmentClaims.delete(startup.mailbox);
    assignmentMailbox = undefined;
  }
});

test("Core Coordinator dispatch accepts an early exact claim, but retains an ambiguous launch", async (t) => {
  const { launchCoreCoordinator, settleCoreCoordinatorReady } =
    await import("./herdr-core-execution.ts");
  const storage = await import("./supervision.ts");
  for (const outcome of ["exact", "response-first", "wrong-child", "lost-response"] as const) {
    await t.test(outcome, async (t) => {
      const server = {
        endpoint: join(support.testTmpRoot, outcome + ".sock"),
        id: coreId,
        socket: "core-socket",
        pid: 1,
        birth: "core-birth",
        peer: "1:1",
      };
      const native = { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
      const runtime = storage.supervisionRuntime(native);
      const admission = realLock.acquireCoordinatorAdmission(undefined, native);
      t.after(() => {
        coordinatorLaunch = undefined;
        nativeStatus = undefined;
        admission.release();
        support.realFs.rmSync(runtime.root, { recursive: true, force: true });
      });
      const owner: import("./herdr-core.ts").OrdinaryCoreBinding = {
        server,
        session: { id: "manager-session", path: join(support.testTmpRoot, "manager.jsonl") },
        process: {
          argv: ["native-observed"],
          address: "t1",
          birth: "manager-birth",
          cwd: support.testTmpRoot,
          pid: process.pid,
          created: 1,
        },
        terminal: { tty: 42, launchPid: process.pid, launchBirth: "manager-birth" },
        installed: {
          core: "/core",
          pi: "/pi",
          profile: "/profile",
          proof: "profile",
          checkout: "repo",
        },
      };
      const attempt = {
        version: 2,
        phase: "pending",
        launchId: "adcd7ad9-3cf6-4003-b28a-b69dd22eda73",
        sessionId: "lead-session",
        sessionFile: join(support.testTmpRoot, "lead.jsonl"),
        checkoutPath: join(support.testTmpRoot, "linked"),
        canonicalRepoKey: join(support.testTmpRoot, ".git"),
        assignmentRepoKey: join(support.testTmpRoot, ".git"),
        role: "assigned-lead",
        definition: "managed-lead",
        branch: "project",
        createdAt: Date.now(),
        core: { owner: realCore.coreStartupProof(owner), leaseId: "manager-lease" },
        admission: admission.claim,
      } as const;
      let dispatches = 0;
      let publishLate: (() => void) | undefined;
      coordinatorLaunch = async (
        _owner,
        session,
        launchId,
        _extension,
        args,
        _env,
        _signal,
        authority,
      ) => {
        assert.equal(launchId, attempt.launchId);
        assert.ok(args.some((arg) => arg.startsWith("--" + COORDINATOR_LAUNCH_FLAG + "=")));
        authority.dispatchIfAuthorized(() => dispatches++);
        const child = {
          server,
          session,
          process: {
            ...owner.process,
            cwd: attempt.checkoutPath,
            address: "t2",
            created: 2,
            pid: process.pid + 1,
            birth: "child-birth",
          },
        };
        const publish = () => {
          assert.throws(
            () => storage.claimCoordinatorStartAttempt(runtime, attempt),
            /native execution/,
          );
          const proof = realCore.coreStartupProof(child);
          assert.throws(
            () =>
              storage.claimCoordinatorStartAttempt(runtime, attempt, {
                ...proof,
                server: { ...server, birth: "wrong-server" },
              }),
            /native execution/,
          );
          storage.claimCoordinatorStartAttempt(
            runtime,
            attempt,
            outcome === "wrong-child"
              ? { ...proof, process: { ...proof.process, birth: "different-child" } }
              : proof,
          );
          storage.writeLeadCoordinationState(runtime, {
            version: 1,
            role: "lead",
            instanceId: "344c208c-11c3-401b-9ec8-8a8ffae1c9a0",
            piSessionId: attempt.sessionId,
            updatedAt: Date.now(),
            build: support.HERDSMAN_BUILD,
            startupAttestation: {
              kind: "model_restore",
              assignmentId: attempt.sessionId,
              generation: "344c208c-11c3-401b-9ec8-8a8ffae1c9a0",
              result: "verified",
              launchId,
              coreExecution: proof,
            },
          });
        };
        if (outcome === "response-first") publishLate = publish;
        else publish();
        if (outcome === "lost-response") throw new TerminalLaunchUnverified("lost response");
        return child;
      };
      const start = () =>
        launchCoreCoordinator(owner, support.fakeContext(), runtime, attempt, {
          extensionPath: "/extension",
          agentArgs: [],
          launch: {
            launchId: attempt.launchId,
            build: support.HERDSMAN_BUILD,
            projectTrusted: true,
          },
          withAuthority: (operation) => operation(),
        });
      if (outcome === "exact" || outcome === "response-first") {
        const ready = await start();
        if (outcome === "response-first") {
          assert.equal(await ready(), false);
          assert.ok(publishLate);
          publishLate();
        }
        assert.equal(await ready(), true);
        assert.equal(storage.readCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
      } else {
        await assert.rejects(async () => (await start())(), /mismatched|lost response/);
        assert.equal(
          storage.readCoordinatorStartAttempt(runtime, attempt.sessionId)?.phase,
          "claimed",
        );
        await assert.rejects(start, /already exists/);
        const retained = storage.readCoordinatorStartAttempt(runtime, attempt.sessionId);
        assert.ok(retained?.phase === "claimed");
        let authorized = false;
        const reconcile = () =>
          settleCoreCoordinatorReady(owner, support.fakeContext(), runtime, retained, {
            build: support.HERDSMAN_BUILD,
            withAuthority(perform) {
              if (!authorized) throw new Error("authority changed");
              return perform();
            },
          });
        if (outcome === "wrong-child") {
          await assert.rejects(reconcile, /mismatched execution proof/);
        } else {
          await assert.rejects(reconcile, /native status unavailable/);
          nativeStatus = new Map([["t2", "exited"]]);
          assert.equal(await reconcile(), false);
          nativeStatus = new Map([["t2", "live"]]);
          await assert.rejects(reconcile, /authority changed/);
        }
        assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, attempt.sessionId), retained);
        if (outcome === "lost-response") {
          authorized = true;
          assert.equal(await reconcile(), true);
          assert.equal(storage.readCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
          await assert.rejects(reconcile, /changed before verification/);
        }
      }
      assert.equal(dispatches, 1);
    });
  }
});

test("Chief reconciles only the ready Core Manager named by the repository guard", async (t) => {
  setCoreEnvironment(t);
  const storage = await import("./supervision.ts");
  const { createChiefProjectRuntime } = await import("./chief-project.ts");
  const fs = support.realFs;
  const checkout = fs.realpathSync.native(fs.mkdtempSync(join(support.testTmpRoot, "core-guard-")));
  const home = fs.realpathSync.native(
    fs.mkdtempSync(join(support.testTmpRoot, "core-guard-home-")),
  );
  const original = join(home, "original");
  const replacement = join(home, "replacement");
  const alias = join(home, ".pi");
  if (process.platform !== "win32") {
    const os = (await import("node:os")).default;
    const account = os.userInfo();
    t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
    fs.mkdirSync(original);
    fs.mkdirSync(replacement);
    fs.symlinkSync(original, alias);
  }
  const common = join(checkout, ".git");
  fs.mkdirSync(common);
  const server = {
    endpoint: process.env.HC_TERMINAL_SOCKET!,
    id: coreId,
    socket: "core-socket",
    pid: 1,
    birth: "core-birth",
    peer: "1:1",
  };
  const native = { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
  const runtime = storage.supervisionRuntime(native);
  const owner: import("./herdr-core.ts").OrdinaryCoreBinding = {
    server,
    session: { id: "chief-session", path: join(checkout, "chief.jsonl") },
    process: {
      argv: [],
      address: "t1",
      birth: "chief",
      pid: process.pid,
      created: 1,
      cwd: checkout,
    },
    terminal: { tty: 42, launchPid: process.pid, launchBirth: "chief" },
    installed: {
      core: "/core",
      pi: "/pi",
      profile: "/profile",
      proof: "profile",
      checkout: "repo",
    },
  };
  coordinatorLaunch = async () => assert.fail("retained guard must never redispatch");
  let chiefLease = "chief-lease";
  const sessionId = "401a186b-1e71-4b6a-9c2a-a05e98c17122";
  const sessionFile = join(checkout, "manager.jsonl");
  const launchId = "896c26c9-c381-47a5-b76e-3c11d0cb6c64";
  const configuration = "a".repeat(64);
  fs.writeFileSync(
    sessionFile,
    [
      { type: "session", version: 3, id: sessionId, cwd: checkout },
      {
        type: "custom",
        id: "role",
        parentId: null,
        customType: "pi-herdsman-role",
        data: { sessionId, role: "manager", leadTools: [] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const execution = realCore.coreStartupProof({
    server,
    session: { id: sessionId, path: sessionFile },
    process: { ...owner.process, address: "t2", created: 2, birth: "child" },
  });
  const lease = storage.claimManagerLease(
    {
      build: support.HERDSMAN_BUILD,
      canonicalRepoKey: common,
      repoKey: common,
      piSessionId: sessionId,
      piSessionFile: sessionFile,
      nativeIdentity: { backend: "core", binding: execution },
    },
    runtime,
  );
  t.after(() => {
    coordinatorLaunch = undefined;
    nativeStatus = undefined;
    lease.release();
  });
  storage.writeManagerRecoveryReference(runtime, {
    version: 1,
    canonicalRepoKey: common,
    piSessionId: sessionId,
    piSessionFile: sessionFile,
  });
  const admission = realLock.acquireCoordinatorAdmission(undefined, native);
  const pending = {
    version: 2,
    role: "manager",
    phase: "pending",
    launchId,
    sessionId,
    sessionFile,
    canonicalRepoKey: common,
    checkoutPath: checkout,
    definition: "manager",
    createdAt: Date.now(),
    core: { owner: realCore.coreStartupProof(owner), leaseId: chiefLease },
    admission: admission.claim,
  } as const;
  try {
    storage.writeCoordinatorStartAttempt(runtime, pending);
    storage.claimCoordinatorStartAttempt(runtime, pending, execution);
  } finally {
    admission.release();
  }
  const guard = storage.managerDescriptorPath(common) + ".unsettled";
  fs.writeFileSync(
    guard,
    JSON.stringify({
      version: 1,
      chiefRoot: runtime.root,
      action: "start",
      core: true,
      session: execution.session,
      launchId,
      launchConfiguration: configuration,
    }),
    { mode: 0o600 },
  );
  const { pi } = support.fakePi({
    exec: async (command, args) => {
      assert.equal(command, "git");
      return {
        code: 0,
        stdout: args.includes("--show-toplevel") ? checkout : common,
        stderr: "",
        killed: false,
      };
    },
  });
  const chief = createChiefProjectRuntime(pi as never, {
    runtime: () => runtime,
    build: support.HERDSMAN_BUILD,
    extensionPath: "/not-needed",
    assertChief: async () => {},
    remoteIdentity: async () => assert.fail("unexpected legacy discovery"),
    coreOwner: () => owner,
    assertCoreActivation: () => {},
    chiefLeaseId: () => chiefLease,
  });
  const reconcile = () =>
    chief.startCoordinator({ role: "manager", checkout }, support.fakeContext());
  const retained = storage.readCoordinatorStartAttempt(runtime, sessionId);
  assert.equal((await reconcile()).status, "partial_failure");
  assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, sessionId), retained);
  assert.ok(fs.existsSync(guard));
  const instanceId = "344c208c-11c3-401b-9ec8-8a8ffae1c9a0";
  storage.writeLeadCoordinationState(runtime, {
    version: 1,
    role: "manager",
    instanceId,
    piSessionId: sessionId,
    updatedAt: Date.now(),
    build: support.HERDSMAN_BUILD,
    startupAttestation: {
      kind: "model_restore",
      assignmentId: sessionId,
      generation: instanceId,
      result: "verified",
      launchId,
      launchConfiguration: configuration,
      coreExecution: execution,
    },
  });
  nativeStatus = new Map([["t2", "live"]]);
  chiefLease = "different-chief";
  assert.equal((await reconcile()).status, "partial_failure");
  assert.ok(fs.existsSync(guard));
  chiefLease = pending.core.leaseId;
  if (process.platform !== "win32") {
    const statuses = new Map<string, "live" | "exited">([["t2", "live"]]);
    nativeStatus = statuses;
    const retarget = t.mock.method(statuses, "get", (address: string) => {
      assert.equal(address, "t2");
      fs.unlinkSync(alias);
      fs.symlinkSync(replacement, alias);
      return "live" as const;
    });
    try {
      assert.equal((await reconcile()).status, "partial_failure");
      assert.deepEqual(storage.readCoordinatorStartAttempt(runtime, sessionId), retained);
      assert.ok(fs.existsSync(guard));
      assert.ok(fs.existsSync(guard.replace(/\.unsettled$/, ".startup.lock")));
      assert.deepEqual(fs.readdirSync(replacement), []);
    } finally {
      retarget.mock.restore();
      fs.unlinkSync(alias);
      fs.symlinkSync(original, alias);
    }
  }
  assert.deepEqual(await reconcile(), { status: "already_running", repository: checkout });
  assert.equal(storage.readCoordinatorStartAttempt(runtime, sessionId), undefined);
  assert.equal(fs.existsSync(guard), false);
});

test("Core Assigned Lead publishes readiness and guards Agent assignment without legacy placement", async (t) => {
  setCoreEnvironment(t);
  process.env.PI_HERDSMAN_CORE_RESERVATION = JSON.stringify({ kind: "assigned-lead" });
  const storage = await import("./supervision.ts");
  const { coordinatorLaunchArgs } = await import("./coordinator-startup.ts");
  const checkout = support.realFs.realpathSync.native(
    support.realFs.mkdtempSync(join(support.testTmpRoot, "assigned-core-")),
  );
  const common = join(checkout, "common.git");
  const gitDir = join(checkout, "linked.git");
  support.realFs.mkdirSync(common);
  support.realFs.mkdirSync(gitDir);
  const server = {
    endpoint: process.env.HC_TERMINAL_SOCKET!,
    id: coreId,
    socket: "core-socket",
    pid: 1,
    birth: "core-birth",
    peer: "1:1",
  };
  const native = { backend: "core" as const, endpoint: server.endpoint, serverId: server.id };
  const runtime = storage.supervisionRuntime(native);
  const admission = realLock.acquireCoordinatorAdmission(undefined, native);
  const owner = {
    server,
    session: { id: "manager-session", path: join(checkout, "manager.jsonl") },
    process: {
      argv: [],
      address: "t1",
      birth: "owner",
      pid: process.pid,
      created: 1,
      cwd: checkout,
    },
  };
  const lease = storage.claimManagerLease(
    {
      build: support.HERDSMAN_BUILD,
      canonicalRepoKey: common,
      repoKey: common,
      piSessionId: owner.session.id,
      piSessionFile: owner.session.path,
      nativeIdentity: { backend: "core", binding: realCore.coreStartupProof(owner) },
    },
    runtime,
  );
  t.after(() => {
    delete process.env.PI_HERDSMAN_CORE_RESERVATION;
    assignedObservation = undefined;
    expectedManagerProof = undefined;
    coreManagerLive = true;
    coordinatorLaunch = undefined;
    coreUncertain = undefined;
    if (assignmentMailbox) assignmentClaims.delete(assignmentMailbox);
    assignmentMailbox = undefined;
    projectPublicationLocks = [];
    lease.release();
    admission.release();
    support.realFs.rmSync(runtime.root, { recursive: true, force: true });
    support.realFs.rmSync(checkout, { recursive: true, force: true });
  });
  const entries: unknown[] = [];
  const ctx = { ...support.fakeContext(entries), cwd: checkout, hasUI: true, mode: "tui" as const };
  let renderWidget: (() => readonly string[]) | undefined;
  ctx.ui.setWidget = (key, factory) => {
    if (key !== "pi-herdsman" || typeof factory !== "function") return;
    const widget = factory({ requestRender() {} } as never, ctx.ui.theme);
    renderWidget = () => widget.render(100);
  };
  const sessionId = ctx.sessionManager.getSessionId();
  const sessionFile = join(checkout, "assigned.jsonl");
  ctx.sessionManager.getSessionFile = () => sessionFile;
  support.realFs.writeFileSync(
    sessionFile,
    JSON.stringify({ type: "session", id: sessionId, cwd: checkout }) + String.fromCharCode(10),
  );
  const definition = "managed-lead";
  entries.push({
    type: "custom",
    customType: storage.COORDINATOR_DEFINITION_ENTRY,
    data: { version: 1, sessionId, category: "lead", name: definition },
  });
  storage.writeProjectAssignment(runtime, {
    version: 2,
    id: sessionId,
    repoKey: common,
    branch: "project",
    definition,
    piSessionFile: sessionFile,
    checkoutPath: checkout,
    text: "Run the project",
  });
  const launchId = "06226128-7ac5-4e50-9a5c-b3c04b28136a";
  const pending = {
    version: 2,
    phase: "pending",
    launchId,
    sessionId,
    sessionFile,
    role: "assigned-lead",
    definition,
    branch: "project",
    checkoutPath: checkout,
    canonicalRepoKey: common,
    assignmentRepoKey: common,
    createdAt: Date.now(),
    admission: admission.claim,
    core: { owner: realCore.coreStartupProof(owner), leaseId: lease.descriptor.leaseId },
  } as const;
  storage.writeCoordinatorStartAttempt(runtime, pending);
  assignedObservation = {
    server,
    session: { id: sessionId, path: sessionFile },
    process: { ...owner.process, address: "t2", created: 2, birth: "child" },
  };
  const missingFlag = support.fakePi({
    exec: async () => assert.fail("unexpected Git before launch authorization"),
  });
  support.registerExtension!(missingFlag.pi as never);
  for (const start of missingFlag.events.get("session_start") ?? [])
    await start({ reason: "startup" }, ctx);
  assert.deepEqual(missingFlag.pi.getActiveTools(), []);
  assert.equal(storage.readCoordinatorStartAttempt(runtime, sessionId)?.phase, "pending");
  assert.equal(support.realFs.existsSync(realLock.sessionActivationLockPath(sessionFile)), false);
  const launchArg = coordinatorLaunchArgs({
    launchId,
    build: support.HERDSMAN_BUILD,
    projectTrusted: true,
  })[0]!;
  expectedManagerProof = realCore.coreStartupProof(owner);
  storage.writeLeadCoordinationState(runtime, {
    version: 1,
    role: "manager",
    instanceId: "344c208c-11c3-401b-9ec8-8a8ffae1c9a0",
    piSessionId: owner.session.id,
    build: support.HERDSMAN_BUILD,
    updatedAt: Date.now(),
  });
  const lead = support.fakePi({
    entries,
    allTools: [{ name: "codemode" }, { name: "delegate_agent" }],
    flagValues: new Map([[COORDINATOR_LAUNCH_FLAG, launchArg.slice(launchArg.indexOf("=") + 1)]]),
    exec: async (command, args) => {
      assert.equal(command, "git");
      const stdout = (
        {
          "--show-toplevel": checkout,
          "--git-dir": gitDir,
          "--git-common-dir": common,
          HEAD: "project",
        } as Record<string, string>
      )[args.at(-1)!];
      assert.ok(stdout, args.join(" "));
      return { stdout, stderr: "", code: 0, killed: false };
    },
  });
  const notices: string[] = [];
  ctx.ui.notify = (message) => {
    notices.push(message);
  };
  const wait = new AbortController();
  const publications: { mailbox: string; request: RequestRecord }[] = [];
  support.registerExtensionForTest(lead.pi as never, {
    afterRequestPublished(mailbox, request) {
      if (request.agentLabel === "late-ack") {
        publications.push({ mailbox, request });
        wait.abort();
      }
      return undefined;
    },
  });
  try {
    for (const start of lead.events.get("session_start") ?? [])
      await start({ reason: "startup" }, ctx);
    for (const resources of lead.events.get("resources_discover") ?? []) await resources({}, ctx);
    assert.equal(
      storage.readCoordinatorStartAttempt(runtime, sessionId)?.phase,
      "claimed",
      JSON.stringify({ entries, notices }),
    );
    assert.equal(
      storage.readLeadCoordinationState(runtime, sessionId)?.startupAttestation?.launchId,
      launchId,
    );
    assert.equal(
      storage.readSessionKind(ctx.sessionManager.getEntries(), sessionId)?.kind,
      "managed",
    );
    storage.writeChiefMessage(
      {
        version: 2,
        build: support.HERDSMAN_BUILD,
        kind: "project_assignment",
        id: sessionId,
        fromSessionId: owner.session.id,
        toSessionId: sessionId,
        leadSessionId: sessionId,
        leaseId: lease.descriptor.leaseId,
        branch: "project",
        createdAt: Date.now(),
        text: "Project assignment ready.",
      },
      runtime,
    );
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
    const handoff = (lead.sent as { customType?: string; content: string }[]).find(
      (message) => message.customType === "pi-herdsman-project_assignment",
    );
    assert.match(handoff?.content ?? "", /Run the project/);
    const prompt = Object.values(event.systemPromptOptions.sections).join("\n");
    assert.match(prompt, /You are an Assigned Lead/);
    assert.doesNotMatch(prompt, /message_manager|list_peers|message_peer/);
    await t.waitFor(() => {
      const header = stripVTControlCharacters(renderWidget?.()[0] ?? "");
      assert.match(header, /^\S+ lead · managed(?:\s|$)/u);
      assert.doesNotMatch(header, /unavailable|retired|flexible|orchestrate/);
    });
    const { createLeadProjectRuntime } = await import("./lead/project.ts");
    const { settleCoreCoordinatorReady } = await import("./herdr-core-execution.ts");
    admission.release();
    nativeStatus = new Map([["t2", "live"]]);
    coordinatorLaunch = async () => assert.fail("retained assignment must not redispatch");
    let simulateAssignmentChange = false;
    let staleAssignmentRead = false;
    const project = createLeadProjectRuntime({
      pi: support.fakePi({
        exec: async (command, args, options?: { cwd?: string; timeout?: number }) => {
          assert.equal(command, "git");
          assert.ok(options?.cwd);
          const stdout = (
            {
              "--show-toplevel": options.cwd,
              "--git-dir": options.cwd === checkout ? gitDir : common,
              "--git-common-dir": common,
              HEAD: "project",
            } as Record<string, string>
          )[args.at(-1)!];
          assert.ok(stdout, args.join(" "));
          return { stdout, stderr: "", code: 0, killed: false };
        },
      }).pi,
      HERDSMAN_BUILD: support.HERDSMAN_BUILD,
      leadRuntime: { managerLease: lease },
      activeRole: () => "manager",
      currentManager: async () => lease.descriptor,
      managerLease: () => lease,
      sameManagerDescriptor: storage.sameManagerDescriptor,
      supervisionRuntime: () => runtime,
      readProjectAssignment: (...args: Parameters<typeof storage.readProjectAssignment>) => {
        const assignment = storage.readProjectAssignment(...args);
        return assignment && staleAssignmentRead ? { ...assignment, text: "changed" } : assignment;
      },
      readLeadCoordinationState: storage.readLeadCoordinationState,
      withProjectWorkLock: async (_key: string, operation: () => Promise<unknown>) => operation(),
      launchCoreAssignedLead: () => assert.fail("retained assignment must not dispatch"),
      writeChiefMessage: () => assert.fail("retained assignment must not republish"),
      settleCoreAssignedLead: (
        ...args: Parameters<typeof settleCoreCoordinatorReady> extends [any, ...infer Rest]
          ? Rest
          : never
      ) => settleCoreCoordinatorReady(owner, ...args),
      observeCoreAssignedLead: async () => {
        staleAssignmentRead = simulateAssignmentChange;
        return nativeStatus?.get("t2") === "live";
      },
    } as never);
    const managerCtx = { ...support.fakeContext(), cwd: common };
    managerCtx.sessionManager.getSessionId = () => owner.session.id;
    const reconcile = () =>
      project.activateProjectLead(
        { action: "delegate", branch: "project", task: "Do not dispatch this task" },
        managerCtx as never,
      );
    const assignmentBefore = storage.readProjectAssignment(runtime, common, "project");
    const status = (result: Awaited<ReturnType<typeof reconcile>>) =>
      "status" in result.details ? result.details.status : undefined;
    try {
      const staff = await project.executeStaff(
        "staff",
        { action: "list" },
        undefined,
        undefined,
        managerCtx as never,
      );
      assert.deepEqual(staff.details.work, await project.observeCoreStaff(managerCtx as never));
      assert.equal(staff.details.work[0]?.status, "unknown");
      assert.ok(staff.details.work[0]?.startup);
      assert.equal(status(await reconcile()), "handoff_incomplete");
      assert.equal(storage.readCoordinatorStartAttempt(runtime, sessionId), undefined);
      const receipt = handoff as unknown as { details: Record<string, unknown> };
      const persist = (details: Record<string, unknown>, id = sessionId) =>
        support.realFs.writeFileSync(
          sessionFile,
          [
            { type: "session", version: 3, id, cwd: checkout },
            entries[0],
            { ...handoff, type: "custom_message", details },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n",
        );
      for (const [field, value] of Object.entries({
        id: "other",
        fromSessionId: "other",
        toSessionId: "other",
        leadSessionId: "other",
        leaseId: "other",
        branch: "other",
      })) {
        persist({ ...receipt.details, [field]: value });
        assert.equal(status(await reconcile()), "handoff_incomplete", field);
      }
      persist(receipt.details, "other-session");
      assert.equal(status(await reconcile()), "handoff_incomplete");
      persist(receipt.details);
      const recovered = await reconcile();
      assert.equal(status(recovered), "assignment_persisted");
      assert.match(JSON.stringify(recovered.content), /Task acceptance is not verified/);
      simulateAssignmentChange = true;
      await assert.rejects(
        reconcile,
        /assignment changed before Core Coordinator settlement or handoff/,
      );
      simulateAssignmentChange = staleAssignmentRead = false;
      nativeStatus = undefined;
      await assert.rejects(reconcile, /readiness could not be verified/);
      assert.deepEqual(storage.readProjectAssignment(runtime, common, "project"), assignmentBefore);
    } finally {
      nativeStatus = undefined;
      coordinatorLaunch = undefined;
    }
    const { createLeadRoleTransitions } = await import("./lead-runtime.ts");
    const { requireCompatibleBuild } = await import("./compatibility.ts");
    const transitions = createLeadRoleTransitions(
      {} as never,
      {
        supervisionRuntime: () => runtime,
        readLeadCoordinationState: storage.readLeadCoordinationState,
        build: support.HERDSMAN_BUILD,
        requireCompatibleBuild,
        remoteChiefAgent: () =>
          assert.fail("Core Manager verification must not use legacy placement"),
      } as never,
    );
    const currentManager = () => transitions.currentManager(ctx, { repoKey: common });
    assert.deepEqual(await currentManager(), lease.descriptor);
    coreManagerLive = false;
    await assert.rejects(currentManager, /Manager native identity changed/);
    for (const handler of lead.events.get("agent_start") ?? []) await handler({}, ctx);
    for (const handler of lead.events.get("turn_end") ?? [])
      await handler(
        {
          outcome: "completed",
          messageEntryId: "completed-response",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Project result" }],
          },
        },
        ctx,
      );
    for (const handler of lead.events.get("agent_before_settle") ?? [])
      await handler({ outcome: "completed" }, ctx);
    for (const handler of lead.events.get("agent_settled") ?? [])
      await handler({ aborted: false }, ctx);
    const [report] = storage.listProjectMessageHeaders(runtime, common, "project");
    assert.ok(report, JSON.stringify(entries));
    assert.equal(report.fromSessionId, sessionId);
    assert.equal(
      storage.readProjectMessage(runtime, common, "project", report.id).text,
      "Project result",
    );
    coreManagerLive = true;
    coreUncertain = { sessionDir: checkout, attempts: 0, retained: [] };
    projectPublicationLocks = [
      storage.projectAssignmentAuthorityLockPath(),
      storage.projectAssignmentPath(runtime, common, "project") + ".lock",
    ];
    let stopConsumer: ReturnType<typeof support.consumeMailboxRequest> | undefined;
    t.after(async () => {
      await stopConsumer?.();
    });
    let refusedMailbox = "";
    let lateDispatches = 0;
    coordinatorLaunch = async (parent, session, runId, _ext, _args, env, _signal, authority) => {
      assert.deepEqual(parent, assignedObservation);
      const value = (key: string) =>
        env
          .filter((entry) => entry.startsWith(key + "="))
          .at(-1)!
          .slice(key.length + 1);
      const agentLabel = value("PI_HERDSMAN_LABEL");
      const mailbox = value("PI_HERDSMAN_MAILBOX");
      const child: CoreBinding = {
        server,
        session,
        process: {
          ...parent.process,
          address: agentLabel === "guarded" ? "t3" : agentLabel === "late-ack" ? "t5" : "t4",
          created: 3,
          birth: "agent",
        },
      };
      authority.dispatchIfAuthorized(() => {
        if (agentLabel === "late-ack") lateDispatches++;
      });
      const identity = {
        version: 5 as const,
        build: support.HERDSMAN_BUILD,
        runId,
        ownerSessionId: sessionId,
        workspaceId: value("PI_HERDSMAN_WORKSPACE_ID"),
        agentLabel,
        paneId: child.process.address,
      };
      const state = {
        ...identity,
        cwd: checkout,
        rootSessionId: sessionId,
        piSessionId: session.id,
        piSessionFile: session.path,
        updatedAt: Date.now(),
      };
      realMailbox.writeAgentState(mailbox, state);
      realMailbox.writeAgentStartupOutcome(mailbox, {
        ...identity,
        status: "ready",
        execution: realCore.coreStartupProof(child),
      });
      if (agentLabel === "guarded") {
        assignmentClaims.delete(mailbox);
        assignmentMailbox = mailbox;
        stopConsumer = support.consumeMailboxRequest(mailbox, (request) => {
          realMailbox.writeAgentState(mailbox, {
            ...state,
            activeRequestId: request.requestId,
            lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
          });
        });
      } else if (agentLabel !== "late-ack") {
        refusedMailbox = mailbox;
        storage.removeProjectAssignment(runtime, common, "project");
      }
      return child;
    };
    const delegate = lead.tools.find(({ name }) => name === "delegate_agent")!;
    const run = (label: string, signal?: AbortSignal) =>
      delegate.execute(
        label,
        { definition: "agent", label, task: "Test only." },
        signal,
        undefined,
        ctx,
      );
    const accepted = await run("guarded");
    assert.equal(accepted.details.ok, true, JSON.stringify(accepted.details));
    const interrupted = await run("late-ack", wait.signal);
    assert.equal(interrupted.details.ok, false);
    assert.match(interrupted.details.error.message, /preserving lane evidence/i);
    assert.equal(interrupted.details.error.rollbackOccurred, false);
    assert.equal(interrupted.details.error.retryAttempted, false);
    assert.equal(lateDispatches, 1);
    assert.equal(publications.length, 1);
    const { mailbox, request } = publications[0]!;
    assert.equal(request.kind, "task");
    const state = realMailbox.readAgentState(mailbox);
    assert.ok(state?.piSessionFile && support.realFs.existsSync(state.piSessionFile));
    assert.equal(realMailbox.readAgentStartupOutcome(mailbox)?.status, "ready");
    assert.equal(
      realMailbox.readUnacknowledgedRequest(mailbox, state)?.requestId,
      request.requestId,
    );

    // Acceptance becomes durable only after the owner has returned failure.
    realMailbox.writeAgentState(mailbox, {
      ...state,
      activeRequestId: request.requestId,
      lastAck: { requestId: request.requestId, accepted: true, acknowledgedAt: Date.now() },
      updatedAt: Date.now(),
    });
    assert.ok(realMailbox.readRequest(mailbox, request.requestId));
    assert.equal(
      realMailbox.unacknowledgedRequestExists(mailbox, realMailbox.readAgentState(mailbox)),
      false,
    );
    const duplicate = await run("late-ack");
    assert.match(duplicate.details.error.message, /label already exists/);
    assert.equal(lateDispatches, 1);
    assert.equal(publications.length, 1);

    const refused = await run("changed");
    assert.match(
      refused.details.error.message,
      /preserving lane evidence.*(?:assignment changed|current exact assignment)/i,
    );
    assert.equal(refused.details.error.rollbackOccurred, false);
    assert.equal(refused.details.error.retryAttempted, false);
    assert.ok(refusedMailbox);
    assert.equal(realMailbox.readUnacknowledgedRequest(refusedMailbox), undefined);
    assert.equal(realMailbox.readAgentStartupOutcome(refusedMailbox)?.status, "ready");
    const retainedSession = realMailbox.readAgentState(refusedMailbox)?.piSessionFile;
    assert.ok(retainedSession && support.realFs.existsSync(retainedSession));
  } finally {
    for (const shutdown of lead.events.get("session_shutdown") ?? []) await shutdown({}, ctx);
  }
});
