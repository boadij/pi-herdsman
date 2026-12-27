import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fail } from "./errors.ts";

const SHA256 = /^[0-9a-f]{64}$/;

export type RuntimeBuild = Readonly<{
  version: string;
  sha256: string;
}>;

export function runtimeBuild(version: string, path: string): RuntimeBuild {
  return Object.freeze({
    version,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  });
}

export function isRuntimeBuild(value: unknown): value is RuntimeBuild {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 2 &&
    typeof record.version === "string" &&
    record.version.length > 0 &&
    record.version.length <= 128 &&
    typeof record.sha256 === "string" &&
    SHA256.test(record.sha256)
  );
}

export function sameRuntimeBuild(left: RuntimeBuild, right: RuntimeBuild): boolean {
  return left.version === right.version && left.sha256 === right.sha256;
}

// Bump when ordinary message semantics (including evidence, ACKs or retries) change incompatibly.
export const MESSAGING_PROTOCOL = 1;

export function isMessagingProtocol(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function messagingProtocolIssue(
  local: RuntimeBuild,
  remote: { build?: unknown; messagingProtocol?: unknown },
): "messaging_protocol_unsupported" | "messaging_protocol_unverified" | undefined {
  if (!isRuntimeBuild(remote.build)) return "messaging_protocol_unverified";
  if (remote.messagingProtocol === undefined)
    return sameRuntimeBuild(local, remote.build) ? undefined : "messaging_protocol_unverified";
  if (!isMessagingProtocol(remote.messagingProtocol)) return "messaging_protocol_unverified";
  return remote.messagingProtocol === MESSAGING_PROTOCOL
    ? undefined
    : "messaging_protocol_unsupported";
}

export function requireMessagingProtocol(
  local: RuntimeBuild,
  remote: { build?: unknown; messagingProtocol?: unknown },
  operation: string,
  target: string,
): void {
  const issue = messagingProtocolIssue(local, remote);
  if (issue)
    fail(
      issue,
      issue === "messaging_protocol_unsupported"
        ? `Unsupported Herdsman messaging protocol for ${target}.`
        : `Cannot verify a compatible Herdsman messaging protocol for ${target}.`,
      operation,
      { details: { messagingProtocol: remote.messagingProtocol ?? null } },
    );
}

export function formatRuntimeBuild(build: RuntimeBuild): string {
  return `v${build.version} · ${build.sha256.slice(0, 12)}`;
}

// Plain "version:sha256" encoding avoids quote-bearing JSON in argv, which
// Windows PowerShell 5.1 strips when passing arguments to native executables.
export function formatExpectedBuildArgument(build: RuntimeBuild): string {
  return `${build.version}:${build.sha256}`;
}

export function parseExpectedBuildArgument(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const separator = raw.lastIndexOf(":");
  if (separator <= 0) return undefined;
  return { version: raw.slice(0, separator), sha256: raw.slice(separator + 1) };
}

export function requireCurrentLaunchArtifact(
  loaded: RuntimeBuild,
  extensionPath: string,
  operation: string,
): void {
  let artifactSha256: string;
  try {
    artifactSha256 = runtimeBuild(loaded.version, extensionPath).sha256;
  } catch {
    fail(
      "incompatible_build",
      "Cannot verify the Herdsman artifact selected for managed launch.",
      operation,
      {
        nextAction:
          "Verify the installation and restart the initiating Pi session before retrying.",
        details: { localBuild: loaded, artifactSha256: null },
      },
    );
  }
  if (artifactSha256 !== loaded.sha256) {
    fail(
      "incompatible_build",
      `Herdsman launch artifact no longer matches the loaded build (${formatRuntimeBuild(loaded)}). Restart this Pi session before launching managed work.`,
      operation,
      {
        nextAction:
          "Restart the initiating Pi session and verify /herdsman-version; assess migration requirements if the build changed.",
        details: { localBuild: loaded, artifactSha256 },
      },
    );
  }
}

export function requireCompatibleBuild(
  local: RuntimeBuild,
  remote: RuntimeBuild | undefined,
  operation: string,
  target: string,
): asserts remote is RuntimeBuild {
  if (remote && sameRuntimeBuild(local, remote)) return;

  fail(
    "incompatible_build",
    remote
      ? `Pi Herdsman build mismatch for ${target}: local ${formatRuntimeBuild(local)}, target ${formatRuntimeBuild(remote)}.`
      : `Cannot establish Pi Herdsman build compatibility for ${target}; the target predates the current runtime identity contract.`,
    operation,
    {
      nextAction: remote
        ? "Restart the Pi session that remained running across the Herdsman update. If uncertain, restart this session and any still-running target session, then retry."
        : `Restart ${target} so it reloads the current Pi Herdsman build.`,
      details: { localBuild: local, remoteBuild: remote ?? null },
    },
  );
}
