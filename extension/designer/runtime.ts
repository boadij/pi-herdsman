import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEditSession } from "./edit-session.ts";
import type { DesignerContext } from "./inventory.ts";
import { startDesignerServer } from "./server.ts";
import { lanInterfaces, lanTransport, type LanInterface } from "./lan.ts";

import { serveNotice, type ServeRequest, type ServeRunner } from "./serve.ts";

type Route = { kind: "loopback" } | { kind: "lan"; selected: LanInterface } | ServeRequest;

type Access = {
  cwd: string;
  trusted: boolean;
  editing: DesignerContext["editing"];
};

export function createDesignerRuntime(
  assetDirectory = fileURLToPath(new URL("./designer/", import.meta.url)),
  transport = lanTransport,
  runner?: ServeRunner,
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
  function close() {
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

  async function open(access: () => Access, route: Route = { kind: "loopback" }) {
    const initial = access();
    const lan = route.kind === "lan" ? route : undefined;
    const selected = lan?.selected;
    if (
      current &&
      (current.kind !== route.kind ||
        current.selected?.address !== selected?.address ||
        current.selected?.name !== selected?.name ||
        current.selected?.mac !== selected?.mac)
    )
      void close();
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
    const context: DesignerContext = { editing, ...(trusted && { projectRoot: cwd }) };
    const edits = createEditSession(context);
    const server = closing.then(() =>
      startDesignerServer({
        ...(selected && { lan: () => transport(selected) }),
        ...(route.kind === "tailscale" && { serve: route, runner }),
        onRevoked() {
          if (current?.authorized === authorized) void close().catch(() => {});
        },
        assetDirectory,
        isAuthorized: authorized,
        async operation(input) {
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
        },
      }),
    );
    current = { kind: route.kind, selected, authorized, edits, server };
    return launch(server);
  }

  return { open, close };
}

export function createSessionDesigner(
  editing: (ctx: ExtensionContext) => DesignerContext["editing"],
  runtime = createDesignerRuntime(),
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

  async function show(ctx: ExtensionContext, kind: Route["kind"] = "loopback") {
    if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc"))
      throw new Error(
        "Designer needs Pi TUI or RPC notifications. Run pi-herdsman-designer in a terminal instead.",
      );
    const owner = session;
    const mode = ctx.mode;
    let route: Route = { kind: "loopback" };
    if (kind !== "loopback" && mode !== "tui")
      throw new Error("Select remote access in the local Pi TUI or use the terminal CLI.");
    if (kind === "tailscale") {
      if (
        (await ctx.ui.confirm(
          "Allow temporary Tailscale Serve access with permitted edits?",
          serveNotice,
        )) !== true
      )
        return;
      route = { kind, report: (message) => ctx.ui.notify(message, "warning") };
    } else if (kind === "lan") {
      const interfaces = list();
      if (!interfaces.length) throw new Error("Designer needs a unique private LAN IPv4 address");
      const labels = interfaces.map(({ address, name }) => `${address} (${name})`);
      const choice = await ctx.ui.select("Offer Designer over HTTPS on this private LAN?", labels);
      if (!choice) return;
      const selected = interfaces[labels.indexOf(choice)];
      if (!selected) throw new Error("Unknown Designer interface");
      route = { kind, selected };
    }
    const { url } = await runtime.open(() => {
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
      return { cwd: ctx.cwd, trusted: ctx.isProjectTrusted() === true, editing: editing(ctx) };
    }, route);
    ctx.ui.notify(designerLink(url, kind), "info");
  }

  return { reset, show };
}

export function designerLink(url: string, kind: Route["kind"] = "loopback") {
  const route =
    kind === "lan"
      ? "LAN HTTPS. The self-signed certificate is not automatically trusted: stop on any certificate warning and never bypass it"
      : kind === "tailscale"
        ? "Tailscale HTTPS"
        : "loopback";
  return `Herdsman Designer · temporary ${route} link (keep private):\n${url}`;
}
