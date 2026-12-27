import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { relayDesignerChannel, serveDesignerChannel } from "./channel.ts";
import { createDesignerCompanion } from "./companion.ts";
import { createEditSession } from "./edit-session.ts";

const unix = { skip: process.platform === "win32", timeout: 10_000 };

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "designer-"));
  writeFileSync(join(directory, "app.js"), "");
  writeFileSync(join(directory, "app.css"), "");
  const privatePath = join(directory, "pi");
  const server = createServer().listen(privatePath);
  const sockets = new Set<Socket>();
  server.on("connection", (peer) => {
    sockets.add(peer);
    peer.once("close", () => sockets.delete(peer));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  async function connect() {
    const accepted = once(server, "connection");
    const pi = createConnection(privatePath);
    t.after(() => pi.destroy());
    const [[companion]] = await Promise.all([accepted, once(pi, "connect")]);
    return { pi, companion: companion as Socket };
  }
  return { directory, connect };
}

function post(socketPath: string, url: URL, input: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        agent: false,
        path: "/api",
        method: "POST",
        headers: {
          host: url.host,
          origin: url.origin,
          authorization: "Bearer " + url.hash.slice(1),
          "content-type": "application/json",
          ...headers,
        },
      },
      async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(input));
  });
}

test(
  "companion assigns leases to their initiating streams, not to session or slot claims",
  unix,
  async (t) => {
    const { directory, connect } = await fixture(t);
    const a = join(directory, "a");
    const b = join(directory, "b");
    const endpoints = [
      { listen: { path: a }, origin: "http://first.invalid" },
      { listen: { path: b }, origin: "http://second.invalid" },
    ] as const;
    const createPool = () =>
      createDesignerCompanion(
        directory,
        async (slot) => ({ endpoint: endpoints[slot] }),
        (route) => route === "host",
      );
    const pool = createPool();
    async function launch(service: typeof pool, pair: Awaited<ReturnType<typeof connect>>) {
      const edits = createEditSession({ projectRoot: directory, editing: "core-lead" });
      const pi = serveDesignerChannel(pair.pi, () => true, edits.operation, "host");
      const [lease, link] = await Promise.all([service.open(pair.companion), pi.url]);
      t.after(lease.close);
      return { lease, url: new URL(link), pi: pair.pi };
    }

    // A preemptive same-UID initiator may claim the first slot, but receives
    // only its own link. The real Pi connects separately and owns the second.
    const firstPair = await connect();
    const secondPair = await connect();
    const [first, second] = await Promise.all([launch(pool, firstPair), launch(pool, secondPair)]);
    const begin = { type: "begin", selection: { scope: "project", audience: "agents" } };
    const draft = { type: "draft" };
    assert.equal(first.url.origin, endpoints[0].origin);
    assert.equal(second.url.origin, endpoints[1].origin);
    for (const [headers, status] of [
      [{ host: second.url.host }, 403],
      [{ origin: second.url.origin }, 403],
      [{ authorization: "Bearer " + second.url.hash.slice(1) }, 401],
    ] as const)
      assert.equal((await post(a, first.url, begin, headers)).status, status);
    assert.equal((await post(a, first.url, draft)).body, null);

    const firstDraft = await post(a, first.url, begin);
    const secondDraft = await post(b, second.url, begin);
    assert.equal(firstDraft.status, 200);
    assert.equal(secondDraft.status, 200);
    assert.notDeepEqual(firstDraft.body, secondDraft.body);

    const third = await connect();
    const closed = once(third.pi, "close");
    const denied = serveDesignerChannel(
      third.pi,
      () => true,
      () => assert.fail(),
      "host",
    );
    await Promise.all([
      assert.rejects(pool.open(third.companion), /busy/),
      assert.rejects(denied.url, /busy/),
    ]);
    await closed;

    const disconnected = once(first.pi, "close");
    first.pi.destroy();
    await disconnected;
    // Await the companion's actual revocation and cleanup before reusing its address.
    if (!first.lease.signal.aborted) await once(first.lease.signal, "abort");
    await first.lease.close();
    await assert.rejects(post(a, first.url, begin), { code: "ENOENT" });
    const replacement = await launch(pool, await connect());
    assert.notEqual(replacement.url.hash, first.url.hash);
    assert.equal((await post(a, first.url, begin)).status, 401);
    assert.deepEqual(await post(a, replacement.url, draft), { status: 200, body: null });
    assert.deepEqual(await post(b, second.url, draft), secondDraft);
    assert.equal(
      (
        await post(b, second.url, begin, {
          authorization: "Bearer " + first.url.hash.slice(1),
        })
      ).status,
      401,
    );

    await Promise.all([replacement.lease.close(), second.lease.close()]);
    const restarted = await launch(createPool(), await connect());
    assert.equal((await post(a, replacement.url, begin)).status, 401);
    assert.deepEqual(await post(a, restarted.url, draft), { status: 200, body: null });
  },
);

test("companion rechecks route policy after preparation and before bind", unix, async (t) => {
  const { directory, connect } = await fixture(t);
  const backend = join(directory, "backend");
  let enabled = true;
  let stopped = 0;
  const pool = createDesignerCompanion(
    directory,
    async () => {
      enabled = false;
      return {
        endpoint: { listen: { path: backend }, origin: "http://designer.invalid" },
        stop: async () => {
          stopped++;
        },
      };
    },
    () => enabled,
  );
  const { pi, companion } = await connect();
  const client = serveDesignerChannel(
    pi,
    () => true,
    () => null,
    "host",
  );
  await Promise.all([
    assert.rejects(pool.open(companion), /route-not-enabled/),
    assert.rejects(client.url, /route-not-enabled/),
  ]);
  assert.equal(stopped, 1);
  await assert.rejects(post(backend, new URL("http://designer.invalid"), {}), { code: "ENOENT" });
});

async function heldInventory(t: TestContext, authorized = () => true) {
  const { directory, connect } = await fixture(t);
  const a = join(directory, "a");
  const pool = createDesignerCompanion(
    directory,
    async () => ({ endpoint: { listen: { path: a }, origin: "http://first.invalid" } }),
    (route) => route === "host",
  );
  const { pi, companion } = await connect();
  const calls: unknown[] = [];
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const inventory = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const peer = serveDesignerChannel(
    pi,
    authorized,
    async (input) => {
      calls.push(input);
      if ((input as { type: string }).type === "inventory") {
        entered();
        await held;
      }
      return input;
    },
    "host",
  );
  const [lease, link] = await Promise.all([pool.open(companion), peer.url]);
  t.after(() => {
    release();
    return lease.close();
  });
  const send = (type: string) => post(a, new URL(link), { type });
  const first = send("inventory");
  await inventory;
  return { send, first, calls, release, lease, peer };
}

test(
  "companion completes overlapping inventory, options and draft behind a held response",
  unix,
  async (t) => {
    const { send, first, calls, release } = await heldInventory(t);
    const options = send("options");
    const draft = send("draft");
    // Overflow is a barrier: the first operation is still held and both waiting
    // slots are occupied. Race all requests so an early failure cannot hang the test.
    const excess = send("overflow");
    assert.deepEqual(
      await Promise.race([
        options.then(({ status }) => ["options", status]),
        draft.then(({ status }) => ["draft", status]),
        excess.then(({ status }) => ["overflow", status]),
      ]),
      ["overflow", 500],
    );
    assert.deepEqual(calls, [{ type: "inventory" }]);
    release();
    assert.deepEqual(await first, { status: 200, body: { type: "inventory" } });
    assert.deepEqual(await Promise.all([options, draft]), [
      { status: 200, body: { type: "options" } },
      { status: 200, body: { type: "draft" } },
    ]);
  },
);

for (const reason of ["EOF", "expiry", "explicit revoke", "Pi authority"] as const) {
  test(`companion cancels queued writes on ${reason}`, unix, async (t) => {
    let checks = Infinity;
    const { send, first, calls, release, lease, peer } = await heldInventory(t, () => checks-- > 0);
    const writes = [send("save"), send("save"), send("save")];
    const settled = Promise.allSettled([first, ...writes]);
    // Overflow proves two writes are actually waiting before revocation.
    assert.equal((await Promise.race(writes)).status, 500);
    if (reason === "EOF") peer.close();
    if (reason === "explicit revoke") await lease.close();
    if (reason === "expiry") {
      const now = Date.now();
      t.mock.method(Date, "now", () => now + 30 * 60_000);
    }
    // Permit the held result to be sent, but deny the next dispatch in Pi.
    if (reason === "Pi authority") checks = 1;
    release();
    if (!lease.signal.aborted) await once(lease.signal, "abort");
    await lease.close();
    const [inventory, ...results] = await settled;
    if (reason !== "Pi authority") assert.equal(inventory.status, "rejected");
    assert.equal(results.filter(({ status }) => status === "rejected").length, 2);
    assert.deepEqual(calls, [{ type: "inventory" }]);
    await assert.rejects(send("save"), { code: "ENOENT" });
  });
}

test("Pi refuses link frames without the requested route", unix, async (t) => {
  const { connect } = await fixture(t);
  for (const fields of [{}, { route: "unknown" }, { route: "lan" }]) {
    const { pi, companion } = await connect();
    const client = serveDesignerChannel(
      pi,
      () => true,
      () => assert.fail(),
      "host",
    );
    companion.write(
      frame({
        v: 1,
        kind: "link",
        url: "http://designer.invalid/#" + "a".repeat(43),
        ...fields,
      }),
    );
    await assert.rejects(client.url, /unavailable/);
  }
});

function frame(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(payload.length);
  return Buffer.concat([size, payload]);
}

test(
  "private framing rejects invalid size, schema and mismatched or stale replies",
  unix,
  async (t) => {
    const { connect } = await fixture(t);
    for (const malformed of [
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
      frame({ v: 2, kind: "ready", route: "host" }),
      frame({ v: 1, kind: "ready" }),
      frame({ v: 1, kind: "ready", route: "unknown" }),
      frame({ v: 1, kind: "ready", route: "host", target: "other" }),
    ]) {
      const { pi, companion } = await connect();
      const relay = relayDesignerChannel(companion);
      pi.write(malformed);
      await assert.rejects(relay.ready, /unavailable/);
    }

    const { pi, companion } = await connect();
    const relay = relayDesignerChannel(companion);
    const ready = frame({ v: 1, kind: "ready", route: "host" });
    pi.write(ready.subarray(0, 3));
    pi.write(ready.subarray(3));
    assert.equal(await relay.ready, "host");
    relay.publish("http://designer.invalid/#" + "a".repeat(43));
    const first = relay.operation({ type: "draft" });
    pi.write(frame({ v: 1, kind: "result", id: 1, output: null }));
    assert.equal(await first, null);
    const second = relay.operation({ type: "draft" });
    pi.write(frame({ v: 1, kind: "result", id: 1, output: { stale: true } }));
    await assert.rejects(second, /unavailable/);
    await assert.rejects(relay.operation({ type: "save" }), /unavailable/);
  },
);
