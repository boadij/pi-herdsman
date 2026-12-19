import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provenance, targets, verifyArchitecture, verifyObservers } from "./package-observers.mjs";

function header(target) {
  const data = Buffer.alloc(64);
  const arm = target.endsWith("arm64");
  if (target.startsWith("darwin")) {
    data.writeUInt32LE(0xfeedfacf, 0);
    data.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4);
    data.writeUInt32LE(2, 12);
  } else {
    Buffer.from("7f454c46020101", "hex").copy(data);
    data.writeUInt16LE(3, 16);
    data.writeUInt16LE(arm ? 183 : 62, 18);
  }
  return data;
}

test("observer headers reject the wrong CPU and executable format", () => {
  for (const os of ["darwin", "linux"]) {
    assert.throws(() => verifyArchitecture(header(os + "-arm64"), os + "-x64"), /CPU mismatch/);
    assert.throws(() => verifyArchitecture(header(os + "-x64"), os + "-arm64"), /CPU mismatch/);
  }
  assert.throws(() => verifyArchitecture(header("linux-x64"), "darwin-x64"), /Mach-O/);
  assert.throws(() => verifyArchitecture(header("darwin-x64"), "linux-x64"), /ELF/);
});

test("observer provenance binds the complete executable set to its source and bytes", (t) => {
  const dist = mkdtempSync(join(tmpdir(), "herdsman-observer-audit-"));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  const sha = "1".repeat(40);
  const records = targets.map((target) => {
    const binary = header(target);
    const path = join(dist, "herdr-core-observer-" + target);
    writeFileSync(path, binary);
    chmodSync(path, 0o755);
    return { sha, target, mode: "0755", sha256: createHash("sha256").update(binary).digest("hex") };
  });
  const manifest = join(dist, provenance);
  writeFileSync(manifest, JSON.stringify(records));
  verifyObservers(dist, sha, process.platform !== "win32");
  assert.throws(() => verifyObservers(dist, "2".repeat(40), false));
  writeFileSync(manifest, JSON.stringify(records.slice(1)));
  assert.throws(() => verifyObservers(dist, sha, false));
  writeFileSync(manifest, JSON.stringify(records));
  const path = join(dist, "herdr-core-observer-" + targets[0]);
  if (process.platform !== "win32") {
    chmodSync(path, 0o644);
    assert.throws(() => verifyObservers(dist, sha), /0755/u);
    chmodSync(path, 0o755);
  }
  writeFileSync(path, Buffer.concat([header(targets[0]), Buffer.from("changed")]));
  assert.throws(() => verifyObservers(dist, sha, false));
});
