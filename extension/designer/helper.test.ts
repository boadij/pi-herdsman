import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, createServer as createSocketServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  designerHelperDns,
  designerHelperPort,
  designerHelperSession,
  startDesignerHelper,
} from "./helper.ts";

import { serveDesignerChannel } from "./channel.ts";
import { configuredDesignerCompanion } from "./companion-entry.ts";
import { createDesignerHelperClient } from "./helper-client.ts";

const dnsName = "designer.example.ts.net";
const status = {
  BackendState: "Running",
  Self: { DNSName: dnsName + ".", Online: true, CapMap: { https: [] } },
  CertDomains: [dnsName],
};
const existing = {
  TCP: { 443: { HTTPS: true } },
  Web: { "old.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } },
  Foreground: { unrelated: { TCP: { 8443: { TCPForward: "localhost:5555" } } } },
};
const route = { port: 10000, dnsName, backendPath: "/run/designer-backend/example.sock" };
const forwarding = { TCPForward: "unix:" + route.backendPath, TerminateTLS: dnsName };

test("helper derives only the exact certified Running node name and skips occupied candidates", () => {
  assert.equal(designerHelperDns(status), dnsName);
  for (const invalid of [
    { ...status, BackendState: "Stopped" },
    { ...status, CertDomains: ["other.example.ts.net"] },
    { ...status, CertDomains: ["*.example.ts.net"] },
    { ...status, Self: { ...status.Self, DNSName: "designer.example.ts.net:443" } },
    { ...status, Self: { ...status.Self, Online: "true" } },
    { ...status, Self: { ...status.Self, CapMap: {} } },
  ])
    assert.throws(() => designerHelperDns(invalid), /unverified/);
  assert.equal(designerHelperPort(null), 443);
  assert.equal(designerHelperPort(existing), 10000);
  assert.equal(designerHelperPort(existing, [10000]), 9443);
  assert.equal(designerHelperPort(existing, [10000, 9443, 10443]), undefined);
});

test("only an exact and unique foreground addition preserves the preflight snapshot", () => {
  const withOwned = (owned: object) => ({
    ...existing,
    Foreground: { ...existing.Foreground, owned },
  });
  const exact = { TCP: { 10000: forwarding } };
  assert.equal(designerHelperSession(existing, withOwned(exact), route), "owned");
  for (const after of [
    withOwned({ TCP: { 10000: { ...forwarding, TCPForward: "unix:/wrong.sock" } } }),
    withOwned({ TCP: { 10000: { ...forwarding, TerminateTLS: "other.example.ts.net" } } }),
    withOwned({ TCP: { 10000: { ...forwarding, ProxyProtocol: 2 } } }),
    withOwned({ ...exact, AllowFunnel: { [dnsName + ":10000"]: true } }),
    withOwned({ TCP: { 10000: forwarding, 9443: forwarding } }),
    { ...withOwned(exact), TCP: { ...existing.TCP, 10000: forwarding } },
    { ...withOwned(exact), Web: {} },
    { ...existing, Foreground: { owned: exact } },
  ])
    assert.throws(() => designerHelperSession(existing, after, route), /unverified/);
});

function frame(body: object) {
  const json = Buffer.from(JSON.stringify(body));
  const result = Buffer.alloc(4 + json.length);
  result.writeUInt32BE(json.length);
  json.copy(result, 4);
  return result;
}

const unixOnly = { skip: process.platform === "win32", timeout: 15_000 };
const start = { op: "start", slot: 0 };

async function fixture(t: TestContext, mode: "normal" | "stuck" | "wrong" | "exit" | "drift") {
  const dir = await mkdtemp(join(tmpdir(), "dh-"));
  const state = join(dir, "state");
  const argv = join(dir, "argv");
  const daemonSocket = join(dir, "d.sock");
  const controlSocket = join(dir, "c.sock");
  const cli = join(dir, "cli");
  await writeFile(state, JSON.stringify(existing));
  await writeFile(
    cli,
    `#!${process.execPath}
const fs = require("node:fs");
const state = ${JSON.stringify(state)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argv)}, JSON.stringify(args) + "\\n");
const mode = ${JSON.stringify(mode)};
if (mode === "exit") process.exit(1);
const port = args[2].split("=")[1];
const id = "fake-" + process.pid;
function mutate(change) {
  const config = JSON.parse(fs.readFileSync(state, "utf8"));
  change(config);
  fs.writeFileSync(state + ".tmp", JSON.stringify(config));
  fs.renameSync(state + ".tmp", state);
}
function stop() {
  if (mode !== "stuck") mutate((config) => { delete config.Foreground[id]; });
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
mutate((config) => {
  config.Foreground[id] = { TCP: { [port]: { TCPForward: args[3],
    TerminateTLS: mode === "wrong" ? "wrong.example.ts.net" : ${JSON.stringify(dnsName)} } } };
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  let liveStatus: unknown = status;
  const requests: string[] = [];
  const daemon = createServer(async (req, res) => {
    requests.push(req.method + " " + req.url);
    if (req.method === "GET" && req.url === "/localapi/v0/status?peers=false") {
      res.end(JSON.stringify(liveStatus));
    } else if (req.method === "GET" && req.url === "/localapi/v0/serve-config") {
      res.setHeader("ETag", "a".repeat(64));
      res.end(await readFile(state));
    } else res.writeHead(404).end();
  });
  const listen = once(daemon, "listening");
  daemon.listen(daemonSocket);
  await listen;
  const peers = new Set<Socket>();
  let close: Awaited<ReturnType<typeof startDesignerHelper>> | undefined;
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await close?.();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    assert.ok(
      requests.every(
        (req) =>
          req === "GET /localapi/v0/status?peers=false" || req === "GET /localapi/v0/serve-config",
      ),
    );
  });
  close = await startDesignerHelper({ controlSocket, daemonSocket, backendDir: dir, cli });
  async function connect() {
    const socket = createConnection(controlSocket);
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    await once(socket, "connect");
    let id = 0;
    async function call(body: object) {
      id++;
      const iterator = socket.iterator({ destroyOnReturn: false });
      try {
        socket.write(frame({ ...body, v: 1, id }));
        let buffer = Buffer.alloc(0);
        for await (const chunk of iterator) {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length >= 4 && buffer.length === buffer.readUInt32BE() + 4) {
            const response = JSON.parse(buffer.subarray(4).toString());
            assert.equal(response.v, 1);
            assert.equal(response.id, id);
            return response;
          }
        }
        assert.fail("helper closed without a reply");
      } finally {
        await iterator.return?.();
      }
    }
    return { socket, call };
  }
  return {
    connect,
    state,
    config: async () => JSON.parse(await readFile(state, "utf8")),
    args: async () =>
      (await readFile(argv, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    daemonSocket,
    controlSocket,
    setStatus(value: unknown) {
      liveStatus = value;
    },
    dir,
  };
}

test(
  "isolated helper uses fixed argv, preserves unrelated config and proves removal",
  unixOnly,
  async (t) => {
    const f = await fixture(t, "normal");
    const web = await f.connect();
    const other = await f.connect();
    const result = await web.call(start);
    assert.equal(result.state, "active");
    assert.equal(result.port, 10000);
    assert.equal(result.dnsName, dnsName);
    assert.match(result.leaseId, /^[a-f0-9]{32}$/);
    assert.equal(result.backendPath, join(f.dir, result.leaseId + ".sock"));
    assert.deepEqual(await f.args(), [
      [
        "--socket=" + f.daemonSocket,
        "serve",
        "--tls-terminated-tcp=10000",
        "unix:" + result.backendPath,
      ],
    ]);
    assert.equal(
      designerHelperSession(existing, await f.config(), result).startsWith("fake-"),
      true,
    );
    assert.equal((await other.call(start)).error, "busy");
    const identity = { leaseId: result.leaseId };
    assert.equal((await other.call({ op: "stop", ...identity })).error, "unknown-lease");
    assert.equal((await web.call({ op: "status", ...identity })).state, "active");
    assert.equal((await web.call({ op: "stop", ...identity })).state, "stopped");
    assert.deepEqual(await f.config(), existing);
    assert.equal((await web.call({ op: "status", ...identity })).error, "unknown-lease");
    const next = await other.call(start);
    assert.equal(next.state, "active");
    assert.notEqual(next.backendPath, result.backendPath);
  },
);

test(
  "a mismatched installed session is terminated before returning failure",
  unixOnly,
  async (t) => {
    const f = await fixture(t, "wrong");
    const web = await f.connect();
    assert.equal((await web.call(start)).error, "unverified");
    assert.deepEqual(await f.config(), existing);
    assert.equal((await f.args()).length, 1);
  },
);

test("unprovable removal is quarantined and its backend is not reused", unixOnly, async (t) => {
  const f = await fixture(t, "stuck");
  const web = await f.connect();
  const result = await web.call(start);
  assert.equal(result.state, "active");
  assert.equal((await web.call({ op: "stop", leaseId: result.leaseId })).state, "quarantined");
  const other = await f.connect();
  assert.equal((await other.call(start)).error, "busy");
  const next = await other.call({ ...start, slot: 1 });
  assert.equal(next.state, "active");
  assert.equal(next.port, 9443);
  assert.notEqual(next.backendPath, result.backendPath);
});

test("the helper never publishes a lease for an early CLI exit", unixOnly, async (t) => {
  const f = await fixture(t, "exit");
  const web = await f.connect();
  assert.equal((await web.call(start)).error, "unverified");
  assert.deepEqual(await f.config(), existing);
});

test(
  "config drift revokes immediately and retains removal proof on the owning stream",
  unixOnly,
  async (t) => {
    const f = await fixture(t, "drift");
    const client = createDesignerHelperClient(f.controlSocket, f.dir);
    const handle = await client.start(0);
    t.after(handle.close);
    const revoked = once(handle.signal, "abort");
    await writeFile(f.state, JSON.stringify(existing));
    await revoked;
    assert.equal(await handle.status(), "stopped");
    const replacement = await client.start(0);
    t.after(replacement.close);
    assert.notEqual(replacement.leaseId, handle.leaseId);
    assert.equal(await handle.status(), "stopped");
    assert.equal(await handle.stop(), "stopped");
    assert.equal(await replacement.status(), "active");
  },
);

for (const [label, self] of [
  ["offline", { ...status.Self, Online: false }],
  ["missing HTTPS capability", { ...status.Self, CapMap: {} }],
] as const) {
  test(
    `helper rejects ${label} preflight and revokes an existing companion lease`,
    unixOnly,
    async (t) => {
      const f = await fixture(t, "normal");
      const client = createDesignerHelperClient(f.controlSocket, f.dir);
      f.setStatus({ ...status, Self: self });
      await assert.rejects(client.start(0), /unavailable/);
      await assert.rejects(f.args(), { code: "ENOENT" });
      f.setStatus(status);
      await writeFile(join(f.dir, "app.css"), "");
      await writeFile(join(f.dir, "app.js"), "");
      const pool = configuredDesignerCompanion(
        {
          DESIGNER_WEB_ROUTES: "tailscale",
          DESIGNER_HELPER_CONTROL: f.controlSocket,
          DESIGNER_BACKEND_DIR: f.dir,
        },
        f.dir,
      );
      const path = join(f.dir, "pi.sock");
      const peers = new Set<Socket>();
      const ingress = createSocketServer((peer) => {
        peers.add(peer);
        peer.once("close", () => peers.delete(peer));
      }).listen(path);
      t.after(async () => {
        for (const peer of peers) peer.destroy();
        await new Promise<void>((resolve) => ingress.close(() => resolve()));
      });
      await once(ingress, "listening");
      async function launch() {
        const connected = once(ingress, "connection");
        const pi = createConnection(path);
        await once(pi, "connect");
        const ipc = serveDesignerChannel(
          pi,
          () => true,
          () => null,
          "tailscale",
        );
        const [peer] = await connected;
        const [lease] = await Promise.all([pool.open(peer as Socket), ipc.url]);
        t.after(lease.close);
        return lease;
      }
      const original = await launch();
      const dead = once(original.signal, "abort");
      f.setStatus({ ...status, Self: self });
      await dead;
      await original.close();
      assert.deepEqual(await f.config(), existing);
      f.setStatus(status);
      const replacement = await launch();
      assert.equal((await f.args()).at(-1)[2], "--tls-terminated-tcp=10000");
      await replacement.close();
    },
  );
}

test("bad control frames cannot invoke the CLI", unixOnly, async (t) => {
  const f = await fixture(t, "normal");
  for (const bytes of [
    Buffer.from([0, 0, 4, 1]),
    Buffer.from([0, 0, 0, 1, 0xff]),
    frame({ ...start, v: 1, id: 1, port: 443 }),
    // A legacy client sends an extra nonce field; the strict decoder must refuse it.
    frame({ ...start, v: 1, id: 1, ["lease" + "Nonce"]: "a".repeat(64) }),
    frame({ ...start, v: 2, id: 1 }),
  ]) {
    const { socket } = await f.connect();
    const closed = once(socket, "close");
    socket.write(bytes);
    await closed;
  }
  await assert.rejects(f.args(), { code: "ENOENT" });
});
