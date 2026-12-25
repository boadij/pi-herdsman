import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readDesignerInventory, type DesignerContext } from "./inventory.ts";
import { startDesignerServer } from "./server.ts";

type Access = {
  cwd: string;
  trusted: boolean;
  editing: DesignerContext["editing"];
};

export function createDesignerRuntime(
  assetDirectory = fileURLToPath(new URL("./designer/", import.meta.url)),
) {
  let current:
    | {
        authorized: (incoming?: Access) => boolean;
        server: ReturnType<typeof startDesignerServer>;
      }
    | undefined;

  async function close() {
    const previous = current;
    current = undefined;
    if (previous) await (await previous.server).close();
  }

  async function open(access: () => Access) {
    const initial = access();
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
    if (current?.authorized(initial)) {
      const server = await current.server;
      if (!matches(access())) throw new Error("Designer access changed");
      return server.launchUrl();
    }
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
    const server = startDesignerServer({
      assetDirectory,
      isAuthorized: authorized,
      operation(input) {
        if (!authorized()) throw new Error("Designer access revoked");
        if (
          !input ||
          typeof input !== "object" ||
          !("type" in input) ||
          input.type !== "inventory" ||
          Object.keys(input).length !== 1
        )
          throw new Error("Invalid Designer operation");
        return readDesignerInventory({ editing, ...(trusted && { projectRoot: cwd }) });
      },
    });
    current = { authorized, server };
    try {
      return (await server).launchUrl();
    } catch (error) {
      if (current?.server === server) await close().catch(() => {});
      throw error;
    }
  }

  return { open, close };
}

export function createSessionDesigner(
  editing: (ctx: ExtensionContext) => DesignerContext["editing"],
  runtime = createDesignerRuntime(),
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

  async function show(ctx: ExtensionContext) {
    if (!ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc"))
      throw new Error(
        "Designer needs Pi TUI or RPC notifications. Run pi-herdsman-designer in a terminal instead.",
      );
    const owner = session;
    const mode = ctx.mode;
    const url = await runtime.open(() => {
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
    });
    ctx.ui.notify("Herdsman Designer · temporary loopback link (keep private):\n" + url, "info");
  }

  return { reset, show };
}
