import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

const workflow = readFileSync(resolve(".github/workflows/release.yml"), "utf8").replaceAll(
  "\r\n",
  "\n",
);
const previewWorkflow = readFileSync(resolve(".github/workflows/preview.yml"), "utf8").replaceAll(
  "\r\n",
  "\n",
);

test("native package preparation requires installed acceptance before publication", () => {
  const preparation = readFileSync(resolve(".github/workflows/npm-prepare.yml"), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  for (const caller of [workflow, previewWorkflow]) {
    assert.ok(caller.includes("uses: ./.github/workflows/npm-prepare.yml"));
  }
  assert.ok(previewWorkflow.includes("needs.prepare-native.result == 'success'"));
  assert.ok(preparation.includes("package-installed:\n    needs: pack"));
  assert.ok(preparation.includes("INTEGRITY: ${{ needs.pack.outputs.integrity }}"));
  assert.ok(preparation.includes('test "${{ needs.package-installed.result }}" = success'));
  assert.doesNotMatch(preparation, /continue-on-error|id-token: write/);
});

test("release publication recovers with exact identity and independent publishers", () => {
  const [resolve, npm, container, manifest] = workflow.split(/^  (?:npm|container|manifest):\n/m);
  assert.match(resolve, /group: release\n  cancel-in-progress: false\n  queue: max/);
  assert.match(resolve, /googleapis\/release-please-action@/);
  assert.match(resolve, /workflow_dispatch:[\s\S]*tag:[\s\S]*required:\s*true/);
  assert.match(resolve, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(
    resolve,
    /- id: target\n\s+if: \$\{\{ !cancelled\(\) && steps\.source\.outcome == 'success' \}\}/,
  );
  assert.match(resolve, /sha: \$\{\{ steps\.target\.outputs\.sha \}\}/);
  assert.match(resolve, /releases\/tags\/\$TAG/);
  assert.match(resolve, /HTTP 404/);
  assert.match(resolve, /published_at != null/);
  assert.match(resolve, /TAG_SHA.*GITHUB_SHA/);
  assert.match(resolve, /git checkout --detach "\$TAG_SHA"/);
  assert.match(resolve, /test "v\$VERSION" = "\$TAG"/);
  assert.match(resolve, /echo "sha=\$TAG_SHA"/);
  assert.doesNotMatch(resolve, /releases\/latest/);
  assert.doesNotMatch(workflow, /continue-on-error|setup-qemu|always\(\)/);

  assert.match(
    container,
    /^    needs: resolve\n    if: \$\{\{ !cancelled\(\) && needs\.resolve\.outputs\.publish == 'true' \}\}/,
  );
  assert.ok(
    npm.startsWith(`    needs: [resolve, prepare-npm]
    if: >-
      !cancelled() && needs.resolve.result == 'success' && needs.resolve.outputs.publish == 'true' &&
      (needs.resolve.outputs.native == 'false' ||
       (needs.resolve.outputs.native == 'true' && needs.prepare-npm.result == 'success'))
`),
  );
  for (const publisher of [npm, container]) {
    assert.match(
      publisher,
      /ref: \$\{\{ needs\.resolve\.outputs\.sha \}\}\n +persist-credentials: false/,
    );
    assert.match(publisher, /test "\$\(git rev-parse HEAD\)" = "\$SHA"/);
  }
  assert.match(npm, /id-token: write/);
  assert.doesNotMatch(npm, /packages: write|release:check|--dry-run/);
  assert.match(container, /fail-fast: false/);
  assert.match(
    container,
    /arch: amd64\n +runner: ubuntu-26\.04\n[^\n]*arch: arm64\n +runner: ubuntu-26\.04-arm\n    runs-on: \$\{\{ matrix\.runner \}\}/,
  );
  assert.match(container, /amd64:x86_64\|arm64:aarch64/);
  assert.match(container, /platforms: linux\/\$\{\{ matrix\.arch \}\}/);
  assert.match(container, /push-by-digest=true,name-canonical=true,push=true/);
  assert.match(container, /provenance: mode=max\n +pull: true\n +no-cache-filters: system/);
  assert.match(
    container,
    /cache-to: type=gha,scope=release-\$\{\{ matrix\.arch \}\},mode=max,ignore-error=true/,
  );
  assert.match(container, /name: release-digest-\$\{\{ matrix\.arch \}\}/);
  assert.match(container, /DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}/);
  assert.match(container, /if-no-files-found: error\n +overwrite: true/);
  assert.doesNotMatch(container, /id-token: write|^ +tags:|run_attempt/m);
  assert.match(
    manifest,
    /^    needs: \[resolve, container\]\n    if: \$\{\{ !cancelled\(\) && needs\.resolve\.outputs\.publish == 'true' && needs\.container\.result == 'success' \}\}/,
  );
  for (const arch of ["amd64", "arm64"]) {
    assert.ok(manifest.includes("name: release-digest-" + arch));
  }
  assert.match(
    manifest,
    /imagetools create --dry-run[^\n]+\| verify_descriptors[\s\S]*releases\/latest[\s\S]*imagetools create "\$/,
  );
  assert.doesNotMatch(manifest, /checkout|id-token: write/);
});

function releaseStepShell(name: string): string {
  const step = workflow.split("      - name: " + name + "\n")[1]?.split(/^      - |^  \w+:/m)[0];
  assert.ok(step?.includes("        run: |\n"));
  return step.split("        run: |\n")[1].replace(/^ {10}/gm, "");
}

// The Bash mocks use Linux filesystem and executable lookup semantics, like the Ubuntu release jobs.
const ubuntuReleaseShell = { skip: process.platform !== "linux" };

test(
  "npm reconciles exact artifacts without republishing or promoting historical releases",
  ubuntuReleaseShell,
  () => {
    const script = releaseStepShell("Reconcile npm release");
    const dir = mkdtempSync(resolve(tmpdir(), "release-npm-test-"));
    const log = resolve(dir, "npm.log");
    const sha = "a".repeat(40);
    const sri = "sha512-" + "A".repeat(86) + "==";
    const version = "0.58.1";
    const name = "pi-herdsman";
    const record = { name, version, gitHead: sha, dist: { integrity: sri } };
    try {
      for (const [command, body] of Object.entries({
        gh: 'if grep -q "^publish " "$NPM_LOG"; then printf "%s\n" "${AFTER_PUBLISH_LATEST:-$GITHUB_LATEST}"; else printf "%s\n" "$GITHUB_LATEST"; fi',
        curl: 'printf "%s\n" "$DIST_TAGS"',
        npm: [
          'echo "$*" >> "$NPM_LOG"',
          'case "$1:$2:$3" in',
          '  view:pi-herdsman:versions) printf "%s\n" "$VERSIONS"; exit "$VERSIONS_STATUS" ;;',
          '  view:pi-herdsman@*:* ) printf "%s\n" "$METADATA"; exit "$METADATA_STATUS" ;;',
          '  pack:*) touch "$RUNNER_TEMP/pi-herdsman-0.58.1.tgz"; printf "%s\n" "$PACK" ;;',
          '  publish:*) echo "publish rejected" >&2; exit 23 ;;',
          "esac",
        ].join("\n"),
      })) {
        writeFileSync(resolve(dir, command), "#!/bin/bash\n" + body + "\n", { mode: 0o755 });
      }

      const run = (overrides: Record<string, string>, status: number, expected: RegExp[]) => {
        writeFileSync(log, "");
        const result = spawnSync("bash", ["-c", script], {
          env: {
            ...process.env,
            PATH: dir + ":" + process.env.PATH,
            RUNNER_TEMP: dir,
            NPM_LOG: log,
            GITHUB_REPOSITORY: "example/pi-herdsman",
            VERSION: version,
            TAG: "v" + version,
            SHA: sha,
            GITHUB_LATEST: "v" + version,
            DIST_TAGS: '{"latest":"0.58.0"}',
            VERSIONS: JSON.stringify([version]),
            VERSIONS_STATUS: "0",
            METADATA: JSON.stringify(record),
            METADATA_STATUS: "0",
            PACK: JSON.stringify([
              { name, version, filename: name + "-" + version + ".tgz", integrity: sri },
            ]),
            ...overrides,
          },
          encoding: "utf8",
        });
        assert.equal(result.status, status, result.stderr);
        const calls = readFileSync(log, "utf8").trim().split("\n");
        assert.equal(calls.length, expected.length, calls.join("\n"));
        expected.forEach((pattern, i) => assert.match(calls[i], pattern));
        if (status === 23) assert.match(result.stderr, /publish rejected/);
      };
      const versions = /^view pi-herdsman versions --json --prefer-online --registry /;
      const metadata = /^view pi-herdsman@0\.58\.1 --json --prefer-online --registry /;
      const retag = /^dist-tag add pi-herdsman@0\.58\.1 latest --registry /;
      const pack = /^pack --ignore-scripts --json --pack-destination /;
      const prepared = [versions, /^ci$/, /^run validate$/, pack];
      const published = [
        ...prepared,
        /^publish .*\.tgz --ignore-scripts --tag latest --registry /,
        metadata,
      ];

      run({}, 0, [versions, metadata, retag]);
      run({ DIST_TAGS: '{"latest":"0.58.1"}' }, 0, [versions, metadata]);
      run({ GITHUB_LATEST: "v0.59.0" }, 0, [versions, metadata]);
      run({ VERSIONS: '"0.58.0"', GITHUB_LATEST: "v0.59.0" }, 0, [
        ...prepared,
        /^publish .* --tag backfill --registry /,
        metadata,
      ]);
      run({ VERSIONS: "[]" }, 0, [...published, retag]);
      run({ VERSIONS: "[]", AFTER_PUBLISH_LATEST: "v0.59.0" }, 0, published);
      run({ GITHUB_LATEST: "v0x58x1" }, 1, [versions, metadata]);
      run({ DIST_TAGS: '{"latest":null}' }, 5, [versions, metadata]);
      run({ VERSIONS: "[]", METADATA_STATUS: "1" }, 23, published);
      run({ VERSIONS: "[]", METADATA: "{}" }, 23, published);
      run(
        {
          VERSIONS: "[]",
          METADATA: JSON.stringify({ ...record, dist: { integrity: sri.replace("-A", "-B") } }),
        },
        23,
        published,
      );
      for (const gitHead of [null, "", "b".repeat(40)]) {
        const conflicting = JSON.stringify({ ...record, gitHead });
        run({ METADATA: conflicting }, 5, [versions, metadata]);
        run({ VERSIONS: "[]", METADATA: conflicting }, 23, published);
      }
      const nativeBytes = "native candidate";
      const nativeIntegrity = "sha512-" + createHash("sha512").update(nativeBytes).digest("base64");
      mkdirSync(resolve(dir, "npm-package"));
      writeFileSync(resolve(dir, "npm-package", name + "-" + version + ".tgz"), nativeBytes);
      const native = {
        NATIVE: "true",
        PREPARED_INTEGRITY: nativeIntegrity,
        METADATA: JSON.stringify({
          ...record,
          gitHead: undefined,
          dist: { integrity: nativeIntegrity },
        }),
      };
      run(native, 0, [versions, metadata, retag]);
      run({ ...native, VERSIONS: "[]" }, 0, [
        versions,
        /^publish .*npm-package.* --tag latest --registry /,
        metadata,
        retag,
      ]);
      run({ ...native, VERSIONS: "[]", PREPARED_INTEGRITY: sri }, 1, [versions]);
      run({ VERSIONS: "[null]" }, 5, [versions]);
      run({ VERSIONS_STATUS: "1" }, 1, [versions]);
      run({ METADATA: JSON.stringify({ ...record, gitHead: undefined }) }, 0, [
        versions,
        metadata,
        /^ci$/,
        /^run build$/,
        /^run package:audit$/,
        pack,
        retag,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "manifest publishes only the historical version tag and rejects invalid assemblies",
  ubuntuReleaseShell,
  () => {
    const script = releaseStepShell("Publish and verify container index");
    const dir = mkdtempSync(resolve(tmpdir(), "release-manifest-test-"));
    const log = resolve(dir, "create.log");
    const image = "ghcr.io/example/pi-herdsman";
    const sha = "a".repeat(40);
    const digest = (id: string) => "sha256:" + id.repeat(64);
    const index = digest("7");
    const ref = (id: string) => image + "@" + digest(id);
    const job = (name: string, body: string) =>
      writeFileSync(resolve(dir, name), "#!/bin/bash\n" + body + "\n", { mode: 0o755 });
    const json = (file: string, value: unknown) =>
      writeFileSync(resolve(dir, file), JSON.stringify(value));
    try {
      job("gh", "echo v0.59.0");
      job(
        "docker",
        [
          'case "$3:$4" in',
          '  create:*) echo "$*" >> "$CREATE_LOG"; if [ "$4" = --dry-run ]; then cat "$RUNNER_TEMP/dry"; fi ;;',
          '  inspect:--raw) cat "$RUNNER_TEMP/${5##*@}" ;;',
          '  inspect:--format) echo "$INDEX" ;;',
          "  *) exit 99 ;;",
          "esac",
        ].join("\n"),
      );
      const provenance = {
        layers: [
          {
            mediaType: "application/vnd.in-toto+json",
            annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v0.2" },
          },
        ],
      };
      const source = (
        arch: string,
        sourceId: string,
        imageId: string,
        attestationId: string,
        mediaType: string,
      ) => {
        const artifact = "release-digest-" + arch;
        mkdirSync(resolve(dir, artifact));
        json(artifact + "/release-digest.json", {
          sha,
          platform: "linux/" + arch,
          digest: digest(sourceId),
        });
        json(digest(attestationId), provenance);
        return [
          { digest: digest(imageId), mediaType, platform: { os: "linux", architecture: arch } },
          {
            digest: digest(attestationId),
            platform: { os: "unknown", architecture: "unknown" },
            annotations: {
              "vnd.docker.reference.type": "attestation-manifest",
              "vnd.docker.reference.digest": digest(imageId),
            },
          },
        ];
      };
      const amd64 = source("amd64", "1", "3", "5", "application/vnd.oci.image.manifest.v1+json");
      const arm64 = source(
        "arm64",
        "2",
        "4",
        "6",
        "application/vnd.docker.distribution.manifest.v2+json",
      );
      json(digest("2"), { manifests: arm64 });
      json(index, { manifests: [...arm64, ...amd64] });
      const inputs = ref("1") + " " + ref("2");
      const dryRun = "buildx imagetools create --dry-run " + inputs + "\n";
      const publish = "buildx imagetools create -t " + image + ":0.58.1 " + inputs + "\n";

      for (const { nested, drop, calls } of [
        { nested: false, drop: false, calls: dryRun + publish },
        { nested: true, drop: false, calls: "" },
        { nested: false, drop: true, calls: dryRun },
      ]) {
        const runnable = nested
          ? { ...amd64[0], mediaType: "application/vnd.oci.image.index.v1+json" }
          : amd64[0];
        json(digest("1"), { manifests: [runnable, amd64[1]] });
        json("dry", { manifests: [...arm64, runnable, ...(drop ? [] : [amd64[1]])] });
        writeFileSync(log, "");
        const result = spawnSync("bash", ["-c", script], {
          env: {
            ...process.env,
            PATH: dir + ":" + process.env.PATH,
            RUNNER_TEMP: dir,
            CREATE_LOG: log,
            INDEX: index,
            GITHUB_REPOSITORY: "example/pi-herdsman",
            VERSION: "0.58.1",
            TAG: "v0.58.1",
            SHA: sha,
          },
          encoding: "utf8",
        });
        assert.equal(result.status, nested ? 5 : drop ? 1 : 0, result.stderr);
        if (nested) assert.match(result.stderr, /expected one runnable image/);
        assert.equal(readFileSync(log, "utf8"), calls);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("PR preview publication isolates publish credentials from PR code", () => {
  assert.match(previewWorkflow, /workflow_dispatch:[\s\S]*pr:[\s\S]*required:\s*true/);
  assert.match(previewWorkflow, /pull_request_target:\n\s+types: \[closed\]/);
  assert.match(previewWorkflow, /queue: max/);
  assert.match(
    previewWorkflow,
    /group: npm-preview-pr-\$\{\{ inputs\.pr \|\| github\.event\.pull_request\.number \}\}/,
  );

  assert.match(
    previewWorkflow,
    /\[ "\$STATE" = "open" \][\s\S]*\[ "\$HEAD_REPO" = "\$GITHUB_REPOSITORY" \]/,
  );

  assert.match(previewWorkflow, /ref:\s*\$\{\{\s*steps\.target\.outputs\.sha\s*\}\}/);

  assert.match(previewWorkflow, /\[\[ "\$PR" =~ \^\[1-9\]\[0-9\]\*\$ \]\]/);
  assert.match(previewWorkflow, /VERSION="0\.0\.0-pr\.\$PR\.g\$\{HEAD_SHA:0:12\}"/);
  assert.match(previewWorkflow, /TAG="pr-\$PR"/);
  assert.match(
    previewWorkflow,
    /prepare:[\s\S]*outputs:\s*\n\s+sha:\s*\$\{\{\s*steps\.target\.outputs\.sha\s*\}\}\s*\n\s*native:[^\n]+\n\s*steps:/,
  );

  assert.match(previewWorkflow, /npm run release:check -- --tag "pr-\$PR"/);
  assert.match(previewWorkflow, /npm pkg set previewSourceSha="\$HEAD_SHA"/);
  assert.match(previewWorkflow, /npm pack[\s\S]*--ignore-scripts/);

  const publishIndex = previewWorkflow.indexOf("\n  publish:\n");
  assert.notEqual(publishIndex, -1);

  const prepare = previewWorkflow.slice(0, publishIndex);
  const publish = previewWorkflow.slice(publishIndex);

  assert.doesNotMatch(prepare, /id-token:\s*write/);
  assert.match(publish, /id-token:\s*write/);
  assert.match(publish, /environment:\s*npm-preview/);

  assert.match(publish, /npm install -g npm@11\.21\.0/);
  assert.match(publish, /actions\/download-artifact@v8/);
  assert.match(publish, /TARBALLS=\(\.\/package\/\*\.tgz\)/);
  assert.match(publish, /VERSION="0\.0\.0-pr\.\$PR\.g\$\{SHA:0:12\}"/);
  assert.match(publish, /TAG="pr-\$PR"/);
  assert.match(publish, /STATE HEAD_REPO CURRENT_SHA/);
  assert.match(publish, /\[ "\$CURRENT_SHA" = "\$SHA" \]/);
  assert.match(publish, /npm view "\$PACKAGE" versions --json/);
  assert.match(publish, /npm view "\$PACKAGE@\$VERSION" previewSourceSha/);
  assert.match(publish, /if type == "array" then index\(\$v\) != null else \. == \$v end/);
  assert.match(publish, /npm dist-tag add "\$PACKAGE@\$VERSION" "\$TAG"/);
  assert.doesNotMatch(publish, /needs\.prepare\.outputs\.(?:version|tag)/);
  const packageNameCheck = publish.search(
    /test "\$\(node -p "require\('\.\/manifest\/package\/package\.json'\)\.name"\)" = "\$PACKAGE"/,
  );
  const packageVersionCheck = publish.search(
    /test "\$\(node -p "require\('\.\/manifest\/package\/package\.json'\)\.version"\)" = "\$VERSION"/,
  );
  const tarballExtraction = publish.indexOf(
    'tar -xzf "${TARBALLS[0]}" -C manifest package/package.json',
  );
  const firstNpmView = publish.indexOf("npm view");
  const firstNpmPublish = publish.indexOf("npm publish");
  assert.notEqual(tarballExtraction, -1);
  assert.notEqual(packageNameCheck, -1);
  assert.notEqual(packageVersionCheck, -1);
  assert.notEqual(firstNpmView, -1);
  assert.notEqual(firstNpmPublish, -1);
  assert.ok(tarballExtraction < packageNameCheck);
  assert.ok(tarballExtraction < packageVersionCheck);
  assert.ok(packageNameCheck < firstNpmView);
  assert.ok(packageVersionCheck < firstNpmView);
  assert.ok(packageNameCheck < firstNpmPublish);
  assert.ok(packageVersionCheck < firstNpmPublish);
  assert.match(publish, /npm publish[\s\S]*--tag "\$TAG"[\s\S]*--ignore-scripts/);
  assert.match(
    publish,
    /REGISTRY="https:\/\/registry\.npmjs\.org"[\s\S]*npm publish[\s\S]*--registry "\$REGISTRY"/,
  );

  const cleanup = previewWorkflow.slice(previewWorkflow.indexOf("\n  cleanup:\n"));
  assert.match(cleanup, /github\.event_name == 'pull_request_target'/);
  assert.match(cleanup, /head\.repo\.full_name == github\.repository/);
  assert.match(cleanup, /environment: npm-preview/);
  assert.match(cleanup, /STATE=\$\(gh api[\s\S]*case "\$STATE" in[\s\S]*open\).*exit 0/);
  assert.match(cleanup, /npm view "\$PACKAGE" dist-tags --json/);
  assert.match(cleanup, /"0\.0\.0-pr\.\$PR\."\*/);
  assert.match(cleanup, /npm dist-tag rm "\$PACKAGE" "\$TAG"/);
  assert.doesNotMatch(cleanup, /actions\/checkout|download-artifact|npm (?:ci|pack)/);
});

test("an existing preview version cannot be retagged for a different full SHA", () => {
  const checkStart = previewWorkflow.indexOf(
    '            PUBLISHED_SHA=$(npm view "$PACKAGE@$VERSION" previewSourceSha',
  );
  const checkEnd = previewWorkflow.indexOf(
    '            npm dist-tag add "$PACKAGE@$VERSION" "$TAG"',
    checkStart,
  );
  assert.ok(checkStart >= 0 && checkEnd > checkStart);
  const identityGuard = previewWorkflow.slice(checkStart, checkEnd);

  const dir = mkdtempSync(resolve(tmpdir(), "preview-version-test-"));
  try {
    const npm = resolve(dir, "npm");
    const log = resolve(dir, "npm.log");
    writeFileSync(
      npm,
      '#!/bin/sh\nif [ "$1" = view ]; then printf "%s" "$PUBLISHED_SHA"; else echo "$*" >> "$NPM_LOG"; fi\n',
    );
    chmodSync(npm, 0o755);

    const run = (publishedSha: string) =>
      spawnSync(
        "bash",
        ["-c", `set -euo pipefail\n${identityGuard}npm dist-tag add "$PACKAGE@$VERSION" "$TAG"`],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            NPM_LOG: log,
            PUBLISHED_SHA: publishedSha,
            PACKAGE: "pi-herdsman",
            VERSION: "0.0.0-pr.1.g123456789abc",
            SHA: "123456789abcdef0123456789abcdef01234567",
            TAG: "pr-1",
            REGISTRY: "https://registry.npmjs.org",
          },
          encoding: "utf8",
        },
      );

    const collision = run("123456789abcffff0123456789abcdef01234567");
    assert.notEqual(collision.status, 0);
    assert.equal(collision.stderr.includes("does not identify source commit"), true);
    assert.equal(existsSync(log) && readFileSync(log, "utf8").includes("dist-tag add"), false);

    const sameSource = run("123456789abcdef0123456789abcdef01234567");
    assert.equal(sameSource.status, 0, sameSource.stderr);
    assert.match(readFileSync(log, "utf8"), /dist-tag add/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publish verifies the tarball's full source SHA before registry operations", () => {
  const publish = previewWorkflow.slice(previewWorkflow.indexOf("\n  publish:\n"));
  const sourceShaCheck = publish.indexOf(
    'test "$(node -p "require(\'./manifest/package/package.json\').previewSourceSha")" = "$SHA"',
  );
  const npmInstall = publish.indexOf("npm install -g npm@11.21.0");
  const registryLookup = publish.indexOf('npm view "$PACKAGE" versions');
  const existingVersionLookup = publish.indexOf('npm view "$PACKAGE@$VERSION" previewSourceSha');
  const distTagAdd = publish.indexOf('npm dist-tag add "$PACKAGE@$VERSION" "$TAG"');
  const registryPublish = publish.indexOf('npm publish "${TARBALLS[0]}"');

  assert.notEqual(sourceShaCheck, -1);
  assert.notEqual(npmInstall, -1);
  assert.notEqual(registryLookup, -1);
  assert.notEqual(existingVersionLookup, -1);
  assert.notEqual(distTagAdd, -1);
  assert.notEqual(registryPublish, -1);
  assert.ok(sourceShaCheck < npmInstall);
  assert.ok(sourceShaCheck < registryLookup);
  assert.ok(sourceShaCheck < existingVersionLookup);
  assert.ok(sourceShaCheck < distTagAdd);
  assert.ok(sourceShaCheck < registryPublish);
});
