import type { Socket } from "node:net";

const maxFrame = 1024 * 1024 + 1024; // Allow the HTTP body plus its envelope.
const timeout = 15_000;
const maxOutstanding = 3; // One in flight, plus two waiting browser operations.
const decoder = new TextDecoder("utf-8", { fatal: true });
const unavailable = () => new Error("Designer private channel unavailable");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Frame = Record<string, unknown>;
export type ContainerRoute = "host" | "lan" | "tailscale";
const routeFailures = {
  "route-not-enabled": "Designer container route unavailable: route-not-enabled",
  configuration: "Designer container route unavailable: missing or invalid configuration",
  network: "Designer container route unavailable: expected one non-loopback IPv4 bind address",
  busy: "Designer companion busy",
  startup: "Designer container route unavailable: could not establish the listener or forwarding",
};
export class DesignerRouteError extends Error {
  readonly reason: keyof typeof routeFailures;
  constructor(reason: keyof typeof routeFailures) {
    super(routeFailures[reason]);
    this.reason = reason;
  }
}

export function isContainerRoute(value: unknown): value is ContainerRoute {
  return value === "host" || value === "lan" || value === "tailscale";
}

// The caller supplies one exclusively owned, already connected private stream.
// Neither end resolves a name, looks up a session, or reconnects.
export function designerFraming(socket: Socket, receive: (frame: Frame) => void, limit = maxFrame) {
  const life = new AbortController();
  const header = Buffer.alloc(4);
  let frame: Buffer | undefined;
  let offset = 0;
  let timer: NodeJS.Timeout | undefined;

  function close() {
    if (life.signal.aborted) return;
    clearTimeout(timer);
    life.abort();
    socket.destroy();
  }

  socket.on("error", close);
  socket.once("end", close);
  socket.once("close", close);
  if (socket.destroyed || socket.connecting || !socket.readable || !socket.writable) close();
  socket.on("data", (chunk: Buffer) => {
    try {
      let cursor = 0;
      while (cursor < chunk.length && !life.signal.aborted) {
        timer ??= setTimeout(close, timeout);
        const target = frame ?? header;
        const copied = chunk.copy(target, offset, cursor, cursor + target.length - offset);
        cursor += copied;
        offset += copied;
        if (offset !== target.length) continue;
        offset = 0;
        if (!frame) {
          const length = header.readUInt32BE();
          if (!length || length > limit) return close();
          frame = Buffer.allocUnsafe(length);
          continue;
        }
        const value: unknown = JSON.parse(decoder.decode(frame));
        frame = undefined;
        clearTimeout(timer);
        timer = undefined;
        if (!value || typeof value !== "object" || Array.isArray(value)) return close();
        const message = value as Frame;
        if (message.v !== 1) return close();
        receive(message);
      }
    } catch {
      close();
    }
  });

  function send(message: Frame, written?: () => void) {
    if (life.signal.aborted) throw unavailable();
    const json = JSON.stringify({ v: 1, ...message });
    const length = Buffer.byteLength(json);
    if (length > limit) throw unavailable();
    const output = Buffer.allocUnsafe(4 + length);
    output.writeUInt32BE(length);
    output.write(json, 4);
    socket.write(output, (error) => (error ? close() : written?.()));
  }

  return { signal: life.signal, close, send };
}

function exact(message: Frame, ...fields: string[]) {
  return (
    Object.keys(message).length === fields.length + 1 &&
    fields.every((key) => Object.hasOwn(message, key))
  );
}

export function relayDesignerChannel(socket: Socket, rotate?: () => Promise<string>) {
  let sequence = 0;
  let route: ContainerRoute | undefined;
  type Job = ReturnType<typeof deferred<unknown>> & {
    input: unknown;
    valid: () => boolean;
    deadline: number;
  };
  let pending: Job | undefined;
  const waiting: Job[] = [];
  const startup = deferred<ContainerRoute>();
  let rotating = false;
  let timer: NodeJS.Timeout | undefined = setTimeout(() => link.close(), timeout);
  const link = designerFraming(socket, (message) => {
    if (!route) {
      if (
        message.kind !== "ready" ||
        !exact(message, "kind", "route") ||
        !isContainerRoute(message.route)
      )
        return link.close();
      route = message.route;
      clearTimeout(timer);
      startup.resolve(route);
      return;
    }
    if (message.kind === "rotate" && exact(message, "kind") && rotate && published && !rotating) {
      rotating = true;
      void rotate()
        .then((url) => {
          if (!link.signal.aborted) link.send({ kind: "link", url, route });
          rotating = false;
        })
        .catch(link.close);
      return;
    }
    const result = pending;
    if (!result || message.id !== sequence || performance.now() >= result.deadline)
      return link.close();
    if (message.kind === "result" && exact(message, "kind", "id", "output"))
      result.resolve(message.output);
    else if (message.kind === "failed" && exact(message, "kind", "id"))
      result.reject(new Error("Designer operation failed"));
    else return link.close();
    pending = undefined;
    clearTimeout(timer);
    // Finish validating received frames before sending the next operation.
    queueMicrotask(dispatch);
  });

  function closed() {
    clearTimeout(timer);
    startup.reject(unavailable());
    pending?.reject(unavailable());
    pending = undefined;
    for (const job of waiting.splice(0)) job.reject(unavailable());
  }
  link.signal.addEventListener("abort", closed, { once: true });
  if (link.signal.aborted) closed();

  function dispatch() {
    if (pending || link.signal.aborted) return;
    let job: Job | undefined;
    while ((job = waiting.shift())) {
      pending = job;
      try {
        const remaining = job.deadline - performance.now();
        if (remaining <= 0) return link.close();
        // May synchronously revoke and close this channel on lease expiry.
        if (job.valid() && !link.signal.aborted) {
          timer = setTimeout(link.close, Math.ceil(remaining));
          link.send({ kind: "operation", id: ++sequence, input: job.input });
          return;
        }
        job.reject(unavailable());
        pending = undefined;
      } catch {
        return link.close();
      }
    }
  }

  async function operation(input: unknown, valid = () => true) {
    if (!published || link.signal.aborted) throw unavailable();
    if (waiting.length + Number(!!pending) >= maxOutstanding)
      throw new Error("Designer private channel busy");
    const job = { ...deferred<unknown>(), input, valid, deadline: performance.now() + timeout };
    waiting.push(job);
    dispatch();
    return job.promise;
  }
  async function decline(reason: keyof typeof routeFailures) {
    if (!route || published || link.signal.aborted) return;
    await new Promise<void>((resolve) => {
      link.signal.addEventListener("abort", () => resolve(), { once: true });
      const deadline = setTimeout(link.close, 1000);
      try {
        link.send({ kind: "unavailable", reason, route }, () => {
          clearTimeout(deadline);
          // Deliver the framed response before ending the stream.
          socket.end();
          resolve();
        });
      } catch {
        clearTimeout(deadline);
        link.close();
      }
    });
  }

  function publish(url: string) {
    if (!route || published) throw unavailable();
    link.send({ kind: "link", url, route });
    published = true;
  }
  let published = false;
  return {
    ready: startup.promise,
    signal: link.signal,
    close: link.close,
    operation,
    publish,
    decline,
  };
}

export function serveDesignerChannel(
  socket: Socket,
  isAuthorized: () => boolean,
  operation: (input: unknown) => unknown | Promise<unknown>,
  route: ContainerRoute,
) {
  let sequence = 0;
  let published = false;
  const launch = deferred<string>();
  let renewal: ReturnType<typeof deferred<string>> | undefined;
  let renewalTimer: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  const link = designerFraming(socket, (message) => {
    if (
      !published &&
      message.kind === "unavailable" &&
      exact(message, "kind", "reason", "route") &&
      message.route === route &&
      typeof message.reason === "string" &&
      Object.hasOwn(routeFailures, message.reason)
    ) {
      launch.reject(new DesignerRouteError(message.reason as keyof typeof routeFailures));
      return link.close();
    }
    if (!published || (renewal && message.kind === "link")) {
      if (
        message.kind !== "link" ||
        !exact(message, "kind", "url", "route") ||
        message.route !== route ||
        typeof message.url !== "string" ||
        !isAuthorized()
      )
        return link.close();
      const url = new URL(message.url);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        !/^#[\w-]{43}$/.test(url.hash) ||
        url.href !== url.origin + "/" + url.hash
      )
        return link.close();
      if (renewal) {
        clearTimeout(renewalTimer);
        renewal.resolve(url.href);
        renewal = undefined;
      } else {
        clearTimeout(deadline);
        deadline = undefined;
        published = true;
        launch.resolve(url.href);
      }
      return;
    }
    if (
      deadline ||
      message.kind !== "operation" ||
      !exact(message, "kind", "id", "input") ||
      message.id !== sequence + 1 ||
      !isAuthorized()
    )
      return link.close();

    const id = ++sequence;
    deadline = setTimeout(link.close, timeout);
    const written = () => {
      clearTimeout(deadline);
      deadline = undefined;
    };
    void (async () => {
      let reply: Frame;
      try {
        reply = { kind: "result", id, output: (await operation(message.input)) ?? null };
      } catch {
        reply = { kind: "failed", id };
      }
      if (!link.signal.aborted && isAuthorized()) link.send(reply, written);
      else link.close();
    })().catch(link.close);
  });

  function closed() {
    clearTimeout(deadline);
    launch.reject(unavailable());
    clearTimeout(renewalTimer);
    renewal?.reject(unavailable());
    renewal = undefined;
  }
  link.signal.addEventListener("abort", closed, { once: true });
  try {
    if (link.signal.aborted) closed();
    else if (isContainerRoute(route) && isAuthorized()) {
      deadline = setTimeout(link.close, timeout);
      link.send({ kind: "ready", route });
    } else link.close();
  } catch {
    link.close();
  }
  async function rotate() {
    if (!published || renewal || link.signal.aborted || !isAuthorized()) throw unavailable();
    const result = deferred<string>();
    renewal = result;
    renewalTimer = setTimeout(link.close, timeout);
    try {
      link.send({ kind: "rotate" });
    } catch {
      link.close();
    }
    return result.promise;
  }
  return { close: link.close, signal: link.signal, url: launch.promise, rotate };
}
