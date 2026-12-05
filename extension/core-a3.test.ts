import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  statSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as nativeProcess from "./core-a3-process.ts";
import type { CoreA3ProcessDetail, CoreA3ProcessObservation } from "./core-a3.ts";

const darwin = process.platform === "darwin";
const supported = (darwin || process.platform === "linux") && !!process.getuid?.();
const serverPid = darwin ? process.pid + 1 : process.pid;
const ownerPid = process.pid + 2;
const exe = realpathSync(process.execPath);
const cwd = process.cwd();
const argv = darwin
  ? [exe, "--mock-pi", "arg with spaces", ""]
  : supported
    ? readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(0, -1)
    : [];
const helper = "/trusted/core-a3-observer-macos";
let helperFile: string | undefined;
let observedTty = 42;
const terminalArgv = darwin ? [helper, "clean-pi-lead", ...argv] : argv;
const execution = { exe, argv, cwd };
const child = { kind: "present", birth: "child-instance", uid: process.getuid?.() ?? -1 } as const;
let instance: CoreA3ProcessObservation = child;
let peer = `${serverPid}:1`;
let launchedExecution: typeof execution | undefined;
let launchedGone = false;
let launchedUid = child.uid;
let details: CoreA3ProcessObservation = { ...child, execution };
if (darwin) {
  const originalRealpath = fs.realpathSync;
  mock.method(fs, "realpathSync", (path: Parameters<typeof fs.realpathSync>[0]) => {
    if (path === process.env.PI_HERDSMAN_CORE_A3_SOCKET)
      throw Object.assign(new Error("Bun cannot realpath a socket leaf"), { code: "EOPNOTSUPP" });
    return originalRealpath(path);
  });
  syncBuiltinESMExports();
  mock.module("./core-a3-process.ts", {
    namedExports: {
      ...nativeProcess,
      coreA3ProcessSupported: () => true,
      trustedHelper: () => helperFile ?? helper,
      async withCoreA3Relay(
        target: string | { endpoint: string },
        _signal: unknown,
        use: (pin: string, exchange: (line: string) => Promise<string>) => Promise<unknown>,
      ) {
        if (!peer) throw new Error("native peer unavailable");
        const socket = createConnection(typeof target === "string" ? target : target.endpoint);
        const reader = createInterface({ input: socket });
        const lines = reader[Symbol.asyncIterator]();
        try {
          await once(socket, "connect");
          return await use(peer, async (line) => {
            socket.write(line + "\n");
            const reply = await lines.next();
            if (reply.done) throw new Error("native transport closed");
            return reply.value;
          });
        } finally {
          reader.close();
          socket.destroy();
        }
      },
      observeCoreA3Process(pid: number, detail: CoreA3ProcessDetail): CoreA3ProcessObservation {
        if (pid === serverPid && detail === "instance")
          return { ...child, birth: "server-instance" };
        if (pid === ownerPid + 1)
          return launchedGone
            ? { kind: "gone" }
            : {
                ...child,
                uid: launchedUid,
                birth: "launched-instance",
                execution: launchedExecution,
              };
        if (pid === ownerPid) return { ...child, birth: "owner-instance", execution, tty: 42 };
        assert.equal(pid, process.pid);
        if (detail === "terminal") return { ...child, tty: observedTty };
        return detail === "instance" ? instance : details;
      },
    },
  });
}
const {
  assertCoreA3LaunchSupported,
  coreA3Settled,
  coreA3Workspace,
  coreA3StartupProof,
  detectTerminalEnvironment,
  launchCoreA3,
  observeCoreA3Agent,
  observeCoreA3Session,
  ordinaryCoreA3Session,
  verifyCoreA3Child,
  verifyCoreA3Live,
  verifyCoreA3Startup,
  verifyOrdinaryCoreA3Session,
} = await import("./core-a3.ts");
const { coreA3TerminalOwner } = await import("./core-a3-execution.ts");

test("terminal environment only selects native candidates, never a partial prototype", () => {
  const core = { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/core.sock" };
  for (const [env, expected] of [
    [{}, undefined],
    [{ HERDR_ENV: "1" }, "herdr"],
    [core, "core"],
    [{ ...core, HERDR_ENV: "1" }, "conflict"],
    [{ ...core, HERDR_PANE_ID: "p1" }, "conflict"],
    [{ HC_TERMINAL_ID: "t1" }, "incomplete"],
    [{ ...core, HC_TERMINAL_ID: "" }, "incomplete"],
    [{ HC_TERMINAL_SOCKET: "/tmp/core.sock" }, "incomplete"],
    [{ PI_HERDSMAN_CORE_A3: "1" }, "incomplete"],
  ] as const)
    assert.equal(detectTerminalEnvironment(env), expected);
});

test("ordinary Core session uses Pi's intended path without creating it", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "core-pi-session-"));
  try {
    const dir = join(root, "sessions");
    const sessionManager = SessionManager.create(cwd, dir);
    const ctx = {
      cwd,
      mode: "tui",
      isProjectTrusted: () => true,
      sessionManager,
    } as unknown as ExtensionContext;
    const path = sessionManager.getSessionFile()!;
    const id = sessionManager.getSessionId();
    assert.deepEqual(ordinaryCoreA3Session(ctx), { id, path });
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
    assert.throws(
      () => ordinaryCoreA3Session({ ...ctx, isProjectTrusted: () => false }),
      /trusted interactive/,
    );
    assert.throws(
      () => ordinaryCoreA3Session({ ...ctx, sessionManager: SessionManager.inMemory(cwd) }),
      /native persistence/,
    );
    mkdirSync(dir);
    writeFileSync(path, JSON.stringify(sessionManager.getHeader()) + "\n");
    assert.throws(() => ordinaryCoreA3Session(ctx), /does not restore/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "A3 verifies native Pi and Core generations and refuses incomplete startup proof",
  { skip: !supported },
  async () => {
    const lane = mkdtempSync(join(realpathSync(tmpdir()), "core-a3-test-"));
    const profile = join(lane, "pi");
    const sessions = join(lane, "sessions");
    const run = join(lane, "run");
    const tmp = join(lane, "tmp");
    const home = join(lane, "home");
    for (const dir of [profile, sessions, run, tmp, home]) mkdirSync(dir, { mode: 0o700 });
    const endpoint = join(run, "core.sock");
    const id = "a".repeat(32);
    const ambient = { ...process.env };
    const sessionManager = SessionManager.create(cwd, sessions);
    const sessionFile = sessionManager.getSessionFile()!;
    const header = sessionManager.getHeader();
    writeFileSync(sessionFile, JSON.stringify(header) + "\n", { mode: 0o600 });
    const ctx = {
      cwd,
      sessionManager,
      isProjectTrusted: () => projectTrusted,
    } as unknown as ExtensionContext;
    const terminal = {
      address: "t1",
      argv: terminalArgv,
      cwd,
      pid: process.pid,
      state: "live",
      created_ms: 1,
      keep: darwin,
      labels: { "herdr.space": "scratch" },
      reason: "exited",
      rm: false,
      parent: null,
      exit_code: 0,
      signal: null,
    };
    const ownerTerminal = { ...terminal, address: "t2", pid: ownerPid };
    let statusId = id;
    let writes = 0;
    let loseLaunchReply = false;
    let normalLaunch = false;
    let projectTrusted = true;
    const explicitExtensions = [
      "--extension",
      "builtin:codemode",
      "--extension",
      "/local/inspector",
      "--extension",
      "npm:example-provider",
    ];
    let authorized = false;
    let launched: typeof terminal | undefined;
    const rpc = createServer((socket) => {
      const methods: string[] = [];
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => {
        buffer += data;
        if (!buffer.endsWith("\n")) return;
        const request = JSON.parse(buffer);
        buffer = "";
        methods.push(request.method);
        assert.equal(request.jsonrpc, "2.0");
        assert.equal(request.id, darwin ? methods.length : 1);
        let result;
        switch (request.method) {
          case "hello":
            assert.deepEqual(request.params, { generation: 1 });
            result = { generation: 1, version: "0.1.23", core: { id } };
            break;
          case "server.status":
            assert.deepEqual(request.params, {});
            result = { version: "0.1.23", pid: serverPid, core: { id: statusId } };
            break;
          case "terminal.get":
            if (darwin && request.params.terminal === "t2") result = ownerTerminal;
            else if (launched && request.params.terminal === launched.address) result = launched;
            else {
              assert.deepEqual(request.params, { terminal: "t1" });
              result = terminal;
            }
            break;
          case "terminal.run":
            assert.deepEqual(methods, ["hello", "server.status", "terminal.get", "terminal.run"]);
            writes++;
            if (loseLaunchReply) {
              socket.destroy();
              return;
            }
            assert.equal(request.params.on, undefined);
            assert.equal(request.params.cwd, cwd);
            assert.equal(request.params.keep, true);
            assert.equal(
              { HOME: "/core-default-home", ...request.params.env }.HOME,
              normalLaunch ? realpathSync(userInfo().homedir) : home,
            );
            if (normalLaunch) {
              assert.ok(
                authorized,
                "the pinned connection must dispatch within the authority check",
              );
              assert.equal(request.params.env.PI_CODING_AGENT_DIR, profile);
              assert.equal(request.params.env.PATH, process.env.PATH);
              assert.equal(request.params.env.PROFILE_ONLY_SECRET, undefined);
              assert.deepEqual(
                JSON.parse(request.params.env.PI_HERDSMAN_CORE_A3_RESERVATION).owner.process.argv,
                [],
              );
              assert.deepEqual(request.params.argv.slice(-11), [
                "--no-extensions",
                ...explicitExtensions,
                "--provider",
                "profile-provider",
                "--model",
                "profile-model",
              ]);
            }
            assert.deepEqual(
              request.params.labels,
              terminal.labels["herdr.space"]
                ? {
                    "herdr.space": "scratch",
                    "herdr.tab": "a3-run",
                  }
                : undefined,
            );
            assert.deepEqual(request.params.argv.slice(0, 3), [
              helperFile ?? helper,
              "clean-pi-agent",
              exe,
            ]);
            launchedExecution = { ...execution, argv: request.params.argv.slice(2) };
            launched = { ...terminal, address: "t3", pid: ownerPid + 1, argv: request.params.argv };
            result = launched;
            break;
          default:
            assert.fail("unexpected A3 RPC: " + request.method);
        }
        const reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n";
        if (darwin) socket.write(reply);
        else socket.end(reply);
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        rpc.once("error", reject);
        rpc.listen(endpoint, resolve);
      });
      for (const key of Object.keys(ambient)) if (key.startsWith("HERDR_")) delete process.env[key];
      Object.assign(process.env, {
        PI_HERDSMAN_CORE_A3: "1",
        PI_HERDSMAN_CORE_A3_ID: id,
        PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
        PI_HERDSMAN_CORE_A3_PI: exe,
        HC_TERMINAL_ID: terminal.address,
        HC_TERMINAL_SOCKET: endpoint,
        PI_CODING_AGENT_DIR: profile,
        PI_CODING_AGENT_SESSION_DIR: sessions,
        TMPDIR: tmp,
        HOME: home,
      });
      const binding = await observeCoreA3Session(ctx, true);
      assert.deepEqual(binding.session, { id: sessionManager.getSessionId(), path: sessionFile });
      assert.equal(binding.server.id, id);
      assert.equal(binding.process.pid, process.pid);
      if (darwin) {
        // Core reports the original shell and a different foreground group leader.
        const foreground = Object.assign(terminal, { foreground: { pid: ownerPid + 1 } });
        foreground.pid = ownerPid;
        helperFile = join(lane, "helper");
        writeFileSync(helperFile, "immutable helper");
        const checkout = statSync(cwd, { bigint: true });
        const ordinary = {
          ...binding,
          process: { ...binding.process, argv },
          terminal: { tty: 42, launchPid: ownerPid, launchBirth: "owner-instance" },
          installed: {
            pi: exe,
            core: exe,
            profile,
            proof:
              createHash("sha256").update(readFileSync(helperFile)).digest("hex") +
              ":" +
              checkout.dev +
              ":" +
              checkout.ino,
          },
        };
        delete process.env.PI_HERDSMAN_CORE_A3;
        delete process.env.PI_HERDSMAN_CORE_A3_ID;
        delete process.env.PI_HERDSMAN_CORE_A3_SOCKET;
        delete process.env.PI_HERDSMAN_CORE_A3_PI;
        try {
          await verifyOrdinaryCoreA3Session(ordinary, ctx, true);
          observedTty++;
          await assert.rejects(
            verifyOrdinaryCoreA3Session(ordinary, ctx, true),
            /controlling device/,
          );
          observedTty--;
          unlinkSync(sessionFile);
          await verifyOrdinaryCoreA3Session(ordinary, ctx, false);
          await assert.rejects(verifyOrdinaryCoreA3Session(ordinary, ctx, true));
          writeFileSync(sessionFile, JSON.stringify(header) + "\n", { mode: 0o600 });
          const targetManager = SessionManager.create(cwd, sessions);
          const reserved = {
            id: targetManager.getSessionId(),
            path: targetManager.getSessionFile()!,
          };
          writeFileSync(reserved.path, JSON.stringify(targetManager.getHeader()) + "\n", {
            mode: 0o600,
          });
          normalLaunch = true;
          process.env.HOME = realpathSync(userInfo().homedir);
          process.env.PATH = "/usr/bin:/bin";
          process.env.PROFILE_ONLY_SECRET = "synthetic-not-for-core";
          const launch = (dispatchIfAuthorized: (dispatch: () => void) => void) =>
            launchCoreA3(
              ordinary,
              reserved,
              "run",
              "/extension",
              [...explicitExtensions, "--provider", "profile-provider", "--model", "profile-model"],
              [],
              undefined,
              { ctx, cwd, dispatchIfAuthorized },
            );
          projectTrusted = false;
          await assert.rejects(
            launch(() => assert.fail("untrusted launch reached dispatch authorization")),
            /admitted Pi session or native environment changed/,
          );
          projectTrusted = true;
          assert.equal(writes, 0);
          await assert.rejects(
            launch(() => {
              throw new Error("authority changed");
            }),
            /authority changed/,
          );
          assert.equal(writes, 0);
          observedTty++;
          await assert.rejects(
            launch(() => assert.fail("authority reached after terminal changed")),
            /controlling device/,
          );
          observedTty--;
          assert.equal(writes, 0);
          await assert.rejects(
            launch((dispatch) => {
              writeFileSync(helperFile!, "replacement during authorization");
              dispatch();
            }),
            /native Core observer changed/,
          );
          assert.equal(writes, 0);
          writeFileSync(helperFile, "immutable helper");
          const owner = coreA3TerminalOwner(ordinary);
          const build = { version: "0.0.0", sha256: "a".repeat(64) };
          const childExecution = await owner.launch(ctx, {
            label: "scout",
            runId: "run",
            cwd,
            extensionPath: "/extension",
            build,
            agentArgs: [
              ...explicitExtensions,
              "--provider",
              "profile-provider",
              "--model",
              "profile-model",
            ],
            env: [],
            session: reserved,
            assertAuthorized() {
              authorized = true;
            },
          });
          assert.equal(childExecution.paneId, "t3");
          assert.deepEqual(childExecution.session, reserved);
          assert.equal(writes, 1);
          const proof = {
            server: ordinary.server,
            session: reserved,
            process: {
              address: "t3",
              created: launched!.created_ms,
              pid: ownerPid + 1,
              birth: "launched-instance",
              cwd,
            },
          };
          const startup = {
            version: 5,
            status: "ready",
            build,
            runId: "run",
            ownerSessionId: ordinary.session.id,
            workspaceId: coreA3Workspace(id, ordinary.session.id),
            agentLabel: "scout",
            paneId: "t3",
            execution: proof,
          } as const;
          childExecution.verifyStartup(startup);
          assert.throws(
            () =>
              childExecution.verifyStartup({
                ...startup,
                execution: { ...proof, session: ordinary.session },
              }),
            /mismatched managed startup/,
          );
          const childArgv = launchedExecution!.argv;
          launchedExecution!.argv = childArgv.map((arg) =>
            arg === "npm:example-provider" ? "npm:other-provider" : arg,
          );
          await assert.rejects(childExecution.verifyLive(), /argv.*cwd mismatch/);
          launchedExecution!.argv = childArgv;
          await childExecution.verifyLive();
          assert.equal(await childExecution.settled(), false);
          launchedUid++;
          await assert.rejects(childExecution.verifyLive(), /invalid owner/);
          launchedUid--;
          peer = `${serverPid}:2`;
          await assert.rejects(childExecution.verifyLive(), /Core peer generation changed/);
          peer = ordinary.server.peer!;
          launched!.state = "finished";
          await assert.rejects(childExecution.settled(), /clean process exit unproven/);
          launchedGone = true;
          assert.equal(await childExecution.settled(), true);
          launchedGone = false;
          writeFileSync(helperFile, "replacement helper");
          await assert.rejects(childExecution.settled(), /observer changed/);
          writes = 0;
          launched = undefined;
          await assert.rejects(
            verifyOrdinaryCoreA3Session(ordinary, ctx, true),
            /observer changed/,
          );
          assert.equal(writes, 0);
        } finally {
          normalLaunch = false;
          process.env.HOME = home;
          if (ambient.PATH === undefined) delete process.env.PATH;
          else process.env.PATH = ambient.PATH;
          delete process.env.PROFILE_ONLY_SECRET;
          helperFile = undefined;
          terminal.pid = process.pid;
          Object.assign(process.env, {
            PI_HERDSMAN_CORE_A3: "1",
            PI_HERDSMAN_CORE_A3_ID: id,
            PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
            PI_HERDSMAN_CORE_A3_PI: exe,
          });
        }
      }
      await verifyCoreA3Live(binding);
      assert.equal(await coreA3Settled(binding), false);
      terminal.state = "finished";
      await assert.rejects(coreA3Settled(binding), /clean process exit unproven/);
      if (darwin) {
        instance = { kind: "unknown" };
        await assert.rejects(coreA3Settled(binding), /clean process exit unproven/);
        for (const absent of [
          { kind: "gone" },
          { ...child, birth: "replacement-instance" },
        ] as const) {
          instance = absent;
          assert.equal(await coreA3Settled(binding), true);
        }
        instance = { kind: "gone" };
        terminal.reason = "lost";
        await assert.rejects(coreA3Settled(binding), /clean process exit unproven/);
        terminal.reason = "exited";
        instance = child;
      }
      terminal.state = "live";
      if (darwin) {
        details = { ...child, uid: child.uid + 1, execution };
        await assert.rejects(verifyCoreA3Live(binding), /invalid owner/);
        for (const wrong of [
          { exe: exe + ".wrong" },
          { argv: [...argv, "extra"] },
          { cwd: cwd + ".wrong" },
        ]) {
          details = { ...child, execution: { ...execution, ...wrong } };
          await assert.rejects(verifyCoreA3Live(binding), /process instance\/argv\/cwd mismatch/);
        }
        details = { ...child, execution };

        const ownerSession = SessionManager.create(cwd, sessions);
        const path = ownerSession.getSessionFile()!;
        writeFileSync(path, JSON.stringify(ownerSession.getHeader()) + "\n", { mode: 0o600 });
        const ownerId = ownerSession.getSessionId();
        const root = SessionManager.create(cwd, sessions).getSessionId();
        const scope = coreA3Workspace(id, root);
        assert.notEqual(scope, coreA3Workspace(id, ownerId));
        await assert.rejects(async () => coreA3Workspace(id, "t1"), /invalid exact root scope/);
        process.env.PI_HERDSMAN_CORE_A3_RESERVATION = JSON.stringify({
          session: binding.session,
          owner: {
            server: binding.server,
            session: { id: ownerId, path },
            process: { ...binding.process, address: "t2", pid: ownerPid, birth: "owner-instance" },
          },
          runId: "nested-run",
        });
        terminal.argv = [helper, "clean-pi-agent", ...argv];
        await assert.rejects(
          verifyCoreA3Child(ctx, "nested-run", ownerId, scope, root),
          /managed owner workspace or root mismatch/,
        );
        await assert.rejects(
          verifyCoreA3Child(ctx, "nested-run", ownerId, scope, root, () =>
            assert.fail("wrong native owner role"),
          ),
          /owner is not a managed Agent/,
        );
        ownerTerminal.argv = terminal.argv;
        const reservation = JSON.parse(process.env.PI_HERDSMAN_CORE_A3_RESERVATION!);
        reservation.owner.process.argv = ownerTerminal.argv;
        process.env.PI_HERDSMAN_CORE_A3_RESERVATION = JSON.stringify(reservation);
        await assert.rejects(
          verifyCoreA3Child(ctx, "nested-run", ownerId, coreA3Workspace(id, ownerId), root),
          /Core instance or root scope mismatch/,
        );
        await assert.rejects(
          verifyCoreA3Child(ctx, "nested-run", root, scope, root),
          /reservation mismatch/,
        );
        let verifiedOwner: unknown;
        const admitted = await verifyCoreA3Child(
          ctx,
          "nested-run",
          ownerId,
          scope,
          root,
          (owner) => {
            verifiedOwner = owner;
          },
        );
        assert.deepEqual(verifiedOwner, reservation.owner);
        assert.deepEqual(admitted.session, binding.session);
        ownerTerminal.argv = terminalArgv;
        terminal.argv = terminalArgv;
        delete process.env.PI_HERDSMAN_CORE_A3_RESERVATION;
      }
      const proof = coreA3StartupProof(binding);
      assert.doesNotThrow(() => verifyCoreA3Startup(binding, JSON.parse(JSON.stringify(proof))));
      for (const incompatible of [
        undefined,
        { ...proof, server: { ...proof.server, endpoint: endpoint + ".wrong" } },
        { ...proof, server: { ...proof.server, id: "b".repeat(32) } },
        { ...proof, process: { ...proof.process, address: "t2" } },
        {
          ...proof,
          process: { ...proof.process, birth: proof.process.birth + ".wrong" },
        },
        { ...proof, session: { ...proof.session, id: "different" } },
        { ...proof, session: { ...proof.session, path: sessionFile + ".wrong" } },
      ])
        assert.throws(() => verifyCoreA3Startup(binding, incompatible), /missing or mismatched/);
      terminal.created_ms++;
      await assert.rejects(verifyCoreA3Live(binding), /live process generation mismatch/);
      terminal.created_ms--;
      terminal.address = "t2";
      await assert.rejects(observeCoreA3Session(ctx, true), /terminal identity/);
      terminal.address = "t1";
      statusId = "b".repeat(32);
      await assert.rejects(verifyCoreA3Live(binding), /Core instance changed/);
      statusId = id;
      delete process.env.HC_TERMINAL_SOCKET;
      await assert.rejects(observeCoreA3Session(ctx, true), /missing native endpoint/);
      process.env.HC_TERMINAL_SOCKET = endpoint;
      writeFileSync(sessionFile, JSON.stringify({ ...header, id: "different" }) + "\n");
      await assert.rejects(observeCoreA3Session(ctx, true), /session header mismatch/);
      writeFileSync(sessionFile, JSON.stringify(header) + "\n");
      const childSession = SessionManager.create(cwd, sessions);
      const target = { path: childSession.getSessionFile()!, id: childSession.getSessionId() };
      writeFileSync(target.path, JSON.stringify(childSession.getHeader()) + "\n", { mode: 0o600 });
      const launch = () => launchCoreA3(binding, target, "run", "/extension", [], []);
      if (darwin) {
        delete process.env.PI_HERDSMAN_CORE_A3_RESERVATION;
        assert.doesNotThrow(assertCoreA3LaunchSupported);
        assert.equal(binding.server.peer, peer);
        peer = "";
        await assert.rejects(launch(), /native peer unavailable/);
        peer = `${serverPid}:2`;
        await assert.rejects(launch(), /Core peer generation changed/);
        peer = binding.server.peer!;
        statusId = "b".repeat(32);
        await assert.rejects(launch(), /Core instance changed/);
        statusId = id;
        writeFileSync(sessionFile, JSON.stringify({ ...header, cwd: "/wrong" }) + "\n");
        await assert.rejects(launch(), /session header mismatch/);
        writeFileSync(sessionFile, JSON.stringify(header) + "\n");
        assert.equal(writes, 0);
        assert.equal((await launch()).process.address, "t3");
        assert.equal(writes, 1);
        terminal.labels["herdr.space"] = "";
        const childBinding = await launch();
        assert.equal(writes, 2, "missing frontend hints must not prevent launch");
        const childProof = coreA3StartupProof(childBinding);
        const observation = { address: childBinding.process.address, cwd, session: target };
        assert.equal(await observeCoreA3Agent(binding, observation, childProof), "live");
        launched!.created_ms++;
        await assert.rejects(
          observeCoreA3Agent(binding, observation, childProof),
          /generation mismatch/,
        );
        launched!.created_ms--;
        launched!.state = "finished";
        await assert.rejects(
          observeCoreA3Agent(binding, observation, childProof),
          /clean process exit unproven/,
        );
        launchedGone = true;
        assert.equal(await observeCoreA3Agent(binding, observation, childProof), "exited");
        loseLaunchReply = true;
        await assert.rejects(
          launch(),
          /launch outcome unverified; preserve reservation and do not retry/,
        );
        assert.equal(writes, 3, "lost response must not trigger another dispatch");
      } else {
        await assert.rejects(launch(), /native launch transport unavailable/);
      }

      const alias = endpoint + ".alias";
      symlinkSync(endpoint, alias);
      process.env.HC_TERMINAL_SOCKET = process.env.PI_HERDSMAN_CORE_A3_SOCKET = alias;
      await assert.rejects(observeCoreA3Session(ctx, true), /invalid socket/);
      process.env.HC_TERMINAL_SOCKET = process.env.PI_HERDSMAN_CORE_A3_SOCKET = endpoint;

      // Leave the original server listening while a new listener takes its pathname.
      unlinkSync(endpoint);
      let replacementConnections = 0;
      const replacement = createServer((socket) => {
        replacementConnections++;
        socket.destroy();
      });
      try {
        await new Promise<void>((resolve, reject) => {
          replacement.once("error", reject);
          replacement.listen(endpoint, resolve);
        });
        await assert.rejects(
          launch(),
          darwin ? /Core process instance changed/ : /native launch transport unavailable/,
        );
        assert.equal(replacementConnections, 0, "launch must not connect to the replacement");
      } finally {
        await new Promise<void>((resolve) => replacement.close(() => resolve()));
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in ambient)) delete process.env[key];
      Object.assign(process.env, ambient);
      await new Promise<void>((resolve) => rpc.close(() => resolve()));
      rmSync(lane, { recursive: true, force: true });
    }
  },
);
