import type { Socket } from "node:net";
import { DesignerRouteError, relayDesignerChannel, type ContainerRoute } from "./channel.ts";
import { startDesignerServer, type CompanionEndpoint } from "./server.ts";

type RouteLease = {
  endpoint: CompanionEndpoint;
  signal?: AbortSignal;
  verify?: () => Promise<boolean>;
  stop?: () => Promise<void>;
};

// Each accepted stream owns its slot until listener and route cleanup settle.
export function createDesignerCompanion(
  assetDirectory: string,
  endpoints:
    | readonly [CompanionEndpoint, CompanionEndpoint]
    | ((slot: number, route: ContainerRoute | undefined) => Promise<RouteLease>),
  routeEnabled: (route: ContainerRoute | undefined) => boolean = () => true,
  firstSlotOnly: (route: ContainerRoute | undefined) => boolean = () => false,
) {
  const slots = [{ reserved: false }, { reserved: false }];

  let greeting = 0;
  async function open(socket: Socket) {
    if (greeting >= 8) {
      socket.destroy();
      throw new Error("Designer companion busy");
    }
    let slot: (typeof slots)[number] | undefined;
    let listener: Awaited<ReturnType<typeof startDesignerServer>> | undefined;
    let routeLease: RouteLease | undefined;
    let monitor: NodeJS.Timeout | undefined;
    let closing: Promise<void> | undefined;
    let started = false;
    let route: ContainerRoute | undefined;
    const channel = relayDesignerChannel(socket, async () => {
      if (!listener || !started || (routeLease?.verify && !(await routeLease.verify())))
        throw new Error("Designer route unavailable");
      return listener.launchUrl();
    });
    function cleanup() {
      closing ??= (async () => {
        clearTimeout(monitor);
        try {
          await listener?.close();
        } finally {
          await routeLease?.stop?.();
        }
        if (slot) slot.reserved = false;
      })();
      return closing;
    }
    const close = () => {
      channel.close();
      // Startup still owns the slot until its resources have settled.
      return started ? cleanup() : Promise.resolve();
    };
    channel.signal.addEventListener("abort", () => void close().catch(() => {}), { once: true });
    try {
      greeting++;
      try {
        route = await channel.ready;
      } finally {
        greeting--;
      }
      if (!routeEnabled(route)) throw new DesignerRouteError("route-not-enabled");
      if (channel.signal.aborted) throw new Error("Designer private channel unavailable");
      const index = firstSlotOnly(route) ? 0 : slots.findIndex((slot) => !slot.reserved);
      const available = slots[index];
      if (!available || available.reserved) throw new DesignerRouteError("busy");
      slot = available;
      slot.reserved = true;
      routeLease =
        typeof endpoints === "function"
          ? await endpoints(index, route)
          : { endpoint: endpoints[index] };
      routeLease.signal?.addEventListener("abort", channel.close, { once: true });
      if (channel.signal.aborted || routeLease.signal?.aborted)
        throw new Error("Designer private channel unavailable");
      if (!routeEnabled(route)) throw new DesignerRouteError("route-not-enabled");
      listener = await startDesignerServer({
        assetDirectory,
        companion: routeLease.endpoint,
        isAuthorized: () => !channel.signal.aborted && routeEnabled(route),
        operation: channel.operation,
        onRevoked: channel.close,
      });
      const verify = routeLease.verify;
      if (verify && !(await verify())) throw new Error("Designer route unavailable");
      const url = await listener.launchUrl();
      if (channel.signal.aborted) throw new Error("Designer private channel unavailable");
      channel.publish(url);
      started = true;
      if (verify) {
        const poll = async () => {
          try {
            if (!(await verify())) return channel.close();
            if (!channel.signal.aborted) monitor = setTimeout(poll, 1000);
          } catch {
            channel.close();
          }
        };
        monitor = setTimeout(poll, 1000);
      }
      return { close, signal: channel.signal };
    } catch (error) {
      if (route || (error instanceof DesignerRouteError && error.reason !== "busy")) {
        // Revoke any partially initialized browser listener before reporting an error.
        listener?.revoke();
        await channel.decline(error instanceof DesignerRouteError ? error.reason : "startup");
      }
      channel.close();
      await cleanup();
      throw error;
    }
  }

  return { open };
}
