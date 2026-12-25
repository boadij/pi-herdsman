import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Field, collections } from "./fields.tsx";
import {
  applicable,
  effective,
  groups,
  outcome,
  recipient,
  result,
  title,
  Trace,
  type Fields,
  type Inspection,
  type Options,
  type Request,
  type Selection,
} from "./matrix.tsx";

type Change = { patches: { field: string; value: unknown }[] } | { raw: string } | { remove: true };
type Preview = {
  draftId: string;
  revision: number;
  change: Change;
  content: string | null;
  changed: boolean;
  replacement: boolean;
  diagnostic?: string;
  before: Inspection[];
  after: Inspection[];
  references: string[];
  canSave: boolean;
};
export type Draft = {
  draftId: string;
  revision: number;
  target: Selection & { path: string };
  content: string | null;
  frontmatter: Fields;
  body: string;
  diagnostic?: string;
  preview?: Preview;
};

const settings = Object.values(groups)
  .flat()
  .filter((x) => x !== "name");
function identity({ definition }: Inspection) {
  return definition.category + ":" + definition.name;
}

function Impact({ preview, field, path }: { preview: Preview; field: string; path: string }) {
  const before = new Map(preview.before.map((item) => [identity(item), item]));
  const after = new Map(preview.after.map((item) => [identity(item), item]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  const edited = "patches" in preview.change ? preview.change.patches.map((p) => p.field) : [];
  return (
    <>
      {preview.references.length > 0 && <p>Known references: {preview.references.join(", ")}</p>}
      <strong>Recipients reviewed · {keys.size}</strong>
      {[...keys].map((key) => {
        const a = before.get(key);
        const b = after.get(key);
        const changed = settings.filter(
          (x) =>
            x !== "bodyMode" &&
            JSON.stringify(a && effective(a, x)) !== JSON.stringify(b && effective(b, x)),
        );
        const affected =
          "remove" in preview.change ? changed : [...new Set([field, ...edited, ...changed])];
        const notes = b
          ? affected.flatMap((x) => {
              const note = outcome(b, path, x);
              return note ? [title(x) + " · " + note] : [];
            })
          : [];
        return (
          <details key={key}>
            <summary>
              {key} ·{" "}
              {!a
                ? "New"
                : !b
                  ? "Deleted"
                  : changed.length
                    ? changed.map(title).join(", ")
                    : "No effective change"}
              {notes.map((note) => (
                <small>{note}</small>
              ))}
            </summary>
            {affected.map((x) => (
              <div key={x}>
                <strong>{title(x)}</strong>
                {x !== "bodyMode" && (
                  <pre>
                    {a ? result(a, x) : "Absent"} → {b ? result(b, x) : "Absent"}
                  </pre>
                )}
                {b && (
                  <details>
                    <summary>Preview provenance</summary>
                    <Trace item={b} field={x} />
                  </details>
                )}
              </div>
            ))}
          </details>
        );
      })}
      <details>
        <summary>Prepared source</summary>
        <pre>{preview.content ?? "Remove file"}</pre>
      </details>
    </>
  );
}

type Picker = { choices?: Selection[]; field?: string; create?: boolean };
export type Open = (picker: Picker) => void;

function NewSource({
  options,
  begin,
}: {
  options: Options;
  begin: (selection: Selection) => void;
}) {
  const [index, scopeIndex] = useState(0);
  const { scope, categories, audiences } = options.scopes[index];
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const choices = [...categories, ...audiences];
  const selected = choices.includes(key) ? key : choices[0];
  const named = categories.includes(selected);
  return (
    <>
      <label>
        Scope
        <select value={index} onChange={(e) => scopeIndex(+e.currentTarget.value)}>
          {options.scopes.map((item, i) => (
            <option value={i}>{title(item.scope)}</option>
          ))}
        </select>
      </label>
      <label>
        Definition or audience
        <select value={selected} onChange={(e) => setKey(e.currentTarget.value)}>
          {choices.map((x) => (
            <option value={x}>{categories.includes(x) ? title(x) : "Shared · " + title(x)}</option>
          ))}
        </select>
      </label>
      {named && selected !== "chief" && (
        <label>
          Frontmatter name
          <input
            value={name}
            onInput={(e) => setName(e.currentTarget.value)}
            autoCapitalize="off"
            autoComplete="off"
          />
        </label>
      )}
      <p>
        Open an existing source for editing or repair, or start a new layer. Chief supports a global
        override only.
      </p>
      <button
        disabled={named && selected !== "chief" && !name.trim()}
        onClick={() =>
          begin(
            named
              ? { scope, category: selected, name: selected === "chief" ? "chief" : name.trim() }
              : { scope, audience: selected },
          )
        }
      >
        Open source
      </button>
    </>
  );
}

function validate(change: Change): Change {
  if (!("patches" in change)) return change;
  return {
    patches: change.patches.map(({ field, value }) => {
      if (field === "permission" && typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          throw new Error("Enter a JSON mapping.");
        }
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("Enter a JSON mapping.");
      }
      if (
        collections.includes(field) &&
        Array.isArray(value) &&
        value.some((x) => !x.trim() || /^[+-]$/.test(x.trim()))
      )
        throw new Error("Complete the " + title(field) + " entry.");
      if (
        field === "tools" &&
        Array.isArray(value) &&
        value.some((x) => x.includes(",") || x.trim() !== x)
      )
        throw new Error("Complete each tool name and leave the entry to preview.");
      return { field, value };
    }),
  };
}

export function useEditor(
  request: Request,
  options: Options,
  definitions: Inspection[],
  initial: Draft | null,
  refresh: (message: string, target?: Selection) => Promise<void>,
) {
  const [draft, setDraft] = useState(initial);
  const [picker, show] = useState<Picker | undefined>(initial ? {} : undefined);
  const [change, setChange] = useState(initial?.preview?.change);
  const [preview, setPreview] = useState(initial?.preview);
  const [confirmed, setConfirmed] = useState<number>();
  const [error, report] = useState("");
  const [busy, lock] = useState(false);
  const revision = useRef(initial?.revision ?? 0);
  const dialog = useRef<HTMLDialogElement>(null);
  const open: Open = (next) => {
    if (!draft) report("");
    show({ ...next, create: !next.choices });
  };
  useLayoutEffect(() => {
    if (picker) dialog.current?.showModal();
  }, [picker]);
  async function run(action: () => Promise<void>) {
    lock(true);
    report("");
    try {
      await action();
    } catch (e) {
      report(String(e));
    } finally {
      lock(false);
    }
  }
  function begin(selection: Selection) {
    void run(async () => {
      const next = await request<Draft>({ type: "begin", selection });
      revision.current = next.revision;
      show({ field: picker?.field });
      setDraft(next);
    });
  }
  function finish(type: "discard" | "save") {
    if (!draft) return;
    void run(async () => {
      const { draftId, target } = draft;
      const response = await request<{ ok: boolean }>(
        type === "save"
          ? { type, draftId, revision: preview?.revision, confirmReplacement: confirmed }
          : { type, draftId },
      );
      if (!response.ok) throw new Error("Operation not confirmed. Reopen Designer to check.");
      dialog.current?.close();
      show(undefined);
      setDraft(null);
      setConfirmed(undefined);
      setChange(undefined);
      setPreview(undefined);
      await refresh(
        (type === "save" ? "Saved · " : "Discarded · ") + target.path,
        type === "save" ? target : undefined,
      );
    });
  }
  function edit(next: Change) {
    revision.current++;
    setConfirmed(undefined);
    report("");
    setPreview(undefined);
    setChange(next);
  }
  useEffect(() => {
    if (!draft || !change || preview) return;
    const { draftId } = draft;
    const current = revision.current;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const reply = await request<Preview>({
          type: "preview",
          draftId,
          revision: current,
          change: validate(change),
        });
        if (
          active &&
          current === revision.current &&
          reply.draftId === draftId &&
          reply.revision === current
        )
          setPreview(reply);
      } catch (e) {
        if (active && current === revision.current) report(String(e));
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [draft, change, preview]);

  function controls(source: Draft) {
    const { target, content, frontmatter, body, diagnostic } = source;
    const named = "category" in target;
    const category = named
      ? target.category
      : target.audience === "agents"
        ? "agent"
        : target.audience === "all"
          ? undefined
          : "coordinator";
    const agent = category === "agent";
    const layers = named
      ? definitions
          .find(({ definition: d }) => d.category === category && d.name === target.name)
          ?.layers.filter((l) => !l.audience)
      : undefined;
    const scopes = ["bundled", "global", "project", "private"];
    const overlay =
      !named || layers?.some((l) => scopes.indexOf(l.scope) < scopes.indexOf(target.scope));
    const fields = settings.filter(
      (x) =>
        applicable(x, category, named ? target.name : undefined) && (x !== "bodyMode" || overlay),
    );
    const patches = change && "patches" in change ? change.patches : [];
    const selected = picker?.field || patches.at(-1)?.field;
    const field = selected && fields.includes(selected) ? selected : fields[0];
    function control(key: string) {
      const patch = patches.find((p) => p.field === key);
      const local = patch
        ? patch.value
        : key === "body"
          ? body
          : key === "bodyMode" && !named && content === null
            ? "append"
            : frontmatter[key];
      return (
        <Field
          key={key}
          field={key}
          local={local}
          agent={agent}
          newShared={!named && content === null}
          update={(value) =>
            edit({ patches: [...patches.filter((p) => p.field !== key), { field: key, value }] })
          }
        />
      );
    }
    const remove = change && "remove" in change;
    const raw = change && "raw" in change ? change.raw : diagnostic ? (content ?? "") : undefined;
    const removal = !named
      ? "Remove shared layer"
      : preview?.canSave && remove
        ? preview.after.length
          ? "Remove override"
          : "Delete last named source"
        : !layers
          ? "Remove named source"
          : layers.length === 1
            ? "Delete last named source"
            : "Remove override";
    return (
      <>
        <strong>
          {recipient(target)} · {title(target.scope)}
          {content === null ? " · New layer" : ""}
        </strong>
        <code>{target.path}</code>
        {diagnostic && <p>Original source · {diagnostic}</p>}
        {remove ? (
          <h3>{removal}?</h3>
        ) : raw !== undefined ? (
          <label>
            Source Markdown
            <textarea
              rows={12}
              value={raw}
              spellcheck={false}
              onInput={(e) => edit({ raw: e.currentTarget.value })}
            />
          </label>
        ) : (
          <>
            <label>
              Setting
              <select value={field} onChange={(e) => show({ field: e.currentTarget.value })}>
                {fields.map((key) => (
                  <option value={key}>
                    {title(key)}
                    {patches.some((p) => p.field === key) ? " · edited" : ""}
                  </option>
                ))}
              </select>
            </label>
            {control(field)}
            {field === "body" && overlay && control("bodyMode")}
          </>
        )}
        {!change && content !== null && (
          <div class="actions">
            {!diagnostic && <button onClick={() => edit({ raw: content })}>Edit Markdown</button>}
            <button onClick={() => edit({ remove: true })}>{removal}</button>
          </div>
        )}
        <details>
          <summary>Original source</summary>
          <pre>{content ?? "New file"}</pre>
        </details>
        <section>
          <strong role="status">
            {preview
              ? (preview.diagnostic ??
                (preview.changed ? "Preview · source changed" : "No source change"))
              : change && !error
                ? "Previewing…"
                : "No current preview"}
          </strong>
          {preview && (preview.changed || preview.before.length > 0) && (
            <Impact preview={preview} field={field} path={target.path} />
          )}
        </section>
        {target.scope !== "project" && (
          <p>
            {target.scope === "global"
              ? "Global changes may affect other projects."
              : "Private changes may affect linked worktrees."}
          </p>
        )}
        {preview?.replacement && preview.canSave && (
          <label>
            <input
              type="checkbox"
              checked={confirmed === preview.revision}
              onChange={(e) => setConfirmed(e.currentTarget.checked ? preview.revision : undefined)}
            />
            I confirm this layer replaces earlier instructions for {recipient(target)}.
          </label>
        )}
        {error && change && <button onClick={() => edit({ ...change })}>Preview again</button>}
        <div class="actions">
          <button onClick={() => finish("discard")}>Discard</button>
          <button
            class="primary"
            disabled={
              !preview?.canSave ||
              preview.revision !== revision.current ||
              (preview.replacement && confirmed !== preview.revision) ||
              !!error
            }
            onClick={() => finish("save")}
          >
            {remove ? "Confirm · " + removal : "Save source"}
          </button>
        </div>
      </>
    );
  }
  const choices = picker?.choices;
  const matching =
    !draft ||
    choices?.some(
      (x) => x.scope === draft.target.scope && recipient(x) === recipient(draft.target),
    ) ||
    (!choices && !picker?.create);
  const panel = (
    <>
      {draft && (
        <div class="draft">
          <strong>Draft · {recipient(draft.target)}</strong>
          <code>{draft.target.path}</code>
          <small>
            {preview?.diagnostic ?? (preview?.canSave ? "Preview ready" : error || "Not saved")}
          </small>
          <button onClick={() => show({})}>Review draft</button>
        </div>
      )}
      {picker && (
        <dialog
          ref={dialog}
          onClose={() => show(undefined)}
          onCancel={(e) => {
            if (busy) e.preventDefault();
          }}
          aria-labelledby="editor"
        >
          <header>
            <h2 id="editor">
              {draft ? "Edit source" : choices ? "Choose a layer" : "New or repair"}
            </h2>
            <button disabled={busy} onClick={() => dialog.current?.close()}>
              Close
            </button>
          </header>
          <fieldset disabled={busy}>
            {draft ? (
              <>
                {matching ? (
                  controls(draft)
                ) : (
                  <>
                    <p>
                      One source at a time. Save or discard this draft before editing another
                      source.
                    </p>
                    <code>{draft.target.path}</code>
                    <button onClick={() => show({})}>Review existing draft</button>
                  </>
                )}
              </>
            ) : choices ? (
              choices.map((choice) => (
                <button class="pick" onClick={() => begin(choice)}>
                  {recipient(choice)} · {title(choice.scope)}
                </button>
              ))
            ) : (
              <NewSource options={options} begin={begin} />
            )}
          </fieldset>
          {error && <p role="alert">{error}</p>}
        </dialog>
      )}
    </>
  );
  return { panel, open, preview };
}
