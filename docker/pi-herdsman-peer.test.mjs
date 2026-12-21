import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import resolver from "./herdsman-package.cjs";

function fixture(fn) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "peer-launcher-"));
  const agent = join(home, ".pi/agent");
  mkdirSync(agent, { recursive: true });
  const settings = (packages) =>
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages }));
  const packageAt = (root, marker = "local", name = "pi-herdsman") => {
    mkdirSync(join(root, "dist"), { recursive: true });
    const manifest = { name, version: "1.0.0", pi: { extensions: ["./dist/index.js"] } };
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(root, "dist/index.js"), "");
    writeFileSync(
      join(root, "dist/peer-bridge.js"),
      `process.stdout.write(${JSON.stringify(marker)} + JSON.stringify(process.argv.slice(2))); process.stdin.pipe(process.stderr); process.exitCode = 17;`,
    );
    return manifest;
  };
  const run = (dir = "") =>
    spawnSync("sh", [resolve("docker/pi-herdsman-peer"), "one", "two words"], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: dir,
      },
      input: "input\n",
      encoding: "utf8",
    });
  try {
    fn({ home, agent, settings, packageAt, run });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("launcher selects configured npm package and forwards the process contract for agent directory forms", () => {
  fixture(({ home, agent, settings, packageAt, run }) => {
    for (const [dir, setting] of [
      [agent, ""],
      [join(home, "custom"), "~/custom"],
      [join(home, "url"), pathToFileURL(join(home, "url")).href],
    ]) {
      packageAt(join(dir, "npm/node_modules/pi-herdsman"), "npm");
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ packages: ["npm:pi-herdsman@1.0"] }),
      );
      const result = run(setting);
      assert.equal(result.status, 17);
      assert.equal(result.stdout, 'npm["one","two words"]');
      assert.equal(result.stderr, "input\n");
    }
    settings([]);
    assert.match(run().stderr, /no supported Herdsman/);
  });
});

test("launcher resolves selected local packages and rejects ambiguous selections", () => {
  fixture(({ home, agent, settings, packageAt, run }) => {
    const npm = join(agent, "npm/node_modules/pi-herdsman");
    const local = join(home, "dev/herdsman");
    const other = join(home, "other");
    const second = join(home, "second");
    packageAt(npm, "npm");
    packageAt(local);
    packageAt(other, "other", "other");
    packageAt(second);
    // Both native and slash-separated drive paths must resolve like the file URL.
    for (const source of new Set([local, local.replaceAll("\\", "/"), pathToFileURL(local).href])) {
      assert.equal(resolver.inspect(agent, [source]).bridge, join(local, "dist/peer-bridge.js"));
    }
    const rel = relative(agent, local);
    for (const [packages, marker] of [
      [[local], "local"],
      [[rel], "local"],
      [[{ source: rel }], "local"],
      [
        [
          {
            source: "npm:pi-herdsman",
            extensions: ["./dist/index.js"],
            skills: [],
          },
        ],
        "npm",
      ],
      [[{ source: rel, extensions: ["./dist/index.js"] }], "local"],
      [
        [
          {
            source: rel,
            extensions: ["+dist/index.js"],
            skills: ["+skills/agent-definitions/SKILL.md"],
          },
        ],
        "local",
      ],
      [[{ source: rel, extensions: [] }], "local"],
      [[{ source: rel, extensions: ["-dist/index.js"] }], "local"],
      [[rel, local], "local"],
      [[other, "npm:pi-herdsman"], "npm"],
      [["npm:pi-herdsman", "npm:pi-herdsman@1"], "npm"],
    ]) {
      settings(packages);
      const result = run();
      assert.equal(result.status, 17, JSON.stringify(packages));
      assert.ok(result.stdout.startsWith(marker));
    }
    for (const packages of [
      ["npm:pi-herdsman", local],
      [local, second],
      [local, "/opt/pi-herdsman"],
      ["npm:pi-herdsman", "/opt/pi-herdsman"],
    ]) {
      settings(packages);
      const result = run();
      assert.match(result.stderr, /multiple Herdsman package sources/);
      assert.equal(result.status, 1);
    }
    for (const extensions of ["./dist/index.js", ["+dist/index.js", 1]]) {
      settings([{ source: local, extensions }]);
      const result = run();
      assert.equal(result.status, 1);
      assert.match(result.stderr, /invalid Herdsman extension filter/);
    }

    settings([{ source: rel, extensions: ["+dist/index.js"] }]);
    packageAt(local, "rebuilt");
    const rebuilt = run();
    assert.equal(rebuilt.status, 17);
    assert.equal(rebuilt.stdout, 'rebuilt["one","two words"]');
    settings(["git:https://example.invalid/repo", "https://example.invalid/repo"]);
    assert.match(run().stderr, /no supported Herdsman/);
    writeFileSync(join(agent, "settings.json"), "{");
    assert.equal(run().status, 1);
  });
});

test("unresolved local packages defer selection unless a supported source is explicit", () => {
  fixture(({ home, agent, settings, packageAt, run }) => {
    const local = join(home, "checkout");
    const other = join(home, "pi-herdsman");
    packageAt(other, "other", "other");
    packageAt(join(agent, "npm/node_modules/pi-herdsman"), "npm");
    assert.equal(resolver.inspect(agent, [other]).kind, "none");
    mkdirSync(local);
    for (const manifest of [undefined, "{"]) {
      if (manifest) writeFileSync(join(local, "package.json"), manifest);
      assert.equal(resolver.inspect(agent, [other, local]).kind, "uncertain");
      settings([other, local]);
      const failed = run();
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      settings([local, "npm:pi-herdsman"]);
      assert.equal(run().stdout, 'npm["one","two words"]');
    }
  });
});

const nativeLayout = {
  skip:
    process.platform === "win32" &&
    "Container builds require POSIX symlink targets, UID and mode checks",
};

function publish(root) {
  const cache = join(root, ".core-build");
  chmodSync(root, 0o700);
  chmodSync(join(root, "package.json"), 0o600);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const generation = mkdtempSync(join(cache, "normal-"));
  const dist = join(root, "dist");
  chmodSync(dist, 0o700);
  for (const name of ["index.js", "peer-bridge.js"]) {
    const link = join(dist, name);
    rmSync(link, { force: true });
    const target = join(generation, name);
    writeFileSync(target, "process.stdout.write(process.argv[1])", { mode: 0o600 });
    symlinkSync(relative(dist, target), link);
  }
  return generation;
}

test(
  "launcher executes the concrete bridge from the current native generation after each build",
  nativeLayout,
  () => {
    fixture(({ home, agent, settings, packageAt, run }) => {
      const root = join(home, "checkout");
      packageAt(root);
      settings(["~/checkout"]);
      for (let build = 0; build < 2; build++) {
        const generation = publish(root);
        const selected = resolver.inspect(agent, [root]);
        assert.equal(selected.kind, "local");
        assert.equal(selected.index, join(generation, "index.js"));
        assert.equal(selected.bridge, join(generation, "peer-bridge.js"));
        const result = run();
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, selected.bridge);
      }
    });
  },
);

test(
  "native entries require direct links into one intact, trusted generation",
  nativeLayout,
  () => {
    fixture(({ home, agent, settings, packageAt, run }) => {
      const root = join(home, "checkout");
      packageAt(root);
      settings([root]);
      const dist = join(root, "dist");
      const link = join(dist, "index.js");
      const previous = publish(root);
      const generation = publish(root);
      const index = join(generation, "index.js");
      const reject = (reason) =>
        assert.equal(resolver.inspect(agent, [root]).kind, "invalid-local", reason);
      const outside = join(home, "index.js");
      writeFileSync(outside, "");
      rmSync(link);
      writeFileSync(link, "");
      reject("mixed portable and native");
      for (const target of [
        index,
        relative(dist, outside),
        relative(dist, join(previous, "index.js")),
        relative(dist, join(generation, "peer-bridge.js")),
        "./" + relative(dist, index),
      ]) {
        rmSync(link);
        symlinkSync(target, link);
        reject(target);
      }
      rmSync(link);
      symlinkSync(relative(dist, index), link);
      assert.equal(resolver.inspect(agent, [root]).kind, "local");
      for (const path of [
        home,
        root,
        dist,
        join(root, ".core-build"),
        generation,
        index,
        join(generation, "peer-bridge.js"),
      ]) {
        chmodSync(path, 0o770);
        reject(path);
        chmodSync(path, 0o700);
      }
      assert.equal(resolver.inspect(agent, [root]).kind, "local");
      rmSync(index);
      reject("broken index");
      const result = run();
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      symlinkSync(outside, index);
      reject("redirected leaf");
      rmSync(index);
      writeFileSync(index, "", { mode: 0o600 });
      const moved = join(home, "moved");
      renameSync(generation, moved);
      symlinkSync(moved, generation);
      reject("redirected generation");
    });
  },
);

test("launcher rejects selected manifests without the runtime identity and declaration", () => {
  fixture(({ home, agent, settings, packageAt, run }) => {
    const local = join(home, "local");
    for (const [source, root, invalid] of [
      [
        "npm:pi-herdsman",
        join(agent, "npm/node_modules/pi-herdsman"),
        [
          { name: "other" },
          { version: "" },
          { version: 1 },
          { pi: undefined },
          { pi: { extensions: "./dist/index.js" } },
          { pi: { extensions: ["./other.js"] } },
        ],
      ],
      [local, local, [{ version: undefined }]],
    ]) {
      const valid = packageAt(root);
      settings([source]);
      for (const fields of invalid) {
        const manifest = { ...valid, ...fields };
        writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
        const result = run();
        assert.equal(result.status, 1, JSON.stringify(manifest));
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /invalid package manifest/);
      }
    }
  });
});

test("launcher rejects invalid builds and symlinks in selected package paths", () => {
  for (const [local, relativePath] of [
    ...[
      "npm",
      "npm/node_modules",
      "npm/node_modules/pi-herdsman",
      "npm/node_modules/pi-herdsman/package.json",
      "npm/node_modules/pi-herdsman/dist",
      "npm/node_modules/pi-herdsman/dist/index.js",
      "npm/node_modules/pi-herdsman/dist/peer-bridge.js",
    ].map((p) => [false, p]),
    ...["", "package.json", "dist", "dist/index.js", "dist/peer-bridge.js"].map((p) => [true, p]),
  ])
    fixture(({ home, agent, settings, packageAt, run }) => {
      const root = local ? join(home, "local") : join(agent, "npm/node_modules/pi-herdsman");
      packageAt(root);
      settings([local ? root : "npm:pi-herdsman"]);
      const target = local ? join(root, relativePath) : join(agent, relativePath);
      const outside = join(home, "outside");
      renameSync(target, outside);
      symlinkSync(outside, target);
      assert.equal(run().status, 1, relativePath);
    });
  fixture(({ home, settings, packageAt, run }) => {
    const root = join(home, "local");
    packageAt(root);
    settings([root]);
    rmSync(join(root, "dist/index.js"));
    assert.equal(run().status, 1);
    writeFileSync(join(root, "package.json"), '{"name":"other"}');
    assert.equal(run().status, 1);
  });
});
