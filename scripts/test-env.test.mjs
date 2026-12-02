import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("test preload replaces the inherited Pi agent directory", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--import=./scripts/test-env.mjs",
      "--input-type=module",
      "-e",
      `
        import assert from "node:assert/strict";
        import { tmpdir } from "node:os";
        import { join } from "node:path";
        assert.equal(
          process.env.PI_CODING_AGENT_DIR,
          join(tmpdir(), "pi-herdsman-test-" + process.pid),
        );
      `,
    ],
    {
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: "inherited-pi-agent-dir",
      },
      encoding: "utf8",
    },
  );

  assert.equal(result.status, 0, result.stderr);
});
