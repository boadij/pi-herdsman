import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const targets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
export const provenance = "herdr-core-observers.json";
const observer = (target) => "herdr-core-observer-" + target;
export const nativeFiles = [provenance, ...targets.map(observer)];
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sourceSha = (sha) => assert.match(sha, /^[a-f0-9]{40}$/u, "expected exact source SHA");

export function verifyArchitecture(data, target) {
  assert(targets.includes(target), "unsupported observer target");
  const arm = target.endsWith("arm64");
  if (target.startsWith("darwin")) {
    assert.equal(data.readUInt32LE(0), 0xfeedfacf, "expected thin 64-bit Mach-O");
    assert.equal(data.readUInt32LE(4), arm ? 0x0100000c : 0x01000007, "Mach-O CPU mismatch");
    assert.equal(data.readUInt32LE(12), 2, "expected Mach-O executable");
  } else {
    assert.equal(data.subarray(0, 7).toString("hex"), "7f454c46020101", "expected ELF64 LE");
    assert([2, 3].includes(data.readUInt16LE(16)), "expected ELF executable or PIE");
    assert.equal(data.readUInt16LE(18), arm ? 183 : 62, "ELF CPU mismatch");
  }
}

function record(directory, target, checkMode = true) {
  const path = resolve(directory, observer(target));
  const info = lstatSync(path);
  assert(
    info.isFile() && (!checkMode || (info.mode & 0o7777) === 0o755),
    "expected regular 0755 observer",
  );
  const data = readFileSync(path);
  verifyArchitecture(data, target);
  return { target, mode: "0755", sha256: sha256(data) };
}

export function imageObserver(target) {
  assert(target === "linux-x64" || target === "linux-arm64", "unsupported image target");
  return observer(target);
}

export function verifyImageObserver(dist, built, target) {
  imageObserver(target);
  assert.deepEqual(
    record(dist, target),
    record(built, target),
    "image observer differs from build",
  );
}

export function verifyObservers(dist, sha, checkMode = true) {
  sourceSha(sha);
  const path = resolve(dist, provenance);
  assert(lstatSync(path).isFile(), "expected regular provenance file");
  assert.deepEqual(
    JSON.parse(readFileSync(path, "utf8")),
    targets.map((target) => ({ sha, ...record(dist, target, checkMode) })),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, sha, directory, dist] = process.argv;
  sourceSha(sha);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), sha);
  assert.equal(
    git(
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      ".",
      ":!package.json",
      ":!package-lock.json",
    ),
    "",
  );
  if (command === "record") {
    const target = process.platform + "-" + process.arch;
    assert.equal(git("status", "--porcelain"), "");
    assert.deepEqual(readdirSync(directory), [observer(target)]);
    writeFileSync(
      resolve(directory, provenance),
      JSON.stringify({ sha, ...record(directory, target) }) + "\n",
      { flag: "wx" },
    );
  } else {
    assert.equal(command, "assemble");
    assert.deepEqual(readdirSync(directory).sort(), targets);
    const artifacts = targets.map((target) => {
      const artifact = resolve(directory, target);
      assert.deepEqual(readdirSync(artifact).sort(), [observer(target), provenance]);
      const expected = JSON.parse(readFileSync(resolve(artifact, provenance), "utf8"));
      // GitHub artifact extraction does not preserve Unix modes; restore the recorded build mode.
      const path = resolve(artifact, observer(target));
      assert(lstatSync(path).isFile(), "expected regular observer artifact");
      const data = readFileSync(path);
      verifyArchitecture(data, target);
      assert.deepEqual(expected, { sha, target, mode: "0755", sha256: sha256(data) });
      return { expected, data };
    });
    for (const { expected, data } of artifacts)
      writeFileSync(resolve(dist, observer(expected.target)), data, { mode: 0o755, flag: "wx" });
    writeFileSync(
      resolve(dist, provenance),
      JSON.stringify(artifacts.map(({ expected }) => expected)) + "\n",
      { flag: "wx" },
    );
    verifyObservers(dist, sha);
  }
}
