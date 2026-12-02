import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseGitWorktreeInventory, readGitWorktreeInventory } from "./git-worktree.ts";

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
