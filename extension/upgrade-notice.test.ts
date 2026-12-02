import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { formatRuntimeBuild } from "./compatibility.ts";
import { claimProcessLock } from "./lock.ts";
import { herdsmanDataRoot } from "./storage.ts";
import { registerUpgradeNotice } from "./upgrade-notice.ts";

const a = { version: "0.57.0", sha256: "a".repeat(64) };
const b = { version: "0.58.0", sha256: "b".repeat(64) };
const rebuild = { ...a, sha256: b.sha256 };

function fixture(t: TestContext) {
  const previousProfile = process.env.PI_CODING_AGENT_DIR!;
  const profile = mkdtempSync(`${previousProfile}-upgrade-`);
  process.env.PI_CODING_AGENT_DIR = profile;
  t.after(() => {
    process.env.PI_CODING_AGENT_DIR = previousProfile;
    rmSync(profile, { recursive: true, force: true });
  });
  const path = join(herdsmanDataRoot(), "upgrade-notice.json");
  mkdirSync(herdsmanDataRoot());
  const notices: [string, string | undefined][] = [];
  return {
    path,
    notices,
    start(
      build = a,
      options: Partial<Pick<ExtensionContext, "mode" | "hasUI">> & {
        reason?: SessionStartEvent["reason"];
        notify?: () => void;
      } = {},
    ) {
      let handler!: (event: SessionStartEvent, context: ExtensionContext) => Promise<void>;
      registerUpgradeNotice(
        {
          on(event: string, registered: typeof handler) {
            assert.equal(event, "session_start");
            handler = registered;
          },
        } as ExtensionAPI,
        build,
      );
      return handler({ type: "session_start", reason: options.reason ?? "startup" }, {
        mode: options.mode ?? "tui",
        hasUI: options.hasUI ?? true,
        ui: {
          notify(message, severity) {
            options.notify?.();
            notices.push([message, severity]);
          },
        },
      } as ExtensionContext);
    },
  };
}

for (const [name, stored, previous, current, reason] of [
  ["first observation", undefined, undefined, a, "startup"],
  ["invalid JSON", "{", undefined, a, "reload"],
  ["invalid identity", "{}", undefined, a, "new"],
  ["malformed transition", JSON.stringify({ previous: 3, current: a }), undefined, a, "new"],
  ["unchanged", JSON.stringify({ previous: null, current: a }), a, a, "startup"],
  ["upgrade", JSON.stringify({ previous: null, current: a }), a, b, "resume"],
  ["legacy upgrade", JSON.stringify(a), a, b, "resume"],
  ["legacy unchanged", JSON.stringify(a), a, a, "startup"],
  ["same-version rebuild", JSON.stringify({ previous: null, current: a }), a, rebuild, "reload"],
  ["downgrade", JSON.stringify({ previous: null, current: b }), b, a, "fork"],
] as const) {
  test(name, async (t) => {
    const { path, notices, start } = fixture(t);
    if (stored !== undefined) writeFileSync(path, stored);
    await start(current, { reason });
    if (previous === current) {
      assert.deepEqual(notices, []);
      assert.equal(readFileSync(path, "utf8"), stored, "unchanged marker was not rewritten");
      return;
    }
    assert.equal(notices.length, 1);
    const [message, severity] = notices[0]!;
    assert.ok(message.includes(formatRuntimeBuild(current)));
    assert.ok(message.includes(previous ? formatRuntimeBuild(previous) : "previous build unknown"));
    assert.match(message, /\/skill:herdsman-upgrade/);
    assert.equal(severity, "warning");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      previous: previous ?? null,
      current,
    });
    if (name === "upgrade") {
      const observedBytes = readFileSync(path, "utf8");
      await start(current);
      assert.equal(notices.length, 1, "same-build restart does not notify");
      assert.equal(
        readFileSync(path, "utf8"),
        observedBytes,
        "same-build restart preserves marker bytes",
      );
    }
    if (name === "downgrade") {
      await start(b);
      assert.equal(notices.length, 2);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: a, current: b });
    }
  });
}

test("ineligible starts do not consume an observation", async (t) => {
  const { path, notices, start } = fixture(t);
  for (const mode of ["rpc", "json", "print"] as const) await start(a, { mode });
  await start(a, { hasUI: false });
  assert.deepEqual(notices, []);
  assert.throws(() => readFileSync(path), { code: "ENOENT" });
});

test("failed notification does not advance the marker", async (t) => {
  const { path, notices, start } = fixture(t);
  writeFileSync(path, JSON.stringify(a));
  await start(b, {
    notify: () => {
      throw new Error("notification unavailable");
    },
  });
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(a));
  await start(b);
  assert.equal(notices.length, 1);
});

test("unreadable marker and failed replacement allow another notice", async (t) => {
  const { path, notices, start } = fixture(t);
  mkdirSync(path);
  await start();
  assert.equal(notices.length, 1);
  assert.match(notices[0]![0], /previous build unknown/);
  rmSync(path, { recursive: true });
  await start();
  assert.equal(notices.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: null, current: a });
});

const childObservation = `
  import { registerUpgradeNotice } from ${JSON.stringify(new URL("./upgrade-notice.ts", import.meta.url).href)};
  let start;
  registerUpgradeNotice({ on: (_, handler) => { start = handler; } }, ${JSON.stringify(a)});
  process.stdout.write("ready\\n");
  for await (const _ of process.stdin) {}
  await start({ type: "session_start", reason: "startup" }, {
    mode: "tui", hasUI: true, ui: { notify: (message) => console.log(message) },
  });
`;

const runNode = promisify(execFile);
const childArgs = ["--input-type=module", "--eval", childObservation];
const childOptions = { timeout: 5_000, killSignal: "SIGKILL" } as const;

test(
  "a FIFO without a writer is treated as an unknown marker",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { path } = fixture(t);
    execFileSync("mkfifo", [path], childOptions);
    const observation = runNode(process.execPath, childArgs, childOptions);
    observation.child.stdin!.end();
    assert.match((await observation).stdout, /previous build unknown/);
    assert.ok(lstatSync(path).isFile());
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: null, current: a });
  },
);

test("two independent starts deduplicate across a fresh shared profile", async (t) => {
  const { path } = fixture(t);
  const children = Array.from({ length: 2 }, () =>
    runNode(process.execPath, childArgs, childOptions),
  );
  let ready = 0;
  for (const { child } of children) {
    child.stdout!.once("data", () => {
      // Both imports and registrations finish before either process can claim the lock.
      if (++ready === children.length) {
        for (const contender of children) contender.child.stdin!.end();
      }
    });
  }
  const outputs = await Promise.allSettled(children);
  const notices = outputs.flatMap((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason;
    assert.match(outcome.value.stdout, /^ready\n/);
    return outcome.value.stdout.match(/^Pi Herdsman .*/gm) ?? [];
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /previous build unknown/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: null, current: a });
});

test("observation persists after transient contention", async (t) => {
  const { path, notices, start } = fixture(t);
  const release = claimProcessLock(`${path}.lock`);
  const pending = start();
  release();
  await pending;
  assert.equal(notices.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: null, current: a });
});

test("unexpected lock failure falls back without writing", async (t) => {
  const { path, notices, start } = fixture(t);
  writeFileSync(`${path}.lock`, "not a lock directory");
  await start();
  assert.equal(notices.length, 1);
  assert.match(notices[0]![0], /previous build unknown/);
  assert.throws(() => readFileSync(path), { code: "ENOENT" });
});

test("persistent contention falls back without writing", async (t) => {
  const { path, notices, start } = fixture(t);
  const release = claimProcessLock(`${path}.lock`);
  try {
    writeFileSync(path, JSON.stringify({ previous: null, current: a }));
    await start(a);
    await start(b);
    assert.equal(notices.length, 1);
    assert.ok(notices[0]![0].includes(formatRuntimeBuild(b)));
    assert.equal(readFileSync(path, "utf8"), JSON.stringify({ previous: null, current: a }));
  } finally {
    release();
  }
});

test("observation recovers a lock left by an exited process", async (t) => {
  const { path, notices, start } = fixture(t);
  const lockModule = new URL("./lock.ts", import.meta.url).href;
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { claimProcessLock } from ${JSON.stringify(lockModule)};
     claimProcessLock(process.argv[1]);`,
      `${path}.lock`,
    ],
    { timeout: 5_000 },
  );
  await start();
  assert.equal(notices.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { previous: null, current: a });
});
