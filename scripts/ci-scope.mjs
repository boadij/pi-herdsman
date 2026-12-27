import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { nodeTarget } from "./node-target.mjs";
import { allowedChange } from "./update-vendored-skills.mjs";

function classify(paths) {
  let format = false;
  let tests = false;
  let packageCheck = false;
  let container = "none";
  let smokeTui = false;
  let smokeCore = false;
  let smokeCross = false;
  let packageNative = false;
  let bootstrap = false;
  let peer = false;

  const smoke = () => {
    container = "smoke";
  };

  const config = () => {
    if (container === "none") container = "config";
  };

  const full = () => {
    tests = true;
    packageCheck = true;
    packageNative = true;
    smoke();
    smokeTui = true;
    smokeCore = true;
    smokeCross = true;
    peer = true;
  };

  const all = () => {
    format = true;
    full();
    bootstrap = true;
  };

  for (const path of paths) {
    if (!path || allowedChange(path)) continue;

    if (
      path !== "CHANGELOG.md" &&
      path !== "package-lock.json" &&
      /\.(?:[cm]?[jt]sx?|json|ya?ml|md|css|html)$/u.test(path)
    )
      format = true;

    if (
      path === "AGENTS.md" ||
      path === "CONTRIBUTING.md" ||
      path === "CONTRIBUTORS.md" ||
      path === ".oxfmtrc.json" ||
      path === "renovate.json" ||
      path === "release-please-config.json" ||
      path === ".release-please-manifest.json" ||
      path === ".github/pull_request_template.md" ||
      path.startsWith(".github/ISSUE_TEMPLATE/") ||
      path.startsWith(".agents/") ||
      /^\.pi\/(?:agents|prompts)\/[a-zA-Z0-9_-]+\.md$/u.test(path)
    ) {
      continue;
    }

    if (path === ".gitignore") {
      format = true;
      packageCheck = true;
      continue;
    }

    if (
      path === "README.md" ||
      path === "CHANGELOG.md" ||
      path === "LICENSE" ||
      path.startsWith("docs/") ||
      path.startsWith("skills/")
    ) {
      packageCheck = true;
      continue;
    }

    if (path === "extension/support.ts" || /^(?:extension|bin)\/.*\.test\.ts$/u.test(path)) {
      tests = true;
      continue;
    }

    // Proven exclusive: see PR body inventory. The Rust observer is consumed
    // only as the packaged Core helper; retain container/peer from full().
    if (path.startsWith("extension/native/herdr-core-observer/")) {
      tests = true;
      packageCheck = true;
      packageNative = true;
      smoke();
      smokeCore = true;
      smokeCross = true;
      peer = true;
      continue;
    }

    if (path.startsWith("extension/")) {
      full();
      continue;
    }

    if (path === "install.ps1" || path === "scripts/docker-setup.ps1") {
      tests = true;
      bootstrap = true;
      continue;
    }

    if (path === "scripts/docker-setup.sh") {
      tests = true;
      smoke();
      continue;
    }

    if (path === "scripts/docker-setup.test.sh") {
      tests = true;
      config();
      continue;
    }

    if (path === "scripts/docker-setup.test.ps1") {
      tests = true;
      bootstrap = true;
      continue;
    }

    if (
      path === "install.sh" ||
      path === "scripts/setup-hooks.mjs" ||
      path.startsWith(".githooks/")
    ) {
      tests = true;
      continue;
    }

    if (path === "package.json") {
      full();
      bootstrap = true;
      continue;
    }

    if (path === "package-lock.json") {
      full();
      continue;
    }

    if (/^scripts\/.*\.test\.mjs$/u.test(path)) {
      tests = true;
      continue;
    }

    if (path.startsWith("scripts/peer-federation-")) {
      tests = true;
      peer = true;
      continue;
    }

    if (
      path === "scripts/check.mjs" ||
      path === "scripts/check.d.mts" ||
      path === "scripts/check-progress.mjs" ||
      path === "scripts/check-hang.mjs" ||
      path === "scripts/test-env.mjs"
    ) {
      tests = true;
      continue;
    }

    if (
      path === "scripts/update-vendored-skills.mjs" ||
      path === "scripts/verify-vendored-skills-branch.mjs" ||
      path === ".github/workflows/gh-skill-drift.yml"
    ) {
      tests = true;
      continue;
    }

    if (path === "scripts/smoke.mjs" || path === "scripts/smoke-faux.mjs") {
      smoke();
      tests = true;
      smokeTui = true;
      smokeCore = true;
      smokeCross = true;
      packageCheck = true;
      packageNative = true;
      if (path === "scripts/smoke-faux.mjs") peer = true;
      continue;
    }

    if (path === "scripts/tool-policy-diagnostic.mjs") continue;

    if (path === "scripts/build.mjs") {
      packageCheck = true;
      packageNative = true;
      smoke();
      smokeTui = true;
      smokeCore = true;
      smokeCross = true;
      peer = true;
      continue;
    }

    if (
      path === ".github/workflows/release.yml" ||
      path === ".github/workflows/preview.yml" ||
      path === ".github/workflows/npm-prepare.yml" ||
      path === "scripts/package-observers.mjs"
    ) {
      if (path === "scripts/package-observers.mjs") smoke();
      tests = true;
      packageCheck = true;
      packageNative = true;
      continue;
    }

    if (path === "scripts/package-audit.mjs") {
      smoke();
      packageCheck = true;
      peer = true;
      continue;
    }

    if (path === "docker/pi-herdsman-peer.test.mjs") {
      tests = true;
      continue;
    }

    if (path === "Dockerfile" || path === ".dockerignore" || path.startsWith("docker/")) {
      if (path === "docker/pi-herdsman-peer" || path === "docker/herdsman-package.cjs")
        tests = true;
      smoke();
      peer = true;
      continue;
    }

    if (path === "scripts/container-smoke.sh" || path === "scripts/container-core-smoke.sh") {
      smoke();
      continue;
    }

    if (path === "compose.yaml") {
      smoke();
      continue;
    }

    if (
      path === "compose.tailscale.yaml" ||
      path === "compose.bind-mount.yaml" ||
      path === "compose.designer.yaml" ||
      path === "compose.designer-lan.yaml"
    ) {
      config();
      continue;
    }

    if (path === ".github/workflows/validate.yml" || path === "scripts/ci-scope.mjs") {
      all();
      continue;
    }

    // ponytail: unknown paths fail toward more validation; narrow only when repeated CI cost proves useful.
    all();
  }

  return {
    format,
    tests,
    package: packageCheck,
    container,
    smoke_tui: smokeTui,
    smoke_core: smokeCore,
    smoke_cross: smokeCross,
    package_native: packageNative,
    bootstrap,
    peer,
  };
}

// Only the two demonstrated development-tool families are eligible. Compare
// all remaining manifest and lockfile metadata, not dependency names alone.
function toolingMetadata(manifest, lock) {
  const normalized = structuredClone({ manifest, lock });
  const { manifest: pkg, lock: pinned } = normalized;
  if (pinned.lockfileVersion !== 3 || !pinned.packages?.[""])
    throw new Error("Unsupported lockfile");
  const tools = ["oxfmt", "oxlint"];
  const family = (name) =>
    tools.find((tool) => name === tool || name.startsWith("@" + tool + "/binding-"));
  for (const tool of tools) {
    const version = pkg.devDependencies?.[tool];
    if (
      typeof version !== "string" ||
      !/^\d+\.\d+\.\d+$/u.test(version) ||
      pinned.packages[""].devDependencies?.[tool] !== version ||
      pinned.packages["node_modules/" + tool]?.version !== version
    )
      throw new Error("Unexpected tooling metadata");
    delete pkg.devDependencies[tool];
    delete pinned.packages[""].devDependencies[tool];
  }
  for (const [path, entry] of Object.entries(pinned.packages)) {
    const name = path.replace(/^node_modules\//u, "");
    const tool = family(name);
    if (!tool || path !== "node_modules/" + name) {
      for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"])
        if (Object.keys(entry[kind] ?? {}).some(family))
          throw new Error("Tool has an unrelated consumer");
      continue;
    }
    const version = entry.version;
    if (
      entry.dev !== true ||
      entry.link ||
      entry.hasInstallScript ||
      version !== manifest.devDependencies[tool] ||
      entry.resolved !==
        `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz` ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity ?? "")
    )
      throw new Error("Unexpected tooling package");
    for (const [dependency, value] of Object.entries(entry.optionalDependencies ?? {})) {
      if (family(dependency) !== tool || value !== version)
        throw new Error("Unexpected tooling binding");
      entry.optionalDependencies[dependency] = "<version>";
    }
    delete entry.version;
    delete entry.resolved;
    delete entry.integrity;
  }
  return normalized;
}

function toolingOnly(before, after) {
  try {
    return (
      !isDeepStrictEqual(before.manifest.devDependencies, after.manifest.devDependencies) &&
      isDeepStrictEqual(
        toolingMetadata(before.manifest, before.lock),
        toolingMetadata(after.manifest, after.lock),
      ) &&
      Object.entries(before.lock.packages).every(([path, entry]) => {
        const next = after.lock.packages[path];
        return isDeepStrictEqual(entry, next) || entry.version !== next?.version || path === "";
      })
    );
  } catch {
    return false;
  }
}

function releaseMetadata({ manifest, lock, release, changelog }) {
  const { version, ...pkg } = manifest;
  if (
    typeof version !== "string" ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(version) ||
    lock.lockfileVersion !== 3 ||
    lock.version !== version ||
    lock.packages?.[""]?.version !== version ||
    release["."] !== version ||
    !changelog.startsWith("# Changelog\n\n## [" + version + "](")
  )
    throw new Error("Inconsistent release metadata");
  const pinned = structuredClone(lock);
  const versions = { ...release };
  delete pinned.version;
  delete pinned.packages[""].version;
  delete versions["."];
  return { version, rest: { pkg, pinned, versions } };
}

function releaseOnly(before, after) {
  try {
    const previous = releaseMetadata(before);
    const next = releaseMetadata(after);
    const from = previous.version.split(".").map(Number);
    const to = next.version.split(".").map(Number);
    const difference = to.findIndex((part, index) => part !== from[index]);
    return (
      [...from, ...to].every(Number.isSafeInteger) &&
      difference !== -1 &&
      to[difference] > from[difference] &&
      isDeepStrictEqual(previous.rest, next.rest)
    );
  } catch {
    return false;
  }
}

function ordinaryChange({ oldMode, newMode }) {
  return [oldMode, newMode].every((mode) => mode === "100644" || mode === "000000");
}

function regularChange(change) {
  return (
    ordinaryChange(change) ||
    [change.oldMode, change.newMode].every((mode) => mode === "100755" || mode === "000000")
  );
}

const vendoredTests = new Set([
  "scripts/update-vendored-skills.mjs",
  "scripts/update-vendored-skills.test.mjs",
  "scripts/verify-vendored-skills-branch.mjs",
  "scripts/verify-vendored-skills-branch.test.mjs",
  ".github/workflows/gh-skill-drift.yml",
]);

function classifyCandidate(changes, metadata = "none") {
  const paths = changes.map(({ path }) => path);
  for (const change of changes)
    if (allowedChange(change.path) && !ordinaryChange(change))
      throw new Error("Unsafe vendored snapshot entry: " + change.path);
  const remaining = [
    ...paths.filter(
      (path) => metadata === "none" || !["package.json", "package-lock.json"].includes(path),
    ),
    ...(changes.every(regularChange) ? [] : ["__unknown__"]),
  ];
  const scope = classify(remaining);
  const testPaths = remaining.filter((path) => classify([path]).tests);
  let testScope = scope.tests ? "full" : "none";
  if (testPaths.length && testPaths.every((path) => vendoredTests.has(path)))
    testScope = "vendored";
  if (metadata !== "none") scope.format = true;
  if (metadata === "release") {
    scope.tests = true;
    scope.package = true;
    scope.package_native = true;
    // The version is also an input to the container's installed seed.
    scope.container = "smoke";
    testScope = testScope === "none" ? "release" : "full";
  }
  const contentOnly = (path) =>
    allowedChange(path) ||
    /^(?:AGENTS|CONTRIBUTING|CONTRIBUTORS|CHANGELOG|README)\.md$/u.test(path) ||
    /^(?:docs|skills|\.agents|\.pi\/agents|\.pi\/prompts)\/.*\.md$/u.test(path) ||
    /^\.github\/(?:pull_request_template\.md|ISSUE_TEMPLATE\/[a-zA-Z0-9_-]+\.yml)$/u.test(path) ||
    /^docs\/.*\.(?:png|jpe?g|webp|svg|gif)$/u.test(path) ||
    [
      "LICENSE",
      ".oxfmtrc.json",
      "renovate.json",
      "release-please-config.json",
      ".release-please-manifest.json",
    ].includes(path);
  return {
    ...scope,
    snapshot: paths.some(
      (path) =>
        allowedChange(path) ||
        /^vendor\/(?:github-cli|gh-stack)\/references(?:\/|$)/u.test(path) ||
        path === "scripts/update-vendored-skills.mjs",
    ),
    test_scope: testScope,
    quality:
      scope.tests || !changes.every((change) => ordinaryChange(change) && contentOnly(change.path)),
  };
}

function gitChanges(base, candidate) {
  const raw = execFileSync(
    "git",
    ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", base, candidate, "--"],
    { encoding: "utf8" },
  ).split("\0");
  if (raw.pop() !== "" || raw.length % 2 !== 0) throw new Error("Invalid Git diff");
  const changes = [];
  for (let index = 0; index < raw.length; index += 2) {
    const match = /^:(\d{6}) (\d{6}) [a-f0-9]{40} [a-f0-9]{40} [ADMT]$/u.exec(raw[index]);
    if (!match || !raw[index + 1]) throw new Error("Invalid Git diff entry");
    changes.push({ oldMode: match[1], newMode: match[2], path: raw[index + 1] });
  }
  const changedOrdinary = (path) =>
    changes.some((change) => change.path === path && ordinaryChange(change));
  const read = (revision, path) =>
    execFileSync("git", ["show", revision + ":" + path], { encoding: "utf8" });
  const metadata = (revision) => ({
    manifest: JSON.parse(read(revision, "package.json")),
    lock: JSON.parse(read(revision, "package-lock.json")),
  });
  let kind = "none";
  if (["package.json", "package-lock.json"].every(changedOrdinary)) {
    try {
      const before = metadata(base);
      const after = metadata(candidate);
      if (toolingOnly(before, after)) kind = "tooling";
      else if ([".release-please-manifest.json", "CHANGELOG.md"].every(changedOrdinary)) {
        const release = (revision, value) => ({
          ...value,
          release: JSON.parse(read(revision, ".release-please-manifest.json")),
          changelog: read(revision, "CHANGELOG.md"),
        });
        if (releaseOnly(release(base, before), release(candidate, after))) kind = "release";
      }
    } catch {
      // Unrecognized metadata must retain full validation.
    }
  }
  return classifyCandidate(changes, kind);
}

if (process.argv[2] === "--self-test") {
  assert.deepEqual(classify(["docs/guides/container-deployment.md"]), {
    format: true,
    tests: false,
    package: true,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify([".github/ISSUE_TEMPLATE/01-bug.yml"]), {
    format: true,
    tests: false,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["extension/core.test.ts"]), {
    format: true,
    tests: true,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["extension/support.ts"]), classify(["extension/core.test.ts"]));

  assert.deepEqual(classify(["extension/index.ts"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: true,
  });

  assert.deepEqual(
    classify(["extension/support.ts", "extension/index.ts"]),
    classify(["extension/index.ts"]),
  );
  assert.deepEqual(
    classify(["extension/index.ts", "extension/support.ts"]),
    classify(["extension/index.ts"]),
  );

  assert.deepEqual(classify(["compose.yaml"]), {
    format: true,
    tests: false,
    package: false,
    container: "smoke",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  for (const path of [
    "compose.tailscale.yaml",
    "compose.bind-mount.yaml",
    "compose.designer.yaml",
    "compose.designer-lan.yaml",
  ]) {
    assert.deepEqual(classify([path]), {
      format: true,
      tests: false,
      package: false,
      container: "config",
      smoke_tui: false,
      smoke_core: false,
      smoke_cross: false,
      package_native: false,
      bootstrap: false,
      peer: false,
    });
  }

  assert.deepEqual(classify([".github/workflows/release.yml"]), {
    format: true,
    tests: true,
    package: true,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: true,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["docs/README.md", "extension/config.test.ts"]), {
    format: true,
    tests: true,
    package: true,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["some-new-runtime-surface/file"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: true,
    peer: true,
  });

  for (const path of [
    "vendor/github-cli/SKILL.md",
    "vendor/github-cli/source.json",
    "vendor/github-cli/references/search.md",
    "vendor/github-cli/references/nested/example.md",
    "vendor/gh-stack/SKILL.md",
    "vendor/gh-stack/source.json",
    "vendor/gh-stack/references/commands.md",
    "vendor/gh-stack/references/nested/example.md",
  ]) {
    const entry = { path, oldMode: "100644", newMode: "100644" };
    assert.deepEqual(classifyCandidate([entry]), {
      format: false,
      tests: false,
      package: false,
      container: "none",
      smoke_tui: false,
      smoke_core: false,
      smoke_cross: false,
      package_native: false,
      bootstrap: false,
      peer: false,
      snapshot: true,
      test_scope: "none",
      quality: false,
    });
    assert.throws(() => classifyCandidate([{ ...entry, newMode: "120000" }]), /Unsafe/u);
    assert.throws(() => classifyCandidate([{ ...entry, newMode: "100755" }]), /Unsafe/u);
    assert.equal(classifyCandidate([entry, { ...entry, path: "extension/index.ts" }]).tests, true);
  }

  assert.deepEqual(classify(["vendor/gh-stack/scripts/update.mjs"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: true,
    peer: true,
  });

  assert.deepEqual(classify(["vendor/github-cli/tool.sh"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: true,
    peer: true,
  });

  assert.deepEqual(classify(["vendor/gh-stack/references/unmanaged file.md"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: true,
    peer: true,
  });

  assert.deepEqual(classify(["scripts/build.mjs"]), {
    format: true,
    tests: false,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: true,
  });

  assert.deepEqual(classify(["scripts/smoke.mjs"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["Dockerfile"]), {
    format: false,
    tests: false,
    package: false,
    container: "smoke",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: true,
  });

  assert.deepEqual(classify(["extension/core.test.ts", "docs/README.md"]), {
    format: true,
    tests: true,
    package: true,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["install.ps1"]), {
    format: false,
    tests: true,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: true,
    peer: false,
  });

  assert.deepEqual(classify(["scripts/docker-setup.sh"]), {
    format: false,
    tests: true,
    package: false,
    container: "smoke",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["scripts/docker-setup.ps1"]), {
    format: false,
    tests: true,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: true,
    peer: false,
  });

  assert.deepEqual(classify(["scripts/docker-setup.test.sh"]), {
    format: false,
    tests: true,
    package: false,
    container: "config",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  assert.deepEqual(classify(["scripts/docker-setup.test.ps1"]), {
    format: false,
    tests: true,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: true,
    peer: false,
  });

  assert.deepEqual(classify(["scripts/peer-federation-result.test.mjs"]), {
    format: true,
    tests: true,
    package: false,
    container: "none",
    smoke_tui: false,
    smoke_core: false,
    smoke_cross: false,
    package_native: false,
    bootstrap: false,
    peer: false,
  });

  const expectOnly = (path, selected = {}) =>
    assert.deepEqual(classify([path]), {
      format: false,
      tests: false,
      package: false,
      container: "none",
      smoke_tui: false,
      smoke_core: false,
      smoke_cross: false,
      package_native: false,
      bootstrap: false,
      peer: false,
      ...selected,
    });

  for (const path of [
    "AGENTS.md",
    "CONTRIBUTING.md",
    "CONTRIBUTORS.md",
    ".agents/skills/testing/SKILL.md",
    ".github/pull_request_template.md",
    ".github/ISSUE_TEMPLATE/01-bug.yml",
    ".oxfmtrc.json",
    "renovate.json",
    "release-please-config.json",
    ".release-please-manifest.json",
    "scripts/tool-policy-diagnostic.mjs",
  ])
    expectOnly(path, { format: true });

  expectOnly("CHANGELOG.md", { package: true });
  expectOnly("package-lock.json", {
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    peer: true,
  });
  assert.deepEqual(classify(["extension/core.test.ts", "package-lock.json"]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: true,
  });
  expectOnly(".gitignore", { format: true, package: true });
  expectOnly("LICENSE", { package: true });
  expectOnly("docs/assets/thumbnail.webp", { package: true });
  expectOnly("skills/agent-definitions/SKILL.md", {
    format: true,
    package: true,
  });
  expectOnly("docker/AGENTS.md", {
    format: true,
    container: "smoke",
    peer: true,
  });
  expectOnly("docker/pi-herdsman-peer", {
    tests: true,
    container: "smoke",
    peer: true,
  });
  expectOnly("docker/herdsman-package.cjs", {
    format: true,
    tests: true,
    container: "smoke",
    peer: true,
  });
  expectOnly("docker/pi-herdsman-peer.test.mjs", { format: true, tests: true });
  expectOnly("install.sh", { tests: true });
  expectOnly(".githooks/post-checkout", { tests: true });
  for (const path of [
    "scripts/check.mjs",
    "scripts/check.d.mts",
    "scripts/check-progress.mjs",
    "scripts/worktree-hook.test.mjs",
  ])
    expectOnly(path, { format: true, tests: true });
  for (const path of [".github/workflows/preview.yml", ".github/workflows/npm-prepare.yml"])
    expectOnly(path, { format: true, tests: true, package: true, package_native: true });
  expectOnly("scripts/container-core-smoke.sh", { container: "smoke" });
  expectOnly("scripts/package-audit.mjs", {
    format: true,
    package: true,
    peer: true,
    container: "smoke",
  });
  expectOnly("scripts/package-observers.mjs", {
    format: true,
    tests: true,
    package: true,
    package_native: true,
    container: "smoke",
  });
  expectOnly("scripts/smoke-faux.mjs", {
    container: "smoke",
    package: true,
    format: true,
    tests: true,
    smoke_tui: true,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    peer: true,
  });

  const ordinary = (path) => ({ path, oldMode: "100644", newMode: "100644" });
  assert.equal(classifyCandidate([ordinary("CONTRIBUTORS.md")]).quality, false);
  assert.equal(classifyCandidate([ordinary("extension/index.ts")]).quality, true);
  assert.equal(classifyCandidate([ordinary("unknown.md")]).tests, true);
  assert.equal(classifyCandidate([ordinary(".pi/agents/unknown/nested.md")]).quality, true);
  assert.equal(classifyCandidate([ordinary("docs/assets/thumbnail.webp")]).quality, false);
  assert.equal(
    classifyCandidate([ordinary("vendor/github-cli/references/unsafe.sh")]).snapshot,
    true,
  );
  assert.equal(classifyCandidate([ordinary(".pi/agents/ship.md")]).tests, false);
  assert.equal(classifyCandidate([ordinary(".pi/settings.json")]).tests, true);
  const metadata = (version) => {
    const devDependencies = { oxfmt: version, oxlint: version };
    const entry = (name) => ({
      dev: true,
      version,
      resolved: "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz",
      integrity: "sha512-" + "A".repeat(86) + "==",
    });
    return {
      manifest: { devDependencies: { ...devDependencies } },
      lock: {
        lockfileVersion: 3,
        packages: {
          "": { devDependencies: { ...devDependencies } },
          "node_modules/oxfmt": entry("oxfmt"),
          "node_modules/oxlint": entry("oxlint"),
        },
      },
    };
  };
  const before = metadata("1.0.0");
  const after = metadata("1.0.1");
  assert.equal(toolingOnly(before, after), true);
  const manifests = [ordinary("package.json"), ordinary("package-lock.json")];
  assert.equal(classifyCandidate(manifests, "tooling").tests, false);
  assert.equal(
    classifyCandidate([...manifests, ordinary("extension/index.ts")], "tooling").test_scope,
    "full",
  );
  assert.equal(
    classifyCandidate([ordinary("scripts/update-vendored-skills.mjs")]).test_scope,
    "vendored",
  );
  assert.equal(
    classifyCandidate([
      ordinary("scripts/update-vendored-skills.mjs"),
      ordinary("extension/index.ts"),
    ]).test_scope,
    "full",
  );
  assert.equal(
    classifyCandidate([
      { path: "scripts/container-smoke.sh", oldMode: "100755", newMode: "100755" },
    ]).tests,
    false,
  );
  const release = (version) => ({
    manifest: { version, name: "pi-herdsman" },
    lock: { lockfileVersion: 3, version, packages: { "": { version } } },
    release: { ".": version },
    changelog: "# Changelog\n\n## [" + version + "](https://example.invalid)\n",
  });
  assert.equal(releaseOnly(release("1.0.0"), release("1.0.1")), true);
  assert.equal(releaseOnly(release("1.0.1"), release("1.0.0")), false);
  assert.equal(
    releaseOnly(release("1.0.0"), { ...release("1.0.1"), release: { ".": "1.0.0" } }),
    false,
  );
  const changedRelease = release("1.0.1");
  changedRelease.lock.packages.new = {};
  assert.equal(releaseOnly(release("1.0.0"), changedRelease), false);
  assert.equal(classifyCandidate(manifests, "release").test_scope, "release");
  assert.equal(classifyCandidate(manifests, "release").container, "smoke");
  assert.equal(classifyCandidate(manifests, "release").peer, false);
  assert.equal(
    classifyCandidate([...manifests, ordinary("extension/index.ts")], "release").test_scope,
    "full",
  );
  after.manifest.scripts = { build: "changed" };
  assert.equal(toolingOnly(before, after), false);
  delete after.manifest.scripts;
  after.lock.packages["node_modules/oxfmt"].hasInstallScript = true;
  assert.equal(toolingOnly(before, after), false);
  // Impact-driven cases: actual native-observer path is the only proven
  // exclusive classification; TS core/tui paths remain shared fallback.
  const nativeObserver = "extension/native/herdr-core-observer/src/main.rs";
  assert.deepEqual(classify([nativeObserver]), {
    format: false,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: false,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: true,
  });
  expectOnly("README.md", { format: true, package: true });
  assert.deepEqual(classify(["README.md", nativeObserver]), {
    format: true,
    tests: true,
    package: true,
    container: "smoke",
    smoke_tui: false,
    smoke_core: true,
    smoke_cross: true,
    package_native: true,
    bootstrap: false,
    peer: true,
  });
  assert.deepEqual(
    classify([nativeObserver, "extension/index.ts"]),
    classify(["extension/index.ts"]),
  );
  const unknownScope = classify(["some-new-runtime-surface/file"]);
  const sharedScope = classify(["extension/index.ts"]);
  assert.equal(unknownScope.bootstrap, true);
  assert.deepEqual({ ...unknownScope, bootstrap: false }, sharedScope);
  assert.equal(classifyCandidate(manifests, "release").package_native, true);
  assert.equal(classifyCandidate(manifests, "release").smoke_tui, false);
  process.exit(0);
}

if (process.argv[2] !== "--git" || process.argv.length !== 5)
  throw new Error("Expected --git BASE CANDIDATE");
const scope = gitChanges(process.argv[3], process.argv[4]);

for (const [name, value] of Object.entries(scope)) {
  console.log(`${name}=${value}`);
}

console.log(`node_version=${nodeTarget.version}`);
