import { build } from "esbuild";
import { nodeTarget } from "./node-target.mjs";
import { spawn } from "node:child_process";
import lockfile from "proper-lockfile";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

export async function buildDistribution(root, dist) {
  const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  await build({
    define: { HERDSMAN_VERSION_DEFINE: JSON.stringify(version) },
    absWorkingDir: root,
    entryPoints: {
      index: "extension/index.ts",
      designer: "bin/designer.ts",
      "designer-companion": "extension/designer/companion-entry.ts",
      "designer-helper": "extension/designer/helper.ts",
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
  const license = readFileSync(resolve(root, "node_modules/preact/LICENSE"), "utf8");
  await build({
    absWorkingDir: root,
    entryPoints: ["extension/designer/browser/app.tsx"],
    outdir: resolve(dist, "designer"),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "preact",
    banner: { js: `/*! Preact\n${license}*/` },
  });
  cpSync(
    resolve(root, "extension/designer/serve-owner.mjs"),
    resolve(dist, "designer/serve-owner.mjs"),
  );
  for (const directory of ["agents", "coordinators"])
    cpSync(resolve(root, "extension", directory), resolve(dist, directory), {
      recursive: true,
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = resolve(sourceRoot, "dist");
  const explicitCore = process.argv.includes("--core", 2);
  const development = process.argv.includes("--development", 2);
  const portable = process.argv.includes("--portable", 2);
  if (explicitCore && portable) throw new Error("Conflicting build modes");
  const supported =
    ["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);
  if (explicitCore && !supported)
    throw new Error(`Core development builds do not support ${process.platform}-${process.arch}`);
  if (!portable && (explicitCore || (supported && development))) {
    const cache = resolve(sourceRoot, ".core-build");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    if (!lstatSync(cache).isDirectory()) throw new Error("Core build cache must not be a symlink");
    const release = await lockfile.lock(cache);
    try {
      const generation = mkdtempSync(resolve(cache, "normal-"));
      await buildDistribution(sourceRoot, generation);
      await new Promise((resolveBuild, reject) => {
        const child = spawn(
          "sh",
          ["scripts/build-herdr-core-observer.sh", generation, resolve(cache, "cargo-target")],
          { cwd: sourceRoot, stdio: "inherit" },
        );
        child.once("error", reject);
        child.once("close", (code) => {
          if (code === 0) resolveBuild();
          else reject(new Error(`Native observer build failed (exit ${code})`));
        });
      });
      // Pi resolves the entry to the concrete generation; later builds touch only dist.
      rmSync(dist, { recursive: true, force: true });
      mkdirSync(dist);
      for (const entry of [
        "index.js",
        "index.js.map",
        "designer.js",
        "designer.js.map",
        "designer-companion.js",
        "designer-companion.js.map",
        "designer-helper.js",
        "designer-helper.js.map",
        "designer",
        "peer-bridge.js",
        "peer-bridge.js.map",
        "agents",
        "coordinators",
      ])
        symlinkSync(relative(dist, resolve(generation, entry)), resolve(dist, entry));
    } finally {
      await release();
    }
  } else {
    rmSync(dist, { recursive: true, force: true });
    await buildDistribution(sourceRoot, dist);
  }
}
