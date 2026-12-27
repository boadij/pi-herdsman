import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { join } from "node:path";
import { designerFraming } from "./channel.ts";

// Match the fixed helper forwarding candidates; do not import the executable helper.
const ports = [443, 8443, 10000, 9443, 10443];
const failed = () => new Error("Designer forwarding helper unavailable");
type State = "active" | "stopped" | "quarantined" | "unknown-lease";

export function createDesignerHelperClient(control: string, backendDir: string) {
  async function start(slot: number) {
    if (slot !== 0 && slot !== 1) throw failed();
    const socket = createConnection(control);
    const connecting = setTimeout(() => socket.destroy(failed()), 3000);
    try {
      await once(socket, "connect");
    } finally {
      clearTimeout(connecting);
    }
    let id = 0;
    let pending:
      | {
          resolve: (value: Record<string, unknown>) => void;
          reject: (error: Error) => void;
          timer: NodeJS.Timeout;
        }
      | undefined;
    const revoked = new AbortController();
    const link = designerFraming(
      socket,
      (message) => {
        if (
          message.id === 0 &&
          message.state === "revoked" &&
          Object.keys(message).length === 3 &&
          !revoked.signal.aborted
        ) {
          revoked.abort();
          return;
        }
        if (!pending || message.id !== id) return link.close();
        const { v: _version, id: _id, ...result } = message;
        clearTimeout(pending.timer);
        pending.resolve(result);
        pending = undefined;
      },
      1024,
    );
    link.signal.addEventListener(
      "abort",
      () => {
        if (pending) {
          clearTimeout(pending.timer);
          pending.reject(failed());
          pending = undefined;
        }
        revoked.abort();
      },
      { once: true },
    );
    function request(fields: Record<string, unknown>) {
      if (pending || link.signal.aborted) throw failed();
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending = { resolve, reject, timer: setTimeout(link.close, 16_000) };
        try {
          link.send({ ...fields, id: ++id });
        } catch {
          link.close();
        }
      });
    }
    try {
      const result = await request({
        op: "start",
        slot,
        leaseNonce: randomBytes(32).toString("hex"),
      });
      const { state, leaseId, backendPath, dnsName, port } = result;
      if (
        Object.keys(result).length !== 5 ||
        state !== "active" ||
        typeof leaseId !== "string" ||
        !/^[a-f0-9]{32}$/.test(leaseId) ||
        backendPath !== join(backendDir, leaseId + ".sock") ||
        typeof dnsName !== "string" ||
        dnsName.length > 253 ||
        !dnsName.includes(".") ||
        !dnsName
          .split(".")
          .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        typeof port !== "number"
      )
        throw failed();
      if (!ports.includes(port)) {
        // The reply identified a lease on this stream, but cannot authorize a bind.
        await request({ op: "stop", leaseId }).catch(() => {});
        throw failed();
      }

      async function stateRequest(op: "status" | "stop"): Promise<State> {
        try {
          const result = await request({ op, leaseId });
          if (Object.keys(result).length !== 1) throw failed();
          if (result.error === "unknown-lease") return "unknown-lease";
          if (
            result.state === "stopped" ||
            result.state === "quarantined" ||
            (op === "status" && result.state === "active")
          )
            return result.state;
          throw failed();
        } catch {
          link.close();
          throw failed();
        }
      }
      return {
        leaseId,
        backendPath,
        dnsName,
        port,
        authority: new URL(`https://${dnsName}:${port}`).origin,
        signal: revoked.signal,
        close: link.close,
        status: () => stateRequest("status"),
        async stop() {
          try {
            return await stateRequest("stop");
          } finally {
            link.close();
          }
        },
      };
    } catch {
      link.close();
      throw failed();
    }
  }
  return { start };
}
