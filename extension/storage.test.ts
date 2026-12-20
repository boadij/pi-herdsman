import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync as realChmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { agentMailboxPath } from "./mailbox.ts";
import { supervisionRuntime } from "./supervision.ts";
import {
  herdsmanDataRoot,
  herdsmanConfigPath,
  herdsmanTempRoot,
  resolveResultRef,
  resultPath,
  resultRef,
  publishScopedResult,
  resolveScopedResult,
  reserveSemanticEvidenceRef,
  semanticEvidenceRef,
  upgradeRequiredEvidence,
  upgradeAndVerifyRequiredEvidence,
  verifySemanticEvidenceReservation,
  isRequiredEvidence,
  isCanonicalSemanticEvidenceRef,
  persistRequiredEvidenceSnapshot,
  readRequiredEvidenceSnapshot,
  requiredEvidenceDirectory,
  nodeOnlyAgentDir,
  persistPeerAttachment,
  persistPeerResultArtifact,
} from "./storage.ts";

test("the Linux image capability selects a private UID directory and never silently downgrades", async (t) => {
  const markerDir = "/usr/local/share/pi-herdsman";
  const marker = markerDir + "/runtime-dir-v1";
  const runtime = "/run/pi-herdsman";
  const base = runtime + "/23456";
  const entry = (kind: "dir" | "file" | "link", uid: number, mode: number, gid = 0, size = 0) => ({
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    uid,
    gid,
    mode,
    size,
  });
  const parent = entry("dir", 0, 0o755);
  const capability = entry("file", 0, 0o444);
  const leaf = entry("dir", 23456, 0o700, 34567);
  const entries = new Map(
    ["/", "/usr", "/usr/local", "/usr/local/share", markerDir, "/run", runtime].map((path) => [
      path,
      parent,
    ]),
  );
  const storage = (await import(
    new URL("./storage.ts?runtime-layout", import.meta.url).href
  )) as typeof import("./storage.ts");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  const getgid = Object.getOwnPropertyDescriptor(process, "getgid");
  let uid = 23456;
  let absentCode = "ENOENT";
  const lstat = t.mock.method(fs, "lstatSync", (path: string) => {
    const value = entries.get(path);
    if (value) return value;
    throw Object.assign(new Error("fixture lstat failed"), { code: absentCode });
  });
  const mkdir = t.mock.method(fs, "mkdirSync", () => {
    assert.fail("the runtime resolver must not provision directories");
  });
  syncBuiltinESMExports();
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    entries.set(markerDir, entry("link", 0, 0o777));
    assert.equal(storage.runtimeTempBase(), tmpdir(), "non-Linux ignores image paths");
    Object.defineProperty(process, "platform", { value: "linux" });
    Object.defineProperty(process, "getuid", { value: () => uid, configurable: true });
    Object.defineProperty(process, "getgid", { value: () => 34567, configurable: true });
    const unavailable = /Herdsman runtime directory unavailable/;
    assert.throws(storage.runtimeTempBase, unavailable, "redirected ancestry is not absence");
    entries.set("/usr/local", entry("dir", 0, 0o2775, 50)); // root:staff
    entries.delete(markerDir);
    assert.equal(storage.runtimeTempBase(), tmpdir(), "older image may have no marker directory");
    entries.set(markerDir, parent);
    assert.equal(storage.runtimeTempBase(), tmpdir(), "older image may have no marker");
    absentCode = "EACCES";
    assert.throws(storage.runtimeTempBase, unavailable, "inaccessible marker is not absence");
    absentCode = "ENOENT";
    entries.set(marker, capability);
    entries.set(base, leaf);
    assert.throws(storage.runtimeTempBase, /\/usr\/local must be a real root-controlled directory/);
    entries.set("/usr/local", parent);
    assert.equal(storage.runtimeTempBase(), base);
    assert.equal(storage.herdsmanTempRoot(), join(base, "pi-herdsman-23456"));

    for (const [path, invalid] of [
      [marker, entry("link", 0, 0o777)],
      [marker, entry("file", 23456, 0o444)],
      [marker, entry("file", 0, 0o644)],
      [marker, entry("file", 0, 0o444, 0, 1)],
      [markerDir, entry("dir", 0, 0o775)],
      ["/run", entry("link", 0, 0o777)],
      [runtime, entry("dir", 23456, 0o755)],
      [runtime, entry("dir", 0, 0o755, 34567)],
      [runtime, entry("dir", 0, 0o700)],
      [base, entry("link", 23456, 0o777, 34567)],
      [base, entry("dir", 1000, 0o700, 34567)],
      [base, entry("dir", 23456, 0o700, 1000)],
      [base, entry("dir", 23456, 0o750, 34567)],
    ] as const) {
      const valid = entries.get(path)!;
      entries.set(path, invalid);
      assert.throws(storage.herdsmanTempRoot, unavailable, path);
      entries.set(path, valid);
    }
    uid = 0;
    assert.throws(storage.runtimeTempBase, /requires a non-root UID/);
    uid = 23456;
    entries.delete(base);
    assert.throws(storage.runtimeTempBase, unavailable, "missing runtime leaf");
    entries.set(base, leaf);
    entries.delete(marker);
    assert.throws(storage.runtimeTempBase, unavailable, "observed marker disappeared");
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (getuid) Object.defineProperty(process, "getuid", getuid);
    else Reflect.deleteProperty(process, "getuid");
    if (getgid) Object.defineProperty(process, "getgid", getgid);
    else Reflect.deleteProperty(process, "getgid");
    mkdir.mock.restore();
    lstat.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Node-only agent directory resolution matches Pi 1.3.0", () => {
  const original = process.env.PI_CODING_AGENT_DIR;
  try {
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(nodeOnlyAgentDir(), getAgentDir());
    for (const override of [
      join(tmpdir(), `pi-agent-${randomUUID()}`),
      "~/pi-agent",
      pathToFileURL(join(tmpdir(), `pi-agent-${randomUUID()}`)).href,
      "relative-agent-dir",
      process.platform === "win32" ? "/c/temp/pi-agent" : "C:\\temp\\pi-agent",
    ]) {
      process.env.PI_CODING_AGENT_DIR = override;
      assert.equal(nodeOnlyAgentDir(), getAgentDir(), override);
    }
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  }
});

test("peer evidence is immutable and result identities cannot be rebound", () => {
  const attachment = persistPeerAttachment("spec.md", "specification\n");
  assert.equal(readFileSync(attachment, "utf8"), "specification\n");
  assert.equal(persistPeerAttachment("spec.md", "specification\n"), attachment);
  assert.throws(() => persistPeerAttachment("../escape", "unsafe"), /invalid peer attachment/);

  const canonicalRef = resultRef(randomUUID());
  const result = persistPeerResultArtifact(canonicalRef, "result\n");
  assert.equal(readFileSync(result, "utf8"), "result\n");
  assert.throws(
    () => persistPeerResultArtifact(canonicalRef, "different result\n"),
    /identity collision/,
  );
});

test("recoverable Herdsman state lives under Pi agent data", () => {
  const root = join(getAgentDir(), "pi-herdsman");
  assert.equal(herdsmanDataRoot(), root);
  assert.equal(herdsmanConfigPath(), join(root, "config.json"));
  assert.equal(dirname(resultPath("550e8400-e29b-41d4-a716-446655440000")), join(root, "results"));
  assert.equal(
    dirname(agentMailboxPath("workspace", "agent")),
    join(root, "runtime", "mailboxes-v5"),
  );
  assert.equal(
    dirname(supervisionRuntime("socket with spaces").root),
    join(root, "runtime", "supervision-v2"),
  );
  assert.notEqual(herdsmanTempRoot().startsWith(root), true);
});

test("result references use canonical request UUIDs", () => {
  const requestId = "550e8400-e29b-41d4-a716-446655440000";
  const ref = resultRef(requestId);
  assert.equal(ref, `result:${requestId}`);
  assert.equal(resolveResultRef(ref), resultPath(requestId));
  for (const input of [
    "result:",
    "result:not-a-uuid",
    "result:../../file",
    "result:550e8400-e29b-41d4-a716-44665544000",
    "result:550E8400-e29b-41d4-a716-446655440000",
  ]) {
    assert.throws(() => resolveResultRef(input));
  }
  assert.equal(resolveResultRef("ordinary.txt"), undefined);
});

test("scoped result publication is idempotent, collision-safe, and fails closed", () => {
  const label = `scoped-${randomUUID().slice(0, 8)}`;
  const directory = join(herdsmanDataRoot(), "result-ref-reservations", label);
  const canonical = resultRef(randomUUID());
  persistPeerResultArtifact(canonical, "published result\n");
  try {
    const first = publishScopedResult(label, 1, canonical, "root-session-a");
    assert.deepEqual(first, { ref: `result:${label}#1`, index: 1 });
    assert.deepEqual(publishScopedResult(label, 1, canonical, "root-session-a"), first);
    assert.deepEqual(resolveScopedResult(first.ref), {
      version: 1,
      canonicalRef: canonical,
      rootSessionId: "root-session-a",
    });
    assert.throws(
      () => publishScopedResult(label, 1, canonical, "root-session-b"),
      /Conflicting scoped result ownership/,
    );
    writeFileSync(join(directory, "2"), "{corrupt\n");
    assert.equal(resolveScopedResult(`result:${label}#2`), "invalid");
    writeFileSync(join(directory, "3"), "reserved\n", { mode: 0o600 });
    assert.equal(resolveScopedResult(`result:${label}#3`), "reserved");
    const another = resultRef(randomUUID());
    persistPeerResultArtifact(another, "another result\n");
    const next = publishScopedResult(label, 2, another, "root-session-a");
    assert.equal(next.index, 4);
    assert.equal(resolveScopedResult(`result:${label}#2`), "invalid");
    assert.equal(resolveScopedResult(`result:${label}#3`), "reserved");
    rmSync(resultPath(another.slice("result:".length)), { force: true });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(resultPath(canonical.slice("result:".length)), { force: true });
  }
});

test("interrupted completion delivery retry reuses its published semantic reference", () => {
  const label = `retry-${randomUUID().slice(0, 8)}`;
  const canonical = resultRef(randomUUID());
  const directory = join(herdsmanDataRoot(), "result-ref-reservations", label);
  persistPeerResultArtifact(canonical, "retryable completion\n");
  try {
    // Publication succeeded; owner notification was interrupted before acknowledgement.
    const interruptedDelivery = publishScopedResult(label, 1, canonical, "root-session-a");
    const retriedDelivery = publishScopedResult(label, 1, canonical, "root-session-a");
    assert.deepEqual(retriedDelivery, interruptedDelivery);
    const resolved = resolveScopedResult(retriedDelivery.ref);
    assert.ok(resolved && typeof resolved === "object");
    assert.equal(resolved.canonicalRef, canonical);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(resultPath(canonical.slice("result:".length)), { force: true });
  }
});

test("semantic evidence refs are stable, collision-safe, and separate from result refs", () => {
  const firstId = randomUUID();
  const secondId = randomUUID();
  const name = `review-${firstId.slice(0, 8)}.md`;
  const label = name.slice(0, -3);
  const first = reserveSemanticEvidenceRef(firstId, name);
  const second = reserveSemanticEvidenceRef(secondId, name);
  try {
    assert.equal(first, `evidence:${label}#1`);
    assert.equal(second, `evidence:${label}#2`);
    assert.equal(reserveSemanticEvidenceRef(firstId, "renamed.md"), first);
    assert.equal(
      semanticEvidenceRef({
        id: firstId,
        name: "review.md",
        result: {
          ref: "result:reviewer#1",
          canonicalRef: "result:550e8400-e29b-41d4-a716-446655440000",
        },
      }),
      "result:reviewer#1",
    );
    for (const ref of [
      "evidence:Review#1",
      "evidence:review#0",
      "evidence:review#01",
      "evidence:review#9007199254740992",
    ]) {
      assert.equal(isCanonicalSemanticEvidenceRef(ref), false);
    }
    assert.equal(isCanonicalSemanticEvidenceRef(first), true);
  } finally {
    const root = join(herdsmanDataRoot(), "evidence-ref-reservations");
    rmSync(join(root, "by-id", firstId), { force: true });
    rmSync(join(root, "by-id", secondId), { force: true });
    rmSync(join(root, "refs", label), { recursive: true, force: true });
  }
});

test("semantic evidence reservation verification is read-only and checks both directions", () => {
  const firstId = randomUUID();
  const secondId = randomUUID();
  const first = reserveSemanticEvidenceRef(firstId, "reserved-one.md");
  const second = reserveSemanticEvidenceRef(secondId, "reserved-two.md");
  assert.doesNotThrow(() => verifySemanticEvidenceReservation(firstId, first));
  assert.throws(() => verifySemanticEvidenceReservation(randomUUID(), "evidence:forged#1"));
  assert.throws(() => verifySemanticEvidenceReservation(firstId, second));
  const forged = {
    id: randomUUID(),
    ref: "evidence:unreserved#1",
    name: "forged.md",
    sourceAssignmentId: randomUUID(),
    path: "/private/forged",
    sha256: "a".repeat(64),
  };
  assert.throws(() => upgradeAndVerifyRequiredEvidence(forged));
  const root = join(herdsmanDataRoot(), "evidence-ref-reservations");
  rmSync(join(root, "by-id", firstId), { force: true });
  assert.throws(() => verifySemanticEvidenceReservation(firstId, first));
  rmSync(join(root, "by-id", secondId), { force: true });
  rmSync(join(root, "refs", "reserved-one"), { recursive: true, force: true });
  rmSync(join(root, "refs", "reserved-two"), { recursive: true, force: true });
});

test("legacy snapshot records remain valid and upgrade without changing provenance", () => {
  const assignmentId = randomUUID();
  const name = `plan-${assignmentId.slice(0, 8)}.md`;
  const entry = persistRequiredEvidenceSnapshot(assignmentId, name, "plan\n");
  try {
    const { ref: _ref, ...legacy } = entry;
    assert.equal(isRequiredEvidence(legacy), true);
    const upgraded = upgradeRequiredEvidence(legacy);
    assert.equal(upgraded.id, legacy.id);
    assert.equal(upgraded.name, legacy.name);
    assert.equal("result" in upgraded, false);
    if ("result" in upgraded) assert.fail("expected snapshot");
    assert.equal(upgraded.path, legacy.path);
    assert.equal(upgraded.sha256, legacy.sha256);
    assert.equal(upgraded.sourceAssignmentId, assignmentId);
    assert.equal(upgraded.ref, reserveSemanticEvidenceRef(legacy.id, legacy.name));
    assert.equal(readRequiredEvidenceSnapshot(assignmentId, upgraded), "plan\n");
    const upgradedAgain = upgradeRequiredEvidence(legacy);
    assert.ok(!("result" in upgradedAgain));
    assert.equal(upgradedAgain.ref, upgraded.ref);
  } finally {
    rmSync(requiredEvidenceDirectory(assignmentId), {
      recursive: true,
      force: true,
    });
    const root = join(herdsmanDataRoot(), "evidence-ref-reservations");
    rmSync(join(root, "by-id", entry.id), { force: true });
    rmSync(join(root, "refs", name.slice(0, -3)), {
      recursive: true,
      force: true,
    });
  }
});

test("required evidence accepts only exact legacy, semantic, and result record shapes", () => {
  const assignmentId = randomUUID();
  const name = `shape-${assignmentId.slice(0, 8)}.md`;
  const label = name.slice(0, -3);
  const snapshot = persistRequiredEvidenceSnapshot(assignmentId, name, "body");
  const { ref: _ref, ...legacy } = snapshot;
  const result = {
    id: randomUUID(),
    name: "prior result",
    result: {
      ref: "result:reviewer#1",
      canonicalRef: "result:550e8400-e29b-41d4-a716-446655440000",
    },
  };
  try {
    assert.equal(isRequiredEvidence(legacy), true);
    assert.equal(isRequiredEvidence(snapshot), true);
    assert.equal(isRequiredEvidence(result), true);
    assert.equal(isRequiredEvidence({ ...legacy, extra: true }), false);
    assert.equal(isRequiredEvidence({ ...snapshot, extra: true }), false);
    assert.equal(isRequiredEvidence({ ...snapshot, ref: undefined }), false);
    assert.equal(isRequiredEvidence({ ...legacy, ref: "evidence:shape#1" }), true);
    assert.equal(isRequiredEvidence({ ...legacy, ref: "evidence:shape#01" }), false);
    assert.equal(isRequiredEvidence({ ...result, extra: true }), false);
    assert.equal(
      isRequiredEvidence({
        ...result,
        canonicalRef: "result:550e8400-e29b-41d4-a716-446655440000",
      }),
      false,
    );
  } finally {
    rmSync(requiredEvidenceDirectory(assignmentId), {
      recursive: true,
      force: true,
    });
    const root = join(herdsmanDataRoot(), "evidence-ref-reservations");
    rmSync(join(root, "by-id", snapshot.id), { force: true });
    rmSync(join(root, "refs", label), { recursive: true, force: true });
  }
});

test("required evidence snapshots are private, immutable, and integrity checked", () => {
  const assignmentId = randomUUID();
  const directory = requiredEvidenceDirectory(assignmentId);
  const entry = persistRequiredEvidenceSnapshot(assignmentId, "plan.md", "café\n");
  try {
    assert.equal(entry.name, "plan.md");
    assert.equal(entry.sourceAssignmentId, assignmentId);
    assert.equal(readRequiredEvidenceSnapshot(assignmentId, entry), "café\n");
    assert.equal(entry.path.startsWith(directory), true);
    assert.throws(
      () => readRequiredEvidenceSnapshot(randomUUID(), entry),
      /source assignment mismatch/,
    );
    assert.throws(
      () =>
        readRequiredEvidenceSnapshot(assignmentId, {
          ...entry,
          path: join(directory, "substituted"),
        }),
      /path mismatch/,
    );
    assert.throws(
      () => persistRequiredEvidenceSnapshot(assignmentId, "large.txt", "x".repeat(1024 * 1024 + 1)),
      /no larger than 1 MiB/,
    );
    rmSync(entry.path);
    assert.throws(() => readRequiredEvidenceSnapshot(assignmentId, entry), /ENOENT/);
    writeFileSync(entry.path, "café\n");
    writeFileSync(entry.path, "changed\n");
    assert.throws(
      () => readRequiredEvidenceSnapshot(assignmentId, entry),
      /integrity check failed/,
    );
    rmSync(entry.path);
    writeFileSync(join(directory, "target"), "target");
    symlinkSync(join(directory, "target"), entry.path);
    assert.throws(() => readRequiredEvidenceSnapshot(assignmentId, entry), /unsafe/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("required evidence cleanup failures preserve publication and primary errors", async (t) => {
  const assignmentId = randomUUID();
  const directory = requiredEvidenceDirectory(assignmentId);
  let primaryFailure = false;
  let directoryFd: number | undefined;
  let failDirectoryFsync = false;
  t.mock.module("node:fs", {
    namedExports: {
      chmodSync(path: fs.PathLike, mode: fs.Mode) {
        if (primaryFailure && String(path).includes("primary.md"))
          throw new Error("primary failed");
        return realChmodSync(path, mode);
      },
      closeSync(fd: number) {
        const isDirectoryFd = fd === directoryFd;
        if (isDirectoryFd) directoryFd = undefined;
        fs.closeSync(fd);
        if (isDirectoryFd && process.platform !== "win32")
          throw new Error("directory close failed");
      },
      constants: fs.constants,
      fstatSync: fs.fstatSync,
      fsyncSync(fd: number) {
        if (fd === directoryFd && failDirectoryFsync) throw new Error("directory fsync failed");
        return fs.fsyncSync(fd);
      },
      mkdirSync: fs.mkdirSync,
      openSync(path: fs.PathLike, flags: string | number, mode?: number) {
        const fd = fs.openSync(path, flags, mode);
        if (String(path) === directory) directoryFd = fd;
        return fd;
      },
      readdirSync: fs.readdirSync,
      readFileSync: fs.readFileSync,
      renameSync: fs.renameSync,
      lstatSync: fs.lstatSync,
      unlinkSync() {
        throw new Error("cleanup failed");
      },
      writeFileSync: fs.writeFileSync,
    },
  });
  try {
    const { persistRequiredEvidenceSnapshot: persist } = await import(
      `./storage.ts?cleanup-${randomUUID()}`
    );
    const entry = persist(assignmentId, "published.md", "published\n");
    assert.equal(readRequiredEvidenceSnapshot(assignmentId, entry), "published\n");
    if (process.platform !== "win32") {
      failDirectoryFsync = true;
      assert.throws(() => persist(assignmentId, "fsync.md", "body"), /directory fsync failed/);
      failDirectoryFsync = false;
    }
    primaryFailure = true;
    assert.throws(() => persist(assignmentId, "primary.md", "body"), /primary failed/);
    assert.equal(
      readdirSync(directory).some((name) => name.includes("primary.md")),
      true,
      "published snapshot is retained despite the later primary error",
    );
  } finally {
    t.mock.restoreAll();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("required evidence rejects a symlinked assignment directory on write and read", () => {
  const assignmentId = randomUUID();
  const directory = requiredEvidenceDirectory(assignmentId);
  const entry = persistRequiredEvidenceSnapshot(assignmentId, "plan.md", "plan\n");
  const outside = join(dirname(herdsmanDataRoot()), `evidence-outside-${randomUUID()}`);
  mkdirSync(outside, { mode: 0o700 });
  try {
    rmSync(directory, { recursive: true });
    symlinkSync(outside, directory);
    assert.throws(
      () => persistRequiredEvidenceSnapshot(assignmentId, "review.md", "review\n"),
      /directory is unsafe/,
    );
    assert.throws(() => readRequiredEvidenceSnapshot(assignmentId, entry), /directory is unsafe/);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
