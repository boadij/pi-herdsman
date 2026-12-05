import assert from "node:assert/strict";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { launchAppLead } from "./core-app-lead.ts";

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
    for (const loseReply of [false, true]) {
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
                PI_CODING_AGENT_DIR: join(lane, "profile"),
                PI_CODING_AGENT_SESSION_DIR: join(lane, "sessions"),
                PI_HERDSMAN_CORE_A3: "1",
                PI_HERDSMAN_CORE_A3_ID: core.id,
                PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
                PI_HERDSMAN_CORE_A3_PI: selected.pi,
              },
            });
            if (loseReply) throw new Error("synthetic lost launch reply");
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
      );
      try {
        if (loseReply) await assert.rejects(promise, /synthetic lost launch reply/);
        else assert.equal(await promise, "t1");
        assert.deepEqual(methods, ["hello", "server.status", "terminal.run"]);
      } finally {
        if (lane) rmSync(lane, { recursive: true });
      }
    }
  },
);
