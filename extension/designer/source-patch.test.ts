import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { patchSource } from "./source-patch.ts";

test("patching one declaration preserves source bytes, comments and relative references", () => {
  const source =
    "\uFEFF---\r\n# defaults\r\nthinking:  'low'  # keep\r\nextensions: [./a.ts]\r\n---\r\n\r\n@../guide.md\r\n";
  const updated = patchSource(source, { field: "thinking", value: false });
  assert.equal(updated, source.replace("'low'", "false"));
  assert.equal(
    patchSource(updated, { field: "thinking", value: null }),
    source.replace("thinking:  'low'  ", ""),
  );
  assert.equal(
    patchSource(source, { field: "description", value: "a: b # c" }),
    source.replace("extensions: [./a.ts]", 'extensions: [./a.ts]\r\ndescription: "a: b # c"'),
  );
});

test("block collections distinguish modifiers, clear and inherit without expanding paths", () => {
  const source = "---\nname: scout\nextensions:\n  - ./base.ts\n\n# next\nenabled: true\n---\n";
  const value = ["+../more.ts", "-./base.ts"];
  const modified = patchSource(source, { field: "extensions", value });
  assert.deepEqual(parseFrontmatter(modified).frontmatter, {
    name: "scout",
    extensions: value,
    enabled: true,
  });
  const cleared = patchSource(modified, { field: "extensions", value: [] });
  assert.equal(cleared, source.replace("extensions:\n  - ./base.ts", "extensions: []"));
  assert.equal(
    patchSource(cleared, { field: "extensions", value: null }),
    cleared.replace("extensions: []\n", ""),
  );
});

test("permission mapping round-trips nested JSON through Pi", () => {
  const source = "---\npermission:\n  read: allow\n---\n";
  const value = { read: { paths: ["./src"], enabled: true } };
  const updated = patchSource(source, { field: "permission", value });
  assert.deepEqual(parseFrontmatter(updated).frontmatter, { permission: value });
});

test("body edits keep frontmatter, separator, final newline and literal prompt references", () => {
  const source = "---\r\nbodyMode: append\r\n---\r\n\r\nold\r\n";
  assert.equal(
    patchSource(source, { field: "body", value: "@./local.md\n---\nMore" }),
    source.replace("old", "@./local.md\r\n---\r\nMore"),
  );
  assert.equal(patchSource(source, { field: "body", value: null }), source.replace("old", ""));
  assert.equal(patchSource("---\n---", { field: "body", value: "Text" }), "---\n---\nText");
});

test("declines ambiguous syntax and identity changes rather than losing comments or keys", () => {
  for (const header of [
    '"tools": [read]',
    "tools: |\n  read",
    "tools:\n  - read # keep",
    "tools: [read]\ntools: []",
  ]) {
    assert.throws(() =>
      patchSource("---\n" + header + "\n---\n", { field: "tools", value: ["find"] }),
    );
  }
  for (const field of ["name", "tools:\nenabled"]) {
    assert.throws(() => patchSource("---\nname: scout\n---", { field, value: "other" }));
  }
});
