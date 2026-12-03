import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAbsolute, relative, sep } from "node:path";

export const WORKTREE_PROVISIONING_LOCK_REASON = "pi-herdsman: provisioning";

type GitWorktreeEntry = {
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
  locked?: boolean;
  lockReason?: string;
  prunable?: boolean;
};

// Match the exact inventory entry first. For containment, pass physical checkout and root paths.
export function isIncompleteWorktreeProvisioning(
  entry: GitWorktreeEntry,
  physicalCowDirectory: string,
): boolean {
  if (!entry.locked) return false;
  if (entry.lockReason === WORKTREE_PROVISIONING_LOCK_REASON || entry.lockReason === "initializing")
    return true;
  const child = relative(physicalCowDirectory, entry.path);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export function parseGitWorktreeInventory(output: string): GitWorktreeEntry[] | undefined {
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
  const worktrees: GitWorktreeEntry[] = [];
  for (const values of records) {
    if (!values[0]?.startsWith("worktree ")) return undefined;
    let path: string | undefined;
    let head: string | undefined;
    let branch: string | undefined;
    let bare = false;
    let detached = false;
    let locked = false;
    let lockReason: string | undefined;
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
              : value === "locked" || value.startsWith("locked ")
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
      } else if (key === "locked") {
        locked = true;
        if (value !== "locked") lockReason = value.slice("locked ".length);
      } else if (/^prunable(?: .*)?$/.test(value)) prunable = true;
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
      ...(lockReason !== undefined ? { lockReason } : {}),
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
