import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CORE_A3_VERSION,
  coreA3Rpc,
  trustedHelper,
  withCoreA3Relay,
} from "../extension/core-a3-process.ts";

const usage =
  "Usage: node dist/core-app-lead.js --app <app-exe> --core <server-exe> [--core-client <client-exe>] --pi <pi-exe> --provider <id> --model <exact-id>";

export async function launchAppLead(
  peer: string,
  exchange: (line: string) => Promise<string>,
  endpoint: string,
  selected: { pi: string; provider: string; model: string; helper: string; extension: string },
  staged: (lane: string, name: string) => void,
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
    env: {
      HOME: home,
      TMPDIR: tmp,
      PI_CODING_AGENT_DIR: profile,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_HERDSMAN_CORE_A3: "1",
      PI_HERDSMAN_CORE_A3_ID: id,
      PI_HERDSMAN_CORE_A3_SOCKET: endpoint,
      PI_HERDSMAN_CORE_A3_PI: pi,
    },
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

async function main() {
  let target: { app: string; core: string; client: string };
  let selected: Parameters<typeof launchAppLead>[3];
  try {
    const { values, tokens } = parseArgs({
      options: {
        app: { type: "string" },
        core: { type: "string" },
        "core-client": { type: "string" },
        pi: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
      },
      tokens: true,
    });
    if (
      new Set(tokens.map((token) => token.kind === "option" && token.name)).size !==
        tokens.length ||
      !values.provider ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(values.provider) ||
      !values.model ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(values.model)
    )
      throw new Error();
    const uid = process.getuid?.();
    const helper = trustedHelper();
    if (!uid || !helper) throw new Error();
    const app = canonicalFile(values.app, uid, true);
    const core = canonicalFile(values.core, uid, true);
    const client = canonicalFile(values["core-client"] ?? core, uid, true);
    const pi = canonicalFile(values.pi, uid, true);
    const extension = canonicalFile(
      join(dirname(fileURLToPath(import.meta.url)), "index.js"),
      uid,
      false,
    );
    target = { app, core, client };
    selected = { pi, helper, extension, provider: values.provider, model: values.model };
  } catch {
    console.error(
      "Core Lead preflight refused: use a local trusted build, a non-root macOS account and canonical executable paths.\n" +
        usage,
    );
    process.exitCode = 1;
    return;
  }
  let staged = false;
  try {
    const address = await withCoreA3Relay(target, undefined, (peer, exchange, endpoint) =>
      launchAppLead(peer, exchange, endpoint, selected, (lane, name) => {
        console.log("Private scratch lane:", lane);
        console.log("App space:", name);
        staged = true;
      }),
    );
    console.log(
      "Core accepted terminal",
      address + ". Confirm Lead startup in App before using Pi's /login in this scratch profile.",
    );
  } catch {
    console.error(
      staged
        ? "Core Lead launch unconfirmed. Keep the scratch lane and do not retry."
        : "Core Lead refused before dispatch: could not establish the unique App-linked Core 0.1.23 and fresh state.",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  await main();
