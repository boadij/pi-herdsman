import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startDesignerServer } from "./server.ts";

async function fixture(t: TestContext, operation: (input: unknown) => unknown) {
  const assetDirectory = mkdtempSync(join(tmpdir(), "designer-"));
  t.after(() => rmSync(assetDirectory, { recursive: true, force: true }));
  writeFileSync(join(assetDirectory, "app.js"), "script");
  writeFileSync(join(assetDirectory, "app.css"), "style");
  let authorized = true;
  const server = await startDesignerServer({
    assetDirectory,
    operation,
    isAuthorized: () => authorized,
  });
  t.after(server.close);
  const url = new URL(await server.launchUrl());
  return {
    server,
    url,
    revoke: () => {
      authorized = false;
    },
  };
}

async function post(
  url: URL,
  headers: Record<string, string | undefined> = {},
  body = "{}",
  path = "/api",
) {
  return new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const req = request(
      url.origin,
      {
        method: "POST",
        path,
        headers: {
          origin: url.origin,
          authorization: "Bearer " + url.hash.slice(1),
          "content-type": "application/json",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    for (const [name, value] of Object.entries(headers)) {
      if (!value) req.removeHeader(name);
    }
    req.end(body);
  });
}

test("Designer serves only its fixed shell and assets without credentials", async (t) => {
  const { url } = await fixture(t, () => assert.fail());
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.hash, /^#[\w-]{43}$/);
  const root = await fetch(url.origin);
  assert.match(root.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const html = await root.text();
  assert.ok(!html.includes(url.hash.slice(1)));
  for (const part of ['id="app"', "/app.js", "/app.css"]) assert.ok(html.includes(part));
  assert.equal(await (await fetch(url.origin + "/app.js")).text(), "script");
  assert.equal(await (await fetch(url.origin + "/app.css")).text(), "style");
  for (const path of ["/api", "/app.js?path=other", "/other", "//other"]) {
    assert.equal((await fetch(url.origin + path, { redirect: "error" })).status, 404);
  }
});

test("Designer rejects invalid endpoints, credentials and bodies before dispatch", async (t) => {
  const calls: unknown[] = [];
  const { url } = await fixture(t, (input) => {
    calls.push(input);
    return { selected: input };
  });
  for (const headers of [
    { host: "other.invalid" },
    { origin: "" },
    { origin: "null" },
    { origin: "https://other.invalid" },
  ]) {
    assert.equal((await post(url, headers)).status, 403);
  }
  assert.equal((await post(url, { authorization: "" })).status, 401);
  assert.equal((await post(url, { authorization: "Bearer " + "x".repeat(43) })).status, 401);
  assert.equal((await post(url, {}, "{}", "/api?path=other")).status, 404);
  assert.equal((await post(url, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(url, {}, "{")).status, 400);
  // Exercise header rejection without racing the server's connection close on upload.
  const oversized = 1024 * 1024 + 1;
  assert.equal((await post(url, { "content-length": String(oversized) }, "")).status, 413);
  assert.deepEqual(calls, []);
  const input = { name: "reviewer" };
  const result = await post(url, {}, JSON.stringify(input));
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), { selected: input });
  assert.deepEqual(calls, [input]);
});

test("Designer expires and replaces links, sanitizes errors and revokes live access", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { url, server, revoke } = await fixture(t, (input) => {
    if (input === false) throw new Error("sensitive details");
    revoke();
    return "private result";
  });
  const replacement = new URL(await server.launchUrl());
  assert.equal((await post(url)).status, 401);
  t.mock.timers.tick(30 * 60_000);
  assert.equal((await post(replacement)).status, 401);
  const fresh = new URL(await server.launchUrl());
  const error = await post(fresh, {}, "false");
  assert.equal(error.status, 500);
  assert.doesNotMatch(error.text, /sensitive/);
  const denied = await post(fresh);
  assert.equal(denied.status, 401);
  assert.doesNotMatch(denied.text, /private/);
  await assert.rejects(server.launchUrl(), /unavailable/);
  await server.close();
  await assert.rejects(post(fresh));
});

test("companion rotation cannot extend or revive a lease across clock rollback", async (t) => {
  const assetDirectory = mkdtempSync(join(tmpdir(), "designer-expiry-"));
  t.after(() => rmSync(assetDirectory, { recursive: true, force: true }));
  writeFileSync(join(assetDirectory, "app.js"), "");
  writeFileSync(join(assetDirectory, "app.css"), "");
  const wall = Date.now();
  const elapsed = performance.now();
  const clock = t.mock.method(Date, "now", () => wall);
  const monotonic = t.mock.method(performance, "now", () => elapsed);
  let revoked = 0;
  const server = await startDesignerServer({
    assetDirectory,
    companion: { listen: { host: "127.0.0.1", port: 0 }, origin: "http://designer.invalid" },
    isAuthorized: () => true,
    onRevoked: () => {
      revoked++;
    },
    operation: () => assert.fail(),
  });
  t.after(server.close);
  const first = new URL(await server.launchUrl());
  clock.mock.mockImplementation(() => wall + 29 * 60_000);
  const rotated = new URL(await server.launchUrl());
  assert.notEqual(rotated.hash, first.hash);
  clock.mock.mockImplementation(() => wall - 60_000);
  monotonic.mock.mockImplementation(() => elapsed + 30 * 60_000);
  await assert.rejects(server.launchUrl(), /unavailable/);
  clock.mock.mockImplementation(() => wall);
  monotonic.mock.mockImplementation(() => elapsed);
  await assert.rejects(server.launchUrl(), /unavailable/);
  assert.equal(revoked, 1);
});
