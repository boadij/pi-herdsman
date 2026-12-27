import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { createConnection, createServer, isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DesignerRouteError, isContainerRoute } from "./channel.ts";
import { createDesignerCompanion } from "./companion.ts";
import { privateIPv4 } from "./lan.ts";
import { createDesignerHelperClient } from "./helper-client.ts";

export function companionBindAddress(interfaces = networkInterfaces()) {
  const addresses = new Set(
    Object.values(interfaces).flatMap((entries) =>
      (entries ?? [])
        .filter(
          ({ internal, address }) =>
            !internal && isIPv4(address) && !address.startsWith("127.") && address !== "0.0.0.0",
        )
        .map(({ address }) => address),
    ),
  );
  return addresses.size === 1 ? addresses.values().next().value : undefined;
}

function ports(raw?: string) {
  const entries = raw?.split(",");
  if (entries?.length !== 2 || !entries.every((entry) => /^[1-9]\d{0,4}$/.test(entry))) return;
  const values = entries.map(Number);
  if (values[0] !== values[1] && values.every((port) => port >= 1024 && port <= 65535))
    return values;
}

function lanOrigin(env: NodeJS.ProcessEnv, port: number) {
  const external = env.DESIGNER_LAN_EXTERNAL_AUTHORITY;
  if (external) {
    const url = URL.parse(external);
    if (url?.protocol === "https:" && url.origin === external && url.port !== "0") return external;
    throw new DesignerRouteError("configuration");
  }
  const address = env.DESIGNER_LAN_ADDRESS;
  if (!address || !privateIPv4(address)) throw new DesignerRouteError("configuration");
  return `http://${address}:${port}`;
}

function absolute(path: string | undefined): path is string {
  return !!path && isAbsolute(path) && normalize(path) === path && !path.includes("\0");
}

function snapshot(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function refused(path: string) {
  const peer = createConnection(path);
  const timer = setTimeout(() => peer.destroy(new Error("Designer IPC probe timed out")), 1000);
  try {
    await once(peer, "connect");
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ECONNREFUSED";
  } finally {
    clearTimeout(timer);
    peer.destroy();
  }
}

export function configuredDesignerCompanion(
  env: NodeJS.ProcessEnv,
  assets: string,
  bindAddress = companionBindAddress,
) {
  const routes = env.DESIGNER_WEB_ROUTES ? env.DESIGNER_WEB_ROUTES.split(",") : [];
  if (!routes.every(isContainerRoute)) throw new Error("Invalid DESIGNER_WEB_ROUTES");
  const enabled = new Set(routes);
  const hostPorts = ports(env.DESIGNER_HOST_PORTS);
  const lanPorts = ports(env.DESIGNER_LAN_PORTS);
  const distinct = !hostPorts?.some((port) => lanPorts?.includes(port));
  const control = env.DESIGNER_HELPER_CONTROL;
  const backend = env.DESIGNER_BACKEND_DIR;
  const helper =
    absolute(control) &&
    absolute(backend) &&
    Buffer.byteLength(join(backend, "a".repeat(32) + ".sock")) <= 103
      ? createDesignerHelperClient(control, backend)
      : undefined;
  return createDesignerCompanion(
    assets,
    async (slot, route) => {
      if (route === "tailscale" && helper) {
        const handle = await helper.start(slot);
        let checking: ReturnType<typeof handle.status> | undefined;
        let removed = false;
        return {
          endpoint: { listen: { path: handle.backendPath }, origin: handle.authority },
          signal: handle.signal,
          async verify() {
            checking ??= handle
              .status()
              .then((state) => {
                removed ||= state === "stopped";
                return state;
              })
              .finally(() => {
                checking = undefined;
              });
            return (await checking) === "active";
          },
          async stop() {
            await checking?.catch(() => {});
            if (removed) {
              handle.close();
              return;
            }
            if ((await handle.stop()) !== "stopped")
              throw new Error("Designer forwarding cleanup unverified; slot quarantined");
          },
        };
      }
      const host = bindAddress();
      const valid = () => bindAddress() === host;
      const tcpPorts = route === "host" ? hostPorts : route === "lan" ? lanPorts : undefined;
      if (distinct && tcpPorts) {
        if (!host) throw new DesignerRouteError("network");
        const port = tcpPorts[slot];
        const origin = route === "host" ? `http://127.0.0.1:${port}` : lanOrigin(env, port);
        return { endpoint: { listen: { host, port }, origin, valid } };
      }
      throw new DesignerRouteError("configuration");
    },
    (route) => route !== undefined && enabled.has(route),
    (route) => route === "lan" && !!env.DESIGNER_LAN_EXTERNAL_AUTHORITY,
  );
}

export async function startDesignerCompanionEntry(
  env = process.env,
  assets = fileURLToPath(new URL("./designer/", import.meta.url)),
  interfaces = networkInterfaces,
) {
  const ipc = env.DESIGNER_COMPANION_IPC;
  if (!absolute(ipc) || Buffer.byteLength(ipc) > 103) throw new Error("Invalid Designer IPC path");
  const pool = configuredDesignerCompanion(env, assets, () => companionBindAddress(interfaces()));
  const directory = lstatSync(dirname(ipc));
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o027) !== 0
  )
    throw new Error("Invalid Designer IPC directory ownership");
  const before = snapshot(ipc);
  const lock = openSync(
    ipc + ".lock",
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const info = fstatSync(lock);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== directory.uid || info.mode & 0o077)
      throw new Error("Invalid Designer IPC lock");
    // flock locks the inherited open file description, retained by this process.
    if (
      spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "ignore", lock] }).status !== 0
    )
      throw new Error("Designer IPC lock unavailable (requires flock)");
    const same = () => {
      const current = snapshot(ipc);
      return before ? current?.dev === before.dev && current.ino === before.ino : !current;
    };
    if (!same()) throw new Error("Designer IPC changed during startup");
    if (before) {
      if (
        !before.isSocket() ||
        before.uid !== BigInt(directory.uid) ||
        !(await refused(ipc)) ||
        !same()
      )
        throw new Error("Designer IPC socket ownership unavailable");
      unlinkSync(ipc);
    }

    const peers = new Set<Socket>();
    const tasks = new Set<Promise<void>>();
    const server = createServer((peer) => {
      peers.add(peer);
      peer.once("close", () => peers.delete(peer));
      const opening = pool
        .open(peer)
        .then(async (lease) => {
          if (!lease.signal.aborted) await once(lease.signal, "abort");
          await lease.close();
        })
        .catch(() => {
          // Deliberately omit credentials, filesystem details and helper responses.
          console.error("Designer companion lease failed or cleanup could not be verified.");
        });
      tasks.add(opening);
      void opening.finally(() => tasks.delete(opening));
    });
    server.listen(ipc);
    await once(server, "listening");
    async function shutdown(releaseLock = true) {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const peer of peers) peer.destroy();
      await closed;
      await Promise.all(tasks);
      if (releaseLock) closeSync(lock);
    }
    try {
      chmodSync(ipc, 0o660);
    } catch (error) {
      await shutdown(false);
      throw error;
    }
    let closing: Promise<void> | undefined;
    return () => (closing ??= shutdown());
  } catch (error) {
    closeSync(lock);
    throw error;
  }
}

if (import.meta.main) {
  try {
    process.umask(0o117);
    const close = await startDesignerCompanionEntry();
    const shutdown = () =>
      void close().catch(() => {
        process.exitCode = 1;
      });
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch {
    console.error(
      "Designer companion startup failed (check DESIGNER_WEB_ROUTES, IPC directory and flock availability).",
    );
    process.exitCode = 1;
  }
}
