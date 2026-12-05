import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import install, { decide } from "./smoke-faux.mjs";
import { coreAppCompletion, verifyCoreAppLead } from "./core-app-smoke.mjs";
import { parseSmokeArgs } from "./smoke.mjs";

const user = (content) => ({ role: "user", content });
const lead = (...messages) => decide("core-app-lead", { messages });
const agent = (...messages) => decide("core-app-agent", { messages });

test("Core App is an explicit opt-in", () => {
  assert.equal(parseSmokeArgs([]).scenario, "core");
  assert.equal(parseSmokeArgs(["core", "--simulated"]).scenario, "core");
  for (const flags of [[], ["--simulated"]]) {
    assert.equal(parseSmokeArgs(["core-app", ...flags]).scenario, "core-app");
  }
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
        text: "Agent delegate failed.\nCategory: invalid_request\nMessage: Error: Core A3 binding refused: launch requires an endpoint-instance guard before mutation\nOperation: delegate",
      },
    ],
    details: {
      ok: false,
      error: {
        category: "invalid_request",
        message:
          "Error: Core A3 binding refused: launch requires an endpoint-instance guard before mutation",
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
      PI_HERDSMAN_CORE_A3_PI: process.execPath,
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
