import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CORE_A3_VERSION,
  coreA3Rpc,
  trustedHelper,
  withCoreA3Relay,
} from "../extension/core-a3-process.ts";
import { preparePiAuth, resolveConfiguredSmokeModel } from "../scripts/live-smoke-pi.ts";

const exec = promisify(execFile);

export function exactSmokeSelector(selector: string) {
  const match = /^([\w.-]+)\/([\w][\w./-]*):(off|minimal|low|medium|high|xhigh|max)$/.exec(
    selector,
  );
  if (!match) throw new Error("configure pi-herdsman.smoke-model as provider/model:thinking");
  const [, provider, id, thinking] = match;
  return { provider, model: id + ":" + thinking };
}

export async function launchAppLead(
  peer: string,
  exchange: (line: string) => Promise<string>,
  endpoint: string,
  selected: { pi: string; provider: string; model: string; helper: string; extension: string },
  staged: (lane: string, name: string) => void,
  prepare: (cwd: string, env: Record<string, string>) => Promise<void>,
) {
  const call = coreA3Rpc(exchange);
  const hello = await call("hello", { generation: 1 });
  const status = await call("server.status");
  const id = hello?.core?.id;
  if (
    hello?.generation !== 1 ||
    hello.version !== CORE_A3_VERSION ||
    status?.version !== CORE_A3_VERSION ||
    status?.core?.id !== id ||
    typeof id !== "string" ||
    !/^[a-f0-9]{32}$/.test(id) ||
    !Number.isSafeInteger(status.pid) ||
    String(status.pid) !== peer.split(":")[0] ||
    !isAbsolute(endpoint) ||
    normalize(endpoint) !== endpoint
  )
    throw new Error("Core handshake refused");

  const lane = mkdtempSync("/private/tmp/herdsman-core-lead-");
  const profile = join(lane, "profile");
  const sessions = join(lane, "sessions");
  const tmp = join(lane, "tmp");
  const home = join(lane, "home");
  const cwd = join(lane, "work");
  for (const dir of [profile, sessions, tmp, home, cwd]) mkdirSync(dir, { mode: 0o700 });
  const name = "a3-lead-" + randomBytes(10).toString("hex");
  const labels = { "herdr.space": name, "herdr.tab": name };
  const { pi, provider, model, helper, extension } = selected;
  const argv = [
    helper,
    "clean-pi-lead",
    pi,
    "--agent-dir",
    profile,
    "--session-dir",
    sessions,
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--extension",
    extension,
    "--provider",
    provider,
    "--model",
    model,
    "--no-tools",
    "--tools",
    "+delegate_agent",
  ];
  const env = {
    HOME: home,
    TMPDIR: tmp,
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: profile,
    PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_HERDSMAN_CORE_A3: "1",
    PI_HERDSMAN_CORE_A3_ID: id,
    PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
    PI_HERDSMAN_CORE_A3_PI: pi,
  };
  await prepare(cwd, env);
  staged(lane, name);
  const terminal = await call("terminal.run", {
    argv,
    cwd,
    name,
    no_parent: true,
    no_notify: true,
    keep: true,
    rm: false,
    wait: false,
    labels,
    env,
  });
  if (
    typeof terminal?.address !== "string" ||
    !/^t[0-9a-z]+$/.test(terminal.address) ||
    terminal.name !== name ||
    terminal.cwd !== cwd ||
    terminal.parent !== null ||
    terminal.rm !== false ||
    !Number.isSafeInteger(terminal.created_ms) ||
    !isDeepStrictEqual(terminal.argv, argv) ||
    terminal.labels?.["herdr.space"] !== name ||
    terminal.labels?.["herdr.tab"] !== name
  )
    throw new Error("Core launch reply identity mismatch");
  return terminal.address as string;
}

function canonicalFile(path: string | undefined, uid: number, executable: boolean): string {
  if (!path || !isAbsolute(path) || realpathSync(path) !== path) throw new Error();
  const file = lstatSync(path);
  if (
    !file.isFile() ||
    (file.uid !== 0 && file.uid !== uid) ||
    file.mode & 0o6022 ||
    (executable && !(file.mode & 0o111))
  )
    throw new Error();
  return path;
}

export function installedPi(home: string, uid: number): string {
  const base = join(home, ".local/share/pi");
  const pi = canonicalFile(realpathSync(join(base, "current/pi")), uid, true);
  if (pi !== join(base, "versions/1.8.0/pi")) throw new Error();
  const fd = openSync(pi, "r");
  try {
    // shortcut: the demonstrated install is thin Mach-O, extend for a supported universal build.
    const header = Buffer.alloc(16);
    const cpu = process.arch === "arm64" ? 0x0100000c : 0x01000007;
    if (
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.readUInt32LE(0) !== 0xfeedfacf ||
      header.readUInt32LE(4) !== cpu ||
      header.readUInt32LE(12) !== 2
    )
      throw new Error();
  } finally {
    closeSync(fd);
  }
  return pi;
}

async function main() {
  let target: { app: string; core: string; client: string };
  let selected: Parameters<typeof launchAppLead>[3];
  try {
    const uid = process.getuid?.();
    const helper = trustedHelper();
    if (!uid || !helper || process.argv.length !== 2) throw new Error();
    const home = realpathSync(userInfo().homedir);
    const app = canonicalFile("/Applications/Herdr.app/Contents/MacOS/Herdr", uid, true);
    const core = canonicalFile(
      realpathSync(join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core")),
      uid,
      true,
    );
    const pi = installedPi(home, uid);
    const extension = canonicalFile(
      join(dirname(fileURLToPath(import.meta.url)), "index.js"),
      uid,
      false,
    );
    target = { app, core, client: core };
    const configured = await resolveConfiguredSmokeModel(
      join(dirname(extension), ".."),
      (file, args, options) => exec(file, args, { ...options, timeout: 5000, maxBuffer: 4096 }),
    );
    selected = { pi, helper, extension, ...exactSmokeSelector(configured) };
  } catch {
    console.error(
      "Core Lead preflight refused: expected no arguments, a trusted local build, the installed App/Core/native Pi, and one exact pi-herdsman.smoke-model (see scripts/core-app-lead.md).",
    );
    process.exitCode = 1;
    return;
  }
  let staged = false;
  let checkingPi = false;
  try {
    const address = await withCoreA3Relay(target, undefined, (peer, exchange, endpoint) =>
      launchAppLead(
        peer,
        exchange,
        endpoint,
        selected,
        (lane, name) => {
          console.log("Private scratch lane:", lane);
          console.log("App space:", name);
          staged = true;
        },
        async (cwd, env) => {
          checkingPi = true;
          const { provider, model, helper, pi } = selected;
          const runPi = (args: string[], capture = false) => {
            const result = spawnSync(helper, ["clean-pi-lead", pi, ...args], {
              cwd,
              env,
              encoding: "utf8",
              stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"],
              timeout: 4000,
            });
            if (result.error || result.status !== 0) throw new Error("Pi check failed");
            return result.stdout;
          };
          const auth = await preparePiAuth(
            join(dirname(cwd), "profile", "auth.json"),
            provider + "/" + model,
            async (args) => runPi(args),
          );
          const [id = "", thinking] = model.split(":");
          const models = runPi(
            [
              "--no-extensions",
              "--no-skills",
              "--no-context-files",
              "--no-mcp",
              "--list-models",
              id,
            ],
            true,
          );
          if (
            !models.split("\n").some((line) => {
              const [p, m, , , reasoning] = line.trim().split(/\s+/);
              return p === provider && m === id && (thinking === "off" || reasoning === "yes");
            })
          )
            throw new Error("Exact Pi model unavailable");
          checkingPi = false;
          console.log("Pi auth preflight ready via", auth);
        },
      ),
    );
    console.log(
      "Core accepted terminal",
      address + ". Confirm Lead binding and the exact model and thinking level in App.",
    );
  } catch {
    console.error(
      staged
        ? "Core Lead launch unconfirmed. Keep the scratch lane and do not retry."
        : checkingPi
          ? "Core Lead refused before dispatch: the selected Pi model or auth is unavailable in the isolated lane."
          : "Core Lead refused before dispatch: could not establish the unique App-linked Core 0.1.23 and fresh state.",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  await main();
