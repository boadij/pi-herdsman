const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const optionalPackages = [
  { name: "pi-web-access", version: "0.49.0", extension: "./dist", file: "dist/index.js" },
  {
    name: "pi-file",
    version: "0.1.2",
    extension: "./extensions/index.ts",
    file: "extensions/index.ts",
  },
  {
    name: "pi-bots",
    version: "0.16.0",
    extension: "./extensions/index.ts",
    file: "extensions/index.ts",
  },
];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function requireFile(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(file + " must be a regular file");
}

function validateOptionalPackage(root, { name, version, extension, file }) {
  try {
    const entry = path.join(root, file);
    for (const directory of [root, path.dirname(entry)]) {
      if (!fs.lstatSync(directory).isDirectory())
        throw new Error(directory + " must be a real directory");
    }
    const manifestFile = path.join(root, "package.json");
    requireFile(manifestFile);
    requireFile(entry);
    const manifest = readJson(manifestFile);
    if (manifest.name !== name || manifest.version !== version)
      throw new Error("expected package name/version " + name + "@" + version);
    if (!Array.isArray(manifest.pi?.extensions) || !manifest.pi.extensions.includes(extension))
      throw new Error("missing declared extension " + extension);
    return manifest;
  } catch (error) {
    throw new Error(name + " seed package is invalid: " + error.message);
  }
}

function validateSeedMetadata(root, { name, version }, artifact) {
  const manifest = readJson(path.join(root, "package.json"));
  const lock = readJson(path.join(root, "package-lock.json"));
  const entry = lock.packages?.["node_modules/" + name];
  const resolved = "file:" + path.relative(root, artifact);
  const integrity =
    "sha512-" + createHash("sha512").update(fs.readFileSync(artifact)).digest("base64");
  if (
    manifest.dependencies?.[name] !== "*" ||
    entry?.version !== version ||
    entry.resolved !== resolved ||
    entry.integrity !== integrity
  )
    throw new Error(name + " npm metadata does not match the seed artifact");
}

function prepareOptionalSeeds() {
  const seedDirectory = "/optional-seeds";
  const licenses = "/optional-licenses";
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdsman-pack-"));
  try {
    fs.mkdirSync(seedDirectory);
    fs.mkdirSync(licenses);
    fs.mkdirSync("/optional-unpacked");
    for (const spec of optionalPackages) {
      const { name, version } = spec;
      const filename = execFileSync(
        "npm",
        ["pack", name + "@" + version, "--ignore-scripts", "--silent"],
        {
          cwd: temporary,
          encoding: "utf8",
        },
      ).trim();
      if (!filename || path.basename(filename) !== filename || !filename.endsWith(".tgz"))
        throw new Error("npm pack returned an invalid filename for " + name);
      const artifact = path.join(seedDirectory, name + ".tgz");
      fs.copyFileSync(path.join(temporary, filename), artifact);
      const unpacked = path.join("/optional-unpacked", name);
      fs.mkdirSync(unpacked);
      execFileSync("tar", ["-xzf", artifact, "-C", unpacked, "--strip-components=1"], {
        stdio: "inherit",
      });
      validateOptionalPackage(unpacked, spec);
      const license = path.join(unpacked, "LICENSE");
      requireFile(license);
      fs.copyFileSync(license, path.join(licenses, name + "-LICENSE"));
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function prepareSeeds() {
  const root = "/npm-seed";
  const cache = "/npm-seed-cache";
  const seeds = [
    {
      name: "pi-herdsman",
      version: readJson("/package/package.json").version,
      unpacked: "/package",
      artifact: "/pi-herdsman-seed.tgz",
    },
    ...optionalPackages.map((spec) => ({
      ...spec,
      unpacked: path.join("/optional-unpacked", spec.name),
      artifact: path.join("/optional-seeds", spec.name + ".tgz"),
    })),
  ];
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      root,
      "--cache",
      cache,
      "--legacy-peer-deps",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...seeds.map(({ artifact }) => artifact),
    ],
    { stdio: "inherit" },
  );
  execFileSync(
    "npm",
    ["pkg", "set", "--prefix", root, ...seeds.map(({ name }) => "dependencies." + name + "=*")],
    { stdio: "inherit" },
  );
  for (const seed of seeds) {
    const installed = path.join(root, "node_modules", seed.name);
    execFileSync("diff", ["-qr", "--exclude=node_modules", seed.unpacked, installed], {
      stdio: "inherit",
    });
    if (seed.extension) validateOptionalPackage(installed, seed);
    validateSeedMetadata(root, seed, seed.artifact);
  }
}

module.exports = { optionalPackages, validateOptionalPackage, validateSeedMetadata };

if (require.main === module) {
  if (process.argv[2] === "optional") prepareOptionalSeeds();
  else if (process.argv[2] === "assemble") prepareSeeds();
  else throw new Error("expected optional or assemble");
}
