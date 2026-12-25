import { render } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import "./app.css";

import { useEditor, type Open, type Draft } from "./editor.tsx";
import {
  applicable,
  audiences,
  groups,
  title,
  outcome,
  result,
  value,
  declaration,
  sourceName,
  Trace,
  type Inspection,
  type Layer,
  type Inventory,
  type Options,
  type Selection,
  type Request,
  type Shared,
  type Source,
} from "./matrix.tsx";

type Target = { selection: Selection; present: boolean; path?: string };
type Column = { layer: Layer; recipients: Inspection[] };

function matches(a: Source, b: Source) {
  return a.scope === b.scope && a.path === b.path;
}
function id(entry: Inspection | string) {
  return typeof entry === "string"
    ? entry
    : entry.definition.category + ":" + entry.definition.name;
}

function Matrix({
  columns,
  item,
  choose,
  targets,
  openEditor,
  view,
}: {
  targets: Target[];
  view: string;
  openEditor: Open;
  columns: Column[];
  item?: Inspection;
  choose: (item: Inspection) => void;
}) {
  const [query, search] = useState("");
  const [closed, collapse] = useState<string[]>([]);
  const [field, show] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const missing = targets.filter((t) => !t.present);
  const add = (scope?: string) => {
    const choices = missing
      .filter((t) => !scope || t.selection.scope === scope)
      .map((t) => t.selection);
    if (choices.length)
      return (
        <button
          class="add"
          aria-label={scope ? "Add " + scope + " layer" : "Add layer"}
          onClick={() => openEditor({ choices })}
        >
          {scope ? "+" : "+ Add layer"}
        </button>
      );
  };
  function edit(key: string, layer?: Layer) {
    const choices = targets
      .filter((t) => {
        if (layer && t.path !== layer.path) return false;
        const x = t.selection;
        return (
          !key ||
          ("audience" in x
            ? applicable(
                key,
                x.audience === "all" || x.audience === "agents" ? undefined : "coordinator",
              )
            : applicable(key, x.category, x.name))
        );
      })
      .map((t) => t.selection);
    if (choices.length && key !== "name") openEditor({ choices, field: key });
    else show(key);
  }
  const filter = query.trim().toLowerCase();
  const sections = Object.entries(groups)
    .map(([name, keys]) => ({
      name,
      keys: keys.filter((key) => {
        if (
          ((key === "name" && !item) ||
            !applicable(
              key,
              item?.definition.category ??
                (view === "all" || view === "agents" ? undefined : "coordinator"),
              item?.definition.name,
            )) &&
          !columns.some(({ layer }) => Object.hasOwn(layer.supplied, key)) &&
          !(item && Object.hasOwn(item.definition.frontmatter, key))
        )
          return false;
        return (
          !filter ||
          [
            name,
            key,
            title(key),
            item && result(item, key),
            ...columns.map(({ layer }) =>
              key === "body" ? layer.body : value(layer.supplied[key]),
            ),
          ]
            .join(" ")
            .toLowerCase()
            .includes(filter)
        );
      }),
    }))
    .filter((section) => section.keys.length);
  const bands: { scope: string; span: number }[] = [];
  for (const { layer } of columns) {
    const last = bands.at(-1);
    if (last?.scope === layer.scope) last.span++;
    else bands.push({ scope: layer.scope, span: 1 });
  }
  useLayoutEffect(() => {
    if (field !== undefined) dialog.current?.showModal();
  }, [field]);
  if (!columns.length)
    return (
      <>
        <p>No matching shared sources in named traces.</p>
        {add()}
      </>
    );
  return (
    <>
      <div class="actions">
        <input
          type="search"
          aria-label="Filter settings"
          placeholder="Find setting or value…"
          value={query}
          onInput={(e) => {
            search(e.currentTarget.value);
            collapse([]);
          }}
        />
        {add()}
      </div>
      {!sections.length ? (
        <p>No matching settings.</p>
      ) : (
        <div class="matrix" tabIndex={0} role="region" aria-label="Definition layers">
          <table>
            <thead>
              <tr>
                <th rowSpan={2}>Setting</th>
                {bands.map((band) => (
                  <th scope="colgroup" colSpan={band.span}>
                    {title(band.scope)} {add(band.scope)}
                  </th>
                ))}
                <th rowSpan={2}>{item ? "Effective" : "In traces"}</th>
              </tr>
              <tr>
                {columns.map(({ layer }) => (
                  <th scope="col" key={layer.path}>
                    <button title={layer.path} onClick={() => edit("", layer)}>
                      {layer.audience ? title(layer.audience) : item?.definition.name}
                      <small>{layer.path.split(/[\\/]/).at(-1)}</small>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            {sections.map(({ name, keys }) => {
              const open = !closed.includes(name);
              return (
                <tbody key={name}>
                  <tr>
                    <th class="group" colSpan={columns.length + 2}>
                      <button
                        aria-expanded={open}
                        onClick={() =>
                          collapse(open ? [...closed, name] : closed.filter((x) => x !== name))
                        }
                      >
                        {open ? "▾ " : "▸ "}
                        {name}
                      </button>
                    </th>
                  </tr>
                  {open &&
                    keys.map((key) => (
                      <tr key={key}>
                        <th scope="row">
                          <button onClick={() => edit(key)}>{title(key)}</button>
                        </th>
                        {columns.map(({ layer }) => (
                          <td key={layer.path}>
                            <button
                              aria-label={
                                title(key) +
                                " · " +
                                sourceName(layer) +
                                " · " +
                                declaration(layer, key)
                              }
                              onClick={() => edit(key, layer)}
                            >
                              {item
                                ? declaration(layer, key)
                                : key === "body"
                                  ? value(layer.body)
                                  : Object.hasOwn(layer.supplied, key)
                                    ? value(layer.supplied[key])
                                    : "—"}
                            </button>
                          </td>
                        ))}
                        <td>
                          <button
                            aria-label={
                              title(key) +
                              (item
                                ? " · Effective · " +
                                  (key === "bodyMode" ? "Actions" : result(item, key))
                                : " · Recipients")
                            }
                            onClick={() => show(key)}
                          >
                            {item
                              ? key === "bodyMode"
                                ? "Actions"
                                : result(item, key)
                              : "Recipients"}
                          </button>
                        </td>
                      </tr>
                    ))}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
      {field !== undefined && (
        <dialog ref={dialog} onClose={() => show(undefined)} aria-labelledby="detail">
          <header>
            <h2 id="detail">{field ? title(field) : "Sources"}</h2>
            <button onClick={() => dialog.current?.close()}>Close</button>
          </header>
          {field === "tools" && (
            <p>
              Signed entries modify inherited tools (including the Pi baseline). Plain names form an
              allowlist. Exclusions apply afterwards.
            </p>
          )}
          {field === "bodyMode" && (
            <p>Composition is per layer. See Instructions for resolved actions.</p>
          )}
          {field && item ? (
            <Trace item={item} field={field} />
          ) : (
            columns.map(({ layer, recipients }) => (
              <section key={layer.path}>
                <strong>{sourceName(layer)}</strong>
                <code>{layer.path}</code>
                {recipients.map((recipient) => {
                  const { category, name } = recipient.definition;
                  const source = recipient.layers.find((entry) => matches(entry, layer));
                  const note = outcome(recipient, layer.path, field);
                  return (
                    <details key={category + ":" + name}>
                      <summary>
                        {title(category)} · {name}
                        {field && source && (
                          <>
                            {" "}
                            · {declaration(source, field)}
                            {note && " · " + note}
                            {field !== "bodyMode" && " → " + result(recipient, field)}
                          </>
                        )}
                      </summary>
                      <button onClick={() => choose(recipient)}>Open {name}</button>
                      {field && <Trace item={recipient} field={field} />}
                    </details>
                  );
                })}
              </section>
            ))
          )}
        </dialog>
      )}
    </>
  );
}

type Data = { inventory?: Inventory; shared: Shared[] };

async function read(request: Request): Promise<Data> {
  try {
    const inventory = await request<Inventory>({ type: "inventory" });
    if (!validInventory(inventory)) throw new StartupError("response");
    return { inventory, shared: inventory.shared };
  } catch {
    const shared = await request<Shared[]>({ type: "shared" });
    if (!Array.isArray(shared)) throw new StartupError("response");
    return { shared };
  }
}

function Designer({
  request,
  options,
  initial,
  draft,
}: {
  request: Request;
  options: Options;
  initial: Data;
  draft: Draft | null;
}) {
  const [{ inventory, shared }, update] = useState(initial);
  const [message, notify] = useState("");
  const [selection, select] = useState("");
  const [theme, appearance] = useState("system");
  const saved = inventory?.definitions ?? [];
  const { open, panel, preview } = useEditor(
    request,
    options,
    saved,
    draft,
    async (notice, target) => {
      if (target)
        select("audience" in target ? target.audience : target.category + ":" + target.name);
      notify(notice);
      try {
        update(await read(request));
      } catch {
        update({ shared: [] });
        notify(notice + " · Refresh failed. Reopen Designer.");
      }
    },
  );
  const projected = new Map(saved.map((item) => [id(item), item]));
  if (preview?.canSave) {
    const after = new Set(preview.after.map(id));
    for (const item of preview.before) if (!after.has(id(item))) projected.delete(id(item));
    for (const item of preview.after) projected.set(id(item), item);
  }
  const definitions = [...projected.values()];
  const entries = [
    ...audiences.filter((a) => inventory?.audiences.some((x) => x.audience === a)),
    ...definitions,
  ];
  const selected =
    entries.find((x) => id(x) === selection) ?? definitions[0] ?? entries[0] ?? "all";
  const item = typeof selected === "string" ? undefined : selected;
  const view =
    item?.definition.category === "chief"
      ? "coordinators"
      : item
        ? item.definition.category + "s"
        : String(selected);
  const audience = inventory?.audiences.find((x) => x.audience === view);
  const recipients = definitions.filter(({ definition: d }) =>
    audience?.recipients.some((r) => r.category === d.category && r.name === d.name),
  );
  const sources = audience?.sources ?? [];
  const columns: Column[] = item
    ? item.layers.map((layer) => ({ layer, recipients: [] }))
    : sources.flatMap((source) => {
        const matching = recipients.filter((x) => x.layers.some((l) => matches(l, source)));
        const layer = matching[0]?.layers.find((l) => matches(l, source));
        return layer ? [{ layer, recipients: matching }] : [];
      });
  function writable(source: Shared) {
    return (
      source.present !== null &&
      !source.readOnly &&
      options.scopes.some((x) => x.scope === source.scope && x.audiences.includes(source.audience))
    );
  }
  const trail =
    inventory?.audiences.filter((a) =>
      item
        ? a.recipients.some(
            (x) => x.category === item.definition.category && x.name === item.definition.name,
          )
        : a.audience === view || sources.some((s) => s.audience === a.audience),
    ) ?? [];
  const targets: Target[] = [];
  if (item) {
    const { category, name } = item.definition;
    for (const { scope, categories } of options.scopes) {
      if (!categories.includes(category)) continue;
      const layer = item.layers.find((x) => !x.audience && x.scope === scope);
      targets.push({ selection: { scope, category, name }, present: !!layer, path: layer?.path });
    }
  }
  for (const source of sources) {
    if (!writable(source) || (item?.definition.category === "chief" && source.scope !== "global"))
      continue;
    const { audience, scope, path, present } = source;
    targets.push({
      selection: { scope, audience },
      path,
      present: !!present || columns.some((c) => matches(c.layer, source)),
    });
  }
  const branches = ["shared", "agent", "lead", "manager", "chief"].map((category) => ({
    category,
    options: entries.filter((entry) =>
      typeof entry === "string"
        ? category === "shared"
          ? entry === "all" || entry === "coordinators"
          : entry === category + "s"
        : entry.definition.category === category,
    ),
  }));
  function label(entry: Inspection | string) {
    return typeof entry === "string"
      ? entry === "all"
        ? "All definitions"
        : title(entry)
      : entry.definition.name;
  }
  return (
    <div class={theme}>
      <header>
        <strong>Herdsman / Designer</strong>
        <select
          aria-label="Appearance"
          value={theme}
          onChange={(e) => appearance(e.currentTarget.value)}
        >
          {["system", "light", "dark"].map((mode) => (
            <option value={mode}>{title(mode)}</option>
          ))}
        </select>
      </header>
      <div class="layout">
        <nav>
          {branches.map(({ category, options }) => (
            <section>
              <strong>{title(category)}</strong>
              {options.map((entry) => (
                <button aria-current={entry === selected} onClick={() => select(id(entry))}>
                  {label(entry)}
                </button>
              ))}
            </section>
          ))}
        </nav>
        <main>
          {message && <p role="status">{message}</p>}
          {options.scopes.length > 0 && (
            <button class="new" onClick={() => open({})}>
              + New or repair
            </button>
          )}
          {options.scopes.length === 0 && <small>Read only</small>}
          {!inventory && (
            <p role="alert">
              Cannot read the full inventory. Open an authorized source by name or audience for
              repair.
            </p>
          )}
          {entries.length > 0 && (
            <>
              <select
                aria-label="Definition"
                value={String(entries.indexOf(selected))}
                onChange={(e) => select(id(entries[Number(e.currentTarget.value)]))}
              >
                {branches.map(({ category, options }) => (
                  <optgroup label={title(category)}>
                    {options.map((entry) => (
                      <option value={entries.indexOf(entry)}>{label(entry)}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <h1>{label(selected)}</h1>
              <div class="trail">
                {trail.map((x) => (
                  <button aria-current={selected === x.audience} onClick={() => select(x.audience)}>
                    {label(x.audience)}
                  </button>
                ))}
              </div>
              <p>
                {item
                  ? title(item.definition.category) +
                    " · Effective configuration, not session capabilities."
                  : "Shared declarations · Inspect each recipient’s actual trace."}
              </p>
              {preview?.canSave && <small>Showing the unsaved preview</small>}
              <Matrix
                key={id(selected)}
                columns={columns}
                item={item}
                choose={(x) => select(id(x))}
                targets={targets}
                openEditor={open}
                view={view}
              />
            </>
          )}
          {(!inventory
            ? shared
            : !item
              ? sources.filter(
                  (s) => s.present !== false && !columns.some((c) => matches(c.layer, s)),
                )
              : []
          ).map((source) => (
            <section>
              <strong>
                {sourceName(source)} ·{" "}
                {source.present === null ? "Unavailable" : source.present ? "Present" : "Absent"}
              </strong>
              <code>{source.path}</code>
              <p>{source.diagnostic ?? source.readOnly}</p>
              {writable(source) && (
                <button
                  onClick={() =>
                    open({ choices: [{ audience: source.audience, scope: source.scope }] })
                  }
                >
                  Open shared source
                </button>
              )}
            </section>
          ))}
          {panel}
        </main>
      </div>
    </div>
  );
}

type StartupStage =
  | "setup"
  | "network"
  | "unauthorized"
  | "forbidden"
  | "http"
  | "rejected"
  | "response"
  | "render";
const startupMessages: Record<StartupStage, string> = {
  setup: "Designer could not start: open it with a fresh Designer link.",
  network:
    "Designer could not reach the server. Check the connection, then reopen Designer with a fresh link.",
  unauthorized: "Designer rejected the access credential.",
  forbidden: "Designer rejected this request as forbidden.",
  http: "Designer rejected the request.",
  rejected: "Designer rejected the request. Reopen Designer with a fresh link.",
  response: "Designer received an unreadable response. Reopen Designer with a fresh link.",
  render: "Designer could not display the definitions. Reopen Designer with a fresh link.",
};
class StartupError extends Error {
  stage: StartupStage;
  status?: number;
  constructor(stage: StartupStage, status?: number) {
    super(
      stage === "unauthorized" || stage === "forbidden" || stage === "http"
        ? startupMessages[stage].replace(/\.$/, "") +
            (status === undefined ? "" : " (" + status + ")") +
            ". Reopen Designer with a fresh link."
        : startupMessages[stage],
    );
    this.stage = stage;
    this.status = status;
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validInventory(value: unknown): value is Inventory {
  return (
    record(value) &&
    Array.isArray(value.definitions) &&
    Array.isArray(value.shared) &&
    Array.isArray(value.audiences)
  );
}
function validOptions(value: unknown): value is Options {
  return (
    record(value) &&
    typeof value.editing === "string" &&
    Array.isArray(value.scopes) &&
    value.scopes.every(
      (x) =>
        record(x) &&
        typeof x.scope === "string" &&
        Array.isArray(x.categories) &&
        Array.isArray(x.audiences),
    )
  );
}
function validDraft(value: unknown): value is Draft {
  return (
    value === null ||
    (record(value) &&
      typeof value.draftId === "string" &&
      Number.isSafeInteger(value.revision) &&
      record(value.target) &&
      typeof value.target.path === "string")
  );
}

async function start(root: HTMLElement) {
  let token: string;
  try {
    token = location.hash.slice(1);
    history.replaceState(null, "", location.pathname);
  } catch {
    throw new StartupError("setup");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new StartupError("setup");
  let starting = true;
  const request: Request = async (operation) => {
    let response: Response;
    try {
      response = await fetch("/api", {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(operation),
      });
    } catch {
      throw new StartupError("network");
    }
    if (!response.ok) {
      const status = Number.isSafeInteger(response.status) ? response.status : undefined;
      throw new StartupError(
        status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "http",
        status,
      );
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new StartupError("response");
    }
    if (record(result) && typeof result.error === "string") {
      if (starting) throw new StartupError("rejected");
      throw new Error(result.error);
    }
    return result as never;
  };
  const [initial, options, draft] = await Promise.all([
    read(request),
    request<Options>({ type: "options" }).then((v) => {
      if (!validOptions(v)) throw new StartupError("response");
      return v;
    }),
    request<Draft | null>({ type: "draft" }).then((v) => {
      if (!validDraft(v)) throw new StartupError("response");
      return v;
    }),
  ]);
  starting = false;
  try {
    render(<Designer request={request} options={options} draft={draft} initial={initial} />, root);
  } catch {
    throw new StartupError("render");
  }
}

const root = document.getElementById("app")!;
try {
  render(<p>Reading definitions…</p>, root);
} catch {
  root.textContent = startupMessages.setup;
}
void start(root).catch((error: unknown) => {
  root.textContent = error instanceof StartupError ? error.message : startupMessages.response;
});
