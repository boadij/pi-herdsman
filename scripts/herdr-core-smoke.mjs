import { spawn } from "node:child_process";
import { lstat, open, readFile, realpath, writeFile } from "node:fs/promises";
import { release, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { coreRpc } from "../extension/herdr-core-process.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { herdrCoreCases, herdrCoreParallelTask, decide } from "./smoke-faux.mjs";
import packageMetadata from "../package.json" with { type: "json" };

const runtime = packageMetadata.piHerdsman.runtime;

// Only the Core smoke fixture uses this wire adapter; Pi still runs its real provider client.
export function herdrCoreCompletion({ model, messages, tools }, models) {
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
        throw Object.assign(new Error("Faux decision selected an unavailable tool"), {
          catalog:
            tools === undefined
              ? "absent"
              : tools === null
                ? "null"
                : tools.length === 0
                  ? "empty"
                  : "wrong",
          initialLead:
            model === "herdr-core-lead" &&
            part.name === "delegate_agent" &&
            lastMessage?.role === "user" &&
            lastUserText === herdrCoreCases[0].prompt &&
            messages.slice(0, -1).every(({ role }) => role === "system" || role === "developer"),
        });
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

const HERDR_CORE_HANDLER_STAGES = new Set([
  "request-read",
  "body-parse",
  "request-validation",
  "fixture-completion",
  "response-construction",
  "response-write",
]);

export function isHerdrCoreHandlerStage(stage) {
  return HERDR_CORE_HANDLER_STAGES.has(stage);
}

export function herdrCoreFailureReason(error, stage) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (message.startsWith("Unexpected request") || message === "Unexpected message role")
    return "request-validation-refused";
  if (message.startsWith("Uncorrelated tool result")) return "request-correlation-refused";
  if (message === "Provider request too large") return "request-size-refused";
  if (message === "Herdr Core Agent did not receive the exact smoke task")
    return "agent-task-mismatch";
  if (message === "Unexpected Herdr Core Lead prompt") return "lead-prompt-mismatch";
  if (message === "Herdr Core delegation refused") return "delegation-refused";
  if (message === "Herdr Core Lead did not receive the expected Agent result")
    return "agent-result-mismatch";
  if (message === "Uncorrelated Herdr Core delegation; refusing to retry")
    return "delegation-uncorrelated";
  if (message === "Faux decision selected an unavailable tool") return "fixture-tool-unavailable";
  if (message === "Unexpected faux response") return "fixture-response-invalid";
  if (/^Agent [\w-]+ did not complete successfully:/u.test(message)) return "agent-not-completed";
  if (stage === "fixture-completion") {
    if (error?.code === "ERR_ASSERTION") return "fixture-assertion";
    if (error instanceof SyntaxError) return "fixture-syntax-error";
    if (error instanceof TypeError) return "fixture-type-error";
  }
  return "fixture-handler-error";
}

export async function startHerdrCoreProvider(models, fixture) {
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
      const { delta, finish } = (await fixture?.(body)) ?? herdrCoreCompletion(body, models);
      requests.set(body.model, (requests.get(body.model) ?? 0) + 1);
      // shortcut: fixed dwell, use a bounded rendezvous if launches exceed this on supported hosts.
      if (
        body.model === "herdr-core-agent" &&
        JSON.stringify(body.messages.at(-1)).includes(herdrCoreParallelTask)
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
      const reason = herdrCoreFailureReason(error, handlerStage);
      const stage =
        reason === "request-size-refused"
          ? "request-read"
          : reason === "request-validation-refused" || reason === "request-correlation-refused"
            ? "request-validation"
            : handlerStage;
      failure ??= {
        error,
        reason,
        handlerStage: isHerdrCoreHandlerStage(stage) ? stage : "fixture-completion",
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
        refusal.reason = failure.reason;
        if (failure.reason === "fixture-tool-unavailable") refusal.catalog = failure.error.catalog;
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

export async function herdrCoreExecutables() {
  const uid = process.getuid?.();
  const platform = process.platform;
  if (!uid || !["darwin", "linux"].includes(platform))
    throw new Error("Core smoke requires non-root macOS or Linux");
  const home = await realpath(userInfo().homedir);
  const { resolveTrustedCoreInstallations } = await import("../extension/core-installation.ts");
  return {
    ...resolveTrustedCoreInstallations({ home, uid, platform, piVersion: runtime.pi }),
    home,
  };
}

export function herdrCoreEndpoint(root, platform) {
  const endpoint = join(root, "hc.sock");
  // Leave one byte for the terminating NUL in sockaddr_un.sun_path.
  if (Buffer.byteLength(endpoint) >= (platform === "darwin" ? 104 : 108))
    throw new Error("Isolated Core socket path exceeds the platform limit");
  return endpoint;
}

export async function publicSmokeSummaryDirectory(directory) {
  if (directory === undefined) return;
  const stat = isAbsolute(directory) && (await lstat(directory));
  if (
    !stat ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022 ||
    (await realpath(directory)) !== directory
  )
    throw new Error(
      "Public smoke summary directory must be canonical, owned, and not writable by others",
    );
  return directory;
}

export async function writeHerdrCorePublicSummary(
  directory,
  { scenario, revision, pi, core, tui },
) {
  const contracts = {
    "herdr-cross-backend": [
      "Cross-backend exclusive Manager authority and physical checkout protection",
      "Both live Manager conflicts refused; Core assignment claim and reverse Git inventory conflict distinguished; sequential authority handover and same-physical-checkout TUI reuse verified",
    ],
    "herdr-core": [
      "Exact Agent results and settlement",
      "Basic, repeated, parallel and nested delegation verified",
    ],
    "herdr-core-recovery": [
      "Ordinary Core Lead restore after exact settled-record removal and during live Agent work",
      "The exact pruned Agent remained settled without rerun, redelivery, or unresolved work. The original live Agent accepted a distinct steering request, ran the receiver turn, and returned its original assignment result. Exact processes exited cleanly.",
    ],
    "herdr-core-supervision": [
      "Exact Chief and Manager activation, delegation, retained startup, handoff and release",
      "Fresh activation, persistence, profile prompts, Coordinator Agent settlement and normal release verified. Reconciled the exact retained launch under current authority without dispatch or worktree changes. Missing and mismatched assignment receipts remained unresolved; the exact receipt verified persistence, not task acceptance.",
    ],
  };
  const kernel = release();
  if (
    !Object.hasOwn(contracts, scenario) ||
    typeof revision !== "string" ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision) ||
    ![pi, core, kernel, ...(scenario === "herdr-cross-backend" ? [tui] : [])].every(
      (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/.test(value),
    )
  )
    throw new Error("Invalid public Core smoke provenance");
  const [expected, observed] = contracts[scenario];
  const summary =
    JSON.stringify(
      {
        schemaVersion: 1,
        sourceSha: revision,
        runtime: {
          pi,
          herdrCore: core,
          ...(scenario === "herdr-cross-backend" ? { herdr: tui } : {}),
        },
        platform: { os: process.platform, arch: process.arch, kernel },
        scenario,
        stage: "cleanup-verified",
        expected,
        observed,
        cleanup:
          "Verified terminal exits and isolated server/socket absence; private evidence retained",
      },
      null,
      2,
    ) + "\n";
  if (Buffer.byteLength(summary) > 4096)
    throw new Error("Public Core smoke summary exceeds its limit");
  await writeFile(join(await publicSmokeSummaryDirectory(directory), scenario + ".json"), summary, {
    flag: "wx",
    mode: 0o600,
  });
}

export async function installedSmokePackage(directory) {
  if (!isAbsolute(directory) || (await realpath(directory)) !== directory)
    throw new Error("Installed smoke requires a canonical absolute package directory");
  const extension = join(directory, "dist", "index.js");
  const manifest = join(directory, "package.json");
  for (const path of [manifest, extension])
    await trustedPath(path, false, "Installed smoke requires trusted regular package files");
  const { name, version } = JSON.parse(await readFile(manifest, "utf8"));
  if (name !== packageMetadata.name || typeof version !== "string" || !version)
    throw new Error("Installed smoke requires a versioned pi-herdsman package");
  return { extension, packageId: name + "@" + version };
}

export async function installedHerdrCoreSmokeArtifacts(directory) {
  const { extension } = await installedSmokePackage(directory);
  const helper = join(
    dirname(extension),
    "herdr-core-observer-" + process.platform + "-" + process.arch,
  );
  await trustedExecutable(helper);
  return { extension, helper };
}

function trustedExecutable(path) {
  return trustedPath(path, true, "Core smoke executable path is not trusted");
}

async function trustedPath(path, executable, error) {
  const uid = process.getuid();
  for (let at = path; ; at = dirname(at)) {
    const st = await lstat(at);
    if (
      (st.uid !== uid && st.uid !== 0) ||
      st.mode & 0o022 ||
      !(at === path
        ? st.isFile() && (!executable || (st.mode & 0o111 && !(st.mode & 0o6000)))
        : st.isDirectory())
    )
      throw new Error(error);
    if (dirname(at) === at) return path;
  }
}

export async function startHerdrCoreServer(paths, core, home) {
  const endpoint = herdrCoreEndpoint(paths.root, process.platform);
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: paths.root,
    XDG_STATE_HOME: paths.xdgState,
    XDG_CONFIG_HOME: paths.xdgConfig,
    HC_SESSION: "smoke",
    HC_SOCKET: endpoint,
    ...(process.platform === "darwin"
      ? { HC_LAUNCHD_DIRECT: String(process.pid) } // Direct serve avoids launchd on macOS.
      : { XDG_RUNTIME_DIR: paths.root }),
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

class CoreRelayClosed extends Error {}

export async function requestHerdrCoreStop(call) {
  try {
    const result = await call("server.stop");
    if (result?.stopped !== true) throw new Error("Core RPC response rejected: server.stop");
  } catch (error) {
    // Core can exit before the observer revalidates the peer to forward the reply.
    // EOF is not success: the caller still verifies child exit and endpoint removal.
    if (!(error instanceof CoreRelayClosed)) throw error;
  }
}

export async function herdrCoreRelay(helper, core, { endpoint, child }) {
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
      const failed = Promise.race([
        once(relay, "close").then(() => ({ done: true })),
        once(relay.stdin, "error"),
      ]);
      const next = async () => {
        const line = await Promise.race([lines.next(), failed]);
        if (line?.done) throw new CoreRelayClosed("Isolated Core relay closed");
        if (!line || typeof line.value !== "string") throw new Error("Isolated Core relay closed");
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
        hello.version !== runtime.herdrCore.version ||
        status.version !== runtime.herdrCore.version ||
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

export function verifyHerdrCoreIdentity(identity) {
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

export function sanitizeHerdrCorePublicText(value, endpoint) {
  return String(value).replaceAll(endpoint, "<core-endpoint>");
}

export function verifyHerdrCoreLead(terminal, launch, target, requireForeground = true) {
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
