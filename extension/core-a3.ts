// Disposable Linux-only A3 execution path; not a compatibility backend.
import {
  getAgentDir,
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, sep } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import { readLinuxBirth } from "./lock.ts";

const CORE_A3_ENV = "PI_HERDSMAN_CORE_A3";
const ID = "PI_HERDSMAN_CORE_A3_ID";
const SOCKET = "PI_HERDSMAN_CORE_A3_SOCKET";
const PI = "PI_HERDSMAN_CORE_A3_PI";
const RESERVATION = "PI_HERDSMAN_CORE_A3_RESERVATION";

export function coreA3Enabled(env = process.env): boolean {
  return env[CORE_A3_ENV] === "1";
}

export function managedPaneId(env = process.env): string | undefined {
  if (!coreA3Enabled(env)) return env.HERDR_PANE_ID;
  const address = env.HC_TERMINAL_ID;
  return address && /^t[0-9a-z]+$/.test(address) ? address : undefined;
}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error("Core A3 binding refused: " + detail);
}

function settings() {
  const e = process.env;
  check(
    coreA3Enabled() && process.platform === "linux" && !!process.getuid?.(),
    "unsupported environment",
  );
  check(!Object.keys(e).some((key) => key.startsWith("HERDR_")), "mixed terminal runtimes");
  const endpoint = e[SOCKET];
  const id = e[ID];
  const pi = e[PI];
  const profile = e.PI_CODING_AGENT_DIR;
  const sessionDir = e.PI_CODING_AGENT_SESSION_DIR;
  const tmp = e.TMPDIR;
  check(
    endpoint && endpoint === e.HC_TERMINAL_SOCKET && managedPaneId(),
    "missing native endpoint/address",
  );
  check(id && /^[a-f0-9]{32}$/.test(id), "missing pinned Core ID");
  check(
    pi && isAbsolute(pi) && realpathSync(pi) === pi && statSync(pi).isFile(),
    "missing pinned Pi executable",
  );
  check(
    profile && profile === getAgentDir() && sessionDir && tmp && tmpdir() === tmp,
    "missing isolated Pi profile, session directory or TMPDIR",
  );
  const lane = dirname(profile);
  for (const dir of [lane, profile, dirname(endpoint), sessionDir, tmp]) {
    const stat = lstatSync(dir);
    check(
      (dir === lane || dir.startsWith(lane + sep)) &&
        isAbsolute(dir) &&
        realpathSync(dir) === dir &&
        stat.isDirectory() &&
        stat.uid === process.getuid!() &&
        !(stat.mode & 0o077),
      "noncanonical or nonprivate lane directory",
    );
  }
  return { endpoint, id, pi, profile, sessionDir, tmp };
}

function socketIdentity(endpoint: string): string {
  const s = lstatSync(endpoint, { bigint: true });
  check(
    s.isSocket() && s.uid === BigInt(process.getuid!()) && realpathSync(endpoint) === endpoint,
    "invalid socket",
  );
  return String(s.dev) + ":" + String(s.ino);
}

function rpc(endpoint: string, method: string, params = {}, signal?: AbortSignal): Promise<any> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let buffer = "";
    const finish = (error?: Error, value?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(new Error("Core A3 RPC aborted: " + method));
    const timer = setTimeout(() => finish(new Error("Core A3 RPC timed out: " + method)), 5000);
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("error", finish);
    socket.on("end", () => finish(new Error("Core A3 RPC closed: " + method)));
    socket.on("connect", () =>
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n"),
    );
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      try {
        buffer += chunk;
        check(buffer.length < 1024 * 1024, "oversize RPC response");
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const response = JSON.parse(buffer.slice(0, end));
        check(
          response?.jsonrpc === "2.0" &&
            response.id === 1 &&
            !response.error &&
            Object.hasOwn(response, "result"),
          "RPC response rejected: " + method,
        );
        finish(undefined, response.result);
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

function birth(pid: number) {
  check(
    Number.isSafeInteger(pid) && pid > 0 && statSync("/proc/" + pid).uid === process.getuid!(),
    "invalid PID/owner",
  );
  const found = readLinuxBirth(pid);
  check(found, "missing process instance");
  return found;
}

async function server(config: ReturnType<typeof settings>, signal?: AbortSignal) {
  const { endpoint, id } = config;
  const socket = socketIdentity(endpoint);
  const hello = await rpc(endpoint, "hello", { generation: 1 }, signal);
  const status = await rpc(endpoint, "server.status", {}, signal);
  check(
    hello?.generation === 1 &&
      hello?.version === "0.1.23" &&
      hello.core?.id === id &&
      status?.core?.id === id &&
      socketIdentity(endpoint) === socket,
    "Core instance changed or is not the pinned release",
  );
  return { endpoint, id, socket, pid: status.pid as number, birth: birth(status.pid) };
}

type Server = Awaited<ReturnType<typeof server>>;
type Session = { id: string; path: string };
type Process = {
  address: string;
  created: number;
  pid: number;
  birth: ReturnType<typeof birth>;
  argv: string[];
  cwd: string;
};
export type CoreA3Binding = { server: Server; process: Process; session: Session };
type Reservation = { session: Session; owner: CoreA3Binding; runId: string };

function sessionHeader(session: Session, cwd: string) {
  check(
    realpathSync(session.path) === session.path && lstatSync(session.path).isFile(),
    "noncanonical session file",
  );
  const header = SessionManager.open(session.path).getHeader();
  check(header?.id === session.id && header.cwd === cwd, "session header mismatch");
}

function nativeSession(
  ctx: ExtensionContext,
  config: ReturnType<typeof settings>,
  persisted: boolean,
): Session {
  const path = ctx.sessionManager.getSessionFile();
  const id = ctx.sessionManager.getSessionId();
  check(
    id && path && dirname(path) === config.sessionDir && ctx.cwd === process.cwd(),
    "native Pi session/file unavailable",
  );
  if (persisted || statSync(path, { throwIfNoEntry: false })) sessionHeader({ id, path }, ctx.cwd);
  return { id, path };
}

function sameTerminal(t: any, address: string, cwd: string, argv?: string[]) {
  check(
    t?.address === address &&
      t.cwd === cwd &&
      t.keep === false &&
      t.rm === false &&
      t.parent === null &&
      Number.isSafeInteger(t.created_ms) &&
      (!argv || equal(t.argv, argv)),
    "terminal identity/configuration mismatch",
  );
}

function liveProcess(t: any, config: ReturnType<typeof settings>): Process {
  check(
    t.state === "live" && Array.isArray(t.argv) && t.argv[0] === config.pi,
    "not a live direct Pi terminal",
  );
  const pid = t.pid as number;
  const born = birth(pid);
  const proc = "/proc/" + pid;
  const argv = readFileSync(proc + "/cmdline", "utf8")
    .split("\0")
    .slice(0, -1);
  check(
    readlinkSync(proc + "/exe") === config.pi &&
      readlinkSync(proc + "/cwd") === t.cwd &&
      equal(argv, t.argv) &&
      equal(born, birth(pid)),
    "process instance/argv/cwd mismatch",
  );
  return { address: t.address, created: t.created_ms, pid, birth: born, argv, cwd: t.cwd };
}

async function terminal(
  config: ReturnType<typeof settings>,
  expected: Server,
  address: string,
  signal?: AbortSignal,
) {
  check(
    /^t[0-9a-z]+$/.test(address) && equal(expected, await server(config, signal)),
    "Core process instance changed",
  );
  const result = await rpc(config.endpoint, "terminal.get", { terminal: address }, signal);
  check(
    socketIdentity(config.endpoint) === expected.socket &&
      equal(expected.birth, birth(expected.pid)),
    "Core changed during observation",
  );
  return result;
}

export async function observeCoreA3Session(
  ctx: ExtensionContext,
  persisted: boolean,
): Promise<CoreA3Binding> {
  const config = settings();
  const session = nativeSession(ctx, config, persisted);
  const currentServer = await server(config, ctx.signal);
  const address = managedPaneId()!;
  const t = await terminal(config, currentServer, address, ctx.signal);
  sameTerminal(t, address, ctx.cwd);
  const current = liveProcess(t, config);
  check(
    current.pid === process.pid && equal(nativeSession(ctx, config, persisted), session),
    "current Pi execution changed",
  );
  return { server: currentServer, process: current, session };
}

export function coreA3Workspace(owner: CoreA3Binding): string {
  return "core-a3-" + owner.server.id + "-" + owner.process.address;
}

export function coreA3SessionDirectory(): string {
  return settings().sessionDir;
}

export async function verifyCoreA3Child(
  ctx: ExtensionContext,
  runId: string,
  ownerId: string,
  workspace: string,
  rootSessionId: string | undefined,
) {
  const value = process.env[RESERVATION];
  check(value, "missing launch reservation");
  const reserved = JSON.parse(value) as Reservation;
  const current = await observeCoreA3Session(ctx, true);
  check(
    reserved.runId === runId &&
      reserved.owner.session.id === ownerId &&
      equal(reserved.session, current.session) &&
      equal(reserved.owner.server, current.server) &&
      current.process.address !== reserved.owner.process.address,
    "owner/run/reservation mismatch",
  );
  await verifyCoreA3Live(reserved.owner, ctx.signal);
  if (rootSessionId === ownerId) {
    check(coreA3Workspace(reserved.owner) === workspace, "Lead workspace mismatch");
  } else {
    const p = reserved.owner.process;
    const env = readFileSync("/proc/" + p.pid + "/environ", "utf8").split("\0");
    check(
      rootSessionId &&
        equal(p.birth, birth(p.pid)) &&
        env.includes("PI_HERDSMAN_ROOT_SESSION_ID=" + rootSessionId) &&
        env.includes("PI_HERDSMAN_WORKSPACE_ID=" + workspace) &&
        env.includes("PI_HERDSMAN_DEPTH=1"),
      "managed owner workspace/root mismatch",
    );
  }
  return current;
}

export async function launchCoreA3(
  owner: CoreA3Binding,
  session: Session,
  runId: string,
  extension: string,
  args: string[],
  env: string[],
  signal?: AbortSignal,
): Promise<CoreA3Binding> {
  const config = settings();
  await verifyCoreA3Live(owner, signal);
  sessionHeader(session, owner.process.cwd);
  const argv = [
    config.pi,
    "--agent-dir",
    config.profile,
    "--session-dir",
    config.sessionDir,
    "--session",
    session.path,
    "--extension",
    extension,
    "--no-mcp",
    ...args,
  ];
  const childEnv = Object.fromEntries(
    env.map((entry) => {
      const index = entry.indexOf("=");
      return [entry.slice(0, index), entry.slice(index + 1)];
    }),
  );
  const t = await rpc(
    config.endpoint,
    "terminal.run",
    {
      argv,
      cwd: owner.process.cwd,
      name: "a3-" + runId.slice(0, 20),
      no_parent: true,
      no_notify: true,
      keep: false,
      rm: false,
      wait: false,
      env: {
        ...childEnv,
        [CORE_A3_ENV]: "1",
        [ID]: config.id,
        [SOCKET]: config.endpoint,
        [PI]: config.pi,
        [RESERVATION]: JSON.stringify({ session, owner, runId } satisfies Reservation),
        PI_CODING_AGENT_DIR: config.profile,
        PI_CODING_AGENT_SESSION_DIR: config.sessionDir,
        TMPDIR: config.tmp,
      },
    },
    signal,
  );
  check(
    typeof t?.address === "string" && t.address !== owner.process.address,
    "missing/ambiguous launch address",
  );
  sameTerminal(t, t.address, owner.process.cwd, argv);
  const found = await terminal(config, owner.server, t.address, signal);
  sameTerminal(found, t.address, owner.process.cwd, argv);
  check(
    found.created_ms === t.created_ms && (t.pid === null || t.pid === found.pid),
    "launch generation changed",
  );
  return { server: owner.server, process: liveProcess(found, config), session };
}

export async function verifyCoreA3Live(
  binding: CoreA3Binding,
  signal?: AbortSignal,
): Promise<void> {
  const config = settings();
  const p = binding.process;
  const t = await terminal(config, binding.server, p.address, signal);
  sameTerminal(t, p.address, p.cwd, p.argv);
  check(equal(liveProcess(t, config), p), "live process generation mismatch");
  sessionHeader(binding.session, p.cwd);
}

// argv is verified independently on both sides. Don't duplicate it in the
// bounded startup envelope, which already carries the assignment identity.
export function coreA3StartupProof(binding: CoreA3Binding) {
  const { argv: _argv, ...process } = binding.process;
  return { ...binding, process };
}

export function verifyCoreA3Startup(expected: CoreA3Binding, observed: unknown): void {
  check(
    equal(observed, coreA3StartupProof(expected)),
    "missing or mismatched managed startup binding",
  );
}

export function verifyCoreA3Owner(expected: CoreA3Binding, current: CoreA3Binding): void {
  check(equal(expected, current), "verified owner changed");
}

export async function coreA3Settled(
  binding: CoreA3Binding,
  signal?: AbortSignal,
): Promise<boolean> {
  const config = settings();
  const p = binding.process;
  const t = await terminal(config, binding.server, p.address, signal);
  sameTerminal(t, p.address, p.cwd, p.argv);
  check(t.created_ms === p.created, "settlement generation mismatch");
  if (t.state === "live") {
    check(equal(liveProcess(t, config), p), "settlement process changed");
    return false;
  }
  check(
    t.state === "finished" &&
      t.exit_code === 0 &&
      t.signal === null &&
      !equal(readLinuxBirth(p.pid), p.birth),
    "clean process exit unproven",
  );
  return true;
}
