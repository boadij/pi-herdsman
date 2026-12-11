import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import {
  branchManagerGit,
  fetchManagerGit,
  inspectManagerGit,
  mergeManagerGit,
  pushManagerGit,
  switchManagerGit,
} from "./manager-git.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "manager-git-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cwd = join(root, "primary");
  git(root, "init", "-q", "-b", "main", cwd);
  git(cwd, "config", "user.name", "Git Test");
  git(cwd, "config", "user.email", "test@example.invalid");
  git(cwd, "commit", "-qm", "root", "--allow-empty");
  return { root, cwd, initial: git(cwd, "rev-parse", "HEAD") };
}

test("status observes checkout, local and remote refs, and linked worktrees with bounded inventory", async (t) => {
  const { root, cwd, initial } = fixture(t);
  const linked = join(root, "linked");
  git(cwd, "worktree", "add", "-qb", "linked", linked);
  git(cwd, "remote", "add", "origin", cwd);
  git(cwd, "update-ref", "refs/remotes/origin/main", initial);
  git(cwd, "branch", "--set-upstream-to=origin/main");
  const batch =
    Array.from({ length: 101 }, (_, i) => "create refs/heads/test-" + i + " " + initial).join(
      "\n",
    ) + "\n";
  execFileSync("git", ["update-ref", "--stdin"], { cwd, input: batch });
  writeFileSync(join(cwd, "untracked"), "not committed");
  const result = await inspectManagerGit(cwd, { action: "status" });
  assert.equal(result.action, "status");
  assert.deepEqual(result.checkout, {
    available: true,
    branch: "main",
    detached: false,
    head: initial,
    dirty: true,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
  });
  assert.ok(
    result.local_refs.available && result.remote_refs.available && result.worktrees.available,
  );
  assert.equal(result.local_refs.items.length, 100);
  assert.equal(result.local_refs.truncated, true);
  assert.equal(result.remote_refs.items[0]?.ref, "refs/remotes/origin/main");
  assert.deepEqual(result.remotes, { available: true, items: ["origin"], truncated: false });
  assert.deepEqual(
    result.worktrees.items.map((item) => item.branch),
    ["main", "linked"],
  );
});

test("compare pins refs and summarizes the unique merge-base diff; log bounds and excludes history", async (t) => {
  const { cwd, initial } = fixture(t);
  git(cwd, "switch", "-qc", "topic");
  writeFileSync(join(cwd, "topic.txt"), "one\ntwo\n");
  git(cwd, "add", "topic.txt");
  git(cwd, "commit", "-qm", "topic subject");
  const topic = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/topic", topic);
  git(cwd, "switch", "-q", "main");
  git(cwd, "commit", "-qm", "main", "--allow-empty");
  for (const [base, head, relationship, ahead, behind] of [
    [initial, "origin/topic", "ahead", 1, 0],
    ["topic", initial, "behind", 0, 1],
    ["main", "topic", "diverged", 1, 1],
    ["topic", "refs/remotes/origin/topic", "equal", 0, 0],
  ] as const) {
    const result = await inspectManagerGit(cwd, { action: "compare", base, head });
    assert.ok(result.action === "compare" && result.available);
    assert.equal(result.relationship, relationship);
    assert.equal(result.ahead, ahead);
    assert.equal(result.behind, behind);
    if (relationship === "diverged") {
      assert.deepEqual(result.head, { ref: "topic", sha: topic });
      assert.deepEqual(result.merge_bases.items, [initial]);
      assert.deepEqual(result.changes, {
        available: true,
        files: 1,
        additions: 2,
        deletions: 0,
        binary_files: 0,
      });
    }
  }
  const unrelated = git(cwd, "commit-tree", "-m", "independent root", "HEAD^{tree}");
  const comparison = await inspectManagerGit(cwd, {
    action: "compare",
    base: unrelated,
    head: "HEAD",
  });
  assert.ok(comparison.action === "compare" && comparison.available);
  assert.equal(comparison.relationship, "unrelated");
  assert.equal(comparison.changes.available, false);
  const log = await inspectManagerGit(cwd, { action: "log", head: "topic", limit: 1 });
  assert.equal(log.action, "log");
  assert.equal(log.truncated, true);
  assert.equal(log.commits[0]?.sha, topic);
  assert.equal(log.commits[0]?.subject, "topic subject");
  const excluded = await inspectManagerGit(cwd, { action: "log", head: "topic", base: initial });
  assert.equal(excluded.action, "log");
  assert.deepEqual(excluded.commits, log.commits);
  assert.equal(excluded.truncated, false);
  git(cwd, "branch", "origin/topic");
  await assert.rejects(
    inspectManagerGit(cwd, { action: "log", head: "origin/topic" }),
    /ambiguous/i,
  );
  git(cwd, "tag", "tag-only");
  for (const head of ["tag-only", "HEAD~1", "HEAD:path", "@{-1}", "--all", topic.slice(0, 12)])
    await assert.rejects(inspectManagerGit(cwd, { action: "log", head }));
  await assert.rejects(inspectManagerGit(cwd, { action: "log", limit: 101 }), /limit/i);
});

test("log refuses oversized evidence and respects cancellation", async (t) => {
  const { cwd } = fixture(t);
  execFileSync("git", ["commit", "-q", "--allow-empty", "-F", "-"], {
    cwd,
    input: "x".repeat(300 * 1024) + "\n",
  });
  await assert.rejects(inspectManagerGit(cwd, { action: "log" }), /byte limit/i);
  await assert.rejects(inspectManagerGit(cwd, { action: "status" }, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test("shallow boundaries do not become false unrelated-history evidence", async (t) => {
  const { cwd, root, initial } = fixture(t);
  git(cwd, "branch", "topic", initial);
  git(cwd, "commit", "-qm", "main tip", "--allow-empty");
  git(cwd, "switch", "-q", "topic");
  git(cwd, "commit", "-qm", "topic tip", "--allow-empty");
  const shallow = join(root, "shallow");
  git(root, "clone", "-q", "--depth=1", "--no-single-branch", pathToFileURL(cwd).href, shallow);
  const result = await inspectManagerGit(shallow, {
    action: "compare",
    base: "origin/main",
    head: "topic",
  });
  assert.ok(result.action === "compare" && result.available);
  assert.equal(result.relationship, "unavailable");
  assert.equal(result.changes.available, false);
  assert.equal(result.ahead, undefined);
});

test("fetch respects configured mapping and does not prune, auto-tag or alter checkout or FETCH_HEAD", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", cwd, remote);
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "remote", "add", "second", remote);
  git(cwd, "config", "branch.main.remote", "origin");
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/topic:refs/remotes/origin/topic");
  git(cwd, "config", "fetch.prune", "true");
  git(cwd, "config", "fetch.pruneTags", "true");
  git(cwd, "config", "remote.origin.tagOpt", "--tags");
  git(cwd, "config", "remote.origin.followRemoteHEAD", "always");
  git(cwd, "update-ref", "refs/remotes/origin/stale", initial);
  git(cwd, "switch", "-qc", "source");
  git(cwd, "commit", "-qm", "remote tip", "--allow-empty");
  const tip = git(cwd, "rev-parse", "HEAD");
  git(
    cwd,
    "push",
    "-q",
    remote,
    "HEAD:refs/heads/topic",
    "HEAD:refs/heads/extra",
    "HEAD:refs/tags/remote-tag",
  );
  git(cwd, "switch", "-q", "main");
  git(cwd, "branch", "-D", "source");
  git(cwd, "tag", "local-only");
  const fetchHead = join(cwd, ".git", "FETCH_HEAD");
  writeFileSync(fetchHead, "old fetch evidence\n");
  writeFileSync(join(cwd, "local"), "keep this");
  const result = await fetchManagerGit(cwd, { action: "fetch" });
  assert.equal(result.remote, "origin");
  assert.ok(result.refreshed && result.remote_refs.available, JSON.stringify(result));
  assert.deepEqual(
    result.remote_refs.items.map((item) => item.ref),
    ["refs/remotes/origin/stale", "refs/remotes/origin/topic"],
  );
  assert.equal(result.remote_refs.items[1]?.sha, tip);
  assert.equal(git(cwd, "rev-parse", "HEAD"), initial);
  assert.equal(
    git(cwd, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"),
    "refs/heads/main\nrefs/tags/local-only",
  );
  assert.equal(readFileSync(fetchHead, "utf8"), "old fetch evidence\n");
  assert.equal(readFileSync(join(cwd, "local"), "utf8"), "keep this");
});

test("switch refuses non-conflicting untracked work and succeeds after the checkout is clean", async (t) => {
  const { cwd, initial } = fixture(t);
  git(cwd, "switch", "-qc", "topic");
  writeFileSync(join(cwd, "tracked"), "destination");
  git(cwd, "add", "tracked");
  git(cwd, "commit", "-qm", "topic tip");
  const tip = git(cwd, "rev-parse", "HEAD");
  git(cwd, "switch", "-q", "main");
  git(cwd, "update-ref", "refs/remotes/origin/other", tip);
  for (const branch of [
    "other",
    "origin/other",
    "HEAD",
    "@{-1}",
    "--force",
    "refs/heads/topic",
    tip,
  ]) {
    assert.equal(
      (await switchManagerGit(cwd, { action: "switch", branch })).switched,
      false,
      branch,
    );
  }
  const untracked = join(cwd, "keep");
  writeFileSync(untracked, "local");
  const dirty = await switchManagerGit(cwd, { action: "switch", branch: "topic" });
  assert.ok(!dirty.switched);
  assert.match(dirty.reason, /requires a clean checkout/);
  assert.equal(dirty.current?.dirty, true);
  assert.equal(git(cwd, "branch", "--show-current"), "main");
  assert.equal(git(cwd, "rev-parse", "HEAD"), initial);
  assert.equal(readFileSync(untracked, "utf8"), "local");
  rmSync(untracked);
  const result = await switchManagerGit(cwd, { action: "switch", branch: "topic" });
  assert.ok(result.switched, result.switched ? undefined : JSON.stringify(result));
  assert.equal(result.previous.branch, "main");
  assert.equal(result.previous.head, initial);
  assert.equal(result.current.branch, "topic");
  assert.equal(result.current.head, tip);
  assert.equal(result.current.dirty, false);
  assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "destination");
});

test("switch preserves tracked edits at preflight and ignored files on native refusal", async (t) => {
  const { cwd } = fixture(t);
  writeFileSync(join(cwd, "tracked"), "base");
  writeFileSync(join(cwd, ".gitignore"), "ignored\n");
  git(cwd, "add", "tracked", ".gitignore");
  git(cwd, "commit", "-qm", "base files");
  git(cwd, "switch", "-qc", "topic");
  writeFileSync(join(cwd, "tracked"), "destination");
  writeFileSync(join(cwd, "ignored"), "destination");
  git(cwd, "add", "-f", "tracked", "ignored");
  git(cwd, "commit", "-qm", "topic files");
  git(cwd, "switch", "-q", "main");
  const head = git(cwd, "rev-parse", "HEAD");
  for (const [file, contents, diagnostic] of [
    ["tracked", "private local edit", /requires a clean checkout/],
    ["ignored", "private ignored file", /overwrite untracked or ignored files/],
  ] as const) {
    writeFileSync(join(cwd, file), contents);
    const result = await switchManagerGit(cwd, { action: "switch", branch: "topic" });
    assert.ok(!result.switched);
    assert.match(result.reason, diagnostic);
    assert.doesNotMatch(result.reason, /private|tracked:|ignored:/);
    assert.equal(result.current?.branch, "main");
    assert.equal(result.current?.head, head);
    assert.equal(readFileSync(join(cwd, file), "utf8"), contents);
    if (file === "tracked") writeFileSync(join(cwd, file), "base");
  }
});

test("switch respects an occupied worktree and unfinished operations", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const linked = join(root, "linked-private-path");
  git(cwd, "worktree", "add", "-qb", "occupied", linked);
  const blocked = await switchManagerGit(cwd, { action: "switch", branch: "occupied" });
  assert.ok(!blocked.switched);
  assert.match(blocked.reason, /already checked out in another worktree/);
  assert.doesNotMatch(blocked.reason, /private-path/);
  assert.equal(blocked.current?.branch, "main");
  assert.equal(git(linked, "branch", "--show-current"), "occupied");
  git(cwd, "branch", "topic");
  // An unfinished merge must be preserved even if the index is clean.
  const marker = join(cwd, ".git", "MERGE_HEAD");
  writeFileSync(marker, initial + "\n");
  const unfinished = await switchManagerGit(cwd, { action: "switch", branch: "topic" });
  assert.ok(!unfinished.switched);
  assert.match(unfinished.reason, /in-progress Git merge/);
  assert.equal(readFileSync(marker, "utf8").trim(), initial);
  assert.equal(git(cwd, "branch", "--show-current"), "main");
});

test(
  "switch reobserves HEAD when a post-checkout hook makes native Git fail after switching",
  { skip: process.platform === "win32" },
  async (t) => {
    const { cwd, initial } = fixture(t);
    git(cwd, "branch", "topic");
    const hooks = join(cwd, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    git(cwd, "config", "core.hooksPath", hooks);
    writeFileSync(
      join(hooks, "post-checkout"),
      "#!/bin/sh\necho private-hook-output >&2\nexit 1\n",
      { mode: 0o755 },
    );
    const result = await switchManagerGit(cwd, { action: "switch", branch: "topic" });
    assert.ok(!result.switched);
    assert.doesNotMatch(result.reason, /private-hook-output/);
    assert.equal(result.previous?.branch, "main");
    assert.equal(result.current?.branch, "topic");
    assert.equal(result.current?.head, initial);

    const hook = join(hooks, "post-checkout");
    writeFileSync(hook, "#!/bin/sh\n: > .git/hook-started\nsleep 30\n");
    const controller = new AbortController();
    const timer = setInterval(() => {
      if (existsSync(join(cwd, ".git", "hook-started"))) controller.abort();
    }, 20);
    try {
      const cancelled = await switchManagerGit(
        cwd,
        { action: "switch", branch: "main" },
        controller.signal,
      );
      assert.ok(!cancelled.switched);
      assert.match(cancelled.reason, /cancelled/);
      assert.equal(cancelled.previous?.branch, "topic");
      assert.equal(cancelled.current?.branch, "main");
      assert.equal(cancelled.current?.head, initial);
    } finally {
      clearInterval(timer);
    }
  },
);

test("fetch refuses ambient configuration that manufactures a remote", async (t) => {
  const { root, cwd } = fixture(t);
  const config = join(root, "alternate-config");
  writeFileSync(config, '[remote "ambient"]\nurl = .\n');
  const fetch = () => fetchManagerGit(cwd, { action: "fetch", remote: "ambient" });
  await assert.rejects(fetch(), /valid configured Git remote name/);
  const variants = [
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.ambient.url", GIT_CONFIG_VALUE_0: "." },
    { GIT_CONFIG_PARAMETERS: "'remote.ambient.url=.'" },
    { GIT_CONFIG_GLOBAL: config },
    { GIT_CONFIG_SYSTEM: config },
  ];
  for (const overrides of variants) {
    const prior = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, overrides);
    try {
      await assert.rejects(fetch(), /Git repository or configuration overrides/);
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  assert.equal(git(cwd, "for-each-ref", "refs/remotes/ambient"), "");
  git(cwd, "remote", "add", "ambient", ".");
  assert.equal((await fetch()).refreshed, true);
});

test("fetch refuses ambiguous remotes, foreign destinations and exact symbolic destinations", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", cwd, remote);
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "remote", "add", "second", remote);
  await assert.rejects(fetchManagerGit(cwd, { action: "fetch" }), /select/i);
  for (const name of [remote, "--all", "unknown"])
    await assert.rejects(fetchManagerGit(cwd, { action: "fetch", remote: name }), /configured/i);
  const fetch = () => fetchManagerGit(cwd, { action: "fetch", remote: "origin" });
  // Newer Git rejects overlapping names in remote add; represent the configured state directly.
  git(cwd, "config", "--local", "remote.origin/nested.url", remote);
  await assert.rejects(fetch(), /overlap/i);
  git(cwd, "config", "--local", "--remove-section", "remote.origin/nested");
  for (const destination of [
    "refs/heads/victim",
    "refs/tags/victim",
    "refs/remotes/second/victim",
  ]) {
    git(cwd, "config", "remote.origin.fetch", "+refs/heads/main:" + destination);
    await assert.rejects(fetch(), /confined/i);
  }
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  git(cwd, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/victim");
  await assert.rejects(fetch(), /symbolic/i);
  git(cwd, "branch", "victim");
  git(cwd, "commit", "-qm", "new source", "--allow-empty");
  git(
    cwd,
    "push",
    "-q",
    "second",
    "HEAD:refs/heads/main",
    "HEAD:refs/heads/topic",
    "HEAD:refs/heads/excluded",
  );
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(cwd, "config", "--add", "remote.origin.fetch", "^refs/heads/excluded");
  const wildcard = await fetch();
  assert.ok(wildcard.refreshed && wildcard.remote_refs.available);
  assert.deepEqual(
    wildcard.remote_refs.items.map((item) => item.ref),
    ["refs/remotes/origin/main", "refs/remotes/origin/topic"],
  );
  assert.equal(git(cwd, "rev-parse", "refs/heads/victim"), initial);
  assert.equal(git(cwd, "rev-parse", "refs/remotes/origin/topic"), git(cwd, "rev-parse", "HEAD"));
  if (process.platform !== "win32") {
    const alias = join(cwd, ".git", "refs", "remotes", "second", "nested");
    mkdirSync(join(alias, ".."), { recursive: true });
    symlinkSync(join(cwd, ".git", "refs", "heads"), alias, "dir");
    await assert.rejects(
      fetchManagerGit(cwd, { action: "fetch", remote: "second" }),
      /filesystem alias/i,
    );
  }
  git(cwd, "config", "remote.origin.url", join(root, "missing-private-url"));
  const result = await fetch();
  assert.equal(result.refreshed, false);
  assert.doesNotMatch(JSON.stringify(result), /missing-private-url/);
});

test("branch creates a ref at the requested commit without switching or replacing a branch", async (t) => {
  const { cwd, initial } = fixture(t);
  git(cwd, "commit", "-qm", "later", "--allow-empty");
  const head = git(cwd, "rev-parse", "HEAD");
  writeFileSync(join(cwd, "keep"), "local edit");
  const create = (branch: string, start_point?: string) =>
    branchManagerGit(cwd, { action: "branch", branch, start_point });
  assert.equal((await create("topic", initial)).created, true);
  assert.equal(git(cwd, "rev-parse", "topic"), initial);
  assert.equal((await create("topic", head)).created, false);
  assert.equal(git(cwd, "rev-parse", "topic"), initial);
  assert.equal((await create("another")).created, true);
  assert.equal(git(cwd, "rev-parse", "another"), head);
  await assert.rejects(create("--force"), /valid new local branch/);
  assert.equal(git(cwd, "branch", "--show-current"), "main");
  assert.equal(git(cwd, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(cwd, "keep"), "utf8"), "local edit");
});

test("merge fast-forwards only the current branch from its remote-tracking counterpart", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", cwd, remote);
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "switch", "-qc", "source");
  git(cwd, "commit", "-qm", "upstream tip", "--allow-empty");
  const tip = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main", "HEAD:refs/heads/other");
  git(cwd, "switch", "-q", "main");
  const merge = (commit: string) => mergeManagerGit(cwd, { action: "merge", commit });
  await assert.rejects(merge("source"), /remote-tracking/);
  await assert.rejects(merge("origin/other"), /remote-tracking/);
  const dirtyFile = join(cwd, "keep");
  writeFileSync(dirtyFile, "local");
  await assert.rejects(merge("origin/main"), /clean checkout/);
  assert.equal(git(cwd, "rev-parse", "HEAD"), initial);
  assert.equal(readFileSync(dirtyFile, "utf8"), "local");
  rmSync(dirtyFile);
  git(cwd, "config", "branch.main.mergeOptions", "--no-ff");
  assert.equal((await merge("origin/main")).merged, true);
  assert.equal(git(cwd, "rev-parse", "HEAD"), tip);
  git(cwd, "commit", "-qm", "local commit", "--allow-empty");
  const localTip = git(cwd, "rev-parse", "HEAD");
  assert.equal((await merge("origin/main")).merged, true);
  assert.equal(git(cwd, "rev-parse", "HEAD"), localTip);
  git(cwd, "switch", "-q", "source");
  git(cwd, "commit", "-qm", "divergent remote commit", "--allow-empty");
  git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(cwd, "switch", "-q", "main");
  const refused = await merge("origin/main");
  assert.ok(!refused.merged);
  assert.match(refused.reason, /diverged/);
  assert.equal(git(cwd, "rev-parse", "HEAD"), localTip);
});

test("push publishes the exact current branch without force, tags or implicit extra branches", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", remote);
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "branch", "not-published");
  git(cwd, "tag", "-a", "v1", "-m", "annotated tag");
  git(cwd, "config", "push.followTags", "true");
  git(cwd, "config", "remote.origin.mirror", "true");
  git(cwd, "config", "remote.origin.push", "+refs/heads/*:refs/heads/*");
  const push = (expected_head: string, branch = "main") =>
    pushManagerGit(cwd, { action: "push", remote: "origin", branch, expected_head });
  await assert.rejects(push(initial, "not-published"), /checked-out branch/);
  assert.equal((await push(initial)).pushed, true);
  assert.equal((await push(initial)).status, "up_to_date");
  git(cwd, "commit", "-qm", "next", "--allow-empty");
  const next = git(cwd, "rev-parse", "HEAD");
  await assert.rejects(push(initial), /expected tip/);
  writeFileSync(join(cwd, "keep"), "uncommitted");
  assert.equal((await push(next)).pushed, true);
  assert.equal(readFileSync(join(cwd, "keep"), "utf8"), "uncommitted");
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), next);
  assert.equal(git(remote, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
  assert.equal(git(cwd, "rev-parse", "refs/remotes/origin/main"), next);
  git(cwd, "reset", "--hard", initial);
  const refused = await push(initial);
  assert.equal(refused.pushed, false);
  assert.equal(refused.status, "rejected");
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), next);
  git(cwd, "config", "remote.origin.url", join(root, "unreachable.git"));
  const unavailable = await push(initial);
  assert.equal(unavailable.pushed, false);
  assert.equal(unavailable.status, "unknown");
});

test("push refuses tracking ref aliases, foreign mappings and multiple push destinations", async (t) => {
  const { cwd, root, initial } = fixture(t);
  const remote = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", cwd, remote);
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "branch", "victim");
  git(cwd, "commit", "-qm", "next", "--allow-empty");
  const head = git(cwd, "rev-parse", "HEAD");
  const push = () =>
    pushManagerGit(cwd, { action: "push", remote: "origin", branch: "main", expected_head: head });
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/main:refs/heads/victim");
  await assert.rejects(push(), /confined/);
  git(cwd, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(cwd, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/victim");
  await assert.rejects(push(), /symbolic ref/);
  git(cwd, "symbolic-ref", "--delete", "refs/remotes/origin/main");
  git(cwd, "config", "remotes.origin", "origin second");
  await assert.rejects(push(), /remote group/);
  git(cwd, "config", "--unset", "remotes.origin");
  git(cwd, "config", "--add", "remote.origin.pushurl", remote);
  git(cwd, "config", "--add", "remote.origin.pushurl", join(root, "second.git"));
  await assert.rejects(push(), /exactly one configured push URL/);
  assert.equal(git(cwd, "rev-parse", "victim"), initial);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), initial);
});
