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
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as coreInstallation from "./core-installation.ts";
import * as nativeProcess from "./herdr-core-process.ts";
import { herdsmanTempRoot } from "./storage.ts";
import type {
  CoreProcessDetail,
  CoreProcessObservation,
  OrdinaryCoreBinding,
} from "./herdr-core.ts";

const darwin = process.platform === "darwin";
const supported = darwin && !!process.getuid?.();
const serverPid = process.pid + 1;
const ownerPid = process.pid + 2;
const exe = realpathSync(process.execPath);
let selectedPi = exe;
const cwd = process.cwd();
const argv = [exe, "--mock-pi", "arg with spaces", ""];
const helper = "/trusted/herdr-core-observer-macos";
let helperFile: string | undefined;
let observedTty = 42;
let helperSupported = true;
const terminalArgv = [helper, "clean-pi-agent", ...argv];
const execution = { exe, argv, cwd };
const child = { kind: "present", birth: "child-instance", uid: process.getuid?.() ?? -1 } as const;
let instance: CoreProcessObservation = child;
let peer = `${serverPid}:1`;
let launchedExecution: typeof execution | undefined;
let launchedGone = false;
let launchedUid = child.uid;
let details: CoreProcessObservation = { ...child, execution };
if (darwin) {
  const originalRealpath = fs.realpathSync;
  mock.method(fs, "realpathSync", (path: Parameters<typeof fs.realpathSync>[0]) => {
    if (path === process.env.HC_TERMINAL_SOCKET)
      throw Object.assign(new Error("Bun cannot realpath a socket leaf"), { code: "EOPNOTSUPP" });
    const home = userInfo().homedir;
    if (path === join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"))
      return exe;
    return originalRealpath(path);
  });
  syncBuiltinESMExports();
  mock.module("./core-installation.ts", {
    namedExports: {
      ...coreInstallation,
      resolveTrustedCorePi: () => selectedPi,
      verifyCoreImageSelection(_installation: unknown, installed: { pi: string }) {
        if (installed.pi !== selectedPi) throw new Error("admitted image installation changed");
      },
    },
  });
  mock.module("./herdr-core-process.ts", {
    namedExports: {
      ...nativeProcess,
      coreProcessSupported: () => helperSupported,
      trustedHelper: () => helperFile ?? helper,
      async withCoreRelay(
        target: { endpoint: string },
        _signal: unknown,
        use: (pin: string, exchange: (line: string) => Promise<string>) => Promise<unknown>,
      ) {
        if (!peer) throw new Error("native peer unavailable");
        const socket = createConnection(target.endpoint);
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
      observeCoreProcess(pid: number, detail: CoreProcessDetail): CoreProcessObservation {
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
} else {
  mock.module("./herdr-core-process.ts", {
    namedExports: { ...nativeProcess, coreProcessSupported: () => helperSupported },
  });
}
const {
  assertCoreLaunchSupported,
  observeBoundCoreExecution,
  coreWorkspace,
  coreStartupProof,
  detectTerminalEnvironment,
  launchCore,
  observeCoreAgent,
  observeCoreAgentExecution,
  observeManagedCoreSession,
  ordinaryCoreSession,
  verifyCoreChild,
  verifyCoreLive,
  verifyCoreStartup,
  verifyOrdinaryCoreSession,
} = await import("./herdr-core.ts");
const { coreTerminalOwner } = await import("./herdr-core-execution.ts");

test("Core startup proof projects only session identity from an OrdinaryCoreBinding", () => {
  const server = {
    endpoint: "/tmp/core.sock",
    id: "a".repeat(32),
    socket: "socket-instance",
    pid: 1,
    birth: "core-instance",
    peer: "1:1",
  };
  const session = { id: "session", path: "/sessions/session.jsonl" };
  const process = { address: "t1", birth: "pi-instance", created: 1, cwd: "/work", pid: 2 };
  const binding: OrdinaryCoreBinding = {
    server,
    session,
    process: { ...process, argv: ["pi"] },
    terminal: { tty: 42, launchPid: 2, launchBirth: "pi-instance" },
    installed: { core: "core", pi: "pi", profile: "/profile", proof: "profile", checkout: "repo" },
  };
  assert.deepEqual(coreStartupProof(binding), { server, session, process });
});

test("Core launch follows native helper capability", () => {
  assert.doesNotThrow(assertCoreLaunchSupported);
  helperSupported = false;
  try {
    assert.throws(assertCoreLaunchSupported, /native launch transport unavailable/);
  } finally {
    helperSupported = true;
  }
});

test("terminal environment only selects native candidates, never a partial managed launch", () => {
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
    [{ PI_HERDSMAN_CORE_RESERVATION: "" }, "incomplete"],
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
    assert.deepEqual(ordinaryCoreSession(ctx), { id, path });
    assert.throws(() => readFileSync(path), { code: "ENOENT" });
    assert.throws(
      () => ordinaryCoreSession({ ...ctx, isProjectTrusted: () => false }),
      /trusted interactive/,
    );
    assert.throws(
      () => ordinaryCoreSession({ ...ctx, sessionManager: SessionManager.inMemory(cwd) }),
      /native persistence/,
    );
    mkdirSync(dir);
    writeFileSync(path, JSON.stringify(sessionManager.getHeader()) + "\n");
    assert.throws(() => ordinaryCoreSession(ctx), /does not restore/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "Core verifies native Pi and Core generations and refuses incomplete startup proof",
  { skip: !supported },
  async () => {
    const lane = mkdtempSync(join(realpathSync(tmpdir()), "herdr-core-test-"));
    const profile = join(lane, "pi");
    const sessions = join(lane, "sessions");
    const run = join(lane, "run");
    const tmp = join(lane, "tmp");
    const tmpAlias = join(lane, "tmp-alias");
    const home = realpathSync(userInfo().homedir);
    for (const dir of [profile, sessions, run, tmp]) mkdirSync(dir, { mode: 0o700 });
    symlinkSync(tmp, tmpAlias);
    const endpoint = join(run, "core.sock");
    helperFile = join(lane, "helper");
    terminalArgv[0] = helperFile;
    writeFileSync(helperFile, "immutable helper");
    const checkout = statSync(cwd, { bigint: true });
    const profileProof = createHash("sha256").update(readFileSync(helperFile)).digest("hex");
    const checkoutProof = String(checkout.dev) + ":" + String(checkout.ino);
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
      keep: true,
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
    let ordinaryLaunch = false;
    let launchCwd = cwd;
    let targetSessions = sessions;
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
    const rpcSockets = new Set<Socket>();
    const rpc = createServer((socket) => {
      rpcSockets.add(socket);
      socket.once("close", () => rpcSockets.delete(socket));
      const methods: string[] = [];
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => {
        try {
          buffer += data;
          if (!buffer.endsWith("\n")) return;
          const request = JSON.parse(buffer);
          buffer = "";
          methods.push(request.method);
          assert.equal(request.jsonrpc, "2.0");
          assert.equal(request.id, methods.length);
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
              if (request.params.terminal === "t2") result = ownerTerminal;
              else if (request.params.terminal === "t3") result = launched ?? null;
              else {
                assert.deepEqual(request.params, { terminal: "t1" });
                result = terminal;
              }
              break;
            case "terminal.run":
              assert.deepEqual(methods, ["hello", "server.status", "terminal.get", "terminal.run"]);
              assert.equal(request.params.keep, false);
              writes++;
              if (loseLaunchReply) {
                socket.destroy();
                return;
              }
              assert.equal(request.params.on, undefined);
              assert.equal(request.params.cwd, launchCwd);
              assert.equal({ HOME: "/core-default-home", ...request.params.env }.HOME, home);
              assert.equal(request.params.env.TMPDIR, tmp);
              if (ordinaryLaunch) {
                assert.ok(
                  authorized,
                  "the pinned connection must dispatch within the authority check",
                );
                assert.equal(request.params.cwd, launchCwd);
                assert.equal(request.params.env.PI_CODING_AGENT_DIR, profile);
                assert.equal(request.params.env.PI_CODING_AGENT_SESSION_DIR, targetSessions);
                assert.equal(request.params.env.PI_HERDSMAN_CORE_PROFILE_PROOF, profileProof);
                assert.notEqual(request.params.env.PI_HERDSMAN_CORE_CHECKOUT_PROOF, checkoutProof);
                assert.deepEqual(
                  JSON.parse(request.params.env.PI_HERDSMAN_CORE_RESERVATION).owner.process.cwd,
                  cwd,
                );
                assert.equal(request.params.env.PATH, process.env.PATH);
                assert.equal(request.params.env.PROFILE_ONLY_SECRET, undefined);
                assert.deepEqual(
                  JSON.parse(request.params.env.PI_HERDSMAN_CORE_RESERVATION).owner.process.argv,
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
                      "herdr.tab": "agent-run",
                    }
                  : undefined,
              );
              assert.deepEqual(request.params.argv.slice(0, 3), [
                helperFile ?? helper,
                "clean-pi-agent",
                exe,
              ]);
              launchedExecution = {
                ...execution,
                argv: request.params.argv.slice(2),
                cwd: request.params.cwd,
              };
              launched = {
                ...terminal,
                address: "t3",
                pid: ownerPid + 1,
                keep: request.params.keep,
                argv: request.params.argv,
                cwd: request.params.cwd,
              };
              result = launched;
              break;
            default:
              assert.fail("unexpected Core RPC: " + request.method);
          }
          const reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n";
          socket.write(reply);
        } catch (error) {
          socket.destroy(error as Error);
        }
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        rpc.once("error", reject);
        rpc.listen(endpoint, resolve);
      });
      for (const key of Object.keys(ambient)) if (key.startsWith("HERDR_")) delete process.env[key];
      Object.assign(process.env, {
        PI_HERDSMAN_CORE_RESERVATION: "{}",
        PI_HERDSMAN_CORE_PROFILE_PROOF: profileProof,
        PI_HERDSMAN_CORE_CHECKOUT_PROOF: checkoutProof,
        PI_HERDSMAN_CORE_PI: exe,
        HC_TERMINAL_ID: terminal.address,
        HC_TERMINAL_SOCKET: endpoint,
        PI_CODING_AGENT_DIR: profile,
        PI_CODING_AGENT_SESSION_DIR: sessions,
        TMPDIR: tmpAlias,
        HOME: home,
        PATH: "/usr/bin:/bin",
      });
      assert.equal(herdsmanTempRoot(), join(tmpAlias, `pi-herdsman-${process.getuid!()}`));
      delete process.env.PI_HERDSMAN_CORE_PROFILE_PROOF;
      await assert.rejects(observeManagedCoreSession(ctx), /missing exact managed profile/);
      process.env.PI_HERDSMAN_CORE_PROFILE_PROOF = profileProof;
      const binding = await observeManagedCoreSession(ctx);
      assert.deepEqual(binding.session, { id: sessionManager.getSessionId(), path: sessionFile });
      assert.equal(binding.server.id, id);
      assert.equal(binding.process.pid, process.pid);
      if (darwin) {
        // Core reports the original shell and a different foreground group leader.
        const foreground = Object.assign(terminal, { foreground: { pid: ownerPid + 1 } });
        foreground.pid = ownerPid;
        const ordinary = {
          ...binding,
          process: { ...binding.process, argv },
          terminal: { tty: 42, launchPid: ownerPid, launchBirth: "owner-instance" },
          installed: {
            pi: exe,
            core: exe,
            profile,
            proof: profileProof,
            checkout: checkoutProof,
          },
        };
        delete process.env.PI_HERDSMAN_CORE_RESERVATION;
        delete process.env.PI_HERDSMAN_CORE_PROFILE_PROOF;
        delete process.env.PI_HERDSMAN_CORE_CHECKOUT_PROOF;
        delete process.env.PI_HERDSMAN_CORE_PI;
        try {
          assert.throws(() => ordinaryCoreSession({ ...ctx, mode: "tui" }), /does not restore/);
          await verifyOrdinaryCoreSession(ordinary, ctx, true);
          observedTty++;
          await assert.rejects(
            verifyOrdinaryCoreSession(ordinary, ctx, true),
            /controlling device/,
          );
          observedTty--;
          unlinkSync(sessionFile);
          await verifyOrdinaryCoreSession(ordinary, ctx, false);
          await assert.rejects(verifyOrdinaryCoreSession(ordinary, ctx, true));
          writeFileSync(sessionFile, JSON.stringify(header) + "\n", { mode: 0o600 });
          const targetCwd = join(lane, "target-checkout");
          targetSessions = join(lane, "target-sessions");
          mkdirSync(targetCwd, { mode: 0o700 });
          mkdirSync(targetSessions, { mode: 0o700 });
          const targetManager = SessionManager.create(targetCwd, targetSessions);
          const reserved = {
            id: targetManager.getSessionId(),
            path: targetManager.getSessionFile()!,
          };
          launchCwd = targetCwd;
          writeFileSync(reserved.path, JSON.stringify(targetManager.getHeader()) + "\n", {
            mode: 0o600,
          });
          ordinaryLaunch = true;
          process.env.HOME = realpathSync(userInfo().homedir);
          process.env.PATH = "/usr/bin:/bin";
          process.env.PROFILE_ONLY_SECRET = "synthetic-not-for-core";
          const launch = (
            dispatchIfAuthorized: (dispatch: () => void) => void,
            sessionDir = targetSessions,
          ) =>
            launchCore(
              ordinary,
              reserved,
              "run",
              "/extension",
              [...explicitExtensions, "--provider", "profile-provider", "--model", "profile-model"],
              [],
              undefined,
              { ctx, cwd: launchCwd, sessionDir, dispatchIfAuthorized },
            );
          projectTrusted = false;
          await assert.rejects(
            launch(() => assert.fail("untrusted launch reached dispatch authorization")),
            /admitted Pi session or native environment changed/,
          );
          projectTrusted = true;
          assert.equal(writes, 0);
          const noncanonicalSessions = join(lane, "target-sessions-alias");
          symlinkSync(targetSessions, noncanonicalSessions);
          await assert.rejects(
            launch(
              () => assert.fail("noncanonical session directory reached dispatch"),
              noncanonicalSessions,
            ),
            /untrusted Pi profile, session directory or temporary directory/,
          );
          assert.equal(writes, 0, "noncanonical session directory must not launch");
          assert.equal(
            launched,
            undefined,
            "noncanonical session directory must not create a target process",
          );
          writeFileSync(
            reserved.path,
            JSON.stringify({ ...targetManager.getHeader(), cwd }) + "\n",
          );
          await assert.rejects(
            launch((dispatch) => dispatch()),
            /session header mismatch/,
          );
          writeFileSync(reserved.path, JSON.stringify(targetManager.getHeader()) + "\n");
          await assert.rejects(
            launch((dispatch) => dispatch(), sessions),
            /missing peer or exact launch sessions/,
          );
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
          const replacedCheckout = targetCwd + "-original";
          let renamed = false;
          try {
            await assert.rejects(
              launch((dispatch) => {
                renameSync(targetCwd, replacedCheckout);
                renamed = true;
                mkdirSync(targetCwd, { mode: 0o700 });
                dispatch();
              }),
              /target checkout changed/,
            );
            assert.equal(writes, 0);
          } finally {
            if (renamed) {
              rmSync(targetCwd, { recursive: true, force: true });
              renameSync(replacedCheckout, targetCwd);
            }
          }
          const dispatchOrder: string[] = [];
          const exactSessionAdmitted = { value: true };
          const owner = coreTerminalOwner(ordinary, (dispatch) => {
            dispatchOrder.push("session");
            if (!exactSessionAdmitted.value) throw new Error("exact session admission changed");
            dispatch();
          });
          const build = { version: "0.0.0", sha256: "a".repeat(64) };
          const invocation = {
            label: "scout",
            runId: "run",
            cwd: targetCwd,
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
              dispatchOrder.push("role");
              if (!roleAuthorized) throw new Error("current role authority denied dispatch");
              authorized = true;
            },
          };
          let roleAuthorized = false;
          exactSessionAdmitted.value = false;
          await assert.rejects(owner.launch(ctx, invocation), /exact session admission changed/);
          assert.deepEqual(dispatchOrder, ["session"]);
          assert.equal(writes, 0, "lost exact session admission must not launch");
          dispatchOrder.length = 0;
          exactSessionAdmitted.value = true;
          await assert.rejects(
            owner.launch(ctx, invocation),
            /current role authority denied dispatch/,
          );
          assert.deepEqual(dispatchOrder, ["session", "role"]);
          assert.equal(writes, 0, "unauthorized ordinary role must not launch");
          dispatchOrder.length = 0;
          roleAuthorized = true;
          const childExecution = await owner.launch(ctx, invocation);
          assert.equal(childExecution.paneId, "t3");
          assert.deepEqual(childExecution.session, reserved);
          assert.deepEqual(dispatchOrder, ["session", "role"]);
          assert.equal(writes, 1);
          const proof = {
            server: ordinary.server,
            session: reserved,
            process: {
              address: "t3",
              created: launched!.created_ms,
              pid: ownerPid + 1,
              birth: "launched-instance",
              cwd: targetCwd,
            },
          };
          const startup = {
            version: 5,
            status: "ready",
            build,
            runId: "run",
            ownerSessionId: ordinary.session.id,
            workspaceId: coreWorkspace(id, ordinary.session.id),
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
          assert.equal(await childExecution.observeExecution(), "live");
          launchedUid++;
          await assert.rejects(childExecution.verifyLive(), /invalid owner/);
          launchedUid--;
          peer = `${serverPid}:2`;
          await assert.rejects(childExecution.verifyLive(), /Core peer generation changed/);
          peer = ordinary.server.peer!;
          launched!.state = "finished";
          assert.equal(await childExecution.observeExecution(), "unknown");
          launchedGone = true;
          assert.equal(await childExecution.observeExecution(), "clean_exit");
          launchedGone = false;
          writeFileSync(helperFile, "replacement helper");
          assert.equal(await childExecution.observeExecution(), "unknown");
          writes = 0;
          launched = undefined;
          await assert.rejects(verifyOrdinaryCoreSession(ordinary, ctx, true), /observer changed/);
          assert.equal(writes, 0);
        } finally {
          ordinaryLaunch = false;
          process.env.HOME = home;
          delete process.env.PROFILE_ONLY_SECRET;
          writeFileSync(helperFile!, "immutable helper");
          terminal.pid = process.pid;
          Object.assign(process.env, {
            PI_HERDSMAN_CORE_RESERVATION: "{}",
            PI_HERDSMAN_CORE_PROFILE_PROOF: profileProof,
            PI_HERDSMAN_CORE_CHECKOUT_PROOF: checkoutProof,
            PI_HERDSMAN_CORE_PI: exe,
          });
        }
      }
      await verifyCoreLive(binding);
      assert.equal(await observeBoundCoreExecution(binding), "live");
      terminal.state = "finished";
      assert.equal(await observeBoundCoreExecution(binding), "unknown");
      if (darwin) {
        instance = { kind: "unknown" };
        assert.equal(await observeBoundCoreExecution(binding), "unknown");
        for (const absent of [
          { kind: "gone" },
          { ...child, birth: "replacement-instance" },
        ] as const) {
          instance = absent;
          assert.equal(await observeBoundCoreExecution(binding), "clean_exit");
        }
        instance = { kind: "gone" };
        terminal.reason = "lost";
        assert.equal(await observeBoundCoreExecution(binding), "unknown");
        terminal.reason = "exited";
        instance = child;
      }
      terminal.state = "live";
      if (darwin) {
        details = { ...child, uid: child.uid + 1, execution };
        await assert.rejects(verifyCoreLive(binding), /invalid owner/);
        for (const wrong of [
          { exe: exe + ".wrong" },
          { argv: [...argv, "extra"] },
          { cwd: cwd + ".wrong" },
        ]) {
          details = { ...child, execution: { ...execution, ...wrong } };
          await assert.rejects(verifyCoreLive(binding), /process instance\/argv\/cwd mismatch/);
        }
        details = { ...child, execution };

        const ownerSession = SessionManager.create(cwd, sessions);
        const path = ownerSession.getSessionFile()!;
        writeFileSync(path, JSON.stringify(ownerSession.getHeader()) + "\n", { mode: 0o600 });
        const ownerId = ownerSession.getSessionId();
        const root = SessionManager.create(cwd, sessions).getSessionId();
        const scope = coreWorkspace(id, root);
        assert.notEqual(scope, coreWorkspace(id, ownerId));
        await assert.rejects(async () => coreWorkspace(id, "t1"), /invalid exact root scope/);
        process.env.PI_HERDSMAN_CORE_RESERVATION = JSON.stringify({
          session: binding.session,
          owner: {
            server: binding.server,
            session: { id: ownerId, path },
            process: { ...binding.process, address: "t2", pid: ownerPid, birth: "owner-instance" },
          },
          runId: "nested-run",
        });
        ownerTerminal.argv = [helperFile!, "wrong-mode", ...argv];
        await assert.rejects(
          verifyCoreChild(ctx, "nested-run", ownerId, scope, root),
          /managed owner workspace or root mismatch/,
        );
        await assert.rejects(
          verifyCoreChild(ctx, "nested-run", ownerId, scope, root, () =>
            assert.fail("wrong native owner role"),
          ),
          /not the trusted clean Pi invocation|terminal identity/,
        );
        ownerTerminal.argv = terminal.argv;
        const reservation = JSON.parse(process.env.PI_HERDSMAN_CORE_RESERVATION!);
        reservation.owner.process.argv = ownerTerminal.argv;
        process.env.PI_HERDSMAN_CORE_RESERVATION = JSON.stringify(reservation);
        await assert.rejects(
          verifyCoreChild(ctx, "nested-run", ownerId, coreWorkspace(id, ownerId), root),
          /Core instance or root scope mismatch/,
        );
        await assert.rejects(
          verifyCoreChild(ctx, "nested-run", root, scope, root),
          /reservation mismatch/,
        );
        let verifiedOwner: unknown;
        const admitted = await verifyCoreChild(ctx, "nested-run", ownerId, scope, root, (owner) => {
          verifiedOwner = owner;
        });
        assert.deepEqual(verifiedOwner, reservation.owner);
        assert.deepEqual(admitted.session, binding.session);
        let assignedOwner: unknown;
        await verifyCoreChild(
          ctx,
          "nested-run",
          ownerId,
          coreWorkspace(id, ownerId),
          ownerId,
          () => assert.fail("Assigned Lead is not a managed Agent"),
          (owner) => {
            assignedOwner = owner;
          },
        );
        assert.deepEqual(assignedOwner, reservation.owner);
        await assert.rejects(
          verifyCoreChild(
            ctx,
            "nested-run",
            ownerId,
            coreWorkspace(id, ownerId),
            ownerId,
            undefined,
            () => {
              throw new Error("Assigned Lead readiness was lost");
            },
          ),
          /readiness was lost/,
        );

        ownerTerminal.argv = terminalArgv;
        terminal.argv = terminalArgv;
        process.env.PI_HERDSMAN_CORE_RESERVATION = "{}";
      }
      const proof = coreStartupProof(binding);
      assert.doesNotThrow(() => verifyCoreStartup(binding, JSON.parse(JSON.stringify(proof))));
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
        assert.throws(() => verifyCoreStartup(binding, incompatible), /missing or mismatched/);
      terminal.created_ms++;
      await assert.rejects(verifyCoreLive(binding), /live process generation mismatch/);
      terminal.created_ms--;
      terminal.address = "t2";
      await assert.rejects(observeManagedCoreSession(ctx), /terminal identity/);
      terminal.address = "t1";
      statusId = "b".repeat(32);
      await assert.rejects(verifyCoreLive(binding), /Core instance changed/);
      statusId = id;
      delete process.env.HC_TERMINAL_SOCKET;
      await assert.rejects(observeManagedCoreSession(ctx), /missing native endpoint/);
      process.env.HC_TERMINAL_SOCKET = endpoint;
      writeFileSync(sessionFile, JSON.stringify({ ...header, id: "different" }) + "\n");
      await assert.rejects(observeManagedCoreSession(ctx), /session header mismatch/);
      writeFileSync(sessionFile, JSON.stringify(header) + "\n");
      const childSession = SessionManager.create(cwd, sessions);
      const target = { path: childSession.getSessionFile()!, id: childSession.getSessionId() };
      writeFileSync(target.path, JSON.stringify(childSession.getHeader()) + "\n", { mode: 0o600 });
      launchCwd = cwd;
      targetSessions = sessions;
      const launch = (dispatchIfAuthorized = (dispatch: () => void) => dispatch()) =>
        launchCore(binding, target, "run", "/extension", [], [], undefined, {
          ctx,
          cwd,
          sessionDir: sessions,
          dispatchIfAuthorized,
        });
      if (darwin) {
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
        await assert.rejects(
          launch((dispatch) => {
            selectedPi = join(lane, "another-release", "pi");
            try {
              dispatch();
            } finally {
              selectedPi = exe;
            }
          }),
          /admitted image installation changed/,
        );
        assert.equal(writes, 0, "changed Pi selection must not reach terminal.run");
        assert.equal((await launch()).process.address, "t3");
        assert.equal(writes, 1);
        terminal.labels["herdr.space"] = "";
        const childBinding = await launch();
        assert.equal(writes, 2, "missing frontend hints must not prevent launch");
        const childProof = coreStartupProof(childBinding);
        const observation = { address: childBinding.process.address, cwd, session: target };
        assert.equal(await observeCoreAgent(binding, observation, childProof), "live");
        launched!.created_ms++;
        await assert.rejects(
          observeCoreAgent(binding, observation, childProof),
          /generation mismatch/,
        );
        assert.equal(await observeCoreAgentExecution(binding, observation, childProof), "unknown");
        launched!.created_ms--;
        assert.equal(await observeCoreAgentExecution(binding, observation, childProof), "live");
        launched!.state = "finished";
        await assert.rejects(
          observeCoreAgent(binding, observation, childProof),
          /clean process exit unproven/,
        );
        launchedGone = true;
        assert.equal(await observeCoreAgent(binding, observation, childProof), "exited");
        assert.equal(
          await observeCoreAgentExecution(binding, observation, childProof),
          "clean_exit",
        );
        Object.assign(launched!, { exit_code: null, signal: 9 });
        for (const [keep, pid, gone, expected] of [
          [false, childBinding.process.pid, false, "unknown"],
          [true, childBinding.process.pid, true, "unknown"],
          [undefined, childBinding.process.pid, true, "unknown"],
          [false, childBinding.process.pid + 1, true, "unknown"],
          [false, childBinding.process.pid, true, "lost"],
        ] as const) {
          Object.assign(launched!, { keep, pid });
          launchedGone = gone;
          assert.equal(await observeCoreAgentExecution(binding, observation, childProof), expected);
        }
        await assert.rejects(
          observeCoreAgent(binding, observation, childProof),
          /clean process exit unproven/,
        );
        assert.equal(await observeBoundCoreExecution(childBinding, undefined, binding), "lost");
        launched = undefined;
        assert.equal(await observeCoreAgentExecution(binding, observation, childProof), "unknown");
        loseLaunchReply = true;
        await assert.rejects(
          launch(),
          /launch outcome unverified; preserve reservation and do not retry/,
        );
        assert.equal(writes, 3, "lost response must not trigger another dispatch");
      }

      const alias = endpoint + ".alias";
      symlinkSync(endpoint, alias);
      process.env.HC_TERMINAL_SOCKET = alias;
      await assert.rejects(observeManagedCoreSession(ctx), /invalid socket/);
      process.env.HC_TERMINAL_SOCKET = endpoint;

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
        await assert.rejects(launch(), /Core process instance changed/);
        assert.equal(replacementConnections, 0, "launch must not connect to the replacement");
      } finally {
        await new Promise<void>((resolve) => replacement.close(() => resolve()));
      }
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in ambient)) delete process.env[key];
      Object.assign(process.env, ambient);
      for (const socket of rpcSockets) socket.destroy();
      await new Promise<void>((resolve) => rpc.close(() => resolve()));
      rmSync(lane, { recursive: true, force: true });
    }
  },
);
