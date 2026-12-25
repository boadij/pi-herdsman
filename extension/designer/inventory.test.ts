import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectDefinition } from "../agent-definitions.ts";
import { readDesignerInventory, readDesignerSharedSources } from "./inventory.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "herdsman-inventory-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("Designer projects real traces without expanding prompts and respects editing scope", (t) => {
  const root = fixture(t);
  writeFileSync(
    join(root, "_shared.md"),
    "---\nthinking: high\nbodyMode: append\n---\n@./missing.txt",
  );
  const tui = readDesignerInventory({ editing: "tui" });
  assert.equal(tui.shared.length, 5);
  assert.ok(tui.shared.every(({ scope, readOnly }) => scope === "global" && !readOnly));
  assert.deepEqual(
    tui.shared.filter(({ present }) => present).map(({ audience }) => audience),
    ["all"],
  );
  const agents = tui.audiences.find(({ audience }) => audience === "agents")!;
  assert.deepEqual(
    agents.sources.map(({ audience, present }) => [audience, present]),
    [
      ["all", true],
      ["agents", false],
    ],
  );
  assert.ok(agents.recipients.some(({ name }) => name === "reviewer"));
  for (const entry of tui.definitions) {
    const { category, name } = entry.definition;
    assert.deepEqual(entry, inspectDefinition(category, name));
  }
  const core = readDesignerInventory({ editing: "core-lead" });
  assert.deepEqual(
    core.shared.filter(({ readOnly }) => !readOnly).map(({ audience }) => audience),
    ["agents"],
  );
  const restricted = readDesignerInventory({ editing: "restricted" });
  assert.deepEqual(
    restricted.definitions,
    tui.definitions.filter(({ definition }) => definition.category !== "agent"),
  );
  assert.equal(restricted.shared.length, 4);
  assert.ok(restricted.audiences.every(({ audience }) => audience !== "agents"));
  assert.ok(restricted.shared.every(({ audience, readOnly }) => audience !== "agents" && readOnly));
});

test("Leads inherit ordered shared sources while keeping named overrides in real traces", (t) => {
  const root = fixture(t);
  const coordinators = join(root, "coordinators");
  const leads = join(coordinators, "leads");
  mkdirSync(leads, { recursive: true });
  writeFileSync(join(root, "_shared.md"), "---\nthinking: low\n---\n");
  writeFileSync(join(coordinators, "_shared.md"), "---\nthinking: medium\n---\n");
  writeFileSync(join(leads, "_shared.md"), "---\nthinking: high\n---\n");
  writeFileSync(join(leads, "custom.md"), "---\nname: custom\nthinking: off\n---\n");
  const { definitions, audiences } = readDesignerInventory({ editing: "tui" });
  const view = audiences.find(({ audience }) => audience === "leads")!;
  assert.deepEqual(
    view.sources.map(({ audience }) => audience),
    ["all", "coordinators", "leads"],
  );
  assert.ok(view.recipients.every(({ category }) => category === "lead"));
  assert.ok(view.recipients.some(({ name }) => name === "custom"));
  const custom = definitions.find(({ definition }) => definition.name === "custom")!;
  assert.deepEqual(
    custom.layers.map(({ supplied }) => supplied.thinking),
    ["low", "medium", "high", "off"],
  );
  assert.equal(custom.definition.frontmatter.thinking, "off");
});

test("shared recovery survives malformed settings and unrelated strict discovery errors", (t) => {
  const root = fixture(t);
  const path = join(root, "_shared.md");
  writeFileSync(path, "---\nmodel: [secret\n---\n");
  assert.throws(() => readDesignerInventory({ editing: "tui" }));
  const invalid = readDesignerSharedSources({ editing: "tui" }).find((s) => s.path === path)!;
  assert.equal(invalid.present, true);
  assert.ok(invalid.diagnostic && invalid.diagnostic.length <= 512);
  assert.equal(invalid.readOnly, undefined);
  assert.doesNotMatch(JSON.stringify(invalid), /secret/u);
  writeFileSync(path, "---\nmodel: secret\n---\n");
  const leads = join(root, "coordinators", "leads");
  mkdirSync(leads, { recursive: true });
  writeFileSync(join(leads, "custom.md"), "---\nname: custom\nagents: [missing-agent]\n---\n");
  assert.throws(
    () => readDesignerInventory({ editing: "tui" }),
    /references missing agent definition missing-agent/u,
  );
  const valid = readDesignerSharedSources({ editing: "tui" }).find((s) => s.path === path)!;
  assert.equal(valid.present, true);
  assert.equal(valid.diagnostic, undefined);
  assert.doesNotMatch(JSON.stringify(valid), /secret/u);
});

test(
  "Designer refuses redirected definition files",
  { skip: process.platform === "win32" },
  (t) => {
    const root = fixture(t);
    mkdirSync(join(root, "agents"));
    symlinkSync(join(root, "missing"), join(root, "agents", "redirect.md"));
    assert.throws(() => readDesignerInventory({ editing: "tui" }), /symlinked definition/u);
    symlinkSync(join(root, "missing"), join(root, "_shared.md"));
    const sources = readDesignerSharedSources({ editing: "tui" });
    const guarded = sources.find(({ audience }) => audience === "all")!;
    assert.equal(guarded.present, null);
    assert.ok(guarded.readOnly && guarded.diagnostic);
    assert.ok(sources.some(({ present }) => present === false));
    assert.throws(() => readDesignerInventory({ editing: "tui" }), /symlinked definition/u);
  },
);
