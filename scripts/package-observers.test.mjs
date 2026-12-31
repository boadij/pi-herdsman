import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  imageObserver,
  provenance,
  targets,
  verifyArchitecture,
  verifyObservers,
} from "./package-observers.mjs";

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

test("image observers are limited to Linux build targets", () => {
  for (const target of ["linux-arm64", "linux-x64"])
    assert.equal(imageObserver(target), "herdr-core-observer-" + target);
  for (const target of ["darwin-x64", "linux-amd64", "linux-ia32", ""])
    assert.throws(() => imageObserver(target), /unsupported image target/);
});

test(
  "image audit binds the packed observer to the build",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "herdsman-image-audit-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const name of ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "skills"])
      cpSync(name, join(root, name), { recursive: true });
    for (const name of ["agents", "coordinators"]) {
      for (const directory of ["extension", "dist"])
        cpSync(join("extension", name), join(root, directory, name), { recursive: true });
    }
    mkdirSync(join(root, "dist", "designer"));
    for (const name of [
      "index.js",
      "index.js.map",
      "designer.js",
      "designer.js.map",
      "designer-companion.js",
      "designer-companion.js.map",
      "designer-helper.js",
      "designer-helper.js.map",
      "designer/app.js",
      "designer/app.css",
      "designer/serve-owner.mjs",
      "peer-bridge.js",
      "peer-bridge.js.map",
    ])
      writeFileSync(join(root, "dist", name), "");
    const target = "linux-arm64";
    const helper = join(root, "dist", imageObserver(target));
    writeFileSync(helper, header(target), { mode: 0o755 });
    const run = (file, args) =>
      execFileSync(file, args, { cwd: root, encoding: "utf8", stdio: "pipe" });
    const pack = () => run("npm", ["pack", "--silent", "--ignore-scripts"]).trim();
    const tarball = pack();
    const audit = () =>
      run(process.execPath, [resolve("scripts/package-audit.mjs"), "--image", target, tarball]);
    assert.match(audit(), /packed image audit passed/);
    writeFileSync(helper, Buffer.concat([header(target), Buffer.from("changed")]));
    assert.throws(audit, /image observer differs from build/);
    chmodSync(helper, 0o644);
    pack();
    chmodSync(helper, 0o755);
    assert.throws(audit, /expected archived executable mode/);
    writeFileSync(join(root, "dist", imageObserver("linux-x64")), header("linux-x64"), {
      mode: 0o755,
    });
    pack();
    assert.throws(audit, /unexpected package path: dist\/herdr-core-observer-linux-x64/);
  },
);
