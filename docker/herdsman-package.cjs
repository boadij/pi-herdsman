const fs = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const names = ["index.js", "peer-bridge.js"];
const invalid = { kind: "invalid-local", reason: "invalid or incomplete local Herdsman build" };

function trusted(stat) {
  return (stat.uid === 0 || stat.uid === process.getuid()) && !(stat.mode & 0o022);
}

function localBuild(root, manifest) {
  if (
    typeof manifest.version !== "string" ||
    !manifest.version ||
    !Array.isArray(manifest.pi?.extensions) ||
    !manifest.pi.extensions.includes("./dist/index.js")
  )
    return { kind: "invalid-local", reason: "invalid package manifest" };

  const dist = path.join(root, "dist");
  const checkout = fs.lstatSync(root);
  const pkg = fs.lstatSync(path.join(root, "package.json"));
  const output = fs.lstatSync(dist);
  if (!checkout.isDirectory() || !pkg.isFile() || !output.isDirectory()) return invalid;
  const files = names.map((name) => path.join(dist, name));
  const entries = files.map((file) => fs.lstatSync(file));
  if (entries.every((entry) => entry.isFile()))
    return { kind: "local", index: files[0], bridge: files[1] };

  // Only accept the direct pair published by scripts/build.mjs. Never follow dist again.
  if (!entries.every((entry) => entry.isSymbolicLink()) || ![checkout, pkg, output].every(trusted))
    return invalid;
  const [indexLink, bridgeLink] = files.map((file) => fs.readlinkSync(file));
  const generation = /^\.\.\/\.core-build\/(normal-[a-zA-Z0-9]{6})\/index\.js$/.exec(
    indexLink,
  )?.[1];
  if (!generation || bridgeLink !== `../.core-build/${generation}/peer-bridge.js`) return invalid;

  // Each parent must protect the trusted child below it from replacement.
  // Root-owned sticky directories (notably /tmp) also provide that protection.
  for (let child = root; child !== path.dirname(child);) {
    const parent = path.dirname(child);
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || !(trusted(stat) || (stat.uid === 0 && stat.mode & 0o1000)))
      return invalid;
    child = parent;
  }
  const canonical = fs.realpathSync(root);
  const cache = path.join(canonical, ".core-build");
  const build = path.join(cache, generation);
  for (const dir of [cache, build]) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || !trusted(stat)) return invalid;
  }
  const [index, bridge] = names.map((name) => path.join(build, name));
  for (const file of [index, bridge]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !trusted(stat) || fs.realpathSync(file) !== file) return invalid;
  }
  return { kind: "local", index, bridge };
}

// Pi also accepts standalone extension files and resource directories. A checkout
// can contain skills/ too, so treat missing package metadata conservatively.
function standalone(root) {
  const stat = (name) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  if (stat("dist") || stat("package-lock.json")) return false;
  return (
    ["index.ts", "index.js"].some((name) => stat(name)?.isFile()) ||
    ["extensions", "skills", "prompts", "themes"].some((name) => stat(name)?.isDirectory())
  );
}

function candidate(agentDir, value) {
  if (/^npm:\s*pi-herdsman(?:@|$)/.test(value)) return { kind: "npm" };
  try {
    if (value.startsWith("file://")) value = fileURLToPath(value);
    else if (!path.isAbsolute(value) && /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(value)) return;
    else if (value === "~") value = homedir();
    else if (value.startsWith("~/")) value = path.join(homedir(), value.slice(2));
    const root = path.resolve(agentDir, value);
    if (value === "/opt/pi-herdsman" || root === "/opt/pi-herdsman") return { kind: "legacy" };
    if (fs.statSync(root).isFile()) return;
    const file = path.join(root, "package.json");
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat && standalone(root)) return;
    if (!stat?.isFile()) return { kind: "uncertain" };
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof manifest?.name !== "string" || !manifest.name.trim()) return { kind: "uncertain" };
    if (manifest.name === "pi-herdsman") return { kind: "local", root, manifest };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof URIError) && !error.code) throw error;
    return { kind: "uncertain" };
  }
}

function inspect(agentDir, packages) {
  const locals = new Map();
  const legacy = new Set();
  let npm = false;
  let unresolved = false;
  let badFilter = false;
  for (const [i, entry] of packages.entries()) {
    const source = typeof entry === "string" ? entry : entry?.source;
    if (typeof source !== "string" || !source.trim())
      throw new Error("invalid package declaration");
    const match = candidate(agentDir, source.trim());
    if (!match) continue;
    if (match.kind === "uncertain") {
      unresolved = true;
      continue;
    }
    if (match.kind === "npm") npm = true;
    else if (match.kind === "legacy") legacy.add(i);
    else locals.set(match.root, match.manifest);
    // Pi owns filter matching, including exclusions and empty filters.
    if (
      typeof entry === "object" &&
      Object.hasOwn(entry, "extensions") &&
      (!Array.isArray(entry.extensions) ||
        !entry.extensions.every((pattern) => typeof pattern === "string"))
    )
      badFilter = true;
  }
  if (locals.size > 1 || (locals.size && (npm || legacy.size)))
    return {
      kind: "conflict",
      reason: "multiple Herdsman package sources configured; remove conflicting selections",
    };
  if (badFilter) {
    const reason = "invalid Herdsman extension filter";
    if (locals.size) return { kind: "invalid-local", reason };
    throw new Error(reason);
  }
  if (locals.size) {
    try {
      return localBuild(...locals.entries().next().value);
    } catch (error) {
      if (!error.code) throw error;
      return invalid;
    }
  }
  if (npm || legacy.size) return { kind: npm ? "npm" : "legacy", legacy };
  if (unresolved)
    return { kind: "uncertain", reason: "cannot identify a configured local package" };
  return { kind: "none", legacy };
}

module.exports = { inspect };
