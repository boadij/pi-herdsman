import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readGitWorktreeInventory, WORKTREE_PROVISIONING_LOCK_REASON } from "./git-worktree.ts";
import { provisionCowWorktree } from "./worktree-materialization.ts";

const realCopy = fs.copyFile;
const supported =
  process.platform === "linux" &&
  /^git version 2\.(?:4[7-9]|[5-9][0-9])\./.test(
    spawnSync("git", ["--version"], { encoding: "utf8" }).stdout ?? "",
  );
const errno = (code: string) => Object.assign(new Error(code), { code });

async function fixture(t: TestContext, algorithm = "sha1") {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "herdsman-cow-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repository = join(root, "primary");
  const directory = join(root, "cow");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "global"),
    LC_ALL: "C",
  };
  const exec: ExtensionAPI["exec"] = async (command, args, options) => {
    assert.equal(command, "git");
    options?.signal?.throwIfAborted();
    const result = spawnSync(command, args, {
      cwd: options?.cwd ?? root,
      env,
      encoding: "utf8",
      timeout: options?.timeout ?? 5_000,
      maxBuffer: options?.maxBuffer ?? 8 * 1024 * 1024,
    });
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      code: result.status ?? 1,
      killed: result.signal !== null,
      truncated: (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS",
    };
  };
  const run = async (cwd: string, ...args: string[]) => {
    const result = await exec("git", args, { cwd });
    assert.equal(result.code, 0, args.join(" ") + ": " + result.stderr);
    return result.stdout.trimEnd();
  };
  const git = (...args: string[]) => run(repository, ...args);
  await run(
    root,
    "init",
    "-q",
    "--template=",
    "-b",
    "main",
    "--object-format=" + algorithm,
    repository,
  );
  await git("config", "user.name", "Fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await fs.writeFile(join(repository, "raw"), "pinned bytes\n");
  await git("add", ".");
  await git("commit", "-qm", "initial");
  const commit = async () => {
    await git("add", ".");
    await git("commit", "-qm", "fixture data");
  };
  const options = {
    repository,
    directory,
    canonicalRepoKey: join(repository, ".git"),
    branch: "topic",
    base: "main",
    seedPaths: [] as string[],
    revalidate: async () => {},
  };
  return {
    root,
    repository,
    directory,
    exec,
    git,
    run,
    commit,
    options,
    inventory: () => readGitWorktreeInventory({ exec }, { cwd: repository }),
  };
}

function injectCopy(t: TestContext, action?: (src: string, dest: string) => Promise<void>) {
  return t.mock.method(fs, "copyFile", async (src: string, dest: string, flags: number) => {
    assert.equal(flags, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
    await action?.(src, dest);
    // Test stand-in only; real execution always requests a strict reflink.
    await realCopy(src, dest, constants.COPYFILE_EXCL);
  });
}

test(
  "linked CoW checkout matches native checkout (SHA-256, existing branch, literal names, conversions)",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t, "sha256");
    const names = ["-leading space* [literal]", "executable", "eol.txt", "symbolic"];
    await fs.writeFile(join(f.repository, names[0]!), "literal\n");
    await fs.writeFile(join(f.repository, "executable"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(join(f.repository, "eol.txt"), "one\ntwo\n");
    await fs.symlink("raw", join(f.repository, "symbolic"));
    await fs.writeFile(join(f.repository, ".gitattributes"), "eol.txt text eol=crlf\n");
    await f.commit();
    await f.git("checkout-index", "--force", "--", "eol.txt");
    await f.git("branch", "topic");
    const oracle = join(f.root, "oracle");
    await f.git("worktree", "add", "--quiet", "-b", "oracle", oracle, "main");
    const cloned: string[] = [];
    injectCopy(t, async (src, dest) => {
      if (basename(dest) !== ".reflink-probe") cloned.push(basename(src));
      if (basename(dest) === names[0]) throw errno("EOPNOTSUPP");
    });
    const path = await provisionCowWorktree(f, { ...f.options, base: "missing-base" });
    assert.ok(path);
    assert.ok(cloned.includes(names[0]!));
    assert.ok(!cloned.includes("eol.txt") && !cloned.includes("symbolic"));
    for (const name of names) {
      assert.deepEqual(await fs.readFile(join(path, name)), await fs.readFile(join(oracle, name)));
      assert.equal(
        (await fs.lstat(join(path, name))).mode,
        (await fs.lstat(join(oracle, name))).mode,
      );
    }
    assert.equal(await fs.readlink(join(path, "symbolic")), "raw");
    assert.equal(await f.run(path, "status", "--porcelain"), "");
    assert.equal((await f.inventory())?.find((item) => item.path === path)?.locked, undefined);
  },
);

test(
  "different or dirty primary falls back before registration; permission errors never fall back",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    await f.git("branch", "other-commit");
    await f.git("commit", "--allow-empty", "-qm", "second");
    const copy = injectCopy(t, async () => {
      throw errno("EPERM");
    });
    assert.equal(await provisionCowWorktree(f, { ...f.options, base: "other-commit" }), undefined);
    await fs.writeFile(join(f.repository, "raw"), "dirty\n");
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    await fs.writeFile(join(f.repository, "raw"), "pinned bytes\n");
    assert.equal(copy.mock.callCount(), 0);
    await assert.rejects(provisionCowWorktree(f, f.options), /strict reflink probe.*EPERM/);
    assert.deepEqual(await fs.readdir(f.directory), []);
    assert.equal((await f.inventory())?.length, 1);
  },
);

test(
  "known unsupported probe returns undefined and removes only its private empty target",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.directory);
    await fs.writeFile(join(f.directory, "preserve"), "pre-existing");
    injectCopy(t, async () => {
      throw errno("EXDEV");
    });
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    assert.deepEqual(await fs.readdir(f.directory), ["preserve"]);
    assert.equal((await f.inventory())?.length, 1);
  },
);

test(
  "uncertain or failed registration and cancellation preserve native Git state",
  { skip: !supported },
  async (t) => {
    for (const mode of ["fatal-copy", "abort", "truncated-add"])
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        const controller = new AbortController();
        injectCopy(t, async (_, dest) => {
          if (mode === "fatal-copy" && basename(dest) !== ".reflink-probe") throw errno("EIO");
        });
        const exec: ExtensionAPI["exec"] = async (command, args, options) => {
          const result = await f.exec(command, args, options);
          if (args[0] === "worktree" && args[1] === "add") {
            assert.equal(result.code, 0);
            if (mode === "abort") controller.abort();
            if (mode === "truncated-add") return { ...result, truncated: true };
          }
          return result;
        };
        await assert.rejects(
          provisionCowWorktree({ exec }, { ...f.options, signal: controller.signal }),
          /inspect preserved Git state/,
        );
        const actual = (await f.inventory())?.find((entry) => entry.branch === "topic");
        assert.equal(actual?.lockReason, WORKTREE_PROVISIONING_LOCK_REASON);
        assert.equal(actual?.head, await f.git("rev-parse", "main"));
      });
  },
);

test(
  "cloned blob mismatch and supported per-file failure are recovered by native checkout; seed roots are all-or-nothing",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    await fs.writeFile(join(f.repository, ".gitignore"), "/cache*/\n/.env\n");
    await fs.writeFile(join(f.repository, "unsupported"), "native only\n");
    await f.commit();
    for (const root of ["cache-good", "cache-unsupported", "cache-escaped"]) {
      await fs.mkdir(join(f.repository, root));
      await fs.writeFile(join(f.repository, root, "a"), "cache content\n");
    }
    await fs.symlink("a", join(f.repository, "cache-good", "b"));
    await fs.symlink("../raw", join(f.repository, "cache-escaped", "b"));
    await fs.writeFile(join(f.repository, "cache-unsupported", "b"), "unsupported\n");
    await fs.writeFile(join(f.repository, ".env"), "do not inherit\n");
    await fs.writeFile(join(f.repository, "untracked"), "do not inherit\n");
    injectCopy(t, async (src, dest) => {
      if (basename(dest) === "raw") await fs.writeFile(src, "racing source edit!\n");
      if (basename(dest) === "unsupported" || src.endsWith("/cache-unsupported/b"))
        throw errno("EOPNOTSUPP");
    });
    const path = await provisionCowWorktree(f, {
      ...f.options,
      seedPaths: ["cache-good", "cache-unsupported", "cache-escaped", ".env", "untracked"],
      revalidate: async () => {
        const raw = join(f.repository, "raw");
        if ((await fs.readFile(raw, "utf8")) !== "pinned bytes\n")
          await fs.writeFile(raw, "pinned bytes\n");
      },
    });
    assert.ok(path);
    assert.equal(await fs.readFile(join(path, "raw"), "utf8"), "pinned bytes\n");
    assert.equal(await fs.readFile(join(path, "unsupported"), "utf8"), "native only\n");
    assert.equal(await fs.readFile(join(path, "cache-good", "b"), "utf8"), "cache content\n");
    assert.equal(await fs.readlink(join(path, "cache-good", "b")), "a");
    for (const absent of ["cache-unsupported", "cache-escaped", ".env", "untracked"]) {
      await assert.rejects(fs.lstat(join(path, absent)), { code: "ENOENT" });
    }
  },
);

test(
  "post-checkout counterexample: same cwd, args and local status, different cross-repository Git environment",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const other = join(f.root, "other");
    await f.run(f.root, "init", "-q", "--template=", other);
    await fs.mkdir(join(f.repository, "hooks"));
    await fs.writeFile(
      join(f.repository, "hooks", "post-checkout"),
      [
        "#!/bin/sh",
        "set -e",
        "{",
        'printf \'%s\\n\' "$PWD" "$@" "$GIT_DIR"',
        "git rev-parse HEAD",
        "git status --porcelain --untracked-files=no",
        'git -C "$(dirname "$PWD")/other" rev-parse --absolute-git-dir',
        "} >hook-observation",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await f.commit();
    await f.git("config", "core.hooksPath", "hooks");
    const instrumented = join(f.root, "native");
    const separate = join(f.root, "explicit");
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    await f.git("worktree", "add", "--quiet", "-b", "native", instrumented, "main");
    await f.git(
      "worktree",
      "add",
      "--quiet",
      "--no-checkout",
      "--lock",
      "--reason",
      WORKTREE_PROVISIONING_LOCK_REASON,
      "-b",
      "explicit",
      separate,
      "main",
    );
    assert.deepEqual(await fs.readdir(separate), [".git"]);
    const oid = await f.git("rev-parse", "main");
    await f.run(separate, "read-tree", oid);
    await f.run(separate, "checkout-index", "-a", "-u");
    await f.run(
      separate,
      "hook",
      "run",
      "--ignore-missing",
      "post-checkout",
      "--",
      "0".repeat(oid.length),
      oid,
      "1",
    );
    const actual = (await fs.readFile(join(instrumented, "hook-observation"), "utf8"))
      .trimEnd()
      .split("\n");
    const explicit = (await fs.readFile(join(separate, "hook-observation"), "utf8"))
      .trimEnd()
      .split("\n");
    assert.deepEqual(actual, [
      instrumented,
      "0".repeat(oid.length),
      oid,
      "1",
      "",
      oid,
      join(other, ".git"),
    ]);
    const explicitGitDir = join(f.repository, ".git", "worktrees", "explicit");
    assert.deepEqual(explicit, [
      separate,
      "0".repeat(oid.length),
      oid,
      "1",
      explicitGitDir,
      oid,
      explicitGitDir,
    ]);
  },
);

test(
  "preflight refuses ambiguous placement, Git environment, index flags and checkout-affecting hooks",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const copy = injectCopy(t);
    const alias = join(f.root, "source-alias");
    await fs.symlink(f.repository, alias);
    await assert.rejects(
      provisionCowWorktree(f, { ...f.options, directory: join(alias, "cow") }),
      /overlaps a Git checkout/,
    );
    assert.ok(!(await fs.readdir(f.repository)).includes("cow"));
    const previous = process.env.GIT_INDEX_FILE;
    try {
      process.env.GIT_INDEX_FILE = join(f.root, "alternate-index");
      assert.equal(await provisionCowWorktree(f, f.options), undefined);
    } finally {
      if (previous === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previous;
    }
    await f.git("update-index", "--assume-unchanged", "raw");
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    await f.git("update-index", "--no-assume-unchanged", "raw");
    await f.git("config", "extensions.worktreeConfig", "true");
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    await f.git("config", "--unset", "extensions.worktreeConfig");
    await fs.mkdir(join(f.repository, ".git", "hooks"));
    await fs.writeFile(
      join(f.repository, ".git", "hooks", "post-index-change"),
      "#!/bin/sh\nexit 1\n",
      { mode: 0o755 },
    );
    assert.equal(await provisionCowWorktree(f, f.options), undefined);
    assert.equal(copy.mock.callCount(), 0);
    assert.equal((await f.inventory())?.length, 1);
  },
);

test(
  "destination checkout config is checked after registration; ref/config drift never opens an unsafe checkout",
  { skip: !supported },
  async (t) => {
    for (const mode of ["conversion", "core.worktree", "branch movement"])
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        const earlier = await f.git("rev-parse", "HEAD");
        await fs.writeFile(join(f.repository, "raw"), "new bytes\n");
        await f.commit();
        await f.git("branch", "topic");
        const copy = injectCopy(t);
        const exec: ExtensionAPI["exec"] = async (command, args, options) => {
          const result = await f.exec(command, args, options);
          if (args[0] === "worktree" && args[1] === "add") {
            assert.equal(result.code, 0);
            if (mode === "conversion") await f.git("config", "core.autocrlf", "true");
            if (mode === "core.worktree") await f.git("config", "core.worktree", f.repository);
            if (mode === "branch movement") await f.git("update-ref", "refs/heads/topic", earlier);
          }
          return result;
        };
        if (mode === "conversion") {
          const path = await provisionCowWorktree({ exec }, f.options);
          assert.ok(path);
          assert.equal(await fs.readFile(join(path, "raw"), "utf8"), "new bytes\r\n");
        } else {
          await assert.rejects(
            provisionCowWorktree({ exec }, f.options),
            /inspect preserved Git state/,
          );
          const registered = (await f.inventory())?.find((item) => item.branch === "topic");
          assert.equal(registered?.lockReason, WORKTREE_PROVISIONING_LOCK_REASON);
          assert.deepEqual(await fs.readdir(registered.path), [".git"]);
        }
        assert.equal(copy.mock.callCount(), 1); // Probe only; destination always decides raw eligibility.
      });
  },
);

test(
  "configured Git filter commands are ineligible before registration, even when unused",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    const copy = injectCopy(t);
    for (const key of [
      "filter.fixture.process",
      "filter.fixture.smudge",
      "filter.fixture.clean",
      "filter.fixture.required",
    ]) {
      await f.git("config", key, key.endsWith(".required") ? "true" : "false");
      assert.equal(await provisionCowWorktree(f, f.options), undefined);
      await f.git("config", "--unset", key);
    }
    assert.equal(copy.mock.callCount(), 0);
    assert.equal((await f.inventory())?.length, 1);
  },
);

test(
  "checkout configuration and attribute value drift after population prevent unlock",
  { skip: !supported },
  async (t) => {
    for (const mode of ["config", "attribute"])
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        if (mode === "attribute") {
          await fs.writeFile(join(f.repository, ".gitattributes"), "raw text eol=lf\n");
          await f.commit();
          await fs.mkdir(join(f.repository, ".git", "info"), { recursive: true });
        }
        injectCopy(t);
        const exec: ExtensionAPI["exec"] = async (command, args, options) => {
          const result = await f.exec(command, args, options);
          if (args[0] === "hook" && args[1] === "run" && args.includes("post-checkout")) {
            assert.equal(result.code, 0);
            assert.equal(await fs.readFile(join(options!.cwd!, "raw"), "utf8"), "pinned bytes\n");
            if (mode === "config") await f.git("config", "core.autocrlf", "true");
            else
              await fs.writeFile(
                join(f.repository, ".git", "info", "attributes"),
                "raw text eol=crlf\n",
              );
            assert.equal(await f.run(options!.cwd!, "status", "--porcelain"), "");
          }
          return result;
        };
        await assert.rejects(
          provisionCowWorktree({ exec }, f.options),
          /checkout configuration or attributes changed/,
        );
        assert.equal(
          (await f.inventory())?.find((item) => item.branch === "topic")?.lockReason,
          WORKTREE_PROVISIONING_LOCK_REASON,
        );
      });
  },
);

test(
  "revoked seed authorization blocks copying the next root and preserves the lock",
  { skip: !supported },
  async (t) => {
    const f = await fixture(t);
    await fs.writeFile(join(f.repository, ".gitignore"), "/cache-*/\n");
    await f.commit();
    for (const seed of ["cache-first", "cache-next"]) {
      await fs.mkdir(join(f.repository, seed));
      await fs.writeFile(join(f.repository, seed, "entry"), "ignored bytes\n");
    }
    let authorized = true;
    injectCopy(t, async (_, dest) => {
      if (dest.endsWith("/cache-first/entry")) authorized = false;
    });
    await assert.rejects(
      provisionCowWorktree(f, {
        ...f.options,
        seedPaths: ["cache-first", "cache-next"],
        revalidate: async () => {
          if (!authorized) throw new Error("seed authorization revoked");
        },
      }),
      /seed authorization revoked/,
    );
    const entry = (await f.inventory())?.find((item) => item.branch === "topic");
    assert.equal(entry?.lockReason, WORKTREE_PROVISIONING_LOCK_REASON);
    assert.equal(
      await fs.readFile(join(entry.path, "cache-first", "entry"), "utf8"),
      "ignored bytes\n",
    );
    await assert.rejects(fs.lstat(join(entry.path, "cache-next")), { code: "ENOENT" });
  },
);

test(
  "abort around actual Git unlock never reports a ready path or relocks a completed checkout",
  { skip: !supported },
  async (t) => {
    for (const mode of ["before unlock", "after Git unlock"])
      await t.test(mode, async (t) => {
        const f = await fixture(t);
        const controller = new AbortController();
        injectCopy(t);
        let unlocks = 0;
        const exec: ExtensionAPI["exec"] = async (command, args, options) => {
          if (args[0] === "worktree" && args[1] === "unlock") unlocks++;
          const result = await f.exec(command, args, options);
          if (mode === "before unlock" && args.includes("post-checkout") && args[0] === "hook")
            controller.abort();
          if (mode === "after Git unlock" && args[0] === "worktree" && args[1] === "unlock") {
            assert.equal(result.code, 0);
            controller.abort();
          }
          return result;
        };
        await assert.rejects(
          provisionCowWorktree({ exec }, { ...f.options, signal: controller.signal }),
          /inspect preserved Git state/,
        );
        const entry = (await f.inventory())?.find((item) => item.branch === "topic");
        assert.ok(entry);
        assert.equal(
          entry.lockReason,
          mode === "before unlock" ? WORKTREE_PROVISIONING_LOCK_REASON : undefined,
        );
        assert.equal(unlocks, mode === "before unlock" ? 0 : 1);
        assert.equal(await f.run(entry.path, "status", "--porcelain"), "");
      });
  },
);

test(
  "probe prefers tracked data and never copies an ignored representative after revocation",
  { skip: !supported },
  async (t) => {
    for (const tracked of [true, false])
      await t.test(tracked ? "tracked probe" : "ignored-only probe", async (t) => {
        const f = await fixture(t);
        await fs.writeFile(join(f.repository, ".gitignore"), "/cache/\n");
        if (!tracked) {
          // Attribute both tracked files so only the ignored cache is a candidate.
          await fs.writeFile(join(f.repository, ".gitattributes"), "* text\n");
        }
        await f.commit();
        await fs.mkdir(join(f.repository, "cache"));
        await fs.writeFile(join(f.repository, "cache", "entry"), "ignored bytes\n");
        const copied: string[] = [];
        injectCopy(t, async (src) => {
          copied.push(src);
        });
        await assert.rejects(
          provisionCowWorktree(f, {
            ...f.options,
            seedPaths: ["cache"],
            revalidate: async () => {
              throw new Error("seed authorization revoked");
            },
          }),
          /seed authorization revoked/,
        );
        assert.deepEqual(copied, tracked ? [join(f.repository, ".gitignore")] : []);
        assert.deepEqual(await fs.readdir(f.directory), []);
        assert.equal((await f.inventory())?.length, 1);
      });
  },
);
