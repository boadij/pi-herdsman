import assert from "node:assert/strict";
import { execFileSync, execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const sshd = "/usr/sbin/sshd";
const snippet = fileURLToPath(new URL("../docker/designer-sshd-env.sh", import.meta.url));

test("an authenticated SSH session inherits only valid Designer companion settings", async (t) => {
  if (process.platform !== "linux") return t.skip("requires Linux OpenSSH");
  if (process.geteuid() !== 0) return t.skip("requires root for OpenSSH privilege separation");
  if (
    !existsSync(sshd) ||
    ["ssh", "ssh-keygen"].some(
      (command) => spawnSync("/bin/sh", ["-c", 'command -v "$1"', "--", command]).status !== 0,
    )
  )
    return t.skip("requires sshd, ssh, and ssh-keygen");
  if (!existsSync("/run/sshd") || spawnSync("getent", ["passwd", "sshd"]).status !== 0)
    return t.skip("requires the OpenSSH privilege separation user and directory");

  const directory = mkdtempSync(join(tmpdir(), "designer-ssh-launch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const hostKey = join(directory, "host");
  const clientKey = join(directory, "client");
  for (const key of [hostKey, clientKey])
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { timeout: 3000 });
  const authorized = join(directory, "authorized");
  writeFileSync(authorized, "restrict " + readFileSync(clientKey + ".pub", "utf8"));
  const known = join(directory, "known");
  writeFileSync(known, "designer-fixture " + readFileSync(hostKey + ".pub", "utf8"));
  const ipc = join(directory, "companion.sock");

  for (const valid of [true, false]) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    await new Promise((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve())),
    );
    const base = join(directory, "sshd_config");
    writeFileSync(
      base,
      [
        "ListenAddress 127.0.0.1",
        `Port ${port}`,
        `HostKey "${hostKey}"`,
        `AuthorizedKeysFile "${authorized}"`,
        `PidFile "${join(directory, "pid")}"`,
        "StrictModes no",
        "AllowUsers root",
        "PermitRootLogin prohibit-password",
        "AuthenticationMethods publickey",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "DisableForwarding yes",
        "PermitUserRC no",
        "UsePAM yes",
        "SetEnv DESIGNER_FIXTURE=ready",
        "",
      ].join("\n"),
    );
    const env = { PATH: process.env.PATH, HOME: directory, LC_ALL: "C" };
    const generated = spawnSync(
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
        env: {
          ...env,
          DESIGNER_COMPANION_IPC: ipc,
          DESIGNER_CONTAINER_ROUTES: valid ? "tailscale,host" : 'host" invalid',
        },
        encoding: "utf8",
        timeout: 3000,
      },
    );
    assert.ifError(generated.error);
    assert.equal(generated.status, 0, generated.stderr);
    assert.equal(generated.stderr, valid ? "" : "Ignoring invalid Designer SSH environment.\n");
    const daemon = spawn(sshd, ["-D", "-e", "-f", generated.stdout], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = new Promise((resolve) => daemon.once("close", resolve));
    let log = "";
    const ready = new Promise((resolve, reject) => {
      daemon.once("error", reject);
      daemon.once("exit", () => reject(new Error("Fixture sshd exited: " + log)));
      daemon.stderr.setEncoding("utf8").on("data", (chunk) => {
        log += chunk;
        if (log.includes(`Server listening on 127.0.0.1 port ${port}.`)) resolve();
      });
    });
    const timeout = AbortSignal.timeout(3000);
    try {
      await Promise.race([
        ready,
        once(timeout, "abort").then(() => assert.fail("Fixture sshd did not listen: " + log)),
      ]);
      const { stdout } = await run(
        "ssh",
        [
          "-F",
          "/dev/null",
          "-i",
          clientKey,
          "-p",
          String(port),
          "-o",
          "BatchMode=yes",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "IdentityAgent=none",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "HostKeyAlias=designer-fixture",
          "-o",
          "UserKnownHostsFile=" + known,
          "-o",
          "GlobalKnownHostsFile=/dev/null",
          "root@127.0.0.1",
          valid
            ? "printenv DESIGNER_COMPANION_IPC DESIGNER_CONTAINER_ROUTES"
            : 'test -z "${DESIGNER_COMPANION_IPC+x}${DESIGNER_CONTAINER_ROUTES+x}" && printenv DESIGNER_FIXTURE',
        ],
        { env, timeout: 3000 },
      );
      assert.equal(stdout, valid ? `${ipc}\ntailscale,host\n` : "ready\n");
    } finally {
      daemon.kill("SIGKILL");
      await closed;
    }
  }
});
