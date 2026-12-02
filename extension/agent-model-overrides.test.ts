import { strict as assert } from "node:assert";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  agentModelCatalog,
  allowedOverrideModels,
  assertStartupModel,
  captureStartupModelExpectation,
  EXPECTED_STARTUP_MODEL_ENV,
  readStartupModelExpectation,
} from "./agent-model-overrides.ts";
import { DEFAULT_CONFIG } from "./config.ts";

test("Agent model catalog follows the live Pi scope unless a custom list is configured", () => {
  const fast = {
    provider: "extension/provider",
    id: "fast/variant",
    reasoning: false,
  } as Model<Api>;
  const strong = {
    provider: "vendor",
    id: "strong",
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh" },
  } as Model<Api>;
  const missing = { ...fast, id: "missing" };
  const ctx = {
    modelRegistry: { getAvailable: () => [fast, strong] },
    scopedModels: [{ model: fast }, { model: missing }],
  };
  const enabled = { ...DEFAULT_CONFIG, allowAgentModelOverrides: true };
  const explicit = {
    ...enabled,
    allowedAgentModels: ["vendor/strong", "extension/provider/missing"],
  };

  assert.deepEqual(
    allowedOverrideModels(ctx, {
      ...explicit,
      allowAgentModelOverrides: false,
    }),
    [],
  );
  assert.equal(agentModelCatalog(ctx, DEFAULT_CONFIG), undefined);
  assert.deepEqual(allowedOverrideModels(ctx, enabled), [fast]);
  assert.deepEqual(agentModelCatalog(ctx, enabled), [
    { model: "extension/provider/fast/variant", thinking: ["off"] },
  ]);
  assert.deepEqual(allowedOverrideModels(ctx, explicit), [strong]);

  ctx.scopedModels = [{ model: strong }];
  assert.deepEqual(allowedOverrideModels(ctx, enabled), [strong]);
  ctx.scopedModels = [{ model: missing }];
  assert.deepEqual(agentModelCatalog(ctx, enabled), []);
  ctx.scopedModels = [];
  assert.deepEqual(allowedOverrideModels(ctx, enabled), [fast, strong]);

  const sameToken = {
    ...fast,
    provider: "extension",
    id: "provider/fast/variant",
  };
  ctx.scopedModels = [{ model: sameToken }];
  assert.deepEqual(allowedOverrideModels(ctx, enabled), []);
});

test("startup expectations reject malformed, empty and conflicting shapes", () => {
  const previous = process.env[EXPECTED_STARTUP_MODEL_ENV];
  const exact = { provider: "child-only", id: "model", requireCatalog: true };
  try {
    delete process.env[EXPECTED_STARTUP_MODEL_ENV];
    assert.equal(readStartupModelExpectation(), undefined);
    for (const invalid of [
      "{",
      ...[
        null,
        [],
        {},
        { ...exact, selector: "model" },
        { ...exact, requireCatalog: "true" },
        { ...exact, thinkingMode: "clamp" },
        { provider: "child-only", id: "model" },
        { selector: "  " },
        { selector: "model", requireCatalog: false },
        { thinking: "extreme" },
        { thinking: null },
        { thinking: "high", thinkingMode: "default" },
      ].map((value) => JSON.stringify(value)),
    ]) {
      process.env[EXPECTED_STARTUP_MODEL_ENV] = invalid;
      assert.throws(readStartupModelExpectation, {
        message: "Expected startup model identity is invalid",
      });
    }
    for (const valid of [
      { ...exact, thinking: "low" },
      { selector: "child-only/model:low", thinking: "off", thinkingMode: "clamp" },
      { thinking: "high", thinkingMode: "clamp" },
    ]) {
      process.env[EXPECTED_STARTUP_MODEL_ENV] = JSON.stringify(valid);
      assert.deepEqual(readStartupModelExpectation(), valid);
    }
  } finally {
    if (previous === undefined) delete process.env[EXPECTED_STARTUP_MODEL_ENV];
    else process.env[EXPECTED_STARTUP_MODEL_ENV] = previous;
  }
});

test("native selector capture uses child auth, survives catalog drift and retains custom identities", () => {
  const child = { provider: "child-only", id: "virtual-model", reasoning: true } as Model<Api>;
  const other = { ...child, provider: "other" };
  let models = [other, child];
  const modelRegistry = {
    getAll: () => models,
    hasConfiguredAuth: (model: Model<Api>) => model.provider === child.provider,
    find: (provider: string, id: string) =>
      models.find((model) => model.provider === provider && model.id === id),
  };
  const shorthand = captureStartupModelExpectation(modelRegistry, {
    selector: "virtual-model:high",
  });
  const custom = captureStartupModelExpectation(modelRegistry, {
    selector: "child-only/private-variant:high",
  });
  const customExplicit = captureStartupModelExpectation(modelRegistry, {
    selector: "child-only/private-variant:high",
    thinking: "off",
  });
  const cliDefault = captureStartupModelExpectation(modelRegistry, {
    selector: "child-only/virtual",
  });
  assert.throws(
    () => captureStartupModelExpectation(modelRegistry, { selector: "missing-provider/missing" }),
    { message: "Expected startup model selector did not resolve in the child registry" },
  );
  models = [other];
  assertStartupModel({ model: child, modelRegistry, thinkingLevel: "high" }, shorthand);
  assert.throws(
    () => assertStartupModel({ model: child, modelRegistry, thinkingLevel: "low" }, shorthand),
    /Expected startup thinking level high, but Pi selected low/,
  );
  assertStartupModel({ model: child, modelRegistry, thinkingLevel: "low" }, cliDefault);
  assert.throws(
    () => assertStartupModel({ model: other, modelRegistry, thinkingLevel: "high" }, shorthand),
    /child-only\/virtual-model.*Pi selected other\/virtual-model/,
  );
  assertStartupModel(
    { model: { ...child, id: "private-variant" }, modelRegistry, thinkingLevel: "high" },
    custom,
  );
  assertStartupModel(
    { model: { ...child, id: "private-variant:high" }, modelRegistry, thinkingLevel: "off" },
    customExplicit,
  );
});

test("startup assertion preserves exact catalog checks and clamps only native preferences", () => {
  const model = { provider: "child-only", id: "fast", reasoning: false } as Model<Api>;
  const ctx = {
    model,
    modelRegistry: { find: () => undefined },
    thinkingLevel: "off" as const,
  };
  const exact = { provider: model.provider, id: model.id, requireCatalog: true };
  assert.throws(() => assertStartupModel(ctx, exact), /from the child catalog/);
  assertStartupModel(ctx, {
    ...exact,
    requireCatalog: false,
    thinking: "high",
    thinkingMode: "clamp",
  });
  assertStartupModel({ ...ctx, model: undefined }, { thinking: "high", thinkingMode: "clamp" });
  assert.throws(
    () => assertStartupModel(ctx, { ...exact, requireCatalog: false, thinking: "high" }),
    /Expected startup thinking level high, but Pi selected off/,
  );
  assert.throws(
    () =>
      assertStartupModel(
        { ...ctx, thinkingLevel: "low" },
        { thinking: "high", thinkingMode: "clamp" },
      ),
    /Expected startup thinking level off, but Pi selected low/,
  );
});
