import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { macPollDiagnostic, readMacProcess } from "./mac-poll-diagnostic.mjs";
import { waitForEvidence } from "./smoke.mjs";

const record = { pid: 23, name: "node" };
const generation = { kind: "present", birth: "1:0", uid: 501 };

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
