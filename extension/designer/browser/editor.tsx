import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Field } from "./fields.tsx";
import { Icon } from "./navigation.tsx";
import { collections, type CollectionField } from "../suggestions.ts";
import { collectionSuggestions, modelSuggestions, thinkingSupport } from "./suggestions.ts";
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
  type Inventory,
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
  unchanged: boolean;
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

type Picker = { choices?: Selection[]; field?: string; part?: string };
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

type Destination = { selection: Selection; field?: string; part?: string };

function sameSource(a: Selection, b: Selection) {
  return (
    a.scope === b.scope &&
    ("audience" in a
      ? "audience" in b && a.audience === b.audience
      : "category" in b && a.category === b.category && a.name === b.name)
  );
}

export function useEditor(
  request: Request,
  options: Options,
  definitions: Inspection[],
  audiences: Inventory["audiences"] | undefined,
  initial: Draft | null,
  refresh: (message: string, target?: Selection) => Promise<void>,
) {
  const [draft, setDraft] = useState(initial);
  const [picker, show] = useState<Picker | "edit" | "switch">();
  const [destination, continueTo] = useState<Destination>();
  const [field, focusField] = useState<string>();
  const [part, focusPart] = useState<string>();
  const [rawMode, showRaw] = useState(false);
  const [change, setChange] = useState(
    initial?.preview?.unchanged ? undefined : initial?.preview?.change,
  );
  const [preview, setPreview] = useState(initial?.preview);
  const [confirmed, setConfirmed] = useState<number>();
  const [error, report] = useState("");
  const [busy, lock] = useState(false);
  const locked = useRef(false);
  const revision = useRef(initial?.revision ?? 0);
  const accepted = useRef(revision.current);
  const inFlight = useRef<Promise<void> | undefined>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);
  const fieldsRegion = useRef<HTMLDivElement>(null);
  const focusedControl = useRef<number | undefined>(undefined);
  const controlSelector = "input, textarea, select, button";
  const visible = picker !== undefined;
  // The input buffer can differ from the snapshot without changing prepared Markdown.
  const unchanged = preview?.unchanged && preview.revision === revision.current;
  const dirty = !!change && !unchanged;

  useLayoutEffect(() => {
    if (visible) dialog.current?.showModal();
  }, [visible]);

  useLayoutEffect(() => {
    if (picker === "edit" && focusedControl.current !== undefined)
      fieldsRegion.current
        ?.querySelectorAll<HTMLElement>(controlSelector)
        [focusedControl.current]?.focus();
  }, [picker]);

  useLayoutEffect(() => {
    if (picker === "edit" && part !== undefined)
      Array.from(
        fieldsRegion.current?.querySelectorAll<HTMLInputElement>("input[data-member]") ?? [],
      )
        .find((input) => input.dataset.member === part)
        ?.focus();
  }, [picker, field, part]);

  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    lock(true);
    report("");
    try {
      await action();
    } catch (e) {
      report(String(e));
    } finally {
      locked.current = false;
      lock(false);
    }
  }

  function loadDraft(next: Draft | null) {
    revision.current = accepted.current = next?.revision ?? 0;
    setDraft(next);
    setPreview(next?.preview);
    setChange(next?.preview?.unchanged ? undefined : next?.preview?.change);
    setConfirmed(undefined);
    showRaw(false);
    focusedControl.current = undefined;
    focusField(undefined);
    focusPart(undefined);
  }

  async function begin({ selection, field, part }: Destination) {
    const next = await request<Draft>({ type: "begin", selection });
    loadDraft(next);
    focusField(field);
    focusPart(part);
    show("edit");
  }

  function select(selection: Selection, field?: string, part?: string) {
    if (locked.current) return;
    const next = { selection, field, part };
    continueTo(undefined);
    if (!draft) {
      show("switch");
      void run(() => begin(next));
    } else if (sameSource(selection, draft.target)) {
      if (field) {
        focusedControl.current = undefined;
        focusField(field);
        focusPart(part);
      }
      show("edit");
    } else {
      continueTo(next);
      show("switch");
    }
  }

  const open: Open = (next) => {
    if (locked.current) return;
    if (next.choices?.length === 1) select(next.choices[0], next.field, next.part);
    else {
      continueTo(undefined);
      show(next);
    }
  };

  function close() {
    if (locked.current) return;
    dialog.current?.close();
    continueTo(undefined);
    show(undefined);
  }

  async function finish(type: "release" | "discard" | "save") {
    if (!draft) return;
    const { draftId, target } = draft;
    const next = destination;
    await run(async () => {
      // A sent preview may still advance the revision. Never discard an
      // unobserved revision or race a locally in-flight request.
      await inFlight.current;
      const response = await request<{ ok: boolean }>({
        type,
        draftId,
        revision: type === "discard" ? accepted.current : revision.current,
        ...(type === "save" && confirmed !== undefined ? { confirmReplacement: confirmed } : {}),
      });
      if (!response.ok) throw new Error("Operation not confirmed. Check active source.");
      loadDraft(null);
      continueTo(undefined);
      if (type !== "release")
        await refresh(
          (type === "save" ? "Saved · " : "Discarded · ") + target.path,
          type === "save" && !next ? target : undefined,
        );
      if (next) {
        show("switch");
        await begin(next);
      } else show(undefined);
    });
  }

  useEffect(() => {
    if (draft && !dirty && !busy && !error && (!visible || destination)) void finish("release");
  }, [draft, dirty, busy, error, visible, destination]);

  function checkActiveSource() {
    // Recovery is explicit. Never swap out locally unsaved work on a failed request.
    if (dirty) return;
    void run(async () => {
      const current = await request<Draft | null>({ type: "draft" });
      loadDraft(current);
      continueTo(undefined);
      show(current ? "edit" : undefined);
      if (!current) await refresh("No active source");
    });
  }

  function edit(next: Change) {
    if (locked.current) return;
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
    const timer = setTimeout(() => {
      const previous = inFlight.current;
      inFlight.current = (async () => {
        await previous;
        if (!active || locked.current || current !== revision.current) return;
        try {
          let reply: Preview;
          try {
            reply = await request<Preview>({
              type: "preview",
              draftId,
              revision: current,
              baseRevision: accepted.current,
              change,
            });
          } catch (error) {
            // Recover a lost reply only from the same accepted edit.
            const recovered = await request<Draft | null>({ type: "draft" }).catch(() => null);
            if (
              recovered?.draftId !== draftId ||
              recovered.revision !== current ||
              recovered.preview?.revision !== current ||
              JSON.stringify(recovered.preview.change) !== JSON.stringify(change)
            )
              throw error;
            reply = recovered.preview;
          }
          if (reply.draftId !== draftId || reply.revision !== current)
            throw new Error("Preview not confirmed. Check active source.");
          accepted.current = current;
          if (active && current === revision.current) setPreview(reply);
        } catch (e) {
          if (active && current === revision.current) report(String(e));
        }
      })();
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
    const selected = field || patches.at(-1)?.field;
    const activeField = selected && fields.includes(selected) ? selected : fields[0];
    const affected = named
      ? [target]
      : (audiences?.find(({ audience }) => audience === target.audience)?.recipients ?? []);
    const applies = (item: Inspection) =>
      affected.some(({ category, name }) => identity(item) === category + ":" + name);
    const recipients = (preview?.canSave ? preview.after : definitions).filter(applies);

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
          suggestions={
            collections.includes(key)
              ? collectionSuggestions(
                  key as CollectionField,
                  definitions,
                  recipients,
                  target.path,
                  options.catalog,
                )
              : undefined
          }
          models={key === "model" ? modelSuggestions(definitions, options.catalog) : undefined}
          levelInfo={
            key === "thinking"
              ? thinkingSupport(
                  recipients,
                  options.catalog,
                  patches.some(({ field }) => field === "model") && !preview?.canSave,
                )
              : undefined
          }
          thinkingLevels={options.thinkingLevels}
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
    const raw =
      change && "raw" in change ? change.raw : diagnostic || rawMode ? (content ?? "") : undefined;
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
        <div
          ref={fieldsRegion}
          onFocusIn={(e) => {
            const index = Array.from(e.currentTarget.querySelectorAll(controlSelector)).indexOf(
              e.target as Element,
            );
            focusedControl.current = index < 0 ? undefined : index;
          }}
        >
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
                <select
                  value={activeField}
                  onChange={(e) => {
                    focusPart(undefined);
                    focusField(e.currentTarget.value);
                  }}
                >
                  {fields.map((key) => (
                    <option value={key}>
                      {title(key)}
                      {dirty && patches.some((p) => p.field === key) ? " · edited" : ""}
                    </option>
                  ))}
                </select>
              </label>
              {part !== undefined && <small>Selected member · {part}</small>}
              {control(activeField)}
              {activeField === "body" && overlay && control("bodyMode")}
            </>
          )}
        </div>
        {!dirty && content !== null && (
          <div class="actions">
            {!diagnostic && !rawMode && (
              <button
                onClick={() => {
                  setChange(undefined);
                  showRaw(true);
                }}
              >
                Edit Markdown
              </button>
            )}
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
              ? preview.unchanged
                ? "No source change"
                : (preview.diagnostic ?? "Preview · source changed")
              : change && !error
                ? "Previewing…"
                : "No current preview"}
          </strong>
          {preview && (preview.changed || preview.before.length > 0) && (
            <Impact preview={preview} field={activeField} path={target.path} />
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
          {dirty && (
            <button onClick={() => finish("discard")}>
              Discard{destination ? " & continue" : ""}
            </button>
          )}
          {destination && <button onClick={() => continueTo(undefined)}>Stay</button>}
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
            {destination ? " & continue" : ""}
          </button>
        </div>
      </>
    );
  }
  const choosing = typeof picker === "object" ? picker : undefined;
  const choices = choosing?.choices;
  const panel = (
    <>
      {draft && dirty && (
        <div class="draft">
          <strong>
            Unsaved · {recipient(draft.target)} / {title(draft.target.scope)}
          </strong>
          <code>{draft.target.path}</code>
          <button disabled={busy} onClick={() => show("edit")}>
            Review
          </button>
        </div>
      )}
      {!visible && error && (
        <p role="alert">
          {error}{" "}
          {!dirty && (
            <button disabled={busy} onClick={checkActiveSource}>
              Check active source
            </button>
          )}
        </p>
      )}
      {visible && (
        <dialog
          ref={dialog}
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
          aria-labelledby="editor"
        >
          <header>
            <h2 id="editor">
              {picker === "edit"
                ? "Edit source"
                : choices
                  ? "Choose a layer"
                  : picker === "switch"
                    ? "Open source"
                    : "New or repair"}
            </h2>
            <button class="icon" aria-label="Close" disabled={busy} onClick={close}>
              <Icon kind="close" />
            </button>
          </header>
          <fieldset disabled={busy}>
            {picker === "edit" && draft ? (
              controls(draft)
            ) : picker === "switch" ? (
              draft && dirty && destination ? (
                <>
                  <p>
                    Unsaved work in {recipient(draft.target)} · {title(draft.target.scope)}
                  </p>
                  <code>{draft.target.path}</code>
                  <div class="actions">
                    <button onClick={() => show("edit")}>Review &amp; save</button>
                    <button onClick={() => finish("discard")}>Discard &amp; continue</button>
                    <button
                      onClick={() => {
                        continueTo(undefined);
                        show("edit");
                      }}
                    >
                      Stay
                    </button>
                  </div>
                </>
              ) : busy || !error ? (
                <p role="status">Opening source…</p>
              ) : null
            ) : choices ? (
              choices.map((choice) => (
                <button
                  class="pick"
                  onClick={() => select(choice, choosing?.field, choosing?.part)}
                >
                  {recipient(choice)} · {title(choice.scope)}
                </button>
              ))
            ) : (
              <NewSource options={options} begin={select} />
            )}
          </fieldset>
          {error && (
            <p role="alert">
              {error}{" "}
              {!dirty && (
                <button disabled={busy} onClick={checkActiveSource}>
                  Check active source
                </button>
              )}
            </p>
          )}
        </dialog>
      )}
    </>
  );
  return { panel, open, preview, unsavedPath: dirty ? draft?.target.path : undefined };
}
