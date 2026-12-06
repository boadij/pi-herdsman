import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import install, { decide } from "./smoke-faux.mjs";
import {
  coreAppCompletion,
  coreAppFailureReason,
  startCoreAppProvider,
  sanitizeCoreAppPublicText,
  verifyCoreAppIdentity,
  verifyCoreAppLead,
  coreRpcResponse,
  coreRpcExtensionError,
} from "./core-app-smoke.mjs";
import {
  coreManagerScreenIndicators,
  coreManagerStatusTools,
  parseCoreManagerErrorLine,
  formatSmokeFailure,
  coreManagerSmokePassSummary,
  sanitizedFailureEvidence,
  observeCoreManagerActivation,
  parseSmokeArgs,
  coreManagerDescriptorMatches,
} from "./smoke.mjs";

const user = (content) => ({ role: "user", content });
const lead = (...messages) => decide("core-app-lead", { messages });
const agent = (...messages) => decide("core-app-agent", { messages });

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
            argv: [],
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
  const secret = "prompt C:\\Users\\alice\\secret.txt /Users/alice/private/claim http://127.0.0.1:8123/secret 123e4567-e89b-12d3-a456-426614174000 abcdefghijklmnopqrstuvwxyz123456";
  const error = new Error(secret, { cause: new TypeError(secret) });
  error.code = "SMOKE_STALLED";
  error.stack = `Error: ${secret}\n    at usefulStage (C:\\Users\\alice\\repo\\smoke.mjs:4:2)\n    at ignored (http://127.0.0.1:8123/private)`;
  error.smoke = {
    stage: "core-app-delegate", elapsedMs: 1200, inactiveMs: 400,
    lastProgress: { phase: "waiting-for-result", sessionId: "private-session", text: secret },
    lastEvidence: { endpoint: "http://127.0.0.1:8123/private", reason: "useful-evidence" },
    lastObservationError: secret,
  };
  const diagnostic = formatSmokeFailure(error, "ignored-stage");
  for (const privatePart of ["Users\\alice", "/Users/alice", "127.0.0.1", "secret.txt", "123e4567", "abcdefghijklmnopqrstuvwxyz", "private-session"])
    assert.equal(diagnostic.includes(privatePart), false, privatePart);
  assert.match(diagnostic, /stage: core-app-delegate/u);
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

test("Core Manager PASS summary does not claim unattempted conflict coverage", () => {
  assert.equal(
    coreManagerSmokePassSummary(),
    "smoke core-manager: PASS (native Core Manager activation, status, and normal release)",
  );
  assert.doesNotMatch(coreManagerSmokePassSummary(), /conflict/u);
});

test("Loopback refusal exposes a bounded reason while sanitizing its nested cause", () => {
  assert.equal(coreAppFailureReason(new Error("Unexpected request")), "request-validation-refused");
  assert.equal(coreAppFailureReason(new Error("Uncorrelated tool result: mismatch")), "request-correlation-refused");
  assert.equal(coreAppFailureReason(new Error("Provider request too large")), "request-size-refused");
  assert.equal(coreAppFailureReason(new Error("network unavailable")), "fixture-handler-error");
  for (const [message, reason] of [
    ["Uncorrelated tool result: mismatch", "request-correlation-refused"],
    ["Provider request too large", "request-size-refused"],
  ]) {
    const distinguishable = new Error("Loopback provider refused the smoke request");
    distinguishable.reason = coreAppFailureReason(new Error(message));
    assert.ok(formatSmokeFailure(distinguishable, "core-app-provider").includes(`reason: ${reason}`));
  }
  const refusal = new Error("Loopback provider refused the smoke request", {
    cause: new Error("Unexpected request in /Users/alice/private C:\\Users\\alice\\prompt.txt token abcdefghijklmnopqrstuvwxyz123456"),
  });
  refusal.reason = coreAppFailureReason(refusal.cause);
  const diagnostic = formatSmokeFailure(refusal, "core-app-provider");
  assert.match(diagnostic, /reason: request-validation-refused/u);
  assert.doesNotMatch(diagnostic, /Unexpected request|Users\\alice|private|prompt.txt|abcdefghijklmnopqrstuvwxyz/u);
  const report = sanitizedFailureEvidence(
    { scenario: "core-app", simulated: true, stage: "core-app-provider" },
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

test("Loopback handler diagnostics retain only allowlisted stage and reason codes", async (t) => {
  const oversizedContent = "PRIVATE_OVERSIZED_CONTENT".repeat(Math.ceil((1024 * 1024 + 1) / 25));
  for (const [body, reason, handlerStage] of [
    ["{", "fixture-handler-error", "body-parse"],
    [JSON.stringify({ model: "unknown", messages: [] }), "request-validation-refused", "request-validation"],
    [oversizedContent, "request-size-refused", "request-read"],
  ]) {
    const provider = await startCoreAppProvider(["known"]);
    t.after(() => provider.close());
    const response = await fetch(provider.config.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, 400);
    assert.throws(() => provider.verify(), (error) => {
      const diagnostic = formatSmokeFailure(error, "core-app-provider");
      assert.match(diagnostic, new RegExp(`handler stage: ${handlerStage}`, "u"));
      assert.match(diagnostic, new RegExp(`reason: ${reason}`, "u"));
      assert.ok(diagnostic.length <= 8192);
      assert.equal(diagnostic.includes("PRIVATE_OVERSIZED_CONTENT"), false);
      return true;
    });
  }

  const synthetic = new Error("PRIVATE_PROMPT /Users/alice/private/request.json token abcdefghijklmnopqrstuvwxyz123456");
  const refusal = new Error("Loopback provider refused the smoke request", { cause: synthetic });
  refusal.reason = "fixture-handler-error";
  refusal.handlerStage = "response-write";
  const diagnostic = formatSmokeFailure(refusal, "core-app-provider");
  assert.match(diagnostic, /handler stage: response-write/u);
  assert.match(diagnostic, /reason: fixture-handler-error/u);
  assert.ok(diagnostic.length <= 8192);
  assert.deepEqual(
    sanitizedFailureEvidence(
      { scenario: "core-app", simulated: true, stage: "core-app-provider" },
      { error: refusal },
      "FAIL",
      "PASS",
      {},
    ).errorHandlerStage,
    "response-write",
  );
  for (const secret of ["PRIVATE_PROMPT", "Users/alice", "request.json", "abcdefghijklmnopqrstuvwxyz123456"])
    assert.equal(diagnostic.includes(secret), false, secret);
  refusal.handlerStage = "PRIVATE_PROMPT";
  assert.doesNotMatch(formatSmokeFailure(refusal, "core-app-provider"), /handler stage: PRIVATE_PROMPT/u);
});

test("Smoke diagnostics redact unknown text and enforce a total output budget", () => {
  const error = new Error("prompt=PRIVATE_PROMPT workspace=wksp_PRIVATE");
  error.code = "SMOKE_STALLED";
  error.reason = "request-validation-refused";
  error.smoke = {
    stage: "core-app-delegate", elapsedMs: 1, inactiveMs: 1,
    lastProgress: {
      phase: "waiting-for-result", prompt: "PRIVATE_PROMPT", workspace: "wksp_PRIVATE",
      pid: 123456, "session-123456": "metadata", a: "/tmp", b: "~/secret",
    },
    lastEvidence: { reason: "useful-evidence", nested: { cause: { message: "PRIVATE_PROMPT /tmp ~/secret" } } },
    lastObservationError: "PRIVATE_PROMPT",
  };
  const diagnostic = formatSmokeFailure(error, "ignored");
  assert.ok(diagnostic.length <= 8192);
  for (const secret of ["PRIVATE_PROMPT", "wksp_PRIVATE", "/tmp", "~/secret"])
    assert.equal(diagnostic.includes(secret), false, secret);
  assert.match(diagnostic, /reason: request-validation-refused/u);
  assert.match(diagnostic, /phase.*waiting-for-result/u);
  assert.doesNotMatch(diagnostic, /123456|session-/u);

  error.smoke.lastProgress = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [
    `branch${i}`, Object.fromEntries(Array.from({ length: 30 }, (_, j) => [`field${j}`, "PRIVATE_PROMPT".repeat(50)])),
  ]));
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
      assert.doesNotMatch(diagnostic, /Private User|private folder|file\.txt|private-path-suffix|following-private-text/u);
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

  const unavailableStatus = await observeCoreManagerActivation({
    verifyProvider: () => {
      throw new Error("provider unavailable");
    },
    readStatus: async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'data')");
    },
    readScreen: async () => ({ text: "" }),
  });
  assert.equal(unavailableStatus.descriptor, "unknown");
  assert.deepEqual(unavailableStatus.errors, [
    "provider-verification-failed",
    "manager-status-unavailable",
  ]);

  const malformedStatus = await observeCoreManagerActivation({
    verifyProvider: () => {},
    readStatus: async () => ({ descriptor: {}, live: "yes" }),
    readScreen: async () => ({ text: "" }),
  });
  assert.equal(malformedStatus.descriptor, "unknown");
  assert.deepEqual(malformedStatus.errors, ["manager-status-malformed"]);
});

test("Core Manager activation accepts the initial notification, not already-active feedback", () => {
  const initial = coreManagerScreenIndicators("Manager mode active.");
  assert.deepEqual(initial.commandFeedback, ["manager-activated"]);
  assert.equal(initial.commandFeedback.includes("manager-activated"), true);

  const alreadyActive = coreManagerScreenIndicators(
    "Manager mode active · available tool: message_chief.",
  );
  assert.deepEqual(alreadyActive.commandFeedback, ["manager-already-active"]);
  assert.equal(alreadyActive.commandFeedback.includes("manager-activated"), false);
});

test("Core Manager statusTools come only from the successful Pi active-tool probe", () => {
  assert.deepEqual(
    coreManagerStatusTools({
      label: "manager-active",
      tools: ["delegate_agent", "message_chief"],
    }),
    ["message_chief"],
  );
  assert.equal(coreManagerStatusTools(undefined), undefined);
});

test("Core Manager diagnostics retain only bounded indicator labels", () => {
  assert.deepEqual(
    coreManagerScreenIndicators(
      "Manager mode active · available tool: message_chief. HERDR_SOCKET_PATH is required",
    ),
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

test("Core App is an explicit opt-in", () => {
  assert.equal(parseSmokeArgs([]).scenario, "core");
  assert.equal(parseSmokeArgs(["core", "--simulated"]).scenario, "core");
  for (const flags of [[], ["--simulated"]]) {
    assert.equal(parseSmokeArgs(["core-app", ...flags]).scenario, "core-app");
  }
  assert.equal(parseSmokeArgs(["core-manager", "--simulated"]).scenario, "core-manager");
  assert.equal(parseSmokeArgs(["core-manager-tui", "--simulated"]).scenario, "core-manager-tui");
});

test("Core Manager readiness turn returns exact READY without tools", () => {
  const { delta, finish } = coreAppCompletion(
    { model: "core-manager-lead", messages: [user("CORE_MANAGER_READINESS_TURN")], tools: [] },
    ["core-manager-lead"],
  );
  assert.deepEqual(delta, { role: "assistant", content: "READY" });
  assert.equal(finish, "stop");
  assert.deepEqual(
    coreAppCompletion(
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

test("Core App wire adapter preserves call IDs and fails closed on unknown tools", () => {
  const model = "core-app-lead";
  const request = { model, messages: [user("CORE_APP_SMOKE delegate")] };
  assert.throws(() => coreAppCompletion(request, [model]), /unavailable tool/u);
  const tools = [{ function: { name: "delegate_agent" } }];
  const { delta, finish } = coreAppCompletion({ ...request, tools }, [model]);
  const [call] = delta.tool_calls;
  assert.equal(finish, "tool_calls");
  assert.equal(call.function.name, "delegate_agent");
  assert.equal(JSON.parse(call.function.arguments).label, "smoke-core-app-agent");
  request.messages.push(delta, { role: "tool", content: "accepted", tool_call_id: call.id });
  assert.equal(coreAppCompletion(request, [model]).finish, "stop");
  request.messages.at(-1).tool_call_id = "other";
  assert.throws(() => coreAppCompletion(request, [model]), /Uncorrelated tool result/u);
});

test("RPC extension error extraction accepts only notify/error and sanitizes its message", () => {
  const request = (fields) => JSON.stringify({ type: "extension_ui_request", ...fields });
  const message =
    "failed /private/repo/data 123e4567-e89b-12d3-a456-426614174000 abcdefghijklmnopqrstuvwx";
  assert.deepEqual(
    coreRpcExtensionError("screen\n" + request({ method: "notify", notifyType: "error", message })),
    {
      category: "pi-extension-notification-error",
      message: "failed <absolute-path>",
    },
  );
  for (const [path, placeholder, secrets] of [
    ["~/Private User/private folder/file.txt", "<home-relative-path>", ["Private User", "file.txt"]],
    ["~\\Private User\\private folder\\file.txt", "<home-relative-path>", ["Private User", "file.txt"]],
    ["/private/Private User/private folder/file.txt", "<absolute-path>", ["Private User", "file.txt"]],
    ["C:\\Users\\Private User\\private folder\\file.txt", "<absolute-path>", ["Private User", "file.txt"]],
  ]) {
    const privateSuffix = " private-suffix-after-path";
    const diagnostic = coreRpcExtensionError(
      request({
        method: "notify",
        notifyType: "error",
        message: `safe reason ${path}${privateSuffix}`,
      }),
    ).message;
    assert.equal(diagnostic, `safe reason ${placeholder}`);
    for (const secret of [...secrets, "private-suffix-after-path"])
      assert.equal(diagnostic.includes(secret), false, secret);
  }
  assert.equal(
    coreRpcExtensionError(request({ method: "notify", notifyType: "info", message })),
    undefined,
  );
  assert.equal(
    coreRpcExtensionError(request({ method: "prompt", notifyType: "error", message })),
    undefined,
  );
  assert.equal(
    coreRpcExtensionError(
      request({ method: "notify", notifyType: "error", message: { secret: true } }),
    ),
    undefined,
  );
  assert.equal(
    coreRpcExtensionError(
      request({ method: "notify", notifyType: "error", message: "x ".repeat(200) }),
    ).message.length,
    240,
  );
});

test("RPC response extraction handles wrapped JSON and matches exact request IDs", () => {
  const response = {
    type: "response",
    command: "get_commands",
    id: "rpc-1",
    success: true,
    data: { commands: [{ name: "manager", source: "extension" }] },
  };
  const text = "noise\n" + JSON.stringify(response) + "\n";
  assert.deepEqual(coreRpcResponse(text, "rpc-1"), response);
  assert.equal(coreRpcResponse(text, "rpc-2"), undefined);
  assert.equal(coreRpcResponse("{not json}", "rpc-1"), undefined);
});

test("Core runtime evidence requires exact hello and connected endpoint identity", () => {
  const identity = {
    coreId: "a".repeat(32),
    generation: 1,
    version: "0.1.23",
    endpoint: "/private/smoke/hc.sock",
  };
  assert.deepEqual(verifyCoreAppIdentity(identity), identity);
  for (const invalid of [
    { ...identity, coreId: "path-derived" },
    { ...identity, generation: undefined },
    { ...identity, version: "" },
    { ...identity, endpoint: "" },
  ])
    assert.throws(() => verifyCoreAppIdentity(invalid), /runtime identity not proven/u);
  assert.equal(
    sanitizeCoreAppPublicText("failed at " + identity.endpoint, identity.endpoint),
    "failed at <core-endpoint>",
  );
});

test("Core App lead verification refuses a changed terminal generation", () => {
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
  assert.equal(verifyCoreAppLead(terminal, launch, target), true);
  assert.throws(
    () => verifyCoreAppLead({ ...terminal, created_ms: 21 }, launch, target),
    /identity not proven/u,
  );
  assert.equal(
    verifyCoreAppLead(
      { ...terminal, foreground: { ...terminal.foreground, pid: 11 } },
      launch,
      target,
    ),
    false,
  );
});

test("Core App script delegates once, waits, and requires a correlated result", () => {
  const start = user("CORE_APP_SMOKE delegate");
  const delegation = lead(start);
  const call = delegation.content[0];
  assert.equal(call.name, "delegate_agent");
  assert.deepEqual(call.arguments, {
    definition: "smoke-core-app-agent",
    label: "smoke-core-app-agent",
    task: "CORE_APP_SMOKE: Return exactly CORE_APP_AGENT_COMPLETED.",
  });
  assert.equal(agent(user(call.arguments.task)).content[0].text, "CORE_APP_AGENT_COMPLETED");
  assert.throws(() => agent(start), /exact smoke task/u);
  const accepted = { role: "toolResult", toolName: call.name, toolCallId: call.id };
  assert.equal(lead(start, delegation, accepted).content[0].type, "text");
  const handoff = user(
    "Agent result · agent=smoke-core-app-agent · definition=smoke-core-app-agent · status=completed\n\n" +
      "Result ref: result:smoke-core-app-agent#1\n\nCORE_APP_AGENT_COMPLETED\n\nDelegation status: resolved.",
  );
  assert.equal(
    lead(start, delegation, accepted, handoff).content[0].text,
    "CORE_APP_LEAD_COMPLETED",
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
  assert.throws(() => lead(start, delegation, refusal), /Core App delegation refused/u);
});

test(
  "Core App faux provider uses pinned Pi and dwells only on the leaf",
  { timeout: 22_000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), "core-app-provider-"));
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
        model: { provider: "smoke-faux", id: "core-app-lead" },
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
    assert.equal(observed.model, "core-app-lead");
    assert.equal(observed.pid, process.pid);
    const model = provider.getModels().find(({ id }) => id === "core-app-lead");
    const response = await provider
      .stream(model, { messages: [user("CORE_APP_SMOKE delegate")] })
      .result();
    assert.equal(response.content[0]?.name, "delegate_agent", response.errorMessage);
    const provenance = JSON.parse(
      readFileSync(join(profile, "pi-herdsman", "runtime", "smoke-faux-provenance.jsonl"), "utf8"),
    );
    assert.equal(provenance.piVersion, process.versions.node);

    const leaf = provider.getModels().find(({ id }) => id === "core-app-agent");
    const started = performance.now();
    const completion = await provider
      .stream(leaf, {
        messages: [user("CORE_APP_SMOKE: Return exactly CORE_APP_AGENT_COMPLETED.")],
      })
      .result();
    assert.equal(completion.content[0]?.text, "CORE_APP_AGENT_COMPLETED", completion.errorMessage);
    assert.ok(performance.now() - started >= 14_900, "leaf result must wait for App observation");
  },
);
