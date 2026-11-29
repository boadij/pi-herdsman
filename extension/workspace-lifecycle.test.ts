import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { openWorkspace, renameWorkspace } from "./workspace-lifecycle.ts";

const exec = promisify(execFile);
const result = (value: unknown) => ({
  code: 0,
  killed: false,
  truncated: false,
  stdout: JSON.stringify({ id: 1, result: value }),
  stderr: "",
});

function fixture(t: TestContext) {
  const path = mkdtempSync(join(realpathSync.native(tmpdir()), "workspace-lifecycle-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const ctx = { cwd: path, signal: new AbortController().signal } as ExtensionContext;
  const assertCurrentAuthority = async () => {};
  const calls: string[][] = [];
  const workspaces: { workspace_id: string; label: string; worktree?: object }[] = [];
  const panes: { workspace_id: string; cwd: string }[] = [];
  let nextWorkspace = 1;
  const add = (cwd: string, label = "default", worktree?: object) => {
    const workspace = { workspace_id: `w${nextWorkspace++}`, label, worktree };
    workspaces.push(workspace);
    panes.push({ workspace_id: workspace.workspace_id, cwd });
    return workspace;
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  let native: (args: string[]) => unknown = () => assert.fail("Unexpected Herdr operation");
  const pi = {
    exec: async (command, args, options) => {
      if (command === "git") {
        try {
          const output = await exec(command, args, { cwd: options?.cwd, signal: options?.signal });
          return { ...output, code: 0, killed: false, truncated: false };
        } catch (error) {
          const { code, stdout, stderr, killed } = error as {
            code: number;
            stdout: string;
            stderr: string;
            killed: boolean;
          };
          return { code, stdout, stderr, killed, truncated: false };
        }
      }
      assert.equal(command, "herdr");
      calls.push(args);
      if (args.join(" ") === "api snapshot")
        return result({ snapshot: { workspaces, panes, agents: [] } });
      if (args[0] === "workspace" && args[1] === "create")
        return result({ workspace: add(args[3]!, args[6]) });
      if (args[0] === "workspace" && args[1] === "rename") {
        const workspace = workspaces.find((item) => item.workspace_id === args[2]);
        assert.ok(workspace);
        workspace.label = args[3]!;
        return result({ workspace });
      }
      return result(native(args));
    },
  } as ExtensionAPI;
  return {
    path,
    calls,
    workspaces,
    panes,
    add,
    git,
    native: (handler: typeof native) => {
      native = handler;
    },
    open: (target: string, label?: string, authorize = assertCurrentAuthority) =>
      openWorkspace(
        pi,
        ctx,
        { path: target, ...(label === undefined ? {} : { label }) },
        authorize,
      ),
    rename: (workspace: string, label: string, authorize = assertCurrentAuthority) =>
      renameWorkspace(pi, ctx, { workspace, label }, authorize),
  };
}

test("opens and reuses an ordinary directory without Git or Pi mutation", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.open(f.path, "Research"), {
    workspaceId: "w1",
    path: f.path,
    reused: false,
  });
  assert.deepEqual(await f.open(f.path, "Do not rename"), {
    workspaceId: "w1",
    path: f.path,
    reused: true,
  });
  assert.equal(f.workspaces[0]?.label, "Research");
  assert.deepEqual(
    f.calls.filter((args) => args[0] !== "api"),
    [["workspace", "create", "--cwd", f.path, "--no-focus", "--label", "Research"]],
  );
  f.add(f.path);
  await assert.rejects(f.open(f.path), /Ambiguous workspace placement.*"w1", "w2"/);
  assert.equal(f.workspaces.length, 2);
});

test("ordinary workspace placement reflects changes during the final authority check", async (t) => {
  for (const change of ["closed", "appeared", "duplicate"] as const) {
    await t.test(change, async (t) => {
      const f = fixture(t);
      if (change !== "appeared") f.add(f.path);
      let checks = 0;
      const opened = f.open(f.path, undefined, async () => {
        if (++checks !== 2) return;
        if (change === "closed") {
          f.workspaces.pop();
          f.panes.pop();
        } else {
          f.add(f.path);
        }
      });
      if (change === "duplicate") {
        await assert.rejects(opened, /Ambiguous workspace placement.*"w1", "w2"/);
      } else {
        assert.deepEqual(await opened, {
          workspaceId: change === "closed" ? "w2" : "w1",
          path: f.path,
          reused: change === "appeared",
        });
      }
      assert.equal(
        f.calls.filter((args) => args[1] === "create").length,
        change === "closed" ? 1 : 0,
      );
    });
  }
});

test("uses existing primary checkout preparation and refuses nested Git paths", async (t) => {
  const f = fixture(t);
  f.git(f.path, "init", "-q");
  const nested = join(f.path, "nested");
  mkdirSync(nested);
  await assert.rejects(f.open(nested), /exact Git checkout root/);
  assert.equal(f.calls.length, 0);
  f.native((args) => {
    assert.deepEqual(args, ["worktree", "list", "--workspace", "w1"]);
    return {
      source: {
        source_workspace_id: "w1",
        source_checkout_path: f.path,
        repo_key: join(f.path, ".git"),
        repo_name: "project",
      },
      worktrees: [],
    };
  });
  assert.deepEqual(await f.open(f.path, "Primary"), {
    workspaceId: "w1",
    path: f.path,
    reused: false,
  });
  assert.deepEqual(await f.open(f.path, "Do not rename"), {
    workspaceId: "w1",
    path: f.path,
    reused: true,
  });
  assert.equal(f.workspaces[0]?.label, "Primary");
  f.add(f.path);
  await assert.rejects(f.open(f.path), /duplicate primary workspaces.*"w1", "w2"/);
});

test("opens a linked checkout through its native parent group and labels only a newly opened ID", async (t) => {
  const f = fixture(t);
  const primary = join(f.path, "primary");
  const linked = join(f.path, "linked");
  mkdirSync(primary);
  f.git(primary, "init", "-q");
  f.git(
    primary,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  );
  f.git(primary, "worktree", "add", "-qb", "linked", linked);
  const key = join(primary, ".git");
  f.native((args) => {
    const parent = f.workspaces[0];
    if (args[0] === "worktree" && args[1] === "list") {
      assert.deepEqual(
        args.slice(2),
        args[2] === "--cwd" ? ["--cwd", linked] : ["--workspace", "w1"],
      );
      return {
        source: {
          source_workspace_id: parent?.workspace_id,
          source_checkout_path: primary,
          repo_key: key,
          repo_name: "project",
        },
        worktrees: [
          {
            is_linked_worktree: true,
            path: linked,
            open_workspace_id: f.workspaces[1]?.workspace_id,
          },
        ],
      };
    }
    assert.deepEqual(args, [
      "worktree",
      "open",
      ...(parent ? ["--workspace", "w1"] : ["--cwd", primary]),
      "--path",
      linked,
      "--no-focus",
    ]);
    const existing = f.workspaces[1];
    if (!parent)
      f.add(primary, "primary", {
        checkout_path: primary,
        repo_key: key,
        is_linked_worktree: false,
      });
    return {
      already_open: !!existing,
      workspace:
        existing ??
        f.add(linked, "branch", { checkout_path: linked, repo_key: key, is_linked_worktree: true }),
    };
  });
  assert.deepEqual(await f.open(linked, "Linked"), {
    workspaceId: "w2",
    path: linked,
    reused: false,
  });
  assert.deepEqual(await f.open(linked, "Do not rename"), {
    workspaceId: "w2",
    path: linked,
    reused: true,
  });
  assert.equal(f.workspaces[1]?.label, "Linked");
  assert.equal(f.calls.filter((args) => args[1] === "rename").length, 1);
  const nested = join(linked, "nested");
  mkdirSync(nested);
  f.add(nested);
  const openCalls = f.calls.filter((args) => args[1] === "open").length;
  await assert.rejects(f.open(linked), /Ambiguous workspace placement.*"w2", "w3"/);
  assert.equal(f.calls.filter((args) => args[1] === "open").length, openCalls);
});

test("renames only an exact native ID, rechecking authority immediately before mutation", async (t) => {
  const f = fixture(t);
  f.add(f.path, "old");
  await assert.rejects(f.rename("old", "New name"), /missing or ambiguous/);
  await assert.rejects(f.rename("w1", "\ninvalid"), /Invalid workspace label/);
  let validations = 0;
  await assert.rejects(
    f.rename("w1", "New name", async () => {
      if (++validations === 2) throw new Error("lost authority");
    }),
    /lost authority/,
  );
  assert.equal(f.workspaces[0]?.label, "old");
  assert.deepEqual(await f.rename("w1", "New name"), { workspaceId: "w1", label: "New name" });
});
