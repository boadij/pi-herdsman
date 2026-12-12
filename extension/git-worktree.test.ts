import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseGitWorktreeInventory,
  provisionGitWorktree,
  readGitWorktreeInventory,
} from "./git-worktree.ts";
import { sameDirectory } from "./herdr.ts";

test("Git worktree porcelain inventory rejects incomplete or ambiguous records", () => {
  const hash = "a".repeat(40);
  const root = join(tmpdir(), "work-repo");
  const linked = join(tmpdir(), "work-branch");
  assert.deepEqual(
    parseGitWorktreeInventory(
      `worktree ${root}\0HEAD ${hash}\0branch refs/heads/main\0\0worktree ${linked}\0HEAD ${hash}\0branch refs/heads/topic\0\0`,
    ),
    [
      { path: root, head: hash, branch: "main" },
      { path: linked, head: hash, branch: "topic" },
    ],
  );
  assert.equal(parseGitWorktreeInventory(`worktree ${root}\0HEAD ${hash}\0`), undefined);
  assert.equal(
    parseGitWorktreeInventory(
      `worktree ${root}\0HEAD ${hash}\0branch refs/heads/topic\0\0junk\0\0`,
    ),
    undefined,
  );
  assert.deepEqual(
    parseGitWorktreeInventory(
      `worktree ${linked}\0HEAD ${hash}\0future-attribute value\0branch refs/heads/topic\0locked active\0\0`,
    ),
    [{ path: linked, head: hash, branch: "topic", locked: true }],
  );
  assert.equal(
    parseGitWorktreeInventory(
      `worktree ${linked}\0HEAD ${hash}\0HEAD ${hash}\0branch refs/heads/topic\0\0`,
    ),
    undefined,
  );
  assert.deepEqual(
    parseGitWorktreeInventory(
      `worktree ${linked}\0HEAD ${hash}\0branch refs/heads/topic\0prunable missing\0\0`,
    ),
    [{ path: linked, head: hash, branch: "topic", prunable: true }],
  );
  assert.deepEqual(parseGitWorktreeInventory(`worktree ${linked}\0HEAD ${hash}\0detached\0\0`), [
    { path: linked, head: hash, detached: true },
  ]);
  assert.deepEqual(
    parseGitWorktreeInventory(
      `worktree ${linked}\0HEAD ${hash}\0detached\0prunable gitdir file points to non-existent location\0\0`,
    ),
    [{ path: linked, head: hash, detached: true, prunable: true }],
  );
});

test("native Git worktree inventory requires complete successful output", async (t) => {
  const cwd = join(tmpdir(), "work-repo");
  const head = "a".repeat(40);
  const options = { cwd, signal: new AbortController().signal, timeout: 10_000, maxBuffer: 1024 };
  const success: Awaited<ReturnType<ExtensionAPI["exec"]>> = {
    stdout: ["worktree " + cwd, "HEAD " + head, "branch refs/heads/main", "", ""].join("\0"),
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
  };
  const execError = new Error("exec rejected");
  const cases = [
    { name: "valid", accepted: true },
    { name: "blank stderr", result: { stderr: " \n" }, accepted: true },
    { name: "stderr rejected", result: { stderr: "warning" } },
    { name: "stderr allowed", result: { stderr: "warning" }, allowStderr: true, accepted: true },
    { name: "nonzero exit", result: { code: 1 } },
    { name: "killed", result: { killed: true } },
    { name: "truncated at a record boundary", result: { truncated: true }, allowStderr: true },
    { name: "malformed", result: { stdout: success.stdout.slice(0, -1) } },
    { name: "empty", result: { stdout: "" } },
    { name: "exec rejected", error: execError },
  ];
  for (const { name, result, allowStderr, accepted, error } of cases) {
    await t.test(name, async () => {
      let calls = 0;
      const pi: Pick<ExtensionAPI, "exec"> = {
        exec: async (command, args, execOptions) => {
          calls++;
          assert.equal(command, "git");
          assert.deepEqual(args, ["worktree", "list", "--porcelain", "-z"]);
          assert.deepEqual(execOptions, options);
          assert.equal(execOptions?.signal, options.signal);
          if (error) throw error;
          return { ...success, ...result };
        },
      };
      const observation = readGitWorktreeInventory(pi, { ...options, allowStderr });
      if (error) await assert.rejects(observation, (caught) => caught === error);
      else
        assert.deepEqual(
          await observation,
          accepted ? [{ path: cwd, head, branch: "main" }] : undefined,
        );
      assert.equal(calls, 1);
    });
  }
});

test("native Git provisioning creates and verifies a linked checkout with safe argv", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "git-worktree-provision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const parent = join(root, "worktrees");
  mkdirSync(primary);
  mkdirSync(parent);
  execFileSync("git", ["init", "-b", "main"], { cwd: primary, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: primary, stdio: "ignore" },
  );
  const canonicalPrimary = realpathSync.native(primary);
  const destination = join(parent, "checkout ; $(touch sentinel)");
  const calls: string[][] = [];
  const pi: Pick<ExtensionAPI, "exec"> = {
    exec: async (command, args, options) => {
      calls.push(args);
      assert.equal(command, "git");
      assert.ok(options?.cwd && options.cwd.startsWith(root));
      assert.equal(
        options?.timeout,
        args[0] === "worktree" && args[1] === "add" ? 180_000 : 10_000,
      );
      assert.equal(options?.maxBuffer, 64 * 1024);
      const result = spawnSync(command, args, {
        cwd: options?.cwd,
        encoding: "utf8",
        timeout: options?.timeout,
      });
      return {
        stdout:
          args[0] === "worktree" && args[1] === "list"
            ? result.stdout.replace(`worktree ${destination}\0`, `worktree ${destination}/.\0`)
            : result.stdout,
        stderr: result.stderr,
        code: result.status ?? 1,
        killed: !!result.error,
        truncated: false,
      };
    },
  };
  const base = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: primary,
    encoding: "utf8",
  }).trim();
  const result = await provisionGitWorktree(pi, {
    primaryCheckout: canonicalPrimary,
    destination,
    branch: "feature/provisioned",
    base: "HEAD",
  });
  assert.deepEqual(result, {
    checkoutPath: destination,
    canonicalRepoKey: realpathSync.native(join(primary, ".git")),
    branch: "feature/provisioned",
    head: base,
  });
  assert.ok(
    calls.some((args) => args[0] === "worktree" && args[1] === "add" && args.includes(destination)),
  );
  assert.equal(existsSync(join(primary, "sentinel")), false);
  const inventory = await readGitWorktreeInventory(pi, {
    cwd: primary,
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  const checkout = inventory?.find((entry) => entry.branch === result.branch);
  assert.ok(checkout);
  assert.notEqual(checkout.path, destination);
  assert.ok(sameDirectory(checkout.path, destination));
  assert.equal(checkout.head, base);
});

test("Git provisioning rejects a linked checkout as primary before creating the destination", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "git-worktree-linked-primary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const linked = join(root, "linked");
  const parent = join(root, "destinations");
  mkdirSync(primary);
  mkdirSync(parent);
  execFileSync("git", ["init", "-b", "main"], { cwd: primary, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: primary, stdio: "ignore" },
  );
  execFileSync("git", ["worktree", "add", "-b", "existing-linked", linked, "HEAD"], {
    cwd: primary,
    stdio: "ignore",
  });
  const destination = join(parent, "must-not-be-created");
  const calls: string[][] = [];
  const pi: Pick<ExtensionAPI, "exec"> = {
    exec: async (command, args, options) => {
      calls.push(args);
      const result = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf8" });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.status ?? 1,
        killed: false,
        truncated: false,
      };
    },
  };

  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(linked),
      destination,
      branch: "feature/new",
      base: "HEAD",
    }),
    /primary checkout must be the repository main checkout/,
  );
  assert.equal(existsSync(destination), false);
  assert.equal(
    calls.some((args) => args[0] === "worktree" && args[1] === "add"),
    false,
  );
});

test("Git provisioning rejects a bare repository before creating the destination", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "git-worktree-bare-primary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary.git");
  const parent = join(root, "destinations");
  const destination = join(parent, "must-not-be-created");
  mkdirSync(parent);
  execFileSync("git", ["init", "--bare", primary], { stdio: "ignore" });
  const calls: string[][] = [];
  const pi: Pick<ExtensionAPI, "exec"> = {
    exec: async (command, args, options) => {
      calls.push(args);
      const result = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf8" });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.status ?? 1,
        killed: false,
        truncated: false,
      };
    },
  };

  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(primary),
      destination,
      branch: "feature/new",
      base: "HEAD",
    }),
    /must not be a bare repository/,
  );
  assert.equal(existsSync(destination), false);
  assert.ok(calls.some((args) => args.join(" ") === "rev-parse --is-bare-repository"));
  assert.equal(
    calls.some((args) => args[0] === "worktree" && args[1] === "add"),
    false,
  );
});

test("Git provisioning rejects unresolved paths and invalid refs before adding a worktree", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "git-worktree-invalid-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const parent = join(root, "dest");
  mkdirSync(primary);
  mkdirSync(parent);
  execFileSync("git", ["init", "-b", "main"], { cwd: primary, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: primary, stdio: "ignore" },
  );
  const calls: string[][] = [];
  const pi: Pick<ExtensionAPI, "exec"> = {
    exec: async (_command, args, options) => {
      calls.push(args);
      const r = spawnSync("git", args, { cwd: options?.cwd, encoding: "utf8" });
      return {
        stdout: r.stdout,
        stderr: r.stderr,
        code: r.status ?? 1,
        killed: false,
        truncated: false,
      };
    },
  };
  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(primary),
      destination: "relative/path",
      branch: "feature/good",
      base: "HEAD",
    }),
  );
  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(primary),
      destination: join(parent, "checkout"),
      branch: "bad..branch",
      base: "HEAD",
    }),
  );
  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(primary),
      destination: join(parent, "checkout"),
      branch: "feature/good",
      base: "--help",
    }),
  );
  assert.ok(
    calls.some(
      (args) =>
        args[0] === "rev-parse" &&
        args.includes("--end-of-options") &&
        args.some((arg) => arg === "--help^{commit}"),
    ),
  );
  assert.equal(
    calls.some((args) => args[0] === "worktree" && args[1] === "add"),
    false,
  );
});

test("Git worktree post-add verification failure reports and retains the checkout", async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "git-worktree-retain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, "primary");
  const parent = join(root, "worktrees");
  mkdirSync(primary);
  mkdirSync(parent);
  execFileSync("git", ["init", "-b", "main"], { cwd: primary, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: primary, stdio: "ignore" },
  );
  const destination = join(parent, "retained");
  let inventories = 0;
  const pi: Pick<ExtensionAPI, "exec"> = {
    exec: async (_command, args, options) => {
      if (args[0] === "worktree" && args[1] === "list" && ++inventories === 2)
        return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
      const r = spawnSync("git", args, { cwd: options?.cwd, encoding: "utf8" });
      return {
        stdout: r.stdout,
        stderr: r.stderr,
        code: r.status ?? 1,
        killed: false,
        truncated: false,
      };
    },
  };
  await assert.rejects(
    provisionGitWorktree(pi, {
      primaryCheckout: realpathSync.native(primary),
      destination,
      branch: "feature/retained",
      base: "HEAD",
    }),
    (error: Error) => error.message.includes(destination) && error.message.includes("retained"),
  );
  assert.ok(existsSync(join(destination, ".git")));
});
