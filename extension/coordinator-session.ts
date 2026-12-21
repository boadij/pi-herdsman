import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { canonicalCwd } from "./directory-identity.ts";
import { reservePiSession } from "./pi-session.ts";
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

export function reserveCoordinatorSession(
  checkout: string,
  sessionDir: string,
  id?: string,
  assignedDefinition?: string,
): { id: string; path: string } {
  return reservePiSession(checkout, sessionDir, id, (saved) => {
    if (assignedDefinition === undefined) return;
    const id = saved.getSessionId();
    saved.appendCustomEntry(COORDINATOR_DEFINITION_ENTRY, {
      version: 1,
      sessionId: id,
      category: "lead",
      name: assignedDefinition,
    });
    const binding = readCoordinatorDefinitionBinding(
      SessionManager.open(saved.getSessionFile()!).getEntries(),
      id,
    );
    if (!binding) throw new Error("Reserved Lead session definition was not persisted");
    verifyAssignedLeadDefinition(binding, assignedDefinition, true);
  });
}
