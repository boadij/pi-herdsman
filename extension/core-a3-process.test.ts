import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { parseCoreA3ProcessSnapshot } from "./core-a3-process.ts";

const wire = (...fields: string[]) => Buffer.from([...fields, ""].join("\0"));
const instance = ["present", "18446744073709551615:999999", "501"];
const present = { kind: "present", birth: instance[1], uid: 501 };
const unknown = { kind: "unknown" };

test("native snapshot preserves birth and counted argv without treating argv as environment", () => {
  const argv = ["/pí", "", "HINT=not-provenance", "line\nbreak", "\ufeffarg"];
  const execution = wire(...instance, "/pí", "/work", String(argv.length), ...argv);
  assert.deepEqual(parseCoreA3ProcessSnapshot(execution, "execution"), {
    ...present,
    execution: { exe: "/pí", cwd: "/work", argv },
  });
});

test("controlling terminal observation is separate from execution and rejects NODEV", () => {
  assert.deepEqual(parseCoreA3ProcessSnapshot(wire(...instance, "134217728"), "terminal"), {
    ...present,
    tty: 134217728,
  });
  for (const fields of [
    instance,
    [...instance, "4294967295"],
    [...instance, "01"],
    [...instance, "1", "extra"],
  ])
    assert.deepEqual(parseCoreA3ProcessSnapshot(wire(...fields), "terminal"), unknown);
});

test("native protocol accepts only an explicit absence and rejects bad framing", () => {
  assert.deepEqual(parseCoreA3ProcessSnapshot(wire("gone"), "instance"), { kind: "gone" });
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
    assert.deepEqual(parseCoreA3ProcessSnapshot(bad, "execution"), unknown);
  }
});

test(
  "Darwin native relay keeps its admitted socket for the bounded exchange",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = mkdtempSync("/private/tmp/core-a3-relay-");
    const cargo = process.env.CARGO ?? "cargo";
    const manifest = "extension/native/core-a3-observer/Cargo.toml";
    const targetDir = dir + "/target";
    const helper = targetDir + "/debug/core-a3-observer-macos";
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
      execFileSync(cargo, ["test", ...build, "--bin", "core-a3-observer-macos"]);
      execFileSync(cargo, ["build", ...build, "--bins", "--examples"]);
      const exe = realpathSync(process.execPath);
      const args = [
        "-e",
        "console.log('ready'); setInterval(() => {}, 1000)",
        "--",
        "session path",
        "a'\"b",
        "",
      ];
      for (const role of ["lead", "agent", "normal"] as const) {
        const normal = role === "normal";
        const managed = role !== "lead";
        const env = JSON.parse(
          execFileSync(
            helper,
            [
              managed ? "clean-pi-agent" : "clean-pi-lead",
              exe,
              "-p",
              "JSON.stringify(process.env)",
            ],
            {
              env: {
                PI_HERDSMAN_CORE_A3_PI: exe,
                HOME: dir,
                TMPDIR: dir,
                HC_TERMINAL_ID: "t1",
                HC_TERMINAL_SOCKET: endpoint,
                PI_HERDSMAN_MAILBOX: dir + "/mailbox",
                PI_HERDSMAN_CORE_A3_RESERVATION: "reserved",
                HERDR_ENV: "",
                PI_HERDSMAN_UNRELATED: "discard",
                APP_DEFAULT: "discard",
                PATH: dir + (normal ? "/profile-path" : "/untrusted-path"),
                ...(normal && {
                  PI_HERDSMAN_CORE_A3_PROFILE_PROOF: "pinned-profile",
                  PI_CODING_AGENT_DIR: dir + "/profile",
                  PI_HERDSMAN_EXPECTED_STARTUP_MODEL: "model-pin",
                }),
              },
            },
          ).toString(),
        );
        assert.equal(
          env.PATH,
          normal
            ? dir + "/profile-path"
            : "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
        );
        assert.equal(env.PI_CODING_AGENT_DIR, normal ? dir + "/profile" : undefined);
        assert.equal(env.PI_HERDSMAN_EXPECTED_STARTUP_MODEL, normal ? "model-pin" : undefined);
        assert.equal(env.HOME, dir);
        assert.equal(env.TMPDIR, dir);
        assert.equal(env.HC_TERMINAL_ID, "t1");
        assert.equal(env.HC_TERMINAL_SOCKET, endpoint);
        assert.equal(env.PI_HERDSMAN_MAILBOX, managed ? dir + "/mailbox" : undefined);
        assert.equal(env.PI_HERDSMAN_CORE_A3_RESERVATION, managed ? "reserved" : undefined);
        assert.equal(env.HERDR_ENV, undefined);
        assert.equal(env.PI_HERDSMAN_UNRELATED, undefined);
        assert.equal(env.APP_DEFAULT, undefined);
      }
      const target = spawn(helper, ["clean-pi-lead", exe, ...args], {
        env: { PI_HERDSMAN_CORE_A3_PI: exe },
      });
      try {
        await once(target.stdout, "data");
        const pid = String(target.pid);
        const output = execFileSync(helper, [pid, "execution"]);
        const snapshot = parseCoreA3ProcessSnapshot(output, "execution");
        assert.equal(snapshot.kind, "present");
        assert.equal(snapshot.uid, process.getuid?.());
        assert.deepEqual(
          parseCoreA3ProcessSnapshot(execFileSync(helper, [pid, "instance"]), "instance"),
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
      wrongPeer.stdin.end("must not reach server\n");
      assert.equal((await wrongExit)[0], 1);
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

      const app = dir + "/synthetic-app";
      const client = dir + "/synthetic-client";
      copyFileSync(targetDir + "/debug/examples/app-fixture", app);
      copyFileSync(app, client);
      const fakeApp = spawn(app, ["app", client, endpoint], { env: {} });
      const appExited = once(fakeApp, "close");
      try {
        await once(fakeApp.stdout, "data");
        const frame = (id: number, method: string, params = {}) =>
          JSON.stringify({ jsonrpc: "2.0", id, method, params });
        const hello = frame(1, "hello", { generation: 1 });
        const status = frame(2, "server.status");
        const run = frame(3, "terminal.run");
        for (const loseLink of [false, true]) {
          const guarded = spawn(helper, ["app-relay", app, client, exe], { timeout: 5000 });
          const guardedExit = once(guarded, "close");
          const output = createInterface({ input: guarded.stdout });
          const guardedLines = output[Symbol.asyncIterator]();
          try {
            assert.match(
              (await guardedLines.next()).value,
              new RegExp("^" + process.pid + ":[1-9][0-9]*$"),
            );
            assert.equal((await guardedLines.next()).value, endpoint);
            for (const request of loseLink ? [hello, status] : [hello, status, run]) {
              guarded.stdin.write(request + "\n");
              assert.equal((await guardedLines.next()).value, request);
            }
            if (loseLink) {
              fakeApp.stdin.end();
              assert.equal((await appExited)[0], 0);
            }
            guarded.stdin.end(run + "\n");
            assert.equal((await guardedExit)[0], 1);
          } finally {
            output.close();
            guarded.stdin.destroy();
            guarded.kill();
          }
        }
        assert.deepEqual(requests, [
          "synthetic identity",
          "synthetic mutation",
          hello,
          status,
          run,
          hello,
          status,
        ]);
        assert.equal(connections, 5);
      } finally {
        fakeApp.stdin.destroy();
        fakeApp.kill();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
