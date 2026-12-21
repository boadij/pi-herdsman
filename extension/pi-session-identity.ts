import { closeSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

// Missing/empty prospective files are unresolved; invalid content and I/O errors
// throw so ownership matching cannot mistake them for prospective files.
// Match Pi's 4 KiB chunks and 1 MiB scan budget, stopping at the first newline.
// An unterminated header at the limit is accepted only after a one-byte EOF probe.
const PI_SESSION_HEADER_BYTE_LIMIT = 1024 * 1024;
const PI_SESSION_HEADER_READ_CHUNK_SIZE = 4 * 1024;
export function readPiSessionHeaderId(path: string): string | undefined {
  return readPiSessionHeaderIdentity(path)?.id;
}

export function readPiSessionHeaderIdentity(
  path: string,
): { id: string; cwd?: string } | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let content: string;
  try {
    const buffer = Buffer.allocUnsafe(PI_SESSION_HEADER_READ_CHUNK_SIZE);
    const decoder = new StringDecoder("utf8");
    content = "";
    let length = 0;
    let newline = -1;
    while (length < PI_SESSION_HEADER_BYTE_LIMIT) {
      const bytes = readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, PI_SESSION_HEADER_BYTE_LIMIT - length),
        length,
      );
      if (bytes === 0) break;
      newline = buffer.subarray(0, bytes).indexOf(0x0a);
      content += decoder.write(buffer.subarray(0, newline === -1 ? bytes : newline));
      if (newline !== -1) break;
      length += bytes;
    }
    if (
      newline === -1 &&
      length === PI_SESSION_HEADER_BYTE_LIMIT &&
      readSync(fd, buffer, 0, 1, length) !== 0
    )
      throw new Error("Pi session header exceeds 1 MiB read limit");
    if (newline === -1 && length === 0) return undefined;
    content += decoder.end();
  } finally {
    closeSync(fd);
  }
  const header = JSON.parse(content);
  if (header?.type !== "session" || typeof header.id !== "string" || header.id.length === 0)
    throw new Error("Invalid Pi session header");
  return {
    id: header.id,
    ...(typeof header.cwd === "string" ? { cwd: header.cwd } : {}),
  };
}

export const AGENT_DEFINITION_ENTRY = "pi-herdsman-agent-definition";

export type AgentSessionIdentity = {
  sessionId: string;
  definition: string;
  label: string;
};

export function sessionAgentIdentity(
  entries: readonly unknown[],
  sessionId: string,
): AgentSessionIdentity | undefined {
  const typed = entries as ReadonlyArray<{
    type?: unknown;
    customType?: unknown;
    data?: unknown;
  }>;
  let identity: AgentSessionIdentity | undefined;
  for (const entry of typed) {
    if (entry.type !== "custom" || entry.customType !== AGENT_DEFINITION_ENTRY) continue;
    const data = entry.data;
    if (!data || typeof data !== "object") continue;
    const candidateSessionId = (data as { sessionId?: unknown }).sessionId;
    if (typeof candidateSessionId !== "string" || candidateSessionId.trim() !== sessionId) continue;
    if (
      Object.keys(data).length !== 3 ||
      typeof (data as { definition?: unknown }).definition !== "string" ||
      typeof (data as { label?: unknown }).label !== "string" ||
      !(data as { definition: string }).definition.trim() ||
      !(data as { label: string }).label.trim()
    )
      throw new Error("invalid pi-herdsman-agent-definition entry");
    const candidate = {
      sessionId: (data as { sessionId: string }).sessionId.trim(),
      definition: (data as { definition: string }).definition.trim(),
      label: (data as { label: string }).label.trim(),
    };
    if (candidate.sessionId !== sessionId) continue;
    if (
      identity !== undefined &&
      (identity.sessionId !== candidate.sessionId ||
        identity.definition !== candidate.definition ||
        identity.label !== candidate.label)
    )
      throw new Error("conflicting pi-herdsman-agent-definition entries");
    identity = candidate;
  }
  return identity;
}
