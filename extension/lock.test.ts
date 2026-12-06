import { deepEqual, equal, throws } from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import {
  acquireCoordinatorAdmission,
  acquireProcessLock,
  claimProcessLock,
  coordinatorAdmissionClaimIsCurrent,
  coordinatorAdmissionLockPath,
  ProcessLockOccupiedError,
  readLiveProcessLock,
  readManagerLockStatus,
  readOptionalProcessLockStatus,
  readProcessLockStatus,
} from "./lock.ts";
import { herdsmanTempRoot } from "./storage.ts";

const metadataNames = [".DS_Store", "desktop.ini", "Thumbs.db", ".directory"];

function temporaryPath(): string {
  return join(mkdtempSync(join(tmpdir(), "pi-herdsman-lock-")), "lock");
}

test("claim wrapper publishes a complete claim and releases exactly", () => {
  const path = temporaryPath();
  try {
    const release = claimProcessLock(path);
    assertOccupied(path);
    equal(readdirSync(path).length, 1);
    release();
    throws(() => readdirSync(path), { code: "ENOENT" });
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("interrupted release does not strand the canonical lock", (t) => {
  const path = temporaryPath();
  const release = claimProcessLock(path);
  const originalRmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (directory: string) => {
    if (directory === path || directory.endsWith(".released"))
      throw new Error("simulated release interruption");
    return originalRmdir(directory);
  });
  syncBuiltinESMExports();
  let replacement: (() => void) | undefined;
  try {
    throws(release, /simulated release interruption/);
    throws(() => readdirSync(path), { code: "ENOENT" });
    replacement = claimProcessLock(path);
    assertOccupied(path);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("retired generation cleanup preserves a replacement owner", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const originalRename = fs.renameSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    originalRename(source, destination);
    if (source === path && destination.endsWith(".released"))
      replacement = acquireProcessLock(path);
  });
  syncBuiltinESMExports();
  try {
    lease.release();
    equal(replacement === undefined, false);
    deepEqual(readLiveProcessLock(path), replacement!.claim);
    assertOccupied(path);
    lease.release();
    deepEqual(readLiveProcessLock(path), replacement!.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("acquireProcessLock returns an exact claim", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    deepEqual(lease.claim, { pid: process.pid, id: lease.claim.id });
    assertOccupied(path);
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("Coordinator admission is profile/socket scoped, bounded, and verifies its generation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-admission-"));
  const profile = join(root, "profile");
  const otherProfile = join(root, "other-profile");
  const socket = join(root, "herdr.sock");
  mkdirSync(profile);
  symlinkSync(profile, join(root, "profile-alias"), "dir");
  const lease = acquireCoordinatorAdmission(profile, socket);
  try {
    equal(coordinatorAdmissionClaimIsCurrent(lease.claim, profile, socket), true);
    const legacyScope = JSON.stringify([realpathSync.native(profile), resolve(socket)]);
    const legacyHash = createHash("sha256").update(legacyScope).digest("hex");
    equal(
      coordinatorAdmissionLockPath(profile, socket),
      join(herdsmanTempRoot(), "locks", `coordinator-admission-${legacyHash}`),
    );
    equal(
      coordinatorAdmissionLockPath(profile, socket) ===
        coordinatorAdmissionLockPath(otherProfile, socket),
      false,
    );
    equal(
      coordinatorAdmissionLockPath(profile, socket),
      coordinatorAdmissionLockPath(join(root, "profile-alias"), socket),
    );
    equal(
      coordinatorAdmissionLockPath(profile, socket) ===
        coordinatorAdmissionLockPath(profile, `${socket}.other`),
      false,
    );
    throws(
      () => acquireCoordinatorAdmission(profile, socket),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    const concurrentAttempt = Promise.resolve().then(() => {
      try {
        acquireCoordinatorAdmission(profile, socket);
        return "admitted";
      } catch (error) {
        if (!(error instanceof ProcessLockOccupiedError)) throw error;
        return "busy";
      }
    });
    equal(await concurrentAttempt, "busy");
    equal(coordinatorAdmissionClaimIsCurrent(lease.claim, profile, socket), true);
  } finally {
    lease.release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Coordinator admission namespaces verified Core identities independently of Herdr", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-herdsman-core-admission-"));
  const profile = join(root, "profile");
  mkdirSync(profile);
  const coreA = {
    backend: "core" as const,
    endpoint: "/private/core.sock",
    serverId: "a".repeat(32),
  };
  const coreB = { ...coreA, serverId: "b".repeat(32) };
  const endpointB = { ...coreA, endpoint: "/private/other.sock" };
  const herdrSocket = process.env.HERDR_SOCKET_PATH;
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const pathA = coordinatorAdmissionLockPath(profile, coreA);
    equal(pathA === coordinatorAdmissionLockPath(profile, coreA.endpoint), false);
    throws(() => coordinatorAdmissionLockPath(profile), /HERDR_SOCKET_PATH is required/);
    equal(pathA === coordinatorAdmissionLockPath(profile, coreB), false);
    equal(pathA === coordinatorAdmissionLockPath(profile, endpointB), false);
    const lease = acquireCoordinatorAdmission(profile, coreA);
    try {
      equal(coordinatorAdmissionClaimIsCurrent(lease.claim, profile, coreA), true);
      throws(
        () => coordinatorAdmissionClaimIsCurrent(lease.claim, profile),
        /HERDR_SOCKET_PATH is required/,
      );
      throws(() => acquireCoordinatorAdmission(profile, coreA), /Coordinator admission is busy/);
    } finally {
      lease.release();
    }
    throws(
      () =>
        coordinatorAdmissionLockPath(profile, {
          backend: "core",
          endpoint: "relative",
          serverId: "a".repeat(32),
        }),
      /verified terminal runtime identity/,
    );
    throws(
      () =>
        coordinatorAdmissionLockPath(profile, {
          backend: "core",
          endpoint: coreA.endpoint,
          serverId: "invalid",
        }),
      /verified terminal runtime identity/,
    );
  } finally {
    if (herdrSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = herdrSocket;
    rmSync(root, { recursive: true, force: true });
  }
});

test("publication cleanup failure does not hide a successful claim", (t) => {
  const path = temporaryPath();
  t.mock.method(fs, "unlinkSync", () => {
    throw new Error("simulated publication cleanup failure");
  });
  syncBuiltinESMExports();
  let lease: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    lease = acquireProcessLock(path);
    deepEqual(readLiveProcessLock(path), lease.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      lease?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("publication cleanup failure preserves the publication error", (t) => {
  const path = temporaryPath();
  const publicationError = new Error("simulated publication failure");
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    if (destination === path) throw publicationError;
    return originalRename(source, destination);
  });
  t.mock.method(fs, "unlinkSync", () => {
    throw new Error("simulated publication cleanup failure");
  });
  syncBuiltinESMExports();
  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error === publicationError,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("publication collision during release is reported as occupied", (t) => {
  const path = temporaryPath();
  const previousLease = acquireProcessLock(path);
  const originalRename = fs.renameSync;
  let released = false;
  t.mock.method(fs, "renameSync", (source: string, destination: string) => {
    try {
      return originalRename(source, destination);
    } catch (error) {
      if (
        destination === path &&
        ["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
      ) {
        previousLease.release();
        released = true;
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(released, true);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    replacement = acquireProcessLock(path);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("owner retirement after observation during acquisition is contention", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const ownerPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let retired = false;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === ownerPath && !retired) {
      retired = true;
      lease.release();
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(retired, true);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("replacement owner during acquisition remains protected", (t) => {
  const path = temporaryPath();
  const lease = acquireProcessLock(path);
  const ownerPath = join(path, readdirSync(path)[0]!);
  const originalRead = fs.readFileSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  let intercepted = false;
  t.mock.method(fs, "readFileSync", (file: string, encoding: "utf8") => {
    if (file === ownerPath && !intercepted) {
      intercepted = true;
      lease.release();
      replacement = acquireProcessLock(path);
    }
    return originalRead(file, encoding);
  });
  syncBuiltinESMExports();

  try {
    throws(
      () => acquireProcessLock(path),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    equal(intercepted, true);
    deepEqual(readLiveProcessLock(path), replacement!.claim);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try {
      replacement?.release();
      lease.release();
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("Linux reused PID owner is recovered without exposing private identity", (t) => {
  if (process.platform !== "linux") return t.skip("Linux process identity");
  const path = temporaryPath();
  const id = randomUUID();
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const fields = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/);
  const actualTicks = fields[19]!;
  const differentTicks = actualTicks === "0" ? "1" : "0";
  try {
    mkdirSync(path, 0o700);
    writeFileSync(
      join(path, `${process.pid}-${id}`),
      JSON.stringify({
        pid: process.pid,
        id,
        linuxBirth: { bootId, startTicks: differentTicks },
      }),
    );
    const lease = acquireProcessLock(path);
    try {
      deepEqual(lease.claim, { pid: process.pid, id: lease.claim.id });
      deepEqual(readProcessLockStatus(path), {
        claim: lease.claim,
        live: true,
      });
    } finally {
      lease.release();
    }
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("release rejects a dangling owner symlink", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    const owner = readdirSync(path)[0]!;
    unlinkSync(join(path, owner));
    symlinkSync("missing-target", join(path, owner));
    throws(() => lease.release(), /Unable to verify .* ownership/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("release remains harmless when its owner entry is already removed", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    unlinkSync(join(path, readdirSync(path)[0]!));
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("claim wrapper retains atomic stale recovery after a crash", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRemoved: () => {
            throw new Error("simulated crash");
          },
        }),
      /simulated crash/,
    );
    throws(() => readdirSync(path), { code: "ENOENT" });

    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("metadata does not affect live lock verification and is removed on release", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    for (const name of metadataNames) writeFileSync(join(path, name), "metadata");
    unlinkSync(join(path, "desktop.ini"));
    writeFileSync(join(path, "DESKTOP.INI"), "metadata");
    deepEqual(readProcessLockStatus(path), { claim: lease.claim, live: true });
    assertOccupied(path);
    lease.release();
    throws(() => readdirSync(path), { code: "ENOENT" });

    const reacquired = acquireProcessLock(path);
    reacquired.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("stale recovery removes metadata only after verifying the stale owner", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    for (const name of metadataNames) writeFileSync(join(path, name), "metadata");
    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
    throws(() => readdirSync(path), { code: "ENOENT" });
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("metadata alone and unsafe entries remain ambiguous", () => {
  for (const name of metadataNames) {
    const path = temporaryPath();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, name), "metadata");
      throws(() => claimProcessLock(path), /Unable to verify/);
      throws(() => readProcessLockStatus(path), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
    for (const entry of ["symlink", "directory"]) {
      const unsafePath = temporaryPath();
      try {
        mkdirSync(unsafePath, 0o700);
        if (entry === "symlink") symlinkSync("missing", join(unsafePath, name));
        else mkdirSync(join(unsafePath, name));
        throws(() => claimProcessLock(unsafePath), /Unable to verify/);
        throws(() => readProcessLockStatus(unsafePath), /Unable to verify/);
      } finally {
        rmSync(unsafePath, { recursive: true, force: true });
      }
    }
  }
});

test("owner with a metadata symlink or unknown file is rejected", () => {
  for (const entry of ["symlink", "directory", "unknown"]) {
    const path = temporaryPath();
    const lease = acquireProcessLock(path);
    try {
      if (entry === "symlink") symlinkSync("missing", join(path, "desktop.ini"));
      else if (entry === "directory") mkdirSync(join(path, ".directory"));
      else writeFileSync(join(path, "unexpected"), "unknown");
      throws(() => readProcessLockStatus(path), /Unable to verify/);
      throws(() => lease.release(), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

test("stale recovery reports a concurrent claimant as occupied", () => {
  const path = temporaryPath();
  const id = randomUUID();
  let releaseConcurrent: (() => void) | undefined;
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRemoved: () => {
            releaseConcurrent = claimProcessLock(path);
          },
        }),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
  } finally {
    releaseConcurrent?.();
    rmSync(path, { recursive: true, force: true });
  }
});

for (const [stage, afterListing] of [
  ["before listing", false],
  ["after listing", true],
] as const) {
  test(`stale recovery treats owner retirement ${stage} observation as contention`, (t) => {
    const path = temporaryPath();
    const id = randomUUID();
    const originalReaddir = fs.readdirSync;
    let listings = 0;
    t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] !== path || ++listings !== 2) return originalReaddir(...args);
      if (!afterListing) rmSync(path, { recursive: true, force: true });
      const entries = originalReaddir(...args);
      if (afterListing) rmSync(path, { recursive: true, force: true });
      return entries;
    });
    syncBuiltinESMExports();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
      throws(
        () => claimProcessLock(path),
        (error: unknown) => error instanceof ProcessLockOccupiedError,
      );
      equal(listings, afterListing ? 3 : 2);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dirname(path), { recursive: true, force: true });
    }
  });
}

test("stale recovery rejects malformed evidence without touching it", () => {
  const path = temporaryPath();
  const owner = "2147483647-stale";
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, owner), JSON.stringify({ pid: 2147483647, id: "stale" }));
    throws(() => claimProcessLock(path), /Unable to verify process lock/);
    deepEqual(readdirSync(path), [owner]);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("an empty lock directory is a retired generation and is recovered", () => {
  const path = temporaryPath();
  try {
    mkdirSync(path, 0o700);
    equal(readOptionalProcessLockStatus(path), undefined);
    throws(() => readProcessLockStatus(path), /Unable to verify/);
    const release = claimProcessLock(path);
    assertOccupied(path);
    release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("an empty lock directory with unsafe mode fails closed for integrity-verified locks", (t) => {
  if (!process.getuid) return t.skip("POSIX ownership and mode checks only");
  const path = temporaryPath();
  try {
    mkdirSync(path, 0o700);
    chmodSync(path, 0o777);
    throws(() => acquireProcessLock(path, { verifyIntegrity: true }), /Unable to verify/);
    throws(() => readManagerLockStatus(path), /Unable to verify/);
    lstatSync(path);
    chmodSync(path, 0o700);
    acquireProcessLock(path, { verifyIntegrity: true }).release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("a crash between retiring the stale owner and removing the directory strands nothing", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRetired: () => {
            throw new Error("simulated crash");
          },
        }),
      /simulated crash/,
    );
    deepEqual(readdirSync(path), []);
    // Preflight readers see no holder; only the claim-returning readers fail closed.
    equal(readManagerLockStatus(path), undefined);
    equal(readOptionalProcessLockStatus(path), undefined);
    throws(() => readLiveProcessLock(path), /Unable to verify/);
    claimProcessLock(path)();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("stale recovery never retires a replacement generation", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const original = fs.unlinkSync;
  let replacement: ReturnType<typeof acquireProcessLock> | undefined;
  let competitorActed = false;
  t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    // A second recoverer verified the same stale claim and finishes first.
    if (!competitorActed && String(args[0]) === join(path, `2147483647-${id}`)) {
      competitorActed = true;
      original(...args);
      fs.rmdirSync(path);
      replacement = acquireProcessLock(path);
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    assertOccupied(path);
    equal(competitorActed, true);
    deepEqual(readProcessLockStatus(path), { claim: replacement!.claim, live: true });
    replacement!.release();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("a competing acquisition at the tombstone yields exactly one lease", () => {
  const path = temporaryPath();
  const id = randomUUID();
  let competitor: ReturnType<typeof acquireProcessLock> | undefined;
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(
      () =>
        claimProcessLock(path, {
          afterStaleOwnerRetired: () => {
            competitor = acquireProcessLock(path);
          },
        }),
      (error: unknown) => error instanceof ProcessLockOccupiedError,
    );
    deepEqual(readProcessLockStatus(path), { claim: competitor!.claim, live: true });
    competitor!.release();
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("rmdir failures during recovery cleanup end as contention, other failures as recovery errors", (t) => {
  const original = fs.rmdirSync;
  for (const [code, occupied] of [
    ["EPERM", true],
    ["EBUSY", true],
    ["ENOTEMPTY", true],
    ["EIO", false],
  ] as const) {
    const path = temporaryPath();
    const id = randomUUID();
    t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof fs.rmdirSync>) => {
      if (String(args[0]) === path) throw Object.assign(new Error(code), { code });
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      mkdirSync(path, 0o700);
      writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
      // POSIX may publish over the empty directory; Windows cannot. Neither errors.
      if (occupied) {
        try {
          claimProcessLock(path)();
        } catch (error) {
          if (!(error instanceof ProcessLockOccupiedError)) throw error;
        }
      } else throws(() => claimProcessLock(path), /Unable to recover/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
});

test("an unlink failure other than ENOENT while retiring the stale owner is a recovery error", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const original = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    if (String(args[0]).startsWith(path)) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    throws(() => claimProcessLock(path), /Unable to recover process lock/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("no lock code path publishes an empty canonical directory", (t) => {
  const path = temporaryPath();
  const id = randomUUID();
  const originalMkdir = fs.mkdirSync;
  const originalRename = fs.renameSync;
  t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof fs.mkdirSync>) => {
    if (String(args[0]) === path) throw new Error("canonical directory created empty");
    return originalMkdir(...args);
  });
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (String(args[1]) === path && fs.readdirSync(String(args[0])).length === 0)
      throw new Error("empty directory renamed onto the canonical path");
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    claimProcessLock(path)();
    originalMkdir(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    claimProcessLock(path)();
    originalMkdir(path, 0o700);
    claimProcessLock(path)();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

// Systematic interleaving: run competing acquisitions at every fs operation
// inside a stale recovery (and, nested, inside the competitor's own recovery).
test("stale recovery interleaved with competing recoverers never yields two leases or a stranded lock", (t) => {
  const names = ["readdirSync", "readFileSync", "renameSync", "unlinkSync", "rmdirSync"] as const;
  const originals = Object.fromEntries(names.map((name) => [name, fs[name]])) as Record<
    (typeof names)[number],
    (...args: unknown[]) => unknown
  >;
  const path = temporaryPath();
  const stale = `2147483647-${randomUUID()}`;
  const actors: { count: number }[] = [];
  let plan: number[] = [];
  let leases: ReturnType<typeof acquireProcessLock>[] = [];
  let opsOfFirstActor = 0;
  const setup = () => {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, 0o700);
    writeFileSync(join(path, stale), JSON.stringify({ pid: 2147483647, id: stale.slice(11) }));
  };
  const actor = () => {
    actors.push({ count: 0 });
    try {
      leases.push(acquireProcessLock(path));
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
    } finally {
      actors.pop();
    }
  };
  for (const name of names)
    t.mock.method(fs, name, (...args: unknown[]) => {
      const depth = actors.length - 1;
      if (depth >= 0 && String(args[0]).startsWith(dirname(path))) {
        const self = actors[depth]!;
        if (depth === 0) opsOfFirstActor = Math.max(opsOfFirstActor, self.count + 1);
        if (self.count++ === plan[depth]) actor();
      }
      return originals[name]!(...args);
    });
  syncBuiltinESMExports();
  try {
    const run = (next: number[]) => {
      plan = next;
      leases = [];
      setup();
      actor();
      equal(leases.length <= 1, true, `two leases for plan ${JSON.stringify(next)}`);
      for (const lease of leases.splice(0)) lease.release();
      // Nothing may be stranded: after every lease is released a fresh claim succeeds.
      claimProcessLock(path)();
    };
    run([]);
    const total = opsOfFirstActor;
    equal(total > 5, true, "fs operations of a recovery were not observed");
    for (let k = 0; k < total; k++) {
      run([k]);
      for (let j = 0; j < total; j++) {
        run([k, j]);
        for (let l = 0; l < total; l++) run([k, j, l]);
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("readLiveProcessLock returns a valid live claim", () => {
  const path = temporaryPath();
  try {
    const lease = acquireProcessLock(path);
    deepEqual(readLiveProcessLock(path), lease.claim);
    lease.release();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects a dead PID", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(join(path, `2147483647-${id}`), JSON.stringify({ pid: 2147483647, id }));
    deepEqual(readProcessLockStatus(path), {
      claim: { pid: 2147483647, id },
      live: false,
    });
    throws(() => readLiveProcessLock(path), /Unable to verify/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects a malformed owner", () => {
  const path = temporaryPath();
  const id = randomUUID();
  try {
    mkdirSync(path, 0o700);
    writeFileSync(
      join(path, `${process.pid}-${id}`),
      JSON.stringify({ pid: process.pid, id, unexpected: true }),
    );
    throws(() => readProcessLockStatus(path), /Unable to verify/);
    throws(() => readLiveProcessLock(path), /Unable to verify/);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});

test("readLiveProcessLock rejects empty and multiple owners", () => {
  for (const owners of [[], [`${process.pid}-${randomUUID()}`, `${process.pid}-${randomUUID()}`]]) {
    const path = temporaryPath();
    try {
      mkdirSync(path, 0o700);
      for (const owner of owners)
        writeFileSync(
          join(path, owner),
          JSON.stringify({
            pid: process.pid,
            id: owner.slice(owner.indexOf("-") + 1),
          }),
        );
      throws(() => readLiveProcessLock(path), /Unable to verify/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }
});

function assertOccupied(path: string): void {
  throws(
    () => claimProcessLock(path),
    (error: unknown) => {
      return error instanceof ProcessLockOccupiedError;
    },
  );
}
