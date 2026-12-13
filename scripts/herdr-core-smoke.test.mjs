import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import install, { coreHierarchyTask, decide, herdrCoreParentTask } from "./smoke-faux.mjs";
import {
  herdrCoreCompletion,
  herdrCoreEndpoint,
  installedHerdrCoreSmokeArtifacts,
  installedSmokePackage,
  publicSmokeSummaryDirectory,
  writeHerdrCorePublicSummary,
  herdrCoreFailureReason,
  startHerdrCoreProvider,
  sanitizeHerdrCorePublicText,
  verifyHerdrCoreIdentity,
  verifyHerdrCoreLead,
} from "./herdr-core-smoke.mjs";
import {
  coreManagerScreenIndicators,
  coreProjectAssignmentReceipts,
  parseCoreManagerErrorLine,
  formatSmokeFailure,
  initialCoreEvidence,
  sanitizedFailureEvidence,
  observeCoreManagerActivation,
  parseSmokeArgs,
  coreManagerDescriptorMatches,
  coreProfileManagerObserver,
  waitForEvidence,
} from "./smoke.mjs";

test("Core profile waits only for the claimed Manager publication and exact release", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "core-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "manager.json");
  const claim = { pid: 42, id: "generation" };
  const execution = { process: { pid: 42 } };
  const owner = { session: { id: "chief" } };
  const chief = { leaseId: "chief-lease", nativeIdentity: { binding: owner } };
  const attempt = {
    phase: "claimed",
    role: "manager",
    canonicalRepoKey: "repo",
    checkoutPath: "/checkout",
    core: { owner, leaseId: chief.leaseId, execution },
  };
  const started = { claim, leaseId: "manager-lease", nativeIdentity: { binding: execution } };
  const published = { live: true, descriptor: started };
  const gap = Object.assign(new Error("missing"), {
    reason: "manager-descriptor-missing-live-lease",
  });
  const present = { path: import.meta.filename, readStatus: () => published };
  const reads = {
    path,
    readStatus() {
      assert.fail("A live gap must not be reclassified by another read");
    },
    readLock: () => ({ live: true, claim }),
    readStartup: () => ({ records: [attempt], problems: [] }),
  };
  for (const stage of ["core-chief-profile-startup", "core-chief-profile-shutdown"])
    assert.ok(formatSmokeFailure(gap, stage).includes("stage: " + stage));
  const startup = () => coreProfileManagerObserver({ chief, cwd: "/checkout", repoKey: "repo" });
  const start = startup();
  const stop = coreProfileManagerObserver({ started });
  const absent = { path, readStatus: () => undefined, readLock: () => undefined };
  assert.equal(start(absent).done, false);
  assert.deepEqual(start(reads), { done: false, execution });
  assert.throws(() => start(absent));
  assert.deepEqual(start(present), { done: true, value: started });
  assert.throws(() => start(reads));
  assert.equal(stop(present).done, false);
  assert.equal(stop(reads).done, false);
  assert.throws(() => stop({ ...absent, readStatus: () => published }));
  assert.throws(
    () =>
      stop({
        ...absent,
        readStatus() {
          throw gap;
        },
      }),
    gap,
  );
  assert.throws(() => stop({ ...present, readStatus: () => undefined }));
  assert.equal(stop(absent).done, true);

  for (const observe of [startup(), stop]) {
    assert.equal(observe(reads).done, false);
    // A strict read observing B must not be attributed to A sampled before or after it.
    let lockReads = 0;
    assert.throws(
      () =>
        observe({
          ...reads,
          ...present,
          readStatus() {
            throw gap;
          },
          readLock() {
            lockReads++;
            return reads.readLock();
          },
        }),
      gap,
    );
    assert.equal(lockReads, 0);
    assert.throws(
      () =>
        observe({
          ...reads,
          readLock(lockPath) {
            assert.equal(lockPath, path + ".lock");
            return ++lockReads === 1
              ? { live: true, claim: { ...claim, id: "B" } }
              : reads.readLock();
          },
        }),
      /Manager .*lock/u,
    );
    assert.equal(lockReads, 1);
    for (const lock of [
      { live: false, claim },
      { live: true, claim: { ...claim, pid: 43 } },
      { live: true, claim: { ...claim, id: "other" } },
    ])
      assert.throws(() => observe({ ...reads, readLock: () => lock }));
    for (const error of [
      new Error("Manager process-lock generation changed"),
      new SyntaxError("malformed"),
    ])
      assert.throws(
        () =>
          observe({
            ...present,
            readStatus() {
              throw error;
            },
          }),
        error,
      );
    for (const status of [
      { ...published, live: false },
      { live: true, descriptor: { ...started, claim: { ...claim, id: "other" } } },
      {
        live: true,
        descriptor: { ...started, nativeIdentity: { binding: { ...execution, other: true } } },
      },
    ])
      assert.throws(() => observe({ ...present, readStatus: () => status }));
    await assert.rejects(
      waitForEvidence({}, "profile", () => observe(reads), {
        timeoutMs: 20,
        stallMs: 100,
        pollMs: 1,
      }),
      { code: "SMOKE_TIMEOUT" },
    );
  }
  for (const records of [
    [],
    [attempt, attempt],
    [{ ...attempt, role: "assigned-lead" }],
    [{ ...attempt, canonicalRepoKey: "other" }],
    [{ ...attempt, phase: "pending" }],
    [{ ...attempt, core: { ...attempt.core, leaseId: "other" } }],
    [{ ...attempt, core: { ...attempt.core, owner: {} } }],
  ])
    assert.throws(() => startup()({ ...reads, readStartup: () => ({ records, problems: [] }) }));
  assert.throws(() =>
    startup()({ ...reads, readStartup: () => ({ records: [attempt], problems: [{}] }) }),
  );
});

test("installed smoke refuses unsupported lanes and invalid input before provisioning", () => {
  for (const [args, directory, summary, expected] of [
    [["herdr-tui"], ".", undefined, /requires herdr-core or herdr-tui with --simulated/u],
    [
      ["herdr-tui", "--simulated"],
      "",
      undefined,
      /SETUP FAIL\nstage: preflight-build[\s\S]*at installedSmokePackage/u,
    ],
    [["herdr-core"], ".", undefined, /requires herdr-core or herdr-tui with --simulated/u],
    [
      ["herdr-core-supervision", "--simulated"],
      ".",
      undefined,
      /requires herdr-core or herdr-tui with --simulated/u,
    ],
    [["herdr-core", "--simulated"], ".", "", /does not support checkout-source public summaries/u],
    [
      ["herdr-core", "--simulated"],
      "",
      undefined,
      /SETUP_FAIL\nstage: herdr-core-preflight[\s\S]*at installedHerdrCoreSmokeArtifacts/u,
    ],
  ]) {
    const env = { ...process.env, PI_HERDSMAN_SMOKE_INSTALLED_PACKAGE_DIR: directory };
    delete env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR;
    if (summary !== undefined) env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR = summary;
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./smoke.mjs", import.meta.url)), ...args],
      {
        env,
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stdout + result.stderr, /private Core smoke evidence retained/u);
  }
});

test(
  "installed Core artifacts must be regular files under the trusted package root",
  {
    skip: !["darwin", "linux"].includes(process.platform),
  },
  async (t) => {
    const directory = mkdtempSync(join(realpathSync(userInfo().homedir), ".smoke-package-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const dist = join(directory, "dist");
    const extension = join(dist, "index.js");
    const helper = join(dist, `herdr-core-observer-${process.platform}-${process.arch}`);
    const manifest = join(directory, "package.json");
    mkdirSync(dist, { mode: 0o700 });
    writeFileSync(manifest, '{"name":"pi-herdsman","version":"0.0.0-test"}');
    writeFileSync(extension, "");
    assert.deepEqual(await installedSmokePackage(directory), {
      extension,
      packageId: "pi-herdsman@0.0.0-test",
    });
    chmodSync(dist, 0o722);
    await assert.rejects(installedSmokePackage(directory), /trusted regular package files/u);
    chmodSync(dist, 0o700);
    await assert.rejects(installedHerdrCoreSmokeArtifacts(directory), { code: "ENOENT" });
    writeFileSync(helper, "", { mode: 0o700 });
    assert.deepEqual(await installedHerdrCoreSmokeArtifacts(directory), { extension, helper });
    await assert.rejects(installedHerdrCoreSmokeArtifacts(directory + "/."), /canonical absolute/u);
    chmodSync(helper, 0o722);
    await assert.rejects(
      installedHerdrCoreSmokeArtifacts(directory),
      /executable path is not trusted/u,
    );
    chmodSync(helper, 0o700);
    rmSync(extension);
    symlinkSync(manifest, extension);
    await assert.rejects(
      installedHerdrCoreSmokeArtifacts(directory),
      /trusted regular package files/u,
    );
  },
);

test("Core supervision parent uses the nested Agent script", () => {
  const model = "herdr-core-supervision-parent";
  const tools = [{ function: { name: "delegate_agent" } }];
  const completion = (content) =>
    herdrCoreCompletion({ model, messages: [user(content)], tools }, [model]);
  const projectBrief =
    '<file name="evidence:project-brief#1" bytes="' +
    Buffer.byteLength(coreHierarchyTask) +
    '">\n' +
    coreHierarchyTask +
    "\n</file>";
  assert.throws(() => completion(herdrCoreParentTask), /Unexpected Herdr Core Lead prompt/u);
  const { delta, finish } = completion(`Task:\n${herdrCoreParentTask}\n\n${projectBrief}`);
  assert.equal(finish, "tool_calls");
  assert.equal(delta.tool_calls[0].function.name, "delegate_agent");
  assert.equal(JSON.parse(delta.tool_calls[0].function.arguments).label, "smoke-herdr-core-leaf");
});

test("Core assignment acceptance is not a persisted delivery receipt", () => {
  const identity = { managerId: "manager", leaseId: "lease", branch: "work" };
  const receipt = {
    type: "custom_message",
    customType: "pi-herdsman-project_assignment",
    details: {
      id: "lead",
      leadSessionId: "lead",
      fromSessionId: identity.managerId,
      toSessionId: "lead",
      leaseId: identity.leaseId,
      branch: identity.branch,
    },
  };
  const receipts = (...entries) =>
    coreProjectAssignmentReceipts(
      {
        id: "lead",
        contents: entries.map((entry) => JSON.stringify(entry)).join("\n"),
      },
      identity,
    );
  assert.deepEqual(
    receipts({ type: "message", message: { details: { ok: true, status: "ready" } } }),
    [],
  );
  for (const key of Object.keys(receipt.details))
    assert.deepEqual(receipts({ ...receipt, details: { ...receipt.details, [key]: "other" } }), []);
  assert.deepEqual(receipts(receipt), [receipt]);
  assert.equal(receipts(receipt, receipt).length, 2);
});

test("Core fixture enforces platform socket byte limits", () => {
  for (const [platform, max] of [
    ["darwin", 103],
    ["linux", 107],
  ]) {
    const root = "/" + "a".repeat(max - "/hc.sock".length - 1);
    assert.equal(Buffer.byteLength(herdrCoreEndpoint(root, platform)), max);
    assert.throws(() => herdrCoreEndpoint(root + "é", platform), /platform limit/);
  }
});

test(
  "Core public evidence is bounded, exclusive, and excludes private fields",
  {
    skip: process.getuid === undefined,
  },
  async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "phs-summary-"));
    const input = {
      scenario: "herdr-core-supervision",
      revision: "a".repeat(40),
      pi: "1.9.0",
      core: "0.1.23",
      privatePath: "/private/test-fixture",
      requests: ["must not publish"],
    };
    try {
      assert.equal(await publicSmokeSummaryDirectory(undefined), undefined);
      await assert.rejects(publicSmokeSummaryDirectory("relative"), /canonical/);
      chmodSync(directory, 0o770);
      await assert.rejects(publicSmokeSummaryDirectory(directory), /not writable by others/);
      chmodSync(directory, 0o700);
      await assert.rejects(
        writeHerdrCorePublicSummary(directory, { ...input, revision: null }),
        /provenance/,
      );
      await writeHerdrCorePublicSummary(directory, input);
      const path = join(directory, input.scenario + ".json");
      const content = readFileSync(path, "utf8");
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.ok(Buffer.byteLength(content) <= 4096);
      assert.doesNotMatch(content, /privatePath|must not publish|test-fixture/);
      const { sourceSha, stage } = JSON.parse(content);
      assert.equal(sourceSha, input.revision);
      assert.equal(stage, "cleanup-verified");
      await assert.rejects(writeHerdrCorePublicSummary(directory, input), { code: "EEXIST" });
      assert.equal(readFileSync(path, "utf8"), content);
      const crossBackend = { ...input, scenario: "herdr-cross-backend" };
      await assert.rejects(writeHerdrCorePublicSummary(directory, crossBackend), /provenance/);
      await assert.rejects(
        writeHerdrCorePublicSummary(directory, { ...crossBackend, tui: "/private/test-fixture" }),
        /provenance/,
      );
      await writeHerdrCorePublicSummary(directory, { ...crossBackend, tui: "0.9.5" });
      const crossSummary = readFileSync(join(directory, "herdr-cross-backend.json"), "utf8");
      assert.deepEqual(JSON.parse(crossSummary).runtime, {
        pi: input.pi,
        herdrCore: input.core,
        herdr: "0.9.5",
      });
      assert.doesNotMatch(crossSummary, /privatePath|must not publish|test-fixture/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

const user = (content) => ({ role: "user", content });
const lead = (...messages) => decide("herdr-core-lead", { messages });
const agent = (...messages) => decide("herdr-core-agent", { messages });

test("Core Manager descriptor identity matches the persisted Core binding shape", () => {
  const expected = {
    piSessionId: "pi-session",
    canonicalRepoKey: "/private/repo/.git",
    sessionFile: "/private/profile/sessions/pi-session.jsonl",
    coreIdentity: { coreId: "a".repeat(32), endpoint: "/private/core.sock", generation: 1 },
    process: { pid: 123, address: "/private/terminal.sock", created: 456 },
  };
  const status = {
    live: true,
    descriptor: {
      piSessionId: expected.piSessionId,
      canonicalRepoKey: expected.canonicalRepoKey,
      nativeIdentity: {
        backend: "core",
        binding: {
          server: {
            id: expected.coreIdentity.coreId,
            endpoint: expected.coreIdentity.endpoint,
            socket: "socket-identity",
            pid: 789,
            birth: "server-birth",
            peer: "peer-identity",
          },
          session: { id: expected.piSessionId, path: expected.sessionFile },
          process: {
            pid: expected.process.pid,
            address: expected.process.address,
            created: expected.process.created,
            birth: "process-birth",
            cwd: "/private/repo",
          },
        },
      },
    },
  };

  assert.equal("generation" in status.descriptor.nativeIdentity.binding.server, false);
  assert.equal(coreManagerDescriptorMatches(status, expected), true);
  for (const [label, change] of [
    ["live status", (copy) => (copy.live = false)],
    ["repository key", (copy) => (copy.descriptor.canonicalRepoKey += "-other")],
    ["Pi session", (copy) => (copy.descriptor.piSessionId = "other")],
    [
      "Core server ID",
      (copy) => (copy.descriptor.nativeIdentity.binding.server.id = "b".repeat(32)),
    ],
    [
      "Core endpoint",
      (copy) => (copy.descriptor.nativeIdentity.binding.server.endpoint += "-other"),
    ],
    ["process PID", (copy) => (copy.descriptor.nativeIdentity.binding.process.pid += 1)],
    [
      "process address",
      (copy) => (copy.descriptor.nativeIdentity.binding.process.address += "-other"),
    ],
    ["process birth time", (copy) => (copy.descriptor.nativeIdentity.binding.process.created += 1)],
    ["bound Pi session", (copy) => (copy.descriptor.nativeIdentity.binding.session.id = "other")],
    ["session file", (copy) => (copy.descriptor.nativeIdentity.binding.session.path += "-other")],
  ]) {
    const mismatched = structuredClone(status);
    change(mismatched);
    assert.equal(coreManagerDescriptorMatches(mismatched, expected), false, label);
  }
});

test("Smoke diagnostics redact error, cause, stack, and every stalled progress surface", () => {
  const secret =
    "prompt C:\\Users\\alice\\secret.txt /Users/alice/private/claim http://127.0.0.1:8123/secret 123e4567-e89b-12d3-a456-426614174000 abcdefghijklmnopqrstuvwxyz123456";
  const error = new Error(secret, { cause: new TypeError(secret) });
  error.code = "SMOKE_STALLED";
  error.stack = `Error: ${secret}\n    at usefulStage (C:\\Users\\alice\\repo\\smoke.mjs:4:2)\n    at ignored (http://127.0.0.1:8123/private)`;
  error.smoke = {
    stage: "herdr-core-delegate",
    elapsedMs: 1200,
    inactiveMs: 400,
    lastProgress: { phase: "waiting-for-result", sessionId: "private-session", text: secret },
    lastEvidence: { endpoint: "http://127.0.0.1:8123/private", reason: "useful-evidence" },
    lastObservationError: secret,
  };
  const diagnostic = formatSmokeFailure(error, "ignored-stage");
  for (const privatePart of [
    "Users\\alice",
    "/Users/alice",
    "127.0.0.1",
    "secret.txt",
    "123e4567",
    "abcdefghijklmnopqrstuvwxyz",
    "private-session",
  ])
    assert.equal(diagnostic.includes(privatePart), false, privatePart);
  assert.match(diagnostic, /stage: herdr-core-delegate/u);
  assert.match(diagnostic, /waiting-for-result/u);
  assert.match(diagnostic, /useful-evidence/u);
  assert.match(diagnostic, /<redacted>/u);
});

test("Smoke diagnostics reject private-looking stage identifiers", () => {
  for (const stage of ["workspace-private123", "session_abc123"]) {
    const error = new Error("failure");
    error.smoke = { stage };
    assert.match(formatSmokeFailure(error, stage), /^stage: not recorded\n/u);
  }
});

test("Loopback refusal exposes a bounded reason while sanitizing its nested cause", () => {
  assert.equal(
    herdrCoreFailureReason(new Error("Unexpected request")),
    "request-validation-refused",
  );
  assert.equal(
    herdrCoreFailureReason(new Error("Uncorrelated tool result: mismatch")),
    "request-correlation-refused",
  );
  assert.equal(
    herdrCoreFailureReason(new Error("Provider request too large")),
    "request-size-refused",
  );
  assert.equal(herdrCoreFailureReason(new Error("network unavailable")), "fixture-handler-error");
  for (const [message, reason] of [
    ["Uncorrelated tool result: mismatch", "request-correlation-refused"],
    ["Provider request too large", "request-size-refused"],
    ["Herdr Core Agent did not receive the exact smoke task", "agent-task-mismatch"],
    ["Unexpected Herdr Core Lead prompt", "lead-prompt-mismatch"],
    ["Herdr Core delegation refused", "delegation-refused"],
    ["Herdr Core Lead did not receive the expected Agent result", "agent-result-mismatch"],
    ["Uncorrelated Herdr Core delegation; refusing to retry", "delegation-uncorrelated"],
    ["Faux decision selected an unavailable tool", "fixture-tool-unavailable"],
    ["Unexpected faux response", "fixture-response-invalid"],
  ]) {
    const distinguishable = new Error("Loopback provider refused the smoke request");
    distinguishable.reason = herdrCoreFailureReason(new Error(message));
    assert.ok(
      formatSmokeFailure(distinguishable, "herdr-core-provider").includes(`reason: ${reason}`),
    );
  }
  const refusal = new Error("Loopback provider refused the smoke request", {
    cause: new Error(
      "Unexpected request in /Users/alice/private C:\\Users\\alice\\prompt.txt token abcdefghijklmnopqrstuvwxyz123456",
    ),
  });
  refusal.reason = herdrCoreFailureReason(refusal.cause);
  const diagnostic = formatSmokeFailure(refusal, "herdr-core-provider");
  assert.match(diagnostic, /reason: request-validation-refused/u);
  assert.doesNotMatch(
    diagnostic,
    /Unexpected request|Users\\alice|private|prompt.txt|abcdefghijklmnopqrstuvwxyz/u,
  );
  const report = sanitizedFailureEvidence(
    { scenario: "herdr-core", simulated: true, stage: "herdr-core-provider" },
    { error: refusal },
    "FAIL",
    "PASS",
    {},
  );
  assert.equal(report.errorReason, "request-validation-refused");
  assert.deepEqual(report.errorCause, {
    name: "Error",
    message: "<redacted>",
  });
});

test("Core declaration evidence requires the initial Lead request and its exact recorded turn", async () => {
  const model = "herdr-core-lead";
  const turn = user("HERDR_CORE_SMOKE delegate");
  const failure = (messages) => {
    try {
      herdrCoreCompletion({ model, messages }, [model]);
    } catch (cause) {
      return { cause, reason: herdrCoreFailureReason(cause, "fixture-completion") };
    }
    assert.fail("expected unavailable tool");
  };
  const error = failure([turn]);
  const cwd = "PRIVATE_CWD";
  const system = {
    role: "system",
    content: "PRIVATE_PROMPT",
    toolsAdded: [{ name: "delegate_agent" }],
  };
  const id = "PRIVATE_ID";
  const initialCoreDeclaration = async (...args) =>
    (await initialCoreEvidence(...args))?.declaration ?? "unknown";
  const read =
    (...messages) =>
    async () => ({
      id,
      contents: [
        { type: "session", cwd, id },
        ...messages.map((message) =>
          message.type === "custom" || message.type === "message"
            ? message
            : { type: "message", message },
        ),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    });
  for (const [messages, expected] of [
    [[system, turn], "present"],
    [[system, { role: "system", toolsRemoved: system.toolsAdded }, turn], "absent"],
    [[{ role: "system" }, turn], "absent"],
    [[{ ...system, toolsAdded: [{}] }, turn], "unknown"],
    [[turn], "unknown"],
    [[system, user("PRIVATE_OTHER")], "unknown"],
    [[system, turn, turn], "unknown"],
    [[system, turn, system], "unknown"],
  ])
    assert.equal(await initialCoreDeclaration(error, read(...messages), cwd), expected);
  assert.equal(
    await initialCoreDeclaration(failure([turn, turn]), read(system, turn), cwd),
    "unknown",
  );
  assert.equal(await initialCoreDeclaration(error, read(system, turn), "other"), "unknown");
  const custom = (customType, data) => ({ type: "custom", customType, data });
  const checkpoint = custom("pi-herdsman-lead-execution", {
    sessionId: id,
    mode: "flexible",
    leadTools: [],
  });
  const sections = {
    pi_herdsman_lead_execution: "PRIVATE_PROFILE",
    agent_definitions: "PRIVATE_ROSTER",
  };
  const start = { ...system, timestamp: 1, sections };
  const state = custom("pi_herdsman_state_error", { error: "PRIVATE_STATE" });
  const assistantError = { role: "assistant", stopReason: "error" };
  const good = await initialCoreEvidence(
    error,
    read(checkpoint, start, turn, assistantError, state),
    cwd,
  );
  assert.deepEqual(good, {
    declaration: "present",
    checkpoint: "flexible",
    profile: "present",
    roster: "present",
    beforeCheckpoint: [],
    beforeUser: [],
    afterUser: [],
  });
  const definition = (message) => custom("pi_herdsman_definition_error", { error: message });
  const failed = await initialCoreEvidence(
    error,
    read(
      definition("Error: Cannot resolve private repository for PRIVATE_PATH: PRIVATE_DETAIL"),
      checkpoint,
      definition("Error: lead definition flexible-lead not found"),
      definition("PRIVATE_ERROR"),
      state,
      state,
      custom("pi_herdsman_role_error", {}),
      start,
      {
        role: "system",
        timestamp: 2,
        toolsRemoved: system.toolsAdded,
        sections: { pi_herdsman_lead_execution: null, agent_definitions: null },
      },
      turn,
    ),
    cwd,
  );
  assert.deepEqual(failed, {
    declaration: "absent",
    checkpoint: "flexible",
    profile: "absent",
    roster: "absent",
    beforeCheckpoint: ["definition-git"],
    beforeUser: ["definition-git", "definition-missing", "definition-other", "state", "role"],
    afterUser: [],
  });
  const report = (coreEvidence) =>
    formatSmokeFailure(
      { ...error, coreEvidence, handlerStage: "fixture-completion" },
      "herdr-core-delegate",
    );
  assert.match(
    report(good),
    /Lead checkpoint: flexible\nprofile section: present\nroster section: present\nerrors before user entry: none\n  of which before checkpoint: none\nerrors after user entry: none/u,
  );
  assert.match(
    report(failed),
    /errors before user entry: definition-git,definition-missing,definition-other,role,state/u,
  );
  const later = await initialCoreEvidence(
    error,
    read(checkpoint, start, definition("PRIVATE_ERROR"), turn, state, assistantError),
    cwd,
  );
  assert.deepEqual(later, { ...good, beforeUser: ["definition-other"], afterUser: ["state"] });
  assert.match(
    report(later),
    /errors before user entry: definition-other\n  of which before checkpoint: none\nerrors after user entry: state/u,
  );
  assert.match(report(failed), /of which before checkpoint: definition-git\n/u);
  assert.doesNotMatch(report(failed), /PRIVATE_/u);
  const applied = { registered: true, selected: false, active: false, reason: "git-exit" };
  const decision = {
    ...custom("pi_herdsman_initial_delegation", { sessionId: id, userId: "user", ...applied }),
    parentId: "user",
  };
  const request = { type: "message", id: "user", message: turn };
  const absent = { role: "system", sections };
  const observe = (...records) =>
    initialCoreEvidence(error, read(checkpoint, absent, ...records), cwd);
  const denied = await observe(request, decision, assistantError);
  assert.deepEqual(denied.applied, applied);
  for (const reason of [
    "git-timeout-sample-launcher",
    "git-timeout-sample-git",
    "git-timeout-sample-unknown",
  ]) {
    const timedOut = await observe(request, { ...decision, data: { ...decision.data, reason } });
    assert.ok(report(timedOut).includes(reason));
  }
  assert.match(report(denied), /final delegation .*yes\/no\/no, git-exit/u);
  for (const records of [
    [decision, request],
    [request, decision, decision],
    [request, assistantError, decision],
    [request, decision, assistantError, decision],
    [request, { ...decision, parentId: "other" }],
    [request, { ...decision, id: "user" }],
    ...[
      { sessionId: "other" },
      { userId: "other" },
      { active: 0 },
      { reason: "PRIVATE_ERROR" },
    ].map((patch) => [request, { ...decision, data: { ...decision.data, ...patch } }]),
  ]) {
    const ambiguous = await observe(...records);
    assert.equal(ambiguous.applied, undefined);
    assert.match(report(ambiguous), /final delegation .*unknown/u);
  }
  for (const patch of [{ reason: "PRIVATE_ERROR" }, { active: "PRIVATE_PATH" }])
    assert.doesNotMatch(report({ ...denied, applied: { ...applied, ...patch } }), /PRIVATE_/u);
  const malformed = await initialCoreEvidence(
    error,
    read({ ...start, sections: "PRIVATE_SECTIONS" }, turn),
    cwd,
  );
  assert.equal(malformed.profile, "unknown");
  assert.equal(malformed.roster, "unknown");
  assert.match(report(malformed), /of which before checkpoint: unknown/u);
  const mismatched = await read(checkpoint, start, turn)();
  assert.equal(
    await initialCoreEvidence(error, async () => ({ ...mismatched, id: "other" }), cwd),
    undefined,
  );
  for (const checkpoints of [
    [checkpoint, checkpoint],
    [{ ...checkpoint, data: { sessionId: "other", mode: "flexible" } }],
  ])
    assert.equal(
      (await initialCoreEvidence(error, read(...checkpoints, start, turn), cwd)).checkpoint,
      "unknown",
    );
  assert.equal(
    await initialCoreDeclaration(
      error,
      async () => {
        throw new Error("PRIVATE_PATH");
      },
      cwd,
    ),
    "unknown",
  );
});

test("Loopback handler diagnostics retain only allowlisted stage and reason codes", async (t) => {
  const model = "herdr-core-lead";
  const messages = [user("HERDR_CORE_SMOKE delegate")];
  const tools = [{ function: { name: "delegate_agent" } }];
  const { delta } = herdrCoreCompletion({ model, messages, tools }, [model]);
  const result = { role: "tool", tool_call_id: delta.tool_calls[0].id, content: "accepted" };
  const failed = user("Agent result · agent=smoke-herdr-core-agent · status=failed PRIVATE_RESULT");
  const oversizedContent = "PRIVATE_OVERSIZED_CONTENT".repeat(Math.ceil((1024 * 1024 + 1) / 25));
  for (const [body, reason, handlerStage, fixture, catalog] of [
    ["{", "fixture-handler-error", "body-parse"],
    ...[
      [undefined, "absent"],
      [null, "null"],
      [[], "empty"],
      [[{ function: { name: "PRIVATE_TOOL" } }], "wrong"],
    ].map(([tools, catalog]) => [
      JSON.stringify({ model, messages, tools }),
      "fixture-tool-unavailable",
      "fixture-completion",
      undefined,
      catalog,
    ]),
    [
      JSON.stringify({ model, messages: [...messages, delta, result, failed] }),
      "agent-not-completed",
      "fixture-completion",
    ],
    ["{}", "fixture-assertion", "fixture-completion", () => assert.fail("PRIVATE_ASSERTION")],
    [
      JSON.stringify({
        model,
        messages: [
          { role: "assistant", tool_calls: [{ function: { arguments: "PRIVATE_JSON" } }] },
        ],
      }),
      "fixture-syntax-error",
      "fixture-completion",
    ],
    [JSON.stringify({ model, messages: [null] }), "fixture-type-error", "fixture-completion"],
    [
      JSON.stringify({ model: "unknown", messages: [] }),
      "request-validation-refused",
      "request-validation",
    ],
    [oversizedContent, "request-size-refused", "request-read"],
  ]) {
    const provider = await startHerdrCoreProvider([model], fixture);
    t.after(() => provider.close());
    const response = await fetch(provider.config.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, 400);
    assert.throws(
      () => provider.verify(),
      (error) => {
        const diagnostic = formatSmokeFailure(error, "herdr-core-provider");
        if (catalog) {
          assert.match(diagnostic, new RegExp("request catalog: " + catalog, "u"));
          assert.equal(error.cause.initialLead, true);
          error.coreEvidence = {
            declaration: "PRIVATE_DECLARATION",
            checkpoint: "PRIVATE_MODE",
            profile: "PRIVATE_PROFILE",
            roster: "PRIVATE_ROSTER",
            beforeCheckpoint: ["PRIVATE_ERROR"],
            beforeUser: ["PRIVATE_ERROR"],
            afterUser: ["PRIVATE_ERROR"],
          };
          error.catalog = "PRIVATE_CATALOG";
          const detail = formatSmokeFailure(error, "herdr-core-delegate");
          assert.match(detail, /request catalog: unknown/u);
          assert.match(detail, /Pi delegate_agent declaration: unknown/u);
          assert.doesNotMatch(detail, /PRIVATE_/u);
        } else assert.doesNotMatch(diagnostic, /request catalog/u);
        assert.match(diagnostic, new RegExp(`handler stage: ${handlerStage}`, "u"));
        assert.match(diagnostic, new RegExp(`reason: ${reason}`, "u"));
        assert.ok(diagnostic.length <= 8192);
        assert.doesNotMatch(diagnostic, /PRIVATE_/u);
        return true;
      },
    );
  }

  const synthetic = new Error(
    "PRIVATE_PROMPT /Users/alice/private/request.json token abcdefghijklmnopqrstuvwxyz123456",
  );
  const refusal = new Error("Loopback provider refused the smoke request", { cause: synthetic });
  refusal.reason = "fixture-handler-error";
  refusal.handlerStage = "response-write";
  const diagnostic = formatSmokeFailure(refusal, "herdr-core-provider");
  assert.match(diagnostic, /handler stage: response-write/u);
  assert.match(diagnostic, /reason: fixture-handler-error/u);
  assert.ok(diagnostic.length <= 8192);
  assert.deepEqual(
    sanitizedFailureEvidence(
      { scenario: "herdr-core", simulated: true, stage: "herdr-core-provider" },
      { error: refusal },
      "FAIL",
      "PASS",
      {},
    ).errorHandlerStage,
    "response-write",
  );
  for (const secret of [
    "PRIVATE_PROMPT",
    "Users/alice",
    "request.json",
    "abcdefghijklmnopqrstuvwxyz123456",
  ])
    assert.equal(diagnostic.includes(secret), false, secret);
  refusal.handlerStage = "PRIVATE_PROMPT";
  assert.doesNotMatch(
    formatSmokeFailure(refusal, "herdr-core-provider"),
    /handler stage: PRIVATE_PROMPT/u,
  );
});

test("Smoke diagnostics redact unknown text and enforce a total output budget", () => {
  const error = new Error("prompt=PRIVATE_PROMPT workspace=wksp_PRIVATE");
  error.code = "SMOKE_STALLED";
  error.reason = "request-validation-refused";
  error.smoke = {
    stage: "herdr-core-delegate",
    elapsedMs: 1,
    inactiveMs: 1,
    lastProgress: {
      phase: "waiting-for-result",
      prompt: "PRIVATE_PROMPT",
      workspace: "wksp_PRIVATE",
      pid: 123456,
      "session-123456": "metadata",
      a: "/tmp",
      b: "~/secret",
    },
    lastEvidence: {
      reason: "useful-evidence",
      nested: { cause: { message: "PRIVATE_PROMPT /tmp ~/secret" } },
    },
    lastObservationError: "PRIVATE_PROMPT",
  };
  const diagnostic = formatSmokeFailure(error, "ignored");
  assert.ok(diagnostic.length <= 8192);
  for (const secret of ["PRIVATE_PROMPT", "wksp_PRIVATE", "/tmp", "~/secret"])
    assert.equal(diagnostic.includes(secret), false, secret);
  assert.match(diagnostic, /reason: request-validation-refused/u);
  assert.match(diagnostic, /phase.*waiting-for-result/u);
  assert.doesNotMatch(diagnostic, /123456|session-/u);

  error.smoke.lastProgress = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [
      `branch${i}`,
      Object.fromEntries(
        Array.from({ length: 30 }, (_, j) => [`field${j}`, "PRIVATE_PROMPT".repeat(50)]),
      ),
    ]),
  );
  error.smoke.lastEvidence = error.smoke.lastProgress;
  const dense = formatSmokeFailure(error, "ignored");
  assert.ok(dense.length <= 8192);
  assert.match(dense, /reason: request-validation-refused/u);
  assert.doesNotMatch(dense, /PRIVATE_PROMPT/u);
});

test("Smoke failure diagnostics retain bounded stack frames", () => {
  const error = new TypeError("bounded failure");
  error.stack = [
    "TypeError: bounded failure",
    "    at observe (scripts/smoke.mjs:14770:31)",
    ...Array.from({ length: 12 }, (_, index) => `    at frame${index} (frame.js:${index + 1}:1)`),
    "    at ignored (ignored.js:1:1)",
  ].join("\n");
  const diagnostic = formatSmokeFailure(error, "core-manager-activation");
  assert.match(diagnostic, /stage: core-manager-activation/u);
  assert.match(diagnostic, /at observe/u);
  assert.doesNotMatch(diagnostic, /scripts\/smoke|ignored\.js/u);
});

test("Core Manager screen errors redact paths with spaces through the end of the line", () => {
  for (const [path, placeholder] of [
    ["/private/Private User/private folder/file.txt", "<absolute-path>"],
    [homedir() + "/Private User/private folder/file.txt", "<absolute-path>"],
    ["~/Private User/private folder/file.txt", "<home-relative-path>"],
  ]) {
    const screen =
      "Error: ManagerError: failed for " + path + " private-path-suffix following-private-text";
    const line = parseCoreManagerErrorLine(screen);
    const indicators = coreManagerScreenIndicators(screen).transitionError;
    assert.ok(line);
    assert.ok(line.startsWith("Error: ManagerError: failed for " + placeholder));
    for (const diagnostic of [line, indicators.message, indicators.surfacedLine]) {
      assert.doesNotMatch(
        diagnostic,
        /Private User|private folder|file\.txt|private-path-suffix|following-private-text/u,
      );
      assert.ok(diagnostic.includes(placeholder));
    }
  }
});

test("Core Manager activation passes through live production-shaped status without server generation", async () => {
  const expected = {
    piSessionId: "pi-session",
    canonicalRepoKey: "/private/repo/.git",
    sessionFile: "/private/profile/sessions/pi-session.jsonl",
    coreIdentity: { coreId: "a".repeat(32), endpoint: "/private/core.sock", generation: 1 },
    process: { pid: 123, address: "/private/terminal.sock", created: 456 },
  };
  const status = {
    descriptor: {
      piSessionId: expected.piSessionId,
      canonicalRepoKey: expected.canonicalRepoKey,
      nativeIdentity: {
        backend: "core",
        binding: {
          server: { id: expected.coreIdentity.coreId, endpoint: expected.coreIdentity.endpoint },
          session: { id: expected.piSessionId, path: expected.sessionFile },
          process: expected.process,
        },
      },
    },
    live: true,
  };
  assert.equal("generation" in status.descriptor.nativeIdentity.binding.server, false);

  const observed = await observeCoreManagerActivation({
    verifyProvider: () => {},
    readStatus: async () => status,
    readScreen: async () => ({ text: "" }),
  });

  assert.equal(observed.status, status);
  assert.deepEqual(observed.status, { descriptor: status.descriptor, live: true });
  assert.equal(observed.descriptor, "live");
  assert.equal(coreManagerDescriptorMatches(observed.status, expected), true);
});

test("Core Manager activation observations preserve missing data as unknown evidence", async () => {
  const absentStatus = await observeCoreManagerActivation({
    verifyProvider: () => {},
    readStatus: async () => undefined,
    readScreen: async () => ({ text: "" }),
  });
  assert.equal(absentStatus.descriptor, "absent");
  assert.deepEqual(absentStatus.errors, []);

  const missingScreen = await observeCoreManagerActivation({
    verifyProvider: () => {},
    readStatus: async () => undefined,
    readScreen: async () => undefined,
  });
  assert.equal(missingScreen.descriptor, "unknown");
  assert.equal(missingScreen.indicators, null);
  assert.deepEqual(missingScreen.errors, ["terminal-read-missing-text"]);

  const malformedStatus = await observeCoreManagerActivation({
    verifyProvider: () => {},
    readStatus: async () => ({ descriptor: {}, live: "yes" }),
    readScreen: async () => ({ text: "" }),
  });
  assert.equal(malformedStatus.descriptor, "unknown");
  assert.deepEqual(malformedStatus.errors, ["manager-status-malformed"]);
});

test("Core Manager activation stops observing after a prerequisite throws", async () => {
  for (const [failure, reason, expected] of [
    ["provider", "provider-verification-failed", ["provider"]],
    ["status", "manager-status-unavailable", ["provider", "status"]],
  ]) {
    const calls = [];
    const observe = (step) => {
      calls.push(step);
      if (step === failure) throw new Error(reason);
    };
    const result = await observeCoreManagerActivation({
      verifyProvider: () => observe("provider"),
      readStatus: async () => observe("status"),
      readScreen: async () => observe("screen"),
    });
    assert.deepEqual(calls, expected);
    assert.deepEqual(result, {
      status: undefined,
      descriptor: "unknown",
      indicators: null,
      errors: [reason],
    });
  }
});

test("Core Manager activation accepts the initial notification, not already-active feedback", () => {
  const initial = coreManagerScreenIndicators("Manager mode active.");
  assert.deepEqual(initial.commandFeedback, ["manager-activated"]);
  assert.equal(initial.commandFeedback.includes("manager-activated"), true);

  const alreadyActive = coreManagerScreenIndicators("Manager mode is already active.");
  assert.deepEqual(alreadyActive.commandFeedback, ["manager-already-active"]);
  assert.equal(alreadyActive.commandFeedback.includes("manager-activated"), false);
});

test("Core Manager diagnostics retain only bounded indicator labels", () => {
  assert.deepEqual(
    coreManagerScreenIndicators("Manager mode is already active. HERDR_SOCKET_PATH is required"),
    {
      commandFeedback: ["manager-already-active"],
      transitionError: {
        category: "socket-path-required",
        name: null,
        message: "HERDR_SOCKET_PATH is required",
      },
      transition: ["socket-path-required"],
      managerActive: true,
    },
  );
  assert.deepEqual(coreManagerScreenIndicators("private arbitrary content"), {
    commandFeedback: [],
    transitionError: null,
    transition: [],
    managerActive: false,
  });
  assert.deepEqual(
    coreManagerScreenIndicators(
      "Error: AuthorityError: failed under /Users/alice/private/claim 123e4567-e89b-12d3-a456-426614174000 abcdefghijklmnopqrstuvwxyz123456",
    ).transitionError,
    {
      category: "unclassified",
      name: "AuthorityError",
      message: "failed under <absolute-path>",
      surfacedLine: "Error: AuthorityError: failed under <absolute-path>",
    },
  );
  assert.equal(
    coreManagerScreenIndicators("Error: AuthorityError: " + "x ".repeat(200)).transitionError
      .message.length,
    240,
  );
  assert.equal(
    parseCoreManagerErrorLine(
      `noise\n\u001b[31mError:\u0000 AuthorityError: /Users/alice/private C:\\private\\x 123e4567-e89b-12d3-a456-426614174000 abcdefghijklmnopqrstuvwxyz123456\u001b[0m`,
    ),
    "Error: AuthorityError: <absolute-path>",
  );
  assert.equal(parseCoreManagerErrorLine("private screen content"), undefined);
  assert.equal(
    parseCoreManagerErrorLine(`Error: AuthorityError: ${homedir()}/private`),
    "Error: AuthorityError: <absolute-path>",
  );
  assert.equal(parseCoreManagerErrorLine("Error: AuthorityError: " + "x ".repeat(300)).length, 240);
  assert.deepEqual(
    coreManagerScreenIndicators("Error: Manager identity changed during activation")
      .transitionError,
    {
      category: "manager-identity-changed",
      name: null,
      message: "Manager identity changed during activation",
      surfacedLine: "Error: Manager identity changed during activation",
    },
  );
});

test("Herdr Core is an explicit opt-in", () => {
  assert.equal(parseSmokeArgs([]).scenario, "herdr-tui");
  assert.equal(parseSmokeArgs(["herdr-tui", "--simulated"]).scenario, "herdr-tui");
  for (const flags of [[], ["--simulated"]]) {
    assert.equal(parseSmokeArgs(["herdr-core", ...flags]).scenario, "herdr-core");
  }
  assert.equal(
    parseSmokeArgs(["herdr-cross-backend", "--simulated"]).scenario,
    "herdr-cross-backend",
  );
  for (const oldName of ["core", "core-app", "core-manager-tui", "core-manager"])
    assert.throws(() => parseSmokeArgs([oldName, "--simulated"]), /unknown smoke scenario/u);
  assert.equal(
    parseSmokeArgs(["herdr-core-supervision", "--simulated"]).scenario,
    "herdr-core-supervision",
  );
});

test("Core Manager readiness turn returns exact READY without tools", () => {
  const { delta, finish } = herdrCoreCompletion(
    { model: "core-manager-lead", messages: [user("CORE_MANAGER_READINESS_TURN")], tools: [] },
    ["core-manager-lead"],
  );
  assert.deepEqual(delta, { role: "assistant", content: "READY" });
  assert.equal(finish, "stop");
  assert.deepEqual(
    herdrCoreCompletion(
      {
        model: "core-manager-lead",
        messages: [
          { role: "user", content: [{ type: "text", text: "CORE_MANAGER_READINESS_TURN" }] },
        ],
        tools: [],
      },
      ["core-manager-lead"],
    ),
    { delta: { role: "assistant", content: "READY" }, finish: "stop" },
  );
});

test("Herdr Core wire adapter preserves call IDs and fails closed on unknown tools", () => {
  const model = "herdr-core-lead";
  const request = { model, messages: [user("HERDR_CORE_SMOKE delegate")] };
  assert.throws(() => herdrCoreCompletion(request, [model]), /unavailable tool/u);
  const tools = [{ function: { name: "delegate_agent" } }];
  const { delta, finish } = herdrCoreCompletion({ ...request, tools }, [model]);
  const [call] = delta.tool_calls;
  assert.equal(finish, "tool_calls");
  assert.equal(call.function.name, "delegate_agent");
  assert.equal(JSON.parse(call.function.arguments).label, "smoke-herdr-core-agent");
  request.messages.push(delta, { role: "tool", content: "accepted", tool_call_id: call.id });
  assert.equal(herdrCoreCompletion(request, [model]).finish, "stop");
  request.messages.at(-1).tool_call_id = "other";
  assert.throws(() => herdrCoreCompletion(request, [model]), /Uncorrelated tool result/u);
});

test("Core runtime evidence requires exact hello and connected endpoint identity", () => {
  const identity = {
    coreId: "a".repeat(32),
    generation: 1,
    version: "0.1.23",
    endpoint: "/private/smoke/hc.sock",
  };
  assert.deepEqual(verifyHerdrCoreIdentity(identity), identity);
  for (const invalid of [
    { ...identity, coreId: "path-derived" },
    { ...identity, generation: undefined },
    { ...identity, version: "" },
    { ...identity, endpoint: "" },
  ])
    assert.throws(() => verifyHerdrCoreIdentity(invalid), /runtime identity not proven/u);
  assert.equal(
    sanitizeHerdrCorePublicText("failed at " + identity.endpoint, identity.endpoint),
    "failed at <core-endpoint>",
  );
});

test("Herdr Core lead verification refuses a changed terminal generation", () => {
  const launch = { name: "smoke-lead", cwd: "/isolated", argv: ["/pi"] };
  const target = { address: "t1", pid: 10, created_ms: 20 };
  const terminal = {
    ...launch,
    ...target,
    parent: null,
    rm: false,
    state: "live",
    foreground: { pid: 10, cwd: launch.cwd },
  };
  assert.equal(verifyHerdrCoreLead(terminal, launch, target), true);
  assert.throws(
    () => verifyHerdrCoreLead({ ...terminal, created_ms: 21 }, launch, target),
    /identity not proven/u,
  );
  assert.equal(
    verifyHerdrCoreLead(
      { ...terminal, foreground: { ...terminal.foreground, pid: 11 } },
      launch,
      target,
    ),
    false,
  );
});

test("Herdr Core script delegates once, waits, and requires a correlated result", () => {
  const start = user("HERDR_CORE_SMOKE delegate");
  const delegation = lead(start);
  const call = delegation.content[0];
  assert.equal(call.name, "delegate_agent");
  assert.deepEqual(call.arguments, {
    definition: "smoke-herdr-core-agent",
    label: "smoke-herdr-core-agent",
    task: "HERDR_CORE_SMOKE: Return exactly HERDR_CORE_AGENT_COMPLETED.",
  });
  assert.equal(agent(user(call.arguments.task)).content[0].text, "HERDR_CORE_AGENT_COMPLETED");
  assert.throws(() => agent(start), /exact smoke task/u);
  const accepted = { role: "toolResult", toolName: call.name, toolCallId: call.id };
  assert.equal(lead(start, delegation, accepted).content[0].type, "text");
  const handoff = user(
    "Agent result · agent=smoke-herdr-core-agent · definition=smoke-herdr-core-agent · status=completed\n\n" +
      "Result ref: result:smoke-herdr-core-agent#1\n\nHERDR_CORE_AGENT_COMPLETED\n\nDelegation status: resolved.",
  );
  assert.equal(
    lead(start, delegation, accepted, handoff).content[0].text,
    "HERDR_CORE_LEAD_COMPLETED",
  );
  assert.throws(
    () => lead(start, delegation, { ...accepted, toolCallId: "other" }, handoff),
    /refusing to retry/u,
  );
  assert.throws(
    () => lead(start, delegation, { ...accepted, isError: true }),
    /Failed delegate_agent/u,
  );
  const refusal = {
    ...accepted,
    isError: false,
    content: [
      {
        type: "text",
        text: "Agent delegate failed.\nCategory: invalid_request\nMessage: Error: Core binding refused: launch requires an endpoint-instance guard before mutation\nOperation: delegate",
      },
    ],
    details: {
      ok: false,
      error: {
        category: "invalid_request",
        message:
          "Error: Core binding refused: launch requires an endpoint-instance guard before mutation",
        operation: "delegate",
      },
      truncated: false,
    },
  };
  assert.throws(() => lead(start, delegation, refusal), /Herdr Core delegation refused/u);
});

test(
  "Herdr Core faux provider uses pinned Pi and dwells only on the leaf",
  { timeout: 22_000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), "herdr-core-provider-"));
    const env = {
      PI_CODING_AGENT_DIR: profile,
      PI_HERDSMAN_CORE_PI: process.execPath,
      PATH: profile,
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(profile, { recursive: true, force: true });
    });
    const handlers = new Map();
    let provider;
    install({
      registerProvider: (registered) => (provider = registered),
      on: (event, handler) => handlers.set(event, handler),
    });
    handlers.get("session_start")(
      {},
      {
        sessionManager: {
          getSessionId: () => "scratch-session",
          getSessionFile: () => join(profile, "scratch.jsonl"),
        },
        model: { provider: "smoke-faux", id: "herdr-core-lead" },
      },
    );
    const observed = JSON.parse(
      readFileSync(
        join(profile, "pi-herdsman", "runtime", "smoke-faux-session-start.jsonl"),
        "utf8",
      ),
    );
    assert.equal(observed.sessionId, "scratch-session");
    assert.equal(observed.sessionFile, join(profile, "scratch.jsonl"));
    assert.equal(observed.model, "herdr-core-lead");
    assert.equal(observed.pid, process.pid);
    const model = provider.getModels().find(({ id }) => id === "herdr-core-lead");
    const response = await provider
      .stream(model, { messages: [user("HERDR_CORE_SMOKE delegate")] })
      .result();
    assert.equal(response.content[0]?.name, "delegate_agent", response.errorMessage);
    const provenance = JSON.parse(
      readFileSync(join(profile, "pi-herdsman", "runtime", "smoke-faux-provenance.jsonl"), "utf8"),
    );
    assert.equal(provenance.piVersion, process.versions.node);

    const leaf = provider.getModels().find(({ id }) => id === "herdr-core-agent");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.timers.reset();
      syncBuiltinESMExports();
    });
    let completed = false;
    const result = provider
      .stream(leaf, {
        messages: [user("HERDR_CORE_SMOKE: Return exactly HERDR_CORE_AGENT_COMPLETED.")],
      })
      .result()
      .then((completion) => {
        completed = true;
        return completion;
      });
    await new Promise(setImmediate);
    t.mock.timers.tick(14_999);
    await new Promise(setImmediate);
    assert.equal(completed, false, "leaf result must wait for App observation");
    t.mock.timers.tick(1);
    const completion = await result;
    assert.equal(
      completion.content[0]?.text,
      "HERDR_CORE_AGENT_COMPLETED",
      completion.errorMessage,
    );
  },
);
