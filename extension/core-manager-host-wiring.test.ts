import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import os from "node:os";
import { mock, test } from "node:test";
import { randomUUID } from "node:crypto";

const realCore = await import("./herdr-core.ts");
let coreBinding: any;
let ordinaryObservations = 0;
const ordinaryVerifications: Array<{ binding: unknown; persisted: boolean }> = [];
mock.module("./herdr-core.ts", {
  namedExports: {
    ...realCore,
    async observeOrdinaryCoreSession() {
      ordinaryObservations++;
      assert.ok(coreBinding, "unexpected Core observation before fixture setup");
      return coreBinding;
    },
    async verifyOrdinaryCoreSession(binding: unknown, _ctx: unknown, persisted: boolean) {
      ordinaryVerifications.push({ binding, persisted });
      assert.equal(binding, coreBinding, "ordinary Core binding changed");
    },
  },
});

const support = await import("./support.ts");

test("registered Core /manager completes the production role transition", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "core-manager-host-"));
  const home = join(root, "home");
  const checkout = join(root, "repo");
  const profile = join(root, "profile");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(checkout);
  mkdirSync(profile);
  assert.equal(spawnSync("git", ["init", "--quiet", checkout]).status, 0);
  const oldEnvironment = Object.fromEntries(
    [
      "PI_CODING_AGENT_DIR",
      "HC_TERMINAL_ID",
      "HC_TERMINAL_SOCKET",
      "HERDR_SOCKET_PATH",
      ...Object.keys(process.env).filter(
        (key) =>
          key.startsWith("HERDR_") ||
          key.startsWith("PI_HERDSMAN_") ||
          key.startsWith("PI_SUBAGENT_"),
      ),
    ].map((key) => [key, process.env[key]]),
  );
  const oldCoreBinding = coreBinding;
  const oldOrdinaryObservations = ordinaryObservations;
  const oldOrdinaryVerifications = ordinaryVerifications.splice(0);
  t.after(() => {
    for (const [key, value] of Object.entries(oldEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    coreBinding = oldCoreBinding;
    ordinaryObservations = oldOrdinaryObservations;
    ordinaryVerifications.splice(0, ordinaryVerifications.length, ...oldOrdinaryVerifications);
    rmSync(root, { recursive: true, force: true });
  });
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  process.env.PI_CODING_AGENT_DIR = profile;
  process.env.HC_TERMINAL_ID = "t1";
  process.env.HC_TERMINAL_SOCKET = join(root, "core.sock");
  delete process.env.HERDR_SOCKET_PATH;
  for (const key of Object.keys(process.env)) if (key.startsWith("HERDR_")) delete process.env[key];
  delete process.env.HERDR_SOCKET_PATH;
  for (const key of Object.keys(process.env))
    if (key.startsWith("PI_HERDSMAN_") || key.startsWith("PI_SUBAGENT_")) delete process.env[key];

  const sessionId = randomUUID();
  const sessionFile = join(root, "session.jsonl");
  const entries: unknown[] = [];
  writeFileSync(
    sessionFile,
    JSON.stringify({ type: "session", id: sessionId, cwd: checkout }) + "\n",
  );
  coreBinding = {
    terminal: {},
    server: {
      endpoint: process.env.HC_TERMINAL_SOCKET,
      id: "a".repeat(32),
      socket: "core-socket",
      pid: process.pid,
      birth: "core-server-birth",
      peer: "core-peer",
    },
    process: {
      address: "core-process-address",
      created: Date.now(),
      pid: process.pid,
      birth: "core-process-birth",
      argv: ["pi"],
      cwd: checkout,
    },
    session: { id: sessionId, path: sessionFile },
  };
  const ctx: any = support.fakeContext(entries);
  ctx.cwd = checkout;
  ctx.sessionManager.getSessionId = () => sessionId;
  ctx.sessionManager.getSessionFile = () => sessionFile;
  ctx.sessionManager.getEntries = () => entries;
  ctx.sessionManager.getBranch = () => entries;
  const lead = support.fakePi({
    entries,
    allTools: [{ name: "message_chief" }],
    exec: async (command: string, args: string[]) => {
      const result = spawnSync(command, args, { cwd: checkout, encoding: "utf8" });
      return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  });
  const appendEntry = lead.pi.appendEntry.bind(lead.pi);
  lead.pi.appendEntry = (customType: string, data: unknown) => {
    appendEntry(customType, data);
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", id: sessionId, cwd: checkout }),
        ...entries.map((entry) => JSON.stringify(entry)),
      ].join("\n") + "\n",
    );
  };
  const notices: string[] = [];
  ctx.ui.notify = (message: string) => notices.push(message);
  support.registerExtension!(lead.pi as never);
  try {
    await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
    assert.ok(notices.includes("Core ordinary Lead binding verified."));
    const manager = lead.commandOptions.get("manager");
    const leave = lead.commandOptions.get("manager-leave");
    assert.ok(manager, "production /manager command was not registered");
    assert.ok(leave, "production /manager-leave command was not registered");
    assert.equal(process.env.HERDR_SOCKET_PATH, undefined);
    let managerError: unknown;
    try {
      await manager.handler("", ctx);
    } catch (error) {
      managerError = error;
    }
    assert.equal(managerError, undefined, `captured /manager error: ${String(managerError)}`);
    assert.ok(
      notices.includes("Manager mode active."),
      `Core Manager lease was not activated: ${notices.join(" | ")}`,
    );
    assert.deepEqual(
      lead.pi
        .getActiveTools()
        .filter((name: string) => name === "message_manager" || name === "message_chief"),
      ["message_chief"],
      "production Core /manager must activate only message_chief among supervisor tools",
    );
    assert.equal(ordinaryObservations, 1, "normal /manager re-observed a fresh-only Core session");
    assert.ok(
      ordinaryVerifications.some(
        (verification) => verification.binding === coreBinding && verification.persisted,
      ),
    );
    assert.equal(typeof leave.handler, "function");
    let leaveError: unknown;
    try {
      await leave.handler("", ctx);
    } catch (error) {
      leaveError = error;
    }
    assert.equal(leaveError, undefined, `captured /manager-leave error: ${String(leaveError)}`);
  } finally {
    await lead.events.get("session_shutdown")?.[0]?.({}, ctx);
  }
});
