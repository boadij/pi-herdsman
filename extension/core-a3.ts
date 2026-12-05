// Opt-in Core execution and exact native binding.
import { createHash } from "node:crypto";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { readPiSessionHeaderIdentity } from "./herdr.ts";
import { isDeepStrictEqual as equal } from "node:util";
import {
  CORE_A3_VERSION,
  coreA3ProcessSupported as darwinProcessSupported,
  coreA3Rpc,
  observeCoreA3Process as observeDarwinProcess,
  trustedHelper,
  withCoreA3Relay,
} from "./core-a3-process.ts";
import { readLinuxBirth } from "./lock.ts";
import { freshTerminalRootSessionId } from "./mailbox.ts";
import { TerminalLaunchUnverified } from "./terminal-backend.ts";

const CORE_A3_ENV = "PI_HERDSMAN_CORE_A3";
const ID = "PI_HERDSMAN_CORE_A3_ID";
const SOCKET = "PI_HERDSMAN_CORE_A3_SOCKET";
const PI = "PI_HERDSMAN_CORE_A3_PI";
const RESERVATION = "PI_HERDSMAN_CORE_A3_RESERVATION";
const PROFILE_PROOF = "PI_HERDSMAN_CORE_A3_PROFILE_PROOF";

export function detectTerminalEnvironment(env = process.env) {
  const legacy = env.HERDR_ENV === "1";
  if (env.HC_TERMINAL_ID !== undefined || env.HC_TERMINAL_SOCKET !== undefined) {
    if (Object.keys(env).some((key) => key.startsWith("HERDR_"))) return "conflict";
    return coreA3TerminalAddress(env) && env.HC_TERMINAL_SOCKET ? "core" : "incomplete";
  }
  if (coreA3PrototypeLaunch(env)) return "incomplete";
  return legacy ? "herdr" : undefined;
}

export function coreA3PrototypeLaunch(env = process.env): boolean {
  return Object.keys(env).some((key) => key.startsWith(CORE_A3_ENV));
}

export function coreA3TerminalAddress(env = process.env): string | undefined {
  const address = env.HC_TERMINAL_ID;
  return address && /^t[0-9a-z]+$/.test(address) ? address : undefined;
}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error("Core A3 binding refused: " + detail);
}

type CoreLaunchConfig = {
  endpoint: string;
  id: string;
  pi: string;
  profile: string;
  sessionDir: string;
  tmp: string;
  helper?: string;
  core?: string;
  normal?: { proof: string; path: string };
};

function settings(owner?: CoreA3Binding): CoreLaunchConfig {
  if (owner && isOrdinaryCoreOwner(owner)) {
    const { server, installed, session, process: execution } = owner;
    check(getAgentDir() === installed.profile, "effective Pi profile changed");
    return normalSettings(
      server.endpoint,
      server.id,
      installed,
      dirname(session.path),
      execution.cwd,
    );
  }
  const e = process.env;
  check(
    e[CORE_A3_ENV] === "1" && coreA3ProcessSupported() && !!process.getuid?.(),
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
    endpoint && endpoint === e.HC_TERMINAL_SOCKET && coreA3TerminalAddress(),
    "missing native endpoint/address",
  );
  check(id && /^[a-f0-9]{32}$/.test(id), "missing pinned Core ID");
  if (e[PROFILE_PROOF]) {
    check(
      e[RESERVATION] && pi && sessionDir && profile === getAgentDir(),
      "missing exact managed profile or reservation",
    );
    const home = realpathSync(userInfo().homedir);
    const uid = process.getuid!();
    const supportedPi = trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
    check(pi === supportedPi && process.execPath === pi, "managed Pi executable changed");
    return normalSettings(
      endpoint,
      id,
      {
        pi,
        core: trustedInstalledExecutable(
          join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
          uid,
        ),
        profile,
        proof: e[PROFILE_PROOF],
      },
      sessionDir,
      process.cwd(),
    );
  }
  check(
    pi && isAbsolute(pi) && realpathSync(pi) === pi && statSync(pi).isFile(),
    "missing pinned Pi executable",
  );
  check(
    profile && profile === getAgentDir() && sessionDir && tmp && tmpdir() === tmp,
    "missing isolated Pi profile, session directory or TMPDIR",
  );
  const lane = dirname(profile);
  for (const dir of [lane, profile, sessionDir, tmp]) {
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
  validateSocketDirectory(endpoint, lane);
  const helper = trustedHelper();
  check(process.platform !== "darwin" || helper, "missing trusted clean Pi launcher");
  return { endpoint, id, pi, profile, sessionDir, tmp, helper };
}

function validateSocketDirectory(endpoint: string, lane?: string) {
  const socketDir = dirname(endpoint);
  const parent = lstatSync(socketDir);
  check(
    isAbsolute(endpoint) &&
      realpathSync(socketDir) === socketDir &&
      parent.isDirectory() &&
      parent.uid === process.getuid!() &&
      !(parent.mode & 0o022) &&
      (process.platform === "darwin" ||
        (lane && (socketDir === lane || socketDir.startsWith(lane + sep)))),
    "noncanonical or untrusted endpoint directory",
  );
}

function socketIdentity(endpoint: string): string {
  const s = lstatSync(endpoint, { bigint: true });
  check(
    // Bun cannot realpath a socket leaf; lstat plus a canonical parent still rejects symlinks.
    s.isSocket() &&
      s.uid === BigInt(process.getuid!()) &&
      normalize(endpoint) === endpoint &&
      realpathSync(dirname(endpoint)) === dirname(endpoint),
    "invalid socket",
  );
  return String(s.dev) + ":" + String(s.ino);
}

function rpc(
  endpoint: string,
  method: "hello" | "server.status" | "terminal.get",
  params = {},
  signal?: AbortSignal,
): Promise<any> {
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

export type CoreA3ProcessDetail = "instance" | "execution" | "terminal";
export type CoreA3ProcessObservation =
  | { kind: "gone" | "unknown" }
  | {
      kind: "present";
      // Opaque per-platform instance identity, including across PID reuse.
      birth: string;
      uid: number;
      tty?: number;
      execution?: { exe: string; argv: string[]; cwd: string };
    };

// Only authoritative absence is "gone"; bracket details with a matching birth and UID.
function coreA3ProcessSupported(): boolean {
  return (
    process.platform === "linux" || (process.platform === "darwin" && darwinProcessSupported())
  );
}

function readLinuxProcessList(path: string): string[] {
  const data = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readFileSync(path),
  );
  if (!data) return [];
  if (!data.endsWith("\0")) throw new Error("Incomplete Linux process list");
  return data.slice(0, -1).split("\0");
}

function observeCoreA3Process(pid: number, detail: CoreA3ProcessDetail): CoreA3ProcessObservation {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: "unknown" };
  if (process.platform === "darwin") return observeDarwinProcess(pid, detail);
  try {
    const born = readLinuxBirth(pid);
    if (!born) return { kind: "gone" };
    const path = "/proc/" + pid;
    const uid = statSync(path).uid;
    const sample = { kind: "present", birth: born.bootId + ":" + born.startTicks, uid } as const;
    const execution =
      detail === "execution" && uid === process.getuid?.()
        ? {
            exe: readlinkSync(path + "/exe"),
            argv: readLinuxProcessList(path + "/cmdline"),
            cwd: readlinkSync(path + "/cwd"),
          }
        : undefined;
    if (statSync(path).uid !== uid || !equal(readLinuxBirth(pid), born)) return { kind: "unknown" };
    return { ...sample, execution };
  } catch {
    return { kind: "unknown" };
  }
}

function ownedProcess(pid: number, detail: CoreA3ProcessDetail) {
  check(Number.isSafeInteger(pid) && pid > 0, "invalid PID");
  const sample = observeCoreA3Process(pid, detail);
  check(
    sample.kind === "present" && sample.birth && sample.uid === process.getuid!(),
    "missing process instance or invalid owner",
  );
  return sample;
}

type Server = {
  endpoint: string;
  id: string;
  socket: string;
  pid: number;
  birth: string;
  peer?: string;
};
type ReadRpc = (
  method: "hello" | "server.status" | "terminal.get",
  params?: object,
) => Promise<any>;

async function withServer<T>(
  config: { endpoint: string; id?: string; core?: string },
  signal: AbortSignal | undefined,
  expected: Server | undefined,
  use: (binding: Server, call: ReadRpc, launch?: (params: object) => Promise<any>) => Promise<T>,
): Promise<T> {
  const { endpoint, core } = config;
  const socket = socketIdentity(endpoint);
  if (expected)
    check(
      expected.socket === socket && expected.endpoint === endpoint,
      "Core process instance changed",
    );
  const verify = async (
    call: ReadRpc,
    peer?: string,
    launch?: (params: object) => Promise<any>,
  ) => {
    if (expected) check(expected.peer === peer, "Core peer generation changed");
    const hello = await call("hello", { generation: 1 });
    const status = await call("server.status");
    const id = config.id ?? expected?.id ?? hello?.core?.id;
    check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id), "invalid Core ID");
    check(
      hello?.generation === 1 &&
        hello?.version === CORE_A3_VERSION &&
        hello.core?.id === id &&
        status?.core?.id === id &&
        (!peer ||
          (peer.split(":")[0] === String(status.pid) && status.version === CORE_A3_VERSION)) &&
        socketIdentity(endpoint) === socket,
      "Core instance changed or is not the pinned release",
    );
    const binding = {
      endpoint,
      id,
      socket,
      pid: status.pid as number,
      birth: ownedProcess(status.pid, "instance").birth,
      ...(peer ? { peer } : {}),
    };
    if (expected) check(equal(expected, binding), "Core process instance changed");
    return await use(binding, call, launch);
  };
  if (process.platform !== "darwin")
    return await verify((method, params) => rpc(endpoint, method, params, signal));
  return await withCoreA3Relay(
    core ? { endpoint, core } : endpoint,
    signal,
    async (peer, exchange) => {
      const call = coreA3Rpc(exchange);
      return await verify(
        call,
        peer,
        expected?.peer ? (params) => call("terminal.run", params) : undefined,
      );
    },
  );
}

type Session = { id: string; path: string };
type Process = {
  address: string;
  created: number;
  pid: number;
  birth: string;
  argv: string[];
  cwd: string;
};
export type CoreA3Binding = { server: Server; process: Process; session: Session };
type OrdinaryTerminal = { tty: number; launchPid: number; launchBirth: string };
export type OrdinaryCoreA3Binding = CoreA3Binding & {
  terminal: OrdinaryTerminal;
  installed: { core: string; pi: string; profile: string; proof: string };
};
function isOrdinaryCoreOwner(owner: CoreA3Binding): owner is OrdinaryCoreA3Binding {
  return "terminal" in owner && "installed" in owner;
}

type Reservation = { session: Session; owner: CoreA3Binding; runId: string };

function sessionHeader(session: Session, cwd: string) {
  check(
    realpathSync(session.path) === session.path && lstatSync(session.path).isFile(),
    "noncanonical session file",
  );
  const header = readPiSessionHeaderIdentity(session.path);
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

// Pi owns creation of a fresh file. Verify its intended path without materializing it.
export function ordinaryCoreA3Session(ctx: ExtensionContext): Session {
  const sm = ctx.sessionManager;
  const path = sm.getSessionFile();
  const dir = sm.getSessionDir();
  const id = sm.getSessionId();
  const header = sm.getHeader();
  check(
    ctx.mode === "tui" &&
      ctx.isProjectTrusted() &&
      ctx.cwd === process.cwd() &&
      id &&
      header?.type === "session" &&
      header.id === id &&
      header.cwd === ctx.cwd &&
      !header.parentSession &&
      path &&
      isAbsolute(path) &&
      normalize(path) === path &&
      dirname(path) === dir &&
      path.endsWith("_" + id + ".jsonl"),
    "fresh trusted interactive Pi session with native persistence required",
  );
  const directory = lstatSync(dir, { throwIfNoEntry: false });
  check(
    directory
      ? directory.isDirectory() && realpathSync(dir) === dir
      : realpathSync(dirname(dir)) === dirname(dir),
    "noncanonical native session directory",
  );
  check(!lstatSync(path, { throwIfNoEntry: false }), "Core does not restore existing sessions");
  return { id, path };
}

function trustedInstalledExecutable(path: string, uid: number) {
  const target = realpathSync(path);
  const stat = lstatSync(target);
  const owned = (s: typeof stat) => (s.uid === 0 || s.uid === uid) && !(s.mode & 0o022);
  check(
    stat.isFile() && owned(stat) && !(stat.mode & 0o6000) && !!(stat.mode & 0o111),
    "untrusted installed executable",
  );
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    const parent = lstatSync(dir);
    check(parent.isDirectory() && owned(parent), "untrusted executable directory");
    if (dirname(dir) === dir) return target;
  }
}

function observeOrdinaryTerminal(t: { pid: number }, pid: number, birth: string): OrdinaryTerminal {
  const current = ownedProcess(pid, "terminal");
  const launch = ownedProcess(t.pid, "terminal");
  check(
    current.birth === birth && current.tty !== undefined && current.tty === launch.tty,
    "Core terminal controlling device or Pi generation mismatch",
  );
  return { tty: current.tty, launchPid: t.pid, launchBirth: launch.birth };
}

function profileProof(cwd: string) {
  const checkout = lstatSync(cwd, { bigint: true });
  check(checkout.isDirectory() && realpathSync.native(cwd) === cwd, "noncanonical checkout");
  const helper = trustedHelper();
  check(helper, "native Core observer unavailable");
  const sha = createHash("sha256").update(readFileSync(helper)).digest("hex");
  return sha + ":" + checkout.dev + ":" + checkout.ino;
}

function normalSettings(
  endpoint: string,
  id: string,
  installed: OrdinaryCoreA3Binding["installed"],
  sessionDir: string,
  cwd: string,
): CoreLaunchConfig {
  const { core, pi, profile, proof } = installed;
  const home = realpathSync(userInfo().homedir);
  const tmp = realpathSync(tmpdir());
  const uid = process.getuid?.();
  const path = process.env.PATH;
  check(uid && process.env.HOME === home, "noncanonical Pi home");
  check(
    path && path.split(":").every((part) => isAbsolute(part)),
    "native Pi requires an absolute PATH",
  );
  for (const dir of [profile, sessionDir, tmp]) {
    const directory = lstatSync(dir);
    check(
      directory.isDirectory() &&
        directory.uid === uid &&
        !(directory.mode & 0o022) &&
        realpathSync(dir) === dir,
      "untrusted Pi profile, session directory or temporary directory",
    );
  }
  validateSocketDirectory(endpoint);
  check(profileProof(cwd) === proof, "admitted checkout or native Core observer changed");
  return {
    endpoint,
    id,
    core,
    pi,
    profile,
    sessionDir,
    tmp,
    helper: trustedHelper(),
    normal: { proof, path },
  };
}

export async function observeOrdinaryCoreA3Session(
  ctx: ExtensionContext,
): Promise<OrdinaryCoreA3Binding> {
  const uid = process.getuid?.();
  check(
    process.platform === "darwin" && uid && trustedHelper(),
    "native Core observer unavailable",
  );
  check(
    detectTerminalEnvironment() === "core" && !coreA3PrototypeLaunch(),
    "not an ordinary Core environment",
  );
  const address = coreA3TerminalAddress()!;
  const endpoint = process.env.HC_TERMINAL_SOCKET!;
  validateSocketDirectory(endpoint);
  const home = realpathSync(userInfo().homedir);
  const pi = trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
  check(
    pi === join(home, ".local/share/pi/versions/1.8.0/pi") && process.execPath === pi,
    "not the supported native Pi release",
  );
  const core = trustedInstalledExecutable(
    join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    uid,
  );
  const installed = { core, pi, profile: getAgentDir(), proof: profileProof(ctx.cwd) };
  const session = ordinaryCoreA3Session(ctx);
  const { birth, execution } = ownedProcess(process.pid, "execution");
  check(execution?.exe === pi && execution.cwd === ctx.cwd, "current Pi executable/cwd mismatch");
  return await withServer({ endpoint, core }, ctx.signal, undefined, async (server, call) => {
    const t = await call("terminal.get", { terminal: address });
    // The released foreground PID denotes the process group leader, not the original shell.
    check(
      t?.address === address &&
        t.state === "live" &&
        Number.isSafeInteger(t.created_ms) &&
        t.created_ms > 0 &&
        t.foreground?.pid === process.pid,
      "current Pi is not the exact Core foreground leader",
    );
    const terminal = observeOrdinaryTerminal(t, process.pid, birth);
    checkServerProcess(server);
    check(
      profileProof(ctx.cwd) === installed.proof && equal(ordinaryCoreA3Session(ctx), session),
      "current Pi execution changed",
    );
    return {
      server,
      session,
      terminal,
      installed,
      process: {
        address,
        created: t.created_ms,
        pid: process.pid,
        birth,
        argv: execution.argv,
        cwd: execution.cwd,
      },
    };
  });
}

function verifyOrdinaryContext(owner: OrdinaryCoreA3Binding, ctx: ExtensionContext) {
  const { installed, process: p, server, session } = owner;
  check(
    process.pid === p.pid &&
      ctx.cwd === p.cwd &&
      process.cwd() === p.cwd &&
      ctx.isProjectTrusted() &&
      ctx.sessionManager.getSessionId() === session.id &&
      ctx.sessionManager.getSessionFile() === session.path &&
      ctx.sessionManager.getHeader()?.id === session.id &&
      ctx.sessionManager.getHeader()?.cwd === p.cwd &&
      installed.profile === getAgentDir() &&
      detectTerminalEnvironment() === "core" &&
      !coreA3PrototypeLaunch() &&
      coreA3TerminalAddress() === p.address &&
      process.env.HC_TERMINAL_SOCKET === server.endpoint,
    "admitted Pi session or native environment changed",
  );
  check(
    profileProof(p.cwd) === installed.proof,
    "admitted checkout or native Core observer changed",
  );
}

function verifyOrdinaryTerminal(owner: OrdinaryCoreA3Binding, t: any, verifyArgv: boolean) {
  const { installed, process: p } = owner;
  check(
    t?.address === p.address && t.state === "live" && t.created_ms === p.created,
    "admitted Core terminal generation changed",
  );
  const { birth, execution } = ownedProcess(p.pid, "execution");
  check(
    birth === p.birth &&
      execution?.exe === installed.pi &&
      execution.cwd === p.cwd &&
      (!verifyArgv || equal(execution.argv, p.argv)),
    "admitted Pi execution changed",
  );
  check(
    equal(observeOrdinaryTerminal(t, p.pid, birth), owner.terminal),
    "admitted controlling terminal association changed",
  );
}

export async function verifyOrdinaryCoreA3Session(
  owner: OrdinaryCoreA3Binding,
  ctx: ExtensionContext,
  persisted: boolean,
): Promise<void> {
  verifyOrdinaryContext(owner, ctx);
  const { installed, process: p, server, session } = owner;
  await withServer(
    { endpoint: server.endpoint, core: installed.core },
    ctx.signal,
    server,
    async (connected, call) => {
      verifyOrdinaryTerminal(owner, await call("terminal.get", { terminal: p.address }), true);
      if (persisted || lstatSync(session.path, { throwIfNoEntry: false }))
        sessionHeader(session, p.cwd);
      checkServerProcess(connected);
      verifyOrdinaryContext(owner, ctx);
    },
  );
}

function sameTerminal(t: any, address: string, cwd: string, argv?: string[]) {
  check(
    t?.address === address &&
      t.cwd === cwd &&
      (process.platform === "darwin" || t.keep === false) &&
      t.rm === false &&
      t.parent === null &&
      Number.isSafeInteger(t.created_ms) &&
      (!argv || equal(t.argv, argv)),
    "terminal identity/configuration mismatch",
  );
}

function liveProcess(t: any, config: ReturnType<typeof settings>): Process {
  check(t.state === "live" && Array.isArray(t.argv), "not a live Pi terminal");
  if (config.helper)
    check(
      t.argv[0] === config.helper &&
        (t.argv[1] === "clean-pi-agent" || t.argv[1] === "clean-pi-lead"),
      "not the trusted clean Pi invocation",
    );
  const argv = config.helper ? t.argv.slice(2) : t.argv;
  check(argv[0] === config.pi, "not the pinned Pi invocation");
  const pid = t.pid as number;
  const { birth, execution } = ownedProcess(pid, "execution");
  check(
    execution?.exe === config.pi && execution.cwd === t.cwd && equal(execution.argv, argv),
    "process instance/argv/cwd mismatch",
  );
  return {
    address: t.address,
    created: t.created_ms,
    pid,
    birth,
    argv: t.argv,
    cwd: t.cwd,
  };
}

async function terminal(
  config: ReturnType<typeof settings>,
  expected: Server,
  address: string,
  signal?: AbortSignal,
) {
  check(/^t[0-9a-z]+$/.test(address), "invalid terminal address");
  return await withServer(config, signal, expected, async (binding, call) => {
    const result = await call("terminal.get", { terminal: address });
    checkServerProcess(binding);
    return result;
  });
}

function checkServerProcess(binding: Server) {
  check(
    socketIdentity(binding.endpoint) === binding.socket &&
      binding.birth === ownedProcess(binding.pid, "instance").birth,
    "Core changed during observation",
  );
}

let admittedServer: Server | undefined;

export async function observeCoreA3Session(
  ctx: ExtensionContext,
  persisted: boolean,
  expected = admittedServer,
): Promise<CoreA3Binding> {
  const config = settings();
  if (config.normal) check(ctx.isProjectTrusted(), "trusted managed checkout required");
  const session = nativeSession(ctx, config, persisted);
  const address = coreA3TerminalAddress()!;
  if (admittedServer) check(equal(admittedServer, expected), "Core admission already pinned");
  return await withServer(config, ctx.signal, expected, async (server, call) => {
    const t = await call("terminal.get", { terminal: address });
    sameTerminal(t, address, ctx.cwd);
    if (config.helper)
      check(
        t.argv?.[1] === (process.env[RESERVATION] ? "clean-pi-agent" : "clean-pi-lead"),
        "clean Pi role mismatch",
      );
    const current = liveProcess(t, config);
    checkServerProcess(server);
    check(
      current.pid === process.pid && equal(nativeSession(ctx, config, persisted), session),
      "current Pi execution changed",
    );
    if (server.peer) admittedServer = server;
    return { server, process: current, session };
  });
}

export function coreA3Workspace(coreId: string, rootSessionId: string): string {
  const scope = "core-" + coreId + "-" + rootSessionId;
  check(freshTerminalRootSessionId(scope) === rootSessionId, "invalid exact root scope");
  return scope;
}

export function coreA3SessionDirectory(owner?: CoreA3Binding): string {
  return owner && isOrdinaryCoreOwner(owner) ? dirname(owner.session.path) : settings().sessionDir;
}

export async function verifyCoreA3Child(
  ctx: ExtensionContext,
  runId: string,
  ownerId: string,
  workspace: string,
  rootSessionId: string | undefined,
  verifyManagedOwner?: (owner: CoreA3Binding) => void,
) {
  const value = process.env[RESERVATION];
  check(value, "missing launch reservation");
  const reserved = JSON.parse(value) as Reservation;
  const current = await observeCoreA3Session(ctx, true, reserved.owner.server);
  check(
    reserved.runId === runId &&
      reserved.owner.session.id === ownerId &&
      equal(reserved.session, current.session) &&
      equal(reserved.owner.server, current.server) &&
      current.process.address !== reserved.owner.process.address,
    "owner/run/reservation mismatch",
  );
  check(
    rootSessionId && coreA3Workspace(current.server.id, rootSessionId) === workspace,
    "Core instance or root scope mismatch",
  );
  const config = settings();
  if (rootSessionId === ownerId) {
    if (isOrdinaryCoreOwner(reserved.owner)) {
      const owner = reserved.owner;
      check(
        config.normal &&
          owner.installed.proof === config.normal.proof &&
          owner.installed.core === config.core &&
          owner.installed.pi === config.pi &&
          owner.installed.profile === config.profile &&
          owner.process.cwd === ctx.cwd &&
          dirname(owner.session.path) === config.sessionDir,
        "ordinary owner profile or checkout mismatch",
      );
      verifyOrdinaryTerminal(
        owner,
        await terminal(config, owner.server, owner.process.address, ctx.signal),
        false,
      );
      sessionHeader(owner.session, ctx.cwd);
    } else {
      check(
        !config.normal && (!config.helper || reserved.owner.process.argv[1] === "clean-pi-lead"),
        "owner is not a Lead",
      );
      await verifyCoreA3Live(reserved.owner, ctx.signal);
    }
  } else {
    check(
      rootSessionId && verifyManagedOwner && !isOrdinaryCoreOwner(reserved.owner),
      "managed owner workspace or root mismatch",
    );
    await verifyCoreA3Live(reserved.owner, ctx.signal);
    check(reserved.owner.process.argv[1] === "clean-pi-agent", "owner is not a managed Agent");
    verifyManagedOwner(reserved.owner);
  }
  return current;
}

export function assertCoreA3LaunchSupported(): void {
  check(
    process.platform === "darwin" && darwinProcessSupported(),
    "native launch transport unavailable",
  );
}

export async function launchCoreA3(
  owner: CoreA3Binding,
  session: Session,
  runId: string,
  extension: string,
  args: string[],
  env: string[],
  signal?: AbortSignal,
  authority?: {
    ctx: ExtensionContext;
    cwd: string;
    dispatchIfAuthorized(dispatch: () => void): void;
  },
): Promise<CoreA3Binding> {
  assertCoreA3LaunchSupported();
  const ordinary = isOrdinaryCoreOwner(owner) ? owner : undefined;
  if (ordinary) {
    check(authority, "missing ordinary launch authority");
    verifyOrdinaryContext(ordinary, authority.ctx);
  }
  const config = settings(owner);
  if (config.normal) {
    check(authority?.ctx.isProjectTrusted(), "trusted launch authority required");
    check(
      !args.some((arg, index) => arg === "--extension" && args[index + 1] !== "builtin:codemode"),
      "additional extensions are unsupported in the normal Core profile",
    );
  }
  const home = process.env.HOME;
  check(home && isAbsolute(home), "missing absolute owner HOME");
  check(
    owner.server.peer &&
      (ordinary || equal(owner.server, admittedServer)) &&
      owner.process.pid === process.pid &&
      owner.process.address === coreA3TerminalAddress() &&
      (!authority || authority.cwd === owner.process.cwd) &&
      dirname(owner.session.path) === config.sessionDir &&
      dirname(session.path) === config.sessionDir &&
      session.path !== owner.session.path &&
      session.id !== owner.session.id,
    "missing peer or exact launch sessions",
  );
  const argv = [
    ...(config.helper ? [config.helper, "clean-pi-agent"] : []),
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
    ...(config.normal && !args.includes("--no-extensions") ? ["--no-extensions"] : []),
    ...args,
  ];
  const childEnv = Object.fromEntries(
    env.map((entry) => {
      const index = entry.indexOf("=");
      check(index > 0, "invalid child environment");
      return [entry.slice(0, index), entry.slice(index + 1)];
    }),
  );
  let dispatched = false;
  try {
    return await withServer(config, signal, owner.server, async (server, call, launch) => {
      check(launch, "native launch transport unavailable");
      const p = owner.process;
      const current = await call("terminal.get", { terminal: p.address });
      if (ordinary) verifyOrdinaryTerminal(ordinary, current, true);
      else {
        sameTerminal(current, p.address, p.cwd, p.argv);
        check(equal(liveProcess(current, config), p), "live process generation mismatch");
      }
      const space = current.labels?.["herdr.space"];
      const name = "a3-" + runId.slice(0, 20);
      const reservationOwner = ordinary
        ? { ...ordinary, process: { ...p, argv: [] } } // Native user argv stays in the owning process.
        : owner;
      const params = {
        argv,
        cwd: p.cwd,
        name,
        no_parent: true,
        no_notify: true,
        keep: true,
        rm: false,
        wait: false,
        // Optional App display hints, not a placement guarantee or identity claim.
        ...(typeof space === "string" &&
          space && {
            labels: { "herdr.space": space, "herdr.tab": childEnv.PI_HERDSMAN_LABEL ?? name },
          }),
        env: {
          ...childEnv,
          [CORE_A3_ENV]: "1",
          [ID]: config.id,
          [SOCKET]: config.endpoint,
          [PI]: config.pi,
          [RESERVATION]: JSON.stringify({
            session,
            owner: reservationOwner,
            runId,
          } satisfies Reservation),
          [PROFILE_PROOF]: config.normal?.proof ?? "",
          ...(config.normal && { PATH: config.normal.path }),
          PI_CODING_AGENT_DIR: config.profile,
          PI_CODING_AGENT_SESSION_DIR: config.sessionDir,
          // Core inherits its own environment unless a launch explicitly overrides it.
          HOME: home,
          TMPDIR: config.tmp,
        },
      };
      let reply: Promise<any> | undefined;
      const dispatch = () => {
        check(!dispatched, "launch already dispatched");
        signal?.throwIfAborted();
        if (ordinary) verifyOrdinaryContext(ordinary, authority!.ctx);
        else if (config.normal)
          check(
            profileProof(p.cwd) === config.normal.proof,
            "admitted checkout or native Core observer changed",
          );
        sessionHeader(owner.session, p.cwd);
        sessionHeader(session, p.cwd);
        checkServerProcess(server);
        dispatched = true;
        reply = launch(params);
        // Authority lock release can fail after the request was submitted.
        void reply.catch(() => {});
      };
      if (authority) authority.dispatchIfAuthorized(dispatch);
      else dispatch();
      check(reply, "launch authority did not admit dispatch");
      const t = await reply;
      check(
        typeof t?.address === "string" && /^t[0-9a-z]+$/.test(t.address) && t.address !== p.address,
        "missing/ambiguous launch address",
      );
      sameTerminal(t, t.address, p.cwd, argv);
      const found = await call("terminal.get", { terminal: t.address });
      sameTerminal(found, t.address, p.cwd, argv);
      check(
        found.created_ms === t.created_ms && (t.pid === null || t.pid === found.pid),
        "launch generation changed",
      );
      checkServerProcess(server);
      return { server, process: liveProcess(found, config), session };
    });
  } catch (error) {
    if (!dispatched) throw error;
    throw new TerminalLaunchUnverified(
      "Core A3 launch outcome unverified; preserve reservation and do not retry",
      {
        cause: error,
      },
    );
  }
}

export async function verifyCoreA3Live(
  binding: CoreA3Binding,
  signal?: AbortSignal,
  owner = binding,
): Promise<void> {
  const config = settings(owner);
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
  owner = binding,
): Promise<boolean> {
  const config = settings(owner);
  const p = binding.process;
  const t = await terminal(config, binding.server, p.address, signal);
  sameTerminal(t, p.address, p.cwd, p.argv);
  check(t.created_ms === p.created, "settlement generation mismatch");
  if (t.state === "live") {
    check(equal(liveProcess(t, config), p), "settlement process changed");
    return false;
  }
  assertCleanCoreExit(t, p);
  return true;
}

function assertCleanCoreExit(t: any, p: Pick<Process, "pid" | "birth">): void {
  check(
    t.state === "finished" &&
      t.exit_code === 0 &&
      t.signal === null &&
      (process.platform !== "darwin" || t.reason === "exited"),
    "clean process exit unproven",
  );
  const current = observeCoreA3Process(p.pid, "instance");
  check(
    current.kind === "gone" ||
      (current.kind === "present" && current.birth && current.birth !== p.birth),
    "clean process exit unproven",
  );
}

// Read-only descendant observation. The ready envelope contains the launch
// generation, not a second copy of native argv. Never use this for control.
export async function observeCoreA3Agent(
  owner: CoreA3Binding,
  target: { address: string; cwd: string; session: Session },
  observed: unknown,
  signal?: AbortSignal,
): Promise<"live" | "exited"> {
  const config = settings(owner);
  const { address, cwd, session } = target;
  const proof = observed as ReturnType<typeof coreA3StartupProof> | undefined;
  const p = proof?.process;
  check(
    p &&
      equal(proof?.server, owner.server) &&
      equal(proof?.session, session) &&
      address !== owner.process.address &&
      p.address === address &&
      p.cwd === cwd &&
      Number.isSafeInteger(p.pid) &&
      p.pid > 0 &&
      typeof p.birth === "string" &&
      !!p.birth &&
      dirname(session.path) === config.sessionDir,
    "incompatible Agent observation proof",
  );
  const t = await terminal(config, owner.server, address, signal);
  sameTerminal(t, address, cwd);
  check(t.created_ms === p.created, "Agent observation generation mismatch");
  const offset = config.helper ? 2 : 0;
  check(
    (!config.helper || (t.argv?.[0] === config.helper && t.argv?.[1] === "clean-pi-agent")) &&
      t.argv?.[offset] === config.pi &&
      equal(t.argv.slice(offset + 1, offset + 7), [
        "--agent-dir",
        config.profile,
        "--session-dir",
        config.sessionDir,
        "--session",
        session.path,
      ]),
    "Agent observation session argv mismatch",
  );
  sessionHeader(session, cwd);
  if (t.state === "live") {
    const process = liveProcess(t, config);
    verifyCoreA3Startup({ server: owner.server, process, session }, observed);
    return "live";
  }
  assertCleanCoreExit(t, p);
  return "exited";
}
