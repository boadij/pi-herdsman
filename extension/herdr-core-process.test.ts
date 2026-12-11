import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { test } from "node:test";
import {
  coreRelayCloseError,
  isCoreRelayPeer,
  parseCoreProcessSnapshot,
} from "./herdr-core-process.ts";

const wire = (...fields: string[]) => Buffer.from([...fields, ""].join("\0"));
const instance = ["present", "18446744073709551615:999999", "501"];
const present = { kind: "present", birth: instance[1], uid: 501 };
const unknown = { kind: "unknown" };

test("native snapshot preserves birth and counted argv without treating argv as environment", () => {
  const argv = ["/pí", "", "HINT=not-provenance", "line\nbreak", "\ufeffarg"];
  const execution = wire(...instance, "/pí", "/work", String(argv.length), ...argv);
  assert.deepEqual(parseCoreProcessSnapshot(execution, "execution", "darwin"), {
    ...present,
    execution: { exe: "/pí", cwd: "/work", argv },
  });
});

test("controlling terminal observation is separate from execution and rejects NODEV", () => {
  assert.deepEqual(parseCoreProcessSnapshot(wire(...instance, "134217728"), "terminal", "darwin"), {
    ...present,
    tty: 134217728,
  });
  for (const fields of [
    instance,
    [...instance, "4294967295"],
    [...instance, "01"],
    [...instance, "1", "extra"],
  ])
    assert.deepEqual(parseCoreProcessSnapshot(wire(...fields), "terminal", "darwin"), unknown);
});

test("native protocol accepts only an explicit absence and rejects bad framing", () => {
  for (const platform of ["darwin", "linux"] as const)
    assert.deepEqual(parseCoreProcessSnapshot(wire("gone"), "instance", platform), {
      kind: "gone",
    });
  for (const bad of [
    Buffer.alloc(0),
    Buffer.from("gone"),
    wire("gone", ""),
    wire("present", "18446744073709551616:0", "501"),
    wire("present", "1:1000000", "501"),
    wire("present", "1:0", "501\n"),
    wire(...instance, "/pi", "/work", "1", ""),
    wire(...instance, "/pi", "/work", "2", "/pi"),
    wire(...instance, "/pi", "/work", "1", "/pi", "extra"),
    Buffer.concat([wire(...instance, "/pi", "/work", "1"), Buffer.from([255, 0])]),
  ]) {
    assert.deepEqual(parseCoreProcessSnapshot(bad, "execution", "darwin"), unknown);
  }
});

test("Linux native birth stays opaque and only the selected platform wire is accepted", () => {
  const bootId = "a1234567-0000-4000-8000-000000000001";
  const birth = `linux:${bootId}:18446744073709551615`;
  const linuxInstance = ["present", birth, "1000"];
  const snapshot = { kind: "present", birth, uid: 1000 };
  assert.deepEqual(parseCoreProcessSnapshot(wire(...linuxInstance), "instance", "linux"), snapshot);
  assert.deepEqual(parseCoreProcessSnapshot(wire(...linuxInstance), "instance", "darwin"), unknown);
  assert.deepEqual(
    parseCoreProcessSnapshot(wire(...linuxInstance, "4294967295"), "terminal", "linux"),
    { ...snapshot, tty: 4294967295 },
  );
  assert.deepEqual(
    parseCoreProcessSnapshot(wire(...linuxInstance, "0"), "terminal", "linux"),
    unknown,
  );
  assert.equal(isCoreRelayPeer(`2147483647:${birth}`, "linux"), true);
  assert.equal(isCoreRelayPeer(`1:${birth}`, "darwin"), false);
  for (const invalid of [
    instance[1]!,
    `linux:${bootId}:01`,
    `linux:${bootId}:18446744073709551616`,
    `linux:${bootId}:1\n`,
    `linux:${bootId}:1:2`,
    "linux:not-a-uuid:1",
  ]) {
    assert.deepEqual(
      parseCoreProcessSnapshot(wire("present", invalid, "1000"), "instance", "linux"),
      unknown,
    );
    assert.equal(isCoreRelayPeer(`1:${invalid}`, "linux"), false);
  }
  for (const pid of ["0", "01", "2147483648"]) {
    assert.equal(isCoreRelayPeer(`${pid}:${birth}`, "linux"), false);
    assert.equal(isCoreRelayPeer(`${pid}:1`, "darwin"), false);
  }
  assert.equal(isCoreRelayPeer("1:4294967295", "darwin"), true);
  assert.equal(isCoreRelayPeer("1:4294967296", "darwin"), false);
  assert.equal(isCoreRelayPeer("1:0", "darwin"), false);
});

test("only the reserved Linux relay exit reports missing kernel support", () => {
  assert.equal(
    coreRelayCloseError(78, "linux").message,
    "Herdr Core on Linux requires kernel support for SO_PEERPIDFD.",
  );
  assert.equal(coreRelayCloseError(1, "linux").message, "Core native transport closed");
  assert.equal(coreRelayCloseError(null, "linux").message, "Core native transport closed");
  assert.equal(coreRelayCloseError(78, "darwin").message, "Core native transport closed");
});

test(
  "Darwin native relay keeps its admitted socket for the bounded exchange",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = mkdtempSync("/private/tmp/herdr-core-relay-");
    const cargo = process.env.CARGO ?? "cargo";
    const manifest = "extension/native/herdr-core-observer/Cargo.toml";
    const targetDir = dir + "/target";
    const helper = targetDir + "/debug/herdr-core-observer";
    const endpoint = dir + "/test.sock";
    let connections = 0;
    const requests: string[] = [];
    const server = createServer((socket) => {
      connections++;
      createInterface({ input: socket }).on("line", (line) => {
        requests.push(line);
        socket.write(line + "\n");
      });
    });
    try {
      const build = ["--locked", "--manifest-path", manifest, "--target-dir", targetDir];
      execFileSync(cargo, ["test", ...build, "--bin", "herdr-core-observer"]);
      execFileSync(cargo, ["build", ...build, "--bins"]);
      const exe = realpathSync(process.execPath);
      const args = [
        "-e",
        "console.log('ready'); setInterval(() => {}, 1000)",
        "--",
        "session path",
        "a'\"b",
        "",
      ];
      const approved = {
        PI_HERDSMAN_CORE_PI: exe,
        HOME: dir,
        TMPDIR: dir,
        HC_TERMINAL_ID: "t1",
        HC_TERMINAL_SOCKET: endpoint,
        PI_HERDSMAN_MAILBOX: dir + "/mailbox",
        PI_HERDSMAN_CORE_RESERVATION: "reserved",
        PATH: dir + "/profile-path",
        PI_HERDSMAN_CORE_PROFILE_PROOF: "pinned-profile",
        PI_CODING_AGENT_DIR: dir + "/profile",
        PI_HERDSMAN_EXPECTED_STARTUP_MODEL: "model-pin",
      };
      const env = JSON.parse(
        execFileSync(helper, ["clean-pi-agent", exe, "-p", "JSON.stringify(process.env)"], {
          env: {
            ...approved,
            HERDR_ENV: "1",
            PI_HERDSMAN_UNRELATED: "discard",
            APP_DEFAULT: "discard",
          },
        }).toString(),
      );
      for (const [key, value] of Object.entries(approved)) assert.equal(env[key], value);
      assert.equal(env.HERDR_ENV, undefined);
      assert.equal(env.PI_HERDSMAN_UNRELATED, undefined);
      assert.equal(env.APP_DEFAULT, undefined);
      assert.throws(
        () =>
          execFileSync(helper, ["clean-pi-agent", exe, "--version"], {
            env: { ...approved, PI_HERDSMAN_CORE_PROFILE_PROOF: "" },
          }),
        { status: 1 },
      );
      const target = spawn(helper, ["clean-pi-agent", exe, ...args], { env: approved });
      try {
        await once(target.stdout, "data");
        const pid = String(target.pid);
        const output = execFileSync(helper, [pid, "execution"]);
        const snapshot = parseCoreProcessSnapshot(output, "execution");
        assert.equal(snapshot.kind, "present");
        assert.equal(snapshot.uid, process.getuid?.());
        assert.deepEqual(
          parseCoreProcessSnapshot(execFileSync(helper, [pid, "instance"]), "instance"),
          {
            kind: "present",
            birth: snapshot.birth,
            uid: snapshot.uid,
          },
        );
        assert.deepEqual(snapshot.execution, { exe, cwd: process.cwd(), argv: [exe, ...args] });
      } finally {
        target.kill();
      }
      server.listen(endpoint);
      await once(server, "listening");
      const wrongPeer = spawn(helper, ["relay", endpoint, "/bin/sh"], { timeout: 5000 });
      const wrongExit = once(wrongPeer, "close");
      let unexpectedStdinError: Error | undefined;
      wrongPeer.stdin.on("error", (error: NodeJS.ErrnoException) => {
        // The rejected helper can exit before the fixture finishes writing.
        if (error.code !== "EPIPE") unexpectedStdinError = error;
      });
      wrongPeer.stdin.end("must not reach server\n");
      const [wrongCode] = await wrongExit;
      if (unexpectedStdinError) throw unexpectedStdinError;
      assert.equal(wrongCode, 1);
      assert.deepEqual(requests, []);
      const child = spawn(helper, ["relay", endpoint, exe], { timeout: 5000 });
      const exited = once(child, "close");
      const reader = createInterface({ input: child.stdout });
      const lines = reader[Symbol.asyncIterator]();
      try {
        assert.match((await lines.next()).value, new RegExp("^" + process.pid + ":[1-9][0-9]*$"));
        for (const request of ["synthetic identity", "synthetic mutation"]) {
          child.stdin.write(request + "\n");
          assert.equal((await lines.next()).value, request);
        }
        assert.deepEqual(requests, ["synthetic identity", "synthetic mutation"]);
        assert.equal(connections, 2);
        child.stdin.end();
        assert.equal((await exited)[0], 0);
      } finally {
        reader.close();
        child.kill();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
