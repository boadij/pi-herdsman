// Small, JSON-only projection for the authenticated Designer options response.
export type Suggestion = { value: string; source: string };
export type ModelSuggestion = Suggestion & { levels?: string[] };
export type SuggestionCatalog = {
  model: ModelSuggestion[];
  tools: Suggestion[];
  skills: Suggestion[];
  extensions: Suggestion[];
};

export type CollectionField = "tools" | "excludeTools" | "skills" | "extensions" | "agents";
export const collections: readonly string[] = [
  "tools",
  "excludeTools",
  "skills",
  "extensions",
  "agents",
];

export function safeSuggestionValue(value: string) {
  return (
    !!value.trim() &&
    value.length <= 2048 &&
    !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  );
}
