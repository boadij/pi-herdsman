import { spawn } from "node:child_process";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { CORE_VERSION, coreRpc } from "../extension/herdr-core-process.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { coreAppParallelTask, decide } from "./smoke-faux.mjs";

// Only the Core smoke fixture uses this wire adapter; Pi still runs its real provider client.
export function coreAppCompletion({ model, messages, tools }, models) {
  if (!models.includes(model) || !Array.isArray(messages)) throw new Error("Unexpected request");
  const lastMessage = messages.at(-1);
  const lastUserText =
    typeof lastMessage?.content === "string"
      ? lastMessage.content
      : Array.isArray(lastMessage?.content)
        ? lastMessage.content
            .filter((part) => part?.type === "text")
            .map((part) => part.text)
            .join("")
        : undefined;
  if (
    model.endsWith("-lead") &&
    lastMessage?.role === "user" &&
    lastUserText === "CORE_MANAGER_READINESS_TURN"
  )
    return { delta: { role: "assistant", content: "READY" }, finish: "stop" };
  const names = new Map();
  const answer = decide(model, {
    messages: messages.flatMap(({ role, content, tool_calls, tool_call_id }) => {
      if (role === "system" || role === "developer") return [];
      if (role === "user") return [{ role, content }];
      if (role === "tool") {
        const toolName = names.get(tool_call_id);
        if (!toolName) throw new Error("Uncorrelated tool result");
        return [{ role: "toolResult", toolName, toolCallId: tool_call_id, content }];
      }
      if (role !== "assistant") throw new Error("Unexpected message role");
      return [
        {
          role,
          content: [
            ...(typeof content === "string" ? [{ type: "text", text: content }] : []),
            ...(tool_calls ?? []).map(({ id, function: fn }) => {
              names.set(id, fn.name);
              return { type: "toolCall", id, name: fn.name, arguments: JSON.parse(fn.arguments) };
            }),
          ],
        },
      ];
    }),
  });
  const delta = { role: "assistant" };
  const calls = [];
  for (const part of answer.content) {
    if (part.type === "text") delta.content = (delta.content ?? "") + part.text;
    else if (part.type === "toolCall") {
      if (!tools?.some(({ function: fn }) => fn.name === part.name))
        throw new Error("Faux decision selected an unavailable tool");
      calls.push({
        index: calls.length,
        id: part.id,
        type: "function",
        function: { name: part.name, arguments: JSON.stringify(part.arguments) },
      });
    } else throw new Error("Unexpected faux response");
  }
  if (calls.length) delta.tool_calls = calls;
  return { delta, finish: calls.length ? "tool_calls" : "stop" };
}

const CORE_APP_HANDLER_STAGES = new Set([
  "request-read",
  "body-parse",
  "request-validation",
  "fixture-completion",
  "response-construction",
  "response-write",
]);

export function isCoreAppHandlerStage(stage) {
  return CORE_APP_HANDLER_STAGES.has(stage);
}

export function coreAppFailureReason(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (message.startsWith("Unexpected request") || message === "Unexpected message role")
    return "request-validation-refused";
  if (message.startsWith("Uncorrelated tool result")) return "request-correlation-refused";
  if (message === "Provider request too large") return "request-size-refused";
  return "fixture-handler-error";
}

export async function startCoreAppProvider(models) {
  const token = randomUUID();
  let failure;
  const requests = new Map();
  const server = createServer({ requestTimeout: 5000 }, async (request, response) => {
    if (request.method !== "POST" || request.url !== "/" + token + "/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let handlerStage = "request-read";
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error("Provider request too large");
        chunks.push(chunk);
      }
      handlerStage = "body-parse";
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      handlerStage = "fixture-completion";
      const { delta, finish } = coreAppCompletion(body, models);
      requests.set(body.model, (requests.get(body.model) ?? 0) + 1);
      // shortcut: fixed dwell, use a bounded rendezvous if launches exceed this on supported hosts.
      if (
        body.model === "core-app-agent" &&
        JSON.stringify(body.messages.at(-1)).includes(coreAppParallelTask)
      )
        await delay(8000);
      handlerStage = "response-construction";
      const responseChunks = [
        { delta, finish_reason: null },
        { delta: {}, finish_reason: finish },
      ].map(
        (choice) =>
          "data: " +
          JSON.stringify({
            id: "smoke",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [{ index: 0, ...choice }],
          }) +
          "\n\n",
      );
      handlerStage = "response-write";
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of responseChunks) response.write(chunk);
      response.end("data: [DONE]\n\n");
    } catch (error) {
      const reason = coreAppFailureReason(error);
      const stage =
        reason === "request-size-refused"
          ? "request-read"
          : reason === "request-validation-refused" || reason === "request-correlation-refused"
            ? "request-validation"
            : handlerStage;
      failure ??= {
        error,
        handlerStage: isCoreAppHandlerStage(stage) ? stage : "fixture-completion",
      };
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    config: {
      baseUrl: "http://127.0.0.1:" + server.address().port + "/" + token,
      api: "openai-completions",
      apiKey: "local-smoke-fixture",
      models: models.map((id) => ({ id })),
    },
    requests,
    verify() {
      if (failure) {
        const refusal = new Error("Loopback provider refused the smoke request", {
          cause: failure.error,
        });
        refusal.reason = coreAppFailureReason(failure.error);
        refusal.handlerStage = failure.handlerStage;
        throw refusal;
      }
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function coreAppExecutables() {
  const uid = process.getuid?.();
  if (process.platform !== "darwin" || !uid) throw new Error("Core smoke requires non-root macOS");
  const home = await realpath(homedir());
  const [core, pi] = await Promise.all(
    [".local/share/herdr-core/current/Contents/MacOS/herdr-core", ".local/share/pi/current/pi"].map(
      async (relative) => trustedExecutable(await realpath(join(home, relative))),
    ),
  );
  if (pi !== join(home, ".local/share/pi/versions/1.8.0/pi"))
    throw new Error("Core smoke requires the supported Pi 1.8.0 installation");
  return { core, pi, home };
}

async function trustedExecutable(path) {
  const uid = process.getuid();
  for (let at = path; ; at = dirname(at)) {
    const st = await lstat(at);
    if (
      (st.uid !== uid && st.uid !== 0) ||
      st.mode & 0o022 ||
      !(at === path ? st.isFile() && st.mode & 0o111 && !(st.mode & 0o6000) : st.isDirectory())
    )
      throw new Error("Core smoke executable path is not trusted");
    if (dirname(at) === at) return path;
  }
}

export async function startCoreAppServer(paths, core, home) {
  const endpoint = join(paths.root, "hc.sock");
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: paths.root,
    XDG_STATE_HOME: paths.xdgState,
    XDG_CONFIG_HOME: paths.xdgConfig,
    HC_SESSION: "smoke",
    HC_SOCKET: endpoint,
    // Core 0.1.23's parent-bound direct serve avoids any launchd job or ambient Core.
    HC_LAUNCHD_DIRECT: String(process.pid),
  };
  const log = await open(join(paths.root, "core.log"), "wx", 0o600);
  try {
    const child = spawn(core, ["serve"], {
      env,
      cwd: paths.root,
      stdio: ["ignore", log.fd, log.fd],
    });
    let error;
    child.on("error", (e) => {
      error = e;
    });
    return {
      endpoint,
      child,
      async ready() {
        if (error || child.exitCode !== null || child.signalCode !== null)
          throw new Error("Isolated Core exited during startup");
        const socket = await lstat(endpoint, { throwIfNoEntry: false }).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
        if (!socket) return { done: false };
        if (!socket.isSocket() || socket.uid !== process.getuid())
          throw new Error("Unexpected isolated Core endpoint");
        return { done: true };
      },
    };
  } finally {
    await log.close();
  }
}

export async function coreAppRelay(helper, core, { endpoint, child }) {
  await trustedExecutable(helper);
  let binding;
  const relay = async (use) => {
    const relay = spawn(helper, ["relay", endpoint, core], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 15000,
    });
    const reader = createInterface({ input: relay.stdout });
    const lines = reader[Symbol.asyncIterator]();
    try {
      const failed = Promise.race([once(relay, "close"), once(relay.stdin, "error")]);
      const next = async () => {
        const line = await Promise.race([lines.next(), failed]);
        if (!line || line.done || typeof line.value !== "string")
          throw new Error("Isolated Core relay closed");
        return line.value;
      };
      const peer = await next();
      const call = coreRpc(async (line) => {
        relay.stdin.write(line + "\n");
        return next();
      });
      const hello = await call("hello", { generation: 1 });
      const status = await call("server.status");
      const id = hello?.core?.id;
      if (
        !peer.startsWith(String(child.pid) + ":") ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        status.pid !== child.pid ||
        status.core?.id !== id ||
        !/^[a-f0-9]{32}$/.test(id) ||
        hello.generation !== 1 ||
        hello.version !== CORE_VERSION ||
        status.version !== CORE_VERSION ||
        (binding &&
          (binding.peer !== peer ||
            binding.id !== id ||
            binding.generation !== hello.generation ||
            binding.version !== hello.version ||
            binding.endpoint !== endpoint))
      )
        throw new Error("Isolated Core identity changed or was not proven");
      binding ??= {
        peer,
        id,
        generation: hello.generation,
        version: hello.version,
        endpoint,
      };
      return await use(call);
    } finally {
      reader.close();
      relay.stdin.destroy();
      relay.kill();
    }
  };
  relay.identity = () =>
    binding && {
      coreId: binding.id,
      generation: binding.generation,
      version: binding.version,
      endpoint: binding.endpoint,
    };
  return relay;
}

export function verifyCoreAppIdentity(identity) {
  if (
    typeof identity?.coreId !== "string" ||
    !/^[a-f0-9]{32}$/.test(identity.coreId) ||
    !Number.isSafeInteger(identity.generation) ||
    typeof identity.version !== "string" ||
    !identity.version ||
    typeof identity.endpoint !== "string" ||
    !identity.endpoint
  )
    throw new Error("Isolated Core runtime identity not proven");
  return identity;
}

export function coreRpcExtensionError(text) {
  const source = String(text);
  for (let start = source.indexOf("{"); start >= 0; start = source.indexOf("{", start + 1)) {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let at = start; at < source.length; at++) {
      const char = source[at];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char.charCodeAt(0) === 92) escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try {
          const record = JSON.parse(source.slice(start, at + 1));
          if (
            record.type === "extension_ui_request" &&
            record.method === "notify" &&
            record.notifyType === "error" &&
            typeof record.message === "string"
          )
            return {
              category: "pi-extension-notification-error",
              message: sanitizeCoreAppErrorMessage(record.message),
            };
        } catch {
          break;
        }
        break;
      }
    }
  }
  return undefined;
}

export function sanitizeCoreAppErrorMessage(value) {
  let message = String(value);
  const path = /(~[\\/]|[A-Za-z]:[\\/]|\/)/u.exec(message);
  if (path)
    message =
      message.slice(0, path.index) +
      (path[1].startsWith("~") ? "<home-relative-path>" : "<absolute-path>");
  return message
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu, "<uuid>")
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{20,}\b/gu, "<token>")
    .slice(0, 240);
}

export function coreRpcResponse(text, id) {
  const source = String(text);
  for (let start = source.indexOf("{"); start >= 0; start = source.indexOf("{", start + 1)) {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let at = start; at < source.length; at++) {
      const char = source[at];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char.charCodeAt(0) === 92) escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try {
          const response = JSON.parse(source.slice(start, at + 1));
          if (response.id === id && response.type === "response") return response;
        } catch {
          break;
        }
        break;
      }
    }
  }
  return undefined;
}

export function sanitizeCoreAppPublicText(value, endpoint) {
  return String(value).replaceAll(endpoint, "<core-endpoint>");
}

export function verifyCoreAppLead(terminal, launch, target, requireForeground = true) {
  if (
    typeof terminal?.address !== "string" ||
    !/^t[0-9a-z]+$/.test(terminal.address) ||
    !Number.isSafeInteger(terminal.pid) ||
    terminal.pid <= 0 ||
    !Number.isSafeInteger(terminal.created_ms) ||
    terminal.name !== launch.name ||
    terminal.cwd !== launch.cwd ||
    terminal.parent !== null ||
    !isDeepStrictEqual(terminal.argv, launch.argv) ||
    terminal.rm !== false ||
    (target &&
      (terminal.address !== target.address ||
        terminal.pid !== target.pid ||
        terminal.created_ms !== target.created_ms))
  )
    throw new Error("Isolated Lead terminal identity not proven");
  return (
    !requireForeground ||
    (terminal.state === "live" &&
      terminal.foreground?.pid === terminal.pid &&
      terminal.foreground.cwd === launch.cwd)
  );
}
