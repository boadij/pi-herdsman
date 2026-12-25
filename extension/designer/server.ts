import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { join } from "node:path";

import type { LanPrompt, lanTransport } from "./lan.ts";
import { createServe, type ServeRequest, type ServeRunner } from "./serve.ts";

const shell = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdsman Designer</title>
<link rel="stylesheet" href="/app.css">
<div id="app"></div><script type="module" src="/app.js"></script></html>`;
const maxBytes = 1024 * 1024;

export async function startDesignerServer(options: {
  assetDirectory: string;
  lan?: () => ReturnType<typeof lanTransport>;
  serve?: ServeRequest;
  runner?: ServeRunner;
  onRevoked?: () => void;
  isAuthorized: () => boolean;
  operation: (operation: unknown) => unknown | Promise<unknown>;
}) {
  const asset = (name: string) =>
    readFile(join(options.assetDirectory, name), {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  const [script, style] = await Promise.all([asset("app.js"), asset("app.css")]);
  if (options.serve && options.lan) throw new Error("Choose one Designer route");
  const lan = options.lan?.();
  const ip = lan ? lan.address : "127.0.0.1";
  let monitor: NodeJS.Timeout | undefined;
  let verifying: AbortController | undefined;
  const connections = new Set<Socket>();
  let credential: { bearer: Buffer; expires: number } | undefined;
  let closing: Promise<void> | undefined;
  let revoked = false;

  function active() {
    try {
      if (!revoked && (!lan || lan.valid()) && (!serve || serve.valid()) && options.isAuthorized())
        return true;
    } catch {
      // An unavailable session cannot establish continued authority.
    }
    credential = undefined;
    if ((lan || serve) && !revoked) lost();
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
    if (lan) {
      if (!active()) return;
      if (!credential || Date.now() >= credential.expires) {
        if (req.method === "GET" && req.url === "/verify")
          return send(
            200,
            "Designer is locked. Inspect the certificate in your browser, not this page.",
            "text/plain",
          );
        return reject(401);
      }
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
    const output = await options.operation(input);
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
  server.listen(0, ip);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Designer address");
  let host = `${ip}:${address.port}`;
  let origin = `${lan ? "https" : "http"}://${host}`;
  const serve =
    options.serve &&
    createServe(
      options.assetDirectory,
      address.port,
      {
        ...options.serve,
        beforeStart() {
          if (revoked || !options.isAuthorized()) throw new Error("Designer access revoked");
          options.serve?.beforeStart?.();
        },
      },
      lost,
      options.runner,
    );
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
    verifying?.abort();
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
  return {
    revoke,
    close,
    fingerprint: lan?.fingerprint,
    async launchUrl(prompt?: LanPrompt) {
      let expires: number | undefined;
      if (serve) {
        if (revoked || !options.isAuthorized()) throw new Error("Designer access revoked");
        const issued = await serve.issue();
        host = issued.host;
        origin = "https://" + host;
        expires = issued.deadline;
      }
      if (!active() || verifying) throw new Error("Designer access unavailable");
      if (lan) {
        credential = undefined;
        const controller = new AbortController();
        verifying = controller;
        const timeout = setTimeout(() => controller.abort(), 5 * 60_000);
        try {
          const answer = await prompt?.(
            `Inspect ${origin}/verify on the intended client. Do not bypass warnings.\n` +
              `Expected IP SAN: ${ip}\nExpected SHA-256: ${lan.fingerprint}\n` +
              "Enter the IP SAN and full SHA-256 separated by a space from the browser certificate viewer, not this prompt. Cancel if unavailable. A match enables all permitted edits.",
            controller.signal,
          );
          const [san, fingerprint, extra] = answer?.trim().split(/\s+/) ?? [];
          if (
            controller.signal.aborted ||
            san !== ip ||
            extra !== undefined ||
            !fingerprint ||
            ![lan.fingerprint, lan.fingerprint.replaceAll(":", "")].includes(
              fingerprint.toUpperCase(),
            ) ||
            !active()
          )
            throw new Error("Designer LAN certificate not confirmed; access withheld");
        } finally {
          clearTimeout(timeout);
          verifying = undefined;
        }
      }
      const token = randomBytes(32).toString("base64url");
      credential = {
        bearer: Buffer.from("Bearer " + token),
        expires: expires ?? Date.now() + 30 * 60_000,
      };
      return origin + "/#" + token;
    },
  };
}
