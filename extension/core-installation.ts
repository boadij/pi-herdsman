import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

type Installation = { home: string; uid: number; platform: NodeJS.Platform };
type PinnedInstallation = Installation & { piVersion: string };

function trustedInstalledExecutable(path: string, uid: number) {
  const target = realpathSync(path);
  const stat = lstatSync(target);
  const owned = (s: typeof stat) => (s.uid === 0 || s.uid === uid) && !(s.mode & 0o022);
  if (!stat.isFile() || !owned(stat) || stat.mode & 0o6000 || !(stat.mode & 0o111))
    throw new Error("Core binding refused: untrusted installed executable");
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || !owned(parent))
      throw new Error("Core binding refused: untrusted executable directory");
    if (dirname(dir) === dir) return target;
  }
}

// The individual resolvers take a canonical home so admission can bind Pi before resolving Core.
export function resolveTrustedCorePi({ home, uid, platform, piVersion }: PinnedInstallation) {
  if (platform !== "darwin" && platform !== "linux")
    throw new Error("Core binding refused: unsupported native Pi installation platform");
  // Native Linux archives use this same layout when staged manually or by CI.
  const pi = trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
  if (pi !== join(home, ".local/share/pi/versions", piVersion, "pi"))
    throw new Error("Core binding refused: not the supported native Pi release");
  return pi;
}

export function resolveTrustedCoreExecutable({ home, uid, platform }: Installation) {
  const relative =
    platform === "darwin"
      ? ".local/share/herdr-core/current/Contents/MacOS/herdr-core"
      : platform === "linux"
        ? ".local/bin/herdr-core"
        : undefined;
  if (!relative) throw new Error("Core binding refused: unsupported Herdr Core platform");
  return trustedInstalledExecutable(join(home, relative), uid);
}

export function resolveTrustedCoreInstallations(options: PinnedInstallation): {
  pi: string;
  core: string;
} {
  const installation = { ...options, home: realpathSync(options.home) };
  return {
    pi: resolveTrustedCorePi(installation),
    core: resolveTrustedCoreExecutable(installation),
  };
}
