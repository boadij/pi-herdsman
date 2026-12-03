import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalCwd, sameDirectory } from "./herdr.ts";
import {
  COORDINATOR_DEFINITION_ENTRY,
  readCoordinatorDefinitionBinding,
  verifyAssignedLeadDefinition,
} from "./supervision.ts";

export function coordinatorSessionDirectory(checkout: string, agentDir: string): string {
  const cwd = canonicalCwd(checkout);
  const override = process.env.PI_CODING_AGENT_SESSION_DIR;
  // Pi resolves the session directory before loading trusted project resources.
  const configured = override
    ? SettingsManager.inMemory({ sessionDir: override }).getSessionDir()
    : SettingsManager.create(cwd, agentDir).getSessionDir();
  return configured ? resolve(cwd, configured) : SessionManager.create(cwd).getSessionDir();
}

function syncPath(path: string, flags: "r" | "r+"): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function reserveCoordinatorSession(
  checkout: string,
  sessionDir: string,
  id: string = randomUUID(),
  assignedDefinition?: string,
): { id: string; path: string } {
  const cwd = canonicalCwd(checkout);
  const session = SessionManager.create(cwd, sessionDir, { id });
  const path = session.getSessionFile();
  const header = session.getHeader();
  if (!path || header?.id !== id) throw new Error("Cannot reserve exact Coordinator session");

  // Opening the materialized native header makes Pi persist later custom entries
  // immediately, without requiring a conversation to start.
  // Pi creates session directories lazily; this write needs the parent first.
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(header) + "\n", { flag: "wx", mode: 0o600 });
  const saved = SessionManager.open(path);
  if (saved.getSessionId() !== id || !sameDirectory(saved.getCwd(), cwd))
    throw new Error("Reserved Coordinator session identity mismatch");

  if (assignedDefinition !== undefined) {
    saved.appendCustomEntry(COORDINATOR_DEFINITION_ENTRY, {
      version: 1,
      sessionId: id,
      category: "lead",
      name: assignedDefinition,
    });
    const binding = readCoordinatorDefinitionBinding(SessionManager.open(path).getEntries(), id);
    if (!binding) throw new Error("Reserved Lead session definition was not persisted");
    verifyAssignedLeadDefinition(binding, assignedDefinition, true);
  }

  const canonical = realpathSync(path);
  syncPath(canonical, "r+");
  if (process.platform !== "win32") syncPath(dirname(canonical), "r");
  return { id, path: canonical };
}
