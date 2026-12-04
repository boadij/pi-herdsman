import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { requireCurrentLaunchArtifact, runtimeBuild } from "./compatibility.ts";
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
