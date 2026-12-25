import { render } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import "./app.css";

type Fields = Record<string, unknown>;
type Source = { scope: string; path: string; audience?: string };
type Layer = Source & {
  supplied: Fields;
  before?: Fields;
  after: Fields;
  skipped?: Record<string, string>;
  body: string;
  bodyAction: string;
};
type Inspection = {
  definition: { category: string; name: string; frontmatter: Fields; body: string };
  layers: Layer[];
  bodyFragments: (Source & { body: string })[];
};
type Inventory = { definitions: Inspection[]; shared: Source[] };

const audiences = ["all", "agents", "coordinators", "leads", "managers"];
const groups = {
  Settings: ["name", "description", "enabled", "model", "thinking"],
  Tools: ["tools", "excludeTools", "noTools", "noBuiltinTools"],
  Extensions: ["extensions", "noExtensions"],
  Skills: ["skills", "inheritSkills", "noSkills"],
  Delegation: ["agents"],
  Instructions: ["body", "bodyMode", "systemPromptMode"],
  Context: ["inheritProjectContext", "inheritGlobalContext", "inheritAncestorContext"],
  Permissions: ["permission"],
};

function title(key: string) {
  return key === "body"
    ? "Instructions"
    : key.charAt(0).toUpperCase() + key.slice(1).replace(/[A-Z]/g, " $&").toLowerCase();
}

function value(x: unknown): string {
  if (x === undefined) return "Not set";
  if (x === "") return "Empty";
  return typeof x === "string" ? x : JSON.stringify(x);
}

function result({ definition }: Inspection, field: string) {
  return value(field === "body" ? definition.body : definition.frontmatter[field]);
}

function declaration(layer: Layer, field: string) {
  if (field === "body") return title(layer.bodyAction);
  if (!Object.hasOwn(layer.supplied, field)) return "—";
  const supplied = layer.supplied[field];
  const text = Array.isArray(supplied) && !supplied.length ? "Clear []" : value(supplied);
  return layer.skipped?.[field] ? "Skipped · " + text : text;
}

function sourceName(source: Source) {
  return title(source.scope) + " · " + title(source.audience ?? "named");
}

function Trace({ item, field }: { item: Inspection; field: string }) {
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

type Column = { layer: Layer; recipients: Inspection[] };

function audienceColumns(definitions: Inspection[], audience: string) {
  const columns = new Map<string, Column>();
  for (const item of definitions) {
    for (const layer of item.layers) {
      if (layer.audience !== audience) continue;
      const column = columns.get(layer.path) ?? { layer, recipients: [] };
      column.recipients.push(item);
      columns.set(layer.path, column);
    }
  }
  const scopes = ["bundled", "global", "project", "private"];
  return [...columns.values()].sort(
    (a, b) => scopes.indexOf(a.layer.scope) - scopes.indexOf(b.layer.scope),
  );
}

function Matrix({
  columns,
  item,
  choose,
}: {
  columns: Column[];
  item?: Inspection;
  choose: (item: Inspection) => void;
}) {
  const [query, search] = useState("");
  const [closed, collapse] = useState<string[]>([]);
  const [field, show] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const filter = query.trim().toLowerCase();
  const sections = Object.entries(groups)
    .map(([name, keys]) => ({
      name,
      keys: keys.filter((key) => {
        if (
          key !== "body" &&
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
  if (!columns.length) return <p>No matching shared sources in named traces.</p>;
  return (
    <>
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
                    {title(band.scope)}
                  </th>
                ))}
                <th rowSpan={2}>{item ? "Effective" : "In traces"}</th>
              </tr>
              <tr>
                {columns.map(({ layer }) => (
                  <th scope="col" key={layer.path}>
                    <button title={layer.path} onClick={() => show("")}>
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
                        <th scope="row">{title(key)}</th>
                        {columns.map(({ layer }) => (
                          <td key={layer.path}>
                            <button onClick={() => show(key)}>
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
                          <button onClick={() => show(key)}>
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
                  const source = recipient.layers.find((entry) => entry.path === layer.path);
                  return (
                    <details key={category + ":" + name}>
                      <summary>
                        {title(category)} · {name}
                        {field && source && (
                          <>
                            {" "}
                            · {declaration(source, field)}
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

function Designer({ definitions, shared }: Inventory) {
  const [selected, select] = useState<Inspection | string>(definitions[0] ?? "all");
  const [theme, appearance] = useState("system");
  const item = typeof selected === "string" ? undefined : selected;
  const columns =
    typeof selected === "string"
      ? audienceColumns(definitions, selected)
      : selected.layers.map((layer) => ({ layer, recipients: [] }));
  const entries = [
    ...audiences.filter((audience) => shared.some((source) => source.audience === audience)),
    ...definitions,
  ];
  const branches = ["shared", "agent", "lead", "manager", "chief"].map((category) => ({
    category,
    options: entries.filter((entry) =>
      typeof entry === "string" ? category === "shared" : entry.definition.category === category,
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
                <button aria-current={entry === selected} onClick={() => select(entry)}>
                  {label(entry)}
                </button>
              ))}
            </section>
          ))}
        </nav>
        <main>
          <select
            aria-label="Definition"
            value={String(entries.indexOf(selected))}
            onChange={(e) => select(entries[Number(e.currentTarget.value)])}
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
          <p>
            {item
              ? title(item.definition.category) +
                " · Effective configuration, not session capabilities."
              : "Shared declarations · Inspect each recipient’s actual trace."}
          </p>
          <Matrix key={entries.indexOf(selected)} columns={columns} item={item} choose={select} />
        </main>
      </div>
    </div>
  );
}

async function start(root: HTMLElement) {
  const token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("Missing launch credential");
  const response = await fetch("/api", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ type: "inventory" }),
  });
  if (!response.ok) throw new Error("Inventory unavailable");
  const inventory: Inventory = await response.json();
  render(<Designer definitions={inventory.definitions} shared={inventory.shared} />, root);
}

const root = document.getElementById("app")!;
render(<p>Reading definitions…</p>, root);
void start(root).catch(() => {
  root.textContent =
    "Could not read definitions. Check the configuration and reopen Designer with a fresh link.";
});
