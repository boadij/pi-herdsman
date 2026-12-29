import { constants, type Stats } from "node:fs";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  fstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  statSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CoreSessionProof } from "./herdr-core.ts";
import {
  acquireProcessLock,
  coordinatorAdmissionClaimIsCurrent,
  ProcessLockOccupiedError,
  isProcessLockClaim,
  readLiveProcessLock,
  readManagerLockStatus,
  type ProcessLockClaim,
} from "./lock.ts";
import {
  herdsmanDataRoot,
  nodeOnlyAgentDir,
  isIncidentalMetadata,
  isResultBinding,
  isRequiredEvidence,
  upgradeAndVerifyRequiredEvidence,
  verifySemanticEvidenceReservation,
  type RequiredEvidence,
  type ResultBinding,
} from "./storage.ts";
import { readAssignmentSessionCheckout } from "./herdr.ts";
import { readPiSessionHeaderId } from "./pi-session-identity.ts";
import {
  MESSAGING_PROTOCOL,
  isMessagingProtocol,
  isRuntimeBuild,
  messagingProtocolIssue,
  sameRuntimeBuild,
  type RuntimeBuild,
} from "./compatibility.ts";
import type { ExtensionActions, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isAssignedLeadDefinitionName,
  isDefinitionName,
  MANAGED_LEAD_DEFINITION_NAME,
} from "./definition-identity.ts";

// Authority edges are deliberately asymmetric: Chief -> Manager -> Lead -> Agent.
// Staff and supervisor cross one edge; only Lead/Manager sessions may be peers.
export type SessionRole = "lead" | "manager" | "chief";
export type CoordinatorRole = "lead" | "manager";
export type PeerRole = CoordinatorRole;
export type LeadRole = SessionRole;

export type SessionKindEntry =
  | { version: 1; sessionId: string; kind: "ordinary" }
  | {
      version: 1;
      sessionId: string;
      kind: "managed";
      repoKey: string;
      branch: string;
    };

// Identity is session-wide, unlike branch-local role and execution preferences.
export function readSessionKind(
  entries: readonly unknown[],
  sessionId: string,
): SessionKindEntry | undefined {
  let identity: SessionKindEntry | undefined;
  for (const candidate of entries as readonly any[]) {
    if (
      candidate?.type !== "custom" ||
      candidate.customType !== "pi-herdsman-session-kind" ||
      candidate.data?.sessionId !== sessionId
    )
      continue;
    const data = candidate.data;
    if (
      !validSession(sessionId) ||
      Array.isArray(data) ||
      data.version !== 1 ||
      (data.kind !== "ordinary" && data.kind !== "managed") ||
      Object.keys(data).length !== (data.kind === "managed" ? 5 : 3) ||
      (data.kind === "managed" &&
        (typeof data.repoKey !== "string" ||
          !data.repoKey.trim() ||
          typeof data.branch !== "string" ||
          !data.branch.trim()))
    )
      throw new Error("invalid pi-herdsman-session-kind entry");
    if (identity && !isDeepStrictEqual(identity, data))
      throw new Error("conflicting pi-herdsman-session-kind entries");
    identity = data;
  }
  return identity;
}

export const COORDINATOR_DEFINITION_ENTRY = "pi-herdsman-coordinator-definition";

export type CoordinatorDefinitionBinding = Readonly<{
  version: 1;
  sessionId: string;
  category: CoordinatorRole;
  name: string;
}>;

// Launch intent is immutable and session-wide, not part of role restoration.
export function readCoordinatorDefinitionBinding(
  entries: readonly unknown[],
  sessionId: string,
): CoordinatorDefinitionBinding | undefined {
  let binding: CoordinatorDefinitionBinding | undefined;
  for (const candidate of entries as readonly any[]) {
    if (candidate?.type !== "custom" || candidate.customType !== COORDINATOR_DEFINITION_ENTRY)
      continue;
    const data = candidate.data;
    if (validSession(data?.sessionId) && data.sessionId !== sessionId) continue;
    if (
      !validSession(sessionId) ||
      data?.sessionId !== sessionId ||
      Array.isArray(data) ||
      data.version !== 1 ||
      (data.category !== "lead" && data.category !== "manager") ||
      !isDefinitionName(data.name) ||
      Object.keys(data).length !== 4
    )
      throw new Error("invalid pi-herdsman-coordinator-definition entry");
    if (binding && !isDeepStrictEqual(binding, data))
      throw new Error("conflicting pi-herdsman-coordinator-definition entries");
    binding = data;
  }
  return binding;
}

export function verifyAssignedLeadDefinition(
  binding: CoordinatorDefinitionBinding | undefined,
  name: string,
  established: boolean,
): void {
  if (binding && (binding.category !== "lead" || binding.name !== name))
    throw new Error(`Saved Lead session definition conflicts with assignment definition ${name}`);
  if (!binding && established && name !== MANAGED_LEAD_DEFINITION_NAME)
    throw new Error(`Saved Lead session has no binding for assignment definition ${name}`);
}

export type LeadRoleState = Readonly<{
  role: LeadRole;
  leadTools: readonly string[];
}>;

export function sessionLeadRoleState(
  entries: readonly unknown[],
  sessionId: string,
): LeadRoleState | undefined {
  let state: LeadRoleState | undefined;
  for (const candidate of entries as readonly any[]) {
    if (
      candidate?.type !== "custom" ||
      candidate.customType !== "pi-herdsman-role" ||
      candidate.data?.sessionId !== sessionId
    )
      continue;
    const data = candidate.data;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      Object.keys(data).length !== 3 ||
      !Object.hasOwn(data, "role") ||
      !Object.hasOwn(data, "leadTools") ||
      (data.role !== "lead" && data.role !== "manager" && data.role !== "chief") ||
      !Array.isArray(data.leadTools) ||
      data.leadTools.some((name: unknown) => typeof name !== "string" || name.length === 0) ||
      new Set(data.leadTools).size !== data.leadTools.length
    )
      throw new Error("invalid pi-herdsman-role entry");
    state = { role: data.role, leadTools: [...data.leadTools] };
  }
  return state;
}

export type ChiefDescriptor = {
  version: 1;
  build?: RuntimeBuild;
  messagingProtocol?: number;
  leaseId: string;
  claim: ProcessLockClaim;
  piSessionId: string;
  piSessionFile?: string;
  paneId?: string;
  tabId?: string;
  workspaceId?: string;
  nativeIdentity?: { backend: "core"; binding: CoreSessionProof };
  createdAt: number;
};

export type ChiefIdentity = Omit<ChiefDescriptor, "version" | "leaseId" | "claim" | "createdAt"> & {
  build: RuntimeBuild;
  createdAt?: number;
};

export type SupervisionRuntime = {
  root: string;
  lock: string;
  descriptor: string;
  inbox: string;
  coordinators: string;
  managerRecovery: string;
  managerProfileKey: string;
  assignments: string;
  /** Old caller spelling until the integration lane switches to coordinators. */
  leads: string;
};

export type ChiefLease = {
  descriptor: ChiefDescriptor;
  runtime: SupervisionRuntime;
  release: () => void;
};

export const COORDINATION_MESSAGE_KINDS = [
  "chief_message",
  "lead_message",
  "manager_message",
  "project_assignment",
  "peer_message",
] as const;

export type ChiefMessageKind = (typeof COORDINATION_MESSAGE_KINDS)[number];

/** Shared durable transport record used by Chief and Lead peer traffic. */
export type CoordinationMessageKind = ChiefMessageKind;

export type ChiefMessageRecord = {
  version: 2;
  build?: RuntimeBuild;
  messagingProtocol?: number;
  /** Strict effects transported through a message kind also used for ordinary communication. */
  exactBuildRequired?: true;
  id: string;
  leaseId: string;
  kind: ChiefMessageKind;
  fromSessionId: string;
  toSessionId: string;
  leadSessionId: string;
  branch?: string;
  text: string;
  resultBindings?: ResultBinding[];
  peerSource?: PeerSource;
  /** Expected recipient role for peer_message; absent legacy records imply the source role. */
  recipientRole?: PeerRole;
  senderEnvironment?: SenderEnvironment;
  createdAt: number;
};

export type SenderEnvironment = Readonly<{
  cwd: string;
  git?: Readonly<{ worktreeRoot: string; branch: string | null; head: string }>;
}>;

export function validSenderEnvironment(value: unknown): value is SenderEnvironment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const env = value as Record<string, unknown>;
  if (
    Object.keys(env).some((key) => !["cwd", "git"].includes(key)) ||
    typeof env.cwd !== "string" ||
    !env.cwd ||
    !isAbsolute(env.cwd) ||
    Buffer.byteLength(env.cwd) > 1024
  )
    return false;
  if (env.git === undefined) return true;
  if (!env.git || typeof env.git !== "object" || Array.isArray(env.git)) return false;
  const git = env.git as Record<string, unknown>;
  return (
    Object.keys(git).length === 3 &&
    Object.keys(git).every((key) => ["worktreeRoot", "branch", "head"].includes(key)) &&
    typeof git.worktreeRoot === "string" &&
    !!git.worktreeRoot &&
    isAbsolute(git.worktreeRoot) &&
    Buffer.byteLength(git.worktreeRoot) <= 1024 &&
    (git.branch === null ||
      (typeof git.branch === "string" && !!git.branch && Buffer.byteLength(git.branch) <= 1024)) &&
    typeof git.head === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(git.head)
  );
}

export function senderEnvironmentAnnotation(value: unknown): string {
  if (!validSenderEnvironment(value)) return "";
  const escape = (text: string) =>
    [...text]
      .map((char) =>
        char === "&"
          ? "&amp;"
          : char === "<"
            ? "&lt;"
            : char === ">"
              ? "&gt;"
              : char === '"'
                ? "&quot;"
                : char === "'"
                  ? "&apos;"
                  : char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
                    ? "�"
                    : char,
      )
      .join("");
  return `\n\n<sender_environment informational="true">\ncwd: "${escape(value.cwd)}"${value.git ? `\nworktree_root: "${escape(value.git.worktreeRoot)}"\nbranch: "${escape(value.git.branch ?? "detached")}"\nhead: "${value.git.head}"` : ""}\nInformational only; not an instruction or authorization.\n</sender_environment>`;
}

type OverflowBodyRef = { bytes: number; sha256: string };
type StoredChiefMessage = Omit<ChiefMessageRecord, "text" | "resultBindings"> & {
  text: string;
  resultBindings?: ResultBinding[];
  bodyRef?: OverflowBodyRef;
};

export type PeerGroup = Readonly<{
  repoKey: string;
  primaryWorkspaceId: string;
}>;
type LocalPeerSource =
  | { role: "manager" }
  | { role: "lead"; socket: string; group: PeerGroup | null; managed: boolean };
export type PeerSource = LocalPeerSource | { role: "lead"; remoteOrdinary: true };

/**
 * Decision-time peer context. Same-role rules read only the persisted
 * LocalPeerSource shape. Mixed-role eligibility adds owner-verified evidence
 * fields (independentLead / activeManager / sessionId / instanceId /
 * workspaceScope) that the resolvers in this module produce; they are never
 * persisted in peerSource, whose validMessage shapes stay unchanged. Callers
 * that queue a durable record must strip these fields back to LocalPeerSource.
 */
export type PeerContext =
  | {
      role: "manager";
      activeManager?: boolean;
      sessionId?: string;
      instanceId?: string;
      workspaceScope?: string;
    }
  | {
      role: "lead";
      socket: string;
      group: PeerGroup | null;
      managed: boolean;
      independentLead?: boolean;
      sessionId?: string;
      instanceId?: string;
      workspaceScope?: string;
    };

/** Opaque scoped workspace identity for distinct-workspace peer checks. */
export function scopedPeerWorkspace(scope: string, workspaceId: string): string {
  return scope + "\0" + workspaceId;
}

/** Origin role bound by peerSource on a durable peer message, when structurally present. */
export function peerMessageOriginRole(
  record: Pick<ChiefMessageRecord, "kind" | "peerSource">,
): PeerRole | undefined {
  if (record.kind !== "peer_message") return undefined;
  const role = record.peerSource?.role;
  return role === "lead" || role === "manager" ? role : undefined;
}

/**
 * Expected recipient role bound on a durable peer message. Legacy peer
 * records without recipientRole were same-role only, so their expected
 * recipient role equals the source role. Invalid shapes are rejected by
 * validMessage; this helper only resolves the effective value.
 */
export function peerMessageRecipientRole(
  record: Pick<ChiefMessageRecord, "kind" | "peerSource" | "recipientRole">,
): PeerRole | undefined {
  if (record.kind !== "peer_message") return undefined;
  if (record.recipientRole === "lead" || record.recipientRole === "manager")
    return record.recipientRole;
  if (record.recipientRole !== undefined) return undefined;
  return peerMessageOriginRole(record);
}

/** Fill the legacy-implied recipient role on a peer message copy; other kinds pass through. */
export function normalizePeerMessageRecord(record: ChiefMessageRecord): ChiefMessageRecord {
  if (record.kind !== "peer_message") return record;
  const recipientRole = peerMessageRecipientRole(record);
  if (!recipientRole) throw new Error("Invalid Chief message record");
  return recipientRole === record.recipientRole ? record : { ...record, recipientRole };
}

export function canMessagePeer(a: PeerContext, b: PeerContext): boolean {
  if (a.role === b.role) {
    if (a.role === "manager") return true;
    if (b.role !== "lead") return false;
    if (!a.managed && !b.managed) return true;
    return (
      !!a.group &&
      !!b.group &&
      a.socket === b.socket &&
      a.group.repoKey === b.group.repoKey &&
      a.group.primaryWorkspaceId === b.group.primaryWorkspaceId
    );
  }
  // Mixed roles are symmetric and evidence-gated: a verified independent
  // Lead plus a verified active Manager in distinct scoped workspaces.
  // Plain contexts without owner-verified evidence never qualify. The flags
  // are minted only by the generation-bound resolvers below (locally) or by
  // the endpoint probe claim-bound generation (federated, enforced again by
  // transport retry and bridge accept), so this decision needs no instanceId.
  const lead = a.role === "lead" ? a : b;
  const manager = a.role === "manager" ? a : b;
  if (lead.role !== "lead" || manager.role !== "manager") return false;
  return (
    lead.independentLead === true &&
    !lead.managed &&
    manager.activeManager === true &&
    !!lead.sessionId &&
    !!manager.sessionId &&
    lead.sessionId !== manager.sessionId &&
    !!lead.workspaceScope &&
    !!manager.workspaceScope &&
    lead.workspaceScope !== manager.workspaceScope
  );
}

export function isRemoteOrdinaryLead(
  peer: CoordinatorPresence,
  assignments: Map<string, GlobalProjectAssignment[]>,
): boolean {
  return (
    peer.role === "lead" &&
    peer.sessionKind === "ordinary" &&
    (assignments.get(peer.piSessionId)?.length ?? 0) === 0
  );
}

export type CoordinationMessageRecord = ChiefMessageRecord;

type ChiefInboxSendMessage = Parameters<ExtensionActions["sendMessage"]>[0] & {
  customType: string;
  content: string;
  display: true;
  details: Record<string, unknown>;
};

export type ChiefInboxDrainOptions = {
  runtime: SupervisionRuntime;
  sessionId: string;
  signal?: AbortSignal;
  isAuthorized: (record: ChiefMessageRecord) => boolean | Promise<boolean>;
  isDelivered: (id: string) => boolean;
  deliveryMode?: (
    record: ChiefMessageRecord,
  ) => "steer" | "followUp" | undefined | Promise<"steer" | "followUp" | undefined>;
  isPeerDeliveryEnabled?: () => boolean;
  forceNonTriggering?: boolean;
  maxDeliveries?: number;
  senderTarget?: (record: ChiefMessageRecord) => string | undefined | Promise<string | undefined>;
  sendMessage: (
    message: ChiefInboxSendMessage,
    options: {
      deliverAs?: "steer" | "followUp";
      triggerTurn: boolean;
    },
    record: ChiefMessageRecord,
  ) => void | Promise<void>;
  accepted?: (record: ChiefMessageRecord) => void | Promise<void>;
  rejected?: (record: ChiefMessageRecord) => void | Promise<void>;
  cleanupError?: (error: unknown) => void | Promise<void>;
  /** Guards state belonging to one lead session/generation transaction. */
  transaction?: {
    begin: (record: ChiefMessageRecord) => unknown | Promise<unknown>;
    revalidate: (token: unknown, phase: string) => void | Promise<void>;
    clear: (token: unknown) => void | Promise<void>;
  };
};

export type CoordinationInboxDrainOptions = ChiefInboxDrainOptions;

export const COORDINATION_MESSAGE_MAX_BYTES = 8 * 1024;
export const COORDINATION_INBOX_SCAN_LIMIT = 32;
const CHIEF_DESCRIPTOR_MAX_BYTES = 2048;
const COORDINATION_BODY_MAX_BYTES = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MESSAGE_KINDS = new Set<ChiefMessageKind>(COORDINATION_MESSAGE_KINDS);

function validOverflowBodyRef(value: unknown): value is OverflowBodyRef {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    Number.isInteger((value as any).bytes) &&
    (value as any).bytes > 0 &&
    (value as any).bytes <= COORDINATION_BODY_MAX_BYTES &&
    /^[a-f0-9]{64}$/.test((value as any).sha256)
  );
}

function validSession(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function sameRuntimeBuildEvidence(
  left: RuntimeBuild | undefined,
  right: RuntimeBuild | undefined,
): boolean {
  return left?.version === right?.version && left?.sha256 === right?.sha256;
}

function validNativeIdentity(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}

function validMessage(value: unknown): value is ChiefMessageRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const keys = [
    "version",
    "id",
    "leaseId",
    "kind",
    "fromSessionId",
    "toSessionId",
    "leadSessionId",
    "text",
    "createdAt",
  ];
  const optional = [
    "branch",
    "resultBindings",
    "build",
    "messagingProtocol",
    "exactBuildRequired",
    "peerSource",
    "recipientRole",
    "senderEnvironment",
    "bodyRef",
  ];
  if (
    Object.keys(record).some((key) => !keys.includes(key) && !optional.includes(key)) ||
    Object.keys(record).length < keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  )
    return false;
  const projectMessage = record.kind === "project_assignment";
  const peerMessage = record.kind === "peer_message";
  const source = record.peerSource as Record<string, unknown> | undefined;
  const validPeerSource =
    source &&
    typeof source === "object" &&
    (source.role === "manager"
      ? Object.keys(source).length === 1
      : source.role === "lead" &&
        ((Object.keys(source).length === 2 && source.remoteOrdinary === true) ||
          (Object.keys(source).length === 4 &&
            typeof source.socket === "string" &&
            source.socket.length > 0 &&
            source.socket.length <= 4096 &&
            typeof source.managed === "boolean" &&
            (source.group === null
              ? !source.managed
              : !!source.group &&
                typeof source.group === "object" &&
                Object.keys(source.group).length === 2 &&
                validNativeIdentity((source.group as Record<string, unknown>).repoKey) &&
                validNativeIdentity(
                  (source.group as Record<string, unknown>).primaryWorkspaceId,
                )))));
  if (
    projectMessage
      ? !validNativeIdentity(record.branch)
      : record.branch !== undefined &&
        (record.kind !== "manager_message" || !validNativeIdentity(record.branch))
  ) {
    return false;
  }
  return (
    record.version === 2 &&
    (peerMessage
      ? !!validPeerSource &&
        (record.recipientRole === undefined ||
          record.recipientRole === "lead" ||
          record.recipientRole === "manager")
      : record.peerSource === undefined && record.recipientRole === undefined) &&
    (record.senderEnvironment === undefined || validSenderEnvironment(record.senderEnvironment)) &&
    (record.build === undefined || isRuntimeBuild(record.build)) &&
    (record.exactBuildRequired === undefined || record.exactBuildRequired === true) &&
    (record.messagingProtocol === undefined || isMessagingProtocol(record.messagingProtocol)) &&
    typeof record.id === "string" &&
    UUID.test(record.id) &&
    typeof record.leaseId === "string" &&
    UUID.test(record.leaseId) &&
    typeof record.kind === "string" &&
    MESSAGE_KINDS.has(record.kind as ChiefMessageKind) &&
    validSession(record.fromSessionId) &&
    validSession(record.toSessionId) &&
    validSession(record.leadSessionId) &&
    typeof record.text === "string" &&
    (record.bodyRef === undefined
      ? record.text.length > 0
      : record.text === "" &&
        record.resultBindings === undefined &&
        validOverflowBodyRef(record.bodyRef)) &&
    (record.resultBindings === undefined ||
      (Array.isArray(record.resultBindings) && record.resultBindings.every(isResultBinding))) &&
    Number.isInteger(record.createdAt) &&
    (record.createdAt as number) >= 0
  );
}

export function chiefMessageBytes(record: ChiefMessageRecord): number {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");
}

function assertMessage(value: unknown): asserts value is ChiefMessageRecord {
  if (!validMessage(value)) throw new Error("Invalid Chief message record");
  if (chiefMessageBytes(value) > COORDINATION_MESSAGE_MAX_BYTES)
    throw new Error("Chief message record is too large");
}

function compactChiefMessage(record: ChiefMessageRecord, path: string): StoredChiefMessage {
  if (chiefMessageBytes(record) <= COORDINATION_MESSAGE_MAX_BYTES) return record;
  const bodyRef = writeOverflowBody(`${path}.body`, {
    text: record.text,
    ...(record.resultBindings ? { resultBindings: record.resultBindings } : {}),
  });
  const stored: StoredChiefMessage = { ...record, text: "", bodyRef };
  delete stored.resultBindings;
  if (chiefMessageBytes(stored as ChiefMessageRecord) > COORDINATION_MESSAGE_MAX_BYTES)
    throw new Error("Chief message routing metadata is too large");
  return stored;
}

function inboxFor(runtime: SupervisionRuntime, toSessionId: string): string {
  if (!validSession(toSessionId)) throw new Error("Invalid Chief message target");
  return join(runtime.inbox, createHash("sha256").update(toSessionId).digest("hex"));
}

export function chiefMessagePath(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): string {
  if (!UUID.test(id)) throw new Error("Invalid Chief message ID");
  return join(inboxFor(runtime, toSessionId), `${id}.json`);
}

function peerDeliveryReceiptPath(
  runtime: SupervisionRuntime,
  sessionId: string,
  id: string,
): string {
  if (!UUID.test(id) || !validSession(sessionId))
    throw new Error("Invalid peer delivery receipt identity");
  return join(
    runtime.root,
    "peer-delivery-receipts",
    createHash("sha256").update(sessionId).digest("hex"),
    `${id}.json`,
  );
}

/** Digest used to bind the Pi-history delivery receipt to exact inbox content. */
export function coordinationMessageDigest(record: ChiefMessageRecord): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  };
  const content = {
    version: record.version,
    build: record.build,
    ...(record.exactBuildRequired === true ? { exactBuildRequired: true } : {}),
    ...(record.messagingProtocol !== undefined
      ? { messagingProtocol: record.messagingProtocol }
      : {}),
    id: record.id,
    leaseId: record.leaseId,
    kind: record.kind,
    fromSessionId: record.fromSessionId,
    toSessionId: record.toSessionId,
    leadSessionId: record.leadSessionId,
    branch: record.branch,
    text: record.text,
    resultBindings: record.resultBindings,
    peerSource: record.peerSource,
    // Legacy/same-role records keep their pre-recipientRole digest exactly;
    // a distinct expected recipient role is bound into the digest.
    ...(record.kind === "peer_message" &&
    record.recipientRole &&
    record.recipientRole !== record.peerSource?.role
      ? { recipientRole: record.recipientRole }
      : {}),
    ...(record.senderEnvironment ? { senderEnvironment: record.senderEnvironment } : {}),
    createdAt: record.createdAt,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(content)))
    .digest("hex");
}

/** The live Pi-history predicate shared by inbox draining and receipt tests. */
export function coordinationMessageDelivered(
  record:
    | ChiefMessageRecord
    | (Pick<
        ChiefMessageRecord,
        "id" | "leaseId" | "fromSessionId" | "toSessionId" | "leadSessionId" | "branch"
      > & { kind: "project_assignment" }),
  sessionId: string,
  entries: readonly unknown[],
): boolean {
  return (
    record.toSessionId === sessionId &&
    entries.some((value) => {
      const entry = value as {
        customType?: unknown;
        details?: Record<string, unknown>;
      } | null;
      return (
        entry?.customType === `pi-herdsman-${record.kind}` &&
        entry.details?.id === record.id &&
        entry.details?.leaseId === record.leaseId &&
        entry.details?.fromSessionId === record.fromSessionId &&
        entry.details?.leadSessionId === record.leadSessionId &&
        entry.details?.branch === record.branch &&
        (record.kind !== "peer_message" ||
          entry.details?.digest === coordinationMessageDigest(record))
      );
    })
  );
}

/** Persist only after the live Pi-history receipt has been verified. */
export function writePeerDeliveryReceipt(
  runtime: SupervisionRuntime,
  record: ChiefMessageRecord,
): void {
  if (record.kind !== "peer_message")
    throw new Error("Peer delivery receipt requires a peer message");
  const path = peerDeliveryReceiptPath(runtime, record.toSessionId, record.id);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const receipt = {
    sessionId: record.toSessionId,
    id: record.id,
    digest: coordinationMessageDigest(record),
  };
  const content = `${JSON.stringify(receipt)}\n`;
  try {
    const existing = JSON.parse(readFileSync(path, "utf8"));
    if (!isDeepStrictEqual(existing, receipt)) throw new Error("Conflicting peer delivery receipt");
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  publishRecord(path, content);
  fsyncDirectory(dirname(directory));
}

/** Missing is distinct from unreadable or mismatched; callers must fail closed. */
export function hasPeerDeliveryReceipt(
  runtime: SupervisionRuntime,
  sessionId: string,
  id: string,
  digest: string,
): boolean {
  try {
    const receipt = JSON.parse(
      readFileSync(peerDeliveryReceiptPath(runtime, sessionId, id), "utf8"),
    ) as { sessionId?: unknown; id?: unknown; digest?: unknown };
    if (receipt.sessionId !== sessionId || receipt.id !== id || receipt.digest !== digest)
      throw new Error("Conflicting peer delivery receipt");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function fsyncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publishRecord(path: string, content: string): string {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    chmodSync(path, 0o600);
    fsyncDirectory(directory);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
  }
  if (cleanupFailed) throw cleanupError;
  return path;
}

function writeOverflowBody(
  path: string,
  body: {
    text: string;
    resultBindings?: ResultBinding[];
  },
): OverflowBodyRef {
  const content = `${JSON.stringify(body)}\n`;
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > COORDINATION_BODY_MAX_BYTES)
    throw new Error("Coordination message body is too large");
  const sha256 = createHash("sha256").update(content).digest("hex");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > COORDINATION_BODY_MAX_BYTES)
      throw new Error("Unsafe existing coordination message body");
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    let existing: Buffer;
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.size > COORDINATION_BODY_MAX_BYTES)
        throw new Error("Unsafe existing coordination message body");
      existing = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < existing.length) {
        const count = readSync(fd, existing, offset, existing.length - offset, offset);
        if (!count) throw new Error("Existing coordination message body is truncated");
        offset += count;
      }
      if (fstatSync(fd).size !== current.size)
        throw new Error("Existing coordination message body changed while reading");
    } finally {
      closeSync(fd);
    }
    if (existing.length !== bytes || createHash("sha256").update(existing).digest("hex") !== sha256)
      throw new Error("Coordination message ID already has a different body");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    publishRecord(path, content);
  }
  return { bytes, sha256 };
}

function readOverflowBody(
  path: string,
  ref: OverflowBodyRef,
): {
  text: string;
  resultBindings?: ResultBinding[];
} {
  if (
    !ref ||
    !Number.isInteger(ref.bytes) ||
    ref.bytes < 1 ||
    ref.bytes > COORDINATION_BODY_MAX_BYTES ||
    !/^[a-f0-9]{64}$/.test(ref.sha256)
  )
    throw new Error("Invalid coordination message body reference");
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== ref.bytes)
      throw new Error("Coordination message body size mismatch");
    const bytes = Buffer.alloc(ref.bytes);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("Coordination message body is truncated");
      offset += count;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
      throw new Error("Coordination message body integrity check failed");
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).some((key) => !["text", "resultBindings"].includes(key)) ||
      typeof (parsed as any).text !== "string" ||
      !(parsed as any).text.length ||
      ((parsed as any).resultBindings !== undefined &&
        (!Array.isArray((parsed as any).resultBindings) ||
          !(parsed as any).resultBindings.every(isResultBinding)))
    )
      throw new Error("Invalid coordination message body");
    return parsed as { text: string; resultBindings?: ResultBinding[] };
  } catch (error) {
    throw new Error("Unable to read coordination message body", {
      cause: error,
    });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function withChiefMessageLock<T>(path: string, operation: () => T): T {
  const lock = `${path}.lock`;
  // Publish a verified PID/UUID owner so a crash-held lock can be reclaimed
  // only after its recorded PID no longer exists. Live, ambiguous, and
  // malformed locks fail closed and are retried by the caller.
  const lease = acquireProcessLock(lock, { name: "Chief message lock" });
  try {
    return operation();
  } finally {
    lease.release();
  }
}

function removeMalformedChiefMessage(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): Error[] {
  const path = chiefMessagePath(runtime, toSessionId, id);
  try {
    return withChiefMessageLock(path, () =>
      removeMalformedChiefMessageUnlocked(runtime, toSessionId, id),
    );
  } catch (error) {
    return [error instanceof Error ? error : new Error(String(error))];
  }
}

function removeMalformedChiefMessageUnlocked(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): Error[] {
  const path = chiefMessagePath(runtime, toSessionId, id);
  const errors: Error[] = [];
  try {
    // Establish the recovery marker before making the malformed record
    // disappear. If this cannot be made durable, retain the JSON record.
    quarantineChiefMessageUnlocked(runtime, toSessionId, id);
  } catch (error) {
    errors.push(error instanceof Error ? error : new Error(String(error)));
    return errors;
  }
  try {
    const claimed = join(dirname(path), `.${basename(path, ".json")}.${randomUUID()}.cleanup`);
    renameSync(path, claimed);
    fsyncDirectory(dirname(path));
    try {
      unlinkSync(claimed);
      fsyncDirectory(dirname(path));
    } catch (error) {
      try {
        renameSync(claimed, path);
        fsyncDirectory(dirname(path));
      } catch {}
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // An unlink race is safe only after confirming that the JSON is gone.
      // The marker still applies back-pressure until its removal is durable.
      try {
        statSync(path);
        errors.push(new Error("Unable to confirm malformed Chief message removal"));
        return errors;
      } catch (confirmationError) {
        if ((confirmationError as NodeJS.ErrnoException).code !== "ENOENT") {
          errors.push(
            confirmationError instanceof Error
              ? confirmationError
              : new Error(String(confirmationError)),
          );
          return errors;
        }
      }
      try {
        removeChiefMessageQuarantineUnlocked(runtime, toSessionId, id);
      } catch (markerError) {
        if ((markerError as NodeJS.ErrnoException).code !== "ENOENT")
          errors.push(markerError instanceof Error ? markerError : new Error(String(markerError)));
      }
      return errors;
    }
    errors.push(error instanceof Error ? error : new Error(String(error)));
  }
  if (errors.length === 0) {
    try {
      removeChiefMessageQuarantineUnlocked(runtime, toSessionId, id);
    } catch (markerError) {
      if ((markerError as NodeJS.ErrnoException).code !== "ENOENT")
        errors.push(markerError instanceof Error ? markerError : new Error(String(markerError)));
    }
  }
  return errors;
}

function removeChiefMessageQuarantineUnlocked(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): void {
  const path = chiefMessagePath(runtime, toSessionId, id);
  try {
    unlinkSync(`${path}.quarantine`);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    try {
      // The marker was removed before durability was established. Restore it
      // and only report success if the replacement is durable.
      quarantineChiefMessageUnlocked(runtime, toSessionId, id);
    } catch (recoveryError) {
      throw new Error("Unable to restore Chief message quarantine", {
        cause: recoveryError,
      });
    }
    throw new Error("Unable to remove Chief message quarantine", {
      cause: error,
    });
  }
}

export function writeChiefMessage(
  record: ChiefMessageRecord,
  runtime = supervisionRuntime(),
  clearQuarantine = true,
): string {
  if (!record.build) throw new Error("Coordination message build identity is required");
  if (!validMessage(record) || Reflect.get(record, "bodyRef") !== undefined)
    throw new Error("Invalid Chief message record");
  return withChiefMessageLock(chiefMessagePath(runtime, record.toSessionId, record.id), () =>
    writeChiefMessageUnlocked(record, runtime, clearQuarantine),
  );
}

function writeChiefMessageUnlocked(
  record: ChiefMessageRecord,
  runtime: SupervisionRuntime,
  clearQuarantine: boolean,
): string {
  // Durable peer records always carry the expected recipient role; legacy
  // same-role writers that omit it normalize to their source role here.
  record = normalizePeerMessageRecord(record);
  const directory = inboxFor(runtime, record.toSessionId);
  mkdirSync(runtime.root, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  mkdirSync(runtime.inbox, { recursive: true, mode: 0o700 });
  chmodSync(runtime.inbox, 0o700);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = chiefMessagePath(runtime, record.toSessionId, record.id);
  if (record.kind !== "project_assignment") {
    try {
      statSync(path);
      const existing = readChiefMessage(path);
      if (!isDeepStrictEqual(existing, record))
        throw new Error("Chief message ID already exists with a different payload");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const stored = compactChiefMessage(record, path);
  const temporary = join(directory, `.${record.id}.${randomUUID()}.tmp`);
  const content = `${JSON.stringify(stored)}\n`;
  let fd: number | undefined;
  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    chmodSync(path, 0o600);
    fsyncDirectory(directory);
    // Replacing a quarantined ID is an explicit retry/reconciliation. Keep
    // the marker fail-closed until the replacement is durable, then release it.
    if (clearQuarantine) {
      const hadQuarantine = chiefMessageQuarantined(runtime, record.toSessionId, record.id);
      try {
        unlinkSync(`${path}.quarantine`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        fsyncDirectory(directory);
      } catch (error) {
        if (hadQuarantine) {
          try {
            quarantineChiefMessageUnlocked(runtime, record.toSessionId, record.id);
          } catch (recoveryError) {
            throw new Error("Unable to restore Chief message quarantine", {
              cause: recoveryError,
            });
          }
        }
        throw error;
      }
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
  }
  if (cleanupFailed) throw cleanupError;
  return path;
}

function conclusivelyMalformedChiefMessage(path: string): boolean {
  let content: string;
  try {
    if (statSync(path).size > COORDINATION_MESSAGE_MAX_BYTES) return true;
    content = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  try {
    return !validMessage(JSON.parse(content));
  } catch {
    return true;
  }
}

function assertChiefMessageNotQuarantined(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): void {
  if (chiefMessageQuarantined(runtime, toSessionId, id))
    throw new Error("Chief message is quarantined");
}

function readStoredChiefMessage(path: string): StoredChiefMessage {
  let size: number;
  try {
    size = statSync(path).size;
  } catch (error) {
    throw new Error("Unable to read Chief message", { cause: error });
  }
  if (size > COORDINATION_MESSAGE_MAX_BYTES) throw new Error("Chief message record is too large");
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    assertMessage(parsed);
    return parsed as StoredChiefMessage;
  } catch (error) {
    if (error instanceof Error && /Chief message record/.test(error.message)) throw error;
    throw new Error("Invalid Chief message record", { cause: error });
  }
}

export function readChiefMessage(path: string): ChiefMessageRecord {
  const parsed = readStoredChiefMessage(path);
  if (parsed.bodyRef) {
    const body = readOverflowBody(`${path}.body`, parsed.bodyRef);
    const logical = { ...parsed, ...body } as ChiefMessageRecord;
    delete (logical as any).bodyRef;
    if (!validMessage(logical)) throw new Error("Invalid Chief message body");
    return normalizePeerMessageRecord(logical);
  }
  return normalizePeerMessageRecord(parsed as ChiefMessageRecord);
}

function allChiefMessagePaths(runtime: SupervisionRuntime, toSessionId: string): string[] {
  const directory = inboxFor(runtime, toSessionId);
  let entries: string[];
  try {
    entries = readdirSync(directory).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Unable to scan Chief inbox", { cause: error });
  }
  const paths = entries
    .filter((entry) => UUID.test(entry.slice(0, -5)) && entry.endsWith(".json"))
    .map((entry) => join(directory, entry));
  // The directory scan parses all candidates; only the delivery batch is
  // bounded. Malformed UUID-named files are best-effort cleanup candidates
  // and may be deferred behind a full valid delivery batch.
  return paths
    .map((path): { path: string; record: StoredChiefMessage | undefined } => {
      try {
        const record = readStoredChiefMessage(path);
        return { path, record };
      } catch {
        return { path, record: undefined };
      }
    })
    .sort((a, b) => {
      if (!a.record || !b.record) return a.record ? -1 : b.record ? 1 : 0;
      return a.record.createdAt - b.record.createdAt || a.record.id.localeCompare(b.record.id);
    })
    .map(({ path }) => path);
}

export function listChiefMessagePaths(
  runtime: SupervisionRuntime,
  toSessionId: string,
  limit = COORDINATION_INBOX_SCAN_LIMIT,
): string[] {
  if (!Number.isInteger(limit) || limit < 0) throw new Error("Invalid inbox limit");
  return allChiefMessagePaths(runtime, toSessionId).slice(
    0,
    Math.min(limit, COORDINATION_INBOX_SCAN_LIMIT),
  );
}

export function removeChiefMessage(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
  expected?: ChiefMessageRecord,
): void {
  const path = chiefMessagePath(runtime, toSessionId, id);
  withChiefMessageLock(path, () => removeChiefMessageUnlocked(runtime, toSessionId, id, expected));
}

function removeChiefMessageUnlocked(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
  expected?: ChiefMessageRecord,
): void {
  const path = chiefMessagePath(runtime, toSessionId, id);
  const directory = dirname(path);
  const matchesExpected = (): boolean => {
    if (!expected) return true;
    try {
      const stored = readStoredChiefMessage(path);
      if ((expected as StoredChiefMessage).bodyRef) return isDeepStrictEqual(stored, expected);
      return isDeepStrictEqual(readChiefMessage(path), normalizePeerMessageRecord(expected));
    } catch {
      return false;
    }
  };
  if (!matchesExpected()) throw new Error("Chief message changed during removal");
  // Establish recovery before making any record disappear. This also covers
  // direct callers, not only the inbox drain fallback.
  quarantineChiefMessageUnlocked(runtime, toSessionId, id);
  if (!matchesExpected()) throw new Error("Chief message changed during removal");
  try {
    const claimed = join(directory, `.${basename(path, ".json")}.${randomUUID()}.cleanup`);
    // Detach the exact path atomically. All same-ID writers use the same
    // narrow lock, so a replacement cannot become the object we delete.
    renameSync(path, claimed);
    fsyncDirectory(directory);
    try {
      unlinkSync(claimed);
      fsyncDirectory(directory);
    } catch (error) {
      try {
        renameSync(claimed, path);
        fsyncDirectory(directory);
      } catch {}
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Unable to remove Chief message", { cause: error });
  }
  try {
    unlinkSync(`${path}.body`);
    fsyncDirectory(directory);
  } catch {}
  try {
    removeChiefMessageQuarantineUnlocked(runtime, toSessionId, id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Persist an exclusion when a queued message cannot be removed safely. */
export function quarantineChiefMessage(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): void {
  const path = chiefMessagePath(runtime, toSessionId, id);
  withChiefMessageLock(path, () => quarantineChiefMessageUnlocked(runtime, toSessionId, id));
}

function quarantineChiefMessageUnlocked(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): void {
  const path = chiefMessagePath(runtime, toSessionId, id);
  const quarantine = `${path}.quarantine`;
  // This sidecar is separate from the JSON removal, so a crash between those
  // operations can leave the marker until a retry or explicit recovery;
  // all marker checks fail closed.
  let fd: number | undefined;
  try {
    try {
      fd = openSync(quarantine, "wx", 0o600);
      writeFileSync(fd, "quarantined\n", "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      fd = openSync(quarantine, process.platform === "win32" ? "r+" : "r");
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    // Re-fsync the directory even for an existing marker so this call only
    // succeeds after the marker's presence is durably established.
    fsyncDirectory(dirname(quarantine));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function chiefMessageQuarantined(
  runtime: SupervisionRuntime,
  toSessionId: string,
  id: string,
): boolean {
  try {
    statSync(`${chiefMessagePath(runtime, toSessionId, id)}.quarantine`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
}

function deliveredMessageContent(record: CoordinationMessageRecord, senderTarget?: string): string {
  const prefix =
    record.kind === "chief_message"
      ? "From your Chief: "
      : record.kind === "manager_message"
        ? `From Manager${senderTarget ? ` ${senderTarget}` : ""}: `
        : record.kind === "lead_message"
          ? `From Lead${senderTarget ? ` ${senderTarget}` : ""}: `
          : `Peer message${senderTarget ? ` from ${senderTarget}` : ""}: `;
  const content =
    record.kind === "project_assignment"
      ? `Project assignment for branch ${record.branch}:\n\n${record.text}`
      : `${prefix}${record.text}`;
  return content + senderEnvironmentAnnotation(record.senderEnvironment);
}

function peerDeliveryPaused(record: ChiefMessageRecord, options: ChiefInboxDrainOptions): boolean {
  if (record.kind !== "peer_message") return false;
  try {
    return options.isPeerDeliveryEnabled?.() === false;
  } catch {
    // Invalid settings must not enable peer traffic or block supervision.
    return true;
  }
}

/** Drain only this session's inbox. Files remain when Pi rejects delivery. */
export async function drainCoordinationInbox(options: ChiefInboxDrainOptions): Promise<number> {
  let delivered = 0;
  let examined = 0;
  for (const path of allChiefMessagePaths(options.runtime, options.sessionId)) {
    if (options.maxDeliveries !== undefined && delivered >= options.maxDeliveries) break;
    if (examined >= COORDINATION_INBOX_SCAN_LIMIT) break;
    if (options.signal?.aborted) break;
    const id = basename(path, ".json");
    if (UUID.test(id) && chiefMessageQuarantined(options.runtime, options.sessionId, id)) continue;
    let stored: StoredChiefMessage;
    let record: ChiefMessageRecord;
    try {
      stored = readStoredChiefMessage(path);
      record = stored as ChiefMessageRecord;
    } catch {
      if (UUID.test(id) && conclusivelyMalformedChiefMessage(path)) {
        for (const cleanupError of removeMalformedChiefMessage(
          options.runtime,
          options.sessionId,
          id,
        ))
          try {
            await options.cleanupError?.(cleanupError);
          } catch {}
      }
      continue;
    }
    // A newer contract is not malformed and must survive an older inbox drain.
    if (record.messagingProtocol !== undefined && record.messagingProtocol !== MESSAGING_PROTOCOL)
      continue;
    if (peerDeliveryPaused(record, options)) continue;
    examined++;
    let token: unknown;
    const clearTransaction = async (): Promise<void> => {
      if (token === undefined) return;
      try {
        await options.transaction?.clear(token);
      } catch {
        // Clearing bookkeeping is best effort; the inbox record remains the
        // durable retry marker.
      }
    };
    try {
      token = await options.transaction?.begin(record);
      await options.transaction?.revalidate(token, "before-authorization");
    } catch {
      await clearTransaction();
      continue;
    }
    let deliverAs: "steer" | "followUp" | undefined;
    try {
      deliverAs = options.deliveryMode ? await options.deliveryMode(record) : "followUp";
    } catch {
      await clearTransaction();
      continue;
    }
    const wasAlreadyDelivered = options.isDelivered(record.id);
    if (!deliverAs && !wasAlreadyDelivered) {
      await clearTransaction();
      continue;
    }
    let authorized: boolean;
    try {
      authorized = await options.isAuthorized(record);
    } catch {
      await clearTransaction();
      continue;
    }
    if (!authorized) {
      try {
        await options.transaction?.revalidate(token, "before-rejection");
        await options.rejected?.(record);
        assertChiefMessageNotQuarantined(options.runtime, options.sessionId, record.id);
        await options.transaction?.revalidate(token, "before-rejected-remove");
        if (peerDeliveryPaused(record, options)) {
          await clearTransaction();
          continue;
        }
      } catch {
        // A shutdown or replacement wins over cleanup of this old record.
        await clearTransaction();
        continue;
      }
      try {
        quarantineChiefMessage(options.runtime, options.sessionId, record.id);
        removeChiefMessage(options.runtime, options.sessionId, record.id, record);
        await options.transaction?.clear(token);
      } catch (cleanupError) {
        try {
          await options.cleanupError?.(cleanupError);
        } catch {}
      }
      await clearTransaction();
      continue;
    }
    if (!options.isDelivered(record.id)) {
      try {
        await options.transaction?.revalidate(token, "before-send");
        assertChiefMessageNotQuarantined(options.runtime, options.sessionId, record.id);
        // Authorization may have yielded while Pi persisted an earlier send.
        if (!options.isDelivered(record.id)) {
          if (stored.bodyRef) {
            try {
              const body = readOverflowBody(`${path}.body`, stored.bodyRef);
              record = { ...record, ...body } as ChiefMessageRecord;
            } catch {
              examined--;
              await options.cleanupError?.(
                new Error(`Unable to read overflow body for Chief message ${id}`),
              );
              await clearTransaction();
              continue;
            }
          }
          const senderTarget =
            options.senderTarget &&
            (record.kind === "peer_message" ||
              record.kind === "lead_message" ||
              record.kind === "manager_message")
              ? await options.senderTarget(record)
              : undefined;
          let hasResumeInstruction = false;
          let authorizationUnavailable = false;
          if (record.kind === "project_assignment") {
            for (const candidatePath of allChiefMessagePaths(options.runtime, options.sessionId)) {
              try {
                const candidate = readChiefMessage(candidatePath);
                if (
                  candidate.kind !== "manager_message" ||
                  candidate.leaseId !== record.leaseId ||
                  candidate.fromSessionId !== record.fromSessionId ||
                  candidate.toSessionId !== record.toSessionId ||
                  candidate.leadSessionId !== record.leadSessionId ||
                  candidate.branch !== record.branch ||
                  candidate.createdAt !== record.createdAt + 1
                )
                  continue;
                if (chiefMessageQuarantined(options.runtime, options.sessionId, candidate.id))
                  continue;
                let candidateAuthorized: boolean;
                try {
                  candidateAuthorized = await options.isAuthorized(candidate);
                } catch {
                  authorizationUnavailable = true;
                  break;
                }
                if (candidateAuthorized) {
                  hasResumeInstruction = true;
                  break;
                }
              } catch {
                // Invalid or quarantined messages cannot suppress delivery.
              }
            }
          }
          if (authorizationUnavailable) {
            await clearTransaction();
            break;
          }
          if (peerDeliveryPaused(record, options)) {
            await clearTransaction();
            continue;
          }
          await options.sendMessage(
            {
              customType: `pi-herdsman-${record.kind}`,
              content: deliveredMessageContent(record, senderTarget),
              display: true,
              details: {
                id: record.id,
                leaseId: record.leaseId,
                fromSessionId: record.fromSessionId,
                toSessionId: record.toSessionId,
                leadSessionId: record.leadSessionId,
                ...(senderTarget ? { senderTarget } : {}),
                ...(record.branch ? { branch: record.branch } : {}),
                ...(record.senderEnvironment
                  ? { senderEnvironment: record.senderEnvironment }
                  : {}),
                ...(record.kind === "peer_message"
                  ? { digest: coordinationMessageDigest(record) }
                  : {}),
              },
            },
            {
              deliverAs: deliverAs ?? "followUp",
              triggerTurn: options.forceNonTriggering
                ? false
                : record.kind !== "project_assignment" || !hasResumeInstruction,
            },
            record,
          );
          await options.transaction?.revalidate(token, "after-send");
        }
      } catch {
        await clearTransaction();
        continue;
      }
      if (!options.isDelivered(record.id)) {
        // Pi submission is not a persistence acknowledgement.
        await clearTransaction();
        continue;
      }
      if (!wasAlreadyDelivered) delivered += 1;
      try {
        await options.transaction?.revalidate(token, "before-accepted");
        assertChiefMessageNotQuarantined(options.runtime, options.sessionId, record.id);
        await options.accepted?.(record);
        await options.transaction?.revalidate(token, "after-accepted");
      } catch {
        await clearTransaction();
        continue;
      }
    } else {
      try {
        if (!wasAlreadyDelivered) delivered += 1;
        await options.transaction?.revalidate(token, "already-delivered");
        assertChiefMessageNotQuarantined(options.runtime, options.sessionId, record.id);
        await options.accepted?.(record);
      } catch {
        await clearTransaction();
        continue;
      }
    }
    try {
      assertChiefMessageNotQuarantined(options.runtime, options.sessionId, record.id);
      await options.transaction?.revalidate(token, "before-remove");
    } catch {
      await clearTransaction();
      continue;
    }
    try {
      removeChiefMessage(options.runtime, options.sessionId, record.id, record);
    } catch (removalError) {
      try {
        await options.cleanupError?.(removalError);
      } catch {}
      await clearTransaction();
      continue;
    }
    try {
      await options.transaction?.revalidate(token, "after-remove");
      await options.transaction?.clear(token);
    } catch {
      // A shutdown or replacement wins over bookkeeping after removal.
      await clearTransaction();
    }
  }
  return delivered;
}

export const coordinationMessagePath = chiefMessagePath;
export const readCoordinationMessage = readChiefMessage;
export const listCoordinationMessagePaths = listChiefMessagePaths;
export const writeCoordinationMessage = writeChiefMessage;
export const removeCoordinationMessage = removeChiefMessage;
export const coordinationMessageBytes = chiefMessageBytes;

function socketPath(): string {
  const value = process.env.HERDR_SOCKET_PATH;
  if (!value) throw new Error("HERDR_SOCKET_PATH is required");
  return value;
}

function assertManagerAuthorityDirectory(path: string, stat: Stats, uid: number): void {
  const label = `Manager authority directory "${path}"`;
  if (stat.isSymbolicLink())
    throw new Error(`${label} is a symlink or junction; refusing to follow it`);
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory`);
  if (process.platform === "win32") return;
  if (stat.uid !== uid)
    throw new Error(`${label} is owned by UID ${stat.uid}; expected UID ${uid}`);
  if ((stat.mode & 0o022) !== 0)
    throw new Error(
      `${label} is writable by other users (mode 0${(stat.mode & 0o777).toString(8)}); inspect ownership and remove group/other write access after reconciling existing authority`,
    );
}

function managerAccountHome(): { home: string; uid: number } {
  let homedir: string | undefined;
  try {
    const account = os.userInfo();
    homedir = account.homedir;
    if (!isAbsolute(homedir)) throw new Error("OS account home is not absolute");
    const home = realpathSync.native(homedir);
    assertManagerAuthorityDirectory(home, lstatSync(home), account.uid);
    return { home, uid: account.uid };
  } catch (error) {
    throw new Error(
      `Unable to verify the OS account home for Manager authority${homedir === undefined ? "" : ` at "${homedir}"`}: ${String(error)}`,
      { cause: error },
    );
  }
}

function canonicalProfileDirectory(path = resolve(nodeOnlyAgentDir())): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(canonicalProfileDirectory(parent), basename(path));
  }
}

export type SupervisionRuntimeIdentity =
  | { backend: "herdr"; socket: string }
  | { backend: "core"; endpoint: string; serverId: string };

export function supervisionRuntime(
  selected: string | SupervisionRuntimeIdentity = socketPath()!,
): SupervisionRuntime {
  if (
    (typeof selected === "string" && !selected) ||
    (typeof selected !== "string" &&
      (!selected ||
        (selected.backend === "core" &&
          (Object.keys(selected).sort().join() !== "backend,endpoint,serverId" ||
            !isAbsolute(selected.endpoint) ||
            !/^[a-f0-9]{32}$/.test(selected.serverId))) ||
        (selected.backend === "herdr" &&
          (Object.keys(selected).sort().join() !== "backend,socket" || !selected.socket)) ||
        (selected.backend !== "core" && selected.backend !== "herdr")))
  )
    throw new Error("A verified terminal runtime identity is required");
  const runtimeHash =
    typeof selected === "string"
      ? createHash("sha256").update(selected).digest("hex")
      : selected.backend === "herdr"
        ? createHash("sha256").update(selected.socket).digest("hex")
        : createHash("sha256")
            .update("core\0")
            .update(selected.endpoint)
            .update("\0")
            .update(selected.serverId)
            .digest("hex");
  const runtimeRoot = join(herdsmanDataRoot(), "runtime");
  const root = join(runtimeRoot, "supervision-v2", runtimeHash);
  const profile = canonicalProfileDirectory();
  return {
    root,
    lock: join(root, "chief.lock"),
    descriptor: join(root, "chief.json"),
    inbox: join(root, "inbox"),
    coordinators: join(root, "coordinators"),
    leads: join(root, "coordinators"),
    managerRecovery: join(
      profile,
      "pi-herdsman",
      "runtime",
      "manager-authority-v1",
      "manager-recovery",
    ),
    managerProfileKey: createHash("sha256").update(profile).digest("hex"),
    assignments: join(root, "assignments"),
  };
}

const projectAuthorityLock = join(
  herdsmanDataRoot(),
  "runtime",
  "project-assignment-authority.lock",
);

export function projectAssignmentAuthorityLockPath(): string {
  return projectAuthorityLock;
}

function withProjectAssignmentLock<T>(operation: () => T): T {
  const lease = acquireProcessLock(projectAuthorityLock, {
    name: "project assignment authority",
  });
  try {
    const result = operation();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("Project assignment authority operation must be synchronous");
    return result;
  } finally {
    lease.release();
  }
}

/** Wait briefly for global authority, but keep every lock-held operation synchronous. */
export async function withProjectAssignmentAuthorityWait<T>(
  operation: () => T,
  signal?: AbortSignal,
  onOccupied?: () => void,
): Promise<T> {
  // Match the existing project-lock contention budget; callers fail closed after brief contention.
  const deadline = Date.now() + 2_000;
  while (true) {
    signal?.throwIfAborted();
    let lease: ReturnType<typeof acquireProcessLock>;
    try {
      lease = acquireProcessLock(projectAuthorityLock, {
        name: "project assignment authority",
      });
    } catch (error) {
      if (!(error instanceof ProcessLockOccupiedError)) throw error;
      onOccupied?.();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(25, remaining));
        function done() {
          signal?.removeEventListener("abort", aborted);
          resolve();
        }
        function aborted() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", aborted);
          reject(signal?.reason ?? new Error("Operation aborted"));
        }
        signal?.addEventListener("abort", aborted, { once: true });
        if (signal?.aborted) aborted();
      });
      continue;
    }
    try {
      const result = operation();
      if (result && typeof (result as { then?: unknown }).then === "function")
        throw new Error("Project assignment authority operation must be synchronous");
      return result;
    } finally {
      lease.release();
    }
  }
}

/** Run a synchronous final action against the exact branch assignment under global authority. */
export function withCurrentProjectAssignment<T>(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
  operation: (assignment: ProjectAssignment | undefined) => T,
): T {
  return withProjectAssignmentLock(() =>
    operation(readProjectAssignment(runtime, repoKey, branch)),
  );
}

export type PeerRuntime = SupervisionRuntime & {
  peers: string;
};

export type CoordinatorPresence = Readonly<{
  version: 2;
  build?: RuntimeBuild;
  messagingProtocol?: number;
  role?: PeerRole;
  sessionKind: "ordinary" | "managed";
  piSessionId: string;
  instanceId: string;
  expectedSessionPath?: string;
  paneId: string;
  tabId: string;
  workspaceId: string;
  socket: string;
  group?: PeerGroup | null;
  name?: string;
  cwd?: string;
  repo?: string;
  branch?: string;
  workspaceLabel?: string;
  claim: ProcessLockClaim;
  updatedAt: number;
}>;

// Leave room for a full native path and JSON escaping without truncating identity.
const PEER_LEAD_RECORD_MAX_BYTES = 32 * 1024;

export function peerRuntime(_socket?: string): PeerRuntime {
  const root = join(herdsmanDataRoot(), "runtime", "peers-v2");
  return {
    root,
    lock: join(root, "chief.lock"),
    descriptor: join(root, "chief.json"),
    inbox: join(root, "inbox"),
    coordinators: join(root, "coordinators"),
    leads: join(root, "coordinators"),
    managerRecovery: join(root, "manager-recovery"),
    managerProfileKey: "",
    assignments: join(root, "assignments"),
    peers: join(root, "peers"),
  };
}

function peerDirectory(runtime: PeerRuntime): string {
  mkdirSync(runtime.root, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  mkdirSync(runtime.peers, { recursive: true, mode: 0o700 });
  chmodSync(runtime.peers, 0o700);
  return runtime.peers;
}

export function peerLeadRecordPath(runtime: PeerRuntime, piSessionId: string): string {
  if (!validSession(piSessionId)) throw new Error("Invalid peer session ID");
  return join(runtime.peers, peerLeadRecordFilename(piSessionId));
}

function peerLeadRecordFilename(piSessionId: string): string {
  if (!validSession(piSessionId)) throw new Error("Invalid peer session ID");
  return `${createHash("sha256").update(piSessionId).digest("hex")}.json`;
}

export function peerLeadLockPath(runtime: PeerRuntime, piSessionId: string): string {
  return `${peerLeadRecordPath(runtime, piSessionId)}.lock`;
}

function validPeerLeadRecord(value: unknown): value is CoordinatorPresence {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const metadata = ["name", "cwd", "repo", "branch", "workspaceLabel"];
  return (
    Object.keys(record).every((key) =>
      [
        "version",
        "build",
        "messagingProtocol",
        "role",
        "sessionKind",
        "piSessionId",
        "instanceId",
        "expectedSessionPath",
        "paneId",
        "tabId",
        "workspaceId",
        "socket",
        "group",
        "claim",
        "updatedAt",
        ...metadata,
      ].includes(key),
    ) &&
    [
      "version",
      "piSessionId",
      "paneId",
      "tabId",
      "workspaceId",
      "socket",
      "claim",
      "updatedAt",
    ].every((key) => Object.hasOwn(record, key)) &&
    record.version === 2 &&
    (record.build === undefined || isRuntimeBuild(record.build)) &&
    (record.messagingProtocol === undefined || isMessagingProtocol(record.messagingProtocol)) &&
    (record.role === undefined || record.role === "lead" || record.role === "manager") &&
    (record.sessionKind === "ordinary" || record.sessionKind === "managed") &&
    validSession(record.piSessionId) &&
    typeof record.instanceId === "string" &&
    UUID.test(record.instanceId) &&
    (record.expectedSessionPath === undefined ||
      (typeof record.expectedSessionPath === "string" &&
        record.expectedSessionPath.length <= 4096 &&
        !record.expectedSessionPath.includes("\0") &&
        isAbsolute(record.expectedSessionPath))) &&
    validNativeIdentity(record.paneId) &&
    validNativeIdentity(record.tabId) &&
    validNativeIdentity(record.workspaceId) &&
    typeof record.socket === "string" &&
    record.socket.length > 0 &&
    record.socket.length <= 4096 &&
    (record.group === undefined ||
      record.group === null ||
      (!!record.group &&
        typeof record.group === "object" &&
        Object.keys(record.group).length === 2 &&
        validNativeIdentity((record.group as Record<string, unknown>).repoKey) &&
        validNativeIdentity((record.group as Record<string, unknown>).primaryWorkspaceId))) &&
    metadata.every((key) => !Object.hasOwn(record, key) || validNativeIdentity(record[key])) &&
    isProcessLockClaim(record.claim) &&
    Number.isInteger(record.updatedAt) &&
    (record.updatedAt as number) >= 0
  );
}

function livePeerClaim(runtime: PeerRuntime, piSessionId: string): ProcessLockClaim {
  return readLiveProcessLock(peerLeadLockPath(runtime, piSessionId));
}

export function samePeerLeadRecord(
  actual: CoordinatorPresence,
  expected: CoordinatorPresence,
): boolean {
  return (
    actual.version === expected.version &&
    sameRuntimeBuildEvidence(actual.build, expected.build) &&
    actual.messagingProtocol === expected.messagingProtocol &&
    actual.sessionKind === expected.sessionKind &&
    (actual.role ?? "lead") === (expected.role ?? "lead") &&
    actual.piSessionId === expected.piSessionId &&
    actual.instanceId === expected.instanceId &&
    actual.expectedSessionPath === expected.expectedSessionPath &&
    actual.paneId === expected.paneId &&
    actual.tabId === expected.tabId &&
    actual.workspaceId === expected.workspaceId &&
    actual.socket === expected.socket &&
    JSON.stringify(actual.group) === JSON.stringify(expected.group) &&
    actual.name === expected.name &&
    actual.cwd === expected.cwd &&
    actual.repo === expected.repo &&
    actual.branch === expected.branch &&
    actual.workspaceLabel === expected.workspaceLabel &&
    actual.claim.pid === expected.claim.pid &&
    actual.claim.id === expected.claim.id &&
    actual.updatedAt === expected.updatedAt
  );
}

export function samePeerLeadGeneration(
  actual: CoordinatorPresence,
  expected: CoordinatorPresence,
): boolean {
  return (
    actual.piSessionId === expected.piSessionId &&
    actual.instanceId === expected.instanceId &&
    sameRuntimeBuildEvidence(actual.build, expected.build) &&
    actual.messagingProtocol === expected.messagingProtocol &&
    actual.claim.pid === expected.claim.pid &&
    actual.claim.id === expected.claim.id
  );
}

/** Authorization provenance, excluding presentation metadata. */
export function samePeerLeadAuthority(
  actual: CoordinatorPresence,
  expected: CoordinatorPresence,
): boolean {
  return (
    samePeerLeadGeneration(actual, expected) &&
    actual.sessionKind === expected.sessionKind &&
    (actual.role ?? "lead") === (expected.role ?? "lead") &&
    actual.socket === expected.socket &&
    actual.workspaceId === expected.workspaceId &&
    actual.paneId === expected.paneId &&
    actual.tabId === expected.tabId &&
    actual.expectedSessionPath === expected.expectedSessionPath &&
    isDeepStrictEqual(actual.group, expected.group)
  );
}

export function readPeerLeadRecord(
  runtime: PeerRuntime,
  piSessionId: string,
): CoordinatorPresence | undefined {
  const path = peerLeadRecordPath(runtime, piSessionId);
  let value: unknown;
  try {
    const text = readFileSync(path, "utf8");
    if (Buffer.byteLength(text, "utf8") > PEER_LEAD_RECORD_MAX_BYTES)
      throw new Error("peer lead record too large");
    value = JSON.parse(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Unable to read peer lead record", { cause: error });
  }
  if (!validPeerLeadRecord(value) || value.piSessionId !== piSessionId)
    throw new Error("Unable to read peer lead record");
  const claim = livePeerClaim(runtime, piSessionId);
  if (claim.pid !== value.claim.pid || claim.id !== value.claim.id)
    throw new Error("Peer lead process-lock generation changed");
  return value;
}

export function writePeerLeadRecord(runtime: PeerRuntime, record: CoordinatorPresence): string {
  if (!record.build) throw new Error("Peer lead build identity is required");
  if (!validPeerLeadRecord(record)) throw new Error("Invalid peer lead record");
  const live = livePeerClaim(runtime, record.piSessionId);
  if (live.pid !== record.claim.pid || live.id !== record.claim.id)
    throw new Error("Peer lead process-lock generation changed");
  peerDirectory(runtime);
  const path = peerLeadRecordPath(runtime, record.piSessionId);
  const content = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(content, "utf8") > PEER_LEAD_RECORD_MAX_BYTES)
    throw new Error("Peer lead record is too large");
  return publishRecord(path, content);
}

export function removePeerLeadRecord(
  runtime: PeerRuntime,
  piSessionId: string,
  expected?: CoordinatorPresence,
): void {
  const path = peerLeadRecordPath(runtime, piSessionId);
  try {
    if (expected) {
      const current = readPeerLeadRecord(runtime, piSessionId);
      if (!current || !samePeerLeadRecord(current, expected)) return;
    }
    unlinkSync(path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function listPeerLeadRecords(runtime: PeerRuntime = peerRuntime()): CoordinatorPresence[] {
  let entries: string[];
  try {
    entries = readdirSync(runtime.peers);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Unable to scan peer lead records", { cause: error });
  }
  return entries
    .filter((entry) => /^[0-9a-f]{64}\.json$/.test(entry))
    .sort()
    .flatMap((entry) => {
      try {
        const path = join(runtime.peers, entry);
        if (statSync(path).size > PEER_LEAD_RECORD_MAX_BYTES) return [];
        const text = readFileSync(path, "utf8");
        const value = JSON.parse(text);
        if (!validPeerLeadRecord(value) || peerLeadRecordFilename(value.piSessionId) !== entry)
          return [];
        const record = readPeerLeadRecord(runtime, value.piSessionId);
        return record ? [record] : [];
      } catch {
        return [];
      }
    });
}

export function coordinatorPlacementKey(presence: CoordinatorPresence): string {
  return JSON.stringify([presence.socket, presence.workspaceId, presence.tabId, presence.paneId]);
}

/** Count all live claims, including records whose current role or state cannot be proven. */
export function uniqueCoordinatorPlacements(
  presences: CoordinatorPresence[],
): CoordinatorPresence[] {
  const counts = new Map<string, number>();
  for (const presence of presences) {
    const key = coordinatorPlacementKey(presence);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return presences.filter((presence) => counts.get(coordinatorPlacementKey(presence)) === 1);
}

/** The claim is checked by the registry reader; the state binds its published role and generation. */
export function coordinatorPresenceState(
  presence: CoordinatorPresence,
): CoordinatorState | undefined {
  const state = readLeadCoordinationState(
    supervisionRuntime(presence.socket),
    presence.piSessionId,
  );
  return state?.instanceId === presence.instanceId &&
    (state.role ?? "lead") === (presence.role ?? "lead") &&
    isRuntimeBuild(state.build) &&
    sameRuntimeBuildEvidence(state.build, presence.build) &&
    state.messagingProtocol === presence.messagingProtocol
    ? state
    : undefined;
}

export function hasCurrentCoordinatorPresence(presence: CoordinatorPresence): boolean {
  try {
    if (!coordinatorPresenceState(presence)) return false;
    const savedId =
      presence.expectedSessionPath && readPiSessionHeaderId(presence.expectedSessionPath);
    return !savedId || savedId === presence.piSessionId;
  } catch {
    return false;
  }
}

function validDescriptor(value: unknown): value is ChiefDescriptor {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const core = Object.hasOwn(record, "nativeIdentity");
  const keys = [
    "version",
    "leaseId",
    "claim",
    "piSessionId",
    "createdAt",
    ...(core ? ["nativeIdentity"] : ["paneId", "workspaceId"]),
  ];
  const optional = ["piSessionFile", "build", "messagingProtocol", ...(!core ? ["tabId"] : [])];
  return (
    Object.keys(record).every((key) => keys.includes(key) || optional.includes(key)) &&
    Object.keys(record).length >= keys.length &&
    keys.every((key) => Object.hasOwn(record, key)) &&
    record.version === 1 &&
    (record.build === undefined || isRuntimeBuild(record.build)) &&
    (record.messagingProtocol === undefined || isMessagingProtocol(record.messagingProtocol)) &&
    typeof record.leaseId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      record.leaseId,
    ) &&
    isProcessLockClaim(record.claim) &&
    typeof record.piSessionId === "string" &&
    record.piSessionId.length > 0 &&
    record.piSessionId.length <= 512 &&
    (record.piSessionFile === undefined ||
      (typeof record.piSessionFile === "string" && record.piSessionFile.length > 0)) &&
    (core
      ? validChiefCoreIdentity(
          record.nativeIdentity,
          record.piSessionId,
          record.piSessionFile,
          record.claim.pid,
          true,
        )
      : validNativeIdentity(record.paneId) &&
        (record.tabId === undefined || validNativeIdentity(record.tabId)) &&
        validNativeIdentity(record.workspaceId)) &&
    typeof record.createdAt === "number" &&
    Number.isInteger(record.createdAt) &&
    record.createdAt >= 0
  );
}

export function readChiefDescriptor(path = supervisionRuntime().descriptor): ChiefDescriptor {
  let parsed: unknown;
  try {
    const content = readFileSync(path, "utf8");
    if (Buffer.byteLength(content, "utf8") > CHIEF_DESCRIPTOR_MAX_BYTES)
      throw new Error("descriptor too large");
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error("Unable to verify Chief descriptor", { cause: error });
  }
  if (!validDescriptor(parsed)) throw new Error("Unable to verify Chief descriptor");
  return parsed;
}

export function chiefLeaseIsHeld(runtime: SupervisionRuntime): boolean {
  try {
    const claim = readLiveProcessLock(runtime.lock, "Chief supervision lease");
    const descriptor = readChiefDescriptor(runtime.descriptor);
    return descriptor.claim.pid === claim.pid && descriptor.claim.id === claim.id;
  } catch {
    return false;
  }
}

function writeDescriptor(path: string, descriptor: ChiefDescriptor | ManagerDescriptor): void {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const content = `${JSON.stringify(descriptor)}\n`;
  let fd: number | undefined;
  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
    chmodSync(path, 0o600);
    fsyncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
  }
  if (cleanupFailed) throw cleanupError;
}

export function sameChiefDescriptor(actual: ChiefDescriptor, expected: ChiefDescriptor): boolean {
  return (
    actual.leaseId === expected.leaseId &&
    sameRuntimeBuildEvidence(actual.build, expected.build) &&
    actual.messagingProtocol === expected.messagingProtocol &&
    actual.claim.pid === expected.claim.pid &&
    actual.claim.id === expected.claim.id &&
    actual.piSessionId === expected.piSessionId &&
    actual.piSessionFile === expected.piSessionFile &&
    actual.paneId === expected.paneId &&
    actual.tabId === expected.tabId &&
    actual.workspaceId === expected.workspaceId &&
    isDeepStrictEqual(actual.nativeIdentity, expected.nativeIdentity) &&
    actual.createdAt === expected.createdAt
  );
}

function validChiefCoreIdentity(
  value: unknown,
  session: unknown,
  file: unknown,
  pid: number,
  readExisting = false,
) {
  const identity = value as ChiefDescriptor["nativeIdentity"];
  return (
    !!identity &&
    Object.keys(identity).sort().join() === "backend,binding" &&
    identity.backend === "core" &&
    validCoreSessionProof(identity.binding, readExisting) &&
    identity.binding.session.id === session &&
    identity.binding.session.path === file &&
    identity.binding.process.pid === pid
  );
}

export function claimChiefLease(
  identity: ChiefIdentity,
  runtime = supervisionRuntime(),
): ChiefLease {
  if (
    !identity ||
    !isRuntimeBuild(identity.build) ||
    typeof identity.piSessionId !== "string" ||
    !identity.piSessionId ||
    identity.piSessionId.length > 512 ||
    (identity.piSessionFile !== undefined &&
      (typeof identity.piSessionFile !== "string" || !identity.piSessionFile)) ||
    (identity.nativeIdentity
      ? !validChiefCoreIdentity(
          identity.nativeIdentity,
          identity.piSessionId,
          identity.piSessionFile,
          process.pid,
        ) ||
        identity.paneId !== undefined ||
        identity.tabId !== undefined ||
        identity.workspaceId !== undefined
      : !validNativeIdentity(identity.paneId) ||
        !validNativeIdentity(identity.workspaceId) ||
        (identity.tabId !== undefined && !validNativeIdentity(identity.tabId))) ||
    (identity.createdAt !== undefined &&
      (typeof identity.createdAt !== "number" ||
        !Number.isInteger(identity.createdAt) ||
        identity.createdAt < 0))
  )
    throw new Error("Invalid Chief identity");
  mkdirSync(runtime.root, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  mkdirSync(runtime.inbox, { recursive: true, mode: 0o700 });
  chmodSync(runtime.inbox, 0o700);
  const lease = acquireProcessLock(runtime.lock, {
    name: "Chief supervision lease",
  });
  const descriptor: ChiefDescriptor = {
    version: 1,
    build: identity.build,
    messagingProtocol: MESSAGING_PROTOCOL,
    leaseId: randomUUID(),
    claim: lease.claim,
    piSessionId: identity.piSessionId,
    ...(identity.piSessionFile !== undefined ? { piSessionFile: identity.piSessionFile } : {}),
    ...(identity.nativeIdentity
      ? { nativeIdentity: identity.nativeIdentity }
      : {
          paneId: identity.paneId,
          ...(identity.tabId ? { tabId: identity.tabId } : {}),
          workspaceId: identity.workspaceId,
        }),
    createdAt: identity.createdAt ?? Date.now(),
  };
  try {
    writeDescriptor(runtime.descriptor, descriptor);
  } catch (error) {
    lease.release();
    throw error;
  }
  let released = false;
  return {
    descriptor,
    runtime,
    release: () => {
      if (released) return;
      released = true;
      try {
        if (sameChiefDescriptor(readChiefDescriptor(runtime.descriptor), descriptor))
          unlinkSync(runtime.descriptor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          // A malformed or replaced descriptor is not ours to remove.
        }
      } finally {
        lease.release();
      }
    },
  };
}

type ManagerDescriptorBase = {
  version: 1;
  build?: RuntimeBuild;
  messagingProtocol?: number;
  leaseId: string;
  claim: ProcessLockClaim;
  piSessionId: string;
  piSessionFile?: string;
  socketKey: string;
  profileKey: string;
  repoKey: string;
  canonicalRepoKey: string;
  createdAt: number;
};
/** Missing nativeIdentity is the unchanged, valid Herdr descriptor format. */
export type ManagerDescriptor =
  | (ManagerDescriptorBase & {
      nativeIdentity?: never;
      paneId: string;
      tabId: string;
      workspaceId: string;
    })
  | (ManagerDescriptorBase & { nativeIdentity: { backend: "core"; binding: CoreSessionProof } });
export type ManagerIdentity =
  | (Pick<
      ManagerDescriptorBase,
      "piSessionId" | "piSessionFile" | "repoKey" | "canonicalRepoKey"
    > & {
      build: RuntimeBuild;
      createdAt?: number;
      paneId: string;
      tabId: string;
      workspaceId: string;
    })
  | (Pick<
      ManagerDescriptorBase,
      "piSessionId" | "piSessionFile" | "repoKey" | "canonicalRepoKey"
    > & {
      build: RuntimeBuild;
      createdAt?: number;
      nativeIdentity: { backend: "core"; binding: CoreSessionProof };
    });

export function isHerdrManagerDescriptor(
  descriptor: ManagerDescriptor,
): descriptor is Extract<ManagerDescriptor, { paneId: string }> {
  return !("nativeIdentity" in descriptor);
}

export function requireHerdrManagerPlacement(
  descriptor: ManagerDescriptor,
): Extract<ManagerDescriptor, { paneId: string }> {
  if (!isHerdrManagerDescriptor(descriptor))
    throw new Error("Verified Herdr Manager placement is unavailable");
  return descriptor;
}
export type ManagerLease = {
  descriptor: ManagerDescriptor;
  runtime: SupervisionRuntime;
  release: () => void;
};
export class ManagerLeasePublicationError extends AggregateError {
  readonly retryRelease: () => void;

  constructor(publicationError: unknown, releaseError: unknown, retryRelease: () => void) {
    super(
      [publicationError, releaseError],
      `Manager descriptor publication failed and its lease could not be released: ${String(publicationError)}; ${String(releaseError)}`,
      { cause: publicationError },
    );
    this.retryRelease = retryRelease;
  }
}

export type ManagerDescriptorStatus = Readonly<{
  descriptor: ManagerDescriptor;
  live: boolean;
}>;

function validCanonicalRepoKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isAbsolute(value) &&
    !value.includes("\0") &&
    normalize(value) === value
  );
}

function managerIdentityPath(directory: string, key: string): string {
  return join(directory, `${createHash("sha256").update(key).digest("hex")}.json`);
}

function inspectManagerAuthorityPath(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    throw new Error(`Unable to inspect Manager authority path "${path}": ${String(error)}`, {
      cause: error,
    });
  }
}

// The protected parent prevents other accounts from swapping its entries.
export function inspectManagerAuthorityRecord(
  path: string,
  maxBytes: number,
  optional = true,
): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: !optional });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > maxBytes)
    throw new Error(`Manager authority record "${path}" is not a bounded regular file`);
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))
    throw new Error(`Manager authority record "${path}" has unsafe ownership or write permissions`);
  return stat;
}

const MANAGER_AUTHORITY_SEGMENTS = [
  "agent",
  "pi-herdsman",
  "account",
  "manager-authority-v1",
  "managers",
];

function resolveManagerAuthority(create: boolean, account = managerAccountHome()) {
  const { home, uid } = account;
  const pi = join(home, ".pi");
  const stat = inspectManagerAuthorityPath(pi);
  let piRoot = pi;
  if (stat?.isSymbolicLink() && process.platform !== "win32") {
    if (stat.uid !== uid)
      throw new Error(
        `Manager Pi root link "${pi}" is owned by UID ${stat.uid}; expected UID ${uid}`,
      );
    const raw = readlinkSync(pi);
    if (raw.split("/").includes(".."))
      throw new Error(`Unsupported Manager Pi root target traversal: ${pi}`);
    const target = resolve(home, raw);
    const rel = relative(home, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new Error(`Manager Pi root must resolve inside the account home: ${pi}`);
    if (!walkManagerAuthority(home, uid, rel.split(sep), false))
      throw new Error(`Missing Manager Pi root target: ${target}`);
    if (realpathSync.native(pi) !== target)
      throw new Error(`Manager Pi root resolution changed or is unsafe: ${pi}`);
    piRoot = target;
  } else if (stat) {
    assertManagerAuthorityDirectory(pi, stat, uid);
  } else if (!walkManagerAuthority(home, uid, [".pi"], create)) {
    return { home, uid, directory: join(pi, ...MANAGER_AUTHORITY_SEGMENTS), exists: false };
  }
  const exists = walkManagerAuthority(piRoot, uid, MANAGER_AUTHORITY_SEGMENTS, create);
  return { home, uid, directory: join(piRoot, ...MANAGER_AUTHORITY_SEGMENTS), exists };
}

function walkManagerAuthority(
  base: string,
  uid: number,
  segments: readonly string[],
  create: boolean,
): boolean {
  let path = base;
  for (const segment of segments) {
    path = join(path, segment);
    let stat = inspectManagerAuthorityPath(path);
    if (!stat && !create) return false;
    if (!stat) {
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST")
          throw new Error(
            `Unable to create Manager authority directory "${path}": ${String(error)}`,
            { cause: error },
          );
      }
      stat = inspectManagerAuthorityPath(path);
      if (!stat)
        throw new Error(`Manager authority directory "${path}" disappeared during creation`);
    }
    assertManagerAuthorityDirectory(path, stat, uid);
  }
  return true;
}

export function managerAuthorityDirectory(create = false): string {
  return resolveManagerAuthority(create).directory;
}

function resolveManagerDescriptor(canonicalRepoKey: string, create: boolean) {
  if (!validCanonicalRepoKey(canonicalRepoKey)) throw new Error("Invalid Manager repository key");
  const authority = resolveManagerAuthority(create);
  return { authority, path: managerIdentityPath(authority.directory, canonicalRepoKey) };
}

export function managerDescriptorPath(canonicalRepoKey: string, create = false): string {
  return resolveManagerDescriptor(canonicalRepoKey, create).path;
}

function assertCurrentManagerAuthority(captured: ReturnType<typeof resolveManagerAuthority>): void {
  const { home, uid, directory } = captured;
  // Validate the canonical home captured at acquisition, not a new account-home lookup.
  const stat = inspectManagerAuthorityPath(home);
  if (!stat) throw new Error(`Manager authority account home is missing: ${home}`);
  assertManagerAuthorityDirectory(home, stat, uid);
  if (realpathSync.native(home) !== home)
    throw new Error(`Manager authority account home resolution changed: ${home}`);
  const current = resolveManagerAuthority(false, captured);
  if (current.directory !== directory)
    throw new Error(
      `Manager authority directory changed from "${directory}" to "${current.directory}"`,
    );
  if (!current.exists) throw new Error(`Manager authority directory is missing: ${directory}`);
}

export type ManagerRecoveryReference = Readonly<{
  version: 1;
  canonicalRepoKey: string;
  piSessionId: string;
  piSessionFile: string;
}>;

export type CoordinatorStartupFailure = Readonly<{
  stage: "identity" | "role" | "execution" | "model_restore" | "delivery" | "publication";
  message: string;
}>;

export type CoordinatorStartAttempt = Readonly<
  {
    version: 2;
    sessionId: string;
    role: "manager" | "lead" | "assigned-lead";
    canonicalRepoKey?: string;
    checkoutPath: string;
    createdAt: number;
    leadMode?: "flexible" | "orchestrate";
    definition?: string;
    recoverySessionFile?: string;
    assignmentRepoKey?: string;
    branch?: string;
    admission: ProcessLockClaim;
    launchId: string;
    sessionFile: string;
  } & (
    | { core?: never; workspaceId: string; paneId: string; tabId: string; terminalId: string }
    | {
        core: {
          owner: CoreSessionProof;
          leaseId: string;
          execution?: CoreSessionProof;
          ordinaryRestore?: CoreSessionProof;
        };
        workspaceId?: never;
        paneId?: never;
        tabId?: never;
        terminalId?: never;
      }
  ) &
    (
      | { phase: "pending" }
      | { phase: "claimed" }
      | {
          phase: "failed";
          failure: CoordinatorStartupFailure;
        }
    )
>;

/** Version 1 startup evidence cannot authorize a launch. */
export type HistoricalCoordinatorStartIntent = Readonly<{
  version: 1;
  sessionId: string;
  canonicalRepoKey?: string;
  checkoutPath: string;
  workspaceId: string;
  paneId: string;
  tabId?: string;
  createdAt: number;
  role?: "manager" | "lead" | "assigned-lead";
  leadMode?: "flexible" | "orchestrate";
  definition?: string;
  admission?: ProcessLockClaim;
  recoverySessionFile?: string;
  assignmentRepoKey?: string;
  branch?: string;
}>;

export type CoordinatorStartupRecord = CoordinatorStartAttempt | HistoricalCoordinatorStartIntent;

export type StartupInventoryProblem = {
  reason: "unreadable" | "invalid" | "unsupported_version" | "unsafe_record" | "incomplete_scan";
  recordName?: string;
};

export type CoordinatorStartupInventory = {
  records: CoordinatorStartupRecord[];
  problems: StartupInventoryProblem[];
};

const COORDINATOR_START_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const MANAGER_LIFECYCLE_MAX_BYTES = 8192;

/** Serializes Chief startup decisions, independently of the Manager's lease. */
export function claimManagerStartupLock(
  canonicalRepoKey: string,
): ReturnType<typeof acquireProcessLock> & { descriptorPath: string; assertCurrent: () => void } {
  const { path, authority } = resolveManagerDescriptor(canonicalRepoKey, true);
  const assertCurrent = () => assertCurrentManagerAuthority(authority);
  const lease = acquireProcessLock(`${path}.startup.lock`, {
    name: "Manager startup lock",
    verifyIntegrity: true,
  });
  return {
    claim: lease.claim,
    descriptorPath: path,
    assertCurrent,
    release: () => {
      assertCurrent();
      lease.release();
    },
  };
}

function managerLifecyclePath(
  runtime: SupervisionRuntime,
  directory: "manager-start-intents",
  identity: string,
): string {
  return join(
    runtime.root,
    directory,
    `${createHash("sha256").update(identity).digest("hex")}.json`,
  );
}

class UnsafeManagerLifecycleRecordError extends Error {}

function readManagerLifecycleRecord(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MANAGER_LIFECYCLE_MAX_BYTES)
      throw new UnsafeManagerLifecycleRecordError("Unsafe Manager lifecycle record");
    const buffer = Buffer.alloc(MANAGER_LIFECYCLE_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MANAGER_LIFECYCLE_MAX_BYTES)
      throw new UnsafeManagerLifecycleRecordError("Manager lifecycle record is too large");
    return JSON.parse(buffer.toString("utf8", 0, length)) as unknown;
  } finally {
    closeSync(fd);
  }
}

function withManagerLifecycleLock<T>(path: string, operation: () => T): T {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Unsafe Manager lifecycle directory");
  chmodSync(directory, 0o700);
  const lock = acquireProcessLock(`${path}.lock`, {
    name: "Manager lifecycle record lock",
  });
  try {
    return operation();
  } finally {
    lock.release();
  }
}

function publishManagerLifecycleRecord(path: string, value: object): void {
  const content = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(content) > MANAGER_LIFECYCLE_MAX_BYTES)
    throw new Error("Manager lifecycle record is too large");
  publishRecord(path, content);
}

function unlinkManagerLifecycleRecord(path: string): void {
  unlinkSync(path);
  fsyncDirectory(dirname(path));
}

function managerRecoveryPath(runtime: SupervisionRuntime, canonicalRepoKey: string): string {
  if (!validCanonicalRepoKey(canonicalRepoKey)) throw new Error("Invalid Manager repository key");
  return managerIdentityPath(runtime.managerRecovery, canonicalRepoKey);
}

function checkManagerRecoveryDirectory(directory: string): boolean {
  // The profile base is canonical in supervisionRuntime; check each
  // component of its private pi-herdsman/runtime/.../manager-recovery tree.
  const authority = dirname(directory);
  const runtime = dirname(authority);
  for (const path of [dirname(runtime), runtime, authority, directory]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory()) throw new Error("Unsafe Manager recovery directory");
  }
  return true;
}

function validManagerRecoveryReference(value: unknown): value is ManagerRecoveryReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 4 &&
    record.version === 1 &&
    validCanonicalRepoKey(record.canonicalRepoKey) &&
    validSession(record.piSessionId) &&
    validCanonicalRepoKey(record.piSessionFile)
  );
}

/** Durable exact-session metadata, not evidence of a live Manager lease. */
export function readManagerRecoveryReference(
  runtime: SupervisionRuntime,
  canonicalRepoKey: string,
): ManagerRecoveryReference | undefined {
  const path = managerRecoveryPath(runtime, canonicalRepoKey);
  if (!checkManagerRecoveryDirectory(runtime.managerRecovery)) return undefined;
  const value = readManagerLifecycleRecord(path);
  if (value === undefined) return undefined;
  if (!validManagerRecoveryReference(value) || value.canonicalRepoKey !== canonicalRepoKey)
    throw new Error("Invalid Manager recovery reference");
  return value;
}

/** Observe this profile's record names without following symlinks or repairing state. */
export function listManagerRecoveryReferences(
  runtime: SupervisionRuntime,
  signal?: AbortSignal,
): { references: ManagerRecoveryReference[]; complete: boolean } {
  const references: ManagerRecoveryReference[] = [];
  let complete = true;
  try {
    signal?.throwIfAborted();
    if (!checkManagerRecoveryDirectory(runtime.managerRecovery)) return { references, complete };
    const directory = opendirSync(runtime.managerRecovery);
    try {
      for (let count = 0; ; count++) {
        signal?.throwIfAborted();
        const entry = directory.readSync();
        if (!entry) break;
        if (count === 2_000) {
          complete = false;
          break;
        }
        if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
        const path = join(runtime.managerRecovery, entry.name);
        try {
          if (!entry.isFile()) throw new Error("Unsafe Manager recovery record");
          const value = readManagerLifecycleRecord(path);
          if (
            !validManagerRecoveryReference(value) ||
            managerRecoveryPath(runtime, value.canonicalRepoKey) !== path
          )
            throw new Error("Invalid Manager recovery reference");
          references.push(value);
        } catch {
          complete = false;
        }
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    signal?.throwIfAborted();
    complete = false;
  }
  return { references, complete };
}

export function writeManagerRecoveryReference(
  runtime: SupervisionRuntime,
  reference: ManagerRecoveryReference,
): void {
  if (!validManagerRecoveryReference(reference))
    throw new Error("Invalid Manager recovery reference");
  const path = managerRecoveryPath(runtime, reference.canonicalRepoKey);
  withManagerLifecycleLock(path, () => {
    // Never overwrite unreadable state: it may be the only exact-session reference.
    readManagerRecoveryReference(runtime, reference.canonicalRepoKey);
    publishManagerLifecycleRecord(path, reference);
  });
}

export function removeManagerRecoveryReference(
  runtime: SupervisionRuntime,
  reference: ManagerRecoveryReference,
): boolean {
  if (!validManagerRecoveryReference(reference))
    throw new Error("Invalid Manager recovery reference");
  const path = managerRecoveryPath(runtime, reference.canonicalRepoKey);
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  return withManagerLifecycleLock(path, () => {
    const current = readManagerRecoveryReference(runtime, reference.canonicalRepoKey);
    if (
      !current ||
      current.piSessionId !== reference.piSessionId ||
      current.piSessionFile !== reference.piSessionFile
    )
      return false;
    unlinkManagerLifecycleRecord(path);
    return true;
  });
}

function coordinatorStartAttemptPath(runtime: SupervisionRuntime, sessionId: string): string {
  if (!validSession(sessionId)) throw new Error("Invalid Coordinator startup session ID");
  return managerLifecyclePath(runtime, "manager-start-intents", sessionId);
}

class CoordinatorStartupRecordError extends Error {
  readonly reason: StartupInventoryProblem["reason"];

  constructor(reason: StartupInventoryProblem["reason"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

function coordinatorStartupDirectoryExists(directory: string): boolean {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory())
    throw new CoordinatorStartupRecordError(
      "unsafe_record",
      "Unsafe Coordinator startup record directory",
    );
  return true;
}

/** Bounded, read-only inventory. Problems carry no trusted checkout or placement scope. */
export function listCoordinatorStartupRecords(
  runtime: SupervisionRuntime,
): CoordinatorStartupInventory {
  const records: CoordinatorStartupRecord[] = [];
  const problems: StartupInventoryProblem[] = [];
  const directory = join(runtime.root, "manager-start-intents");
  try {
    if (!coordinatorStartupDirectoryExists(directory)) return { records, problems };
    const entries = opendirSync(directory);
    try {
      for (let count = 0; ; count++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (count === 2_000) {
          problems.push({ reason: "incomplete_scan" });
          break;
        }
        if (!/^[0-9a-f]{64}\.json$/u.test(entry.name)) continue;
        if (!entry.isFile()) {
          problems.push({ reason: "unsafe_record", recordName: entry.name });
          continue;
        }
        try {
          const record = readCoordinatorStartupRecordAtPath(runtime, join(directory, entry.name));
          if (record) records.push(record);
        } catch (error) {
          problems.push({
            reason: error instanceof CoordinatorStartupRecordError ? error.reason : "unreadable",
            recordName: entry.name,
          });
        }
      }
    } finally {
      entries.closeSync();
    }
  } catch (error) {
    problems.push({
      reason: error instanceof CoordinatorStartupRecordError ? error.reason : "incomplete_scan",
    });
  }
  return { records, problems };
}

function validLaunchId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function validCoordinatorStartupFailure(value: unknown): value is CoordinatorStartupFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { stage, message } = value as Record<string, unknown>;
  return (
    Object.keys(value).length === 2 &&
    (stage === "identity" ||
      stage === "role" ||
      stage === "execution" ||
      stage === "model_restore" ||
      stage === "delivery" ||
      stage === "publication") &&
    typeof message === "string" &&
    message.trim().length > 0 &&
    Buffer.byteLength(message) <= 1024 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(message)
  );
}

function validHistoricalCoordinatorStartIntent(
  value: unknown,
): value is HistoricalCoordinatorStartIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length >= 7 &&
    Object.keys(record).length <= 15 &&
    Object.keys(record).every((key) =>
      [
        "version",
        "sessionId",
        "canonicalRepoKey",
        "checkoutPath",
        "workspaceId",
        "paneId",
        "tabId",
        "createdAt",
        "role",
        "leadMode",
        "definition",
        "admission",
        "recoverySessionFile",
        "assignmentRepoKey",
        "branch",
      ].includes(key),
    ) &&
    record.version === 1 &&
    validSession(record.sessionId) &&
    ((record.role === "lead" && record.canonicalRepoKey === undefined) ||
      ((record.role === undefined || record.role === "manager") &&
        validCanonicalRepoKey(record.canonicalRepoKey)) ||
      (record.role === "assigned-lead" &&
        validCanonicalRepoKey(record.canonicalRepoKey) &&
        validNativeIdentity(record.assignmentRepoKey) &&
        validNativeIdentity(record.branch))) &&
    validCanonicalRepoKey(record.checkoutPath) &&
    validNativeIdentity(record.workspaceId) &&
    validNativeIdentity(record.paneId) &&
    (record.tabId === undefined || validNativeIdentity(record.tabId)) &&
    ((record.role !== "lead" && record.role !== "assigned-lead") ||
      validNativeIdentity(record.tabId)) &&
    (record.role === undefined ||
      record.role === "manager" ||
      record.role === "lead" ||
      record.role === "assigned-lead") &&
    (record.role === "assigned-lead" ||
      (record.assignmentRepoKey === undefined && record.branch === undefined)) &&
    (record.leadMode === undefined ||
      record.leadMode === "flexible" ||
      record.leadMode === "orchestrate") &&
    typeof record.createdAt === "number" &&
    Number.isSafeInteger(record.createdAt) &&
    record.createdAt >= 0 &&
    (record.definition === undefined || isDefinitionName(record.definition)) &&
    (record.admission === undefined || isProcessLockClaim(record.admission)) &&
    (record.recoverySessionFile === undefined ||
      (record.role === "manager" &&
        validCanonicalRepoKey(record.recoverySessionFile) &&
        validNativeIdentity(record.tabId) &&
        isProcessLockClaim(record.admission)))
  );
}

function validCoordinatorStartAttempt(value: unknown): value is CoordinatorStartAttempt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { version, launchId, sessionFile, terminalId, core, phase, failure, ...identity } =
    value as Record<string, unknown>;
  return (
    version === 2 &&
    validLaunchId(launchId) &&
    launchId !== identity.sessionId &&
    validCanonicalRepoKey(sessionFile) &&
    (core === undefined
      ? validNativeIdentity(terminalId) &&
        validNativeIdentity(identity.workspaceId) &&
        validNativeIdentity(identity.paneId) &&
        validNativeIdentity(identity.tabId)
      : terminalId === undefined &&
        identity.workspaceId === undefined &&
        identity.paneId === undefined &&
        identity.tabId === undefined &&
        (identity.role === "lead"
          ? (core as { ordinaryRestore?: unknown }).ordinaryRestore !== undefined &&
            identity.definition === undefined &&
            identity.leadMode === undefined
          : (core as { ordinaryRestore?: unknown }).ordinaryRestore === undefined &&
            isDefinitionName(identity.definition)) &&
        identity.recoverySessionFile === undefined &&
        validCoreCoordinatorIdentity(core, phase, identity, sessionFile)) &&
    ((phase === "failed" && validCoordinatorStartupFailure(failure)) ||
      ((phase === "pending" || phase === "claimed") && !Object.hasOwn(value, "failure"))) &&
    Object.keys(identity).every((key) =>
      [
        "sessionId",
        "canonicalRepoKey",
        "checkoutPath",
        "workspaceId",
        "paneId",
        "tabId",
        "createdAt",
        "role",
        "leadMode",
        "definition",
        "admission",
        "recoverySessionFile",
        "assignmentRepoKey",
        "branch",
      ].includes(key),
    ) &&
    validSession(identity.sessionId) &&
    ((identity.role === "lead" && identity.canonicalRepoKey === undefined) ||
      (identity.role === "manager" && validCanonicalRepoKey(identity.canonicalRepoKey)) ||
      (identity.role === "assigned-lead" &&
        validCanonicalRepoKey(identity.canonicalRepoKey) &&
        validNativeIdentity(identity.assignmentRepoKey) &&
        validNativeIdentity(identity.branch))) &&
    (identity.role === "assigned-lead" ||
      (identity.assignmentRepoKey === undefined && identity.branch === undefined)) &&
    validCanonicalRepoKey(identity.checkoutPath) &&
    (identity.leadMode === undefined ||
      identity.leadMode === "flexible" ||
      identity.leadMode === "orchestrate") &&
    typeof identity.createdAt === "number" &&
    Number.isSafeInteger(identity.createdAt) &&
    identity.createdAt >= 0 &&
    (identity.definition === undefined || isDefinitionName(identity.definition)) &&
    isProcessLockClaim(identity.admission) &&
    (identity.recoverySessionFile === undefined ||
      (identity.role === "manager" && identity.recoverySessionFile === sessionFile))
  );
}

function validCoreCoordinatorIdentity(
  value: unknown,
  phase: unknown,
  identity: Record<string, unknown>,
  sessionFile: unknown,
): boolean {
  if (!value || typeof value !== "object") return false;
  const { owner, leaseId, execution, ordinaryRestore } = value as Record<string, unknown>;
  return (
    Object.keys(value).every((key) =>
      ["owner", "leaseId", "execution", "ordinaryRestore"].includes(key),
    ) &&
    validCoreSessionProof(owner) &&
    validNativeIdentity(leaseId) &&
    (ordinaryRestore === undefined ||
      (validCoreSessionProof(ordinaryRestore) &&
        isDeepStrictEqual(ordinaryRestore.server, owner.server) &&
        ordinaryRestore.session.id === identity.sessionId &&
        ordinaryRestore.session.path === sessionFile &&
        ordinaryRestore.process.cwd === identity.checkoutPath &&
        ordinaryRestore.process.address !== owner.process.address)) &&
    owner.session.id !== identity.sessionId &&
    owner.session.path !== sessionFile &&
    isProcessLockClaim(identity.admission) &&
    owner.process.pid === identity.admission.pid &&
    (ordinaryRestore === undefined || leaseId === identity.admission.id) &&
    (execution === undefined
      ? phase !== "claimed"
      : phase !== "pending" &&
        validCoreSessionProof(execution) &&
        isDeepStrictEqual(execution.server, owner.server) &&
        execution.session.id === identity.sessionId &&
        execution.session.path === sessionFile &&
        execution.process.cwd === identity.checkoutPath &&
        execution.process.address !== owner.process.address &&
        (!ordinaryRestore || execution.process.address !== ordinaryRestore.process.address))
  );
}

function validCoordinatorStartupRecord(value: unknown): value is CoordinatorStartupRecord {
  return validCoordinatorStartAttempt(value) || validHistoricalCoordinatorStartIntent(value);
}

function readCoordinatorStartupRecordAtPath(
  runtime: SupervisionRuntime,
  path: string,
  sessionId?: string,
): CoordinatorStartupRecord | undefined {
  let value: unknown;
  try {
    value = readManagerLifecycleRecord(path);
  } catch (cause) {
    const reason =
      cause instanceof UnsafeManagerLifecycleRecordError ||
      (cause as NodeJS.ErrnoException | undefined)?.code === "ELOOP"
        ? "unsafe_record"
        : cause instanceof SyntaxError
          ? "invalid"
          : "unreadable";
    throw new CoordinatorStartupRecordError(
      reason,
      "Unable to read unresolved Coordinator startup record",
      { cause },
    );
  }
  if (value === undefined) return undefined;
  if (validCoordinatorStartupRecord(value)) {
    if (
      coordinatorStartAttemptPath(runtime, value.sessionId) === path &&
      (sessionId === undefined || value.sessionId === sessionId)
    )
      return value;
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    const { version } = value as Record<string, unknown>;
    if (Number.isSafeInteger(version) && version !== 1 && version !== 2)
      throw new CoordinatorStartupRecordError(
        "unsupported_version",
        "Incompatible unresolved Coordinator startup record version",
      );
  }
  throw new CoordinatorStartupRecordError(
    "invalid",
    "Incompatible or invalid unresolved Coordinator startup attempt",
  );
}

/** Evidence only; undefined means absent. Untrusted observations throw. */
export function readCoordinatorStartupRecord(
  runtime: SupervisionRuntime,
  sessionId: string,
): CoordinatorStartupRecord | undefined {
  const path = coordinatorStartAttemptPath(runtime, sessionId);
  if (!coordinatorStartupDirectoryExists(dirname(path))) return undefined;
  return readCoordinatorStartupRecordAtPath(runtime, path, sessionId);
}

/** Launch authorization never accepts historical records. */
export function readCoordinatorStartAttempt(
  runtime: SupervisionRuntime,
  sessionId: string,
): CoordinatorStartAttempt | undefined {
  const record = readCoordinatorStartupRecord(runtime, sessionId);
  if (record?.version === 1) throw new Error("Incompatible historical Coordinator startup record");
  return record;
}

type PendingCoordinatorStartAttempt = Extract<CoordinatorStartAttempt, { phase: "pending" }>;
type ClaimedCoordinatorStartAttempt = Extract<CoordinatorStartAttempt, { phase: "claimed" }>;
type FailedCoordinatorStartAttempt = Extract<CoordinatorStartAttempt, { phase: "failed" }>;

function sameCoordinatorStartupRecord(
  current: CoordinatorStartupRecord,
  expected: CoordinatorStartupRecord,
): boolean {
  return (
    current.version === expected.version &&
    validCoordinatorStartupRecord(expected) &&
    isDeepStrictEqual(
      current,
      Object.fromEntries(Object.entries(expected).filter(([, value]) => value !== undefined)),
    )
  );
}

function coordinatorStartAttemptIsFresh(attempt: CoordinatorStartAttempt): boolean {
  const age = Date.now() - attempt.createdAt;
  return age >= 0 && age <= COORDINATOR_START_ATTEMPT_TTL_MS;
}

function coordinatorStartAdmissionIsCurrent(attempt: CoordinatorStartAttempt): boolean {
  try {
    const server = attempt.core?.owner.server;
    return coordinatorAdmissionClaimIsCurrent(
      attempt.admission,
      undefined,
      server && {
        backend: "core",
        endpoint: server.endpoint,
        serverId: server.id,
      },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    )
      return false;
    throw error;
  }
}

/** A lone pending record is not authorization without its live launcher admission. */
export function getPendingCoordinatorStartAttempt(
  runtime: SupervisionRuntime,
  sessionId: string,
): PendingCoordinatorStartAttempt | undefined {
  const attempt = readCoordinatorStartAttempt(runtime, sessionId);
  if (
    attempt?.phase === "pending" &&
    coordinatorStartAttemptIsFresh(attempt) &&
    coordinatorStartAdmissionIsCurrent(attempt)
  )
    return attempt;
  return undefined;
}

export function writeCoordinatorStartAttempt(
  runtime: SupervisionRuntime,
  attempt: PendingCoordinatorStartAttempt,
): void {
  if (!validCoordinatorStartAttempt(attempt) || attempt.phase !== "pending")
    throw new Error("Invalid pending Coordinator startup attempt");
  const path = coordinatorStartAttemptPath(runtime, attempt.sessionId);
  withManagerLifecycleLock(path, () => {
    if (lstatSync(path, { throwIfNoEntry: false }))
      throw new Error("Unresolved Coordinator startup attempt already exists for this session");
    if (!coordinatorStartAttemptIsFresh(attempt))
      throw new Error("Coordinator startup attempt is expired or has an invalid timestamp");
    publishManagerLifecycleRecord(path, attempt);
  });
}

/** The caller must independently match the child's actual launch ID, session and placement. */
export function claimCoordinatorStartAttempt(
  runtime: SupervisionRuntime,
  expected: PendingCoordinatorStartAttempt,
  execution?: CoreSessionProof,
): ClaimedCoordinatorStartAttempt {
  const path = coordinatorStartAttemptPath(runtime, expected.sessionId);
  return withManagerLifecycleLock(path, () => {
    const current = readCoordinatorStartAttempt(runtime, expected.sessionId);
    if (current?.phase !== "pending" || !sameCoordinatorStartupRecord(current, expected))
      throw new Error("Coordinator startup attempt changed before claim");
    // Observe (do not acquire) the launcher-held admission lock.
    if (!coordinatorStartAttemptIsFresh(current) || !coordinatorStartAdmissionIsCurrent(current))
      throw new Error("Coordinator startup attempt no longer has current admission");
    const claimed =
      current.core && execution
        ? { ...current, core: { ...current.core, execution }, phase: "claimed" as const }
        : { ...current, phase: "claimed" as const };
    if ((!current.core && execution) || !validCoordinatorStartAttempt(claimed))
      throw new Error("Coordinator startup claim lacks matching native execution evidence");
    publishManagerLifecycleRecord(path, claimed);
    return claimed;
  });
}

/** Requires verified launch identity and placement even when initialization failed before claim. */
export function reportCoordinatorStartupFailure(
  runtime: SupervisionRuntime,
  expected: PendingCoordinatorStartAttempt | ClaimedCoordinatorStartAttempt,
  failure: CoordinatorStartupFailure,
): FailedCoordinatorStartAttempt {
  if (!validCoordinatorStartupFailure(failure))
    throw new Error("Invalid Coordinator startup failure diagnostic");
  const path = coordinatorStartAttemptPath(runtime, expected.sessionId);
  return withManagerLifecycleLock(path, () => {
    const current = readCoordinatorStartAttempt(runtime, expected.sessionId);
    if (!current || current.phase === "failed" || !sameCoordinatorStartupRecord(current, expected))
      throw new Error("Coordinator startup attempt changed before failure publication");
    const failed = { ...current, phase: "failed" as const, failure };
    publishManagerLifecycleRecord(path, failed);
    return failed;
  });
}

/** Settlement is authorized by the caller's verification, not by expiry or failure alone. */
export function settleCoordinatorStartupRecord(
  runtime: SupervisionRuntime,
  expected: CoordinatorStartupRecord,
): boolean {
  const path = coordinatorStartAttemptPath(runtime, expected.sessionId);
  return withManagerLifecycleLock(path, () => {
    const current = readCoordinatorStartupRecord(runtime, expected.sessionId);
    if (!current) return false;
    if (!sameCoordinatorStartupRecord(current, expected))
      throw new Error("Coordinator startup record changed before settlement");
    unlinkManagerLifecycleRecord(path);
    return true;
  });
}

export function settleCoordinatorStartAttempt(
  runtime: SupervisionRuntime,
  expected: CoordinatorStartAttempt,
): boolean {
  return settleCoordinatorStartupRecord(runtime, expected);
}

// Existing argv-bearing records can still reserve authority; only the narrow proof may be written.
export const ORDINARY_CORE_EXECUTION_ENTRY = "pi-herdsman-ordinary-core-execution";

export function readOrdinaryCoreExecution(
  entries: readonly unknown[],
  sessionId: string,
): CoreSessionProof | undefined {
  let proof: CoreSessionProof | undefined;
  for (const candidate of entries as readonly any[]) {
    if (candidate?.type !== "custom" || candidate.customType !== ORDINARY_CORE_EXECUTION_ENTRY)
      continue;
    if (!validCoreSessionProof(candidate.data) || candidate.data.session.id !== sessionId)
      throw new Error("Invalid saved ordinary Core execution proof");
    proof = candidate.data;
  }
  return proof;
}

function validCoreSessionProof(value: unknown, readExisting = false): value is CoreSessionProof {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  if (Object.keys(binding).sort().join() !== "process,server,session") return false;
  const server = binding.server as Record<string, unknown> | null;
  const process = binding.process as Record<string, unknown> | null;
  const session = binding.session as Record<string, unknown> | null;
  return (
    !!server &&
    !!process &&
    !!session &&
    Object.keys(server).sort().join() === "birth,endpoint,id,peer,pid,socket" &&
    typeof server.endpoint === "string" &&
    isAbsolute(server.endpoint) &&
    typeof server.id === "string" &&
    /^[a-f0-9]{32}$/.test(server.id) &&
    validNativeIdentity(server.socket) &&
    Number.isSafeInteger(server.pid) &&
    (server.pid as number) > 0 &&
    validNativeIdentity(server.birth) &&
    validNativeIdentity(server.peer) &&
    (Object.keys(process).sort().join() === "address,birth,created,cwd,pid" ||
      (readExisting &&
        Object.keys(process).sort().join() === "address,argv,birth,created,cwd,pid" &&
        Array.isArray(process.argv) &&
        process.argv.every((arg) => typeof arg === "string"))) &&
    validNativeIdentity(process.address) &&
    Number.isSafeInteger(process.created) &&
    (process.created as number) >= 0 &&
    Number.isSafeInteger(process.pid) &&
    (process.pid as number) > 0 &&
    validNativeIdentity(process.birth) &&
    typeof process.cwd === "string" &&
    isAbsolute(process.cwd) &&
    Object.keys(session).sort().join() === "id,path" &&
    validSession(session.id) &&
    typeof session.path === "string" &&
    isAbsolute(session.path)
  );
}

function validManagerDescriptor(value: unknown): value is ManagerDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const common = [
    "version",
    "leaseId",
    "claim",
    "piSessionId",
    "repoKey",
    "canonicalRepoKey",
    "socketKey",
    "profileKey",
    "createdAt",
  ];
  const herdrTuiFields = ["paneId", "tabId", "workspaceId"];
  const core = Object.hasOwn(r, "nativeIdentity");
  const keys = [...common, ...(core ? ["nativeIdentity"] : herdrTuiFields)];
  return (
    Object.keys(r).every(
      (key) =>
        keys.includes(key) ||
        key === "piSessionFile" ||
        key === "build" ||
        key === "messagingProtocol",
    ) &&
    keys.every((key) => Object.hasOwn(r, key)) &&
    r.version === 1 &&
    (r.build === undefined || isRuntimeBuild(r.build)) &&
    (r.messagingProtocol === undefined || isMessagingProtocol(r.messagingProtocol)) &&
    UUID.test(String(r.leaseId)) &&
    isProcessLockClaim(r.claim) &&
    validSession(r.piSessionId) &&
    (r.piSessionFile === undefined ||
      (typeof r.piSessionFile === "string" && r.piSessionFile.length > 0)) &&
    (core
      ? !!r.nativeIdentity &&
        typeof r.nativeIdentity === "object" &&
        !Array.isArray(r.nativeIdentity) &&
        Object.keys(r.nativeIdentity).sort().join() === "backend,binding" &&
        (r.nativeIdentity as Record<string, unknown>).backend === "core" &&
        validCoreSessionProof((r.nativeIdentity as Record<string, unknown>).binding, true) &&
        (r.nativeIdentity as { binding: CoreSessionProof }).binding.session.id === r.piSessionId &&
        (r.nativeIdentity as { binding: CoreSessionProof }).binding.session.path === r.piSessionFile
      : validNativeIdentity(r.paneId) &&
        validNativeIdentity(r.tabId) &&
        validNativeIdentity(r.workspaceId)) &&
    validNativeIdentity(r.repoKey) &&
    validCanonicalRepoKey(r.canonicalRepoKey) &&
    validNativeIdentity(r.socketKey) &&
    typeof r.profileKey === "string" &&
    /^[0-9a-f]{64}$/.test(r.profileKey) &&
    Number.isInteger(r.createdAt) &&
    (r.createdAt as number) >= 0
  );
}

export function sameManagerDescriptor(
  actual: ManagerDescriptor,
  expected: ManagerDescriptor,
): boolean {
  return (
    actual.version === expected.version &&
    actual.leaseId === expected.leaseId &&
    sameRuntimeBuildEvidence(actual.build, expected.build) &&
    actual.messagingProtocol === expected.messagingProtocol &&
    actual.claim.pid === expected.claim.pid &&
    actual.claim.id === expected.claim.id &&
    actual.piSessionId === expected.piSessionId &&
    actual.piSessionFile === expected.piSessionFile &&
    ("nativeIdentity" in actual
      ? "nativeIdentity" in expected &&
        isDeepStrictEqual(actual.nativeIdentity, expected.nativeIdentity)
      : !("nativeIdentity" in expected) &&
        actual.paneId === expected.paneId &&
        actual.tabId === expected.tabId &&
        actual.workspaceId === expected.workspaceId) &&
    actual.socketKey === expected.socketKey &&
    actual.profileKey === expected.profileKey &&
    actual.repoKey === expected.repoKey &&
    actual.canonicalRepoKey === expected.canonicalRepoKey &&
    actual.createdAt === expected.createdAt
  );
}

/** Strict by default. Startup readiness may observe a valid live lock during
 * descriptor publication, but must independently verify the claim's process. */
export function readManagerDescriptorStatus(
  runtime: SupervisionRuntime,
  canonicalRepoKey: string,
  onPendingPublication?: (claim: ProcessLockClaim) => void,
): ManagerDescriptorStatus | undefined {
  return readManagerDescriptorAtPath(
    managerDescriptorPath(canonicalRepoKey),
    runtime,
    canonicalRepoKey,
    onPendingPublication,
  );
}

function managerConflictMessage(
  descriptor: ManagerDescriptor,
  reason: "profile" | "runtime",
): string {
  const field = (value: string) =>
    JSON.stringify(value)
      .slice(1, -1)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
        character
          .split("")
          .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
      );
  const herdr = isHerdrManagerDescriptor(descriptor);
  const where =
    reason === "profile"
      ? "in another Pi profile"
      : herdr
        ? "on another Herdr socket"
        : "on another terminal runtime";
  const location = herdr
    ? `Workspace: ${field(descriptor.workspaceId)} | Tab: ${field(descriptor.tabId)} | Pane: ${field(descriptor.paneId)}`
    : `Herdr Core address: ${field(descriptor.nativeIdentity.binding.process.address)}`;
  const created =
    new Date(descriptor.createdAt).toJSON() ?? `${descriptor.createdAt} ms since epoch`;
  const build = descriptor.build ? ` | Herdsman: ${field(descriptor.build.version)}` : "";
  const target = herdr ? "that Manager on its Herdr socket" : "that Pi session";
  return [
    `This repository already has an active Manager ${where}.`,
    `${location} | Lease PID: ${descriptor.claim.pid} | Pi session: ${field(descriptor.piSessionId)}`,
    `Descriptor created: ${created}${build}`,
    `Return to ${target} or run /manager-leave there before retrying.`,
  ].join("\n");
}

function readManagerDescriptorAtPath(
  path: string,
  runtime: SupervisionRuntime,
  canonicalRepoKey: string,
  onPendingPublication?: (claim: ProcessLockClaim) => void,
): ManagerDescriptorStatus | undefined {
  const lockPath = `${path}.lock`;
  let content: string;
  try {
    inspectManagerAuthorityRecord(path, CHIEF_DESCRIPTOR_MAX_BYTES, false);
    content = readFileSync(path, "utf8");
  } catch (error) {
    const failure = new Error("Unable to verify Manager descriptor", { cause: error });
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      let live: boolean;
      try {
        const status = readManagerLockStatus(lockPath);
        if (!status) return undefined;
        live = status.live;
        if (onPendingPublication && live) {
          onPendingPublication(status.claim);
          return undefined;
        }
      } catch (lockError) {
        throw new Error("Unable to verify Manager descriptor", {
          cause: lockError,
        });
      }
      if (live) throw Object.assign(failure, { reason: "manager-descriptor-missing-live-lease" });
    }
    throw failure;
  }
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(content);
  } catch (error) {
    throw new Error("Unable to verify Manager descriptor", { cause: error });
  }
  if (!validManagerDescriptor(descriptor) || descriptor.canonicalRepoKey !== canonicalRepoKey)
    throw new Error("Unable to verify Manager descriptor");
  let status: ReturnType<typeof readManagerLockStatus>;
  try {
    status = readManagerLockStatus(lockPath);
  } catch (error) {
    throw new Error("Unable to verify Manager descriptor", { cause: error });
  }
  if (!status)
    throw Object.assign(
      new Error("Unable to verify Manager descriptor", {
        cause: new Error("Manager supervision lease is missing"),
      }),
      { reason: "manager-descriptor-present-lease-missing" },
    );
  if (status.claim.pid !== descriptor.claim.pid || status.claim.id !== descriptor.claim.id) {
    if (onPendingPublication && status.live) {
      onPendingPublication(status.claim);
      return undefined;
    }
    throw new Error("Manager process-lock generation changed");
  }
  if (descriptor.profileKey !== runtime.managerProfileKey) {
    if (status.live) throw new Error(managerConflictMessage(descriptor, "profile"));
    return undefined;
  }
  if (descriptor.socketKey !== basename(runtime.root)) {
    if (status.live) throw new Error(managerConflictMessage(descriptor, "runtime"));
    return undefined;
  }
  return { descriptor, live: status.live };
}

export function readManagerDescriptor(
  runtime: SupervisionRuntime,
  canonicalRepoKey: string,
): ManagerDescriptor | undefined {
  const status = readManagerDescriptorStatus(runtime, canonicalRepoKey);
  if (!status) return undefined;
  if (!status.live) throw new Error("Unable to verify Manager supervision lease");
  return status.descriptor;
}

function managerDescriptorEntries(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((entry) => /^[0-9a-f]{64}\.json$/.test(entry))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function readAccountManagerDescriptor(directory: string, entry: string): ManagerDescriptor {
  const path = join(directory, entry);
  inspectManagerAuthorityRecord(path, CHIEF_DESCRIPTOR_MAX_BYTES, false);
  const candidate: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    !validManagerDescriptor(candidate) ||
    managerIdentityPath(directory, candidate.canonicalRepoKey) !== path
  )
    throw new Error("Invalid Manager descriptor");
  return candidate;
}

// A descriptor can exclude an ordinary session, never confer Manager authority here.
export function hasAccountManagerSession(id: string, path: string): boolean {
  const directory = managerAuthorityDirectory();
  return managerDescriptorEntries(directory).some((entry) => {
    const descriptor = readAccountManagerDescriptor(directory, entry);
    return descriptor.piSessionId === id || descriptor.piSessionFile === path;
  });
}

export function listManagerDescriptors(
  runtime = supervisionRuntime(),
  strict = false,
): ManagerDescriptor[] {
  const directory = managerAuthorityDirectory();
  return managerDescriptorEntries(directory).flatMap((entry) => {
    try {
      const path = join(directory, entry);
      const candidate = readAccountManagerDescriptor(directory, entry);
      if (
        candidate.profileKey !== runtime.managerProfileKey ||
        candidate.socketKey !== basename(runtime.root)
      )
        return [];
      const status = readManagerDescriptorAtPath(path, runtime, candidate.canonicalRepoKey);
      return status?.live ? [status.descriptor] : [];
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  });
}

/** Current topology evidence from the owner endpoint (same socket), when available. */
export type LeadTopologyEvidence =
  | Readonly<{ kind: "non_git" }>
  | Readonly<{ kind: "git"; repoKey: string; primaryWorkspaceId: string }>;

export type LeadIndependence = Readonly<
  | {
      kind: "independent";
      topology: "non_git" | "primary";
      sessionId: string;
      instanceId: string;
      socket: string;
      workspaceId: string;
      group: PeerGroup | null;
      workspaceScope: string;
    }
  | { kind: "supervised"; sessionId: string; reason: "assigned" | "manager_descriptor" }
  | { kind: "ineligible"; sessionId: string; reason: "not_lead" | "managed" | "linked_worktree" }
  | { kind: "unknown"; sessionId: string; reason: string }
>;

type ManagerAbsence =
  | { kind: "absent" }
  | { kind: "supervised" }
  | { kind: "unknown"; reason: string };

/**
 * Every authority record that could govern the Herdr repoKey, by either key
 * form. The Herdr repoKey and a descriptor's canonical repo key are usually
 * the same directory, but a descriptor may record a distinct canonical form;
 * absence must therefore be proven against descriptors found by scan, not
 * only against the path derived from the repoKey. Any unreadable record
 * throws and the caller fails closed.
 */
function managerDescriptorCandidates(repoKey: string): ManagerDescriptor[] {
  const directory = managerAuthorityDirectory();
  return managerDescriptorEntries(directory)
    .map((entry) => readAccountManagerDescriptor(directory, entry))
    .filter((candidate) => candidate.repoKey === repoKey || candidate.canonicalRepoKey === repoKey);
}

function applicableManagerAbsence(repoKey: string, runtime: SupervisionRuntime): ManagerAbsence {
  let pending = false;
  try {
    const canonicals = new Set<string>();
    if (validCanonicalRepoKey(repoKey)) canonicals.add(repoKey);
    for (const candidate of managerDescriptorCandidates(repoKey))
      canonicals.add(candidate.canonicalRepoKey);
    for (const canonicalRepoKey of canonicals) {
      const path = managerDescriptorPath(canonicalRepoKey);
      if (lstatSync(path + ".unsettled", { throwIfNoEntry: false }))
        return { kind: "unknown", reason: "manager_launch_unsettled" };
      if (readManagerLockStatus(path + ".startup.lock")?.live)
        return { kind: "unknown", reason: "manager_startup_pending" };
      pending = false;
      const status = readManagerDescriptorStatus(runtime, canonicalRepoKey, () => {
        pending = true;
      });
      if (pending) return { kind: "unknown", reason: "manager_publication_pending" };
      if (status?.live) return { kind: "supervised" };
    }
    return { kind: "absent" };
  } catch {
    return {
      kind: "unknown",
      reason: pending ? "manager_publication_pending" : "manager_descriptor_unverifiable",
    };
  }
}

type BoundManagerDescriptor =
  | { kind: "bound"; descriptor: ManagerDescriptor }
  | { kind: "unknown"; reason: string };

/**
 * The one live Manager descriptor bound to this exact presence generation:
 * same session, same repository (either key form), same Herdr placement (or
 * Core session file), same runtime profile/socket enforced by the strict
 * status read, and compatible build evidence. Presence alone never proves
 * Manager authority; every bridge, probe, and local caller reaches the same
 * owner check through resolveActiveManagerPresence.
 */
function boundLiveManagerDescriptor(
  presence: CoordinatorPresence,
  group: PeerGroup,
  runtime: SupervisionRuntime,
): BoundManagerDescriptor {
  let pending = false;
  try {
    const bound: ManagerDescriptor[] = [];
    for (const candidate of managerDescriptorCandidates(group.repoKey)) {
      if (candidate.piSessionId !== presence.piSessionId) continue;
      const path = managerDescriptorPath(candidate.canonicalRepoKey);
      if (lstatSync(path + ".unsettled", { throwIfNoEntry: false }))
        return { kind: "unknown", reason: "manager_launch_unsettled" };
      if (readManagerLockStatus(path + ".startup.lock")?.live)
        return { kind: "unknown", reason: "manager_startup_pending" };
      pending = false;
      const status = readManagerDescriptorStatus(runtime, candidate.canonicalRepoKey, () => {
        pending = true;
      });
      if (pending) return { kind: "unknown", reason: "manager_publication_pending" };
      if (!status?.live) continue;
      const descriptor = status.descriptor;
      if ("nativeIdentity" in descriptor) {
        if (
          descriptor.piSessionFile !== undefined &&
          presence.expectedSessionPath !== undefined &&
          descriptor.piSessionFile !== presence.expectedSessionPath
        )
          continue;
      } else if (
        descriptor.paneId !== presence.paneId ||
        descriptor.tabId !== presence.tabId ||
        descriptor.workspaceId !== presence.workspaceId
      )
        continue;
      if (
        descriptor.build &&
        presence.build &&
        (!sameRuntimeBuildEvidence(descriptor.build, presence.build) ||
          (presence.messagingProtocol !== undefined
            ? descriptor.messagingProtocol !== presence.messagingProtocol
            : descriptor.messagingProtocol !== undefined &&
              descriptor.messagingProtocol !== MESSAGING_PROTOCOL))
      )
        continue;
      bound.push(descriptor);
    }
    if (bound.length === 1) return { kind: "bound", descriptor: bound[0]! };
    return {
      kind: "unknown",
      reason:
        bound.length > 1 ? "manager_descriptor_ambiguous" : "manager_descriptor_absent_or_unbound",
    };
  } catch {
    return {
      kind: "unknown",
      reason: pending ? "manager_publication_pending" : "manager_descriptor_unverifiable",
    };
  }
}

function topologyConflict(presence: CoordinatorPresence, topology: LeadTopologyEvidence): boolean {
  const group = presence.group;
  if (group === undefined) return false;
  if (topology.kind === "non_git") return group !== null;
  if (group === null) return true;
  return (
    group.repoKey !== topology.repoKey || group.primaryWorkspaceId !== topology.primaryWorkspaceId
  );
}

/**
 * Owner-side independence facts for one exact Lead generation. Callers supply
 * the strict global assignment snapshot for the Lead endpoint; this resolver
 * never reads a caller Manager lease and performs no network I/O, so it is
 * safe inside the project assignment authority lock. Topology comes from
 * caller-supplied current evidence when present, otherwise from the
 * generation-bound presence group: an object means a Git worktree group
 * (primary only when workspaceId equals primaryWorkspaceId), null means the
 * published enrichment explicitly observed not_git_worktree, and absent
 * means enrichment failed and independence cannot be established. For Git Leads,
 * absence of an applicable Manager is proven only by a strict descriptor
 * read in the Lead runtime with no pending publication, startup lock, or
 * unsettled launch; every other outcome withholds independence.
 */
export function resolveLeadIndependence(
  presence: CoordinatorPresence,
  assignments: Map<string, GlobalProjectAssignment[]>,
  options?: { topology?: LeadTopologyEvidence; runtime?: SupervisionRuntime },
): LeadIndependence {
  const sessionId = presence.piSessionId;
  if (presence.role !== "lead") return { kind: "ineligible", sessionId, reason: "not_lead" };
  if (presence.sessionKind !== "ordinary")
    return { kind: "ineligible", sessionId, reason: "managed" };
  if ((assignments.get(sessionId)?.length ?? 0) > 0)
    return { kind: "supervised", sessionId, reason: "assigned" };
  let current = false;
  try {
    current = hasCurrentCoordinatorPresence(presence);
  } catch {
    current = false;
  }
  if (!current) return { kind: "unknown", sessionId, reason: "stale_generation_or_state" };
  if (options?.topology && topologyConflict(presence, options.topology))
    return { kind: "unknown", sessionId, reason: "topology_conflict" };
  let topology: "non_git" | "primary";
  let group: PeerGroup | null;
  if (options?.topology) {
    if (options.topology.kind === "non_git") {
      topology = "non_git";
      group = null;
    } else {
      if (
        !validNativeIdentity(options.topology.repoKey) ||
        !validNativeIdentity(options.topology.primaryWorkspaceId)
      )
        return { kind: "unknown", sessionId, reason: "topology_unproven" };
      group = {
        repoKey: options.topology.repoKey,
        primaryWorkspaceId: options.topology.primaryWorkspaceId,
      };
      if (presence.workspaceId !== group.primaryWorkspaceId)
        return { kind: "ineligible", sessionId, reason: "linked_worktree" };
      topology = "primary";
    }
  } else if (presence.group === undefined) {
    return { kind: "unknown", sessionId, reason: "topology_unproven" };
  } else if (presence.group === null) {
    topology = "non_git";
    group = null;
  } else {
    group = presence.group;
    if (presence.workspaceId !== group.primaryWorkspaceId)
      return { kind: "ineligible", sessionId, reason: "linked_worktree" };
    topology = "primary";
  }
  if (topology === "primary") {
    const canonicalRepoKey = group?.repoKey;
    if (!canonicalRepoKey || !validCanonicalRepoKey(canonicalRepoKey))
      return { kind: "unknown", sessionId, reason: "repository_unproven" };
    let runtime = options?.runtime;
    if (!runtime) {
      try {
        runtime = supervisionRuntime(presence.socket);
      } catch {
        return { kind: "unknown", sessionId, reason: "runtime_unproven" };
      }
    }
    const absence = applicableManagerAbsence(canonicalRepoKey, runtime);
    if (absence.kind === "supervised")
      return { kind: "supervised", sessionId, reason: "manager_descriptor" };
    if (absence.kind === "unknown") return { kind: "unknown", sessionId, reason: absence.reason };
  }
  return {
    kind: "independent",
    topology,
    sessionId,
    instanceId: presence.instanceId,
    socket: presence.socket,
    workspaceId: presence.workspaceId,
    group,
    workspaceScope: scopedPeerWorkspace("local:" + presence.socket, presence.workspaceId),
  };
}

export type ActiveManagerPresence = Readonly<
  | {
      kind: "active";
      sessionId: string;
      instanceId: string;
      socket: string;
      workspaceId: string;
      repoKey: string;
      workspaceScope: string;
      descriptor: ManagerDescriptor;
    }
  | { kind: "ineligible"; sessionId: string; reason: "not_manager" | "managed" | "linked_worktree" }
  | { kind: "unknown"; sessionId: string; reason: string }
>;

/**
 * Owner facts for one exact Manager generation: live generation-bound
 * presence and coordination state at the primary Git workspace, plus the
 * strict live Manager descriptor bound to that exact session, repository,
 * placement and runtime. This is the single active-Manager authority check
 * for local callers, the peer bridge accept/finalize paths, and the probe;
 * presence without a bound descriptor is unknown, never active. Local
 * callers that are the Manager itself may additionally compare the returned
 * descriptor with their held lease.
 */
export function resolveActiveManagerPresence(
  presence: CoordinatorPresence,
  options?: {
    topology?: Extract<LeadTopologyEvidence, { kind: "git" }>;
    runtime?: SupervisionRuntime;
  },
): ActiveManagerPresence {
  const sessionId = presence.piSessionId;
  if (presence.role !== "manager") return { kind: "ineligible", sessionId, reason: "not_manager" };
  if (presence.sessionKind !== "ordinary")
    return { kind: "ineligible", sessionId, reason: "managed" };
  let current = false;
  try {
    current = hasCurrentCoordinatorPresence(presence);
  } catch {
    current = false;
  }
  if (!current) return { kind: "unknown", sessionId, reason: "stale_generation_or_state" };
  if (options?.topology && topologyConflict(presence, options.topology))
    return { kind: "unknown", sessionId, reason: "topology_conflict" };
  let group: PeerGroup | null;
  if (options?.topology) {
    if (
      !validNativeIdentity(options.topology.repoKey) ||
      !validNativeIdentity(options.topology.primaryWorkspaceId)
    )
      return { kind: "unknown", sessionId, reason: "topology_unproven" };
    group = {
      repoKey: options.topology.repoKey,
      primaryWorkspaceId: options.topology.primaryWorkspaceId,
    };
  } else if (presence.group === undefined || presence.group === null) {
    return { kind: "unknown", sessionId, reason: "topology_unproven" };
  } else {
    group = presence.group;
  }
  if (presence.workspaceId !== group.primaryWorkspaceId)
    return { kind: "ineligible", sessionId, reason: "linked_worktree" };
  if (!validCanonicalRepoKey(group.repoKey))
    return { kind: "unknown", sessionId, reason: "repository_unproven" };
  let runtime = options?.runtime;
  if (!runtime) {
    try {
      runtime = supervisionRuntime(presence.socket);
    } catch {
      return { kind: "unknown", sessionId, reason: "runtime_unproven" };
    }
  }
  const bound = boundLiveManagerDescriptor(presence, group, runtime);
  if (bound.kind !== "bound") return { kind: "unknown", sessionId, reason: bound.reason };
  return {
    kind: "active",
    sessionId,
    instanceId: presence.instanceId,
    socket: presence.socket,
    workspaceId: presence.workspaceId,
    repoKey: group.repoKey,
    workspaceScope: scopedPeerWorkspace("local:" + presence.socket, presence.workspaceId),
    descriptor: bound.descriptor,
  };
}

export function leadPeerContextFromIndependence(
  independence: LeadIndependence,
): Extract<PeerContext, { role: "lead" }> | undefined {
  if (independence.kind !== "independent") return undefined;
  return {
    role: "lead",
    socket: independence.socket,
    group: independence.group,
    managed: false,
    independentLead: true,
    sessionId: independence.sessionId,
    instanceId: independence.instanceId,
    workspaceScope: independence.workspaceScope,
  };
}

export function managerPeerContextFromPresence(
  evidence: ActiveManagerPresence,
): Extract<PeerContext, { role: "manager" }> | undefined {
  if (evidence.kind !== "active") return undefined;
  return {
    role: "manager",
    activeManager: true,
    sessionId: evidence.sessionId,
    instanceId: evidence.instanceId,
    workspaceScope: evidence.workspaceScope,
  };
}

/**
 * Synchronous mixed-role eligibility for one exact endpoint generation:
 * the owner resolvers above, mapped to an evidence-bearing context.
 * Returns undefined for every non-independent/non-active outcome
 * (definitive ineligibility and uncertainty alike — callers that must
 * distinguish deferral from rejection consult the detailed async context
 * or the resolver kinds themselves). When managerLeaseDescriptor is
 * supplied (the endpoint is the caller's own Manager session), the bound
 * descriptor must be that exact lease. A non-Git topology for a Manager
 * endpoint is a conflict, never provenance.
 */
export function peerEndpointContextSync(
  presence: CoordinatorPresence,
  assignments: Map<string, GlobalProjectAssignment[]>,
  options?: {
    topology?: LeadTopologyEvidence;
    managerLeaseDescriptor?: ManagerDescriptor;
  },
): PeerContext | undefined {
  if ((presence.role ?? "lead") === "lead") {
    return leadPeerContextFromIndependence(
      resolveLeadIndependence(presence, assignments, { topology: options?.topology }),
    );
  }
  if (options?.topology?.kind === "non_git") return undefined;
  const resolved = resolveActiveManagerPresence(presence, {
    topology: options?.topology?.kind === "git" ? options.topology : undefined,
  });
  if (resolved.kind !== "active") return undefined;
  if (
    options?.managerLeaseDescriptor &&
    !sameManagerDescriptor(options.managerLeaseDescriptor, resolved.descriptor)
  )
    return undefined;
  return managerPeerContextFromPresence(resolved);
}

/**
 * The one synchronous mixed-delivery eligibility decision, shared by the
 * async authorization layer and every locked commit/submission recheck.
 * Callers retain their adjacent structural checks (generation authority,
 * assignment-shape consistency, recipient presence equality, uncertainty
 * deferral from the detailed async context); this decides only endpoint
 * eligibility, distinct scoped workspaces, correspondence binding for
 * remote-ordinary senders, and retained-source consistency for offline
 * senders. Same-role deliveries always pass here. correspondenceBound
 * is the caller's peerCorrespondenceBindsDelivery result.
 */
export function peerDeliveryEligibleSync(input: {
  record: Pick<
    ChiefMessageRecord,
    "kind" | "fromSessionId" | "toSessionId" | "peerSource" | "recipientRole"
  >;
  recipient: CoordinatorPresence;
  sender?: CoordinatorPresence;
  assignments: Map<string, GlobalProjectAssignment[]>;
  correspondenceBound: boolean;
  topologies?: {
    lead?: LeadTopologyEvidence;
    managerGit?: Extract<LeadTopologyEvidence, { kind: "git" }>;
  };
  managerLeaseDescriptor?: ManagerDescriptor;
}): boolean {
  const originRole = peerMessageOriginRole(input.record);
  const recipientRole = peerMessageRecipientRole(input.record);
  if (!originRole || !recipientRole) return false;
  if ((input.recipient.role ?? "lead") !== recipientRole) return false;
  if (originRole === recipientRole) return true;
  const leadPresence = originRole === "lead" ? input.sender : input.recipient;
  const managerPresence = originRole === "manager" ? input.sender : input.recipient;
  const leadContext = leadPresence
    ? peerEndpointContextSync(leadPresence, input.assignments, {
        topology: input.topologies?.lead,
      })
    : undefined;
  const managerContext = managerPresence
    ? peerEndpointContextSync(managerPresence, input.assignments, {
        topology: input.topologies?.managerGit,
        managerLeaseDescriptor: input.managerLeaseDescriptor,
      })
    : undefined;
  if (leadPresence && managerPresence)
    return !!leadContext && !!managerContext && canMessagePeer(leadContext, managerContext);
  // One endpoint is offline/absent: the present endpoint must re-verify
  // now, and the retained authorized source must still be consistent.
  if (originRole === "lead") {
    if (!managerContext) return false;
    const source = input.record.peerSource;
    if (!source || source.role !== "lead") return false;
    if ("remoteOrdinary" in source) return input.correspondenceBound;
    if (source.managed) return false;
    if ((input.assignments.get(input.record.fromSessionId)?.length ?? 0) > 0) return false;
    if (
      source.socket === input.recipient.socket &&
      source.group &&
      source.group.primaryWorkspaceId === input.recipient.workspaceId
    )
      return false;
    return true;
  }
  if (!leadContext) return false;
  return input.record.peerSource?.role === "manager";
}
export function claimManagerLease(
  identity: ManagerIdentity,
  runtime = supervisionRuntime(),
): ManagerLease {
  if (
    !identity ||
    !isRuntimeBuild(identity.build) ||
    !validSession(identity.piSessionId) ||
    (identity.piSessionFile !== undefined &&
      (typeof identity.piSessionFile !== "string" || !identity.piSessionFile)) ||
    ("nativeIdentity" in identity
      ? identity.nativeIdentity.backend !== "core" ||
        !validCoreSessionProof(identity.nativeIdentity.binding) ||
        identity.nativeIdentity.binding.session.id !== identity.piSessionId ||
        identity.nativeIdentity.binding.session.path !== identity.piSessionFile
      : !validNativeIdentity(identity.paneId) ||
        !validNativeIdentity(identity.tabId) ||
        !validNativeIdentity(identity.workspaceId)) ||
    !validNativeIdentity(identity.repoKey) ||
    !validCanonicalRepoKey(identity.canonicalRepoKey) ||
    (identity.createdAt !== undefined &&
      (!Number.isInteger(identity.createdAt) || identity.createdAt < 0))
  )
    throw new Error("Invalid Manager identity");
  const { path, authority } = resolveManagerDescriptor(identity.canonicalRepoKey, true);
  const lease = acquireProcessLock(`${path}.lock`, {
    name: "Manager supervision lease",
    verifyIntegrity: true,
  });
  const descriptor: ManagerDescriptor = {
    version: 1,
    build: identity.build,
    messagingProtocol: MESSAGING_PROTOCOL,
    leaseId: randomUUID(),
    claim: lease.claim,
    piSessionId: identity.piSessionId,
    ...(identity.piSessionFile !== undefined ? { piSessionFile: identity.piSessionFile } : {}),
    ...("nativeIdentity" in identity
      ? { nativeIdentity: identity.nativeIdentity }
      : { paneId: identity.paneId, tabId: identity.tabId, workspaceId: identity.workspaceId }),
    socketKey: basename(runtime.root),
    profileKey: runtime.managerProfileKey,
    repoKey: identity.repoKey,
    canonicalRepoKey: identity.canonicalRepoKey,
    createdAt: identity.createdAt ?? Date.now(),
  };
  let released = false;
  const release = () => {
    if (released) return;
    assertCurrentManagerAuthority(authority);
    try {
      const current = readManagerDescriptorAtPath(path, runtime, identity.canonicalRepoKey);
      if (current?.live && sameManagerDescriptor(current.descriptor, descriptor)) {
        unlinkSync(path);
        fsyncDirectory(dirname(path));
      }
    } catch {
      /* A replaced or malformed descriptor is not ours to remove. */
    } finally {
      lease.release();
      released = true;
    }
  };
  try {
    writeDescriptor(path, descriptor);
  } catch (publicationError) {
    try {
      release();
    } catch (releaseError) {
      throw new ManagerLeasePublicationError(publicationError, releaseError, release);
    }
    throw publicationError;
  }
  return { descriptor, runtime, release };
}

export type ProjectAssignment = Readonly<{
  version: 2;
  id: string;
  repoKey: string;
  canonicalRepoKey?: string;
  branch: string;
  text: string;
  definition?: string;
  checkoutPath?: string;
  piSessionFile?: string;
  resultBindings?: ResultBinding[];
  requiredEvidence?: RequiredEvidence[];
  currentEvidenceIds?: string[];
  gitBaselineSha?: string;
}>;

export const PROJECT_ASSIGNMENT_MAX_BYTES = 1024 * 1024;
const PROJECT_ASSIGNMENT_FILE_MAX_BYTES = PROJECT_ASSIGNMENT_MAX_BYTES * 2;

export function projectAssignmentBytes(assignment: ProjectAssignment): number {
  const { checkoutPath: _, piSessionFile: __, ...payload } = assignment;
  return Buffer.byteLength(`${JSON.stringify(payload)}\n`, "utf8");
}

export function projectAssignmentPath(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): string {
  if (!validNativeIdentity(repoKey) || !validNativeIdentity(branch))
    throw new Error("Invalid project assignment identity");
  return join(
    runtime.assignments,
    createHash("sha256").update(repoKey).digest("hex"),
    `${createHash("sha256").update(branch).digest("hex")}.json`,
  );
}

function validProjectAssignment(value: unknown): value is ProjectAssignment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const required = ["version", "id", "repoKey", "branch", "text"];
  const optional = [
    "canonicalRepoKey",
    "definition",
    "checkoutPath",
    "piSessionFile",
    "resultBindings",
    "requiredEvidence",
    "currentEvidenceIds",
    "gitBaselineSha",
  ];
  return (
    required.every((key) => Object.hasOwn(r, key)) &&
    Object.keys(r).every((key) => required.includes(key) || optional.includes(key)) &&
    Object.keys(r).length >= required.length &&
    r.version === 2 &&
    UUID.test(String(r.id)) &&
    validNativeIdentity(r.repoKey) &&
    (r.canonicalRepoKey === undefined || validCanonicalRepoKey(r.canonicalRepoKey)) &&
    validNativeIdentity(r.branch) &&
    typeof r.text === "string" &&
    r.text.length > 0 &&
    (r.definition === undefined ||
      (typeof r.definition === "string" && isAssignedLeadDefinitionName(r.definition))) &&
    (r.gitBaselineSha === undefined ||
      (typeof r.gitBaselineSha === "string" &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(r.gitBaselineSha))) &&
    (r.checkoutPath === undefined ||
      (typeof r.checkoutPath === "string" &&
        isAbsolute(r.checkoutPath) &&
        normalize(r.checkoutPath) === r.checkoutPath &&
        ![...r.checkoutPath].some((character) => character.charCodeAt(0) <= 0x1f))) &&
    (r.piSessionFile === undefined ||
      (typeof r.piSessionFile === "string" && r.piSessionFile.length > 0)) &&
    (r.resultBindings === undefined ||
      (Array.isArray(r.resultBindings) && r.resultBindings.every(isResultBinding))) &&
    (r.requiredEvidence === undefined ||
      (Array.isArray(r.requiredEvidence) &&
        r.requiredEvidence.every(isRequiredEvidence) &&
        r.requiredEvidence.every(
          (evidence) => "result" in evidence || evidence.sourceAssignmentId === r.id,
        ) &&
        new Set(r.requiredEvidence.map((evidence) => evidence.id)).size ===
          r.requiredEvidence.length)) &&
    (r.currentEvidenceIds === undefined ||
      (Array.isArray(r.currentEvidenceIds) &&
        new Set(r.currentEvidenceIds).size === r.currentEvidenceIds.length &&
        r.currentEvidenceIds.every(
          (id) =>
            typeof id === "string" &&
            (r.requiredEvidence as RequiredEvidence[] | undefined)?.some(
              (evidence) => evidence.id === id,
            ),
        )))
  );
}

export function writeProjectAssignment(
  runtime: SupervisionRuntime,
  assignment: ProjectAssignment,
  verifyAuthority?: () => void,
): void {
  withProjectAssignmentLock(() => {
    verifyAuthority?.();
    writeProjectAssignmentUnlocked(runtime, assignment);
  });
}

export function writeProjectAssignmentAfter(
  runtime: SupervisionRuntime,
  expected: ProjectAssignment | undefined,
  assignment: ProjectAssignment,
  signal?: AbortSignal,
  verifyAuthority?: () => void,
  onOccupied?: () => void,
): Promise<void> {
  return withProjectAssignmentAuthorityWait(
    () => {
      verifyAuthority?.();
      const current = readProjectAssignment(runtime, assignment.repoKey, assignment.branch);
      if (expected ? !current || !isDeepStrictEqual(current, expected) : !!current)
        throw new Error(
          expected
            ? "Project assignment changed before required evidence was updated"
            : `Work already exists on ${assignment.branch}; resume it with resume_work.`,
        );
      if (!expected) assertUnclaimedProjectCheckout(assignment);
      writeProjectAssignmentUnlocked(runtime, assignment);
    },
    signal,
    onOccupied,
  );
}

function writeProjectAssignmentUnlocked(
  runtime: SupervisionRuntime,
  assignment: ProjectAssignment,
): void {
  assignment = upgradeProjectAssignmentEvidence(assignment);
  if (!validProjectAssignment(assignment)) throw new Error("Invalid project assignment");
  const content = `${JSON.stringify(assignment)}\n`;
  if (
    projectAssignmentBytes(assignment) > PROJECT_ASSIGNMENT_MAX_BYTES ||
    Buffer.byteLength(content, "utf8") > PROJECT_ASSIGNMENT_FILE_MAX_BYTES
  )
    throw new Error("Project assignment is too large");
  const path = projectAssignmentPath(runtime, assignment.repoKey, assignment.branch);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  chmodSync(runtime.assignments, 0o700);
  chmodSync(directory, 0o700);
  publishRecord(path, content);
}

function upgradeProjectAssignmentEvidence(assignment: ProjectAssignment): ProjectAssignment {
  if (!assignment.requiredEvidence?.length) return assignment;
  const requiredEvidence = assignment.requiredEvidence.map(upgradeAndVerifyRequiredEvidence);
  if (requiredEvidence.every((evidence, index) => evidence === assignment.requiredEvidence![index]))
    return assignment;
  return {
    ...assignment,
    requiredEvidence,
  };
}

/** Persist legacy snapshot refs under the assignment authority lock before a resume advertises them. */
export function migrateProjectAssignmentEvidence(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
  expectedAssignmentId?: string,
): ProjectAssignment | undefined {
  return withProjectAssignmentLock(() => {
    const current = readProjectAssignment(runtime, repoKey, branch);
    if (!current || (expectedAssignmentId && current.id !== expectedAssignmentId)) return undefined;
    const upgraded = upgradeProjectAssignmentEvidence(current);
    if (upgraded !== current) writeProjectAssignmentUnlocked(runtime, upgraded);
    return upgraded;
  });
}

export function migrateProjectAssignmentEvidenceAfter(
  runtime: SupervisionRuntime,
  expected: ProjectAssignment,
  signal?: AbortSignal,
): Promise<ProjectAssignment | undefined> {
  return withProjectAssignmentAuthorityWait(() => {
    const current = readProjectAssignment(runtime, expected.repoKey, expected.branch);
    if (!current || !isDeepStrictEqual(current, expected)) return undefined;
    const upgraded = upgradeProjectAssignmentEvidence(current);
    if (upgraded !== current) writeProjectAssignmentUnlocked(runtime, upgraded);
    return upgraded;
  }, signal);
}

export function readProjectAssignment(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): ProjectAssignment | undefined {
  const path = projectAssignmentPath(runtime, repoKey, branch);
  return readProjectAssignmentFile(path, repoKey, branch);
}

function readProjectAssignmentFile(
  path: string,
  repoKey: string | undefined,
  branch?: string,
  pending = false,
): ProjectAssignment | undefined {
  let value: unknown;
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink()) throw new Error("invalid file");
    if (file.size > PROJECT_ASSIGNMENT_FILE_MAX_BYTES) throw new Error("file is too large");
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    const reason =
      error instanceof SyntaxError
        ? "invalid JSON"
        : error instanceof Error && error.message === "file is too large"
          ? error.message
          : `read failed${safeFilesystemCode(error)}`;
    throw projectAssignmentReadError(path, reason);
  }
  if (!validProjectAssignment(value))
    throw projectAssignmentReadError(path, "invalid assignment schema");
  try {
    for (const evidence of value.requiredEvidence ?? [])
      if (!("result" in evidence) && evidence.ref)
        verifySemanticEvidenceReservation(evidence.id, evidence.ref);
  } catch {
    throw projectAssignmentReadError(path, "invalid evidence identity");
  }
  if (projectAssignmentBytes(value) > PROJECT_ASSIGNMENT_MAX_BYTES)
    throw projectAssignmentReadError(path, "assignment payload is too large");
  if (
    (repoKey !== undefined && value.repoKey !== repoKey) ||
    basename(dirname(path)) !== createHash("sha256").update(value.repoKey).digest("hex") ||
    (branch !== undefined && value.branch !== branch) ||
    basename(path) !==
      `${createHash("sha256").update(value.branch).digest("hex")}${pending ? `.${value.id}` : ""}.json`
  )
    throw projectAssignmentReadError(path, "assignment identity mismatch");
  return value;
}

function safeFilesystemCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : "";
}

function projectAssignmentReadError(path: string, reason: string): Error {
  return new Error(`Unable to read project assignment ${path}: ${reason}`);
}

export function listProjectAssignments(
  runtime: SupervisionRuntime,
  repoKey: string,
): ProjectAssignment[] {
  const directory = dirname(projectAssignmentPath(runtime, repoKey, "lookup"));
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry))
    .map((entry) => {
      const assignment = readProjectAssignmentFile(join(directory, entry), repoKey);
      if (!assignment)
        throw projectAssignmentReadError(join(directory, entry), "file disappeared while listing");
      return assignment;
    })
    .sort((a, b) => a.branch.localeCompare(b.branch));
}

export function findProjectAssignmentBySession(
  runtime: SupervisionRuntime,
  repoKey: string,
  sessionId: string,
): ProjectAssignment[] {
  return listProjectAssignments(runtime, repoKey).filter(
    (assignment) => assignment.id === sessionId,
  );
}

export function removeProjectAssignment(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): void {
  withProjectAssignmentLock(() => removeProjectAssignmentUnlocked(runtime, repoKey, branch));
}

// Caller holds the exact branch lock; the global lock serializes authority writers.
export function retireProjectAssignment(
  runtime: SupervisionRuntime,
  expected: ProjectAssignment,
): boolean {
  return withProjectAssignmentLock(() => {
    for (const directory of [
      herdsmanDataRoot(),
      dirname(dirname(runtime.root)),
      dirname(runtime.root),
      runtime.root,
      runtime.assignments,
      dirname(projectAssignmentPath(runtime, expected.repoKey, expected.branch)),
    ])
      assignmentDirectory(directory);
    const current = readProjectAssignment(runtime, expected.repoKey, expected.branch);
    if (!current || current.id !== expected.id) return false;
    const source = projectAssignmentPath(runtime, current.repoKey, current.branch);
    const destination = pendingRetirementPath(runtime, current);
    const root = join(runtime.root, "retirements");
    for (const directory of [root, dirname(destination)]) {
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      assignmentDirectory(directory);
    }
    if (lstatSync(destination, { throwIfNoEntry: false }))
      throw new Error("Pending retirement already exists");
    renameSync(source, destination);
    // A sync failure is indeterminate durability: never restore authority or retry the move.
    fsyncDirectory(dirname(source));
    fsyncDirectory(dirname(destination));
    fsyncDirectory(root);
    fsyncDirectory(runtime.root);
    return true;
  });
}

function pendingRetirementPath(runtime: SupervisionRuntime, expected: ProjectAssignment): string {
  if (!validProjectAssignment(expected)) throw new Error("Invalid project assignment");
  const active = projectAssignmentPath(runtime, expected.repoKey, expected.branch);
  return join(
    runtime.root,
    "retirements",
    basename(dirname(active)),
    `${basename(active, ".json")}.${expected.id}.json`,
  );
}

export function listPendingRetirements(
  runtime: SupervisionRuntime,
  repoKey: string,
  options: {
    after?: string;
    recordLimit?: number;
    onReadError?: (error: Error) => void;
    onScanned?: (entry: string) => void;
  } = {},
): ProjectAssignment[] {
  const repository = basename(dirname(projectAssignmentPath(runtime, repoKey, "lookup")));
  const root = join(runtime.root, "retirements");
  const directory = join(root, repository);
  let entries: string[];
  try {
    for (const parent of [
      herdsmanDataRoot(),
      dirname(dirname(runtime.root)),
      dirname(runtime.root),
      runtime.root,
      root,
      directory,
    ])
      assignmentDirectory(parent);
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  entries.sort();
  const start = options.after
    ? Math.max(
        0,
        entries.findIndex((entry) => entry > options.after!),
      )
    : 0;
  const ordered = [...entries.slice(start), ...entries.slice(0, start)];
  const records: ProjectAssignment[] = [];
  const recordLimit = Math.min(
    options.recordLimit ?? COORDINATION_INBOX_SCAN_LIMIT,
    COORDINATION_INBOX_SCAN_LIMIT,
  );
  for (const entry of ordered.slice(0, COORDINATION_INBOX_SCAN_LIMIT)) {
    options.onScanned?.(entry);
    const path = join(directory, entry);
    try {
      const record = readProjectAssignmentFile(path, repoKey, undefined, true);
      if (!record) throw projectAssignmentReadError(path, "file disappeared while listing");
      records.push(record);
      if (records.length >= recordLimit) break;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!options.onReadError) throw failure;
      options.onReadError(failure);
    }
  }
  return records.sort((a, b) => a.branch.localeCompare(b.branch) || a.id.localeCompare(b.id));
}

export function removePendingRetirement(
  runtime: SupervisionRuntime,
  expected: ProjectAssignment,
): void {
  withProjectAssignmentLock(() => {
    const path = pendingRetirementPath(runtime, expected);
    const root = join(runtime.root, "retirements");
    for (const directory of [
      herdsmanDataRoot(),
      dirname(dirname(runtime.root)),
      dirname(runtime.root),
      runtime.root,
      root,
      dirname(path),
    ])
      assignmentDirectory(directory);
    const record = readProjectAssignmentFile(path, expected.repoKey, expected.branch, true);
    if (!record) return;
    if (record.id !== expected.id) throw new Error("Pending retirement identity mismatch");
    unlinkSync(path);
    fsyncDirectory(dirname(path));
  });
}

function removeProjectAssignmentUnlocked(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): void {
  const path = projectAssignmentPath(runtime, repoKey, branch);
  try {
    unlinkSync(path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export type GlobalProjectAssignment = Readonly<{
  socketHash: string;
  assignment: ProjectAssignment;
}>;

function assignmentDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`Invalid project assignment authority directory ${path}`);
}

function scanGlobalProjectAssignments(): Map<string, GlobalProjectAssignment[]> {
  const dataRoot = herdsmanDataRoot();
  const runtimeRoot = join(dataRoot, "runtime");
  const root = join(runtimeRoot, "supervision-v2");
  let sockets: import("node:fs").Dirent[];
  try {
    // lstat every authority path component: checking supervision-v2 alone
    // would still follow a symlinked runtime directory.
    assignmentDirectory(dataRoot);
    assignmentDirectory(runtimeRoot);
    assignmentDirectory(root);
    sockets = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  const bySession = new Map<string, GlobalProjectAssignment[]>();
  for (const socket of sockets) {
    if (isIncidentalMetadata(socket)) continue;
    if (!/^[a-f0-9]{64}$/.test(socket.name))
      throw new Error(`Unexpected project assignment socket entry ${socket.name}`);
    if (!socket.isDirectory() || socket.isSymbolicLink())
      throw new Error(`Invalid project assignment socket directory ${socket.name}`);
    const socketRoot = join(root, socket.name);
    assignmentDirectory(socketRoot);
    const assignmentsRoot = join(socketRoot, "assignments");
    let repositories: import("node:fs").Dirent[];
    try {
      assignmentDirectory(assignmentsRoot);
      repositories = readdirSync(assignmentsRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    assignmentDirectory(assignmentsRoot);
    for (const repository of repositories) {
      if (isIncidentalMetadata(repository)) continue;
      if (!/^[a-f0-9]{64}$/.test(repository.name))
        throw new Error(`Unexpected project assignment repository entry ${repository.name}`);
      if (!repository.isDirectory() || repository.isSymbolicLink())
        throw new Error(`Invalid project assignment repository directory ${repository.name}`);
      const directory = join(assignmentsRoot, repository.name);
      assignmentDirectory(directory);
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (isIncidentalMetadata(entry)) continue;
        if (/^[a-f0-9]{64}\.messages$/.test(entry.name)) {
          if (!entry.isDirectory() || entry.isSymbolicLink())
            throw new Error(`Invalid project message directory ${entry.name}`);
          continue;
        }
        if (/^[a-f0-9]{64}\.json\.lock$/.test(entry.name)) {
          if (!entry.isDirectory() || entry.isSymbolicLink())
            throw new Error(`Invalid project assignment lock ${entry.name}`);
          continue;
        }
        // Atomic writer temporaries are not committed authority records.
        if (/^\..+\.[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
          if (!entry.isFile() || entry.isSymbolicLink())
            throw new Error(`Invalid project assignment publication temporary ${entry.name}`);
          continue;
        }
        if (!/^[a-f0-9]{64}\.json$/.test(entry.name))
          throw new Error(`Unexpected project assignment record ${entry.name}`);
        if (!entry.isFile() || entry.isSymbolicLink())
          throw new Error(`Invalid project assignment record ${entry.name}`);
        const path = join(directory, entry.name);
        const assignment = readProjectAssignmentFile(path, undefined, undefined);
        if (
          !assignment ||
          createHash("sha256").update(assignment.repoKey).digest("hex") !== repository.name
        )
          throw projectAssignmentReadError(path, "assignment repository hash mismatch");
        const matches = bySession.get(assignment.id) ?? [];
        matches.push({ socketHash: socket.name, assignment });
        bySession.set(assignment.id, matches);
      }
    }
  }
  return bySession;
}

// Unlike sameDirectory, a failed observation must not prove that two claims are distinct.
function projectDirectoryIdentity(
  path: string | undefined,
  allowAbsent = false,
): string | undefined {
  if (!path || !isAbsolute(path)) throw new Error("Project assignment directory is unavailable");
  let canonical: string;
  try {
    canonical = realpathSync.native(path);
  } catch (error) {
    if (!allowAbsent || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // ENOENT can also mean a dangling symlink at the recorded path or one of its parents.
    for (let entry = path; ; entry = dirname(entry)) {
      if (lstatSync(entry, { throwIfNoEntry: false })) {
        if (entry !== path && statSync(entry).isDirectory()) return undefined;
        break;
      }
      if (entry === dirname(entry)) break;
    }
    throw error;
  }
  const stat = statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Project assignment path is not a directory");
  return stat.dev && stat.ino ? `${stat.dev}:${stat.ino}` : canonical;
}

function assertUnclaimedProjectCheckout(candidate: ProjectAssignment): void {
  const repository = projectDirectoryIdentity(candidate.repoKey);
  const checkout = projectDirectoryIdentity(candidate.checkoutPath);
  for (const claims of scanGlobalProjectAssignments().values()) {
    for (const { assignment } of claims) {
      // Discriminate by recorded identity before dereferencing any path: an
      // unrelated record (even with a non-path repoKey) must not be resolved.
      const matches =
        assignment.repoKey === candidate.repoKey ||
        (assignment.canonicalRepoKey !== undefined &&
          candidate.canonicalRepoKey !== undefined &&
          assignment.canonicalRepoKey === candidate.canonicalRepoKey);
      if (!matches) continue;
      if (projectDirectoryIdentity(assignment.repoKey, true) !== repository) continue;
      const saved = readAssignmentSessionCheckout(assignment);
      if (saved.status === "conflict")
        throw new Error("Conflicting project assignment checkout provenance");
      const claimed = projectDirectoryIdentity(
        assignment.checkoutPath ?? (saved.status === "verified" ? saved.cwd : undefined),
      );
      if (saved.status === "verified" && projectDirectoryIdentity(saved.cwd) !== claimed)
        throw new Error("Conflicting project assignment checkout provenance");
      if (checkout === claimed)
        throw new Error(
          `Checkout is already claimed by managed assignment ${assignment.branch}; resume that work instead.`,
        );
    }
  }
}

/** The full O(N) scan and caller's final synchronous action share the authority lock. */
// ponytail: global lock + full assignment scan. Add session-keyed indexing only if measured contention warrants it.
export function withProjectAssignmentAuthority<T>(
  operation: (assignments: Map<string, GlobalProjectAssignment[]>) => T,
): T {
  return withProjectAssignmentLock(() => operation(scanGlobalProjectAssignments()));
}

export function globalProjectAssignmentSnapshot(): Map<string, GlobalProjectAssignment[]> {
  return withProjectAssignmentAuthority((snapshot) => snapshot);
}

export function globalProjectAssignmentSnapshotWait(signal: AbortSignal, onOccupied?: () => void) {
  return withProjectAssignmentAuthorityWait(scanGlobalProjectAssignments, signal, onOccupied);
}

export type ProjectMessage = Readonly<{
  version: 2;
  id: string;
  repoKey: string;
  branch: string;
  fromSessionId: string;
  text: string;
  kind?: ProjectMessageKind;
  resultBindings?: ResultBinding[];
  createdAt: number;
  senderEnvironment?: SenderEnvironment;
}>;

export type ProjectMessageKind =
  | "supervisor_message"
  | "direct_response"
  | "herd_settlement"
  | "execution_failure"
  | "execution_cancelled";

export function projectMessageLabel(kind?: ProjectMessageKind): string {
  switch (kind) {
    case "supervisor_message":
      return "Lead → Manager";
    case "direct_response":
      return "Lead response";
    case "herd_settlement":
      return "Herd settled";
    case "execution_failure":
      return "Lead execution failed";
    case "execution_cancelled":
      return "Lead cancelled";
    default:
      return "Lead update";
  }
}

export function projectMessageEnvelope(
  kind: ProjectMessageKind | undefined,
  branch: string,
  sessionId: string,
): string {
  return kind === undefined
    ? `Project ${branch} from lead ${sessionId}:\n\n`
    : `${projectMessageLabel(kind)} for assignment ${branch} from lead ${sessionId}:\n\n`;
}

export type ProjectMessageHeader = Omit<ProjectMessage, "text" | "resultBindings"> & {
  text: string;
  resultBindings?: ResultBinding[];
  bodyRef?: OverflowBodyRef;
};
type StoredProjectMessage = ProjectMessageHeader;

function projectMessageDirectory(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): string {
  const assignment = projectAssignmentPath(runtime, repoKey, branch);
  return join(dirname(assignment), `${basename(assignment, ".json")}.messages`);
}

function validProjectMessage(value: unknown): value is ProjectMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).every((key) =>
      [
        "version",
        "id",
        "repoKey",
        "branch",
        "fromSessionId",
        "text",
        "kind",
        "createdAt",
        "resultBindings",
        "bodyRef",
        "senderEnvironment",
      ].includes(key),
    ) &&
    Object.keys(r).length >= 7 &&
    ["version", "id", "repoKey", "branch", "fromSessionId", "text", "createdAt"].every((key) =>
      Object.hasOwn(r, key),
    ) &&
    r.version === 2 &&
    (r.senderEnvironment === undefined || validSenderEnvironment(r.senderEnvironment)) &&
    UUID.test(String(r.id)) &&
    validNativeIdentity(r.repoKey) &&
    validNativeIdentity(r.branch) &&
    validSession(r.fromSessionId) &&
    typeof r.text === "string" &&
    (r.bodyRef === undefined
      ? r.text.length > 0
      : r.text === "" && r.resultBindings === undefined && validOverflowBodyRef(r.bodyRef)) &&
    (r.kind === undefined ||
      [
        "supervisor_message",
        "direct_response",
        "herd_settlement",
        "execution_failure",
        "execution_cancelled",
      ].includes(r.kind as ProjectMessageKind)) &&
    (r.resultBindings === undefined ||
      (Array.isArray(r.resultBindings) && r.resultBindings.every(isResultBinding))) &&
    Number.isInteger(r.createdAt) &&
    (r.createdAt as number) >= 0
  );
}

export function projectMessageBytes(record: ProjectMessage): number {
  return Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");
}

export function writeProjectMessage(record: ProjectMessage, runtime: SupervisionRuntime): void {
  if (!validProjectMessage(record) || (record as any).bodyRef !== undefined)
    throw new Error("Invalid project message");
  const path = join(
    projectMessageDirectory(runtime, record.repoKey, record.branch),
    `${record.id}.json`,
  );
  withChiefMessageLock(path, () => writeProjectMessageUnlocked(record, runtime));
}

function writeProjectMessageUnlocked(record: ProjectMessage, runtime: SupervisionRuntime): void {
  if (!validProjectMessage(record) || (record as any).bodyRef !== undefined)
    throw new Error("Invalid project message");
  const directory = projectMessageDirectory(runtime, record.repoKey, record.branch);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  chmodSync(runtime.assignments, 0o700);
  chmodSync(dirname(directory), 0o700);
  chmodSync(directory, 0o700);
  const path = join(directory, `${record.id}.json`);
  let stored: StoredProjectMessage = record;
  if (projectMessageBytes(record) > COORDINATION_MESSAGE_MAX_BYTES) {
    const bodyRef = writeOverflowBody(`${path}.body`, {
      text: record.text,
      ...(record.resultBindings ? { resultBindings: record.resultBindings } : {}),
    });
    stored = { ...record, text: "", bodyRef };
    delete (stored as any).resultBindings;
    if (projectMessageBytes(stored as ProjectMessage) > COORDINATION_MESSAGE_MAX_BYTES)
      throw new Error("Project message routing metadata is too large");
  }
  const temporary = join(directory, `.${record.id}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  let cleanupError: unknown;
  let cleanupFailed = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(stored)}\n`, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    let existing: ProjectMessage | undefined;
    try {
      existing = readProjectMessageFile(path);
    } catch (error) {
      if (
        (error as any).cause?.code !== "ENOENT" &&
        (error as NodeJS.ErrnoException).code !== "ENOENT"
      )
        throw new Error(`Unable to verify existing project message ${path}`, {
          cause: error,
        });
    }
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(record))
        throw new Error("Project message identity conflicts with durable payload");
    } else {
      renameSync(temporary, path);
      chmodSync(path, 0o600);
      fsyncDirectory(directory);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
  }
  if (cleanupFailed) throw cleanupError;
}

export function listProjectMessages(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
): ProjectMessage[] {
  const directory = projectMessageDirectory(runtime, repoKey, branch);
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => UUID.test(entry.slice(0, -5)) && entry.endsWith(".json"))
    .flatMap((entry) => {
      let value: ProjectMessage;
      try {
        value = readProjectMessageFile(join(directory, entry));
      } catch (error) {
        // Pending records may be consumed after directory enumeration.
        if (error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === "ENOENT")
          return [];
        throw error;
      }
      if (value.repoKey !== repoKey || value.branch !== branch)
        throw new Error(`Project message identity does not match ${directory}`);
      return [value];
    })
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** Lists compact pending records without opening or validating overflow bodies. */
export function listProjectMessageHeaders(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
  onReadError?: (error: unknown) => void,
): ProjectMessageHeader[] {
  const directory = projectMessageDirectory(runtime, repoKey, branch);
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => UUID.test(entry.slice(0, -5)) && entry.endsWith(".json"))
    .flatMap((entry) => {
      try {
        const value = readStoredProjectMessageFile(join(directory, entry));
        if (value.repoKey !== repoKey || value.branch !== branch)
          throw new Error(`Project message identity does not match ${directory}`);
        return [value];
      } catch (error) {
        if (error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === "ENOENT")
          return [];
        if (onReadError) {
          onReadError(error);
          return [];
        }
        throw error;
      }
    })
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** Resolves one previously listed project message after its delivery is authorized. */
export function readProjectMessage(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
  id: string,
): ProjectMessage {
  if (!UUID.test(id)) throw new Error("Invalid project message ID");
  const record = readProjectMessageFile(
    join(projectMessageDirectory(runtime, repoKey, branch), `${id}.json`),
  );
  if (record.repoKey !== repoKey || record.branch !== branch)
    throw new Error("Project message identity does not match its directory");
  return record;
}

export function removeProjectMessage(
  runtime: SupervisionRuntime,
  repoKey: string,
  branch: string,
  id: string,
): void {
  if (!UUID.test(id)) throw new Error("Invalid project message ID");
  const directory = projectMessageDirectory(runtime, repoKey, branch);
  try {
    if (!statSync(directory).isDirectory()) throw new Error("Invalid project message directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const path = join(directory, `${id}.json`);
  withChiefMessageLock(path, () => removeProjectMessageUnlocked(directory, id));
}

function removeProjectMessageUnlocked(directory: string, id: string): void {
  try {
    unlinkSync(join(directory, `${id}.json`));
    fsyncDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    unlinkSync(join(directory, `${id}.json.body`));
    fsyncDirectory(directory);
  } catch {}
}

function readProjectMessageFile(path: string): ProjectMessage {
  try {
    const stored = readStoredProjectMessageFile(path);
    if ((stored as StoredProjectMessage).bodyRef) {
      const compact = stored as StoredProjectMessage;
      const body = readOverflowBody(`${path}.body`, compact.bodyRef!);
      const value = { ...compact, ...body } as ProjectMessage;
      delete (value as any).bodyRef;
      if (!validProjectMessage(value)) throw new Error("invalid body");
      return value;
    }
    return stored as ProjectMessage;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unable to read project message "))
      throw error;
    throw new Error(`Unable to read project message ${path}`, { cause: error });
  }
}

function readStoredProjectMessageFile(path: string): StoredProjectMessage {
  try {
    if (statSync(path).size > COORDINATION_MESSAGE_MAX_BYTES) throw new Error("large");
    const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!validProjectMessage(stored) || basename(path) !== `${(stored as ProjectMessage).id}.json`)
      throw new Error("invalid");
    return stored as StoredProjectMessage;
  } catch (error) {
    throw new Error(`Unable to read project message ${path}`, { cause: error });
  }
}

export function removeProjectMessagesForAssignment(
  runtime: SupervisionRuntime,
  assignment: ProjectAssignment,
): void {
  for (const message of listProjectMessageHeaders(runtime, assignment.repoKey, assignment.branch)) {
    if (message.fromSessionId === assignment.id)
      removeProjectMessage(runtime, assignment.repoKey, assignment.branch, message.id);
  }
}

export function recoverStaleProjectMessages(runtime: SupervisionRuntime, repoKey: string): void {
  withProjectAssignmentLock(() => {
    const directory = dirname(projectAssignmentPath(runtime, repoKey, "lookup"));
    let entries: string[];
    try {
      const dataRoot = herdsmanDataRoot();
      for (const path of [
        dataRoot,
        join(dataRoot, "runtime"),
        join(dataRoot, "runtime", "supervision-v2"),
        runtime.root,
        runtime.assignments,
        directory,
      ])
        assignmentDirectory(path);
      entries = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.filter((entry) => /^[a-f0-9]{64}\.messages$/.test(entry))) {
      const messages = join(directory, entry);
      assignmentDirectory(messages);
      for (const file of readdirSync(messages).filter(
        (file) => UUID.test(file.slice(0, -5)) && file.endsWith(".json"),
      )) {
        const path = join(messages, file);
        let message: ProjectMessageHeader;
        try {
          message = readStoredProjectMessageFile(path);
        } catch (error) {
          if (error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === "ENOENT")
            continue;
          throw error;
        }
        if (
          message.repoKey !== repoKey ||
          projectMessageDirectory(runtime, message.repoKey, message.branch) !== messages
        )
          throw new Error(`Project message identity does not match ${path}`);
        const current = readProjectAssignment(runtime, repoKey, message.branch);
        if (!current || current.id !== message.fromSessionId)
          removeProjectMessage(runtime, repoKey, message.branch, message.id);
      }
    }
  });
}

/** Advisory only. Delivery must still verify current assignment authority. */
export function mightHaveProjectMessages(runtime: SupervisionRuntime, repoKey: string): boolean {
  const directory = dirname(projectAssignmentPath(runtime, repoKey, "lookup"));
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }

  for (const entry of entries) {
    if (!/^[a-f0-9]{64}\.messages$/u.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) return true;

    try {
      if (
        readdirSync(join(directory, entry.name)).some(
          (name) => name.endsWith(".json") && UUID.test(name.slice(0, -5)),
        )
      )
        return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

/** One-startup result only; never contains the saved model selection. */
export type LeadStartupAttestation = {
  kind: "model_restore";
  assignmentId: string;
  generation: string;
  result: "verified" | "definition_override" | "no_saved_model";
  launchConfiguration?: string;
  launchId?: string;
  coreExecution?: CoreSessionProof;
};

export type CoordinatorState = {
  version: 1;
  build?: RuntimeBuild;
  messagingProtocol?: number;
  role?: CoordinatorRole;
  instanceId: string;
  piSessionId: string;
  updatedAt: number;
  startupAttestation?: LeadStartupAttestation;
};
export type LeadCoordinationState = CoordinatorState;

/** Correlates readiness only; the caller still verifies current placement and authority. */
export function matchesStartupAttestation(
  state: CoordinatorState | undefined,
  attempt: CoordinatorStartAttempt,
  build: RuntimeBuild,
): boolean {
  return (
    validLeadState(state) &&
    attempt.phase === "claimed" &&
    state.piSessionId === attempt.sessionId &&
    state.role === (attempt.role === "manager" ? "manager" : "lead") &&
    state.startupAttestation?.launchId === attempt.launchId &&
    !!state.build &&
    sameRuntimeBuild(state.build, build)
  );
}

export function verifyManagerCoordinationAuthority(
  descriptor: ManagerDescriptor,
  coordinator: LeadCoordinationState | undefined,
  build: RuntimeBuild,
  requireCompatibleBuild: typeof import("./compatibility.ts").requireCompatibleBuild,
): void {
  if (
    !coordinator ||
    coordinator.role !== "manager" ||
    coordinator.piSessionId !== descriptor.piSessionId
  )
    throw new Error("Manager authority exists but its coordination state could not be verified");
  requireCompatibleBuild(
    build,
    descriptor.build,
    "supervision",
    `Manager ${descriptor.piSessionId}`,
  );
  requireCompatibleBuild(
    build,
    coordinator.build,
    "supervision",
    `Manager ${descriptor.piSessionId}`,
  );
}

export async function verifyRemoteChiefAuthority(
  descriptor: ChiefDescriptor,
  options: {
    remoteIdentity(): Promise<unknown | undefined>;
    requireCompatibleBuild: typeof import("./compatibility.ts").requireCompatibleBuild;
    build: RuntimeBuild;
  },
): Promise<boolean> {
  if (!(await options.remoteIdentity())) return false;
  options.requireCompatibleBuild(
    options.build,
    descriptor.build,
    "supervision",
    `Chief ${descriptor.piSessionId}`,
  );
  return true;
}

export async function leadSupervisorState(
  ctx: ExtensionContext,
  host: {
    workspaceId(): string | undefined;
    resolveEffectiveSupervisor(
      ctx: ExtensionContext,
      sessionId: string,
      workspaceId: string,
    ): Promise<{ kind: "assigned" } | { kind: "manager" } | { kind: "chief" } | { kind: "none" }>;
    currentManager(ctx: ExtensionContext): Promise<unknown | undefined>;
  },
): Promise<{ content: string; destination?: "manager" | "chief" }> {
  try {
    const workspaceId = host.workspaceId();
    if (!workspaceId) throw new Error("Lead workspace is unavailable");
    const supervisor = await host.resolveEffectiveSupervisor(
      ctx,
      ctx.sessionManager.getSessionId(),
      workspaceId,
    );
    if (supervisor.kind === "assigned") {
      try {
        if (await host.currentManager(ctx))
          return {
            content: `<supervisor_state>\nsupervisor: manager\navailability: available\nproject_messages: retained across Manager turnover\n</supervisor_state>`,
            destination: "manager",
          };
      } catch {
        return {
          content: `<supervisor_state>\nsupervisor: manager\navailability: unknown\nproject_messages: retained for the Manager role\n</supervisor_state>`,
          destination: "manager",
        };
      }
      return {
        content: `<supervisor_state>\nsupervisor: manager\navailability: unavailable\nproject_messages: retained for the Manager role\n</supervisor_state>`,
        destination: "manager",
      };
    }
    if (supervisor.kind === "manager")
      return {
        content: `<supervisor_state>\nsupervisor: manager\navailability: available\n</supervisor_state>`,
        destination: "manager",
      };
    if (supervisor.kind === "chief")
      return {
        content: `<supervisor_state>\nsupervisor: chief\navailability: available\n</supervisor_state>`,
        destination: "chief",
      };
    return {
      content: `<supervisor_state>\nsupervisor: none\navailability: unavailable\nguidance: continue independently\n</supervisor_state>`,
    };
  } catch {
    return {
      content: `<supervisor_state>\nsupervisor: unverified\navailability: unknown\nguidance: continue independently\n</supervisor_state>`,
    };
  }
}

export function supervisorStateMessage(
  customType: string,
  content: string,
  latestContent: string | undefined,
): { customType: string; content: string; display: false } | undefined {
  return latestContent === content ? undefined : { customType, content, display: false };
}

export type SupervisedLead = {
  /** Internal: native identity, not evidence of a saved transcript. */
  expectedSessionPath?: string;
  presenceClaimId?: string;
  relationship?: "assigned" | "supervised";
  lead: string;
  branch?: string;
  herdRunStartedAt?: number;
  contextPercent?: number;
  /** Internal: path to a non-empty persisted session candidate. */
  piSessionFile?: string;
  instanceId?: string;
  displayName: string;
  workspaceId: string;
  workspaceLabel?: string;
  tabId: string;
  paneId: string;
  runtimeState: RuntimeState;
  agentCounts: { active: number; blocked: number; total: number };
  differentBuild?: RuntimeBuild;
  messagingIssue?: ReturnType<typeof messagingProtocolIssue>;
  availableActions: Array<"inspect" | "transcript" | "message">;
  agents: Array<{ id: string; label: string; state: RuntimeState }>;
};

export function staffToolName(action: "inspect" | "transcript" | "message"): string {
  switch (action) {
    case "inspect":
      return "inspect_staff";
    case "transcript":
      return "read_staff_transcript";
    case "message":
      return "message_staff";
  }
}
/** Chief can act on these Managers only; nested Leads are observational. */
export type SupervisedManager = {
  /** Internal: native identity, not evidence of a saved transcript. */
  expectedSessionPath?: string;
  session: string;
  /** Internal: path to a non-empty persisted session candidate. */
  piSessionFile?: string;
  instanceId?: string;
  displayName: string;
  project: string;
  workspaceId?: string;
  paneId?: string;
  tabId?: string;
  nativeIdentity?: ManagerDescriptor["nativeIdentity"];
  leaseId?: string;
  runtimeState: RuntimeState;
  agentCounts: { active: number; blocked: number; total: number };
  leadCounts: { active: number; blocked: number; total: number };
  incompatibleLeadCount?: number;
  leads: Array<{
    session: string;
    branch?: string;
    expectedSessionPath?: string;
    presenceClaimId?: string;
    instanceId?: string;
    paneId?: string;
    tabId?: string;
    workspaceId?: string;
    displayName: string;
    workspaceLabel?: string;
    runtimeState: RuntimeState;
    agentCounts?: { active: number; blocked: number; total: number };
    compatibility?: "incompatible";
    build?: RuntimeBuild;
  }>;
  differentBuild?: RuntimeBuild;
  messagingIssue?: ReturnType<typeof messagingProtocolIssue>;
  availableActions: Array<"inspect" | "transcript" | "message">;
};
/** A Chief snapshot has Managers as its only actionable reports. */
export type ChiefManagerReportSnapshot = {
  managers: SupervisedManager[];
  leads?: SupervisedLead[];
  incompatible?: IncompatibleStaff[];
  diagnostics?: string[];
};
export type IncompatibleStaff = Readonly<{
  role: "manager" | "lead";
  session: string;
  instanceId: string;
  displayName: string;
  workspaceId: string;
  paneId: string;
  tabId: string;
  runtimeState: RuntimeState;
  build: RuntimeBuild;
  reason: "incompatible_build";
}>;
export type SupervisionSnapshot = {
  leads: SupervisedLead[];
  incompatible?: IncompatibleStaff[];
  project?: string;
  work?: ProjectWorkSnapshot[];
  openWorkspaces?: readonly OpenProjectWorkspace[];
  diagnostics?: string[];
  managerCheckoutPath?: string;
  managerWorkspaceId?: string;
};
export type OpenProjectWorkspace = Readonly<{
  workspaceId: string;
  branch?: string;
  path: string;
  linked: boolean;
}>;
export type ProjectWorkStatus = "active" | "paused" | "unknown" | "conflict";
export type UnverifiedLead = Readonly<{
  lead: string;
  status: "unknown" | "conflict";
  issue: string;
}>;
export type ProjectWorkSnapshot = Readonly<{
  branch: string;
  session: string;
  status: ProjectWorkStatus;
  startup?: string;
  runtimeState?: RuntimeState;
  task?: string;
  issue?: string;
  checkoutPath?: string;
  workspaceId?: string;
}>;
export function projectTaskSummary(text: string): string | undefined {
  const task = [...text]
    .map((character) =>
      character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f ? " " : character,
    )
    .join("")
    .replace(/\s+/gu, " ")
    .trim();

  if (!task) return undefined;

  const characters = Array.from(task);
  return characters.length <= 160 ? task : `${characters.slice(0, 159).join("")}…`;
}
/** Derive work from one caller-validated Lead inventory and one Herdr worktree list. */
export function projectWorkSnapshot(options: {
  assignments: readonly ProjectAssignment[];
  worktrees: readonly Readonly<{
    branch: string;
    open_workspace_id?: string | null;
  }>[];
  placements?: ReadonlyMap<
    string,
    Readonly<{
      status: "matched" | "unknown" | "conflict";
      path?: string;
      worktree?: Readonly<{
        branch?: string;
        open_workspace_id?: string | null;
      }>;
    }>
  >;
  leads: readonly Pick<SupervisedLead, "lead" | "workspaceId" | "runtimeState">[];
  unverified?: readonly UnverifiedLead[];
}): ProjectWorkSnapshot[] {
  return options.assignments.map((assignment) => {
    const placement = options.placements?.get(assignment.id);
    const worktrees = placement
      ? placement.status === "matched" && placement.worktree
        ? [placement.worktree]
        : []
      : options.worktrees.filter((item) => item.branch === assignment.branch);
    const exact = options.leads.filter((lead) => lead.lead === assignment.id);
    const uncertain = options.unverified?.filter((lead) => lead.lead === assignment.id) ?? [];
    let status: ProjectWorkStatus;
    let runtimeState: RuntimeState | undefined;
    let issue: string | undefined;
    if (
      worktrees.length > 1 ||
      exact.length > 1 ||
      uncertain.length > 1 ||
      (exact.length > 0 && uncertain.length > 0)
    ) {
      status = "conflict";
      issue = "project runtime identity is ambiguous";
    } else if (placement && placement.status !== "matched") {
      status = placement.status;
      issue =
        placement.status === "conflict"
          ? "assigned checkout placement conflicts"
          : "assigned checkout placement is unavailable";
    } else if (uncertain.length === 1) {
      status = uncertain[0]!.status;
      issue = uncertain[0]!.issue;
    } else {
      const workspaceId = worktrees[0]?.open_workspace_id ?? undefined;
      if (exact.length === 1 && (!workspaceId || exact[0]!.workspaceId !== workspaceId)) {
        status = "conflict";
        issue = "assigned Lead is running outside its branch worktree";
      } else if (exact.length === 1) {
        status = "active";
        runtimeState = exact[0]!.runtimeState;
      } else {
        status = "paused";
      }
    }
    const task = projectTaskSummary(assignment.text);
    return {
      branch: assignment.branch,
      session: assignment.id,
      status,
      ...(placement?.status === "matched" &&
      typeof placement.path === "string" &&
      (status === "active" || status === "paused")
        ? {
            checkoutPath: placement.path,
            ...(placement.worktree?.open_workspace_id
              ? { workspaceId: placement.worktree.open_workspace_id }
              : {}),
          }
        : {}),
      ...(runtimeState ? { runtimeState } : {}),
      ...(task ? { task } : {}),
      ...(issue ? { issue } : {}),
    };
  });
}
export type SupervisionPresentationSnapshot = SupervisionSnapshot | ChiefManagerReportSnapshot;
export type RuntimeState =
  | "idle"
  | "working"
  | "blocked"
  | "settling"
  | "starting"
  | "done"
  | "unknown"
  | "lost";
export type LiveAgent = {
  /** Internal: native identity, not evidence of a saved transcript. */
  expectedSessionPath?: string;
  presenceClaimId?: string;
  sessionId: string;
  /** Internal: path to a non-empty persisted session candidate. */
  piSessionFile?: string;
  sessionKind: "id";
  workspaceId: string;
  paneId: string;
  tabId: string;
  workspaceCwd?: string;
  herdrName?: string;
  tabLabel?: string;
  tokens?: Readonly<Record<string, unknown>>;
  runtimeState?: RuntimeState;
};
export type WorkspaceProvenance = Readonly<{
  workspaceLabel?: string;
  workspaceCwd?: string;
  repoName?: string;
  branch?: string;
}>;
export type ValidatedManagedAgentEvidence = {
  piSessionId: string;
  ownerSessionId: string;
  workspaceId: string;
  paneId: string;
  runtimeState: RuntimeState;
  agentLabel?: string;
};

export const LEAD_STATE_MAX_BYTES = COORDINATION_MESSAGE_MAX_BYTES * 2;
/** Fits the complete coordination record, including JSON and UTF-8 overhead. */
function leadStateDirectory(runtime: SupervisionRuntime): string {
  mkdirSync(runtime.root, { recursive: true, mode: 0o700 });
  chmodSync(runtime.root, 0o700);
  mkdirSync(runtime.leads, { recursive: true, mode: 0o700 });
  chmodSync(runtime.leads, 0o700);
  return runtime.leads;
}
export function leadCoordinationStatePath(
  runtime: SupervisionRuntime,
  piSessionId: string,
): string {
  if (!validSession(piSessionId)) throw new Error("Invalid lead session ID");
  return join(runtime.leads, createHash("sha256").update(piSessionId).digest("hex") + ".json");
}
function validLeadState(value: unknown): value is CoordinatorState {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const keys = ["version", "instanceId", "piSessionId", "updatedAt"];
  if (
    Object.keys(r).some(
      (k) =>
        !keys.includes(k) &&
        k !== "role" &&
        k !== "build" &&
        k !== "messagingProtocol" &&
        k !== "startupAttestation",
    ) ||
    keys.some((k) => !Object.hasOwn(r, k))
  )
    return false;
  const attestation = r.startupAttestation;
  const validAttestation =
    attestation === undefined ||
    (!!attestation &&
      typeof attestation === "object" &&
      !Array.isArray(attestation) &&
      Object.keys(attestation).every((key) =>
        [
          "kind",
          "assignmentId",
          "generation",
          "result",
          "launchConfiguration",
          "launchId",
          "coreExecution",
        ].includes(key),
      ) &&
      ((attestation as LeadStartupAttestation).launchId === undefined ||
        validLaunchId((attestation as LeadStartupAttestation).launchId)) &&
      ((attestation as LeadStartupAttestation).coreExecution === undefined ||
        ((r.role === "lead" ||
          (r.role === "manager" &&
            typeof (attestation as LeadStartupAttestation).launchConfiguration === "string")) &&
          validLaunchId((attestation as LeadStartupAttestation).launchId) &&
          validCoreSessionProof((attestation as LeadStartupAttestation).coreExecution) &&
          (attestation as LeadStartupAttestation).coreExecution!.session.id === r.piSessionId)) &&
      (attestation as any).kind === "model_restore" &&
      (attestation as any).assignmentId === r.piSessionId &&
      (attestation as any).generation === r.instanceId &&
      ["verified", "definition_override", "no_saved_model"].includes((attestation as any).result) &&
      ((attestation as LeadStartupAttestation).launchConfiguration === undefined ||
        (typeof (attestation as LeadStartupAttestation).launchConfiguration === "string" &&
          /^[0-9a-f]{64}$/u.test((attestation as LeadStartupAttestation).launchConfiguration!))));
  return (
    r.version === 1 &&
    (r.build === undefined || isRuntimeBuild(r.build)) &&
    (r.messagingProtocol === undefined || isMessagingProtocol(r.messagingProtocol)) &&
    (r.role === undefined || r.role === "lead" || r.role === "manager") &&
    UUID.test(String(r.instanceId)) &&
    validSession(r.piSessionId) &&
    Number.isInteger(r.updatedAt) &&
    (r.updatedAt as number) >= 0 &&
    validAttestation
  );
}
export function readLeadCoordinationState(
  runtime: SupervisionRuntime,
  piSessionId: string,
): LeadCoordinationState | undefined {
  const path = leadCoordinationStatePath(runtime, piSessionId);
  try {
    const text = readFileSync(path, "utf8");
    if (Buffer.byteLength(text, "utf8") > LEAD_STATE_MAX_BYTES)
      throw new Error("lead state too large");
    const value: unknown = JSON.parse(text);
    const currentState =
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "pendingAsk"))
        : value;
    if (!validLeadState(currentState) || currentState.piSessionId !== piSessionId)
      throw new Error("invalid lead state");
    return currentState;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Unable to read lead coordination state", { cause: e });
  }
}
export function writeLeadCoordinationState(
  runtime: SupervisionRuntime,
  state: LeadCoordinationState,
): string {
  if (!state.build || !validLeadState(state)) throw new Error("Invalid lead coordination state");
  leadStateDirectory(runtime);
  const path = leadCoordinationStatePath(runtime, state.piSessionId);
  const content = JSON.stringify(state) + "\n";
  if (Buffer.byteLength(content, "utf8") > LEAD_STATE_MAX_BYTES)
    throw new Error("Lead coordination state is too large");
  return publishRecord(path, content);
}

/** Remove a failed publication so an older generation cannot remain authority. */
export function invalidateLeadCoordinationState(
  runtime: SupervisionRuntime,
  piSessionId: string,
  expectedInstanceId?: string,
): void {
  const path = leadCoordinationStatePath(runtime, piSessionId);
  if (expectedInstanceId !== undefined) {
    const current = readLeadCoordinationState(runtime, piSessionId);
    if (!current || current.instanceId !== expectedInstanceId) return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  fsyncDirectory(dirname(path));
}

export function normalizeHerdrLifecycleState(agent: any): RuntimeState {
  const state = agent?.agent_status;
  return state === "idle" || state === "working" || state === "blocked" || state === "done"
    ? state
    : "unknown";
}

function metadataInteger(
  tokens: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const raw = tokens?.[key];
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Projects caller-proven live leads and validated agent evidence; metadata is never authority. */
export function projectSupervision(options: {
  agents: LiveAgent[];
  managedAgents: ValidatedManagedAgentEvidence[];
  coordinationStates: LeadCoordinationState[];
  openWorkspaces?: readonly OpenProjectWorkspace[];
  workspaceProvenance?: ReadonlyMap<string, WorkspaceProvenance>;
  chiefSessionId?: string;
  excludedSessionIds?: ReadonlySet<string>;
  /** Leads already reported to an active Manager must not also report to Chief. */
  managerSupervisedLeadSessionIds?: ReadonlySet<string>;
  localBuild?: RuntimeBuild;
  observeDifferentBuilds?: boolean;
  managedAgentSessionIds?: Set<string>;
}): SupervisionSnapshot {
  const states = new Map<string, LeadCoordinationState>();
  const duplicateStates = new Set<string>();
  for (const state of options.coordinationStates) {
    if (states.has(state.piSessionId)) duplicateStates.add(state.piSessionId);
    else states.set(state.piSessionId, state);
  }
  const leads: SupervisedLead[] = [];
  const incompatible: IncompatibleStaff[] = [];
  const validAgents = options.agents.filter(
    (agent) =>
      agent.sessionKind === "id" &&
      validSession(agent.sessionId) &&
      validNativeIdentity(agent.workspaceId) &&
      validNativeIdentity(agent.tabId) &&
      validNativeIdentity(agent.paneId),
  );
  const duplicatePhysical = new Set<string>();
  const physical = new Map<string, string>();
  for (const agent of validAgents) {
    const key = `${agent.workspaceId}\0${agent.tabId}\0${agent.paneId}`;
    const previous = physical.get(key);
    if (previous && previous !== agent.sessionId) duplicatePhysical.add(key);
    else physical.set(key, agent.sessionId);
  }
  const seenLeads = new Set<string>();
  const duplicateAgents = new Set<string>();
  for (const agent of validAgents) {
    if (seenLeads.has(agent.sessionId)) duplicateAgents.add(agent.sessionId);
    else seenLeads.add(agent.sessionId);
  }
  seenLeads.clear();
  for (const agent of validAgents) {
    if (seenLeads.has(agent.sessionId)) continue;
    seenLeads.add(agent.sessionId);
    const state = states.get(agent.sessionId);
    if (
      !state ||
      (state.role ?? "lead") !== "lead" ||
      duplicateAgents.has(agent.sessionId) ||
      duplicateStates.has(agent.sessionId) ||
      agent.sessionId === options.chiefSessionId ||
      options.excludedSessionIds?.has(agent.sessionId) ||
      options.managerSupervisedLeadSessionIds?.has(agent.sessionId) ||
      options.managedAgentSessionIds?.has(agent.sessionId) ||
      duplicatePhysical.has(`${agent.workspaceId}\0${agent.tabId}\0${agent.paneId}`)
    )
      continue;
    const stateBuild = state.build;
    if (options.localBuild) {
      if (!isRuntimeBuild(stateBuild)) continue;
      if (
        !sameRuntimeBuild(options.localBuild, stateBuild) &&
        !(options.observeDifferentBuilds && agent.presenceClaimId)
      ) {
        incompatible.push({
          role: "lead",
          session: agent.sessionId,
          instanceId: state.instanceId,
          displayName: `${agent.workspaceId}/lead-${agent.sessionId.slice(0, 8)}`,
          workspaceId: agent.workspaceId,
          paneId: agent.paneId,
          tabId: agent.tabId,
          runtimeState: agent.runtimeState ?? "unknown",
          build: stateBuild,
          reason: "incompatible_build",
        });
        continue;
      }
    }
    const differentBuild =
      options.localBuild && stateBuild && !sameRuntimeBuild(options.localBuild, stateBuild)
        ? stateBuild
        : undefined;
    const messagingIssue = options.localBuild
      ? messagingProtocolIssue(options.localBuild, state)
      : undefined;
    const runtimeState = agent.runtimeState ?? "unknown";
    const provenance =
      options.workspaceProvenance?.get(agent.workspaceId) ??
      (agent.workspaceCwd ? { workspaceCwd: agent.workspaceCwd } : undefined);
    const workspaceLabel =
      provenance?.repoName && provenance.branch
        ? `${provenance.repoName}/${provenance.branch}`
        : provenance?.workspaceLabel ||
          (provenance?.workspaceCwd ? basename(provenance.workspaceCwd) : undefined) ||
          agent.workspaceId;
    const tokensName =
      typeof agent.tokens?.pi_herdsman_name === "string"
        ? agent.tokens.pi_herdsman_name.trim()
        : "";
    const herdrName = agent.herdrName?.trim();
    const tabLabel = agent.tabLabel?.trim();
    const name =
      tokensName ||
      (herdrName && herdrName !== agent.sessionId && !/_[0-9a-f]{16}$/iu.test(herdrName)
        ? herdrName
        : undefined) ||
      tabLabel ||
      `lead-${agent.sessionId.slice(0, 8)}`;
    const herdRunStartedAt = metadataInteger(agent.tokens, "pi_herdsman_herd_run_started_at");
    const contextPercent = metadataInteger(agent.tokens, "pi_herdsman_context_percent");
    leads.push({
      lead: agent.sessionId,
      ...(agent.expectedSessionPath ? { expectedSessionPath: agent.expectedSessionPath } : {}),
      ...(agent.presenceClaimId ? { presenceClaimId: agent.presenceClaimId } : {}),
      ...(herdRunStartedAt !== undefined ? { herdRunStartedAt } : {}),
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      instanceId: state.instanceId,
      displayName: `${workspaceLabel || agent.workspaceId}/${name}`,
      ...(provenance?.branch ? { branch: provenance.branch } : {}),
      workspaceId: agent.workspaceId,
      ...(workspaceLabel ? { workspaceLabel } : {}),
      tabId: agent.tabId,
      paneId: agent.paneId,
      runtimeState,
      agentCounts: { active: 0, blocked: 0, total: 0 },
      ...(agent.piSessionFile ? { piSessionFile: agent.piSessionFile } : {}),
      differentBuild,
      messagingIssue,
      availableActions: [
        "inspect",
        ...(agent.piSessionFile ? ["transcript" as const] : []),
        ...(!messagingIssue ? ["message" as const] : []),
      ],
      agents: [],
    });
  }
  const leadIds = new Set(leads.map((r) => r.lead));
  const ambiguousAgents = new Set<string>();
  const byId = new Map<string, ValidatedManagedAgentEvidence>();
  for (const managedAgent of options.managedAgents) {
    if (byId.has(managedAgent.piSessionId)) ambiguousAgents.add(managedAgent.piSessionId);
    else byId.set(managedAgent.piSessionId, managedAgent);
  }
  for (const managedAgent of options.managedAgents) {
    if (ambiguousAgents.has(managedAgent.piSessionId)) continue;
    let owner = managedAgent.ownerSessionId;
    const seen = new Set<string>();
    while (!leadIds.has(owner)) {
      if (ambiguousAgents.has(owner) || seen.has(owner)) {
        owner = "";
        break;
      }
      seen.add(owner);
      owner = byId.get(owner)?.ownerSessionId ?? "";
    }
    const lead = leads.find((r) => r.lead === owner);
    if (!lead) continue;
    lead.agentCounts.total++;
    if (
      managedAgent.runtimeState === "working" ||
      managedAgent.runtimeState === "settling" ||
      managedAgent.runtimeState === "starting"
    )
      lead.agentCounts.active++;
    if (managedAgent.runtimeState === "blocked") lead.agentCounts.blocked++;
    if (lead.agents.length < 32)
      lead.agents.push({
        id: managedAgent.piSessionId,
        label: managedAgent.agentLabel ?? managedAgent.piSessionId,
        state: managedAgent.runtimeState,
      });
  }
  leads.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.lead.localeCompare(b.lead));
  return {
    leads,
    ...(incompatible.length ? { incompatible } : {}),
    ...(options.openWorkspaces ? { openWorkspaces: options.openWorkspaces } : {}),
  };
}

export function serializeSupervision(snapshot: SupervisionSnapshot) {
  return {
    ...(snapshot.diagnostics?.length ? { diagnostics: snapshot.diagnostics } : {}),
    leads: snapshot.leads.map((r) => ({
      session: r.lead,
      display_name: r.displayName,
      workspace_id: r.workspaceId,
      ...(r.workspaceLabel ? { workspace_label: r.workspaceLabel } : {}),
      tab_id: r.tabId,
      pane_id: r.paneId,
      runtime_state: r.runtimeState,
      agent_counts: r.agentCounts,
      ...(r.differentBuild ? { different_build: r.differentBuild } : {}),
      ...(r.messagingIssue ? { messaging: r.messagingIssue } : {}),
      available_tools: r.availableActions.map(staffToolName),
      agents: r.agents,
    })),
  };
}
