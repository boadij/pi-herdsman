import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireCoordinatorAdmission } from "./lock.ts";
import type { CoordinatorStartAttempt, CoordinatorStartupRecord } from "./supervision.ts";

let observeAbsent: () => boolean | Promise<boolean>;
const herdr = await import("./herdr.ts");
mock.module("./herdr.ts", {
  namedExports: { ...herdr, coordinatorLaunchPaneAbsent: () => observeAbsent() },
});
const {
  COORDINATOR_LAUNCH_FLAG,
  CoordinatorStartupError,
  coordinatorLaunchArgs,
  decodeCoordinatorLaunchEnvelope,
  describeStartupInventoryProblems,
  reconcileCoordinatorStartup,
  validateCoordinatorLaunch,
} = await import("./coordinator-startup.ts");
const { listCoordinatorStartupRecords, readCoordinatorStartupRecord, supervisionRuntime } =
  await import("./supervision.ts");

test("Coordinator launch argv preserves exact role-specific expectations", () => {
  const launchId = randomUUID();
  const build = { version: "test", sha256: "b".repeat(64) };
  const configured = { launchId, build, configuration: "a".repeat(64) };
  const assigned = {
    launchId,
    build,
    projectTrusted: false,
    expectedModel: {
      provider: "test/provider",
      id: 'a model with "quotes"',
      requireCatalog: false,
    },
  };
  for (const [role, launch] of [
    ["manager", configured],
    ["lead", configured],
    ["assigned-lead", assigned],
    ["assigned-lead", { launchId, build, projectTrusted: true }],
  ] as const) {
    const prefix = `--${COORDINATOR_LAUNCH_FLAG}=`;
    const args = coordinatorLaunchArgs(launch);
    assert.deepEqual(args, [prefix + JSON.stringify(launch)]);
    assert.deepEqual(
      validateCoordinatorLaunch(
        decodeCoordinatorLaunchEnvelope(args[0]!.slice(prefix.length)),
        role,
      ),
      launch,
    );
  }
});

test("Coordinator launch rejects malformed envelopes and invalid correlated expectations", () => {
  for (const raw of [undefined, true, "", "private invalid JSON", "[]", "null", '{"launchId":""}'])
    assert.throws(() => decodeCoordinatorLaunchEnvelope(raw), {
      message: "Coordinator launch envelope is invalid",
    });

  const launchId = randomUUID();
  const configuration = "a".repeat(64);
  const build = { version: "test", sha256: "b".repeat(64) };
  for (const [role, expectations] of [
    ["manager", { configuration }],
    ["lead", { configuration }],
    ["assigned-lead", { projectTrusted: true }],
  ] as const) {
    for (const invalidBuild of [undefined, null, { ...build, sha256: "bad" }]) {
      const envelope = decodeCoordinatorLaunchEnvelope(
        JSON.stringify({ launchId, build: invalidBuild, ...expectations }),
      );
      assert.throws(() => validateCoordinatorLaunch(envelope, role), {
        message: "Coordinator launch build is invalid",
      });
    }
  }
  for (const [role, expectations] of [
    ["manager", {}],
    ["lead", { configuration: configuration.toUpperCase() }],
    ["manager", { configuration, projectTrusted: false }],
    ["lead", { projectTrusted: true }],
    ["assigned-lead", { configuration, projectTrusted: true }],
    ["assigned-lead", { projectTrusted: "false" }],
    ["assigned-lead", { projectTrusted: false, extra: true }],
    ["assigned-lead", { projectTrusted: false, expectedModel: null }],
    ["assigned-lead", { projectTrusted: false, expectedModel: { selector: "private selector" } }],
    ["assigned-lead", { projectTrusted: false, expectedModel: { thinking: "high" } }],
    [
      "assigned-lead",
      {
        projectTrusted: false,
        expectedModel: { provider: "test", id: "model", requireCatalog: true, thinking: "high" },
      },
    ],
  ] as const) {
    const envelope = decodeCoordinatorLaunchEnvelope(
      JSON.stringify({ launchId, build, ...expectations }),
    );
    assert.equal(envelope.launchId, launchId, "invalid expectations remain correlatable");
    assert.throws(
      () => validateCoordinatorLaunch(envelope, role),
      (error: unknown) =>
        error instanceof CoordinatorStartupError &&
        /^(Coordinator launch configuration|Assigned Lead launch (expectations|model expectation)) (is|are) invalid$/u.test(
          error.message,
        ),
    );
  }
});

const pi = {} as ExtensionAPI;
const ctx = {} as ExtensionContext;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "coordinator-startup-"));
  const priorSocket = process.env.HERDR_SOCKET_PATH;
  const priorProfile = process.env.PI_CODING_AGENT_DIR;
  process.env.HERDR_SOCKET_PATH = join(dir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = dir;
  const runtime = supervisionRuntime();
  const admission = acquireCoordinatorAdmission();
  t.after(() => {
    admission.release();
    if (priorSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = priorSocket;
    if (priorProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorProfile;
    rmSync(dir, { recursive: true, force: true });
  });
  const directory = join(runtime.root, "manager-start-intents");
  mkdirSync(directory, { recursive: true });
  const sessionId = randomUUID();
  const filename = createHash("sha256").update(sessionId).digest("hex") + ".json";
  const write = (record: CoordinatorStartupRecord) => {
    writeFileSync(join(directory, filename), JSON.stringify(record));
  };
  const historical = {
    version: 1,
    role: "lead",
    sessionId,
    checkoutPath: dir,
    workspaceId: "workspace",
    paneId: "pane",
    tabId: "tab",
    createdAt: 0,
  } as const;
  const current = {
    ...historical,
    version: 2,
    phase: "claimed",
    sessionFile: join(dir, "session.jsonl"),
    launchId: randomUUID(),
    admission: { pid: process.pid, id: randomUUID() },
    terminalId: "terminal",
  } as const;
  const settle = { mode: "settle", admission: admission.claim, revalidate: () => {} } as const;
  const read = () => readCoordinatorStartupRecord(runtime, sessionId);
  return { settle, write, read, historical, current, runtime, release: admission.release };
}

test("historical absence requires the old PID to be proven gone; preview preserves inventory", async (t) => {
  const f = fixture(t);
  const old = { ...f.historical, admission: { pid: process.pid + 1, id: randomUUID() } };
  const kill = process.kill;
  let probeCode: string | undefined = "EPERM";
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid !== old.admission.pid) return kill(pid, signal);
    if (probeCode) throw Object.assign(new Error("process probe"), { code: probeCode });
    return true;
  });
  observeAbsent = () => true;
  for (const [record, code] of [
    [f.historical, undefined],
    [old, "EPERM"],
    [old, undefined],
  ] as const) {
    probeCode = code;
    f.write(record);
    const result = await reconcileCoordinatorStartup(pi, ctx, record, f.settle);
    assert.equal(result.status, "unresolved");
    assert.match(result.reason, /Cannot rule out dispatch/);
    assert.deepEqual(f.read(), record);
  }
  probeCode = "ESRCH";
  assert.deepEqual(await reconcileCoordinatorStartup(pi, ctx, old, { mode: "preview" }), {
    status: "absent",
  });
  assert.deepEqual(listCoordinatorStartupRecords(f.runtime), { records: [old], problems: [] });
  assert.deepEqual(await reconcileCoordinatorStartup(pi, ctx, old, f.settle), { status: "absent" });
  assert.equal(f.read(), undefined);
});

test("claimed readiness preview is non-mutating and permits exact settlement", async (t) => {
  const f = fixture(t);
  f.write(f.current);
  observeAbsent = () => assert.fail("ready record does not need absence proof");
  const verifyReady = async (record: Extract<CoordinatorStartAttempt, { phase: "claimed" }>) => {
    assert.deepEqual(record, f.current);
    return true;
  };
  assert.deepEqual(
    await reconcileCoordinatorStartup(pi, ctx, f.current, { mode: "preview", verifyReady }),
    { status: "ready" },
  );
  assert.deepEqual(f.read(), f.current);
  assert.deepEqual(
    await reconcileCoordinatorStartup(pi, ctx, f.current, { ...f.settle, verifyReady }),
    { status: "ready" },
  );
  assert.equal(f.read(), undefined);
});

test("claimed readiness is reobserved after authority checks and changed records are not deleted", async (t) => {
  const f = fixture(t);
  f.write(f.current);
  const observations: string[] = [];
  const replacement = {
    ...f.current,
    phase: "failed",
    failure: { stage: "role", message: "error" },
  } as const;
  const result = await reconcileCoordinatorStartup(pi, ctx, f.current, {
    ...f.settle,
    revalidate: () => {
      observations.push("authority");
    },
    verifyReady: async () => {
      observations.push("readiness");
      if (observations.length === 3) f.write(replacement);
      return true;
    },
  });
  assert.deepEqual(observations, ["readiness", "authority", "readiness"]);
  assert.equal(result.status, "unresolved");
  assert.deepEqual(f.read(), replacement);
});

test("absence and admission must still hold after revalidation", async (t) => {
  const f = fixture(t);
  f.write(f.current);
  observeAbsent = () => true;
  const result = await reconcileCoordinatorStartup(pi, ctx, f.current, {
    ...f.settle,
    revalidate: () => {
      observeAbsent = () => false;
    },
  });
  assert.equal(result.status, "unresolved");
  assert.deepEqual(f.read(), f.current);

  observeAbsent = () => true;
  const lostAdmission = await reconcileCoordinatorStartup(pi, ctx, f.current, {
    ...f.settle,
    revalidate: f.release,
  });
  assert.equal(lostAdmission.status, "unresolved");
  assert.deepEqual(f.read(), f.current);
});

test("current v2 dispatch and Manager reservations cannot be reconciled as absent", async (t) => {
  const f = fixture(t);
  observeAbsent = () => assert.fail("must not observe absence");
  const current = { ...f.current, phase: "pending", admission: f.settle.admission } as const;
  f.write(current);
  for (const options of [f.settle, { mode: "preview" } as const]) {
    const result = await reconcileCoordinatorStartup(pi, ctx, current, options);
    assert.equal(result.status, "unresolved");
    assert.match(result.reason, /Cannot rule out dispatch/);
  }
  for (const role of [undefined, "manager"] as const) {
    const manager = { ...f.historical, role, canonicalRepoKey: f.historical.checkoutPath };
    f.write(manager);
    const result = await reconcileCoordinatorStartup(pi, ctx, manager, f.settle);
    assert.equal(result.status, "unresolved");
    assert.match(result.reason, /repository-scoped/);
    assert.ok(f.read());
  }
});

test("v2 preview can prove absence without acquiring an admission lease", async (t) => {
  const f = fixture(t);
  const record = { ...f.current, phase: "pending", admission: f.settle.admission } as const;
  f.write(record);
  f.release();
  observeAbsent = () => true;
  assert.deepEqual(await reconcileCoordinatorStartup(pi, ctx, record, { mode: "preview" }), {
    status: "absent",
  });
  assert.deepEqual(f.read(), record);
});

test("unknown inventory scope diagnostics are bounded and omit filenames", () => {
  const problems = Array.from(
    { length: 10 },
    () => ({ reason: "invalid", recordName: "private" }) as const,
  );
  const diagnostic = describeStartupInventoryProblems(problems);
  assert.match(diagnostic, /unknown scope.*7 more/);
  assert.doesNotMatch(diagnostic, /private/);
});
