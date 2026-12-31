import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lanCertificate } from "./lan.ts";
import { createDesignerRuntime, createSessionDesigner } from "./runtime.ts";
import {
  createServe,
  resolveNodeRuntime,
  serveNotice,
  startOwner,
  type ServeRequest,
  type ServeRunner,
} from "./serve.ts";

const dns = "node.example";
const key = dns + ":443";
const self = { Online: true, DNSName: "Node.Example.", CapMap: { https: null } };
const proof = { BackendState: "Running", Self: self, CertDomains: [dns] };
const target = "http://127.0.0.1:12345";
const funnel = { AllowFunnel: { [key]: true } };
const web = (Proxy: string) => ({ [key]: { Handlers: { "/": { Proxy } } } });
const mount = (proxy: string) => ({ TCP: { "443": { HTTPS: true } }, Web: web(proxy) });
const mountAt = (port: number, proxy: string) => ({
  TCP: { [String(port)]: { HTTPS: true } },
  Web: { [dns + ":" + port]: { Handlers: { "/": { Proxy: proxy } } } },
});
const live = (proxy: string) => ({ Foreground: { owned: mount(proxy) } });

const alternate = (Proxy: string) => ({
  TCP: { "8443": { HTTPS: true } },
  Web: { [dns + ":8443"]: { Handlers: { "/": { Proxy } } } },
  AllowFunnel: { [dns + ":8443"]: true },
});

function fake() {
  const events: string[] = [];
  const reports: string[] = [];
  const route: ServeRequest = {
    kind: "tailscale",
    beforeStart: () => events.push("notice"),
    report: (message) => reports.push(message),
  };
  const state = {
    config: {} as unknown,
    node: proof as unknown,
    backend: "",
    httpsPort: 0,
    lose: () => {},
    onStart: live as (url: string) => unknown,
    onStop: async (): Promise<unknown> => ({}),
  };
  const runner: ServeRunner = {
    platform: "linux",
    async status(serve) {
      events.push(serve ? "config" : "node");
      return serve ? state.config : state.node;
    },
    start(path, url, _deadline, lost, httpsPort) {
      assert.ok(path.endsWith("serve-owner.mjs"));
      events.push("start");
      state.backend = url;
      state.httpsPort = httpsPort ?? 443;
      state.lose = lost;
      state.config = state.onStart(url);
      return {
        async renew() {
          events.push("renew");
        },
        async stop() {
          events.push("stop");
          state.config = await state.onStop();
          return true;
        },
      };
    },
  };
  const serve = createServe(".", 12345, route, () => events.push("revoke"), runner);
  return { serve, runner, state, events, route, reports };
}

test("Serve preflight rejects unsupported hosts, missing HTTPS proof and competing or malformed config before activation", async () => {
  const win = fake();
  win.runner.platform = "win32";
  await assert.rejects(win.serve.issue(), /Windows/);
  assert.deepEqual(win.events, ["revoke"]);
  for (const node of [
    null,
    { ...proof, BackendState: "Stopped" },
    { ...proof, CertDomains: ["other.example"] },
    ...[{ Online: false }, { DNSName: "https://private/" }, { CapMap: { other: true } }].map(
      (change) => ({ ...proof, Self: { ...self, ...change } }),
    ),
  ]) {
    const { state, serve, events } = fake();
    state.node = node;
    await assert.rejects(serve.issue(), /already enabled/);
    assert.deepEqual(events, ["node", "revoke"]);
  }
  for (const config of [
    null,
    [],
    { TCP: [] },
    { Web: { [dns]: {} } },
    { Foreground: null },
    {
      TCP: { "443": {} },
      Web: web("https://private/"),
      Foreground: {
        other: {
          TCP: { "8443": { HTTPS: true } },
          Web: { [dns + ":8443"]: { Handlers: { "/": { Proxy: target } } } },
        },
      },
    },
    { AllowFunnel: true },
    { AllowFunnel: { [dns]: false } },
    { AllowFunnel: { [key]: "true" } },
  ]) {
    const { state, serve, events } = fake();
    state.config = config;
    await assert.rejects(serve.issue(), /unused Tailscale/);
    assert.deepEqual(events, ["node", "config", "revoke"]);
  }
  const occupied = fake();
  occupied.state.config = { TCP: { "443": {}, "8443": {}, "10000": {}, "9443": {}, "10443": {} } };
  await assert.rejects(occupied.serve.issue(), /unused/);
  assert.ok(!occupied.events.includes("start"));

  const denied = fake();
  denied.state.onStart = () => {
    throw new Error("https://private/");
  };
  await assert.rejects(
    denied.serve.issue(),
    (error) => /operator permission/.test(String(error)) && !String(error).includes("private/"),
  );
  assert.deepEqual(denied.events, ["node", "config", "notice", "start", "revoke"]);
});

test("Serve requires exactly one new session with an exact backend and no public or competing route", async () => {
  const existing = { Foreground: { previous: { TCP: { "8443": { HTTPS: true } } } } };
  for (const config of [
    live(target + "/"),
    live(target.replace("127.0.0.1", "localhost")),
    live(target.toUpperCase()),
    mount(target),
    { Foreground: { previous: mount(target) } },
    { Foreground: { a: mount(target), b: mount(target) } },
    { ...live(target), ...funnel },
    { Foreground: { a: { ...mount(target), ...funnel } } },
  ]) {
    const { state, serve } = fake();
    state.config = existing;
    state.onStart = () => config;
    await assert.rejects(serve.issue(), /lost verification/);
    assert.equal(serve.valid(), false);
    await serve.stop();
  }
  const { state, serve, reports } = fake();
  state.config = existing;
  state.onStart = (url) => ({ Foreground: { ...existing.Foreground, owned: mount(url) } });
  state.onStop = async () => ({ ...existing, AllowFunnel: { "other.example:8443": true } });
  assert.equal((await serve.issue()).dns, dns);
  await serve.stop();
  assert.deepEqual(reports, []);
});

test("Serve skips occupied or Funnel ports and pins the first free candidate", async () => {
  const f = fake();
  const existing = {
    TCP: { "443": { HTTPS: true } },
    Web: { [dns + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
    Foreground: {
      previous: {
        TCP: { "8443": { HTTPS: true } },
        Web: { [dns + ":8443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9998" } } } },
      },
    },
  };
  f.state.config = existing;
  f.state.onStop = async () => existing;
  f.state.onStart = (url) => ({
    ...existing,
    Foreground: { ...existing.Foreground, owned: mountAt(10000, url) },
  });
  assert.equal((await f.serve.issue()).host, dns + ":10000");
  assert.equal(f.state.httpsPort, 10000);
  await f.serve.issue();
  assert.ok(f.events.includes("renew"));
  await f.serve.stop();
  assert.deepEqual(f.reports, []);

  const g = fake();
  g.state.config = { AllowFunnel: { [key]: true } };
  g.state.onStop = async () => ({ AllowFunnel: { [key]: true } });
  g.state.onStart = (url) => ({
    AllowFunnel: { [key]: true },
    Foreground: { owned: mountAt(8443, url) },
  });
  assert.equal((await g.serve.issue()).host, dns + ":8443");
  assert.equal(g.state.httpsPort, 8443);
  await g.serve.stop();
  assert.deepEqual(g.reports, []);

  const h = fake();
  h.state.config = {
    TCP: { "443": { HTTPS: true } },
    Web: { [dns + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
  };
  h.state.onStart = (url) => ({ Foreground: { owned: mount(url) } });
  await assert.rejects(h.serve.issue(), /lost verification/);
  assert.equal(h.serve.valid(), false);
  await h.serve.stop();
});

test("fallback startup waits through an unchanged preflight snapshot until the selected mount appears", async () => {
  const existing = {
    TCP: { "443": { HTTPS: true } },
    Web: { [dns + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
  };
  const f = fake();
  f.state.config = existing;
  let live = true;
  f.state.onStop = async () => {
    live = false;
    return existing;
  };
  f.state.onStart = (url) => {
    const mounted = { ...existing, Foreground: { owned: mountAt(8443, url) } };
    let reads = 0;
    const original = f.runner.status;
    f.runner.status = async (serve, signal) => {
      if (live && serve && ++reads > 2) return mounted;
      return original(serve, signal);
    };
    return existing;
  };
  assert.equal((await f.serve.issue()).host, dns + ":8443");
  assert.equal(f.state.httpsPort, 8443);
  await f.serve.stop();
  assert.deepEqual(f.reports, []);

  const wrong = fake();
  wrong.state.config = existing;
  wrong.state.onStart = () => ({ ...existing, ...alternate("http://127.0.0.1:9999") });
  await assert.rejects(wrong.serve.issue(), /lost verification/);
  assert.equal(wrong.serve.valid(), false);
  await wrong.serve.stop();
});

test("unrelated private 443 changes do not revoke a valid fallback session; duplicate backend and selected-port Funnel still refuse", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const previous = { Foreground: { previous: mountAt(443, "http://127.0.0.1:9999") } };
  const f = fake();
  f.state.config = previous;
  f.state.onStart = (url) => ({
    ...previous,
    Foreground: { ...previous.Foreground, owned: mountAt(8443, url) },
  });
  assert.equal((await f.serve.issue()).host, dns + ":8443");

  // The earlier foreground 443 stops and an unrelated private background 443 starts.
  f.state.config = {
    ...mountAt(443, "http://127.0.0.1:9998"),
    Foreground: { owned: mountAt(8443, target) },
  };
  t.mock.timers.tick(5000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(f.serve.valid());
  await f.serve.issue();
  assert.ok(f.events.includes("renew"));

  // A second route to the same backend on 443 still refuses renewal.
  f.state.config = { ...mountAt(443, target), Foreground: { owned: mountAt(8443, target) } };
  await assert.rejects(f.serve.issue(), /lost verification/);
  assert.equal(f.serve.valid(), false);
  await f.serve.stop();

  const g = fake();
  g.state.config = previous;
  g.state.onStart = (url) => ({
    ...previous,
    Foreground: { ...previous.Foreground, owned: mountAt(8443, url) },
  });
  await g.serve.issue();
  g.state.config = {
    Foreground: { owned: { ...mountAt(8443, target), AllowFunnel: { [dns + ":8443"]: true } } },
  };
  await assert.rejects(g.serve.issue(), /lost verification/);
  assert.equal(g.serve.valid(), false);
  assert.ok(!g.events.includes("renew"));
  await g.serve.stop();
});

test("Serve requires its backend to have a single Web proxy at issuance and renewal", async () => {
  for (const config of [
    { ...live(target), ...alternate(target) },
    { Foreground: { owned: mount(target), other: alternate(target) } },
  ]) {
    const { state, serve } = fake();
    state.onStart = () => config;
    await assert.rejects(serve.issue(), /lost verification/);
    await serve.stop();
  }

  const { state, serve, events } = fake();
  state.onStart = (url) => ({ ...live(url), ...alternate("http://127.0.0.1:23456") });
  await serve.issue();
  await serve.issue();
  state.config = { ...live(target), ...alternate(target) };
  await assert.rejects(serve.issue(), /lost verification/);
  assert.equal(serve.valid(), false);
  assert.equal(events.filter((event) => event === "renew").length, 1);
  await serve.stop();
});

test("monitor revokes on mount loss, replacement, competing handlers or Funnel; renewal cannot restore access", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  for (const config of [
    {},
    { Foreground: { replaced: mount(target) } },
    { ...live(target), Web: web(target) },
    { ...live(target), ...funnel },
    { Foreground: { owned: { ...mount(target), ...funnel } } },
    { ...live(target), AllowFunnel: null },
    { Foreground: { owned: mount(target), other: alternate(target) } },
    { Foreground: { owned: mountAt(8443, target) } },
  ]) {
    const { serve, state, events } = fake();
    await serve.issue();
    state.config = config;
    t.mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(serve.valid(), false);
    await assert.rejects(serve.issue());
    await serve.stop();
    assert.deepEqual(events.slice(-3), ["revoke", "stop", "config"]);
    assert.ok(!events.includes("renew"));
  }
  const { serve, events } = fake();
  const first = await serve.issue();
  t.mock.timers.tick(1000);
  assert.equal((await serve.issue()).deadline, first.deadline + 1000);
  assert.ok(events.includes("renew"));
  t.mock.timers.tick(30 * 60_000 - 500);
  assert.ok(serve.valid());
  t.mock.timers.tick(500);
  assert.equal(serve.valid(), false);
  await serve.stop();
});

function assets(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "designer-serve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "app.js"), "script");
  writeFileSync(join(root, "app.css"), "style");
  return root;
}

function api(backend: string, url?: URL, headers = {}, path = "/api") {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      backend + path,
      {
        method: path === "/api" ? "POST" : "GET",
        headers: {
          host: dns,
          origin: "https://" + dns,
          authorization: "Bearer " + url?.hash.slice(1),
          "content-type": "application/json",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end(path === "/api" ? '{"type":"draft"}' : undefined);
  });
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function runtimeFixture(t: TestContext) {
  const cwd = assets(t);
  const f = fake();
  const runtime = createDesignerRuntime(cwd, undefined, f.runner);
  const access = () => ({ cwd, trusted: false, editing: "tui" as const });
  const open = async () => new URL((await runtime.open(access, f.route)).url);
  t.after(() => runtime.close());
  return { ...f, cwd, runtime, open, access };
}

test("pending Serve stays locked; only verified HTTPS Host, Origin and bearer grant access; teardown revokes before release", async (t) => {
  const { state, open, runtime, cwd } = runtimeFixture(t);
  const pending = deferred();
  state.onStart = () => pending.promise;
  const launch = open();
  await waitFor(() => !!state.backend);
  assert.equal(await api(state.backend), 401);
  pending.resolve(live(state.backend));
  const url = await launch;
  assert.equal(url.origin, "https://" + dns);
  assert.equal(await api(state.backend, url), 200);
  assert.equal(await api(state.backend, url, { host: key }), 403);
  assert.equal(await api(state.backend, url, { origin: "http://" + dns }), 403);
  assert.equal(await api(state.backend, url, {}, "/serve-owner.mjs"), 404);
  const next = await open();
  assert.equal(await api(state.backend, url), 401);
  const stopping = deferred();
  state.onStop = () => stopping.promise;
  state.lose();
  assert.equal(await api(state.backend, next), 401);
  stopping.resolve({});
  await runtime.close();
  await assert.rejects(api(state.backend, next));
  assert.equal(existsSync(join(cwd, "designer")), false);
});

test("nondefault Serve port uses an origin with the port for Host and Origin", async (t) => {
  const { state, open } = runtimeFixture(t);
  const existing = {
    TCP: { "443": { HTTPS: true } },
    Web: { [dns + ":443"]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
  };
  state.config = existing;
  state.onStart = (url) => ({ ...existing, Foreground: { owned: mountAt(8443, url) } });
  const url = await open();
  assert.equal(url.origin, "https://" + dns + ":8443");
  assert.equal(
    await api(state.backend, url, { host: dns + ":8443", origin: "https://" + dns + ":8443" }),
    200,
  );
  assert.equal(await api(state.backend, url), 403);
});

test("cancel during never-ready startup and inconclusive cleanup do not prevent loopback", async (t) => {
  const { state, runtime, open, access, reports, events } = runtimeFixture(t);
  state.onStart = () => new Promise(() => {});
  const rejected = assert.rejects(open());
  await waitFor(() => !!state.backend);
  await runtime.close();
  await rejected;
  assert.ok(events.includes("stop"));
  state.onStart = live;
  await open();
  state.onStop = async () => {
    throw new Error("private diagnostic");
  };
  state.config = null;
  await runtime.close();
  assert.match(reports[0], /inspect tailscale serve status/);
  assert.ok(!reports[0].includes("diagnostic"));
  const local = await runtime.open(access);
  assert.equal(new URL(local.url).hostname, "127.0.0.1");
});

test("Serve refuses a stale destination even on another port, but not unrelated changes", async () => {
  const f = fake();
  await f.serve.issue();
  const moved = { Web: { "other.example:8443": { Handlers: { "/": { Proxy: target } } } } };
  f.state.onStop = async () => moved;
  await f.serve.stop();
  assert.match(f.reports[0], /cleanup unconfirmed/);
  const retry = fake();
  retry.state.config = moved;
  await assert.rejects(
    createServe(".", 23456, retry.route, () => {}, retry.runner).issue(),
    /unused/,
  );
  assert.ok(!retry.events.includes("start"));
  retry.state.config = { TCP: { "8443": { HTTPS: true } } };
  await retry.serve.issue();
  await retry.serve.stop();
  assert.match(retry.reports[0], /configuration changed/);
});

test(
  "Serve leaves LAN identity storage untouched until a same-runtime LAN launch",
  {
    skip:
      !process.getuid ||
      !spawnSync("openssl", ["req", "-help"], { encoding: "utf8", timeout: 3000 }).stderr?.includes(
        "-addext",
      ),
  },
  async (t) => {
    const cwd = realpathSync.native(assets(t));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = cwd;
    t.after(() => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    });
    const { route, runner } = fake();
    const address = "127.0.0.1";
    const runtime = createDesignerRuntime(
      cwd,
      () => ({ ...lanCertificate(address), address }),
      runner,
    );
    t.after(() => runtime.close());
    const access = () => ({ cwd, trusted: false, editing: "tui" as const });
    const storage = join(cwd, "pi-herdsman");
    assert.equal(new URL((await runtime.open(access, route)).url).hostname, dns);
    await runtime.close();
    assert.equal(existsSync(storage), false);
    const lan = await runtime.open(access, {
      kind: "lan",
      selected: { address, internal: true, name: "fixture", mac: "02:00:00:00:00:01" },
    });
    assert.equal(new URL(lan.url).hostname, address);
    assert.ok(existsSync(join(storage, "designer")));
  },
);

test("Pi refuses RPC and requires just-in-time certificate transparency confirmation", async (t) => {
  const { runtime, events, cwd } = runtimeFixture(t);
  const session = createSessionDesigner(() => "tui", runtime);
  const ctx = {
    cwd,
    mode: "tui",
    hasUI: true,
    sessionManager: { getSessionId: () => "s" },
    isProjectTrusted: () => true,
    ui: {
      confirm: async (_: string, notice: string) => {
        assert.equal(notice, serveNotice);
        return false;
      },
    },
  } as unknown as ExtensionContext;
  await session.reset(ctx);
  await assert.rejects(session.show({ ...ctx, mode: "rpc" }, "tailscale"), /local Pi TUI/);
  await session.show(ctx, "tailscale");
  assert.deepEqual(events, []);
});

test("CLI discloses certificate transparency and rejects mixed, duplicate and non-terminal options", (t) => {
  const cwd = assets(t);
  for (const args of [
    ["--help"],
    ["--lan", "10.0.0.1", "--tailscale"],
    ["--tailscale", "--lan", "10.0.0.1"],
    ["--tailscale", "--tailscale"],
    ["--tailscale"],
  ]) {
    const result = spawnSync(process.execPath, ["bin/designer.ts", ...args], {
      encoding: "utf8",
      env: { ...process.env, PATH: cwd },
      timeout: 5000,
    });
    if (args[0] === "--help") {
      assert.ok(result.stdout.includes(serveNotice));
      assert.ok(result.stdout.includes("never bypass"));
    } else assert.match(result.stderr, args.length > 1 ? /Usage:/ : /terminal/);
  }
});

// The owner inherits only a disposable PATH. The fake exits even if the test is interrupted.
const ownerPath = fileURLToPath(new URL("./serve-owner.mjs", import.meta.url));
const posix = { skip: process.platform === "win32" };
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (predicate()) return;
    await delay(15);
  }
  assert.fail("Timed out waiting for the isolated helper fixture");
}
function executable(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "designer-owner-"));
  const started = join(root, "started");
  const done = join(root, "done");
  const finish = join(root, "finish");
  writeFileSync(
    join(root, "tailscale"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const file = name => path.join(__dirname, name);
const argv = process.argv.slice(2);
fs.writeFileSync(file("argv"), JSON.stringify(argv));
fs.writeFileSync(file("env"), String(process.env.DESIGNER_OWNER_SENTINEL));
const ok = (argv.length === 2 && argv[0] === "serve" && argv[1] === "${target}") ||
  (argv.length === 3 && argv[0] === "serve" && argv[1].startsWith("--https=") && argv[2] === "${target}");
if (!ok) process.exit(1);
process.on("SIGINT", () => process.exit(0));
process.on("exit", () => fs.writeFileSync(file("done"), "exited"));
setInterval(() => { if (fs.existsSync(file("finish"))) process.exit(0); }, 20);
setTimeout(() => process.exit(1), 8000);
fs.writeFileSync(file("started"), String(process.pid));
`,
    { mode: 0o700 },
  );
  const gone = () => {
    if (!existsSync(done)) return false;
    try {
      process.kill(Number(readFileSync(started, "utf8")), 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  t.after(async () => {
    writeFileSync(finish, "");
    if (existsSync(started)) await waitFor(gone);
    rmSync(root, { recursive: true, force: true });
  });
  return { env: { PATH: root }, root, started, gone, finish };
}

for (const mode of ["EOF", "deadline", "holder death", "renew"]) {
  test("Serve owner manages its own harmless child: " + mode, posix, async (t) => {
    const { env, started, gone } = executable(t);
    const args = [
      ownerPath,
      target,
      String(Date.now() + (mode === "deadline" || mode === "renew" ? 1200 : 15000)),
    ];
    const holder = mode === "holder death";
    const proc = spawn(
      process.execPath,
      holder
        ? [
            "-e",
            'require("node:child_process").spawn(process.execPath, process.argv.slice(1), {stdio:["pipe","ignore","ignore"]})',
            ...args,
          ]
        : args,
      { env },
    );
    const exit = once(proc, "exit");
    t.after(() => {
      proc.stdin.destroy();
      if (holder && proc.exitCode === null && !proc.signalCode) proc.kill();
    });
    await waitFor(() => existsSync(started));
    if (holder) proc.kill("SIGKILL");
    else if (mode === "EOF") proc.stdin.end();
    else if (mode === "renew") {
      const until = Date.now() + 5000;
      const ack = once(proc.stdout, "data");
      proc.stdin.write(JSON.stringify({ op: "renew", until }) + "\n");
      assert.equal(String((await ack)[0]), until + "\n");
      await delay(1250);
      assert.equal(proc.exitCode, null);
      proc.stdin.end('{"op":"stop"}\n');
    }
    await waitFor(gone);
    const [code, signal] = await exit;
    if (holder) assert.equal(signal, "SIGKILL");
    else assert.equal(code, 0);
  });
}

test(
  "Serve owner passes exact foreground argv for default and nondefault HTTPS",
  posix,
  async (t) => {
    for (const [https, expected] of [
      ["443", ["serve", target]],
      ["10000", ["serve", "--https=10000", target]],
    ] as const) {
      const { env, started, gone, root } = executable(t);
      const proc = spawn(process.execPath, [ownerPath, target, String(Date.now() + 15000), https], {
        env,
      });
      const exit = once(proc, "exit");
      t.after(() => proc.stdin.destroy());
      await waitFor(() => existsSync(started));
      assert.deepEqual(JSON.parse(readFileSync(join(root, "argv"), "utf8")), expected);
      proc.stdin.end("{\u0022op\u0022:\u0022stop\u0022}\n");
      await waitFor(gone);
      assert.equal((await exit)[0], 0);
    }
  },
);

test(
  "node runtime resolution keeps a Node execPath and discovers a verified Node on PATH after a standalone Pi binary",
  posix,
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "designer-node-runtime-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const nodePath = join(root, "node");
    const piPath = join(root, "pi");
    assert.equal(resolveNodeRuntime(nodePath, { PATH: "" }), nodePath);
    assert.equal(resolveNodeRuntime(join(root, "node.exe"), { PATH: "" }), join(root, "node.exe"));
    writeFileSync(piPath, "#!" + process.execPath + "\n", { mode: 0o700 });
    assert.throws(
      () => resolveNodeRuntime(piPath, { PATH: root }),
      /did not start or lost verification/,
    );
    const fixtureBin = () => {
      const dir = mkdtempSync(join(root, "bin-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    };
    const scriptedNode = (dir: string, output: string, mode = 0o700) => {
      writeFileSync(
        join(dir, "node"),
        "#!" + process.execPath + '\nconsole.log("' + output + '");\n',
        { mode },
      );
    };
    const impostor = fixtureBin();
    scriptedNode(impostor, "1.11.0");
    const outdated = fixtureBin();
    scriptedNode(outdated, "node v20.5.0");
    const versionOnly = fixtureBin();
    writeFileSync(
      join(versionOnly, "node"),
      "#!" +
        process.execPath +
        "\nconsole.log(process.argv.includes('-p') ? 'deno v99.0.0' : 'v99.0.0');\n",
      { mode: 0o700 },
    );
    const hanging = fixtureBin();
    writeFileSync(
      join(hanging, "node"),
      "#!" + process.execPath + "\nsetTimeout(() => {}, 10000);\n",
      { mode: 0o700 },
    );
    const real = fixtureBin();
    symlinkSync(process.execPath, join(real, "node"));
    const pathEnv = [impostor, outdated, versionOnly, hanging, real].join(delimiter);
    assert.equal(resolveNodeRuntime(piPath, { PATH: pathEnv }), join(real, "node"));
    const recordingNode = (file: string, marker: string) => {
      writeFileSync(
        file,
        "#!" +
          process.execPath +
          "\nrequire('node:fs').writeFileSync(" +
          JSON.stringify(marker) +
          ",'called');console.log('node v26.0.0');\n",
        { mode: 0o700 },
      );
    };
    const siblingNodeMarker = join(root, "sibling-called");
    recordingNode(nodePath, siblingNodeMarker);
    assert.equal(resolveNodeRuntime(piPath, { PATH: pathEnv }), join(real, "node"));
    assert.equal(existsSync(siblingNodeMarker), false);
    assert.throws(
      () => resolveNodeRuntime(piPath, { PATH: impostor }),
      /did not start or lost verification/,
    );
    assert.equal(existsSync(siblingNodeMarker), false);
    rmSync(nodePath);
    const tools = fixtureBin();
    const toolsBin = join(tools, "bin");
    const nestedBin = join(toolsBin, "bin");
    mkdirSync(nestedBin, { recursive: true });
    const nestedMarker = join(tools, "nested-called");
    recordingNode(join(nestedBin, "node"), nestedMarker);
    mkdirSync(join(root, "bin"), { recursive: true });
    const siblingMarker = join(root, "sibling-bin-called");
    recordingNode(join(root, "bin", "node"), siblingMarker);
    assert.equal(
      resolveNodeRuntime(piPath, { PATH: [toolsBin, real].join(delimiter) }),
      join(real, "node"),
    );
    assert.equal(existsSync(nestedMarker), false);
    assert.equal(existsSync(siblingMarker), false);
    const passive = fixtureBin();
    scriptedNode(passive, "node v26.0.0", 0o600);
    assert.throws(
      () => resolveNodeRuntime(piPath, { PATH: passive }),
      /did not start or lost verification/,
    );
    const probeEnvBin = fixtureBin();
    const probeEnvMarker = join(root, "probe-env");
    writeFileSync(
      join(probeEnvBin, "node"),
      "#!" +
        process.execPath +
        "\nrequire('node:fs').writeFileSync(" +
        JSON.stringify(probeEnvMarker) +
        ", String(process.env.DESIGNER_PROBE_SENTINEL));console.log('deno v26.0.0');\n",
      { mode: 0o700 },
    );
    const previousProbeSentinel = process.env.DESIGNER_PROBE_SENTINEL;
    process.env.DESIGNER_PROBE_SENTINEL = "secret-value";
    t.after(() => {
      if (previousProbeSentinel === undefined) delete process.env.DESIGNER_PROBE_SENTINEL;
      else process.env.DESIGNER_PROBE_SENTINEL = previousProbeSentinel;
    });
    assert.throws(
      () => resolveNodeRuntime(piPath, { PATH: probeEnvBin }),
      /did not start or lost verification/,
    );
    assert.equal(readFileSync(probeEnvMarker, "utf8"), "undefined");
    const cappedPath = [...Array.from({ length: 40 }, () => fixtureBin()), real].join(delimiter);
    assert.throws(
      () => resolveNodeRuntime(piPath, { PATH: cappedPath }),
      /did not start or lost verification/,
    );
  },
);

test(
  "standalone Pi execPath launches the owner under the discovered Node against fake Tailscale only",
  posix,
  async (t) => {
    const { env, root, started, gone } = executable(t);
    symlinkSync(process.execPath, join(root, "node"));
    const piRoot = mkdtempSync(join(tmpdir(), "designer-pi-binary-"));
    t.after(() => rmSync(piRoot, { recursive: true, force: true }));
    const piPath = join(piRoot, "pi");
    writeFileSync(piPath, "#!" + process.execPath + "\n", { mode: 0o700 });
    const previousSentinel = process.env.DESIGNER_OWNER_SENTINEL;
    process.env.DESIGNER_OWNER_SENTINEL = "owner-secret";
    t.after(() => {
      if (previousSentinel === undefined) delete process.env.DESIGNER_OWNER_SENTINEL;
      else process.env.DESIGNER_OWNER_SENTINEL = previousSentinel;
    });
    const calls: { file: string; args: string[]; options: object }[] = [];
    const isolated = ((file: string, args: string[], options: object) => {
      calls.push({ file, args, options });
      return spawn(file, args, { ...options, env: { ...process.env, PATH: root } });
    }) as typeof spawn;
    const until = Date.now() + 15000;
    const owner = startOwner(ownerPath, target, until, () => {}, 443, isolated, {
      execPath: piPath,
      env,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, join(root, "node"));
    assert.deepEqual(calls[0].args, [ownerPath, target, String(until), "443"]);
    assert.deepEqual(calls[0].options, { cwd: "/", stdio: ["pipe", "pipe", "ignore"] });
    await waitFor(() => existsSync(started));
    assert.equal(readFileSync(join(root, "env"), "utf8"), "owner-secret");
    await owner.renew(Date.now() + 60000);
    assert.equal(await owner.stop(), true);
    await waitFor(gone);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "argv"), "utf8")), ["serve", target]);
  },
);

test(
  "standalone Pi without a discoverable Node fails closed and never spawns the Pi binary or a fallback",
  posix,
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "designer-pi-unavailable-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const piPath = join(root, "pi");
    writeFileSync(piPath, "#!" + process.execPath + "\n", { mode: 0o700 });
    const empty = mkdtempSync(join(tmpdir(), "designer-node-empty-"));
    t.after(() => rmSync(empty, { recursive: true, force: true }));
    let spawned = false;
    const isolated = ((_file: string, _args: string[], _options: object) => {
      spawned = true;
      throw new Error("spawn must not happen");
    }) as unknown as typeof spawn;
    assert.throws(
      () =>
        startOwner(ownerPath, target, Date.now() + 15000, () => {}, 443, isolated, {
          execPath: piPath,
          env: { PATH: empty },
        }),
      /did not start or lost verification/,
    );
    assert.equal(spawned, false);
  },
);

test(
  "forced owner loss immediately revokes, reports a remaining mount and leaves manual cleanup to the fixture",
  posix,
  async (t) => {
    const { env, root, started, gone, finish } = executable(t);
    let owner: ReturnType<typeof spawn> | undefined;
    const isolated = ((file: string, args: string[], options: object) => {
      owner = spawn(file, args, { ...options, env });
      return owner;
    }) as typeof spawn;
    const f = fake();
    const revoked = deferred();
    f.runner.start = (_, url, until, lost) =>
      startOwner(ownerPath, url, until, lost, 443, isolated);
    f.runner.status = async (serve) => (serve ? (existsSync(started) ? live(target) : {}) : proof);
    const serve = createServe(root, 12345, f.route, () => revoked.resolve(true), f.runner);
    t.after(() => {
      owner?.stdin?.destroy();
    });
    await serve.issue();
    assert.ok(owner);
    owner.kill("SIGKILL");
    await revoked.promise;
    assert.equal(serve.valid(), false);
    await assert.rejects(serve.issue());
    await serve.stop();
    assert.match(f.reports[0], /inspect tailscale serve status/);
    writeFileSync(finish, "");
    await waitFor(gone);
  },
);

test("an unresponsive owner cannot trap cleanup", async (t) => {
  const f = fake();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.state.onStop = () => new Promise(() => {});
  await f.serve.issue();
  const stopped = f.serve.stop();
  assert.equal(f.serve.valid(), false);
  f.state.config = {};
  t.mock.timers.tick(6200);
  await stopped;
  assert.match(f.reports[0], /did not respond.*absent/);
});
