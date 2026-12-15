import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { getEventListeners } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isRuntimeBuild, runtimeBuild, sameRuntimeBuild } from "./compatibility.ts";
import {
  controlMarker,
  claimAgentMailbox,
  MailboxClaimOccupiedError,
  parseControlMarker,
  readRequest,
  readUnacknowledgedRequest,
  readAsk,
  readOwnerMessages,
  readPendingAsk,
  readResult,
  readAgentState,
  listAgentStates,
  listAgentStateIssues,
  removeAgentMailbox,
  removeResult,
  removeAsk,
  removeOwnerMessage,
  resetAgentMailbox,
  unacknowledgedRequestExists,
  observeMailbox,
  observeNewAgentStates,
  writeResult,
  waitForState,
  waitForStartupOutcome,
  writeAgentStartupOutcome,
  readAgentStartupOutcome,
  writeRequest,
  writeAsk,
  writeOwnerMessage,
  writeAgentState,
  writeAgentBootstrap,
  readAgentBootstrap,
  agentMailboxPath,
  type RequestRecord,
  type AskRecord,
  type OwnerMessageRecord,
  type ManagedAgentState,
  type ResultRecord,
} from "./mailbox.ts";
import { chooseLabel } from "./core.ts";
import { herdsmanDataRoot } from "./storage.ts";
import { acquireProcessLock } from "./lock.ts";

function assertPosixMode(path: string, expected: number): void {
  const actual = statSync(path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(actual, expected);
}

const state: ManagedAgentState = {
  version: 5,
  build: { version: "0.18.0-pr.149.gabc123", sha256: "a".repeat(64) },
  runId: "11111111-1111-4111-8111-111111111111",
  ownerSessionId: "22222222-2222-4222-8222-222222222222",
  workspaceId: "w",
  agentLabel: "agent",
  paneId: "p",
  piSessionId: "33333333-3333-4333-8333-333333333333",
  cwd: "/tmp",
  updatedAt: Date.now(),
};
test("managed state accepts paired optional launch identity only", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "herdsman-launch-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.json");
  writeAgentState(path, state);
  assert.equal(readAgentState(path)?.terminalId, undefined);
  writeAgentState(path, {
    ...state,
    terminalId: "terminal-1",
    launchShellPid: 123,
  });
  assert.equal(readAgentState(path)?.launchShellPid, 123);
  for (const invalid of [
    { ...state, terminalId: "terminal-1" },
    { ...state, launchShellPid: 123 },
    { ...state, terminalId: "  ", launchShellPid: 123 },
    { ...state, terminalId: "terminal-1", launchShellPid: 0 },
    { ...state, terminalId: "terminal-1", launchShellPid: -1 },
    { ...state, terminalId: "terminal-1", launchShellPid: 1.5 },
    { ...state, terminalId: "t".repeat(513), launchShellPid: 123 },
  ])
    assert.throws(() => writeAgentState(path, invalid));
});

test("startup outcome is strict, transient, and independently awaited", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "herdsman-startup-"));
  try {
    const ready = {
      version: 5 as const,
      build: state.build!,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "ready" as const,
    };
    writeAgentState(directory, state);
    await assert.rejects(waitForStartupOutcome(directory, { timeoutMs: 5 }), {
      name: "TimeoutError",
    });
    const signal = AbortSignal.abort();
    await assert.rejects(waitForStartupOutcome(directory, { timeoutMs: 100, signal }), {
      name: "AbortError",
    });
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const controller = new AbortController();
    const pending = waitForStartupOutcome(directory, {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    t.mock.timers.tick(6_000);
    assert.equal(await Promise.race([pending, "waiting"]), "waiting");
    writeAgentStartupOutcome(directory, ready);
    t.mock.timers.tick(250);
    assert.deepEqual(await pending, ready);
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    assert.throws(() =>
      writeAgentStartupOutcome(directory, {
        ...ready,
        error: "unexpected",
      } as never),
    );
    assert.throws(() =>
      writeAgentStartupOutcome(directory, {
        ...ready,
        status: "failed",
        error: "x".repeat(257),
        stage: "metadata",
      }),
    );
    assert.throws(() =>
      writeAgentStartupOutcome(directory, {
        ...ready,
        status: "failed",
        error: "failed",
        stage: "custom-validator",
      } as never),
    );
    writeAgentStartupOutcome(directory, {
      ...ready,
      status: "failed",
      error: "failed",
      stage: "metadata",
    });
    assert.deepEqual(readAgentStartupOutcome(directory), {
      ...ready,
      status: "failed",
      error: "failed",
      stage: "metadata",
    });
    writeFileSync(join(directory, "startup.json"), "{");
    await assert.rejects(waitForStartupOutcome(directory, { timeoutMs: 100 }), SyntaxError);
    resetAgentMailbox(directory);
    assert.equal(readAgentStartupOutcome(directory), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("startup readers refuse mismatched terminal evidence without changing the wire format", (t) => {
  const path = mkdtempSync(join(tmpdir(), "herdsman-terminal-scope-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const freshScope = "core-" + "a".repeat(32) + "-" + state.ownerSessionId;
  const ready = {
    version: 5 as const,
    build: state.build!,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: freshScope,
    paneId: "t2",
    agentLabel: state.agentLabel,
    status: "ready" as const,
    execution: { opaque: true },
  };
  writeAgentStartupOutcome(path, ready);
  assert.deepEqual(readAgentStartupOutcome(path), ready);
  for (const invalid of [
    { ...ready, workspaceId: state.workspaceId },
    { ...ready, execution: undefined },
    { ...ready, execution: null },
  ]) {
    writeFileSync(join(path, "startup.json"), JSON.stringify(invalid), { mode: 0o600 });
    assert.throws(() => readAgentStartupOutcome(path), /Invalid startup outcome/);
  }
  writeFileSync(
    join(path, "startup.json"),
    JSON.stringify({ ...ready, workspaceId: "core-invalid-server-t1" }),
  );
  assert.throws(() => readAgentStartupOutcome(path), /Invalid fresh terminal root scope/);
  writeFileSync(
    join(path, "startup.json"),
    JSON.stringify({ ...ready, execution: undefined, core: {} }),
  );
  assert.throws(() => readAgentStartupOutcome(path), /Unknown mailbox field/);
  const freshState = {
    ...state,
    workspaceId: freshScope,
    rootSessionId: state.ownerSessionId,
    paneId: "t2",
  };
  writeAgentState(path, freshState);
  writeFileSync(
    join(path, "state.json"),
    JSON.stringify({ ...freshState, rootSessionId: state.piSessionId }),
  );
  assert.throws(() => readAgentState(path), /Invalid fresh terminal root scope/);
  writeFileSync(
    join(path, "state.json"),
    JSON.stringify({
      ...freshState,
      terminalId: "legacy-terminal",
      launchShellPid: 123,
    }),
    { mode: 0o600 },
  );
  assert.throws(() => readAgentState(path), /cannot carry legacy launch identity/);
});

test("V5 markers require canonical UUIDs and never contain task text", () => {
  const id = "44444444-4444-4444-8444-444444444444";
  assert.equal(controlMarker(id), `__PI_HERDSMAN_AGENT_V5__:${id}`);
  assert.equal(parseControlMarker(controlMarker(id)), id);
  assert.equal(parseControlMarker(`__PI_HERDSMAN_WORKER_V3__:${id}`), undefined);
  assert.equal(parseControlMarker(`${controlMarker(id)} task`), undefined);
  assert.equal(parseControlMarker("__PI_HERDSMAN_AGENT_V5__:bad"), undefined);
  assert.equal(parseControlMarker("__PI_HERDSMAN_AGENT_V5__:"), undefined);
});
test("mailbox observer reconciles an atomically published relevant file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "herdsman-observe-"));
  let reconciliations = 0;
  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const observed = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const stop = observeMailbox(
    directory,
    (filename) => filename === "request.json",
    () => {
      reconciliations++;
      finish();
    },
    fail,
  );
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    writeFileSync(join(directory, "request.tmp"), "durable");
    renameSync(join(directory, "request.tmp"), join(directory, "request.json"));
    await observed;
    assert.equal(reconciliations, 1);
  } finally {
    stop();
    clearTimeout(keepAlive);
    rmSync(directory, { recursive: true, force: true });
  }
});
const fakeClock = (t: { mock: { timers: any } }) =>
  t.mock.timers.enable({ apis: ["setInterval", "setImmediate"] });
test("new-agent observer reports a state.json published later, once, and ignores earlier ones", (t) => {
  fakeClock(t);
  const early = agentMailboxPath("w-observe", `early-${randomUUID()}`);
  const late = agentMailboxPath("w-observe", `late-${randomUUID()}`);
  const after = agentMailboxPath("w-observe", `after-${randomUUID()}`);
  t.after(() => {
    for (const path of [early, late, after]) rmSync(path, { recursive: true, force: true });
  });
  writeAgentState(early, { ...state, workspaceId: "w-observe" });
  let reports = 0;
  const errors: unknown[] = [];
  const stop = observeNewAgentStates(
    () => reports++,
    (error) => errors.push(error),
  );
  t.after(stop);
  t.mock.timers.tick(1_000);
  assert.equal(reports, 0, "a pre-existing state.json must not be reported");
  writeAgentState(late, { ...state, workspaceId: "w-observe" });
  t.mock.timers.tick(1_000);
  assert.equal(reports, 1, "a new state.json is reported");
  t.mock.timers.tick(3_000);
  assert.equal(reports, 1, "the same state.json is reported once");
  stop();
  writeAgentState(after, { ...state, workspaceId: "w-observe" });
  t.mock.timers.tick(3_000);
  assert.equal(reports, 1, "a stopped observer must not report");
  assert.deepEqual(errors, []);
});
test("new-agent observer reports the first mailbox ever created when the root is absent", (t) => {
  fakeClock(t);
  const first = agentMailboxPath("w-observe-first", `first-${randomUUID()}`);
  rmSync(dirname(first), { recursive: true, force: true });
  t.after(() => rmSync(first, { recursive: true, force: true }));
  let reports = 0;
  const errors: unknown[] = [];
  const stop = observeNewAgentStates(
    () => reports++,
    (error) => errors.push(error),
  );
  t.after(stop);
  t.mock.timers.tick(1_000);
  assert.equal(reports, 0);
  writeAgentState(first, { ...state, workspaceId: "w-observe-first" });
  t.mock.timers.tick(1_000);
  assert.equal(reports, 1);
  assert.deepEqual(errors, [], "an absent root is not an error");
});
test("new-agent observer reports an unreadable mailbox root instead of throwing", (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0)
    return t.skip("POSIX permission bits are not enforced here");
  fakeClock(t);
  const probe = agentMailboxPath("w-observe-denied", `d-${randomUUID()}`);
  writeAgentState(probe, { ...state, workspaceId: "w-observe-denied" });
  const rootDirectory = dirname(probe);
  let reports = 0;
  const errors: NodeJS.ErrnoException[] = [];
  const stop = observeNewAgentStates(
    () => reports++,
    (error) => errors.push(error as NodeJS.ErrnoException),
  );
  t.after(() => {
    chmodSync(rootDirectory, 0o700);
    stop();
    rmSync(probe, { recursive: true, force: true });
  });
  chmodSync(rootDirectory, 0o000);
  assert.doesNotThrow(() => t.mock.timers.tick(1_000));
  assert.ok(errors.length >= 1);
  assert.match(String(errors[0]!.code), /EACCES|EPERM/);
  assert.equal(reports, 0);
});
test("runtime build identity includes exact executable bytes", (t) => {
  const path = join(tmpdir(), `herdsman-build-${randomUUID()}.js`);
  t.after(() => rmSync(path, { force: true }));
  writeFileSync(path, "export default 1;\n");
  const first = runtimeBuild("0.0.0-pr.149.gabc123", path);
  const same = runtimeBuild("0.0.0-pr.149.gabc123", path);
  writeFileSync(path, "export default 2;\n");
  const changed = runtimeBuild("0.0.0-pr.149.gabc123", path);
  assert.equal(sameRuntimeBuild(first, same), true);
  assert.equal(sameRuntimeBuild(first, changed), false);
  assert.equal(isRuntimeBuild(first), true);
  assert.equal(isRuntimeBuild({ ...first, extra: true }), false);
});
test("live mailbox build evidence is optional to read but required to write", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const requestId = "44444444-4444-4444-8444-444444444444";
  writeAgentState(path, state);
  assert.deepEqual(readAgentState(path), state);
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "work",
    createdAt: Date.now(),
  };
  writeRequest(path, request);
  assert.deepEqual(readRequest(path, requestId), request);

  const legacyState = { ...state };
  delete legacyState.build;
  writeFileSync(join(path, "state.json"), JSON.stringify(legacyState));
  assert.deepEqual(readAgentState(path), legacyState);
  const legacyRequest = { ...request };
  delete legacyRequest.build;
  writeFileSync(join(path, `request-${requestId}.json`), JSON.stringify(legacyRequest));
  assert.deepEqual(readRequest(path, requestId), legacyRequest);

  assert.throws(() => writeAgentState(path, legacyState), /build identity is required/);
  assert.throws(() => writeRequest(path, legacyRequest), /build identity is required/);
  writeFileSync(
    join(path, "state.json"),
    JSON.stringify({ ...state, build: { ...state.build, sha256: "bad" } }),
  );
  assert.throws(() => readAgentState(path), /Invalid runtime build identity/);
  writeFileSync(
    join(path, `request-${requestId}.json`),
    JSON.stringify({ ...request, build: { ...state.build, sha256: "bad" } }),
  );
  assert.throws(() => readRequest(path, requestId), /Invalid runtime build identity/);

  writeAgentState(path, {
    ...state,
    lastAck: {
      requestId,
      accepted: false,
      code: "incompatible",
      acknowledgedAt: Date.now(),
    },
  });
  assert.equal(readAgentState(path)?.lastAck?.code, "incompatible");
});
test("Pi UUIDv7 session and run identities are valid mailbox fields", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const v7State: ManagedAgentState = {
    ...state,
    runId: "018f2f2e-7b11-7abc-8def-0123456789ab",
    ownerSessionId: "018f2f2e-7b12-7abc-8def-0123456789ab",
    piSessionId: "018f2f2e-7b13-7abc-8def-0123456789ab",
  };
  writeAgentState(path, v7State);
  assert.deepEqual(readAgentState(path), v7State);
  const requestId = "018f2f2e-7b14-7abc-8def-0123456789ab";
  writeRequest(path, {
    version: 5,
    build: state.build,
    runId: v7State.runId,
    requestId,
    ownerSessionId: v7State.ownerSessionId,
    workspaceId: v7State.workspaceId,
    agentLabel: v7State.agentLabel,
    paneId: v7State.paneId,
    kind: "task",
    text: "work",
    createdAt: Date.now(),
  });
  assert.equal(readRequest(path, requestId)?.requestId, requestId);
  const interruptRequest = {
    version: 5 as const,
    build: state.build,
    runId: v7State.runId,
    requestId: "018f2f2e-7b15-7abc-8def-0123456789ab",
    ownerSessionId: v7State.ownerSessionId,
    workspaceId: v7State.workspaceId,
    agentLabel: v7State.agentLabel,
    paneId: v7State.paneId,
    kind: "interrupt" as const,
    text: "stop and continue",
    createdAt: Date.now(),
  };
  writeRequest(path, interruptRequest);
  assert.deepEqual(readRequest(path, interruptRequest.requestId), interruptRequest);
});
test("asks and reply requests round-trip with strict correlation", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const ask: AskRecord = {
    version: 5,
    askId: "44444444-4444-4444-8444-444444444444",
    requestId: state.runId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    question: "Choose A or B",
    createdAt: Date.now(),
  };
  writeAsk(path, ask);
  assert.deepEqual(readAsk(path), ask);
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "reply",
    askId: ask.askId,
    text: "Use B",
    createdAt: Date.now(),
  };
  writeRequest(path, request);
  assert.deepEqual(readRequest(path, request.requestId), request);
  removeAsk(path);
  assert.equal(readAsk(path), undefined);
});
test("owner notifications persist independently and are ordered by acceptance", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-owner-notice-"));
  const message = (messageId: string, createdAt: number): OwnerMessageRecord => ({
    version: 5,
    messageId,
    requestId: state.runId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    text: `Notice ${createdAt}`,
    createdAt,
  });
  const first = message("44444444-4444-4444-8444-444444444444", 10);
  const second = message("55555555-5555-4555-8555-555555555555", 20);
  writeOwnerMessage(path, second);
  writeOwnerMessage(path, first);
  assert.deepEqual(readOwnerMessages(path), [first, second]);
  removeOwnerMessage(path, first.messageId);
  assert.deepEqual(readOwnerMessages(path), [second]);
});
test("malformed owner-message-prefixed files fail closed for cleanup", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-owner-notice-"));
  const malformed = join(path, "owner-message-not-a-uuid.json");
  writeFileSync(malformed, "{}");
  assert.throws(readOwnerMessages.bind(null, path), /Malformed owner message filename/);
  assert.equal(existsSync(malformed), true);
});
test("request and ask result bindings are strictly validated", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const invalidBinding = {
    ref: "result:implementation#01",
    canonicalRef: "result:44444444-4444-4444-8444-444444444444",
  };
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "work",
    resultBindings: [invalidBinding],
    createdAt: Date.now(),
  };
  assert.throws(() => writeRequest(path, request), /result bindings/);
  assert.throws(
    () =>
      writeAsk(path, {
        version: 5,
        askId: "66666666-6666-4666-8666-666666666666",
        requestId: state.runId,
        runId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        piSessionId: state.piSessionId,
        question: "Question?",
        resultBindings: [invalidBinding],
        createdAt: Date.now(),
      }),
    /result bindings/,
  );
  assert.throws(() => writeAgentState(path, { ...state, version: 4 } as never), /protocol version/);
  writeAgentState(path, {
    ...state,
    lastAck: {
      requestId: state.runId,
      accepted: false,
      code: "ambiguous",
      message: "conflicting result bindings",
      acknowledgedAt: Date.now(),
    },
  });
  assert.equal(readAgentState(path)?.lastAck?.code, "ambiguous");
});
test("task requests round-trip validated required evidence snapshots and results", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-evidence-"));
  const evidence = [
    {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "plan.md",
      sourceAssignmentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      path: "/private/plan",
      sha256: "a".repeat(64),
    },
    {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "result:reviewer#1",
      result: {
        ref: "result:reviewer#1",
        canonicalRef: "result:cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      },
    },
  ];
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    projectAssignmentId: "66666666-6666-4666-8666-666666666666",
    evidenceAssignmentId: "77777777-7777-4777-8777-777777777777",
    text: "work",
    requiredEvidence: evidence,
    createdAt: Date.now(),
  };
  writeRequest(path, request);
  assert.deepEqual(readRequest(path, request.requestId), request);
  const restored = readRequest(path, request.requestId)!;
  assert.equal("sourceAssignmentId" in restored.requiredEvidence![0]!, true);
  assert.equal(
    (restored.requiredEvidence![0] as { sourceAssignmentId: string }).sourceAssignmentId,
    "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "66666666-6666-4666-8666-666666666666",
        requiredEvidence: [evidence[0], evidence[0]],
      }),
    /required evidence/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "77777777-7777-4777-8777-777777777777",
        kind: "steer",
        requiredEvidence: evidence,
      }),
    /required evidence/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "88888888-8888-4888-8888-888888888888",
        kind: "steer",
        requiredEvidence: undefined,
      }),
    /evidence assignment identity/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "99999999-9999-4999-8999-999999999999",
        kind: "steer",
        requiredEvidence: undefined,
        evidenceAssignmentId: undefined,
      }),
    /evidence assignment identity/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
        evidenceAssignmentId: undefined,
      }),
    /evidence assignment identity/,
  );
  const independent = {
    ...request,
    requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc",
    projectAssignmentId: undefined,
  };
  writeRequest(path, independent);
  assert.deepEqual(
    readRequest(path, independent.requestId),
    JSON.parse(JSON.stringify(independent)),
  );
});
test("evidenced task continuations round-trip split metadata and reject malformed splits", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-continuation-evidence-"));
  const inherited = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "plan.md",
    sourceAssignmentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    path: "/private/plan",
    sha256: "a".repeat(64),
  };
  const local = {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    name: "result:reviewer#1",
    result: {
      ref: "result:reviewer#1",
      canonicalRef: "result:dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    },
  };
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    projectAssignmentId: "66666666-6666-4666-8666-666666666666",
    evidenceAssignmentId: "77777777-7777-4777-8777-777777777777",
    text: "continue",
    inheritedEvidence: [inherited],
    localEvidence: [local],
    requiredEvidence: [inherited, local],
    createdAt: Date.now(),
  };
  writeRequest(path, request);
  assert.deepEqual(readRequest(path, request.requestId), request);
  const task = {
    ...inherited,
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    sourceAssignmentId: request.evidenceAssignmentId!,
  };
  const withTask = {
    ...request,
    projectAssignmentId: undefined,
    localEvidence: [task],
    requiredEvidence: [inherited, task],
    taskEvidenceId: task.id,
  };
  writeRequest(path, withTask);
  assert.deepEqual(readRequest(path, withTask.requestId), JSON.parse(JSON.stringify(withTask)));
  for (const invalid of [
    { ...withTask, taskEvidenceId: "bad" },
    { ...withTask, taskEvidenceId: inherited.id },
    {
      ...withTask,
      localEvidence: [local],
      requiredEvidence: [inherited, local],
      taskEvidenceId: local.id,
    },
    {
      ...withTask,
      localEvidence: [{ ...task, sourceAssignmentId: inherited.sourceAssignmentId }],
      requiredEvidence: [inherited, { ...task, sourceAssignmentId: inherited.sourceAssignmentId }],
    },
    { ...withTask, kind: "steer" as const },
  ])
    assert.throws(() => writeRequest(path, invalid), /evidence/);
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "88888888-8888-4888-8888-888888888888",
        requiredEvidence: [inherited],
      }),
    /Inconsistent request evidence assignment/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "99999999-9999-4999-8999-999999999999",
        localEvidence: [inherited],
      }),
    /Inconsistent request evidence assignment/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",
        kind: "steer",
      }),
    /Invalid request required evidence/,
  );
  assert.throws(
    () =>
      writeRequest(path, {
        ...request,
        requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc",
        unexpectedEvidence: true,
      } as RequestRecord),
    /Unknown mailbox field/,
  );
});
test("reply ask IDs are required and non-reply requests cannot carry one", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const base = {
    version: 5 as const,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    text: "reply",
    createdAt: Date.now(),
  };
  assert.throws(() => writeRequest(path, { ...base, kind: "reply" } as never), /reply ask ID/);
  assert.throws(
    () =>
      writeRequest(path, {
        ...base,
        kind: "task",
        askId: state.runId,
      } as never),
    /reply ask ID/,
  );
  assert.throws(
    () => writeAgentState(path, { ...state, pendingAskId: "not-a-uuid" }),
    /pendingAskId/,
  );
  assert.throws(
    () =>
      writeAgentState(path, {
        ...state,
        pendingAskId: state.runId,
      }),
    /requires activeRequestId/,
  );
  assert.throws(
    () =>
      writeAgentState(path, {
        ...state,
        activeRequestId: state.runId,
        completedRequestId: "88888888-8888-4888-8888-888888888888",
        pendingAskId: state.runId,
      } as never),
    /cannot coexist with completedRequestId/,
  );
});
test("readPendingAsk fails closed for a missing or mismatched artifact", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const waiting = {
    ...state,
    activeRequestId: state.runId,
    pendingAskId: state.runId,
  };
  writeAgentState(path, waiting);
  assert.equal(readPendingAsk(path, state), undefined);
  assert.throws(() => readPendingAsk(path, waiting), /artifact is missing/);
  writeAsk(path, {
    version: 5,
    askId: state.runId,
    requestId: state.runId,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    question: "Choose",
    createdAt: Date.now(),
  });
  assert.equal(readPendingAsk(path, waiting)?.askId, state.runId);
  writeAsk(path, {
    version: 5,
    askId: state.runId,
    requestId: "77777777-7777-4777-8777-777777777777",
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    piSessionId: state.piSessionId,
    question: "Choose",
    createdAt: Date.now(),
  });
  assert.throws(() => readPendingAsk(path, waiting), /identity did not match/);
});
test("rejects malformed state records", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, extra: true }));
  assert.throws(() => readAgentState(path), /Unknown mailbox field/);
  writeFileSync(
    join(path, "state.json"),
    JSON.stringify({
      ...state,
      lastAck: {
        requestId: state.runId,
        accepted: true,
        code: "busy",
        acknowledgedAt: Date.now(),
      },
    }),
  );
  assert.throws(() => readAgentState(path), /Accepted acknowledgement/);
  writeFileSync(join(path, "state.json"), "x".repeat(65 * 1024));
  assert.throws(() => readAgentState(path), /too large/);
  for (const value of ["1", 1.5, -1, Infinity, NaN]) {
    writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, lastActivityAt: value }));
    assert.throws(() => readAgentState(path), /lastActivityAt/);
  }
  for (const value of ["", "   ", 1, null]) {
    writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, agentDefinition: value }));
    assert.throws(() => readAgentState(path), /agentDefinition/);
  }
  writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, workerLabel: "legacy" }));
  assert.throws(() => readAgentState(path), /Unknown mailbox field/);
});
test("rejects obsolete activity metadata without changing retained mailbox evidence", (t) => {
  const path = mkdtempSync(join(tmpdir(), "herdsman-activity-transition-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const statePath = join(path, "state.json");
  const current = { ...state, lastActivityAt: 12 };
  writeAgentState(path, current);
  assert.deepEqual(readAgentState(path), current);
  const previous = JSON.stringify({ ...current, activityPhase: "assistant" });
  writeFileSync(statePath, previous);
  assert.throws(() => readAgentState(path), /Unknown mailbox field/);
  assert.equal(readFileSync(statePath, "utf8"), previous);
});
test("waits on the exact state path and resolves after an update", async () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const waiting = waitForState(path, (value) => value.completedRequestId === state.runId, {
    timeoutMs: 1000,
  });
  setTimeout(() => writeAgentState(path, { ...state, completedRequestId: state.runId }), 20);
  assert.equal((await waiting).completedRequestId, state.runId);
});
test("state waiter observes a write made during its initial check", async () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  writeAgentState(path, state);
  let written = false;
  const waiting = waitForState(
    path,
    (value) => {
      if (!written) {
        written = true;
        writeAgentState(path, { ...state, completedRequestId: state.runId });
      }
      return value.completedRequestId === state.runId;
    },
    { timeoutMs: 1000 },
  );
  assert.equal((await waiting).completedRequestId, state.runId);
});
test("rejects unsafe IDs and invalid conditional results", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  assert.throws(
    () =>
      writeRequest(path, {
        version: 5,
        build: state.build,
        runId: state.runId,
        requestId: "../escape",
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        kind: "task",
        text: "x",
        createdAt: Date.now(),
      } as never),
    /Invalid request ID/,
  );
  assert.throws(
    () =>
      writeResult(path, {
        version: 5,
        runId: state.runId,
        requestId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        status: "completed",
        text: "   ",
        completedAt: Date.now(),
      } as never),
    /completed result/,
  );
  const abortedResult = {
    version: 5 as const,
    runId: state.runId,
    requestId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "failed" as const,
    error: {
      code: "aborted" as const,
      message: "Agent execution was cancelled",
    },
    completedAt: Date.now(),
  };
  writeResult(path, abortedResult);
  assert.deepEqual(readResult(path, state.runId), abortedResult);
  writeFileSync(
    join(path, "state.json"),
    JSON.stringify({
      ...state,
      lastAck: {
        requestId: state.runId,
        accepted: false,
        code: "invalid",
        acknowledgedAt: -1,
      },
    }),
  );
  assert.throws(() => readAgentState(path), /acknowledgement/);
  assert.throws(
    () =>
      writeResult(path, {
        version: 5,
        runId: state.runId,
        requestId: state.runId,
        ownerSessionId: state.ownerSessionId,
        workspaceId: state.workspaceId,
        agentLabel: state.agentLabel,
        paneId: state.paneId,
        status: "completed",
        text: "ok",
        contextUsage: { tokens: 2, contextWindow: 10, percent: 101 },
        completedAt: Date.now(),
      } as never),
    /context usage/,
  );
});
test("aborted state waits reject immediately", async () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    waitForState(path, () => true, {
      timeoutMs: 1000,
      signal: controller.signal,
    }),
    /Aborted/,
  );
});
test("mailbox records are atomic JSON files with strict identity fields", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  assert.deepEqual(readAgentState(path), state);
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId: "55555555-5555-4555-8555-555555555555",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "do the work",
    createdAt: Date.now(),
  };
  writeRequest(path, request);
  assert.deepEqual(readRequest(path, request.requestId), request);
});
test("acknowledgement identity determines whether a handoff remains pending", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  const requestId = "66666666-6666-4666-8666-666666666666";
  writeRequest(path, {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "handoff",
    createdAt: Date.now(),
  });
  assert.equal(unacknowledgedRequestExists(path, state), true);
  assert.equal(
    unacknowledgedRequestExists(path, {
      ...state,
      lastAck: { requestId, accepted: true, acknowledgedAt: Date.now() },
    }),
    false,
  );
  assert.equal(
    unacknowledgedRequestExists(path, {
      ...state,
      lastAck: {
        requestId,
        accepted: false,
        code: "busy",
        acknowledgedAt: Date.now(),
      },
    }),
    false,
  );
  const otherRequestId = "88888888-8888-4888-8888-888888888888";
  assert.equal(
    unacknowledgedRequestExists(path, {
      ...state,
      lastAck: {
        requestId: otherRequestId,
        accepted: false,
        code: "identity",
        acknowledgedAt: Date.now(),
      },
    }),
    true,
  );
  assert.equal(unacknowledgedRequestExists(path, state), true);
});
test("pending interrupt is assignment-correlated, strict durable intent", (t) => {
  const path = mkdtempSync(join(tmpdir(), "herdsman-interrupt-state-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const assignmentRequestId = randomUUID();
  const pendingInterrupt = { requestId: randomUUID(), assignmentRequestId, acceptedAt: 10 };
  const active = { ...state, activeRequestId: assignmentRequestId };
  for (const marker of [pendingInterrupt, { ...pendingInterrupt, settledAt: 10 }]) {
    writeAgentState(path, { ...active, pendingInterrupt: marker });
    assert.deepEqual(readAgentState(path)?.pendingInterrupt, marker);
  }
  for (const marker of [
    { ...pendingInterrupt, requestId: "../interrupt" },
    { ...pendingInterrupt, assignmentRequestId: randomUUID() },
    { ...pendingInterrupt, requestId: assignmentRequestId },
    { ...pendingInterrupt, acceptedAt: -1 },
    { ...pendingInterrupt, acceptedAt: 1.5 },
    { ...pendingInterrupt, settledAt: Infinity },
    { ...pendingInterrupt, settledAt: 9 },
    { ...pendingInterrupt, text: "not stored in state" },
  ])
    assert.throws(
      () => writeAgentState(path, { ...active, pendingInterrupt: marker }),
      /pending interrupt/,
    );
  assert.throws(() => writeAgentState(path, { ...state, pendingInterrupt }), /pending interrupt/);
});

test("retained interrupts are skipped after ACK changes but still count as physical mail", (t) => {
  const path = mkdtempSync(join(tmpdir(), "herdsman-interrupt-request-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const activeRequestId = randomUUID();
  const request: RequestRecord = {
    version: 5,
    build: state.build,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    requestId: randomUUID(),
    kind: "interrupt",
    text: "replace the current operation",
    createdAt: 1,
  };
  const active: ManagedAgentState = {
    ...state,
    activeRequestId,
    lastAck: { requestId: randomUUID(), accepted: false, code: "busy", acknowledgedAt: 3 },
    pendingInterrupt: {
      requestId: request.requestId,
      assignmentRequestId: activeRequestId,
      acceptedAt: 2,
    },
  };
  writeRequest(path, request);
  writeAgentState(path, active);
  const reloaded = readAgentState(path)!;
  assert.equal(unacknowledgedRequestExists(path, reloaded), false);
  assert.deepEqual(readUnacknowledgedRequest(path), request);
  const newer = { ...request, kind: "steer" as const, requestId: randomUUID() };
  writeRequest(path, newer);
  assert.deepEqual(readUnacknowledgedRequest(path, active), newer);
  writeRequest(path, { ...request, kind: "steer" });
  assert.throws(() => readUnacknowledgedRequest(path, active), /not an interrupt/);
  writeRequest(path, { ...request, paneId: "different-pane" });
  assert.throws(() => readUnacknowledgedRequest(path, active), /identity/);
});

test("malformed request handoff fails closed", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  writeFileSync(join(path, "request-bad.json"), "not json");
  assert.equal(unacknowledgedRequestExists(path, state), true);
});
test("ambiguous unacknowledged requests are rejected", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  for (const requestId of [
    "77777777-7777-4777-8777-777777777777",
    "88888888-8888-4888-8888-888888888888",
  ])
    writeRequest(path, {
      version: 5,
      build: state.build,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: requestId,
      createdAt: Date.now(),
    });
  assert.throws(() => readUnacknowledgedRequest(path, state), /Multiple unacknowledged requests/);
  assert.equal(unacknowledgedRequestExists(path, state), true);
});
test("mailbox paths separate workspace and label and use private directories", () => {
  const first = agentMailboxPath("workspace-a", "agent");
  assert.equal(basename(dirname(first)), "mailboxes-v5");
  assert.equal(first, agentMailboxPath("workspace-a", "agent"));
  assert.notEqual(first, agentMailboxPath("workspace-b", "agent"));
  assert.notEqual(first, agentMailboxPath("workspace-a", "agent-2"));
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  assertPosixMode(path, 0o700);
});
test("mailbox scans stay inside the current protocol namespace", () => {
  const path = agentMailboxPath("namespace-test", `agent-${process.pid}`);
  const outside = join(dirname(dirname(path)), basename(path));
  writeAgentState(path, state);
  mkdirSync(outside, { recursive: true });
  try {
    writeFileSync(join(outside, "state.json"), "not json");
    assert.ok(listAgentStates().some((entry) => entry.path === path));
    assert.ok(!listAgentStateIssues().some((entry) => entry.path === outside));
    writeAgentState(outside, state);
    assert.ok(!listAgentStates().some((entry) => entry.path === outside));
  } finally {
    removeAgentMailbox(path);
    removeAgentMailbox(outside);
  }
});
test("startup claims serialize access and reset preserves the claim", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  const requestId = "88888888-8888-4888-8888-888888888888";
  writeRequest(path, {
    version: 5,
    build: state.build,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task",
    text: "preserve",
    createdAt: Date.now(),
  });
  const resultBefore = JSON.stringify({ ...state, activeRequestId: requestId });
  writeAgentState(path, { ...state, activeRequestId: requestId });
  writeResult(path, {
    version: 5,
    runId: state.runId,
    requestId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "preserve",
    completedAt: Date.now(),
  });
  const stateBefore = readFileSync(join(path, "state.json"), "utf8");
  const requestBefore = readFileSync(join(path, `request-${requestId}.json`), "utf8");
  const resultFileBefore = readFileSync(join(path, `result-${requestId}.json`), "utf8");
  const release = claimAgentMailbox(path);
  assert.throws(() => claimAgentMailbox(path), MailboxClaimOccupiedError);
  assert.equal(readFileSync(join(path, "state.json"), "utf8"), stateBefore);
  assert.equal(readFileSync(join(path, `request-${requestId}.json`), "utf8"), requestBefore);
  assert.equal(readFileSync(join(path, `result-${requestId}.json`), "utf8"), resultFileBefore);
  resetAgentMailbox(path);
  const claimDir = join(path, ".starting");
  assertPosixMode(claimDir, 0o700);
  const owners = readdirSync(claimDir);
  assert.equal(owners.length, 1);
  assertPosixMode(join(claimDir, owners[0]), 0o600);
  assert.equal(readAgentState(path), undefined);
  assert.equal(readRequest(path, requestId), undefined);
  assert.equal(readResult(path, requestId), undefined);
  assert.equal(JSON.stringify({ ...state, activeRequestId: requestId }), resultBefore);
  assert.equal(chooseLabel("reviewer", new Set(["reviewer"])), "reviewer-2");
  release();
  assert.equal(readdirSync(path).includes(".starting"), false);
});
test("startup claims recover one valid dead PID and reject malformed claims", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const staleId = randomUUID();
  resetAgentMailbox(path);
  mkdirSync(join(path, ".starting"));
  writeFileSync(
    join(path, ".starting", `2147483647-${staleId}`),
    JSON.stringify({ pid: 2147483647, id: staleId }),
  );
  const release = claimAgentMailbox(path);
  release();
  mkdirSync(join(path, ".starting"));
  writeFileSync(join(path, ".starting", "999999-malformed"), "not json");
  assert.throws(() => claimAgentMailbox(path), /Unable to verify/);
  unlinkSync(join(path, ".starting", "999999-malformed"));
});
test("stale recovery cannot remove a replacement owner", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const claimDir = join(path, ".starting");
  const staleId = randomUUID();
  resetAgentMailbox(path);
  mkdirSync(claimDir);
  writeFileSync(
    join(claimDir, `2147483647-${staleId}`),
    JSON.stringify({ pid: 2147483647, id: staleId }),
  );
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  let staleObserved = false;
  try {
    assert.throws(
      () =>
        claimAgentMailbox(path, {
          afterStaleOwnerRemoved: () => {
            assert.equal(existsSync(claimDir), false);
            staleObserved = true;
            replacement = acquireProcessLock(claimDir);
          },
        }),
      MailboxClaimOccupiedError,
    );
    assert.equal(staleObserved, true);
    const freshOwner = `${replacement!.claim.pid}-${replacement!.claim.id}`;
    const freshPayload = JSON.parse(readFileSync(join(claimDir, freshOwner), "utf8"));
    assert.deepEqual(readdirSync(claimDir), [freshOwner]);
    assert.deepEqual({ pid: freshPayload.pid, id: freshPayload.id }, replacement!.claim);
    if (process.platform === "linux") {
      assert.ok(freshPayload.linuxBirth);
      assert.deepEqual(Object.keys(freshPayload.linuxBirth).sort(), ["bootId", "startTicks"]);
    }
    assert.throws(() => claimAgentMailbox(path), MailboxClaimOccupiedError);
    assert.deepEqual(readdirSync(claimDir), [freshOwner]);
    assert.deepEqual(JSON.parse(readFileSync(join(claimDir, freshOwner), "utf8")), freshPayload);
  } finally {
    replacement?.release();
  }
});
test("empty startup claim directories are recovered as retired generations", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  mkdirSync(join(path, ".starting"));
  const release = claimAgentMailbox(path);
  assert.throws(() => claimAgentMailbox(path), MailboxClaimOccupiedError);
  release();
});
test("mailbox cleanup preserves the owning startup claim until release", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  resetAgentMailbox(path);
  writeAgentState(path, state);
  const release = claimAgentMailbox(path);
  removeAgentMailbox(path);
  assert.equal(readAgentState(path), undefined);
  assert.equal(readdirSync(path).includes(".starting"), true);
  assert.throws(() => claimAgentMailbox(path), MailboxClaimOccupiedError);
  release();
  assert.equal(readdirSync(path).includes(".starting"), false);
  removeAgentMailbox(path);
});
test("malformed JSON and legacy protocol records are rejected", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  writeFileSync(join(path, "state.json"), "not json");
  assert.throws(() => readAgentState(path), /Unexpected token|JSON/);
  writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, version: 3 }));
  assert.throws(() => readAgentState(path), /protocol version/);
  const requestId = "66666666-6666-4666-8666-666666666666";
  writeFileSync(
    join(path, `request-${requestId}.json`),
    JSON.stringify({
      version: 3,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      kind: "task",
      text: "work",
      createdAt: Date.now(),
    }),
  );
  assert.throws(() => readRequest(path, requestId), /protocol version/);
  writeFileSync(
    join(path, "ask.json"),
    JSON.stringify({
      version: 3,
      askId: state.runId,
      requestId: state.runId,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      piSessionId: state.piSessionId,
      question: "Choose",
      createdAt: Date.now(),
    }),
  );
  assert.throws(() => readAsk(path), /protocol version/);
  writeFileSync(
    join(path, `result-${requestId}.json`),
    JSON.stringify({
      version: 3,
      runId: state.runId,
      requestId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      status: "completed",
      text: "done",
      completedAt: Date.now(),
    }),
  );
  assert.throws(() => readResult(path, requestId), /protocol version/);
});
test("lists malformed current mailbox state as bounded diagnostics", (t) => {
  const path = agentMailboxPath("unknown-workspace", "unknown-agent");
  mkdirSync(path, { recursive: true });
  t.after(() => {
    try {
      if (statSync(join(path, "state.json")).isDirectory()) rmdirSync(join(path, "state.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    removeAgentMailbox(path);
  });
  for (const [kind, setup, expected] of [
    [
      "malformed JSON",
      () => writeFileSync(join(path, "state.json"), "not json"),
      /Unexpected token|JSON/,
    ],
    [
      "invalid shape",
      () => writeFileSync(join(path, "state.json"), JSON.stringify({ ...state, extra: true })),
      /Unknown mailbox field/,
    ],
    [
      "oversized state",
      () => writeFileSync(join(path, "state.json"), "x".repeat(65 * 1024)),
      /Mailbox record is too large/,
    ],
    ["state read failure", () => mkdirSync(join(path, "state.json")), /EISDIR|directory/],
  ] as const) {
    setup();
    const issue = listAgentStateIssues().find((candidate) => candidate.path === path);
    assert.ok(issue, kind);
    assert.match(issue.diagnostic, expected);
    assert.match(issue.diagnostic, /^Mailbox state unavailable:/);
    assert.ok(issue.diagnostic.length <= 256 + "Mailbox state unavailable: ".length);
    if (kind === "state read failure") rmdirSync(join(path, "state.json"));
    else unlinkSync(join(path, "state.json"));
  }
});
test("valid results round-trip and atomic temporary files are removed", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const result = {
    version: 5 as const,
    runId: state.runId,
    requestId: "66666666-6666-4666-8666-666666666666",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed" as const,
    text: "completed",
    resultBindings: [
      {
        ref: "result:scout#21",
        canonicalRef: "result:99999999-9999-4999-8999-999999999999",
      },
    ],
    contextUsage: { tokens: 5, contextWindow: 10, percent: 50 },
    completedAt: Date.now(),
  };
  writeResult(path, result);
  assert.deepEqual(readResult(path, result.requestId), result);
  assert.equal(
    readdirSync(path).some((name) => name.endsWith(".tmp")),
    false,
  );
  removeResult(path, result.requestId);
  assert.equal(readResult(path, result.requestId), undefined);
});
test("result bindings are optional, unique, and completed-only", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const result: ResultRecord = {
    version: 5,
    runId: state.runId,
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed",
    text: "completed",
    completedAt: Date.now(),
  };
  const binding = {
    ref: "result:scout#21",
    canonicalRef: "result:99999999-9999-4999-8999-999999999999",
  };
  writeResult(path, result);
  assert.deepEqual(readResult(path, result.requestId), result);
  assert.throws(
    () =>
      writeResult(path, {
        ...result,
        resultBindings: [binding, binding],
      }),
    /Invalid or conflicting result bindings/,
  );
  assert.throws(
    () =>
      writeResult(path, {
        ...result,
        resultBindings: [{ ...binding, extra: true }],
      } as never),
    /Invalid or conflicting result bindings/,
  );
  assert.throws(
    () =>
      writeResult(path, {
        ...result,
        status: "failed",
        text: undefined,
        resultBindings: [binding],
        error: { code: "execution_error", message: "failed" },
      }),
    /Failed result cannot contain result bindings/,
  );
});
test("request and result size limits remain independent", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const request = {
    version: 5 as const,
    build: state.build,
    runId: state.runId,
    requestId: "77777777-7777-4777-8777-777777777777",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    kind: "task" as const,
    text: "x".repeat(1024 * 1024),
    createdAt: Date.now(),
  };
  assert.throws(() => writeRequest(path, request), /too large/);
  const result = {
    version: 5 as const,
    runId: state.runId,
    requestId: "88888888-8888-4888-8888-888888888888",
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    paneId: state.paneId,
    status: "completed" as const,
    text: "x".repeat(4 * 1024 * 1024),
    completedAt: Date.now(),
  };
  assert.throws(() => writeResult(path, result), /too large/);
  const resultWithBindings = {
    ...result,
    requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    text: "x".repeat(4 * 1024 * 1024 - 512),
    resultBindings: Array.from({ length: 10 }, (_, index) => ({
      ref: `result:scout#${index + 1}`,
      canonicalRef: `result:${randomUUID()}`,
    })),
  };
  assert.throws(() => writeResult(path, resultWithBindings), /too large/);
});
test("state waiter removes its abort listener after resolution", async () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-mailbox-test-"));
  const listeners = new Set<() => void>();
  const signal = {
    aborted: false,
    addEventListener: (_name: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_name: string, listener: () => void) => {
      listeners.delete(listener);
    },
  } as unknown as AbortSignal;
  const waiting = waitForState(path, () => true, {
    timeoutMs: 1000,
    signal,
  });
  writeAgentState(path, state);
  await waiting;
  assert.equal(listeners.size, 0);
});

test("bootstrap sidecar round-trips atomically, rejects duplicates, and resets", () => {
  const path = mkdtempSync(join(tmpdir(), "pi-herdsman-bootstrap-test-"));
  const bootstrap = {
    version: 5 as const,
    build: state.build!,
    runId: state.runId,
    ownerSessionId: state.ownerSessionId,
    workspaceId: state.workspaceId,
    agentLabel: state.agentLabel,
    childSessionId: "44444444-4444-4444-8444-444444444444",
    participants: [{ id: "test/identity", payload: "opaque" }],
  };
  writeAgentBootstrap(path, bootstrap);
  assert.deepEqual(readAgentBootstrap(path), bootstrap);
  assertPosixMode(join(path, "bootstrap.json"), 0o600);
  assert.throws(
    () =>
      writeAgentBootstrap(path, {
        ...bootstrap,
        participants: [...bootstrap.participants, ...bootstrap.participants],
      }),
    /duplicate bootstrap participant/,
  );
  assert.throws(
    () =>
      writeAgentBootstrap(path, {
        ...bootstrap,
        participants: [{ id: "invalid id", payload: "opaque" }],
      }),
    /Invalid or duplicate bootstrap participant/,
  );
  assert.throws(
    () => writeAgentBootstrap(path, { ...bootstrap, childSessionId: "invalid" }),
    /child session UUID/,
  );
  assert.throws(
    () => writeAgentBootstrap(path, { ...bootstrap, extra: true } as any),
    /Unknown mailbox field/,
  );
  assert.throws(
    () =>
      writeAgentBootstrap(path, {
        ...bootstrap,
        participants: [{ id: "test/identity", payload: "x".repeat(64 * 1024) }],
      }),
    /too large/,
  );
  resetAgentMailbox(path);
  assert.equal(readAgentBootstrap(path), undefined);
});

test("mailbox records are fsynced before and after their rename is published", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "herdsman-mailbox-fsync-"));
  // Warm the per-process directory sync so only the steady-state sequence is observed.
  writeOwnerMessage(directory, {
    ...ownerNotice(),
    messageId: "77777777-7777-4777-8777-777777777777",
  });
  const events: string[] = [];
  const fdPaths = new Map<number, string>();
  const originalOpen = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpen(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const target = fdPaths.get(fd) ?? "";
    events.push(target === directory ? "fsync-directory" : "fsync-file");
    originalFsync(fd);
  });
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    events.push("rename");
    originalRename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    writeOwnerMessage(directory, {
      version: 5,
      messageId: "44444444-4444-4444-8444-444444444444",
      requestId: state.runId,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      workspaceId: state.workspaceId,
      agentLabel: state.agentLabel,
      paneId: state.paneId,
      piSessionId: state.piSessionId,
      text: "Notice",
      createdAt: 10,
    });
    assert.deepEqual(
      events,
      process.platform === "win32"
        ? ["fsync-file", "rename"]
        : ["fsync-file", "rename", "fsync-directory"],
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  }
});

const fsyncRecorder = (t: { mock: { method: any } }) => {
  const fdPaths = new Map<number, string>();
  const synced: string[] = [];
  const originalOpen = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpen(...args);
    fdPaths.set(fd, String(args[0]));
    return fd;
  });
  return { fdPaths, synced };
};
const ownerNotice = (): OwnerMessageRecord => ({
  version: 5,
  messageId: "66666666-6666-4666-8666-666666666666",
  requestId: state.runId,
  runId: state.runId,
  ownerSessionId: state.ownerSessionId,
  workspaceId: state.workspaceId,
  agentLabel: state.agentLabel,
  paneId: state.paneId,
  piSessionId: state.piSessionId,
  text: "Notice",
  createdAt: 10,
});

test("newly created mailbox directories are persisted in their parents before publication", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-mailbox-dirs-"));
  const mailbox = join(root, "a", "b");
  const { fdPaths, synced } = fsyncRecorder(t);
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    synced.push(fdPaths.get(fd) ?? "");
    originalFsync(fd);
  });
  syncBuiltinESMExports();
  try {
    writeOwnerMessage(mailbox, ownerNotice());
    // Created directories are root/a and root/a/b; their parents are root and root/a.
    // Both must be synced (in any order) before the temporary file's fsync.
    const firstFile = synced.findIndex((path) => path.endsWith(".tmp"));
    assert.deepEqual(
      synced.slice(0, firstFile).sort(),
      process.platform === "win32" ? [] : [root, join(root, "a")].sort(),
    );
    assert.equal(synced.at(-1), process.platform === "win32" ? synced.at(-1) : mailbox);
    synced.length = 0;
    writeOwnerMessage(mailbox, ownerNotice());
    // Existing directory: only the file and the mailbox directory are synced.
    assert.equal(synced.length, process.platform === "win32" ? 1 : 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a directory fsync failure after the rename leaves a complete record and a retry succeeds", (t) => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "herdsman-mailbox-postrename-"));
  const mailbox = join(root, "mailbox");
  mkdirSync(mailbox);
  const { fdPaths } = fsyncRecorder(t);
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fdPaths.get(fd) === mailbox) throw new Error("directory fsync failed");
    originalFsync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeOwnerMessage(mailbox, ownerNotice()), /directory fsync failed/);
    assert.deepEqual(readOwnerMessages(mailbox), [ownerNotice()]);
    assert.deepEqual(
      readdirSync(mailbox).filter((name) => name.endsWith(".tmp")),
      [],
    );
    t.mock.restoreAll();
    syncBuiltinESMExports();
    writeOwnerMessage(mailbox, ownerNotice());
    assert.deepEqual(readOwnerMessages(mailbox), [ownerNotice()]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent mailbox startup persists the whole new directory chain before any record", (t) => {
  const mailbox = agentMailboxPath("w-durable", `startup-${randomUUID()}`);
  const mailboxRoot = dirname(mailbox);
  const dataRoot = herdsmanDataRoot();
  const { fdPaths, synced } = fsyncRecorder(t);
  const originalFsync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    synced.push(fdPaths.get(fd) ?? "");
    originalFsync(fd);
  });
  syncBuiltinESMExports();
  let release: (() => void) | undefined;
  try {
    release = claimAgentMailbox(mailbox);
    if (process.platform !== "win32")
      for (const directory of [mailboxRoot, dirname(mailboxRoot), dataRoot, dirname(dataRoot)])
        assert.ok(synced.includes(directory), `startup must sync ${directory}`);
    synced.length = 0;
    writeAgentState(mailbox, state);
    // Steady state: only the temporary file and the mailbox directory itself.
    assert.equal(synced.length, process.platform === "win32" ? 1 : 2);
  } finally {
    release?.();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(mailbox, { recursive: true, force: true });
  }
});

test("a failed parent sync is retried even though the directories now exist", (t) => {
  if (process.platform === "win32") return;
  const mailbox = agentMailboxPath("w-durable", `retry-${randomUUID()}`);
  const root = dirname(mailbox);
  const { fdPaths, synced } = fsyncRecorder(t);
  const originalFsync = fs.fsyncSync;
  let failParentSync = true;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const target = fdPaths.get(fd) ?? "";
    synced.push(target);
    if (failParentSync && target === root) throw new Error("parent fsync failed");
    originalFsync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeOwnerMessage(mailbox, ownerNotice()), /parent fsync failed/);
    assert.deepEqual(readOwnerMessages(mailbox), []);
    failParentSync = false;
    synced.length = 0;
    writeOwnerMessage(mailbox, ownerNotice());
    assert.ok(synced.includes(root), "retry must sync the parent that previously failed");
    assert.deepEqual(readOwnerMessages(mailbox), [ownerNotice()]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(mailbox, { recursive: true, force: true });
  }
});
