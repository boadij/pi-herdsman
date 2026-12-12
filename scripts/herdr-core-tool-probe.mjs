import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Loaded after Herdsman on the isolated ordinary Lead only. Never gate the turn on evidence.
export default function observe(pi) {
  function snapshot() {
    try {
      return {
        registered: pi.getAllTools().some(({ name }) => name === "delegate_agent"),
        active: pi.getActiveTools().includes("delegate_agent"),
      };
    } catch {
      return undefined;
    }
  }
  let startup;
  pi.on("session_start", () => {
    startup = snapshot();
  });
  let observed = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (observed) return;
    observed = true;
    const path = join(ctx.sessionManager.getSessionDir(), "core-tool-probe.json");
    void writeFile(path, JSON.stringify({ startup, firstTurn: snapshot() }), {
      flag: "wx",
      mode: 0o600,
    }).catch(() => {});
  });
}
