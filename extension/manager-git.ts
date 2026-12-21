import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sameDirectory } from "./directory-identity.ts";
import {
  gitRepositoryScope,
  boundedInventory,
  gitNulRecords,
  gitOid,
  managerGitRunner,
  resolveGitCommit,
  type ManagerGitRunner,
} from "./git.ts";
import { parseGitWorktreeInventory } from "./git-worktree.ts";
import { acquireProcessLock } from "./lock.ts";
import { herdsmanTempRoot } from "./storage.ts";

export async function ensureManagerGitRepository(
  pi: Pick<ExtensionAPI, "exec">,
  directory: string,
  options: {
    signal?: AbortSignal;
    createIfMissing: boolean;
    // Preparation may create a repository, but must not complete an existing unborn checkout.
    preserveExisting?: boolean;
    confirm?(target: string): Promise<boolean>;
    verifyApprovedTarget?(target: string): Promise<void>;
    verifyPreparedRepository?(
      repository: Awaited<ReturnType<typeof gitRepositoryScope>>,
    ): Promise<void>;
  },
): Promise<Awaited<ReturnType<typeof gitRepositoryScope>> | undefined> {
  const target = realpathSync.native(resolve(directory));
  const targetStat = statSync(target, { bigint: true });
  if (!targetStat.isDirectory() || targetStat.dev === 0n || targetStat.ino === 0n)
    throw new Error("Manager Git target is not a directory");
  await options.verifyApprovedTarget?.(target);
  if (
    [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CEILING_DIRECTORIES",
      "GIT_PREFIX",
    ].some((key) => process.env[key])
  )
    throw new Error(
      "Cannot initialize Git while repository-redirection environment variables are set",
    );
  if (options.createIfMissing && options.confirm && !(await options.confirm(target)))
    return undefined;
  await options.verifyApprovedTarget?.(target);
  const verifyDirectory = () => {
    const current = statSync(target, { bigint: true });
    if (
      !sameDirectory(resolve(directory), target) ||
      current.dev !== targetStat.dev ||
      current.ino !== targetStat.ino
    )
      throw new Error("Manager activation cancelled because the workspace changed");
  };
  verifyDirectory();
  const runGit = async (args: string[], config?: string) => {
    const result = await pi.exec("git", config ? ["-c", config, ...args] : args, {
      cwd: target,
      signal: options.signal,
      timeout: 30_000,
    });
    if (result.code !== 0 || result.killed)
      throw new Error(`Git ${args[0]} failed: ${result.stderr?.trim() || "process unsuccessful"}`);
    return result.stdout.trim();
  };
  const probeRoot = async (): Promise<string | undefined> => {
    const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
      cwd: target,
      signal: options.signal,
      timeout: 30_000,
    });
    if (result.code === 0 && !result.killed) return String(result.stdout ?? "").trim();
    if (result.killed) throw new Error("Git repository inspection failed");
    return undefined;
  };
  const bootstrapLock = acquireProcessLock(
    join(
      herdsmanTempRoot(),
      "locks",
      `manager-bootstrap-${createHash("sha256").update(target).digest("hex")}`,
    ),
    { name: "Manager Git bootstrap" },
  );
  try {
    const hasRepositoryMetadata = () => {
      let directory = target;
      while (true) {
        try {
          lstatSync(resolve(directory, ".git"));
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const parent = dirname(directory);
        if (parent === directory) return false;
        directory = parent;
      }
    };
    let root = await probeRoot();
    const alreadyExists = !!root;
    if (!root) {
      const bare = await pi.exec("git", ["rev-parse", "--is-bare-repository"], {
        cwd: target,
        signal: options.signal,
        timeout: 30_000,
      });
      if (bare.killed) throw new Error("Git repository type inspection failed");
      const bareStatus = String(bare.stdout ?? "").trim();
      if (bare.code === 0 && bareStatus === "true")
        throw new Error("Cannot initialize Manager Git inside an existing bare repository");
      if (bare.code === 0 && bareStatus !== "false")
        throw new Error("Git repository type inspection failed");
      if (hasRepositoryMetadata())
        throw new Error("Refusing to initialize: existing Git metadata is invalid or conflicting");
      if (!options.createIfMissing) return undefined;
      await options.verifyApprovedTarget?.(target);
      options.signal?.throwIfAborted();
      verifyDirectory();
      await runGit(["init", "--initial-branch=main"]);
      root = await probeRoot();
    }
    if (root && !sameDirectory(root, target))
      throw new Error("Refusing to initialize inside an enclosing Git repository");
    if (!root) throw new Error("Git initialization could not verify its working-tree root");
    const verifyRepository = async () => {
      const repository = await gitRepositoryScope(pi, target, options.signal);
      if (!repository.isPrimary || !sameDirectory(repository.checkoutPath, target))
        throw new Error("Manager requires the selected primary Git checkout");
      verifyDirectory();
      return repository;
    };
    const repository = await verifyRepository();
    if (!options.createIfMissing || (alreadyExists && options.preserveExisting)) return repository;
    const inspectHead = async (): Promise<string | undefined> => {
      const result = await pi.exec("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        cwd: target,
        signal: options.signal,
        timeout: 30_000,
      });
      if (result.code === 0 && !result.killed) return String(result.stdout ?? "").trim();
      if (result.killed || result.code !== 1)
        throw new Error(
          `Git HEAD inspection failed: ${String(result.stderr ?? "").trim() || "process unsuccessful"}`,
        );
      return undefined;
    };
    let head = await inspectHead();
    let createdInitialCommit = false;
    if (!head) {
      const staged = await pi.exec("git", ["diff", "--cached", "--quiet"], {
        cwd: target,
        signal: options.signal,
        timeout: 30_000,
      });
      const index = await runGit(["ls-files", "--stage"]);
      if (staged.killed || (staged.code !== 0 && staged.code !== 1) || index)
        throw new Error(
          "Refusing to complete an unborn repository with an existing or unreadable index",
        );
      await options.verifyApprovedTarget?.(target);
      options.signal?.throwIfAborted();
      const beforeCommit = await verifyRepository();
      if (beforeCommit.canonicalRepoKey !== repository.canonicalRepoKey)
        throw new Error("Manager Git repository changed before initial commit");
      // A hook can stage files in Git's temporary commit index despite --only.
      await runGit(
        ["commit", "--only", "--allow-empty", "-m", "chore: initialize repository"],
        `core.hooksPath=${devNull}`,
      );
      createdInitialCommit = true;
      head = await inspectHead();
    }
    if (!head) throw new Error("Git did not create an initial commit");
    if (createdInitialCommit) {
      const parents = await runGit(["rev-list", "--parents", "-n", "1", "HEAD"]);
      if (parents.trim().split(/\s+/).length !== 1)
        throw new Error("Initial Git commit is not a root commit");
      const tree = await runGit(["rev-parse", "HEAD^{tree}"]);
      if (tree !== (await runGit(["mktree"]))) throw new Error("Initial Git commit is not empty");
    }
    await options.verifyApprovedTarget?.(target);
    const prepared = await verifyRepository();
    if (prepared.canonicalRepoKey !== repository.canonicalRepoKey)
      throw new Error("Manager Git repository changed during preparation");
    await options.verifyPreparedRepository?.(prepared);
    return prepared;
  } finally {
    bootstrapLock.release();
  }
}

export type GitInspectParams =
  | { action: "status" }
  | { action: "compare"; base: string; head: string }
  | { action: "log"; head?: string; base?: string; limit?: number };

async function readGitRefs(git: ManagerGitRunner, namespace: string) {
  const { stdout } = await git([
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(upstream)%00%(symref)",
    "--",
    namespace,
  ]);
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((record) => {
      const [ref, sha, upstream, symbolicTarget] = record.split("\0");
      if (!ref || !sha || !gitOid.test(sha) || symbolicTarget === undefined)
        throw new Error("Git ref evidence is unavailable");
      return {
        ref,
        sha,
        upstream: upstream || undefined,
        symbolic_target: symbolicTarget || undefined,
      };
    });
}

async function observe<T>(read: () => Promise<T>, signal?: AbortSignal) {
  try {
    return { available: true as const, ...(await read()) };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      available: false as const,
      reason: error instanceof Error ? error.message : "Git evidence is unavailable",
    };
  }
}

async function readCheckoutStatus(git: ManagerGitRunner, mode: "inspect" | "mutation" = "inspect") {
  const { stdout } = await git([
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v2",
    "--branch",
    ...(mode === "mutation"
      ? ["--no-ahead-behind", "--ignore-submodules=none"]
      : ["--ahead-behind"]),
    "-z",
    "--untracked-files=normal",
  ]);
  const headers = new Map<string, string>();
  let dirty = false;
  for (const record of gitNulRecords(stdout)) {
    const match = /^# (branch\.[^ ]+) (.*)$/u.exec(record);
    if (!match) {
      dirty = true;
      break;
    }
    headers.set(match[1]!, match[2]!);
  }
  const branch = headers.get("branch.head");
  const oid = headers.get("branch.oid");
  if (!branch || branch === "(unknown)" || !oid || (oid !== "(initial)" && !gitOid.test(oid)))
    throw new Error("Git checkout evidence is unavailable");
  const ab = /^\+(\d+) -(\d+)$/u.exec(headers.get("branch.ab") ?? "");
  return {
    branch: branch === "(detached)" ? undefined : branch,
    detached: branch === "(detached)",
    head: oid === "(initial)" ? undefined : oid,
    dirty,
    upstream: headers.get("branch.upstream"),
    ...(ab ? { ahead: Number(ab[1]), behind: Number(ab[2]) } : {}),
  };
}

async function inspectStatus(git: ManagerGitRunner, signal?: AbortSignal) {
  const [checkout, local_refs, remote_refs, remotes, worktrees] = await Promise.all([
    observe(() => readCheckoutStatus(git), signal),
    observe(async () => boundedInventory(await readGitRefs(git, "refs/heads/")), signal),
    observe(async () => boundedInventory(await readGitRefs(git, "refs/remotes/")), signal),
    observe(async () => boundedInventory((await readConfiguredRemotes(git)).configured), signal),
    observe(async () => {
      const worktrees = parseGitWorktreeInventory(
        (await git(["worktree", "list", "--porcelain", "-z"])).stdout,
      );
      if (!worktrees) throw new Error("Git worktree inventory is unavailable");
      return boundedInventory(worktrees);
    }, signal),
  ]);
  return { action: "status" as const, checkout, local_refs, remote_refs, remotes, worktrees };
}

async function inspectCompare(
  git: ManagerGitRunner,
  params: Extract<GitInspectParams, { action: "compare" }>,
  signal?: AbortSignal,
) {
  const [base, head] = await Promise.all([
    resolveGitCommit(git, params.base),
    resolveGitCommit(git, params.head),
  ]);
  const comparison = await observe(async () => {
    const shallow = (await git(["rev-parse", "--is-shallow-repository"])).stdout.trim();
    if (shallow !== "true" && shallow !== "false")
      throw new Error("Git history depth is unavailable");
    const same = base.sha === head.sha;
    const output = same
      ? base.sha
      : (await git(["merge-base", "--all", base.sha, head.sha], [0, 1])).stdout.trim();
    const bases = output ? output.split("\n") : [];
    if (!bases.every((sha) => gitOid.test(sha)))
      throw new Error("Git merge-base evidence is unavailable");
    const relationship = same
      ? "equal"
      : bases.includes(base.sha)
        ? "ahead"
        : bases.includes(head.sha)
          ? "behind"
          : shallow === "true"
            ? "unavailable"
            : bases.length
              ? "diverged"
              : "unrelated";
    const counts = same
      ? "0\t0"
      : shallow === "true"
        ? undefined
        : (
            await git(["rev-list", "--left-right", "--count", base.sha + "..." + head.sha, "--"])
          ).stdout.trim();
    const ab = counts === undefined ? undefined : /^(\d+)\s+(\d+)$/u.exec(counts);
    if (counts !== undefined && !ab) throw new Error("Git divergence counts are unavailable");
    const changes =
      bases.length !== 1
        ? { available: false as const, reason: "No unique merge base" }
        : shallow === "true" && relationship === "unavailable"
          ? {
              available: false as const,
              reason: "Shallow history prevents verifying a unique merge base",
            }
          : await observe(async () => {
              const { stdout } = await git([
                "diff",
                "--numstat",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=none",
                bases[0]!,
                head.sha,
                "--",
              ]);
              const records = gitNulRecords(stdout);
              let additions = 0;
              let deletions = 0;
              let binary_files = 0;
              for (const record of records) {
                if (record.startsWith("-\t-\t")) {
                  binary_files++;
                  continue;
                }
                const counts = /^(\d+)\t(\d+)\t/u.exec(record);
                if (!counts) throw new Error("Git diff counts are unavailable");
                additions += Number(counts[1]);
                deletions += Number(counts[2]);
              }
              if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions))
                throw new Error("Git diff counts exceed the supported range");
              return { files: records.length, additions, deletions, binary_files };
            }, signal);
    return {
      relationship,
      ahead: ab ? Number(ab[2]) : undefined,
      behind: ab ? Number(ab[1]) : undefined,
      limitation: ab ? undefined : "Shallow history limits ancestry and divergence evidence",
      merge_bases: boundedInventory(bases),
      changes,
    };
  }, signal);
  return { action: "compare" as const, base, head, ...comparison };
}

async function inspectLog(
  git: ManagerGitRunner,
  params: Extract<GitInspectParams, { action: "log" }>,
) {
  const limit = params.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("Git log limit must be 1–100");
  const [head, base] = await Promise.all([
    resolveGitCommit(git, params.head ?? "HEAD"),
    params.base === undefined ? undefined : resolveGitCommit(git, params.base),
  ]);
  const { stdout } = await git([
    "log",
    "-z",
    "--format=%H%x00%cI%x00%s",
    "--no-decorate",
    "--no-notes",
    "--no-show-signature",
    "--no-patch",
    "--max-count=" + (limit + 1),
    head.sha,
    ...(base ? ["^" + base.sha] : []),
    "--",
  ]);
  const fields = gitNulRecords(stdout);
  const commits = [];
  for (let i = 0; i < fields.length; i += 3) {
    const [sha, date, subject] = fields.slice(i, i + 3);
    if (!sha || !gitOid.test(sha) || !date || subject === undefined)
      throw new Error("Git log evidence is unavailable");
    commits.push({ sha, date, subject });
  }
  return {
    action: "log" as const,
    head,
    base,
    commits: commits.slice(0, limit),
    truncated: commits.length > limit,
  };
}

// The runtime must supply the verified Manager primary checkout path.
export async function inspectManagerGit(
  checkoutPath: string,
  params: GitInspectParams,
  signal?: AbortSignal,
) {
  const git = managerGitRunner(checkoutPath, signal);
  switch (params.action) {
    case "status":
      return inspectStatus(git, signal);
    case "compare":
      return inspectCompare(git, params, signal);
    case "log":
      return inspectLog(git, params);
  }
}

// Git's files backend can follow a directory symlink when locking a loose
// ref or its reflog. Refuse such aliases in the destination before fetching.
async function verifyFetchNamespace(git: ManagerGitRunner, remote: string, signal?: AbortSignal) {
  const { stdout } = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const commonDir = stdout.replace(/\n$/u, "");
  if (!isAbsolute(commonDir)) throw new Error("Git common directory could not be verified");
  let entries = 0;
  async function checkTree(path: string) {
    for await (const entry of await opendir(path)) {
      signal?.throwIfAborted();
      if (++entries > 16_384)
        throw new Error("Git tracking namespace exceeds the verification limit");
      if (entry.isSymbolicLink())
        throw new Error("Git tracking namespace contains a filesystem alias");
      if (entry.isDirectory()) await checkTree(join(path, entry.name));
    }
  }
  for (const root of [[], ["logs"]]) {
    let path = commonDir;
    try {
      for (const segment of [...root, "refs", "remotes", ...remote.split("/")]) {
        path = join(path, segment);
        if (!(await lstat(path)).isDirectory())
          throw new Error("Git tracking namespace is not a physical directory");
      }
      await checkTree(path);
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if ((error as NodeJS.ErrnoException).code)
          throw new Error("Git tracking namespace could not be verified");
        throw error;
      }
    }
  }
}

async function readPrimaryIdentity(git: ManagerGitRunner, checkoutPath: string) {
  const [root, gitDir, commonDir] = await Promise.all(
    ["--show-toplevel", "--git-dir", "--git-common-dir"].map(async (arg) => {
      const { stdout } = await git(["rev-parse", "--path-format=absolute", arg]);
      const path = stdout.replace(/\n$/u, "");
      if (!isAbsolute(path)) throw new Error("Git checkout identity is unavailable");
      return realpathSync.native(path);
    }),
  );
  if (
    !root ||
    !gitDir ||
    !commonDir ||
    !sameDirectory(root, checkoutPath) ||
    !sameDirectory(gitDir, commonDir)
  )
    throw new Error("Git mutation requires the verified primary checkout root");
  const ids = [root, gitDir].map((path) => {
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory() || !info.dev || !info.ino)
      throw new Error("Git checkout identity is unavailable");
    return String(info.dev) + ":" + String(info.ino);
  });
  return { gitDir, key: JSON.stringify([root, gitDir, ...ids]) };
}

async function checkUnfinishedGitState(gitDir: string) {
  for (const [marker, operation] of [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["REBASE_HEAD", "rebase"],
    ["rebase-merge", "rebase"],
    ["rebase-apply", "rebase or am"],
    ["sequencer", "cherry-pick or revert sequence"],
    ["BISECT_START", "bisect"],
  ] as const) {
    try {
      await lstat(join(gitDir, marker));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error("Git operation state could not be verified");
    }
    return operation;
  }
  return undefined;
}

function switchRefusal(stderr: string) {
  if (/^fatal: .* (?:already used by worktree|already checked out at) /mu.test(stderr))
    return "Git refused: the destination branch is already checked out in another worktree";
  if (/^error: Your local changes .* would be overwritten by (?:checkout|switch):/mu.test(stderr))
    return "Git refused: switching would overwrite local changes; inspect and resolve them before retrying";
  if (
    /^error: The following untracked working tree files would be overwritten by (?:checkout|switch):/mu.test(
      stderr,
    )
  )
    return "Git refused: switching would overwrite untracked or ignored files; inspect and preserve them before retrying";
  if (/^(?:error|fatal): .*index\.lock/mu.test(stderr))
    return "Git refused: the checkout index is locked; check for another Git operation before retrying";
  if (/^error: you need to resolve your current index first/mu.test(stderr))
    return "Git refused: resolve the unmerged index before switching";
  return "Git switch failed; inspect the observed checkout and native Git status before retrying";
}

async function readDirectRef(git: ManagerGitRunner, ref: string) {
  const record = (await readGitRefs(git, ref)).find((item) => item.ref === ref);
  if (!record || record.symbolic_target)
    throw new Error("Expected an existing direct Git branch ref");
  if ((await git(["cat-file", "-t", record.sha])).stdout.trim() !== "commit")
    throw new Error("Git branch must point to a commit");
  return record;
}

function validLocalBranchName(branch: string) {
  return (
    !!branch &&
    branch.length <= 1024 &&
    !branch.startsWith("-") &&
    !branch.startsWith("refs/") &&
    branch !== "HEAD" &&
    !branch.startsWith("@{-") &&
    !branch.includes("\0")
  );
}

type SwitchCheckout = Awaited<ReturnType<typeof readCheckoutStatus>>;
type GitSwitchResult = { action: "switch"; branch: string } & (
  | { switched: true; previous: SwitchCheckout; current: SwitchCheckout }
  | { switched: false; reason: string; previous?: SwitchCheckout; current?: SwitchCheckout }
);

// The runtime owns the repository mutation lock, authority, and permissions.
export async function switchManagerGit(
  checkoutPath: string,
  params: { action: "switch"; branch: string },
  signal?: AbortSignal,
): Promise<GitSwitchResult> {
  const { branch } = params;
  const result = { action: "switch" as const, branch };
  const git = managerGitRunner(checkoutPath, signal);
  // Read back even after cancellation, without granting another mutation.
  const readBack = managerGitRunner(checkoutPath);
  if (!validLocalBranchName(branch))
    return { ...result, switched: false as const, reason: "Specify an existing local branch name" };
  const ref = "refs/heads/" + branch;
  let previous: SwitchCheckout | undefined;
  let identity: Awaited<ReturnType<typeof readPrimaryIdentity>>;
  let target: string;
  try {
    identity = await readPrimaryIdentity(git, checkoutPath);
    const { code } = await git(["check-ref-format", ref], [0, 1]);
    if (code !== 0)
      return { ...result, switched: false as const, reason: "Invalid local branch name" };
    target = (await readDirectRef(git, ref)).sha;
    previous = await readCheckoutStatus(git, "mutation");
    const operation = await checkUnfinishedGitState(identity.gitDir);
    if (operation)
      return {
        ...result,
        switched: false as const,
        previous,
        current: previous,
        reason: "Finish or abort the in-progress Git " + operation + " before switching",
      };
    if (previous.dirty)
      return {
        ...result,
        switched: false as const,
        previous,
        current: previous,
        reason: "Switching requires a clean checkout; inspect local changes before retrying",
      };
    if ((await readPrimaryIdentity(git, checkoutPath)).key !== identity.key)
      return {
        ...result,
        switched: false as const,
        previous,
        reason: "Primary checkout identity changed before switching",
      };
  } catch {
    return {
      ...result,
      switched: false as const,
      previous,
      reason: signal?.aborted
        ? "Git switch was cancelled before execution"
        : "Could not verify primary checkout cleanliness, destination branch, or unfinished operation state",
    };
  }

  let failure: string | undefined;
  try {
    const switched = await git(
      [
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.fsmonitor=false",
        "switch",
        "--quiet",
        "--no-guess",
        "--no-overwrite-ignore",
        "--no-recurse-submodules",
        "--",
        branch,
      ],
      [0, 1, 128, 129],
      "capture-stderr",
    );
    if (switched.code !== 0) failure = switchRefusal(switched.stderr ?? "");
  } catch {
    failure =
      "Git switch did not complete successfully; inspect the observed checkout before retrying";
  }

  let current: SwitchCheckout | undefined;
  try {
    if ((await readPrimaryIdentity(readBack, checkoutPath)).key === identity.key)
      current = await readCheckoutStatus(readBack, "mutation");
  } catch {
    /* Missing postcondition evidence is reported below. */
  }
  if (signal?.aborted)
    failure = "Git switch was cancelled; inspect the observed checkout before retrying";
  if (!current)
    return {
      ...result,
      switched: false as const,
      previous,
      reason: failure
        ? failure + "; current checkout could not be verified"
        : "Git switch completed but the current checkout could not be verified",
    };
  if (!failure && (current.branch !== branch || current.head !== target))
    failure =
      "Git switch completed but the observed branch or HEAD did not match the verified destination";
  return failure
    ? { ...result, switched: false as const, previous, current, reason: failure }
    : { ...result, switched: true as const, previous, current };
}

async function gitConfigValues(git: ManagerGitRunner, key: string) {
  const { stdout } = await git(["config", "--null", "--get-all", key], [0, 1]);
  return gitNulRecords(stdout);
}

async function readConfiguredRemotes(git: ManagerGitRunner) {
  const keys = gitNulRecords(
    (
      await git(
        ["config", "--null", "--name-only", "--get-regexp", "^remote\\..+\\.[^.]+$"],
        [0, 1],
      )
    ).stdout,
  );
  const names = new Set(keys.map((key) => key.slice(7, key.lastIndexOf("."))));
  const configured = [
    ...new Set(keys.filter((key) => key.endsWith(".url")).map((key) => key.slice(7, -4))),
  ];
  return { names, configured };
}

async function readRemoteTrackingMappings(
  git: ManagerGitRunner,
  remote: string,
  names: Set<string>,
  configured: string[],
  action: "Fetch" | "Push",
) {
  if (
    remote.length > 255 ||
    !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(remote) ||
    !configured.includes(remote)
  )
    throw new Error(action + " requires a valid configured Git remote name");
  const groups = gitNulRecords(
    (await git(["config", "--null", "--name-only", "--get-regexp", "^remotes\\."], [0, 1])).stdout,
  );
  if (groups.some((group) => group.toLowerCase() === "remotes." + remote.toLowerCase()))
    throw new Error("Configured Git remote name overlaps a remote group");
  const prefix = "refs/remotes/" + remote + "/";
  const key = "remote." + remote + ".";
  if ((await git(["check-ref-format", prefix + "branch"], [0, 1])).code !== 0)
    throw new Error("Git remote has an invalid tracking namespace");
  const folded = remote.toLowerCase();
  if (
    [...names].some((name) => {
      const other = name.toLowerCase();
      return (
        name !== remote &&
        (other === folded || other.startsWith(folded + "/") || folded.startsWith(other + "/"))
      );
    })
  )
    throw new Error("Configured Git remote tracking namespaces overlap");
  const configuredMappings = await gitConfigValues(git, key + "fetch");
  const mappings = configuredMappings.length
    ? configuredMappings
    : ["+refs/heads/*:" + prefix + "*"];
  if (mappings.length > gitFetchMappingLimit)
    throw new Error("Too many configured Git fetch mappings");
  if (mappings.every((mapping) => mapping.startsWith("^")))
    throw new Error("Configured fetch requires a positive branch mapping");
  for (const mapping of mappings) {
    if (mapping.startsWith("^")) {
      const excluded = mapping.slice(1);
      if (
        !excluded.startsWith("refs/heads/") ||
        excluded.length > 1024 ||
        (await git(["check-ref-format", "--refspec-pattern", excluded], [0, 1])).code !== 0
      )
        throw new Error("Configured Git fetch exclusion is not a branch ref pattern");
      continue;
    }
    const [source, destination, extra] = mapping.replace(/^\+/u, "").split(":");
    if (
      extra !== undefined ||
      !source?.startsWith("refs/heads/") ||
      !destination?.startsWith(prefix) ||
      source.length > 1024 ||
      destination.length > 1024 ||
      source.includes("*") !== destination.includes("*")
    )
      throw new Error(
        "Configured fetch mapping is not confined to this remote's branch-tracking namespace",
      );
    for (const ref of [source, destination]) {
      if ((await git(["check-ref-format", "--refspec-pattern", ref], [0, 1])).code !== 0)
        throw new Error("Configured Git fetch mapping is invalid");
    }
    // Git skips symbolic destinations when expanding a wildcard, but an
    // exact fetch refspec can dereference one and update an unrelated ref.
    if (
      !destination.includes("*") &&
      (await git(["symbolic-ref", "--quiet", "--no-recurse", destination], [0, 1])).code === 0
    )
      throw new Error("Configured Git fetch destination is a symbolic ref");
  }
  return { prefix, key, mappings };
}

// The runtime must also verify current Git management permission before dispatch.
export async function fetchManagerGit(
  checkoutPath: string,
  params: { action: "fetch"; remote?: string },
  signal?: AbortSignal,
) {
  const git = managerGitRunner(checkoutPath, signal);
  const { names, configured } = await readConfiguredRemotes(git);
  let remote = params.remote;
  if (remote === undefined) {
    const branch = await git(["symbolic-ref", "--quiet", "HEAD"], [0, 1]);
    const ref = branch.stdout.trim();
    const branchRemotes = ref.startsWith("refs/heads/")
      ? [...new Set(await gitConfigValues(git, "branch." + ref.slice(11) + ".remote"))]
      : [];
    if (branchRemotes.length === 1 && configured.includes(branchRemotes[0]!))
      remote = branchRemotes[0];
    else if (configured.length === 1) remote = configured[0];
  }
  if (remote === undefined) throw new Error("Select one configured Git remote explicitly");
  const { prefix, key, mappings } = await readRemoteTrackingMappings(
    git,
    remote,
    names,
    configured,
    "Fetch",
  );
  if (!(await gitConfigValues(git, key + "url"))[0])
    throw new Error("Configured Git remote has no fetch URL");
  if ((await gitConfigValues(git, "fetch.bundleURI")).length)
    throw new Error("Constrained fetch does not support a configured bundle URI");
  await verifyFetchNamespace(git, remote, signal);
  try {
    await git(
      [
        "-c",
        "core.hooksPath=" + devNull,
        "-c",
        key + "followRemoteHEAD=never",
        "-c",
        "credential.interactive=false",
        "fetch",
        "--quiet",
        "--no-all",
        "--atomic",
        "--no-prune",
        "--no-prune-tags",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-gc",
        "--no-write-commit-graph",
        "--refmap=",
        "--",
        remote,
        ...mappings,
      ],
      [0],
      "network",
    );
  } catch (error) {
    signal?.throwIfAborted();
    return {
      action: "fetch" as const,
      remote,
      refreshed: false as const,
      reason: error instanceof Error ? error.message : "Git fetch failed",
    };
  }
  // Fetch does not prune. These are local observations, not proof that
  // every ref in the namespace still exists at the remote.
  const remote_refs = await observe(
    async () => boundedInventory(await readGitRefs(git, prefix)),
    signal,
  );
  return { action: "fetch" as const, remote, refreshed: true as const, remote_refs };
}

const gitFetchMappingLimit = 32;

/** Create a branch without switching or replacing an existing branch. */
export async function branchManagerGit(
  checkoutPath: string,
  params: { action: "branch"; branch: string; start_point?: string },
  signal?: AbortSignal,
) {
  const { branch } = params;
  const git = managerGitRunner(checkoutPath, signal);
  const identity = await readPrimaryIdentity(git, checkoutPath);
  const ref = "refs/heads/" + branch;
  if (!validLocalBranchName(branch) || (await git(["check-ref-format", ref], [0, 1])).code !== 0)
    throw new Error("Specify a valid new local branch name");
  const { sha } = await resolveGitCommit(git, params.start_point ?? "HEAD");
  if ((await readPrimaryIdentity(git, checkoutPath)).key !== identity.key)
    throw new Error("Primary checkout identity changed before branch creation");
  const result = { action: "branch" as const, branch, head: sha };
  try {
    await git(["branch", "--no-track", "--", branch, sha], [0], "capture-stderr");
    const readBack = managerGitRunner(checkoutPath);
    if (
      (await readPrimaryIdentity(readBack, checkoutPath)).key === identity.key &&
      (await readDirectRef(readBack, ref)).sha === sha &&
      !signal?.aborted
    )
      return { ...result, created: true as const };
  } catch {
    // A native refusal or cancellation does not prove that the branch is absent.
  }
  return {
    ...result,
    created: false as const,
    reason: "Branch creation not verified; inspect local refs before retrying",
  };
}

/** Fast-forward the current branch from its remote-tracking counterpart, not a Lead branch. */
export async function mergeManagerGit(
  checkoutPath: string,
  params: { action: "merge"; commit: string },
  signal?: AbortSignal,
) {
  const git = managerGitRunner(checkoutPath, signal);
  const identity = await readPrimaryIdentity(git, checkoutPath);
  const previous = await readCheckoutStatus(git, "mutation");
  const result = { action: "merge" as const, previous };
  const branch = previous.branch;
  if (!branch || !previous.head)
    throw new Error("Merge requires a named local branch with a commit");
  const operation = await checkUnfinishedGitState(identity.gitDir);
  if (operation)
    throw new Error("Finish or abort the in-progress Git " + operation + " before merging");
  if (previous.dirty) throw new Error("Merging requires a clean checkout");
  const local = await readDirectRef(git, "refs/heads/" + branch);
  if (local.sha !== previous.head) throw new Error("Current branch changed before merge");
  if (
    params.commit === "HEAD" ||
    gitOid.test(params.commit) ||
    params.commit.startsWith("refs/heads/")
  )
    throw new Error("Merge requires a remote-tracking branch");
  const { ref, sha } = await resolveGitCommit(git, params.commit);
  const remoteRef = ref.startsWith("refs/remotes/") ? ref : "refs/remotes/" + ref;
  const { configured } = await readConfiguredRemotes(git);
  if (
    !configured.some((remote) => remoteRef.startsWith("refs/remotes/" + remote + "/")) ||
    (local.upstream
      ? remoteRef !== local.upstream
      : !configured.some((remote) => remoteRef === "refs/remotes/" + remote + "/" + branch))
  )
    throw new Error(
      "Merge requires the current branch's remote-tracking upstream or same-named counterpart",
    );
  if ((await readDirectRef(git, remoteRef)).sha !== sha)
    throw new Error("Remote-tracking revision could not be verified");
  const alreadyContained =
    (await git(["merge-base", "--is-ancestor", sha, previous.head], [0, 1])).code === 0;
  if (
    !alreadyContained &&
    (await git(["merge-base", "--is-ancestor", previous.head, sha], [0, 1])).code !== 0
  )
    return {
      ...result,
      merged: false as const,
      reason: "Histories diverged; fast-forward refused",
    };
  const beforeMerge = await readCheckoutStatus(git, "mutation");
  if (
    (await readPrimaryIdentity(git, checkoutPath)).key !== identity.key ||
    beforeMerge.branch !== branch ||
    beforeMerge.head !== previous.head ||
    beforeMerge.dirty ||
    (await checkUnfinishedGitState(identity.gitDir))
  )
    throw new Error("Primary checkout changed before merge; inspect it again");
  let completed = false;
  try {
    await git(
      [
        "-c",
        "branch." + branch + ".mergeOptions=",
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.fsmonitor=false",
        "merge",
        "--ff-only",
        "--no-squash",
        "--commit",
        "--no-autostash",
        "--no-overwrite-ignore",
        "--no-edit",
        sha,
      ],
      [0],
      "capture-stderr",
    );
    completed = true;
  } catch {
    // Verify actual state even after interruption.
  }
  const readBack = managerGitRunner(checkoutPath);
  let current: SwitchCheckout | undefined;
  try {
    if ((await readPrimaryIdentity(readBack, checkoutPath)).key === identity.key)
      current = await readCheckoutStatus(readBack, "mutation");
  } catch {
    // Unverified state is not success.
  }
  if (
    completed &&
    !signal?.aborted &&
    current?.branch === branch &&
    !current.dirty &&
    current.head === (alreadyContained ? previous.head : sha)
  )
    return { ...result, merged: true as const, current };
  return {
    ...result,
    merged: false as const,
    current,
    reason: "Fast-forward not verified; inspect the observed checkout before retrying",
  };
}

/** Push exactly one committed primary branch, with no force, deletion or implicit tags. */
export async function pushManagerGit(
  checkoutPath: string,
  params: { action: "push"; remote: string; branch: string; expected_head: string },
  signal?: AbortSignal,
  authorize?: () => Promise<void>,
) {
  const { remote, branch, expected_head: head } = params;
  const git = managerGitRunner(checkoutPath, signal);
  const identity = await readPrimaryIdentity(git, checkoutPath);
  if (!validLocalBranchName(branch) || !gitOid.test(head))
    throw new Error("Push requires a local branch name and exact full commit ID");
  const localRef = "refs/heads/" + branch;
  const checkout = await readCheckoutStatus(git, "mutation");
  if (
    checkout.branch !== branch ||
    checkout.head !== head ||
    (await readDirectRef(git, localRef)).sha !== head
  )
    throw new Error("Push requires the exact expected tip of the checked-out branch");
  const { names, configured } = await readConfiguredRemotes(git);
  const { key, mappings } = await readRemoteTrackingMappings(
    git,
    remote,
    names,
    configured,
    "Push",
  );
  // Push can update local tracking refs using remote.<name>.fetch, including
  // wildcard destinations. Reject even an exact matching symbolic destination.
  for (const mapping of mappings) {
    if (mapping.startsWith("^")) continue;
    const [source, destination] = mapping.replace(/^\+/u, "").split(":");
    const star = source!.indexOf("*");
    let tracking: string;
    if (star === -1) {
      if (source !== localRef) continue;
      tracking = destination!;
    } else {
      const prefix = source!.slice(0, star);
      const suffix = source!.slice(star + 1);
      if (
        !localRef.startsWith(prefix) ||
        !localRef.endsWith(suffix) ||
        localRef.length < prefix.length + suffix.length
      )
        continue;
      tracking = destination!.replace(
        "*",
        localRef.slice(prefix.length, localRef.length - suffix.length),
      );
    }
    if ((await git(["symbolic-ref", "--quiet", "--no-recurse", tracking], [0, 1])).code === 0)
      throw new Error("Push tracking destination is a symbolic ref");
  }
  await verifyFetchNamespace(git, remote, signal);
  const urls = (await git(["remote", "get-url", "--push", "--all", remote])).stdout
    .replace(/\r?\n$/u, "")
    .split(/\r?\n/u);
  if (urls.length !== 1 || !urls[0])
    throw new Error("Push requires exactly one configured push URL");
  const beforePush = await readCheckoutStatus(git, "mutation");
  if (
    (await readPrimaryIdentity(git, checkoutPath)).key !== identity.key ||
    beforePush.branch !== branch ||
    beforePush.head !== head
  )
    throw new Error("Primary checkout or expected tip changed before push");
  await authorize?.();
  const result = { action: "push" as const, remote, branch, head };
  try {
    const pushed = await git(
      [
        "-c",
        key + "mirror=false",
        "-c",
        "push.autoSetupRemote=false",
        "-c",
        "credential.interactive=false",
        "push",
        "--porcelain",
        "--no-force",
        "--no-follow-tags",
        "--no-recurse-submodules",
        "--",
        remote,
        head + ":" + localRef,
      ],
      [0, 1],
      "network",
    );
    // Never return native output containing a remote URL or hook diagnostics.
    const receipt = pushed.stdout.split("\n").filter((line) => {
      const fields = line.split("\t");
      return fields[1] === head + ":" + localRef;
    });
    const [flag, , summary] = receipt.length === 1 ? receipt[0]!.split("\t") : [];
    if (pushed.code === 0 && (flag === "*" || flag === " " || flag === "="))
      return {
        ...result,
        pushed: true as const,
        status: flag === "=" ? "up_to_date" : "published",
      };
    if (flag === "!" && /^\[(?:remote )?rejected\](?: |$)/u.test(summary ?? ""))
      return {
        ...result,
        pushed: false as const,
        status: "rejected",
        reason: "Git refused publication; check remote branch ancestry and permissions",
      };
  } catch {
    // The remote may have accepted the update before the connection was lost.
  }
  return {
    ...result,
    pushed: false as const,
    status: "unknown",
    reason: "Publication not verified; inspect remote state before retrying",
  };
}
