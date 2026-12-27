import childProcess from "node:child_process";
import { once } from "node:events";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";

export const serveNotice =
  "Requires an online Tailscale node, running CLI and daemon, pre-enabled HTTPS and operator permission. Serve requests a public certificate for this machine’s DNS name. That name can appear in public certificate-transparency logs.";
const prerequisite =
  "Designer requires an online Tailscale node with HTTPS already enabled by the tailnet admin.";
const conflict =
  "Designer needs a private, unused Tailscale Serve HTTPS port and verifiable Serve status.";
const failed =
  "Tailscale Serve did not start or lost verification. Check daemon readiness and operator permission.";
const recovery =
  "Designer access revoked. Serve cleanup unconfirmed: inspect tailscale serve status and stop the stale foreground process before reusing its backend port.";
const lifetime = 30 * 60_000;
// Automatic HTTPS selection: prefer 443, then a small bounded private set.
const candidatePorts = [443, 8443, 10000, 9443, 10443];
const stale = new Set<string>();

function check(value: unknown): asserts value {
  if (!value) throw new Error(failed);
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function dnsName(value: unknown) {
  check(typeof value === "string");
  const name = value.toLowerCase().replace(/\.$/, "");
  check(
    name.length <= 253 &&
      name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
  );
  return name;
}

function nodeName(value: unknown) {
  const status = record(value);
  const self = record(status.Self);
  const dns = dnsName(self.DNSName);
  check(
    status.BackendState === "Running" &&
      self.Online === true &&
      Object.hasOwn(record(self.CapMap), "https") &&
      Array.isArray(status.CertDomains) &&
      status.CertDomains.map(dnsName).includes(dns),
  );
  return dns;
}

// ServeConfig uses explicit ports, including HTTPS 443. Only Foreground identifies a session.
function snapshot(value: unknown, dns: string) {
  const root = record(value);
  const foreground = record(root.Foreground === undefined ? {} : root.Foreground);
  const proxies = new Map<string, number>();
  const routes: { port?: number; session?: string; target?: string }[] = [];
  function port(value: string) {
    check(/^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535);
  }
  function hostPort(key: string) {
    const [host, number, extra] = key.split(":");
    check(extra === undefined && dnsName(host) === host);
    port(number);
  }
  function inspect(config: Record<string, unknown>, session?: string) {
    const { TCP = {}, Web = {}, AllowFunnel = {} } = config;
    const tcp = record(TCP);
    const web = record(Web);
    for (const [key, handler] of Object.entries(tcp)) {
      port(key);
      const { HTTPS } = record(handler);
      check(HTTPS === undefined || typeof HTTPS === "boolean");
    }
    for (const [key, enabled] of Object.entries(record(AllowFunnel))) {
      hostPort(key);
      check(typeof enabled === "boolean");
      if (enabled) routes.push({ port: Number(key.split(":")[1]) });
    }
    for (const [key, entry] of Object.entries(web)) {
      hostPort(key);
      const handlers = record(record(entry).Handlers);
      for (const [path, handler] of Object.entries(handlers)) {
        const { Proxy } = record(handler);
        check(path.startsWith("/") && (Proxy === undefined || typeof Proxy === "string"));
        if (typeof Proxy === "string") proxies.set(Proxy, (proxies.get(Proxy) ?? 0) + 1);
      }
    }
    for (const selected of candidatePorts) {
      const endpoint = dns + ":" + selected;
      const hasTcp = Object.hasOwn(tcp, String(selected));
      const hasWeb = Object.hasOwn(web, endpoint);
      if (!hasTcp && !hasWeb) continue;
      const handlers = hasWeb ? record(record(web[endpoint]).Handlers) : undefined;
      const https = hasTcp ? record(tcp[String(selected)]) : undefined;
      const handler = handlers && Object.hasOwn(handlers, "/") ? record(handlers["/"]) : undefined;
      if (
        session &&
        https &&
        https.HTTPS === true &&
        Object.keys(https).length === 1 &&
        handlers &&
        Object.keys(handlers).length === 1 &&
        handler &&
        typeof handler.Proxy === "string" &&
        Object.keys(handler).length === 1
      )
        routes.push({ port: selected, session, target: handler.Proxy });
      else routes.push({ port: selected });
    }
  }
  inspect(root);
  for (const [id, config] of Object.entries(foreground)) {
    check(id.trim() && record(config).Foreground === undefined);
    inspect(record(config), id);
  }
  const configuredPorts = new Set<number>();
  for (const config of [root, ...Object.values(foreground).map((value) => record(value))]) {
    const tcp = record(config.TCP ?? {});
    const web = record(config.Web ?? {});
    const funnel = record(config.AllowFunnel ?? {});
    for (const key of Object.keys(tcp)) configuredPorts.add(Number(key));
    for (const key of Object.keys(web)) configuredPorts.add(Number(key.split(":")[1]));
    for (const key of Object.keys(funnel)) configuredPorts.add(Number(key.split(":")[1]));
  }
  return { root, foreground, proxies, routes, configured: configuredPorts };
}

// Allow unrelated additions without inferring that a changed entry still forwards here.
function preserved(before: Record<string, unknown>, after: Record<string, unknown>) {
  return Object.entries(before).every(([key, value]) => {
    if (!["TCP", "Web", "AllowFunnel", "Foreground"].includes(key))
      return isDeepStrictEqual(after[key], value);
    const current = record(after[key] ?? {});
    return Object.entries(record(value)).every(([name, entry]) =>
      isDeepStrictEqual(current[name], entry),
    );
  });
}

async function bounded<T>(task: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let abort: () => void = () => {};
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error(failed));
        timer = setTimeout(abort, ms);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function status(serve: boolean, signal?: AbortSignal): Promise<unknown> {
  const { stdout } = await promisify(childProcess.execFile)(
    "tailscale",
    serve ? ["serve", "status", "--json"] : ["status", "--json", "--peers=false"],
    { cwd: "/", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, signal },
  );
  return JSON.parse(stdout);
}

// Standalone Pi is a compiled binary, not Node: spawning it with the owner
// script passes the script as a message and never runs the owner. Keep a
// Node execPath unchanged; otherwise consider only direct `node` entries
// on PATH — never beside the executable or under <dir>/bin. One bounded
// -p probe must report release name "node" and version >=22.19.0 within
// capped candidate, per-probe, and total-time bounds; otherwise fail
// closed. The time bound is checked before each probe; a candidate's
// filesystem checks happen before its probe and are not themselves timed.
const maxNodeCandidates = 32;
const nodeProbeTimeoutMs = 2000;
const nodeSearchBudgetMs = 5000;
const nodeProbe = "process.release.name + ' ' + process.version";

export function resolveNodeRuntime(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (/^(?:node|nodejs)(?:\.exe)?$/i.test(basename(execPath))) return execPath;
  const name = process.platform === "win32" ? "node.exe" : "node";
  let running: string | undefined;
  try {
    running = realpathSync(execPath);
  } catch {
    running = undefined;
  }
  const directories: string[] = [];
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (isAbsolute(directory) && !directories.includes(directory)) directories.push(directory);
  }
  const candidates = [...new Set(directories.map((directory) => join(directory, name)))].slice(
    0,
    maxNodeCandidates,
  );
  // Unverified candidates must not read the launcher's environment, which
  // can hold secrets: probe with an empty environment (sufficient for Node
  // startup on POSIX), keeping only SystemRoot on win32, whose loader may
  // require it. The verified owner's spawn keeps the inherited env.
  const probeEnv: NodeJS.ProcessEnv = {};
  if (process.platform === "win32" && env.SystemRoot) probeEnv.SystemRoot = env.SystemRoot;
  const deadline = Date.now() + nodeSearchBudgetMs;
  for (const candidate of candidates) {
    let executable: boolean;
    try {
      const stat = statSync(candidate);
      executable = stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0);
      if (executable && running) executable = realpathSync(candidate) !== running;
    } catch {
      continue;
    }
    if (!executable) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let verified = false;
    try {
      const result = childProcess.spawnSync(candidate, ["-p", nodeProbe], {
        cwd: "/",
        env: probeEnv,
        encoding: "utf8",
        timeout: Math.min(nodeProbeTimeoutMs, remaining),
        killSignal: "SIGKILL",
        maxBuffer: 4096,
      });
      const version =
        result.error || result.signal || result.status !== 0
          ? null
          : /^node v(\d+)\.(\d+)\.(\d+)$/.exec(String(result.stdout).trim());
      verified =
        !!version &&
        (Number(version[1]) > 22 || (Number(version[1]) === 22 && Number(version[2]) >= 19));
    } catch {
      verified = false;
    }
    if (verified) return candidate;
  }
  throw new Error(failed);
}

export function startOwner(
  path: string,
  target: string,
  until: number,
  lost: () => void,
  httpsPort = 443,
  spawn = childProcess.spawn,
  runtime: { execPath?: string; env?: NodeJS.ProcessEnv } = {},
) {
  check(lstatSync(path).isFile());
  const interpreter = resolveNodeRuntime(
    runtime.execPath ?? process.execPath,
    runtime.env ?? process.env,
  );
  const owner = spawn(interpreter, [path, target, String(until), String(httpsPort)], {
    cwd: "/",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise<boolean>((resolve) => {
    owner.once("exit", (code) => {
      resolve(code === 0);
      lost();
    });
    owner.once("error", () => {
      resolve(false);
      lost();
    });
  });
  owner.stdin.on("error", lost);
  owner.stdout.on("error", lost);
  return {
    async renew(deadline: number) {
      const ack = once(owner.stdout, "data");
      owner.stdin.write(JSON.stringify({ op: "renew", until: deadline }) + "\n");
      const [data] = await ack;
      check(String(data) === deadline + "\n");
    },
    async stop() {
      owner.stdin.end('{"op":"stop"}\n');
      try {
        return await bounded(exited, 6000);
      } finally {
        // Never force-kill the owner: it may still be responsible for a foreground child.
        owner.stdin.destroy();
        owner.stdout.destroy();
        owner.unref();
      }
    },
  };
}

export type ServeRequest = {
  kind: "tailscale";
  beforeStart?: () => void;
  report: (message: string) => void;
};
export type ServeRunner = {
  platform: NodeJS.Platform;
  status: typeof status;
  start: typeof startOwner;
};

export function createServe(
  assets: string,
  port: number,
  request: ServeRequest,
  revoke: () => void,
  runner: ServeRunner = { platform: process.platform, status, start: startOwner },
) {
  const target = "http://127.0.0.1:" + port;
  const controller = new AbortController();
  const { signal } = controller;
  let owner: ReturnType<typeof startOwner> | undefined;
  let dns = "";
  let selected = 0;
  let session: string | undefined;
  let before: ReturnType<typeof snapshot>;
  let deadline = 0;
  let monitor: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;
  let issuing = false;
  function valid() {
    return !!session && !signal.aborted && Date.now() < deadline;
  }
  function lose() {
    if (signal.aborted) return;
    controller.abort();
    revoke();
  }
  const read = async (serve: boolean) => {
    signal.throwIfAborted();
    return bounded(runner.status(serve, signal), 5000, signal);
  };
  async function verify() {
    const current = snapshot(await read(true), dns);
    const { proxies } = current;
    const selectedRoutes = current.routes.filter((route) => route.port === selected);
    const newSession =
      !session &&
      Object.keys(current.foreground).some((id) => !Object.hasOwn(before.foreground, id));
    // Pending only while the snapshot still matches preflight and our mount
    // has not appeared anywhere; any new route/session fails closed below.
    if (
      !session &&
      !selectedRoutes.length &&
      !newSession &&
      !proxies.has(target) &&
      isDeepStrictEqual(current.routes, before.routes)
    )
      return false;
    const match = selectedRoutes[0];
    check(
      selectedRoutes.length === 1 &&
        match?.session &&
        match.target === target &&
        proxies.get(target) === 1 &&
        !Object.hasOwn(before.foreground, match.session) &&
        (!session || match.session === session),
    );
    session = match.session;
    return true;
  }
  async function poll() {
    try {
      check(valid() && nodeName(await read(false)) === dns && (await verify()));
      if (valid()) monitor = setTimeout(poll, 5000);
      else lose();
    } catch {
      lose();
    }
  }
  async function issue() {
    check(!issuing && !signal.aborted);
    issuing = true;
    let message = failed;
    try {
      if (!owner) {
        message = prerequisite;
        if (runner.platform === "win32") {
          message = "Designer Tailscale Serve is unavailable on Windows.";
          throw new Error(message);
        }
        dns = nodeName(await read(false));
        message = conflict;
        before = snapshot(await read(true), dns);
        check(!before.proxies.has(target));
        selected = candidatePorts.find((candidate) => !before.configured.has(candidate)) ?? 0;
        check(selected > 0);
        for (const old of stale) {
          check(!before.proxies.has(old));
          stale.delete(old);
        }
        message = failed;
        signal.throwIfAborted();
        request.beforeStart?.();
        signal.throwIfAborted();
        deadline = Date.now() + lifetime;
        owner = runner.start(join(assets, "serve-owner.mjs"), target, deadline, lose, selected);
        await bounded(
          (async () => {
            while (!(await verify())) await delay(100, undefined, { signal });
          })(),
          10000,
          signal,
        );
        monitor = setTimeout(poll, 5000);
      } else {
        check(valid() && nodeName(await read(false)) === dns && (await verify()) && valid());
        const until = Date.now() + lifetime;
        await bounded(owner.renew(until), 1000, signal);
        check(valid());
        deadline = until;
      }
      check(valid());
      clearTimeout(expiry);
      expiry = setTimeout(lose, deadline - Date.now());
      return { dns, host: selected === 443 ? dns : dns + ":" + selected, deadline };
    } catch {
      lose();
      throw new Error(message);
    } finally {
      issuing = false;
    }
  }
  async function stop() {
    controller.abort();
    clearTimeout(expiry);
    clearTimeout(monitor);
    if (!owner) return;
    let stopped = false;
    let unchanged = false;
    try {
      stopped = await bounded(owner.stop(), 6200);
    } catch {
      /* Still verify disappearance independently. */
    }
    const cleanup = new AbortController();
    try {
      await bounded(
        (async () => {
          for (let i = 0; i < 6; i++) {
            const live = snapshot(await runner.status(true, cleanup.signal), dns);
            if (
              (!session || !Object.hasOwn(live.foreground, session)) &&
              !live.proxies.has(target)
            ) {
              unchanged = preserved(before.root, live.root);
              return;
            }
            await delay(100, undefined, { signal: cleanup.signal });
          }
          throw new Error(failed);
        })(),
        5000,
      );
    } catch {
      stale.add(target);
      request.report(recovery);
      return;
    } finally {
      cleanup.abort();
    }
    if (!unchanged)
      request.report(
        "Designer access revoked. Serve configuration changed; inspect tailscale serve status.",
      );
    else if (!stopped)
      request.report(
        "Designer access revoked. Serve owner stopped unexpectedly or did not respond; forwarding was absent at the last check.",
      );
  }
  return { issue, valid, stop };
}
