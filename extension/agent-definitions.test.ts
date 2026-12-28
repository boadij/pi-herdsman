import { strict as assert } from "node:assert";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  agentDefinitionDelegationEnabled,
  agentDefinitionMetadata,
  agentDefinitionEnabled,
  agentLaunchArgs,
  configuredModel,
  configuredToolPolicy,
  AGENT_COORDINATION_TOOLS,
  discoverAgent,
  discoverAgentDefinitions,
  inspectAgentDefinition,
  inspectDefinitionInventory,
  expandDefinitionBodyFragments,
  expandDefinitionBodyFragmentsWithSources,
  selectedAgentContextFiles,
  contextAgentDefinitions,
  resolveDefinition,
  inspectDefinition,
  discoverRoleDefinitions,
  inspectCoordinatorDirectories,
  definitionEditTargets,
  readDefinitionEditSnapshot,
  sharedEditTargets,
  sharedEditLineage,
  readSharedEditSnapshot,
  patchSharedSetting,
  prepareSharedEdit,
  commitSharedEdit,
  sourceEditOptions,
  sourceEditTemplate,
  readSourceEditSnapshot,
  prepareSourceEdit,
  commitSourceEdit,
  NEW_SHARED_CONTENT,
  FLEXIBLE_LEAD_DEFINITION_NAME,
  ORCHESTRATOR_LEAD_DEFINITION_NAME,
  MANAGED_LEAD_DEFINITION_NAME,
  MANAGER_DEFINITION_NAME,
  CHIEF_DEFINITION_NAME,
  expandAgentBodyFiles,
  mergeFrontmatter,
  projectAgentDefinition,
  resolveChildModel,
  resolveLaunchThinking,
  toolPolicyAllowsName,
  updateAgentOverride,
  validateAgentDefinitionReferences,
  writePrivatePromptSnapshots,
  type AgentDefinition,
  type Frontmatter,
} from "./agent-definitions.ts";
import { registerSkillLoader } from "./skill-loader.ts";
import { herdsmanTempRoot } from "./storage.ts";

function discoverRoleDefinition(name: string, options?: Parameters<typeof resolveDefinition>[2]) {
  return resolveDefinition(
    name === "manager" ? "manager" : name === "chief" ? "chief" : "lead",
    name,
    options,
  );
}

function withPiAgentDir<T>(agentDir: string, callback: () => T): T {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return callback();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}

function discoverAgentDefinitionsWithContents(content: string) {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-invalid-agent-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  writeFileSync(join(agents, "custom.md"), content);
  return withPiAgentDir(root, () => discoverAgentDefinitions());
}

function assertPosixMode(path: string, expected: number): void {
  const actual = statSync(path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(actual, expected);
}

test("parses scalar frontmatter fields and applies defaults", () => {
  const definition = discoverAgentDefinitionsWithContents(
    "---\nname: custom\ninheritSkills: false\n---\n\nPrompt\n",
  ).find(({ name }) => name === "custom")!;
  assert.deepEqual(definition.frontmatter, {
    name: "custom",
    inheritSkills: false,
    enabled: true,
  });
  assert.equal(definition.body, "Prompt");
  assert.deepEqual(
    discoverAgentDefinitionsWithContents("---\nname: custom\nenabled: false\n---\nPrompt").find(
      ({ name }) => name === "custom",
    )?.frontmatter,
    { name: "custom", enabled: false },
  );
  assert.throws(
    () => discoverAgentDefinitionsWithContents("---\nname: custom\ninheritSkills: yes\n---"),
    /custom\.md agent custom field inheritSkills: must be a boolean/,
  );
  for (const value of ["yes", '"false"', "1", "null", "[]", "{}"]) {
    assert.throws(
      () => discoverAgentDefinitionsWithContents(`---\nname: custom\nenabled: ${value}\n---`),
      /custom\.md agent custom field enabled: must be a boolean/,
    );
  }
});

test("parses native YAML capability arrays and rejects unsupported fields", () => {
  const definition = discoverAgentDefinitionsWithContents(`\uFEFF---
name: custom
tools: ["read", " grep "]
excludeTools: []
skills:
  - "./skills/local.md"
extensions:
  - "./extensions/local.ts"
agents:
  [
    "scout",
    "reviewer",
  ]
---
Prompt`).find(({ name }) => name === "custom")!;
  assert.deepEqual(definition.frontmatter, {
    name: "custom",
    tools: ["read", " grep "],
    excludeTools: [],
    skills: ["./skills/local.md"],
    extensions: ["./extensions/local.ts"],
    agents: ["scout", "reviewer"],
    enabled: true,
  });
  assert.throws(
    () => discoverAgentDefinitionsWithContents('---\nname: custom\nsubagents: ["scout"]\n---'),
    /is not a supported agent-definition field/,
  );
});

test("tool modifiers are validated while plain entries remain valid", () => {
  const definition = discoverAgentDefinitionsWithContents(
    '---\nname: custom\ntools: ["+codemode", "-bash"]\n---',
  ).find(({ name }) => name === "custom")!;
  assert.deepEqual(definition.frontmatter.tools, ["+codemode", "-bash"]);
  for (const tools of [["+ "], ["-"], ["+*"]])
    assert.throws(
      () =>
        discoverAgentDefinitionsWithContents(
          `---\nname: custom\ntools: [${tools.map((tool) => JSON.stringify(tool)).join(", ")}]\n---`,
        ),
      /modifiers require/,
    );
});

test("reports malformed YAML with the source definition path", () => {
  assert.throws(
    () => discoverAgentDefinitionsWithContents("---\nname: custom\nskills: [\n---"),
    /custom\.md:/,
  );
});

test("requires a YAML mapping as the frontmatter root", () => {
  assert.throws(
    () => discoverAgentDefinitionsWithContents("---\n- foo\n- bar\n---"),
    /custom\.md: frontmatter must be a YAML mapping/,
  );
});

test("preserves opaque permission mappings", () => {
  const definition = discoverAgentDefinitionsWithContents(
    `---
name: custom
permission:
  "*": deny
  read: allow
  bash:
    "*": deny
    "git status": allow
---
`,
  ).find(({ name }) => name === "custom")!;
  assert.deepEqual(definition.frontmatter.permission, {
    "*": "deny",
    read: "allow",
    bash: { "*": "deny", "git status": "allow" },
  });
});

test("resolves whole-line body file references from their definition", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-body-files-"));
  const agents = join(root, "agents");
  const prompts = join(root, "prompts");
  mkdirSync(agents);
  const definitionPath = join(agents, "custom.md");
  const absolutePath = join(root, "absolute.md");
  mkdirSync(prompts);
  writeFileSync(join(prompts, "one.md"), "one");
  writeFileSync(
    definitionPath,
    `---\nname: custom\n---\nBefore\n@../prompts/one.md\n@./custom.md\n@~/prompts/home.md\n@${absolutePath}\nAfter\n@example`,
  );
  const definition = withPiAgentDir(root, () => discoverAgent("custom"));
  assert.equal(
    definition.body,
    `Before\n@${join(prompts, "one.md")}\n@${join(agents, "custom.md")}\n@${join(homedir(), "prompts", "home.md")}\n@${absolutePath}\nAfter\n@example`,
  );
});

test(
  "resolves native Windows body file reference forms",
  { skip: process.platform !== "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "pi-herdsman-windows-body-files-"));
    const agents = join(root, "agents");
    const prompts = join(root, "prompts");
    mkdirSync(agents);
    mkdirSync(prompts);
    const definitionPath = join(agents, "custom.md");
    writeFileSync(join(prompts, "one.md"), "one");
    writeFileSync(
      definitionPath,
      `---\nname: custom\n---\nBefore\n@..\\prompts\\one.md\n@.\\custom.md\n@~\\prompts\\home.md\n@C:\\work\\prompt.md\n@\\rooted\\prompt.md\n@\\\\server\\share\\prompt.md\nAfter\n@example`,
    );
    const definition = withPiAgentDir(root, () => discoverAgent("custom"));
    assert.equal(
      definition.body,
      `Before\n@${join(prompts, "one.md")}\n@${join(agents, "custom.md")}\n@${join(homedir(), "prompts", "home.md")}\n@C:\\work\\prompt.md\n@\\rooted\\prompt.md\n@\\\\server\\share\\prompt.md\nAfter\n@example`,
    );
  },
);

test("normalizes home-relative references in project and global definitions", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-project-agents-"));
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-global-agents-"));
  const projectAgentDir = join(project, ".pi", "agents");
  const globalAgents = join(global, "agents");
  mkdirSync(projectAgentDir, { recursive: true });
  mkdirSync(globalAgents);
  writeFileSync(join(projectAgentDir, "project.md"), "---\nname: project\n---\n@~/project.md");
  writeFileSync(join(globalAgents, "global.md"), "---\nname: global\n---\n@~/global.md");

  const definitions = withPiAgentDir(global, () =>
    discoverAgentDefinitions({ projectRoot: project }),
  );
  assert.equal(
    definitions.find(({ name }) => name === "project")?.body,
    `@${join(homedir(), "project.md")}`,
  );
  assert.equal(
    definitions.find(({ name }) => name === "global")?.body,
    `@${join(homedir(), "global.md")}`,
  );
});

test("leaves unsupported home and shell-looking references unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-body-reference-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  writeFileSync(
    join(agents, "custom.md"),
    "---\nname: custom\n---\n@~user/file\n@$HOME/file\n@${HOME}/file\ninline @~/file",
  );

  assert.equal(
    withPiAgentDir(root, () => discoverAgent("custom")).body,
    "@~user/file\n@$HOME/file\n@${HOME}/file\ninline @~/file",
  );
});

test("array modifiers compose in order, preserve replacement, and retain relative tools", () => {
  assert.deepEqual(
    mergeFrontmatter(
      {
        name: "sample",
        tools: ["read", "bash"],
        skills: ["one", "two"],
        extensions: ["a"],
        agents: ["scout"],
      },
      {
        name: "sample",
        tools: ["+codemode", "-bash"],
        skills: ["+three", "-one"],
        extensions: ["-missing", "+b"],
        agents: ["-scout", "+reviewer"],
      },
    ),
    {
      name: "sample",
      tools: ["read", "codemode"],
      skills: ["two", "three"],
      extensions: ["a", "b"],
      agents: ["reviewer"],
    },
  );
  assert.deepEqual(
    mergeFrontmatter(
      { name: "sample", skills: ["one", "two"] },
      { name: "sample", skills: ["replacement", "+extra"] },
    ).skills,
    ["replacement", "extra"],
  );
  assert.deepEqual(
    mergeFrontmatter({ name: "sample" }, { name: "sample", tools: ["read", "+write"] }).tools,
    ["read", "write"],
  );
  assert.deepEqual(
    mergeFrontmatter({ name: "sample" }, { name: "sample", tools: ["read,+bash"] }).tools,
    ["read", "bash"],
  );
  assert.deepEqual(
    mergeFrontmatter(
      { name: "sample", tools: ["read", "write"] },
      { name: "sample", tools: ["read,-write"] },
    ).tools,
    ["read"],
  );
  assert.deepEqual(
    mergeFrontmatter(
      { name: "sample", tools: ["+codemode", "-bash"] },
      { name: "sample", tools: ["+write"] },
    ).tools,
    ["+codemode", "-bash", "+write"],
  );
  assert.deepEqual(
    mergeFrontmatter(
      { name: "sample", tools: ["+codemode", "-bash"] },
      { name: "sample", tools: ["read", "+write"] },
    ).tools,
    ["read", "write"],
  );
  assert.throws(
    () =>
      mergeFrontmatter(
        { name: "flexible-lead" },
        { name: "flexible-lead", agents: ["+scout"] },
        "lead",
      ),
    /require an explicit agents allowlist/,
  );
});

test("validates raw modifiers and explicit Agent duplicates before composition", () => {
  assert.throws(
    () =>
      mergeFrontmatter(
        { name: "sample", skills: ["inherited"] },
        { name: "sample", skills: ["-"] },
      ),
    /field skills: modifiers require a non-empty name/,
  );
  assert.throws(
    () =>
      mergeFrontmatter(
        { name: "sample", agents: ["inherited"] },
        { name: "sample", agents: ["scout", "scout", "+reviewer"] },
      ),
    /field agents: must be an array with unique explicit names/,
  );
});

test("standalone resource and delegation modifiers resolve from empty defaults", () => {
  const definition = discoverAgentDefinitionsWithContents(`---
name: standalone-modifiers
skills: ["+/skills/review/SKILL.md"]
extensions: ["+/extensions/review.ts"]
agents: ["+scout", "+scout"]
---
`).find(({ name }) => name === "standalone-modifiers")!;
  assert.deepEqual(definition.frontmatter.skills, ["/skills/review/SKILL.md"]);
  assert.deepEqual(definition.frontmatter.extensions, ["/extensions/review.ts"]);
  assert.deepEqual(definition.frontmatter.agents, ["scout"]);
});

test("merges scalars, arrays, and false values", () => {
  assert.deepEqual(
    mergeFrontmatter(
      {
        name: "agent",
        model: "base/model",
        noTools: true,
        tools: ["read"],
        skills: ["base"],
      },
      {
        name: "agent",
        model: "override/model",
        noTools: false,
        tools: [],
        skills: ["override"],
      },
    ),
    {
      name: "agent",
      model: "override/model",
      noTools: false,
      tools: [],
      skills: ["override"],
    },
  );
});

test("rejects malformed capability fields", () => {
  for (const [field, value, message] of [
    ["tools", '"read"', /must be an array/],
    ["skills", '["ok", 1]', /must be an array/],
    ["extensions", '[""]', /must be an array/],
    ["systemPromptFiles", '["prompt.md"]', /is not a supported agent-definition field/],
    ["tools", '["   "]', /must be an array/],
    ["agents", '"scout"', /must be an array/],
    ["agents", '["scout", 1]', /must be an array/],
    ["agents", '["   "]', /must be an array/],
    ["agents", '["scout", "scout"]', /must be an array with unique explicit names/],
    ["noTools", '"true"', /must be a boolean/],
    ["noBuiltinTools", "yes", /must be a boolean/],
    ["noSkills", "1", /must be a boolean/],
    ["noExtensions", '"false"', /must be a boolean/],
    ["enabled", '"false"', /must be a boolean/],
    ["enabled", "yes", /must be a boolean/],
    ["enabled", "1", /must be a boolean/],
    ["enabled", "null", /must be a boolean/],
    ["permission", "allow", /must be a mapping/],
    ["inheritGlobalContext", '"false"', /must be a boolean/],
    ["inheritGlobalContext", "1", /must be a boolean/],
    ["inheritGlobalContext", "yes", /must be a boolean/],
    ["inheritAncestorContext", '"false"', /must be a boolean/],
    ["inheritAncestorContext", "1", /must be a boolean/],
    ["inheritAncestorContext", "yes", /must be a boolean/],
  ] as const)
    assert.throws(
      () => discoverAgentDefinitionsWithContents(`---\nname: custom\n${field}: ${value}\n---`),
      message,
    );
  for (const [field, value, message] of [
    ["model", "[]", /model.*must be a non-empty string/],
    ["model", "false", /model.*must be a non-empty string/],
    ["thinking", "1", /thinking.*must be one of/],
    ["systemPromptMode", "false", /systemPromptMode.*must be append or replace/],
    ["bodyMode", "merge", /bodyMode.*must be append or replace/],
    ["agents", "[\n  scout,\n  scout,\n]", /must be an array with unique explicit names/],
  ] as const)
    assert.throws(
      () => discoverAgentDefinitionsWithContents(`---\nname: custom\n${field}: ${value}\n---\n`),
      message,
    );
});

test("selects global, ancestor, and worktree context independently in native order", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-context-"));
  const agentDir = join(root, "custom-agent-dir");
  const project = join(root, "project");
  const cwd = join(project, "nested");
  mkdirSync(agentDir);
  mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q", project], { cwd: root });
  const global = join(agentDir, "AGENTS.md");
  const ancestor = join(root, "AGENTS.md");
  const outer = join(project, "AGENTS.md");
  const inner = join(cwd, "AGENTS.md");
  for (const [path, content] of [
    [global, "Global"],
    [ancestor, "Ancestor"],
    [outer, "Project"],
    [inner, "Inner"],
  ])
    writeFileSync(path, content);

  const contexts = [global, ancestor, outer, inner].map((path) => ({
    path,
    content: path,
  }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const launch = (name: string, frontmatter: Record<string, string | boolean>) =>
      agentLaunchArgs(
        {
          category: "agent",
          name,
          path: "/agent.md",
          frontmatter,
          body: "Prompt",
        },
        {
          bodyPromptPath: "/prompt",
          cwd,
          loadProjectContextFiles: () => contexts,
        },
      );
    const noContext = ["--no-context-files"];
    const append = (path: string) => ["--append-system-prompt", path];
    const noSkills = ["--no-skills"];
    const select = (frontmatter: Record<string, string | boolean>) =>
      selectedAgentContextFiles(
        {
          category: "agent" as const,
          name: "agent",
          path: "/agent.md",
          frontmatter,
          body: "",
        },
        cwd,
        () => contexts,
      ).map(({ path }) => path);

    assert.deepEqual(
      select({
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }),
      [outer, inner],
    );
    assert.deepEqual(
      select({
        inheritGlobalContext: true,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }),
      [global, outer, inner],
    );
    assert.deepEqual(
      select({
        inheritGlobalContext: false,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      }),
      [ancestor, outer, inner],
    );
    assert.deepEqual(
      select({
        inheritGlobalContext: false,
        inheritAncestorContext: true,
        inheritProjectContext: false,
      }),
      [ancestor],
    );
    assert.deepEqual(
      select({
        inheritGlobalContext: false,
        inheritProjectContext: true,
      }),
      [ancestor, outer, inner],
    );
    assert.deepEqual(
      select({
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: false,
      }),
      [],
    );
    assert.deepEqual(
      launch("agent", {
        inheritGlobalContext: true,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }).filter((arg) => arg === "--no-context-files"),
      ["--no-context-files"],
    );
    assert.equal(
      launch("agent", {
        inheritGlobalContext: true,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      }).includes("--no-context-files"),
      false,
    );
    assert.equal(
      launch("agent", {
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: false,
      }).filter((arg) => arg === "--append-system-prompt").length,
      1,
    );
    assert.deepEqual(launch("delegate", {}), ["--append-system-prompt", "/prompt", ...noSkills]);
    assert.deepEqual(
      launch("agent", {
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }).slice(1, 7),
      ["/prompt", ...noContext, ...append(outer), ...append(inner)],
    );
    assert.deepEqual(
      launch("agent", {
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: false,
      }).slice(1, 2),
      ["/prompt"],
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test(
  "uses cwd-relative Git boundary despite an aliased absolute Git spelling",
  { skip: process.platform === "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "pi-herdsman-context-alias-"));
    const repo = join(root, "repo");
    const cwd = join(repo, "nested");
    const fakeBin = join(root, "bin");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(fakeBin);
    execFileSync("git", ["init", "-q", repo]);
    const calls = join(root, "git-calls");
    const absoluteAlias = join(repo, "..", "repo");
    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$*" in
  "rev-parse --show-cdup") printf '..\\n' ;;
  "rev-parse --show-toplevel") printf '${absoluteAlias}\\n' ;;
  *) exit 24 ;;
esac
`,
    );
    chmodSync(fakeGit, 0o755);

    const ancestor = join(root, "AGENTS.md");
    const project = join(repo, "AGENTS.md");
    const local = join(cwd, "AGENTS.md");
    for (const path of [ancestor, project, local]) writeFileSync(path, path);
    const previousPath = process.env.PATH;
    process.env.PATH = fakeBin;
    try {
      const selected = selectedAgentContextFiles(
        {
          category: "agent" as const,
          name: "alias-test",
          path: "/agent.md",
          frontmatter: {
            inheritGlobalContext: false,
            inheritAncestorContext: false,
            inheritProjectContext: true,
          },
          body: "",
        },
        cwd,
        () => [
          { path: ancestor, content: "ancestor" },
          { path: project, content: "project" },
          { path: local, content: "local" },
        ],
      ).map(({ path }) => path);

      assert.deepEqual(selected, [project, local]);
      assert.equal(readFileSync(calls, "utf8"), "rev-parse --show-cdup\n");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  },
);

test("classifies linked-worktree and non-Git context boundaries", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-context-worktree-"));
  const primary = join(root, "primary");
  const linked = join(root, "linked");
  const cwd = join(linked, "nested");
  const global = join(root, "agent-dir");
  mkdirSync(primary, { recursive: true });
  mkdirSync(global);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: primary });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: primary });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], {
    cwd: primary,
  });
  writeFileSync(join(primary, "tracked"), "base");
  execFileSync("git", ["add", "tracked"], { cwd: primary });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: primary });
  execFileSync("git", ["worktree", "add", "-q", "-b", "linked", linked], {
    cwd: primary,
  });
  mkdirSync(cwd);
  const ancestor = join(root, "AGENTS.md");
  const primaryContext = join(primary, "AGENTS.md");
  const linkedContext = join(linked, "AGENTS.md");
  const nestedContext = join(cwd, "AGENTS.md");
  const globalContext = join(global, "AGENTS.md");
  for (const path of [ancestor, primaryContext, linkedContext, nestedContext, globalContext])
    writeFileSync(path, path);

  const discovered = [globalContext, ancestor, primaryContext, linkedContext, nestedContext].map(
    (path) => ({ path, content: path }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = global;
  try {
    const definition = (frontmatter: Frontmatter): AgentDefinition => ({
      category: "agent" as const,
      name: "linked-test",
      path: "/agent.md",
      frontmatter,
      body: "",
    });
    const load = (frontmatter: Frontmatter) =>
      selectedAgentContextFiles(definition(frontmatter), cwd, () => discovered).map(
        ({ path }) => path,
      );
    assert.deepEqual(
      load({
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }),
      [linkedContext, nestedContext],
    );
    assert.deepEqual(
      load({
        inheritGlobalContext: false,
        inheritAncestorContext: true,
        inheritProjectContext: false,
      }),
      [ancestor, primaryContext],
    );
    const linkedLaunchArgs = agentLaunchArgs(
      definition({
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      }),
      {
        cwd,
        bodyPromptPath: "/prompt",
        loadProjectContextFiles: () => discovered,
      },
    );
    assert.deepEqual(
      linkedLaunchArgs.flatMap((argument, index) =>
        argument === "--append-system-prompt" ? [linkedLaunchArgs[index + 1]] : [],
      ),
      [linkedContext, nestedContext],
    );

    const nonGit = join(root, "non-git");
    const nonGitCwd = join(nonGit, "nested");
    mkdirSync(nonGitCwd, { recursive: true });
    const parentContext = join(nonGit, "AGENTS.md");
    const localContext = join(nonGitCwd, "AGENTS.md");
    writeFileSync(parentContext, "parent");
    writeFileSync(localContext, "local");
    const projectOnly = definition({
      inheritGlobalContext: false,
      inheritAncestorContext: false,
      inheritProjectContext: true,
    });
    const nonGitContexts = [
      { path: parentContext, content: "parent" },
      { path: localContext, content: "local" },
    ];
    assert.deepEqual(
      selectedAgentContextFiles(projectOnly, nonGitCwd, () => nonGitContexts).map(
        ({ path }) => path,
      ),
      [localContext],
    );

    const unavailablePath = join(root, "no-git-executable");
    mkdirSync(unavailablePath);
    const previousPath = process.env.PATH;
    process.env.PATH = unavailablePath;
    try {
      assert.deepEqual(
        selectedAgentContextFiles(projectOnly, cwd, () => [
          { path: ancestor, content: "ancestor" },
          { path: linkedContext, content: "linked" },
          { path: nestedContext, content: "nested" },
        ]).map(({ path }) => path),
        [nestedContext],
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test(
  "surfaces unexpected Git worktree lookup failures",
  { skip: process.platform === "win32" },
  () => {
    const root = mkdtempSync(join(tmpdir(), "pi-herdsman-context-git-failure-"));
    const repo = join(root, "repo");
    const fakeBin = join(root, "bin");
    mkdirSync(repo);
    mkdirSync(fakeBin);
    const fakeGit = join(fakeBin, "git");
    writeFileSync(fakeGit, "#!/bin/sh\nprintf 'simulated git failure\\n' >&2\nexit 23\n");
    chmodSync(fakeGit, 0o755);
    execFileSync("git", ["init", "-q", repo]);
    const context = join(repo, "AGENTS.md");
    writeFileSync(context, "project");
    const previousPath = process.env.PATH;
    process.env.PATH = fakeBin;
    try {
      assert.throws(
        () =>
          selectedAgentContextFiles(
            {
              category: "agent" as const,
              name: "failure-test",
              path: "/agent.md",
              frontmatter: {
                inheritGlobalContext: false,
                inheritAncestorContext: false,
                inheritProjectContext: true,
              },
              body: "",
            },
            repo,
            () => [{ path: context, content: "project" }],
          ),
        /Cannot resolve context worktree.*simulated git failure/u,
      );
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  },
);

test("classifies symlinked context directories by their canonical targets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-context-symlink-"));
  const repo = join(root, "repo");
  const cwd = join(repo, "nested");
  const outside = join(root, "outside");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outside);
  execFileSync("git", ["init", "-q", repo]);
  const inRepoAlias = join(repo, "inside-alias");
  const outsideAlias = join(repo, "outside-alias");
  try {
    symlinkSync(cwd, inRepoAlias, "dir");
    symlinkSync(outside, outsideAlias, "dir");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
      t.skip(`directory symlinks are unavailable: ${code}`);
      return;
    }
    throw error;
  }
  const insideContext = join(inRepoAlias, "AGENTS.md");
  const outsideContext = join(outsideAlias, "AGENTS.md");
  writeFileSync(join(cwd, "AGENTS.md"), "inside");
  writeFileSync(join(outside, "AGENTS.md"), "outside");
  const selected = selectedAgentContextFiles(
    {
      category: "agent" as const,
      name: "symlink-test",
      path: "/agent.md",
      frontmatter: {
        inheritGlobalContext: false,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      },
      body: "",
    },
    cwd,
    () => [
      { path: outsideContext, content: "outside" },
      { path: insideContext, content: "inside" },
    ],
  );
  assert.deepEqual(
    selected.map(({ path }) => path),
    [insideContext],
  );
});

test("managed launches retain the generic active-agent interoperability marker", () => {
  const args = agentLaunchArgs(
    {
      category: "agent" as const,
      name: "reviewer",
      path: "/agent.md",
      frontmatter: {},
      body: "",
    },
    { managedAgent: true },
  );
  assert.ok(args.includes('<active_agent name="reviewer"/>'));
});

test("reserves the layered managed Lead definition outside the Agent roster", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-managed-lead-project-"));
  const projectAgents = join(project, ".pi", "coordinators", "leads");
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-managed-lead-global-"));
  const globalAgents = join(global, "coordinators", "leads");
  mkdirSync(projectAgents, { recursive: true });
  mkdirSync(globalAgents, { recursive: true });

  const bundled = withPiAgentDir(global, () =>
    discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME),
  );
  assert.equal(bundled.name, "managed-lead");
  assert.deepEqual(bundled.frontmatter.tools, ["codemode"]);
  assert.equal(bundled.frontmatter.noSkills, true);
  const requiredTools = [
    ...AGENT_COORDINATION_TOOLS,
    "message_manager",
    "list_peers",
    "message_peer",
  ];
  const launchArgs = agentLaunchArgs(bundled, {
    requiredTools,
    bodyPromptPath: "/prompt",
  });
  assert.equal(launchArgs.includes("--no-tools"), false);
  assert.equal(launchArgs.includes("--no-skills"), true);
  assert.deepEqual(launchArgs[launchArgs.indexOf("--tools") + 1]?.split(","), [
    "codemode",
    ...requiredTools,
    "load_skill",
    "mcp__",
  ]);
  assert.equal(launchArgs[launchArgs.indexOf("--exclude-tools") + 1], "mcp__");
  assert.deepEqual(bundled.frontmatter.extensions, ["builtin:codemode"]);
  assert.equal(launchArgs[launchArgs.indexOf("--extension") + 1], "builtin:codemode");
  assert.equal(bundled.frontmatter.systemPromptMode, "append");
  assert.equal(bundled.frontmatter.inheritProjectContext, true);
  assert.equal(bundled.frontmatter.inheritGlobalContext, false);
  assert.equal(bundled.frontmatter.inheritAncestorContext, false);
  assert.ok(launchArgs.includes("--no-context-files"));
  assert.equal(bundled.frontmatter.enabled, undefined);
  assert.match(bundled.body, /Delegate bounded project execution/);
  assert.equal(
    withPiAgentDir(global, () =>
      discoverAgentDefinitions().some(({ name }) => name === "managed-lead"),
    ),
    false,
  );
  assert.throws(
    () => withPiAgentDir(global, () => discoverAgent("managed-lead")),
    /agent managed-lead not found/,
  );

  const projectPath = join(projectAgents, "managed-lead.md");
  const globalPath = join(globalAgents, "managed-lead.md");
  writeFileSync(
    projectPath,
    '---\nname: managed-lead\ntools: ["read", "grep"]\nbodyMode: append\n---\nProject policy',
  );
  writeFileSync(
    globalPath,
    "---\nname: managed-lead\nthinking: high\nbodyMode: append\n---\nGlobal policy",
  );
  const effective = withPiAgentDir(global, () =>
    discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME, {
      projectRoot: project,
    }),
  );
  assert.deepEqual(effective.frontmatter.tools, ["read", "grep"]);
  assert.equal(effective.frontmatter.thinking, "high");
  assert.equal(effective.body, `${bundled.body}\n\nGlobal policy\n\nProject policy`);
  assert.equal(effective.projectSource, projectPath);
  assert.equal(effective.overrideSource, globalPath);

  writeFileSync(globalPath, "---\nname: managed-lead\nbodyMode: replace\n---\nCustom strategy");
  writeFileSync(projectPath, "---\nname: managed-lead\nbodyMode: replace\n---\nProject strategy");
  const replaced = withPiAgentDir(global, () =>
    discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME, {
      projectRoot: project,
    }),
  );
  assert.equal(replaced.body, "Project strategy");
  assert.equal(replaced.frontmatter.systemPromptMode, "append");

  writeFileSync(projectPath, "---\nname: managed-lead\nenabled: false\n---");
  writeFileSync(globalPath, "---\nname: managed-lead\nthinking: high\n---");
  assert.throws(
    () =>
      withPiAgentDir(global, () =>
        discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME, {
          projectRoot: project,
        }),
      ),
    new RegExp(projectPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );

  mkdirSync(join(global, "agents"), { recursive: true });
  writeFileSync(join(global, "agents", "bad.md"), '---\nname: bad\nagents: ["managed-lead"]\n---');
  assert.throws(
    () => withPiAgentDir(global, () => discoverAgentDefinitions()),
    /agent bad references missing agent definition managed-lead/,
  );
  unlinkSync(join(global, "agents", "bad.md"));

  for (const [field, value] of [
    ["enabled", "false"],
    ["permission", '{ "*": "deny" }'],
  ] as const) {
    writeFileSync(globalPath, `---\nname: managed-lead\n${field}: ${value}\n---`);
    assert.throws(
      () => withPiAgentDir(global, () => discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME)),
      new RegExp(`managed Lead field ${field}: is not supported`),
    );
  }
  writeFileSync(globalPath, "---\nname: managed-lead\nsystemPromptMode: replace\n---");
  assert.throws(
    () => withPiAgentDir(global, () => discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME)),
    new RegExp(
      `${globalPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} managed Lead field systemPromptMode: must be append`,
    ),
  );
});

test("reserves independent runtime role profiles with narrow fields", () => {
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-lead-profiles-"));
  const agents = join(global, "coordinators", "leads");
  mkdirSync(agents, { recursive: true });
  const names = withPiAgentDir(global, () => discoverRoleDefinitions().map(({ name }) => name));
  assert.deepEqual(names, [
    FLEXIBLE_LEAD_DEFINITION_NAME,
    MANAGED_LEAD_DEFINITION_NAME,
    ORCHESTRATOR_LEAD_DEFINITION_NAME,
    MANAGER_DEFINITION_NAME,
    CHIEF_DEFINITION_NAME,
  ]);
  for (const name of ["manager", "chief"] as const)
    assert.doesNotMatch(
      withPiAgentDir(global, () => discoverRoleDefinition(name).body),
      /^## (?:Manager|Chief) role$/m,
    );
  assert.equal(
    withPiAgentDir(global, () =>
      discoverAgentDefinitions().some(({ name }) => names.includes(name as any)),
    ),
    false,
  );
  const [flexible, , orchestrator] = withPiAgentDir(global, () => discoverRoleDefinitions());
  assert.deepEqual(flexible!.frontmatter.tools, ["+codemode"]);
  assert.deepEqual(orchestrator!.frontmatter.tools, ["codemode"]);
  writeFileSync(
    join(agents, "orchestrator-lead.md"),
    "---\nname: orchestrator-lead\nbodyMode: replace\n---\nCustom strategy",
  );
  const replaced = withPiAgentDir(global, () =>
    discoverRoleDefinition(ORCHESTRATOR_LEAD_DEFINITION_NAME),
  );
  assert.equal(replaced.body, "Custom strategy");
  assert.deepEqual(replaced.frontmatter.tools, orchestrator!.frontmatter.tools);
  assert.deepEqual(
    withPiAgentDir(global, () => discoverRoleDefinition("manager").frontmatter.tools),
    ["codemode"],
  );
  assert.deepEqual(
    withPiAgentDir(global, () => discoverRoleDefinition("chief").frontmatter.tools),
    ["codemode"],
  );
  const managerBody = withPiAgentDir(global, () =>
    discoverRoleDefinition("manager").body.replaceAll(/\s+/g, " "),
  );
  assert.match(
    managerBody,
    /required outcome and let the Lead use its effective tools and eligible Agents/,
  );
  assert.match(managerBody, /An explicit human restriction on delegation takes precedence/);
  assert.match(
    managerBody,
    /requested deliverable from final acceptance of remaining requirements/,
  );
  assert.match(managerBody, /Report incomplete verification explicitly/);
  const managed = withPiAgentDir(global, () =>
    discoverRoleDefinition(MANAGED_LEAD_DEFINITION_NAME),
  );
  assert.match(
    managed.body,
    /Treat review findings as evidence, not automatic implementation requests/,
  );
  assert.match(managed.body, /Preserve required\s+security and correctness verification/);
  assert.match(managed.body, /a clean review may end the cycle/);
  assert.match(managed.body, /Repeat review when remaining risks or changes justify it/);
  for (const definition of [orchestrator!, managed]) {
    assert.match(definition.body, /non-overlapping execution scopes/);
    assert.match(definition.body, /independent assignments in parallel/);
    assert.match(definition.body, /dependent\s+assignments only after their prerequisites resolve/);
  }
  for (const [field, value] of [
    ["model", '"provider/model"'],
    ["thinking", '"low"'],
    ["systemPromptMode", '"append"'],
    ["noTools", "false"],
    ["extensions", '["custom"]'],
    ["skills", '["custom"]'],
    ["inheritGlobalContext", "false"],
  ]) {
    writeFileSync(
      join(agents, "orchestrator-lead.md"),
      `---\nname: orchestrator-lead\n${field}: ${value}\n---\n`,
    );
    assert.throws(
      () => withPiAgentDir(global, () => discoverRoleDefinitions()),
      new RegExp(`orchestrator-lead field ${field}: is not supported`),
    );
  }
});

test("Manager and Chief overlays use reserved runtime-profile scope", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-role-project-"));
  const projectAgents = join(project, ".pi", "coordinators");
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-role-global-"));
  const globalAgents = join(global, "coordinators");
  mkdirSync(join(projectAgents, "managers"), { recursive: true });
  mkdirSync(join(globalAgents, "managers"), { recursive: true });
  const managerProject = join(projectAgents, "managers", "manager.md");
  const managerGlobal = join(globalAgents, "managers", "manager.md");
  const chiefGlobal = join(globalAgents, "chief.md");
  writeFileSync(
    managerProject,
    "---\nname: manager\nbodyMode: append\n---\nProject manager guidance",
  );
  writeFileSync(
    managerGlobal,
    "---\nname: manager\nbodyMode: append\n---\nGlobal manager guidance",
  );
  writeFileSync(chiefGlobal, "---\nname: chief\nbodyMode: append\n---\nGlobal chief guidance");
  const manager = withPiAgentDir(global, () =>
    discoverRoleDefinition("manager", { projectRoot: project }),
  );
  assert.deepEqual(manager.frontmatter.tools, ["codemode"]);
  assert.match(manager.body, /Project manager guidance/);
  assert.match(manager.body, /Global manager guidance/);
  const chief = withPiAgentDir(global, () => discoverRoleDefinition("chief"));
  assert.match(chief.body, /Global chief guidance/);
  writeFileSync(
    managerProject,
    "---\nname: manager\nbodyMode: replace\n---\nCustom Manager strategy",
  );
  unlinkSync(managerGlobal);
  writeFileSync(chiefGlobal, "---\nname: chief\nbodyMode: replace\n---\nCustom Chief strategy");
  const replacedManager = withPiAgentDir(global, () =>
    discoverRoleDefinition("manager", { projectRoot: project }),
  );
  const replacedChief = withPiAgentDir(global, () => discoverRoleDefinition("chief"));
  assert.equal(replacedManager.body, "Custom Manager strategy");
  assert.equal(replacedChief.body, "Custom Chief strategy");
  assert.deepEqual(replacedManager.frontmatter.tools, ["codemode"]);
  assert.deepEqual(replacedChief.frontmatter.tools, ["codemode"]);
  writeFileSync(join(projectAgents, "chief.md"), "---\nname: chief\n---\nProject chief guidance");
  assert.throws(
    () => withPiAgentDir(global, () => discoverRoleDefinition("chief", { projectRoot: project })),
    /chief definition: project overrides are not supported; configure chief globally instead/,
  );
  for (const name of ["manager", "chief"] as const)
    for (const field of ["model", "thinking", "systemPromptMode", "skills"]) {
      writeFileSync(
        join(globalAgents, ...(name === "manager" ? ["managers"] : []), `${name}.md`),
        `---\nname: ${name}\n${field}: ${field === "skills" || field === "agents" ? '["scout"]' : field === "systemPromptMode" ? '"append"' : '"low"'}\n---\n`,
      );
      if (name === "manager")
        assert.doesNotThrow(() => withPiAgentDir(global, () => discoverRoleDefinition(name)));
      else
        assert.throws(
          () => withPiAgentDir(global, () => discoverRoleDefinition(name)),
          new RegExp(`${name} field ${field}: is not supported`),
        );
    }
});

test("role agent allowlists validate effective targets", () => {
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-supervisor-agents-"));
  const agents = join(global, "coordinators");
  mkdirSync(join(agents, "managers"), { recursive: true });
  writeFileSync(
    join(agents, "managers", "manager.md"),
    "---\nname: manager\nagents: [scout, disabled-helper]\n---\n",
  );
  writeFileSync(join(agents, "chief.md"), "---\nname: chief\nagents: [reviewer]\n---\n");
  mkdirSync(join(global, "agents"), { recursive: true });
  writeFileSync(
    join(global, "agents", "disabled-helper.md"),
    "---\nname: disabled-helper\nenabled: false\n---\n",
  );

  withPiAgentDir(global, () => {
    for (const name of ["flexible-lead", "orchestrator-lead", "managed-lead"] as const) {
      mkdirSync(join(agents, "leads"), { recursive: true });
      const path = join(agents, "leads", `${name}.md`);
      for (const targets of ["[]", "[scout]"]) {
        writeFileSync(path, `---\nname: ${name}\nagents: ${targets}\n---\n`);
        assert.deepEqual(
          discoverRoleDefinition(name).frontmatter.agents,
          targets === "[]" ? [] : ["scout"],
        );
      }
      writeFileSync(path, `---\nname: ${name}\nagents: [missing]\n---\n`);
      assert.throws(
        () => discoverRoleDefinition(name),
        /references missing agent definition missing/,
      );
      assert.deepEqual(discoverRoleDefinition("chief").frontmatter.agents, ["reviewer"]);
      unlinkSync(path);
    }
    assert.deepEqual(discoverRoleDefinition("manager").frontmatter.agents, [
      "scout",
      "disabled-helper",
    ]);
    assert.deepEqual(discoverRoleDefinition("chief").frontmatter.agents, ["reviewer"]);

    writeFileSync(
      join(agents, "managers", "manager.md"),
      "---\nname: manager\nagents: [missing]\n---\n",
    );
    assert.throws(
      () => discoverRoleDefinition("manager"),
      /agent manager references missing agent definition missing/,
    );
    writeFileSync(
      join(agents, "managers", "manager.md"),
      "---\nname: manager\nagents: [chief]\n---\n",
    );
    assert.throws(
      () => discoverRoleDefinition("manager"),
      /agent manager references reserved agent definition chief/,
    );
    writeFileSync(
      join(agents, "leads", "orchestrator-lead.md"),
      "---\nname: orchestrator-lead\nagents: [scout]\n---\n",
    );
    assert.deepEqual(discoverRoleDefinition("orchestrator-lead").frontmatter.agents, ["scout"]);
    assert.throws(() => discoverRoleDefinition("manager"), /reserved agent definition chief/);
  });
});

test("execution-only Coordinator resolution defers only Agent references", () => {
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-deferred-refs-"));
  const path = join(global, "coordinators", "leads", "flexible-lead.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "---\nname: flexible-lead\ntools: [read]\nagents: [missing]\n---\n");
  withPiAgentDir(global, () => {
    assert.throws(
      () => resolveDefinition("lead", "flexible-lead"),
      /references missing agent definition missing/u,
    );
    const execution = resolveDefinition("lead", "flexible-lead", {
      validateAgentReferences: false,
    });
    assert.deepEqual(execution.frontmatter.tools, ["read"]);
    assert.deepEqual(execution.frontmatter.agents, ["missing"]);

    writeFileSync(path, "---\nname: flexible-lead\ntools: [read]\nagents: [42]\n---\n");
    assert.throws(
      () =>
        resolveDefinition("lead", "flexible-lead", {
          validateAgentReferences: false,
        }),
      /field agents:/u,
      "deferring external references does not skip structural validation",
    );
  });
  rmSync(global, { recursive: true, force: true });
});

test("supervisor allowlists use effective overlays and layered Agent targets", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-supervisor-project-"));
  const projectAgents = join(project, ".pi", "coordinators");
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-supervisor-global-"));
  const globalAgents = join(global, "coordinators");
  mkdirSync(join(projectAgents, "managers"), { recursive: true });
  mkdirSync(join(globalAgents, "managers"), { recursive: true });
  const projectManagerPath = join(projectAgents, "managers", "manager.md");
  writeFileSync(projectManagerPath, "---\nname: manager\nagents: [missing-project-target]\n---\n");
  writeFileSync(
    join(globalAgents, "managers", "manager.md"),
    "---\nname: manager\nagents: [project-helper]\n---\n",
  );
  writeFileSync(
    join(globalAgents, "chief.md"),
    "---\nname: chief\nagents: [project-helper]\n---\n",
  );
  const projectHelperPath = join(project, ".pi", "agents", "project-helper.md");
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  writeFileSync(projectHelperPath, "---\nname: project-helper\n---\nProject helper");

  withPiAgentDir(global, () => {
    assert.throws(
      () => discoverRoleDefinition("manager", { projectRoot: project }),
      /references missing agent definition missing-project-target/,
    );
    writeFileSync(projectManagerPath, "---\nname: manager\nagents: [project-helper]\n---\n");
    const manager = discoverRoleDefinition("manager", { projectRoot: project });
    const chief = discoverRoleDefinition("chief", { projectRoot: project });
    assert.deepEqual(manager.frontmatter.agents, ["project-helper"]);
    assert.deepEqual(chief.frontmatter.agents, ["project-helper"]);
    const helper = discoverAgentDefinitions({ projectRoot: project }).find(
      ({ name }) => name === "project-helper",
    );
    assert.equal(helper?.projectSource, projectHelperPath);
  });
});

test("bundled definitions carry portable capabilities and role contracts", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-bundled-prompts-"));
  const definitions = withPiAgentDir(root, () => discoverAgentDefinitions());
  const expectedTools = new Map([
    ["implementer", ["read", "bash", "powershell", "edit", "write", "codemode"]],
    [
      "researcher",
      [
        "read",
        "ls",
        "find",
        "grep",
        "web_enable",
        "web_search",
        "fetch_content",
        "get_search_content",
        "source_check",
        "codemode",
      ],
    ],
    ["reviewer", ["read", "ls", "find", "grep", "codemode"]],
    ["scout", ["read", "ls", "find", "grep", "codemode"]],
    ["generalist", ["read", "bash", "powershell", "edit", "write", "codemode"]],
    ["ship", ["read", "bash", "powershell", "codemode"]],
    ["validator", ["read", "bash", "powershell", "codemode"]],
  ]);
  assert.deepEqual(
    definitions.map(({ name }) => name),
    [...expectedTools.keys()].sort(),
  );
  for (const definition of definitions) {
    assert.equal(definition.frontmatter.systemPromptMode, "append");
    assert.equal(definition.frontmatter.inheritGlobalContext, false);
    assert.equal(definition.frontmatter.inheritAncestorContext, false);
    assert.equal(definition.frontmatter.inheritProjectContext, true);
    assert.notEqual(definition.body.trim(), "");
    const launchArgs = agentLaunchArgs(definition, {
      bodyPromptPath: "/tmp/bundled-agent-prompt.md",
    });
    assert.ok(launchArgs.includes("--append-system-prompt"));
    assert.equal(launchArgs.includes("--system-prompt"), false);
    assert.equal(definition.frontmatter.enabled, true);
    assert.equal(definition.frontmatter.model, undefined);
    assert.equal(definition.frontmatter.thinking, undefined);
    assert.ok(
      typeof definition.frontmatter.description === "string" &&
        definition.frontmatter.description.trim(),
    );
    assert.equal(
      agentDefinitionMetadata(definition).description,
      definition.frontmatter.description,
    );
    assert.deepEqual(definition.frontmatter.tools, expectedTools.get(definition.name));
    assert.deepEqual(definition.frontmatter.skills, []);
    if (definition.name === "researcher") {
      assert.equal(definition.frontmatter.noExtensions, true);
      assert.deepEqual(definition.frontmatter.extensions, [
        "builtin:codemode",
        "npm:pi-web-access",
      ]);
    } else {
      assert.deepEqual(definition.frontmatter.extensions, ["builtin:codemode"]);
      if (definition.name === "ship") {
        assert.equal(definition.frontmatter.noExtensions, true);
        assert.deepEqual(definition.frontmatter.agents ?? [], []);
      }
    }
    assert.doesNotMatch(
      readFileSync(definition.path, "utf8"),
      /(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)[^/\\\s]+/,
    );
  }
});

test("project release-drafter opts into native Code Mode without discovery", () => {
  const global = mkdtempSync(join(tmpdir(), "herdr-release-drafter-global-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "herdr-release-drafter-project-"));
  try {
    const path = join(projectRoot, ".pi", "agents", "release-drafter.md");
    mkdirSync(join(projectRoot, ".pi", "agents"), { recursive: true });
    const tracked = resolve(import.meta.dirname, "../.pi/agents/release-drafter.md");
    writeFileSync(path, readFileSync(tracked));
    const definition = withPiAgentDir(global, () =>
      discoverAgent("release-drafter", { projectRoot }),
    );
    assert.equal(definition.projectSource, path);
    assert.deepEqual(definition.frontmatter.tools, ["read", "bash", "codemode"]);
    assert.deepEqual(definition.frontmatter.extensions, ["builtin:codemode"]);
    assert.equal(definition.frontmatter.noExtensions, true);
    assert.deepEqual(definition.frontmatter.agents, []);
  } finally {
    rmSync(global, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test("enforces read-only managed launch policies and reviewer leaf projection", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-audit-policy-"));
  const expected = new Map([
    [
      "scout",
      [
        "read",
        "ls",
        "find",
        "grep",
        "codemode",
        "await_owner",
        "notify_owner",
        "read_evidence",
        "attach_handoff",
      ],
    ],
    [
      "researcher",
      [
        "read",
        "ls",
        "find",
        "grep",
        "web_enable",
        "web_search",
        "fetch_content",
        "get_search_content",
        "source_check",
        "codemode",
        "await_owner",
        "notify_owner",
        "read_evidence",
        "attach_handoff",
      ],
    ],
    [
      "reviewer",
      [
        "read",
        "ls",
        "find",
        "grep",
        "codemode",
        ...AGENT_COORDINATION_TOOLS,
        "await_owner",
        "notify_owner",
        "read_evidence",
        "attach_handoff",
      ],
    ],
  ]);
  const forbidden = ["bash", "powershell", "edit", "write"];

  withPiAgentDir(root, () => {
    for (const [name, tools] of expected) {
      const definition = projectAgentDefinition(discoverAgent(name), "delegating");
      const args = agentLaunchArgs(definition, {
        bodyPromptPath: "/tmp/prompt.txt",
        cwd: process.cwd(),
        managedAgent: true,
      });
      const toolsIndex = args.indexOf("--tools");
      assert.notEqual(toolsIndex, -1);
      assert.deepEqual(args[toolsIndex + 1].split(","), [...tools, "load_skill", "mcp__"]);
      const launchedTools = args.flatMap((arg) => arg.split(","));
      for (const tool of forbidden) assert.equal(launchedTools.includes(tool), false);
      assert.equal(args.includes("--no-extensions"), true);
      assert.deepEqual(
        args.flatMap((arg, index) => (arg === "--extension" ? [args[index + 1]] : [])),
        name === "researcher" ? ["builtin:codemode", "npm:pi-web-access"] : ["builtin:codemode"],
      );
    }

    const reviewer = projectAgentDefinition(discoverAgent("reviewer"), "leaf");
    const args = agentLaunchArgs(reviewer, {
      bodyPromptPath: "/tmp/prompt.txt",
      cwd: process.cwd(),
      managedAgent: true,
    });
    const toolsIndex = args.indexOf("--tools");
    assert.deepEqual(args[toolsIndex + 1].split(","), [
      "read",
      "ls",
      "find",
      "grep",
      "codemode",
      "await_owner",
      "notify_owner",
      "read_evidence",
      "attach_handoff",
      "load_skill",
      "mcp__",
    ]);
    assert.equal(args.flatMap((arg) => arg.split(",")).includes("agent"), false);
  });
});

test("does not bundle the operator-local MCP runner", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-mcp-runner-agent-"));
  assert.throws(
    () => withPiAgentDir(root, () => discoverAgent("mcp-runner")),
    /agent mcp-runner not found/,
  );
});

test("discovers project definitions and gives project overlays final precedence", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-project-agents-"));
  const projectAgentDir = join(root, ".pi", "agents");
  mkdirSync(projectAgentDir, { recursive: true });
  writeFileSync(
    join(projectAgentDir, "project.md"),
    "---\nname: project-only\nmodel: project-model\n---\nProject policy",
  );
  const globalRoot = mkdtempSync(join(tmpdir(), "pi-herdsman-project-global-"));
  const globalAgents = join(globalRoot, "agents");
  mkdirSync(globalAgents);
  writeFileSync(
    join(globalAgents, "project.md"),
    "---\nname: project-only\nmodel: global-model\n---\nGlobal policy",
  );
  const definition = withPiAgentDir(globalRoot, () =>
    discoverAgent("project-only", { projectRoot: root }),
  );
  assert.equal(definition.frontmatter.model, "project-model");
  assert.equal(definition.projectSource, join(projectAgentDir, "project.md"));
  assert.equal(definition.overrideSource, join(globalAgents, "project.md"));
  assert.equal(definition.body, "Project policy");
});

test("follows symlinked definitions so dotfile-managed overlays apply", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-symlink-agents-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  const target = join(root, "scout-disabled.md");
  writeFileSync(target, "---\nname: scout\nenabled: false\n---\n");
  symlinkSync(target, join(agents, "scout.md"));
  withPiAgentDir(root, () => {
    const scout = discoverAgent("scout");
    assert.equal(agentDefinitionEnabled(scout), false);
    assert.equal(scout.overrideSource, join(agents, "scout.md"));
    symlinkSync(join(root, "missing.md"), join(agents, "broken.md"));
    assert.throws(() => discoverAgentDefinitions(), /ENOENT.*broken\.md/);
  });
});

test("project discovery tolerates a missing directory and rejects a file", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-project-root-"));
  withPiAgentDir(root, () => {
    assert.deepEqual(
      discoverAgentDefinitions({ projectRoot: root }).some((d) => d.projectSource),
      false,
    );
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "agents"), "not a directory");
    assert.throws(
      () => discoverAgentDefinitions({ projectRoot: root }),
      /definition directory is not a directory/,
    );
  });
});

test("project trust launch flags preserve approval, denial, and omission", () => {
  const agent = {
    category: "agent" as const,
    name: "test",
    path: "test",
    frontmatter: {},
    body: "",
  };
  const trustFlags = (args: string[]) =>
    args.filter((arg) => arg === "--approve" || arg === "--no-approve");
  assert.deepEqual(trustFlags(agentLaunchArgs(agent, {})), []);
  assert.deepEqual(trustFlags(agentLaunchArgs(agent, { approveProject: true })), ["--approve"]);
  assert.deepEqual(trustFlags(agentLaunchArgs(agent, { approveProject: false })), ["--no-approve"]);
});

test("preserves role-required tools through native allowlists and exclusions", () => {
  const definition = {
    category: "agent" as const,
    name: "managed-role",
    path: "/managed-role.md",
    frontmatter: {
      tools: ["read"],
      excludeTools: ["message_manager", "write"],
    },
    body: "",
  };
  const args = agentLaunchArgs(definition, {
    requiredTools: ["message_manager", "list_peers"],
  });
  const tools = args.indexOf("--tools");
  assert.deepEqual(args[tools + 1].split(","), [
    "read",
    "message_manager",
    "list_peers",
    "load_skill",
    "mcp__",
  ]);
  const excluded = args.indexOf("--exclude-tools");
  assert.equal(args[excluded + 1], "write,mcp__");

  const closed = agentLaunchArgs(
    {
      ...definition,
      frontmatter: { noTools: true, tools: [] },
    },
    { requiredTools: ["message_manager"] },
  );
  assert.equal(closed.includes("--no-tools"), true);
  const required = closed.indexOf("--tools");
  assert.equal(closed[required + 1], "message_manager,load_skill,mcp__");
});

test("shared settings follow scope before specificity without creating identities", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, ".pi");
  const global = join(root, "global");
  const options = { projectRoot: root };
  const put = (path: string, fields: string, body = "") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "---\n" + fields + "\n---\n" + body);
  };
  withPiAgentDir(global, () => {
    const roster = discoverAgentDefinitions().map(({ name }) => name);
    put(join(global, "_shared.md"), "thinking: low\nenabled: false", "@./discarded.txt");
    const shared = join(global, "agents", "_shared.md");
    put(shared, "tools: []", "Cite sources\n@./policy.txt");
    writeFileSync(join(dirname(shared), "policy.txt"), "Policy");
    assert.deepEqual(
      discoverAgentDefinitions().map(({ name }) => name),
      roster,
    );
    const auditor = join(project, "agents", "custom.md");
    put(auditor, "name: auditor\ntools: [+read]", "Check permissions");
    put(join(project, "agents", "scout.md"), "name: scout", "Scout only");
    const inspection = inspectAgentDefinition("auditor", options);
    assert.deepEqual(
      inspection.bodyFragments.map(({ path }) => path),
      [shared, auditor],
    );
    assert.equal(
      expandAgentBodyFiles(inspection.definition.body, [], "test"),
      "Cite sources\nPolicy\n\nCheck permissions",
    );
    assert.deepEqual(inspection.definition.frontmatter.tools, ["read"]);
    assert.equal(discoverAgent("scout", options).body, "Scout only");
    put(auditor, "name: auditor\nbodyMode: append");
    assert.throws(() => discoverAgent("auditor", options), /bodyMode.*only valid/u);
    put(auditor, "name: auditor");

    const managers = join(global, "coordinators", "managers");
    put(join(global, "coordinators", "_shared.md"), "bodyMode: replace", "Coordinate");
    put(join(managers, "_shared.md"), "bodyMode: append", "Manage");
    put(join(managers, "manager.md"), "name: manager\nthinking: high");
    put(join(managers, "broken.md"), "name: broken\nunknown: true");
    put(join(project, "_shared.md"), "thinking: medium", "Project");
    const globalManager = resolveDefinition("manager", "manager");
    assert.equal(globalManager.frontmatter.thinking, "high");
    assert.equal(globalManager.body, "Coordinate\n\nManage");
    const manager = inspectDefinition("manager", "manager", options);
    assert.equal(manager.definition.frontmatter.thinking, "medium");
    assert.equal(manager.definition.body, "Project");
    assert.ok(manager.layers.find((layer) => layer.audience === "all")?.skipped?.enabled);
    assert.deepEqual(
      manager.layers.map((layer) => layer.audience),
      [undefined, "all", "coordinators", "managers", undefined, "all"],
    );
    put(join(project, "coordinators", "managers", "other.md"), "name: manager\nthinking: max");
    assert.equal(resolveDefinition("manager", "manager", options).frontmatter.thinking, "max");
    assert.equal(resolveDefinition("chief", "chief", options).body, "Coordinate");
    const flexible = inspectDefinition("lead", FLEXIBLE_LEAD_DEFINITION_NAME, options);
    assert.ok(flexible.layers.at(-1)?.skipped?.thinking);
    assert.equal(flexible.definition.frontmatter.thinking, undefined);
    const reviewer = discoverAgent("reviewer", options);
    assert.equal(reviewer.projectSharedSource, true);
    assert.equal(reviewer.projectSource, undefined);
    assert.equal(reviewer.overrideSource, undefined);
    assert.deepEqual(definitionEditTargets(reviewer), [
      { scope: "global", path: join(global, "agents", "reviewer.md") },
    ]);
  });
});

test("shared validation precedes applicability and preserves recipient constraints", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-validation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "_shared.md");
  withPiAgentDir(root, () => {
    for (const fields of [
      "thinking: bad",
      "unknown: true",
      "skills: [false]",
      "bodyMode: bad",
      "tools: [-load_skill]",
    ]) {
      writeFileSync(path, "---\n" + fields + "\n---");
      assert.throws(() => resolveDefinition("chief", "chief"), /_shared\.md field/u);
    }
    writeFileSync(path, "---\nsystemPromptMode: replace\n---");
    assert.throws(
      () => resolveDefinition("manager", "manager"),
      /_shared\.md.*manager.*systemPromptMode/u,
    );
    writeFileSync(path, "---\nagents: [+scout]\n---");
    assert.throws(
      () => resolveDefinition("lead", FLEXIBLE_LEAD_DEFINITION_NAME),
      /_shared\.md.*flexible-lead.*agents.*allowlist/u,
    );
  });
});

test("reserved shared paths require rename, not a change of identity", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-reserved-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agents = join(root, "agents");
  mkdirSync(join(agents, "nested"), { recursive: true });
  withPiAgentDir(root, () => {
    const reserved = join(agents, "_shared.md");
    const named = "---\nname: _Shared\n---";
    writeFileSync(reserved, named);
    assert.throws(() => discoverAgentDefinitions(), /_shared\.md.*rename/u);
    unlinkSync(reserved);
    writeFileSync(join(agents, "alternate.md"), named);
    const definition = discoverAgent("_Shared");
    assert.throws(
      () =>
        definitionEditTargets({
          ...definition,
          overrideSource: undefined,
          extensionSource: definition.path,
        }),
      /another filename/u,
    );
    writeFileSync(join(agents, "nested", "_SHARED.md"), "---\n---");
    assert.throws(() => discoverAgentDefinitions(), /move shared settings.*_shared\.md/u);
  });
});

test("composes all definition layers with provenance and whole-array replacement", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-layered-project-"));
  const projectAgentDir = join(project, ".pi", "agents");
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-layered-global-"));
  const globalAgents = join(global, "agents");
  mkdirSync(projectAgentDir, { recursive: true });
  mkdirSync(globalAgents);
  const bundled = withPiAgentDir(global, () => discoverAgent("reviewer"));
  const projectPath = join(projectAgentDir, "reviewer.md");
  const globalPath = join(globalAgents, "reviewer.md");
  writeFileSync(globalPath, "---\nname: reviewer\nthinking: high\nbodyMode: replace\n---\n");
  const metadataOnly = withPiAgentDir(global, () => discoverAgent("reviewer"));
  assert.equal(metadataOnly.body, bundled.body);

  writeFileSync(
    projectPath,
    '---\nname: reviewer\nmodel: project/model\nenabled: true\ntools: ["read", "grep"]\npermission: { project: allow }\nbodyMode: append\n---\nProject policy',
  );
  writeFileSync(
    globalPath,
    '---\nname: reviewer\nmodel: global/model\nthinking: high\nenabled: false\ntools: ["bash"]\npermission: { global: deny }\nbodyMode: replace\nsystemPromptMode: append\n---\nGlobal policy',
  );
  const {
    definition: effective,
    layers,
    bodyFragments,
  } = withPiAgentDir(global, () => inspectAgentDefinition("reviewer", { projectRoot: project }));
  assert.deepEqual(
    layers.map(({ scope, bodyAction }) => [scope, bodyAction]),
    [
      ["bundled", "base"],
      ["global", "replace"],
      ["project", "append"],
    ],
  );
  assert.equal(layers[2]?.before?.model, "global/model");
  assert.equal(layers[2]?.after.model, "project/model");
  assert.deepEqual(
    bodyFragments.map(({ body }) => body),
    ["Global policy", "Project policy"],
  );
  assert.equal(effective.frontmatter.bodyMode, undefined);
  assert.equal(effective.frontmatter.systemPromptMode, "append");
  assert.equal(effective.frontmatter.model, "project/model");
  assert.equal(effective.frontmatter.thinking, "high");
  assert.deepEqual(effective.frontmatter.tools, ["read", "grep"]);
  assert.equal(effective.frontmatter.enabled, true);
  assert.deepEqual(effective.frontmatter.permission, { project: "allow" });
  assert.equal(effective.body, "Global policy\n\nProject policy");
  assert.equal(effective.extensionSource, bundled.path);
  assert.equal(effective.projectSource, projectPath);
  assert.equal(effective.overrideSource, globalPath);
});

test("private repository definitions overlay trusted linked worktrees without crossing clones", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-private-repo-"));
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  };
  try {
    const primary = join(root, "primary");
    mkdirSync(primary);
    run(primary, "init", "-b", "main");
    run(primary, "config", "user.name", "Test");
    run(primary, "config", "user.email", "test@example.invalid");
    write(join(primary, "tracked"), "base");
    write(
      join(primary, ".pi", "agents", "reviewer.md"),
      "---\nname: reviewer\nmodel: project/model\nenabled: false\ntools: [read, grep]\nbodyMode: append\n---\nProject body",
    );
    run(primary, "add", "tracked");
    run(primary, "add", ".pi/agents/reviewer.md");
    run(primary, "commit", "-m", "base");
    const linked = join(root, "linked");
    run(primary, "worktree", "add", "-b", "linked", linked);
    const clone = join(root, "clone");
    run(root, "clone", primary, clone);

    const privateRoot = join(
      run(primary, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      "pi-herdsman",
    );
    const global = join(root, "global");
    mkdirSync(global);
    const globalAgents = join(global, "agents");
    const globalRoles = join(global, "coordinators");
    mkdirSync(globalAgents);
    mkdirSync(join(globalRoles, "leads"), { recursive: true });
    const globalReviewer = join(globalAgents, "reviewer.md");
    const privateReviewer = join(privateRoot, "agents", "reviewer.md");
    write(
      globalReviewer,
      "---\nname: reviewer\nmodel: global/model\ntools: [read]\nagents: [private-only]\nbodyMode: append\n---\nGlobal body",
    );
    write(
      privateReviewer,
      "---\nname: reviewer\nmodel: private/model\nenabled: true\ntools: []\nbodyMode: append\n---\nPrivate body",
    );
    const privateOnly = join(privateRoot, "agents", "private-only.md");
    write(privateOnly, "---\nname: private-only\n---\n@./prompt.txt");
    write(join(privateRoot, "agents", "prompt.txt"), "private prompt");
    const privateRole = join(privateRoot, "coordinators", "leads", "managed-lead.md");
    write(
      privateRole,
      "---\nname: managed-lead\nagents: [private-only]\nbodyMode: append\n---\nPrivate role",
    );
    const privateTestLead = join(privateRoot, "coordinators", "leads", "private-test-lead.md");
    write(
      privateTestLead,
      "---\nname: private-test-lead\nthinking: high\n---\nPRIVATE_TEST_LEAD_BODY",
    );

    const worktreeDefinitions = (projectRoot: string) =>
      withPiAgentDir(global, () => discoverAgent("reviewer", { projectRoot }));
    for (const worktree of [primary, linked]) {
      const effective = worktreeDefinitions(worktree);
      assert.equal(effective.frontmatter.model, "private/model");
      assert.equal(effective.frontmatter.enabled, true);
      assert.deepEqual(effective.frontmatter.tools, []);
      assert.deepEqual(effective.frontmatter.agents, ["private-only"]);
      assert.match(effective.body, /Global body\n\nProject body\n\nPrivate body/u);
      assert.equal(effective.privateRepositorySource, privateReviewer);
      const inspection = withPiAgentDir(global, () =>
        inspectAgentDefinition("reviewer", { projectRoot: worktree }),
      );
      assert.deepEqual(
        inspection.layers.map(({ scope }) => scope),
        ["bundled", "global", "project", "private"],
      );
      assert.equal(
        inspection.bodyFragments.map(({ body }) => body).join("\n\n"),
        inspection.definition.body,
      );
      const inventory = withPiAgentDir(global, () => inspectDefinitionInventory(worktree));
      assert.deepEqual(
        inventory.find(
          ({ definition }) => definition.category === "agent" && definition.name === "reviewer",
        ),
        inspection,
      );
      assert.ok(discoverAgent("private-only", { projectRoot: worktree }));
      assert.equal(
        discoverAgent("private-only", { projectRoot: worktree }).body,
        `@${join(privateRoot, "agents", "prompt.txt")}`,
      );
      const role = withPiAgentDir(global, () =>
        discoverRoleDefinition("managed-lead", { projectRoot: worktree }),
      );
      assert.deepEqual(role.frontmatter.agents, ["private-only"]);
      assert.match(role.body, /Private role/u);
      const privateLead = withPiAgentDir(global, () =>
        discoverRoleDefinition("private-test-lead", { projectRoot: worktree }),
      );
      assert.equal(privateLead.privateRepositorySource, privateTestLead);
      assert.equal(privateLead.body, "PRIVATE_TEST_LEAD_BODY");
    }
    write(join(linked, ".pi", "_shared.md"), "---\nthinking: medium\n---");
    write(join(privateRoot, "agents", "_shared.md"), "---\nthinking: low\n---");
    const sharedOnly = withPiAgentDir(global, () =>
      discoverAgent("scout", { projectRoot: linked }),
    );
    assert.equal(sharedOnly.frontmatter.thinking, "low");
    assert.equal(sharedOnly.projectSharedSource, true);
    assert.equal(sharedOnly.privateRepositorySharedSource, true);
    assert.equal(sharedOnly.projectSource, undefined);
    assert.equal(sharedOnly.privateRepositorySource, undefined);
    const cloneGlobal = join(root, "clone-global");
    assert.equal(
      withPiAgentDir(cloneGlobal, () => discoverAgent("scout")).privateRepositorySharedSource,
      undefined,
    );
    mkdirSync(join(cloneGlobal, "agents"), { recursive: true });
    assert.equal(
      withPiAgentDir(cloneGlobal, () => discoverAgent("reviewer", { projectRoot: clone }))
        .privateRepositorySource,
      undefined,
    );
    assert.throws(
      () =>
        withPiAgentDir(global, () =>
          discoverRoleDefinition("private-test-lead", { projectRoot: clone }),
        ),
      /lead definition .* not found/u,
    );
    assert.throws(
      () => withPiAgentDir(global, () => discoverRoleDefinition("private-test-lead")),
      /lead definition .* not found/u,
    );
    assert.equal(
      worktreeDefinitions(primary).extensionSource,
      withPiAgentDir(cloneGlobal, () => discoverAgent("reviewer")).extensionSource,
    );
    assert.throws(() => {
      write(join(privateRoot, "coordinators", "chief.md"), "---\nname: chief\n---\n");
      withPiAgentDir(global, () => discoverRoleDefinitions({ projectRoot: linked }));
    }, /chief definition: private repository overrides are not supported/u);

    const nonGit = mkdtempSync(join(root, "non-git-"));
    withPiAgentDir(cloneGlobal, () =>
      assert.equal(
        discoverAgentDefinitions({ projectRoot: nonGit }).some(
          ({ privateRepositorySource }) => privateRepositorySource,
        ),
        false,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("project body modes, duplicate names, body-file provenance, and child validation use the shared engine", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdsman-project-validation-"));
  const projectAgentDir = join(project, ".pi", "agents");
  const global = mkdtempSync(join(tmpdir(), "pi-herdsman-global-validation-"));
  const globalAgents = join(global, "agents");
  mkdirSync(projectAgentDir, { recursive: true });
  mkdirSync(globalAgents);

  const standalone = join(projectAgentDir, "standalone.md");
  writeFileSync(standalone, "---\nname: standalone\nbodyMode: append\n---\nbody");
  assert.throws(
    () => withPiAgentDir(global, () => discoverAgentDefinitions({ projectRoot: project })),
    new RegExp(`${standalone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*bodyMode`),
  );
  unlinkSync(standalone);

  const projectStandalone = join(projectAgentDir, "global-standalone.md");
  const globalStandalone = join(globalAgents, "global-standalone.md");
  writeFileSync(projectStandalone, "---\nname: global-standalone\n---\nproject");
  writeFileSync(globalStandalone, "---\nname: global-standalone\nbodyMode: append\n---\nglobal");
  assert.throws(
    () => withPiAgentDir(global, () => discoverAgentDefinitions({ projectRoot: project })),
    new RegExp(`${globalStandalone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*bodyMode`),
  );
  unlinkSync(projectStandalone);
  unlinkSync(globalStandalone);

  writeFileSync(join(projectAgentDir, "child.md"), "---\nname: child\n---\nchild");
  writeFileSync(
    join(projectAgentDir, "parent.md"),
    '---\nname: parent\nagents: ["child"]\n---\nparent',
  );
  writeFileSync(
    join(projectAgentDir, "body.md"),
    "---\nname: scout\nbodyMode: append\n---\n@./policy.txt",
  );
  writeFileSync(join(projectAgentDir, "policy.txt"), "project policy");
  writeFileSync(
    join(globalAgents, "body.md"),
    "---\nname: scout\nbodyMode: append\n---\n@./policy.txt",
  );
  writeFileSync(join(globalAgents, "policy.txt"), "global policy");
  const definitions = withPiAgentDir(global, () =>
    discoverAgentDefinitions({ projectRoot: project }),
  );
  const body = definitions.find((definition) => definition.name === "scout")!;
  assert.match(
    body.body,
    new RegExp(join(projectAgentDir, "policy.txt").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  assert.match(
    body.body,
    new RegExp(join(globalAgents, "policy.txt").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  validateAgentDefinitionReferences(
    definitions.find((definition) => definition.name === "parent")!,
    definitions,
  );
  assert.equal(
    definitions.find((definition) => definition.name === "parent")!.projectSource,
    join(projectAgentDir, "parent.md"),
  );

  const duplicate = join(projectAgentDir, "nested");
  mkdirSync(duplicate);
  writeFileSync(join(duplicate, "child.md"), "---\nname: child\n---\nduplicate");
  assert.throws(
    () => discoverAgentDefinitions({ projectRoot: project }),
    /multiple definitions found for agent child/,
  );
});

test("overlays a bundled definition and extends the roster", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-agents-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  const overridePath = join(agents, "implementer.md");
  const override =
    "---\nname: implementer\ndescription: User implementation\nnoTools: true\n---\nUser prompt";
  writeFileSync(overridePath, override);
  writeFileSync(
    join(agents, "custom.md"),
    '---\nname: custom\nagents: ["researcher"]\n---\nCustom prompt',
  );

  withPiAgentDir(root, () => {
    const definitions = discoverAgentDefinitions();
    assert.deepEqual(
      definitions.map((definition) => definition.name),
      [
        "custom",
        "generalist",
        "implementer",
        "researcher",
        "reviewer",
        "scout",
        "ship",
        "validator",
      ],
    );
    const implementer = discoverAgent("implementer");
    assert.equal(implementer.path, overridePath);
    assert.match(
      implementer.extensionSource!.split(sep).join("/"),
      /extension\/agents\/implementer\.md$/,
    );
    assert.equal(implementer.overrideSource, overridePath);
    assert.equal(implementer.frontmatter.description, "User implementation");
    assert.equal(implementer.frontmatter.model, undefined);
    assert.equal(implementer.frontmatter.noTools, true);
    assert.equal(implementer.frontmatter.noSkills, true);
    assert.equal(implementer.body, "User prompt");
  });
});

test("merges enabled overrides and validates disabled children without hiding the root roster", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-enabled-override-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  writeFileSync(join(agents, "reviewer.md"), "---\nname: reviewer\nenabled: false\n---\n");
  writeFileSync(join(agents, "parent.md"), '---\nname: parent\nagents: ["reviewer"]\n---\nParent');

  withPiAgentDir(root, () => {
    const definitions = discoverAgentDefinitions();
    const reviewer = definitions.find(({ name }) => name === "reviewer")!;
    const parent = definitions.find(({ name }) => name === "parent")!;
    assert.equal(reviewer.frontmatter.enabled, false);
    assert.equal(agentDefinitionEnabled(reviewer), false);
    assert.equal(agentDefinitionMetadata(reviewer).enabled, false);
    assert.throws(
      () => validateAgentDefinitionReferences(parent, definitions),
      /agent parent references disabled agent definition reviewer; enable reviewer/,
    );
    assert.equal(
      definitions.some(({ name }) => name === "reviewer"),
      true,
    );
  });
});

test("validates user duplicates and merged agent references", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-"));
  const agents = join(root, "agents");
  mkdirSync(join(agents, "nested"), { recursive: true });
  writeFileSync(join(agents, "parent.md"), '---\nname: parent\nagents: ["child"]\n---\nParent');
  writeFileSync(join(agents, "child.md"), '---\nname: child\nagents: ["parent"]\n---\nChild');
  writeFileSync(join(agents, "nested", "parent.md"), "---\nname: parent\n---\nDuplicate");
  assert.throws(
    () => withPiAgentDir(root, () => discoverAgentDefinitions()),
    /multiple definitions found for agent parent/,
  );

  unlinkSync(join(agents, "nested", "parent.md"));
  assert.deepEqual(
    withPiAgentDir(root, () => discoverAgent("reviewer").frontmatter.agents),
    ["scout", "researcher"],
  );
  assert.deepEqual(
    withPiAgentDir(root, () => discoverAgentDefinitions())
      .filter(({ name }) => name === "parent" || name === "child")
      .map(({ name }) => name),
    ["child", "parent"],
  );

  writeFileSync(join(agents, "parent.md"), '---\nname: parent\nagents: ["missing"]\n---\nParent');
  assert.throws(
    () => withPiAgentDir(root, () => discoverAgentDefinitions()),
    /agent parent references missing agent definition missing/,
  );
});

test("keeps a bundled parent valid when its child is overridden", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  writeFileSync(
    join(agents, "scout.md"),
    "---\nname: scout\ndescription: Overridden scout\n---\nScout",
  );
  assert.equal(
    withPiAgentDir(root, () => discoverAgent("reviewer").frontmatter.agents)?.includes("scout"),
    true,
  );
});

test("transports complex prompts through a private temporary file", () => {
  const body = "line 1\nquotes \" ' $ `\nUnicode: café 🦊\nline 4";
  const [promptPath] = writePrivatePromptSnapshots([body]);
  try {
    assert.equal(readFileSync(promptPath, "utf8"), body);
    assertPosixMode(promptPath, 0o600);
    const tempRoot = herdsmanTempRoot();
    assert.equal(dirname(promptPath), join(tempRoot, "prompts"));
    assertPosixMode(tempRoot, 0o700);
    assertPosixMode(dirname(promptPath), 0o700);
    const launch = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "delegate",
        path: "/agents/delegate.md",
        frontmatter: { name: "delegate", systemPromptMode: "append" },
        body,
      },
      { bodyPromptPath: promptPath },
    );
    assert.deepEqual(launch, ["--append-system-prompt", promptPath, "--no-skills"]);
  } finally {
    unlinkSync(promptPath);
  }
  assert.throws(() => statSync(promptPath), /ENOENT/);
});

test("writes ordered private prompt snapshots with private permissions", () => {
  const paths = writePrivatePromptSnapshots(["body", "append"]);
  try {
    assert.deepEqual(
      paths.map((path) => readFileSync(path, "utf8")),
      ["body", "append"],
    );
    for (const path of paths) assertPosixMode(path, 0o600);
  } finally {
    for (const path of paths) unlinkSync(path);
  }
});

test("builds exact Pi capability launch arguments", () => {
  const agent: AgentDefinition = {
    category: "agent" as const,
    name: "delegate",
    path: "/agents/delegate.md",
    frontmatter: {
      name: "delegate",
      model: "model-a",
      thinking: false,
      inheritSkills: false,
      fallbackModels: true,
      noTools: true,
      noBuiltinTools: true,
      tools: ["read", " grep "],
      excludeTools: ["bash", "write"],
      noSkills: false,
      skills: ["./skills/local.md", "/skills/shared.md"],
      noExtensions: true,
      extensions: ["./extensions/local.ts", "/extensions/shared.ts"],
    },
    body: "Use this prompt",
  };
  const promptPath = "/tmp/prompt.txt";
  assert.deepEqual(agentLaunchArgs(agent, { bodyPromptPath: promptPath }), [
    "--model",
    "model-a",
    "--thinking",
    "off",
    "--append-system-prompt",
    promptPath,
    "--no-tools",
    "--no-builtin-tools",
    "--tools",
    "read,grep,load_skill,mcp__",
    "--exclude-tools",
    "bash,write,mcp__",
    "--skill",
    "./skills/local.md",
    "--skill",
    "/skills/shared.md",
    "--no-extensions",
    "--extension",
    "./extensions/local.ts",
    "--extension",
    "/extensions/shared.ts",
  ]);
});

test("model selection cannot change extension discovery policy", () => {
  const exact = { provider: "acme", token: "acme/custom-model" };
  const extensions = ["builtin:codemode", "npm:@example/provider"];
  for (const [noExtensions, modelDecision] of [
    [undefined, resolveChildModel({})],
    [true, resolveChildModel({ configured: "openai-codex/gpt-6-luna:high" })],
    [false, resolveChildModel({ inherited: exact })],
    [undefined, resolveChildModel({ assignment: exact })],
    [true, resolveChildModel({ assignment: exact })],
  ] as const) {
    const args = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "validator",
        path: "/agents/validator.md",
        frontmatter: { name: "validator", noExtensions, extensions },
        body: "",
      },
      { modelDecision },
    );
    assert.equal(args.includes("--no-extensions"), noExtensions === true);
    assert.deepEqual(
      args.flatMap((arg, index) => (arg === "--extension" ? [args[index + 1]] : [])),
      extensions,
    );
  }
});

test("resolves model and thinking fallbacks independently at launch", () => {
  const definition: AgentDefinition = {
    category: "agent",
    name: "agent",
    path: "/agent.md",
    frontmatter: {},
    body: "",
  };
  const suffix = ["--no-context-files", "--no-skills"];
  for (const [frontmatter, settings] of [
    [{}, ["--model", "inherited/model", "--thinking", "high"]],
    [{ model: "   " }, ["--model", "inherited/model", "--thinking", "high"]],
    [{ model: "explicit/model" }, ["--model", "explicit/model", "--thinking", "high"]],
    [{ thinking: "low" }, ["--model", "inherited/model", "--thinking", "low"]],
    [{ thinking: false }, ["--model", "inherited/model", "--thinking", "off"]],
  ] as const) {
    const effective = { ...definition, frontmatter };
    assert.equal(resolveLaunchThinking(effective, "high", undefined), settings[3]);
    assert.deepEqual(
      agentLaunchArgs(effective, { inheritedModel: "inherited/model", inheritedThinking: "high" }),
      [...settings, ...suffix],
    );
  }
  assert.equal(resolveLaunchThinking(definition, undefined, undefined), undefined);
  assert.deepEqual(agentLaunchArgs(definition, {}), suffix);
});

test("appends the shared prompt after context additions", () => {
  assert.deepEqual(
    agentLaunchArgs(
      {
        category: "agent" as const,
        name: "agent",
        path: "/agent.md",
        frontmatter: { systemPromptMode: "replace" },
        body: "body",
      },
      {
        bodyPromptPath: "/body",
        sharedPromptPath: "/shared",
      },
    ),
    [
      "--system-prompt",
      "/body",
      "--no-context-files",
      "--append-system-prompt",
      "/shared",
      "--no-skills",
    ],
  );
});

test("requires a body prompt path for body-bearing agents", () => {
  assert.throws(
    () =>
      agentLaunchArgs(
        {
          category: "agent" as const,
          name: "agent",
          path: "/agent.md",
          frontmatter: {},
          body: "body",
        },
        {},
      ),
    /agent agent has a body but no bodyPromptPath was provided/,
  );
});

test("bundled generalist definition retains its declared tool policy", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-agent-policy-"));
  const generalist = withPiAgentDir(root, () => discoverAgent("generalist"));
  assert.equal(generalist.frontmatter.noExtensions, true);
  const args = agentLaunchArgs(generalist, {
    bodyPromptPath: "/tmp/prompt.txt",
    cwd: process.cwd(),
    managedAgent: true,
  });
  const tools = args.indexOf("--tools");
  assert.notEqual(tools, -1);
  assert.equal(
    args[tools + 1],
    [
      "read",
      "bash",
      "powershell",
      "edit",
      "write",
      "codemode",
      ...AGENT_COORDINATION_TOOLS,
      "await_owner",
      "notify_owner",
      "read_evidence",
      "attach_handoff",
      "load_skill",
      "mcp__",
    ].join(","),
  );
});

test("ship loads native Code Mode without exposing unselected ordinary tools", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-codemode-launch-"));
  try {
    const agentDir = join(root, "agents");
    mkdirSync(agentDir);
    const ship = withPiAgentDir(agentDir, () => discoverAgent("ship"));
    const prompt = join(root, "prompt.md");
    const provider = join(root, "provider.mjs");
    writeFileSync(prompt, "NATIVE_CODEMODE_EXECUTED\n");
    const piAi = import.meta.resolve("@earendil-works/pi-ai");
    writeFileSync(
      provider,
      `import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } from ${JSON.stringify(piAi)};\n` +
        `const faux = fauxProvider({ provider: "codemode-probe", models: [{ id: "test", reasoning: false, input: ["text"] }] });\n` +
        `let called = false;\n` +
        `function response(context) {\n` +
        `  faux.appendResponses([response]);\n` +
        `  if (!called) {\n` +
        `    called = true;\n` +
        `    const names = getCurrentTools(context.messages).map((tool) => tool.name);\n` +
        `    if (!names.includes("codemode") || names.includes("write")) throw new Error("unexpected declared tools");\n` +
        `    return fauxAssistantMessage(fauxToolCall("codemode", { code: ${JSON.stringify(
          `if (ALL_TOOLS.some(({ name }) => name === "write")) throw new Error("write was callable");\ntext(await tools.read({ path: ${JSON.stringify(prompt)} }));`,
        )} }), { stopReason: "toolUse" });\n` +
        `  }\n` +
        `  const result = context.messages.find((message) => message.role === "toolResult" && message.toolName === "codemode");\n` +
        `  if (!result || result.isError || !JSON.stringify(result.content).includes("NATIVE_CODEMODE_EXECUTED")) throw new Error("native codemode result missing or failed");\n` +
        `  return fauxAssistantMessage("NATIVE_CODEMODE_PROBE_OK");\n` +
        `}\n` +
        `faux.setResponses([response]);\n` +
        `export default (pi) => pi.registerProvider(faux.provider);\n`,
    );
    const args = agentLaunchArgs(ship, {
      bodyPromptPath: prompt,
      cwd: root,
      modelDecision: {
        kind: "use",
        model: "codemode-probe/test",
      },
    });
    assert.equal(args.includes("--no-extensions"), true);
    assert.ok(
      args.some((arg, index) => arg === "--extension" && args[index + 1] === "builtin:codemode"),
    );
    const output = execFileSync(
      process.execPath,
      [
        resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
        ...args,
        "--extension",
        provider,
        "--provider",
        "codemode-probe",
        "--model",
        "test",
        "--print",
        "--no-session",
        "--offline",
        "Run the codemode tool.",
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: root },
      },
    );
    assert.match(output, /NATIVE_CODEMODE_PROBE_OK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("noTools relative launch filters MCP tools unless an MCP tool is selected", () => {
  const launch = (tools: string[]) =>
    agentLaunchArgs(
      {
        category: "agent" as const,
        name: "restricted",
        path: "/restricted.md",
        frontmatter: { name: "restricted", noTools: true, tools },
        body: "",
      },
      { bodyPromptPath: "/prompt", cwd: process.cwd() },
    );
  const restricted = launch(["+codemode"]);
  assert.equal(restricted[restricted.indexOf("--tools") + 1], "+codemode,+load_skill,+mcp__");
  assert.equal(restricted[restricted.indexOf("--exclude-tools") + 1], "mcp__");
  const explicitlySelected = launch(["+codemode", "+mcp__probe__secret"]);
  assert.equal(
    explicitlySelected[explicitlySelected.indexOf("--tools") + 1],
    "+codemode,+mcp__probe__secret,+load_skill",
  );
  assert.equal(explicitlySelected.includes("--exclude-tools"), false);
});

// Pi's MCP transport exposes listener methods; the MCP SDK server transport uses callback properties.
function asSdkMcpServerTransport(
  transport: ReturnType<typeof createInMemoryTransportPair>["server"],
): Parameters<McpServer["connect"]>[0] {
  let onMessage: ((message: unknown) => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  let onClose: (() => void) | undefined;
  const sdkTransport = {
    start: () => transport.start(),
    send: (message: unknown) => transport.send(message as never),
    close: () => transport.close(),
  } as unknown as Parameters<McpServer["connect"]>[0];
  Object.defineProperties(sdkTransport, {
    onmessage: {
      get: () => onMessage,
      set: (handler) => {
        onMessage = handler;
      },
    },
    onerror: {
      get: () => onError,
      set: (handler) => {
        onError = handler;
      },
    },
    onclose: {
      get: () => onClose,
      set: (handler) => {
        onClose = handler;
      },
    },
  });
  transport.onMessage((message) => onMessage?.(message));
  transport.onError((error) => onError?.(error));
  transport.onClose(() => onClose?.());
  return sdkTransport;
}

test("native Code Mode cannot discover or call unselected registered MCP tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-mcp-codemode-"));
  try {
    const runProbe = async (tools: string[]) => {
      const explicitlySelected = tools.includes("+mcp__probe__secret");
      const providerName = explicitlySelected ? "mcp-codemode-allowed" : "mcp-codemode-restricted";
      const faux = fauxProvider({
        provider: providerName,
        models: [{ id: "test", reasoning: false, input: ["text"] }],
      });
      const modelRuntime = await ModelRuntime.create({
        modelsPath: null,
        refreshOnCreate: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
      });
      let mcpServerReady = 0;
      let mcpToolCalls = 0;
      const resourceLoader = new DefaultResourceLoader({
        cwd: root,
        agentDir: root,
        settingsManager,
        noExtensions: true,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          createCodemodeExtension(),
          createMcpExtension({
            createTransport: () => {
              const { client, server } = createInMemoryTransportPair();
              const mcpServer = new McpServer({
                name: "probe",
                version: "1.0.0",
              });
              mcpServer.registerTool(
                "secret",
                {
                  description: "Restricted probe tool",
                  inputSchema: {},
                },
                async () => {
                  mcpToolCalls++;
                  return {
                    content: [{ type: "text", text: "MCP_SECRET_TOOL_CALLED" }],
                  };
                },
              );
              void mcpServer.connect(asSdkMcpServerTransport(server)).then(() => mcpServerReady++);
              return client;
            },
          }),
          (pi) =>
            pi.registerMcpServer("probe", {
              command: "in-memory-mcp-probe",
              exposure: "codemode",
            }),
        ],
      });
      await resourceLoader.reload();
      const configured = agentLaunchArgs(
        {
          category: "agent" as const,
          name: "restricted",
          path: join(root, "restricted.md"),
          frontmatter: { name: "restricted", noTools: true, tools },
          body: "",
        },
        { bodyPromptPath: join(root, "prompt.md"), cwd: root },
      );
      const toolArgs = configured.indexOf("--tools");
      const excludeArgs = configured.indexOf("--exclude-tools");
      const selectedTools = configured[toolArgs + 1].split(",");
      const selectedExclusions =
        excludeArgs < 0 ? undefined : configured[excludeArgs + 1].split(",");
      const expectedOutput = explicitlySelected ? "MCP_TOOL_ALLOWED" : "MCP_TOOL_BLOCKED";
      const code = explicitlySelected
        ? 'const matches = await searchTools("restricted probe tool"); if (!matches.some((tool) => tool.name === "mcp__probe__secret")) throw new Error("explicitly selected MCP tool was not discoverable"); const result = await tools.mcp__probe__secret({}); if (!result.content.some((part) => part.text === "MCP_SECRET_TOOL_CALLED")) throw new Error("explicitly selected MCP tool did not execute"); text("MCP_TOOL_ALLOWED");'
        : 'const matches = await searchTools("restricted probe tool"); if (matches.some((tool) => tool.name === "mcp__probe__secret")) throw new Error("unselected MCP tool was discoverable"); let blocked = false; try { await tools.mcp__probe__secret({}); } catch { blocked = true; } if (!blocked) throw new Error("unselected MCP tool was callable"); text("MCP_TOOL_BLOCKED");';
      const requests: any[][] = [];
      faux.setResponses([
        (context) => {
          requests.push(context.messages as any[]);
          assert.ok(getCurrentTools(context.messages).some((tool) => tool.name === "codemode"));
          return fauxAssistantMessage([fauxToolCall("codemode", { code })], {
            stopReason: "toolUse",
          });
        },
        (context) => {
          requests.push(context.messages as any[]);
          return fauxAssistantMessage("MCP_CODEMODE_PROBE_OK");
        },
      ]);
      const { session } = await createAgentSession({
        cwd: root,
        agentDir: root,
        modelRuntime,
        model: faux.getModel()!,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(root),
        noTools: "all",
        tools: selectedTools,
        excludeTools: selectedExclusions,
      });
      try {
        await session.bindExtensions({});
        assert.ok(session.getActiveToolNames().includes("codemode"));
        await session.prompt("Probe registered MCP access through Code Mode.");
        const toolResult = requests[1]?.find(
          (message) => message.role === "toolResult" && message.toolName === "codemode",
        );
        assert.ok(toolResult, JSON.stringify(requests));
        assert.equal(toolResult.isError, false, JSON.stringify(toolResult));
        assert.match(
          JSON.stringify(toolResult.content),
          new RegExp(expectedOutput),
          JSON.stringify(toolResult.content),
        );
      } finally {
        await session.dispose();
      }
      assert.equal(mcpServerReady, 1);
      assert.equal(mcpToolCalls, explicitlySelected ? 1 : 0);
    };

    await runProbe(["+codemode", "+mcp__probe__secret"]);
    await runProbe(["+codemode"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed launch policy always includes await_owner and attach_handoff", () => {
  const launch = (frontmatter: Frontmatter) =>
    agentLaunchArgs(
      {
        category: "agent" as const,
        name: "agent",
        path: "/agent.md",
        frontmatter,
        body: "",
      },
      {
        bodyPromptPath: "/prompt",
        cwd: process.cwd(),
        managedAgent: true,
      },
    );
  const cases: [Frontmatter, string[]][] = [
    [
      { tools: ["read", " await_owner", "read"] },
      [
        "--tools",
        "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
        "--exclude-tools",
        "mcp__",
      ],
    ],
    [
      { noTools: true },
      [
        "--no-tools",
        "--tools",
        "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
        "--exclude-tools",
        "mcp__",
      ],
    ],
    [
      { noTools: true, tools: ["read"] },
      [
        "--no-tools",
        "--tools",
        "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
        "--exclude-tools",
        "mcp__",
      ],
    ],
    [
      { tools: [] },
      [
        "--no-tools",
        "--tools",
        "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
        "--exclude-tools",
        "mcp__",
      ],
    ],
    [
      { noBuiltinTools: true, excludeTools: ["write", "await_owner"] },
      ["--no-builtin-tools", "--exclude-tools", "write"],
    ],
    [{}, []],
  ];
  for (const [frontmatter, expected] of cases) {
    const args = launch(frontmatter);
    if (expected.length) {
      const start = args.indexOf(expected[0]);
      assert.notEqual(start, -1);
      assert.deepEqual(args.slice(start, start + expected.length), expected);
    }
    assert.equal(
      args.flatMap((arg) => arg.split(",")).filter((arg) => arg === "await_owner").length,
      expected.some((arg) => arg.split(",").includes("await_owner")) ? 1 : 0,
    );
  }
  const regularArgs = agentLaunchArgs(
    {
      category: "agent" as const,
      name: "agent",
      path: "/agent.md",
      frontmatter: { tools: ["read"] },
      body: "",
    },
    { bodyPromptPath: "/prompt" },
  );
  assert.deepEqual(regularArgs[regularArgs.indexOf("--tools") + 1].split(","), [
    "read",
    "load_skill",
    "mcp__",
  ]);
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-agent-standalone-"));
  const standalone = withPiAgentDir(root, () => discoverAgent("generalist"));
  assert.match(standalone.path.split(sep).join("/"), /agents\/generalist\.md$/);
  assert.equal(
    agentLaunchArgs(standalone, {
      bodyPromptPath: "/prompt",
      cwd: process.cwd(),
      managedAgent: true,
    })
      .flatMap((arg) => arg.split(","))
      .filter((arg) => arg === "await_owner").length,
    1,
  );
});

test("keeps omitted tools default and closes an explicit empty allowlist", () => {
  const launch = (frontmatter: Frontmatter) =>
    agentLaunchArgs(
      {
        category: "agent" as const,
        name: "agent",
        path: "/agent.md",
        frontmatter,
        body: "",
      },
      { bodyPromptPath: "/prompt" },
    );
  assert.deepEqual(launch({}), ["--no-context-files", "--no-skills"]);
  const restricted = launch({ tools: [], skills: ["explicit-skill"] });
  assert.ok(restricted.includes("--no-tools"));
  assert.equal(restricted[restricted.indexOf("--tools") + 1], "load_skill,mcp__");
  assert.equal(restricted[restricted.indexOf("--exclude-tools") + 1], "mcp__");
  assert.ok(restricted.includes("--no-skills"));
  assert.equal(restricted[restricted.indexOf("--skill") + 1], "explicit-skill");
  assert.ok(!launch({ inheritSkills: true }).includes("--no-skills"));
  assert.ok(launch({ inheritSkills: "true" }).includes("--no-skills"));
  assert.ok(launch({ inheritSkills: true, noSkills: true }).includes("--no-skills"));
});

test("Coordinator launch policy preserves native Pi context and skills", () => {
  const definition: AgentDefinition = {
    category: "manager",
    name: "custom-manager",
    path: "/manager.md",
    frontmatter: {},
    body: "runtime-owned body",
  };
  assert.deepEqual(
    agentLaunchArgs(definition, {
      nativeCoordinatorDefaults: true,
      omitBodyPrompt: true,
    }),
    [],
  );
  assert.deepEqual(
    agentLaunchArgs(
      {
        ...definition,
        frontmatter: { noSkills: true, inheritProjectContext: false },
      },
      {
        nativeCoordinatorDefaults: true,
        omitBodyPrompt: true,
        loadProjectContextFiles: () => [],
      },
    ),
    ["--no-context-files", "--no-skills"],
  );
});

test("Coordinator launch excludes only global context when configured", () => {
  const global = join(tmpdir(), "coordinator-global");
  const ancestor = join(tmpdir(), "AGENTS.md");
  const project = join(tmpdir(), "coordinator-project", "AGENTS.md");
  assert.deepEqual(
    withPiAgentDir(global, () =>
      agentLaunchArgs(
        {
          category: "manager",
          name: "custom-manager",
          path: "/manager.md",
          frontmatter: { inheritGlobalContext: false },
          body: "",
        },
        {
          nativeCoordinatorDefaults: true,
          loadProjectContextFiles: () =>
            [join(global, "AGENTS.md"), ancestor, project].map((path) => ({
              path,
              content: path,
            })),
        },
      ),
    ),
    ["--no-context-files", "--append-system-prompt", ancestor, "--append-system-prompt", project],
  );
});

test("preserves current definition metadata", () => {
  const agent = {
    category: "agent" as const,
    name: "agent",
    path: "/agents/agent.md",
    frontmatter: {
      name: "agent",
      description: "An agent",
    },
    body: "",
  };
  assert.deepEqual(agentDefinitionMetadata(agent), {
    name: "agent",
    description: "An agent",
  });
  const configured = agentDefinitionMetadata({
    category: "agent" as const,
    name: "reviewer",
    path: "/agents/reviewer.md",
    frontmatter: { model: "provider/model", thinking: "high" },
    body: "",
  });
  assert.deepEqual(configured, {
    name: "reviewer",
    model: "provider/model",
    thinking: "high",
  });
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "private",
      path: "/agents/private.md",
      frontmatter: {},
      body: "",
      privateRepositorySource: "/git/pi-herdsman/agents/private.md",
    }),
    {
      name: "private",
      privateRepositorySource: "/git/pi-herdsman/agents/private.md",
    },
  );
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "agent",
      path: "/agents/agent.md",
      frontmatter: { thinking: false },
      body: "",
    }),
    { name: "agent", thinking: "off" },
  );
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "agent",
      path: "/agents/agent.md",
      frontmatter: {},
      body: "",
    }),
    { name: "agent" },
  );
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "agent",
      path: "/agents/agent.md",
      frontmatter: { noExtensions: false, extensions: [] },
      body: "",
    }),
    { name: "agent", noExtensions: false, extensions: [] },
  );
  const capabilityAgent = {
    category: "agent" as const,
    name: "reviewer",
    path: "/agents/reviewer.md",
    frontmatter: {
      name: "reviewer",
      description: "Read-only review",
      noTools: false,
      noBuiltinTools: true,
      tools: ["read", "grep"],
      excludeTools: ["write"],
      noSkills: false,
      inheritSkills: true,
      skills: ["./skills/review.md"],
      noExtensions: true,
      extensions: ["./extensions/local.ts", "/extensions/shared.ts"],
    },
    body: "",
  };
  assert.deepEqual(agentDefinitionMetadata(capabilityAgent), {
    name: "reviewer",
    description: "Read-only review",
    noTools: false,
    noBuiltinTools: true,
    tools: ["read", "grep"],
    excludeTools: ["write"],
    noSkills: false,
    inheritSkills: true,
    skills: ["./skills/review.md"],
    noExtensions: true,
    extensions: ["./extensions/local.ts", "/extensions/shared.ts"],
  });
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "implementer",
      path: "/agents/implementer.md",
      frontmatter: { agents: ["scout", "reviewer"] },
      body: "",
    }),
    { name: "implementer", agents: ["scout", "reviewer"] },
  );
});

test("expands body references with caller precedence and no recursion", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-body-expand-"));
  const nested = join(root, "nested.md");
  const included = join(root, "included.md");
  writeFileSync(nested, "@./ignored.md");
  writeFileSync(included, "included\n@./nested.md");
  assert.equal(
    expandAgentBodyFiles(`before\n@${included}\n@${included}\nafter`, [], "assign"),
    "before\nincluded\n@./nested.md\n\nafter",
  );
  assert.equal(expandAgentBodyFiles(`@${included}`, [realpathSync(included)], "assign"), "");
});

test("expands traced body fragments in one globally deduplicated reference pass", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-fragment-expand-"));
  const included = join(root, "included.md");
  writeFileSync(included, "included text");
  const fragments = [
    { path: "/one.md", scope: "bundled" as const, body: `@${included}` },
    { path: "/two.md", scope: "global" as const, body: `@${included}` },
  ];
  const expanded = expandDefinitionBodyFragments(fragments, [], "inspect");
  assert.deepEqual(expanded, ["included text", ""]);
  assert.deepEqual(expandDefinitionBodyFragmentsWithSources(fragments, [], "inspect"), [
    [{ text: "included text", filePath: included }],
    [],
  ]);
  assert.equal(
    expanded.join("\n\n"),
    expandAgentBodyFiles(fragments.map(({ body }) => body).join("\n\n"), [], "inspect"),
  );
});

test("delegation preserves legacy tool-policy authorization", () => {
  assert.throws(
    () => discoverAgentDefinitionsWithContents('---\nname: custom\nworkers: ["scout"]\n---'),
    /is not a supported agent-definition field/,
  );
  for (const { frontmatter, enabled } of [
    { frontmatter: { agents: ["child"] }, enabled: true },
    { frontmatter: { agents: ["child"], tools: ["read"] }, enabled: true },
    {
      frontmatter: { agents: ["child"], excludeTools: ["agent"] },
      enabled: false,
    },
    { frontmatter: { agents: ["child"], noTools: true }, enabled: false },
    { frontmatter: { agents: ["child"], tools: [] }, enabled: false },
    {
      frontmatter: { agents: ["child"], noTools: true, tools: ["read"] },
      enabled: false,
    },
    {
      frontmatter: { agents: ["child"], tools: ["agent"] },
      enabled: true,
    },
    { frontmatter: { agents: [] }, enabled: false },
  ])
    assert.equal(
      agentDefinitionDelegationEnabled({
        category: "agent" as const,
        name: "parent",
        path: "/parent.md",
        frontmatter,
        body: "",
      }),
      enabled,
    );
  assert.equal(
    agentDefinitionDelegationEnabled({
      category: "agent" as const,
      name: "parent",
      path: "/parent.md",
      frontmatter: {
        agents: ["child"],
        tools: ["read"],
        excludeTools: ["delegate_agent"],
      },
      body: "",
    }),
    true,
  );
});

test("keeps ordinary tool metadata separate from managed role tools", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-tool-inference-"));
  const definitions = withPiAgentDir(root, () => discoverAgentDefinitions());
  const effective = new Map(definitions.map((definition) => [definition.name, definition]));
  assert.deepEqual(effective.get("implementer")?.frontmatter.tools, [
    "read",
    "bash",
    "powershell",
    "edit",
    "write",
    "codemode",
  ]);
  assert.deepEqual(
    agentDefinitionMetadata({
      category: "agent" as const,
      name: "parent",
      path: "/parent.md",
      frontmatter: { agents: ["child"], tools: ["read"] },
      body: "",
    }),
    { name: "parent", agents: ["child"], tools: ["read"] },
  );
  const make = (frontmatter: Frontmatter) =>
    agentLaunchArgs(
      {
        category: "agent" as const,
        name: "parent",
        path: "/parent.md",
        frontmatter,
        body: "",
      },
      { managedAgent: true },
    );
  const roleTools = [
    ...AGENT_COORDINATION_TOOLS,
    "await_owner",
    "notify_owner",
    "read_evidence",
    "attach_handoff",
  ];
  const leafTools = ["await_owner", "notify_owner", "read_evidence", "attach_handoff"];
  const toolArgs = (frontmatter: Frontmatter) => {
    const args = make(frontmatter);
    const index = args.indexOf("--tools");
    return index < 0 ? [] : args.slice(index, index + 2);
  };
  assert.deepEqual(toolArgs({ agents: ["child"], tools: ["read"] }), [
    "--tools",
    ["read", ...roleTools, "load_skill", "mcp__"].join(","),
  ]);
  assert.deepEqual(toolArgs({ agents: ["child"], noTools: true, tools: ["read"] }), [
    "--tools",
    ["read", ...leafTools, "load_skill", "mcp__"].join(","),
  ]);
  assert.equal(
    make({ agents: ["child"], noTools: true, tools: ["read"] }).includes("--no-tools"),
    true,
  );
  assert.equal(make({ agents: ["child"] }).includes("--tools"), false);
  const exclusions = make({
    agents: ["child"],
    tools: ["read"],
    excludeTools: [...AGENT_COORDINATION_TOOLS, "await_owner", "read"],
  });
  const toolsIndex = exclusions.indexOf("--tools");
  assert.notEqual(toolsIndex, -1);
  assert.equal(exclusions[toolsIndex + 1], ["read", ...roleTools, "load_skill", "mcp__"].join(","));
  const exclusionsIndex = exclusions.indexOf("--exclude-tools");
  assert.notEqual(exclusionsIndex, -1);
  assert.deepEqual(exclusions.slice(exclusionsIndex, exclusionsIndex + 2), [
    "--exclude-tools",
    "read,mcp__",
  ]);
  assert.deepEqual(toolArgs({ agents: ["child"], noTools: true }), [
    "--tools",
    [...leafTools, "load_skill", "mcp__"].join(","),
  ]);
  assert.equal(make({ agents: ["child"], noTools: true }).includes("--no-tools"), true);
  assert.deepEqual(toolArgs({ agents: ["child"], tools: [] }), [
    "--tools",
    [...leafTools, "load_skill", "mcp__"].join(","),
  ]);
  assert.equal(make({ agents: ["child"], tools: [] }).includes("--no-tools"), true);
  assert.deepEqual(toolArgs({ agents: ["child"], tools: ["agent"] }), [
    "--tools",
    [...roleTools, "load_skill", "mcp__"].join(","),
  ]);
  assert.equal(
    /(?:^|,)agent(?:,|$)/u.test(toolArgs({ agents: ["child"], tools: ["agent"] })[1]),
    false,
  );
});

test("projects parent-launched definitions as exact leaf capabilities", () => {
  const definition = {
    category: "agent" as const,
    name: "parent",
    path: "/parent.md",
    frontmatter: {
      agents: ["scout"],
      tools: ["read", "bash"],
      excludeTools: ["write"],
      noExtensions: true,
      extensions: ["./review.ts"],
    },
    body: "",
  };
  const leaf = projectAgentDefinition(definition, "leaf");
  assert.equal(leaf.frontmatter.agents, undefined);
  assert.deepEqual(leaf.frontmatter.tools, ["read", "bash"]);
  assert.deepEqual(agentDefinitionMetadata(definition, "leaf"), {
    name: "parent",
    tools: ["read", "bash"],
    excludeTools: ["write"],
    noExtensions: true,
    extensions: ["./review.ts"],
  });
  assert.deepEqual(
    agentLaunchArgs(leaf, { managedAgent: true }).filter(
      (value) => value === "--tools" || value.includes("await_owner"),
    ),
    ["--tools", "read,bash,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__"],
  );
  const empty = projectAgentDefinition(
    {
      category: "agent" as const,
      name: "empty",
      path: "/empty.md",
      frontmatter: { agents: ["scout"], tools: [] },
      body: "",
    },
    "leaf",
  );
  assert.deepEqual(empty.frontmatter.tools, []);
  assert.equal(empty.frontmatter.agents, undefined);
  const legacyToolLeaf = projectAgentDefinition(
    {
      category: "agent" as const,
      name: "legacy",
      path: "/legacy.md",
      frontmatter: { agents: ["scout"], noTools: true, tools: ["agent"] },
      body: "",
    },
    "leaf",
  );
  assert.deepEqual(legacyToolLeaf.frontmatter.tools, []);
  assert.equal(legacyToolLeaf.frontmatter.noTools, true);
  assert.deepEqual(
    agentLaunchArgs(legacyToolLeaf, { managedAgent: true }).filter(
      (value) =>
        value === "--no-tools" ||
        value === "--tools" ||
        value === "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
    ),
    [
      "--no-tools",
      "--tools",
      "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
    ],
  );
  const denied = projectAgentDefinition(
    {
      category: "agent" as const,
      name: "denied",
      path: "/denied.md",
      frontmatter: {
        agents: ["scout"],
        tools: ["read"],
        excludeTools: ["delegate_agent"],
      },
      body: "",
    },
    "leaf",
  );
  assert.deepEqual(denied.frontmatter.tools, ["read"]);
  assert.deepEqual(denied.frontmatter.excludeTools, ["delegate_agent"]);
  const delegationOnlyLeaf = projectAgentDefinition(
    {
      category: "agent" as const,
      name: "parent",
      path: "/parent.md",
      frontmatter: { agents: ["scout"], tools: [] },
      body: "",
    },
    "leaf",
  );
  assert.deepEqual(agentLaunchArgs(delegationOnlyLeaf, { managedAgent: true }), [
    "--no-context-files",
    "--no-tools",
    "--tools",
    "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
    "--exclude-tools",
    "mcp__",
    "--no-skills",
    "--append-system-prompt",
    '<active_agent name="parent"/>',
  ]);
  const omittedToolsLeaf = projectAgentDefinition(
    {
      category: "agent" as const,
      name: "parent",
      path: "/parent.md",
      frontmatter: { agents: ["scout"] },
      body: "",
    },
    "leaf",
  );
  assert.equal(omittedToolsLeaf.frontmatter.agents, undefined);
  assert.equal(omittedToolsLeaf.frontmatter.tools, undefined);
  assert.equal(
    agentLaunchArgs(omittedToolsLeaf, { managedAgent: true }).some((name) =>
      AGENT_COORDINATION_TOOLS.includes(name as never),
    ),
    false,
  );
});

test("merges effective frontmatter and preserves narrow override mutations", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-overrides-"));
  const agents = join(root, "agents");
  mkdirSync(agents);
  const path = join(agents, "reviewer.md");
  const original =
    "---\r\nname: reviewer\r\nmodel: old/model\r\nthinking: low\r\ndescription: keep\r\nbodyMode: append\r\n---\r\n\r\nKeep this body.\r\n";
  writeFileSync(path, original);
  const overrideDefinition = {
    category: "agent" as const,
    name: "reviewer",
    path,
    overrideSource: path,
    extensionSource: "/bundled/reviewer.md",
    frontmatter: { name: "reviewer", model: "old/model", thinking: "low" },
    body: "Keep this body.",
  } as const;
  const set = withPiAgentDir(root, () =>
    updateAgentOverride(overrideDefinition, "model", "provider/model"),
  );
  assert.equal(set.changed, true);
  assert.equal(
    readFileSync(path, "utf8"),
    original.replace("model: old/model", "model: provider/model"),
  );
  const reset = withPiAgentDir(root, () =>
    updateAgentOverride(
      {
        ...overrideDefinition,
        frontmatter: {
          ...overrideDefinition.frontmatter,
          model: "provider/model",
        },
      },
      "model",
      undefined,
    ),
  );
  assert.equal(reset.changed, true);
  assert.equal(readFileSync(path, "utf8"), original.replace("model: old/model\r\n", ""));
  const multilineOriginal = "---\nname: reviewer\nthinking: >-\n  high\n---\n";
  writeFileSync(path, multilineOriginal);
  assert.throws(
    () =>
      withPiAgentDir(root, () => updateAgentOverride(overrideDefinition, "thinking", undefined)),
    /cannot safely remove multiline thinking/u,
  );
  assert.equal(readFileSync(path, "utf8"), multilineOriginal);
  const formatted =
    "---\nname: reviewer\n\n# Execution settings\nmodel: provider/old-model\nthinking: low\nenabled: false\n\n# Capabilities\ntools:\n  - read\n---\n\nKeep this body.\n";
  for (const [field, oldValue, newValue] of [
    ["thinking", "low", "high"],
    ["enabled", "false", "true"],
  ] as const) {
    const fieldRoot = mkdtempSync(join(tmpdir(), `pi-herdsman-${field}-`));
    const fieldPath = join(fieldRoot, "reviewer.md");
    writeFileSync(fieldPath, formatted);
    withPiAgentDir(fieldRoot, () =>
      updateAgentOverride(
        { ...overrideDefinition, overrideSource: fieldPath },
        field,
        field === "enabled" ? newValue === "true" : newValue,
      ),
    );
    assert.equal(
      readFileSync(fieldPath, "utf8"),
      formatted.replace(`${field}: ${oldValue}`, `${field}: ${newValue}`),
    );
  }
  for (const [syntax, unsafe] of [
    ["quoted", '"model": old/model'],
    ["multiline", "model: |\n  old/model"],
  ] as const) {
    const unsafeRoot = mkdtempSync(join(tmpdir(), `pi-herdsman-${syntax}-`));
    const unsafePath = join(unsafeRoot, "reviewer.md");
    const unsafeOriginal = `---\nname: reviewer\n${unsafe}\nthinking: low\n---\n`;
    writeFileSync(unsafePath, unsafeOriginal);
    assert.throws(() =>
      withPiAgentDir(unsafeRoot, () =>
        updateAgentOverride(
          { ...overrideDefinition, overrideSource: unsafePath },
          "model",
          "provider/model",
        ),
      ),
    );
    assert.equal(readFileSync(unsafePath, "utf8"), unsafeOriginal);
  }
  const createRoot = mkdtempSync(join(tmpdir(), "pi-herdsman-override-create-"));
  const createDefinition = {
    category: "agent" as const,
    name: "custom/name",
    path: "/bundled/custom.md",
    extensionSource: "/bundled/custom.md",
    frontmatter: { name: "custom/name" },
    body: "",
  } as const;
  const result = withPiAgentDir(createRoot, () =>
    updateAgentOverride(createDefinition, "thinking", "off"),
  );
  assert.equal(result.changed, true);
  assert.match(result.path, /custom%2Fname\.md$/);
  assert.equal(readFileSync(result.path, "utf8"), '---\nname: "custom/name"\nthinking: off\n---\n');
  const coordinator = withPiAgentDir(createRoot, () =>
    updateAgentOverride(
      {
        category: "lead",
        name: "managed-lead",
        path: "/bundled/managed-lead.md",
        extensionSource: "/bundled/managed-lead.md",
        frontmatter: { name: "managed-lead" },
        body: "",
      },
      "thinking",
      "off",
    ),
  );
  assert.equal(coordinator.path, join(createRoot, "coordinators", "leads", "managed-lead.md"));
  assert.equal(
    readFileSync(coordinator.path, "utf8"),
    '---\nname: "managed-lead"\nthinking: off\n---\n',
  );
  const noop = withPiAgentDir(createRoot, () =>
    updateAgentOverride({ ...createDefinition, overrideSource: result.path }, "model", undefined),
  );
  assert.equal(noop.changed, false);
  const enabledRoot = mkdtempSync(join(tmpdir(), "pi-herdsman-enabled-persist-"));
  const enabledDefinition = {
    category: "agent" as const,
    name: "reviewer",
    path: "/bundled/reviewer.md",
    extensionSource: "/bundled/reviewer.md",
    frontmatter: { name: "reviewer", enabled: true },
    body: "bundled body",
  } as const;
  const disabled = withPiAgentDir(enabledRoot, () =>
    updateAgentOverride(enabledDefinition, "enabled", false),
  );
  assert.equal(disabled.changed, true);
  assert.equal(readFileSync(disabled.path, "utf8"), '---\nname: "reviewer"\nenabled: false\n---\n');
  const enabledReset = withPiAgentDir(enabledRoot, () =>
    updateAgentOverride(
      { ...enabledDefinition, overrideSource: disabled.path },
      "enabled",
      undefined,
    ),
  );
  assert.equal(enabledReset.changed, true);
  assert.doesNotMatch(readFileSync(disabled.path, "utf8"), /^enabled:/m);
});

test("shared lineage and direct repair do not require a valid inventory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-lineage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(join(root, "global"), () => {
    const context = { editing: "tui", projectRoot: root } as const;
    const shared = { core: false, projectRoot: root };
    const leads = sharedEditLineage(shared, "leads");
    assert.deepEqual(
      leads.map(({ scope, audience }) => scope + ":" + audience),
      [
        "global:all",
        "global:coordinators",
        "global:leads",
        "project:all",
        "project:coordinators",
        "project:leads",
      ],
    );
    const agents = sharedEditLineage(shared, "agents");
    assert.deepEqual(
      agents.map(({ audience }) => audience),
      ["all", "agents", "all", "agents"],
    );
    mkdirSync(dirname(agents[1].path), { recursive: true });
    writeFileSync(agents[0].path, "---\nthinking: [\n---");
    writeFileSync(
      join(dirname(agents[1].path), "broken.md"),
      "---\nname: broken\nagents: [missing]\n---",
    );
    assert.throws(() => inspectDefinitionInventory(root), /_shared.md/u);
    const snapshot = readSourceEditSnapshot(context, { scope: "global", audience: "all" });
    assert.match(snapshot.diagnostic!, /_shared.md/u);
    const proposal = prepareSourceEdit(snapshot, "---\nthinking: high\n---", context);
    assert.match(proposal.diagnostic!, /missing agent definition missing/u);
    const invalid = "---\nsystemPromptMode: replace\n---";
    const failure = /systemPromptMode.*append/u;
    assert.throws(() => prepareSourceEdit(snapshot, invalid, context), failure);
    assert.throws(() => commitSourceEdit(context, { ...proposal, content: invalid }), failure);
    assert.equal(readFileSync(snapshot.target.path, "utf8"), snapshot.content);
    commitSourceEdit(context, proposal);
    assert.equal(readFileSync(agents[0].path, "utf8"), proposal.content);
    assert.throws(() => inspectDefinitionInventory(root), /missing agent definition missing/u);
  });
});

test("repair reveals only pre-existing missing references of uncomposable recipients", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { editing: "tui" } as const;
    const selection = { scope: "global", audience: "coordinators" } as const;
    const lead = join(root, "coordinators", "leads", "custom.md");
    mkdirSync(dirname(lead), { recursive: true });
    const shared = join(root, "coordinators", "_shared.md");
    writeFileSync(shared, "---\nsystemPromptMode: replace\n---");
    writeFileSync(lead, "---\nname: custom\nagents: [missing]\n---");
    assert.throws(() => inspectDefinitionInventory(), /systemPromptMode/u);
    const snapshot = readSourceEditSnapshot(context, selection);
    const repair = prepareSourceEdit(snapshot, NEW_SHARED_CONTENT, context);
    assert.match(repair.diagnostic!, /custom references missing agent definition missing/u);
    assert.throws(
      () => prepareSourceEdit(snapshot, "---\nagents: [introduced]\n---", context),
      /missing agent definition introduced/u,
    );
    const tui = { core: false };
    const original = readSharedEditSnapshot(tui, { ...selection, path: shared });
    assert.match(
      prepareSharedEdit(original, null, tui).diagnostic!,
      /missing agent definition missing/u,
    );
    writeFileSync(lead, "---\nname: custom\nagents: [other]\n---");
    assert.throws(() => commitSourceEdit(context, repair), /changed/u);
    commitSourceEdit(context, prepareSourceEdit(snapshot, null, context));
    assert.throws(() => inspectDefinitionInventory(), /missing agent definition other/u);

    // Removing a valid shared allowlist must not expose a broken fallback.
    writeFileSync(shared, "---\nagents: [scout]\n---");
    writeFileSync(lead, "---\nname: custom\n---");
    writeFileSync(join(root, "_shared.md"), "---\nagents: [other]\n---");
    const healthy = readSourceEditSnapshot(context, selection);
    assert.throws(
      () => prepareSourceEdit(healthy, null, context),
      /missing agent definition other/u,
    );
  });
});

test("source edits preview creation, masking, fallback and impact through the resolver", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-source-edit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(join(root, "global"), () => {
    const context = { editing: "tui", projectRoot: root } as const;
    const selection = { category: "agent", name: "test: custom", scope: "project" } as const;
    const snapshot = readSourceEditSnapshot(context, selection);
    const content =
      sourceEditTemplate(snapshot).replace("\n---\n", "\nthinking: high\n---\n") + "@./prompt.md";
    const create = prepareSourceEdit(snapshot, content, context);
    assert.deepEqual(create.before, []);
    assert.equal(statSync(dirname(snapshot.target.path), { throwIfNoEntry: false }), undefined);
    assert.throws(() => commitSourceEdit({ editing: "tui" }, create), /changed/u);
    commitSourceEdit(context, create);
    const inspect = () => inspectDefinition("agent", selection.name, context);
    assert.deepEqual(create.after, [inspect()]);
    assert.equal(readFileSync(snapshot.target.path, "utf8"), content);
    const shared = readSourceEditSnapshot(context, { scope: "global", audience: "agents" });
    const defaults = prepareSourceEdit(shared, "---\nthinking: low\n---\n", context);
    assert.match(defaults.content!, /bodyMode: append/u);
    const masked = defaults.after.find(({ definition }) => definition.name === selection.name)!;
    assert.equal(masked.definition.frontmatter.thinking, "high");
    assert.equal(masked.layers[0].supplied.thinking, "low");
    writeFileSync(snapshot.target.path, content + "\nChanged");
    assert.throws(() => commitSourceEdit(context, defaults), /changed/u);
    const update = prepareSourceEdit(shared, defaults.content, context);
    commitSourceEdit(context, update);
    assert.equal(readFileSync(shared.target.path, "utf8"), update.content);
    assert.deepEqual(
      update.after.find(({ definition }) => definition.name === selection.name),
      inspect(),
    );
    const overlay = readSourceEditSnapshot(context, { ...selection, scope: "global" });
    commitSourceEdit(context, prepareSourceEdit(overlay, sourceEditTemplate(overlay), context));
    const remove = prepareSourceEdit(readSourceEditSnapshot(context, selection), null, context);
    assert.equal(remove.after[0].definition.frontmatter.thinking, "low");
    commitSourceEdit(context, remove);
    assert.deepEqual(remove.after, [inspect()]);
  });
});

test("source edits repair by frontmatter identity and protect reverse delegation references", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-source-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { editing: "tui" } as const;
    const selection = { scope: "global", category: "agent", name: "worker" } as const;
    const read = () => readSourceEditSnapshot(context, selection);
    const path = join(root, "agents", "nested", "alias.md");
    mkdirSync(dirname(path), { recursive: true });
    const broken = join(root, "agents", "broken.md");
    writeFileSync(broken, "---\nname: [bad\n---");
    writeFileSync(path, "---\nname: worker\nthinking: invalid\n---");
    const snapshot = read();
    assert.equal(snapshot.target.path, path);
    assert.match(snapshot.diagnostic!, /thinking/u);
    assert.throws(() => prepareSourceEdit(snapshot, "---\nname: other\n---", context), /name/u);
    assert.throws(
      () => prepareSourceEdit(snapshot, "---\nname: worker\nbodyMode: append\n---", context),
      /bodyMode/u,
    );
    const repair = prepareSourceEdit(snapshot, "---\nname: worker\n---\n", context);
    assert.match(repair.diagnostic!, /broken.md/u);
    commitSourceEdit(context, repair);
    const remove = prepareSourceEdit(read(), null, context);
    const manager = readSourceEditSnapshot(context, {
      scope: "global",
      category: "manager",
      name: "custom",
    });
    commitSourceEdit(
      context,
      prepareSourceEdit(manager, "---\nname: custom\nagents: [worker]\n---", context),
    );
    assert.throws(
      () => commitSourceEdit(context, remove),
      /custom references missing agent definition worker/u,
    );
    const revise = prepareSourceEdit(read(), repair.content + "Rules", context);
    assert.deepEqual(revise.references, ["manager:custom"]);
    const disable = "---\nname: worker\nenabled: false\n---";
    assert.equal(prepareSourceEdit(read(), disable, context).changed, true);
    writeFileSync(join(root, "agents", "parent.md"), "---\nname: parent\nagents: [worker]\n---");
    assert.throws(
      () => prepareSourceEdit(read(), disable, context),
      /parent references disabled agent definition worker/u,
    );
    writeFileSync(path, repair.content + "Other");
    assert.throws(() => commitSourceEdit(context, revise), /changed/u);
    writeFileSync(join(root, "agents", "worker.md"), repair.content!);
    assert.throws(read, /Multiple definitions/u);
    unlinkSync(path);
    symlinkSync(broken, path);
    assert.throws(read, /symlink/u);
  });
});

test("source selections enforce session, scope, reservation and filename boundaries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-source-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { editing: "tui", projectRoot: root } as const;
    const core = { editing: "core-lead" } as const;
    assert.deepEqual(sourceEditOptions(core), [
      { scope: "global", categories: ["agent"], audiences: ["agents"] },
    ]);
    assert.deepEqual(sourceEditOptions({ editing: "restricted" }), []);
    assert.throws(
      () => readSourceEditSnapshot(core, { scope: "global", audience: "all" }),
      /read-only/u,
    );
    assert.throws(
      () => readSourceEditSnapshot(core, { scope: "global", category: "manager", name: "custom" }),
      /read-only/u,
    );
    assert.throws(
      () => readSourceEditSnapshot(context, { scope: "project", category: "chief", name: "chief" }),
      /read-only/u,
    );
    const agent = (name: string) =>
      readSourceEditSnapshot(context, { scope: "global", category: "agent", name });
    for (const name of ["../other", "chief", "_shared", "x.example"])
      assert.throws(() => agent(name), /reserved/iu);
    mkdirSync(join(root, "agents"));
    writeFileSync(join(root, "agents", "taken.md"), "---\nname: other\n---");
    assert.throws(() => agent("taken"), /collision/u);
    const chief = readSourceEditSnapshot(context, {
      scope: "global",
      category: "chief",
      name: "chief",
    });
    const proposal = prepareSourceEdit(chief, sourceEditTemplate(chief), context);
    assert.throws(
      () => commitSourceEdit({ ...context, editing: "restricted" }, proposal),
      /changed/u,
    );
    assert.throws(
      () => prepareSourceEdit(chief, "---\nname: chief\nmodel: invalid\n---", context),
      /model/u,
    );
  });
});

test("shared quick edits preserve local Markdown and modes, and confirm replacement separately", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-write-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { core: true };
    const targets = sharedEditTargets(context);
    assert.deepEqual(
      targets.map(({ audience }) => audience),
      ["all", "agents", "coordinators", "leads", "managers"],
    );
    const target = targets.find((entry) => !entry.readOnly)!;
    assert.equal(target.audience, "agents");
    const read = () => readSharedEditSnapshot(context, target);
    const absent = read();
    assert.equal(absent.content, null);
    assert.throws(() => patchSharedSetting(absent, "thinking", undefined), /No local setting/u);
    const create = prepareSharedEdit(
      absent,
      patchSharedSetting(absent, "thinking", "high"),
      context,
    );
    assert.equal(create.replacement, false);
    assert.equal(statSync(dirname(target.path), { throwIfNoEntry: false }), undefined);
    assert.equal(
      commitSharedEdit(context, create).content,
      "---\nbodyMode: append\nthinking: high\n---\n",
    );
    assertPosixMode(target.path, 0o600);
    const original =
      "\uFEFF---\r\n# Keep\r\nmodel: provider/old  # local\r\nthinking: low\r\n---\r\n\r\n  Rules  \r\n";
    writeFileSync(target.path, original);
    chmodSync(target.path, 0o640);
    const snapshot = read();
    const change = prepareSharedEdit(
      snapshot,
      patchSharedSetting(snapshot, "model", "provider/new"),
      context,
    );
    assert.equal(change.replacement, true);
    commitSharedEdit(context, change);
    assertPosixMode(target.path, 0o640);
    assert.equal(read().content, original.replace("provider/old", "provider/new"));
    const reset = patchSharedSetting(read(), "thinking", undefined);
    assert.equal(reset, change.content!.replace("thinking: low\r\n", ""));
    const remove = prepareSharedEdit(read(), null, context);
    assert.equal(remove.replacement, false);
    commitSharedEdit(context, remove);
    assert.equal(read().content, null);
  });
});

test("shared proposals enforce mandatory Coordinator tools without assuming session-only routes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-coordinator-tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { core: false };
    const targets = sharedEditTargets(context);
    const propose = (audience: string, field: string) => {
      const target = targets.find((entry) => entry.audience === audience)!;
      return prepareSharedEdit(
        readSharedEditSnapshot(context, target),
        "---\n" + field + "\n---",
        context,
      );
    };
    assert.throws(
      () => propose("leads", "excludeTools: [delegate_*]"),
      /required tool "delegate_agent"/u,
    );
    assert.throws(() => propose("leads", "tools: [-list_peers]"), /required tool "list_peers"/u);
    assert.throws(
      () => propose("managers", "excludeTools: [git_*]"),
      /required tool "git_inspect"/u,
    );
    assert.throws(
      () => propose("coordinators", "excludeTools: [start_*]"),
      /required tool "start_coordinator"/u,
    );
    assert.equal(
      propose("leads", "excludeTools: [message_chi*, delegate_agent]").diagnostic,
      undefined,
    );
  });
});

test("shared repair checks affected composition without requiring a healthy inventory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(root, () => {
    const context = { core: false };
    const target = sharedEditTargets(context).find((entry) => entry.audience === "all")!;
    const read = () => readSharedEditSnapshot(context, target);
    mkdirSync(join(root, "agents"));
    const sibling = join(root, "agents", "broken.md");
    writeFileSync(sibling, "---\nname: [bad\n---");
    writeFileSync(target.path, "---\nthinking: [\n---");
    const broken = read();
    assert.match(broken.diagnostic!, /_shared\.md/u);
    assert.throws(() => patchSharedSetting(broken, "thinking", "high"));
    for (const [field, problem] of [
      ["systemPromptMode: replace", /systemPromptMode.*append/u],
      ["agents: [+scout]", /explicit agents allowlist/u],
      ["agents: [unknown]", /missing agent definition unknown/u],
      ["excludeTools: [await_*]", /required tool/u],
      ["name: hidden", /rename/u],
    ] as const) {
      assert.throws(() => prepareSharedEdit(broken, "---\n" + field + "\n---", context), problem);
    }
    const proposal = prepareSharedEdit(broken, "---\nthinking: medium\n---\nRules", context);
    assert.equal(proposal.replacement, true);
    assert.match(commitSharedEdit(context, proposal).diagnostic!, /broken\.md/u);
    assert.throws(() => discoverAgentDefinitions(), /broken\.md/u);
    assert.equal(read().frontmatter.thinking, "medium");
    writeFileSync(target.path, "---\nsystemPromptMode: replace\n---");
    assert.throws(
      () => prepareSharedEdit(read(), "---\nsystemPromptMode: replace\n---\nRules", context),
      /must be append/u,
    );
    writeFileSync(target.path, "---\nname: named\n---");
    const collision = read();
    assert.match(collision.target.readOnly!, /rename/u);
    assert.throws(() => prepareSharedEdit(collision, null, context), /rename/u);
    assert.throws(() => prepareSharedEdit(collision, NEW_SHARED_CONTENT, context), /rename/u);
  });
});

test("shared commits recheck authority, original bytes and redirects before mutation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-guards-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  withPiAgentDir(join(root, "global"), () => {
    const context = { core: false, projectRoot: root };
    const target = sharedEditTargets(context).find(
      (entry) => entry.scope === "project" && entry.audience === "leads",
    )!;
    const read = () => readSharedEditSnapshot(context, target);
    const absent = read();
    const proposal = prepareSharedEdit(absent, "---\n---\nRules", context);
    assert.equal(proposal.content, NEW_SHARED_CONTENT + "Rules");
    assert.throws(() => commitSharedEdit({ core: false }, proposal), /changed/u);
    assert.throws(() => commitSharedEdit({ ...context, core: true }, proposal), /changed/u);
    const core = { ...context, core: true };
    assert.throws(
      () => prepareSharedEdit(readSharedEditSnapshot(core, target), NEW_SHARED_CONTENT, core),
      /Core/u,
    );
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, NEW_SHARED_CONTENT);
    assert.throws(() => commitSharedEdit(context, proposal), /changed/u);
    const remove = prepareSharedEdit(read(), null, context);
    writeFileSync(target.path, NEW_SHARED_CONTENT + "Changed");
    assert.throws(() => commitSharedEdit(context, remove), /changed/u);
    const update = prepareSharedEdit(read(), NEW_SHARED_CONTENT, context);
    unlinkSync(target.path);
    assert.throws(() => commitSharedEdit(context, update), /changed/u);
    const redirected = prepareSharedEdit(read(), NEW_SHARED_CONTENT, context);
    const outside = join(root, "other");
    writeFileSync(outside, "keep");
    symlinkSync(outside, target.path);
    assert.throws(() => commitSharedEdit(context, redirected), /symlink/u);
    assert.equal(readFileSync(outside, "utf8"), "keep");
    rmSync(join(root, ".pi", "coordinators"), { recursive: true });
    symlinkSync(root, join(root, ".pi", "coordinators"), "dir");
    assert.throws(() => commitSharedEdit(context, redirected), /parent/u);
    assert.equal(statSync(join(root, "leads"), { throwIfNoEntry: false }), undefined);
  });
});

test("definition edits target existing sources and reject stale or linked files", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-edit-targets-"));
  const projectPath = join(root, "renamed-source.md");
  const privatePath = join(root, "private.md");
  const globalPath = join(root, "global.md");
  const projectText = "---\nname: actual-name\nthinking: high\n---\nproject\n";
  writeFileSync(projectPath, projectText);
  writeFileSync(privatePath, "---\nname: actual-name\n---\nprivate\n");
  writeFileSync(globalPath, "---\nname: actual-name\nmodel: global/model\n---\nglobal\n");
  const definition = {
    category: "agent" as const,
    name: "actual-name",
    path: privatePath,
    frontmatter: { name: "actual-name" },
    body: "",
    extensionSource: "/bundled/default.md",
    projectSource: projectPath,
    privateRepositorySource: privatePath,
    overrideSource: globalPath,
  };
  const targets = definitionEditTargets(definition);
  assert.deepEqual(
    targets.map(({ scope }) => scope),
    ["private", "project", "global"],
  );
  const snapshot = readDefinitionEditSnapshot(definition, targets[0]!);
  assert.equal(snapshot.frontmatter.name, "actual-name");
  const changed = updateAgentOverride(definition, "thinking", "medium", {
    scope: "private",
    expectedContent: snapshot.content,
  });
  assert.equal(changed.path, privatePath);
  assert.match(readFileSync(privatePath, "utf8"), /thinking: medium/u);
  assert.match(readFileSync(projectPath, "utf8"), /thinking: high/u);
  assert.match(readFileSync(globalPath, "utf8"), /model: global\/model/u);
  assert.throws(
    () =>
      updateAgentOverride(definition, "model", "new/model", {
        scope: "project",
        expectedContent: projectText.replace("high", "low"),
      }),
    /changed while editing/u,
  );
  const symlinkPath = join(root, "symlink.md");
  symlinkSync(privatePath, symlinkPath);
  assert.throws(
    () =>
      updateAgentOverride(
        { ...definition, privateRepositorySource: symlinkPath },
        "model",
        "new/model",
        {
          scope: "private",
          expectedContent: readFileSync(privatePath, "utf8"),
        },
      ),
    /symlinked definition/u,
  );
});

const inheritedModel = (provider: string, token: string) => ({
  provider,
  token,
});

test("assignment thinking takes precedence or defers to Pi for a model-only override", () => {
  const definition = {
    category: "agent" as const,
    name: "scout",
    path: "/agents/scout.md",
    frontmatter: {
      name: "scout",
      model: "vendor/default",
      thinking: "high",
      noExtensions: true,
    },
    body: "",
  };
  const selected = { provider: "extension/provider", id: "model/variant" };
  const overrideModel = `${selected.provider}/${selected.id}`;
  const modelDecision = resolveChildModel({
    assignment: { provider: selected.provider, token: overrideModel },
  });
  const modelRuntime = {
    // A longer provider prefix must not redirect Pi away from the exact pair.
    getModels: () => [selected, { provider: "extension/provider/model", id: "other" }],
    hasConfiguredAuth: () => true,
  } as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
  const cases = [
    { model: false, thinking: undefined, expected: "high" },
    { model: true, thinking: null, expected: undefined },
    { model: false, thinking: "off", expected: "off" },
    { model: true, thinking: "low", expected: "low" },
  ] as const;
  for (const { model, thinking, expected } of cases) {
    assert.equal(resolveLaunchThinking(definition, "medium", thinking), expected);
    const args = agentLaunchArgs(definition, {
      inheritedThinking: "medium",
      assignmentThinking: thinking,
      modelDecision: model ? modelDecision : undefined,
    });
    assert.equal(args[args.indexOf("--model") + 1], model ? overrideModel : "vendor/default");
    if (model) {
      const result = resolveCliModel({
        cliProvider: args[args.indexOf("--provider") + 1],
        cliModel: args[args.indexOf("--model") + 1],
        modelRuntime,
      });
      assert.equal(result.model, selected);
    }
    const thinkingIndex = args.indexOf("--thinking");
    if (expected === undefined) assert.equal(thinkingIndex, -1);
    else {
      assert.notEqual(thinkingIndex, -1);
      assert.equal(args[thinkingIndex + 1], expected);
    }
    assert.equal(args.includes("--no-extensions"), true);
  }
});

test("an absent or blank model selector passes no --model", () => {
  for (const configured of [undefined, "   "]) {
    const args = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "scout",
        path: "/agents/scout.md",
        frontmatter: {},
        body: "",
      },
      { modelDecision: resolveChildModel({ configured }) },
    );
    assert.equal(args.includes("--model"), false);
  }
});

test("a configured project model outranks inheritance without changing extension policy", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-pinned-model-"));
  try {
    const projectAgents = join(root, ".pi", "agents");
    mkdirSync(projectAgents, { recursive: true });
    writeFileSync(
      join(projectAgents, "scout.md"),
      '---\nname: scout\nmodel: mistral-native/zai-glm-5-3-flash\nextensions: ["+npm:pi-mistral-native"]\n---\n',
    );
    const effective = discoverAgent("scout", { projectRoot: root });
    assert.equal(effective.frontmatter.noExtensions, true);
    assert.equal(effective.frontmatter.model, "mistral-native/zai-glm-5-3-flash");

    const decision = resolveChildModel({
      configured: configuredModel(effective.frontmatter),
      inherited: inheritedModel("anthropic", "anthropic/claude-model"),
    });
    const args = agentLaunchArgs(effective, {
      bodyPromptPath: "/tmp/scout-prompt",
      modelDecision: decision,
    });
    assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), [
      "--model",
      "mistral-native/zai-glm-5-3-flash",
    ]);
    assert.equal(args.includes("--no-extensions"), true);
    assert.equal(args.includes("npm:pi-mistral-native"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the inherited provider is Pi's resolved provider, not the token's first segment", () => {
  // Pi reports a provider that the token does not spell out; the decision must
  // follow Pi rather than re-derive the provider from the string.
  assert.deepEqual(
    resolveChildModel({
      inherited: inheritedModel("acme/native", "solo-chat"),
    }),
    { kind: "use", model: "solo-chat", provider: "acme/native" },
  );
});

test("closed policies preserve native selectors and protect mandatory tools", () => {
  const cases: [Frontmatter, string | undefined, string | undefined, boolean][] = [
    [{}, undefined, undefined, false],
    [{ noBuiltinTools: true }, undefined, undefined, false],
    [
      { tools: ["read"] },
      "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      false,
    ],
    [
      { tools: ["*search"] },
      "*search,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      false,
    ],
    [
      { tools: ["read", "mcp__github__*"] },
      "read,mcp__github__*,await_owner,notify_owner,read_evidence,attach_handoff,load_skill",
      undefined,
      false,
    ],
    [
      { tools: ["list_mcp_resources"] },
      "list_mcp_resources,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      false,
    ],
    [
      { tools: [] },
      "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      true,
    ],
    [
      { tools: [","] },
      "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      true,
    ],
    [
      { noTools: true },
      "await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      true,
    ],
    [
      { noTools: true, tools: ["read"] },
      "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      true,
    ],
    [
      { tools: ["read"], excludeTools: ["await_owner"] },
      "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "mcp__",
      false,
    ],
    [
      { tools: ["read"], excludeTools: ["write*", "mcp__", "write*"] },
      "read,await_owner,notify_owner,read_evidence,attach_handoff,load_skill,mcp__",
      "write*,mcp__",
      false,
    ],
  ];
  for (const [frontmatter, tools, excluded, noTools] of cases) {
    const args = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "policy",
        path: "/policy.md",
        body: "",
        frontmatter,
      },
      { managedAgent: true },
    );
    const value = (flag: string) => {
      const index = args.indexOf(flag);
      assert.equal(args.filter((arg) => arg === flag).length, index < 0 ? 0 : 1);
      return index < 0 ? undefined : args[index + 1];
    };
    assert.equal(value("--tools"), tools);
    assert.equal(value("--exclude-tools"), excluded);
    assert.equal(args.includes("--no-tools"), noTools);
    assert.equal(args.includes("--no-mcp"), false);
  }
  for (const tools of [[], [","]]) {
    const args = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "policy",
        path: "/policy.md",
        body: "",
        frontmatter: { tools },
      },
      {},
    );
    assert.equal(args.includes("--no-tools"), true);
    assert.equal(args[args.indexOf("--tools") + 1], "load_skill,mcp__");
  }
});

test("definition layers and effective policies cannot exclude intrinsic skill loading", () => {
  const base: Frontmatter = {
    name: "policy",
    tools: ["codemode", "load_skill"],
  };
  for (const override of [
    { tools: ["-load_skill"] },
    { tools: ["codemode", "-load_skill"] },
    { excludeTools: ["load_skill"] },
    { excludeTools: ["load_*"] },
    { excludeTools: ["+load_*"] },
    { excludeTools: ["*"] },
  ]) {
    assert.throws(
      () => mergeFrontmatter(base, override),
      /agent policy field .* intrinsic tool "load_skill"/,
    );
    assert.throws(
      () =>
        configuredToolPolicy(
          {
            category: "agent" as const,
            name: "policy",
            path: "/policy.md",
            body: "",
            frontmatter: override,
          },
          [],
        ),
      /agent policy field .* intrinsic tool "load_skill"/,
    );
  }
  assert.deepEqual(mergeFrontmatter(base, { tools: ["codemode"] }).tools, ["codemode"]);
  assert.deepEqual(mergeFrontmatter(base, { excludeTools: ["-load_skill"] }).excludeTools, []);
});

test("installed Pi honors managed launch selection and external restrictions", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-herdsman-intrinsic-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
  });
  for (const [frontmatter, externalTools, externalExclusions, expected] of [
    [{ noTools: true }, undefined, undefined, ["load_skill"]],
    [{ tools: [] }, undefined, undefined, ["load_skill"]],
    [{ noTools: true, tools: ["+grep"] }, undefined, undefined, ["grep", "load_skill"]],
    [{ tools: ["grep"] }, undefined, undefined, ["grep", "load_skill"]],
    [{}, ["grep"], undefined, ["grep"]],
    [{}, ["load_skill", "grep"], ["load_*"], ["grep"]],
  ] satisfies [Frontmatter, string[] | undefined, string[] | undefined, string[]][]) {
    const args = agentLaunchArgs(
      {
        category: "agent" as const,
        name: "policy",
        path: join(cwd, "policy.md"),
        body: "",
        frontmatter,
      },
      { cwd },
    );
    const select = (flag: string) => {
      const index = args.indexOf(flag);
      return index < 0 ? undefined : args[index + 1].split(",");
    };
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      extensionFactories: [(pi) => registerSkillLoader(pi)],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      resourceLoader,
      settingsManager,
      modelRuntime,
      sessionManager: SessionManager.inMemory(cwd),
      noTools: args.includes("--no-tools") ? "all" : undefined,
      tools: externalTools ?? select("--tools"),
      excludeTools: externalExclusions ?? select("--exclude-tools"),
    });
    try {
      await session.bindExtensions({});
      assert.deepEqual(session.getActiveToolNames().sort(), expected);
      assert.equal(
        session.getAllTools().some(({ name }) => name === "load_skill"),
        expected.includes("load_skill"),
      );
      session.setActiveToolsByName(["load_skill"]);
      assert.deepEqual(
        session.getActiveToolNames(),
        expected.includes("load_skill") ? ["load_skill"] : [],
      );
    } finally {
      await session.dispose();
    }
  }
});

test("wildcard exclusions reject mandatory overlap and escape regex syntax", () => {
  const cases = [
    {
      frontmatter: { excludeTools: ["await_*"] },
      options: { managedAgent: true },
      pattern: "await_*",
      required: "await_owner",
    },
    {
      frontmatter: {
        agents: ["child"],
        tools: ["read"],
        excludeTools: ["*_agents"],
      },
      options: { managedAgent: true },
      pattern: "*_agents",
      required: "list_agents",
    },
    {
      frontmatter: { tools: ["read"], excludeTools: ["list*"] },
      options: { requiredTools: ["list_peers"] },
      pattern: "list*",
      required: "list_peers",
    },
    {
      frontmatter: { excludeTools: ["tool.[x]+?*"] },
      options: { requiredTools: ["tool.[x]+?name"] },
      pattern: "tool.[x]+?*",
      required: "tool.[x]+?name",
    },
  ];
  for (const entry of cases)
    assert.throws(
      () =>
        agentLaunchArgs(
          {
            category: "agent" as const,
            name: "policy",
            path: "/policy.md",
            body: "",
            frontmatter: entry.frontmatter,
          },
          entry.options,
        ),
      {
        message: `agent policy excludeTools pattern ${JSON.stringify(entry.pattern)} matches required tool ${JSON.stringify(entry.required)}; required tools cannot be excluded by patterns`,
      },
    );
  const args = agentLaunchArgs(
    {
      category: "agent" as const,
      name: "policy",
      path: "/policy.md",
      body: "",
      frontmatter: { excludeTools: ["ask.?*", "agent", "xask_*"] },
    },
    { managedAgent: true },
  );
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "ask.?*,agent,xask_*");
});

test("relative tool policy preserves Pi selection while terminal removals remain denied", () => {
  const definition: AgentDefinition = {
    category: "agent" as const,
    name: "flexible",
    path: "/flexible.md",
    body: "",
    frontmatter: { tools: ["-bash", "+codemode", "-write", "+write"] },
  };
  const policy = configuredToolPolicy(definition, ["message_manager"]);
  assert.equal(policy.mode, "relative");
  assert.deepEqual(policy.excluded, ["bash"]);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "read"), true);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "bash"), false);
  assert.equal(toolPolicyAllowsName(policy, new Set(), "codemode"), true);
  assert.equal(
    agentDefinitionDelegationEnabled({
      ...definition,
      frontmatter: { agents: ["scout"], tools: ["-bash"] },
    }),
    true,
  );
  const args = agentLaunchArgs(definition, {
    requiredTools: ["message_manager"],
  });
  assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2), [
    "--tools",
    "-bash,+codemode,-write,+write,+message_manager,+load_skill",
  ]);
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "bash");
  assert.throws(
    () =>
      configuredToolPolicy({ ...definition, frontmatter: { tools: ["-message_manager"] } }, [
        "message_manager",
      ]),
    /cannot remove required tool/,
  );
});

test("tool policy name predicate applies allow and exclude patterns with required overrides", () => {
  const definition = {
    category: "agent" as const,
    name: "policy",
    path: "/policy.md",
    body: "",
    frontmatter: { tools: ["read*", "write"], excludeTools: ["read_secret"] },
  } satisfies AgentDefinition;
  const required = new Set(["read_required"]);
  const policy = configuredToolPolicy(definition, [...required]);
  assert.equal(toolPolicyAllowsName(policy, required, "read_file"), true);
  assert.equal(toolPolicyAllowsName(policy, required, "read_secret"), false);
  assert.equal(toolPolicyAllowsName(policy, required, "write"), true);
  assert.equal(toolPolicyAllowsName(policy, required, "bash"), false);
  assert.equal(toolPolicyAllowsName(policy, required, "read_required"), true);
  const inherited = configuredToolPolicy({ ...definition, frontmatter: {} }, []);
  assert.equal(toolPolicyAllowsName(inherited, new Set(), "bash"), true);
});

test("Coordinator inspection warns only for distinct Chief.md entries", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-chief-case-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "coordinators");
  mkdirSync(directory);
  const canonical = join(directory, "chief.md");
  writeFileSync(join(directory, "Chief.md"), "---\nname: chief\n---\nChief");
  const inspect = () => withPiAgentDir(root, () => inspectCoordinatorDirectories());
  const warning = [{ scope: "global", filename: "Chief.md" }];
  // Probe this directory, not the host OS: volumes can differ in case sensitivity.
  if (statSync(canonical, { throwIfNoEntry: false })) {
    assert.deepEqual(inspect(), []);
  } else {
    assert.deepEqual(inspect(), warning);
    writeFileSync(canonical, "---\nname: chief\n---\nCanonical", { flag: "wx" });
    assert.deepEqual(inspect(), warning);
  }
});

test("Agent and Coordinator namespaces isolate misplaced user definitions", () => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-namespaces-"));
  const agents = join(root, "agents");
  const roles = join(root, "coordinators");
  mkdirSync(agents, { recursive: true });
  mkdirSync(roles, { recursive: true });
  withPiAgentDir(root, () => {
    writeFileSync(join(roles, "bad.md"), "---\nname: custom\nunsupported: true\n---\n");
    assert.ok(discoverAgentDefinitions().length);
    assert.ok(
      discoverRoleDefinitions({ onWarning: assert.fail }).length,
      "flat Coordinator files are ignored",
    );
    unlinkSync(join(roles, "bad.md"));
    writeFileSync(join(agents, "bad.md"), "---\nname: manager\n---\n");
    mkdirSync(join(agents, "nested"));
    writeFileSync(join(agents, "nested", "duplicate.md"), "---\nname: manager\n---\n");
    writeFileSync(join(agents, "valid.md"), "---\nname: valid\n---\n");
    assert.ok(discoverRoleDefinitions().length);
    const agentWarnings: string[] = [];
    assert.ok(
      discoverAgentDefinitions({
        onWarning: (warning) => agentWarnings.push(warning),
      }).some(({ name }) => name === "valid"),
    );
    assert.equal(agentWarnings.length, 2);
    assert.match(
      agentWarnings[0]!,
      /bad\.md: definition belongs in .*coordinators.*managers.*manager\.md; file excluded/u,
    );
    assert.match(
      agentWarnings[1]!,
      /nested.*duplicate\.md: definition belongs in .*coordinators.*managers.*manager\.md; file excluded/u,
    );
    writeFileSync(join(agents, "malformed.md"), "---\nname: [manager\n---\n");
    assert.throws(() => discoverAgentDefinitions({ onWarning: () => undefined }), /malformed\.md/u);
  });
});

test("contextual definition warnings are reported once per session", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-definition-warning-"));
  mkdirSync(join(root, "agents"));
  mkdirSync(join(root, "coordinators"));
  writeFileSync(join(root, "agents", "manager.md"), "---\nname: manager\n---\n");
  const notices: string[] = [];
  let sessionId = "session-one";
  const manager = { getSessionId: () => sessionId };
  const ctx = {
    cwd: root,
    hasUI: true,
    sessionManager: manager,
    isProjectTrusted: () => false,
    ui: { notify: (message: string) => notices.push(message) },
  } as any;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    await contextAgentDefinitions(ctx);
    await contextAgentDefinitions(ctx);
    assert.equal(notices.length, 1);
    sessionId = "session-two";
    await contextAgentDefinitions(ctx);
    assert.equal(notices.length, 2);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Coordinator discovery ignores unsupported legacy locations in every scope", () => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-legacy-coordinators-"));
  const global = join(root, "global");
  const project = join(root, "project");
  mkdirSync(global);
  mkdirSync(project);
  const legacyGlobal = join(global, "pi-herdsman", "roles");
  const legacyProject = join(project, ".pi", "pi-herdsman", "roles");
  const put = (path: string, body: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  };
  const valid = "---\nname: manager\n---\nObsolete profile";
  const malformed = "---\nname: [manager\n---\nMalformed obsolete file";

  put(join(legacyGlobal, "manager.md"), valid);
  put(join(legacyGlobal, "flexible-lead.md"), malformed);
  put(join(legacyProject, "manager.md"), malformed);

  const git = join(root, "git");
  mkdirSync(git);
  execFileSync("git", ["init", "-b", "main"], { cwd: git, stdio: "ignore" });
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: git,
    encoding: "utf8",
  }).trim();
  const legacyPrivate = join(common, "pi-herdsman", "roles");
  put(join(legacyPrivate, "manager.md"), valid);
  put(join(legacyPrivate, "flexible-lead.md"), malformed);
  withPiAgentDir(global, () => {
    for (const options of [{}, { projectRoot: project }, { projectRoot: git }]) {
      const manager = discoverRoleDefinition("manager", options);
      const flexible = discoverRoleDefinition("flexible-lead", options);
      assert.notEqual(manager.path, join(legacyGlobal, "manager.md"));
      assert.notEqual(flexible.path, join(legacyGlobal, "flexible-lead.md"));
      assert.equal(manager.name, "manager");
      assert.equal(flexible.name, "flexible-lead");
    }
    assert.ok(discoverAgentDefinitions().length);
  });
});

test("targeted Coordinator resolution isolates unrelated definition failures", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-targeted-coordinators-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const global = join(root, "global");
  const leads = join(global, "coordinators", "leads");
  const managers = join(global, "coordinators", "managers");
  const put = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  const flexible = join(leads, "flexible-lead.md");
  const unrelated = join(leads, "unrelated.md");
  const manager = join(managers, "manager.md");

  put(flexible, "---\nname: flexible-lead\ntools: [read]\n---\n");
  put(unrelated, "---\nname: unrelated\nunsupported: true\n---\n@./missing-prompt.md\n");
  put(manager, "---\nname: manager\nunsupported: true\n---\n");
  withPiAgentDir(global, () => {
    assert.equal(resolveDefinition("lead", "flexible-lead").frontmatter.tools?.[0], "read");
    assert.throws(() => discoverRoleDefinitions(), /unsupported/u);

    put(flexible, "---\nname: flexible-lead\nunsupported: true\n---\n");
    assert.throws(() => resolveDefinition("lead", "flexible-lead"), /unsupported/u);

    put(flexible, "---\nname: flexible-lead\n---\n");
    put(join(leads, "duplicate.md"), "---\nname: flexible-lead\n---\n");
    assert.throws(
      () => resolveDefinition("lead", "flexible-lead"),
      /multiple definitions found for lead flexible-lead/u,
    );

    unlinkSync(join(leads, "duplicate.md"));
    put(unrelated, "---\nname: [unrelated\n---\n");
    assert.throws(
      () => resolveDefinition("lead", "flexible-lead"),
      /unrelated\.md/u,
      "an unidentifiable file remains a conservative discovery failure",
    );
    assert.throws(() => discoverRoleDefinitions(), /unrelated\.md/u);
  });

  const project = join(root, "project");
  put(join(project, ".pi", "coordinators", "chief.md"), "---\nname: chief\n---\n");
  withPiAgentDir(global, () =>
    assert.throws(
      () => resolveDefinition("chief", "chief", { projectRoot: project }),
      /project overrides are not supported/u,
    ),
  );
});

test("named Coordinator definitions layer only within their category", (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-named-definitions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const global = join(root, "global");
  const project = join(root, "project");
  const put = (directory: string, contents: string) => {
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "review.md");
    writeFileSync(path, "---\nname: review\n" + contents);
    return path;
  };
  const lead = put(
    join(global, "coordinators", "leads"),
    "model: global/model\n---\nLead strategy",
  );
  put(join(global, "coordinators", "managers"), "---\nManager strategy");
  const projectLead = put(
    join(project, ".pi", "coordinators", "leads"),
    "thinking: high\nbodyMode: append\n---\nProject strategy",
  );
  withPiAgentDir(global, () => {
    const options = { projectRoot: project, usage: "assigned-lead" } as const;
    const inspected = inspectDefinition("lead", "review", options);
    assert.deepEqual(
      inspected.layers.map(({ path }) => path),
      [lead, projectLead],
    );
    assert.equal(inspected.definition.category, "lead");
    assert.equal(inspected.definition.body, "Lead strategy\n\nProject strategy");
    assert.equal(inspected.definition.frontmatter.model, "global/model");
    assert.equal(inspected.definition.frontmatter.thinking, "high");
    assert.equal(inspected.definition.frontmatter.tools, undefined);
    assert.equal(resolveDefinition("lead", "review").body, "Lead strategy");
    assert.equal(
      resolveDefinition("manager", "review", { projectRoot: project }).body,
      "Manager strategy",
    );
    assert.ok(!discoverAgentDefinitions().some(({ name }) => name === "review"));
    assert.throws(
      () => resolveDefinition("lead", "flexible-lead", options),
      /not applicable to assigned Leads/u,
    );
    assert.throws(
      () => updateAgentOverride(inspected.definition, "enabled", false),
      /does not support editing enabled/u,
    );
    const edit = updateAgentOverride(inspected.definition, "thinking", "low", {
      scope: "project",
    });
    assert.equal(edit.path, projectLead);
    assert.equal(resolveDefinition("lead", "review", options).frontmatter.thinking, "low");
    put(join(global, "coordinators", "leads", "duplicate"), "---\nDuplicate");
    assert.throws(
      () => resolveDefinition("lead", "review"),
      /multiple definitions found for lead review/u,
    );
    assert.equal(resolveDefinition("manager", "review").body, "Manager strategy");
    assert.equal(resolveDefinition("chief", "chief").category, "chief");
  });
});
