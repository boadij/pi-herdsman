import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir, type loadSkills } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { safeSuggestionValue, type SuggestionCatalog } from "./suggestions.ts";

// Pi's built-in name tables are not public exports. These are selection hints,
// not a list of registered tools or loaded extensions.
const builtinTools = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
const builtinExtensions = ["llama.cpp", "codemode", "tool-search", "mcp"];

const maxEntries = 512;
const maxSkillFiles = 128;
const maxSkillBytes = 64 * 1024;
const maxDepth = 8;

type Root = {
  base: string;
  label: string;
  boundary?: string;
  extensions?: boolean;
  looseSkills?: boolean;
};

function safely<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    // A missing root, rejected entry or unavailable API is not an edit error.
    return undefined;
  }
}

function inside(path: string, root: string) {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}

function reference(path: string, home: string | undefined) {
  return home && inside(path, home) ? "~/" + relative(home, path).split(sep).join("/") : path;
}

function visible(name: string) {
  return !name.startsWith(".") && name !== "node_modules" && safeSuggestionValue(name);
}

// Collect explicit, bounded Markdown candidates; Pi alone decides whether
// each file is a usable skill. Explicit loading never scans default roots.
function collectSkills(
  { base, boundary, looseSkills, label }: Root,
  profile: string | undefined,
  readSkills: typeof loadSkills,
  home: string | undefined,
  seen: Set<string>,
  output: SuggestionCatalog["skills"],
) {
  const allowed = boundary && safely(() => realpathSync(boundary));
  if (boundary && !allowed) return;
  const visited = new Set<string>();
  let entries = maxEntries;
  let files = maxSkillFiles;
  function location(path: string) {
    if (!safeSuggestionValue(path)) return;
    const real = safely(() => realpathSync(path));
    return real && (!allowed || inside(real, allowed)) ? real : undefined;
  }
  function skill(path: string) {
    if (files <= 0) return false;
    const real = location(path);
    if (!real) return false;
    const stat = safely(() => statSync(real));
    if (!stat?.isFile()) return false;
    if (seen.has(real) || stat.size > maxSkillBytes) return true;
    files--;
    const accepted = safely(() =>
      readSkills({
        cwd: base,
        agentDir: profile ?? base,
        includeDefaults: false,
        skillPaths: [path],
      }),
    );
    if (accepted?.skills.length) {
      seen.add(real);
      output.push({ value: reference(path, home), source: label });
    }
    return true;
  }
  function walk(dir: string, depth: number) {
    if (depth > maxDepth || entries <= 0 || files <= 0) return;
    const real = location(dir);
    if (!real || visited.has(real) || !safely(() => statSync(real).isDirectory())) return;
    visited.add(real);
    if (skill(join(dir, "SKILL.md"))) return;
    const listing = safely(() => opendirSync(dir));
    if (!listing) return;
    try {
      while (entries > 0 && files > 0) {
        const entry = listing.readSync();
        if (!entry) break;
        entries--;
        if (!visible(entry.name)) continue;
        const path = join(dir, entry.name);
        if (!depth && looseSkills && entry.name.endsWith(".md") && skill(path)) continue;
        if (entry.isDirectory() || entry.isSymbolicLink()) walk(path, depth + 1);
      }
    } finally {
      listing.closeSync();
    }
  }
  walk(join(base, "skills"), 0);
}

function collectExtensions(
  { base, label }: Root,
  home: string | undefined,
  output: SuggestionCatalog["extensions"],
) {
  const directory = join(base, "extensions");
  if (realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) return;
  const listing = opendirSync(directory);
  try {
    for (let count = 0; count < maxEntries; count++) {
      const entry = listing.readSync();
      if (!entry) break;
      if (!visible(entry.name) || entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      const candidates = entry.isDirectory()
        ? [join(path, "index.ts"), join(path, "index.js")]
        : entry.isFile() && /\.[jt]s$/.test(entry.name) && !entry.name.endsWith(".d.ts")
          ? [path]
          : [];
      for (const candidate of candidates) {
        if (
          !safeSuggestionValue(candidate) ||
          !safely(() => realpathSync(candidate) === candidate && lstatSync(candidate).isFile())
        )
          continue;
        output.push({ value: reference(candidate, home), source: label });
        break;
      }
    }
  } finally {
    listing.closeSync();
  }
}

async function models(): Promise<SuggestionCatalog["model"]> {
  const pi = await import("@earendil-works/pi-ai/providers/all").catch(() => undefined);
  if (!pi) return [];
  const { getBuiltinProviders, getBuiltinModels } = pi;
  const result = new Map<string, SuggestionCatalog["model"][number]>();
  for (const provider of (safely(getBuiltinProviders) ?? []).slice(0, 128)) {
    for (const model of (safely(() => getBuiltinModels(provider)) ?? []).slice(0, 2048)) {
      if (result.size >= 4096) return [...result.values()];
      const value = provider + "/" + model.id;
      if (safeSuggestionValue(value) && !result.has(value))
        result.set(value, {
          value,
          source: "Pi catalog",
          levels: safely(() => getSupportedThinkingLevels(model)),
        });
    }
  }
  return [...result.values()];
}

// projectRoot is supplied only by the existing authenticated, trusted session
// context. No source selector or client payload can widen these scan roots.
export async function readSuggestionCatalog(
  projectRoot?: string,
  authorized = () => true,
): Promise<SuggestionCatalog> {
  const [model, pi] = await Promise.all([
    models(),
    import("@earendil-works/pi-coding-agent").catch(() => undefined),
  ]);
  const catalog: SuggestionCatalog = {
    model,
    tools: builtinTools.map((value) => ({ value, source: "Pi built-in" })),
    skills: [],
    extensions: builtinExtensions.map((name) => ({
      value: "builtin:" + name,
      source: "Pi built-in",
    })),
  };
  if (!authorized()) return catalog;
  const profile = safely(() => resolve(getAgentDir()));
  const home = safely(homedir);
  const configuredHome = process.env.HOME;
  const agentsHome = configuredHome && isAbsolute(configuredHome) ? resolve(configuredHome) : home;
  const roots: Root[] = [];
  if (profile)
    roots.push({ base: profile, label: "Pi profile", extensions: true, looseSkills: true });
  if (agentsHome)
    roots.push({
      base: join(agentsHome, ".agents"),
      label: "Home .agents",
      boundary: agentsHome,
    });
  if (projectRoot) {
    const boundary = resolve(projectRoot);
    roots.push(
      {
        base: join(boundary, ".pi"),
        label: "Project .pi",
        boundary,
        extensions: true,
        looseSkills: true,
      },
      { base: join(boundary, ".agents"), label: "Project .agents", boundary },
    );
  }
  const readSkills = pi?.loadSkills;
  const seen = new Set<string>();
  for (const root of roots) {
    if (readSkills)
      safely(() => collectSkills(root, profile, readSkills, home, seen, catalog.skills));
    if (root.extensions) safely(() => collectExtensions(root, home, catalog.extensions));
  }
  return catalog;
}
