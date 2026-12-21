import { SessionManager } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalCwd, sameDirectory } from "./directory-identity.ts";

function syncPath(path: string, flags: "r" | "r+"): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function reservePiSession(
  checkout: string,
  sessionDir: string,
  id: string = randomUUID(),
  prepare?: (saved: SessionManager) => void,
): { id: string; path: string } {
  const cwd = canonicalCwd(checkout);
  const session = SessionManager.create(cwd, sessionDir, { id });
  const path = session.getSessionFile();
  const header = session.getHeader();
  if (!path || header?.id !== id) throw new Error("Cannot reserve exact Pi session");

  // Opening the materialized native header makes Pi persist later custom entries
  // immediately, without requiring a conversation to start.
  // Pi creates session directories lazily; this write needs the parent first.
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
  const saved = SessionManager.open(path);
  if (saved.getSessionId() !== id || !sameDirectory(saved.getCwd(), cwd))
    throw new Error("Reserved Pi session identity mismatch");

  prepare?.(saved);

  const canonical = realpathSync(path);
  syncPath(canonical, "r+");
  if (process.platform !== "win32") syncPath(dirname(canonical), "r");
  return { id, path: canonical };
}
