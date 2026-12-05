import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const source = fileURLToPath(new URL("../", import.meta.url));

test(
  "Core Lead prepares isolated generations and reuses a complete current build after npm build",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "herdsman-core-build-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const name of [
      ".gitignore",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "bin",
      "extension",
      "scripts",
    ])
      cpSync(join(source, name), join(root, name), { recursive: true });
    symlinkSync(join(source, "node_modules"), join(root, "node_modules"));
    // Exercise the real distribution, builder shell, and launcher bundle without a Rust cache or App.
    const cargo = join(root, "cargo-fixture");
    writeFileSync(
      cargo,
      '#!/bin/sh\nset -eu\nfor target do :; done\nmkdir "$target/release"\nprintf fixture > "$target/release/core-a3-observer-macos"\n',
      { mode: 0o700 },
    );
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      CARGO: cargo,
      HC_TERMINAL_ID: "",
      HC_TERMINAL_SOCKET: "",
      GIT_CONFIG_GLOBAL: join(root, "unused-global-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const run = (file, args, environment = env) =>
      execFileSync(file, args, {
        cwd: root,
        env: environment,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    const node = (...args) => run(process.execPath, args);
    const prepare = () =>
      node(
        "--input-type=module",
        "-e",
        'import { prepareCoreLead } from "./scripts/core-lead.mjs"; console.log(await prepareCoreLead());',
      );
    run("git", ["init", "-q"]);

    const first = prepare();
    assert.equal(existsSync(join(root, "dist")), false);
    assert.equal(prepare(), first);
    const firstIndex = statSync(join(first, "index.js")).ino;
    const firstLauncher = readFileSync(join(first, "core-app-lead.js"), "utf8");
    assert.equal(readFileSync(join(first, "core-a3-observer-macos"), "utf8"), "fixture");

    appendFileSync(join(root, "bin/core-app-lead.ts"), '\nconsole.error("STALE_FIXTURE");\n');
    const second = prepare();
    assert.notEqual(first, second);
    assert.match(readFileSync(join(second, "core-app-lead.js"), "utf8"), /STALE_FIXTURE/);
    assert.equal(readFileSync(join(first, "core-app-lead.js"), "utf8"), firstLauncher);
    assert.equal(statSync(join(first, "index.js")).ino, firstIndex);

    run("npm", ["run", "build"]);
    assert.equal(prepare(), second);
    assert.equal(existsSync(join(root, "dist", "core-app-lead.js")), false);
    let distIndex = statSync(join(root, "dist", "index.js")).ino;
    if (process.platform === "darwin") {
      const coreEnv = {
        ...env,
        HERDR_ENV: "",
        HC_TERMINAL_ID: "t1",
        HC_TERMINAL_SOCKET: "/fixture.sock",
      };
      const entry = join(root, "dist", "index.js");
      run("npm", ["run", "build"], coreEnv);
      const normal = realpathSync(entry);
      assert.notEqual(normal, join(realpathSync(root), "dist", "index.js"));
      const normalDirectory = dirname(normal);
      assert.equal(dirname(normalDirectory), join(realpathSync(root), ".core-build"));
      const observer = join(normalDirectory, "core-a3-observer-macos");
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      assert.equal(existsSync(join(normalDirectory, "core-app-lead.js")), false);
      const original = statSync(normal).ino;
      run("npm", ["run", "build"], coreEnv);
      assert.notEqual(realpathSync(entry), normal);
      assert.equal(statSync(normal).ino, original);
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      assert.equal(prepare(), second);
      run("npm", ["run", "prepack"], coreEnv);
      assert.equal(realpathSync(entry), join(realpathSync(root), "dist", "index.js"));
      assert.equal(existsSync(join(root, "dist", "core-a3-observer-macos")), false);
      assert.equal(statSync(normal).ino, original);
      distIndex = statSync(entry).ino;
    }
    rmSync(join(second, "core-a3-observer-macos"));
    const repaired = prepare();
    assert.notEqual(repaired, second);
    assert.equal(prepare(), repaired);
    assert.equal(statSync(join(root, "dist", "index.js")).ino, distIndex);
    assert.equal(statSync(join(first, "index.js")).ino, firstIndex);

    const module = join(root, "bin/review-repomix.ts");
    writeFileSync(module, 'console.error("IGNORED_BUNDLE_FIRST");\n');
    appendFileSync(join(root, "bin/core-app-lead.ts"), '\nimport "./review-repomix.ts";\n');
    assert.equal(run("git", ["check-ignore", "bin/review-repomix.ts"]), "bin/review-repomix.ts");
    const imported = prepare();
    assert.match(readFileSync(join(imported, "core-app-lead.js"), "utf8"), /IGNORED_BUNDLE_FIRST/);
    writeFileSync(module, 'console.error("IGNORED_BUNDLE_EDITED");\n');
    const importedEdit = prepare();
    assert.notEqual(importedEdit, imported);
    assert.match(
      readFileSync(join(importedEdit, "core-app-lead.js"), "utf8"),
      /IGNORED_BUNDLE_EDITED/,
    );

    const definition = "agents/review-repomix.md";
    const sourceDefinition = join(root, "extension", definition);
    const body = (marker) =>
      "---\nname: review-repomix\ndescription: Review fixture\n---\n\n" + marker + "\n";
    writeFileSync(sourceDefinition, body("first version"));
    assert.equal(
      run("git", ["check-ignore", "extension/" + definition]),
      "extension/" + definition,
    );
    const added = prepare();
    assert.equal(readFileSync(join(added, definition), "utf8"), body("first version"));
    writeFileSync(sourceDefinition, body("edited version"));
    const edited = prepare();
    rmSync(sourceDefinition);
    const removed = prepare();
    assert.notEqual(edited, added);
    assert.equal(readFileSync(join(edited, definition), "utf8"), body("edited version"));
    assert.notEqual(removed, edited);
    assert.equal(existsSync(join(removed, definition)), false);
    assert.equal(prepare(), removed);
    assert.equal(readFileSync(join(added, definition), "utf8"), body("first version"));
    assert.equal(readFileSync(join(edited, definition), "utf8"), body("edited version"));
  },
);
