import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { sameDirectory } from "./directory-identity.ts";

export function parseGitWorktreeInventory(output: string):
  | {
      path: string;
      head?: string;
      branch?: string;
      detached?: boolean;
      locked?: boolean;
      prunable?: boolean;
    }[]
  | undefined {
  if (!output.endsWith("\0\0")) return undefined;
  const fields = output.split("\0");
  if (fields.pop() !== "") return undefined;
  const records: string[][] = [];
  let record: string[] = [];
  for (const field of fields) {
    if (field) record.push(field);
    else if (record.length) {
      records.push(record);
      record = [];
    }
  }
  if (record.length) records.push(record);
  if (!records.length) return undefined;
  const worktrees: {
    path: string;
    head?: string;
    branch?: string;
    detached?: boolean;
    locked?: boolean;
    prunable?: boolean;
  }[] = [];
  for (const values of records) {
    if (!values[0]?.startsWith("worktree ")) return undefined;
    let path: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;
    const seen = new Set<string>();
    for (const value of values) {
      const key = value.startsWith("worktree ")
        ? "worktree"
        : value.startsWith("HEAD ")
          ? "HEAD"
          : value.startsWith("branch refs/heads/")
            ? "branch"
            : value === "detached" || value === "bare"
              ? value
              : /^locked(?: |$)/.test(value)
                ? "locked"
                : /^prunable(?: |$)/.test(value)
                  ? "prunable"
                  : undefined;
      if (key && seen.has(key)) return undefined;
      if (key) seen.add(key);
      if (value.startsWith("worktree ") && !path) path = value.slice(9);
      else if (value.startsWith("HEAD ") && !head) head = value.slice(5);
      else if (value.startsWith("branch refs/heads/") && !branch)
        branch = value.slice("branch refs/heads/".length);
      else if (value === "detached" || value === "bare") {
        if (value === "bare") bare = true;
        else detached = true;
      } else if (/^locked(?: .*)?$/.test(value)) locked = true;
      else if (/^prunable(?: .*)?$/.test(value)) prunable = true;
      else if (!/^[^\s]+(?: .*)?$/.test(value)) return undefined;
    }
    if (
      !path ||
      !isAbsolute(path) ||
      (bare
        ? !!branch || detached
        : !head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || (!branch && !detached)) ||
      (branch !== undefined && !branch)
    )
      return undefined;
    worktrees.push({
      path,
      ...(!bare && head ? { head } : {}),
      ...(branch ? { branch } : {}),
      ...(detached ? { detached: true } : {}),
      ...(locked ? { locked: true } : {}),
      ...(prunable ? { prunable: true } : {}),
    });
  }
  if (new Set(worktrees.map((worktree) => worktree.path)).size !== worktrees.length)
    return undefined;
  return worktrees;
}

export async function readGitWorktreeInventory(
  pi: Pick<ExtensionAPI, "exec">,
  options: NonNullable<Parameters<ExtensionAPI["exec"]>[2]> & { allowStderr?: boolean },
): Promise<ReturnType<typeof parseGitWorktreeInventory>> {
  const { allowStderr = false, ...execOptions } = options;
  const result = await pi.exec("git", ["worktree", "list", "--porcelain", "-z"], execOptions);
  if (
    result.code !== 0 ||
    result.killed ||
    result.truncated ||
    (!allowStderr && result.stderr?.trim())
  )
    return undefined;
  return parseGitWorktreeInventory(String(result.stdout ?? ""));
}

type GitWorktreeProvisionOptions = {
  primaryCheckout: string;
  destination: string;
  branch: string;
  base: string;
  signal?: AbortSignal;
};

const gitTimeout = 10_000;
const gitAddTimeout = 180_000;
const gitMaxBuffer = 64 * 1024;

async function gitOutput(
  pi: Pick<ExtensionAPI, "exec">,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  allowStderr = false,
  timeout = gitTimeout,
): Promise<string> {
  const result = await pi.exec("git", args, {
    cwd,
    signal,
    timeout,
    maxBuffer: gitMaxBuffer,
  });
  const output = String(result.stdout ?? "").trim();
  if (
    result.code !== 0 ||
    result.killed ||
    result.truncated ||
    (!allowStderr && result.stderr?.trim())
  )
    throw new Error(
      "Git worktree provisioning command failed: " +
        args[0] +
        (result.stderr?.trim() ? ": " + result.stderr.trim() : ""),
    );
  return output;
}

/** Creates a new linked checkout; the caller owns destination and assignment policy. */
export async function provisionGitWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  options: GitWorktreeProvisionOptions,
): Promise<{ checkoutPath: string; canonicalRepoKey: string; branch: string; head: string }> {
  const { primaryCheckout, destination, branch, base, signal } = options;
  if (
    !isAbsolute(primaryCheckout) ||
    resolve(primaryCheckout) !== primaryCheckout ||
    !isAbsolute(destination) ||
    resolve(destination) !== destination ||
    !branch ||
    branch.includes("\0") ||
    !base ||
    base.includes("\0")
  )
    throw new Error("Git worktree checkout, branch, and base must be resolved valid values");
  const primary = realpathSync.native(primaryCheckout);
  const parent = realpathSync.native(dirname(destination));
  if (join(parent, basename(destination)) !== destination || destination === primary)
    throw new Error(
      "Git worktree destination must be an unused canonical path distinct from the primary checkout",
    );
  try {
    realpathSync.native(destination);
    throw new Error("Git worktree destination already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if ((await gitOutput(pi, ["rev-parse", "--is-bare-repository"], primary, signal)) !== "false")
    throw new Error("Git worktree primary checkout must not be a bare repository");
  const gitDirectory = realpathSync.native(
    await gitOutput(pi, ["rev-parse", "--path-format=absolute", "--git-dir"], primary, signal),
  );
  const commonDirectory = realpathSync.native(
    await gitOutput(
      pi,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      primary,
      signal,
    ),
  );
  if (gitDirectory !== commonDirectory)
    throw new Error("Git worktree primary checkout must be the repository main checkout");
  const inventoryOptions = { cwd: primary, signal, timeout: gitTimeout, maxBuffer: gitMaxBuffer };
  const before = await readGitWorktreeInventory(pi, inventoryOptions);
  if (
    !before ||
    !before.some((entry) => realpathSync.native(entry.path) === primary) ||
    before.some((entry) => entry.branch === branch || entry.path === destination)
  )
    throw new Error("Git worktree inventory conflicts with the requested checkout");

  await gitOutput(pi, ["check-ref-format", "refs/heads/" + branch], primary, signal);
  const baseCommit = await gitOutput(
    pi,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", base + "^{commit}"],
    primary,
    signal,
  );
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit))
    throw new Error("Git worktree base did not resolve to a commit");

  try {
    await gitOutput(
      pi,
      ["worktree", "add", "-b", branch, "--", destination, baseCommit],
      primary,
      signal,
      true,
      gitAddTimeout,
    );
  } catch (error) {
    throw new Error(
      "Git worktree creation failed for " + destination + "; any created checkout was retained",
      {
        cause: error,
      },
    );
  }

  try {
    const after = await readGitWorktreeInventory(pi, inventoryOptions);
    const checkout = after?.find((entry) => sameDirectory(entry.path, destination));
    const observedCommon = realpathSync.native(
      await gitOutput(
        pi,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        destination,
        signal,
      ),
    );
    const observedBranch = await gitOutput(
      pi,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      destination,
      signal,
    );
    const observedHead = await gitOutput(
      pi,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      destination,
      signal,
    );
    if (
      !checkout ||
      checkout.branch !== branch ||
      checkout.head !== baseCommit ||
      observedCommon !== commonDirectory ||
      observedBranch !== branch ||
      observedHead !== baseCommit
    )
      throw new Error(
        "Git worktree inventory or checkout identity does not match the requested repository, branch, and commit",
      );
  } catch (error) {
    throw new Error("Git worktree verification failed; checkout retained at " + destination, {
      cause: error,
    });
  }
  return { checkoutPath: destination, canonicalRepoKey: commonDirectory, branch, head: baseCommit };
}
