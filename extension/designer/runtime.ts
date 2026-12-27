import { realpathSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { isContainerRoute, serveDesignerChannel, type ContainerRoute } from "./channel.ts";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEditSession } from "./edit-session.ts";
import type { DesignerContext } from "./inventory.ts";
import { startDesignerServer } from "./server.ts";
import { lanInterfaces, lanTransport, type LanInterface } from "./lan.ts";

import { serveNotice, type ServeRequest, type ServeRunner } from "./serve.ts";

type Route =
  | { kind: "loopback" | "host" }
  | { kind: "lan"; selected?: LanInterface }
  | ServeRequest;

type Access = {
  cwd: string;
  trusted: boolean;
  editing: DesignerContext["editing"];
};

function captureAccess(initial: Access) {
  const { cwd, trusted, editing } = initial;
  const directory = realpathSync(cwd);
  const original = statSync(directory, { bigint: true });
  function matches(next: Access) {
    if (
      next.cwd !== cwd ||
      next.trusted !== trusted ||
      next.editing !== editing ||
      realpathSync(cwd) !== directory
    )
      return false;
    const live = statSync(directory, { bigint: true });
    return live.isDirectory() && live.dev === original.dev && live.ino === original.ino;
  }
  return matches;
}

function designerOperations(initial: Access, authorized: () => boolean) {
  const { cwd, trusted, editing } = initial;
  const context: DesignerContext = { editing, ...(trusted && { projectRoot: cwd }) };
  const edits = createEditSession(context);
  async function operation(input: unknown) {
    if (!authorized()) throw new Error("Designer access revoked");
    const result = edits.operation(input);
    if (!result || !("thinkingLevels" in result) || !result.scopes?.length) return result;
    // Optional discovery must not affect Pi startup or manual editing.
    try {
      const { readSuggestionCatalog } = await import("./catalog.ts");
      if (authorized())
        return {
          ...result,
          catalog: await readSuggestionCatalog(context.projectRoot, authorized),
        };
    } catch {
      // An unavailable discovery module leaves the base options intact.
    }
    return result;
  }
  return { edits, operation };
}

export function createDesignerRuntime(
  assetDirectory = fileURLToPath(new URL("./designer/", import.meta.url)),
  transport = lanTransport,
  runner?: ServeRunner,
  env = process.env,
) {
  let current:
    | {
        kind: Route["kind"];
        selected?: LanInterface;
        listener?: Awaited<ReturnType<typeof startDesignerServer>>;
        authorized: (incoming?: Access) => boolean;
        edits: ReturnType<typeof createEditSession>;
        server: ReturnType<typeof startDesignerServer>;
      }
    | undefined;

  let closing = Promise.resolve();
  let privateChannel: ReturnType<typeof serveDesignerChannel> | undefined;
  let privateRoute:
    | {
        kind: ContainerRoute;
        matches: (access: Access) => boolean;
        edits: ReturnType<typeof createEditSession>;
      }
    | undefined;
  let connecting: Socket | undefined;
  let generation = 0;
  function close() {
    generation++;
    connecting?.destroy();
    connecting = undefined;
    privateRoute = undefined;
    privateChannel?.close();
    privateChannel = undefined;
    const previous = current;
    current = undefined;
    previous?.edits.reset();
    previous?.listener?.revoke();
    if (previous)
      closing = previous.server.then(
        (server) => server.close(),
        () => {},
      );
    return closing;
  }

  function changesRoute(route: Route) {
    const companion = isContainerRoute(route.kind) && containerConfigured();
    if (privateRoute) return !companion || privateRoute.kind !== route.kind;
    if (current && companion) return true;
    const selected = route.kind === "lan" ? route.selected : undefined;
    return (
      current &&
      (current.kind !== route.kind ||
        current.selected?.address !== selected?.address ||
        current.selected?.name !== selected?.name ||
        current.selected?.mac !== selected?.mac)
    );
  }

  function activeDraft() {
    return (privateRoute ?? current)?.edits.activeDraftVersion();
  }

  function draftAtRisk(route: Route) {
    return changesRoute(route) ? activeDraft() : undefined;
  }

  function captureDraft() {
    const version = activeDraft();
    const owner = privateRoute ?? current;
    const capturedGeneration = generation;
    return () => {
      const latest = activeDraft();
      return (
        capturedGeneration === generation &&
        owner === (privateRoute ?? current) &&
        latest?.draftId === version?.draftId &&
        latest?.revision === version?.revision
      );
    };
  }

  function containerConfigured() {
    return env.DESIGNER_COMPANION_IPC !== undefined;
  }

  async function open(access: () => Access, route: Route = { kind: "loopback" }) {
    if (isContainerRoute(route.kind) && (containerConfigured() || route.kind === "host")) {
      const ipc = env.DESIGNER_COMPANION_IPC;
      if (!ipc || !isAbsolute(ipc)) throw new Error("Designer companion IPC is not configured");
      const channel = privateChannel;
      if (channel && privateRoute?.kind === route.kind && privateRoute.matches(access())) {
        generation++;
        const url = await channel.rotate();
        if (privateChannel !== channel || !privateRoute?.matches(access()))
          throw new Error("Designer access changed");
        return { url };
      }
      return bindCompanion(access, () => createConnection(ipc), route.kind);
    }
    const initial = access();
    const selected = route.kind === "lan" ? route.selected : undefined;
    if (changesRoute(route) || privateChannel || connecting) void close();
    else generation++;
    const matches = captureAccess(initial);
    async function launch(server: ReturnType<typeof startDesignerServer>) {
      try {
        const listener = await server;
        if (current?.server !== server || !matches(access()))
          throw new Error("Designer access changed");
        current.listener = listener;
        const url = await listener.launchUrl();
        if (current?.server !== server) throw new Error("Designer access revoked");
        return { url };
      } catch (error) {
        if (current?.server === server) await close().catch(() => {});
        throw error;
      }
    }
    if (current?.authorized(initial)) return launch(current.server);
    function authorized(incoming?: Access): boolean {
      if (current?.authorized !== authorized) return false;
      try {
        if (matches(access()) && (!incoming || matches(incoming))) return true;
      } catch {
        // Pi context getters throw after their runner has been retired.
      }
      void close().catch(() => {});
      return false;
    }
    const { edits, operation } = designerOperations(initial, authorized);
    const server = closing.then(() =>
      startDesignerServer({
        ...(selected && { lan: () => transport(selected) }),
        ...(route.kind === "tailscale" && { serve: route, runner }),
        onRevoked() {
          if (current?.authorized === authorized) void close().catch(() => {});
        },
        assetDirectory,
        isAuthorized: authorized,
        operation,
      }),
    );
    current = { kind: route.kind, selected, authorized, edits, server };
    return launch(server);
  }

  // Internal entry for an explicitly authorized launch on a provisioned stream.
  // The access callback must remain bound to the exact owning Pi session.
  async function bindCompanion(
    access: () => Access,
    stream: Socket | (() => Socket),
    route?: ContainerRoute,
  ) {
    let socket = typeof stream === "function" ? undefined : stream;
    try {
      const initial = access();
      const matches = captureAccess(initial);
      const shutdown = close();
      const binding = generation;
      await shutdown;
      if (generation !== binding || current || privateChannel)
        throw new Error("Designer access changed");
      function authorized() {
        try {
          return matches(access());
        } catch {
          return false;
        }
      }
      const { edits, operation } = designerOperations(initial, authorized);
      if (!socket && typeof stream === "function") {
        socket = stream();
        connecting = socket;
        const timer = setTimeout(() => socket?.destroy(), 3000);
        try {
          await Promise.race([
            once(socket, "connect"),
            once(socket, "close").then(() => {
              throw new Error("Designer companion IPC unavailable");
            }),
          ]);
        } finally {
          clearTimeout(timer);
          if (connecting === socket) connecting = undefined;
        }
      }
      if (!socket || generation !== binding || !authorized())
        throw new Error("Designer access changed");
      const channel = serveDesignerChannel(socket, authorized, operation, route);
      if (!channel.signal.aborted) {
        privateChannel = channel;
        privateRoute = route && { kind: route, matches, edits };
        channel.signal.addEventListener(
          "abort",
          () => {
            edits.reset();
            if (privateChannel === channel) {
              privateChannel = undefined;
              privateRoute = undefined;
            }
          },
          { once: true },
        );
      }
      const url = await channel.url;
      if (privateChannel !== channel || !authorized()) {
        channel.close();
        throw new Error("Designer access changed");
      }
      return { url };
    } catch (error) {
      socket?.destroy();
      throw error;
    }
  }

  function containerRouteVisible(kind: ContainerRoute) {
    return env.DESIGNER_CONTAINER_ROUTES?.split(",").includes(kind) ?? true;
  }

  return {
    open,
    close,
    bindCompanion,
    containerConfigured,
    containerRouteVisible,
    draftAtRisk,
    captureDraft,
  };
}

const routeChoices = ["This computer", "Local network (LAN)", "Tailscale"];

export function createSessionDesigner(
  editing: (ctx: ExtensionContext) => DesignerContext["editing"],
  runtime: Pick<
    ReturnType<typeof createDesignerRuntime>,
    | "open"
    | "close"
    | "draftAtRisk"
    | "captureDraft"
    | "containerConfigured"
    | "containerRouteVisible"
  > = createDesignerRuntime(),
  list = lanInterfaces,
) {
  let session: { manager: ExtensionContext["sessionManager"]; id: string; cwd: string } | undefined;

  function reset(ctx?: ExtensionContext) {
    session = ctx && {
      manager: ctx.sessionManager,
      id: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
    };
    return runtime.close();
  }

  async function show(ctx: ExtensionContext, requested?: Route["kind"]) {
    if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc"))
      throw new Error(
        "Designer needs Pi TUI or RPC notifications. Run pi-herdsman-designer in a terminal instead.",
      );
    const owner = session;
    const mode = ctx.mode;
    const container = runtime.containerConfigured();
    if (requested && requested !== "loopback" && mode !== "tui")
      throw new Error("Select remote access in the local Pi TUI or use the terminal CLI.");
    function assertSession() {
      if (
        !owner ||
        owner !== session ||
        !ctx.hasUI ||
        ctx.mode !== mode ||
        owner.manager !== ctx.sessionManager ||
        owner.id !== ctx.sessionManager.getSessionId() ||
        owner.cwd !== ctx.cwd
      )
        throw new Error("Designer requires the active Pi session");
    }
    function access() {
      assertSession();
      return { cwd: ctx.cwd, trusted: ctx.isProjectTrusted() === true, editing: editing(ctx) };
    }
    const matches = captureAccess(access());
    const draftUnchanged = runtime.captureDraft();
    function recheck() {
      if (!matches(access()) || runtime.containerConfigured() !== container)
        throw new Error("Designer access changed during confirmation");
      if (!draftUnchanged()) throw new Error("The active Designer draft changed; try again.");
    }

    let kind = requested ?? "loopback";
    if (requested === undefined && mode === "tui") {
      const choices = [
        routeChoices[0],
        ...(container && runtime.containerRouteVisible("host") ? ["Docker host"] : []),
        ...(!container || runtime.containerRouteVisible("lan") ? [routeChoices[1]] : []),
        ...(!container || runtime.containerRouteVisible("tailscale") ? [routeChoices[2]] : []),
      ];
      const choice = await ctx.ui.select("How would you like to access Designer?", choices);
      if (choice === undefined) return;
      if (!choices.includes(choice)) throw new Error("Unknown Designer access route");
      if (choice === routeChoices[0]) kind = "loopback";
      else if (container && choice === "Docker host") kind = "host";
      else if (choice === routeChoices[1]) kind = "lan";
      else if (choice === routeChoices[2]) kind = "tailscale";
      else throw new Error("Unknown Designer access route");
      recheck();
    }

    let route: Route = { kind: "loopback" };
    if (kind === "tailscale") {
      if (
        (await ctx.ui.confirm(
          "Allow temporary Tailscale Serve access with permitted edits?",
          serveNotice,
        )) !== true
      )
        return;
      route = { kind, report: (message) => ctx.ui.notify(message, "warning") };
    } else if (kind === "lan" && !container) {
      const interfaces = list();
      if (!interfaces.length) throw new Error("Designer needs a unique private LAN IPv4 address");
      const labels = interfaces.map(({ address, name }) => `${address} (${name})`);
      const choice = await ctx.ui.select("Offer Designer over HTTPS on this private LAN?", labels);
      if (!choice) return;
      const selected = interfaces[labels.indexOf(choice)];
      if (!selected) throw new Error("Unknown Designer interface");
      route = { kind, selected };
    } else if (kind === "lan" || kind === "host") {
      route = { kind };
    }
    recheck();
    if (runtime.draftAtRisk(route)) {
      if (
        (await ctx.ui.confirm(
          "Switch Designer access and discard the active draft?",
          "Changing access closes the old link and discards unsaved work. Cancel to save or discard it in the browser first.",
        )) !== true
      )
        return;
      recheck();
    }
    const { url } = await runtime.open(() => {
      const live = access();
      if (!matches(live) || runtime.containerConfigured() !== container)
        throw new Error("Designer access changed during confirmation");
      return live;
    }, route);
    ctx.ui.notify(designerLink(url, kind, container), "info");
  }

  return { reset, show };
}

export function designerLink(url: string, kind: Route["kind"] = "loopback", container = false) {
  const route =
    kind === "lan"
      ? container
        ? url.startsWith("https:")
          ? "LAN HTTPS (operator proxy)"
          : "LAN HTTP"
        : "LAN HTTPS. The self-signed certificate is not automatically trusted: stop on any certificate warning and never bypass it"
      : kind === "tailscale"
        ? "Tailscale HTTPS"
        : kind === "host"
          ? "Docker host loopback HTTP"
          : "loopback";
  return `Herdsman Designer · temporary ${route} link (keep private):\n${url}`;
}
