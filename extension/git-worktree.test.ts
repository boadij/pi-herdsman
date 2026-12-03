import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  isIncompleteWorktreeProvisioning,
  parseGitWorktreeInventory,
  readGitWorktreeInventory,
  WORKTREE_PROVISIONING_LOCK_REASON,
} from "./git-worktree.ts";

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
    [{ path: linked, head: hash, branch: "topic", locked: true, lockReason: "active" }],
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

test("Git worktree inventory preserves locks and classifies incomplete provisioning", () => {
  const root = join(tmpdir(), "cow-worktrees");
  const inside = join(root, "topic");
  const outside = join(tmpdir(), "cow-worktrees-other", "topic");
  const head = "a".repeat(40);
  const cases = [
    { path: inside, incomplete: false },
    { path: outside, lock: "locked", incomplete: false },
    { path: outside, lock: "locked manual reason\nsecond line", incomplete: false },
    { path: outside, lock: "locked initializing", incomplete: true },
    { path: outside, lock: "locked pi-herdsman: provisioning", incomplete: true },
    { path: outside, lock: "locked pi-herdsman: provisioning extra", incomplete: false },
    { path: inside, lock: "locked", incomplete: true },
    { path: inside, lock: "locked manual reason", incomplete: true },
    { path: root, lock: "locked", incomplete: false },
  ];
  assert.equal(WORKTREE_PROVISIONING_LOCK_REASON, "pi-herdsman: provisioning");
  for (const { path, lock, incomplete } of cases) {
    const header = ["worktree " + path, "HEAD " + head, "branch refs/heads/topic"];
    const fields = lock ? [...header, lock] : header;
    const entry = parseGitWorktreeInventory([...fields, "", ""].join("\0"))?.[0];
    assert.deepEqual(entry, {
      path,
      head,
      branch: "topic",
      ...(lock ? { locked: true } : {}),
      ...(lock?.startsWith("locked ") ? { lockReason: lock.slice("locked ".length) } : {}),
    });
    assert.ok(entry);
    assert.equal(isIncompleteWorktreeProvisioning(entry, root), incomplete, path + " " + lock);
    if (lock)
      assert.equal(
        parseGitWorktreeInventory([...fields, "locked duplicate", "", ""].join("\0")),
        undefined,
      );
  }
  // Git can list an interrupted registration before its branch-bearing HEAD is written.
  const interrupted = parseGitWorktreeInventory(
    [
      "worktree " + outside,
      "HEAD " + "0".repeat(40),
      "detached",
      "locked initializing",
      "",
      "",
    ].join("\0"),
  )?.[0];
  assert.ok(interrupted?.detached);
  assert.equal(isIncompleteWorktreeProvisioning(interrupted, root), true);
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
