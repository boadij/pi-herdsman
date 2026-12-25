#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createDesignerRuntime } from "../extension/designer/runtime.ts";

const usage = "Usage: pi-herdsman-designer [--cwd DIR]";

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage + "\nShow a temporary private loopback link. Stop with Ctrl+C.\n");
    return;
  }
  if (
    args.length &&
    (args.length !== 2 || args[0] !== "--cwd" || !args[1] || args[1].startsWith("--"))
  )
    throw new Error(usage);
  const terminal = process.stdout.isTTY ? process.stdout : process.stderr;
  if (!terminal.isTTY)
    throw new Error("Designer needs a terminal to show the private launch link.");
  const cwd = realpathSync(args[1] ?? process.cwd());
  if (!statSync(cwd).isDirectory()) throw new Error(usage);
  const store = new ProjectTrustStore(getAgentDir());
  const runtime = createDesignerRuntime();
  let stopped = false;
  function stop() {
    stopped = true;
    void runtime.close().catch(() => {
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const url = await runtime.open(() => {
      let trusted = false;
      try {
        trusted = store.get(cwd) === true;
      } catch {
        // Unavailable Pi trust evidence cannot authorize project sources.
      }
      return { cwd, trusted, editing: "tui" };
    });
    if (!stopped)
      terminal.write(
        "Herdsman Designer · temporary loopback link (keep private). Stop with Ctrl+C.\n" +
          url +
          "\n",
      );
  } catch (error) {
    if (!stopped) throw error;
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(
    (error instanceof Error ? error.message : "Could not start Designer") + "\n",
  );
  process.exitCode = 1;
});
