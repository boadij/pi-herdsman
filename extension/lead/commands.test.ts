import type { reconcileCoordinatorStartup, StartupReconciliation } from "../coordinator-startup.ts";
import { createHierarchyShutdown } from "./shutdown.ts";
import type { CoordinatorStartAttempt, CoordinatorStartupInventory } from "../supervision.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentDefinitionEnabled,
  discoverAgentDefinitions,
  inspectDefinition,
  updateAgentOverride,
} from "../agent-definitions.ts";
import { claimDelegationLock } from "../agent-controller.ts";
import {
  DEFAULT_CONFIG,
  readConfig,
  updateConfig,
  validByteLimit,
  validMaxAgentDepth,
  validStatusWidgetMaxRows,
} from "../config.ts";
import { fakeContext, HERDSMAN_BUILD, WORKSPACE } from "../support.ts";
import { createLeadCommandRuntime } from "./commands.ts";
import { pickOverrideModels } from "./override-model-picker.ts";

type MenuRow = {
  value: string;
  compactHelp?: string;
  description?: string;
  help?: string;
  searchText?: string;
};

const overridePickerModels = [
  { provider: "group/one", id: "first", name: "Alpha" },
  { provider: "group/one", id: "second", name: "Beta" },
  { provider: "other", id: "third", name: "Gamma" },
];

test("override picker filters, toggles, applies bulk shortcuts and saves or cancels", async () => {
  const configured = ["missing/model"];
  for (const save of [true, false]) {
    let refreshes = 0;
    const keyData: Record<string, string> = {
      "tui.select.up": "\u001b[A",
      "tui.select.down": "\u001b[B",
      "tui.select.confirm": "\r",
      "tui.select.cancel": "\u001b",
      "app.models.enableAll": "\u0001",
      "app.models.clearAll": "\u0018",
      "app.models.toggleProvider": "\u0010",
      "app.models.save": "\u0013",
    };
    const result = await pickOverrideModels(
      {
        mode: "tui",
        scopedModels: [],
        modelRegistry: {
          refresh: async () => {
            refreshes++;
          },
          getAvailable: () => overridePickerModels,
        },
        ui: {
          custom: async (factory: any) => {
            let result: string[] | undefined;
            const component = factory(
              { requestRender() {} },
              { fg: (_color: string, text: string) => text },
              {
                matches: (input: string, name: string) => input === keyData[name],
                getKeys: (name: string) => [name],
              },
              (value: string[] | undefined) => {
                result = value;
              },
            );
            const display = () => component.render(120).join("\n");
            assert.match(display(), /→ ✓ missing\/model \[unavailable\]/);
            component.handleInput("\u0001"); // Select available models, retaining unavailable selections.
            assert.match(display(), /3\/3 selected · 1 unavailable/);
            component.handleInput("\u0018"); // Clear all (including unavailable).
            assert.match(display(), /No custom models selected\. Pi scoped models will be used\./);
            for (const char of "Alpha") component.handleInput(char);
            assert.match(display(), /→   first \(Alpha\) \[group\/one\]/);
            assert.doesNotMatch(display(), /second \(Beta\)/);
            component.handleInput("\u0001"); // Select filtered.
            assert.match(display(), /→ ✓ first \(Alpha\) \[group\/one\]/);
            component.handleInput("\u0018"); // Clear filtered.
            component.handleInput("\r"); // Toggle the sole match, not inheritance.
            assert.match(display(), /→ ✓ first/);
            component.handleInput("\u0010"); // Select entire provider despite filter.
            assert.match(display(), /2\/3 selected/);
            component.handleInput("\u0010"); // Clear entire provider.
            assert.match(display(), /No custom models selected/);
            for (let i = 0; i < 5; i++) component.handleInput("\u007f");
            component.handleInput("\u001b[B"); // Move past the unavailable row.
            component.handleInput("\u001b[B");
            assert.match(display(), /→   second \(Beta\) \[group\/one\]/);
            component.handleInput("\r");
            assert.match(
              display(),
              /missing\/model \[unavailable\][\s\S]*first \(Alpha\)[\s\S]*→ ✓ second \(Beta\)/,
            );
            component.handleInput(save ? "\u0013" : "\u001b");
            return result;
          },
        },
      } as any,
      configured,
      async () => assert.fail("unexpected fallback"),
    );
    assert.deepEqual(result, save ? ["group/one/second"] : undefined);
    assert.deepEqual(configured, ["missing/model"]);
    assert.equal(refreshes, 1);
  }
});

for (const mode of ["tui", "rpc"]) {
  test(`override picker previews and preserves Pi scope in ${mode}`, async () => {
    const [first, second, third] = overridePickerModels;
    const catalog = [
      third,
      first,
      second,
      ...Array.from({ length: 16 }, (_, index) => ({
        provider: "extra",
        id: "model-" + index,
        name: "model-" + index,
      })),
    ];
    const steps = {
      remove: { key: "\r", choice: "0" },
      inherit: { key: "\r", choice: "inherit" },
      save: { key: "\u0013", choice: "save" },
    };
    for (const { configured, actions, expected } of [
      { configured: [], actions: [steps.save], expected: undefined },
      {
        configured: ["group/one/first", "group/one/second"],
        actions: [steps.save],
        expected: undefined,
      },
      {
        configured: [],
        actions: [steps.remove, steps.save],
        expected: ["group/one/second"],
      },
      {
        configured: ["other/third"],
        actions: [steps.inherit, steps.save],
        expected: [],
      },
    ]) {
      const assertInherited = (display: string) => {
        assert.match(display, /Using Pi scoped models · 2\/19 selected/);
        assert.match(display, /✓ Use Pi scoped models/);
      };
      const assertSelectedFirst = (display: string) => {
        assert.match(
          display,
          /✓ Use Pi scoped models[\s\S]*✓ first \(Alpha\)[\s\S]*✓ second \(Beta\)[\s\S]*third \(Gamma\)/,
        );
      };
      const assertCustom = (display: string) => {
        assert.match(display, /Custom selection/);
        assert.doesNotMatch(display, /✓ Use Pi scoped models/);
      };
      let previous: (typeof steps)[keyof typeof steps] | undefined;
      const result = await pickOverrideModels(
        {
          mode,
          scopedModels: [{ model: first }, { model: second }],
          modelRegistry: {
            refresh: async () => {},
            getAvailable: () => catalog,
          },
          ui: {
            custom: async (factory: any) => {
              assert.equal(mode, "tui");
              const up = "\u001b[A";
              const down = "\u001b[B";
              const clear = "\u001bOQ"; // Pi's clear action is configured to F2.
              let result: string[] | undefined;
              const component = factory(
                { requestRender() {} },
                { fg: (_color: string, text: string) => text },
                {
                  matches: (input: string, name: string) =>
                    (input === steps.remove.key && name === "tui.select.confirm") ||
                    (input === steps.save.key && name === "app.models.save") ||
                    (input === up && name === "tui.select.up") ||
                    (input === down && name === "tui.select.down") ||
                    (input === clear && name === "app.models.clearAll"),
                  getKeys: (name: string) => [name],
                },
                (value: string[] | undefined) => {
                  result = value;
                },
              );
              const display = () => component.render(120).join("\n");
              if (!configured.length) {
                assertInherited(display());
                assertSelectedFirst(display());
                if (actions.length === 1) {
                  component.handleInput(up);
                  assert.match(display(), /→ ✓ Use Pi scoped models/);
                  component.handleInput(down);
                  assert.match(display(), /→ ✓ first/);
                  for (let i = 0; i < 9; i++) component.handleInput(down);
                  assert.match(display(), /→   model-6 \[extra\]/);
                  assert.doesNotMatch(display(), /first \(Alpha\)/);
                  assertInherited(display());
                }
              } else {
                assertCustom(display());
              }
              for (const action of actions) {
                if (action === steps.inherit) {
                  component.handleInput(clear);
                  assert.match(display(), /No custom models selected/);
                  component.handleInput("z");
                  assert.match(display(), /→   Use Pi scoped models[\s\S]*No matching models/);
                }
                component.handleInput(action.key);
                if (action === steps.inherit) assertInherited(display());
              }
              return result;
            },
          },
        } as any,
        configured,
        async (title, items) => {
          assert.equal(mode, "rpc");
          const action = actions.shift();
          assert.ok(action);
          assert.equal(items[0]?.value, "inherit");
          const display = [title, ...items.map(({ label }) => label)].join("\n");
          if (!previous && !configured.length) {
            assertInherited(display);
            assertSelectedFirst(display);
          } else if (!previous) {
            assertCustom(display);
          } else if (previous === steps.inherit) {
            assertInherited(display);
          }
          assert.ok(items.some(({ value }) => value === action.choice));
          previous = action;
          return action.choice;
        },
      );
      assert.deepEqual(result, expected);
    }
  });
}

test("Delegation settings allow editing while Off and write only when saved", async () => {
  const config = { ...DEFAULT_CONFIG, allowedAgentModels: ["missing/model"] };
  const writes: unknown[][] = [];
  const notices: string[] = [];
  const choices = [
    "allowed-override-models",
    "0",
    "cancel",
    "allowed-override-models",
    "0",
    "save",
    "model-overrides",
    "on",
    undefined,
  ];
  const runtime = createLeadCommandRuntime({
    readConfig: () => config,
    updateConfig: (key: string, value: boolean | string[]) => {
      writes.push([key, value]);
      if (typeof value === "boolean") config.allowAgentModelOverrides = value;
      else config.allowedAgentModels = value;
    },
    selectMenu: async (_ctx: unknown, title: string, items: any[]) => {
      const choice = choices.shift();
      if (choice === "allowed-override-models") {
        assert.equal(items.find((item) => item.value === "model-overrides")?.description, "Off");
        assert.equal(
          items.find((item) => item.value === choice)?.description,
          "Custom selection · 1 selected",
        );
      }
      if (choice === "0") {
        assert.match(title, /0\/3 selected · 1 unavailable/);
        assert.match(
          items.find((item) => item.value === choice)?.label,
          /^1\. ✓ missing\/model \[unavailable\]$/,
        );
      }
      if (choice === "cancel" || choice === "save") {
        assert.match(title, /Pi scoped models will be used/);
        assert.deepEqual(writes, []);
      }
      if (choice === "model-overrides") {
        assert.equal(
          items.find((item) => item.value === "allowed-override-models")?.description,
          "Using Pi scoped models",
        );
      }
      return choice;
    },
  } as any);
  await runtime.openSettingsCategory(
    {
      mode: "rpc",
      scopedModels: [],
      isProjectTrusted: () => false,
      modelRegistry: {
        refresh: async () => {},
        getAvailable: () => overridePickerModels,
      },
      ui: { notify: (message: string) => notices.push(message) },
    } as any,
    "delegation",
  );
  assert.deepEqual(writes, [
    ["allowedAgentModels", []],
    ["allowAgentModelOverrides", true],
  ]);
  assert.deepEqual(notices, [
    "Agent model overrides: On. Applies to subsequent delegations and model turns.",
  ]);
});

test("automatic session name settings persist only a changed selection", async (t) => {
  t.after(() => updateConfig("automaticSessionNames", undefined));
  const setting = "automatic-session-names";
  const choices = [setting, undefined, setting, "on", setting, "off", undefined];
  const writes: unknown[][] = [];
  const notices: string[] = [];
  const runtime = createLeadCommandRuntime({
    readConfig,
    updateConfig: (key: "automaticSessionNames", value: boolean) => {
      writes.push([key, value]);
      updateConfig(key, value);
    },
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[], selected?: string) => {
      const current = choices.length === 1 ? "Off" : "On";
      if (title === "Automatic session names") {
        assert.equal(selected, "on");
        assert.deepEqual(
          items.map((item) => item.value),
          ["on", "off"],
        );
      } else {
        const row = items.find((item) => item.value === setting);
        assert.equal(row?.description, current);
        assert.equal(row?.searchText, "title rename resume");
        if (choices.length < 7) assert.equal(selected, setting);
      }
      return choices.shift();
    },
  } as any);
  await runtime.openSettingsCategory(
    {
      isProjectTrusted: () => false,
      ui: { notify: (message: string) => notices.push(message) },
    } as any,
    "sessions",
  );
  assert.deepEqual(writes, [["automaticSessionNames", false]]);
  assert.equal(readConfig().automaticSessionNames, false);
  assert.deepEqual(notices, ["Automatic session names: Off."]);
});

test("numeric Settings retry invalid input and failed writes, cancel and restore defaults", async () => {
  for (const [category, setting, key, preset, custom] of [
    ["interface", "status-widget-rows", "statusWidgetMaxRows", "5", 100],
    ["delegation", "max-agent-depth", "maxAgentDepth", "4", 6],
  ] as const) {
    const answers = [
      setting,
      preset,
      "custom",
      "custom",
      "custom",
      setting,
      "custom",
      undefined,
      setting,
      "default",
    ];
    const inputs = ["+3", "0", ` ${custom} `, undefined];
    const writes: unknown[][] = [];
    const errors: string[] = [];
    const runtime = createLeadCommandRuntime({
      readConfig,
      placementSettings: async () => ({ effective: "tab" }),
      validStatusWidgetMaxRows,
      validMaxAgentDepth,
      selectMenu: async () => answers.shift(),
      input: async () => inputs.shift(),
      updateConfig: (name: string, value: number | undefined) => {
        writes.push([name, value]);
        if (writes.length === 1) throw new Error("disk failure");
      },
    } as any);
    await runtime.openSettingsCategory(
      {
        isProjectTrusted: () => false,
        ui: {
          notify: (message: string, level?: string) => {
            if (level === "error") errors.push(message);
            else assert.ok(writes.length > 1);
          },
        },
      } as any,
      category,
    );
    assert.deepEqual(writes, [
      [key, Number(preset)],
      [key, custom],
      [key, undefined],
    ]);
    assert.match(errors[0]!, /disk failure/);
    assert.equal(errors.length, 3);
  }
});

test("Core Manager menu offers leave but no direct switch to Chief", async () => {
  const menus: string[][] = [];
  const runtime = createLeadCommandRuntime({
    build: HERDSMAN_BUILD,
    coreManager: true,
    coreChief: true,
    coreMenuRole: () => "manager",
    nativeLayout: () => assert.fail("ordinary-operation guard called by role menu"),
    selectMenu: async (_ctx: unknown, _title: string, items: { value: string }[]) => {
      menus.push(items.map(({ value }) => value));
      return menus.length === 1 ? "manager" : undefined;
    },
  } as any);
  await runtime.openHerdsmanMenu({} as any);
  assert.deepEqual(menus.slice(0, 2), [["agents", "manager"], ["leave"]]);
});

test("Herdsman root renders when status and definition metadata fail", async () => {
  for (const scenario of [
    { role: "lead", managed: false, mode: "flexible" },
    { role: "lead", managed: false, mode: "orchestrate" },
    { role: "lead", managed: true, mode: "flexible" },
    { role: "manager", managed: false, mode: "flexible" },
    { role: "chief", managed: false, mode: "flexible" },
  ]) {
    const showLeadMode = !scenario.managed;
    const notices: string[] = [];
    let calls = 0;
    let discoveryCalls = 0;
    const runtime = createLeadCommandRuntime({
      build: HERDSMAN_BUILD,
      extensionPath: "/example/index.js",
      loadStatusSnapshot: async () => {
        discoveryCalls++;
        throw new Error("status unavailable");
      },
      contextAgentDefinitions: async () => {
        discoveryCalls++;
        throw new Error("definitions unavailable");
      },
      isLead: () => scenario.role === "lead",
      leadExecutionPresentation: () => ({
        managed: scenario.managed,
        mode: scenario.mode,
      }),
      roleActive: (role: string) => role === scenario.role,
      selectMenu: async (_ctx: unknown, title: string, items: any[], selected: string) => {
        calls++;
        assert.equal(
          title,
          `Pi Herdsman · v${HERDSMAN_BUILD.version} · ${HERDSMAN_BUILD.sha256.slice(0, 12)}`,
        );
        assert.deepEqual(
          items.map(({ label }) => label),
          [
            ...(showLeadMode ? ["Lead mode"] : []),
            "Agents & definitions",
            "Stop hierarchy…",
            "Project management",
            "Chief coordination",
            "Settings",
            "Usage & costs",
          ],
        );
        assert.equal(selected, showLeadMode && scenario.role === "lead" ? "execution" : "agents");
        if (showLeadMode) assert.equal(items[0].description, scenario.mode);
        assert.equal(
          items.find((item) => item.value === "manager").description,
          scenario.role === "manager" ? "Active" : "Inactive",
        );
        assert.equal(
          items.find((item) => item.value === "chief").description,
          scenario.role === "chief" ? "Active" : "Inactive",
        );
        return undefined;
      },
    } as any);
    await runtime.openHerdsmanMenu({
      hasUI: true,
      ui: { notify: (message: string) => notices.push(message) },
    } as any);
    assert.equal(calls, 1);
    assert.equal(discoveryCalls, 0);
    assert.deepEqual(notices, []);
  }
});

test("Settings retain category selection and Agents & definitions lists its destinations", async () => {
  const calls: { title: string; labels: string[]; selected?: string }[] = [];
  const answers = ["manager", undefined, "chief", undefined, undefined];
  const runtime = createLeadCommandRuntime({
    readConfig: () => readConfig(),
    placementSettings: async () => ({ effective: "tab" }),
    selectMenu: async (_ctx: unknown, title: string, items: any[], selected?: string) => {
      calls.push({ title, labels: items.map((item) => item.label), selected });
      return answers.shift();
    },
  } as any);
  await runtime.openSettingsMenu({ isProjectTrusted: () => false } as any);
  assert.deepEqual(calls[0]?.labels, [
    "Sessions & agents",
    "Manager",
    "Chief",
    "Interface",
    "Delegation options",
    "Communication",
  ]);
  assert.equal(calls[2]?.selected, "manager");
  assert.equal(calls[3]?.selected, "projects-directory");
  assert.equal(calls[4]?.selected, "chief");

  const agentCalls: string[][] = [];
  const agents = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    selectMenu: async (_ctx: unknown, _title: string, items: any[]) => {
      agentCalls.push(items.map((item) => item.label));
      return undefined;
    },
  } as any);
  await agents.openAgentsMenu({} as any);
  assert.deepEqual(agentCalls[0], ["Agent definitions", "Coordinator profiles", "Shared settings"]);
});

test("Agents & definitions skips discovery before rendering and retains its selection", async () => {
  const selections: (string | undefined)[] = [];
  let statusReads = 0;
  let loadedDefinitions = 0;
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    controller: { sessionSignal: () => undefined },
    loadStatusSnapshot: async () => {
      statusReads++;
      throw new Error("status failed");
    },
    getThinkingLevel: () => "off",
    agentDefinitionEnabled: () => true,
    contextAgentDefinitions: async () => {
      loadedDefinitions++;
      return { definitions: [], roleDefinitions: [], projectTrusted: false };
    },
    selectMenu: async (_ctx: unknown, title: string, _items: unknown[], selected?: string) => {
      if (title !== "Agents & definitions") return undefined;
      selections.push(selected);
      if (selections.length === 1) {
        assert.equal(loadedDefinitions, 0);
        return "coordinator-profiles";
      }
      if (selections.length === 2) return "agent-definitions";
      return undefined;
    },
  } as any);
  await runtime.openAgentsMenu({
    isProjectTrusted: () => false,
    ui: { notify: () => undefined },
  } as any);
  assert.equal(statusReads, 0);
  assert.equal(loadedDefinitions, 1);
  assert.deepEqual(selections, ["agent-definitions", "coordinator-profiles", "agent-definitions"]);
});

test("Named toggles follow the selected scope while rows show each winning source", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-project-toggle-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, ".pi", "agents");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(root, "agents"));
  const global = join(root, "agents", "audit.md");
  writeFileSync(global, "---\nname: audit\nenabled: true\n---\n");
  const shared = "---\nenabled: false\nthinking: false\nmodel: provider/alpha\n---\n";
  writeFileSync(join(project, "_shared.md"), shared);
  const named = join(project, "audit.md");
  writeFileSync(named, "---\nname: audit\nmodel: provider/alpha\n---\n");
  const choices = [
    "agents",
    "audit",
    "scope",
    "global",
    "enabled",
    "enabled",
    "scope",
    "project",
    "enabled",
  ];
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "core-lead",
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[]) => {
      const choice = choices.shift();
      const row = (value: string) => items.find((item) => item.value === value)!;
      if (choice === "audit") {
        assert.match(row("audit").description!, /^disabled.*alpha.*off/iu);
        assert.doesNotMatch(row("audit").description!, /global|project|provider/u);
        assert.match(row("audit").searchText!, /global.*project/u);
      }
      if (choice === "enabled") {
        assert.equal(title, "audit");
        const enabled = row("enabled");
        assert.match(enabled.help!, /project.*agents\/_shared\.md/iu);
        if (row("scope").description === "global") {
          assert.equal(row("model").description, "alpha · project");
          assert.match(row("model").help!, /provider\/alpha.*project.*audit\.md/iu);
          assert.equal(row("thinking").description, "off · project shared");
          assert.equal(enabled.description, "off · project shared");
          if (choices[0] === "enabled") {
            assert.match(enabled.help!, /global.*\bon\b.*Enter.*global.*off.*project.*off/iu);
          } else {
            assert.match(readFileSync(global, "utf8"), /enabled: false/u);
            assert.match(enabled.help!, /Enter.*global.*\bon\b.*project.*off/iu);
          }
        } else {
          assert.equal(row("scope").description, "project");
          assert.equal(enabled.description, "off · shared");
          assert.match(enabled.help!, /Enter.*\bon\b/iu);
        }
      }
      return choice;
    },
    contextAgentDefinitions: async () => ({
      definitions: discoverAgentDefinitions({ projectRoot: root }),
    }),
    getThinkingLevel: () => "off",
    agentDefinitionEnabled,
    inspectDefinition,
    updateAgentOverride,
  } as any);
  await runtime.openDefinitionsMenu({
    cwd: root,
    isProjectTrusted: () => true,
    ui: { notify: () => {} },
  } as any);
  assert.match(readFileSync(global, "utf8"), /enabled: true/u);
  assert.match(readFileSync(named, "utf8"), /enabled: true/u);
  assert.equal(readFileSync(join(project, "_shared.md"), "utf8"), shared);
});

test("A changed inherited Enabled toggle is previewed again before any named write", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-toggle-preview-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "agents"));
  const named = join(root, "agents", "audit.md");
  const original = "---\nname: audit\n---\n";
  writeFileSync(named, original);
  mkdirSync(join(root, ".pi", "agents"), { recursive: true });
  writeFileSync(join(root, ".pi", "agents", "_shared.md"), "---\nthinking: false\n---\n");
  const previews: string[] = [];
  const choices = ["agents", "audit", "enabled"];
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    selectMenu: async (_ctx: unknown, _title: string, items: MenuRow[]) => {
      const choice = choices.shift();
      const enabled = items.find((item) => item.value === "enabled");
      if (enabled) previews.push(enabled.help!);
      if (choice === "enabled") {
        const thinking = items.find((item) => item.value === "thinking")!;
        assert.match(thinking.description!, /inherit/iu);
        assert.match(thinking.help!, /controller/iu);
        assert.equal(enabled?.description, "on");
        writeFileSync(join(root, "agents", "_shared.md"), "---\nenabled: false\n---\n");
      }
      return choice;
    },
    contextAgentDefinitions: async () => ({ definitions: discoverAgentDefinitions() }),
    getThinkingLevel: () => "high",
    agentDefinitionEnabled,
    inspectDefinition,
    updateAgentOverride,
  } as any);
  await runtime.openDefinitionsMenu({
    cwd: root,
    isProjectTrusted: () => false,
    ui: { notify: () => {} },
  } as any);
  assert.equal(readFileSync(named, "utf8"), original);
  assert.match(previews[0], /Enter.*\boff\b/iu);
  assert.match(previews[1], /_shared\.md.*Enter.*\bon\b/iu);
});

test("Core Lead editing is rechecked after named input and shared removal confirmation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-edit-policy-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "agents"));
  const named = join(root, "agents", "audit.md");
  const original = "---\nname: audit\n---\n";
  writeFileSync(named, original);
  let restricted = false;
  const choices = ["agents", "audit", "thinking", "high"];
  const notices: string[] = [];
  const ctx = {
    cwd: root,
    modelRegistry: { refresh: async () => {} },
    isProjectTrusted: () => false,
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async () => {
        restricted = true;
        return true;
      },
    },
  } as any;
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => (restricted ? "restricted" : "core-lead"),
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[]) => {
      const choice = choices.shift();
      if (choice)
        assert.ok(
          items.some(({ value }) => value === choice),
          title,
        );
      if (title === "Thinking") restricted = true;
      return choice;
    },
    contextAgentDefinitions: async () => ({ definitions: discoverAgentDefinitions() }),
    validThinkingLevels: ["high"],
    getThinkingLevel: () => "off",
    agentDefinitionEnabled,
    inspectDefinition,
    updateAgentOverride,
  } as any);
  await runtime.openDefinitionsMenu(ctx);
  assert.ok(restricted);
  assert.equal(readFileSync(named, "utf8"), original);

  restricted = false;
  for (const audience of ["all", "coordinators"]) {
    choices.push("global", audience);
    await runtime.openSharedSettings(ctx);
    assert.match(notices.pop()!, /Read only: Core/u);
  }
  choices.push("global", "agents", "enabled", "false");
  await runtime.openSharedSettings(ctx);
  const shared = join(root, "agents", "_shared.md");
  const created = readFileSync(shared, "utf8");
  assert.match(created, /enabled: false/u);
  choices.push("global", "agents", "remove");
  await runtime.openSharedSettings(ctx);
  assert.ok(restricted);
  assert.match(notices.at(-1)!, /read only/iu);
  assert.equal(readFileSync(shared, "utf8"), created);
});

test("Shared settings repair bypasses broken inventory and confirms replacement and removal", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-shared-menu-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const folder = join(root, "agents");
  mkdirSync(folder);
  const path = join(folder, "_shared.md");
  const sibling = join(folder, "broken.md");
  writeFileSync(sibling, "---\nname: broken\nthinking: invalid\n---");
  const menus: { title: string; values: string[] }[] = [];
  const notices: string[] = [];
  const confirmations: string[] = [];
  const choices: string[] = [];
  let edited: string | undefined;
  let approve = false;
  let trusted = false;
  const ctx = {
    cwd: root,
    isProjectTrusted: () => trusted,
    ui: {
      custom: async () => edited,
      notify: (message: string) => notices.push(message),
      confirm: async (question: string, detail: string) => {
        confirmations.push(question + detail);
        return approve;
      },
    },
  } as any;
  const host = {
    definitionEditing: () => "tui",
    selectMenu: async (_ctx: unknown, title: string, items: { value: string }[]) => {
      menus.push({ title, values: items.map((item) => item.value) });
      return choices.shift();
    },
  };
  const runtime = createLeadCommandRuntime(host as any);
  const open = async (...actions: string[]) => {
    choices.push("shared", "global", "agents", ...actions);
    await runtime.openDefinitionsMenu(ctx);
    assert.deepEqual(choices, []);
  };
  await open("markdown");
  assert.equal(existsSync(path), false);
  assert.deepEqual(menus[1]?.values, ["global"]);
  assert.match(menus[3]!.title, /Absent/u);
  choices.push("shared", "global", "agents", "enabled", "false");
  await runtime.openAgentsMenu(ctx);
  const created = readFileSync(path, "utf8");
  assert.match(created, /bodyMode: append/u);
  assert.match(created, /enabled: false/u);
  assert.ok(
    notices.some((message) => message.includes("broken.md")),
    notices.join("\n"),
  );
  await open("enabled", "inherit");
  assert.equal(readFileSync(path, "utf8"), "---\nbodyMode: append\n---\n");
  const invalid = "---\nunknown: true\n---\n";
  writeFileSync(path, invalid);
  edited = "---\nthinking: high\n---\nReplacement  \n";
  await open("markdown");
  assert.deepEqual(menus.find((menu) => menu.title.includes("Invalid"))?.values, [
    "markdown",
    "remove",
    "cancel",
  ]);
  assert.equal(readFileSync(path, "utf8"), invalid);
  assert.ok(
    confirmations[0]?.includes("Replace earlier instructions") && confirmations[0].includes(path),
  );
  approve = true;
  await open("markdown");
  assert.equal(readFileSync(path, "utf8"), edited, notices.join("\n"));
  approve = false;
  await open("remove");
  assert.equal(readFileSync(path, "utf8"), edited);
  approve = true;
  ctx.ui.confirm = async () => {
    trusted = true;
    return true;
  };
  await open("remove");
  assert.equal(readFileSync(path, "utf8"), edited);
  assert.match(notices.at(-1)!, /Definition changed while editing/u);
  await open("remove");
  assert.ok(confirmations.at(-1)?.includes("Remove shared settings file"));
  assert.equal(existsSync(path), false);
  assert.ok(existsSync(sibling));

  menus.length = 0;
  const core = createLeadCommandRuntime({
    ...host,
    definitionEditing: () => "restricted",
    nativeLayout: () => {},
    coreMenuRole: () => "manager",
  } as any);
  choices.push("shared", "project", "all");
  await core.openDefinitionsMenu(ctx, "roles");
  assert.deepEqual(menus[0]?.values, ["roles", "shared"]);
  assert.equal(menus[2]?.values.includes("agents"), false);
  assert.match(notices.at(-1)!, /Read only: Core/u);
  assert.ok(notices.at(-1)?.includes(join(root, ".pi", "_shared.md")));
});

test("Role menus retain selection and refresh active state after operations", async () => {
  let active = true;
  const selections: (string | undefined)[] = [];
  const labels: string[][] = [];
  const answers = ["refresh", "leave", undefined];
  const runtime = createLeadCommandRuntime({
    roleActive: () => active,
    switchRole: async (_ctx: unknown, target: { role: string }) => {
      if (target.role === "lead") active = false;
    },
    refreshRole: async () => undefined,
    selectMenu: async (
      _ctx: unknown,
      _title: string,
      items: any[],
      selected: string | undefined,
    ) => {
      selections.push(selected);
      labels.push(items.map((i) => i.value));
      return answers.shift();
    },
  } as any);
  await runtime.openRoleMenu("chief", {
    ui: { notify: () => undefined },
  } as any);
  assert.deepEqual(selections, [undefined, "refresh", "leave"]);
  assert.deepEqual(labels[2], ["start"]);
});

test("Value menus identify current options in text and message row shows effective limits", async () => {
  const menus: { title: string; items: any[]; selected?: string }[] = [];
  const runtime = createLeadCommandRuntime({
    readConfig: () => ({
      ...readConfig(),
      defaultLeadExecution: "orchestrate",
      managerGitBootstrapWithoutConfirmation: false,
      maxAgentDepth: 7,
      statusWidgetMaxRows: 5,
    }),
    messageLimits: async () => ({
      inline: { bytes: 4096 },
      mailbox: { bytes: 16384 },
    }),
    formatMessageLimit: (n: number) => `${n / 1024} KiB`,
    placementSettings: async () => ({ effective: "tab" }),
    getRemovalPreauthorization: async () => ({
      repoKey: "/repo",
      enabled: false,
      identity: {},
    }),
    selectMenu: async (_ctx: unknown, title: string, items: any[], selected?: string) => {
      menus.push({ title, items, selected });
      return undefined;
    },
  } as any);
  const ctx = {
    isProjectTrusted: () => false,
    ui: { notify: () => undefined },
  } as any;
  await runtime.openSettingsCategory(ctx, "sessions");
  assert.equal(
    menus[0]?.items.find((i) => i.value === "message-limits").description,
    "Files 4 KiB · Messages 16 KiB",
  );
  await runtime.openRemovalSetting(ctx);
  const removal = menus.at(-1)!;
  assert.equal(removal.selected, "required");
  assert.equal(removal.items.find((i) => i.value === "required").description, "current");
});

test("Settings mark the selected value in non-TUI labels", async () => {
  for (const scenario of [
    {
      action: "project",
      answers: ["project"],
      current: "inherit",
    },
    {
      action: "merge",
      answers: ["repository"],
      current: "inherit",
    },
    {
      action: "merge",
      answers: ["global"],
      current: "off",
    },
    {
      action: "sessions",
      answers: ["default-lead-execution"],
      current: "flexible",
    },
    {
      action: "delegation",
      answers: ["max-agent-depth"],
      current: "default",
    },
    {
      action: "manager",
      answers: ["manager-git-bootstrap-confirmation"],
      current: "required",
    },
    {
      action: "interface",
      answers: ["status-widget-rows"],
      current: "default",
    },
    {
      action: "limits",
      answers: ["inlineAttachmentLimitBytes"],
      current: "4096",
    },
  ]) {
    const answers = [...scenario.answers];
    let found = false;
    const runtime = createLeadCommandRuntime({
      readConfig,
      readProjectOverrides: () => ({}),
      readPrivateRepositoryOverrides: () => undefined,
      placementSettings: async () => ({ effective: "tab" }),
      messageLimits: async () => ({
        inline: { bytes: 4096 },
        mailbox: { bytes: 16384 },
      }),
      formatMessageLimit: (bytes: number) => String(bytes),
      getRemovalPreauthorization: async () => ({
        repoKey: "/repo",
        enabled: false,
        identity: {},
      }),
      selectMenu: async (_ctx: unknown, _title: string, items: any[], selected: string) => {
        if (!answers.length && !found) {
          found = true;
          assert.equal(selected, scenario.current);
          const current = items.find((item) => item.value === scenario.current);
          // The non-TUI selector concatenates label and description, independent of cursor.
          assert.match(`${current.label}  ${current.description ?? ""}`, /current/);
        }
        return answers.shift();
      },
    } as any);
    const ctx = {
      isProjectTrusted: () => true,
      ui: { notify: () => undefined },
    } as any;
    if (scenario.action === "project") await runtime.openProjectSetting(ctx, "autoActivateManager");
    else if (scenario.action === "merge") await runtime.openMergeSetting(ctx);
    else if (scenario.action === "limits") await runtime.openMessageLimitsMenu(ctx);
    else await runtime.openSettingsCategory(ctx, scenario.action);
    assert.equal(found, true, scenario.action);
  }
});

test("Message and file limit selectors restore defaults even when already effective", async () => {
  const files = "inlineAttachmentLimitBytes";
  const messages = "mailboxPayloadLimitBytes";
  const answers = [
    files,
    "custom",
    messages,
    "custom",
    files,
    "default",
    files,
    "default",
    messages,
    "default",
  ];
  const inputs = ["0", undefined];
  const writes: unknown[][] = [];
  const errors: string[] = [];
  const runtime = createLeadCommandRuntime({
    messageLimits: async () => ({
      inline: { bytes: DEFAULT_CONFIG.inlineAttachmentLimitBytes },
      mailbox: { bytes: DEFAULT_CONFIG.mailboxPayloadLimitBytes },
    }),
    formatMessageLimit: String,
    validByteLimit,
    input: async () => inputs.shift(),
    selectMenu: async () => answers.shift(),
    updateMessageLimit: (setting: string, value: unknown) => {
      writes.push([setting, value]);
      if (writes.length === 1) throw new Error("disk failure");
    },
  } as any);
  await runtime.openMessageLimitsMenu({
    ui: {
      notify: (message: string, level?: string) => {
        if (level === "error") errors.push(message);
      },
    },
  } as any);
  assert.deepEqual(writes, [
    [files, undefined],
    [files, undefined],
    [messages, undefined],
  ]);
  assert.equal(errors.length, 2);
  assert.match(errors[1]!, /disk failure/);
});

test("Herdsman role menus dispatch shared role commands", async () => {
  for (const role of ["manager", "chief"] as const) {
    for (const scenario of [
      {
        active: false,
        action: "start",
        labels: [`Start ${role === "manager" ? "Manager" : "Chief"} mode`],
      },
      {
        active: true,
        action: "overview",
        labels: [
          role === "manager" ? "Project overview" : "Overview",
          role === "manager" ? "Refresh Manager profile" : "Refresh profile",
          `Leave ${role === "manager" ? "Manager" : "Chief"} mode`,
        ],
      },
      {
        active: true,
        action: "refresh",
        labels: [
          role === "manager" ? "Project overview" : "Overview",
          role === "manager" ? "Refresh Manager profile" : "Refresh profile",
          `Leave ${role === "manager" ? "Manager" : "Chief"} mode`,
        ],
      },
      {
        active: true,
        action: "leave",
        labels: [
          role === "manager" ? "Project overview" : "Overview",
          role === "manager" ? "Refresh Manager profile" : "Refresh profile",
          `Leave ${role === "manager" ? "Manager" : "Chief"} mode`,
        ],
      },
    ]) {
      const dispatched: [string, string][] = [];
      const menus: { title: string; labels: string[] }[] = [];
      const overviews: string[] = [];
      let rootSelection = true;
      let roleSelection = true;
      const host = {
        build: HERDSMAN_BUILD,
        extensionPath: "/example/index.js",
        isLead: () => !scenario.active,
        leadExecutionPresentation: () => ({
          managed: false,
          mode: "flexible",
        }),
        roleActive: (selectedRole: string) => selectedRole === role && scenario.active,
        switchRole: async (_ctx: unknown, target: { role: string }) => {
          dispatched.push(["switch", target.role]);
        },
        refreshRole: async (_ctx: unknown, selectedRole: string) => {
          dispatched.push(["refresh", selectedRole]);
        },
        openSupervisionOverview: async () => {
          overviews.push(role);
        },
        selectMenu: async (_ctx: unknown, title: string, items: any[]) => {
          menus.push({ title, labels: items.map(({ label }) => label) });
          if (title.startsWith("Pi Herdsman")) {
            if (!rootSelection) return undefined;
            rootSelection = false;
            return role === "manager" ? "manager" : "chief";
          }
          if (!roleSelection) return undefined;
          roleSelection = false;
          return scenario.action;
        },
      } as any;
      const runtime = createLeadCommandRuntime(host);
      const notices: string[] = [];
      await runtime.openHerdsmanMenu({
        hasUI: true,
        ui: { notify: (message: string) => notices.push(message), confirm: async () => true },
      } as any);
      const title = role === "manager" ? "Project management" : "Chief mode";
      assert.ok(
        menus.some(
          (menu) =>
            menu.title === title && scenario.labels.every((label) => menu.labels.includes(label)),
        ),
      );
      assert.deepEqual(
        dispatched,
        scenario.action === "start"
          ? [["switch", role]]
          : scenario.action === "leave"
            ? [["switch", "lead"]]
            : scenario.action === "refresh"
              ? [["refresh", role]]
              : [],
      );
      assert.deepEqual(overviews, scenario.action === "overview" ? [role] : []);
      assert.deepEqual(notices, []);
    }
  }
});

test("role overview bypasses the idle-gated refresh and invalid commands do nothing", async () => {
  for (const role of ["manager", "chief"] as const) {
    let active = true;
    let transitions = 0;
    let overviews = 0;
    let release!: () => void;
    const idle = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notices: [string, string | undefined][] = [];
    const runtime = createLeadCommandRuntime({
      roleActive: () => active,
      refreshRole: async () => {
        transitions++;
        await idle;
      },
      switchRole: async () => {
        transitions++;
      },
      openSupervisionOverview: async () => {
        overviews++;
      },
    } as any);
    const ctx = {
      ui: {
        notify: (message: string, level?: string) => notices.push([message, level]),
      },
    } as any;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        runtime.runRoleCommand(role, "open", ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("overview waited for idle")), 1000);
        }),
      ]);
      assert.equal(overviews, 1);
      assert.equal(transitions, 0);
      const refresh = runtime.runRoleCommand(role, "refresh", ctx);
      assert.equal(transitions, 1);
      release();
      await refresh;
    } finally {
      clearTimeout(timer);
      release();
    }
    assert.deepEqual(notices, []);
    active = false;
    await runtime.runRoleCommand(role, "refresh", ctx);
    await runtime.runRoleCommand(role, "leave", ctx);
    assert.equal(transitions, 1);
    assert.equal(overviews, 1);
    assert.deepEqual(notices, [
      [`/${role}-refresh requires active ${role} mode`, "error"],
      [`/${role}-leave requires active ${role} mode`, "error"],
    ]);
  }
});

test("Settings categories expose canonical rows, values and contextual help", async () => {
  const expected = [
    [
      "sessions",
      [
        ["default-lead-execution", "Flexible"],
        ["automatic-session-names", "On"],
        ["context-retirement", "On · Global"],
        ["message-limits", "Files 4097 B · Messages 16 KiB"],
      ],
    ],
    [
      "manager",
      [
        ["auto-activate-manager", "Off · Global"],
        ["manager-git-bootstrap-confirmation", "Required"],
        ["manager-git-management", "Off · Global"],
        ["manager-git-push", "Repository unavailable"],
        ["manager-merge", "Repository unavailable"],
        ["removal-confirmation", "Repository unavailable"],
      ],
    ],
    [
      "chief",
      [
        ["projects-directory", "~/Projects"],
        ["chief-git-bootstrap-confirmation", "Required"],
      ],
    ],
    [
      "interface",
      [
        ["agent-layout", "Shared tab"],
        ["status-widget-rows", "8 lines"],
      ],
    ],
    [
      "delegation",
      [
        ["max-agent-depth", "2 levels"],
        ["cwd-override", "Off"],
        ["model-overrides", "Off"],
        ["allowed-override-models", "Using Pi scoped models"],
      ],
    ],
    [
      "communication",
      [
        ["peer-communication", "On"],
        ["peer-federation", "On"],
      ],
    ],
  ] as const;
  let categoryIndex = 0;
  let selectedCategory: { value: string; label: string } | undefined;
  const displayedRows: [string, string][] = [];
  const host = {
    supportsDelegationCwd: true,
    readConfig: () => DEFAULT_CONFIG,
    placementSettings: async () => ({ effective: "tab" }),
    messageLimits: async () => ({
      inline: { bytes: 4097 },
      mailbox: { bytes: 16384 },
    }),
    getRemovalPreauthorization: async () => {
      throw new Error("No verified repository");
    },
    selectMenu: async (_ctx: unknown, title: string, items: any[]) => {
      if (title === "Settings") {
        selectedCategory = items[categoryIndex++];
        if (!selectedCategory) assert.equal(items.length, expected.length);
        return selectedCategory?.value;
      }
      assert.ok(selectedCategory);
      assert.equal(title, selectedCategory.label);
      const category = selectedCategory.value;
      const rows = expected.find(([value]) => value === category)?.[1];
      assert.deepEqual(
        items.map(({ value, description }) => [value, description]),
        rows,
      );
      assert.ok(items.every(({ help }) => help?.length > 0 && help.length <= 280));
      for (const item of items) {
        displayedRows.push([title, item.label]);
      }
    },
  };
  await createLeadCommandRuntime(host as any).openSettingsMenu({
    isProjectTrusted: () => false,
  } as any);

  const commands = readFileSync(
    new URL("../../docs/reference/commands.md", import.meta.url),
    "utf8",
  );
  const table = commands.match(/^### Settings menu\r?\n\r?\n([\s\S]*?)\r?\n\r?\n/m)?.[1];
  assert.ok(table, "Settings menu inventory is missing");
  const documentedRows = table
    .split(/\r?\n/)
    .slice(2)
    .map((row) => {
      const match = row.match(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*$/);
      assert.ok(match, `Invalid Settings menu inventory row: ${row}`);
      return [match[1], match[2]];
    });
  assert.deepEqual(documentedRows, displayedRows);
});

test("Manager Git management settings confirm global grants before a guarded write", async () => {
  for (const [confirmed, aborted, writes] of [
    [false, false, 0],
    [true, true, 0],
    [true, false, 1],
  ] as const) {
    const answers = ["global", "on"];
    const updates: unknown[][] = [];
    const controller = new AbortController();
    const runtime = createLeadCommandRuntime({
      readConfig: () => DEFAULT_CONFIG,
      getRemovalPreauthorization: async () => {
        throw new Error("No repository");
      },
      selectMenu: async () => answers.shift(),
      updateConfig: (...args: unknown[]) => updates.push(args),
    } as any);
    let confirmations = 0;
    await runtime.openManagerGitManagementSetting({
      hasUI: true,
      signal: controller.signal,
      ui: {
        confirm: async (title: string, message: string) => {
          confirmations++;
          assert.match(title, /Git management globally/);
          assert.match(message, /configured remotes/);
          if (aborted) controller.abort();
          return confirmed;
        },
        notify: assert.fail,
      },
    } as any);
    assert.equal(confirmations, 1);
    assert.deepEqual(updates, writes ? [["managerGitManagementEnabled", true, false]] : []);
  }
});

test("expanded local Git permission requires new confirmation", async () => {
  for (const confirmed of [false, true]) {
    const answers = ["global", "full"];
    const updates: unknown[][] = [];
    const runtime = createLeadCommandRuntime({
      readConfig: () => ({ ...DEFAULT_CONFIG, managerGitManagementEnabled: true }),
      getRemovalPreauthorization: async () => {
        throw new Error("No repository");
      },
      selectMenu: async () => answers.shift(),
      updateConfig: (...args: unknown[]) => updates.push(args),
    } as any);
    let confirmations = 0;
    await runtime.openManagerGitManagementSetting({
      hasUI: true,
      ui: {
        confirm: async (_title: string, message: string) => {
          confirmations++;
          assert.match(message, /fast-forward/);
          assert.match(message, /Push permission is separate/);
          return confirmed;
        },
        notify: assert.fail,
      },
    } as any);
    assert.equal(confirmations, 1);
    assert.deepEqual(updates, confirmed ? [["managerGitManagementEnabled", "full", true]] : []);
  }
});

test("repository Git push requires explicit confirmation and a verified repository", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "herdsman-push-setting-"));
  const previousProfile = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = profile;
  t.after(() => {
    if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousProfile;
    rmSync(profile, { recursive: true, force: true });
  });
  const repoKey = "/repo";
  const identity = { repoKey };
  let choice = "on";
  let confirmed = false;
  let revalidated = 0;
  const runtime = createLeadCommandRuntime({
    readConfig,
    getRemovalPreauthorization: async () => ({ repoKey, identity }),
    selectMenu: async () => choice,
    revalidateRepositorySettings: async (_ctx: unknown, observed: unknown) => {
      assert.equal(observed, identity);
      revalidated++;
    },
  } as any);
  const ctx = {
    hasUI: true,
    ui: {
      confirm: async () => confirmed,
      notify: assert.fail,
    },
  } as any;
  await runtime.openManagerGitPushSetting(ctx);
  assert.deepEqual(readConfig().managerGitPushPreapprovedRepos, []);
  confirmed = true;
  await runtime.openManagerGitPushSetting(ctx);
  assert.deepEqual(readConfig().managerGitPushPreapprovedRepos, [repoKey]);
  choice = "off";
  await runtime.openManagerGitPushSetting(ctx);
  assert.deepEqual(readConfig().managerGitPushPreapprovedRepos, []);
  assert.equal(revalidated, 2);
});

test("Settings identifies trusted project and verified repository sources", async () => {
  for (const [readFails, overrideMerge, project, merge] of [
    [false, true, "Off · Project", "Conflict-free · Repository"],
    [true, false, "Project unavailable", "Fast-forward · Global"],
  ] as const) {
    const runtime = createLeadCommandRuntime({
      readConfig: () => ({
        ...DEFAULT_CONFIG,
        autoActivateManager: true,
        managerMergeEnabled: true,
        managerMergeOverrides: overrideMerge ? { "/repo": "divergent" } : {},
        managerGitManagementOverrides: overrideMerge ? { "/repo": true } : {},
      }),
      readPrivateRepositoryOverrides: () => undefined,
      readProjectOverrides: () => {
        if (readFails) throw new Error("Unavailable");
        return { autoActivateManager: false };
      },
      getRemovalPreauthorization: async () => ({
        repoKey: "/repo",
        enabled: true,
      }),
      selectMenu: async (_ctx: unknown, _title: string, items: any[]) => {
        assert.deepEqual(
          items.map(({ description }) => description),
          [
            project,
            "Required",
            overrideMerge ? "Switch/fetch · Repository" : "Off · Global",
            "Off · Repository",
            merge,
            "Skipped · Repository",
          ],
        );
      },
    } as any);
    await runtime.openSettingsCategory({ isProjectTrusted: () => true } as any, "manager");
  }
});

test("Projects directory edits use the active profile's global configuration", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "herdsman-projects-setting-"));
  const previousProfile = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = profile;
  t.after(() => {
    if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousProfile;
    rmSync(profile, { recursive: true, force: true });
  });
  const customPath = join(profile, "Work Repositories");
  const defaultPath = DEFAULT_CONFIG.projectsDirectory;
  for (const [input, before, after, writes, invalid] of [
    [customPath, defaultPath, customPath, 1, false],
    ["relative/path", customPath, customPath, 1, true],
    [undefined, customPath, customPath, 0, false],
    [defaultPath, customPath, defaultPath, 1, false],
  ] as const) {
    const notices: [string, string][] = [];
    let visits = 0;
    let writeCount = 0;
    const runtime = createLeadCommandRuntime({
      readConfig,
      updateConfig: (key: "projectsDirectory", value: string | undefined) => {
        writeCount++;
        assert.equal(key, "projectsDirectory");
        assert.equal(value, input === defaultPath ? undefined : input);
        updateConfig(key, value);
      },
      input: async (_ctx: unknown, label: string) => {
        assert.equal(label, `Projects directory (default: ${defaultPath})`);
        return input;
      },
      selectMenu: async (_ctx: unknown, title: string, items: any[]) => {
        assert.equal(title, "Chief");
        const row = items.find(({ value }) => value === "projects-directory");
        assert.equal(row?.description, visits === 0 ? before : after);
        if (visits++ === 0) return row.value;
      },
    } as any);
    await runtime.openSettingsCategory(
      {
        isProjectTrusted: () => false,
        ui: {
          notify: (message: string, level: string) => notices.push([message, level]),
        },
      } as any,
      "chief",
    );
    assert.equal(visits, 2);
    assert.equal(writeCount, writes);
    assert.equal(readConfig().projectsDirectory, after);
    if (invalid) {
      assert.equal(notices.length, 1);
      assert.match(notices[0]![0], /projectsDirectory.*absolute/);
      assert.equal(notices[0]![1], "error");
    } else assert.deepEqual(notices, []);
  }
  assert.equal(existsSync(customPath), false);
});

test("Delegate Agents to other directories (cwd) shows the current choice and persists globally", async () => {
  const config = { ...readConfig(), allowAgentCwdOverride: false };
  const writes: unknown[][] = [];
  const notices: string[] = [];
  const attempts = ["off", "on", "off", undefined];
  const runtime = createLeadCommandRuntime({
    supportsDelegationCwd: true,
    nativeLayout: () => {},
    readConfig: () => ({ ...config }),
    updateConfig: (key: string, value: boolean) => {
      writes.push([key, value]);
      config.allowAgentCwdOverride = value;
    },
    selectMenu: async (
      _ctx: unknown,
      title: string,
      items: {
        value: string;
        label: string;
        description?: string;
        help?: string;
      }[],
      selected: string,
    ) => {
      if (title === "Delegation options") {
        assert.deepEqual(
          items.map((item) => item.value),
          ["max-agent-depth", "cwd-override", "model-overrides", "allowed-override-models"],
        );
        assert.equal(selected, attempts.length === 4 ? "max-agent-depth" : "cwd-override");
        assert.equal(items[1]?.label, "Delegate Agents to other directories (cwd)");
        assert.equal(items[1]?.description, config.allowAgentCwdOverride ? "On" : "Off");
        assert.equal(
          items[1]?.help,
          "Allow ordinary Leads to select another directory using `cwd` in `delegate_agent`. Without it, Agents use the Lead's directory. Global setting; changes apply to subsequent model turns without `/reload`.",
        );
        return attempts.length ? "cwd-override" : undefined;
      }
      assert.equal(title, "Delegate Agents to other directories (cwd)");
      assert.deepEqual(
        items.map((item) => item.label),
        ["Off", "On"],
      );
      assert.equal(selected, config.allowAgentCwdOverride ? "on" : "off");
      assert.equal(items.find((item) => item.value === selected)?.description, "current");
      return attempts.shift();
    },
  } as any);
  await runtime.openSettingsCategory(
    {
      isProjectTrusted: () => false,
      ui: { notify: (message: string) => notices.push(message) },
    } as any,
    "delegation",
  );
  assert.deepEqual(writes, [
    ["allowAgentCwdOverride", true],
    ["allowAgentCwdOverride", false],
  ]);
  assert.equal(notices.length, writes.length);
  assert.deepEqual(
    notices,
    ["On", "Off"].map(
      (value) =>
        `Delegate Agents to other directories (cwd): ${value}. Applies to subsequent delegations and model turns.`,
    ),
  );
});

test("Unsupported delegation cwd stays hidden and rejects a stale selection without layout", async () => {
  const menus: string[] = [];
  const runtime = createLeadCommandRuntime({
    supportsDelegationCwd: false,
    readConfig: () => ({ ...DEFAULT_CONFIG, allowAgentCwdOverride: true }),
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[]) => {
      menus.push(title);
      assert.ok(!items.some(({ value }) => value === "cwd-override"));
      return menus.length === 1 ? "cwd-override" : undefined;
    },
    updateConfig: () => assert.fail("unsupported cwd setting changed"),
  } as any);
  await runtime.openSettingsCategory({ isProjectTrusted: () => false } as any, "delegation");
  assert.deepEqual(menus, ["Delegation options"]);
});

test("Communication settings preserve the federation preference while inactive", async () => {
  const config = {
    ...readConfig(),
    peerCommunicationEnabled: true,
    peerFederationEnabled: true,
  };
  const descriptions: string[][] = [];
  const notices: string[] = [];
  const writes: [keyof typeof config, boolean][] = [];
  const answers = [
    "peer-communication",
    "off",
    "peer-federation",
    "peer-communication",
    "on",
    "peer-federation",
    "off",
    undefined,
  ];
  const runtime = createLeadCommandRuntime({
    readConfig: () => ({ ...config }),
    updateConfig: (key: "peerCommunicationEnabled" | "peerFederationEnabled", value: boolean) => {
      writes.push([key, value]);
      config[key] = value;
    },
    selectMenu: async (_ctx: unknown, title: string, items: { description: string }[]) => {
      if (title === "Communication") descriptions.push(items.map((item) => item.description));
      return answers.shift();
    },
  } as any);
  await runtime.openSettingsCategory(
    {
      isProjectTrusted: () => false,
      ui: { notify: (message: string) => notices.push(message) },
    } as any,
    "communication",
  );
  assert.deepEqual(descriptions, [
    ["On", "On"],
    ["Off", "On (inactive)"],
    ["Off", "On (inactive)"],
    ["On", "On"],
    ["On", "Off"],
  ]);
  assert.deepEqual(writes, [
    ["peerCommunicationEnabled", false],
    ["peerCommunicationEnabled", true],
    ["peerFederationEnabled", false],
  ]);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /inactive while peer communication is off/);
});

test("Project setting combines scopes and skips unchanged values", async () => {
  const config = { ...readConfig(), autoActivateManager: true };
  const overrides: { autoActivateManager?: boolean } = {};
  const writes: unknown[] = [];
  const answers = ["project", "off", "project", "off", "project", "inherit", undefined];
  const selections: (string | undefined)[] = [];
  const runtime = createLeadCommandRuntime({
    readConfig: () => config,
    readPrivateRepositoryOverrides: () => undefined,
    readProjectOverrides: () => ({ ...overrides }),
    updateProjectOverride: (_ctx: unknown, _key: string, value: boolean | undefined) => {
      writes.push(value);
      if (value === undefined) delete overrides.autoActivateManager;
      else overrides.autoActivateManager = value;
    },
    selectMenu: async (_ctx: unknown, _title: string, _items: unknown, selected: string) => {
      selections.push(selected);
      return answers.shift();
    },
  } as any);
  await runtime.openProjectSetting(
    { isProjectTrusted: () => true, ui: { notify: () => undefined } } as any,
    "autoActivateManager",
  );
  assert.deepEqual(writes, [false, undefined]);
  assert.equal(selections[2], "project");
  assert.equal(config.autoActivateManager, true);
});

test("Private repository preferences are the default editable scope and show masked project values", async () => {
  const answers = ["private", "off", "project", "on", "private", "inherit", undefined];
  const project: { autoActivateManager?: boolean } = { autoActivateManager: false };
  const overrides: { autoActivateManager?: boolean } = {};
  const root = "/repo/.git/pi-herdsman";
  const writes: unknown[][] = [];
  const notices: string[] = [];
  let visits = 0;
  const runtime = createLeadCommandRuntime({
    readConfig: () => ({ ...DEFAULT_CONFIG, autoActivateManager: true }),
    readProjectOverrides: () => ({ ...project }),
    readPrivateRepositoryOverrides: () => ({ root, overrides: { ...overrides } }),
    updateProjectOverride: (_ctx: unknown, key: "autoActivateManager", value: boolean) => {
      project[key] = value;
      writes.push(["project", value]);
    },
    updatePrivateRepositoryOverride: (
      _ctx: unknown,
      key: "autoActivateManager",
      value: boolean | undefined,
      expected: string,
    ) => {
      assert.equal(expected, root);
      if (value === undefined) delete overrides[key];
      else overrides[key] = value;
      writes.push(["private", value]);
    },
    selectMenu: async (_ctx: unknown, title: string, items: any[], selected: string) => {
      if (title === "Start Manager automatically") {
        if (visits === 0) assert.equal(selected, "private");
        if (visits === 1) {
          assert.match(items.find((item) => item.value === "project").description, /overridden/);
          assert.equal(items.find((item) => item.value === "private").description, "Off");
        }
        visits++;
      }
      return answers.shift();
    },
  } as any);
  await runtime.openProjectSetting(
    {
      isProjectTrusted: () => true,
      ui: { notify: (message: string) => notices.push(message) },
    } as any,
    "autoActivateManager",
  );
  assert.deepEqual(writes, [
    ["private", false],
    ["project", true],
    ["private", undefined],
  ]);
  assert.match(notices[1]!, /overridden/);
});

test("Removal selector passes verified identity and avoids unchanged writes", async () => {
  const identity = { repository: "verified" };
  let writes = 0;
  let choice = "required";
  const runtime = createLeadCommandRuntime({
    getRemovalPreauthorization: async () => ({
      repoKey: "/verified/repository",
      identity,
      enabled: false,
    }),
    setRemovalPreauthorization: async (value: boolean, _ctx: unknown, expected: unknown) => {
      assert.equal(value, true);
      assert.equal(expected, identity);
      writes++;
      return true;
    },
    selectMenu: async (_ctx: unknown, title: string, _items: unknown, selected: string) => {
      assert.match(title, /\/verified\/repository/);
      assert.equal(selected, "required");
      return choice;
    },
  } as any);
  const ctx = { ui: { notify: () => undefined } } as any;
  await runtime.openRemovalSetting(ctx);
  assert.equal(writes, 0);
  choice = "skip";
  await runtime.openRemovalSetting(ctx);
  assert.equal(writes, 1);
});

test("Git setup selectors confirm only new grants for the selected role", async (t) => {
  for (const [category, role, key, other] of [
    [
      "manager",
      "Manager",
      "managerGitBootstrapWithoutConfirmation",
      "chiefGitBootstrapWithoutConfirmation",
    ],
    [
      "chief",
      "Chief",
      "chiefGitBootstrapWithoutConfirmation",
      "managerGitBootstrapWithoutConfirmation",
    ],
  ] as const) {
    await t.test(role, async () => {
      for (const [initial, choice, decision, expected, confirms] of [
        [false, undefined, "decline", undefined, 0],
        [false, "required", "decline", undefined, 0],
        [true, "skip", "decline", undefined, 0],
        [false, "skip", "decline", undefined, 1],
        [false, "skip", "abort", undefined, 1],
        [false, "skip", "accept", true, 1],
        [true, "required", "decline", false, 0],
        [true, "skip", "revoke while selecting", true, 1],
      ] as const) {
        let visits = 0;
        let confirmations = 0;
        const writes: unknown[] = [];
        const config = { ...DEFAULT_CONFIG, [key]: initial, [other]: !initial };
        const row = `${category}-git-bootstrap-confirmation`;
        const abort = new AbortController();
        const runtime = createLeadCommandRuntime({
          readConfig: () => ({ ...config }),
          updateConfig: (updated: typeof key, value: boolean) => {
            writes.push([updated, value]);
            config[updated] = value;
          },
          selectMenu: async (_ctx: unknown, title: string, items: any[], selected: string) => {
            if (title === "Confirm Git initialization") {
              assert.equal(selected, initial ? "skip" : "required");
              if (decision === "revoke while selecting") config[key] = false;
              return choice;
            }
            assert.equal(title, role);
            const status = (visits === 0 ? initial : (expected ?? initial))
              ? "Skipped"
              : "Required";
            assert.equal(items.find(({ value }) => value === row)?.description, status);
            if (visits++ === 0) return row;
            assert.equal(selected, row);
          },
        } as any);
        await runtime.openSettingsCategory(
          {
            signal: abort.signal,
            isProjectTrusted: () => false,
            ui: {
              confirm: async (
                title: string,
                _message: string,
                options: { signal: AbortSignal },
              ) => {
                assert.equal(title, `Skip ${role} Git setup confirmation?`);
                assert.equal(options.signal, abort.signal);
                confirmations++;
                if (decision === "abort") abort.abort();
                return decision !== "decline";
              },
              notify: () => undefined,
            },
          } as any,
          category,
        );
        assert.equal(confirmations, confirms);
        assert.deepEqual(writes, expected === undefined ? [] : [[key, expected]]);
        assert.equal(config[other], !initial);
      }
    });
  }
});

test("Global integration confirms increases and rejects stale changes", async () => {
  for (const during of ["selection", "confirmation"] as const) {
    let current: false | true | "divergent" = false;
    let scopeCalls = 0;
    let confirms = 0;
    const writes: unknown[] = [];
    const notices: string[] = [];
    const runtime = createLeadCommandRuntime({
      readConfig: () => ({ ...readConfig(), managerMergeEnabled: current }),
      getRemovalPreauthorization: async () => {
        throw new Error("unavailable");
      },
      selectMenu: async (_ctx: unknown, title: string) => {
        if (title === "Merge accepted branches") return scopeCalls++ ? undefined : "global";
        if (during === "selection") current = true;
        return "divergent";
      },
      updateConfig: (_key: string, value: unknown) => writes.push(value),
    } as any);
    await runtime.openMergeSetting({
      ui: {
        notify: (m: string) => notices.push(m),
        confirm: async () => {
          confirms++;
          if (during === "confirmation") current = true;
          return true;
        },
      },
    } as any);
    assert.equal(confirms, 1);
    assert.deepEqual(writes, []);
    assert.match(notices[0]!, /policy changed/);
  }
});

test("Global integration preserves locked compare-and-set and no-op", async () => {
  let scopeCalls = 0;
  const writes: unknown[] = [];
  const notices: string[] = [];
  const runtime = createLeadCommandRuntime({
    readConfig: () => ({ ...readConfig(), managerMergeEnabled: true }),
    getRemovalPreauthorization: async () => {
      throw new Error("unavailable");
    },
    selectMenu: async (_ctx: unknown, title: string) =>
      title === "Merge accepted branches"
        ? scopeCalls++ < 2
          ? "global"
          : undefined
        : scopeCalls === 1
          ? "fast-forward"
          : "off",
    updateConfig: (_key: string, value: unknown, expected: unknown) => {
      writes.push([value, expected]);
      throw new Error("policy changed; reopen");
    },
  } as any);
  await runtime.openMergeSetting({
    ui: { notify: (m: string) => notices.push(m) },
  } as any);
  assert.deepEqual(writes, [[false, true]]);
  assert.match(notices[0]!, /policy changed/);
});

test("Repository integration delegates inheritance and explicit grants to guarded setter", async () => {
  for (const [override, choice] of [
    [false, "inherit"],
    [undefined, "divergent"],
  ] as const) {
    const identity = { verified: true };
    const writes: unknown[] = [];
    const config = {
      ...readConfig(),
      managerMergeEnabled: "divergent" as const,
      managerMergeOverrides: override === undefined ? {} : { "/repo": override },
    };
    const answers = ["repository", choice, undefined];
    const runtime = createLeadCommandRuntime({
      readConfig: () => config,
      getRemovalPreauthorization: async () => ({
        repoKey: "/repo",
        enabled: false,
        identity,
      }),
      selectMenu: async () => answers.shift(),
      setRepositoryMergeOverride: async (...args: unknown[]) => {
        writes.push(args);
        return false;
      },
    } as any);
    const ctx = { ui: { notify: () => undefined } } as any;
    await runtime.openMergeSetting(ctx);
    assert.deepEqual(writes, [
      [
        choice === "inherit" ? undefined : "divergent",
        ctx,
        identity,
        { global: "divergent", override },
      ],
    ]);
  }
});

test("Repository merge errors are reported and unchanged overrides are not written", async () => {
  const answers = ["repository", "off", "repository", "inherit", undefined];
  const notices: string[] = [];
  let writes = 0;
  const runtime = createLeadCommandRuntime({
    readConfig: () => ({
      ...readConfig(),
      managerMergeEnabled: true,
      managerMergeOverrides: { "/repo": false },
    }),
    getRemovalPreauthorization: async () => ({
      repoKey: "/repo",
      enabled: false,
      identity: {},
    }),
    selectMenu: async () => answers.shift(),
    setRepositoryMergeOverride: async () => {
      writes++;
      throw new Error("Repository or session changed; reopen the selector");
    },
  } as any);
  await runtime.openMergeSetting({
    ui: { notify: (message: string) => notices.push(message) },
  } as any);
  assert.equal(writes, 1);
  assert.match(notices[0]!, /changed; reopen/);
});

test("Invalid and untrusted project settings leave global editing available", async () => {
  for (const trusted of [true, false]) {
    const answers = ["project", "global", "off", undefined];
    const notices: string[] = [];
    const writes: unknown[] = [];
    const runtime = createLeadCommandRuntime({
      readConfig: () => ({ ...readConfig(), autoActivateManager: true }),
      readPrivateRepositoryOverrides: () => undefined,
      readProjectOverrides: () => {
        throw new Error("malformed");
      },
      updateConfig: (_key: string, value: unknown) => writes.push(value),
      selectMenu: async () => answers.shift(),
    } as any);
    await runtime.openProjectSetting(
      {
        isProjectTrusted: () => trusted,
        ui: { notify: (m: string) => notices.push(m) },
      } as any,
      "autoActivateManager",
    );
    assert.deepEqual(writes, [false]);
    assert.match(notices[0]!, trusted ? /unavailable/ : /not trusted/);
  }
});

test("Definitions retains the last selected Agent when returning to its list", async () => {
  const second = {
    category: "agent",
    name: "second",
    overrideSource: "/missing/second.md",
    frontmatter: { name: "second" },
  } as any;
  const first = {
    category: "agent",
    name: "first",
    frontmatter: { name: "first" },
  } as any;
  const selections: { title: string; selected?: string }[] = [];
  const results = ["agents", "second", undefined, undefined, undefined];
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    contextAgentDefinitions: async () => ({
      definitions: [first, second],
      roleDefinitions: [],
      projectTrusted: true,
    }),
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[], selected?: string) => {
      if (selections.length === 2) {
        assert.match(items.find(({ value }) => value === "model")!.help!, /unavailable/iu);
        assert.ok(items.some(({ value }) => value === "details"));
      }
      selections.push({ title, selected });
      return results.shift();
    },
    inspectDefinition: () => ({ definition: second, layers: [] }),
    agentDefinitionEnabled: () => true,
    getThinkingLevel: () => "high",
  } as any);
  await runtime.openDefinitionsMenu({
    isProjectTrusted: () => false,
    ui: { notify: () => undefined },
  } as any);
  assert.deepEqual(
    selections.filter(({ title }) => title === "Agents").map(({ selected }) => selected),
    [undefined, "second"],
  );
});

test("ordinary Agent Details order native and appended context by launch mode", async () => {
  for (const scenario of [
    {
      name: "native",
      frontmatter: {
        inheritGlobalContext: true,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      },
      expected: [
        "Pi native context: global, ancestor, project",
        "definition body",
        "Herdsman shared guidance",
        "context sentinel",
      ],
    },
    {
      name: "selective",
      frontmatter: {
        inheritGlobalContext: false,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      },
      expected: ["definition body", "context sentinel", "Herdsman shared guidance"],
    },
    {
      name: "global and project but not ancestor",
      frontmatter: {
        inheritGlobalContext: true,
        inheritAncestorContext: false,
        inheritProjectContext: true,
      },
      expected: ["Selected Pi context: global, project", "definition body", "context sentinel"],
    },
    {
      name: "empty first source",
      frontmatter: {
        inheritGlobalContext: true,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      },
      expected: ["definition body"],
      emptyFirstFragment: true,
    },
    {
      name: "all fragments empty",
      frontmatter: {
        inheritGlobalContext: true,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      },
      expected: [],
      emptyFirstFragment: true,
      allFragmentsEmpty: true,
    },
    {
      name: "multiple definition layer changes",
      frontmatter: {
        inheritGlobalContext: true,
        inheritAncestorContext: true,
        inheritProjectContext: true,
      },
      expected: ["definition body"],
      layers: [
        {
          scope: "global",
          audience: "all",
          path: "/profile/_shared.md",
          supplied: { model: "old-model" },
          after: { model: "old-model" },
          body: "",
          bodyAction: "inherit",
        },
        {
          scope: "global",
          audience: "agents",
          path: "/profile/agents/_shared.md",
          supplied: { description: "Original" },
          before: { model: "old-model" },
          after: { description: "Original", model: "old-model" },
          body: "",
          bodyAction: "inherit",
        },
        {
          scope: "global",
          path: "/reviewer.md",
          supplied: { description: "Updated", model: "new-model" },
          before: { description: "Original", model: "old-model" },
          after: { description: "Updated", model: "new-model" },
          body: "definition body",
          bodyAction: "inherit",
        },
      ],
    },
  ]) {
    const choices = ["agents", "reviewer", "details", undefined, undefined];
    let displayed: string[] | undefined;
    let inspectedSections: any[] | undefined;
    const notices: string[] = [];
    const definition = {
      category: "agent" as const,
      name: "reviewer",
      path: "/reviewer.md",
      extensionSource: "/reviewer.md",
      frontmatter: { name: "reviewer", ...scenario.frontmatter },
      body: "definition body",
    };
    const runtime = createLeadCommandRuntime({
      definitionEditing: () => "tui",
      selectMenu: async () => choices.shift(),
      getThinkingLevel: () => "high",
      agentDefinitionEnabled: () => true,
      contextAgentDefinitions: async () => ({ definitions: [definition] }),
      inspectDefinition: () => ({
        definition,
        layers:
          scenario.layers ??
          (scenario.emptyFirstFragment
            ? [
                {
                  scope: "global",
                  path: "/reviewer.md",
                  supplied: {},
                  after: {},
                  body: "",
                  bodyAction: "append",
                },
              ]
            : []),
        bodyFragments: scenario.emptyFirstFragment
          ? [
              { path: "/empty.md", scope: "global", body: "@empty.md" },
              {
                path: "/reviewer.md",
                scope: "global",
                body: "definition body",
              },
            ]
          : [
              {
                path: "/reviewer.md",
                scope: "global",
                body: "definition body",
              },
            ],
      }),
      expandDefinitionBodyFragments: () =>
        scenario.allFragmentsEmpty
          ? ["", ""]
          : scenario.emptyFirstFragment
            ? ["", "definition body"]
            : ["definition body"],
      selectedAgentContextFiles: () => [
        { path: "/workspace/AGENTS.md", content: "context sentinel" },
      ],
      leadExecutionPresentation: () => ({ managed: false, mode: "flexible" }),
      leadExecutionDefinition: () => undefined,
      roleActive: () => false,
      isCurrentChief: () => false,
      agentDefinitionMetadata: () => ({ name: "reviewer" }),
      formatAgentDefinitions: () => ["reviewer"],
      appendDefinitionsEntry: (data: any) => {
        inspectedSections = data.inspector.sections;
        displayed = [
          ...data.inspector.summary,
          ...data.inspector.sections.flatMap((section: any) =>
            [section.title, section.source, ...(section.changes ?? []), section.content].filter(
              Boolean,
            ),
          ),
        ];
      },
    } as any);
    await runtime.openDefinitionsMenu({
      mode: "tui",
      cwd: "/workspace",
      isProjectTrusted: () => true,
      ui: { notify: (message: string) => notices.push(message) },
    } as any);
    assert.ok(displayed, notices.join("\n"));
    const prompt = displayed!.join("\n");
    const positions = scenario.expected.map((item) => prompt.indexOf(item));
    assert.ok(
      positions.every((position) => position >= 0),
      prompt,
    );
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
      prompt,
    );
    if (scenario.allFragmentsEmpty) {
      const fallback = inspectedSections!.find((section) => section.changes?.length);
      assert.ok(fallback, JSON.stringify(inspectedSections));
      assert.equal(fallback.content, undefined);
      assert.equal(
        inspectedSections!.some((section) => section.content === ""),
        false,
      );
    } else if (scenario.layers) {
      const definitionSection = inspectedSections!.find(
        (section) => section.title === "Herdsman definition",
      );
      assert.deepEqual(definitionSection?.changes, [
        "global · shared: all · /profile/_shared.md",
        "  + model: old-model",
        "global · shared: agents · /profile/agents/_shared.md",
        "  + description: Original",
        "global · named · /reviewer.md",
        "  ~ description: Original → Updated",
        "  ~ model: old-model → new-model",
      ]);
    } else if (scenario.emptyFirstFragment) {
      const firstVisible = inspectedSections!.find(
        (section) => section.content === "definition body",
      );
      assert.ok(firstVisible, JSON.stringify(inspectedSections));
      assert.ok(firstVisible.changes?.length, JSON.stringify(inspectedSections));
      assert.equal(
        inspectedSections!.some((section) => section.content === ""),
        false,
      );
    }
  }
});

test("Managed Lead Details separate the active snapshot from the disk profile", async () => {
  const choices = ["roles", "lead:managed-lead", "details"];
  let active = false;
  const sharedPath = "/workspace/.pi/coordinators/leads/_shared.md";
  let details: any;
  let selectedCwd: string | undefined;
  const definition = {
    ...inspectDefinition("lead", "managed-lead").definition,
    frontmatter: {
      name: "managed-lead",
      inheritGlobalContext: false,
      inheritAncestorContext: false,
      inheritProjectContext: true,
    },
    body: "Updated disk instructions",
  };
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    selectMenu: async () => choices.shift(),
    getThinkingLevel: () => "high",
    agentDefinitionEnabled: () => true,
    getSystemPromptOptions: () => ({ contextFiles: [] }),
    inspectDefinition: () => ({
      definition,
      layers: [
        {
          scope: "project",
          audience: "leads",
          path: sharedPath,
          supplied: { thinking: "high" },
          after: { thinking: "high" },
          body: definition.body,
          bodyAction: "replace",
        },
      ],
      bodyFragments: [{ path: sharedPath, scope: "project", body: definition.body }],
    }),
    expandDefinitionBodyFragments: (fragments: Array<{ body: string }>) =>
      fragments.map(({ body }) => body),
    roleActive: () => false,
    isCurrentChief: () => false,
    leadExecutionPresentation: () => ({ managed: false, mode: "flexible" }),
    leadExecutionDefinition: () =>
      active ? { ...definition, body: "Saved instructions" } : undefined,
    expandAgentBodyFiles: (body: string) => body,
    roleCharter: () => "Active role contract",
    selectedAgentContextFiles: (_definition: unknown, cwd: string) => {
      selectedCwd = cwd;
      return [{ path: "/workspace/AGENTS.md", content: "project context" }];
    },
    agentDefinitionMetadata: () => ({ name: "managed-lead" }),
    formatAgentDefinitions: () => ["Managed Lead metadata"],
    appendDefinitionsEntry: (data: any) => {
      details = data;
    },
  } as any);
  const inspect = () =>
    runtime.openDefinitionsMenu({
      mode: "tui",
      cwd: "/workspace",
      isProjectTrusted: () => true,
      ui: { notify: () => undefined },
    } as any);

  await inspect();
  assert.ok(details, "Details should be appended for the prospective Managed Lead");
  assert.equal(selectedCwd, "/workspace");
  assert.match(details.inspector.summary.join("\n"), /Preview cwd: \/workspace/u);
  assert.match(details.inspector.summary.join("\n"), /Selected Pi context: project/u);
  assert.ok(
    details.inspector.sections.some(
      (section: any) => section.title === "Pi context" && section.source === "/workspace/AGENTS.md",
    ),
  );
  assert.equal(
    details.inspector.sections.filter((section: any) => section.title === "Working directory")
      .length,
    1,
  );
  assert.equal(
    details.inspector.sections.some((section: any) => section.title === "Preview limitation"),
    false,
  );
  assert.match(details.inspector.summary.join("\n"), /Known-input preview only/u);
  const section = (title: string) =>
    details.inspector.sections.find((item: any) => item.title === title);
  assert.equal(section("Managed Lead definition · future launch").content, definition.body);
  assert.equal(section("Managed Lead body"), undefined);

  active = true;
  choices.push("roles", "lead:managed-lead", "details");
  await inspect();
  assert.equal(section("Managed Lead body").content, "Saved instructions");
  assert.equal(section("Runtime role contract").content, "Active role contract");
  const disk = section("Effective Managed Lead profile on disk · may differ from active snapshot");
  assert.ok(disk, "Active Details should also show the on-disk profile");
  assert.equal(disk.content, definition.body);
  assert.equal(disk.source, sharedPath);
  assert.ok(disk.changes.includes(`project · shared: leads · ${sharedPath}`));
});

test("same-named Lead and Manager entries expose only applicable settings", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-definition-menu-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  for (const directory of ["leads", "managers"]) {
    const path = join(root, "coordinators", directory);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "shared.md"), "---\nname: shared\n---\nProfile");
  }
  const choices = [
    "roles",
    "lead:shared",
    undefined,
    "manager:shared",
    undefined,
    undefined,
    undefined,
  ];
  const profileMenus: string[][] = [];
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    nativeLayout: () => {},
    selectMenu: async (_ctx: unknown, title: string, items: (MenuRow & { label: string })[]) => {
      if (title === "Coordinators") {
        for (const row of items.filter(({ value }) => value.endsWith(":shared"))) {
          assert.equal(row.description, "automatic · automatic");
          assert.equal(row.compactHelp, row.description);
        }
        assert.ok(
          items.some(({ value, label }) => value === "lead:shared" && label === "shared (lead)"),
        );
        assert.ok(
          items.some(
            ({ value, label }) => value === "manager:shared" && label === "shared (manager)",
          ),
        );
      }
      if (title.startsWith("shared")) {
        assert.match(title, /global/iu);
        const source =
          profileMenus.length === 0
            ? /Manager.*fresh.*saved session.*resume/iu
            : /Pi.*launch.*resume/iu;
        for (const row of items.slice(0, 2)) {
          assert.equal(row.description, "automatic");
          assert.match(row.help!, source);
          assert.equal(row.compactHelp, row.help);
        }
        profileMenus.push(items.map(({ value }) => value));
      }
      return choices.shift();
    },
    inspectDefinition,
    getThinkingLevel: () => "high",
  } as any);
  await runtime.openDefinitionsMenu({
    model: { provider: "example", id: "demo" },
    isProjectTrusted: () => false,
    ui: { notify: () => undefined },
  } as any);
  assert.deepEqual(profileMenus, [
    ["model", "thinking", "details"],
    ["model", "thinking", "details"],
  ]);
});

test("Coordinator Details show current prompt inputs in composition order", async () => {
  const choices = ["roles", "manager:manager", "details", undefined, undefined];
  const menus: { title: string; value?: string }[] = [];
  let displayed: string[] | undefined;
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "core-lead",
    selectMenu: async (_ctx: unknown, title: string, items: MenuRow[]) => {
      const value = choices.shift();
      if (value === "details") {
        assert.doesNotMatch(title, /editing/iu);
        assert.deepEqual(
          items.map((item) => item.value),
          ["details"],
        );
      }
      menus.push({ title, value });
      return value;
    },
    getThinkingLevel: () => "high",
    agentDefinitionEnabled: () => true,
    getSystemPromptOptions: () => ({
      contextFiles: [{ path: "/workspace/AGENTS.md", content: "Current project context" }],
    }),
    inspectDefinition: () => ({
      definition: {
        ...inspectDefinition("manager", "manager").definition,
        frontmatter: { name: "manager" },
        body: "Manager profile",
      },
      layers: [],
      bodyFragments: [],
    }),
    expandDefinitionBodyFragments: () => [],
    roleActive: (role: string) => role === "manager",
    isCurrentChief: () => false,
    roleCharter: () => "Verified manager contract",
    leadExecutionPresentation: () => ({
      managed: false,
      mode: "flexible",
    }),
    leadExecutionDefinition: () => undefined,
    executionPrompt: () => undefined,
    selectedAgentContextFiles: () => [],
    agentDefinitionMetadata: () => ({ name: "manager" }),
    formatAgentDefinitions: () => ["Manager metadata"],
    appendDefinitionsEntry: (data: any) => {
      displayed = [
        ...data.inspector.summary,
        ...data.inspector.sections.flatMap((section: any) =>
          [section.title, section.source, ...(section.changes ?? []), section.content].filter(
            Boolean,
          ),
        ),
      ];
    },
  } as any);
  await runtime.openDefinitionsMenu({
    mode: "tui",
    cwd: "/workspace",
    isProjectTrusted: () => true,
    ui: { notify: () => undefined },
  } as any);
  assert.deepEqual(
    menus.slice(0, 3).map(({ value }) => value),
    ["roles", "manager:manager", "details"],
  );
  const lines = displayed!.join("\n");
  const base = lines.indexOf("Pi base prompt");
  const context = lines.indexOf("Current project context");
  const contract = lines.indexOf("Verified manager contract");
  const profile = lines.indexOf("Effective Manager profile on disk");
  const cwd = lines.indexOf("Working directory");
  const runtimeSection = lines.indexOf("Runtime contributions");
  assert.ok(base >= 0 && base < context);
  assert.ok(cwd >= 0 && cwd < contract && contract < profile);
  assert.ok(profile < runtimeSection);
  assert.match(lines, /active-session inputs/u);
});

test("Chief Details use the prompt producer with global-only context", async () => {
  const { chiefGlobalInstructions, chiefSystemPrompt } = await import("../chief-prompt.ts");
  const choices = ["roles", "chief:chief", "details", undefined, undefined];
  let displayed: string[] | undefined;
  const promptOptions = {
    contextFiles: [
      {
        path: "/home/user/.pi/agent/AGENTS.md",
        content: "Global user instruction sentinel",
      },
      {
        path: "/workspace/AGENTS.md",
        content: "Project context sentinel must be excluded",
      },
    ],
  };
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    selectMenu: async () => choices.shift(),
    getThinkingLevel: () => "high",
    agentDefinitionEnabled: () => true,
    getSystemPromptOptions: () => promptOptions,
    inspectDefinition: () => ({
      definition: {
        ...inspectDefinition("chief", "chief").definition,
        frontmatter: { name: "chief" },
        body: "Chief profile sentinel",
      },
      layers: [],
      bodyFragments: [
        {
          path: "/profile.md",
          scope: "bundled",
          body: "Chief profile sentinel",
        },
      ],
    }),
    expandDefinitionBodyFragments: (fragments: Array<{ body: string }>) =>
      fragments.map(({ body }) => body),
    roleActive: () => false,
    isCurrentChief: () => false,
    chiefGlobalInstructions: (options: typeof promptOptions) =>
      chiefGlobalInstructions(options, "/home/user/.pi/agent"),
    chiefSystemPrompt: (options: typeof promptOptions, body: string) =>
      chiefSystemPrompt(options, body, "Chief role contract sentinel", "/home/user/.pi/agent"),
    leadExecutionPresentation: () => ({
      managed: false,
      mode: "flexible",
    }),
    leadExecutionDefinition: () => undefined,
    executionPrompt: () => undefined,
    selectedAgentContextFiles: () => [],
    agentDefinitionMetadata: () => ({ name: "chief" }),
    formatAgentDefinitions: () => ["Chief metadata"],
    appendDefinitionsEntry: (data: any) => {
      displayed = [
        ...data.inspector.summary,
        ...data.inspector.sections.flatMap((section: any) =>
          [section.title, section.source, ...(section.changes ?? []), section.content].filter(
            Boolean,
          ),
        ),
      ];
    },
  } as any);
  await runtime.openDefinitionsMenu({
    mode: "tui",
    cwd: "/workspace",
    isProjectTrusted: () => true,
    ui: { notify: () => undefined },
  } as any);

  const details = displayed!.join("\n");
  assert.match(details, /Prospective Chief instructions/u);
  assert.match(details, /Global user instruction sentinel/u);
  assert.doesNotMatch(details, /Project context sentinel/u);
  assert.match(details, /project context excluded/u);
  assert.ok(
    details.indexOf("Chief role contract sentinel") < details.indexOf("Chief profile sentinel"),
  );
  assert.ok(
    details.indexOf("Chief profile sentinel") < details.indexOf("Global user instruction sentinel"),
  );
});

test("Definitions lists and displays misplaced-definition warnings without editing them", async () => {
  const first = {
    category: "agent",
    name: "first",
    frontmatter: { name: "first" },
  } as any;
  const warning =
    "/agent/agents/manager.md: definition belongs in /agent/coordinators/managers/manager.md; file excluded from discovery";
  const menus: { title: string; items: any[] }[] = [];
  const notices: [string, string | undefined][] = [];
  const results = ["agents", "__definition_warnings__", undefined, undefined];
  const runtime = createLeadCommandRuntime({
    definitionEditing: () => "tui",
    contextAgentDefinitions: async (_ctx: unknown, onWarning?: (message: string) => void) => {
      onWarning?.(warning);
      return {
        definitions: [first],
        roleDefinitions: [],
        projectTrusted: true,
      };
    },
    selectMenu: async (_ctx: unknown, title: string, items: any[]) => {
      menus.push({ title, items });
      return results.shift();
    },
    agentDefinitionEnabled: () => true,
    getThinkingLevel: () => "high",
  } as any);
  await runtime.openDefinitionsMenu({
    isProjectTrusted: () => false,
    ui: {
      notify: (message: string, level?: string) => notices.push([message, level]),
    },
  } as any);
  const list = menus.find(({ title }) => title === "Agents")!;
  assert.deepEqual(
    list.items.map(({ value }) => value),
    ["__definition_warnings__", "first"],
  );
  assert.match(list.items[0].label, /1 misplaced definition/u);
  assert.equal(list.items[0].help, warning);
  assert.deepEqual(notices, [[warning, "warning"]]);
  assert.equal(
    menus.some(({ title }) => title === "Agent: first"),
    false,
  );
});

test("Coordinator inventory explains ignored filenames only in applicable scopes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "herdsman-flat-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q", root]);
  const global = join(root, "coordinators");
  mkdirSync(join(global, "leads"), { recursive: true });
  writeFileSync(join(global, "chief.md"), "---\nname: chief\n---\nChief");
  writeFileSync(join(global, "_shared.md"), "---\nthinking: high\n---\n");
  writeFileSync(join(global, "custom.example.md"), "invalid");
  writeFileSync(join(global, "custom.md"), "---\nname: custom\n---\nProfile");
  for (const dir of [".pi", ".git/pi-herdsman"]) {
    const path = join(root, dir, "coordinators");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "broken.md"), "---\nname: [broken\n---\n");
  }

  const inspect = async (trusted: boolean) => {
    const notices: string[] = [];
    let list: MenuRow[] = [];
    const choices = ["roles", "__definition_warnings__", undefined, undefined];
    const runtime = createLeadCommandRuntime({
      definitionEditing: () => "tui",
      selectMenu: async (_ctx: unknown, title: string, rows: MenuRow[]) => {
        if (title === "Coordinators") {
          list = rows;
          if (!rows.some(({ value }) => value === "__definition_warnings__")) choices.length = 0;
        }
        return choices.shift();
      },
    } as any);
    await runtime.openDefinitionsMenu({
      cwd: root,
      isProjectTrusted: () => trusted,
      ui: { notify: (message: string) => notices.push(message) },
    } as any);
    return { notices, list };
  };
  const untrusted = await inspect(false);
  assert.equal(untrusted.notices.length, 1);
  assert.match(
    untrusted.notices[0]!,
    /global: coordinators\/custom.md is ignored.*coordinators\/leads\/.*coordinators\/managers\//u,
  );
  assert.ok(!untrusted.list.some(({ value }) => value === "lead:custom"));
  const trusted = await inspect(true);
  assert.equal(trusted.notices.length, 3);
  assert.match(trusted.notices[1]!, /project: coordinators\/broken.md is ignored/u);
  assert.match(trusted.notices[2]!, /private: coordinators\/broken.md is ignored/u);

  renameSync(join(global, "custom.md"), join(global, "leads", "custom.md"));
  const moved = await inspect(false);
  assert.deepEqual(moved.notices, []);
  assert.ok(moved.list.some(({ value }) => value === "lead:custom"));
});

function shutdownFixture(role = "lead") {
  const ctx = fakeContext() as any;
  const summaries: string[] = [];
  const notices: string[] = [];
  const stopped: string[] = [];
  let aborted = 0;
  let herdFinished = 0;
  const lease = { claim: { pid: 1, id: "shutdown-admission" }, release() {} };
  const signal = new AbortController().signal;
  const controller = {
    sessionSignal: () => signal,
    workspaceId: () => WORKSPACE,
    agentSnapshotView: async (): Promise<{ stateIssues: unknown[]; visible: any[] }> => ({
      stateIssues: [],
      visible: [],
    }),
    withQuiescedTree: async (
      _ctx: unknown,
      owner: string,
      workspace: string,
      operation: (held: ReadonlySet<string>) => Promise<unknown>,
    ) => {
      const release = claimDelegationLock(workspace, owner);
      try {
        return await operation(new Set([`${workspace}\0${owner}`]));
      } finally {
        release();
      }
    },
    stopOwnedAgentsForSession: async () => ({
      complete: true,
      summary: "No owned agents running.",
      closures: [],
    }),
  };
  const manager =
    role === "manager"
      ? {
          workspaceId: WORKSPACE,
          repoKey: "project",
          canonicalRepoKey: "project",
        }
      : undefined;
  const host = {
    identity: async () => ({
      role,
      session: ctx.sessionManager.getSessionId(),
      generation: "1",
      manager,
    }),
    projectGroup: async () => ({
      primaryWorkspaceId: WORKSPACE,
      repoKey: "project",
      workspaceIds: [WORKSPACE],
    }),
    assertChief: async () => {},
    reports: async (
      _ctx?: unknown,
      _inventory?: unknown,
      _agents?: unknown,
      _incompatible?: unknown,
      _options?: { shutdown: Array<{ role: string; session: string; reason: string }> },
    ): Promise<any[]> => [],
    admission: () => lease,
    startupRecords: (): CoordinatorStartupInventory => ({ records: [], problems: [] }),
    reconcileStartup: async (
      _ctx: unknown,
      _record: CoordinatorStartupInventory["records"][number],
      _options: Parameters<typeof reconcileCoordinatorStartup>[3],
    ): Promise<StartupReconciliation> => ({ status: "unresolved", reason: "not verified" }),
    verifyStartupReady: async (_ctx: unknown, _record: unknown, _target: unknown) => false,
    managerLaunches: () => ({ complete: true, sessions: [] }),
    resolveTarget: () => ({ role: "lead" as const, sessionId: "ordinary" }),
    controller: () => controller,
    project: () => ({
      persistStopClosures: async () => 0,
      stop: async (
        session: string,
        _ctx: unknown,
        _signal: unknown,
        _assignment: unknown,
        _target: unknown,
        _observe: unknown,
        verify: () => Promise<void>,
      ) => {
        await verify();
        stopped.push(session);
      },
      stopCoordinatorExecution: async (
        target: { sessionId: string },
        _ctx: unknown,
        verify: () => Promise<void>,
        _signal: unknown,
        _observe: unknown,
        guardStop?: () => Promise<void>,
      ) => {
        await verify();
        await guardStop?.();
        stopped.push(target.sessionId);
      },
    }),
  };
  const hierarchyShutdown = createHierarchyShutdown(host as any);
  ctx.signal = AbortSignal.abort();
  ctx.ui.notify = (message: string) => notices.push(message);
  ctx.ui.confirm = async () => false;
  ctx.abort = () => {
    assert.equal(hierarchyShutdown.blocksRootAgents(), true);
    aborted++;
  };
  const runtime = createLeadCommandRuntime({
    hierarchyShutdown,
    isLead: () => role === "lead",
    presentStopSummary: (summary: string) => summaries.push(summary),
    maybeFinishHerdRun: async () => {
      herdFinished++;
    },
  } as any);
  return {
    ctx,
    hierarchyShutdown,
    summaries,
    notices,
    stopped,
    controller,
    host,
    signal,
    aborted: () => aborted,
    herdFinished: () => herdFinished,
    stop: () => runtime.confirmAndStopHierarchy(ctx),
  };
}

test("Lead shutdown does not verify empty inventory while delegation is locked", async () => {
  const env = shutdownFixture();
  const release = claimDelegationLock(WORKSPACE, env.ctx.sessionManager.getSessionId());
  try {
    await env.stop();
    assert.match(env.summaries[0]!, /blocked.*already in progress/);
    assert.equal(env.aborted(), 0);
  } finally {
    release();
  }
});

test("Lead shutdown does not report an unresolved mailbox as empty", async () => {
  const env = shutdownFixture();
  env.controller.agentSnapshotView = async () => ({ stateIssues: [{}], visible: [] });
  env.ctx.ui.confirm = async (_title: string, summary: string) => {
    assert.match(summary, /could not be verified/);
    return false;
  };
  await env.stop();
  assert.deepEqual(env.summaries, []);
  assert.equal(env.aborted(), 0);
});

test("Lead shutdown reopens confirmation if the empty scope changes", async () => {
  const env = shutdownFixture();
  let snapshots = 0;
  env.controller.agentSnapshotView = async (_ctx?: unknown, scope?: { kind: string }) => {
    assert.deepEqual(scope, { kind: "root" });
    return { stateIssues: [], visible: snapshots++ ? [{ listed: { state: "working" } }] : [] };
  };
  let confirmations = 0;
  env.ctx.ui.confirm = async () => {
    confirmations++;
    return false;
  };
  await env.stop();
  assert.equal(confirmations, 1);
  assert.match(env.notices[0]!, /Execution changed/);
  assert.deepEqual(env.summaries, []);
  assert.equal(env.aborted(), 0);
});

test("Human shutdown uses session-lifetime cancellation and stops only the verified descendants", async () => {
  for (const role of ["lead", "manager", "chief"]) {
    const env = shutdownFixture(role);
    const report = (lead: string, relationship: string) => ({
      role: "lead",
      lead,
      relationship,
      instanceId: "instance",
      workspaceId: WORKSPACE,
      paneId: lead,
      tabId: "tab",
      branch: relationship === "assigned" ? "feature" : undefined,
      agentCounts: { total: 0 },
    });
    env.host.reports = async () =>
      [report("assigned", "assigned"), report("ordinary", "supervised")].filter(
        ({ lead }) => !env.stopped.includes(lead),
      );
    const own = [{ listed: { state: "working" } }];
    if (role === "lead")
      env.controller.agentSnapshotView = async () => ({ stateIssues: [], visible: own });
    env.ctx.ui.confirm = async (title: string, summary: string) => {
      assert.equal(
        title,
        {
          lead: "Stop all agents?",
          manager: "Stop project hierarchy?",
          chief: "Stop supervised hierarchy?",
        }[role],
      );
      assert.match(summary, /This session remains open/);
      return true;
    };
    await env.stop();
    assert.equal(env.aborted(), 1);
    assert.deepEqual(env.stopped, role === "lead" ? [] : ["assigned", "ordinary"]);
    assert.equal(env.herdFinished(), role === "lead" ? 1 : 0);
    if (role !== "lead") assert.match(env.summaries[0]!, /Stopped 2 Leads/);
  }
});

test("Chief targeted shutdown stops only an exact, confirmed direct Lead subtree", async (t) => {
  const expected = {
    direct: ["complete", undefined],
    nested: ["blocked", /not a currently verified Chief direct report/],
    noninteractive: ["blocked", /requires interactive confirmation/],
    declined: ["blocked", /was not confirmed/],
    replaced: ["blocked", /confirmed direct report changed/],
    remains: ["partial", /unverified stop effects/i],
  } as const;
  for (const [scenario, [status, reason]] of Object.entries(expected)) {
    await t.test(scenario, async () => {
      const env = shutdownFixture("chief");
      const ordinary = {
        lead: "ordinary",
        instanceId: "instance",
        presenceClaimId: "claim",
        workspaceId: WORKSPACE,
        paneId: "pane",
        tabId: "tab",
      };
      let confirmations = 0;
      let admissions = 0;
      env.host.admission = () => {
        admissions++;
        return { claim: { pid: 1, id: "shutdown-admission" }, release() {} };
      };
      env.host.reports = async () => {
        const visible = scenario === "remains" || !env.stopped.includes(ordinary.lead);
        return [
          {
            role: "manager",
            session: "manager",
            leads: scenario === "nested" ? [{ ...ordinary, session: ordinary.lead }] : [],
          },
          { ...ordinary, role: "lead", lead: "unselected" },
          ...(scenario !== "nested" && visible ? [{ ...ordinary, role: "lead" }] : []),
        ];
      };
      env.controller.withQuiescedTree = async () => assert.fail("Chief's Agent tree was touched");
      env.ctx.shutdown = () => assert.fail("Chief was asked to shut down");
      env.ctx.hasUI = scenario !== "noninteractive";
      env.ctx.ui.confirm = async (_title: string, summary: string) => {
        assert.equal(admissions, 0);
        confirmations++;
        assert.match(summary, /lead:0000000000/);
        if (scenario === "replaced") ordinary.presenceClaimId = "replacement";
        return scenario !== "declined";
      };
      const outcome = await env.hierarchyShutdown.execute(
        env.ctx,
        { kind: "chief_target", target: "lead:0000000000" },
        env.signal,
      );
      assert.equal(outcome.status, status, JSON.stringify(outcome));
      if (reason) assert.match(outcome.reason ?? "", reason);
      assert.equal(confirmations, ["nested", "noninteractive"].includes(scenario) ? 0 : 1);
      assert.deepEqual(env.stopped, ["direct", "remains"].includes(scenario) ? ["ordinary"] : []);
      if (scenario === "remains") {
        assert.deepEqual(outcome.remaining, [
          { role: "lead", session: "ordinary", reason: "Execution remains in the selected scope" },
        ]);
      }
    });
  }
});

test("Chief shutdown settles only a verified ready attempt before stopping its exact Lead", async () => {
  for (const scenario of ["unverified", "ready", "generation changed"] as const) {
    const verified = scenario !== "unverified";
    const env = shutdownFixture("chief");
    const observation = {
      role: "lead",
      lead: "ordinary",
      instanceId: "instance",
      presenceClaimId: "claim",
      workspaceId: WORKSPACE,
      paneId: "pane",
      tabId: "tab",
    };
    const attempt: CoordinatorStartAttempt = {
      version: 2,
      role: "lead",
      phase: "claimed",
      launchId: "launch",
      sessionId: observation.lead,
      sessionFile: "/workspace/session.jsonl",
      checkoutPath: "/workspace",
      workspaceId: observation.workspaceId,
      paneId: observation.paneId,
      tabId: observation.tabId,
      terminalId: "terminal",
      createdAt: 1,
      admission: { pid: 1, id: "admission" },
    };
    let settled = false;
    let admitted = false;
    const checks: boolean[] = [];
    env.ctx.hasUI = true;
    env.ctx.ui.confirm = async () => {
      assert.equal(admitted, false);
      assert.equal(settled, false);
      return true;
    };
    env.host.admission = () => {
      admitted = true;
      return { claim: { pid: 1, id: "shutdown-admission" }, release() {} };
    };
    env.host.startupRecords = () => ({ records: settled ? [] : [attempt], problems: [] });
    env.host.reports = async () => (env.stopped.length ? [] : [observation]);
    let readinessChecks = 0;
    env.host.verifyStartupReady = async (_ctx, current, target) => {
      assert.equal(current, attempt);
      assert.deepEqual(target, {
        role: "lead",
        sessionId: observation.lead,
        instanceId: observation.instanceId,
        workspaceId: observation.workspaceId,
        tabId: observation.tabId,
        paneId: observation.paneId,
        presenceClaimId: observation.presenceClaimId,
      });
      readinessChecks++;
      return verified && !(scenario === "generation changed" && readinessChecks > 3);
    };
    env.host.reconcileStartup = async (_ctx, current, options) => {
      const settle = options.mode === "settle";
      if (settle) {
        assert.equal(options.admission.id, "shutdown-admission");
        await options.revalidate();
      }
      assert.equal(current, attempt);
      const ready = await options.verifyReady?.(attempt);
      assert.equal(admitted, settle);
      checks.push(settle);
      settled = !!ready && settle;
      return ready ? { status: "ready" } : { status: "unresolved", reason: "not verified" };
    };
    const outcome = await env.hierarchyShutdown.execute(
      env.ctx,
      { kind: "chief_target", target: "lead:0000000000" },
      env.signal,
    );
    assert.equal(outcome.status, scenario === "ready" ? "complete" : "blocked");
    assert.deepEqual(checks, verified ? [false, true] : [false]);
    assert.deepEqual(env.stopped, scenario === "ready" ? ["ordinary"] : []);
    if (scenario === "generation changed")
      assert.match(outcome.remaining[0]?.reason ?? "", /generation changed/);
  }
});

test("Shutdown reconciles relevant historical evidence without treating unknown scope as absent", async (t) => {
  for (const scenario of [
    "absent",
    "changed",
    "declined",
    "outside project",
    "unknown scope",
    "Manager guard",
    "empty shortcut",
  ] as const) {
    await t.test(scenario, async () => {
      const env = shutdownFixture(scenario === "outside project" ? "manager" : "chief");
      const record = {
        version: 1,
        ...(scenario === "Manager guard"
          ? {}
          : { role: "assigned-lead" as const, assignmentRepoKey: "other", branch: "other-branch" }),
        sessionId: "historical",
        canonicalRepoKey: "other",
        checkoutPath: "/other",
        workspaceId: "other-workspace",
        paneId: "other-pane",
        tabId: "other-tab",
        createdAt: 1,
      } as const;
      let settled = false;
      let confirmed = false;
      const modes: string[] = [];
      env.host.startupRecords = () => ({
        records: settled ? [] : [record],
        problems: scenario === "unknown scope" ? [{ reason: "unreadable" }] : [],
      });
      env.host.reconcileStartup = async (_ctx, current, options) => {
        assert.equal(current, record);
        assert.equal(options.verifyReady, undefined);
        modes.push(options.mode);
        if (options.mode === "settle") {
          assert.equal(confirmed, true);
          await options.revalidate();
          if (scenario === "changed") return { status: "unresolved", reason: "Placement changed" };
          settled = true;
        }
        return { status: "absent" };
      };
      env.ctx.hasUI = true;
      env.ctx.ui.confirm = async () => {
        assert.equal(settled, false);
        confirmed = scenario !== "declined";
        return confirmed;
      };
      if (scenario === "empty shortcut") {
        await env.stop();
        assert.deepEqual(modes, ["preview", "preview"]);
        assert.equal(confirmed, false);
        assert.equal(settled, false);
        return;
      }
      const outcome = await env.hierarchyShutdown.execute(
        env.ctx,
        scenario === "outside project"
          ? { kind: "human_descendants" }
          : { kind: "chief_descendants" },
        env.signal,
      );
      assert.deepEqual(
        modes,
        {
          absent: ["preview", "settle"],
          changed: ["preview", "settle"],
          declined: ["preview"],
          "outside project": [],
          "unknown scope": [],
          "Manager guard": [],
        }[scenario],
      );
      assert.equal(
        outcome.status,
        ["absent", "outside project"].includes(scenario) ? "complete" : "blocked",
      );
      if (scenario === "changed") assert.equal(outcome.remaining[0]?.reason, "Placement changed");
      if (scenario === "unknown scope") assert.match(outcome.reason ?? "", /unknown scope/);
      if (scenario === "Manager guard")
        assert.match(outcome.remaining[0]?.reason ?? "", /repository-scoped/);
    });
  }
});

test("Chief broad tool shutdown confirms staff identity before admission", async (t) => {
  for (const kind of ["chief_descendants", "chief_all"] as const) {
    const scenarios = ["confirmed", "headless", "declined", "new child", "replacement"] as const;
    for (const scenario of scenarios) {
      await t.test(`${kind}: ${scenario}`, async () => {
        const env = shutdownFixture("chief");
        let confirmations = 0;
        let admissions = 0;
        let ownedStops = 0;
        let shutdowns = 0;
        let expanded = false;
        let instanceId = "original";
        const placement = { workspaceId: WORKSPACE, paneId: "pane", tabId: "tab" };
        env.host.reports = async () =>
          env.stopped.includes("manager")
            ? []
            : [
                {
                  ...placement,
                  role: "manager",
                  session: "manager",
                  instanceId,
                  leads: expanded
                    ? [{ ...placement, session: "incoming-lead", instanceId: "incoming" }]
                    : [],
                },
              ];
        env.host.admission = () => {
          admissions++;
          return { claim: { pid: 1, id: "shutdown-admission" }, release() {} };
        };
        env.controller.stopOwnedAgentsForSession = async () => {
          ownedStops++;
          return { complete: true, summary: "Settled", closures: [] };
        };
        env.ctx.shutdown = () => shutdowns++;
        env.ctx.hasUI = scenario !== "headless";
        env.ctx.ui.confirm = async (title: string, summary: string) => {
          assert.equal(title, "Stop supervised hierarchy?");
          assert.match(summary, /Chief's owned Agent tree/);
          assert.equal(summary.includes("request Chief shutdown"), kind === "chief_all");
          assert.equal(admissions, 0);
          assert.equal(env.hierarchyShutdown.blocksRootAgents(), false);
          confirmations++;
          if (scenario === "new child") expanded = true;
          if (scenario === "replacement") instanceId = "replacement";
          return scenario !== "declined";
        };
        const outcome = await env.hierarchyShutdown.execute(env.ctx, { kind }, env.signal);
        const changed = scenario === "new child" || scenario === "replacement";
        const success = scenario === "confirmed";
        assert.equal(confirmations, scenario === "headless" ? 0 : 1);
        assert.equal(admissions, changed || success ? 1 : 0);
        assert.equal(
          outcome.status,
          success ? (kind === "chief_all" ? "shutdown_requested" : "complete") : "blocked",
          JSON.stringify(outcome),
        );
        if (changed) assert.match(outcome.reason ?? "", /confirmed staff scope changed/);
        assert.deepEqual(env.stopped, success ? ["manager"] : []);
        assert.equal(ownedStops, success ? 1 : 0);
        assert.equal(shutdowns, success && kind === "chief_all" ? 1 : 0);
        assert.equal(env.aborted(), 0);
        env.hierarchyShutdown.releasePendingAdmission();
      });
    }
  }
});

test("Incomplete Manager discovery cannot close an unverified report or claim complete", async () => {
  const env = shutdownFixture("manager");
  env.host.reports = async (_ctx, _inventory, _agents, _incompatible, options) => {
    options!.shutdown.push({
      role: "lead",
      session: "unknown-lead",
      reason: "Lead presence changed",
    });
    return [];
  };
  env.ctx.ui.confirm = async (_title: string, summary: string) => {
    assert.match(summary, /could not be verified/);
    return true;
  };
  await env.stop();
  assert.deepEqual(env.stopped, []);
  assert.match(env.summaries[0]!, /blocked[\s\S]*Lead presence changed/);
});

test("Human confirmation does not authorize a different initiating generation", async () => {
  const env = shutdownFixture("lead");
  env.controller.agentSnapshotView = async () => ({
    stateIssues: [],
    visible: [{ listed: { state: "working" } }],
  });
  env.ctx.ui.confirm = async () => {
    const prior = await env.host.identity();
    env.host.identity = async () => ({ ...prior, generation: "2" });
    return true;
  };
  await env.stop();
  assert.equal(env.aborted(), 0);
  assert.match(env.summaries[0]!, /Initiating session or role changed/);
});
