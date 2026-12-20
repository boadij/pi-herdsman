import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  parseStartupModelExpectation,
  type inheritedStartupModelExpectation,
} from "./agent-model-overrides.ts";
import { isRuntimeBuild, type RuntimeBuild } from "./compatibility.ts";
import { coordinatorLaunchPaneAbsent, type NativeStartupObservation } from "./herdr.ts";
import {
  coordinatorAdmissionClaimIsCurrent,
  coordinatorAdmissionLockPath,
  type ProcessLockClaim,
} from "./lock.ts";
import {
  readCoordinatorStartupRecord,
  settleCoordinatorStartupRecord,
  supervisionRuntime,
  type CoordinatorStartAttempt,
  type CoordinatorStartupRecord,
  type StartupInventoryProblem,
} from "./supervision.ts";

export const COORDINATOR_LAUNCH_FLAG = "herdsman-launch";

export class CoordinatorStartupError extends Error {}

export type CoordinatorLaunch = { launchId: string; build: RuntimeBuild } & (
  | { configuration: string }
  | {
      projectTrusted: boolean;
      expectedModel?: ReturnType<typeof inheritedStartupModelExpectation>;
    }
);

type CoordinatorLaunchEnvelope = Record<string, unknown> & { launchId: string };

export function coordinatorLaunchArgs(launch: CoordinatorLaunch): string[] {
  return [`--${COORDINATOR_LAUNCH_FLAG}=${JSON.stringify(launch)}`];
}

export function decodeCoordinatorLaunchEnvelope(raw: unknown): CoordinatorLaunchEnvelope {
  let parsed: unknown;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Report the same bounded error as for a malformed envelope.
    }
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    "launchId" in parsed &&
    Object.hasOwn(parsed, "launchId") &&
    typeof parsed.launchId === "string" &&
    parsed.launchId.length > 0
  )
    return parsed as CoordinatorLaunchEnvelope;
  throw new CoordinatorStartupError("Coordinator launch envelope is invalid");
}

export function validateCoordinatorLaunch(
  envelope: CoordinatorLaunchEnvelope,
  role: Extract<CoordinatorStartAttempt, { phase: "pending" }>["role"],
): CoordinatorLaunch {
  const { launchId, build, ...expectations } = envelope;
  if (!isRuntimeBuild(build))
    throw new CoordinatorStartupError("Coordinator launch build is invalid");
  const keys = Object.keys(expectations);
  if (role !== "assigned-lead") {
    const { configuration } = expectations;
    if (
      keys.length === 1 &&
      keys[0] === "configuration" &&
      typeof configuration === "string" &&
      /^[0-9a-f]{64}$/u.test(configuration)
    )
      return { launchId, build, configuration };
    throw new CoordinatorStartupError("Coordinator launch configuration is invalid");
  }
  const { projectTrusted, expectedModel } = expectations;
  if (
    !keys.includes("projectTrusted") ||
    typeof projectTrusted !== "boolean" ||
    keys.some((key) => key !== "projectTrusted" && key !== "expectedModel")
  )
    throw new CoordinatorStartupError("Assigned Lead launch expectations are invalid");
  if (!keys.includes("expectedModel")) return { launchId, build, projectTrusted };
  try {
    const model = parseStartupModelExpectation(expectedModel);
    if ("provider" in model && model.thinking === undefined && model.thinkingMode === undefined) {
      const { provider, id, requireCatalog } = model;
      return { launchId, build, projectTrusted, expectedModel: { provider, id, requireCatalog } };
    }
  } catch {
    // Do not publish parser details as Coordinator diagnostics.
  }
  throw new CoordinatorStartupError("Assigned Lead launch model expectation is invalid");
}

export type StartupReconciliation =
  | { status: "ready" }
  | { status: "absent" }
  | { status: "unresolved"; reason: string };

type ReconciliationOptions = {
  /** Observe exact current readiness and launch attestation, without mutating state. */
  verifyReady?: (
    record: Extract<CoordinatorStartAttempt, { phase: "claimed" }>,
  ) => Promise<boolean>;
  signal?: AbortSignal;
} & (
  | { mode: "preview" }
  | {
      mode: "settle";
      /** Lease held by the caller in the current Pi profile and Herdr socket. */
      admission: ProcessLockClaim;
      /** Throw if operation-specific authority or target identity has changed. */
      revalidate: () => void | Promise<void>;
      /** Only the restoring Pi may exclude its own verified foreground execution. */
      nativeExecution?: () => NativeStartupObservation;
    }
);

export function isCoordinatorStartupDispatchObsolete(record: CoordinatorStartupRecord): boolean {
  if (record.version === 2) {
    try {
      return !coordinatorAdmissionClaimIsCurrent(record.admission);
    } catch (error) {
      // Preview has no lease of its own. Distinguish a missing canonical lock
      // from an existing lock whose owner couldn't be read.
      if (
        error instanceof Error &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      )
        return !lstatSync(coordinatorAdmissionLockPath(), { throwIfNoEntry: false });
      throw error;
    }
  }
  if (!record.admission || record.admission.pid > 0x7fffffff) return false;
  // v1 dispatch did not require a v2 launch credential. A different lock generation
  // is not enough: without process birth identity, even a reused PID is ambiguous.
  try {
    process.kill(record.admission.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function describeStartupInventoryProblems(
  problems: readonly StartupInventoryProblem[],
): string {
  if (!problems.length) return "";
  const sample = problems.slice(0, 3).map(({ reason }) => reason.replaceAll("_", " "));
  const more = problems.length - sample.length;
  const suffix = more ? "; " + more + " more" : "";
  return (
    "Startup inventory has unknown scope (" +
    sample.join(", ") +
    suffix +
    "); inspect retained startup evidence before retrying."
  );
}

/** Reconcile one record from the current profile/socket inventory; relevance belongs to the caller. */
export async function reconcileCoordinatorStartup(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  record: CoordinatorStartupRecord,
  options: ReconciliationOptions,
): Promise<StartupReconciliation> {
  const { signal, verifyReady } = options;
  const unresolved = (reason: string): StartupReconciliation => ({ status: "unresolved", reason });
  signal?.throwIfAborted();
  // A legacy Manager guard may have no launch ID at all. Neither this record nor
  // native absence alone can settle the separate repository-scoped reservation.
  if (record.role === "manager" || record.role === undefined)
    return unresolved("Manager startup requires repository-scoped launch reconciliation.");

  if (record.version === 2 && record.core)
    return unresolved("Core startup requires exact native execution reconciliation.");

  const hasAdmission = () =>
    options.mode === "preview" || coordinatorAdmissionClaimIsCurrent(options.admission);
  let failure = "Cannot read startup evidence or verify current admission.";
  try {
    const runtime = supervisionRuntime();
    const unchanged = () =>
      isDeepStrictEqual(readCoordinatorStartupRecord(runtime, record.sessionId), record);
    if (!hasAdmission()) return unresolved("Coordinator admission is no longer current.");
    if (!unchanged()) return unresolved("Startup record changed; reobserve retained evidence.");

    const ready = async () =>
      record.version === 2 &&
      record.phase === "claimed" &&
      !!verifyReady &&
      (await verifyReady(record));
    const absent = () =>
      coordinatorLaunchPaneAbsent(
        pi,
        ctx,
        {
          workspaceId: record.workspaceId,
          paneId: record.paneId,
          sessionId: record.sessionId,
          sessionFile: record.version === 2 ? record.sessionFile : record.recoverySessionFile,
        },
        signal,
        options.mode === "settle" ? options.nativeExecution?.() : undefined,
      );

    failure = "Could not verify exact Coordinator readiness or Herdr placement.";
    const status = (await ready()) ? "ready" : "absent";
    if (status === "absent") {
      if (!isCoordinatorStartupDispatchObsolete(record))
        return unresolved("Cannot rule out dispatch by the recorded launcher.");
      if (!(await absent())) return unresolved("Exact Herdr placement is not proven absent.");
    }

    if (options.mode === "settle") {
      failure = "Could not revalidate startup reconciliation authority or target identity.";
      signal?.throwIfAborted();
      await options.revalidate();
      if (!hasAdmission()) return unresolved("Coordinator admission is no longer current.");
      failure = "Could not reobserve exact Coordinator readiness or Herdr placement.";
      if (!(await (status === "ready" ? ready() : absent())))
        return unresolved("Coordinator readiness or placement changed during reconciliation.");
      if (status === "absent" && options.nativeExecution) await options.revalidate();
    }

    signal?.throwIfAborted();
    if (!hasAdmission()) return unresolved("Coordinator admission is no longer current.");
    if (status === "absent" && !isCoordinatorStartupDispatchObsolete(record))
      return unresolved("Cannot rule out dispatch by the recorded launcher.");
    failure =
      "Startup record changed or could not be verified during reconciliation; reobserve retained evidence.";
    if (
      !(options.mode === "settle" ? settleCoordinatorStartupRecord(runtime, record) : unchanged())
    )
      return unresolved(failure);
    return { status };
  } catch {
    signal?.throwIfAborted();
    return unresolved(failure);
  }
}
