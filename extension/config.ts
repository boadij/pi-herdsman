import { lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lockSync } from "proper-lockfile";
import { claimProcessLock } from "./lock.ts";
import { hasControls, resolveClonePath, safeCloneSegment } from "./repository-path.ts";
import { herdsmanConfigPath, herdsmanDataRoot, writeFileAtomically } from "./storage.ts";
import {
  isLeadExecutionMode,
  isSpawnPlacement,
  type LeadExecutionMode,
  type SpawnPlacement,
} from "./core.ts";

const DEFAULT_BYTE_LIMIT = 128 * 1024;
export const MIN_BYTE_LIMIT = 1024;
export const MAX_BYTE_LIMIT = 1024 * 1024;
export const DEFAULT_STATUS_WIDGET_MAX_ROWS = 8;
// Counts Agent generations below the root controller: an Agent started by the
// Lead, Manager or Chief is generation 1. An Agent at the maximum generation
// is a leaf. 2 means a root-started Agent may delegate to leaf Agents only,
// which is the behavior before this limit was configurable.
export const DEFAULT_MAX_AGENT_DEPTH = 2;

export type HerdsmanConfig = {
  statusWidgetMaxRows: number;
  maxAgentDepth: number;
  spawnPlacement: SpawnPlacement;
  defaultLeadExecution: LeadExecutionMode;
  contextRetirement: boolean;
  peerCommunicationEnabled: boolean;
  peerFederationEnabled: boolean;
  autoActivateManager: boolean;
  projectsDirectory: string;
  copyOnWriteWorktrees: boolean;
  cowWorktreeDirectory: string | null;
  cowSeedPaths: Record<string, string[]>;
  allowAgentCwdOverride: boolean;
  allowAgentModelOverrides: boolean;
  allowedAgentModels: string[];
  managerGitBootstrapWithoutConfirmation: boolean;
  chiefGitBootstrapWithoutConfirmation: boolean;
  inlineAttachmentLimitBytes: number;
  mailboxPayloadLimitBytes: number;
  worktreeRemovalPreapprovedRepos: string[];
  managerMergeEnabled: ManagerMergeSetting;
  managerMergeOverrides: Record<string, ManagerMergeSetting>;
};

export type ManagerMergeSetting = boolean | "divergent";

export function validManagerMergeSetting(value: unknown): value is ManagerMergeSetting {
  return typeof value === "boolean" || value === "divergent";
}

export const DEFAULT_CONFIG: HerdsmanConfig = {
  statusWidgetMaxRows: DEFAULT_STATUS_WIDGET_MAX_ROWS,
  maxAgentDepth: DEFAULT_MAX_AGENT_DEPTH,
  spawnPlacement: "subtree",
  defaultLeadExecution: "flexible",
  contextRetirement: true,
  peerCommunicationEnabled: true,
  peerFederationEnabled: true,
  autoActivateManager: false,
  projectsDirectory: "~/Projects",
  copyOnWriteWorktrees: false,
  cowWorktreeDirectory: null,
  cowSeedPaths: {},
  allowAgentCwdOverride: false,
  allowAgentModelOverrides: false,
  allowedAgentModels: [],
  managerGitBootstrapWithoutConfirmation: false,
  chiefGitBootstrapWithoutConfirmation: false,
  inlineAttachmentLimitBytes: DEFAULT_BYTE_LIMIT,
  mailboxPayloadLimitBytes: DEFAULT_BYTE_LIMIT,
  worktreeRemovalPreapprovedRepos: [],
  managerMergeEnabled: false,
  managerMergeOverrides: {},
};

export function validByteLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_BYTE_LIMIT &&
    value <= MAX_BYTE_LIMIT
  );
}

export function validStatusWidgetMaxRows(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

export function validMaxAgentDepth(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function invalidMaxAgentDepth(value: unknown): Error {
  return new Error(
    `Invalid Pi Herdsman config field maxAgentDepth: expected a positive integer (1 = Agents never delegate, 2 = one delegating level), got ${JSON.stringify(value) ?? String(value)}. Edit ${herdsmanConfigPath()} or remove the field to use the default of ${DEFAULT_MAX_AGENT_DEPTH}.`,
  );
}

type ConfigKey = keyof HerdsmanConfig;
const CONFIG_KEYS = new Set<ConfigKey>([
  "statusWidgetMaxRows",
  "maxAgentDepth",
  "spawnPlacement",
  "defaultLeadExecution",
  "contextRetirement",
  "peerCommunicationEnabled",
  "peerFederationEnabled",
  "autoActivateManager",
  "projectsDirectory",
  "copyOnWriteWorktrees",
  "cowWorktreeDirectory",
  "cowSeedPaths",
  "allowAgentCwdOverride",
  "allowAgentModelOverrides",
  "allowedAgentModels",
  "managerGitBootstrapWithoutConfirmation",
  "chiefGitBootstrapWithoutConfirmation",
  "inlineAttachmentLimitBytes",
  "mailboxPayloadLimitBytes",
  "worktreeRemovalPreapprovedRepos",
  "managerMergeEnabled",
  "managerMergeOverrides",
]);

function validAllowedAgentModels(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    [...value].every((model) => typeof model === "string" && !!model.trim()) &&
    new Set(value).size === value.length
  );
}

function validateProjectsDirectory(value: unknown): asserts value is string {
  try {
    if (typeof value === "string") {
      resolveClonePath(value);
      return;
    }
  } catch {
    // Do not echo the configured path in diagnostics.
  }
  throw new Error(
    "Invalid Pi Herdsman config field projectsDirectory: expected a safe absolute path or ~/ path",
  );
}

function validRepoIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value === value.trim() &&
    value.length <= 4096 &&
    value !== "__proto__" &&
    value !== "constructor" &&
    value !== "prototype" &&
    !hasControls(value)
  );
}

export function validCowSeedPaths(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const roots = new Set<string>();
  for (const path of value) {
    if (typeof path !== "string" || hasControls(path) || path.includes("\\")) return false;
    if (
      path
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /^[a-z]:/i.test(part) ||
            part.toLowerCase() === ".git" ||
            (process.platform === "win32" && !safeCloneSegment(part)),
        )
    )
      return false;
    const root = process.platform === "win32" ? path.toLowerCase() : path;
    if (roots.has(root)) return false;
    roots.add(root);
  }
  for (const root of roots) {
    for (let slash = root.indexOf("/"); slash !== -1; slash = root.indexOf("/", slash + 1)) {
      if (roots.has(root.slice(0, slash))) return false;
    }
  }
  return true;
}

function parseCowSeedPathMap(value: unknown): Record<string, string[]> {
  if (
    !value ||
    typeof value !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error("Invalid Pi Herdsman config field cowSeedPaths");
  const entries: [string, string[]][] = [];
  for (const [repoKey, paths] of Object.entries(value)) {
    if (!validRepoIdentity(repoKey) || !validCowSeedPaths(paths))
      throw new Error("Invalid Pi Herdsman config field cowSeedPaths");
    if (paths.length) entries.push([repoKey, [...paths]]);
  }
  return Object.fromEntries(entries);
}

function validateCowWorktreeDirectory(value: unknown): asserts value is string | null {
  if (value === null) return;
  try {
    if (typeof value === "string") {
      resolveClonePath(value);
      return;
    }
  } catch {
    // Do not echo the configured path in diagnostics.
  }
  throw new Error(
    "Invalid Pi Herdsman config field cowWorktreeDirectory: expected null, a safe absolute path or ~/ path",
  );
}

export function resolveCowWorktreeDirectory(
  config: Pick<HerdsmanConfig, "cowWorktreeDirectory">,
): string {
  return config.cowWorktreeDirectory === null
    ? join(herdsmanDataRoot(), "worktrees")
    : resolveClonePath(config.cowWorktreeDirectory);
}

export function getCowSeedPaths(
  config: Pick<HerdsmanConfig, "cowSeedPaths">,
  repoKey: string,
): string[] {
  if (!validRepoIdentity(repoKey)) throw new Error("A verified repository identity is required");
  return Object.hasOwn(config.cowSeedPaths, repoKey) ? [...config.cowSeedPaths[repoKey]] : [];
}

// The caller must confirm with the user and revalidate repository/session identity before saving.
export function setCowSeedPaths(
  repoKey: string,
  paths: readonly string[],
  expected: readonly string[],
): void {
  if (!validRepoIdentity(repoKey)) throw new Error("A verified repository identity is required");
  if (!validCowSeedPaths(paths) || !validCowSeedPaths(expected))
    throw new Error("Invalid Pi Herdsman config field cowSeedPaths");
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    const cowSeedPaths = current.cowSeedPaths ?? {};
    const previous = getCowSeedPaths({ cowSeedPaths }, repoKey);
    if (
      previous.length !== expected.length ||
      previous.some((item, index) => item !== expected[index])
    )
      throw new Error("CoW seed paths changed before saving the setting; reopen the selector");
    if (paths.length) cowSeedPaths[repoKey] = [...paths];
    else delete cowSeedPaths[repoKey];
    if (Object.keys(cowSeedPaths).length) current.cowSeedPaths = cowSeedPaths;
    else delete current.cowSeedPaths;
    writeRawConfig(path, current);
  } finally {
    release();
  }
}

function validManagerMergeOverrides(value: unknown): value is Record<string, ManagerMergeSetting> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([repoKey, enabled]) => validRepoIdentity(repoKey) && validManagerMergeSetting(enabled),
    )
  );
}

function parseRawConfig(content: string): Partial<HerdsmanConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `Invalid Pi Herdsman config JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid Pi Herdsman config: root must be an object");
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!CONFIG_KEYS.has(key as ConfigKey))
      throw new Error(`Invalid Pi Herdsman config: unknown field ${key}`);
  const result: Partial<HerdsmanConfig> = {};
  if ("statusWidgetMaxRows" in record) {
    if (!validStatusWidgetMaxRows(record.statusWidgetMaxRows))
      throw new Error("Invalid Pi Herdsman config field statusWidgetMaxRows");
    result.statusWidgetMaxRows = record.statusWidgetMaxRows;
  }
  if ("maxAgentDepth" in record) {
    if (!validMaxAgentDepth(record.maxAgentDepth)) throw invalidMaxAgentDepth(record.maxAgentDepth);
    result.maxAgentDepth = record.maxAgentDepth;
  }
  if ("spawnPlacement" in record) {
    if (!isSpawnPlacement(record.spawnPlacement))
      throw new Error("Invalid Pi Herdsman config field spawnPlacement");
    result.spawnPlacement = record.spawnPlacement;
  }
  if ("defaultLeadExecution" in record) {
    if (!isLeadExecutionMode(record.defaultLeadExecution))
      throw new Error("Invalid Pi Herdsman config field defaultLeadExecution");
    result.defaultLeadExecution = record.defaultLeadExecution;
  }
  if ("contextRetirement" in record) {
    if (typeof record.contextRetirement !== "boolean")
      throw new Error("Invalid Pi Herdsman config field contextRetirement");
    result.contextRetirement = record.contextRetirement;
  }
  for (const key of ["peerCommunicationEnabled", "peerFederationEnabled"] as const)
    if (key in record) {
      if (typeof record[key] !== "boolean")
        throw new Error(`Invalid Pi Herdsman config field ${key}`);
      result[key] = record[key];
    }
  if ("autoActivateManager" in record) {
    if (typeof record.autoActivateManager !== "boolean")
      throw new Error("Invalid Pi Herdsman config field autoActivateManager");
    result.autoActivateManager = record.autoActivateManager;
  }
  if ("projectsDirectory" in record) {
    validateProjectsDirectory(record.projectsDirectory);
    result.projectsDirectory = record.projectsDirectory;
  }
  if ("copyOnWriteWorktrees" in record) {
    if (typeof record.copyOnWriteWorktrees !== "boolean")
      throw new Error("Invalid Pi Herdsman config field copyOnWriteWorktrees");
    result.copyOnWriteWorktrees = record.copyOnWriteWorktrees;
  }
  if ("cowWorktreeDirectory" in record) {
    validateCowWorktreeDirectory(record.cowWorktreeDirectory);
    result.cowWorktreeDirectory = record.cowWorktreeDirectory;
  }
  if ("cowSeedPaths" in record) result.cowSeedPaths = parseCowSeedPathMap(record.cowSeedPaths);
  if ("allowAgentCwdOverride" in record) {
    if (typeof record.allowAgentCwdOverride !== "boolean")
      throw new Error("Invalid Pi Herdsman config field allowAgentCwdOverride");
    result.allowAgentCwdOverride = record.allowAgentCwdOverride;
  }
  if ("allowAgentModelOverrides" in record) {
    if (typeof record.allowAgentModelOverrides !== "boolean")
      throw new Error("Invalid Pi Herdsman config field allowAgentModelOverrides");
    result.allowAgentModelOverrides = record.allowAgentModelOverrides;
  }
  if ("allowedAgentModels" in record) {
    if (!validAllowedAgentModels(record.allowedAgentModels))
      throw new Error("Invalid Pi Herdsman config field allowedAgentModels");
    result.allowedAgentModels = record.allowedAgentModels;
  }
  for (const key of [
    "managerGitBootstrapWithoutConfirmation",
    "chiefGitBootstrapWithoutConfirmation",
  ] as const) {
    if (key in record) {
      const value = record[key];
      if (typeof value !== "boolean") throw new Error(`Invalid Pi Herdsman config field ${key}`);
      result[key] = value;
    }
  }
  if ("managerMergeEnabled" in record) {
    if (!validManagerMergeSetting(record.managerMergeEnabled))
      throw new Error("Invalid Pi Herdsman config field managerMergeEnabled");
    result.managerMergeEnabled = record.managerMergeEnabled;
  }
  if ("managerMergeOverrides" in record) {
    if (!validManagerMergeOverrides(record.managerMergeOverrides))
      throw new Error("Invalid Pi Herdsman config field managerMergeOverrides");
    result.managerMergeOverrides = record.managerMergeOverrides;
  }
  for (const key of ["inlineAttachmentLimitBytes", "mailboxPayloadLimitBytes"] as const)
    if (key in record) {
      if (!validByteLimit(record[key])) throw new Error(`Invalid Pi Herdsman config field ${key}`);
      result[key] = record[key];
    }
  if ("worktreeRemovalPreapprovedRepos" in record) {
    const repos = record.worktreeRemovalPreapprovedRepos;
    if (
      !Array.isArray(repos) ||
      repos.some((repo) => typeof repo !== "string" || !repo.trim()) ||
      new Set(repos).size !== repos.length
    )
      throw new Error("Invalid Pi Herdsman config field worktreeRemovalPreapprovedRepos");
    result.worktreeRemovalPreapprovedRepos = repos;
  }
  return result;
}

export function readPeerPolicy(): { local: boolean; remote: boolean } {
  const { peerCommunicationEnabled, peerFederationEnabled } = readConfig();
  return {
    local: peerCommunicationEnabled,
    remote: peerCommunicationEnabled && peerFederationEnabled,
  };
}

export function isWorktreeRemovalPreapproved(repoKey: string): boolean {
  return !!repoKey && readConfig().worktreeRemovalPreapprovedRepos.includes(repoKey);
}

export type EffectiveMergePolicy = {
  enabled: boolean;
  allowDivergence: boolean;
  source: "global" | "repository";
};

export function effectiveMergePolicy(
  config: Pick<HerdsmanConfig, "managerMergeEnabled" | "managerMergeOverrides">,
  repoKey: string,
): EffectiveMergePolicy {
  if (!validRepoIdentity(repoKey)) throw new Error("A verified repository identity is required");
  const override = config.managerMergeOverrides[repoKey];
  const setting = !Object.hasOwn(config.managerMergeOverrides, repoKey)
    ? config.managerMergeEnabled
    : override;
  return {
    enabled: setting !== false,
    allowDivergence: setting === "divergent",
    source: Object.hasOwn(config.managerMergeOverrides, repoKey) ? "repository" : "global",
  };
}

export function setManagerMergeOverride(
  repoKey: string,
  enabled: ManagerMergeSetting | undefined,
  expected?: {
    global: ManagerMergeSetting;
    override: ManagerMergeSetting | undefined;
  },
): void {
  if (!validRepoIdentity(repoKey) || (enabled !== undefined && !validManagerMergeSetting(enabled)))
    throw new Error("A verified repository identity and optional merge policy are required");
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    if (
      expected &&
      ((current.managerMergeEnabled ?? DEFAULT_CONFIG.managerMergeEnabled) !== expected.global ||
        current.managerMergeOverrides?.[repoKey] !== expected.override)
    )
      throw new Error("Manager integration policy changed; reopen the selector.");
    const overrides = { ...current.managerMergeOverrides };
    if (enabled === undefined) delete overrides[repoKey];
    else overrides[repoKey] = enabled;
    if (Object.keys(overrides).length) current.managerMergeOverrides = overrides;
    else delete current.managerMergeOverrides;
    writeRawConfig(path, current);
  } finally {
    release();
  }
}

export function setWorktreeRemovalPreapproved(
  repoKey: string,
  enabled: boolean,
  expected?: boolean,
): void {
  if (!repoKey || typeof enabled !== "boolean")
    throw new Error("A verified repository identity and boolean policy are required");
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    const repos = new Set(current.worktreeRemovalPreapprovedRepos ?? []);
    if (expected !== undefined && repos.has(repoKey) !== expected)
      throw new Error("Removal policy changed before saving the setting");
    if (enabled) repos.add(repoKey);
    else repos.delete(repoKey);
    if (repos.size) current.worktreeRemovalPreapprovedRepos = [...repos];
    else delete current.worktreeRemovalPreapprovedRepos;
    writeRawConfig(path, current);
  } finally {
    release();
  }
}

function readRawConfig(): Partial<HerdsmanConfig> {
  const path = herdsmanConfigPath();
  try {
    return parseRawConfig(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function writeRawConfig(path: string, current: Partial<HerdsmanConfig>): void {
  if (Object.keys(current).length)
    writeFileAtomically(path, `${JSON.stringify(current, null, 2)}\n`);
  else {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function readConfig(): HerdsmanConfig {
  const config = { ...DEFAULT_CONFIG, cowSeedPaths: {}, ...readRawConfig() };
  config.managerMergeOverrides = { ...config.managerMergeOverrides };
  return config;
}

type ProjectContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;
export type ProjectOverrides = Partial<
  Pick<HerdsmanConfig, "autoActivateManager" | "contextRetirement">
>;

function parseProjectSettings(content: string, path: string): Record<string, unknown> {
  let settings: unknown;
  try {
    settings = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(
      `Invalid project settings ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw new Error(`Invalid project settings ${path}: expected an object`);
  return settings as Record<string, unknown>;
}

function parseProjectOverrides(settings: Record<string, unknown>, path: string): ProjectOverrides {
  const raw = settings.piHerdsman;
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`Invalid ${path}: piHerdsman must be an object`);
  const overrides: ProjectOverrides = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "autoActivateManager" && key !== "contextRetirement")
      throw new Error(`Invalid ${path}: unsupported piHerdsman field ${key}`);
    if (typeof value !== "boolean")
      throw new Error(`Invalid ${path}: piHerdsman.${key} must be boolean`);
    overrides[key] = value;
  }
  return overrides;
}

function projectSettingsFile(ctx: ProjectContext): string {
  return join(ctx.cwd, ".pi", "settings.json");
}

function assertRegularProjectSettings(path: string): number | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile())
      throw new Error(`Invalid project settings ${path}: expected a regular file`);
    return stat.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function acquireProjectSettingsLock(path: string): () => void {
  for (let attempt = 0; ; attempt++) {
    try {
      return lockSync(path, { realpath: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt === 9) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function readProjectOverrides(ctx: ProjectContext): ProjectOverrides {
  if (!ctx.isProjectTrusted()) return {};
  const path = projectSettingsFile(ctx);
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  return parseProjectOverrides(parseProjectSettings(content, path), path);
}

export function updateProjectOverride(
  ctx: ProjectContext,
  key: keyof ProjectOverrides,
  value: boolean | undefined,
): void {
  if (!ctx.isProjectTrusted())
    throw new Error("Cannot update project settings for an untrusted project");
  if (key !== "autoActivateManager" && key !== "contextRetirement")
    throw new Error(`Invalid project override key ${String(key)}`);
  if (value !== undefined && typeof value !== "boolean")
    throw new Error(`Invalid project override value for ${key}`);

  const path = projectSettingsFile(ctx);
  let mode = assertRegularProjectSettings(path);
  if (value === undefined && mode === undefined) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = acquireProjectSettingsLock(path);
  let changed = false;
  try {
    mode = assertRegularProjectSettings(path) ?? 0o600;
    let settings: Record<string, unknown> = {};
    try {
      settings = parseProjectSettings(readFileSync(path, "utf8"), path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const overrides = parseProjectOverrides(settings, path);
    const alreadySet = Object.hasOwn(overrides, key);
    if (value === undefined ? !alreadySet : alreadySet && overrides[key] === value) {
      changed = false;
    } else {
      if (value === undefined) delete overrides[key];
      else overrides[key] = value;
      if (Object.keys(overrides).length) settings.piHerdsman = overrides;
      else delete settings.piHerdsman;
      writeFileAtomically(path, `${JSON.stringify(settings, null, 2)}\n`, mode);
      changed = true;
    }
  } finally {
    release();
  }
  let stored: ProjectOverrides;
  try {
    stored = parseProjectOverrides(parseProjectSettings(readFileSync(path, "utf8"), path), path);
  } catch (error) {
    if (!changed && value === undefined && (error as NodeJS.ErrnoException).code === "ENOENT")
      stored = {};
    else throw error;
  }
  if (
    value === undefined
      ? Object.hasOwn(stored, key)
      : !Object.hasOwn(stored, key) || stored[key] !== value
  )
    throw new Error(`Project setting ${key} did not persist to ${path}`);
}

export function readEffectiveConfig(ctx: ProjectContext): HerdsmanConfig {
  return { ...readConfig(), ...readProjectOverrides(ctx) };
}

export function updateConfig<K extends ConfigKey>(
  key: K,
  value: HerdsmanConfig[K] | undefined,
  expectedManagerMergeEnabled?: ManagerMergeSetting,
): void {
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    if (
      expectedManagerMergeEnabled !== undefined &&
      (key !== "managerMergeEnabled" ||
        (current.managerMergeEnabled ?? DEFAULT_CONFIG.managerMergeEnabled) !==
          expectedManagerMergeEnabled)
    )
      throw new Error("Global Manager integration policy changed; reopen the selector.");
    if (value === undefined && !Object.hasOwn(current, key)) return;
    if (value !== undefined) {
      if (key === "statusWidgetMaxRows" && !validStatusWidgetMaxRows(value))
        throw new Error("Invalid Pi Herdsman config field statusWidgetMaxRows");
      if (key === "maxAgentDepth" && !validMaxAgentDepth(value)) throw invalidMaxAgentDepth(value);
      if (key === "spawnPlacement" && !isSpawnPlacement(value))
        throw new Error("Invalid Pi Herdsman config field spawnPlacement");
      if (key === "defaultLeadExecution" && !isLeadExecutionMode(value))
        throw new Error("Invalid Pi Herdsman config field defaultLeadExecution");
      if (key === "contextRetirement" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field contextRetirement");
      if (
        (key === "peerCommunicationEnabled" || key === "peerFederationEnabled") &&
        typeof value !== "boolean"
      )
        throw new Error(`Invalid Pi Herdsman config field ${key}`);
      if (key === "autoActivateManager" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field autoActivateManager");
      if (key === "projectsDirectory") validateProjectsDirectory(value);
      if (key === "copyOnWriteWorktrees" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field copyOnWriteWorktrees");
      if (key === "cowWorktreeDirectory") validateCowWorktreeDirectory(value);
      if (key === "allowAgentCwdOverride" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field allowAgentCwdOverride");
      if (key === "allowAgentModelOverrides" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field allowAgentModelOverrides");
      if (key === "allowedAgentModels" && !validAllowedAgentModels(value))
        throw new Error("Invalid Pi Herdsman config field allowedAgentModels");
      if (
        (key === "managerGitBootstrapWithoutConfirmation" ||
          key === "chiefGitBootstrapWithoutConfirmation") &&
        typeof value !== "boolean"
      )
        throw new Error(`Invalid Pi Herdsman config field ${key}`);
      if (key === "managerMergeEnabled" && !validManagerMergeSetting(value))
        throw new Error("Invalid Pi Herdsman config field managerMergeEnabled");
      if (key === "managerMergeOverrides" && !validManagerMergeOverrides(value))
        throw new Error("Invalid Pi Herdsman config field managerMergeOverrides");
      if (
        key === "worktreeRemovalPreapprovedRepos" &&
        (!Array.isArray(value) ||
          value.some((repo) => typeof repo !== "string" || !repo.trim()) ||
          new Set(value).size !== value.length)
      )
        throw new Error("Invalid Pi Herdsman config field worktreeRemovalPreapprovedRepos");
      if (
        (key === "inlineAttachmentLimitBytes" || key === "mailboxPayloadLimitBytes") &&
        !validByteLimit(value)
      )
        throw new Error(`Invalid Pi Herdsman config field ${key}`);
      if (key === "cowSeedPaths") {
        const map = parseCowSeedPathMap(value);
        if (Object.keys(map).length) current.cowSeedPaths = map;
        else delete current.cowSeedPaths;
      } else current[key] = value;
    } else delete current[key];
    writeRawConfig(path, current);
  } finally {
    release();
  }
}
