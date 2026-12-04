import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  coreA3Settled,
  coreA3StartupProof,
  observeCoreA3Session,
  verifyCoreA3Live,
  verifyCoreA3Startup,
} from "./core-a3.ts";

const supported = process.platform === "linux" && !!process.getuid?.();

test(
  "A3 verifies native Pi and Core generations and refuses incomplete startup proof",
  { skip: !supported },
  async () => {
    const lane = mkdtempSync(join(realpathSync(tmpdir()), "core-a3-test-"));
    const profile = join(lane, "pi");
    const sessions = join(lane, "sessions");
    const run = join(lane, "run");
    const tmp = join(lane, "tmp");
    for (const dir of [profile, sessions, run, tmp]) mkdirSync(dir, { mode: 0o700 });
    const endpoint = join(run, "core.sock");
    const id = "a".repeat(32);
    const cwd = process.cwd();
    const argv = readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(0, -1);
    const ambient = { ...process.env };
    const sessionManager = SessionManager.create(cwd, sessions);
    const sessionFile = sessionManager.getSessionFile()!;
    const header = sessionManager.getHeader();
    writeFileSync(sessionFile, JSON.stringify(header) + "\n", { mode: 0o600 });
    const ctx = { cwd, sessionManager } as unknown as ExtensionContext;
    const terminal = {
      address: "t1",
      argv,
      cwd,
      pid: process.pid,
      state: "live",
      created_ms: 1,
      keep: false,
      rm: false,
      parent: null,
      exit_code: 0,
      signal: null,
    };
    let statusId = id;
    const rpc = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (data: string) => {
        buffer += data;
        if (!buffer.endsWith("\n")) return;
        const request = JSON.parse(buffer);
        assert.equal(request.jsonrpc, "2.0");
        assert.equal(request.id, 1);
        let result;
        switch (request.method) {
          case "hello":
            assert.deepEqual(request.params, { generation: 1 });
            result = { generation: 1, version: "0.1.23", core: { id } };
            break;
          case "server.status":
            assert.deepEqual(request.params, {});
            result = { pid: process.pid, core: { id: statusId } };
            break;
          case "terminal.get":
            assert.deepEqual(request.params, { terminal: "t1" });
            result = terminal;
            break;
          default:
            assert.fail("unexpected A3 RPC: " + request.method);
        }
        socket.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\n");
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        rpc.once("error", reject);
        rpc.listen(endpoint, resolve);
      });
      for (const key of Object.keys(ambient)) if (key.startsWith("HERDR_")) delete process.env[key];
      Object.assign(process.env, {
        PI_HERDSMAN_CORE_A3: "1",
        PI_HERDSMAN_CORE_A3_ID: id,
        PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
        PI_HERDSMAN_CORE_A3_PI: realpathSync(process.execPath),
        HC_TERMINAL_ID: terminal.address,
        HC_TERMINAL_SOCKET: endpoint,
        PI_CODING_AGENT_DIR: profile,
        PI_CODING_AGENT_SESSION_DIR: sessions,
        TMPDIR: tmp,
      });
      const binding = await observeCoreA3Session(ctx, true);
      assert.deepEqual(binding.session, { id: sessionManager.getSessionId(), path: sessionFile });
      assert.equal(binding.server.id, id);
      assert.equal(binding.process.pid, process.pid);
      await verifyCoreA3Live(binding);
      assert.equal(await coreA3Settled(binding), false);
      terminal.state = "finished";
      await assert.rejects(coreA3Settled(binding), /clean process exit unproven/);
      terminal.state = "live";
      const proof = coreA3StartupProof(binding);
      assert.doesNotThrow(() => verifyCoreA3Startup(binding, JSON.parse(JSON.stringify(proof))));
      for (const incompatible of [
        undefined,
        { ...proof, server: { ...proof.server, endpoint: endpoint + ".wrong" } },
        { ...proof, server: { ...proof.server, id: "b".repeat(32) } },
        { ...proof, process: { ...proof.process, address: "t2" } },
        {
          ...proof,
          process: { ...proof.process, birth: { ...proof.process.birth, startTicks: "0" } },
        },
        { ...proof, session: { ...proof.session, id: "different" } },
        { ...proof, session: { ...proof.session, path: sessionFile + ".wrong" } },
      ])
        assert.throws(() => verifyCoreA3Startup(binding, incompatible), /missing or mismatched/);
      terminal.created_ms++;
      await assert.rejects(verifyCoreA3Live(binding), /live process generation mismatch/);
      terminal.created_ms--;
      terminal.address = "t2";
      await assert.rejects(observeCoreA3Session(ctx, true), /terminal identity/);
      terminal.address = "t1";
      statusId = "b".repeat(32);
      await assert.rejects(verifyCoreA3Live(binding), /Core instance changed/);
      statusId = id;
      delete process.env.HC_TERMINAL_SOCKET;
      await assert.rejects(observeCoreA3Session(ctx, true), /missing native endpoint/);
      process.env.HC_TERMINAL_SOCKET = endpoint;
      writeFileSync(sessionFile, JSON.stringify({ ...header, id: "different" }) + "\n");
      await assert.rejects(observeCoreA3Session(ctx, true), /session header mismatch/);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in ambient)) delete process.env[key];
      Object.assign(process.env, ambient);
      await new Promise<void>((resolve) => rpc.close(() => resolve()));
      rmSync(lane, { recursive: true, force: true });
    }
  },
);
