#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { lanInterfaces, privateIPv4 } from "../extension/designer/lan.ts";
import { createDesignerRuntime, designerLink } from "../extension/designer/runtime.ts";

import { serveNotice } from "../extension/designer/serve.ts";

const usage = "Usage: pi-herdsman-designer [--cwd DIR] [--lan IPv4 | --tailscale]";

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(
      usage +
        "\nShow a temporary private link (loopback by default; --lan requires private IPv4 and browser certificate verification for HTTPS editing). Stop with Ctrl+C.\n--tailscale: " +
        serveNotice +
        "\n",
    );
    return;
  }
  let tailscale = false;
  let address: string | undefined;
  let directory: string | undefined;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--tailscale" && !tailscale && !address) tailscale = true;
    else if (flag === "--lan" && !tailscale && !address && args[0] && privateIPv4(args[0]))
      address = args.shift();
    else if (flag === "--cwd" && !directory && args[0] && !args[0].startsWith("--"))
      directory = args.shift();
    else throw new Error(usage);
  }
  const terminal = process.stdout.isTTY ? process.stdout : process.stderr;
  if (!terminal.isTTY || ((address || tailscale) && !process.stdin.isTTY))
    throw new Error("Designer needs a terminal to show the private launch link.");
  const selected = address && lanInterfaces().find((entry) => entry.address === address);
  if (address && !selected)
    throw new Error("Designer needs a unique assigned private LAN IPv4 address");
  const cwd = realpathSync(directory ?? process.cwd());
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
    async function prompt(message: string, signal: AbortSignal) {
      const input = createInterface({ input: process.stdin, output: terminal });
      input.once("SIGINT", stop);
      input.once("close", stop);
      try {
        return await input.question(message + "\n> ", { signal });
      } finally {
        input.off("close", stop);
        input.close();
      }
    }
    const { url, fingerprint } = await runtime.open(
      () => {
        let trusted = false;
        try {
          trusted = store.get(cwd) === true;
        } catch {
          // Unavailable Pi trust evidence cannot authorize project sources.
        }
        return { cwd, trusted, editing: "tui" };
      },
      tailscale
        ? {
            kind: "tailscale",
            beforeStart: () => {
              terminal.write(serveNotice + "\n");
            },
            report: (message) => {
              terminal.write(message + "\n");
              process.exitCode = 1;
            },
          }
        : selected
          ? { kind: "lan", selected, prompt }
          : undefined,
    );
    if (!stopped) terminal.write(designerLink(url, fingerprint) + "\nStop with Ctrl+C.\n");
  } catch (error) {
    await runtime.close();
    if (!stopped) throw error;
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(
    (error instanceof Error ? error.message : "Could not start Designer") + "\n",
  );
  process.exitCode = 1;
});
