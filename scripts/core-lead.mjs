import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version as esbuildVersion } from "esbuild";
import { buildDistribution } from "./build.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = join(root, ".core-lead");
const current = join(cache, "current");

function sourceFiles(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    // Cargo build output is not an input, including when built manually in the crate.
    if (path === join("extension", "native", "core-a3-observer", "target")) return [];
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

function inputFingerprint() {
  // The builders read the working tree, including inputs ignored by Git.
  const files = [
    ...sourceFiles("extension"),
    ...sourceFiles("bin"),
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "scripts/build.mjs",
    "scripts/node-target.mjs",
    "scripts/build-core-a3-observer.sh",
    "scripts/core-lead.mjs",
    "scripts/live-smoke-pi.ts",
  ];
  const hash = createHash("sha256").update(process.arch + ":" + esbuildVersion + "\0");
  for (const file of files.sort()) {
    const path = join(root, file);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    hash.update(file + "\0");
    if (info.isSymbolicLink()) hash.update(readlinkSync(path) + "\0");
    if (!(info.isSymbolicLink() ? statSync(path) : info).isFile())
      throw new Error("Core Lead input is not a regular file: " + file);
    hash.update(createHash("sha256").update(readFileSync(path)).digest());
  }
  return hash.digest("hex");
}

function complete(directory) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
  const helper = lstatSync(join(directory, "core-a3-observer-macos"), { throwIfNoEntry: false });
  if (!helper?.isFile() || !(helper.mode & 0o111)) return false;
  const definitions = ["agents", "coordinators"].flatMap((name) => {
    const source = join(root, "extension", name);
    return readdirSync(source, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(name, relative(source, join(entry.parentPath, entry.name))));
  });
  return ["index.js", "core-app-lead.js", ...definitions].every((file) =>
    lstatSync(join(directory, file), { throwIfNoEntry: false })?.isFile(),
  );
}

export async function prepareCoreLead() {
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  if (!lstatSync(cache).isDirectory())
    throw new Error("Core Lead build directory must not be a symlink");
  const fingerprint = inputFingerprint();
  const prefix = "build-" + fingerprint + "-";
  if (lstatSync(current, { throwIfNoEntry: false })) {
    const name = readlinkSync(current);
    if (name.startsWith(prefix) && name === basename(name) && complete(join(cache, name)))
      return join(cache, name);
  }

  const directory = mkdtempSync(join(cache, prefix));
  try {
    await buildDistribution(root, directory);
    execFileSync("sh", ["scripts/build-core-a3-observer.sh", directory], {
      cwd: root,
      stdio: "inherit",
    });
    await build({
      absWorkingDir: root,
      entryPoints: ["bin/core-app-lead.ts"],
      outfile: join(directory, "core-app-lead.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
    });
    if (inputFingerprint() !== fingerprint || !complete(directory))
      throw new Error("Core Lead build incomplete or inputs changed during preparation");
    // Publish only the pointer. Running Leads and their descendants keep the concrete generation.
    const link = join(directory, "current");
    symlinkSync(basename(directory), link);
    renameSync(link, current);
    return directory;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== "darwin" || !process.getuid?.() || process.argv.length !== 2) {
    console.error("Core Lead requires non-root macOS and no arguments");
    process.exitCode = 1;
  } else {
    const directory = await prepareCoreLead();
    const child = spawnSync(process.execPath, [join(directory, "core-app-lead.js")], {
      cwd: root,
      stdio: "inherit",
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  }
}
