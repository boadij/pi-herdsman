import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import { get } from "node:http";
import { createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

type RecordValue = Record<string, unknown>;
type Slot = 0 | 1;
type Route = { port: number; dnsName: string; backendPath: string };
type Lease = {
  id: string;
  slot: Slot;
  owner: Socket;
  deadline: number;
  elapsedDeadline: number;
  before?: Snapshot;
  route?: Route;
  session?: string;
  child?: ChildProcess;
  exited?: Promise<void>;
  dead?: boolean;
  published?: boolean;
  cleanup?: Promise<"stopped" | "quarantined">;
  loss?: boolean;
  proofTimer?: NodeJS.Timeout;
  timer?: NodeJS.Timeout;
  monitor?: NodeJS.Timeout;
};

const designerHelperPorts: readonly number[] = [443, 8443, 10000, 9443, 10443];
const leaseMs = 30 * 60_000;
const maxFrame = 1024;
const localApi = { status: "/localapi/v0/status?peers=false", config: "/localapi/v0/serve-config" };

function requireValue(value: unknown): asserts value {
  if (!value) throw new Error("unverified");
}

function record(value: unknown): RecordValue {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  return value as RecordValue;
}

function fields(value: RecordValue, ...allowed: string[]) {
  requireValue(Object.keys(value).every((key) => allowed.includes(key)));
}

function validDns(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    value.includes(".") &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export function designerHelperDns(value: unknown) {
  const status = record(value);
  const self = record(status.Self);
  requireValue(
    status.BackendState === "Running" &&
      self.Online === true &&
      Object.hasOwn(record(self.CapMap), "https") &&
      Array.isArray(status.CertDomains),
  );
  requireValue(typeof self.DNSName === "string");
  const dns = self.DNSName.trim().replace(/\.$/, "");
  requireValue(
    validDns(dns) &&
      status.CertDomains.every(
        (name: unknown) =>
          validDns(name) ||
          (typeof name === "string" && name.startsWith("*.") && validDns(name.slice(2))),
      ),
  );
  // The pinned CLI requests the exact node name, not a wildcard certificate.
  // The daemon's wildcard capability only applies to literal "*.base" requests.
  requireValue(status.CertDomains.includes(dns));
  return dns;
}

type Snapshot = ReturnType<typeof snapshot>;
function snapshot(value: unknown) {
  const root = record(value === null ? {} : value);
  fields(root, "TCP", "Web", "AllowFunnel", "Foreground", "Services");
  const map = (value: unknown) => record(value === undefined ? {} : value);
  const foreground = map(root.Foreground);
  const bindings: { port: number; session?: string; target?: string }[] = [];
  function port(key: string) {
    requireValue(/^[1-9]\d{0,4}$/.test(key) && Number(key) <= 65535);
    return Number(key);
  }
  function hostPort(key: string) {
    const split = key.lastIndexOf(":");
    requireValue(split > 0 && validDns(key.slice(0, split)));
    return port(key.slice(split + 1));
  }
  function inspect(config: RecordValue, session?: string) {
    for (const [key, value] of Object.entries(map(config.TCP))) {
      const handler = record(value);
      fields(handler, "HTTPS", "HTTP", "TCPForward", "TerminateTLS", "ProxyProtocol");
      requireValue(
        (handler.HTTPS === undefined || typeof handler.HTTPS === "boolean") &&
          (handler.HTTP === undefined || typeof handler.HTTP === "boolean") &&
          (handler.TCPForward === undefined || typeof handler.TCPForward === "string") &&
          (handler.TerminateTLS === undefined || typeof handler.TerminateTLS === "string") &&
          (handler.ProxyProtocol === undefined ||
            handler.ProxyProtocol === 0 ||
            handler.ProxyProtocol === 1 ||
            handler.ProxyProtocol === 2),
      );
      bindings.push({ port: port(key), session, target: handler.TCPForward });
    }
    for (const [key, value] of Object.entries(map(config.Web))) {
      const web = record(value);
      fields(web, "Handlers");
      const selected = hostPort(key);
      bindings.push({ port: selected, session });
      for (const [path, value] of Object.entries(record(web.Handlers))) {
        const handler = record(value);
        fields(handler, "Path", "Proxy", "Text", "AcceptAppCaps", "Redirect");
        requireValue(
          path.startsWith("/") &&
            (handler.Proxy === undefined || typeof handler.Proxy === "string"),
        );
        if (typeof handler.Proxy === "string")
          bindings.push({ port: selected, session, target: handler.Proxy });
      }
    }
    for (const [key, allowed] of Object.entries(map(config.AllowFunnel))) {
      requireValue(typeof allowed === "boolean");
      bindings.push({ port: hostPort(key), session });
    }
  }
  inspect(root);
  for (const [id, value] of Object.entries(foreground)) {
    const config = record(value);
    requireValue(id.trim());
    fields(config, "TCP", "Web", "AllowFunnel");
    inspect(config, id);
  }
  for (const value of Object.values(map(root.Services))) {
    const config = record(value);
    fields(config, "TCP", "Web", "Tun");
    requireValue(config.Tun === undefined || config.Tun === false);
    inspect(config);
  }
  const { Foreground: _foreground, ...background } = root;
  return { background, foreground, bindings };
}

export function designerHelperPort(config: unknown, reserved: readonly number[] = []) {
  return selectPort(snapshot(config), reserved);
}

function selectPort({ bindings }: Snapshot, reserved: readonly number[]) {
  return designerHelperPorts.find(
    (candidate) =>
      !reserved.includes(candidate) && !bindings.some((entry) => entry.port === candidate),
  );
}

function verifiedSession(current: Snapshot, route: Route) {
  const target = "unix:" + route.backendPath;
  const bindings = current.bindings.filter(
    (entry) => entry.port === route.port || entry.target === target,
  );
  requireValue(bindings.length === 1);
  const [{ session, port, target: forward }] = bindings;
  requireValue(session && port === route.port && forward === target);
  const config = record(current.foreground[session]);
  fields(config, "TCP");
  const tcp = record(config.TCP);
  requireValue(Object.keys(tcp).length === 1);
  const handler = record(tcp[route.port]);
  fields(handler, "TCPForward", "TerminateTLS", "ProxyProtocol");
  requireValue(
    handler.TerminateTLS === route.dnsName &&
      (handler.ProxyProtocol === undefined || handler.ProxyProtocol === 0),
  );
  return session;
}

function verifyAddition(before: Snapshot, after: Snapshot, route: Route) {
  const session = verifiedSession(after, route);
  requireValue(!Object.hasOwn(before.foreground, session));
  const { [session]: _added, ...remaining } = after.foreground;
  requireValue(
    isDeepStrictEqual(before.foreground, remaining) &&
      isDeepStrictEqual(before.background, after.background),
  );
  return session;
}

export function designerHelperSession(before: unknown, after: unknown, route: Route) {
  return verifyAddition(snapshot(before), snapshot(after), route);
}

function readLocal(socketPath: string, endpoint: keyof typeof localApi): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("unverified"));
    const request = get(
      {
        socketPath,
        path: localApi[endpoint],
        agent: false,
        signal: AbortSignal.timeout(1000),
        headers: { Host: "local-tailscaled.sock" },
      },
      (response) => {
        response.on("error", fail);
        // The pinned CLI independently fetches the latest config and supplies If-Match.
        // This reader has no write or cached/conditional-read path.
        const etag = response.headersDistinct.etag;
        if (
          response.statusCode !== 200 ||
          (endpoint === "config" && (etag?.length !== 1 || !/^[a-f0-9]{64}$/.test(etag[0])))
        ) {
          request.destroy();
          fail();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 256 * 1024) {
            request.destroy();
            fail();
          } else chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            resolve(
              JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
            );
          } catch {
            fail();
          }
        });
      },
    );
    request.on("error", fail);
  });
}

function controlRequest(value: unknown) {
  const request = record(value);
  const { v, id, op, slot, leaseNonce, leaseId } = request;
  requireValue(v === 1 && typeof id === "number" && Number.isSafeInteger(id) && id > 0);
  if (op === "start") {
    fields(request, "v", "id", "op", "slot", "leaseNonce");
    requireValue(
      (slot === 0 || slot === 1) &&
        typeof leaseNonce === "string" &&
        /^[a-f0-9]{64}$/.test(leaseNonce),
    );
    return { id, op, slot, leaseNonce } as const;
  }
  fields(request, "v", "id", "op", "leaseId");
  requireValue(
    (op === "status" || op === "stop") &&
      typeof leaseId === "string" &&
      /^[a-f0-9]{32}$/.test(leaseId),
  );
  return { id, op, leaseId } as const;
}

function active(lease: Lease) {
  return (
    !lease.dead &&
    !lease.owner.destroyed &&
    Date.now() < lease.deadline &&
    performance.now() < lease.elapsedDeadline
  );
}

export async function startDesignerHelper(options: {
  controlSocket: string;
  daemonSocket: string;
  backendDir?: string;
  cli?: string;
}) {
  const {
    controlSocket,
    daemonSocket,
    backendDir = "/run/designer-backend",
    cli = "/usr/local/bin/tailscale",
  } = options;
  for (const path of [controlSocket, daemonSocket, backendDir, cli]) {
    requireValue(
      isAbsolute(path) &&
        normalize(path) === path &&
        /^\/[a-zA-Z0-9_./-]+$/.test(path) &&
        !path.endsWith("/"),
    );
  }
  requireValue(
    Buffer.byteLength(join(backendDir, randomBytes(16).toString("hex") + ".sock")) <= 103,
  );
  const directory = await lstat(dirname(controlSocket));
  requireValue(
    directory.isDirectory() &&
      directory.uid === process.getuid?.() &&
      (directory.mode & 0o022) === 0,
  );

  const leases = new Map<Slot, Lease>();
  const peers = new Set<Socket>();
  const cfg = async () => snapshot(await readLocal(daemonSocket, "config"));
  let starting: Promise<unknown> = Promise.resolve();
  let closing = false;

  function clean(lease: Lease): Promise<"stopped" | "quarantined"> {
    if (lease.cleanup) return lease.cleanup;
    clearTimeout(lease.timer);
    clearTimeout(lease.monitor);
    lease.dead = true;
    lease.cleanup = (async () => {
      if (lease.child && lease.exited && lease.route && lease.before) {
        for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
          if (lease.child.exitCode !== null || lease.child.signalCode !== null) break;
          try {
            lease.child.kill(signal);
          } catch {
            /* Exit and removal still require proof. */
          }
          if (await Promise.race([lease.exited.then(() => true), delay(400, false)])) break;
        }
        if (!(await Promise.race([lease.exited.then(() => true), delay(400, false)])))
          return "quarantined";
        const until = performance.now() + 2000;
        do {
          try {
            const current = await cfg();
            const knownGone = lease.session
              ? !Object.hasOwn(current.foreground, lease.session)
              : Object.keys(current.foreground).every((id) =>
                  Object.hasOwn(lease.before!.foreground, id),
                );
            if (
              knownGone &&
              !current.bindings.some(
                (binding) => binding.target === "unix:" + lease.route!.backendPath,
              )
            ) {
              leases.delete(lease.slot);
              return "stopped";
            }
          } catch {
            /* No proof, retry within the cleanup bound. */
          }
          await delay(50);
        } while (performance.now() < until);
        return "quarantined";
      }
      leases.delete(lease.slot);
      return "stopped";
    })();
    return lease.cleanup;
  }

  async function live(lease: Lease) {
    if (!active(lease) || !lease.route) return false;
    try {
      const [current, status] = await Promise.all([cfg(), readLocal(daemonSocket, "status")]);
      return (
        designerHelperDns(status) === lease.route.dnsName &&
        verifiedSession(current, lease.route) === lease.session &&
        active(lease)
      );
    } catch {
      return false;
    }
  }

  function reply(socket: Socket, id: number, result: object) {
    const body = Buffer.from(JSON.stringify({ v: 1, id, ...result }));
    const frame = Buffer.alloc(4 + body.length);
    frame.writeUInt32BE(body.length);
    body.copy(frame, 4);
    if (!socket.destroyed && !socket.write(frame)) socket.destroy();
  }

  function lost(lease: Lease) {
    if (lease.cleanup) return;
    if (lease.published && !lease.owner.destroyed) {
      lease.loss = true;
      // Revoke the data path now; retain this exact stream for cleanup proof.
      reply(lease.owner, 0, { state: "revoked" });
    }
    void clean(lease).then(() => {
      if (lease.loss && !lease.owner.destroyed)
        lease.proofTimer = setTimeout(() => lease.owner.destroy(), 5000);
    });
  }

  function monitor(lease: Lease) {
    lease.monitor = setTimeout(async () => {
      if (await live(lease)) monitor(lease);
      else lost(lease);
    }, 1000);
  }

  async function activate(lease: Lease) {
    try {
      requireValue(active(lease) && !closing);
      const dnsName = designerHelperDns(await readLocal(daemonSocket, "status"));
      const before = await cfg();
      const knownTargets = new Set([...leases.values()].map(({ route }) => route?.backendPath));
      // A restarted helper cannot prove it owns a watcher from its previous generation.
      requireValue(
        !before.bindings.some(
          ({ target }) =>
            target?.startsWith("unix:" + backendDir + "/") && !knownTargets.has(target.slice(5)),
        ),
      );
      const reserved = [...leases.values()].flatMap(({ route }) => (route ? [route.port] : []));
      const port = selectPort(before, reserved);
      if (!port) {
        await clean(lease);
        return { error: "no-port" };
      }
      requireValue(active(lease) && !closing);
      const backendPath = join(backendDir, lease.id + ".sock");
      const route = { port, dnsName, backendPath };
      lease.route = route;
      lease.before = before;
      const child = spawn(
        cli,
        [
          "--socket=" + daemonSocket,
          "serve",
          "--tls-terminated-tcp=" + port,
          "unix:" + backendPath,
        ],
        { cwd: "/", env: {}, stdio: "ignore" },
      );
      lease.child = child;
      lease.exited = new Promise((resolve) => {
        const exited = () => {
          lease.dead = true;
          resolve();
          lost(lease);
        };
        child.once("exit", exited);
        child.on("error", () => {
          if (!child.pid) exited();
        });
      });
      const until = performance.now() + 3000;
      while (active(lease) && performance.now() < until) {
        const after = await cfg();
        if (!isDeepStrictEqual(before, after)) {
          lease.session = verifyAddition(before, after, route);
          requireValue(await live(lease));
          monitor(lease);
          lease.published = true;
          return { state: "active", leaseId: lease.id, ...route };
        }
        await delay(50);
      }
    } catch {
      /* Do not expose daemon, CLI, or local filesystem errors. */
    }
    const state = await clean(lease);
    return { error: state === "quarantined" ? state : "unverified" };
  }

  const server = createServer((socket) => {
    if (closing || peers.size >= 8) {
      socket.destroy();
      return;
    }
    peers.add(socket);
    let lease: Lease | undefined;
    let pending = false;
    let lastId = 0;
    let buffer = Buffer.alloc(0);
    let frameTimer: NodeJS.Timeout | undefined;
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      peers.delete(socket);
      clearTimeout(frameTimer);
      if (lease) {
        clearTimeout(lease.proofTimer);
        void clean(lease);
      }
    });

    async function dispatch(request: ReturnType<typeof controlRequest>) {
      if (request.op === "start") {
        if (lease || leases.has(request.slot)) return { error: "busy" };
        const reserved: Lease = {
          id: createHash("sha256")
            .update(randomBytes(32))
            .update(String(request.slot))
            .update(request.leaseNonce)
            .digest("hex")
            .slice(0, 32),
          slot: request.slot,
          owner: socket,
          deadline: Date.now() + leaseMs,
          elapsedDeadline: performance.now() + leaseMs,
        };
        lease = reserved;
        leases.set(request.slot, reserved);
        reserved.timer = setTimeout(() => lost(reserved), leaseMs);
        const result = starting.then(() => activate(reserved));
        starting = result;
        return result;
      }
      if (
        !lease ||
        lease.id !== request.leaseId ||
        (!lease.loss && leases.get(lease.slot) !== lease)
      )
        return { error: "unknown-lease" };
      if (request.op === "status") {
        if (await live(lease)) return { state: "active" };
        lost(lease);
      }
      return { state: await clean(lease) };
    }

    socket.on("data", async (chunk: Buffer) => {
      try {
        requireValue(!pending && buffer.length + chunk.length <= maxFrame + 4);
        if (!buffer.length) frameTimer = setTimeout(() => socket.destroy(), 1000);
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE();
        requireValue(length > 0 && length <= maxFrame && buffer.length <= length + 4);
        if (buffer.length !== length + 4) return;
        clearTimeout(frameTimer);
        const request = controlRequest(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(4))),
        );
        requireValue(request.id > lastId);
        lastId = request.id;
        buffer = Buffer.alloc(0);
        pending = true;
        socket.setTimeout(16_000);
        const result = await dispatch(request);
        if (socket.destroyed) return;
        reply(socket, request.id, result);
        pending = false;
        // A live lease remains tied to this stream, not to an idle timeout.
        socket.setTimeout(lease && active(lease) ? 0 : 3000);
      } catch {
        socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(controlSocket, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  try {
    await chmod(controlSocket, 0o660);
  } catch (error) {
    server.close();
    throw error;
  }

  return async function close() {
    closing = true;
    for (const peer of peers) peer.destroy();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const states = await Promise.all([...leases.values()].map(clean));
    await closed;
    return states.includes("quarantined") ? "quarantined" : "stopped";
  };
}

if (import.meta.main) {
  try {
    requireValue(
      process.platform === "linux" &&
        process.getuid?.() === 0 &&
        process.env.TS_SOCKET &&
        process.env.DESIGNER_HELPER_SOCKET,
    );
    const controlSocket = process.env.DESIGNER_HELPER_SOCKET;
    const daemonSocket = process.env.TS_SOCKET;
    const cli = process.env.DESIGNER_TAILSCALE_CLI;
    for (const path of [controlSocket, daemonSocket, ...(cli === undefined ? [] : [cli])]) {
      requireValue(
        isAbsolute(path) &&
          normalize(path) === path &&
          /^\/[a-zA-Z0-9_./-]+$/.test(path) &&
          !path.endsWith("/"),
      );
    }
    const group = process.env.DESIGNER_WEB_GID ?? process.env.PGID ?? "";
    const gid = Number(group);
    requireValue(/^[1-9][0-9]*$/.test(group) && gid < 0xffffffff);
    requireValue(process.getgroups?.().includes(gid));

    const { unlink } = await import("node:fs/promises");
    const { createConnection } = await import("node:net");
    const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
    const directory = dirname(controlSocket);
    requireValue(directory !== "/");
    const parent = await lstat(directory);
    requireValue(
      parent.isDirectory() &&
        parent.uid === 0 &&
        parent.gid === gid &&
        (parent.mode & 0o5777) === 0o750,
    );
    await chmod(directory, 0o2750);
    const prepared = await lstat(directory);
    requireValue((prepared.mode & 0o7777) === 0o2750);

    const inspectSocket = () =>
      lstat(controlSocket).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
    const stale = await inspectSocket();
    if (stale) {
      requireValue(stale.isSocket() && stale.uid === 0);
      // Compose holds the kernel lock on the stable .owner.lock file across exec.
      // Probe under that lock; never remove a changed, live or uncertain endpoint.
      let missing = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await delay(50);
        missing = await new Promise<boolean>((resolve, reject) => {
          const peer = createConnection(controlSocket);
          peer.once("connect", () => {
            peer.destroy();
            reject(new Error("Designer helper already listening"));
          });
          peer.once("error", (error) => {
            const code = errorCode(error);
            if (code === "ECONNREFUSED") resolve(false);
            else if (code === "ENOENT") resolve(true);
            else reject(error);
          });
          peer.setTimeout(500, () => {
            peer.destroy();
            reject(new Error("Designer helper socket probe timed out"));
          });
        });
        if (missing) break;
      }
      const current = await inspectSocket();
      requireValue(!missing || !current);
      if (current) {
        requireValue(current.isSocket() && current.dev === stale.dev && current.ino === stale.ino);
        await unlink(controlSocket);
      }
    }

    // Restrict the socket even between listen() and chmod().
    process.umask(0o117);
    const close = await startDesignerHelper({ controlSocket, daemonSocket, cli });
    const shutdown = async () => {
      if ((await close()) !== "stopped") process.exitCode = 1;
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch {
    console.error("Designer helper startup failed.");
    process.exitCode = 1;
  }
}
