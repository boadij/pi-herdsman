import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  formatExpectedBuildArgument,
  isRuntimeBuild,
  parseExpectedBuildArgument,
  requireCurrentLaunchArtifact,
  runtimeBuild,
} from "./compatibility.ts";
import { OperationError } from "./errors.ts";

test("managed launch checks the selected artifact against the initiating loaded build", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "herdsman-launch-artifact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "extension.js");
  writeFileSync(path, "original");
  const loaded = runtimeBuild("0.58.0", path);
  assert.doesNotThrow(() => requireCurrentLaunchArtifact(loaded, path, "delegate_work"));

  function assertRefusal(artifactSha256: string | null) {
    assert.throws(
      () => requireCurrentLaunchArtifact(loaded, path, "delegate_work"),
      (failure: unknown) => {
        assert.ok(failure instanceof OperationError);
        assert.equal(failure.detail.category, "incompatible_build");
        assert.equal(failure.detail.operation, "delegate_work");
        assert.deepEqual(failure.detail.details, { localBuild: loaded, artifactSha256 });
        assert.match(failure.detail.nextAction ?? "", /restart/i);
        assert.equal(failure.message.includes(path), false);
        return true;
      },
    );
  }

  writeFileSync(path, "different bytes in the same version namespace");
  assertRefusal(runtimeBuild(loaded.version, path).sha256);
  unlinkSync(path);
  assertRefusal(null);
});

test("expected build argument round-trips the plain encoding and rejects JSON", () => {
  const build = { version: "0.59.2", sha256: "a".repeat(64) };
  const formatted = formatExpectedBuildArgument(build);
  assert.equal(formatted, `0.59.2:${"a".repeat(64)}`);
  assert.match(formatted, /^[^\s"']+$/);
  assert.deepEqual(parseExpectedBuildArgument(formatted), build);
  assert.equal(isRuntimeBuild(parseExpectedBuildArgument(formatted)), true);
  assert.equal(isRuntimeBuild(parseExpectedBuildArgument(JSON.stringify(build))), false);

  const colonVersion = { version: "1.2.3:rc", sha256: "b".repeat(64) };
  assert.deepEqual(
    parseExpectedBuildArgument(formatExpectedBuildArgument(colonVersion)),
    colonVersion,
  );

  for (const raw of ["", "no-separator", "0.59.2:not-hex", `:${"a".repeat(64)}`]) {
    assert.equal(isRuntimeBuild(parseExpectedBuildArgument(raw)), false, raw);
  }
});
