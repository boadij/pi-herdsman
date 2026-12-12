import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { decide, finishMacAgentResponse } from "./smoke-faux.mjs";
import { macCandidate, matchesMacStartup } from "./mac-smoke-process.mjs";
import { macAssignment } from "./smoke.mjs";

test("nested Scout requires one accepted assignment from its own delegating session", () => {
  const label = "smoke-core-scout";
  const data = {
    owner_session_id: "implementer",
    agent: label,
    session_id: "scout",
    request_id: "request",
  };
  const call = { type: "toolCall", id: "call", name: "delegate_agent", arguments: { label } };
  const entries = [
    { type: "message", message: { role: "assistant", content: [call] } },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "delegate_agent",
        toolCallId: "call",
        isError: false,
        content: "Session: scout\nRequest: request",
      },
    },
  ];
  const receipt = { type: "custom", customType: "pi-herdsman-agent-accepted-assignment", data };
  assert.equal(macAssignment([...entries, receipt], "implementer", label), data);
  assert.equal(macAssignment([...entries, receipt], "root", label), undefined);
  for (const [extra, reason] of [
    [[], "receipt_missing"],
    [[receipt, receipt], "receipt_ambiguous"],
    [[{ ...receipt, data: { ...data, request_id: "other" } }], "receipt_mismatch"],
  ]) {
    const trace = new Set();
    assert.equal(macAssignment([...entries, ...extra], "implementer", label, trace), undefined);
    assert.deepEqual([...trace], [reason]);
  }
});

test("only final macOS Agent answers wait for their own live observation or abort", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mac-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const waiting = decide("herdr-tui", {
    messages: [
      { role: "user", content: "SMOKE_CORE_IMPLEMENTER: delegate one scout." },
      ...["notify_owner", "delegate_agent"].flatMap((name) => [
        { role: "assistant", content: [{ type: "toolCall", id: name, name }] },
        { role: "toolResult", toolName: name, toolCallId: name, content: "accepted" },
      ]),
    ],
  });
  assert.equal(waiting.stopReason, "stop");
  assert.equal(await finishMacAgentResponse(dir, waiting, AbortSignal.abort()), waiting);
  const tool = { stopReason: "toolUse" };
  assert.equal(await finishMacAgentResponse(dir, tool), tool);
  const answer = { stopReason: "stop" };
  const controller = new AbortController();
  const aborted = finishMacAgentResponse(dir, answer, controller.signal);
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  await writeFile(join(dir, `mac-agent-${process.pid + 1}-observed`), "observed");
  const completion = finishMacAgentResponse(dir, answer);
  assert.equal(await Promise.race([completion, delay(50, "pending")]), "pending");
  await writeFile(join(dir, `mac-agent-${process.pid}-observed`), "observed");
  assert.equal(await completion, answer);
});

test("only a unique foreground Pi without external arguments can use startup proof", () => {
  const proc = { pid: 23, name: "node" };
  const trace = new Set();
  const candidate = (...rows) =>
    macCandidate({ pane_id: "pane", foreground_processes: rows }, "pane", trace);
  assert.equal(candidate(proc), proc);
  for (const extra of [{ argv: [] }, { cmdline: "other" }, { pid: 0 }, { name: "shell" }])
    assert.equal(candidate({ ...proc, ...extra }), undefined);
  assert.equal(candidate(proc, { ...proc, pid: 24 }), undefined);
  assert.equal(candidate({ ...proc, argv: ["private"], cmdline: "private" }), undefined);
  assert.deepEqual(
    [...trace],
    [
      "argv_only",
      "cmdline_only",
      "foreground_invalid_pid",
      "foreground_missing",
      "foreground_ambiguous",
      "argv_and_cmdline",
    ],
  );
});

test("startup joins only the exact generation, launch, receipt and installed readiness", () => {
  const build = { version: "1", sha256: "a".repeat(64) };
  const launch = {
    runId: "launch",
    paneId: "pane",
    ownerSessionId: "owner",
    agentLabel: "agent",
    workspaceId: "workspace",
  };
  const witness = {
    ...launch,
    smokeRun: "fresh",
    piSessionId: "child",
    piSessionFile: "/session",
    pid: 23,
    instance: ["present", "1:0", "501", ""].join("\0"),
    sha256: build.sha256,
  };
  const state = {
    ...launch,
    version: 5,
    build,
    piSessionId: "child",
    piSessionFile: "/session",
    agentDefinition: "scout",
    completedRequestId: "request",
  };
  const ready = { ...launch, version: 5, build, status: "ready" };
  const receipt = {
    version: 1,
    action: "delegate",
    agent: "agent",
    definition: "scout",
    owner_session_id: "owner",
    session_id: "child",
    session_path: "/session",
    request_id: "request",
  };
  const pane = { paneId: "pane", pid: 23 };
  const agents = [{ pane_id: "pane", agent_session: { kind: "path", value: "/session" } }];
  const live = {
    kind: "present",
    birth: "1:0",
    uid: 501,
    execution: { exe: "/node", argv: ["pi", "", ""] },
  };
  const evidence = {
    agents,
    live,
    node: "/node",
    uid: 501,
    managed: true,
    witness,
    state,
    ready,
    receipt,
    pane,
    build,
    smokeRun: "fresh",
  };
  assert.equal(matchesMacStartup(evidence), true);
  for (const [reason, change] of [
    ["generation_unavailable", { witness: { ...witness, instance: "invalid" } }],
    ["generation_mismatch", { live: { ...live, birth: "2:0" } }],
    ["execution_unknown", { live: { kind: "unknown" } }],
    ["execution_gone", { live: { kind: "gone" } }],
    ["generation_only", { live: { ...live, execution: undefined } }],
    ["executable", { node: "/private" }],
    ["argv_title", { live: { ...live, execution: { exe: "/node", argv: ["private"] } } }],
    ["argv_tail", { live: { ...live, execution: { exe: "/node", argv: ["pi", "private"] } } }],
    ["agent_session", { agents: [] }],
    ["assignment_session", { receipt: { ...receipt, session_path: "/private" } }],
    ["readiness", { ready: { ...ready, status: "failed" } }],
    ["installed_build", { ready: { ...ready, build: {} } }],
  ]) {
    const trace = new Set();
    assert.equal(matchesMacStartup({ ...evidence, ...change, trace }), false);
    assert.deepEqual([...trace], [reason]);
  }
  for (const [part, field, wrong] of [
    ["live", "uid", 502],
    ["pane", "pid", 24],
    ["pane", "paneId", "other"],
    ["witness", "smokeRun", "old"],
    ["witness", "runId", "old"],
    ["witness", "piSessionId", "other"],
    ["receipt", "request_id", "other"],
    ["ready", "build", { ...build, sha256: "b".repeat(64) }],
  ]) {
    assert.equal(
      matchesMacStartup({ ...evidence, [part]: { ...evidence[part], [field]: wrong } }),
      false,
      field,
    );
  }
  for (const part of ["witness", "receipt", "state", "ready", "pane"]) {
    assert.equal(matchesMacStartup({ ...evidence, [part]: undefined }), false, part);
  }
  const root = { ...evidence, managed: false, witness: { ...witness, runId: undefined } };
  assert.equal(matchesMacStartup(root), true);
  for (const subject of [root, evidence]) {
    for (const agentsList of [
      [],
      [...agents, ...agents],
      [{ ...agents[0], pane_id: "other" }],
      [{ ...agents[0], agent_session: { kind: "path", value: "/other" } }],
    ])
      assert.equal(matchesMacStartup({ ...subject, agents: agentsList }), false);
    for (const mismatch of [{ sha256: "wrong" }, { instance: "invalid" }, { smokeRun: "stale" }])
      assert.equal(
        matchesMacStartup({ ...subject, witness: { ...subject.witness, ...mismatch } }),
        false,
      );
    for (const execution of [
      undefined,
      { exe: "/other", argv: ["pi"] },
      { exe: "/node", argv: ["pi", "other"] },
    ])
      assert.equal(matchesMacStartup({ ...subject, live: { ...live, execution } }), false);
  }
});
