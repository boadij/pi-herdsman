import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  attentionTraceLaunchEnv,
  startAttentionScan,
  traceAttention,
} from "./attention-diagnostics.ts";

const selector = "PI_HERDSMAN_ATTENTION_TRACE_OWNER";
const state = {
  ownerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  activeRequestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  arbitraryContent: "must not be serialized",
};

test("attention trace is exact opt-in, private, coalesced, and reserves space for boundaries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-attention-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSelector = process.env[selector];
  process.env.PI_CODING_AGENT_DIR = root;
  process.env[selector] = "1";
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSelector === undefined) delete process.env[selector];
    else process.env[selector] = previousSelector;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const activity = () =>
    traceAttention(state, {
      event: "activity",
      outcome: "published",
      activityAt: now,
      assistant: true,
    });
  const directory = join(root, "pi-herdsman", "attention-traces");
  activity();
  assert.deepEqual(attentionTraceLaunchEnv(state.ownerSessionId), []);
  assert.equal(existsSync(directory), false);
  process.env[selector] = state.ownerSessionId;
  assert.deepEqual(attentionTraceLaunchEnv(state.ownerSessionId), [
    selector + "=" + state.ownerSessionId,
  ]);
  activity();
  const files = readdirSync(directory);
  assert.equal(files.length, 1);
  const path = join(directory, files[0]!);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
  const records = () => readFileSync(path, "utf8").trim().split("\n");
  assert.equal(records().length, 1, "readable before the emitting process exits");
  for (let i = 0; i < 10; i++) activity();
  assert.equal(records().length, 1);
  for (let i = 0; i < 300; i++) {
    now += 30_000;
    activity();
    traceAttention(state, { event: "scan", outcome: "not_stale" });
  }
  assert.equal(records().length, 256);
  for (let i = 0; i < 300; i++) {
    traceAttention(state, { event: "interrupt", outcome: "accepted", attemptId: state.runId });
  }
  assert.equal(records().length, 512);
  for (let i = 0; i < 140; i++) startAttentionScan(state.ownerSessionId)?.finish("inventory_error");
  const scans = records()
    .slice(512)
    .map((line) => JSON.parse(line));
  assert.equal(scans.length, 256);
  for (let i = 0; i < scans.length; i += 2) {
    assert.equal(scans[i].outcome, "start");
    assert.equal(scans[i + 1].outcome, "inventory_error");
    assert.equal(scans[i].scanId, scans[i + 1].scanId);
    assert.equal(scans[i].runId, null);
  }
  assert.ok(statSync(path).size <= 384 * 1024);
  assert.doesNotMatch(readFileSync(path, "utf8"), /must not be serialized/);
});
