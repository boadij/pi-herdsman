import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assigned, lanCertificate, lanInterfaces, privateIPv4 } from "./lan.ts";
import { createDesignerRuntime, createSessionDesigner } from "./runtime.ts";

const address = "192.168.10.2";
const usb = {
  address,
  family: "IPv4" as const,
  internal: false,
  cidr: null,
  netmask: "",
  mac: "02:00:00:00:00:01",
};
const fixture = { en5: [usb] };

test("LAN requires a unique currently assigned RFC1918 IPv4 and keeps the selected interface identity", () => {
  for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.254", address])
    assert.ok(privateIPv4(ip));
  for (const ip of [
    "0.0.0.0",
    "127.0.0.1",
    "100.64.0.1",
    "172.15.0.1",
    "172.32.0.1",
    "169.254.1.1",
    "::1",
    "10.1",
    "localhost",
  ])
    assert.equal(privateIPv4(ip), false);
  const [selected] = lanInterfaces(fixture);
  assert.ok(assigned(selected, fixture));
  for (const interfaces of [
    {},
    { ...fixture, en0: [usb] },
    { en6: [usb] },
    { en5: [{ ...usb, internal: true }] },
    { en5: [{ ...usb, mac: "02:00:00:00:00:02" }] },
  ])
    assert.equal(assigned(selected, interfaces), false);
});

const skip =
  !process.getuid ||
  !spawnSync("openssl", ["req", "-help"], { encoding: "utf8", timeout: 3000 }).stderr?.includes(
    "-addext",
  )
    ? "Needs POSIX storage and OpenSSL req -addext"
    : false;
function temporary(t: TestContext) {
  const agent = realpathSync.native(mkdtempSync(join(tmpdir(), "designer-lan-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  return agent;
}

test(
  "LAN provisioning retries after generator failure without publishing a partial identity",
  { skip },
  (t) => {
    const root = join(temporary(t), "data");
    const load = () => lanCertificate(address, root);
    t.mock.method(childProcess, "spawnSync", () => ({ status: null }), { times: 1 });
    assert.throws(load, /Cannot verify Designer HTTPS identity/);
    assert.deepEqual(readdirSync(root), []);
    const identity = load();
    assert.ok(identity.valid());
    assert.equal(load().fingerprint, identity.fingerprint);
  },
);

test(
  "LAN provisioning rejects invalid generator output and preserves a concurrent identity",
  { skip },
  (t) => {
    const agent = temporary(t);
    const root = join(agent, "data");
    const other = lanCertificate(address, join(agent, "other"));
    t.mock.method(
      childProcess,
      "spawnSync",
      () => ({ status: 0, stdout: Buffer.from(other.cert) }),
      { times: 1 },
    );
    assert.throws(() => lanCertificate(address, root));
    assert.deepEqual(readdirSync(root), []);

    let winner: string | undefined;
    t.mock.method(
      childProcess,
      "spawnSync",
      (file: string, args: string[], options: object) => {
        winner = lanCertificate(address, root).fingerprint;
        return spawnSync(file, args, options);
      },
      { times: 1 },
    );
    assert.throws(() => lanCertificate(address, root));
    assert.ok(winner);
    assert.deepEqual(readdirSync(root), ["designer"]);
    assert.equal(lanCertificate(address, root).fingerprint, winner);
  },
);

test(
  "Designer persists one private identity and rejects redirection, unsafe modes, wrong keys, changed or additional SANs and expiry",
  { skip },
  (t) => {
    const agent = temporary(t);
    const root = join(agent, "data");
    const directory = join(root, "designer");
    const key = join(directory, "key.pem");
    const cert = join(directory, "cert.pem");
    const load = () => lanCertificate(address, root);
    const original = load();
    assert.equal(load().fingerprint, original.fingerprint);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(key).mode & 0o777, 0o600);
    assert.throws(() => lanCertificate("192.168.10.3", root));
    assert.ok(original.valid());
    chmodSync(key, 0o644);
    assert.equal(original.valid(), false);
    assert.throws(load);
    chmodSync(key, 0o600);
    chmodSync(directory, 0o755);
    assert.throws(load);
    chmodSync(directory, 0o700);
    linkSync(key, join(agent, "alias"));
    assert.throws(load);
    rmSync(join(agent, "alias"));
    renameSync(key, key + ".saved");
    symlinkSync(key + ".saved", key);
    assert.throws(load);
    rmSync(key);
    renameSync(key + ".saved", key);
    symlinkSync(root, join(agent, "redirect"));
    assert.throws(() => lanCertificate(address, join(agent, "redirect")));
    const extra = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-key",
        key,
        "-config",
        "/dev/null",
        "-subj",
        "/CN=Designer",
        "-addext",
        "subjectAltName=IP:" + address + ",DNS:example.invalid",
      ],
      { timeout: 3000 },
    );
    assert.equal(extra.status, 0);
    writeFileSync(cert, extra.stdout);
    assert.throws(load);
    writeFileSync(cert, original.cert);
    const wrongKey = lanCertificate(address, join(agent, "other")).key;
    writeFileSync(key, wrongKey);
    assert.throws(load);
    assert.ok(readFileSync(key).equals(wrongKey));
    assert.equal(readFileSync(cert, "utf8"), original.cert);
    writeFileSync(key, original.key);
    assert.equal(load().fingerprint, original.fingerprint);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.timers.tick(91 * 86400000);
    assert.throws(load);
    assert.ok(readFileSync(key).equals(original.key));
    assert.equal(readFileSync(cert, "utf8"), original.cert);
  },
);

test(
  "LAN verifies a browser-observed IP and fingerprint locally before issuing access, then revokes on route or identity change",
  { skip },
  async (t) => {
    const cwd = temporary(t);
    writeFileSync(join(cwd, "app.js"), "script");
    writeFileSync(join(cwd, "app.css"), "style");
    const tls = lanCertificate("127.0.0.1", join(cwd, "data"));
    let live = true;
    const runtime = createDesignerRuntime(cwd, () => ({
      ...tls,
      address: "127.0.0.1",
      valid: () => live,
    }));
    const designer = createSessionDesigner(
      () => "tui",
      runtime,
      () => lanInterfaces(fixture),
    );
    t.after(() => designer.reset());
    const notifications: string[] = [];
    let verify = "";
    let observed = "";
    function visit(url: URL, headers: Record<string, string> = {}) {
      return new Promise<{ status?: number; text: string }>((resolve, reject) => {
        const api = url.pathname === "/api";
        const req = request(
          url,
          {
            ca: tls.cert,
            method: api ? "POST" : "GET",
            headers: {
              origin: url.origin,
              authorization: "Bearer " + url.hash.slice(1),
              "content-type": "application/json",
              ...headers,
            },
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => {
              text += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode, text }));
          },
        );
        req.on("error", reject);
        req.end(
          api
            ? JSON.stringify({ type: "begin", selection: { scope: "project", audience: "agents" } })
            : undefined,
        );
      });
    }
    const ctx = {
      hasUI: true,
      mode: "tui",
      cwd,
      ui: {
        select: async (_: string, choices: string[]) => choices[0],
        notify: (message: string) => notifications.push(message),
        input: async (message: string) => {
          verify = message.match(/https:\/\/[^ ]+/)![0];
          assert.equal(new URL(verify).hash, "");
          assert.ok(message.includes("Expected IP SAN: 127.0.0.1"));
          assert.ok(message.includes("Expected SHA-256: " + tls.fingerprint));
          assert.match((await visit(new URL(verify))).text, /locked/);
          for (const path of ["/", "/api", "/app.js"])
            assert.equal((await visit(new URL(path, verify))).status, 401);
          return observed;
        },
      },
      sessionManager: { getSessionId: () => "first" },
      isProjectTrusted: () => true,
    } as unknown as ExtensionContext;
    await designer.reset(ctx);
    await assert.rejects(designer.show({ ...ctx, mode: "rpc" }, "lan"), /local Pi TUI/);
    for (const answer of ["", "127.0.0.1 wrong", "127.0.0.2 " + tls.fingerprint]) {
      observed = answer;
      await assert.rejects(designer.show(ctx, "lan"), /not confirmed/);
      await assert.rejects(visit(new URL(verify)));
      assert.equal(notifications.length, 0);
    }
    observed = "127.0.0.1 " + tls.fingerprint;
    const launch = async () => {
      await designer.show(ctx, "lan");
      const notice = notifications.pop()!;
      assert.ok(notice.includes(tls.fingerprint));
      const api = new URL(notice.split("\n").at(-1)!);
      assert.equal(api.origin, new URL(verify).origin);
      api.pathname = "/api";
      return api;
    };
    const api = await launch();
    assert.equal((await visit(api, { host: "127.0.0.1:1" })).status, 403);
    assert.equal((await visit(api, { origin: "http://" + api.host })).status, 403);
    assert.equal((await visit(api, { authorization: "Bearer wrong" })).status, 401);
    assert.ok(JSON.parse((await visit(api)).text).draftId);
    const renewed = await launch();
    assert.equal((await visit(api)).status, 401);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.timers.tick(30 * 60_000);
    assert.equal((await visit(renewed)).status, 401);
    const current = await launch();
    live = false;
    await assert.rejects(visit(current));
    live = true;
    await assert.rejects(visit(current));
    const last = await launch();
    await designer.show(ctx);
    await assert.rejects(visit(last));
    const shutdown = await launch();
    await designer.reset();
    await assert.rejects(visit(shutdown));
  },
);
