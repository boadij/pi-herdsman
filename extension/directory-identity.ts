import { realpathSync, statSync } from "node:fs";
import { resolve, toNamespacedPath } from "node:path";

export function sameDirectory(left: string, right: string): boolean {
  try {
    const leftPath = realpathSync.native(left);
    const rightPath = realpathSync.native(right);
    const leftStat = statSync(leftPath, { bigint: true });
    const rightStat = statSync(rightPath, { bigint: true });
    if (!leftStat.isDirectory() || !rightStat.isDirectory()) return false;
    if (leftStat.dev !== 0n && rightStat.dev !== 0n && leftStat.ino !== 0n && rightStat.ino !== 0n)
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    return leftPath === rightPath;
  } catch {
    return false;
  }
}

/** Compare persisted checkout paths even after the directory has been removed. */
export function sameAssignmentCheckoutPath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return (
    a === b ||
    (process.platform === "win32" && toNamespacedPath(a) === toNamespacedPath(b)) ||
    sameDirectory(a, b)
  );
}

export function canonicalCwd(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
export function sameCwd(observed: unknown, expected: string): boolean {
  if (typeof observed !== "string") return false;
  return canonicalCwd(observed) === canonicalCwd(expected);
}
