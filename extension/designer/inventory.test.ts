import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { inspectDefinition } from "../agent-definitions.ts";
import { readDesignerInventory } from "./inventory.ts";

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
  assert.ok(restricted.shared.every(({ audience, readOnly }) => audience !== "agents" && readOnly));
});

test("inventory rejects broken Coordinator references", (t) => {
  const leads = join(fixture(t), "coordinators", "leads");
  mkdirSync(leads, { recursive: true });
  writeFileSync(join(leads, "custom.md"), "---\nname: custom\nagents: [missing-agent]\n---\n");
  assert.throws(
    () => readDesignerInventory({ editing: "tui" }),
    /references missing agent definition missing-agent/u,
  );
});

test(
  "Designer refuses redirected definition files",
  { skip: process.platform === "win32" },
  (t) => {
    const root = fixture(t);
    mkdirSync(join(root, "agents"));
    symlinkSync(join(root, "missing"), join(root, "agents", "redirect.md"));
    assert.throws(() => readDesignerInventory({ editing: "tui" }), /symlinked definition/u);
  },
);
