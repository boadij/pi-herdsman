// Opt-in Core execution and exact native binding.
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { readPiSessionHeaderIdentity } from "./herdr.ts";
import { isDeepStrictEqual as equal } from "node:util";
import {
  CORE_VERSION,
  coreProcessSupported as darwinProcessSupported,
  coreRpc,
  observeCoreProcess,
  trustedHelper,
  withCoreRelay,
} from "./herdr-core-process.ts";
import { freshTerminalRootSessionId } from "./mailbox.ts";
import { sessionActivationLockPath } from "./lock.ts";
import { TerminalLaunchUnverified, type ExecutionObservation } from "./terminal-backend.ts";
import packageMetadata from "../package.json" with { type: "json" };

const PI = "PI_HERDSMAN_CORE_PI";
const RESERVATION = "PI_HERDSMAN_CORE_RESERVATION";
const PROFILE_PROOF = "PI_HERDSMAN_CORE_PROFILE_PROOF";
const CHECKOUT_PROOF = "PI_HERDSMAN_CORE_CHECKOUT_PROOF";

export function detectTerminalEnvironment(env = process.env) {
  const legacy = env.HERDR_ENV === "1";
  if (env.HC_TERMINAL_ID !== undefined || env.HC_TERMINAL_SOCKET !== undefined) {
    if (Object.keys(env).some((key) => key.startsWith("HERDR_"))) return "conflict";
    return coreTerminalAddress(env) && env.HC_TERMINAL_SOCKET ? "core" : "incomplete";
  }
  if (hasCoreManagedLaunch(env)) return "incomplete";
  return legacy ? "herdr" : undefined;
}

export function hasCoreManagedLaunch(env = process.env): boolean {
  return Object.keys(env).some((key) => key.startsWith("PI_HERDSMAN_CORE_"));
}

export function coreCoordinatorReservationRole(
  env = process.env,
): "assigned-lead" | "manager" | undefined {
  try {
    const kind = JSON.parse(env[RESERVATION] ?? "null")?.kind;
    return kind === "assigned-lead" || kind === "manager" ? kind : undefined;
  } catch {
    return undefined;
  }
}

export function ordinaryCoreRestoreReservation(env = process.env) {
  try {
    const value = JSON.parse(env[RESERVATION] ?? "null") as Reservation | null;
    return value?.kind === "ordinary-restore" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function hasCoreCoordinatorReservation(env = process.env): boolean {
  return coreCoordinatorReservationRole(env) !== undefined;
}

export function coreTerminalAddress(env = process.env): string | undefined {
  const address = env.HC_TERMINAL_ID;
  return address && /^t[0-9a-z]+$/.test(address) ? address : undefined;
}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error("Core binding refused: " + detail);
}

type CoreLaunchConfig = {
  endpoint: string;
  pi: string;
  profile: string;
  sessionDir: string;
  tmp: string;
  helper: string;
  core: string;
  proof: string;
  path: string;
};

function settings(owner?: CoreBinding): CoreLaunchConfig {
  if (owner && isOrdinaryCoreOwner(owner)) {
    const { server, installed, session, process: execution } = owner;
    check(getAgentDir() === installed.profile, "effective Pi profile changed");
    return normalSettings(server.endpoint, installed, dirname(session.path), execution.cwd);
  }
  const e = process.env;
  const endpoint = e.HC_TERMINAL_SOCKET;
  const profile = e.PI_CODING_AGENT_DIR;
  const sessionDir = e.PI_CODING_AGENT_SESSION_DIR;
  const proof = e[PROFILE_PROOF];
  const checkout = e[CHECKOUT_PROOF];
  check(detectTerminalEnvironment() === "core" && endpoint, "missing native endpoint/address");
  check(
    e[RESERVATION] && proof && checkout && profile && profile === getAgentDir() && sessionDir,
    "missing exact managed profile or reservation",
  );
  const home = realpathSync(userInfo().homedir);
  const uid = process.getuid!();
  const pi = trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
  check(e[PI] === pi && process.execPath === pi, "managed Pi executable changed");
  const core = trustedInstalledExecutable(
    join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    uid,
  );
  check(checkoutProof(process.cwd()) === checkout, "managed target checkout changed");
  return normalSettings(endpoint, { pi, core, profile, proof }, sessionDir, process.cwd());
}

function validateSocketDirectory(endpoint: string) {
  const socketDir = dirname(endpoint);
  const parent = lstatSync(socketDir);
  check(
    isAbsolute(endpoint) &&
      realpathSync(socketDir) === socketDir &&
      parent.isDirectory() &&
      parent.uid === process.getuid!() &&
      !(parent.mode & 0o022),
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

export type CoreProcessDetail = "instance" | "execution" | "terminal";
export type CoreProcessObservation =
  | { kind: "gone" | "unknown" }
  | {
      kind: "present";
      // Opaque per-platform instance identity, including across PID reuse.
      birth: string;
      uid: number;
      tty?: number;
      execution?: { exe: string; argv: string[]; cwd: string };
    };

function ownedProcess(pid: number, detail: CoreProcessDetail) {
  check(Number.isSafeInteger(pid) && pid > 0, "invalid PID");
  const sample = observeCoreProcess(pid, detail);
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
  peer: string;
};
type ReadRpc = (
  method: "hello" | "server.status" | "terminal.get",
  params?: object,
) => Promise<any>;

async function withServer<T>(
  config: { endpoint: string; core: string },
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
  return await withCoreRelay({ endpoint, core }, signal, async (peer, exchange) => {
    if (expected) check(expected.peer === peer, "Core peer generation changed");
    const call = coreRpc(exchange);
    const hello = await call("hello", { generation: 1 });
    const status = await call("server.status");
    const id = expected?.id ?? hello?.core?.id;
    check(typeof id === "string" && /^[a-f0-9]{32}$/.test(id), "invalid Core ID");
    check(
      hello?.generation === 1 &&
        hello?.version === CORE_VERSION &&
        hello.core?.id === id &&
        status?.core?.id === id &&
        peer.split(":")[0] === String(status.pid) &&
        status.version === CORE_VERSION &&
        socketIdentity(endpoint) === socket,
      "Core instance changed or is not the pinned release",
    );
    const binding = {
      endpoint,
      id,
      socket,
      pid: status.pid as number,
      birth: ownedProcess(status.pid, "instance").birth,
      peer,
    };
    if (expected) check(equal(expected, binding), "Core process instance changed");
    return await use(
      binding,
      call,
      expected ? (params) => call("terminal.run", params) : undefined,
    );
  });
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
export type CoreBinding = { server: Server; process: Process; session: Session };
type OrdinaryTerminal = { tty: number; launchPid: number; launchBirth: string };
export type OrdinaryCoreBinding = CoreBinding & {
  terminal: OrdinaryTerminal;
  restoreId?: string;
  installed: { core: string; pi: string; profile: string; proof: string; checkout: string };
};
function isOrdinaryCoreOwner(owner: CoreBinding): owner is OrdinaryCoreBinding {
  return "terminal" in owner && "installed" in owner;
}

type Reservation = {
  session: Session;
  owner: CoreBinding;
  runId: string;
  kind?: "assigned-lead" | "manager" | "ordinary-restore";
};

function sessionHeader(session: Session, cwd: string) {
  check(
    realpathSync(session.path) === session.path && lstatSync(session.path).isFile(),
    "noncanonical session file",
  );
  const header = readPiSessionHeaderIdentity(session.path);
  check(header?.id === session.id && header.cwd === cwd, "session header mismatch");
}

function nativeSession(ctx: ExtensionContext, config: ReturnType<typeof settings>): Session {
  const path = ctx.sessionManager.getSessionFile();
  const id = ctx.sessionManager.getSessionId();
  check(
    id && path && dirname(path) === config.sessionDir && ctx.cwd === process.cwd(),
    "native Pi session/file unavailable",
  );
  sessionHeader({ id, path }, ctx.cwd);
  return { id, path };
}

// Pi owns creation of a fresh file. Verify its intended path without materializing it.
export function ordinaryCoreSession(ctx: ExtensionContext): Session {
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

function profileProof(_cwd: string) {
  const helper = trustedHelper();
  check(helper, "native Core observer unavailable");
  return createHash("sha256").update(readFileSync(helper)).digest("hex");
}

function checkoutProof(cwd: string) {
  const checkout = lstatSync(cwd, { bigint: true });
  check(checkout.isDirectory() && realpathSync.native(cwd) === cwd, "noncanonical checkout");
  return String(checkout.dev) + ":" + String(checkout.ino);
}

function normalSettings(
  endpoint: string,
  installed: { core: string; pi: string; profile: string; proof: string },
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
  const helper = trustedHelper();
  check(helper && profileProof(cwd) === proof, "trusted native Core observer changed");
  return {
    endpoint,
    core,
    pi,
    profile,
    sessionDir,
    tmp,
    helper,
    proof,
    path,
  };
}

export async function observeOrdinaryCoreSession(
  ctx: ExtensionContext,
  restore?: NonNullable<ReturnType<typeof ordinaryCoreRestoreReservation>>,
): Promise<OrdinaryCoreBinding> {
  const uid = process.getuid?.();
  check(
    process.platform === "darwin" && uid && trustedHelper(),
    "native Core observer unavailable",
  );
  check(
    detectTerminalEnvironment() === "core" &&
      (restore ? equal(ordinaryCoreRestoreReservation(), restore) : !hasCoreManagedLaunch()),
    "not an ordinary Core environment",
  );
  const address = coreTerminalAddress()!;
  const endpoint = process.env.HC_TERMINAL_SOCKET!;
  validateSocketDirectory(endpoint);
  const home = realpathSync(userInfo().homedir);
  const pi = trustedInstalledExecutable(join(home, ".local/share/pi/current/pi"), uid);
  check(
    pi === join(home, ".local/share/pi/versions", packageMetadata.piHerdsman.runtime.pi, "pi") &&
      process.execPath === pi,
    "not the supported native Pi release",
  );
  const core = trustedInstalledExecutable(
    join(home, ".local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    uid,
  );
  const installed = {
    core,
    pi,
    profile: getAgentDir(),
    proof: profileProof(ctx.cwd),
    checkout: checkoutProof(ctx.cwd),
  };
  const exactSession = () => {
    if (!restore) return ordinaryCoreSession(ctx);
    check(ctx.mode === "tui", "interactive restore required");
    const session = nativeSession(ctx, settings());
    check(equal(session, restore.session), "ordinary restore session mismatch");
    return session;
  };
  const session = exactSession();
  const { birth, execution } = ownedProcess(process.pid, "execution");
  check(execution?.exe === pi && execution.cwd === ctx.cwd, "current Pi executable/cwd mismatch");
  return await withServer(
    { endpoint, core },
    ctx.signal,
    restore?.owner.server,
    async (server, call) => {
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
      if (restore) {
        sameTerminal(t, address, ctx.cwd);
        check(
          restoreInvocation(t.argv, settings(), session, restore.runId) &&
            liveProcess(t, settings(), true).pid === process.pid,
          "ordinary restore invocation mismatch",
        );
      }
      const terminal = observeOrdinaryTerminal(t, process.pid, birth);
      checkServerProcess(server);
      check(
        profileProof(ctx.cwd) === installed.proof &&
          checkoutProof(ctx.cwd) === installed.checkout &&
          equal(exactSession(), session),
        "current Pi execution changed",
      );
      return {
        server,
        session,
        terminal,
        ...(restore && { restoreId: restore.runId }),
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
    },
  );
}

function verifyOrdinaryContext(owner: OrdinaryCoreBinding, ctx: ExtensionContext) {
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
      (owner.restoreId
        ? ordinaryCoreRestoreReservation()?.runId === owner.restoreId &&
          equal(ordinaryCoreRestoreReservation()?.session, session)
        : !hasCoreManagedLaunch()) &&
      coreTerminalAddress() === p.address &&
      process.env.HC_TERMINAL_SOCKET === server.endpoint,
    "admitted Pi session or native environment changed",
  );
  check(
    profileProof(p.cwd) === installed.proof && checkoutProof(p.cwd) === installed.checkout,
    "admitted checkout or native Core observer changed",
  );
}

function verifyOrdinaryTerminal(owner: OrdinaryCoreBinding, t: any, verifyArgv: boolean) {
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

export async function verifyOrdinaryCoreSession(
  owner: OrdinaryCoreBinding,
  ctx: ExtensionContext,
  persisted: boolean,
  signal = ctx.signal,
): Promise<void> {
  verifyOrdinaryContext(owner, ctx);
  const { installed, process: p, server, session } = owner;
  await withServer(
    { endpoint: server.endpoint, core: installed.core },
    signal,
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
      t.rm === false &&
      t.parent === null &&
      Number.isSafeInteger(t.created_ms) &&
      (!argv || equal(t.argv, argv)),
    "terminal identity/configuration mismatch",
  );
}

function restoreInvocation(argv: unknown, config: CoreLaunchConfig, session: Session, id: string) {
  return (
    Array.isArray(argv) &&
    equal(argv.slice(0, 11), [
      config.helper,
      "restore-pi-lead",
      sessionActivationLockPath(session.path),
      id,
      config.pi,
      "--agent-dir",
      config.profile,
      "--session-dir",
      config.sessionDir,
      "--session",
      session.path,
    ])
  );
}

function liveProcess(t: any, config: CoreLaunchConfig, restore = false): Process {
  check(t.state === "live" && Array.isArray(t.argv), "not a live Pi terminal");
  check(
    t.argv[0] === config.helper && t.argv[1] === (restore ? "restore-pi-lead" : "clean-pi-agent"),
    "not the trusted clean Pi invocation",
  );
  const argv = t.argv.slice(restore ? 4 : 2);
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

export async function observeManagedCoreSession(
  ctx: ExtensionContext,
  expected = admittedServer,
): Promise<CoreBinding> {
  const config = settings();
  check(ctx.isProjectTrusted(), "trusted managed checkout required");
  const session = nativeSession(ctx, config);
  const address = coreTerminalAddress()!;
  if (admittedServer) check(equal(admittedServer, expected), "Core admission already pinned");
  return await withServer(config, ctx.signal, expected, async (server, call) => {
    const t = await call("terminal.get", { terminal: address });
    sameTerminal(t, address, ctx.cwd);
    const current = liveProcess(t, config);
    checkServerProcess(server);
    check(
      current.pid === process.pid && equal(nativeSession(ctx, config), session),
      "current Pi execution changed",
    );
    admittedServer = server;
    return { server, process: current, session };
  });
}

export function coreWorkspace(coreId: string, rootSessionId: string): string {
  const scope = "core-" + coreId + "-" + rootSessionId;
  check(freshTerminalRootSessionId(scope) === rootSessionId, "invalid exact root scope");
  return scope;
}

export function coreSessionDirectory(owner?: CoreBinding): string {
  return owner && isOrdinaryCoreOwner(owner) ? dirname(owner.session.path) : settings().sessionDir;
}

export async function verifyCoreChild(
  ctx: ExtensionContext,
  runId: string,
  ownerId: string,
  workspace: string,
  rootSessionId: string | undefined,
  verifyManagedOwner?: (owner: CoreBinding) => void,
  verifyAssignedOwner?: (owner: CoreBinding) => void,
) {
  const value = process.env[RESERVATION];
  check(value, "missing launch reservation");
  const reserved = JSON.parse(value) as Reservation;
  const current = await observeManagedCoreSession(ctx, reserved.owner.server);
  check(
    reserved.kind === undefined &&
      reserved.runId === runId &&
      reserved.owner.session.id === ownerId &&
      equal(reserved.session, current.session) &&
      equal(reserved.owner.server, current.server) &&
      current.process.address !== reserved.owner.process.address,
    "owner/run/reservation mismatch",
  );
  check(
    rootSessionId && coreWorkspace(current.server.id, rootSessionId) === workspace,
    "Core instance or root scope mismatch",
  );
  const config = settings();
  if (rootSessionId === ownerId) {
    const owner = reserved.owner;
    if (!isOrdinaryCoreOwner(owner)) {
      check(
        verifyAssignedOwner &&
          owner.process.cwd === ctx.cwd &&
          dirname(owner.session.path) === config.sessionDir,
        "assigned owner checkout mismatch",
      );
      await verifyCoreLive(owner, ctx.signal);
      verifyAssignedOwner(owner);
      return current;
    }
    check(
      owner.installed.proof === config.proof &&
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
      rootSessionId && verifyManagedOwner && !isOrdinaryCoreOwner(reserved.owner),
      "managed owner workspace or root mismatch",
    );
    await verifyCoreLive(reserved.owner, ctx.signal);
    check(reserved.owner.process.argv[1] === "clean-pi-agent", "owner is not a managed Agent");
    verifyManagedOwner(reserved.owner);
  }
  return current;
}

export async function verifyCoreCoordinatorOwner(
  ctx: ExtensionContext,
  ownerProof: CoreSessionProof,
): Promise<Pick<Reservation, "runId" | "session">> {
  check(hasCoreCoordinatorReservation(), "missing Coordinator reservation");
  const reserved = JSON.parse(process.env[RESERVATION]!) as Reservation;
  return verifyReservedCoreLauncher(ctx, reserved, ownerProof);
}

export async function verifyOrdinaryRestoreLauncher(
  ctx: ExtensionContext,
  owner: CoreSessionProof,
) {
  const reserved = ordinaryCoreRestoreReservation();
  check(reserved && isOrdinaryCoreOwner(reserved.owner), "missing ordinary restore launcher");
  await verifyReservedCoreLauncher(ctx, reserved, owner);
}

async function verifyReservedCoreLauncher(
  ctx: ExtensionContext,
  reserved: Reservation,
  ownerProof: CoreSessionProof,
) {
  const owner = reserved.owner;
  verifyCoreStartup(owner, ownerProof);
  if (!isOrdinaryCoreOwner(owner)) {
    check(reserved.kind === "assigned-lead", "Expected an ordinary Core Chief launcher");
    await verifyCoreLive(owner, ctx.signal);
    return { runId: reserved.runId, session: reserved.session };
  }
  const config = settings();
  check(
    owner.installed.core === config.core &&
      owner.installed.pi === config.pi &&
      owner.installed.profile === config.profile &&
      owner.installed.proof === config.proof,
    "Coordinator launcher installation mismatch",
  );
  verifyOrdinaryTerminal(
    owner,
    await terminal(config, ownerProof.server, owner.process.address, ctx.signal),
    false,
  );
  sessionHeader(owner.session, owner.process.cwd);
  return { runId: reserved.runId, session: reserved.session };
}

export async function verifyCoreCoordinator(
  ctx: ExtensionContext,
  launchId: string,
  ownerProof: CoreSessionProof,
): Promise<CoreSessionProof> {
  const reserved = await verifyCoreCoordinatorOwner(ctx, ownerProof);
  const current = await observeManagedCoreSession(ctx, ownerProof.server);
  check(
    reserved.runId === launchId &&
      equal(current.session, reserved.session) &&
      current.process.address !== ownerProof.process.address,
    "Coordinator reservation mismatch",
  );
  return coreStartupProof(current);
}

export function assertCoreLaunchSupported(): void {
  check(
    process.platform === "darwin" && darwinProcessSupported(),
    "native launch transport unavailable",
  );
}

export async function launchCore(
  owner: CoreBinding,
  session: Session,
  runId: string,
  extension: string,
  args: string[],
  env: string[],
  signal: AbortSignal | undefined,
  authority: {
    ctx: ExtensionContext;
    cwd: string;
    sessionDir: string;
    coordinatorRole?: "assigned-lead" | "manager";
    ordinaryRestore?: CoreSessionProof;
    dispatchIfAuthorized(dispatch: () => void): void;
  },
): Promise<CoreBinding> {
  assertCoreLaunchSupported();
  const ordinary = isOrdinaryCoreOwner(owner) ? owner : undefined;
  if (ordinary) {
    verifyOrdinaryContext(ordinary, authority.ctx);
  }
  const ownerConfig = settings(owner);
  const targetCheckout = checkoutProof(authority.cwd);
  const config = normalSettings(
    owner.server.endpoint,
    ordinary?.installed ?? {
      core: ownerConfig.core,
      pi: ownerConfig.pi,
      profile: ownerConfig.profile,
      proof: ownerConfig.proof,
    },
    authority.sessionDir,
    authority.cwd,
  );
  check(authority.ctx.isProjectTrusted(), "trusted launch authority required");
  const home = process.env.HOME;
  check(home && isAbsolute(home), "missing absolute owner HOME");
  check(
    owner.server.peer &&
      (ordinary || equal(owner.server, admittedServer)) &&
      owner.process.pid === process.pid &&
      owner.process.address === coreTerminalAddress() &&
      dirname(owner.session.path) === ownerConfig.sessionDir &&
      dirname(session.path) === authority.sessionDir &&
      realpathSync(authority.cwd) === authority.cwd &&
      session.path !== owner.session.path &&
      session.id !== owner.session.id,
    "missing peer or exact launch sessions",
  );
  const argv = [
    config.helper,
    ...(authority.ordinaryRestore
      ? ["restore-pi-lead", sessionActivationLockPath(session.path), runId]
      : ["clean-pi-agent"]),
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
    // Pi still loads explicit extensions from the prepared definition args.
    ...(!args.includes("--no-extensions") ? ["--no-extensions"] : []),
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
      if (authority.ordinaryRestore) {
        check(
          ordinary &&
            !authority.coordinatorRole &&
            equal(authority.ordinaryRestore.server, server) &&
            equal(authority.ordinaryRestore.session, session) &&
            authority.ordinaryRestore.process.cwd === authority.cwd &&
            authority.ordinaryRestore.process.address !== p.address,
          "ordinary restore authority mismatch",
        );
        await verifyPriorOrdinaryExit(call, authority.ordinaryRestore);
      }
      const space = current.labels?.["herdr.space"];
      const name = "agent-" + runId.slice(0, 20);
      const reservationOwner = ordinary
        ? { ...ordinary, process: { ...p, argv: [] } } // Native user argv stays in the owning process.
        : owner;
      const params = {
        argv,
        cwd: authority.cwd,
        name,
        no_parent: true,
        no_notify: true,
        keep: false,
        rm: false,
        wait: false,
        // Optional App display hints, not a placement guarantee or identity claim.
        ...(typeof space === "string" &&
          space && {
            labels: { "herdr.space": space, "herdr.tab": childEnv.PI_HERDSMAN_LABEL ?? name },
          }),
        env: {
          ...childEnv,
          [PI]: config.pi,
          [RESERVATION]: JSON.stringify({
            session,
            owner: reservationOwner,
            runId,
            ...(authority.ordinaryRestore
              ? { kind: "ordinary-restore" as const }
              : authority.coordinatorRole && { kind: authority.coordinatorRole }),
          } satisfies Reservation),
          [PROFILE_PROOF]: config.proof,
          [CHECKOUT_PROOF]: targetCheckout,
          PATH: config.path,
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
        if (ordinary) verifyOrdinaryContext(ordinary, authority.ctx);
        else check(profileProof(p.cwd) === ownerConfig.proof, "native Core observer changed");
        check(checkoutProof(authority.cwd) === targetCheckout, "target checkout changed");
        sessionHeader(owner.session, p.cwd);
        check(dirname(session.path) === authority.sessionDir, "target session directory mismatch");
        sessionHeader(session, authority.cwd);
        checkServerProcess(server);
        dispatched = true;
        reply = launch(params);
        // Authority lock release can fail after the request was submitted.
        void reply.catch(() => {});
      };
      authority.dispatchIfAuthorized(dispatch);
      check(reply, "launch authority did not admit dispatch");
      const t = await reply;
      check(
        typeof t?.address === "string" && /^t[0-9a-z]+$/.test(t.address) && t.address !== p.address,
        "missing/ambiguous launch address",
      );
      sameTerminal(t, t.address, authority.cwd, argv);
      const found = await call("terminal.get", { terminal: t.address });
      sameTerminal(found, t.address, authority.cwd, argv);
      check(
        found.created_ms === t.created_ms && (t.pid === null || t.pid === found.pid),
        "launch generation changed",
      );
      checkServerProcess(server);
      if (!authority.ordinaryRestore)
        return { server, process: liveProcess(found, config), session };
      // Core can acknowledge terminal.run while the bootstrap is still publishing the claim.
      // Observe the same generation through exec; never submit another launch.
      const birth = ownedProcess(found.pid, "instance").birth;
      for (let attempt = 0; attempt < 80; attempt++) {
        signal?.throwIfAborted();
        const sample = ownedProcess(found.pid, "execution");
        check(sample.birth === birth, "ordinary restore process generation changed before exec");
        if (sample.execution?.exe === config.pi) {
          const child = liveProcess(found, config, true);
          check(child.birth === birth, "ordinary restore process changed across exec");
          checkServerProcess(server);
          return { server, process: child, session };
        }
        check(
          sample.execution?.exe === config.helper &&
            sample.execution.cwd === authority.cwd &&
            equal(sample.execution.argv, argv),
          "unexpected ordinary restore bootstrap execution",
        );
        await delay(25, undefined, { signal });
        const current = await call("terminal.get", { terminal: found.address });
        sameTerminal(current, found.address, authority.cwd, argv);
        check(
          current.state === "live" &&
            current.pid === found.pid &&
            current.created_ms === found.created_ms,
          "ordinary restore terminal changed before exec",
        );
      }
      throw new Error("Ordinary restore exec unverified");
    });
  } catch (error) {
    if (!dispatched) throw error;
    throw new TerminalLaunchUnverified(
      "Core launch outcome unverified; preserve reservation and do not retry",
      {
        cause: error,
      },
    );
  }
}

async function boundCoreTerminal(
  config: CoreLaunchConfig,
  server: Server,
  p: Omit<Process, "argv">,
  signal?: AbortSignal,
  argv?: string[],
) {
  const t = await terminal(config, server, p.address, signal);
  sameTerminal(t, p.address, p.cwd, argv);
  check(t.created_ms === p.created, "live process generation mismatch");
  return t;
}

export async function verifyCoreLive(
  binding: CoreBinding,
  signal?: AbortSignal,
  owner = binding,
): Promise<void> {
  const config = settings(owner);
  const p = binding.process;
  const t = await boundCoreTerminal(config, binding.server, p, signal, p.argv);
  check(
    equal(liveProcess(t, config, p.argv[1] === "restore-pi-lead"), p),
    "live process generation mismatch",
  );
  sessionHeader(binding.session, p.cwd);
}

export type CoreSessionProof = Omit<CoreBinding, "process"> & { process: Omit<Process, "argv"> };

export async function verifyOrdinaryCoreRestoreExecution(
  owner: OrdinaryCoreBinding,
  proof: CoreSessionProof,
  launchId: string,
  extension: string,
  signal: AbortSignal,
) {
  const config = settings(owner);
  check(equal(proof.server, owner.server), "ordinary restore readiness server changed");
  const t = await boundCoreTerminal(config, owner.server, proof.process, signal);
  check(
    restoreInvocation(t.argv, config, proof.session, launchId) &&
      equal(t.argv.slice(11), [
        "--extension",
        extension,
        "--no-mcp",
        "--no-extensions",
        "--approve",
      ]),
    "ordinary restore readiness invocation mismatch",
  );
  verifyCoreStartup(
    { server: owner.server, session: proof.session, process: liveProcess(t, config, true) },
    proof,
  );
  sessionHeader(proof.session, proof.process.cwd);
}

export async function verifyCoreForeground(
  owner: CoreBinding,
  proof: CoreSessionProof,
  signal?: AbortSignal,
): Promise<void> {
  const config = settings(owner);
  const { server, process: p, session } = proof;
  check(equal(server, owner.server), "Core foreground runtime mismatch");
  const t = await terminal(config, server, p.address, signal);
  check(
    t?.address === p.address &&
      t.state === "live" &&
      t.created_ms === p.created &&
      t.foreground?.pid === p.pid,
    "Core foreground terminal changed",
  );
  const { birth, execution } = ownedProcess(p.pid, "execution");
  check(
    birth === p.birth && execution?.exe === config.pi && execution.cwd === p.cwd,
    "Core foreground process changed",
  );
  observeOrdinaryTerminal(t, p.pid, birth);
  sessionHeader(session, p.cwd);
}

// Live admission verifies argv independently; durable session proof does not carry it.
export function coreStartupProof(binding: CoreBinding): CoreSessionProof {
  const { address, birth, created, cwd, pid } = binding.process;
  return {
    server: binding.server,
    session: binding.session,
    process: { address, birth, created, cwd, pid },
  };
}

export function verifyCoreStartup(expected: CoreBinding, observed: unknown): void {
  check(
    equal(observed, coreStartupProof(expected)),
    "missing or mismatched managed startup binding",
  );
}

export function verifyCoreOwner(expected: CoreBinding, current: CoreBinding): void {
  check(equal(expected, current), "verified owner changed");
}

export async function observeBoundCoreExecution(
  binding: CoreBinding,
  signal?: AbortSignal,
  owner = binding,
): Promise<ExecutionObservation> {
  try {
    const config = settings(owner);
    const p = binding.process;
    const t = await boundCoreTerminal(config, binding.server, p, signal, p.argv);
    if (t.state === "live") {
      check(equal(liveProcess(t, config), p), "settlement process changed");
      return "live";
    }
    return coreExitObservation(t, p);
  } catch {
    signal?.throwIfAborted();
    return "unknown";
  }
}

function coreExitObservation(
  t: any,
  p: Pick<Process, "pid" | "birth">,
): Exclude<ExecutionObservation, "live"> {
  if (t.state !== "finished" || t.reason !== "exited") return "unknown";
  const clean = t.exit_code === 0 && t.signal === null;
  const abnormal =
    (Number.isSafeInteger(t.exit_code) && t.exit_code > 0 && t.signal === null) ||
    (t.exit_code === null && Number.isSafeInteger(t.signal) && t.signal > 0);
  if (!clean && !(abnormal && t.pid === p.pid && t.keep === false)) return "unknown";
  const current = observeCoreProcess(p.pid, "instance");
  if (
    current.kind !== "gone" &&
    !(current.kind === "present" && current.birth && current.birth !== p.birth)
  )
    return "unknown";
  return clean ? "clean_exit" : "lost";
}

async function verifyPriorOrdinaryExit(call: ReadRpc, prior: CoreSessionProof) {
  const p = prior.process;
  const t = await call("terminal.get", { terminal: p.address });
  sameTerminal(t, p.address, p.cwd);
  check(
    t.created_ms === p.created && t.pid === p.pid && t.keep === false,
    "prior ordinary terminal generation changed",
  );
  assertCleanCoreExit(t, p);
}

export async function verifyOrdinaryRestorePrior(
  binding: OrdinaryCoreBinding,
  prior: CoreSessionProof,
  signal?: AbortSignal,
) {
  check(
    equal(binding.server, prior.server) &&
      equal(binding.session, prior.session) &&
      prior.process.cwd === binding.process.cwd &&
      prior.process.address !== binding.process.address,
    "ordinary restore prior generation mismatch",
  );
  await withServer(settings(binding), signal, binding.server, async (server, call) => {
    await verifyPriorOrdinaryExit(call, prior);
    checkServerProcess(server);
  });
}

function assertCleanCoreExit(t: any, p: Pick<Process, "pid" | "birth">): void {
  check(coreExitObservation(t, p) === "clean_exit", "clean process exit unproven");
}

// Read-only descendant observation. The ready envelope contains the launch
// generation, not a second copy of native argv. Never use this for control.
type CoreAgentTarget = { address: string; cwd: string; session: Session; coordinator?: true };

// Use only after exact live observation, at a synchronous publication boundary.
export function assertCoreAgentGenerationCurrent(owner: CoreBinding, observed: unknown): void {
  const proof = observed as CoreSessionProof;
  check(equal(proof.server, owner.server), "Core Agent server changed");
  checkServerProcess(owner.server);
  check(
    ownedProcess(proof.process.pid, "instance").birth === proof.process.birth,
    "Core Agent generation changed before publication",
  );
}

export async function observeCoreAgent(
  owner: CoreBinding,
  target: CoreAgentTarget,
  observed: unknown,
  signal?: AbortSignal,
): Promise<"live" | "exited"> {
  const outcome = await exactCoreAgentObservation(owner, target, observed, signal);
  if (outcome === "live") return "live";
  check(outcome === "clean_exit", "clean process exit unproven");
  return "exited";
}

// Native evidence only: loss is not settlement or authorization to reopen the session.
export async function observeCoreAgentExecution(
  owner: CoreBinding,
  target: CoreAgentTarget,
  observed: unknown,
  signal?: AbortSignal,
): Promise<ExecutionObservation> {
  try {
    return await exactCoreAgentObservation(owner, target, observed, signal);
  } catch {
    signal?.throwIfAborted();
    return "unknown";
  }
}

export function verifyCoreAgentObservationProof(
  owner: CoreBinding,
  target: CoreAgentTarget,
  observed: unknown,
  config = settings(owner),
) {
  const { address, cwd, session } = target;
  const sessionDir = target.coordinator ? dirname(session.path) : config.sessionDir;
  const proof = observed as ReturnType<typeof coreStartupProof> | undefined;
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
      dirname(session.path) === sessionDir,
    "incompatible Agent observation proof",
  );
  return { p, sessionDir };
}

async function exactCoreAgentObservation(
  owner: CoreBinding,
  target: CoreAgentTarget,
  observed: unknown,
  signal?: AbortSignal,
): Promise<ExecutionObservation> {
  const config = settings(owner);
  const { cwd, session } = target;
  const { p, sessionDir } = verifyCoreAgentObservationProof(owner, target, observed, config);
  const t = await boundCoreTerminal(config, owner.server, p, signal);
  check(
    t.argv?.[0] === config.helper &&
      t.argv?.[1] === "clean-pi-agent" &&
      t.argv?.[2] === config.pi &&
      equal(t.argv.slice(3, 9), [
        "--agent-dir",
        config.profile,
        "--session-dir",
        sessionDir,
        "--session",
        session.path,
      ]),
    "Agent observation session argv mismatch",
  );
  sessionHeader(session, cwd);
  if (t.state === "live") {
    const process = liveProcess(t, config);
    verifyCoreStartup({ server: owner.server, process, session }, observed);
    return "live";
  }
  return coreExitObservation(t, p);
}
