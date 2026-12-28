import {
  chmodSync,
  lstatSync,
  linkSync,
  closeSync,
  openSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  renameSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  loadProjectContextFiles,
  parseFrontmatter as parsePiFrontmatter,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizedToolNames } from "./tool-names.ts";
import { snapshotTextFiles } from "./core.ts";
import { gitDiscoveryTimeoutMs, privateRepositoryRoot } from "./git.ts";
import { herdsmanTempRoot } from "./storage.ts";
import {
  CHIEF_DEFINITION_NAME,
  FLEXIBLE_LEAD_DEFINITION_NAME,
  isAssignedLeadDefinitionName,
  isDefinitionName,
  MANAGED_LEAD_DEFINITION_NAME,
  ORCHESTRATOR_LEAD_DEFINITION_NAME,
  reservedDefinitionCategory,
} from "./definition-identity.ts";

export {
  CHIEF_DEFINITION_NAME,
  FLEXIBLE_LEAD_DEFINITION_NAME,
  isAssignedLeadDefinitionName,
  MANAGED_LEAD_DEFINITION_NAME,
  MANAGER_DEFINITION_NAME,
  ORCHESTRATOR_LEAD_DEFINITION_NAME,
} from "./definition-identity.ts";

export const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const THINKING_LEVELS = new Set<string>(VALID_THINKING_LEVELS);
const SYSTEM_PROMPT_MODES = new Set(["append", "replace"]);
type BodyMode = "replace" | "append";
const BODY_MODES = new Set<BodyMode>(["append", "replace"]);
const STRING_FIELDS = new Set([
  "name",
  "description",
  "model",
  "thinking",
  "systemPromptMode",
  "bodyMode",
]);
const BOOLEAN_CAPABILITY_FIELDS = new Set([
  "enabled",
  "noTools",
  "noBuiltinTools",
  "noSkills",
  "noExtensions",
  "inheritGlobalContext",
  "inheritAncestorContext",
  "inheritProjectContext",
  "inheritSkills",
]);
const ARRAY_FIELDS = new Set(["tools", "excludeTools", "skills", "extensions", "agents"]);
const SUPPORTED_FIELDS = new Set([
  "name",
  "description",
  "permission",
  ...STRING_FIELDS,
  ...BOOLEAN_CAPABILITY_FIELDS,
  ...ARRAY_FIELDS,
]);
const BODY_FILE_REFERENCE =
  sep === "\\"
    ? /^[ \t]*@((?:[\\/]|~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\).+?)[ \t]*$/gmu
    : /^[ \t]*@((?:\/|~\/|\.\.?\/).+?)[ \t]*$/gmu;
const BUNDLED_DEFINITION_ROOT = fileURLToPath(new URL(".", import.meta.url));

const definitionDirectories = {
  agent: ["agents"],
  lead: ["coordinators", "leads"],
  manager: ["coordinators", "managers"],
  chief: ["coordinators"],
} as const;

export type DefinitionCategory = keyof typeof definitionDirectories;

function definitionDirectory(root: string, category: DefinitionCategory): string {
  return join(root, ...definitionDirectories[category]);
}

export function supportsDefinitionLaunchSettings(
  definition: Pick<AgentDefinition, "category" | "name">,
): boolean {
  return (
    definition.category === "agent" ||
    definition.category === "manager" ||
    (definition.category === "lead" &&
      (isAssignedLeadDefinitionName(definition.name) ||
        ![
          FLEXIBLE_LEAD_DEFINITION_NAME,
          ORCHESTRATOR_LEAD_DEFINITION_NAME,
          MANAGED_LEAD_DEFINITION_NAME,
        ].includes(definition.name)))
  );
}

const RUNTIME_LEAD_FIELDS = new Set([
  "name",
  "description",
  "bodyMode",
  "tools",
  "excludeTools",
  "agents",
]);

export type FrontmatterValue = string | boolean | string[] | { [key: string]: unknown };
export type Frontmatter = {
  enabled?: boolean;
  model?: string;
  thinking?: string | false;
  bodyMode?: BodyMode;
  permission?: { [key: string]: unknown };
  noTools?: boolean;
  noBuiltinTools?: boolean;
  tools?: string[];
  excludeTools?: string[];
  noSkills?: boolean;
  skills?: string[];
  noExtensions?: boolean;
  extensions?: string[];
  agents?: string[];
  inheritGlobalContext?: boolean;
  inheritAncestorContext?: boolean;
  inheritProjectContext?: boolean;
  [key: string]: FrontmatterValue | undefined;
};

export type AgentDefinition = {
  category: DefinitionCategory;
  name: string;
  path: string;
  frontmatter: Frontmatter;
  body: string;
  extensionSource?: string;
  projectSource?: string;
  overrideSource?: string;
  privateRepositorySource?: string;
  projectSharedSource?: boolean;
  privateRepositorySharedSource?: boolean;
};

export const AGENT_COORDINATION_TOOLS = [
  "list_agents",
  "delegate_agent",
  "resume_agent",
  "steer_agent",
  "interrupt_agent",
  "reply_agent",
  "stop_agent",
  "inspect_agent",
  "read_agent_transcript",
] as const;

export const SUPERVISOR_TOOLS = ["message_manager", "message_chief"] as const;
const PEER_TOOLS = ["list_peers", "message_peer"] as const;
const STAFF_TOOLS = [
  "list_staff",
  "inspect_staff",
  "read_staff_transcript",
  "message_staff",
] as const;
export const MANAGER_TOOLS = [
  "message_chief",
  ...PEER_TOOLS,
  ...STAFF_TOOLS,
  "delegate_work",
  "resume_work",
  "stop_lead",
  "remove_worktree",
  "integrate_branch",
  "git_inspect",
  "git_manage",
] as const;
export const LEAD_COORDINATION_TOOLS = [
  ...AGENT_COORDINATION_TOOLS,
  ...SUPERVISOR_TOOLS,
  ...PEER_TOOLS,
] as const;
export const CHIEF_TOOLS = [
  ...STAFF_TOOLS,
  "list_environment",
  "prepare_repository",
  "open_workspace",
  "rename_workspace",
  "start_coordinator",
  "resume_manager",
  "stop_hierarchy",
] as const;

const SHARED_FILENAME = "_shared.md";
export type SharedAudience = "all" | "agents" | "coordinators" | "leads" | "managers";

function sharedDefinitionPaths(root: string, category: DefinitionCategory) {
  const paths: { path: string; audience: SharedAudience }[] = [
    { path: join(root, SHARED_FILENAME), audience: "all" },
  ];
  for (const audience of definitionDirectories[category]) {
    root = join(root, audience);
    paths.push({ path: join(root, SHARED_FILENAME), audience });
  }
  return paths;
}

export function sharedAudienceApplies(
  audience: SharedAudience,
  category: DefinitionCategory,
): boolean {
  return sharedDefinitionPaths("", category).some((entry) => entry.audience === audience);
}

function reservedSharedPath(path: string): boolean {
  return basename(path).toLowerCase() === SHARED_FILENAME;
}

function markdownFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    // Dotfile managers deploy definitions as symlinks; reading follows them.
    return (entry.isFile() || entry.isSymbolicLink()) &&
      (entry.name.endsWith(".md") || reservedSharedPath(path))
      ? [path]
      : [];
  });
}

type EditPreview = { path: string; content: string | null; diagnostics: Set<string> };

// Only an edit preview can collect failures and continue. Runtime discovery stays strict.
function previewResults<T>(preview: EditPreview | undefined, read: () => T[]): T[] {
  try {
    return read();
  } catch (error) {
    if (!preview) throw error;
    preview.diagnostics.add(error instanceof Error ? error.message : String(error));
    return [];
  }
}

function namedPaths(root: string, category: DefinitionCategory): string[] {
  const stats = statSync(root, { throwIfNoEntry: false });
  if (!stats) return [];
  if (!stats.isDirectory()) throw new Error(`definition directory is not a directory: ${root}`);
  const chiefPath = join(root, "chief.md");
  return category === "chief"
    ? lstatSync(chiefPath, { throwIfNoEntry: false })
      ? [chiefPath]
      : []
    : markdownFiles(root);
}

function readDefinitionLayer(
  scopeRoot: string,
  category: DefinitionCategory,
  options: DiscoveryOptions,
  targetName?: string,
  preview?: EditPreview,
): AgentDefinition[] {
  const root = definitionDirectory(scopeRoot, category);
  if (options.guarded) checkSourceDirectory(root, scopeRoot);
  const paths = namedPaths(root, category);
  if (
    preview &&
    preview.content !== null &&
    dirname(preview.path) === root &&
    !reservedSharedPath(preview.path) &&
    !paths.includes(preview.path) &&
    (category !== "chief" || basename(preview.path) === "chief.md")
  )
    paths.push(preview.path);
  const definitions = paths
    .filter((path) => !path.endsWith(".example.md"))
    .sort()
    .flatMap((path) =>
      previewResults(preview, () => {
        if (reservedSharedPath(path)) {
          const canonical = join(root, SHARED_FILENAME);
          if (path !== canonical)
            throw new Error(
              `${path}: reserved filename; rename named definitions or move shared settings to ${canonical}`,
            );
          return [];
        }
        if (preview?.path === path && preview.content === null) return [];
        const content =
          preview?.path === path
            ? preview.content
            : options.guarded
              ? readSource(path, scopeRoot).content
              : readFileSync(path, "utf8");
        if (content === null) throw new Error("Missing definition: " + path);
        const parsed = parseDefinitionFile(path, content);
        const frontmatter = parsed.frontmatter as Frontmatter;
        const name = typeof frontmatter.name === "string" ? frontmatter.name : "";
        if (category !== "agent" && !isDefinitionName(name))
          throw new Error(`${path}: invalid ${category} definition name`);
        const reserved = reservedDefinitionCategory(name);
        if (reserved && reserved !== category) {
          const destination = join(definitionDirectory(scopeRoot, reserved), `${name}.md`);
          const message = `${path}: definition belongs in ${destination}`;
          if (category !== "agent" || scopeRoot === BUNDLED_DEFINITION_ROOT)
            throw new Error(message);
          options.onWarning?.(`${message}; file excluded from discovery`);
          return [];
        }
        if (category === "chief" && name !== CHIEF_DEFINITION_NAME)
          throw new Error(`${path}: chief.md must define chief`);
        if (targetName !== undefined && name !== targetName) return [];
        const definition: AgentDefinition = {
          category,
          name,
          path,
          frontmatter,
          body: resolveBodyFileReferences(parsed.body, path),
        };
        validateDefinitionFields(path, frontmatter, name);
        return [definition];
      }),
    );
  const pathsByName = new Map<string, string[]>();
  for (const definition of definitions)
    pathsByName.set(definition.name, [
      ...(pathsByName.get(definition.name) ?? []),
      definition.path,
    ]);
  for (const [name, paths] of pathsByName) {
    if (paths.length < 2) continue;
    const message = `multiple definitions found for ${category} ${name}: ${paths.join(", ")}`;
    if (!preview) throw new Error(message);
    preview.diagnostics.add(message);
    pathsByName.delete(name);
  }
  return preview ? definitions.filter(({ name }) => pathsByName.has(name)) : definitions;
}

function parseDefinitionFile(path: string, content: string) {
  let parsed: ReturnType<typeof parsePiFrontmatter<Record<string, unknown>>>;
  try {
    parsed = parsePiFrontmatter<Record<string, unknown>>(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path}: ${message}`, { cause: error });
  }
  if (!isPlainObject(parsed.frontmatter))
    throw new Error(`${path}: frontmatter must be a YAML mapping`);
  return parsed;
}

class NamedSharedCollision extends Error {}

function parseSharedDefinition(path: string, content: string) {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const closing = normalized.indexOf("\n---", 3);
  const parsed = parseDefinitionFile(path, normalized);
  const frontmatter = parsed.frontmatter as Frontmatter;
  if (Object.hasOwn(frontmatter, "name"))
    throw new NamedSharedCollision(
      `${path}: reserved for shared settings; rename this named definition, keeping its name`,
    );
  if (
    !/^---[ \t]*\n/u.test(normalized) ||
    closing < 0 ||
    !/^---[ \t]*(?:\n|$)/u.test(normalized.slice(closing + 1))
  )
    throw new Error(`${path}: expected --- frontmatter delimiters`);
  validateDefinitionFields(path, frontmatter);
  return { path, frontmatter, body: resolveBodyFileReferences(parsed.body, path) };
}

function resolveBodyFileReferences(body: string, definitionPath: string): string {
  return body.replace(BODY_FILE_REFERENCE, (_match, input: string) => {
    const homeRelative = input.startsWith("~/") || input.startsWith(`~${sep}`);
    const expanded = homeRelative ? resolve(homedir(), input.slice(2)) : input;
    return `@${isAbsolute(expanded) ? expanded : resolve(dirname(definitionPath), expanded)}`;
  });
}

function isPlainObject(value: unknown): value is { [key: string]: unknown } {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const isArrayModifier = (entry: string): boolean => entry.startsWith("+") || entry.startsWith("-");

function validateArrayFields(
  frontmatter: Frontmatter,
  invalid: (field: string, reason: string) => never,
): void {
  for (const field of ARRAY_FIELDS) {
    const value = frontmatter[field];
    if (
      value !== undefined &&
      (!Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string" || entry.trim().length === 0) ||
        (field === "agents" &&
          new Set(value.filter((entry) => !isArrayModifier(entry))).size !==
            value.filter((entry) => !isArrayModifier(entry)).length))
    )
      invalid(
        field,
        field === "agents"
          ? "must be an array with unique explicit names and non-empty modifiers"
          : "must be an array of non-empty strings",
      );
    if (Array.isArray(value)) {
      const entries =
        field === "tools" ? normalizedToolNames(value as string[]) : (value as string[]);
      for (const entry of entries)
        if (
          isArrayModifier(entry) &&
          (!entry.slice(1).trim() || (field === "tools" && entry.slice(1).trim().includes("*")))
        )
          invalid(
            field,
            field === "tools"
              ? "modifiers require exact tool names without wildcards"
              : "modifiers require a non-empty name",
          );
    }
  }
  validateIntrinsicToolPolicy(frontmatter, invalid);
}

function applyArrayModifiers(base: readonly string[], entries: readonly string[]): string[] {
  const plain = entries.filter((entry) => !isArrayModifier(entry));
  const result = plain.length > 0 || entries.length === 0 ? [...new Set(plain)] : [...base];
  for (const entry of entries) {
    if (!isArrayModifier(entry)) continue;
    const value = entry.slice(1);
    const index = result.indexOf(value);
    if (entry[0] === "+" && index < 0) result.push(value);
    if (entry[0] === "-" && index >= 0) result.splice(index, 1);
  }
  return result;
}

function composeFrontmatter(
  base: Frontmatter | undefined,
  override: Frontmatter,
  definitionName: string,
  category: DefinitionCategory,
): Frontmatter {
  const effective: Frontmatter = { ...base, ...override };
  for (const field of ARRAY_FIELDS) {
    const rawEntries = override[field];
    if (!Array.isArray(rawEntries)) continue;
    const entries = field === "tools" ? normalizedToolNames(rawEntries as string[]) : rawEntries;
    const baseEntries = base?.[field];
    if (!entries.some((entry) => isArrayModifier(entry as string))) continue;
    if (field === "tools") {
      const normalized = normalizedToolNames(entries as string[]);
      if (baseEntries === undefined) {
        effective.tools =
          normalized.length > 0 && normalized.every(isArrayModifier)
            ? normalized
            : applyArrayModifiers([], normalized);
        continue;
      }
      const inheritedTools = normalizedToolNames(baseEntries as string[]);
      const inheritedRelative = inheritedTools.length > 0 && inheritedTools.every(isArrayModifier);
      if (inheritedRelative && normalized.length > 0 && normalized.every(isArrayModifier)) {
        effective.tools = [...inheritedTools, ...normalized];
        continue;
      }
    }
    if (
      field === "agents" &&
      baseEntries === undefined &&
      category === "lead" &&
      entries.every((entry) => isArrayModifier(entry as string))
    )
      throw new Error(
        `agent ${definitionName} field agents: modifier-only overlays require an explicit agents allowlist`,
      );
    const inherited =
      field === "tools"
        ? normalizedToolNames(baseEntries as string[] | undefined)
        : ((baseEntries as string[] | undefined) ?? []);
    const normalized =
      field === "tools" ? normalizedToolNames(entries as string[]) : (entries as string[]);
    effective[field] = applyArrayModifiers(inherited, normalized);
  }
  return effective;
}

export function mergeFrontmatter(
  base: Frontmatter,
  override: Frontmatter,
  category: DefinitionCategory = "agent",
): Frontmatter {
  const name = String(override.name ?? base.name ?? "");
  validateArrayFields(override, (field, reason) => {
    throw new Error(`agent ${name} field ${field}: ${reason}`);
  });
  return composeFrontmatter(base, override, name, category);
}

function validateDefinitionFields(source: string, frontmatter: Frontmatter, name?: string): void {
  const invalid = (field: string, reason: string): never => {
    throw new Error(`${source}${name ? ` agent ${name}` : ""} field ${field}: ${reason}`);
  };
  for (const field of Object.keys(frontmatter))
    if (!SUPPORTED_FIELDS.has(field)) invalid(field, "is not a supported agent-definition field");
  if (frontmatter.permission !== undefined && !isPlainObject(frontmatter.permission))
    invalid("permission", "must be a mapping");
  if (name !== undefined && !name) invalid("name", "must be a non-empty string");
  for (const field of BOOLEAN_CAPABILITY_FIELDS)
    if (frontmatter[field] !== undefined && typeof frontmatter[field] !== "boolean")
      invalid(field, "must be a boolean");
  validateArrayFields(frontmatter, invalid);
  if (frontmatter.model !== undefined) {
    if (typeof frontmatter.model !== "string" || !frontmatter.model)
      invalid("model", "must be a non-empty string");
  }
  if (frontmatter.description !== undefined && typeof frontmatter.description !== "string")
    invalid("description", "must be a string");
  if (
    frontmatter.thinking !== undefined &&
    frontmatter.thinking !== false &&
    (typeof frontmatter.thinking !== "string" || !THINKING_LEVELS.has(frontmatter.thinking))
  )
    invalid("thinking", "must be one of off, minimal, low, medium, high, xhigh, max, or false");
  if (
    frontmatter.systemPromptMode !== undefined &&
    (typeof frontmatter.systemPromptMode !== "string" ||
      !SYSTEM_PROMPT_MODES.has(frontmatter.systemPromptMode))
  )
    invalid("systemPromptMode", "must be append or replace");
  if (
    frontmatter.bodyMode !== undefined &&
    (typeof frontmatter.bodyMode !== "string" || !BODY_MODES.has(frontmatter.bodyMode))
  )
    invalid("bodyMode", "must be append or replace");
}

export function matchesToolPattern(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "u").test(name);
}

function validateIntrinsicToolPolicy(
  frontmatter: Frontmatter,
  invalid: (field: string, reason: string) => never,
): void {
  // Check exclusions before layer composition can erase the modifiers.
  for (const pattern of normalizedToolNames(frontmatter.excludeTools)) {
    if (matchesToolPattern(pattern.replace(/^\+/u, ""), "load_skill"))
      invalid(
        "excludeTools",
        `pattern ${JSON.stringify(pattern)} cannot exclude intrinsic tool "load_skill"`,
      );
  }
  if (normalizedToolNames(frontmatter.tools).includes("-load_skill"))
    invalid("tools", 'modifier cannot remove intrinsic tool "load_skill"');
}

export type ConfiguredToolPolicy = {
  mode: "inherit" | "relative" | "explicit";
  explicit: boolean;
  tools: string[];
  excluded: string[];
};

export function configuredToolPolicy(
  definition: AgentDefinition,
  requiredTools: readonly string[],
): ConfiguredToolPolicy {
  validateIntrinsicToolPolicy(definition.frontmatter, (field, reason) => {
    throw new Error(`agent ${definition.name} field ${field}: ${reason}`);
  });
  const configured = normalizedToolNames(definition.frontmatter.tools);
  const relative =
    definition.frontmatter.tools !== undefined &&
    configured.length > 0 &&
    configured.every(isArrayModifier);
  const mode: ConfiguredToolPolicy["mode"] =
    definition.frontmatter.tools === undefined ? "inherit" : relative ? "relative" : "explicit";
  const required = new Set(requiredTools);
  const terminal = new Map<string, boolean>();
  if (relative)
    for (const operation of configured) {
      const name = operation.slice(1);
      terminal.set(name, operation[0] === "-");
    }
  const removed = [...terminal].filter(([, isRemoved]) => isRemoved).map(([name]) => name);
  const forbiddenRequired = removed.find((name) => required.has(name));
  if (forbiddenRequired)
    throw new Error(
      `agent ${definition.name} tools modifier cannot remove required tool ${JSON.stringify(forbiddenRequired)}`,
    );
  const excluded = [...normalizedToolNames(definition.frontmatter.excludeTools), ...removed]
    .filter((pattern) => !required.has(pattern))
    .filter((pattern, index, all) => all.indexOf(pattern) === index);
  for (const pattern of excluded) {
    if (!pattern.includes("*")) continue;
    const matched = requiredTools.find((tool) => matchesToolPattern(pattern, tool));
    if (matched)
      throw new Error(
        `agent ${definition.name} excludeTools pattern ${JSON.stringify(pattern)} ` +
          `matches required tool ${JSON.stringify(matched)}; ` +
          `required tools cannot be excluded by patterns`,
      );
  }
  return {
    mode,
    explicit: mode === "explicit",
    tools: configured.filter((tool) => !isArrayModifier(tool) && !required.has(tool)),
    excluded,
  };
}

export function toolPolicyAllowsName(
  policy: ReturnType<typeof configuredToolPolicy>,
  requiredTools: ReadonlySet<string>,
  name: string,
): boolean {
  if (requiredTools.has(name)) return true;
  if (policy.excluded.some((pattern) => matchesToolPattern(pattern, name))) return false;
  return (
    policy.mode !== "explicit" || policy.tools.some((pattern) => matchesToolPattern(pattern, name))
  );
}

const namedSourceFields = {
  bundled: "extensionSource",
  global: "overrideSource",
  project: "projectSource",
  private: "privateRepositorySource",
} as const;

export type DefinitionLayerTrace = {
  scope: keyof typeof namedSourceFields;
  audience?: SharedAudience;
  skipped?: Record<string, string>;
  path: string;
  supplied: Frontmatter;
  before?: Frontmatter;
  after: Frontmatter;
  body: string;
  bodyAction: "base" | "inherit" | "append" | "replace";
};

export type DefinitionInspection = {
  definition: AgentDefinition;
  layers: DefinitionLayerTrace[];
  bodyFragments: DefinitionBodyFragment[];
};

type DefinitionTraceCapture = {
  layers: DefinitionLayerTrace[];
  bodyFragments: DefinitionBodyFragment[];
};

type DefinitionSource = DefinitionBodyFragment & {
  audience?: SharedAudience;
  frontmatter: Frontmatter;
};

function composeDefinition(
  category: DefinitionCategory,
  name: string,
  sources: DefinitionSource[],
  trace?: DefinitionTraceCapture,
): AgentDefinition {
  const provenance: Partial<AgentDefinition> = {};
  const fragments: DefinitionBodyFragment[] = [];
  let namedPath: string | undefined;
  let fields: Frontmatter | undefined;
  const launch = supportsDefinitionLaunchSettings({ category, name });
  for (const { path, scope, audience, frontmatter: supplied, body } of sources) {
    const firstNamed = !audience && !namedPath;
    const { bodyMode, ...applicable } = supplied;
    if (firstNamed && bodyMode)
      throw new Error(
        `${path} agent ${name} field bodyMode: only valid when overlaying an existing agent`,
      );
    const skipped: Record<string, string> = {};
    if (category !== "agent") {
      const recipient = category === "lead" && launch ? "managed Lead" : name;
      for (const field of Object.keys(applicable)) {
        if (RUNTIME_LEAD_FIELDS.has(field)) continue;
        const agentOnly = field === "enabled" || field === "permission";
        if (!agentOnly && launch) continue;
        if (!audience)
          throw new Error(
            `${path} ${recipient} field ${field}: is not supported (${category} ${name})`,
          );
        skipped[field] = agentOnly ? "Agent-only setting" : "runtime-only profile";
        delete applicable[field];
      }
      if (applicable.systemPromptMode === "replace")
        throw new Error(
          `${path} ${recipient} field systemPromptMode: must be append (${category} ${name})`,
        );
    }
    const before: Frontmatter | undefined = fields;
    try {
      fields = composeFrontmatter(before, applicable, name, category);
    } catch (error) {
      throw new Error(
        `${path} ${category}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!audience) {
      namedPath = path;
      provenance[namedSourceFields[scope]] = path;
    } else if (body || Object.keys(applicable).length) {
      if (scope === "project") provenance.projectSharedSource = true;
      if (scope === "private") provenance.privateRepositorySharedSource = true;
    }
    const bodyAction = firstNamed ? "base" : !body ? "inherit" : (bodyMode ?? "replace");
    if (bodyAction === "replace") fragments.length = 0;
    if (body) fragments.push({ path, scope, body });
    trace?.layers.push({
      scope,
      path,
      audience,
      skipped,
      supplied,
      before,
      after: fields,
      body,
      bodyAction,
    });
  }
  if (!namedPath || !fields) throw new Error(`Missing named source for ${category} ${name}`);
  if (trace) trace.bodyFragments = fragments;
  return {
    ...provenance,
    category,
    name,
    path: namedPath,
    frontmatter: fields,
    body: fragments.map(({ body }) => body).join("\n\n"),
  };
}

export type DiscoverAgentDefinitionsOptions = {
  projectRoot?: string;
  onWarning?: (message: string) => void;
  usage?: "assigned-lead";
  validateAgentReferences?: boolean;
};

function missingReference(
  definition: AgentDefinition,
  reference: string,
  names: ReadonlySet<string>,
) {
  if (definition.category !== "agent" && reservedDefinitionCategory(reference))
    return `agent ${definition.name} references reserved agent definition ${reference}`;
  if (!names.has(reference))
    return `agent ${definition.name} references missing agent definition ${reference}`;
  return undefined;
}

function validateEffectiveAgentReferences(
  definitions: readonly AgentDefinition[],
  agents = definitions,
): void {
  const names = new Set(
    agents.filter(({ category }) => category === "agent").map(({ name }) => name),
  );
  for (const definition of definitions)
    for (const reference of definition.frontmatter.agents ?? []) {
      const message = missingReference(definition, reference, names);
      if (message) throw new Error(message);
    }
}

export function validateRoleAgentDefinitionReferences(
  definition: AgentDefinition,
  definitions: readonly AgentDefinition[],
): void {
  validateEffectiveAgentReferences([definition], definitions);
}

function definitionRoots(projectRoot?: string) {
  return [
    ["bundled", BUNDLED_DEFINITION_ROOT],
    ["global", getAgentDir()],
    ["project", projectRoot ? join(projectRoot, CONFIG_DIR_NAME) : undefined],
    ["private", projectRoot ? privateRepositoryRoot(projectRoot) : undefined],
  ] as const;
}

// Explicit inventory only: ignored names are never definition sources.
export function inspectCoordinatorDirectories(projectRoot?: string) {
  const issues: { scope: string; filename?: string }[] = [];
  for (const [scope, root] of definitionRoots(projectRoot)) {
    if (!root || scope === "bundled") continue;
    const directory = definitionDirectory(root, "chief");
    let entries;
    let chiefName = "chief.md";
    try {
      entries = readdirSync(directory, { withFileTypes: true });
      // A sole case variant may be the very entry discovery opens as chief.md.
      const variants = entries.filter(({ name }) => name.toLowerCase() === "chief.md");
      const variant = variants.length === 1 ? variants[0]?.name : undefined;
      if (
        variant &&
        variant !== chiefName &&
        lstatSync(join(directory, chiefName), { throwIfNoEntry: false })
      )
        chiefName = variant;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") issues.push({ scope });
      continue;
    }
    const names = entries
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
    for (const filename of names) {
      if (
        filename.endsWith(".md") &&
        filename !== chiefName &&
        !reservedSharedPath(filename) &&
        !filename.endsWith(".example.md")
      )
        issues.push({ scope, filename });
    }
  }
  return issues;
}

type DiscoveryOptions = DiscoverAgentDefinitionsOptions & { guarded?: boolean };
type CaptureTrace = (name: string) => DefinitionTraceCapture | undefined;

function discoverEffectiveDefinitions(
  options: DiscoveryOptions,
  category: DefinitionCategory,
  validateReferences = true,
  trace?: CaptureTrace,
  targetName?: string,
  preview?: EditPreview,
): AgentDefinition[] {
  const names = new Set<string>();
  const layers: {
    scope: DefinitionLayerTrace["scope"];
    shared: DefinitionSource[];
    named: Map<string, AgentDefinition>;
  }[] = [];
  for (const [scope, root] of definitionRoots(options.projectRoot)) {
    if (!root) continue;
    const named = previewResults(preview, () =>
      readDefinitionLayer(root, category, options, targetName, preview),
    );
    if (category === "chief" && (scope === "project" || scope === "private")) {
      if (named.length)
        throw new Error(
          `${named[0].path} chief definition: ${scope === "private" ? "private repository" : scope} overrides are not supported; configure chief globally instead`,
        );
      continue;
    }
    const shared = sharedDefinitionPaths(root, category).flatMap(({ path, audience }) =>
      previewResults(preview, () => {
        const content =
          preview?.path === path
            ? preview.content
            : options.guarded
              ? readSource(path, root).content
              : lstatSync(path, { throwIfNoEntry: false })
                ? readFileSync(path, "utf8")
                : null;
        return content === null
          ? []
          : [{ ...parseSharedDefinition(path, content), scope, audience }];
      }),
    );
    for (const { name } of named) names.add(name);
    layers.push({ scope, shared, named: new Map(named.map((source) => [source.name, source])) });
  }
  const effective = [...names]
    .sort((a, b) => a.localeCompare(b))
    .flatMap((name) =>
      previewResults(preview, () => {
        const sources: DefinitionSource[] = [];
        for (const layer of layers) {
          sources.push(...layer.shared);
          const source = layer.named.get(name);
          if (source) sources.push({ ...source, scope: layer.scope });
        }
        return [composeDefinition(category, name, sources, trace?.(name))];
      }),
    );
  if (category === "agent") {
    if (validateReferences) validateEffectiveAgentReferences(effective);
    return effective.map(withDefaultEnabled);
  }
  return effective;
}

export function discoverDefinitions(
  category: DefinitionCategory,
  options: DiscoverAgentDefinitionsOptions = {},
): AgentDefinition[] {
  return discoverEffectiveDefinitions(options, category);
}

function findDefinition(
  category: DefinitionCategory,
  name: string,
  options: DiscoverAgentDefinitionsOptions,
  trace?: DefinitionTraceCapture,
): AgentDefinition {
  if (category !== "agent" && !isDefinitionName(name))
    throw new Error(`Invalid ${category} definition name: ${name}`);
  if (
    options.usage === "assigned-lead" &&
    (category !== "lead" || !isAssignedLeadDefinitionName(name))
  )
    throw new Error(`${category} definition ${name} is not applicable to assigned Leads`);
  const definition = discoverEffectiveDefinitions(
    options,
    category,
    true,
    trace && ((candidate) => (candidate === name ? trace : undefined)),
    category === "agent" ? undefined : name,
  ).find((candidate) => candidate.name === name);
  if (!definition)
    throw new Error(`${category} ${category === "agent" ? "" : "definition "}${name} not found`);
  if (
    category !== "agent" &&
    options.validateAgentReferences !== false &&
    definition.frontmatter.agents?.length
  )
    validateRoleAgentDefinitionReferences(definition, discoverAgentDefinitions(options));
  return definition;
}

export function resolveDefinition(
  category: DefinitionCategory,
  name: string,
  options: DiscoverAgentDefinitionsOptions = {},
): AgentDefinition {
  return findDefinition(category, name, options);
}

export function inspectDefinition(
  category: DefinitionCategory,
  name: string,
  options: DiscoverAgentDefinitionsOptions = {},
): DefinitionInspection {
  const trace: DefinitionTraceCapture = { layers: [], bodyFragments: [] };
  return inspection(findDefinition(category, name, options, trace), trace);
}

function inspection(
  definition: AgentDefinition,
  trace: DefinitionTraceCapture,
): DefinitionInspection {
  const { name } = definition;
  if (trace.bodyFragments.map((fragment) => fragment.body).join("\n\n") !== definition.body)
    throw new Error(`Definition body trace did not reproduce effective body for ${name}`);
  return {
    definition,
    layers: trace.layers,
    bodyFragments: trace.bodyFragments,
  };
}

// Unlike local Pi discovery, browser inventory must not follow redirected sources.
export function inspectDefinitionInventory(projectRoot?: string): DefinitionInspection[] {
  return inspectInventory(projectRoot);
}

function inspectInventory(projectRoot?: string, preview?: EditPreview) {
  const inspections = categories.flatMap((category) => {
    const traces = new Map<string, DefinitionTraceCapture>();
    const definitions = previewResults(preview, () =>
      discoverEffectiveDefinitions(
        { projectRoot, guarded: true },
        category,
        false,
        (name) => {
          const trace = { layers: [], bodyFragments: [] };
          traces.set(name, trace);
          return trace;
        },
        undefined,
        preview,
      ),
    );
    return definitions.map((definition) => inspection(definition, traces.get(definition.name)!));
  });
  if (!preview) validateEffectiveAgentReferences(inspections.map(({ definition }) => definition));
  return inspections;
}

export function inspectAgentDefinition(
  name: string,
  options?: DiscoverAgentDefinitionsOptions,
): DefinitionInspection {
  return inspectDefinition("agent", name, options);
}

export function discoverAgentDefinitions(
  options?: DiscoverAgentDefinitionsOptions,
): AgentDefinition[] {
  return discoverDefinitions("agent", options);
}

export function discoverGlobalAgentDefinition(name: string): AgentDefinition | undefined {
  // Global references may resolve only after a trusted project overlay is applied.
  return discoverEffectiveDefinitions({}, "agent", false).find(
    (definition) => definition.name === name,
  );
}

function withDefaultEnabled(definition: AgentDefinition): AgentDefinition {
  return {
    ...definition,
    frontmatter: {
      ...definition.frontmatter,
      enabled: definition.frontmatter.enabled ?? true,
    },
  };
}

const definitionWarningSessions = new WeakMap<
  object,
  { sessionId: string | null; messages: Set<string> }
>();

export function notifyDefinitionWarning(ctx: ExtensionContext, message: string): void {
  const manager = ctx.sessionManager;
  const sessionId = manager.getSessionId();
  let state = definitionWarningSessions.get(manager);
  if (!state || state.sessionId !== sessionId) {
    state = { sessionId, messages: new Set() };
    definitionWarningSessions.set(manager, state);
  }
  if (state.messages.has(message)) return;
  state.messages.add(message);
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else process.emitWarning(message, { code: "PI_HERDSMAN_DEFINITION" });
}

export async function contextAgentDefinitions(
  ctx: ExtensionContext,
  onWarning?: (message: string) => void,
) {
  const projectTrusted = ctx.isProjectTrusted();
  const options: DiscoverAgentDefinitionsOptions = projectTrusted ? { projectRoot: ctx.cwd } : {};
  options.onWarning = (message) => {
    notifyDefinitionWarning(ctx, message);
    onWarning?.(message);
  };
  const effective = discoverAgentDefinitions(options);
  return {
    projectTrusted,
    definitions: effective,
    get roleDefinitions() {
      return discoverRoleDefinitions(options);
    },
  };
}

export function discoverRoleDefinitions(
  options: DiscoverAgentDefinitionsOptions = {},
): AgentDefinition[] {
  return (["lead", "manager", "chief"] as const).flatMap((category) =>
    discoverDefinitions(category, options),
  );
}

export function discoverAgent(
  agentName: string,
  options?: DiscoverAgentDefinitionsOptions,
): AgentDefinition {
  return resolveDefinition("agent", agentName, options);
}

export function agentDefinitionEnabled(definition: AgentDefinition): boolean {
  return definition.frontmatter.enabled !== false;
}

function disabledReference(definition: AgentDefinition, reference: string) {
  return `agent ${definition.name} references disabled agent definition ${reference}; enable ${reference} before assigning ${definition.name}`;
}

export function validateAgentDefinitionReferences(
  definition: AgentDefinition,
  definitions: readonly AgentDefinition[],
): void {
  const byName = new Map(definitions.map((candidate) => [candidate.name, candidate]));
  for (const reference of definition.frontmatter.agents ?? []) {
    const referencedDefinition = byName.get(reference);
    if (!referencedDefinition)
      throw new Error(`agent ${definition.name} references missing agent definition ${reference}`);
    if (!agentDefinitionEnabled(referencedDefinition))
      throw new Error(disabledReference(definition, reference));
  }
}

export type AgentDefinitionScope = "delegating" | "leaf";

function withoutDelegationCapability(definition: AgentDefinition): AgentDefinition {
  const { agents: _agents, ...frontmatter } = definition.frontmatter;
  if (frontmatter.tools !== undefined)
    frontmatter.tools = normalizedToolNames(frontmatter.tools).filter((tool) => tool !== "agent");
  return {
    ...definition,
    frontmatter,
  };
}

/**
 * Agents are numbered by generation below the root controller: an Agent
 * started by the Lead, Manager or Chief has depth 1, its children depth 2, and
 * so on. An Agent whose depth has reached `maxAgentDepth` is a leaf.
 */
export function agentScopeAtDepth(depth: number, maxAgentDepth: number): AgentDefinitionScope {
  return depth >= maxAgentDepth ? "leaf" : "delegating";
}

export function projectAgentDefinition(
  agent: AgentDefinition,
  scope: AgentDefinitionScope,
): AgentDefinition {
  return scope === "leaf" ? withoutDelegationCapability(agent) : agent;
}

export function agentDefinitionMetadata(
  agent: AgentDefinition,
  scope: AgentDefinitionScope = "delegating",
) {
  const { frontmatter } = projectAgentDefinition(agent, scope);
  const description = frontmatter.description;
  const model = configuredModel(frontmatter);
  const thinking = configuredThinking(agent);
  return {
    name: agent.name,
    ...(agentDefinitionEnabled(agent) ? {} : { enabled: false }),
    ...(agent.extensionSource === undefined ? {} : { extensionSource: agent.extensionSource }),
    ...(agent.projectSource === undefined ? {} : { projectSource: agent.projectSource }),
    ...(agent.projectSharedSource ? { projectSharedSource: true } : {}),
    ...(agent.privateRepositorySharedSource ? { privateRepositorySharedSource: true } : {}),
    ...(agent.overrideSource === undefined ? {} : { overrideSource: agent.overrideSource }),
    ...(agent.privateRepositorySource === undefined
      ? {}
      : { privateRepositorySource: agent.privateRepositorySource }),
    ...(typeof description === "string" ? { description } : {}),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(frontmatter.noTools === undefined ? {} : { noTools: frontmatter.noTools }),
    ...(frontmatter.noBuiltinTools === undefined
      ? {}
      : { noBuiltinTools: frontmatter.noBuiltinTools }),
    ...(frontmatter.tools === undefined ? {} : { tools: frontmatter.tools }),
    ...(frontmatter.excludeTools === undefined ? {} : { excludeTools: frontmatter.excludeTools }),
    ...(frontmatter.noSkills === undefined ? {} : { noSkills: frontmatter.noSkills }),
    ...(frontmatter.inheritSkills === undefined
      ? {}
      : { inheritSkills: frontmatter.inheritSkills }),
    ...(frontmatter.skills === undefined ? {} : { skills: frontmatter.skills }),
    ...(frontmatter.noExtensions === undefined ? {} : { noExtensions: frontmatter.noExtensions }),
    ...(frontmatter.extensions === undefined ? {} : { extensions: frontmatter.extensions }),
    ...(frontmatter.agents === undefined ? {} : { agents: frontmatter.agents }),
  };
}

export type AgentOverrideField = "model" | "thinking" | "enabled";

export type DefinitionEditScope = "global" | "project" | "private";
export type DefinitionEditTarget = { scope: DefinitionEditScope; path: string };
export type DefinitionEditSnapshot = {
  target: DefinitionEditTarget;
  content: string | null;
  frontmatter: Frontmatter;
};

function globalOverridePath(definition: AgentDefinition): string {
  return join(
    definitionDirectory(getAgentDir(), definition.category),
    `${encodeURIComponent(definition.name)}.md`,
  );
}

export function definitionEditTargets(definition: AgentDefinition): DefinitionEditTarget[] {
  const targets: DefinitionEditTarget[] = [];
  if (definition.category !== "chief" && definition.privateRepositorySource)
    targets.push({
      scope: "private",
      path: definition.privateRepositorySource,
    });
  if (definition.category !== "chief" && definition.projectSource)
    targets.push({ scope: "project", path: definition.projectSource });
  if (definition.overrideSource) targets.push({ scope: "global", path: definition.overrideSource });
  if (!targets.length && definition.extensionSource)
    targets.push({ scope: "global", path: globalOverridePath(definition) });
  for (const { path } of targets)
    if (reservedSharedPath(path))
      throw new Error(
        `${path}: reserved for shared settings; use another filename with name: ${definition.name}`,
      );
  return targets;
}

function staleSource(path: string): never {
  throw new Error(`Definition changed while editing: ${path}. Reopen the setting.`);
}

function checkSourceDirectory(directory: string, root: string) {
  for (let dir = directory; ; dir = dirname(dir)) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error("Unsafe definition parent: " + dir);
    if (dir === root || dirname(dir) === dir) break;
  }
}

function readSource(path: string, root = dirname(path)) {
  // Pin the nearest existing parent even for a not-yet-created source. Reject
  // redirects from the configured definition root down, not OS aliases above it.
  let parent = dirname(path);
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    if (dirname(parent) === parent) staleSource(path);
    parent = dirname(parent);
  }
  checkSourceDirectory(dirname(path), root);
  const directory = statSync(parent);
  const parentId = [realpathSync(parent), directory.dev, directory.ino];
  if (reservedSharedPath(path) && parent === dirname(path)) {
    const collision = readdirSync(parent).find(
      (entry) => reservedSharedPath(entry) && entry !== SHARED_FILENAME,
    );
    if (collision) throw new Error("Reserved filename; rename " + join(parent, collision));
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile())
    throw new Error(
      "definition source is not a regular file; refusing to replace symlinked definition or special file: " +
        path,
    );
  const bytes = info ? readFileSync(path) : null;
  const content = bytes?.toString("utf8") ?? null;
  if (bytes && !bytes.equals(Buffer.from(content!))) throw new Error("Not valid UTF-8: " + path);
  return {
    path,
    root,
    parentId,
    content,
    mode: info ? info.mode & 0o777 : 0o600,
    identity: info && [info.dev, info.ino, info.ctimeMs],
  };
}

type SourceSnapshot = ReturnType<typeof readSource>;

function verifySource(source: SourceSnapshot): void {
  if (!isDeepStrictEqual(readSource(source.path, source.root), source)) staleSource(source.path);
}

function commitSource(source: SourceSnapshot, updated: string | null): void {
  const { path, root, mode } = source;
  verifySource(source);
  if (updated === source.content) return;
  if (updated === null) {
    unlinkSync(path);
  } else {
    if (source.content === null) {
      mkdirSync(dirname(path), { recursive: true });
      source = readSource(path, root);
      if (source.content !== null) staleSource(path);
    }
    const temporary = join(dirname(path), "." + randomUUID() + ".tmp");
    const fd = openSync(temporary, "wx", mode);
    try {
      try {
        writeFileSync(fd, updated, "utf8");
        fchmodSync(fd, mode);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      verifySource(source);
      // Publish a creation without clobbering a file created after the last check.
      if (source.content === null) linkSync(temporary, path);
      else renameSync(temporary, path);
    } finally {
      if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
    }
  }
  if (readSource(path, root).content !== updated) staleSource(path);
}

export function readDefinitionEditSnapshot(
  definition: AgentDefinition,
  target: DefinitionEditTarget,
): DefinitionEditSnapshot {
  const expected = definitionEditTargets(definition).find(
    (candidate) => candidate.scope === target.scope,
  );
  if (!expected || expected.path !== target.path)
    throw new Error(`definition edit source is no longer available: ${target.path}`);
  const { content } = readSource(target.path);
  if (content === null) {
    if (definition.extensionSource && target.scope === "global" && !definition.overrideSource)
      return { target, content: null, frontmatter: {} };
    throw new Error(`definition source is no longer available: ${target.path}`);
  }
  const parsed = parsePiFrontmatter<Record<string, unknown>>(content.replace(/^\uFEFF/u, ""));
  if (parsed.frontmatter.name !== definition.name)
    throw new Error(`definition source name does not match ${definition.name}: ${target.path}`);
  return { target, content, frontmatter: parsed.frontmatter as Frontmatter };
}

export function updateAgentOverride(
  definition: AgentDefinition,
  field: AgentOverrideField,
  value: string | boolean | undefined,
  options: {
    scope?: DefinitionEditScope;
    expectedContent?: string | null;
  } = {},
): { path: string; changed: boolean; content: string } {
  if (
    field === "enabled"
      ? definition.category !== "agent"
      : !supportsDefinitionLaunchSettings(definition)
  )
    throw new Error(`Definition ${definition.name} does not support editing ${field}`);
  const targets = definitionEditTargets(definition);
  const target = targets.find((candidate) => candidate.scope === (options.scope ?? "global"));
  if (!target)
    throw new Error(`definition has no eligible ${options.scope ?? "global"} edit source`);
  const path = target.path;
  const source = readSource(path);
  if (options.expectedContent !== undefined && source.content !== options.expectedContent)
    staleSource(path);
  if (value === undefined && source.content === null) return { path, changed: false, content: "" };
  const content = source.content ?? `---\nname: ${JSON.stringify(definition.name)}\n---\n`;
  if (parseDefinitionFile(path, content).frontmatter.name !== definition.name)
    throw new Error(`definition source name does not match ${definition.name}: ${path}`);
  const updated = patchScalar(path, content, field, value);
  commitSource(source, updated);
  return { path, changed: updated !== source.content, content: updated };
}

function patchScalar(
  path: string,
  content: string,
  field: AgentOverrideField | "bodyMode",
  value: string | boolean | undefined,
): string {
  const original = parseDefinitionFile(path, content).frontmatter;
  if (original[field] === value) return content;
  if (typeof value === "string" && /[\r\n]/u.test(value))
    throw new Error(`invalid ${field} override in ${path}`);
  const lines = [...content.matchAll(/.*(?:\r\n|\n|\r|$)/g)].filter((match) => match[0].length > 0);
  if (
    lines[0]?.[0]
      .replace(/^\uFEFF/u, "")
      .replace(/\r?\n|\r$/u, "")
      .trim() !== "---"
  )
    throw new Error(`invalid agent override frontmatter: ${path}`);
  const closing = lines.findIndex(
    (match, index) => index > 0 && match[0].replace(/\r?\n|\r$/u, "").trim() === "---",
  );
  if (closing < 0) throw new Error(`invalid agent override frontmatter: ${path}`);
  const eol = content.match(/\r\n|\n|\r/u)?.[0] ?? "\n";
  const fieldLine = new RegExp(`^${field}:\\s*`);
  const existingIndex = lines.findIndex(
    (line, index) =>
      index > 0 && index < closing && fieldLine.test(line[0].replace(/\r?\n|\r$/u, "")),
  );
  const hadField = existingIndex !== -1;
  if (hadField) {
    const next = lines
      .slice(existingIndex + 1, closing)
      .find(([text]) => text.trim() && !text.trimStart().startsWith("#"));
    if (next && /^[ \t]/u.test(next[0]))
      throw new Error(`cannot safely remove multiline ${field} in ${path}`);
  }
  if (!hadField && Object.hasOwn(original, field)) {
    throw new Error(`cannot safely edit ${field} in ${path}`);
  }
  const scalar =
    typeof value === "string" &&
    (!/^[\w./-]+$/u.test(value) || /^(?:true|false|null|[0-9])/iu.test(value))
      ? JSON.stringify(value)
      : value;
  const updated = lines
    .map((line, index) => {
      if (index === existingIndex) {
        const comment = line[0].match(/[ \t]+#[^\r\n]*/u)?.[0] ?? "";
        if (comment && /["']/u.test(comment))
          throw new Error(`cannot safely edit ${field} in ${path}`);
        const ending = line[0].match(/\r\n|\n|\r$/u)?.[0] ?? "";
        if (value === undefined) return comment ? comment.trimStart() + ending : "";
        return `${field}: ${scalar}${comment}${ending}`;
      }
      if (index === closing && !hadField && value !== undefined)
        return `${field}: ${scalar}${eol}${line[0]}`;
      return line[0];
    })
    .join("");
  const expected = { ...original };
  if (value === undefined) delete expected[field];
  else expected[field] = value;
  if (!isDeepStrictEqual(parseDefinitionFile(path, updated).frontmatter, expected))
    throw new Error(`invalid ${field} override in ${path}`);
  return updated;
}

export const NEW_SHARED_CONTENT = "---\nbodyMode: append\n---\n";
export type SharedEditContext = { projectRoot?: string; core: boolean };
export type SharedEditTarget = DefinitionEditTarget & {
  audience: SharedAudience;
  readOnly?: string;
};
export type SharedEditSnapshot = DefinitionEditSnapshot & {
  target: SharedEditTarget;
  context: SharedEditContext;
  source: SourceSnapshot;
  diagnostic?: string;
};
export type SharedEditProposal = {
  snapshot: SharedEditSnapshot;
  content: string | null;
  replacement: boolean;
  changed: boolean;
  diagnostic?: string;
};

const categories = Object.keys(definitionDirectories) as DefinitionCategory[];

function sharedSources(context: SharedEditContext) {
  const sources = new Map<string, { root: string; target: SharedEditTarget }>();
  for (const [scope, root] of definitionRoots(context.projectRoot)) {
    if (!root || scope === "bundled") continue;
    for (const category of categories) {
      for (const { path, audience } of sharedDefinitionPaths(root, category)) {
        const readOnly =
          context.core && audience !== "agents"
            ? "Core can edit only agents/_shared.md"
            : undefined;
        sources.set(scope + ":" + audience, { root, target: { scope, path, audience, readOnly } });
      }
    }
  }
  return sources;
}

export function sharedEditTargets(context: SharedEditContext): SharedEditTarget[] {
  return [...sharedSources(context).values()].map(({ target }) => target);
}

// Each audience is a prefix of at least one real recipient's shared chain.
// Keep scope order and read-only flags from the same targets used for editing.
export function sharedEditLineage(
  context: SharedEditContext,
  audience: SharedAudience,
): SharedEditTarget[] {
  for (const category of categories) {
    const chain = sharedDefinitionPaths("", category).map((entry) => entry.audience);
    const end = chain.indexOf(audience);
    if (end < 0) continue;
    const applicable = chain.slice(0, end + 1);
    return sharedEditTargets(context).filter((target) => applicable.includes(target.audience));
  }
  throw new Error("Invalid shared audience");
}

export function readSharedEditSnapshot(
  context: SharedEditContext,
  selected: SharedEditTarget,
): SharedEditSnapshot {
  const entry = sharedSources(context).get(selected.scope + ":" + selected.audience);
  if (!entry || entry.target.path !== selected.path) staleSource(selected.path);
  const { root, target } = entry;
  const source = readSource(target.path, root);
  const snapshot: SharedEditSnapshot = {
    context: { ...context },
    source,
    target,
    content: source.content,
    frontmatter: {},
  };
  if (source.content !== null) {
    try {
      snapshot.frontmatter = parseSharedDefinition(target.path, source.content).frontmatter;
    } catch (error) {
      snapshot.diagnostic = error instanceof Error ? error.message : String(error);
      if (error instanceof NamedSharedCollision) target.readOnly = snapshot.diagnostic;
    }
  }
  return snapshot;
}

export function patchSharedSetting(
  snapshot: SharedEditSnapshot,
  field: AgentOverrideField,
  value: string | boolean | undefined,
): string {
  if (snapshot.target.readOnly || snapshot.diagnostic)
    throw new Error(snapshot.target.readOnly ?? snapshot.diagnostic);
  if (value === undefined && snapshot.content === null)
    throw new Error("No local setting to unset");
  return patchScalar(snapshot.target.path, snapshot.content ?? NEW_SHARED_CONTENT, field, value);
}

// Core only edits Agent sources. For Herdr Coordinators check the tools required
// by projection or launch, not additional routes selected by live session state.
function requiredPreviewTools(definition: AgentDefinition): readonly string[] {
  switch (definition.category) {
    case "agent":
      return managedAgentTools(definition);
    case "chief":
      return CHIEF_TOOLS;
    case "manager":
      return [...MANAGER_TOOLS, ...AGENT_COORDINATION_TOOLS];
    case "lead":
      return isAssignedLeadDefinitionName(definition.name)
        ? LEAD_COORDINATION_TOOLS.filter((name) => name !== "message_chief")
        : [...AGENT_COORDINATION_TOOLS, ...PEER_TOOLS];
  }
}

function previewChecks() {
  const diagnostics = new Set<string>();
  const resolved = new Set<string>();
  const missing = new Map<string, string>();
  function checkReferences(definition: AgentDefinition, names: ReadonlySet<string>) {
    const id = definition.category + ":" + definition.name;
    resolved.add(id);
    for (const reference of definition.frontmatter.agents ?? []) {
      const problem = missingReference(definition, reference, names);
      if (!problem) continue;
      const message = definition.category + ": " + problem;
      diagnostics.add(message);
      if (!reservedDefinitionCategory(reference)) missing.set(message, id);
    }
  }
  return { diagnostics, resolved, missing, checkReferences };
}

function previewSharedEdit(snapshot: SharedEditSnapshot, content: string | null) {
  const { target, context } = snapshot;
  const checks = previewChecks();
  const preview = { path: target.path, content, diagnostics: checks.diagnostics };
  const affected = categories.filter(
    (category) =>
      !(category === "chief" && target.scope !== "global") &&
      sharedAudienceApplies(target.audience, category),
  );
  const inventory = (category: DefinitionCategory) =>
    previewResults(preview, () =>
      discoverEffectiveDefinitions(context, category, false, undefined, undefined, preview),
    );
  const agents = inventory("agent");
  const names = new Set(agents.map(({ name }) => name));
  for (const category of affected) {
    const definitions = category === "agent" ? agents : inventory(category);
    for (const definition of definitions) {
      previewResults(preview, () => [
        configuredToolPolicy(definition, requiredPreviewTools(definition)),
      ]);
      checks.checkReferences(definition, names);
    }
  }
  return checks;
}

// Existing failures elsewhere are reported, not used to lock out raw repair.
// Compare without the selected source too: an unchanged error can still be its fault.
function checkPreviewDiagnostics(
  snapshot: DefinitionEditSnapshot,
  content: string | null,
  next: ReturnType<typeof previewChecks>,
  inspect: (value: string | null) => ReturnType<typeof previewChecks>,
  previous = inspect(snapshot.content),
) {
  const { diagnostics } = next;
  const without = snapshot.content === null ? previous : content === null ? next : inspect(null);
  for (const message of diagnostics) {
    // When a shared layer prevented composition, only the target-free
    // baseline could have exposed this recipient's missing reference.
    // Never excuse a broken fallback for a previously resolved recipient
    // or a named-source deletion.
    const recipient = next.missing.get(message);
    const revealed =
      "audience" in snapshot.target &&
      recipient !== undefined &&
      !previous.resolved.has(recipient) &&
      without.missing.get(message) === recipient;
    if (!without.diagnostics.has(message) || (!previous.diagnostics.has(message) && !revealed))
      throw new Error(snapshot.target.path + ": " + message);
  }
  return [...diagnostics].join("\n");
}

function sharedContent(snapshot: DefinitionEditSnapshot, content: string | null) {
  const { target } = snapshot;
  let replacement = false;
  if (content !== null) {
    const { frontmatter, body } = parseSharedDefinition(target.path, content);
    if (snapshot.content === null && !frontmatter.bodyMode) {
      content = patchScalar(target.path, content, "bodyMode", "append");
    } else replacement = Boolean(body) && frontmatter.bodyMode !== "append";
  }
  return { content, replacement };
}

export function prepareSharedEdit(
  snapshot: SharedEditSnapshot,
  content: string | null,
  context: SharedEditContext,
): SharedEditProposal {
  const { target } = snapshot;
  if (
    snapshot.context.projectRoot !== context.projectRoot ||
    snapshot.context.core !== context.core
  )
    staleSource(target.path);
  const current = readSharedEditSnapshot(context, target);
  if (!isDeepStrictEqual(snapshot.source, current.source)) staleSource(target.path);
  if (current.target.readOnly) throw new Error(current.target.readOnly);
  const prepared = sharedContent(snapshot, content);
  content = prepared.content;
  const { replacement } = prepared;
  const changed = content !== snapshot.content;
  const proposal = { snapshot, content, replacement, changed };
  if (!changed) return proposal;
  const next = previewSharedEdit(snapshot, content);
  if (!next.diagnostics.size) return proposal;
  const diagnostic = checkPreviewDiagnostics(snapshot, content, next, (value) =>
    previewSharedEdit(snapshot, value),
  );
  return { ...proposal, diagnostic };
}

export function commitSharedEdit(
  context: SharedEditContext,
  proposal: SharedEditProposal,
): { content: string | null; diagnostic?: string } {
  const { snapshot, content } = proposal;
  const checked = prepareSharedEdit(snapshot, content, context);
  if (checked.content !== content || checked.replacement !== proposal.replacement)
    staleSource(snapshot.target.path);
  commitSource(snapshot.source, content);
  return { content, diagnostic: checked.diagnostic };
}

export function sourceEditOptions(context: SourceEditContext) {
  if (context.editing !== "tui" && context.editing !== "core-lead") return [];
  const targets = sharedEditTargets({
    projectRoot: context.projectRoot,
    core: context.editing !== "tui",
  });
  return [...new Set(targets.map(({ scope }) => scope))].map((scope) => ({
    scope,
    categories: categories.filter((category) =>
      context.editing === "tui" ? category !== "chief" || scope === "global" : category === "agent",
    ),
    audiences: targets
      .filter((target) => target.scope === scope && !target.readOnly)
      .map((target) => target.audience),
  }));
}

export function sourceEditTemplate({ content, target }: SourceEditSnapshot): string {
  return (
    content ??
    ("audience" in target
      ? NEW_SHARED_CONTENT
      : "---\nname: " + JSON.stringify(target.name) + "\n---\n")
  );
}

export type SourceEditContext = {
  projectRoot?: string;
  editing: "tui" | "core-lead" | "restricted";
};
export type SourceSelection = { scope: DefinitionEditScope } & (
  | { category: DefinitionCategory; name: string }
  | { audience: SharedAudience }
);
export type SourceEditSnapshot = DefinitionEditSnapshot & {
  target: SourceSelection & { path: string };
  context: SourceEditContext;
  source: SourceSnapshot;
  diagnostic?: string;
};
export type SourceEditProposal = {
  snapshot: SourceEditSnapshot;
  content: string | null;
  changed: boolean;
  replacement: boolean;
  diagnostic?: string;
  before: DefinitionInspection[];
  after: DefinitionInspection[];
  references: string[];
};

// A filename is a creation default, not an identity. Look through invalid
// settings too, so repairing them does not create a second named source.
function namedSnapshot(
  context: SourceEditContext,
  selection: Extract<SourceSelection, { name: string }>,
): SourceEditSnapshot {
  const { scope, category, name } = selection;
  const root = definitionRoots(context.projectRoot).find(
    ([key]) => key !== "bundled" && key === scope,
  )?.[1];
  const reserved = reservedDefinitionCategory(name);
  if (
    !root ||
    !categories.includes(category) ||
    !isDefinitionName(name) ||
    (reserved && reserved !== category) ||
    (category === "chief" && (scope !== "global" || name !== CHIEF_DEFINITION_NAME))
  )
    throw new Error("Invalid or reserved definition target");
  const directory = definitionDirectory(root, category);
  checkSourceDirectory(directory, root);
  let match: string | undefined;
  for (const path of namedPaths(directory, category)) {
    if (reservedSharedPath(path) || path.endsWith(".example.md")) continue;
    const { content } = readSource(path, root);
    if (content === null) staleSource(path);
    let identity: unknown;
    try {
      identity = parseDefinitionFile(path, content).frontmatter.name;
    } catch {
      continue;
    }
    if (identity !== name) continue;
    if (match) throw new Error("Multiple definitions found for " + name);
    match = path;
  }
  const path = match ?? join(directory, encodeURIComponent(name) + ".md");
  if (reservedSharedPath(path) || path.endsWith(".example.md"))
    throw new Error("Reserved definition filename: " + path);
  const source = readSource(path, root);
  const { content } = source;
  const snapshot: SourceEditSnapshot = {
    context: { ...context },
    target: { scope, category, name, path },
    source,
    content,
    frontmatter: {},
  };
  if (content !== null) {
    try {
      snapshot.frontmatter = parseDefinitionFile(path, content).frontmatter as Frontmatter;
      validateDefinitionFields(path, snapshot.frontmatter, name);
    } catch (error) {
      snapshot.diagnostic = error instanceof Error ? error.message : String(error);
    }
    if (snapshot.frontmatter.name !== name) {
      if (match || isDefinitionName(snapshot.frontmatter.name))
        throw new Error("Definition filename collision: " + path);
      snapshot.diagnostic ??= "Invalid definition name: " + path;
    }
  }
  return snapshot;
}

export function readSourceEditSnapshot(
  context: SourceEditContext,
  selection: SourceSelection,
): SourceEditSnapshot {
  const options = sourceEditOptions(context).find(({ scope }) => scope === selection.scope);
  if (
    !options ||
    !("audience" in selection
      ? options.audiences.includes(selection.audience)
      : options.categories.includes(selection.category))
  )
    throw new Error("Definition is read-only in this session");
  let snapshot: SourceEditSnapshot;
  if ("audience" in selection) {
    const shared = { projectRoot: context.projectRoot, core: context.editing !== "tui" };
    const target = sharedEditTargets(shared).find(
      ({ scope, audience }) => scope === selection.scope && audience === selection.audience,
    );
    if (!target) throw new Error("Invalid shared definition target");
    const current = readSharedEditSnapshot(shared, target);
    if (current.target.readOnly) throw new Error(current.target.readOnly);
    snapshot = { ...current, context: { ...context } };
  } else snapshot = namedSnapshot(context, selection);
  const parent = String(snapshot.source.parentId[0]);
  const bundled = realpathSync(BUNDLED_DEFINITION_ROOT);
  if (parent === bundled || parent.startsWith(bundled + sep))
    throw new Error("Bundled definitions are read-only");
  return snapshot;
}

function sourceImpact(snapshot: SourceEditSnapshot, content: string | null) {
  const { target, context } = snapshot;
  const checks = previewChecks();
  const preview = { path: target.path, content, diagnostics: checks.diagnostics };
  const inventory = inspectInventory(context.projectRoot, preview);
  const names = new Set(
    inventory
      .filter(({ definition }) => definition.category === "agent")
      .map(({ definition }) => definition.name),
  );
  const disabled = new Set(
    inventory
      .filter(
        ({ definition }) => definition.category === "agent" && !agentDefinitionEnabled(definition),
      )
      .map(({ definition }) => definition.name),
  );
  const references: string[] = [];
  const recipients = inventory.filter(({ definition }) => {
    const { category, name, frontmatter } = definition;
    const affected =
      "category" in target
        ? category === target.category && name === target.name
        : !(category === "chief" && target.scope !== "global") &&
          sharedAudienceApplies(target.audience, category);
    if (affected)
      previewResults(preview, () => [
        configuredToolPolicy(definition, requiredPreviewTools(definition)),
      ]);
    checks.checkReferences(definition, names);
    for (const reference of frontmatter.agents ?? []) {
      if ("category" in target && target.category === "agent" && target.name === reference)
        references.push(category + ":" + name);
      if (category === "agent" && disabled.has(reference))
        checks.diagnostics.add(disabledReference(definition, reference));
    }
    return affected;
  });
  return { recipients, references, ...checks };
}

export function prepareSourceEdit(
  snapshot: SourceEditSnapshot,
  content: string | null,
  context: SourceEditContext,
): SourceEditProposal {
  const { target } = snapshot;
  if (
    snapshot.context.editing !== context.editing ||
    snapshot.context.projectRoot !== context.projectRoot
  )
    staleSource(target.path);
  const current = readSourceEditSnapshot(context, target);
  if (!isDeepStrictEqual(snapshot.source, current.source)) staleSource(target.path);
  if (content !== null && Buffer.from(content).toString() !== content)
    throw new Error("Invalid UTF-8 definition");
  let sharedReplacement: boolean | undefined;
  if ("audience" in target) {
    const prepared = sharedContent(snapshot, content);
    content = prepared.content;
    sharedReplacement = prepared.replacement;
  } else if (content !== null) {
    const { frontmatter } = parseDefinitionFile(target.path, content);
    if (frontmatter.name !== target.name)
      throw new Error("Definition name must match " + target.name);
    validateDefinitionFields(target.path, frontmatter as Frontmatter, target.name);
  }
  const previous = sourceImpact(snapshot, snapshot.content);
  const next = sourceImpact(snapshot, content);
  const diagnostic = next.diagnostics.size
    ? checkPreviewDiagnostics(
        snapshot,
        content,
        next,
        (value) => sourceImpact(snapshot, value),
        previous,
      )
    : undefined;
  if (
    "category" in target &&
    content !== null &&
    !next.recipients.some(({ layers }) => layers.some((layer) => layer.path === target.path))
  )
    throw new Error("Cannot verify proposed definition: " + target.path);
  return {
    snapshot,
    content,
    changed: content !== snapshot.content,
    replacement:
      sharedReplacement ??
      next.recipients.some(({ layers }) =>
        layers.some((layer) => layer.path === target.path && layer.bodyAction === "replace"),
      ),
    before: previous.recipients,
    after: next.recipients,
    references: [...new Set([...previous.references, ...next.references])],
    diagnostic,
  };
}

export function commitSourceEdit(context: SourceEditContext, proposal: SourceEditProposal): void {
  const { snapshot, content } = proposal;
  const checked = prepareSourceEdit(snapshot, content, context);
  if (!isDeepStrictEqual(checked, proposal)) staleSource(snapshot.target.path);
  commitSource(snapshot.source, content);
}

export function configuredModel(frontmatter: Frontmatter): string | undefined {
  return typeof frontmatter.model === "string" && frontmatter.model.trim()
    ? frontmatter.model
    : undefined;
}

export type ChildModelDecision =
  | { kind: "none" }
  | { kind: "use"; model: string; provider?: string };

export function resolveChildModel(input: {
  assignment?: { provider: string; token: string };
  configured?: string;
  inherited?: { provider: string; token: string };
}): ChildModelDecision {
  if (input.assignment)
    return {
      kind: "use",
      model: input.assignment.token,
      provider: input.assignment.provider,
    };
  if (input.configured?.trim()) return { kind: "use", model: input.configured };
  if (input.inherited)
    return {
      kind: "use",
      model: input.inherited.token,
      provider: input.inherited.provider,
    };
  return { kind: "none" };
}

export function configuredThinking(
  agent: AgentDefinition,
): (typeof VALID_THINKING_LEVELS)[number] | undefined {
  const configured = agent.frontmatter.thinking;
  if (configured === false) return "off";
  if (typeof configured !== "string") return undefined;
  const level = VALID_THINKING_LEVELS.find((level) => level === configured);
  if (!level)
    throw new Error(
      `agent ${agent.name} has invalid thinking level: ${JSON.stringify(configured)}`,
    );
  return level;
}

export function resolveLaunchThinking(
  definition: AgentDefinition,
  inheritedThinking: string | undefined,
  assignmentThinking: string | null | undefined,
): string | undefined {
  return assignmentThinking === null
    ? undefined
    : (assignmentThinking ?? configuredThinking(definition) ?? inheritedThinking);
}

export function writePrivatePromptSnapshots(contents: readonly string[]): string[] {
  const root = herdsmanTempRoot();
  const prompts = join(root, "prompts");
  mkdirSync(prompts, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(prompts, 0o700);
  const paths: string[] = [];
  try {
    for (const content of contents) {
      const path = join(prompts, randomUUID());
      writeFileSync(path, content, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      paths.push(path);
      chmodSync(path, 0o600);
    }
    return paths;
  } catch (error) {
    for (const path of paths) unlinkSync(path);
    throw error;
  }
}

export type DefinitionBodyFragment = {
  path: string;
  scope: DefinitionLayerTrace["scope"];
  body: string;
};

export type ExpandedDefinitionBodyPart = {
  text: string;
  filePath?: string;
};

export function expandDefinitionBodyFragmentsWithSources(
  fragments: readonly DefinitionBodyFragment[],
  skipCanonicalPaths: readonly string[],
  operation: string,
): ExpandedDefinitionBodyPart[][] {
  const references = fragments.flatMap(({ body }) =>
    [...body.matchAll(BODY_FILE_REFERENCE)].map((match) => match[1]!),
  );
  const snapshots = references.length
    ? snapshotTextFiles(references, process.cwd(), operation, {
        skipCanonicalPaths,
      })
    : [];
  const remaining = new Map(snapshots.map((snapshot) => [snapshot.input, snapshot]));
  return fragments.map(({ body }) => {
    const parts: ExpandedDefinitionBodyPart[] = [];
    let cursor = 0;
    for (const match of body.matchAll(BODY_FILE_REFERENCE)) {
      const index = match.index!;
      if (index > cursor) parts.push({ text: body.slice(cursor, index) });
      const snapshot = remaining.get(match[1]!);
      if (snapshot) {
        parts.push({ text: snapshot.text, filePath: snapshot.path });
        remaining.delete(match[1]!);
      }
      cursor = index + match[0].length;
    }
    if (cursor < body.length) parts.push({ text: body.slice(cursor) });
    return parts;
  });
}

export function expandDefinitionBodyFragments(
  fragments: readonly DefinitionBodyFragment[],
  skipCanonicalPaths: readonly string[],
  operation: string,
): string[] {
  return expandDefinitionBodyFragmentsWithSources(fragments, skipCanonicalPaths, operation).map(
    (parts) => parts.map(({ text }) => text).join(""),
  );
}

export function expandAgentBodyFiles(
  body: string,
  skipCanonicalPaths: readonly string[],
  operation: string,
): string {
  return expandDefinitionBodyFragments(
    [{ path: "", scope: "bundled", body }],
    skipCanonicalPaths,
    operation,
  )[0]!;
}

export function agentDefinitionDelegationEnabled(definition: AgentDefinition): boolean {
  const { agents, tools: configured, excludeTools, noTools } = definition.frontmatter;
  if ((agents?.length ?? 0) === 0) return false;

  const tools = normalizedToolNames(configured);
  if (normalizedToolNames(excludeTools).includes("agent")) return false;
  if (noTools === true && !tools.includes("+agent") && !tools.includes("agent")) return false;
  if (configured === undefined) return true;
  const policy = configuredToolPolicy(definition, []);
  if (policy.mode === "relative") return toolPolicyAllowsName(policy, new Set(), "agent");
  return tools.length > 0;
}

export function contextInheritance(
  definition: AgentDefinition,
  defaults: { global: boolean; ancestor: boolean; project: boolean } = {
    global: false,
    ancestor: false,
    project: false,
  },
): {
  global: boolean;
  ancestor: boolean;
  project: boolean;
} {
  const project =
    definition.frontmatter.inheritProjectContext === true ||
    (definition.frontmatter.inheritProjectContext === undefined &&
      (definition.name === "delegate" || defaults.project));
  const global =
    definition.frontmatter.inheritGlobalContext === true ||
    (definition.frontmatter.inheritGlobalContext === undefined &&
      (definition.name === "delegate" || defaults.global || project));
  const ancestor =
    definition.frontmatter.inheritAncestorContext === true ||
    (definition.frontmatter.inheritAncestorContext === undefined &&
      (definition.name === "delegate" || defaults.ancestor || project));
  return { global, ancestor, project };
}

function isWithinDirectory(directory: string, root: string): boolean {
  const rel = relative(root, directory);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function contextProjectRoot(cwd: string): string {
  const canonicalCwd = realpathSync(cwd);
  let output: string;
  try {
    output = execFileSync("git", ["rev-parse", "--show-cdup"], {
      cwd: canonicalCwd,
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      timeout: gitDiscoveryTimeoutMs,
      maxBuffer: 8_192,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    const failure = error as Error & {
      code?: string;
      status?: number | null;
      stderr?: Buffer | string;
    };
    const diagnostic = failure.stderr?.toString() ?? "";
    if (
      failure.code === "ENOENT" ||
      (failure.status === 128 && /not a git repository/u.test(diagnostic))
    )
      return canonicalCwd;
    throw new Error(
      `Cannot resolve context worktree for ${cwd}: ${diagnostic.trimEnd() || failure.message}`,
      { cause: error },
    );
  }
  const cdup = output.replace(/\r?\n$/u, "");
  if (cdup.includes("\n") || cdup.includes("\r") || isAbsolute(cdup))
    throw new Error(`Invalid Git worktree-relative directory for ${cwd}: ${cdup}`);
  const canonicalRoot = realpathSync(resolve(canonicalCwd, cdup || "."));
  if (!isWithinDirectory(canonicalCwd, canonicalRoot))
    throw new Error(`Git worktree root does not contain ${cwd}: ${canonicalRoot}`);
  return canonicalRoot;
}

export function selectedAgentContextFiles(
  definition: AgentDefinition,
  cwd: string,
  loader: typeof loadProjectContextFiles = loadProjectContextFiles,
  inheritance = contextInheritance(definition),
) {
  if (!inheritance.global && !inheritance.ancestor && !inheritance.project) return [];
  const agentDir = getAgentDir();
  const discovered = loader({ cwd, agentDir });
  const boundary =
    inheritance.project === inheritance.ancestor ? undefined : contextProjectRoot(cwd);
  return discovered.filter((context) => {
    const contextDir = dirname(context.path);
    const isGlobal = resolve(contextDir) === resolve(agentDir);
    if (isGlobal) return inheritance.global;
    if (boundary === undefined) return inheritance.project;
    return isWithinDirectory(realpathSync(contextDir), boundary)
      ? inheritance.project
      : inheritance.ancestor;
  });
}

export function coordinatorLaunchConfiguration(definition: AgentDefinition, cwd: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        definition.category,
        definition.name,
        agentLaunchArgs(definition, {
          cwd,
          nativeCoordinatorDefaults: true,
          omitBodyPrompt: true,
        }),
      ]),
    )
    .digest("hex");
}

export type AgentLaunchOptions = {
  bodyPromptPath?: string;
  sharedPromptPath?: string;
  cwd?: string;
  loadProjectContextFiles?: typeof loadProjectContextFiles;
  managedAgent?: boolean;
  approveProject?: boolean;
  inheritedModel?: string;
  inheritedThinking?: string;
  /** Explicit assignment level, or null to let Pi choose the model default. */
  assignmentThinking?: string | null;
  requiredTools?: readonly string[];
  /**
   * Pre-computed model decision for this child. When omitted, the requested
   * model (configured, else inherited) is passed through unchanged.
   */
  modelDecision?: ChildModelDecision;
  /** Coordinator launches retain Pi's native discovery and skill defaults. */
  nativeCoordinatorDefaults?: boolean;
  /** Runtime profile composition owns the definition body for this launch. */
  omitBodyPrompt?: boolean;
};

function managedAgentTools(agent: AgentDefinition): string[] {
  return [
    ...(agentDefinitionDelegationEnabled(agent) ? AGENT_COORDINATION_TOOLS : []),
    "await_owner",
    "notify_owner",
    "read_evidence",
    "attach_handoff",
  ];
}

export function agentLaunchArgs(agent: AgentDefinition, options: AgentLaunchOptions): string[] {
  const {
    bodyPromptPath,
    sharedPromptPath,
    cwd,
    managedAgent,
    approveProject,
    inheritedModel,
    inheritedThinking,
  } = {
    bodyPromptPath: options.bodyPromptPath,
    sharedPromptPath: options.sharedPromptPath,
    cwd: options.cwd ?? process.cwd(),
    managedAgent: options.managedAgent ?? false,
    approveProject: options.approveProject,
    inheritedModel: options.inheritedModel,
    inheritedThinking: options.inheritedThinking,
  };
  const bodyPromptPathForLaunch =
    !options.omitBodyPrompt && agent.body ? bodyPromptPath : undefined;
  const { frontmatter } = agent;
  if (agent.body && !options.omitBodyPrompt && bodyPromptPathForLaunch === undefined)
    throw new Error(`agent ${agent.name} has a body but no bodyPromptPath was provided`);
  const args: string[] = [];
  if (approveProject === true) args.push("--approve");
  else if (approveProject === false) args.push("--no-approve");
  const decision =
    options.modelDecision ??
    resolveChildModel({
      configured: configuredModel(frontmatter) ?? inheritedModel,
    });
  if (decision.kind === "use") {
    // Constrain Pi's resolver without reimplementing its prefix or fuzzy lookup.
    if (decision.provider !== undefined) args.push("--provider", decision.provider);
    args.push("--model", decision.model);
  }
  const thinking = resolveLaunchThinking(agent, inheritedThinking, options.assignmentThinking);
  if (thinking !== undefined) {
    args.push("--thinking", thinking);
  }

  const mode = frontmatter.systemPromptMode ?? "append";
  if (typeof mode !== "string" || !SYSTEM_PROMPT_MODES.has(mode))
    throw new Error(`agent ${agent.name} has invalid systemPromptMode: ${JSON.stringify(mode)}`);
  if (bodyPromptPathForLaunch !== undefined)
    args.push(
      mode === "append" ? "--append-system-prompt" : "--system-prompt",
      bodyPromptPathForLaunch,
    );
  const inheritance = contextInheritance(
    agent,
    options.nativeCoordinatorDefaults ? { global: true, ancestor: true, project: true } : undefined,
  );
  if (!inheritance.global || !inheritance.ancestor || !inheritance.project) {
    args.push("--no-context-files");
    for (const context of selectedAgentContextFiles(
      agent,
      cwd,
      options.loadProjectContextFiles ?? loadProjectContextFiles,
      inheritance,
    ))
      args.push("--append-system-prompt", context.path);
  }
  if (sharedPromptPath) args.push("--append-system-prompt", sharedPromptPath);
  const requiredTools = [
    ...(managedAgent ? managedAgentTools(agent) : []),
    ...(options.requiredTools ?? []),
    "load_skill",
  ].filter((tool, index, all) => all.indexOf(tool) === index);
  const policy = configuredToolPolicy(agent, requiredTools);
  const noTools =
    frontmatter.noTools === true ||
    (policy.explicit && normalizedToolNames(frontmatter.tools).length === 0);
  if (noTools) args.push("--no-tools");
  if (frontmatter.noBuiltinTools) args.push("--no-builtin-tools");
  const excluded = policy.excluded;
  if (policy.mode === "relative") {
    const operations = [...normalizedToolNames(frontmatter.tools)];
    for (const tool of requiredTools)
      if (!operations.includes(`+${tool}`)) operations.push(`+${tool}`);
    if (noTools && !operations.some((operation) => operation.startsWith("+mcp__"))) {
      operations.push("+mcp__");
      if (!excluded.includes("mcp__")) excluded.push("mcp__");
    }
    if (operations.length) args.push("--tools", operations.join(","));
  } else if (noTools || policy.mode === "explicit") {
    const configured = policy.tools.filter((tool) => !managedAgent || tool !== "agent");
    const selected = [...new Set([...configured, ...requiredTools])];
    if (selected.length) {
      if (!selected.some((tool) => tool.startsWith("mcp__"))) {
        selected.push("mcp__");
        if (!excluded.includes("mcp__")) excluded.push("mcp__");
      }
      args.push("--tools", selected.join(","));
    }
  }
  if (excluded.length) args.push("--exclude-tools", excluded.join(","));

  const noSkills = options.nativeCoordinatorDefaults
    ? frontmatter.noSkills === true || frontmatter.inheritSkills === false
    : (frontmatter.noSkills ?? frontmatter.inheritSkills !== true);
  if (noSkills) args.push("--no-skills");
  for (const skill of frontmatter.skills ?? []) args.push("--skill", skill);

  if (frontmatter.noExtensions) args.push("--no-extensions");
  for (const extension of frontmatter.extensions ?? []) args.push("--extension", extension);
  if (managedAgent) args.push("--append-system-prompt", `<active_agent name="${agent.name}"/>`);
  return args;
}
