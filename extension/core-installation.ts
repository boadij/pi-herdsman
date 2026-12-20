import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import packageMetadata from "../package.json" with { type: "json" };

const record = "/usr/local/share/pi-herdsman/image-contract.json";
const imageCore = "/opt/herdr-core/herdr-core";
const runtime = packageMetadata.piHerdsman.runtime;
type Installation = { home: string; uid: number; platform: NodeJS.Platform; piVersion: string };

function optionalEntry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function trusted(stat: Stats, uid: number) {
  return (stat.uid === 0 || stat.uid === uid) && !(stat.mode & 0o022);
}

function checkAncestors(path: string, uid: number, allowMissing = false) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const parent = allowMissing ? optionalEntry(dir) : lstatSync(dir);
    if (parent && (!parent.isDirectory() || !trusted(parent, uid)))
      throw new Error("Core binding refused: untrusted executable directory");
    if (dirname(dir) === dir) return;
  }
}

function trustedInstalledExecutable(path: string, uid: number, direct = false) {
  const target = realpathSync(path);
  if (direct && target !== path) throw new Error("Core binding refused: redirected executable");
  const stat = lstatSync(target);
  if (!stat.isFile() || !trusted(stat, uid) || stat.mode & 0o6000 || !(stat.mode & 0o111))
    throw new Error("Core binding refused: untrusted installed executable");
  checkAncestors(target, uid);
  return target;
}

function trustedImage({ platform, piVersion }: Installation) {
  if (platform !== "linux") return false;
  const file = optionalEntry(record);
  if (!file) {
    // A dangling parent link also yields ENOENT, even for missing intermediate directories.
    for (let dir = dirname(record); dir !== dirname(dir); dir = dirname(dir)) {
      if (
        optionalEntry(dir)?.isSymbolicLink() &&
        !statSync(dir, { throwIfNoEntry: false })?.isDirectory()
      )
        throw new Error("Core binding refused: invalid image contract directory");
    }
    return false;
  }
  if (!file.isFile() || !trusted(file, 0) || file.mode & 0o6000 || realpathSync(record) !== record)
    throw new Error("Core binding refused: untrusted image contract");
  checkAncestors(record, 0);
  const expected = {
    schemaVersion: 1,
    piVersion: runtime.pi,
    coreVersion: runtime.herdrCore.version,
  };
  try {
    if (
      piVersion === runtime.pi &&
      isDeepStrictEqual(JSON.parse(readFileSync(record, "utf8")), expected)
    )
      return true;
  } catch (cause) {
    throw new Error("Core binding refused: cannot read image contract", { cause });
  }
  throw new Error("Core binding refused: use a Herdsman image matching the extension runtime pins");
}

export function coreInstallation(options: Installation) {
  return { ...options, home: realpathSync(options.home), image: trustedImage(options) };
}

function imagePi({ home, uid, piVersion }: Installation) {
  const root = join(home, ".local/share/pi-herdsman/pi");
  const current = join(root, "current");
  const selection = optionalEntry(current);
  if (!selection) {
    // Even a dangling parent symlink can make lstat(current) report ENOENT.
    checkAncestors(current, uid, true);
    return trustedInstalledExecutable("/opt/pi/pi", 0, true);
  }
  if (!selection.isSymbolicLink() || (selection.uid !== uid && selection.uid !== 0))
    throw new Error("Core binding refused: invalid Pi selection");
  const release = readlinkSync(current);
  const prefix = "releases/" + piVersion + "-";
  if (!release.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(release.slice(prefix.length)))
    throw new Error("Core binding refused: select Pi " + piVersion + " with pi-container-update");
  return trustedInstalledExecutable(join(root, release, "pi"), uid, true);
}

// Recheck selection before dispatch without running a subprocess inside the relay transaction.
export function verifyCoreImageSelection(
  installation: ReturnType<typeof coreInstallation>,
  installed: { core: string; pi: string },
) {
  if (!installation.image && installed.core !== imageCore) return;
  const pi = installation.image ? imagePi(installation) : resolveTrustedCorePi(installation);
  if (installed.pi !== pi || installed.core !== resolveTrustedCoreExecutable(installation))
    throw new Error("Core binding refused: admitted image installation changed");
}

// Check the running path before probing a persistent selection. Never inherit PI_PACKAGE_DIR.
export function resolveTrustedCorePi(
  installation: ReturnType<typeof coreInstallation>,
  runningPi?: string,
) {
  const { home, uid, platform, piVersion, image } = installation;
  if (platform !== "darwin" && platform !== "linux")
    throw new Error("Core binding refused: unsupported native Pi installation platform");
  const pi = image
    ? imagePi(installation)
    : trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
  if (!image && pi !== join(home, ".local/share/pi/versions", piVersion, "pi"))
    throw new Error("Core binding refused: not the supported native Pi release");
  if (runningPi !== undefined && runningPi !== pi)
    throw new Error("Core binding refused: running Pi does not match the selected executable");
  if (image) {
    const result = spawnSync(pi, ["--version"], {
      cwd: "/",
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    });
    if (result.error || result.signal || result.status !== 0 || result.stdout.trim() !== piVersion)
      throw new Error("Core binding refused: cannot verify selected Pi version " + piVersion);
  }
  return pi;
}

export function resolveTrustedCoreExecutable({
  home,
  uid,
  platform,
  image,
}: ReturnType<typeof coreInstallation>) {
  if (image) return trustedInstalledExecutable(imageCore, 0, true);
  const relative =
    platform === "darwin"
      ? ".local/share/herdr-core/current/Contents/MacOS/herdr-core"
      : platform === "linux"
        ? ".local/bin/herdr-core"
        : undefined;
  if (!relative) throw new Error("Core binding refused: unsupported Herdr Core platform");
  return trustedInstalledExecutable(join(home, relative), uid);
}

export function resolveTrustedCoreInstallations(options: Installation): {
  pi: string;
  core: string;
} {
  const installation = coreInstallation(options);
  return {
    pi: resolveTrustedCorePi(installation),
    core: resolveTrustedCoreExecutable(installation),
  };
}
