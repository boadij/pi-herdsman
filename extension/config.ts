import { lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lockSync } from "proper-lockfile";
import { privateRepositoryRoot } from "./git.ts";
import { claimProcessLock } from "./lock.ts";
import { resolveClonePath } from "./repository-path.ts";
import { herdsmanConfigPath, writeFileAtomically } from "./storage.ts";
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
  automaticSessionNames: boolean;
  contextRetirement: boolean;
  peerCommunicationEnabled: boolean;
  peerFederationEnabled: boolean;
  autoActivateManager: boolean;
  projectsDirectory: string;
  allowAgentCwdOverride: boolean;
  allowAgentModelOverrides: boolean;
  allowedAgentModels: string[];
  managerGitBootstrapWithoutConfirmation: boolean;
  chiefGitBootstrapWithoutConfirmation: boolean;
  inlineAttachmentLimitBytes: number;
  mailboxPayloadLimitBytes: number;
  worktreeRemovalPreapprovedRepos: string[];
  managerGitManagementEnabled: ManagerGitManagementSetting;
  managerGitManagementOverrides: Record<string, ManagerGitManagementSetting>;
  managerGitPushPreapprovedRepos: string[];
  managerMergeEnabled: ManagerMergeSetting;
  managerMergeOverrides: Record<string, ManagerMergeSetting>;
};

export type ManagerGitManagementSetting = boolean | "full";

function validManagerGitManagementSetting(value: unknown): value is ManagerGitManagementSetting {
  return typeof value === "boolean" || value === "full";
}

export type ManagerMergeSetting = boolean | "divergent";

export function validManagerMergeSetting(value: unknown): value is ManagerMergeSetting {
  return typeof value === "boolean" || value === "divergent";
}

export const DEFAULT_CONFIG: HerdsmanConfig = {
  statusWidgetMaxRows: DEFAULT_STATUS_WIDGET_MAX_ROWS,
  maxAgentDepth: DEFAULT_MAX_AGENT_DEPTH,
  spawnPlacement: "subtree",
  defaultLeadExecution: "flexible",
  automaticSessionNames: true,
  contextRetirement: true,
  peerCommunicationEnabled: true,
  peerFederationEnabled: true,
  autoActivateManager: false,
  projectsDirectory: "~/Projects",
  allowAgentCwdOverride: false,
  allowAgentModelOverrides: false,
  allowedAgentModels: [],
  managerGitBootstrapWithoutConfirmation: false,
  chiefGitBootstrapWithoutConfirmation: false,
  inlineAttachmentLimitBytes: DEFAULT_BYTE_LIMIT,
  mailboxPayloadLimitBytes: DEFAULT_BYTE_LIMIT,
  worktreeRemovalPreapprovedRepos: [],
  managerGitManagementEnabled: false,
  managerGitManagementOverrides: {},
  managerGitPushPreapprovedRepos: [],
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
  "automaticSessionNames",
  "contextRetirement",
  "peerCommunicationEnabled",
  "peerFederationEnabled",
  "autoActivateManager",
  "projectsDirectory",
  "allowAgentCwdOverride",
  "allowAgentModelOverrides",
  "allowedAgentModels",
  "managerGitBootstrapWithoutConfirmation",
  "chiefGitBootstrapWithoutConfirmation",
  "inlineAttachmentLimitBytes",
  "mailboxPayloadLimitBytes",
  "worktreeRemovalPreapprovedRepos",
  "managerGitManagementEnabled",
  "managerGitManagementOverrides",
  "managerGitPushPreapprovedRepos",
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
    !containsControlCharacter(value)
  );
}

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validRepositoryOverrides<T>(
  value: unknown,
  validSetting: (setting: unknown) => setting is T,
): value is Record<string, T> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([repoKey, enabled]) => validRepoIdentity(repoKey) && validSetting(enabled),
    )
  );
}

function validGitPushRepos(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every(validRepoIdentity) && new Set(value).size === value.length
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
  for (const key of [
    "automaticSessionNames",
    "peerCommunicationEnabled",
    "peerFederationEnabled",
  ] as const)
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
  if ("managerGitManagementEnabled" in record) {
    if (!validManagerGitManagementSetting(record.managerGitManagementEnabled))
      throw new Error("Invalid Pi Herdsman config field managerGitManagementEnabled");
    result.managerGitManagementEnabled = record.managerGitManagementEnabled;
  }
  if ("managerGitPushPreapprovedRepos" in record) {
    if (!validGitPushRepos(record.managerGitPushPreapprovedRepos))
      throw new Error("Invalid Pi Herdsman config field managerGitPushPreapprovedRepos");
    result.managerGitPushPreapprovedRepos = record.managerGitPushPreapprovedRepos;
  }
  if ("managerGitManagementOverrides" in record) {
    if (
      !validRepositoryOverrides(
        record.managerGitManagementOverrides,
        validManagerGitManagementSetting,
      )
    )
      throw new Error("Invalid Pi Herdsman config field managerGitManagementOverrides");
    result.managerGitManagementOverrides = record.managerGitManagementOverrides;
  }
  if ("managerMergeOverrides" in record) {
    if (!validRepositoryOverrides(record.managerMergeOverrides, validManagerMergeSetting))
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

export function effectiveManagerGitManagement(
  config: HerdsmanConfig,
  repoKey: string,
): ManagerGitManagementSetting {
  if (!validRepoIdentity(repoKey)) throw new Error("A verified repository identity is required");
  const overrides = config.managerGitManagementOverrides;
  return Object.hasOwn(overrides, repoKey)
    ? overrides[repoKey]
    : config.managerGitManagementEnabled;
}

export function setManagerGitManagementOverride(
  repoKey: string,
  enabled: ManagerGitManagementSetting | undefined,
  expected: {
    global: ManagerGitManagementSetting;
    override: ManagerGitManagementSetting | undefined;
  },
): void {
  if (
    !validRepoIdentity(repoKey) ||
    (enabled !== undefined && !validManagerGitManagementSetting(enabled))
  )
    throw new Error(
      "A verified repository identity and optional Git management permission are required",
    );
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    if (
      (current.managerGitManagementEnabled ?? DEFAULT_CONFIG.managerGitManagementEnabled) !==
        expected.global ||
      current.managerGitManagementOverrides?.[repoKey] !== expected.override
    )
      throw new Error("Manager Git management policy changed; reopen the selector.");
    const overrides = { ...current.managerGitManagementOverrides };
    if (enabled === undefined) delete overrides[repoKey];
    else overrides[repoKey] = enabled;
    if (Object.keys(overrides).length) current.managerGitManagementOverrides = overrides;
    else delete current.managerGitManagementOverrides;
    if (Object.keys(current).length)
      writeFileAtomically(path, `${JSON.stringify(current, null, 2)}\n`);
    else {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    release();
  }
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
    if (Object.keys(current).length)
      writeFileAtomically(path, `${JSON.stringify(current, null, 2)}\n`);
    else {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    release();
  }
}

export function isManagerGitPushPreapproved(repoKey: string): boolean {
  return (
    validRepoIdentity(repoKey) && readConfig().managerGitPushPreapprovedRepos.includes(repoKey)
  );
}

export function setManagerGitPushPreapproved(repoKey: string, enabled: boolean, expected: boolean) {
  if (!validRepoIdentity(repoKey)) throw new Error("A verified repository identity is required");
  setRepositoryPreapproval("managerGitPushPreapprovedRepos", repoKey, enabled, expected);
}

export function setWorktreeRemovalPreapproved(
  repoKey: string,
  enabled: boolean,
  expected?: boolean,
): void {
  setRepositoryPreapproval("worktreeRemovalPreapprovedRepos", repoKey, enabled, expected);
}

function setRepositoryPreapproval(
  key: "worktreeRemovalPreapprovedRepos" | "managerGitPushPreapprovedRepos",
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
    const repos = new Set(current[key] ?? []);
    if (expected !== undefined && repos.has(repoKey) !== expected)
      throw new Error(
        key === "worktreeRemovalPreapprovedRepos"
          ? "Removal policy changed before saving the setting"
          : "Git push permission changed before saving the setting",
      );
    if (enabled) repos.add(repoKey);
    else repos.delete(repoKey);
    if (repos.size) current[key] = [...repos];
    else delete current[key];
    if (Object.keys(current).length)
      writeFileAtomically(path, `${JSON.stringify(current, null, 2)}\n`);
    else {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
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

export function readConfig(): HerdsmanConfig {
  const config = { ...DEFAULT_CONFIG, ...readRawConfig() };
  config.managerGitManagementOverrides = { ...config.managerGitManagementOverrides };
  config.managerGitPushPreapprovedRepos = [...config.managerGitPushPreapprovedRepos];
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
  return parsePreferenceOverrides(settings.piHerdsman, path);
}

function parsePreferenceOverrides(raw: unknown, path: string): ProjectOverrides {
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

function assertRegularSettings(path: string): number | undefined {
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

function acquireSettingsLock(path: string): () => void {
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
  let mode = assertRegularSettings(path);
  if (value === undefined && mode === undefined) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = acquireSettingsLock(path);
  let changed = false;
  try {
    mode = assertRegularSettings(path) ?? 0o600;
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

function privateConfigPath(root: string): string {
  try {
    if (!lstatSync(root).isDirectory())
      throw new Error(`Invalid private repository settings directory ${root}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return join(root, "config.json");
}

function readPrivateOverrides(root: string): ProjectOverrides {
  const path = privateConfigPath(root);
  if (assertRegularSettings(path) === undefined) return {};
  try {
    return parsePreferenceOverrides(parseProjectSettings(readFileSync(path, "utf8"), path), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function readPrivateRepositoryOverrides(ctx: ProjectContext) {
  if (!ctx.isProjectTrusted()) return undefined;
  const root = privateRepositoryRoot(ctx.cwd);
  return root ? { root, overrides: readPrivateOverrides(root) } : undefined;
}

export function updatePrivateRepositoryOverride(
  ctx: ProjectContext,
  key: keyof ProjectOverrides,
  value: boolean | undefined,
  expectedRoot: string,
): void {
  if (key !== "autoActivateManager" && key !== "contextRetirement")
    throw new Error(`Invalid private repository override key ${String(key)}`);
  if (value !== undefined && typeof value !== "boolean")
    throw new Error(`Invalid private repository override value for ${key}`);
  const verifyRoot = () => {
    if (!ctx.isProjectTrusted() || privateRepositoryRoot(ctx.cwd) !== expectedRoot)
      throw new Error("Trusted private repository changed; reopen the selector.");
  };
  verifyRoot();
  const path = privateConfigPath(expectedRoot);
  if (value === undefined && assertRegularSettings(path) === undefined) return;
  mkdirSync(expectedRoot, { recursive: true, mode: 0o700 });
  privateConfigPath(expectedRoot);
  const release = acquireSettingsLock(path);
  try {
    verifyRoot();
    const overrides = readPrivateOverrides(expectedRoot);
    if (overrides[key] === value) return;
    if (value === undefined) delete overrides[key];
    else overrides[key] = value;
    if (Object.keys(overrides).length)
      writeFileAtomically(path, `${JSON.stringify(overrides, null, 2)}\n`);
    else unlinkSync(path);
    if (readPrivateOverrides(expectedRoot)[key] !== value)
      throw new Error(`Private repository setting ${key} did not persist to ${path}`);
  } finally {
    release();
  }
}

export function readEffectiveConfig(ctx: ProjectContext): HerdsmanConfig {
  return {
    ...readConfig(),
    ...readProjectOverrides(ctx),
    ...readPrivateRepositoryOverrides(ctx)?.overrides,
  };
}

export function updateConfig<K extends ConfigKey>(
  key: K,
  value: HerdsmanConfig[K] | undefined,
  expectedPolicy?: ManagerMergeSetting | ManagerGitManagementSetting,
): void {
  const path = herdsmanConfigPath();
  const release = claimProcessLock(`${path}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    const current = readRawConfig();
    if (
      expectedPolicy !== undefined &&
      ((key !== "managerMergeEnabled" && key !== "managerGitManagementEnabled") ||
        (current[key] ?? DEFAULT_CONFIG[key]) !== expectedPolicy)
    )
      throw new Error(
        key === "managerGitManagementEnabled"
          ? "Global Manager Git management policy changed; reopen the selector."
          : "Global Manager integration policy changed; reopen the selector.",
      );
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
        (key === "automaticSessionNames" ||
          key === "peerCommunicationEnabled" ||
          key === "peerFederationEnabled") &&
        typeof value !== "boolean"
      )
        throw new Error(`Invalid Pi Herdsman config field ${key}`);
      if (key === "autoActivateManager" && typeof value !== "boolean")
        throw new Error("Invalid Pi Herdsman config field autoActivateManager");
      if (key === "projectsDirectory") validateProjectsDirectory(value);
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
      if (key === "managerGitManagementEnabled" && !validManagerGitManagementSetting(value))
        throw new Error("Invalid Pi Herdsman config field managerGitManagementEnabled");
      if (
        key === "managerGitManagementOverrides" &&
        !validRepositoryOverrides(value, validManagerGitManagementSetting)
      )
        throw new Error("Invalid Pi Herdsman config field managerGitManagementOverrides");
      if (key === "managerGitPushPreapprovedRepos" && !validGitPushRepos(value))
        throw new Error("Invalid Pi Herdsman config field managerGitPushPreapprovedRepos");
      if (
        key === "managerMergeOverrides" &&
        !validRepositoryOverrides(value, validManagerMergeSetting)
      )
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
      current[key] = value;
    } else delete current[key];
    if (Object.keys(current).length)
      writeFileAtomically(path, `${JSON.stringify(current, null, 2)}\n`);
    else {
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    release();
  }
}
