import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { preparePiAuth } from "../scripts/live-smoke-pi.ts";
import { exactSmokeSelector, installedPi, launchAppLead } from "./core-app-lead.ts";

test("live auth checks twice only when it needs the source auth.json link", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "core-pi-auth-test-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(root, { recursive: true });
  });
  process.env.PI_CODING_AGENT_DIR = join(root, "source");
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  const source = join(root, "source", "auth.json");
  const link = join(root, "auth.json");
  writeFileSync(source, "{}", { mode: 0o600 });
  let calls = 0;
  assert.equal(
    await preparePiAuth(link, "provider/model:high", async (args) => {
      assert.deepEqual(args, ["auth", "check", "--model", "provider/model:high", "--no-refresh"]);
      if (++calls === 1) throw new Error("not available in clean environment");
      assert.equal(readlinkSync(link), source);
    }),
    "auth.json symlink",
  );
  assert.equal(calls, 2);
});

test(
  "requires the active native macOS Pi installation, not a wrapper or another version",
  { skip: process.platform !== "darwin" },
  (t) => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), "core-pi-test-"));
    t.after(() => rmSync(home, { recursive: true }));
    const base = join(home, ".local/share/pi");
    const version = join(base, "versions/1.8.0");
    mkdirSync(version, { recursive: true });
    const pi = join(version, "pi");
    const current = join(base, "current");
    const uid = lstatSync(home).uid;
    writeFileSync(pi, "#!/bin/sh\n", { mode: 0o700 });
    symlinkSync(version, current);
    assert.throws(() => installedPi(home, uid));
    const header = Buffer.alloc(16);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(process.arch === "arm64" ? 0x0100000c : 0x01000007, 4);
    header.writeUInt32LE(2, 12);
    writeFileSync(pi, header);
    assert.equal(installedPi(home, uid), pi);
    rmSync(current);
    symlinkSync(home, current);
    writeFileSync(join(home, "pi"), header, { mode: 0o700 });
    assert.throws(() => installedPi(home, uid));
  },
);

test("requires a qualified model ID and explicit supported thinking level", () => {
  assert.deepEqual(exactSmokeSelector("provider/group/model:medium"), {
    provider: "provider",
    model: "group/model:medium",
  });
  for (const selector of [
    "model:medium",
    "provider/model",
    "provider/*:high",
    "provider/model:bogus",
  ])
    assert.throws(() => exactSmokeSelector(selector));
});

const endpoint = "/private/tmp/synthetic/core.sock";
const selected = {
  pi: "/synthetic/pi",
  helper: "/synthetic/helper",
  extension: "/synthetic/index.js",
  provider: "synthetic",
  model: "exact-model",
};
const core = { id: "abcd".repeat(8) };
const version = "0.1.23";

test("refuses an unpinned handshake before allocating state or asking for a launch", async () => {
  for (const status of [
    { version, core, pid: 99 },
    { version, core: { id: "dcba".repeat(8) }, pid: 42 },
    { version: "0.1.24", core, pid: 42 },
  ]) {
    const methods: string[] = [];
    await assert.rejects(
      launchAppLead(
        "42:17",
        async (line) => {
          const { id, method } = JSON.parse(line);
          methods.push(method);
          const result = id === 1 ? { generation: 1, version, core } : status;
          return JSON.stringify({ jsonrpc: "2.0", id, result });
        },
        endpoint,
        selected,
        () => assert.fail("staged"),
        async () => assert.fail("prepared"),
      ),
      /handshake refused/,
    );
    assert.deepEqual(methods, ["hello", "server.status"]);
  }
});

test(
  "launches once with only fresh exclusive state, exact Pi selectors and Core identity",
  { skip: process.platform !== "darwin" },
  async () => {
    for (const outcome of ["ready", "lost", "auth failure"]) {
      const methods: string[] = [];
      let lane: string | undefined;
      let name: string | undefined;
      const promise = launchAppLead(
        "42:17",
        async (line) => {
          const { id, method, params } = JSON.parse(line);
          methods.push(method);
          let result;
          if (id === 1) result = { generation: 1, version, core };
          else if (id === 2) result = { version, core, pid: 42 };
          else {
            assert.ok(lane && name);
            assert.deepEqual(readdirSync(lane).sort(), [
              "home",
              "profile",
              "sessions",
              "tmp",
              "work",
            ]);
            for (const dir of readdirSync(lane)) {
              assert.equal(lstatSync(join(lane, dir)).mode & 0o777, 0o700);
              assert.deepEqual(readdirSync(join(lane, dir)), []);
            }
            assert.equal(lstatSync(lane).mode & 0o777, 0o700);
            assert.deepEqual(params, {
              argv: [
                selected.helper,
                "clean-pi-lead",
                selected.pi,
                "--agent-dir",
                join(lane, "profile"),
                "--session-dir",
                join(lane, "sessions"),
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-context-files",
                "--no-mcp",
                "--extension",
                selected.extension,
                "--provider",
                selected.provider,
                "--model",
                selected.model,
                "--no-tools",
                "--tools",
                "+delegate_agent",
              ],
              cwd: join(lane, "work"),
              name,
              no_parent: true,
              no_notify: true,
              keep: true,
              rm: false,
              wait: false,
              labels: { "herdr.space": name, "herdr.tab": name },
              env: {
                HOME: join(lane, "home"),
                TMPDIR: join(lane, "tmp"),
                PI_OFFLINE: "1",
                PI_CODING_AGENT_DIR: join(lane, "profile"),
                PI_CODING_AGENT_SESSION_DIR: join(lane, "sessions"),
                PI_HERDSMAN_CORE_A3: "1",
                PI_HERDSMAN_CORE_A3_ID: core.id,
                PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
                PI_HERDSMAN_CORE_A3_PI: selected.pi,
              },
            });
            if (outcome === "lost") throw new Error("synthetic lost launch reply");
            result = { ...params, address: "t1", parent: null, created_ms: 123 };
          }
          return JSON.stringify({ jsonrpc: "2.0", id, result });
        },
        endpoint,
        selected,
        (path, label) => {
          lane = path;
          name = label;
        },
        async (cwd) => {
          if (outcome === "auth failure") {
            lane = join(cwd, "..");
            throw new Error("synthetic auth failure");
          }
        },
      );
      try {
        if (outcome === "auth failure") {
          await assert.rejects(promise, /synthetic auth failure/);
          assert.equal(name, undefined);
          assert.deepEqual(methods, ["hello", "server.status"]);
        } else {
          if (outcome === "lost") await assert.rejects(promise, /synthetic lost launch reply/);
          else assert.equal(await promise, "t1");
          assert.deepEqual(methods, ["hello", "server.status", "terminal.run"]);
        }
      } finally {
        if (lane) rmSync(lane, { recursive: true });
      }
    }
  },
);
