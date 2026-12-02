import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  formatRuntimeBuild,
  isRuntimeBuild,
  sameRuntimeBuild,
  type RuntimeBuild,
} from "./compatibility.ts";
import { claimProcessLock, ProcessLockOccupiedError } from "./lock.ts";
import { herdsmanDataRoot, writeFileAtomically } from "./storage.ts";

type ObservedTransition = {
  previous: RuntimeBuild | null;
  current: RuntimeBuild;
};

function readObservedTransition(path: string): ObservedTransition | undefined {
  try {
    // Open nonblocking, then validate and read the same descriptor.
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
      // The previously shipped marker is a single RuntimeBuild.
      if (isRuntimeBuild(value)) return { previous: null, current: value };
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const record = value as Record<string, unknown>;
      if (
        Object.keys(record).length !== 2 ||
        !isRuntimeBuild(record.current) ||
        !(record.previous === null || isRuntimeBuild(record.previous))
      )
        return undefined;
      return { previous: record.previous, current: record.current };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

async function claimNoticeLock(path: string): Promise<(() => void) | undefined> {
  const claim = () => claimProcessLock(`${path}.lock`, { name: "Pi Herdsman upgrade notice" });
  try {
    try {
      return claim();
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
      await setTimeout(50);
      return claim();
    }
  } catch {
    // Fall back to observation without updating the marker.
    return undefined;
  }
}

export function registerUpgradeNotice(pi: ExtensionAPI, build: RuntimeBuild): void {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    let release: (() => void) | undefined;
    try {
      const path = join(herdsmanDataRoot(), "upgrade-notice.json");
      release = await claimNoticeLock(path);
      const previous = readObservedTransition(path)?.current;
      // ponytail: observe the existing runtime identity; resource-only
      // development changes without a new version may not trigger a notice.
      if (previous && sameRuntimeBuild(previous, build)) return;

      const summary = previous
        ? `Pi Herdsman build changed: ${formatRuntimeBuild(previous)} → ${formatRuntimeBuild(build)}.`
        : `Pi Herdsman ${formatRuntimeBuild(build)}: previous build unknown.`;
      ctx.ui.notify(
        `${summary}\nRun /skill:herdsman-upgrade to check for breaking changes and migration requirements.`,
        "warning",
      );
      if (release) {
        const transition: ObservedTransition = {
          previous: previous ?? null,
          current: build,
        };
        writeFileAtomically(path, `${JSON.stringify(transition)}\n`);
      }
    } catch {
      // Advisory only. Failed notification or persistence may be retried by another startup.
    } finally {
      try {
        release?.();
      } catch {
        // Lock cleanup must not block startup either.
      }
    }
  });
}
