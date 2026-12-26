import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { title, type Inspection } from "./matrix.tsx";

export type Entry = Inspection | string;

export function id(entry: Entry) {
  return typeof entry === "string"
    ? entry
    : entry.definition.category + ":" + entry.definition.name;
}

export function label(entry: Entry) {
  if (typeof entry === "string") return entry === "all" ? "All definitions" : title(entry);
  return entry.definition.category === "chief" ? "Chief" : entry.definition.name;
}

export function Icon({
  kind,
}: {
  kind: "panel" | "focus" | "exit" | "close" | "arrow" | "add" | "system" | "light" | "dark";
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {kind === "panel" ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M10 4v16" />
        </>
      ) : kind === "system" ? (
        <>
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M12 17v3m-4 0h8" />
        </>
      ) : kind === "light" ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
        </>
      ) : (
        <path
          d={
            {
              focus: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
              exit: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
              close: "M6 6l12 12M6 18 18 6",
              arrow: "M9 6l6 6-6 6",
              add: "M12 5v14M5 12h14",
              dark: "M20.6 14A9 9 0 0 1 10 3.4 9 9 0 1 0 20.6 14Z",
            }[kind]
          }
        />
      )}
    </svg>
  );
}

const themes = ["system", "light", "dark"] as const;
type Theme = (typeof themes)[number];

export function useNavigation(entries: Entry[], selected: Entry, select: (key: string) => void) {
  const [sidebar, setSidebar] = useState(true);
  const [focused, setFocused] = useState(false);
  const [theme, setTheme] = useState<Theme>("system");
  const [folded, fold] = useState<string[]>([]);
  const drawer = useRef<HTMLDialogElement>(null);
  const focusButton = useRef<HTMLButtonElement>(null);
  const exitButton = useRef<HTMLButtonElement>(null);
  const selectedId = id(selected);
  const category = typeof selected === "string" ? selected : selected.definition.category;
  const parent =
    (
      {
        agent: ["agents"],
        chief: ["coordinators"],
        lead: ["coordinators", "leads"],
        manager: ["coordinators", "managers"],
        leads: ["coordinators"],
        managers: ["coordinators"],
      } as Record<string, string[]>
    )[category] ?? [];
  const ancestors = selectedId === "all" ? [] : ["all", ...parent];

  useLayoutEffect(() => {
    fold((groups) => groups.filter((group) => !ancestors.includes(group)));
  }, [selectedId]);

  function changeFocus(next: boolean) {
    setFocused(next);
    requestAnimationFrame(() => (next ? exitButton : focusButton).current?.focus());
  }

  useLayoutEffect(() => {
    if (!focused) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        changeFocus(false);
      }
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [focused]);

  function navigate(entry: Entry) {
    drawer.current?.close();
    select(id(entry));
  }

  function tree() {
    const leaves = (kind: string) =>
      entries.flatMap((entry) =>
        typeof entry !== "string" && entry.definition.category === kind
          ? [
              <li key={id(entry)}>
                <button
                  class="leaf"
                  aria-current={id(entry) === selectedId}
                  onClick={() => navigate(entry)}
                >
                  {label(entry)}
                </button>
              </li>,
            ]
          : [],
      );
    function group(name: string, children: ComponentChildren) {
      const open = !folded.includes(name);
      const available = entries.includes(name);
      return (
        <li class={ancestors.includes(name) ? "ancestor" : undefined}>
          <div class="branch">
            <button
              class="twist icon"
              aria-label={(open ? "Collapse " : "Expand ") + label(name)}
              aria-expanded={open}
              onClick={() => fold(open ? [...folded, name] : folded.filter((x) => x !== name))}
            >
              <Icon kind="arrow" />
            </button>
            <button
              class="group-name"
              disabled={!available}
              aria-current={name === selectedId}
              onClick={() => navigate(name)}
            >
              {label(name)} <small>Shared</small>
            </button>
          </div>
          {open && <ul>{children}</ul>}
        </li>
      );
    }
    return (
      <nav class="tree" aria-label="Definitions">
        <ul>
          {group(
            "all",
            <>
              {group("agents", leaves("agent"))}
              {group(
                "coordinators",
                <>
                  {leaves("chief")}
                  {group("leads", leaves("lead"))}
                  {group("managers", leaves("manager"))}
                </>,
              )}
            </>,
          )}
        </ul>
      </nav>
    );
  }

  return {
    className: "workspace " + theme + (focused ? " focused" : "") + (!sidebar ? " wide" : ""),
    mast: (
      <header class="mast">
        {!!entries.length && (
          <button
            class="sidebar-switch icon"
            aria-expanded={sidebar}
            aria-label={sidebar ? "Hide sidebar" : "Show sidebar"}
            title={sidebar ? "Hide sidebar" : "Show sidebar"}
            onClick={() => setSidebar(!sidebar)}
          >
            <Icon kind="panel" />
          </button>
        )}
        <strong>
          Herdsman <span>/</span> Designer
        </strong>
        {!!entries.length && (
          <button
            class="focus-switch icon"
            ref={focusButton}
            aria-label="Focus matrix"
            title="Focus matrix"
            onClick={() => changeFocus(true)}
          >
            <Icon kind="focus" />
          </button>
        )}
        <div class="appearance" role="group" aria-label="Appearance">
          {themes.map((mode) => (
            <button
              class="icon"
              key={mode}
              aria-pressed={mode === theme}
              aria-label={title(mode)}
              title={title(mode)}
              onClick={() => setTheme(mode)}
            >
              <Icon kind={mode} />
            </button>
          ))}
        </div>
      </header>
    ),
    sidebar: entries.length ? <aside class="sidebar">{tree()}</aside> : undefined,
    selector: (
      <button
        class="tree-switch"
        aria-haspopup="dialog"
        aria-label={"Choose definition: " + label(selected)}
        onClick={() => {
          fold((groups) => groups.filter((group) => !ancestors.includes(group)));
          drawer.current?.showModal();
          requestAnimationFrame(() => {
            const active = drawer.current?.querySelector<HTMLElement>('[aria-current="true"]');
            active?.focus();
            active?.scrollIntoView({ block: "nearest" });
          });
        }}
      >
        <Icon kind="panel" />
        <span>{label(selected)}</span>
        <Icon kind="arrow" />
      </button>
    ),
    exit: focused ? (
      <button
        class="icon exit-focus"
        ref={exitButton}
        aria-label="Exit focus"
        title="Exit focus (Esc)"
        onClick={() => changeFocus(false)}
      >
        <Icon kind="exit" />
      </button>
    ) : undefined,
    drawer: (
      <dialog class="tree-drawer" ref={drawer} aria-label="Choose a definition">
        <header>
          <strong>Definitions</strong>
          <button
            class="icon"
            aria-label="Close definitions"
            onClick={() => drawer.current?.close()}
          >
            <Icon kind="close" />
          </button>
        </header>
        {tree()}
      </dialog>
    ),
  };
}
