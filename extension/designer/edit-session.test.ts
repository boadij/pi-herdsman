import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createEditSession } from "./edit-session.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "designer-edit-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return { path: join(root, "_shared.md"), ...createEditSession({ editing: "tui" }) };
}

function rejected(result: unknown) {
  assert.ok(result && typeof result === "object" && "error" in result && result.error);
}

const begin = { type: "begin", selection: { scope: "global", audience: "all" } };

test("Designer saves only the current changed preview and never returns host guards", (t) => {
  const { operation, path } = fixture(t);
  const original = "---\nbodyMode: append\n---\nOriginal instructions";
  writeFileSync(path, original);
  assert.throws(() => operation({ ...begin, selection: { ...begin.selection, path } }));
  const opened = operation(begin);
  assert.ok(opened && "target" in opened);
  assert.equal(opened.body, "Original instructions");
  assert.equal(opened.target.path, path);
  const { draftId } = opened;
  rejected(operation(begin));
  const preview = (revision: number, change: unknown) =>
    operation({ type: "preview", draftId, revision, change });
  const save = (revision: number) => operation({ type: "save", draftId, revision });
  const change = {
    patches: [
      { field: "body", value: "Edited" },
      { field: "bodyMode", value: "append" },
    ],
  };
  const proposal = preview(2, change);
  assert.ok(proposal && "canSave" in proposal && proposal.canSave, JSON.stringify(proposal));
  const resumed = operation({ type: "draft" });
  assert.ok(resumed && "preview" in resumed);
  assert.deepEqual(resumed.preview?.change, change);
  assert.doesNotMatch(JSON.stringify(resumed), /"(snapshot|context|parentId|sourceGuard)":/u);
  rejected(preview(1, { remove: true }));
  rejected(save(1));
  preview(3, { patches: [] });
  rejected(save(2));
  rejected(save(3));
  preview(4, { raw: original });
  rejected(save(4));
  assert.equal(readFileSync(path, "utf8"), original);
  preview(5, change);
  assert.deepEqual(save(5), { ok: true });
  assert.equal(readFileSync(path, "utf8"), proposal.content);
  assert.equal(operation({ type: "draft" }), null);
  rejected(save(5));
});

test("Shared replacement confirmation follows the prepared preview, including raw Markdown", (t) => {
  const { operation, path } = fixture(t);
  const open = () => {
    const draft = operation(begin);
    assert.ok(draft && "draftId" in draft);
    return draft.draftId;
  };
  let draftId = open();
  function preview(revision: number, change: unknown, action: string) {
    const result = operation({ type: "preview", draftId, revision, change });
    assert.ok(result && "canSave" in result && result.canSave, JSON.stringify(result));
    assert.equal(result.replacement, action === "replace");
    const reviewer = result.after.find((x) => x.definition.name === "reviewer");
    assert.equal(reviewer?.layers.find((x) => x.path === path)?.bodyAction, action);
    assert.equal(
      reviewer?.bodyFragments.some((x) => x.scope === "bundled"),
      action !== "replace",
    );
    return result.content;
  }
  const save = (revision: number, confirmReplacement?: number) =>
    operation({
      type: "save",
      draftId,
      revision,
      ...(confirmReplacement === undefined ? {} : { confirmReplacement }),
    });
  const body = { field: "body", value: "New instructions" };
  const mode = { field: "bodyMode", value: "replace" };
  preview(1, { patches: [body, mode] }, "replace");
  rejected(save(1));
  assert.equal(existsSync(path), false);
  preview(2, { patches: [mode] }, "inherit");
  const appended = preview(3, { patches: [body] }, "append");
  assert.deepEqual(save(3), { ok: true });
  assert.equal(readFileSync(path, "utf8"), appended);
  draftId = open();
  preview(1, { raw: "---\nbodyMode: replace\n---\nFirst" }, "replace");
  const raw = "---\nbodyMode: replace\n---\nSecond";
  preview(2, { raw }, "replace");
  rejected(save(2));
  rejected(save(2, 1));
  assert.equal(readFileSync(path, "utf8"), appended);
  assert.deepEqual(save(2, 2), { ok: true });
  assert.equal(readFileSync(path, "utf8"), raw);
});

test("Editor projects only tools as resolver tokens without rewriting untouched declarations", (t) => {
  const { operation, path } = fixture(t);
  for (const [source, tokens] of [
    ["+find,read", ["+find", "read"]],
    ["  +find ", ["+find"]],
  ] as const) {
    const declarations = 'tools: ["' + source + '"] # keep\nextensions: ["./a,b.ts"]';
    writeFileSync(path, "---\n" + declarations + "\n---\n");
    const draft = operation(begin);
    assert.ok(draft && "frontmatter" in draft);
    assert.deepEqual(draft.frontmatter.tools, tokens);
    assert.deepEqual(draft.frontmatter.extensions, ["./a,b.ts"]);
    const { draftId } = draft;
    const result = operation({
      type: "preview",
      draftId,
      revision: 1,
      change: { patches: [{ field: "thinking", value: "high" }] },
    });
    assert.ok(result && "canSave" in result && result.canSave, JSON.stringify(result));
    assert.ok(result.content?.includes(declarations));
    operation({ type: "discard", draftId });
  }
});

test("Designer supports repair without inventory, retains rejected saves and guards removal", (t) => {
  const { operation, path } = fixture(t);
  writeFileSync(path, "---\nbodyMode: invalid\n---\n");
  assert.throws(() => operation({ type: "inventory" }));
  const shared = operation({ type: "shared" });
  assert.ok(
    Array.isArray(shared) &&
      shared.some((item) => item.path === path && item.present && item.diagnostic),
  );
  const options = operation({ type: "options" });
  assert.ok(options && "scopes" in options && options.scopes?.[0].audiences.includes("all"));
  const leads = join(dirname(path), "coordinators", "leads");
  mkdirSync(leads, { recursive: true });
  writeFileSync(join(leads, "other.md"), "---\nname: other\nagents: [missing-agent]\n---\n");
  const repair = operation(begin);
  assert.ok(repair && "draftId" in repair && repair.diagnostic);
  const request = { draftId: repair.draftId, revision: 1 };
  const raw = "---\nbodyMode: append\n---\nRepaired";
  operation({ type: "preview", ...request, change: { raw } });
  assert.deepEqual(operation({ type: "save", ...request }), { ok: true });
  assert.equal(readFileSync(path, "utf8"), raw);
  assert.throws(() => operation({ type: "inventory" }), /missing-agent/u);
  const remove = () => {
    const next = operation(begin);
    assert.ok(next && "draftId" in next);
    const draftId = next.draftId;
    operation({ type: "preview", draftId, revision: 1, change: { remove: true } });
    return { type: "save", draftId, revision: 1 };
  };
  const stale = remove();
  writeFileSync(path, raw + " externally");
  rejected(operation(stale));
  assert.equal(readFileSync(path, "utf8"), raw + " externally");
  assert.deepEqual(operation({ type: "discard", draftId: stale.draftId }), { ok: true });
  assert.deepEqual(operation(remove()), { ok: true });
  assert.equal(existsSync(path), false);
});
