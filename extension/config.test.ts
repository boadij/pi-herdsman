import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mock, test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

let deleteBeforeRead = false;
let failConfigRename = false;
let configUnlinkError: NodeJS.ErrnoException | undefined;
let configPath: string | undefined;
const testAgentDir = process.env.PI_CODING_AGENT_DIR ?? "/tmp/pi-herdsman-config-test";
mock.module("@earendil-works/pi-coding-agent", {
  namedExports: {
    getAgentDir: () => testAgentDir,
  },
});
mock.module("node:fs", {
  namedExports: {
    chmodSync: realFs.chmodSync,
    closeSync: realFs.closeSync,
    constants: realFs.constants,
    existsSync: realFs.existsSync,
    fsyncSync: realFs.fsyncSync,
    fstatSync: realFs.fstatSync,
    mkdirSync: realFs.mkdirSync,
    lstatSync: realFs.lstatSync,
    openSync: realFs.openSync,
    readFileSync: (path: string, encoding: BufferEncoding) => {
      if (deleteBeforeRead && configPath !== undefined && path === configPath) {
        deleteBeforeRead = false;
        realFs.unlinkSync(path);
      }
      return realFs.readFileSync(path, encoding);
    },
    readSync: realFs.readSync,
    realpathSync: realFs.realpathSync,
    renameSync: (from: string, to: string) => {
      if (
        failConfigRename &&
        configPath !== undefined &&
        dirname(from) === dirname(configPath) &&
        basename(from).startsWith(`.${basename(configPath)}.`) &&
        !basename(from).startsWith(`.${basename(configPath)}.lock.`)
      ) {
        failConfigRename = false;
        const error = new Error("injected config rename failure") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return realFs.renameSync(from, to);
    },
    readdirSync: realFs.readdirSync,
    rmdirSync: realFs.rmdirSync,
    statSync: realFs.statSync,
    unlinkSync: (path: string) => {
      if (
        configUnlinkError &&
        configPath &&
        dirname(path) === dirname(configPath) &&
        basename(path).startsWith(`.${basename(configPath)}.`)
      )
        throw configUnlinkError;
      return realFs.unlinkSync(path);
    },
    utimesSync: realFs.utimesSync,
    watch: realFs.watch,
    writeFileSync: realFs.writeFileSync,
    writeSync: realFs.writeSync,
  },
});

const {
  DEFAULT_CONFIG,
  MAX_BYTE_LIMIT,
  MIN_BYTE_LIMIT,
  readConfig,
  readPeerPolicy,
  isWorktreeRemovalPreapproved,
  setWorktreeRemovalPreapproved,
  effectiveMergePolicy,
  setManagerMergeOverride,
  effectiveManagerGitManagement,
  setManagerGitManagementOverride,
  isManagerGitPushPreapproved,
  setManagerGitPushPreapproved,
  readEffectiveConfig,
  readProjectOverrides,
  readPrivateRepositoryOverrides,
  updatePrivateRepositoryOverride,
  updateConfig,
  updateProjectOverride,
  validByteLimit,
} = await import("./config.ts");
const { herdsmanConfigPath, herdsmanDataRoot } = await import("./storage.ts");
const { claimProcessLock } = await import("./lock.ts");
const { lockSync } = await import("proper-lockfile");
configPath = herdsmanConfigPath();

function resetConfig(): void {
  realFs.rmSync(herdsmanDataRoot(), { recursive: true, force: true });
}

test.afterEach(resetConfig);

test("Configuration reference documents every built-in default", () => {
  const reference = realFs.readFileSync(
    new URL("../docs/reference/configuration.md", import.meta.url),
    "utf8",
  );
  const table = reference.match(
    /An absent file means these defaults:\r?\n\r?\n([\s\S]+?)\r?\n\r?\nMalformed JSON/,
  )?.[1];
  assert.ok(table, "Configuration defaults table is missing");

  const documented = new Map<string, string>();
  for (const row of table.split(/\r?\n/).slice(2)) {
    const match = row.match(/^\|\s*`([^`]+)`\s*\|\s*([^|]+)\|/);
    assert.ok(match, `Invalid configuration defaults row: ${row}`);
    const [, field, display] = match;
    assert.ok(!documented.has(field), `Duplicate documented field: ${field}`);
    documented.set(
      field,
      display
        .trim()
        .replace(/\s+\([^)]*\)$/, "")
        .replace(/^`(.*)`$/, "$1"),
    );
  }

  assert.deepEqual([...documented.keys()].sort(), Object.keys(DEFAULT_CONFIG).sort());
  for (const [field, value] of Object.entries(DEFAULT_CONFIG)) {
    assert.equal(
      documented.get(field),
      typeof value === "string" ? value : JSON.stringify(value),
      field,
    );
  }
});

test("Agent working directory override defaults off and persists only booleans", () => {
  assert.equal(readConfig().allowAgentCwdOverride, false);
  for (const value of [true, false]) {
    updateConfig("allowAgentCwdOverride", value);
    assert.equal(readConfig().allowAgentCwdOverride, value);
  }
  assert.throws(
    () => updateConfig("allowAgentCwdOverride", "true" as unknown as boolean),
    /Invalid Pi Herdsman config field allowAgentCwdOverride/,
  );
  assert.equal(readConfig().allowAgentCwdOverride, false);
  realFs.writeFileSync(herdsmanConfigPath(), '{"allowAgentCwdOverride":"true"}');
  assert.throws(() => readConfig(), /Invalid Pi Herdsman config field allowAgentCwdOverride/);
});

test("Agent model overrides default off and retain explicit model IDs", () => {
  assert.equal(readConfig().allowAgentModelOverrides, false);
  assert.deepEqual(readConfig().allowedAgentModels, []);
  updateConfig("allowAgentModelOverrides", true);
  const selection = ["extension/provider/model/variant", "unavailable/model"];
  updateConfig("allowedAgentModels", selection);
  assert.deepEqual(readConfig().allowedAgentModels, selection);
  assert.equal(readConfig().allowAgentModelOverrides, true);

  updateConfig("allowedAgentModels", []);
  assert.deepEqual(readConfig().allowedAgentModels, []);
});

test("Agent model override settings reject invalid updates and file contents", () => {
  const invalid = [
    ["allowAgentModelOverrides", "true"],
    ...["model", [""], [" "], [42], ["vendor/model", "vendor/model"]].map(
      (value) => ["allowedAgentModels", value] as const,
    ),
  ] as const;
  for (const [key, value] of invalid) {
    const message = new RegExp(`Invalid Pi Herdsman config field ${key}`);
    assert.throws(() => updateConfig(key, value as never), message);
  }
  updateConfig("allowAgentModelOverrides", true);
  for (const [key, value] of invalid) {
    realFs.writeFileSync(herdsmanConfigPath(), JSON.stringify({ [key]: value }));
    assert.throws(() => readConfig(), new RegExp(`Invalid Pi Herdsman config field ${key}`));
  }
});

test("status widget rows validates, persists, and resets", () => {
  assert.equal(readConfig().statusWidgetMaxRows, 8);
  for (const value of [1, 100]) {
    updateConfig("statusWidgetMaxRows", value);
    assert.equal(readConfig().statusWidgetMaxRows, value);
    assert.equal(JSON.parse(realFs.readFileSync(configPath!, "utf8")).statusWidgetMaxRows, value);
  }
  for (const value of [0, 101, 1.5, "8", null]) {
    assert.throws(() => updateConfig("statusWidgetMaxRows", value as never), /statusWidgetMaxRows/);
    realFs.writeFileSync(configPath!, JSON.stringify({ statusWidgetMaxRows: value }));
    assert.throws(() => readConfig(), /statusWidgetMaxRows/);
  }
  realFs.writeFileSync(configPath!, JSON.stringify({ statusWidgetMaxRows: 5 }));
  updateConfig("statusWidgetMaxRows", undefined);
  assert.equal(readConfig().statusWidgetMaxRows, 8);
  assert.equal(realFs.existsSync(configPath!), false);
});

test("reset skips absent keys but removes explicit default-valued overrides", () => {
  for (const key of [
    "statusWidgetMaxRows",
    "maxAgentDepth",
    "inlineAttachmentLimitBytes",
    "mailboxPayloadLimitBytes",
  ] as const) {
    resetConfig();
    updateConfig("contextRetirement", false);
    const before: string = realFs.readFileSync(configPath!, "utf8");
    const beforeStat: realFs.BigIntStats = realFs.statSync(configPath!, {
      bigint: true,
    });
    updateConfig(key, undefined);
    const afterStat: realFs.BigIntStats = realFs.statSync(configPath!, {
      bigint: true,
    });
    assert.equal(realFs.readFileSync(configPath!, "utf8"), before, key);
    assert.equal(afterStat.ino, beforeStat.ino, `${key} must not replace the config file`);
    updateConfig(key, DEFAULT_CONFIG[key]);
    assert.equal(JSON.parse(realFs.readFileSync(configPath!, "utf8"))[key], DEFAULT_CONFIG[key]);
    updateConfig(key, undefined);
    const stored = JSON.parse(realFs.readFileSync(configPath!, "utf8"));
    assert.equal(Object.hasOwn(stored, key), false, key);
    assert.equal(stored.contextRetirement, false);
    assert.equal(readConfig()[key], DEFAULT_CONFIG[key]);
  }
});

test("missing config resolves to defaults without creating storage", () => {
  resetConfig();
  assert.deepEqual(readConfig(), DEFAULT_CONFIG);
  assert.equal(readConfig().contextRetirement, true);
  assert.equal(readConfig().defaultLeadExecution, "flexible");
  assert.equal(readConfig().autoActivateManager, false);
  assert.equal(readConfig().managerGitBootstrapWithoutConfirmation, false);
  assert.equal(readConfig().chiefGitBootstrapWithoutConfirmation, false);
  assert.equal(realFs.existsSync(herdsmanDataRoot()), false);
});

test("peer policy defaults to enabled and rereads the saved global preferences", () => {
  assert.deepEqual(readPeerPolicy(), { local: true, remote: true });
  for (const [local, federation, remote] of [
    [true, false, false],
    [false, true, false],
    [false, false, false],
    [true, true, true],
  ] as const) {
    realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
    realFs.writeFileSync(
      herdsmanConfigPath(),
      JSON.stringify({
        peerCommunicationEnabled: local,
        peerFederationEnabled: federation,
      }),
    );
    assert.deepEqual(readPeerPolicy(), { local, remote });
  }
  updateConfig("peerCommunicationEnabled", false);
  assert.equal(readConfig().peerFederationEnabled, true);
  updateConfig("peerCommunicationEnabled", undefined);
  assert.deepEqual(readPeerPolicy(), { local: true, remote: true });
});

test("peer settings reject non-boolean values on read and update", () => {
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  for (const key of ["peerCommunicationEnabled", "peerFederationEnabled"] as const) {
    const message = new RegExp(key);
    for (const value of ["false", 0, null]) {
      realFs.writeFileSync(herdsmanConfigPath(), "{}");
      assert.throws(() => updateConfig(key, value as never), message);
      assert.equal(realFs.readFileSync(herdsmanConfigPath(), "utf8"), "{}");
      realFs.writeFileSync(herdsmanConfigPath(), JSON.stringify({ [key]: value }));
      assert.throws(() => readPeerPolicy(), message);
    }
  }
});

test("worktree-removal preauthorization is repository-scoped and survives reload", () => {
  assert.equal(isWorktreeRemovalPreapproved("/repo-a"), false);
  setWorktreeRemovalPreapproved("/repo-a", true);
  assert.equal(isWorktreeRemovalPreapproved("/repo-a"), true);
  assert.equal(isWorktreeRemovalPreapproved("/repo-b"), false);
  assert.deepEqual(readConfig().worktreeRemovalPreapprovedRepos, ["/repo-a"]);
  setWorktreeRemovalPreapproved("/repo-a", false);
  assert.equal(isWorktreeRemovalPreapproved("/repo-a"), false);
  assert.equal(realFs.existsSync(configPath!), false);
});

test("invalid worktree-removal preauthorization fails closed", () => {
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  realFs.writeFileSync(
    configPath!,
    JSON.stringify({ worktreeRemovalPreapprovedRepos: ["/repo-a", 2] }),
  );
  assert.throws(() => isWorktreeRemovalPreapproved("/repo-a"), /worktreeRemovalPreapprovedRepos/);
});

test("Manager merge policy defaults off and repository overrides inherit, set, and clear", () => {
  assert.equal(readConfig().managerMergeEnabled, false);
  assert.deepEqual(readConfig().managerMergeOverrides, {});
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: false,
    allowDivergence: false,
    source: "global",
  });

  updateConfig("managerMergeEnabled", true);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: false,
    source: "global",
  });
  setManagerMergeOverride("/repo-a", false);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: false,
    allowDivergence: false,
    source: "repository",
  });
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-b"), {
    enabled: true,
    allowDivergence: false,
    source: "global",
  });
  setManagerMergeOverride("/repo-a", true);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: false,
    source: "repository",
  });
  setManagerMergeOverride("/repo-a", undefined);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: false,
    source: "global",
  });
  assert.deepEqual(readConfig().worktreeRemovalPreapprovedRepos, []);
});

test("Manager Git management defaults off and follows only its user-owned permissions", () => {
  const repo = "/repo-a";
  updateConfig("managerMergeEnabled", "divergent");
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), false);
  setManagerGitManagementOverride(repo, true, { global: false, override: undefined });
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), true);
  assert.equal(effectiveManagerGitManagement(readConfig(), "/repo-b"), false);
  assert.throws(
    () => setManagerGitManagementOverride(repo, false, { global: false, override: undefined }),
    /policy changed/,
  );
  updateConfig("managerGitManagementEnabled", true, false);
  assert.throws(() => updateConfig("managerGitManagementEnabled", false, false), /policy changed/);
  assert.throws(
    () => setManagerGitManagementOverride(repo, false, { global: false, override: true }),
    /policy changed/,
  );
  setManagerGitManagementOverride(repo, false, { global: true, override: true });
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), false);
  setManagerGitManagementOverride(repo, undefined, { global: true, override: false });
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), true);
  assert.throws(
    () => updateConfig("managerGitManagementEnabled", "true" as never),
    /managerGitManagement/,
  );
  assert.throws(
    () => updateConfig("managerGitManagementOverrides", { [repo]: "divergent" } as never),
    /managerGitManagement/,
  );
});

test("expanded Git management and publication require separate explicit grants", () => {
  const repo = "/repo-a";
  updateConfig("managerGitManagementEnabled", true);
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), true);
  assert.equal(isManagerGitPushPreapproved(repo), false);
  setManagerGitManagementOverride(repo, "full", { global: true, override: undefined });
  assert.equal(effectiveManagerGitManagement(readConfig(), repo), "full");
  assert.equal(effectiveManagerGitManagement(readConfig(), "/repo-b"), true);
  assert.equal(isManagerGitPushPreapproved(repo), false);
  setManagerGitPushPreapproved(repo, true, false);
  assert.equal(isManagerGitPushPreapproved(repo), true);
  assert.equal(isManagerGitPushPreapproved("/repo-b"), false);
  assert.throws(() => setManagerGitPushPreapproved(repo, false, false), /permission changed/);
  setManagerGitPushPreapproved(repo, false, true);
  assert.equal(isManagerGitPushPreapproved(repo), false);
  assert.throws(
    () => updateConfig("managerGitPushPreapprovedRepos", [repo, repo]),
    /managerGitPushPreapprovedRepos/,
  );
  updateConfig("managerGitManagementEnabled", "full", true);
  assert.throws(() => updateConfig("managerGitManagementEnabled", false, true), /policy changed/);
});

test("merge policy writes reject stale snapshots under the config lock", () => {
  updateConfig("managerMergeEnabled", true);
  const snapshot = readConfig();
  updateConfig("managerMergeEnabled", false);
  assert.throws(
    () => updateConfig("managerMergeEnabled", true, snapshot.managerMergeEnabled),
    /policy changed/,
  );
  assert.equal(readConfig().managerMergeEnabled, false);

  updateConfig("managerMergeEnabled", "divergent", false);
  setManagerMergeOverride("/repo-a", false);
  const before = readConfig();
  updateConfig("managerMergeEnabled", false);
  assert.throws(
    () =>
      setManagerMergeOverride("/repo-a", undefined, {
        global: before.managerMergeEnabled,
        override: before.managerMergeOverrides["/repo-a"],
      }),
    /policy changed/,
  );
  assert.equal(readConfig().managerMergeOverrides["/repo-a"], false);

  updateConfig("managerMergeEnabled", "divergent");
  setManagerMergeOverride("/repo-a", true);
  assert.throws(
    () =>
      setManagerMergeOverride("/repo-a", undefined, {
        global: before.managerMergeEnabled,
        override: before.managerMergeOverrides["/repo-a"],
      }),
    /policy changed/,
  );
  assert.equal(readConfig().managerMergeOverrides["/repo-a"], true);
  setManagerMergeOverride("/repo-a", undefined, {
    global: "divergent",
    override: true,
  });
  assert.equal(readConfig().managerMergeOverrides["/repo-a"], undefined);
});

test("Manager merge policy supports explicit divergent grants and strictly validates values", () => {
  updateConfig("managerMergeEnabled", "divergent");
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: true,
    source: "global",
  });
  setManagerMergeOverride("/repo-a", "divergent");
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: true,
    source: "repository",
  });
  setManagerMergeOverride("/repo-a", false);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: false,
    allowDivergence: false,
    source: "repository",
  });
  setManagerMergeOverride("/repo-a", undefined);
  assert.deepEqual(effectiveMergePolicy(readConfig(), "/repo-a"), {
    enabled: true,
    allowDivergence: true,
    source: "global",
  });
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  for (const value of [
    { managerMergeEnabled: "true" },
    { managerMergeEnabled: {} },
    { managerMergeEnabled: [] },
    { managerMergeOverrides: [] },
    { managerMergeOverrides: { "/repo-a": "true" } },
    { managerMergeOverrides: { " /repo-a": true } },
    { managerMergeOverrides: { "bad\nkey": false } },
  ]) {
    realFs.writeFileSync(configPath!, JSON.stringify(value));
    assert.throws(() => readConfig(), /managerMerge/);
  }
  for (const repoKey of ["", " /repo", "repo\nkey", "__proto__"]) {
    assert.throws(() => setManagerMergeOverride(repoKey, true), /verified repository identity/);
  }
  assert.throws(() => setManagerMergeOverride("/repo-a", "yes" as never));
  assert.throws(
    () => updateConfig("managerMergeOverrides", { "/repo-a": 1 } as never),
    /managerMergeOverrides/,
  );
});

test("Manager merge repository keys reject remaining control characters", () => {
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  for (const code of [0x00, 0x1f, 0x7f]) {
    const repoKey = `repo${String.fromCharCode(code)}key`;
    assert.throws(() => setManagerMergeOverride(repoKey, true), /verified repository identity/);
    realFs.writeFileSync(
      configPath!,
      JSON.stringify({ managerMergeOverrides: { [repoKey]: true } }),
    );
    assert.throws(() => readConfig(), /managerMerge/);
  }
});

test("partial and complete valid configs overlay defaults", () => {
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  realFs.writeFileSync(
    herdsmanConfigPath(),
    JSON.stringify({
      spawnPlacement: "split",
      defaultLeadExecution: "flexible",
      contextRetirement: false,
      autoActivateManager: false,
    }),
  );
  assert.deepEqual(readConfig(), {
    ...DEFAULT_CONFIG,
    spawnPlacement: "split",
    contextRetirement: false,
    autoActivateManager: false,
  });
  realFs.writeFileSync(
    herdsmanConfigPath(),
    JSON.stringify({
      spawnPlacement: "tab",
      defaultLeadExecution: "orchestrate",
      inlineAttachmentLimitBytes: MIN_BYTE_LIMIT,
      mailboxPayloadLimitBytes: MAX_BYTE_LIMIT,
      autoActivateManager: true,
    }),
  );
  assert.deepEqual(readConfig(), {
    ...DEFAULT_CONFIG,
    spawnPlacement: "tab",
    defaultLeadExecution: "orchestrate",
    contextRetirement: true,
    autoActivateManager: true,
    inlineAttachmentLimitBytes: MIN_BYTE_LIMIT,
    mailboxPayloadLimitBytes: MAX_BYTE_LIMIT,
  });
});

test("projectsDirectory is a global preference with a home-relative default", () => {
  resetConfig();
  try {
    assert.equal(readConfig().projectsDirectory, "~/Projects");
    for (const path of ["~/Work Repositories", join(tmpdir(), "Work Repositories")]) {
      updateConfig("projectsDirectory", path);
      assert.equal(readConfig().projectsDirectory, path);
    }
    for (const invalid of ["", "Work Repositories", "./Projects", "~/../Projects"]) {
      assert.throws(
        () => updateConfig("projectsDirectory", invalid),
        /projectsDirectory.*absolute/,
      );
    }
    updateConfig("projectsDirectory", undefined);
    assert.equal(readConfig().projectsDirectory, "~/Projects");
    realFs.mkdirSync(dirname(configPath!), { recursive: true });
    for (const invalid of [42, "Work Repositories", "~/bad/../Projects"]) {
      realFs.writeFileSync(configPath!, JSON.stringify({ projectsDirectory: invalid }));
      assert.throws(readConfig, /projectsDirectory.*absolute/);
    }
  } finally {
    resetConfig();
  }
});

test("trusted project preferences override only the two supported global values", () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-project-config-"));
  try {
    realFs.mkdirSync(`${cwd}/.pi`, { recursive: true });
    updateConfig("autoActivateManager", true);
    updateConfig("contextRetirement", true);
    const ctx = { cwd, isProjectTrusted: () => true };
    realFs.writeFileSync(
      `${cwd}/.pi/settings.json`,
      '\uFEFF{"other":1,"piHerdsman":{"autoActivateManager":false}}',
    );
    assert.deepEqual(readProjectOverrides(ctx), { autoActivateManager: false });
    assert.equal(readEffectiveConfig(ctx).autoActivateManager, false);
    assert.equal(readEffectiveConfig(ctx).contextRetirement, true);
    assert.equal(
      readEffectiveConfig({ ...ctx, isProjectTrusted: () => false }).autoActivateManager,
      true,
    );
    realFs.writeFileSync(
      `${cwd}/.pi/settings.json`,
      '{"piHerdsman":{"contextRetirement":false,"autoActivateManager":false}}',
    );
    assert.equal(readEffectiveConfig(ctx).contextRetirement, false);
    for (const content of [
      '{"piHerdsman":{"autoActivateManager":"false"}}',
      '{"piHerdsman":{"defaultLeadExecution":"flexible"}}',
      '{"piHerdsman":{"allowAgentCwdOverride":true}}',
      '{"piHerdsman":{"projectsDirectory":"~/Other"}}',
      '{"piHerdsman":{"chiefGitBootstrapWithoutConfirmation":true}}',
      '{"piHerdsman":{"managerGitManagementEnabled":true}}',
      '{"piHerdsman":{"managerGitManagementOverrides":{"/repo-a":true}}}',
      '{"piHerdsman":{"managerGitManagementEnabled":"full"}}',
      '{"piHerdsman":{"managerGitPushPreapprovedRepos":["/repo-a"]}}',
      "{",
    ]) {
      realFs.writeFileSync(`${cwd}/.pi/settings.json`, content);
      assert.throws(() => readProjectOverrides(ctx), /settings|boolean|unsupported/);
    }
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("project overrides update one trusted preference and preserve Pi settings", () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-project-write-"));
  const path = join(cwd, ".pi", "settings.json");
  const ctx = { cwd, isProjectTrusted: () => true } as never;
  try {
    updateConfig("autoActivateManager", true);
    updateProjectOverride(ctx, "autoActivateManager", false);
    updateProjectOverride(ctx, "contextRetirement", true);
    assert.deepEqual(JSON.parse(realFs.readFileSync(path, "utf8")), {
      piHerdsman: { autoActivateManager: false, contextRetirement: true },
    });
    assert.equal(readEffectiveConfig(ctx).autoActivateManager, false);
    assert.equal(realFs.statSync(path).isFile(), true);
    realFs.accessSync(path, realFs.constants.R_OK | realFs.constants.W_OK);
    if (process.platform !== "win32") {
      assert.equal(realFs.statSync(path).mode & 0o777, 0o600);
    }

    realFs.writeFileSync(
      path,
      JSON.stringify({
        theme: "dark",
        piHerdsman: { autoActivateManager: false },
      }),
    );
    realFs.chmodSync(path, 0o640);
    updateProjectOverride(ctx, "contextRetirement", false);
    assert.deepEqual(JSON.parse(realFs.readFileSync(path, "utf8")), {
      theme: "dark",
      piHerdsman: { autoActivateManager: false, contextRetirement: false },
    });
    assert.equal(realFs.statSync(path).isFile(), true);
    realFs.accessSync(path, realFs.constants.R_OK | realFs.constants.W_OK);
    if (process.platform !== "win32") {
      assert.equal(realFs.statSync(path).mode & 0o777, 0o640);
    }

    updateProjectOverride(ctx, "autoActivateManager", undefined);
    assert.deepEqual(JSON.parse(realFs.readFileSync(path, "utf8")), {
      theme: "dark",
      piHerdsman: { contextRetirement: false },
    });
    updateProjectOverride(ctx, "contextRetirement", undefined);
    assert.deepEqual(JSON.parse(realFs.readFileSync(path, "utf8")), {
      theme: "dark",
    });
    assert.equal(readEffectiveConfig(ctx).autoActivateManager, true);
    assert.equal(readEffectiveConfig(ctx).contextRetirement, true);
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("project overrides coexist with Pi SettingsManager project updates", async () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-pi-settings-"));
  const path = join(cwd, ".pi", "settings.json");
  const ctx = { cwd, isProjectTrusted: () => true } as never;
  try {
    const settings = SettingsManager.create(cwd, testAgentDir);

    settings.setProjectExtensionPaths(["./example-extension"]);
    await settings.flush();
    updateProjectOverride(ctx, "autoActivateManager", false);

    settings.setProjectPackages(["npm:example-package"]);
    await settings.flush();

    assert.deepEqual(JSON.parse(realFs.readFileSync(path, "utf8")), {
      extensions: ["./example-extension"],
      packages: ["npm:example-package"],
      piHerdsman: { autoActivateManager: false },
    });
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("inheriting on a missing project file does not create it", () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-project-empty-"));
  try {
    updateProjectOverride(
      { cwd, isProjectTrusted: () => true } as never,
      "contextRetirement",
      undefined,
    );
    assert.equal(realFs.existsSync(join(cwd, ".pi")), false);
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("project writes enforce trust and reject invalid data without changing bytes", () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-project-invalid-"));
  const path = join(cwd, ".pi", "settings.json");
  realFs.mkdirSync(dirname(path), { recursive: true });
  const ctx = { cwd, isProjectTrusted: () => true } as never;
  try {
    for (const content of [
      "{",
      '{"piHerdsman":{"other":true}}',
      '{"piHerdsman":{"autoActivateManager":"false"}}',
    ]) {
      realFs.writeFileSync(path, content);
      assert.throws(() => updateProjectOverride(ctx, "autoActivateManager", true));
      assert.equal(realFs.readFileSync(path, "utf8"), content);
    }
    const original = realFs.readFileSync(path, "utf8");
    assert.throws(
      () =>
        updateProjectOverride(
          { cwd, isProjectTrusted: () => false } as never,
          "autoActivateManager",
          true,
        ),
      /untrusted/,
    );
    assert.throws(() => updateProjectOverride(ctx, "unknown" as never, true), /key/);
    assert.throws(
      () => updateProjectOverride(ctx, "autoActivateManager", "true" as never),
      /value/,
    );
    assert.equal(realFs.readFileSync(path, "utf8"), original);
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("project writes reject symlink targets and fail safely on lock contention", () => {
  const cwd = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-project-safe-"));
  const path = join(cwd, ".pi", "settings.json");
  realFs.mkdirSync(dirname(path), { recursive: true });
  const ctx = { cwd, isProjectTrusted: () => true } as never;
  try {
    const target = join(cwd, "target.json");
    realFs.writeFileSync(target, '{"other":1}');
    realFs.symlinkSync(target, path);
    assert.throws(() => updateProjectOverride(ctx, "contextRetirement", true));
    assert.equal(realFs.readFileSync(target, "utf8"), '{"other":1}');
    realFs.unlinkSync(path);

    realFs.writeFileSync(path, "{}");
    const release = lockSync(path, { realpath: false });
    try {
      assert.throws(
        () => updateProjectOverride(ctx, "contextRetirement", true),
        (error: NodeJS.ErrnoException) => error.code === "ELOCKED",
      );
    } finally {
      release();
    }
    assert.equal(realFs.readFileSync(path, "utf8"), "{}");
  } finally {
    realFs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("invalid values, malformed JSON, non-object roots, and unknown keys fail clearly", () => {
  realFs.mkdirSync(herdsmanDataRoot(), { recursive: true });
  for (const [content, message] of [
    ['{"spawnPlacement":"invalid"}', "spawnPlacement"],
    ['{"defaultLeadExecution":"invalid"}', "defaultLeadExecution"],
    [`{"inlineAttachmentLimitBytes":${MIN_BYTE_LIMIT - 1}}`, "inlineAttachmentLimitBytes"],
    [`{"mailboxPayloadLimitBytes":${MAX_BYTE_LIMIT + 1}}`, "mailboxPayloadLimitBytes"],
    [`{"mailboxPayloadLimitBytes":${MIN_BYTE_LIMIT + 0.5}}`, "mailboxPayloadLimitBytes"],
    ['{"contextRetirement":"false"}', "contextRetirement"],
    ['{"autoActivateManager":"true"}', "autoActivateManager"],
    ['{"managerGitBootstrapWithoutConfirmation":1}', "managerGitBootstrapWithoutConfirmation"],
    ['{"chiefGitBootstrapWithoutConfirmation":1}', "chiefGitBootstrapWithoutConfirmation"],
    ["{", "Invalid Pi Herdsman config JSON"],
    ["[]", "root must be an object"],
    ['{"typo":true}', "unknown field typo"],
  ] as const) {
    realFs.writeFileSync(herdsmanConfigPath(), content);
    assert.throws(() => readConfig(), new RegExp(message));
  }
  assert.equal(validByteLimit(MIN_BYTE_LIMIT), true);
  assert.equal(validByteLimit(MAX_BYTE_LIMIT), true);
  assert.equal(validByteLimit(MIN_BYTE_LIMIT + 0.5), false);
  realFs.writeFileSync(herdsmanConfigPath(), "{}");
  assert.throws(
    () => updateConfig("defaultLeadExecution", "invalid" as never),
    /defaultLeadExecution/,
  );
  for (const key of [
    "managerGitBootstrapWithoutConfirmation",
    "chiefGitBootstrapWithoutConfirmation",
  ] as const) {
    assert.throws(() => updateConfig(key, "yes" as never), new RegExp(key));
  }
});

test("updates preserve configured keys, reset one key, and delete the final config", () => {
  updateConfig("spawnPlacement", "tab");
  updateConfig("defaultLeadExecution", "orchestrate");
  updateConfig("contextRetirement", false);
  updateConfig("autoActivateManager", true);
  updateConfig("managerGitBootstrapWithoutConfirmation", true);
  assert.equal(readConfig().chiefGitBootstrapWithoutConfirmation, false);
  updateConfig("chiefGitBootstrapWithoutConfirmation", true);
  updateConfig("mailboxPayloadLimitBytes", 64 * 1024);
  assert.deepEqual(JSON.parse(realFs.readFileSync(herdsmanConfigPath(), "utf8")), {
    spawnPlacement: "tab",
    defaultLeadExecution: "orchestrate",
    contextRetirement: false,
    autoActivateManager: true,
    managerGitBootstrapWithoutConfirmation: true,
    chiefGitBootstrapWithoutConfirmation: true,
    mailboxPayloadLimitBytes: 64 * 1024,
  });
  assert.equal(readConfig().spawnPlacement, "tab");
  assert.equal(readConfig().defaultLeadExecution, "orchestrate");
  assert.equal(readConfig().contextRetirement, false);
  assert.equal(readConfig().autoActivateManager, true);
  assert.equal(readConfig().managerGitBootstrapWithoutConfirmation, true);
  updateConfig("chiefGitBootstrapWithoutConfirmation", undefined);
  assert.equal(readConfig().chiefGitBootstrapWithoutConfirmation, false);
  assert.equal(readConfig().managerGitBootstrapWithoutConfirmation, true);
  updateConfig("managerGitBootstrapWithoutConfirmation", undefined);
  updateConfig("spawnPlacement", undefined);
  updateConfig("defaultLeadExecution", undefined);
  assert.deepEqual(JSON.parse(realFs.readFileSync(herdsmanConfigPath(), "utf8")), {
    contextRetirement: false,
    autoActivateManager: true,
    mailboxPayloadLimitBytes: 64 * 1024,
  });
  updateConfig("mailboxPayloadLimitBytes", undefined);
  updateConfig("contextRetirement", undefined);
  updateConfig("autoActivateManager", undefined);
  assert.equal(realFs.existsSync(herdsmanConfigPath()), false);
  assert.deepEqual(readConfig(), DEFAULT_CONFIG);
});

test("a read racing with final reset treats ENOENT as absent", () => {
  updateConfig("spawnPlacement", "tab");
  deleteBeforeRead = true;
  assert.deepEqual(readConfig(), DEFAULT_CONFIG);
});

test("failed atomic replacement preserves the old config and cleans its temporary file", () => {
  updateConfig("spawnPlacement", "tab");
  const before = realFs.readFileSync(herdsmanConfigPath(), "utf8");
  failConfigRename = true;
  assert.throws(
    () => updateConfig("inlineAttachmentLimitBytes", 64 * 1024),
    /injected config rename failure/,
  );
  assert.equal(realFs.readFileSync(herdsmanConfigPath(), "utf8"), before);
  assert.deepEqual(
    realFs.readdirSync(herdsmanDataRoot()).filter((entry) => entry.startsWith(".config.json.")),
    [],
  );
});

test("config temporary cleanup preserves primary errors and reports standalone failures", () => {
  const cleanup = Object.assign(new Error("injected unlink failure"), {
    code: "EIO",
  });
  try {
    configUnlinkError = cleanup;
    failConfigRename = true;
    assert.throws(() => updateConfig("spawnPlacement", "tab"), /injected config rename failure/);
    assert.throws(
      () => updateConfig("spawnPlacement", "tab"),
      (error) => error === cleanup,
    );
    configUnlinkError = Object.assign(new Error("missing"), { code: "ENOENT" });
    assert.doesNotThrow(() => updateConfig("spawnPlacement", "split"));
  } finally {
    configUnlinkError = undefined;
    for (const entry of realFs.readdirSync(herdsmanDataRoot())) {
      if (entry.startsWith(".config.json.") && entry.endsWith(".tmp"))
        realFs.unlinkSync(join(herdsmanDataRoot(), entry));
    }
  }
});

test("config updates honor the shared process lock", () => {
  const release = claimProcessLock(`${herdsmanConfigPath()}.lock`, {
    name: "Pi Herdsman config update",
  });
  try {
    assert.throws(
      () => updateConfig("spawnPlacement", "split"),
      /Pi Herdsman config update is in progress/,
    );
  } finally {
    release();
  }
});

test("private repository preferences are shared without dirtying linked worktrees", () => {
  const root = realFs.mkdtempSync(join(tmpdir(), "pi-herdsman-private-config-"));
  const cwd = join(root, "primary");
  const linked = join(root, "linked");
  const clone = join(root, "clone");
  const git = (path: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd: path,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git(root, "init", "-q", "-b", "main", cwd);
    realFs.mkdirSync(join(cwd, ".pi"));
    const projectPath = join(cwd, ".pi", "settings.json");
    const shared = '{"piHerdsman":{"autoActivateManager":false},"theme":"dark"}\n';
    realFs.writeFileSync(projectPath, shared);
    git(cwd, "add", ".pi/settings.json");
    git(
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "initial",
    );
    git(cwd, "worktree", "add", "-qb", "topic", linked);
    realFs.writeFileSync(
      join(linked, ".pi", "settings.json"),
      '{"piHerdsman":{"autoActivateManager":true}}\n',
    );
    git(linked, "add", ".pi/settings.json");
    git(
      linked,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "project override",
    );
    git(root, "clone", "-q", cwd, clone);
    const ctx = { cwd, isProjectTrusted: () => true };
    const other = { ...ctx, cwd: linked };
    const repository = readPrivateRepositoryOverrides(ctx)!;
    assert.equal(repository.root, readPrivateRepositoryOverrides(other)?.root);
    assert.deepEqual(repository.overrides, {});
    updatePrivateRepositoryOverride(ctx, "autoActivateManager", true, repository.root);
    updatePrivateRepositoryOverride(other, "contextRetirement", false, repository.root);
    assert.deepEqual(readPrivateRepositoryOverrides(ctx)?.overrides, {
      autoActivateManager: true,
      contextRetirement: false,
    });
    assert.equal(readEffectiveConfig(ctx).autoActivateManager, true);
    assert.equal(readEffectiveConfig(other).contextRetirement, false);
    assert.equal(readEffectiveConfig({ ...ctx, cwd: clone }).autoActivateManager, false);
    assert.equal(
      readPrivateRepositoryOverrides({ ...ctx, isProjectTrusted: () => false }),
      undefined,
    );
    assert.equal(readPrivateRepositoryOverrides({ ...ctx, cwd: root }), undefined);
    assert.equal(git(cwd, "status", "--porcelain"), "");
    assert.equal(git(linked, "status", "--porcelain"), "");
    assert.equal(realFs.readFileSync(projectPath, "utf8"), shared);
    assert.throws(
      () =>
        updatePrivateRepositoryOverride(
          { ...ctx, cwd: clone },
          "autoActivateManager",
          true,
          repository.root,
        ),
      /changed/,
    );
    assert.throws(
      () =>
        updatePrivateRepositoryOverride(
          { ...ctx, isProjectTrusted: () => false },
          "autoActivateManager",
          true,
          repository.root,
        ),
      /changed/,
    );
    assert.throws(
      () =>
        updatePrivateRepositoryOverride(
          ctx,
          "managerGitManagementEnabled" as never,
          true,
          repository.root,
        ),
      /key/,
    );
    updatePrivateRepositoryOverride(ctx, "autoActivateManager", undefined, repository.root);
    assert.equal(readEffectiveConfig(ctx).autoActivateManager, false);
    assert.equal(readEffectiveConfig(other).autoActivateManager, true);
    updatePrivateRepositoryOverride(other, "contextRetirement", undefined, repository.root);
    const privatePath = join(repository.root, "config.json");
    assert.equal(realFs.existsSync(privatePath), false);
    realFs.writeFileSync(privatePath, '{"managerGitManagementEnabled":"full"}');
    assert.throws(() => readEffectiveConfig(ctx), /unsupported piHerdsman field/);
    assert.throws(
      () => updatePrivateRepositoryOverride(ctx, "contextRetirement", false, repository.root),
      /unsupported piHerdsman field/,
    );
    assert.equal(
      realFs.readFileSync(privatePath, "utf8"),
      '{"managerGitManagementEnabled":"full"}',
    );
    assert.equal(git(cwd, "status", "--porcelain"), "");
    assert.equal(git(linked, "status", "--porcelain"), "");
  } finally {
    realFs.rmSync(root, { recursive: true, force: true });
  }
});
