import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  classifyCandidateArgument,
  macPollDiagnostic,
  matchesMacStartup,
  readMacProcess,
} from "./mac-poll-diagnostic.mjs";
import { waitForEvidence } from "./smoke.mjs";

test("startup joins only the exact generation, launch, receipt and installed readiness", async () => {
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
    birth: "1:0",
    uid: 501,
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
  const pane = { paneId: "pane", pid: 23, birth: "1:0", uid: 501 };
  const evidence = { witness, state, ready, receipt, pane, build, smokeRun: "fresh" };
  assert.equal(matchesMacStartup(evidence), true);
  for (const [part, field, wrong] of [
    ["pane", "birth", "2:0"],
    ["pane", "uid", 502],
    ["pane", "pid", 24],
    ["pane", "paneId", "other"],
    ["witness", "smokeRun", "old"],
    ["witness", "runId", "old"],
    ["witness", "piSessionId", "other"],
    ["receipt", "request_id", "other"],
    ["receipt", "session_path", "/other"],
    ["ready", "status", "failed"],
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
  for (const variant of ["exact", "wrong generation", "ambiguous pane"]) {
    const calls = [];
    const diagnostic = macPollDiagnostic(
      (pid, detail) => {
        calls.push([pid, detail]);
        const birth = pid === 23 ? "1:0" : variant === "wrong generation" ? "3:0" : "2:0";
        return { kind: "present", birth, uid: 501 };
      },
      () => "candidateArgumentPairAbsent",
      2,
      true,
    );
    async function poll(paneId, pid) {
      diagnostic.after(paneId, diagnostic.before(paneId), [{ pid, name: "node" }]);
      await setImmediate();
    }
    await poll(pane.paneId, 23); // No receipt yet; still unresolved.
    diagnostic.noteStartup(0, () => evidence);
    await setImmediate();
    await poll(pane.paneId, 23);
    await poll(pane.paneId, 23);
    await poll("scout", 24); // Scout starts before Next but has no matching owner receipt.
    await poll("scout", 24);
    const next = {
      paneId: variant === "ambiguous pane" ? pane.paneId : "next",
      runId: "next-run",
      agentLabel: "next",
    };
    diagnostic.noteStartup(1, () => ({
      ...evidence,
      witness: {
        ...witness,
        ...next,
        pid: 25,
        birth: "2:0",
        piSessionId: "next-child",
        piSessionFile: "/next",
      },
      state: {
        ...state,
        ...next,
        piSessionId: "next-child",
        piSessionFile: "/next",
        completedRequestId: "next-request",
      },
      ready: { ...ready, ...next },
      receipt: {
        ...receipt,
        agent: "next",
        session_id: "next-child",
        session_path: "/next",
        request_id: "next-request",
      },
    }));
    await setImmediate();
    await poll("scout", 25); // Matching PID alone cannot claim the slot.
    await poll("next", 24); // Matching pane alone cannot claim the slot.
    await poll("next", 25);
    await poll("next", 25);
    const joined = variant === "exact" ? 2 : variant === "wrong generation" ? 1 : 0;
    assert.deepEqual(
      calls,
      [
        [23, "instance"],
        [23, "execution"],
        ...(variant === "ambiguous pane" ? [] : [[25, "instance"]]),
        ...(joined === 2 ? [[25, "execution"]] : []),
      ],
      variant,
    );
    assert.deepEqual(
      diagnostic.stop().startup,
      { joined, joinedCandidateArgumentPairAbsent: joined },
      variant,
    );
  }
});

const record = { pid: 23, name: "node" };
const generation = { kind: "present", birth: "1:0", uid: 501 };
const expected = "/mock/dist/index.js";
const integration = "/mock/integration.ts";
const different = "candidateArgumentDifferentOrUnverifiableFile";

test("refines a candidate miss without confusing known non-candidate extensions", async () => {
  const signal = new AbortController().signal;
  const classify = (args, identify = assert.fail) =>
    classifyCandidateArgument(
      { argv: ["pi", ...args], cwd: "/mock" },
      expected,
      [integration],
      signal,
      identify,
    );
  assert.equal(await classify(["--extension", integration]), "candidateArgumentPairAbsent");
  for (const syntax of [["-e", expected], ["--extension=" + expected]]) {
    assert.equal(await classify(syntax), "candidateArgumentAlternateSyntax");
  }
  assert.equal(await classify(["--extension", "other.js"], async () => undefined), different);
  assert.equal(await classify(["--extension", "other.js"], async () => ["1:2", "1:3"]), different);
  assert.equal(
    await classify(Array.from({ length: 9 }, (_, i) => ["--extension", "/mock/" + i]).flat()),
    different,
  );
});

test(
  "stat distinguishes a differently spelled audited file without reading its contents",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "mac-poll-file-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const file = join(cwd, "index.js");
    await writeFile(file, "fixture");
    await symlink(file, join(cwd, "alias.js"));
    const abort = new AbortController();
    // The passive probe can outlive its stdout without keeping Node alive; only the test waits.
    const watchdog = setTimeout(() => abort.abort(), 2000);
    t.after(() => clearTimeout(watchdog));
    assert.equal(
      await classifyCandidateArgument(
        { argv: ["pi", "--extension", "alias.js"], cwd },
        file,
        [],
        abort.signal,
      ),
      "candidateArgumentSameFileDifferentSpelling",
    );
  },
);

test("stopping a bracket discards unfinished path classification", async () => {
  let signal;
  let finish;
  const diagnostic = macPollDiagnostic(
    () => generation,
    (_execution, control) => {
      signal = control;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    1,
  );
  diagnostic.after("pane-a", undefined, [record]);
  await setImmediate();
  diagnostic.after("pane-a", diagnostic.before("pane-a"), [record]);
  await setImmediate();
  const stopped = diagnostic.stop();
  assert.ok(signal.aborted);
  assert.deepEqual(stopped.observations, { unavailable: 1 });
  finish("candidateArgumentSameFileDifferentSpelling");
  await setImmediate();
  assert.deepEqual(diagnostic.stop(), stopped);
});

for (const [label, finish, expected] of [
  ["same generation", () => generation, "argumentsUnavailable"],
  ["different generation", () => ({ ...generation, birth: "2:0" }), "generationUnverified"],
  ["failed observer", () => Promise.reject(new Error("untrusted raw evidence")), "unavailable"],
]) {
  test(label, async () => {
    const calls = [];
    const diagnostic = macPollDiagnostic(
      (pid, detail) => {
        calls.push([pid, detail]);
        return detail === "instance" ? generation : finish();
      },
      () => "argumentsUnavailable",
      1,
    );
    diagnostic.after("pane-a", undefined, [record]);
    diagnostic.after("pane-b", undefined, [record]);
    assert.equal(diagnostic.before("pane-a"), undefined);
    await setImmediate();
    diagnostic.after("pane-a", diagnostic.before("pane-a"), [record]);
    await setImmediate();
    diagnostic.noteSession(0, "presentUnjoined");
    assert.deepEqual(calls, [
      [23, "instance"],
      [23, "execution"],
    ]);
    assert.deepEqual(diagnostic.stop(), {
      observations: { [expected]: 1 },
      session: { unavailable: 0, ambiguous: 0, presentUnjoined: 1 },
    });
  });
}

test("late and unfinished observations leave the acceptance result, timeout and teardown alone", async (t) => {
  let signal;
  let complete;
  const diagnostic = macPollDiagnostic(
    (_pid, _detail, value) => {
      signal = value;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    () => {
      throw new Error("must not classify late results");
    },
    1,
  );
  diagnostic.after("pane-a", undefined, [record]);
  await setImmediate();
  const inspect = (done) => () => {
    diagnostic.after("pane-a", diagnostic.before("pane-a"), [record]);
    return { done, value: "gate value" };
  };
  assert.equal(
    await waitForEvidence({}, "candidate-start", inspect(true), { timeoutMs: 1000, stallMs: 1000 }),
    "gate value",
  );
  const now = t.mock.method(Date, "now", () => 1);
  await assert.rejects(
    waitForEvidence(
      {},
      "candidate-start",
      () => {
        const result = inspect(true)();
        now.mock.mockImplementation(() => 3);
        return result;
      },
      { timeoutMs: 2, stallMs: 1000 },
    ),
    { code: "SMOKE_TIMEOUT" },
  );
  const stopped = diagnostic.stop();
  assert.ok(signal.aborted);
  assert.deepEqual(stopped.observations, { unavailable: 1 });
  complete(generation);
  await setImmediate();
  assert.deepEqual(diagnostic.stop(), stopped);
});

test(
  "cancellation releases an unfinished helper's read",
  { skip: process.platform === "win32" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "mac-poll-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const helper = join(directory, "fake-helper");
    await writeFile(helper, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o700 });
    const abort = new AbortController();
    const read = readMacProcess(helper, 23, "execution", abort.signal);
    abort.abort();
    assert.equal(await read, undefined);
  },
);
