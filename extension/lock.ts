import * as fs from "node:fs";
import { realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, resolve } from "node:path";
import { herdsmanTempRoot, isIncidentalMetadata, nodeOnlyAgentDir } from "./storage.ts";

export class ProcessLockOccupiedError extends Error {
  readonly code = "PROCESS_LOCK_OCCUPIED";
}

export type ProcessLockClaim = { pid: number; id: string };

export function assignmentLockPath(mailbox: string): string {
  return join(
    herdsmanTempRoot(),
    "locks",
    `assignment-${createHash("sha256").update(mailbox).digest("hex")}`,
  );
}

export function sessionActivationLockPath(canonicalSessionPath: string): string {
  return join(
    herdsmanTempRoot(),
    "locks",
    `session-${createHash("sha256").update(canonicalSessionPath).digest("hex")}`,
  );
}

/**
 * Coordinator admission is shared by sessions in one Pi profile and Herdr
 * socket. It is deliberately coarser than repository startup locks.
 * ponytail: serialize Coordinator admission per profile/socket; split by
 * verified repository only if launch contention becomes material.
 */
export function coordinatorAdmissionLockPath(
  agentDir = nodeOnlyAgentDir(),
  socket = process.env.HERDR_SOCKET_PATH,
): string {
  if (typeof socket !== "string" || !socket.trim() || socket.includes("\0"))
    throw new Error("HERDR_SOCKET_PATH is required for Coordinator admission");
  const scope = JSON.stringify([canonicalAdmissionProfile(resolve(agentDir)), resolve(socket)]);
  return join(
    herdsmanTempRoot(),
    "locks",
    `coordinator-admission-${createHash("sha256").update(scope).digest("hex")}`,
  );
}

function canonicalAdmissionProfile(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(canonicalAdmissionProfile(parent), basename(path));
  }
}

export function acquireCoordinatorAdmission(agentDir?: string, socket?: string): ProcessLockLease {
  return acquireProcessLock(coordinatorAdmissionLockPath(agentDir, socket), {
    name: "Coordinator admission",
    occupiedMessage: "Coordinator admission is busy; no new execution was admitted",
  });
}

export function coordinatorAdmissionClaimIsCurrent(
  claim: ProcessLockClaim,
  agentDir?: string,
  socket?: string,
): boolean {
  const current = readProcessLockStatus(
    coordinatorAdmissionLockPath(agentDir, socket),
    "Coordinator admission",
  );
  return current.live && current.claim.pid === claim.pid && current.claim.id === claim.id;
}

export function claimAssignmentLock(mailbox: string): () => void {
  return claimProcessLock(assignmentLockPath(mailbox), {
    name: "managed assignment",
    occupiedMessage: "Managed assignment is already changing",
  });
}

export function tryClaimAssignmentLock(mailbox: string): (() => void) | undefined {
  try {
    return claimAssignmentLock(mailbox);
  } catch (error) {
    if (error instanceof ProcessLockOccupiedError) return undefined;
    throw error;
  }
}

export async function waitForAssignmentLock(
  mailbox: string,
  signal?: AbortSignal,
): Promise<(() => void) | undefined> {
  const deadline = performance.now() + 30_000;
  while (true) {
    signal?.throwIfAborted();
    const release = tryClaimAssignmentLock(mailbox);
    if (release) return release;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    await delay(Math.min(10, remaining), undefined, { signal });
  }
}

export function claimSessionActivationLock(canonicalSessionPath: string): () => void {
  return claimProcessLock(sessionActivationLockPath(canonicalSessionPath), {
    name: "session activation",
    occupiedMessage: "The exact Pi session is already being activated",
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ProcessLockLease = { claim: ProcessLockClaim; release: () => void };
type LockOwner = ProcessLockClaim & {
  linuxBirth?: { bootId: string; startTicks: string };
};

type ProcessLockOptions = {
  afterStaleOwnerRemoved?: () => void;
  name?: string;
  occupiedMessage?: string;
  verifyIntegrity?: boolean;
};

export function isProcessLockClaim(value: unknown): value is ProcessLockClaim {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claim = value as Record<string, unknown>;
  if (
    Object.keys(claim).length !== 2 ||
    !Object.hasOwn(claim, "pid") ||
    !Object.hasOwn(claim, "id") ||
    !Number.isInteger(claim.pid) ||
    (claim.pid as number) <= 0 ||
    typeof claim.id !== "string" ||
    !UUID.test(claim.id)
  )
    return false;
  return true;
}

class UnsafeProcessLockError extends Error {}

function assertProcessLockIntegrity(path: string, directory: boolean): void {
  const stat = fs.lstatSync(path);
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
  )
    throw new UnsafeProcessLockError(
      `Unsafe process lock ${directory ? "directory" : "owner file"} "${path}"`,
    );
}

function readProcessLockOwner(path: string, owner: string, verifyIntegrity: boolean): LockOwner {
  const ownerPath = join(path, owner);
  if (verifyIntegrity) {
    assertProcessLockIntegrity(path, true);
    assertProcessLockIntegrity(ownerPath, false);
  }
  const value: unknown = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid process lock claim");
  const record = value as Record<string, unknown>;
  const claim = { pid: record.pid, id: record.id };
  if (
    !isProcessLockClaim(claim) ||
    owner !== `${claim.pid}-${claim.id}` ||
    (Object.keys(record).length !== 2 && Object.keys(record).length !== 3) ||
    (Object.keys(record).length === 3 && !Object.hasOwn(record, "linuxBirth"))
  )
    throw new Error("invalid process lock claim");
  if (Object.hasOwn(record, "linuxBirth")) {
    const birth = record.linuxBirth;
    if (
      !birth ||
      typeof birth !== "object" ||
      Array.isArray(birth) ||
      Object.keys(birth).length !== 2 ||
      typeof (birth as Record<string, unknown>).bootId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
        (birth as Record<string, string>).bootId,
      ) ||
      typeof (birth as Record<string, unknown>).startTicks !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test((birth as Record<string, string>).startTicks)
    )
      throw new Error("invalid process lock identity");
    return { ...claim, linuxBirth: birth as LockOwner["linuxBirth"] };
  }
  return claim;
}

function readLinuxBirth(pid: number): NonNullable<LockOwner["linuxBirth"]> | undefined {
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !processExists(pid)) return undefined;
    throw error;
  }
  const end = stat.lastIndexOf(") ");
  if (end < 0 || !stat.startsWith(`${pid} (`)) throw new Error("Invalid Linux process stat");
  const fields = stat
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  const startTicks = fields[19];
  if (
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bootId) ||
    fields.length < 20 ||
    !startTicks ||
    !/^(0|[1-9][0-9]*)$/.test(startTicks)
  )
    throw new Error("Invalid Linux process identity");
  return { bootId, startTicks };
}

function processOwnerExists(owner: LockOwner): boolean {
  if (!processExists(owner.pid)) return false;
  if (process.platform !== "linux") return true;
  if (!owner.linuxBirth) throw new Error("Linux lock owner identity is unverifiable");
  const current = readLinuxBirth(owner.pid);
  if (!current) return false;
  return (
    current.bootId === owner.linuxBirth.bootId && current.startTicks === owner.linuxBirth.startTicks
  );
}

function publicClaim(owner: LockOwner): ProcessLockClaim {
  return { pid: owner.pid, id: owner.id };
}

function ownerMissing(path: string): boolean {
  try {
    fs.lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function lockOwnerEntry(
  path: string,
  verifyIntegrity: boolean,
): { owner: string; metadata: string[] } {
  if (verifyIntegrity) assertProcessLockIntegrity(path, true);
  const entries = fs.readdirSync(path, { withFileTypes: true });
  const owners = entries.filter((entry) => !isIncidentalMetadata(entry));
  if (owners.length !== 1 || !owners[0]!.isFile()) throw new Error("Invalid process lock owner");
  return {
    owner: owners[0]!.name,
    metadata: entries.filter(isIncidentalMetadata).map((entry) => entry.name),
  };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function publishClaim(parent: string, claimDir: string, owner: string, payload: string): void {
  // Publish the owner record before the canonical rename so observers never
  // see an empty canonical lock.
  const temporary = join(parent, `.${basename(claimDir)}.${randomUUID()}.tmp`);
  fs.mkdirSync(temporary, 0o700);
  const temporaryOwner = join(temporary, owner);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporaryOwner, "wx", 0o600);
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temporaryOwner, 0o600);
    fs.renameSync(temporary, claimDir);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(temporaryOwner);
    } catch {}
    try {
      fs.rmdirSync(temporary);
    } catch {}
  }
}

function quarantinesOf(claimDir: string): string[] {
  const prefix = `.${basename(claimDir)}.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dirname(claimDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".stale"))
    .map((entry) => join(dirname(claimDir), entry));
}

function displacedLiveClaimExists(claimDir: string, verifyIntegrity: boolean): boolean {
  for (const quarantine of quarantinesOf(claimDir)) {
    try {
      // A quarantine already emptied by a concurrent cleanup holds no claim.
      const entries = fs.readdirSync(quarantine, { withFileTypes: true });
      if (entries.every(isIncidentalMetadata)) continue;
      const { owner } = lockOwnerEntry(quarantine, verifyIntegrity);
      if (processOwnerExists(readProcessLockOwner(quarantine, owner, verifyIntegrity))) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return false;
}

/** Remove this exact claim from a quarantine; never touches another claim. */
function clearDisplacedClaim(
  claimDir: string,
  ownerPath: string,
  claim: ProcessLockClaim,
  verifyIntegrity: boolean,
): void {
  for (const quarantine of quarantinesOf(claimDir)) {
    try {
      const { owner, metadata } = lockOwnerEntry(quarantine, verifyIntegrity);
      if (owner !== basename(ownerPath)) continue;
      const found = readProcessLockOwner(quarantine, owner, verifyIntegrity);
      if (found.pid !== claim.pid || found.id !== claim.id) continue;
      unlinkMetadata(quarantine, metadata);
      fs.unlinkSync(join(quarantine, owner));
      fs.rmdirSync(quarantine);
      return;
    } catch {
      // Not this lease's quarantine, or already cleaned concurrently.
    }
  }
}

export function readLiveProcessLock(path: string, name = "process lock"): ProcessLockClaim {
  const { claim, live } = readProcessLockStatus(path, name);
  if (!live) throw new Error(`Unable to verify ${name}`);
  return claim;
}

export function readProcessLockStatus(
  path: string,
  name = "process lock",
  verifyIntegrity = false,
): { claim: ProcessLockClaim; live: boolean } {
  const verifyMessage = `Unable to verify ${name}`;
  let owner: string;
  try {
    ({ owner } = lockOwnerEntry(path, verifyIntegrity));
  } catch (error) {
    throw new Error(verifyMessage, { cause: error });
  }
  try {
    const record = readProcessLockOwner(path, owner, verifyIntegrity);
    return { claim: publicClaim(record), live: processOwnerExists(record) };
  } catch (error) {
    throw new Error(verifyMessage, { cause: error });
  }
}

/** Observe an optional lock beneath an already validated Manager authority path. */
export function readManagerLockStatus(path: string, name = "Manager supervision lease") {
  if (!fs.lstatSync(path, { throwIfNoEntry: false })) return undefined;
  return readProcessLockStatus(path, name, true);
}

export function acquireProcessLock(
  path: string,
  options: ProcessLockOptions = {},
): ProcessLockLease {
  const name = options.name ?? "process lock";
  const verifyIntegrity = options.verifyIntegrity ?? false;
  const verifyMessage = `Unable to verify ${name}`;
  const occupiedMessage =
    options.occupiedMessage ?? `${name[0].toUpperCase()}${name.slice(1)} is in progress`;
  const recoverMessage = `Unable to recover ${name}`;
  const parent = dirname(path);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  const claimDir = path;
  const claim: ProcessLockClaim = { pid: process.pid, id: randomUUID() };
  const lockOwner: LockOwner =
    process.platform === "linux" ? { ...claim, linuxBirth: readLinuxBirth(process.pid)! } : claim;
  const owner = `${claim.pid}-${claim.id}`;
  const payload = JSON.stringify(lockOwner);
  const ownerPath = join(claimDir, owner);

  // An empty canonical directory is ambiguous and must not be replaced.
  try {
    lockOwnerEntry(claimDir, verifyIntegrity);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(verifyMessage, { cause: error });
  }

  try {
    // Publish the complete claim with one rename.  In particular, never
    // create the canonical directory before its owner record exists.
    publishClaim(parent, claimDir, owner, payload);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error;
    let observedOwner: string;
    try {
      ({ owner: observedOwner } = lockOwnerEntry(claimDir, verifyIntegrity));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw new Error(verifyMessage, { cause: error });
    }
    let staleOwner: LockOwner;
    try {
      staleOwner = readProcessLockOwner(claimDir, observedOwner, verifyIntegrity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        let currentOwner: string;
        try {
          ({ owner: currentOwner } = lockOwnerEntry(claimDir, verifyIntegrity));
        } catch (checkError) {
          if ((checkError as NodeJS.ErrnoException).code === "ENOENT")
            throw new ProcessLockOccupiedError(occupiedMessage);
          throw new Error(verifyMessage, { cause: checkError });
        }

        if (currentOwner !== observedOwner) {
          try {
            readProcessLockOwner(claimDir, currentOwner, verifyIntegrity);
          } catch (checkError) {
            throw new Error(verifyMessage, { cause: checkError });
          }

          throw new ProcessLockOccupiedError(occupiedMessage);
        }
      }
      throw new Error(verifyMessage, { cause: error });
    }
    try {
      if (processOwnerExists(staleOwner)) throw new ProcessLockOccupiedError(occupiedMessage);
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) throw error;
      throw new Error(verifyMessage, { cause: error });
    }
    // Move the complete, verified stale claim out of the canonical name in one
    // operation. Never unlink the owner while leaving an empty canonical
    // directory behind.
    const quarantine = join(parent, `.${basename(claimDir)}.${randomUUID()}.stale`);
    try {
      const { owner: currentOwner } = lockOwnerEntry(claimDir, verifyIntegrity);
      if (currentOwner !== observedOwner) throw new ProcessLockOccupiedError(occupiedMessage);
      const currentClaim = readProcessLockOwner(claimDir, observedOwner, verifyIntegrity);
      if (JSON.stringify(currentClaim) !== JSON.stringify(staleOwner))
        throw new ProcessLockOccupiedError(occupiedMessage);
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) throw error;
      // The claim was retired after it was observed; that is contention.
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw new Error(verifyMessage, { cause: error });
    }
    try {
      fs.renameSync(claimDir, quarantine);
    } catch (removeError) {
      const code = (removeError as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw new Error(recoverMessage, { cause: removeError });
    }

    // A concurrent claimant may have won the canonical name while it was
    // absent. Never clean up a quarantined directory unless it is still the
    // exact stale claim that was verified above.
    let quarantinedOwner: string;
    let metadata: string[];
    try {
      ({ owner: quarantinedOwner, metadata } = lockOwnerEntry(quarantine, verifyIntegrity));
    } catch (error) {
      throw new Error(recoverMessage, { cause: error });
    }
    // A live claimant may have replaced the stale claim between the check and
    // the move. Put it back so its lock is not lost; if the canonical name was
    // already retaken, the quarantined claim stays aside for inspection.
    const restoreQuarantine = (): never => {
      try {
        fs.renameSync(quarantine, claimDir);
      } catch {
        // Canonical name was retaken; leave the quarantined claim untouched.
      }
      throw new ProcessLockOccupiedError(occupiedMessage);
    };
    if (quarantinedOwner !== observedOwner) restoreQuarantine();
    try {
      const quarantinedClaim = readProcessLockOwner(quarantine, observedOwner, verifyIntegrity);
      if (JSON.stringify(quarantinedClaim) !== JSON.stringify(staleOwner)) restoreQuarantine();
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) throw error;
      throw new Error(verifyMessage, { cause: error });
    }
    options.afterStaleOwnerRemoved?.();
    try {
      unlinkMetadata(quarantine, metadata);
      fs.unlinkSync(join(quarantine, observedOwner));
      fs.rmdirSync(quarantine);
    } catch (cleanupError) {
      throw new Error(recoverMessage, { cause: cleanupError });
    }
    try {
      publishClaim(parent, claimDir, owner, payload);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM")
        throw new ProcessLockOccupiedError(occupiedMessage);
      throw error;
    }
  }
  const release = () => releaseProcessLock(claimDir, ownerPath, claim, name, verifyIntegrity);
  // Stale recovery may have moved a live claim aside (see the restore above)
  // and the canonical name may have been vacant meanwhile. While such a
  // displaced claim is live it stays authoritative, so yield to it.
  let displaced: boolean;
  try {
    displaced = displacedLiveClaimExists(claimDir, verifyIntegrity);
  } catch (error) {
    release();
    throw new Error(verifyMessage, { cause: error });
  }
  if (displaced) {
    release();
    throw new ProcessLockOccupiedError(occupiedMessage);
  }
  return { claim, release };
}

export function claimProcessLock(path: string, options: ProcessLockOptions = {}): () => void {
  return acquireProcessLock(path, options).release;
}

function releaseProcessLock(
  claimDir: string,
  ownerPath: string,
  claim: ProcessLockClaim,
  name: string,
  verifyIntegrity: boolean,
): void {
  let owner: string;
  try {
    ({ owner } = lockOwnerEntry(claimDir, verifyIntegrity));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      clearDisplacedClaim(claimDir, ownerPath, claim, verifyIntegrity);
      return;
    }
    if (error instanceof UnsafeProcessLockError)
      throw new Error(`Unable to verify ${name} ownership`, { cause: error });
    // A lease whose owner has already disappeared or been replaced must not
    // affect the current lock generation.
    try {
      if (ownerMissing(ownerPath)) return;
    } catch (missing) {
      throw new Error(`Unable to verify ${name} ownership`, { cause: missing });
    }
    throw new Error(`Unable to verify ${name} ownership`, { cause: error });
  }
  if (owner !== basename(ownerPath)) {
    try {
      if (ownerMissing(ownerPath)) {
        clearDisplacedClaim(claimDir, ownerPath, claim, verifyIntegrity);
        return;
      }
    } catch (error) {
      throw new Error(`Unable to verify ${name} ownership`, { cause: error });
    }
    throw new Error(`${name[0].toUpperCase()}${name.slice(1)} ownership changed`);
  }
  let current: LockOwner;
  try {
    current = readProcessLockOwner(claimDir, basename(ownerPath), verifyIntegrity);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && ownerMissing(ownerPath)) return;
    throw new Error(`Unable to verify ${name} ownership`, { cause: error });
  }
  if (current.pid !== claim.pid || current.id !== claim.id)
    throw new Error(`${name[0].toUpperCase()}${name.slice(1)} ownership changed`);
  // Retire the complete claim before cleanup; a new canonical owner may follow.
  const retired = join(dirname(claimDir), `.${basename(claimDir)}.${randomUUID()}.released`);
  fs.renameSync(claimDir, retired);
  let retiredOwner: string;
  let metadata: string[];
  try {
    ({ owner: retiredOwner, metadata } = lockOwnerEntry(retired, verifyIntegrity));
    if (retiredOwner !== basename(ownerPath)) throw new Error("Process lock owner changed");
    const relocated = readProcessLockOwner(retired, retiredOwner, verifyIntegrity);
    if (relocated.pid !== claim.pid || relocated.id !== claim.id)
      throw new Error("Process lock generation changed");
  } catch (error) {
    throw new Error(`Unable to verify ${name} ownership`, { cause: error });
  }
  unlinkMetadata(retired, metadata);
  fs.unlinkSync(join(retired, retiredOwner));
  try {
    fs.rmdirSync(retired);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

function unlinkMetadata(path: string, entries: string[]): void {
  for (const entry of entries) {
    try {
      fs.unlinkSync(join(path, entry));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
