import { useState } from "preact/hooks";
import { normalizedToolNames } from "../../tool-names.ts";
import { collections, type Suggestion } from "../suggestions.ts";
import { title, value } from "./matrix.tsx";
import { searchSuggestions, type CollectionSuggestion } from "./suggestions.ts";

type Control = {
  field: string;
  local: unknown;
  update: (next: unknown) => void;
};

const displayLimit = 40;

function Browse({
  label,
  suggestions,
  choose,
  removal = false,
  used,
}: {
  label: string;
  suggestions: CollectionSuggestion[];
  choose: (value: string) => void;
  removal?: boolean;
  used: (value: string) => boolean;
}) {
  const [query, search] = useState("");
  const matches = searchSuggestions(suggestions, query).sort(
    (a, b) => (removal ? b.prior - a.prior : 0) || a.value.localeCompare(b.value),
  );
  return (
    <div>
      <label>
        {label}
        <input
          type="search"
          autoComplete="off"
          autoCapitalize="off"
          spellcheck={false}
          value={query}
          onInput={(e) => search(e.currentTarget.value)}
        />
      </label>
      {removal && <small>Remove · Earlier declarations first</small>}
      {matches.slice(0, displayLimit).map(({ value, source, prior, recipients }) => (
        <button class="pick" key={value} disabled={used(value)} onClick={() => choose(value)}>
          {value}
          <small>
            {source}
            {prior ? " · Earlier in " + prior + "/" + recipients + " recipient traces" : ""}
          </small>
        </button>
      ))}
      {!matches.length && <p>No matches. Manual entry is always available.</p>}
      {matches.length > displayLimit && (
        <small>Showing {displayLimit} · Type to narrow results</small>
      )}
    </div>
  );
}

function Collection({
  field,
  local,
  update,
  suggestions,
}: Control & {
  suggestions: CollectionSuggestion[];
}) {
  const [browse, show] = useState<"+" | "-" | "">();
  const entries: string[] = Array.isArray(local) ? local : [];
  const relative = entries.every((entry) => /^[+-]/.test(entry));
  const policy =
    local == null ? "Inherit" : !entries.length ? "Clear" : relative ? "Modify" : "Replace";
  function change(index: number, ...next: string[]) {
    update([...entries.slice(0, index), ...next, ...entries.slice(index + 1)]);
  }
  function finishTool(index: number, entry: string) {
    // Don't let normalization silently discard an unfinished name.
    if (/(?:^|,)\s*(?:,|$)/.test(entry)) return;
    const tokens = normalizedToolNames([entry]);
    if (tokens.length !== 1 || tokens[0] !== entry) change(index, ...tokens);
  }
  return (
    <>
      <label>
        List policy
        <select
          value={policy}
          onChange={(e) => {
            show(undefined);
            const mode = e.currentTarget.value;
            if (mode === "Inherit") update(null);
            else if (mode === "Clear") update([]);
            else update([mode === "Modify" ? "+" : ""]);
          }}
        >
          {["Inherit", "Modify", "Replace", "Clear"].map((mode) => (
            <option>{mode}</option>
          ))}
        </select>
      </label>
      <p>
        Modify inherited entries with + or −. Replace starts a new list. Clear declares an empty
        list; Inherit removes this declaration.
      </p>
      {field === "tools" && (
        <p>
          Without an earlier allowlist, modifiers apply to Pi’s tool selection. Exclusions apply
          afterwards. Tab out of a comma-separated entry to split it into tools.
        </p>
      )}
      {suggestions.length > 0 && (
        <>
          <div class="actions">
            {browse !== undefined ? (
              <button onClick={() => show(undefined)}>Close suggestions</button>
            ) : (
              <>
                <button onClick={() => show(policy === "Replace" || policy === "Clear" ? "" : "+")}>
                  + Browse
                </button>
                {(policy === "Modify" || policy === "Inherit") && (
                  <button onClick={() => show("-")}>− Browse</button>
                )}
              </>
            )}
          </div>
          {(field === "tools" || field === "excludeTools") && (
            <small>Catalog and configured declarations · Not a live tool list</small>
          )}
          {browse !== undefined && (
            <Browse
              key={browse}
              label={"Search " + title(field).toLowerCase()}
              suggestions={suggestions}
              removal={browse === "-"}
              used={(name) => entries.some((entry) => entry.replace(/^[+-]/, "") === name)}
              choose={(name) => {
                const blank = entries.indexOf(browse);
                if (blank >= 0) change(blank, browse + name);
                else update([...entries, browse + name]);
                show(undefined);
              }}
            />
          )}
        </>
      )}
      {entries.map((entry, i) => {
        const sign = /^[+-]/.test(entry) ? entry[0] : "";
        return (
          <div class="actions" key={i}>
            <select
              aria-label={"Operation " + (i + 1)}
              value={sign}
              onChange={(e) => change(i, e.currentTarget.value + entry.slice(sign.length))}
            >
              {!relative && <option value="">List</option>}
              <option value="+">+ Add</option>
              <option value="-">− Remove</option>
            </select>
            <input
              aria-label={title(field) + " entry " + (i + 1)}
              value={entry.slice(sign.length)}
              data-member={entry.slice(sign.length)}
              autoCapitalize="off"
              spellcheck={false}
              onInput={(e) => change(i, sign + e.currentTarget.value)}
              onBlur={field === "tools" ? () => finishTool(i, entry) : undefined}
            />
            <button
              aria-label={"Drop entry " + (i + 1)}
              onClick={() =>
                update(
                  policy === "Modify" && entries.length === 1
                    ? null
                    : entries.filter((_, j) => i !== j),
                )
              }
            >
              ×
            </button>
          </div>
        );
      })}
      <div class="actions">
        <button
          onClick={() =>
            update([...entries, policy === "Replace" || policy === "Clear" ? "" : "+"])
          }
        >
          + Add entry
        </button>
        {(policy === "Modify" || policy === "Inherit") && (
          <button onClick={() => update([...entries, "-"])}>− Remove inherited</button>
        )}
      </div>
    </>
  );
}

function Manual({
  field,
  local,
  update,
  models,
  levelInfo,
  thinkingLevels,
}: Control & {
  models: Suggestion[];
  levelInfo?: { label: string; levels?: string[] };
  thinkingLevels: string[];
}) {
  const [browsing, show] = useState(false);
  const [query, search] = useState("");
  const model = field === "model";
  const text = String(local ?? "");
  const invalid = !model && local != null && local !== false && !thinkingLevels.includes(text);
  const matches = browsing ? searchSuggestions(models, query) : [];
  return (
    <>
      <label>
        {title(field)}
        <input
          autoComplete="off"
          autoCapitalize="off"
          spellcheck={false}
          aria-invalid={invalid}
          value={text}
          onInput={(e) => {
            const next = e.currentTarget.value;
            update(!model && next === "false" ? false : next);
          }}
        />
      </label>
      <div class="actions">
        {model && models.length > 0 && (
          <button
            onClick={() => {
              search("");
              show(!browsing);
            }}
          >
            {browsing ? "Close suggestions" : "Browse models"}
          </button>
        )}
        <button onClick={() => update(null)}>Inherit</button>
      </div>
      {model && browsing && (
        <div>
          <label>
            Search models
            <input
              type="search"
              value={query}
              autoComplete="off"
              autoCapitalize="off"
              onInput={(e) => search(e.currentTarget.value)}
            />
          </label>
          <small>Configured first · The Pi catalog does not imply account access</small>
          {matches.slice(0, displayLimit).map(({ value, source }) => (
            <button
              key={value}
              class="pick"
              onClick={() => {
                update(value);
                show(false);
              }}
            >
              {value}
              <small>{source}</small>
            </button>
          ))}
          {!matches.length && <p>No matches. You can still enter a model manually.</p>}
          {matches.length > displayLimit && (
            <small>Showing {displayLimit} · Type to narrow results</small>
          )}
        </div>
      )}
      {!model && (
        <>
          <small>
            {levelInfo?.label} ·{" "}
            {levelInfo?.levels
              ? "Catalog levels for the effective model"
              : "Support unknown · All configuration levels shown"}
          </small>
          {invalid && <p role="alert">Enter a listed level or false, or choose Inherit.</p>}
          {thinkingLevels.map((level) => (
            <button
              key={level}
              aria-pressed={text === level || (local === false && level === "off")}
              onClick={() => update(level)}
            >
              {level}
              {levelInfo?.levels && !levelInfo.levels.includes(level) && <small>Not listed</small>}
            </button>
          ))}
          <small>Typing false also turns thinking off.</small>
        </>
      )}
    </>
  );
}

export function Field({
  field,
  local,
  update,
  agent,
  newShared,
  suggestions = [],
  models = [],
  levelInfo,
  thinkingLevels,
}: Control & {
  agent: boolean;
  newShared: boolean;
  suggestions?: CollectionSuggestion[];
  models?: Suggestion[];
  levelInfo?: { label: string; levels?: string[] };
  thinkingLevels: string[];
}) {
  if (collections.includes(field))
    return <Collection field={field} local={local} update={update} suggestions={suggestions} />;
  if (field === "model" || field === "thinking")
    return <Manual {...{ field, local, update, models, levelInfo, thinkingLevels }} />;
  if (["description", "body", "permission"].includes(field)) {
    return (
      <>
        <label>
          {title(field)}
          {field === "permission" && " · JSON mapping"}
          <textarea
            rows={field === "body" ? 9 : 3}
            value={typeof local === "string" ? local : local == null ? "" : value(local)}
            spellcheck={field === "body"}
            onInput={(e) => update(e.currentTarget.value)}
          />
        </label>
        {field === "body" && (
          <p>
            Empty instructions inherit. Append keeps earlier instructions; replace discards them. A
            base body follows earlier shared text.
          </p>
        )}
        <button onClick={() => update(null)}>Inherit</button>
      </>
    );
  }
  const choices =
    field === "systemPromptMode" && !agent
      ? ["append"]
      : field === "systemPromptMode" || field === "bodyMode"
        ? ["append", "replace"]
        : [true, false];
  return (
    <label>
      {title(field)}
      <select
        value={local == null ? "" : String(local)}
        onChange={(e) => update(choices.find((x) => String(x) === e.currentTarget.value) ?? null)}
      >
        {!(newShared && field === "bodyMode") && (
          <option value="">{field === "bodyMode" ? "Default (replace overlay)" : "Inherit"}</option>
        )}
        {choices.map((x) => (
          <option value={String(x)}>
            {field === "enabled" ? (x ? "Enable Agent" : "Disable Agent") : String(x)}
          </option>
        ))}
      </select>
    </label>
  );
}
