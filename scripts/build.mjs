import { build } from "esbuild";
import { nodeTarget } from "./node-target.mjs";
import { execFileSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

export async function buildDistribution(root, dist) {
  await build({
    absWorkingDir: root,
    entryPoints: {
      index: "extension/index.ts",
      "peer-bridge": "bin/peer-bridge.ts",
    },
    outdir: dist,
    bundle: true,
    platform: "node",
    format: "esm",
    target: nodeTarget.buildTarget,
    sourcemap: true,
    external: [
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      // Let Node load this CommonJS dependency and its built-in requires.
      "proper-lockfile",
      "typebox",
    ],
  });
  for (const directory of ["agents", "coordinators"])
    cpSync(resolve(root, "extension", directory), resolve(dist, directory), {
      recursive: true,
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(sourceRoot, "dist");
  const explicitCore = process.argv.includes("--core", 2);
  const supported =
    ["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);
  if (explicitCore && !supported)
    throw new Error(`Core development builds do not support ${process.platform}-${process.arch}`);
  // Package preparation and validation must keep the portable, self-contained distribution.
  const coreContext =
    process.env.npm_lifecycle_event === "build" &&
    process.env.HERDR_ENV !== "1" &&
    process.env.HC_TERMINAL_ID &&
    process.env.HC_TERMINAL_SOCKET;
  if (explicitCore || (supported && coreContext)) {
    const cache = resolve(sourceRoot, ".core-build");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    if (!lstatSync(cache).isDirectory()) throw new Error("Core build cache must not be a symlink");
    const generation = mkdtempSync(resolve(cache, "normal-"));
    await buildDistribution(sourceRoot, generation);
    execFileSync("sh", ["scripts/build-herdr-core-observer.sh", generation], {
      cwd: sourceRoot,
      stdio: "inherit",
    });
    // Pi resolves the entry to the concrete generation; later builds touch only dist.
    rmSync(dist, { recursive: true, force: true });
    mkdirSync(dist);
    for (const entry of [
      "index.js",
      "index.js.map",
      "peer-bridge.js",
      "peer-bridge.js.map",
      "agents",
      "coordinators",
    ])
      symlinkSync(relative(dist, resolve(generation, entry)), resolve(dist, entry));
  } else {
    rmSync(dist, { recursive: true, force: true });
    await buildDistribution(sourceRoot, dist);
  }
}
