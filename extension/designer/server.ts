import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { join } from "node:path";

import type { lanTransport } from "./lan.ts";
import { createServe, type ServeRequest, type ServeRunner } from "./serve.ts";

const shell = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdsman Designer</title>
<link rel="stylesheet" href="/app.css">
<div id="app"></div><script type="module" src="/app.js"></script></html>`;
const maxBytes = 1024 * 1024;

export type CompanionEndpoint = {
  listen: { host: string; port: number } | { path: string };
  origin: string;
  valid?: () => boolean;
};

const lifetime = 30 * 60_000;

export async function startDesignerServer(options: {
  assetDirectory: string;
  lan?: () => ReturnType<typeof lanTransport>;
  serve?: ServeRequest;
  runner?: ServeRunner;
  companion?: CompanionEndpoint;
  onRevoked?: () => void;
  isAuthorized: () => boolean;
  operation: (input: unknown, valid?: () => boolean) => unknown | Promise<unknown>;
}) {
  const companion = options.companion;
  const authority = companion && new URL(companion.origin);
  if (companion && (options.lan || options.serve)) throw new Error("Choose one Designer route");
  if (
    authority &&
    ((authority.protocol !== "http:" && authority.protocol !== "https:") ||
      authority.origin !== companion?.origin)
  )
    throw new Error("Invalid Designer browser origin");
  const wallDeadline = Date.now() + lifetime;
  const elapsedDeadline = performance.now() + lifetime;
  let expiry: NodeJS.Timeout | undefined;
  const asset = (name: string) =>
    readFile(join(options.assetDirectory, name), {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  const [script, style] = await Promise.all([asset("app.js"), asset("app.css")]);
  if (options.serve && options.lan) throw new Error("Choose one Designer route");
  const lan = options.lan?.();
  const ip = lan ? lan.address : "127.0.0.1";
  let monitor: NodeJS.Timeout | undefined;
  const connections = new Set<Socket>();
  let credential: { bearer: Buffer; expires: number } | undefined;
  let closing: Promise<void> | undefined;
  let revoked = false;

  function active() {
    try {
      if (
        !revoked &&
        (!companion || (Date.now() < wallDeadline && performance.now() < elapsedDeadline)) &&
        (!lan || lan.valid()) &&
        (!companion?.valid || companion.valid()) &&
        (!serve || serve.valid()) &&
        options.isAuthorized()
      )
        return true;
    } catch {
      // An unavailable session cannot establish continued authority.
    }
    credential = undefined;
    if ((lan || serve || companion) && !revoked) lost();
    return false;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    function send(status: number, body: string | Buffer, type = "application/json") {
      res.writeHead(status, { "Content-Type": type + "; charset=utf-8" });
      res.end(body);
    }
    function reject(status: number) {
      res.shouldKeepAlive = false;
      send(status, '{"error":"Request rejected"}');
    }

    if (revoked || (serve && (!credential || !serve.valid()))) return reject(401);
    const headers = req.headersDistinct;
    if (
      headers.host?.length !== 1 ||
      req.headers.host !== host ||
      (headers.origin && (headers.origin.length !== 1 || req.headers.origin !== origin))
    )
      return reject(403);
    if (companion && !active()) return;
    if (lan) {
      if (!active()) return;
      if (!credential || Date.now() >= credential.expires) return reject(401);
    }
    if (req.method === "GET") {
      if (req.url === "/") return send(200, shell, "text/html");
      if (req.url === "/app.js") return send(200, script, "text/javascript");
      if (req.url === "/app.css") return send(200, style, "text/css");
    }
    if (req.method !== "POST" || req.url !== "/api") return reject(404);
    if (req.headers.origin !== origin) return reject(403);
    const supplied = Buffer.from(req.headers.authorization ?? "");
    const valid = () =>
      (!companion || active()) &&
      credential &&
      Date.now() < credential.expires &&
      credential.bearer.length === supplied.length &&
      timingSafeEqual(credential.bearer, supplied) &&
      active();
    if (headers.authorization?.length !== 1 || !valid()) return reject(401);
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? ""))
      return reject(415);
    if (Number(req.headers["content-length"]) > maxBytes) return reject(413);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBytes) return reject(413);
      chunks.push(chunk);
    }
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      return reject(400);
    }
    if (!valid()) return reject(401);
    const output = companion
      ? await options.operation(input, () => !res.destroyed && !!valid())
      : await options.operation(input);
    if (!valid()) return reject(401);
    send(200, JSON.stringify(output ?? null));
  }

  function respond(req: IncomingMessage, res: ServerResponse) {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end('{"error":"Designer operation failed"}');
    });
  }
  const limits = { requestTimeout: 15000, headersTimeout: 10000 };
  const server = lan
    ? createHttpsServer(
        { ...limits, key: lan.key, cert: lan.cert, handshakeTimeout: 10000 },
        respond,
      )
    : createServer(limits, respond);
  if (lan) {
    if (!lan.valid() || !options.isAuthorized()) throw new Error("Designer LAN access changed");
    // Include sockets still negotiating TLS when revoking the route.
    server.on("connection", (socket: Socket) => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
  }
  if (companion && !options.isAuthorized()) throw new Error("Designer access changed");
  if (companion) server.listen({ ...companion.listen, exclusive: true });
  else server.listen(0, ip);
  await once(server, "listening");
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : undefined;
  if (!authority && port === undefined) throw new Error("Missing Designer address");
  let host = authority?.host ?? `${ip}:${port}`;
  let origin = authority?.origin ?? `${lan ? "https" : "http"}://${host}`;
  const serve =
    options.serve && port !== undefined
      ? createServe(
          options.assetDirectory,
          port,
          {
            ...options.serve,
            beforeStart() {
              if (revoked || !options.isAuthorized()) throw new Error("Designer access revoked");
              options.serve?.beforeStart?.();
            },
          },
          lost,
          options.runner,
        )
      : undefined;
  function lost() {
    revoke();
    options.onRevoked?.();
    void close().catch(() => {});
  }
  function revoke() {
    if (revoked) return;
    revoked = true;
    credential = undefined;
    clearInterval(monitor);
    clearTimeout(expiry);
    server.closeAllConnections();
    for (const socket of connections) socket.destroy();
  }
  function close() {
    revoke();
    closing ??= (async () => {
      try {
        await serve?.stop();
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      }
    })();
    return closing;
  }
  if (lan) monitor = setInterval(active, 5000);
  if (companion) {
    expiry = setTimeout(lost, Math.max(0, elapsedDeadline - performance.now()));
    monitor = setInterval(active, 1000);
  }
  return {
    revoke,
    close,
    async launchUrl() {
      let expires: number | undefined;
      if (serve) {
        if (revoked || !options.isAuthorized()) throw new Error("Designer access revoked");
        const issued = await serve.issue();
        host = issued.host;
        origin = "https://" + host;
        expires = issued.deadline;
      }
      if (!active()) throw new Error("Designer access unavailable");
      const token = randomBytes(32).toString("base64url");
      credential = {
        bearer: Buffer.from("Bearer " + token),
        expires: companion ? wallDeadline : (expires ?? Date.now() + lifetime),
      };
      return origin + "/#" + token;
    },
  };
}
