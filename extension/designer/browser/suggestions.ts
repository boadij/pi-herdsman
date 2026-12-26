import { normalizedToolNames } from "../../tool-names.ts";
import {
  safeSuggestionValue,
  type CollectionField,
  type Suggestion,
  type SuggestionCatalog,
} from "../suggestions.ts";
// Only the fields evidenced by the resolver that are needed for suggestions.
export type SuggestionInspection = {
  definition: { category: string; name: string; frontmatter: Record<string, unknown> };
  layers: {
    path: string;
    scope: string;
    supplied: Record<string, unknown>;
    before?: Record<string, unknown>;
  }[];
};

export type CollectionSuggestion = Suggestion & { prior: number; recipients: number };

function entries(value: unknown, field: CollectionField): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((x): x is string => typeof x === "string");
  return field === "tools" || field === "excludeTools" ? normalizedToolNames(strings) : strings;
}

export function collectionSuggestions(
  field: CollectionField,
  definitions: SuggestionInspection[],
  recipients: SuggestionInspection[],
  path: string,
  catalog?: SuggestionCatalog,
): CollectionSuggestion[] {
  const sources = new Map<string, Set<string>>();
  const earlier = new Map<string, number>();
  const add = (value: string, source: string) => {
    if (!safeSuggestionValue(value)) return;
    if (!sources.has(value)) sources.set(value, new Set());
    sources.get(value)?.add(source);
  };
  if (field === "agents") {
    for (const { definition } of definitions)
      if (definition.category === "agent") add(definition.name, "Agent");
  } else {
    for (const item of definitions)
      for (const layer of item.layers) {
        const label = layer.scope[0].toUpperCase() + layer.scope.slice(1) + " definition";
        for (const value of entries(layer.supplied[field], field))
          add(value.replace(/^[+-]/, ""), label);
        if (field === "excludeTools")
          for (const value of entries(layer.supplied.tools, "tools"))
            add(value.replace(/^[+-]/, ""), label);
      }
    for (const { value, source } of catalog?.[field === "excludeTools" ? "tools" : field] ?? [])
      add(value, source);
  }

  let observed = 0;
  for (const { layers } of recipients) {
    const layer = layers.find((entry) => entry.path === path);
    if (!layer) continue;
    observed++;
    const prior = new Set<string>();
    for (const entry of entries(layer.before?.[field], field)) {
      const value = entry.replace(/^[+-]/, "");
      if (entry.startsWith("-")) prior.delete(value);
      else prior.add(value);
    }
    for (const value of prior) {
      if (!sources.has(value) && field !== "agents") add(value, "Earlier definition");
      earlier.set(value, (earlier.get(value) ?? 0) + 1);
    }
  }
  return Array.from(sources, ([value, labels]) => ({
    value,
    source: [...labels].join(" · "),
    prior: earlier.get(value) ?? 0,
    recipients: observed,
  }));
}

export function searchSuggestions<T extends Suggestion>(suggestions: T[], query: string) {
  const needle = query.trim().toLowerCase();
  return suggestions.filter(({ value, source }) =>
    (value + " " + source).toLowerCase().includes(needle),
  );
}

export function modelSuggestions(definitions: SuggestionInspection[], catalog?: SuggestionCatalog) {
  const byValue = new Map<string, Suggestion>();
  for (const { layers } of definitions)
    for (const {
      supplied: { model },
    } of layers)
      if (typeof model === "string" && safeSuggestionValue(model))
        byValue.set(model, { value: model, source: "Configured" });
  for (const model of catalog?.model ?? [])
    if (!byValue.has(model.value)) byValue.set(model.value, model);
  return [...byValue.values()];
}

export function thinkingSupport(
  recipients: SuggestionInspection[],
  catalog: SuggestionCatalog | undefined,
  modelPending: boolean,
): { label: string; levels?: string[] } {
  if (modelPending) return { label: "Model preview pending" };
  const models = new Set(recipients.map(({ definition }) => definition.frontmatter.model));
  if (models.size > 1) return { label: "Multiple or unresolved recipient models" };
  const [model] = models;
  if (typeof model !== "string" || !model.trim()) return { label: "Model not resolved" };
  // Do not guess from suffixes, fuzzy matches, custom providers, or unqualified IDs.
  return { label: model, levels: catalog?.model.find(({ value }) => value === model)?.levels };
}
