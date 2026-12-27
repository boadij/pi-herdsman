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
      "tsconfig.json",
      "scripts/build.mjs",
      "scripts/node-target.mjs",
      "scripts/build-herdr-core-observer.sh",
    ])
      cpSync(join(source, name), join(root, name));
    for (const name of ["bin", "extension", "node_modules"])
      symlinkSync(join(source, name), join(root, name));
    // Exercise the native build path without a Rust cache or App.
    const cargo = join(root, "cargo-fixture");
    writeFileSync(
      cargo,
      '#!/bin/sh\nset -eu\nfor target do :; done\nmkdir -p "$target/release"\nprintf fixture > "$target/release/herdr-core-observer"\n',
      { mode: 0o700 },
    );
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      npm_config_cache: join(root, "npm-cache"),
      CARGO: join(root, "unexpected-cargo"),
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
    run("npm", ["run", "build", "--", "--portable"]);
    const entry = join(root, "dist", "index.js");
    const portableEntry = join(realpathSync(root), "dist", "index.js");
    const helper = `herdr-core-observer-${process.platform}-${process.arch}`;
    assert.equal(realpathSync(entry), portableEntry);
    assert.equal(existsSync(join(root, "dist", helper)), false);
    if (["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch)) {
      const coreEnv = {
        ...env,
        HC_TERMINAL_ID: "t1",
        HC_TERMINAL_SOCKET: "/fixture.sock",
      };
      run("npm", ["run", "build"], { ...env, CARGO: cargo });
      const normal = realpathSync(entry);
      assert.notEqual(normal, portableEntry);
      const normalDirectory = dirname(normal);
      assert.equal(dirname(normalDirectory), join(realpathSync(root), ".core-build"));
      for (const path of [
        "designer.js",
        "designer.js.map",
        "designer-companion.js",
        "designer-companion.js.map",
        "designer-helper.js",
        "designer-helper.js.map",
        "designer/app.js",
        "designer/app.css",
        "designer/serve-owner.mjs",
      ])
        assert.equal(realpathSync(join(root, "dist", path)), join(normalDirectory, path));
      const observer = join(normalDirectory, helper);
      assert.equal(statSync(observer).mode & 0o777, 0o755);
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      const original = statSync(normal).ino;
      const cached = join(root, ".core-build", "cargo-target", "release", "herdr-core-observer");
      assert.equal(readFileSync(cached, "utf8"), "fixture");
      assert.notEqual(statSync(cached).ino, statSync(observer).ino);
      run("npm", ["run", "build"], { ...coreEnv, CARGO: cargo });
      assert.notEqual(realpathSync(entry), normal);
      assert.equal(statSync(normal).ino, original);
      assert.equal(readFileSync(observer, "utf8"), "fixture");
      run("npm", ["run", "prepack"], coreEnv);
      assert.equal(realpathSync(entry), portableEntry);
      run(process.execPath, ["scripts/build.mjs"], { ...coreEnv, npm_lifecycle_event: "" });
      assert.equal(realpathSync(entry), portableEntry);
      assert.equal(existsSync(join(root, "dist", helper)), false);
      assert.equal(statSync(normal).ino, original);
    }
  },
);
