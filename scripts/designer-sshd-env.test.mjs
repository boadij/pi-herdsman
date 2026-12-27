import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const snippet = fileURLToPath(new URL("../docker/designer-sshd-env.sh", import.meta.url));
const base = fileURLToPath(new URL("../docker/sshd_config", import.meta.url));
const original = readFileSync(base, "utf8");
const ipc = "DESIGNER_COMPANION_IPC";
const routes = "DESIGNER_CONTAINER_ROUTES";
const socket = "/run/designer-ipc/companion.sock";
const valid = { [ipc]: socket, [routes]: "host,lan,tailscale" };
const skip = process.platform === "win32";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "designer-sshd-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    generate(values) {
      const result = spawnSync(
        "/bin/sh",
        [
          "-eu",
          "-c",
          '. "$1"; configure_designer_sshd "$2" "$3"; printf "%s" "$sshd_config"',
          "--",
          snippet,
          base,
          directory,
        ],
        {
          env: { PATH: process.env.PATH, ...values },
          cwd: directory,
          encoding: "utf8",
          timeout: 3000,
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return { file: result.stdout, warning: result.stderr };
    },
  };
}

test(
  "Designer SSH config extends the shipped SetEnv with only the configured settings",
  { skip },
  (t) => {
    const { directory, generate } = fixture(t);
    for (const hint of [valid[routes], "", undefined]) {
      const { file, warning } = generate(
        hint === undefined ? { [ipc]: socket } : { [ipc]: socket, [routes]: hint },
      );
      assert.equal(warning, "");
      assert.ok(file.startsWith(directory + "/designer-config."));
      const expected = original.replace(
        /^SetEnv .*$/m,
        (line) => line + ` ${ipc}=${socket}` + (hint === undefined ? "" : ` ${routes}=${hint}`),
      );
      assert.equal(readFileSync(file, "utf8"), expected);
    }
    assert.equal(readFileSync(base, "utf8"), original);
  },
);

test(
  "Designer SSH config leaves the original selected for unset or invalid settings",
  { skip },
  (t) => {
    const { directory, generate } = fixture(t);
    for (const env of [{}, { [routes]: "host" }, { [ipc]: "" }]) {
      assert.deepEqual(generate(env), { file: base, warning: "" });
    }
    for (const name of [ipc, routes]) {
      for (const suffix of ["\nPermitRootLogin yes", '"', " space", ";", "$(printf marker)"]) {
        assert.deepEqual(generate({ ...valid, [name]: valid[name] + suffix }), {
          file: base,
          warning: "Ignoring invalid Designer SSH environment.\n",
        });
      }
    }
    assert.deepEqual(readdirSync(directory), []);
    assert.equal(readFileSync(base, "utf8"), original);
  },
);

test("OpenSSH accepts the generated Designer config", { skip }, (t) => {
  const probe = spawnSync("sshd", ["-?"]);
  if (probe.error?.code === "ENOENT") return t.skip("sshd unavailable");
  assert.ifError(probe.error);
  if (process.platform === "linux" && !existsSync("/run/sshd"))
    return t.skip("OpenSSH privilege separation directory unavailable");
  const { directory, generate } = fixture(t);
  const key = join(directory, "host-key");
  const generated = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], {
    encoding: "utf8",
  });
  assert.ifError(generated.error);
  assert.equal(generated.status, 0, generated.stderr);
  for (const env of [valid, { ...valid, [routes]: "" }]) {
    const { file } = generate(env);
    const checked = spawnSync("sshd", ["-t", "-f", file, "-h", key], { encoding: "utf8" });
    assert.ifError(checked.error);
    assert.equal(checked.status, 0, checked.stderr);
  }
});
