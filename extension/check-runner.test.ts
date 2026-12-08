import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CHECK_TIMEOUT_MS, runCheck, runTestRunner } from "../scripts/check.mjs";

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

test("check suite deadline is six minutes on every platform", () => {
  assert.equal(CHECK_TIMEOUT_MS, 360_000);
});

test("bounded check rejects invalid shard selection and test filtering", async () => {
  for (const args of [
    ["--test-shard=0/2"],
    ["--test-shard=3/2"],
    ["--test-shard=1/0"],
    ["--test-shard=01/2"],
    ["--test-shard=invalid"],
    ["--focus=unknown"],
    ["--focus=vendored", "--test-name-pattern=example"],
    ["--focus=release", "--focus=vendored"],
    ["--test-shard=1/2\n"],
    ["--test-shard=9007199254740992/9007199254740992"],
    ["--test-shard=1/9007199254740992"],
    ["--test-shard=1/2", "--test-shard=2/2"],
    ["--test-name-pattern=example"],
    ["extension/core.test.ts"],
    ["--test-shard=1/2", "--test-name-pattern=example"],
  ]) {
    const result = await runCheck(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.kind, "usage", JSON.stringify(args));
  }
});

test("check progress ignores a forwarded completion matching the file event shape", async () => {
  const reporter = new URL("../scripts/check-progress.mjs", import.meta.url);
  const { default: checkProgress } = await import(reporter.href);
  const name = "extension/check-runner.test.ts";
  const file = resolve(name);
  const location = { name, file, nesting: 0, line: 1, column: 1 };
  const events = [
    { type: "test:dequeue", data: { __proto__: null, ...location } },
    {
      type: "test:complete",
      data: { ...location, details: { duration_ms: 999 } },
    },
    {
      type: "test:complete",
      data: { __proto__: null, ...location, details: { duration_ms: 12 } },
    },
  ];
  const progress = [];
  for await (const line of checkProgress(events)) progress.push(line);
  assert.deepEqual(progress, [`check: start ${name}\n`, `check: complete ${name} elapsed=12ms\n`]);
});

test("check progress pairs native file events without misreporting worker tests or outside paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "check-progress-"));
  try {
    const cwd = join(dir, "checkout");
    await mkdir(cwd);
    const inside = "inside.test.mjs";
    const outside = join(dir, "outside.test.mjs");
    await writeFile(
      join(cwd, inside),
      "test(process.argv[1], () => {});\nimport test from 'node:test';\n",
    );
    await writeFile(outside, "import test from 'node:test'; test('outside case', () => {});\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const reporter = new URL("../scripts/check-progress.mjs", import.meta.url);
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "--test-reporter-destination=stdout",
        `--test-reporter=${reporter.href}`,
        "--test-reporter-destination=stderr",
        inside,
        outside,
      ],
      { cwd, env, timeout: 10_000 },
    );
    assert.match(stdout, /TAP version 13/);
    assert.match(stdout, /^# pass 2$/m);
    const progress = stderr.split(/\r?\n/).filter((line) => line.startsWith("check:"));
    assert.equal(progress.length, 2);
    assert.equal(progress[0], "check: start inside.test.mjs");
    assert.match(progress[1]!, /^check: complete inside\.test\.mjs elapsed=\d+ms$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("check runner preserves child exit status", { timeout: 25_000 }, async () => {
  for (const code of [0, 7]) {
    const result = await runTestRunner(
      ["-e", `process.exit(${code})`],
      Date.now() + 10_000,
      "exit fixture",
      "ignore",
    );
    assert.equal(result.ok, code === 0);
    assert.equal(result.close?.code, code);
    if (!result.ok) assert.equal(result.kind, "test-runner-failed");
  }
});

test("native attribution fixture", { skip: !process.env.CHECK_WORKER_FIXTURE }, async () => {
  await writeFile(
    process.env.CHECK_WORKER_FIXTURE!,
    JSON.stringify({ parent: process.ppid, child: process.pid }),
  );
  await sleep(60_000);
});

async function waitForPids(path: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      const pids = JSON.parse(await readFile(path, "utf8")) as {
        parent: number;
        child: number;
      };
      if (Number.isInteger(pids.parent) && Number.isInteger(pids.child)) return pids;
    } catch {
      // The fixture has not published its complete readiness record yet.
    }
    await sleep(10);
  }
  throw new Error(`fixture did not publish PIDs within ${timeoutMs} ms`);
}

test("check timeout kills and reaps the fixture process tree", { timeout: 42_500 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-herdsman-check-runner-"));
  const pidPath = join(directory, "pids.json");
  t.after(() => rm(directory, { recursive: true, force: true }));

  const startedAt = Date.now();
  const pids = waitForPids(pidPath, 5_000);
  const deadline = pids.then(() => Date.now() + 750);
  const result = await runTestRunner(
    ["scripts/check-hang.mjs", pidPath],
    deadline,
    "hanging fixture",
  );

  assert.ok(!result.ok && result.kind === "suite-timeout" && result.timedOut);
  assert.match(result.diagnostic, /suite deadline/);
  assert.equal(result.treeGone, process.platform === "win32" ? undefined : true);
  if (process.platform === "win32") {
    assert.ok(result.runnerGone);
    assert.match(result.diagnostic, /descendant cleanup unverified/);
  }
  assert.ok(Date.now() - startedAt < 38_000);

  const { parent, child } = await pids;
  for (const pid of [parent, child])
    assert.throws(
      () => process.kill(pid, 0),
      (error: any) => error?.code === "ESRCH",
    );
});

test(
  "Windows detached survivor is not reported as verified cleanup",
  { timeout: 45_000, skip: process.platform !== "win32" },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "check-detached-"));
    const pidPath = join(directory, "pids.json");
    t.after(() => rm(directory, { recursive: true, force: true }));
    let pids: { parent: number; child: number } | undefined;
    t.after(async () => {
      if (pids) {
        try {
          process.kill(pids.child);
        } catch (error: any) {
          if (error?.code !== "ESRCH") throw error;
        }
        const until = Date.now() + 5_000;
        while (true) {
          try {
            process.kill(pids.child, 0);
          } catch (error: any) {
            if (error?.code === "ESRCH") break;
            throw error;
          }
          assert.ok(Date.now() < until, "detached fixture child did not exit");
          await sleep(25);
        }
      }
    });
    const deadline = waitForPids(pidPath, 5_000).then((ready) => {
      pids = ready;
      process.kill(ready.parent);
      return Date.now() - 1;
    });
    // shortcut: an unpublished detached child lives at most 60 seconds; use a release mechanism if that bound is too long.
    const result = await runTestRunner(
      [
        "-e",
        "const {spawn}=require('node:child_process'); const fs=require('node:fs'); const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'}); c.unref(); fs.writeFileSync(process.argv[1]+'.tmp',JSON.stringify({parent:process.pid,child:c.pid})); fs.renameSync(process.argv[1]+'.tmp',process.argv[1]); setInterval(()=>{},1000)",
        pidPath,
      ],
      deadline,
      "detached fixture",
    );
    assert.ok(pids);
    process.kill(pids.child, 0);
    assert.ok(!result.ok && result.kind === "suite-timeout");
    assert.ok(result.runnerGone);
    assert.equal(result.treeGone, undefined);
    assert.match(result.diagnostic, /descendant cleanup unverified/);
  },
);

test(
  "timeout retains native test-file start evidence and reaps its worker",
  { timeout: 42_500 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-herdsman-check-worker-"));
    const pidPath = join(directory, "pids.json");
    const progressPath = join(directory, "progress.log");
    t.after(() => rm(directory, { recursive: true, force: true }));

    const progress = await open(progressPath, "w");
    const expected = "check: start extension/check-runner.test.ts";
    const pids = waitForPids(pidPath, 10_000);
    const deadline = pids.then(async () => {
      const until = Date.now() + 5_000;
      do {
        const lines = (await readFile(progressPath, "utf8")).split(/\r?\n/);
        if (lines.includes(expected)) return Date.now() + 750;
        await sleep(10);
      } while (Date.now() < until);
      throw new Error("native reporter did not publish file start");
    });
    try {
      const previousFixture = process.env.CHECK_WORKER_FIXTURE;
      const testContext = process.env.NODE_TEST_CONTEXT;
      process.env.CHECK_WORKER_FIXTURE = pidPath;
      // The nested runner must start outside the parent node:test worker context.
      delete process.env.NODE_TEST_CONTEXT;
      // Its expected forced stop must not look like an incomplete outer test run.
      const run = (() => {
        try {
          return runTestRunner(
            [
              "--test",
              "--test-name-pattern=^native attribution fixture$",
              "--test-reporter=./scripts/check-progress.mjs",
              "--test-reporter-destination=stderr",
              "extension/check-runner.test.ts",
            ],
            deadline,
            "native worker fixture",
            ["ignore", "ignore", progress.fd],
          );
        } finally {
          if (previousFixture === undefined) delete process.env.CHECK_WORKER_FIXTURE;
          else process.env.CHECK_WORKER_FIXTURE = previousFixture;
          if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
        }
      })();
      const result = await run;
      assert.ok(
        !result.ok && result.kind === "suite-timeout" && result.timedOut,
        result.diagnostic,
      );
      await deadline;
      assert.ok(result.close);
      assert.equal(result.treeGone, process.platform === "win32" ? undefined : true);
      if (process.platform === "win32") {
        assert.ok(result.runnerGone);
        assert.match(result.diagnostic, /descendant cleanup unverified/);
      }
      const { parent, child } = await pids;
      assert.equal(parent, result.pid);
      assert.throws(
        () => process.kill(child, 0),
        (error: any) => error?.code === "ESRCH",
      );
      assert.ok((await readFile(progressPath, "utf8")).split(/\r?\n/).includes(expected));
    } finally {
      await deadline.catch(() => {});
      await progress.close();
    }
  },
);
