import { normalizedToolNames } from "../../tool-names.ts";
import { title, value } from "./matrix.tsx";

export const collections = ["tools", "excludeTools", "skills", "extensions", "agents"];

type Control = {
  field: string;
  local: unknown;
  update: (next: unknown) => void;
};

function Collection({ field, local, update }: Control) {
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

export function Field({
  field,
  local,
  update,
  agent,
  newShared,
}: Control & { agent: boolean; newShared: boolean }) {
  if (collections.includes(field))
    return <Collection field={field} local={local} update={update} />;
  if (["description", "model", "body", "permission"].includes(field)) {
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
    field === "thinking"
      ? ["off", "minimal", "low", "medium", "high", "xhigh", "max", false]
      : field === "systemPromptMode" && !agent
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
