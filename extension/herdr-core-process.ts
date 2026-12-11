import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import packageMetadata from "../package.json" with { type: "json" };
import type { CoreProcessDetail, CoreProcessObservation } from "./herdr-core.ts";

const outputLimit = 1024 * 1024 + 8192;

export function trustedHelper(): string | undefined {
  const { platform, arch } = process;
  if ((platform !== "darwin" && platform !== "linux") || (arch !== "arm64" && arch !== "x64"))
    return;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  try {
    // The installation must be trusted (including its ACLs), as it is for the JS bundle.
    // Resolve the installed module, never a workdir- or environment-selected executable.
    const directory = dirname(realpathSync(fileURLToPath(import.meta.url)));
    const helper = join(directory, `herdr-core-observer-${platform}-${arch}`);
    const file = lstatSync(helper);
    const trusted = (stat: { uid: number; mode: number }) =>
      (stat.uid === 0 || stat.uid === uid) && (stat.mode & 0o022) === 0;
    if (!file.isFile() || !trusted(file) || (file.mode & 0o6000) !== 0 || (file.mode & 0o111) === 0)
      return;
    for (let path = directory; ; path = dirname(path)) {
      const parent = lstatSync(path);
      if (!parent.isDirectory() || !trusted(parent)) return;
      if (dirname(path) === path) return helper;
    }
  } catch {
    return;
  }
}

export function coreProcessSupported(): boolean {
  return trustedHelper() !== undefined;
}

function isLinuxBirth(birth: string): boolean {
  const match =
    /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(0|[1-9][0-9]{0,19})(?![\s\S])/.exec(birth);
  return match !== null && BigInt(match[1]!) <= 0xffffffffffffffffn;
}

export function isCoreRelayPeer(peer: string, platform = process.platform): boolean {
  const separator = peer.indexOf(":");
  if (separator === -1) return false;
  const pid = peer.slice(0, separator);
  if (!/^[1-9][0-9]{0,9}$/.test(pid) || Number(pid) > 0x7fffffff) return false;
  const generation = peer.slice(separator + 1);
  if (platform === "linux") return isLinuxBirth(generation);
  return (
    platform === "darwin" &&
    /^[1-9][0-9]{0,9}$/.test(generation) &&
    Number(generation) <= 0xffffffff
  );
}

export function parseCoreProcessSnapshot(
  output: Buffer,
  detail: CoreProcessDetail,
  platform = process.platform,
): CoreProcessObservation {
  if (platform !== "darwin" && platform !== "linux") return { kind: "unknown" };
  if (output.length > outputLimit || output.at(-1) !== 0) return { kind: "unknown" };
  let fields: string[];
  try {
    // ignoreBOM preserves an initial BOM as data rather than dropping it.
    fields = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(output.subarray(0, -1))
      .split("\0");
  } catch {
    return { kind: "unknown" };
  }
  if (fields.length === 1 && fields[0] === "gone") return { kind: "gone" };
  const [kind, birth, owner, exe, cwd, count, ...argv] = fields;
  if (
    kind !== "present" ||
    !birth ||
    (platform === "linux"
      ? !isLinuxBirth(birth)
      : !/^[1-9][0-9]{0,19}:(?:0|[1-9][0-9]{0,5})(?![\s\S])/.test(birth) ||
        BigInt(birth.split(":")[0]!) > 0xffffffffffffffffn) ||
    !/^(?:0|[1-9][0-9]{0,9})(?![\s\S])/.test(owner ?? "") ||
    Number(owner) > 0xffffffff
  )
    return { kind: "unknown" };
  const present = { kind: "present", birth, uid: Number(owner) } as const;
  if (detail === "terminal") {
    if (fields.length !== 4 || !/^(?:0|[1-9][0-9]{0,9})$/.test(exe ?? ""))
      return { kind: "unknown" };
    const tty = Number(exe);
    const hasTerminal = platform === "linux" ? tty > 0 && tty <= 0xffffffff : tty < 0xffffffff;
    return hasTerminal ? { ...present, tty } : { kind: "unknown" };
  }
  if (fields.length === 3) return present;
  if (
    detail !== "execution" ||
    !exe?.startsWith("/") ||
    !cwd?.startsWith("/") ||
    count !== String(argv.length) ||
    !argv[0] ||
    argv.length > 4096
  )
    return { kind: "unknown" };
  return { ...present, execution: { exe, argv, cwd } };
}

export function observeCoreProcess(pid: number, detail: CoreProcessDetail): CoreProcessObservation {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { kind: "unknown" };
  const helper = trustedHelper();
  if (!helper) return { kind: "unknown" };
  try {
    const result = spawnSync(helper, [String(pid), detail], {
      env: {},
      timeout: 1000,
      maxBuffer: outputLimit,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!result.error && result.status === 0)
      return parseCoreProcessSnapshot(result.stdout, detail);
  } catch {
    // Cannot run the installed helper; this says nothing about the target PID.
  }
  return { kind: "unknown" };
}

export const CORE_VERSION = packageMetadata.piHerdsman.runtime.herdrCore.version;

export function coreRpc(exchange: (line: string) => Promise<string>) {
  let sequence = 0;
  return async (
    method: "hello" | "server.status" | "terminal.get" | "terminal.run",
    params = {},
  ) => {
    const id = ++sequence;
    const response = JSON.parse(
      await exchange(JSON.stringify({ jsonrpc: "2.0", id, method, params })),
    );
    if (
      response?.jsonrpc !== "2.0" ||
      response.id !== id ||
      Object.hasOwn(response, "error") ||
      !Object.hasOwn(response, "result")
    )
      throw new Error("Core RPC response rejected: " + method);
    return response.result;
  };
}

export function coreRelayCloseError(code: number | null, platform = process.platform): Error {
  return new Error(
    platform === "linux" && code === 78
      ? "Herdr Core on Linux requires kernel support for SO_PEERPIDFD."
      : "Core native transport closed",
  );
}

export async function withCoreRelay<T>(
  target: { endpoint: string; core: string },
  signal: AbortSignal | undefined,
  use: (peer: string, exchange: (line: string) => Promise<string>) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const helper = trustedHelper();
  if (!helper) throw new Error("Core native transport unavailable");
  const args = ["relay", target.endpoint, target.core];
  const child = spawn(helper, args, {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 15000,
    signal,
  });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  const closed = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => reject(coreRelayCloseError(code)));
  });
  void closed.catch(() => {});
  const next = async (startup = false) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Core native RPC timed out")), 5000);
      });
      const readLine = lines.next().then((line) => {
        if (!line.done) return line.value;
        // Startup stdout can end before the child reports its exit status.
        if (startup) return closed;
        throw new Error("Core native transport closed");
      });
      return await Promise.race([readLine, closed, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const peer = await next(true);
    if (!isCoreRelayPeer(peer)) throw new Error("Core native peer unavailable");
    return await use(peer, async (line) => {
      signal?.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null || !child.stdin.writable)
        throw new Error("Core native transport closed");
      child.stdin.write(line + "\n");
      return await next();
    });
  } finally {
    reader.close();
    child.stdin.destroy();
    child.kill();
  }
}
