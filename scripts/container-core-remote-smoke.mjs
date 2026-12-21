import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { herdrCoreCompletion, startHerdrCoreProvider } from "./herdr-core-smoke.mjs";
import { herdrCoreCases } from "./smoke-faux.mjs";

const exec = promisify(execFile);
const [pi, mode] = process.argv.slice(2);
assert.ok(["full", "restart", "damaged"].includes(mode));
const home = process.env.HOME;
const profile = join(home, ".pi/agent");
const runtime = "/run/pi-herdsman/" + process.getuid();
const path = "/opt/herdr-core/herdr-core";
const competitor = join(home, ".local/bin/herdr-core");
const endpoint = join(home, ".local/state/herdr-core/default/default.sock");
const client = await mkdtemp("/tmp/hc.");
const driver = "/tmp/core-smoke";
const clientEnv = {
  HOME: client,
  XDG_STATE_HOME: join(client, "state"),
  XDG_CONFIG_HOME: join(client, "config"),
  PATH: "/usr/bin:/bin",
};
const clientSocket = join(clientEnv.XDG_STATE_HOME, "herdr-core/default/default.sock");
const sshConfig = join(client, "ssh_config");
const herdr = "/usr/local/bin/herdr";
const tuiStatus = async () => JSON.parse(await ssh("server", herdr + " status --json")).server;
const admission = "Core ordinary Lead binding verified.";
const refused = "Herdsman startup blocked: Error: ";
const leadModel = "herdr-core-lead";
const agentModel = "herdr-core-agent";
const label = herdrCoreCases[0].labels[0];
let provider;
let observedChild;
let owned;
let attached = false;
let clientServer;

const run = async (command, args) =>
  (await exec(command, args, { env: clientEnv, timeout: 10000 })).stdout;
const core = (...args) => run(path, args);
const ssh = (...args) => run("ssh", ["-F", sshConfig, ...args]);
const get = async (target) => JSON.parse(await core("get", target));
const send = (target, command) => core("send", target, command);

async function wait(description, read) {
  const end = Date.now() + 20000;
  do {
    const result = await read();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + description);
}

async function processGeneration(pid) {
  try {
    const line = await readFile("/proc/" + pid + "/stat", "utf8");
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
    return fields[0] !== "Z" && fields[19]; // stat fields 3 (state) and 22 (starttime)
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    return false;
  }
}

async function listener(exe, socketPath = endpoint) {
  const socket = await lstat(socketPath);
  assert.ok(socket.isSocket() && socket.uid === process.getuid());
  const rows = (await readFile("/proc/net/unix", "utf8"))
    .trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/u))
    .filter((row) => row[3] === "00010000" && row[7] === socketPath);
  assert.equal(rows.length, 1, "one default listening Unix socket");
  const { pid, core: identity } = JSON.parse(
    socketPath === endpoint
      ? await ssh("server", path + " server status")
      : await core("server", "status"),
  );
  const start = await processGeneration(pid);
  assert.ok(start && /^[a-f0-9]{32}$/u.test(identity.id));
  assert.equal(await readlink("/proc/" + pid + "/exe"), exe);
  const fd = "/proc/" + pid + "/fd";
  assert.ok(
    (
      await Promise.all(
        (await readdir(fd)).map(async (entry) => {
          try {
            return await readlink(join(fd, entry));
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }),
      )
    ).includes("socket:[" + rows[0][6] + "]"),
    "server PID owns the listening socket",
  );
  return { pid, start, id: identity.id, inode: rows[0][6], exe };
}

async function verifyClient() {
  assert.deepEqual(
    await listener(path, clientSocket),
    clientServer,
    "isolated Core client changed",
  );
}

async function waitForExit(target, socket, name) {
  await wait(
    name + " exit and socket removal",
    async () =>
      (await processGeneration(target.pid)) !== target.start &&
      !lstatSync(socket, { throwIfNoEntry: false }),
  );
}

async function detach() {
  if (!attached) return;
  await verifyClient();
  await core("machine", "rm", "server");
  attached = false;
}

async function stop() {
  // Detach first to avoid a client redial during remote shutdown.
  const target = owned;
  owned = undefined; // Never retry a failed stop during final cleanup.
  await detach();
  if (!target) return;
  assert.deepEqual(await listener(target.exe), target, "refusing to stop another generation");
  await ssh("server", target.exe + " server stop");
  await waitForExit(target, endpoint, "owned default Core server");
}

async function ordinarySsh() {
  console.log("stage: real foreground Herdr on a sized ordinary SSH PTY");
  assert.equal((await tuiStatus()).running, false);
  const login = exec(
    "script",
    ["-qec", "stty rows 30 cols 100; exec ssh -tt -F " + sshConfig + " server", "/dev/null"],
    { env: { ...clientEnv, TERM: "xterm-256color" }, timeout: 30000 },
  );
  // Handle early command failure until the readiness check or final await reports it.
  const settled = login.catch(() => {});
  let screen = "";
  login.child.stdout.on("data", (data) => {
    screen += data;
  });
  try {
    const status = await wait("Herdr alternate screen and server readiness", async () => {
      if (login.child.exitCode !== null || login.child.signalCode !== null) {
        await login;
        throw new Error("SSH exited before Herdr startup");
      }
      if (!screen.includes("\x1b[?1049h")) return false;
      const current = await tuiStatus();
      return current.running && current;
    });
    // The login shell and Herdr can share a foreground process group.
    const rows = await run("ps", ["-C", "herdr", "-o", "pid=,pgid=,tpgid=,tty=,args="]);
    const clients = rows
      .trim()
      .split("\n")
      .map((row) => row.trim().split(/\s+/u))
      .filter(
        ([, group, foreground, tty, command]) =>
          group === foreground && tty.startsWith("pts/") && command === "herdr",
      );
    assert.equal(clients.length, 1, "one foreground Herdr client");
    const [pid, , , tty] = clients[0];
    assert.equal(await readlink("/proc/" + pid + "/exe"), herdr);
    assert.equal((await run("stty", ["-F", "/dev/" + tty, "size"])).trim(), "30 100");
    await ssh("server", herdr + " server stop");
    await wait(
      "Herdr client exit and server socket removal",
      async () =>
        !(await processGeneration(pid)) && !lstatSync(status.socket, { throwIfNoEntry: false }),
    );
    login.child.stdin.end("exit 0\n");
    await login;
    assert.equal((await tuiStatus()).running, false);
  } finally {
    if (login.child.exitCode === null) login.child.kill();
    await settled;
  }
}

async function addMachine() {
  await core("machine", "add", "--name", "server", "--via", "ssh -F " + sshConfig + " server");
  attached = true;
}

async function shell(name) {
  const launched = JSON.parse(await core("run", "--on", "server", "--name", name, "--bg"));
  assert.match(launched.address, /^(server\/)?t[0-9a-z]+$/u);
  const target = "server/" + launched.address.split("/").at(-1);
  await send(target, "echo REMOTE_BASH_READY");
  await wait("interactive default Bash", async () =>
    /^REMOTE_BASH_READY$/mu.test(await core("read", target)),
  );
  const terminal = await get(target);
  assert.equal(await readlink("/proc/" + terminal.pid + "/exe"), "/usr/bin/bash");
  assert.equal((await tuiStatus()).running, false, "Core Bash started nested Herdr");
  return target;
}

async function piReady(target, command = "pi", expected = admission) {
  await send(target, command);
  await wait(expected, async () => (await core("read", target)).includes(expected));
  const terminal = await get(target);
  assert.ok(terminal.foreground?.pid && terminal.foreground.pid !== terminal.pid);
  assert.equal(await readlink("/proc/" + terminal.foreground.pid + "/exe"), pi);
  if (expected !== admission) assert.ok(!(await core("read", target)).includes(admission));
  return terminal.foreground.pid;
}

async function entries(file) {
  const lines = (await readFile(file, "utf8")).split("\n");
  const tail = lines.pop();
  const committed = lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const name = basename(file)
        .slice(-64)
        .replace(/[^a-zA-Z0-9._-]/gu, "_");
      throw new Error("Malformed session JSONL at " + name + ":" + (index + 1));
    }
  });
  // Neither wait may accept a matching prefix while Pi is appending a record.
  return tail ? [] : committed;
}

async function sessions() {
  return (await readdir(join(profile, "sessions"), { recursive: true }))
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(profile, "sessions", name));
}

async function session(address) {
  for (const file of await sessions()) {
    const data = await entries(file);
    if (
      data.some(
        (entry) =>
          entry.customType === "pi-herdsman-ordinary-core-execution" &&
          entry.data.server.id === owned.id &&
          entry.data.process.address === address.split("/").at(-1),
      )
    )
      return { file, id: data[0].id };
  }
}

async function environment(pid) {
  return (await readFile("/proc/" + pid + "/environ", "utf8")).split("\0");
}

async function configureProvider() {
  provider = await startHerdrCoreProvider([leadModel, agentModel], async (body) => {
    const result = herdrCoreCompletion(body, [leadModel, agentModel]);
    if (body.model === agentModel) {
      // Supervision is mailbox-scoped: managed terminals are not native Core children.
      const live = JSON.parse(await ssh("server", path + " ls --json"));
      const terminals = (Array.isArray(live) ? live : live.terminals).filter(
        (t) => t.state === "live",
      );
      const details = await Promise.all(terminals.map((t) => get("server/" + t.address)));
      const children = details.filter((t) => t.argv[1] === "clean-pi-agent");
      assert.equal(children.length, 1, "one live managed Pi during the faux Agent request");
      const [child] = children;
      observedChild = child.address;
      assert.equal(child.argv[2], pi);
      assert.ok(
        (await environment(child.pid)).includes("TMPDIR=" + runtime),
        "private managed TMPDIR",
      );
    }
    return result;
  });
  const settings = join(profile, "settings.json");
  await writeFile(
    settings,
    JSON.stringify({
      ...JSON.parse(await readFile(settings, "utf8")),
      defaultProvider: "smoke-faux",
      defaultModel: leadModel,
    }),
  );
  await writeFile(
    join(profile, "models.json"),
    JSON.stringify({ providers: { "smoke-faux": provider.config } }),
  );
  await mkdir(join(profile, "agents"), { recursive: true });
  await writeFile(
    join(profile, "agents", label + ".md"),
    "---\nname: " +
      label +
      "\ndescription: Deterministic smoke leaf\nmodel: smoke-faux/" +
      agentModel +
      "\ntools: []\nagents: []\nnoExtensions: true\n---\n",
  );
}

async function managed(lead) {
  await send(lead, herdrCoreCases[0].prompt);
  const owner = await wait("durable ordinary Core binding", () => session(lead));
  const receipt = await wait("correlated faux Agent completion and native settlement", async () => {
    provider.verify();
    const list = await entries(owner.file);
    const receipts = list.filter(
      (entry) =>
        entry.customType === "pi-herdsman-agent-result" && entry.details?.agentLabel === label,
    );
    if (!receipts.length) return false;
    assert.equal(receipts.length, 1);
    const result = receipts[0].details;
    assert.equal(result.status, "completed");
    const settled = list.filter(
      (entry) =>
        entry.customType === "pi_herdsman_core_settled" &&
        entry.data?.runId === result.runId &&
        entry.data.requestId === result.requestId &&
        entry.data.address === result.paneId,
    );
    const replied = list.some(
      (entry) =>
        entry.message?.role === "assistant" &&
        entry.message.content?.some((part) => part.text === "HERDR_CORE_LEAD_COMPLETED"),
    );
    return settled.length === 1 && replied && result;
  });
  assert.equal(provider.requests.get(agentModel), 1);
  assert.equal("server/" + receipt.paneId, observedChild);
  const child = await get("server/" + receipt.paneId);
  assert.equal(child.state, "finished");
  assert.equal(child.exit_code, 0);
  assert.equal(child.argv[child.argv.indexOf("--session") + 1], receipt.piSessionFile);
}

const failures = [];
try {
  await core("server", "start");
  clientServer = await listener(path, clientSocket);
  await writeFile(
    sshConfig,
    [
      "Host server",
      "  HostName 127.0.0.1",
      "  User herdsman",
      "  BatchMode yes",
      "  IdentitiesOnly yes",
      "  IdentityAgent none",
      "  StrictHostKeyChecking yes",
      "  ConnectTimeout 5",
      "  GlobalKnownHostsFile /dev/null",
      "  UserKnownHostsFile " + driver + "/known_hosts",
      "  IdentityFile " + driver + "/id",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await copyFile(path, competitor);
  assert.equal((await ssh("server", "command -v herdr-core")).trim(), path);
  if (mode === "full") await ordinarySsh();

  console.log("stage: pinned Core machine connector cold-start via SSH (" + mode + ")");
  assert.equal(
    lstatSync(endpoint, { throwIfNoEntry: false }),
    undefined,
    "default endpoint already exists",
  );
  await addMachine();
  owned = await listener(path);
  const lead = await shell("lead");
  if (mode === "full") await configureProvider();
  const leadPid = await piReady(
    lead,
    "pi",
    mode === "damaged" ? refused + "Herdsman runtime directory unavailable" : admission,
  );
  assert.ok(
    !(await environment(leadPid)).includes("TMPDIR=" + runtime),
    "plain Pi did not inherit the managed TMPDIR",
  );
  if (mode !== "damaged") {
    // Remove and re-add the local machine connection; no server action in between.
    await detach();
    await addMachine();
    assert.deepEqual(
      await listener(path),
      owned,
      "machine reconnect replaced the default listener",
    );
    assert.equal((await get(lead)).state, "live");
    if (mode === "full") {
      console.log("stage: simulated managed launch from the SSH-created Lead");
      await managed(lead);
      await stop();
      console.log("stage: refusal of preexisting home Core server");
      await ssh("server", competitor + " server start");
      owned = await listener(competitor);
      await addMachine();
      const negative = await shell("negative");
      await piReady(negative, "pi", refused + "Core native transport closed");
      assert.deepEqual(
        await listener(competitor),
        owned,
        "refusal replaced or stopped the home server",
      );
    }
  }
} catch (error) {
  failures.push(error);
}

try {
  provider?.close();
} catch (error) {
  failures.push(error);
}
await stop().catch((error) => failures.push(error));
// If startup was uncertain, leave the state to disposable container teardown.
if (clientServer) {
  try {
    if (lstatSync(clientSocket, { throwIfNoEntry: false })) {
      await verifyClient();
      await core("server", "stop");
    }
    await waitForExit(clientServer, clientSocket, "isolated Core client");
    await rm(client, { recursive: true });
  } catch (error) {
    failures.push(error);
  }
}
if (failures.length === 1) throw failures[0];
if (failures.length) throw new AggregateError(failures, "Remote Core smoke and cleanup failed");
