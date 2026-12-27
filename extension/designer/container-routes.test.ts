import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { designerFraming } from "./channel.ts";
import {
  companionBindAddress,
  configuredDesignerCompanion,
  startDesignerCompanionEntry,
} from "./companion-entry.ts";
import { createDesignerRuntime } from "./runtime.ts";

const unix = { skip: process.platform === "win32" };
const flock = spawnSync("flock", ["--version"], { timeout: 3000 }).status === 0;
const address = "10.255.255.1";

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "designer-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test("companion requires exactly one distinct non-loopback IPv4 bind address", () => {
  const ip = (address: string, internal = false) => ({ address, internal }) as NetworkInterfaceInfo;
  assert.equal(companionBindAddress({}), undefined);
  assert.equal(companionBindAddress({ lo: [ip("127.0.0.2"), ip("::1")] }), undefined);
  assert.equal(companionBindAddress({ a: [ip("172.18.0.2")], b: [ip("172.19.0.2")] }), undefined);
  assert.equal(companionBindAddress({ a: [ip("172.18.0.2"), ip("2001:db8::1")] }), "172.18.0.2");
  assert.equal(
    companionBindAddress({ a: [ip("172.18.0.2")], b: [ip("172.18.0.2")] }),
    "172.18.0.2",
  );
});

async function listen(t: TestContext, path: string, accept: (socket: Socket) => void) {
  const peers = new Set<Socket>();
  const server = createServer((peer) => {
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
    accept(peer);
  }).listen(path);
  await once(server, "listening");
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
}

async function freePorts() {
  const servers = Array.from({ length: 4 }, () => createServer().listen(0, "127.0.0.1"));
  await Promise.all(servers.map((server) => once(server, "listening")));
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  return ports;
}

function browser(
  url: URL,
  endpoint: { socketPath: string } | { host: string; port: number },
  headers: Record<string, string> = {},
) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        ...endpoint,
        agent: false,
        method: "POST",
        path: "/api",
        headers: {
          Host: url.host,
          Origin: url.origin,
          Authorization: "Bearer " + url.hash.slice(1),
          "Content-Type": "application/json",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      },
    );
    req.once("error", reject);
    req.end('{"type":"draft"}');
  });
}

test(
  "container routes bind only selected listeners and return links on the initiating Pi stream",
  unix,
  async (t) => {
    const root = directory(t);
    writeFileSync(join(root, "app.css"), "");
    writeFileSync(join(root, "app.js"), "");
    const ipc = join(root, "pi");
    const control = join(root, "helper");
    const leaseId = "a".repeat(32);
    const backendPath = join(root, leaseId + ".sock");
    const ports = await freePorts();
    const env = {
      DESIGNER_COMPANION_IPC: ipc,
      DESIGNER_WEB_ROUTES: "host,lan,tailscale",
      DESIGNER_CONTAINER_ROUTES: "host,lan,tailscale",
      DESIGNER_HELPER_CONTROL: control,
      DESIGNER_BACKEND_DIR: root,
      DESIGNER_HOST_PORTS: ports.slice(0, 2).join(","),
      DESIGNER_LAN_PORTS: ports.slice(2).join(","),
      DESIGNER_LAN_ADDRESS: address,
    };
    let stopped = 0;
    let starts = 0;
    let helperMode = "ok";
    await listen(t, control, (peer) => {
      let id = 0;
      const link = designerFraming(
        peer,
        (msg) => {
          assert.equal(msg.id, ++id);
          if (msg.op === "start") {
            starts++;
            assert.deepEqual(Object.keys(msg).sort(), ["id", "leaseNonce", "op", "slot", "v"]);
            assert.match(String(msg.leaseNonce), /^[a-f0-9]{64}$/);
            const reply = {
              id,
              state: "active",
              leaseId,
              backendPath,
              dnsName: "designer.invalid",
              port: helperMode === "wrong-port" ? 9444 : 8443,
            };
            link.send(
              helperMode === "stale"
                ? { ...reply, id: 0 }
                : helperMode === "malformed"
                  ? { ...reply, backendPath: "/wrong.sock" }
                  : helperMode === "failed"
                    ? { id, error: "unverified" }
                    : reply,
            );
          } else {
            assert.deepEqual(Object.keys(msg).sort(), ["id", "leaseId", "op", "v"]);
            assert.equal(msg.leaseId, leaseId);
            if (msg.op === "stop") stopped++;
            link.send({ id, state: msg.op === "stop" ? "stopped" : "active" });
          }
        },
        1024,
      );
    });
    let pool = configuredDesignerCompanion(env, root, () => "127.0.0.1");
    let cleanup = Promise.resolve();
    await listen(t, ipc, (peer) => {
      cleanup = pool.open(peer).then(
        async (lease) => {
          if (!lease.signal.aborted) await once(lease.signal, "abort");
          await lease.close();
        },
        () => {},
      );
    });
    const pi = createDesignerRuntime(root, undefined, undefined, env);
    t.after(pi.close);
    const access = () => ({ cwd: root, trusted: true, editing: "core-lead" as const });
    for (const kind of ["host", "lan", "tailscale"] as const) {
      const route = kind === "tailscale" ? { kind, report: () => {} } : { kind };
      const url = new URL((await pi.open(access, route)).url);
      const port = kind === "host" ? ports[0] : ports[2];
      for (const unused of ports.filter((candidate) => kind === "tailscale" || candidate !== port))
        await assert.rejects(browser(url, { host: "127.0.0.1", port: unused }), {
          code: "ECONNREFUSED",
        });
      if (kind === "tailscale") {
        assert.equal(url.origin, "https://designer.invalid:8443");
        assert.equal(await browser(url, { socketPath: backendPath }), 200);
      } else {
        assert.equal(
          url.origin,
          kind === "host" ? `http://127.0.0.1:${port}` : `http://${address}:${port}`,
        );
        if (kind === "host") {
          const rotated = new URL((await pi.open(access, route)).url);
          assert.notEqual(rotated.hash, url.hash);
          assert.equal(await browser(url, { host: "127.0.0.1", port }), 401);
          assert.equal(await browser(rotated, { host: "127.0.0.1", port }), 200);
        } else {
          const endpoint = { host: "127.0.0.1", port };
          assert.equal(await browser(url, endpoint), 200);
        }
        await assert.rejects(browser(url, { socketPath: backendPath }), { code: "ENOENT" });
      }
      await pi.close();
      await cleanup;
    }
    assert.equal(stopped, 1);
    await assert.rejects(browser(new URL("http://designer.invalid"), { socketPath: backendPath }), {
      code: "ENOENT",
    });
    for (helperMode of ["failed", "stale", "malformed", "wrong-port"]) {
      await assert.rejects(pi.open(access, { kind: "tailscale", report: () => {} }), /unavailable/);
      await cleanup;
      await assert.rejects(
        browser(new URL("http://designer.invalid"), { socketPath: backendPath }),
        { code: "ENOENT" },
      );
    }
    assert.equal(stopped, 2, "wrong port is rejected and its identified lease is stopped");

    const tailscale = { kind: "tailscale", report: () => {} } as const;
    assert.throws(
      () => configuredDesignerCompanion({ ...env, DESIGNER_WEB_ROUTES: "host,unrecognized" }, root),
      /^Error: Invalid DESIGNER_WEB_ROUTES$/,
    );
    helperMode = "ok";
    const hintMismatch = createDesignerRuntime(root, undefined, undefined, {
      DESIGNER_COMPANION_IPC: ipc,
      DESIGNER_CONTAINER_ROUTES: "host",
    });
    t.after(hintMismatch.close);
    assert.equal(
      createDesignerRuntime(root, undefined, undefined, {
        DESIGNER_CONTAINER_ROUTES: "host",
      }).containerConfigured(),
      false,
    );
    const before = starts;
    for (const policy of [undefined, "", "tailscale"]) {
      pool = configuredDesignerCompanion(
        { ...env, DESIGNER_WEB_ROUTES: policy },
        root,
        () => "127.0.0.1",
      );
      const deny = ["host", "lan"] as const;
      for (const kind of deny)
        await assert.rejects(hintMismatch.open(access, { kind }), /route-not-enabled/);
      if (!policy) await assert.rejects(hintMismatch.open(access, tailscale), /route-not-enabled/);
      for (const port of ports)
        await assert.rejects(
          browser(new URL("http://designer.invalid"), { host: "127.0.0.1", port }),
          { code: "ECONNREFUSED" },
        );
      assert.equal(starts, before);
    }
    const withoutHint = createDesignerRuntime(root, undefined, undefined, {
      DESIGNER_COMPANION_IPC: ipc,
    });
    t.after(withoutHint.close);
    const allowed = new URL((await withoutHint.open(access, tailscale)).url);
    assert.equal(await browser(allowed, { socketPath: backendPath }), 200);
    assert.equal(starts, before + 1);
    await withoutHint.close();
    await cleanup;
  },
);

test("LAN proxy authority is exact and only one slot can serve it", unix, async (t) => {
  const root = directory(t);
  writeFileSync(join(root, "app.css"), "");
  writeFileSync(join(root, "app.js"), "");
  const ipc = join(root, "pi");
  const [host0, host1, lan0, lan1] = await freePorts();
  const env = {
    DESIGNER_COMPANION_IPC: ipc,
    DESIGNER_WEB_ROUTES: "host,lan",
    DESIGNER_HOST_PORTS: `${host0},${host1}`,
    DESIGNER_LAN_PORTS: `${lan0},${lan1}`,
    DESIGNER_LAN_ADDRESS: address,
  };
  const proxy = "https://lan.example:9443";
  const configured = (origin: string) =>
    configuredDesignerCompanion(
      {
        ...env,
        DESIGNER_LAN_EXTERNAL_AUTHORITY: origin,
      },
      root,
      () => "127.0.0.1",
    );
  let pool = configured(proxy);
  const claims: ReturnType<typeof pool.open>[] = [];
  await listen(t, ipc, (peer) => {
    const claim = pool.open(peer);
    claims.push(claim);
    void claim.catch(() => {});
  });
  const a = createDesignerRuntime(root, undefined, undefined, env);
  const b = createDesignerRuntime(root, undefined, undefined, env);
  t.after(a.close);
  t.after(b.close);
  const access = () => ({ cwd: root, trusted: true, editing: "core-lead" as const });
  const lan = { kind: "lan" } as const;
  const endpoint = { host: "127.0.0.1", port: lan0 };
  const inactive = (port: number) =>
    assert.rejects(
      browser(new URL(proxy), {
        host: "127.0.0.1",
        port,
      }),
      { code: "ECONNREFUSED" },
    );
  for (const bad of [
    "http://lan.example",
    proxy + "/",
    proxy + "/path",
    "https://user@lan.example",
    "https://lan.example:65536",
    "https://lan.example:0",
  ]) {
    pool = configured(bad);
    await assert.rejects(a.open(access, lan), /missing or invalid configuration/);
    await assert.rejects(claims.pop()!);
    await inactive(lan0);
    await inactive(lan1);
  }
  pool = configured(proxy);
  await a.open(access, { kind: "host" });
  const hostLease = await claims.pop()!;
  await assert.rejects(b.open(access, lan), /busy/);
  await assert.rejects(claims.pop()!, /busy/);
  await inactive(lan0);
  await inactive(lan1);
  await a.close();
  await hostLease.close();

  const first = new URL((await a.open(access, lan)).url);
  const firstLease = await claims.pop()!;
  assert.equal(first.origin, proxy);
  assert.equal(await browser(first, endpoint), 200);
  assert.equal(
    await browser(first, endpoint, {
      Host: `${address}:${lan0}`,
      "X-Forwarded-Host": first.host,
    }),
    403,
  );
  assert.equal(
    await browser(first, endpoint, {
      Origin: `http://${address}:${lan0}`,
      "X-Forwarded-Proto": "https",
    }),
    403,
  );
  await assert.rejects(b.open(access, lan), /busy/);
  await assert.rejects(claims.pop()!, /busy/);
  await inactive(lan1);
  await a.close();
  await firstLease.close();
  const replacement = new URL((await b.open(access, lan)).url);
  const renewed = await claims.pop()!;
  assert.equal(replacement.origin, proxy);
  assert.equal(await browser(first, endpoint), 401);
  assert.equal(await browser(replacement, endpoint), 200);
  await b.close();
  await renewed.close();

  pool = configured("");
  const firstDirect = new URL((await a.open(access, lan)).url);
  const aLease = await claims.pop()!;
  const secondDirect = new URL((await b.open(access, lan)).url);
  const bLease = await claims.pop()!;
  assert.equal(firstDirect.origin, `http://${address}:${lan0}`);
  assert.equal(secondDirect.origin, `http://${address}:${lan1}`);
  const secondEndpoint = { host: "127.0.0.1", port: lan1 };
  assert.equal(await browser(firstDirect, endpoint), 200);
  assert.equal(await browser(secondDirect, secondEndpoint), 200);
  assert.equal(
    await browser(secondDirect, secondEndpoint, {
      Authorization: "Bearer " + firstDirect.hash.slice(1),
    }),
    401,
  );
  await Promise.all([a.close(), b.close(), aLease.close(), bLease.close()]);
});

test(
  "web IPC lock prevents a second start from displacing its listener",
  { skip: unix.skip || !flock },
  async (t) => {
    const root = directory(t);
    const env = { DESIGNER_COMPANION_IPC: join(root, "control") };
    chmodSync(root, 0o750);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import { startDesignerCompanionEntry } from ${JSON.stringify(new URL("./companion-entry.ts", import.meta.url).href)};
      await startDesignerCompanionEntry();
      console.log("ready");
    `,
      ],
      { env: { ...process.env, ...env }, cwd: fileURLToPath(new URL("../../", import.meta.url)) },
    );
    const exited = once(child, "exit");
    t.after(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => assert.fail("web IPC fixture exited before readiness")),
    ]);
    const ipc = env.DESIGNER_COMPANION_IPC;
    const before = lstatSync(ipc);
    assert.equal(before.mode & 0o777, 0o660);
    assert.equal(child.kill("SIGSTOP"), true);
    await assert.rejects(startDesignerCompanionEntry(env, root), /lock unavailable/);
    assert.equal(lstatSync(ipc).ino, before.ino);
    child.kill("SIGKILL");
    await exited;
    assert.equal(lstatSync(ipc).ino, before.ino);
    const restart = await startDesignerCompanionEntry(env, root);
    await restart();
  },
);
