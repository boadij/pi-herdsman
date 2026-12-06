import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
  "Core development builds retain immutable generations and prepack stays portable",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "herdsman-core-build-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const name of [
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "bin",
      "extension",
      "scripts",
    ])
      cpSync(join(source, name), join(root, name), { recursive: true });
    symlinkSync(join(source, "node_modules"), join(root, "node_modules"));
    // Exercise the native build path without a Rust cache or App.
    const cargo = join(root, "cargo-fixture");
    writeFileSync(
      cargo,
      '#!/bin/sh\nset -eu\nfor target do :; done\nmkdir "$target/release"\nprintf fixture > "$target/release/herdr-core-observer-macos"\n',
      { mode: 0o700 },
    );
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      CARGO: cargo,
      HERDR_ENV: "",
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
    run("npm", ["run", "build"]);
    const entry = join(root, "dist", "index.js");
    assert.equal(realpathSync(entry), join(realpathSync(root), "dist", "index.js"));
    assert.equal(existsSync(join(root, "dist", "herdr-core-observer-macos")), false);
    if (process.platform === "darwin") {
      const coreEnv = {
        ...env,
        HERDR_ENV: "",
        HC_TERMINAL_ID: "t1",
        HC_TERMINAL_SOCKET: "/fixture.sock",
      };
      run("npm", ["run", "build"], coreEnv);
      const normal = realpathSync(entry);
      assert.notEqual(normal, join(realpathSync(root), "dist", "index.js"));
      const normalDirectory = dirname(normal);
      assert.equal(dirname(normalDirectory), join(realpathSync(root), ".core-build"));
      const observer = join(normalDirectory, "herdr-core-observer-macos");
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      const original = statSync(normal).ino;
      run("npm", ["run", "build"], coreEnv);
      assert.notEqual(realpathSync(entry), normal);
      assert.equal(statSync(normal).ino, original);
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      run("npm", ["run", "prepack"], coreEnv);
      assert.equal(realpathSync(entry), join(realpathSync(root), "dist", "index.js"));
      assert.equal(existsSync(join(root, "dist", "herdr-core-observer-macos")), false);
      assert.equal(statSync(normal).ino, original);
    }
  },
);
