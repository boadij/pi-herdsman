import assert from "node:assert/strict";
import { test } from "node:test";
import type { SuggestionCatalog } from "./suggestions.ts";
import {
  collectionSuggestions,
  modelSuggestions,
  searchSuggestions,
  thinkingSupport,
  type SuggestionInspection,
} from "./browser/suggestions.ts";

const catalog: SuggestionCatalog = {
  model: [
    { value: "pi/alpha", source: "Pi catalog", levels: ["off", "low"] },
    { value: "pi/beta", source: "Pi catalog", levels: ["off"] },
  ],
  tools: [{ value: "read", source: "Pi built-in" }],
  extensions: [],
  skills: [{ value: "~/profile/skills/ponytail/SKILL.md", source: "Pi profile" }],
};

function agent(name: string, model?: string, prior: string[] = []): SuggestionInspection {
  return {
    definition: { name, category: "agent", frontmatter: { model } },
    layers: [
      {
        scope: "global",
        path: "shared.md",
        supplied: {
          model,
          tools: ["+grep,find"],
          excludeTools: ["shell*"],
          agents: ["not-an-agent"],
        },
        before: { tools: prior },
      },
    ],
  };
}

test("Collection suggestions distinguish prior evidence, declarations, and selectable values", () => {
  const definitions = [agent("a", "pi/alpha", ["+read", "+custom", "-custom"]), agent("b")];
  const tools = collectionSuggestions("tools", definitions, definitions, "shared.md", catalog);
  assert.deepEqual(
    tools.find(({ value }) => value === "read"),
    {
      value: "read",
      source: "Pi built-in",
      prior: 1,
      recipients: 2,
    },
  );
  assert.deepEqual(tools.map(({ value }) => value).sort(), ["find", "grep", "read"]);
  const exclusions = collectionSuggestions("excludeTools", definitions, definitions, "shared.md");
  assert.deepEqual(exclusions.map(({ value }) => value).sort(), ["find", "grep", "shell*"]);
  const agents = collectionSuggestions("agents", definitions, definitions, "shared.md");
  assert.deepEqual(
    agents.map(({ value }) => value),
    ["a", "b"],
  );
  const skills = collectionSuggestions("skills", definitions, definitions, "shared.md", catalog);
  assert.deepEqual(
    searchSuggestions(skills, "PONYTAIL").map(({ value }) => value),
    ["~/profile/skills/ponytail/SKILL.md"],
  );
});

test("Configured aliases stay searchable without inferring model support", () => {
  const exact = agent("exact", "pi/alpha");
  const duplicate = agent("duplicate", "pi/alpha");
  const alias = agent("alias", "alpha");
  const entries = modelSuggestions([alias, exact, duplicate], catalog);
  assert.deepEqual(
    entries.map(({ value, source }) => [value, source]),
    [
      ["alpha", "Configured"],
      ["pi/alpha", "Configured"],
      ["pi/beta", "Pi catalog"],
    ],
  );
  assert.deepEqual(
    searchSuggestions(entries, " PI/BETA ").map(({ value }) => value),
    ["pi/beta"],
  );
  assert.deepEqual(thinkingSupport([exact, duplicate], catalog, false).levels, ["off", "low"]);
  assert.equal(thinkingSupport([alias], catalog, false).levels, undefined);
  assert.equal(
    thinkingSupport([exact, agent("other", "pi/beta")], catalog, false).levels,
    undefined,
  );
  assert.equal(thinkingSupport([exact, agent("inherited")], catalog, false).levels, undefined);
  assert.equal(thinkingSupport([exact], catalog, true).levels, undefined);
});
