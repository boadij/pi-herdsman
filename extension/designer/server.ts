import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

const shell = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Herdsman Designer</title>
<link rel="stylesheet" href="/app.css">
<div id="app"></div><script type="module" src="/app.js"></script></html>`;
const maxBytes = 1024 * 1024;

export async function startDesignerServer(options: {
  assetDirectory: string;
  isAuthorized: () => boolean;
  operation: (operation: unknown) => unknown | Promise<unknown>;
}) {
  const asset = (name: string) =>
    readFile(join(options.assetDirectory, name), {
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  const [script, style] = await Promise.all([asset("app.js"), asset("app.css")]);
  let credential: { bearer: Buffer; expires: number } | undefined;
  let closing: Promise<void> | undefined;

  function active() {
    try {
      if (!closing && options.isAuthorized()) return true;
    } catch {
      // An unavailable session cannot establish continued authority.
    }
    credential = undefined;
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

    const headers = req.headersDistinct;
    if (
      headers.host?.length !== 1 ||
      req.headers.host !== host ||
      (headers.origin && req.headers.origin !== origin)
    )
      return reject(403);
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

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end('{"error":"Designer operation failed"}');
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Designer address");
  const host = `127.0.0.1:${address.port}`;
  const origin = `http://${host}`;
  return {
    launchUrl() {
      if (!active()) throw new Error("Designer access revoked");
      const token = randomBytes(32).toString("base64url");
      credential = { bearer: Buffer.from("Bearer " + token), expires: Date.now() + 30 * 60_000 };
      return origin + "/#" + token;
    },
    close() {
      credential = undefined;
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
