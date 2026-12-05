import { build } from "esbuild";
import { nodeTarget } from "./node-target.mjs";
import { cpSync, rmSync } from "node:fs";
import { resolve } from "node:path";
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
  rmSync(dist, { recursive: true, force: true });
  await buildDistribution(sourceRoot, dist);
}
