import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { collections } from "../suggestions.ts";
import type { Open } from "./editor.tsx";
import {
  applicable,
  audiences,
  declaration,
  effective,
  groups,
  outcome,
  result,
  sourceName,
  title,
  Trace,
  value,
  type Inspection,
  type Layer,
  type Selection,
  type Source,
} from "./matrix.tsx";
import { Icon, id } from "./navigation.tsx";
import {
  configured,
  hasMember,
  list,
  listAnswer,
  memberAnswer,
  memberLabel,
  memberName,
  members,
} from "./projection.ts";

export type Target = { selection: Selection; present: boolean; path?: string };
export type Column = { layer: Layer; recipients: Inspection[] };
type Row = { field: string; member?: string };
type Slot = { column: Column } | { choices: Selection[]; key: number };

export function matches(a: Source, b: Source) {
  return a.scope === b.scope && a.path === b.path;
}

// This orders insertion affordances only. Present sources retain engine order.
function rank(scope: string, audience?: string) {
  return (
    ["bundled", "global", "project", "private"].indexOf(scope) * 10 +
    (audience ? audiences.indexOf(audience) : 9)
  );
}

function slots(columns: Column[], targets: Target[]): Slot[] {
  const missing = targets.filter((target) => !target.present);
  const output: Slot[] = [];
  for (let i = 0; i <= columns.length; i++) {
    const earlier = columns[i - 1]?.layer;
    const later = columns[i]?.layer;
    const choices = missing.flatMap(({ selection }) => {
      const order = rank(selection.scope, "audience" in selection ? selection.audience : undefined);
      return (!earlier || order > rank(earlier.scope, earlier.audience)) &&
        (!later || order < rank(later.scope, later.audience))
        ? [selection]
        : [];
    });
    if (choices.length) output.push({ choices, key: i });
    if (later) output.push({ column: columns[i] });
  }
  return output;
}

const equal = (before: unknown, after: unknown) => JSON.stringify(before) === JSON.stringify(after);
const mark = (entry: string) =>
  entry.startsWith("-")
    ? "− " + entry.slice(1)
    : entry.startsWith("+")
      ? "+ " + entry.slice(1)
      : entry;

function station(layer: Layer, { field, member }: Row, item?: Inspection) {
  const raw = layer.supplied[field],
    previous = layer.before?.[field],
    next = layer.after[field];
  const declared = configured(field, layer);
  let incoming = !!item && previous !== undefined;
  let outgoing = !!item && next !== undefined;
  let text = "",
    tone = "initial";
  if (member !== undefined) {
    const ops = list(field, raw).filter((entry) => memberName(entry) === member);
    incoming = !!item && hasMember(field, previous, member);
    outgoing = !!item && hasMember(field, next, member);
    if (ops.length) {
      text = ops.map(mark).join(", ");
      if (item && ops.length === 1 && !/^[+-]/.test(ops[0])) {
        if (incoming && outgoing) {
          text = "= " + text;
          tone = "same";
        } else if (outgoing) {
          text = "+ " + text;
          tone = "gain";
        }
      }
      if (ops.every((entry) => entry.startsWith("-"))) tone = "cut";
      if (ops.every((entry) => entry.startsWith("+"))) tone = "gain";
    } else if (incoming && !outgoing) {
      text = "− " + member;
      tone = "cut";
    }
  } else if (field === "body") {
    incoming = !!item?.layers.slice(0, item.layers.indexOf(layer)).some((source) => source.body);
    outgoing = incoming || (!!item && !!layer.body);
    if (declared) {
      if (!item) text = value(layer.body);
      else {
        text =
          layer.bodyAction === "append"
            ? "+ Append"
            : layer.bodyAction === "replace"
              ? "↻ Replace"
              : "Base";
        tone =
          layer.bodyAction === "append"
            ? "gain"
            : layer.bodyAction === "replace"
              ? "swap"
              : "initial";
      }
    }
  } else if (declared) {
    if (item && incoming && equal(previous, next) && field !== "bodyMode") {
      text = "= " + (Array.isArray(raw) ? "Repeat" : value(raw));
      tone = "same";
    } else if (Array.isArray(raw)) {
      const entries = list(field, raw);
      if (!entries.length) {
        text = "Clear";
        tone = "cut";
      } else if (entries.every((entry) => /^[+-]/.test(entry))) text = "Modify";
      else if (incoming) {
        text = "↻ Replace";
        tone = "swap";
      } else text = "Set list";
    } else if (item && incoming) {
      text = "↻ " + value(raw);
      tone = "swap";
    } else text = value(raw);
  }
  if (text && layer.skipped?.[field]) {
    text = "Skipped";
    tone = "cut";
  }
  return { text, tone, incoming, outgoing };
}

function answer(item: Inspection, { field, member }: Row) {
  const raw = effective(item, field);
  return member !== undefined
    ? memberAnswer(field, raw, member)
    : field === "bodyMode"
      ? "Actions"
      : collections.includes(field)
        ? listAnswer(field, raw)
        : result(item, field);
}

function hasDeclaration(layer: Layer, { field, member }: Row) {
  return member !== undefined
    ? list(field, layer.supplied[field]).some((entry) => memberName(entry) === member)
    : configured(field, layer);
}

function MemberTrace({ item, row }: { item: Inspection; row: Row & { member: string } }) {
  const { field, member } = row;
  return (
    <section>
      <strong>{member}</strong>
      {item.layers.map((layer) => {
        const before = memberAnswer(field, layer.before?.[field], member);
        const after = memberAnswer(field, layer.after[field], member);
        if (!hasDeclaration(layer, row) && before === after) return null;
        return (
          <p key={layer.path}>
            <strong>{sourceName(layer)}</strong>
            <small>{layer.path}</small>
            {station(layer, row, item).text && <span>{station(layer, row, item).text} · </span>}
            {before} → {after}
          </p>
        );
      })}
      <p>Effective configuration · {answer(item, row)}</p>
    </section>
  );
}

export function Matrix({
  columns,
  beforePreview,
  unsavedPath,
  item,
  choose,
  targets,
  openEditor,
  view,
}: {
  columns: Column[];
  beforePreview?: Inspection;
  unsavedPath?: string;
  item?: Inspection;
  choose: (item: Inspection) => void;
  targets: Target[];
  openEditor: Open;
  view: string;
}) {
  const [query, search] = useState("");
  const [all, showAll] = useState(false);
  const [normalClosed, foldNormal] = useState<string[]>([]);
  const [searchClosed, foldSearch] = useState<string[]>([]);
  const [inspection, inspect] = useState<Row>();
  const [expanded, expand] = useState<string[]>([]);

  useLayoutEffect(() => {
    const mobile = matchMedia("(max-width: 52rem)");
    function reset() {
      if (mobile.matches) expand([]);
    }
    mobile.addEventListener("change", reset);
    return () => mobile.removeEventListener("change", reset);
  }, []);
  const matrix = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const needle = query.trim().toLowerCase();
  const closed = needle ? searchClosed : normalClosed;
  const fold = needle ? foldSearch : foldNormal;
  const stations = slots(columns, targets);
  const missing = targets.filter(({ present }) => !present).map(({ selection }) => selection);
  const sections = Object.entries(groups).flatMap(([name, keys]) => {
    const rows = keys.flatMap((field): Row[] => {
      if (!item && field === "name") return [];
      const declared = columns.some(({ layer }) => configured(field, layer));
      if (!all && (field === "name" || !declared)) return [];
      if (
        !declared &&
        !applicable(
          field,
          item?.definition.category ??
            (view === "all" || view === "agents" ? undefined : "coordinator"),
          item?.definition.name,
        )
      )
        return [];
      const values = columns.flatMap(({ layer }) => [
        layer.supplied[field],
        ...(item ? [layer.before?.[field], layer.after[field]] : []),
      ]);
      if (item) values.push(effective(item, field));
      const names = members(field, values);
      const heading = (name + " " + field + " " + title(field)).toLowerCase();
      const wholeField = !needle || heading.includes(needle);
      const matches = names.filter((member) => wholeField || member.toLowerCase().includes(needle));
      const scalarMatch =
        !collections.includes(field) &&
        ((item && result(item, field).toLowerCase().includes(needle)) ||
          columns.some(({ layer }) =>
            (field === "body" ? layer.body : value(layer.supplied[field]))
              .toLowerCase()
              .includes(needle),
          ));
      return wholeField || matches.length || scalarMatch
        ? [{ field }, ...matches.map((member) => ({ field, member }))]
        : [];
    });
    return rows.length ? [{ name, rows }] : [];
  });

  function edit(row: Row, layer?: Layer) {
    const { field, member } = row;
    const choices = targets
      .filter(
        ({ path, selection }) =>
          (!layer || path === layer.path) &&
          (!field ||
            ("audience" in selection
              ? applicable(
                  field,
                  ["all", "agents"].includes(selection.audience) ? undefined : "coordinator",
                )
              : applicable(field, selection.category, selection.name))),
      )
      .map(({ selection }) => selection);
    if (choices.length && field !== "name") openEditor({ choices, field, part: member });
    else inspect(row);
  }

  useLayoutEffect(() => {
    if (inspection && !dialog.current?.open) dialog.current?.showModal();
  }, [inspection]);

  useLayoutEffect(() => {
    const box = matrix.current;
    const table = box?.querySelector("table");
    if (!box || !table) return;
    const left = table.querySelector("thead .setting");
    const right = table.querySelector("thead .effective");
    if (!left || !right) return;
    const rows = [...table.querySelectorAll<HTMLTableRowElement>("tr[data-setting]")];
    const inserts = [...table.querySelectorAll<HTMLButtonElement>(".insert")];
    function edges() {
      if (!box || !left || !right) return;
      const start = left.getBoundingClientRect().right;
      const end = right.getBoundingClientRect().left;
      box.toggleAttribute("data-behind", box.scrollLeft > 1);
      box.toggleAttribute("data-ahead", box.scrollLeft < box.scrollWidth - box.clientWidth - 1);
      for (const button of inserts) {
        const bounds = button.getBoundingClientRect();
        // A clipped insertion must not remain a partial pointer or keyboard target.
        button.style.visibility =
          bounds.left >= start - 1 && bounds.right <= end + 1 ? "" : "hidden";
      }
      for (const row of rows) {
        const marks = [...row.querySelectorAll("[data-mark]")].map((cell) =>
          cell.getBoundingClientRect(),
        );
        const visible = marks.some((bounds) => bounds.right > start + 8 && bounds.left < end - 8);
        row.toggleAttribute(
          "data-behind",
          !visible && marks.some((bounds) => bounds.right <= start + 8),
        );
        row.toggleAttribute(
          "data-ahead",
          !visible && marks.some((bounds) => bounds.left >= end - 8),
        );
      }
    }
    function measure() {
      if (!box || !table || !left) return;
      box.style.setProperty("--view-width", box.clientWidth + "px");
      box.style.setProperty("--header-height", left.getBoundingClientRect().height + "px");
      if (!matchMedia("(max-width: 52rem)").matches) {
        for (const excerpt of table.querySelectorAll<HTMLElement>(".prose .answer-text")) {
          const cell = excerpt.closest("td");
          cell?.toggleAttribute(
            "data-overflow",
            cell.classList.contains("expanded") || excerpt.scrollHeight > excerpt.clientHeight + 1,
          );
        }
      }
      edges();
    }
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(table);
    measure();
    box.addEventListener("scroll", edges, { passive: true });
    return () => {
      observer.disconnect();
      box.removeEventListener("scroll", edges);
    };
  });

  return (
    <>
      <div class="matrix-toolbar">
        <div class="matrix-actions">
          <input
            type="search"
            aria-label="Filter settings"
            placeholder="Find setting or value…"
            value={query}
            onInput={(e) => {
              search(e.currentTarget.value);
              foldSearch([]);
            }}
          />
          {missing.length > 0 && (
            <button class="add-layer" onClick={() => openEditor({ choices: missing })}>
              + Add layer
            </button>
          )}
        </div>
        <div class="matrix-options">
          <div class="visibility" role="group" aria-label="Settings shown">
            <button aria-pressed={!all} onClick={() => showAll(false)}>
              Configured
            </button>
            <button aria-pressed={all} onClick={() => showAll(true)}>
              All
            </button>
          </div>
          <div class="fold-controls">
            <button
              class="icon"
              aria-label="Expand all"
              title="Expand all"
              disabled={!sections.some(({ name }) => closed.includes(name))}
              onClick={() => fold([])}
            >
              <Icon kind="expand" />
              <span>Expand all</span>
            </button>
            <button
              class="icon"
              aria-label="Collapse all"
              title="Collapse all"
              disabled={!sections.some(({ name }) => !closed.includes(name))}
              onClick={() => fold(Object.keys(groups))}
            >
              <Icon kind="collapse" />
              <span>Collapse all</span>
            </button>
          </div>
        </div>
      </div>
      {columns.length > 0 && (
        <div class="legend">
          <span class="initial">Base</span>
          <span class="gain">+ Add</span>
          <span class="cut">− Remove</span>
          <span class="swap">↻ Override</span>
          <span>= Repeat</span>
          <span>─ Inherit</span>
        </div>
      )}
      {!columns.length ? (
        <p>No matching sources in definition traces.</p>
      ) : !sections.length ? (
        <p>No matching settings.{!all && " Try All to include unset settings."}</p>
      ) : (
        <div class="matrix" ref={matrix} tabIndex={0} role="region" aria-label="Definition layers">
          <table
            style={{
              "--source-count": columns.length,
              "--insertion-count": stations.length - columns.length,
            }}
          >
            <colgroup>
              <col class="setting-width" />
              {stations.map((slot) =>
                "column" in slot ? (
                  <col key={slot.column.layer.path} class="source-width" />
                ) : (
                  <col key={slot.key} class="insert-width" />
                ),
              )}
              <col class="effective-width" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" class="setting">
                  Setting
                </th>
                {stations.map((slot) => {
                  if ("choices" in slot)
                    return (
                      <th scope="col" class="insertion" key={slot.key}>
                        <button
                          class="icon insert"
                          aria-label={
                            "Insert layer: " +
                            slot.choices
                              .map(
                                (choice) =>
                                  title(choice.scope) +
                                  " · " +
                                  ("audience" in choice ? title(choice.audience) : choice.name),
                              )
                              .join(", ")
                          }
                          onClick={() => openEditor({ choices: slot.choices })}
                        >
                          <Icon kind="add" />
                        </button>
                      </th>
                    );
                  const { layer } = slot.column;
                  return (
                    <th
                      scope="col"
                      class={"source" + (layer.path === unsavedPath ? " drafting" : "")}
                      key={layer.path}
                    >
                      <button title={layer.path} onClick={() => edit({ field: "" }, layer)}>
                        <small>
                          {title(layer.scope)}
                          {layer.scope === "bundled"
                            ? " · Locked"
                            : layer.path === unsavedPath
                              ? " · Unsaved"
                              : ""}
                        </small>
                        <span class="source-name">
                          {layer.audience ? title(layer.audience) : item?.definition.name}
                        </span>
                      </button>
                    </th>
                  );
                })}
                <th scope="col" class="effective">
                  {item ? "Effective" : "In traces"}
                </th>
              </tr>
            </thead>
            {sections.map(({ name, rows }) => {
              const open = !closed.includes(name);
              return (
                <tbody key={name}>
                  <tr>
                    <th class="group" colSpan={stations.length + 2}>
                      <button
                        aria-expanded={open}
                        onClick={() =>
                          fold(open ? [...closed, name] : closed.filter((group) => group !== name))
                        }
                      >
                        <Icon kind="arrow" />
                        {name}
                      </button>
                    </th>
                  </tr>
                  {open &&
                    rows.map((row) => {
                      const { field, member } = row;
                      const key = JSON.stringify([field, member]);
                      const rowName = member ?? title(field);
                      const expandable = !!item && (field === "body" || field === "description");
                      const isExpanded = expandable && expanded.includes(field);
                      const count = new Set(
                        columns.flatMap(({ layer, recipients }) =>
                          hasDeclaration(layer, row) ? recipients.map(id) : [],
                        ),
                      ).size;
                      const text = item
                        ? answer(item, row)
                        : count + (count === 1 ? " recipient" : " recipients");
                      const changed =
                        beforePreview &&
                        item &&
                        (member !== undefined
                          ? answer(beforePreview, row) !== text
                          : !equal(effective(beforePreview, field), effective(item, field)));
                      const cells = stations.map((slot) =>
                        "column" in slot ? station(slot.column.layer, row, item) : undefined,
                      );
                      return (
                        <tr
                          data-setting={field}
                          key={key}
                          class={field === "body" || field === "description" ? "prose" : undefined}
                        >
                          <th
                            scope="row"
                            class={"setting" + (member !== undefined ? " member" : "")}
                          >
                            <button
                              onClick={() => edit(row)}
                              aria-label={
                                member === undefined ? rowName : title(field) + " · " + member
                              }
                            >
                              {member !== undefined ? (
                                <span class="member-text">{memberLabel(field, member)}</span>
                              ) : (
                                rowName
                              )}
                            </button>
                          </th>
                          {stations.map((slot, index) => {
                            const cell = cells[index];
                            if (!("column" in slot) || !cell)
                              return (
                                <td
                                  key={"gap-" + index}
                                  aria-hidden="true"
                                  class={
                                    cells[index - 1]?.outgoing &&
                                    (cells[index + 1]?.incoming ||
                                      ("choices" in slot && index === stations.length - 1))
                                      ? "wire-gap"
                                      : undefined
                                  }
                                />
                              );
                            const { layer } = slot.column;
                            return (
                              <td
                                key={layer.path}
                                data-mark={cell.text ? "" : undefined}
                                class={
                                  "station" +
                                  (cell.incoming ? " incoming" : "") +
                                  (cell.outgoing ? " outgoing" : "")
                                }
                              >
                                <button
                                  aria-label={
                                    rowName +
                                    " · " +
                                    sourceName(layer) +
                                    " · " +
                                    (cell.text || "Inherit")
                                  }
                                  title={sourceName(layer) + " · " + declaration(layer, field)}
                                  onClick={() => edit(row, layer)}
                                >
                                  {cell.text && (
                                    <span class={"chip " + cell.tone}>
                                      <span>{cell.text}</span>
                                    </span>
                                  )}
                                </button>
                              </td>
                            );
                          })}
                          <td
                            class={
                              "effective" +
                              (changed ? " delta" : "") +
                              (isExpanded ? " expanded" : "")
                            }
                          >
                            <button
                              class="answer"
                              aria-label={
                                "Inspect " + rowName + (changed ? " · Changed" : "") + " · " + text
                              }
                              onClick={() => inspect(row)}
                            >
                              <span class={"answer-text" + (text === "—" ? " absent" : "")}>
                                {changed && <span class="changed-badge">Changed</span>}
                                {text}
                              </span>
                            </button>
                            {expandable && (
                              <button
                                class="unfold"
                                aria-expanded={isExpanded}
                                aria-label={`${isExpanded ? "Collapse" : "Expand"} ${rowName} inline`}
                                onClick={() =>
                                  expand(
                                    isExpanded
                                      ? expanded.filter((entry) => entry !== field)
                                      : [...expanded, field],
                                  )
                                }
                              >
                                {isExpanded ? "Less ↑" : "More ↓"}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              );
            })}
          </table>
        </div>
      )}
      {inspection && (
        <dialog ref={dialog} onClose={() => inspect(undefined)} aria-labelledby="detail">
          <header>
            <h2 id="detail">{inspection.field ? title(inspection.field) : "Sources"}</h2>
            <button class="icon" aria-label="Close" onClick={() => dialog.current?.close()}>
              <Icon kind="close" />
            </button>
          </header>
          {inspection.field === "tools" && (
            <p>
              Signed entries can modify Pi defaults. Patterns and defaults are policy, not a live
              tool list.
            </p>
          )}
          {inspection.field === "bodyMode" && (
            <p>Composition is per layer. See Instructions for resolved actions.</p>
          )}
          {item && inspection.field ? (
            inspection.member !== undefined ? (
              <MemberTrace item={item} row={{ ...inspection, member: inspection.member }} />
            ) : (
              <Trace item={item} field={inspection.field} />
            )
          ) : (
            columns
              .filter(({ layer }) => !inspection.field || hasDeclaration(layer, inspection))
              .map(({ layer, recipients }) => (
                <section key={layer.path}>
                  <strong>{sourceName(layer)}</strong>
                  <code>{layer.path}</code>
                  {recipients.map((recipient) => {
                    const field = inspection.field;
                    const note = outcome(recipient, layer.path, field);
                    return (
                      <details key={id(recipient)}>
                        <summary>
                          {title(recipient.definition.category)} · {recipient.definition.name}
                          {field &&
                            " · " +
                              (inspection.member !== undefined
                                ? answer(recipient, inspection)
                                : (note ?? result(recipient, field)))}
                        </summary>
                        <button
                          onClick={() => {
                            dialog.current?.close();
                            choose(recipient);
                          }}
                        >
                          Open {recipient.definition.name}
                        </button>
                        {field &&
                          (inspection.member !== undefined ? (
                            <MemberTrace
                              item={recipient}
                              row={{ ...inspection, member: inspection.member }}
                            />
                          ) : (
                            <Trace item={recipient} field={field} />
                          ))}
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
