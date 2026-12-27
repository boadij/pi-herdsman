import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import {
  imageObserver,
  nativeFiles,
  provenance,
  verifyImageObserver,
  verifyObservers,
} from "./package-observers.mjs";
import { discoverAndLoadExtensions, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

const root = process.cwd();
const normalize = (path) => path.replace(/^package\//u, "");
const npmExecPath = process.env.npm_execpath;
if (!npmExecPath) throw new Error("package audit must run through npm");
const [mode, identity, tarball, installed, extra] = process.argv.slice(2);
const image = mode === "--image";
assert(
  extra === undefined &&
    (mode === undefined || (mode === "--native" && identity) || (image && tarball)),
  "expected --native SHA [tarball [installed]] or --image TARGET tarball [installed]",
);
const observers = image ? [imageObserver(identity)] : mode ? nativeFiles : [];
function verifyDistribution(directory) {
  const dist = resolve(directory, "dist");
  if (image) verifyImageObserver(dist, resolve(root, "dist"), identity);
  else if (mode) verifyObservers(dist, identity, process.platform !== "win32");
}
const unpacked = tarball && mkdtempSync(resolve(tmpdir(), "pi-herdsman-packed-audit-"));
if (unpacked) process.on("exit", () => rmSync(unpacked, { recursive: true, force: true }));
const contentRoot = unpacked ? resolve(unpacked, "package") : root;
// GNU tar interprets Windows drive-letter archive paths as remote hosts.
const archive = tarball && readFileSync(resolve(tarball));
const packed =
  unpacked && !image
    ? []
    : JSON.parse(
        execFileSync(
          process.execPath,
          [npmExecPath, "pack", "--dry-run", "--json", "--ignore-scripts"],
          {
            cwd: root,
            encoding: "utf8",
          },
        ),
      );
const files = unpacked
  ? execFileSync("tar", ["-tzf", "-"], { input: archive, encoding: "utf8" })
      .trimEnd()
      .split("\n")
      .map((path) => {
        assert.match(path, /^package\/[a-zA-Z0-9._/-]+$/u);
        assert(
          path.split("/").every((part) => part && part !== "." && part !== ".."),
          "invalid tar entry path",
        );
        return { path };
      })
  : (packed[0]?.files ?? []);
if (unpacked) {
  assert.equal(new Set(files.map(({ path }) => path)).size, files.length, "duplicate tar entries");
  const types = execFileSync("tar", ["-tvzf", "-"], { input: archive, encoding: "utf8" })
    .trimEnd()
    .split("\n");
  assert(
    types.length === files.length && types.every((line) => line.startsWith("-")),
    "expected regular tar entries",
  );
  if (image)
    assert.deepEqual(
      files.map(({ path }) => normalize(path)).sort(),
      packed[0].files.map(({ path }) => path).sort(),
      "image tarball does not match package file set",
    );
  for (const name of observers.filter((name) => name !== provenance)) {
    const path = "package/dist/" + name;
    assert(
      types.some((line) => line.startsWith("-rwxr-xr-x") && line.endsWith(" " + path)),
      "expected archived executable mode: " + path,
    );
  }
  execFileSync("tar", ["-xzf", "-", "-C", unpacked], { input: archive });
}
const peerBridge = readFileSync(resolve(contentRoot, "dist/peer-bridge.js"), "utf8");
if (peerBridge.includes("@earendil-works/pi-coding-agent"))
  throw new Error("standalone peer endpoint must not import the Pi SDK");
const allowed = /^(?:package\.json|README\.md|CHANGELOG\.md|LICENSE|docs\/|dist\/|skills\/)/u;
const expectedRoot = new Set([
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "skills/agent-definitions/SKILL.md",
  "skills/agent-specialization-audit/SKILL.md",
  "skills/herdsman-guide/SKILL.md",
  "skills/herdsman-upgrade/SKILL.md",
  "skills/machine-pairing/SKILL.md",
]);
const definitionDirectories = [
  ["agents", []],
  ["coordinators", ["chief.md"]],
  ["coordinators/leads", ["flexible-lead.md", "managed-lead.md", "orchestrator-lead.md"]],
  ["coordinators/managers", ["manager.md"]],
];
const reservedProfiles = new Set(definitionDirectories.flatMap(([, names]) => names));
const expectedDefinitions = definitionDirectories.flatMap(([directory, required]) => {
  const files = readdirSync(resolve(root, "extension", directory)).filter((name) =>
    name.endsWith(".md"),
  );
  for (const name of required)
    if (!files.includes(name))
      throw new Error("missing bundled coordinator profile: " + directory + "/" + name);
  return files.map((name) => {
    if ((reservedProfiles.has(name) || directory === "coordinators") && !required.includes(name))
      throw new Error("misplaced bundled definition: " + directory + "/" + name);
    return "dist/" + directory + "/" + name;
  });
});
const expectedDist = new Set([
  "dist/index.js",
  "dist/index.js.map",
  "dist/designer.js",
  "dist/designer.js.map",
  "dist/designer-companion.js",
  "dist/designer-companion.js.map",
  "dist/designer-helper.js",
  "dist/designer-helper.js.map",
  "dist/designer/app.js",
  "dist/designer/app.css",
  "dist/designer/serve-owner.mjs",
  "dist/peer-bridge.js",
  "dist/peer-bridge.js.map",
  ...expectedDefinitions,
  ...observers.map((name) => "dist/" + name),
]);
verifyDistribution(contentRoot);
for (const path of expectedRoot)
  if (!files.some((entry) => normalize(entry.path) === path)) {
    console.error(`missing package path: ${path}`);
    process.exitCode = 1;
  }
for (const path of files.map((entry) => normalize(entry.path)))
  if (path.startsWith("dist/") && !expectedDist.has(path)) {
    console.error(`unexpected package path: ${path}`);
    process.exitCode = 1;
  }
for (const path of expectedDist)
  if (!files.some((entry) => normalize(entry.path) === path)) {
    console.error(`missing package path: ${path}`);
    process.exitCode = 1;
  }
const rules = [
  ["home path", homedir()],
  ["repository path", root],
  ["private key", /-----BEGIN [^-]* PRIVATE KEY-----/u],
  ["npm token", /\bnpm_[A-Za-z0-9_-]{20,}\b/u],
  ["GitHub token", /\b(?:ghp|github_pat)_[A-Za-z0-9_]{20,}\b/u],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/u],
  ["npm auth token", /_authToken\s*=/iu],
  [
    "authorization token",
    /Authorization:\s*Bearer\s+(?!<[^>]+>|placeholder\b|example\b)[A-Za-z0-9._~+/=-]{12,}/iu,
  ],
  ["API token", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/u],
];
const documentedContainerHomePathExamples = new Map([
  [
    "docs/guides/container-deployment.md",
    [
      "persistent `/home/herdsman/.ssh` directory",
      "docker compose exec herdsman cat /home/herdsman/.ssh/id_ed25519.pub",
      "as under `/home/herdsman`. From",
      "| `/home/herdsman`        |",
    ],
  ],
]);

for (const entry of files) {
  const path = normalize(entry.path);
  if (!allowed.test(path)) {
    console.error(`unexpected package path: ${path}`);
    process.exitCode = 1;
    continue;
  }
  const absolute = resolve(contentRoot, path);
  const data = readFileSync(absolute);
  const nativeObserver =
    observers.includes(path.slice("dist/".length)) && path.startsWith("dist/herdr-core-observer-");
  if (data.includes(0) && !nativeObserver) continue;
  let text = data.toString("utf8");
  if (nativeObserver) text = text.replace(/[^ -~]+/gu, "\n");
  if (path === "docs/guides/container-deployment.md") {
    const documentedExamples = documentedContainerHomePathExamples.get(path);
    if (homedir() === "/home/herdsman" && documentedExamples)
      for (const example of documentedExamples) {
        if (!text.includes(example))
          throw new Error(`missing documented container path example: ${example}`);
        text = text.replace(example, example.replaceAll("/home/herdsman", ""));
      }
  }
  for (const [name, rule] of rules) {
    const matched = typeof rule === "string" ? text.includes(rule) : rule.test(text);
    if (matched) {
      console.error(`private material rule ${name} matched in ${path}`);
      process.exitCode = 1;
    }
  }
}

if (process.exitCode) process.exit(process.exitCode);
if (unpacked) {
  console.log(`packed ${mode.slice(2)} audit passed: ${files.length} files`);
  if (!installed) process.exit(0);
  for (const { path } of files) {
    const relative = normalize(path);
    assert(
      readFileSync(resolve(installed, relative)).equals(
        readFileSync(resolve(contentRoot, relative)),
      ),
      "installed bytes differ: " + relative,
    );
  }
  if (process.platform !== "win32") verifyDistribution(installed);
}
const loadRoot = installed ? resolve(installed) : root;

const isolated = mkdtempSync(resolve(tmpdir(), "pi-herdsman-package-audit-"));

try {
  const { extensions, errors } = await discoverAndLoadExtensions([loadRoot], isolated, isolated);

  if (errors.length)
    throw new Error(
      [
        "Pi failed to load built package extension:",
        ...errors.map(({ path, error }) => `${path}: ${error}`),
      ].join("\n"),
    );

  const expectedEntry = resolve(loadRoot, "dist/index.js");
  const loadedEntries = extensions.map(({ resolvedPath }) => resolvedPath);

  if (loadedEntries.length !== 1 || loadedEntries[0] !== expectedEntry)
    throw new Error(
      `Pi package load expected ${expectedEntry}, loaded ${JSON.stringify(loadedEntries)}`,
    );

  const { skills, diagnostics } = loadSkillsFromDir({
    dir: resolve(loadRoot, "skills"),
    source: "path",
  });
  if (diagnostics.length)
    throw new Error(
      `Pi failed to load packaged skills: ${diagnostics.map(({ message, path }) => `${path}: ${message}`).join(", ")}`,
    );
  const expectedSkills = [
    ["agent-definitions", "skills/agent-definitions/SKILL.md"],
    ["agent-specialization-audit", "skills/agent-specialization-audit/SKILL.md"],
    ["herdsman-guide", "skills/herdsman-guide/SKILL.md"],
    ["herdsman-upgrade", "skills/herdsman-upgrade/SKILL.md"],
    ["machine-pairing", "skills/machine-pairing/SKILL.md"],
  ];
  if (
    skills.length !== expectedSkills.length ||
    expectedSkills.some(
      ([name, path]) =>
        !skills.some((skill) => skill.name === name && skill.filePath === resolve(loadRoot, path)),
    )
  )
    throw new Error(
      `Pi package load expected skills ${JSON.stringify(expectedSkills)}, loaded ${JSON.stringify(skills.map(({ name, filePath }) => ({ name, filePath })))}`,
    );
} finally {
  rmSync(isolated, { recursive: true, force: true });
}

console.log(`package audit passed: ${files.length} files`);
