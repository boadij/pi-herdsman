import { render } from "preact";
import { useState } from "preact/hooks";
import "./app.css";

import { useEditor, type Draft } from "./editor.tsx";
import { Matrix, matches, type Column, type Target } from "./precedence.tsx";
import { id, label, useNavigation } from "./navigation.tsx";
import {
  audiences,
  title,
  sourceName,
  type Inventory,
  type Options,
  type Request,
  type Shared,
} from "./matrix.tsx";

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
  const saved = inventory?.definitions ?? [];
  const { open, panel, preview, unsavedPath } = useEditor(
    request,
    options,
    saved,
    inventory?.audiences,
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
  const navigation = useNavigation(entries, selected, select);
  return (
    <div class={navigation.className}>
      {navigation.mast}
      {navigation.drawer}
      <div class={"layout" + (!entries.length ? " without-tree" : "")}>
        {navigation.sidebar}
        <main>
          {message && <p role="status">{message}</p>}
          <div class="identity">
            {!!entries.length && navigation.selector}
            <h1>{entries.length ? label(selected) : "Sources"}</h1>
            {navigation.exit}
            <div class="source-actions">
              {options.scopes.length > 0 ? (
                <button onClick={() => open({})}>+ New or repair</button>
              ) : (
                <small>Read only</small>
              )}
            </div>
          </div>
          {!inventory && (
            <p role="alert">
              Cannot read the full inventory. Open an authorized source by name or audience for
              repair.
            </p>
          )}
          {!!entries.length && (
            <>
              <div class="trail" aria-label="Shared defaults">
                {trail.map(({ audience }) => (
                  <button
                    key={audience}
                    aria-current={selected === audience}
                    onClick={() => select(audience)}
                  >
                    {label(audience)}
                  </button>
                ))}
              </div>
              <p class="note">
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
                beforePreview={
                  item && preview?.canSave
                    ? preview.before.find((x) => id(x) === id(item))
                    : undefined
                }
                unsavedPath={unsavedPath}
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
                {source.path === unsavedPath && " · Unsaved"}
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
    Array.isArray(value.thinkingLevels) &&
    value.thinkingLevels.every((level) => typeof level === "string") &&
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
