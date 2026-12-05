import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { CoreA3ProcessDetail, CoreA3ProcessObservation } from "./core-a3.ts";

const outputLimit = 1024 * 1024 + 8192;

export function trustedHelper(): string | undefined {
  if (process.platform !== "darwin") return;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  try {
    // The installation must be trusted (including its ACLs), as it is for the JS bundle.
    // Resolve the installed module, never a workdir- or environment-selected executable.
    const directory = dirname(realpathSync(fileURLToPath(import.meta.url)));
    const helper = directory + "/core-a3-observer-macos";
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

export function coreA3ProcessSupported(): boolean {
  return trustedHelper() !== undefined;
}

export function parseCoreA3ProcessSnapshot(
  output: Buffer,
  detail: CoreA3ProcessDetail,
): CoreA3ProcessObservation {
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
    !/^[1-9][0-9]{0,19}:(?:0|[1-9][0-9]{0,5})(?![\s\S])/.test(birth ?? "") ||
    BigInt(birth.split(":")[0]!) > 0xffffffffffffffffn ||
    !/^(?:0|[1-9][0-9]{0,9})(?![\s\S])/.test(owner ?? "") ||
    Number(owner) > 0xffffffff
  )
    return { kind: "unknown" };
  const present = { kind: "present", birth, uid: Number(owner) } as const;
  if (detail === "terminal") {
    if (fields.length !== 4 || !/^(?:0|[1-9][0-9]{0,9})$/.test(exe ?? ""))
      return { kind: "unknown" };
    const tty = Number(exe);
    return tty < 0xffffffff ? { ...present, tty } : { kind: "unknown" };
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

export function observeCoreA3Process(
  pid: number,
  detail: CoreA3ProcessDetail,
): CoreA3ProcessObservation {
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
      return parseCoreA3ProcessSnapshot(result.stdout, detail);
  } catch {
    // Cannot run the installed helper; this says nothing about the target PID.
  }
  return { kind: "unknown" };
}

export const CORE_A3_VERSION = "0.1.23";

export function coreA3Rpc(exchange: (line: string) => Promise<string>) {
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
      throw new Error("Core A3 RPC response rejected: " + method);
    return response.result;
  };
}

export async function withCoreA3Relay<T>(
  target:
    | string
    | { endpoint: string; core: string }
    | { app: string; client: string; core: string },
  signal: AbortSignal | undefined,
  use: (peer: string, exchange: (line: string) => Promise<string>, endpoint: string) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const helper = trustedHelper();
  if (!helper) throw new Error("Core A3 native transport unavailable");
  const args =
    typeof target === "string"
      ? ["relay", target]
      : "app" in target
        ? ["app-relay", target.app, target.client, target.core]
        : ["relay", target.endpoint, target.core];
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
    child.once("close", () => reject(new Error("Core A3 native transport closed")));
  });
  void closed.catch(() => {});
  const next = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Core A3 native RPC timed out")), 5000);
      });
      const line = await Promise.race([lines.next(), closed, timedOut]);
      if (line.done) throw new Error("Core A3 native transport closed");
      return line.value;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const peer = await next();
    if (!/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(peer))
      throw new Error("Core A3 native peer unavailable");
    const endpoint =
      typeof target === "string" ? target : "app" in target ? await next() : target.endpoint;
    return await use(
      peer,
      async (line) => {
        signal?.throwIfAborted();
        if (child.exitCode !== null || child.signalCode !== null || !child.stdin.writable)
          throw new Error("Core A3 native transport closed");
        child.stdin.write(line + "\n");
        return await next();
      },
      endpoint,
    );
  } finally {
    reader.close();
    child.stdin.destroy();
    child.kill();
  }
}
