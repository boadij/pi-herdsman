import type { SuggestionCatalog } from "../suggestions.ts";

export type Fields = Record<string, unknown>;
export type Source = { scope: string; path: string; audience?: string };
export type Layer = Source & {
  supplied: Fields;
  before?: Fields;
  after: Fields;
  skipped?: Record<string, string>;
  body: string;
  bodyAction: string;
};
export type Inspection = {
  definition: { category: string; name: string; frontmatter: Fields; body: string };
  layers: Layer[];
  bodyFragments: (Source & { body: string })[];
};
export type Shared = Source & {
  audience: string;
  present: boolean | null;
  readOnly?: string;
  diagnostic?: string;
};
export type Inventory = {
  definitions: Inspection[];
  shared: Shared[];
  audiences: {
    audience: string;
    sources: Shared[];
    recipients: { category: string; name: string }[];
  }[];
};

export const audiences = ["all", "agents", "coordinators", "leads", "managers"];
export const groups = {
  Settings: ["name", "description", "enabled", "model", "thinking"],
  Tools: ["tools", "excludeTools", "noTools", "noBuiltinTools"],
  Extensions: ["extensions", "noExtensions"],
  Skills: ["skills", "inheritSkills", "noSkills"],
  Delegation: ["agents"],
  Instructions: ["body", "bodyMode", "systemPromptMode"],
  Context: ["inheritProjectContext", "inheritGlobalContext", "inheritAncestorContext"],
  Permissions: ["permission"],
};

export function title(key: string) {
  return key === "body"
    ? "Instructions"
    : key.charAt(0).toUpperCase() + key.slice(1).replace(/[A-Z]/g, " $&").toLowerCase();
}

export function value(x: unknown): string {
  if (x === undefined) return "Not set";
  if (x === "") return "Empty";
  return typeof x === "string" ? x : JSON.stringify(x);
}

export function effective({ definition }: Inspection, field: string) {
  return field === "body" ? definition.body : definition.frontmatter[field];
}

export function result(item: Inspection, field: string) {
  return value(effective(item, field));
}

// Report only declarations evidenced by the resolver, never equal-value guesses.
export function outcome(item: Inspection, path: string, field: string) {
  const index = item.layers.findIndex((layer) => layer.path === path);
  if (index < 0) return;
  const layer = item.layers[index];
  if (layer.skipped?.[field]) return "Skipped · " + layer.skipped[field];
  if (field === "body") {
    if (layer.body && !item.bodyFragments.some((fragment) => fragment.path === path))
      return "Replaced later";
    return;
  }
  if (field === "bodyMode" || !Object.hasOwn(layer.supplied, field)) return;
  const later = item.layers
    .slice(index + 1)
    .filter((x) => Object.hasOwn(x.supplied, field) && !x.skipped?.[field])
    .at(-1);
  if (later)
    return (
      (Array.isArray(later.supplied[field]) ? "Later declaration · " : "Overridden by ") +
      sourceName(later)
    );
}

export function declaration(layer: Layer, field: string) {
  if (field === "body") return title(layer.bodyAction);
  if (!Object.hasOwn(layer.supplied, field)) return "—";
  const supplied = layer.supplied[field];
  const text = Array.isArray(supplied) && !supplied.length ? "Clear []" : value(supplied);
  return layer.skipped?.[field] ? "Skipped · " + text : text;
}

export function sourceName(source: Source) {
  return title(source.scope) + " · " + title(source.audience ?? "named");
}

export function Trace({ item, field }: { item: Inspection; field: string }) {
  return (
    <>
      {field !== "bodyMode" && (
        <>
          <p>Effective</p>
          <pre>{result(item, field)}</pre>
        </>
      )}
      {item.layers.map((layer) => (
        <section key={layer.path}>
          <strong>{sourceName(layer)}</strong>
          <code>{layer.path}</code>
          <p>
            {field === "body" ? "Action" : "Declared"} · {declaration(layer, field)}
          </p>
          {layer.skipped?.[field] && <p>Skipped: {layer.skipped[field]}</p>}
          {field === "body" ? (
            <pre>{layer.body}</pre>
          ) : (
            field !== "bodyMode" && (
              <>
                <pre>Before · {value(layer.before?.[field])}</pre>
                <pre>After · {value(layer.after[field])}</pre>
              </>
            )
          )}
        </section>
      ))}
      {field === "body" && (
        <section>
          <strong>Surviving fragments in order</strong>
          {item.bodyFragments.map((fragment) => (
            <code key={fragment.path}>{fragment.path}</code>
          ))}
        </section>
      )}
    </>
  );
}

export type Options = {
  editing: string;
  thinkingLevels: string[];
  catalog?: SuggestionCatalog;
  scopes: { scope: string; categories: string[]; audiences: string[] }[];
};
export type Selection = { scope: string } & (
  | { category: string; name: string }
  | { audience: string }
);
export type Request = <T>(operation: object) => Promise<T>;

export function recipient(target: Selection) {
  return "audience" in target
    ? "Shared · " + title(target.audience)
    : title(target.category) + " · " + target.name;
}

export function applicable(field: string, category?: string, name?: string) {
  if (field === "name") return !!category;
  if (field === "permission" || field === "enabled") return !category || category === "agent";
  if (
    category === "chief" ||
    (category === "lead" && (name === "flexible-lead" || name === "orchestrator-lead"))
  )
    return ["description", "tools", "excludeTools", "agents", "body", "bodyMode"].includes(field);
  return true;
}
