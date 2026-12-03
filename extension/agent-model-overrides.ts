import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { resolveCliModel, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VALID_THINKING_LEVELS } from "./agent-definitions.ts";
import type { HerdsmanConfig } from "./config.ts";

type ModelCatalogContext = Pick<ExtensionContext, "scopedModels"> & {
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "getAvailable">;
};

export const EXPECTED_STARTUP_MODEL_ENV = "PI_HERDSMAN_EXPECTED_STARTUP_MODEL";

export const modelToken = (model: { provider: string; id: string }): string =>
  `${model.provider}/${model.id}`;

type ThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];
type StartupThinkingExpectation = {
  thinking?: ThinkingLevel;
  thinkingMode?: "strict" | "clamp";
};
type ExactStartupModelExpectation = StartupThinkingExpectation & {
  provider: string;
  id: string;
  requireCatalog: boolean;
};
export type CapturedStartupModelExpectation =
  | ExactStartupModelExpectation
  | (StartupThinkingExpectation & { thinking: ThinkingLevel });
export type StartupModelExpectation =
  | CapturedStartupModelExpectation
  | (StartupThinkingExpectation & { selector: string });

export function inheritedStartupModelExpectation(
  registry: ExtensionContext["modelRegistry"],
  { provider, id }: NonNullable<ExtensionContext["model"]>,
): ExactStartupModelExpectation {
  const registered = registry.find(provider, id);
  return {
    provider,
    id,
    requireCatalog: registered?.provider === provider && registered.id === id,
  };
}

export function readStartupModelExpectation(): StartupModelExpectation | undefined {
  const raw = process.env[EXPECTED_STARTUP_MODEL_ENV];
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Expected startup model identity is invalid");
  }
  return parseStartupModelExpectation(parsed);
}

export function parseStartupModelExpectation(parsed: unknown): StartupModelExpectation {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const { provider, id, requireCatalog, selector, thinking, thinkingMode } = parsed as Record<
      string,
      unknown
    >;
    const level = VALID_THINKING_LEVELS.find((level) => level === thinking);
    if (
      (thinking === undefined || level !== undefined) &&
      (thinkingMode === undefined ||
        (level !== undefined && (thinkingMode === "strict" || thinkingMode === "clamp")))
    ) {
      const preference: StartupThinkingExpectation = {
        thinking: level,
        ...(thinkingMode === undefined ? {} : { thinkingMode }),
      };
      const modelKeys = Object.keys(parsed).filter(
        (key) => key !== "thinking" && key !== "thinkingMode",
      );
      if (
        modelKeys.length === 3 &&
        typeof provider === "string" &&
        provider.trim() &&
        typeof id === "string" &&
        id.trim() &&
        typeof requireCatalog === "boolean"
      )
        return { provider, id, requireCatalog, ...preference };
      if (modelKeys.length === 1 && typeof selector === "string" && selector.trim())
        return { selector, ...preference };
      if (modelKeys.length === 0 && level !== undefined) return { ...preference, thinking: level };
    }
  }
  throw new Error("Expected startup model identity is invalid");
}

export function captureStartupModelExpectation(
  registry: Pick<ExtensionContext["modelRegistry"], "getAll" | "hasConfiguredAuth">,
  expected: StartupModelExpectation,
): CapturedStartupModelExpectation {
  if (!("selector" in expected)) return expected;
  const models = registry.getAll();
  // The native CLI resolver only reads these two methods of its runtime.
  const modelRuntime = {
    getModels: () => models,
    hasConfiguredAuth: (provider: string) => {
      const model = models.find((candidate) => candidate.provider === provider);
      return model !== undefined && registry.hasConfiguredAuth(model);
    },
  } as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
  const { model, thinkingLevel } = resolveCliModel({
    cliModel: expected.selector,
    cliThinking: expected.thinking,
    modelRuntime,
  });
  if (!model)
    throw new Error("Expected startup model selector did not resolve in the child registry");
  return {
    provider: model.provider,
    id: model.id,
    // Native selectors may resolve to a custom model absent from the catalog.
    requireCatalog: false,
    thinking: expected.thinking ?? thinkingLevel,
    thinkingMode:
      expected.thinking === undefined && thinkingLevel !== undefined
        ? "clamp"
        : expected.thinkingMode,
  };
}

export function assertStartupModel(
  ctx: Pick<ExtensionContext, "model" | "thinkingLevel"> & {
    modelRegistry: Pick<ExtensionContext["modelRegistry"], "find">;
  },
  expected: StartupModelExpectation,
): void {
  if ("selector" in expected) throw new Error("Expected startup model selector was not captured");
  const actual = ctx.model;
  if ("provider" in expected) {
    const { provider, id, requireCatalog } = expected;
    // Pi may synthesize the exact ID even when a required catalog entry is absent.
    const registered = requireCatalog ? ctx.modelRegistry.find(provider, id) : undefined;
    if (
      actual?.provider !== provider ||
      actual.id !== id ||
      (requireCatalog && (registered?.provider !== provider || registered.id !== id))
    )
      throw new Error(
        `Expected startup model ${modelToken(expected)} was not selected${requireCatalog ? " from the child catalog" : ""}. Pi selected ${actual ? modelToken(actual) : "no model"}.`,
      );
  }
  const { thinking, thinkingMode } = expected;
  if (thinking === undefined) return;
  const effective =
    thinkingMode === "clamp" ? (actual ? clampThinkingLevel(actual, thinking) : "off") : thinking;
  if (ctx.thinkingLevel !== effective)
    throw new Error(
      `Expected startup thinking level ${effective}, but Pi selected ${ctx.thinkingLevel ?? "no level"}.`,
    );
}

export function allowedOverrideModels(ctx: ModelCatalogContext, config: HerdsmanConfig) {
  if (!config.allowAgentModelOverrides) return [];

  const available = ctx.modelRegistry.getAvailable();
  const configured = config.allowedAgentModels;
  const configuredTokens = new Set(configured);
  // Reject collisions before applying scope; a scoped subset cannot disambiguate
  // the public token. Pi's CLI also compares model references case-insensitively.
  const tokenCounts = new Map<string, number>();
  for (const model of available) {
    const token = modelToken(model).toLowerCase();
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  return available.filter((model) => {
    const token = modelToken(model);
    if (tokenCounts.get(token.toLowerCase()) !== 1) return false;
    return configuredTokens.size > 0
      ? configuredTokens.has(token)
      : ctx.scopedModels.length === 0 ||
          ctx.scopedModels.some(
            ({ model: scoped }) => scoped.provider === model.provider && scoped.id === model.id,
          );
  });
}

export function sessionAgentModelCatalog(
  ctx: ModelCatalogContext,
  config: HerdsmanConfig,
): string | undefined {
  const catalog = agentModelCatalog(ctx, config);
  if (!catalog) return undefined;
  return (
    `${JSON.stringify(catalog)}\n\n` +
    "This is a fixed session model catalog snapshot. Use list_agents for current choices."
  );
}

export function agentModelCatalog(ctx: ModelCatalogContext, config: HerdsmanConfig) {
  if (!config.allowAgentModelOverrides) return undefined;
  return allowedOverrideModels(ctx, config).map((model) => ({
    model: modelToken(model),
    thinking: getSupportedThinkingLevels(model),
  }));
}
