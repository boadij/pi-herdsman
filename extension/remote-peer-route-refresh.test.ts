import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { peerAttachmentPath } from "./storage.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { updateConfig } from "./config.ts";
import type { RemotePeerSnapshot, SavedPeerMachine } from "./peer-transport.ts";

const realTransport = await import("./peer-transport.ts");
const realCorrespondence = await import("./peer-correspondence.ts");
const { acquireProcessLock } = await import("./lock.ts");
type Machine = SavedPeerMachine;
type Snapshot = RemotePeerSnapshot;
const machines: Machine[] = [];
let listMachinesImpl: () => Promise<Machine[]> = async () => machines;
const correspondences: any[] = [];
let localInventoryCalls = 0;
let peerPresenceListCalls = 0;
let machineListCalls = 0;
let probeCalls = 0;
let correspondenceListCalls = 0;
let outboundListCalls = 0;
let outboundReadCalls = 0;
let currentCorrespondence: (id: string) => any;
let currentOutbound: (id: string) => any;
let beforeOutboundPersist = () => {};
let onEndpointCall: (action: string) => void = () => {};
let outboundInventory: any[] = [];
const queuedReplies: any[] = [];
const diagnostics: unknown[] = [];
const deliveredReplies: any[] = [];
let diagnosticAttempts = 0;
let failNextDiagnosticAppend = false;
let nextSnapshots: Snapshot[] = [];
let failRecoveryForB = false;
let abortRecoveryForB: (() => void) | undefined;
const acknowledgedReplies = new Set<string>();
const cReply = {
  id: "reply-C",
  text: "reply from C",
  digest: realTransport.peerPayloadDigest({ text: "reply from C" }),
  createdAt: 1,
};
let pendingCReply = cReply;
const endpointCalls: { action: string; recipientSession?: string }[] = [];
const acceptedEnvelopes: string[] = [];
let outboundStatus: unknown;
let probeImpl: (machine: Machine) => Promise<Snapshot> = async () => {
  const snapshot = nextSnapshots.shift();
  if (!snapshot) throw new Error("missing test snapshot");
  return snapshot;
};
const deliveries: string[] = [];
let outboundCorrespondence: any;
mock.module("./peer-transport.ts", {
  namedExports: {
    ...realTransport,
    persistRemotePeerOutbound: (
      ...args: Parameters<typeof realTransport.persistRemotePeerOutbound>
    ) => {
      beforeOutboundPersist();
      realTransport.persistRemotePeerOutbound(...args);
    },
    listRemotePeerOutbounds: () => {
      outboundListCalls++;
      return outboundInventory.map((item) => ({ ...item }));
    },
    readRemotePeerOutbound: (id: string) => {
      outboundReadCalls++;
      return currentOutbound(id);
    },
    listSavedPeerMachines: () => {
      machineListCalls++;
      return listMachinesImpl();
    },
    probePeerEndpoint: (machine: Machine) => {
      probeCalls++;
      return probeImpl(machine);
    },
    runPeerEndpoint: async (_machine: Machine, action: string, input?: string) => {
      onEndpointCall(action);
      const request = JSON.parse(input ?? "{}") as {
        id?: string;
        recipientSession?: string;
        replyId?: string;
        record?: { id?: string };
        correspondence?: unknown;
      };
      if (request.correspondence) outboundCorrespondence = request.correspondence;
      if (action === "accept") acceptedEnvelopes.push(input ?? "");
      endpointCalls.push({
        action,
        recipientSession: request.recipientSession,
      });
      if (action === "recover-recipient") {
        if (request.recipientSession === "peer-B" && failRecoveryForB) {
          abortRecoveryForB?.();
          throw new Error("injected recipient recovery failure");
        }
        return JSON.stringify({ recovered: true });
      }
      if (action === "recover") return JSON.stringify({ recovered: true });
      if (action === "status")
        return JSON.stringify(
          typeof outboundStatus === "function" ? outboundStatus(request.id) : outboundStatus,
        );
      if (action === "poll")
        return JSON.stringify({
          dataRoot,
          replies:
            request.recipientSession === "peer-C" && !acknowledgedReplies.has(pendingCReply.id)
              ? [pendingCReply]
              : [],
        });
      if (action === "ack") {
        if (request.recipientSession === "peer-C" && request.replyId)
          acknowledgedReplies.add(request.replyId);
        return JSON.stringify({ acknowledged: true });
      }
      const id = request.record?.id;
      deliveries.push(id ?? "");
      return JSON.stringify({ accepted: true, id });
    },
  },
});
mock.module("./peer-correspondence.ts", {
  namedExports: {
    ...realCorrespondence,
    listPeerCorrespondences: () => {
      correspondenceListCalls++;
      return correspondences.map((item) => ({ ...item }));
    },
    readPeerCorrespondence: (id: string) => currentCorrespondence(id),
    updatePeerRecipientGeneration: (
      id: string,
      _capability: string,
      _recipient: string,
      _previous: string,
      next: string,
    ) => {
      const current = correspondences.find((item) => item.id === id);
      if (current) current.recipientGeneration = next;
    },
    updatePeerOriginGeneration: (
      id: string,
      _cap: string,
      _origin: string,
      _previous: string,
      next: string,
    ) => {
      const current = correspondences.find((item) => item.id === id);
      if (current) current.originGeneration = next;
    },
    storePeerCorrespondence: (item: any) => {
      const index = correspondences.findIndex((current) => current.id === item.id);
      if (index < 0) correspondences.push(item);
      else correspondences[index] = item;
    },
    queuePeerReply: (...args: any[]) => {
      queuedReplies.push(args);
      return "queued";
    },
  },
});

const support = await import("./support.ts");
const compatibility = await import("./compatibility.ts");
const supervision = await import("./supervision.ts");
const { createLeadCoordinationRuntime } = await import("./lead/coordination.ts");
const { coordinatorTarget, rememberCoordinatorTarget } = await import("./coordinator-target.ts");

const self = "11111111-1111-4111-8111-111111111111";
const assignment = {
  version: 2 as const,
  id: self,
  repoKey: join(tmpdir(), "route-test-repo"),
  branch: "assigned-work",
  text: "assigned work",
};

const dataRoot = "remote-route-test-root";
const claim = { id: "local-generation", pid: 1, startedAt: 1 };
const machine = (id: string, reachable = true): Machine => ({
  id,
  label: id,
  target: `${id}.example`,
  reachable,
});
const snapshot = (peers: Snapshot["peers"], root = dataRoot): Snapshot => ({
  dataRoot: root,
  build: support.HERDSMAN_BUILD,
  messagingProtocol: compatibility.MESSAGING_PROTOCOL,
  peers,
  ordinaryLeadsComplete: true,
});
const remote = (id: string, generation = `${id}-generation`, build?: unknown) => ({
  role: "manager",
  piSessionId: id,
  claim: { id: generation },
  build: build ?? support.HERDSMAN_BUILD,
  messagingProtocol: compatibility.MESSAGING_PROTOCOL,
});
const gate = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};

function fixture(
  role: "manager" | "lead" = "manager",
  messageLimits?: () => Promise<any>,
  localTarget = false,
) {
  const root = mkdtempSync(join(tmpdir(), "peer-route-refresh-"));
  process.env.PI_CODING_AGENT_DIR = root;
  support.setLeadEnvironment();
  process.env.HERDR_SOCKET_PATH = "/test-route-refresh.sock";
  machines.length = 0;
  listMachinesImpl = async () => machines;
  correspondences.length = 0;
  outboundInventory = [];
  localInventoryCalls = 0;
  peerPresenceListCalls = 0;
  machineListCalls = 0;
  probeCalls = 0;
  correspondenceListCalls = 0;
  outboundListCalls = 0;
  outboundReadCalls = 0;
  onEndpointCall = () => {};
  beforeOutboundPersist = () => {};
  currentCorrespondence = (id) => correspondences.find((item) => item.id === id);
  currentOutbound = () => undefined;
  queuedReplies.length = 0;
  diagnostics.length = 0;
  deliveredReplies.length = 0;
  diagnosticAttempts = 0;
  failNextDiagnosticAppend = false;
  endpointCalls.length = 0;
  acceptedEnvelopes.length = 0;
  outboundStatus = {};
  failRecoveryForB = false;
  abortRecoveryForB = undefined;
  acknowledgedReplies.clear();
  pendingCReply = cReply;
  nextSnapshots = [];
  deliveries.length = 0;
  outboundCorrespondence = undefined;
  probeImpl = async () => {
    const value = nextSnapshots.shift();
    if (!value) throw new Error("missing test snapshot");
    return value;
  };
  const manager = { piSessionId: self, leaseId: "manager-lease", createdAt: 1 };
  const context = support.fakeContext() as any;
  context.activeRole = role;
  context.sessionManager = {
    ...context.sessionManager,
    getSessionId: () => self,
  };
  const leadRuntime = {
    controllerRole: role,
    managerLease: { descriptor: manager },
    chiefMode: "inactive",
    roleSuspended: false,
  };
  const sender = {
    version: 2 as const,
    build: support.HERDSMAN_BUILD,
    instanceId: "22222222-2222-4222-8222-222222222222",
    sessionKind: "ordinary" as "ordinary" | "managed",
    role,
    name: "Local Research Manager",
    paneId: "route-test-pane",
    tabId: "route-test-tab",
    workspaceId: "route-test-workspace",
    socket: "/test-route-refresh.sock",
    group: {
      repoKey: assignment.repoKey,
      primaryWorkspaceId: "route-test-workspace",
    },
    workspaceLabel: "project-alpha/main",
    piSessionId: self,
    claim,
    updatedAt: 1,
  };
  const target = { ...sender, piSessionId: "local-target", paneId: "route-target-pane" };
  const runtime = createLeadCoordinationRuntime({
    pi: {
      sendMessage() {},
      appendEntry(customType: string, data: unknown) {
        context.sessionManager.getEntries().push({ type: "custom", customType, data });
      },
    },
    leadRuntime,
    processRole: "lead",
    controllerScope: { kind: "root" },
    activeRole: () => role,
    HERDSMAN_BUILD: support.HERDSMAN_BUILD,
    supervisionRuntime: () => supervision.supervisionRuntime(),
    peerRuntime: () => supervision.peerRuntime(),
    readPeerLeadRecord: (_runtime: unknown, id: string) =>
      id === self ? sender : localTarget && id === "local-target" ? target : undefined,
    runHerdr: async () => {
      localInventoryCalls++;
      return {
        agents: [sender, ...(localTarget ? [target] : [])].map((peer) => ({
          agent_session: { source: "herdr:pi", agent: "pi", kind: "id", value: peer.piSessionId },
          pane_id: peer.paneId,
          tab_id: peer.tabId,
          workspace_id: peer.workspaceId,
        })),
      };
    },
    listPeerLeadRecords: () => {
      peerPresenceListCalls++;
      return [];
    },
    hasCurrentCoordinatorPresence: () => true,
    samePeerLeadGeneration: supervision.samePeerLeadGeneration,
    sameManagerDescriptor: supervision.sameManagerDescriptor,
    currentManager: async () => manager,
    workspaceId: () => "route-test-workspace",
    currentWorktreeScope: async () => ({
      repoKey: assignment.repoKey,
      primaryWorkspaceId: "route-test-workspace",
      workspaceIds: ["route-test-workspace"],
    }),
    worktreeGroupScope: async () => ({
      repoKey: assignment.repoKey,
      primaryWorkspaceId: "route-test-workspace",
      workspaceIds: ["route-test-workspace"],
    }),
    appendDurableError: (_pi: unknown, _ctx: unknown, _type: string, error: unknown) => {
      diagnosticAttempts++;
      if (failNextDiagnosticAppend) {
        failNextDiagnosticAppend = false;
        throw new Error("injected diagnostic append failure");
      }
      diagnostics.push(error);
    },
    writeCoordinationMessage: (record: unknown) => deliveredReplies.push(record),
    importResultBindings: () => {},
    messageLimits: async () => ({
      inline: { bytes: 10000 },
      mailbox: { bytes: 10000 },
    }),
    resolveMessageFiles: () => [],
    chiefMessageBytes: (value: unknown) => Buffer.byteLength(JSON.stringify(value)),
    requireCompatibleBuild: compatibility.requireCompatibleBuild,
    sameRuntimeBuild: compatibility.sameRuntimeBuild,
    listManagerDescriptors: () => [],
    ...(messageLimits ? { messageLimits } : {}),
  } as any);
  return {
    context,
    runtime,
    sender,
    leadRuntime,
    manager,
    async close() {
      delete process.env.PI_CODING_AGENT_DIR;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const list = async (
  runtime: ReturnType<typeof createLeadCoordinationRuntime>,
  context: any,
  signal?: AbortSignal,
) => {
  const value = await runtime.peerMessage("list", { action: "list" }, signal, undefined, context);
  const details = value.details;
  if (!details || !("peers" in details)) throw new Error("list_peers did not return peer details");
  return { ...value, details };
};
const send = async (
  runtime: ReturnType<typeof createLeadCoordinationRuntime>,
  context: any,
  session: string,
) => {
  const entries = context.sessionManager.getEntries();
  const branch = context.sessionManager.getBranch();
  const target = rememberCoordinatorTarget(
    {
      appendEntry(customType: string, data: unknown) {
        const entry = { type: "custom", customType, data };
        entries.push(entry);
        if (branch !== entries) branch.push(entry);
      },
    } as any,
    context,
    context.activeRole,
    session,
  );
  const result = await runtime.peerMessage(
    "send",
    { action: "message", target, message: "test" },
    undefined,
    undefined,
    context,
  );
  const { details } = result;
  if (!details || "peers" in details) throw new Error("message_peer did not return send details");
  return { ...result, details };
};

test("federation disabled during discovery discards remote results and cached routes", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-A")])];
  assert.equal((await list(f.runtime, f.context)).details.peers.length, 1);

  const probing = gate<void>();
  const response = gate<Snapshot>();
  probeImpl = async () => {
    probing.resolve();
    return response.promise;
  };
  const pending = list(f.runtime, f.context);
  await probing.promise;
  updateConfig("peerFederationEnabled", false);
  response.resolve(snapshot([remote("peer-A")]));
  const result = await pending;
  assert.deepEqual(result.details.peers, []);
  assert.deepEqual(endpointCalls, []);
  updateConfig("peerFederationEnabled", true);
  await assert.rejects(send(f.runtime, f.context, "peer-A"), /no_authorized_target/u);
});

test("federation disabled during a submission probe prevents durable outbound creation", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  const result = snapshot([remote("peer-A")]);
  nextSnapshots = [result];
  await list(f.runtime, f.context);
  probeImpl = async () => {
    updateConfig("peerFederationEnabled", false);
    return result;
  };

  await assert.rejects(send(f.runtime, f.context, "peer-A"), /Peer federation is disabled/u);
  assert.deepEqual(realTransport.listRemotePeerOutbounds(), []);
  assert.deepEqual(realCorrespondence.listPeerCorrespondences(), []);
  assert.deepEqual(endpointCalls, []);
});

test("late transport opt-out leaves neither a new correspondence nor a retryable outbound", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  const result = snapshot([remote("peer-A")]);
  nextSnapshots = [result, result];
  await list(f.runtime, f.context);
  beforeOutboundPersist = () => updateConfig("peerFederationEnabled", false);

  await assert.rejects(
    send(f.runtime, f.context, "peer-A"),
    realTransport.PeerFederationDisabledError,
  );
  assert.deepEqual(correspondences, []);
  assert.deepEqual(realCorrespondence.listPeerCorrespondences(), []);
  assert.deepEqual(realTransport.listRemotePeerOutbounds(), []);
  assert.deepEqual(endpointCalls, []);
});

test("remote federation refusal invalidates a cached route without reporting a network failure", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-A")])];
  assert.equal((await list(f.runtime, f.context)).details.peers.length, 1);
  probeImpl = async () => {
    throw new realTransport.PeerFederationDisabledError();
  };
  const result = await list(f.runtime, f.context);
  assert.deepEqual(result.details.peers, []);
  assert.deepEqual(result.details.remote_diagnostics, [
    { machine: "one", reason: "federation_disabled" },
  ]);
  await assert.rejects(send(f.runtime, f.context, "peer-A"), /no_authorized_target/u);
});

test("local publication rechecks the master setting after evidence verification", async (t) => {
  const f = fixture("manager", undefined, true);
  t.after(f.close);
  const target = { ...f.sender, piSessionId: "local-target", paneId: "route-target-pane" };
  const queue = (verifyEvidence?: () => void) =>
    f.runtime.queuePeerRecord(
      "local update",
      target.piSessionId,
      f.context,
      f.sender,
      target,
      undefined,
      undefined,
      [],
      verifyEvidence,
      null,
    );
  updateConfig("peerFederationEnabled", false);
  assert.equal((await queue()).toSessionId, target.piSessionId);
  assert.equal(deliveredReplies.length, 1);
  await assert.rejects(
    queue(() => updateConfig("peerCommunicationEnabled", false)),
    /Peer communication is disabled/u,
  );
  assert.equal(deliveredReplies.length, 1);
  await assert.rejects(list(f.runtime, f.context), /Peer communication is disabled/u);
});

test("remote inventories are loaded once per reconciliation, including empty snapshots", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"), machine("two"), machine("three"));
  nextSnapshots = Array.from({ length: 6 }, () => snapshot([]));

  await list(f.runtime, f.context);

  assert.equal(outboundListCalls, 1);
  assert.equal(correspondenceListCalls, 1, "one shared correspondence inventory");
  const id = "33333333-3333-4333-8333-333333333333";
  const newRecord = {
    id,
    machine: machine("one"),
    dataRoot,
    session: self,
    claimId: "claim",
    recipientSession: "peer-B",
    digest: "a".repeat(64),
    envelope: "{}",
  };
  outboundInventory = [newRecord];
  currentOutbound = () => newRecord;
  outboundStatus = {
    dataRoot,
    id,
    digest: newRecord.digest,
    status: "accepted",
  };
  await list(f.runtime, f.context);
  assert.equal(outboundListCalls, 2, "a later invocation takes a fresh inventory");
  assert.equal(outboundReadCalls, 1, "the new record is visible next invocation");
  assert.equal(correspondenceListCalls, 2);
});

test("stale correspondence inventory entries are revalidated before polling", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  correspondences.push({
    id: "stale-correspondence",
    capability: "capability",
    acceptanceId: "acceptance",
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-B",
    recipientGeneration: "peer-B-generation",
    finalized: false,
  });
  currentCorrespondence = () => undefined;
  nextSnapshots = [snapshot([remote("peer-B")])];

  await list(f.runtime, f.context);

  assert.equal(
    endpointCalls.some((call) => call.action === "poll"),
    false,
  );
});

test("later machine skips correspondence finalized during earlier machine processing", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"), machine("two"));
  const first = {
    id: "first-correspondence",
    capability: "first-capability",
    acceptanceId: "first-acceptance",
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-B",
    recipientGeneration: "peer-B-generation",
    finalized: false,
  };
  const later = {
    id: "later-correspondence",
    capability: "later-capability",
    acceptanceId: "later-acceptance",
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
    finalized: false,
  };
  correspondences.push(first, later);
  const durable = new Map([
    [first.id, { ...first }],
    [later.id, { ...later }],
  ]);
  currentCorrespondence = (id) => durable.get(id);
  onEndpointCall = (action) => {
    if (action === "poll") {
      const current = durable.get(later.id);
      if (current) durable.set(later.id, { ...current, finalized: true });
    }
  };
  nextSnapshots = [
    snapshot([remote("peer-B", "peer-B-generation")]),
    snapshot([remote("peer-C", "peer-C-generation")]),
  ];

  await list(f.runtime, f.context);

  assert.equal(correspondenceListCalls, 1);
  assert.ok(
    endpointCalls.some((call) => call.action === "poll" && call.recipientSession === "peer-B"),
    "machine one processes the first correspondence and finalizes the later durable record",
  );
  assert.equal(
    endpointCalls.some((call) => call.action === "poll" && call.recipientSession === "peer-C"),
    false,
    "machine two rereads current state and does not poll the stale inventory candidate",
  );
});

test("outbound delivery pauses with federation and resumes using the current envelope", async (t) => {
  const f = fixture();
  t.after(f.close);
  const id = "22222222-2222-4222-8222-222222222222";
  const record = {
    build: support.HERDSMAN_BUILD,
    messagingProtocol: 1,
    id,
    fromSessionId: self,
    toSessionId: "peer-B",
    peerSource: { role: "manager" },
  };
  const digest = realTransport.peerPayloadDigest({ record, attachments: [] });
  const envelope = (generation: string) =>
    JSON.stringify({
      record,
      attachments: [],
      recipientClaimId: generation,
      correspondence: {
        messagingProtocol: 1,
        role: "manager",
        originSession: self,
        recipientSession: "peer-B",
        recipientGeneration: generation,
      },
    });
  const candidate = {
    id,
    machine: machine("one"),
    dataRoot,
    session: self,
    claimId: "outbound-claim",
    recipientSession: "peer-B",
    digest,
    envelope: envelope("old-generation"),
  };
  outboundInventory = [candidate];
  currentOutbound = () => ({
    ...candidate,
    envelope: envelope("current-generation"),
  });
  outboundStatus = { dataRoot, id, digest, status: "absent" };
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-B", "current-generation")])];

  updateConfig("peerFederationEnabled", false);
  await f.runtime.reconcileRemotePeers(f.context);
  assert.deepEqual(endpointCalls, []);
  assert.equal(outboundListCalls, 0);

  updateConfig("peerFederationEnabled", true);
  await f.runtime.reconcileRemotePeers(f.context);

  assert.deepEqual(acceptedEnvelopes, [envelope("current-generation")]);
});

test("later machine uses outbound retargeted during earlier machine processing", async (t) => {
  const f = fixture();
  t.after(f.close);
  const makeOutbound = (id: string, machineId: string, recipient: string) => {
    const record = {
      build: support.HERDSMAN_BUILD,
      messagingProtocol: 1,
      id,
      fromSessionId: self,
      toSessionId: recipient,
      peerSource: { role: "manager" },
    };
    const digest = realTransport.peerPayloadDigest({ record, attachments: [] });
    const envelope = (generation: string) =>
      JSON.stringify({
        record,
        attachments: [],
        recipientClaimId: generation,
        correspondence: {
          messagingProtocol: 1,
          role: "manager",
          originSession: self,
          recipientSession: recipient,
          recipientGeneration: generation,
        },
      });
    return {
      id,
      machine: machine(machineId),
      dataRoot,
      session: self,
      claimId: `${recipient}-claim`,
      recipientSession: recipient,
      digest,
      envelope,
    };
  };
  const first = makeOutbound("22222222-2222-4222-8222-222222222222", "one", "peer-B");
  const later = makeOutbound("33333333-3333-4333-8333-333333333333", "two", "peer-C");
  const durable = new Map([
    [first.id, { ...first, envelope: first.envelope("peer-B-generation") }],
    [later.id, { ...later, envelope: later.envelope("stale-generation") }],
  ]);
  outboundInventory = [first, later];
  currentOutbound = (id) => durable.get(id);
  onEndpointCall = (action) => {
    if (action === "status")
      durable.set(later.id, {
        ...later,
        envelope: later.envelope("peer-C-generation"),
      });
  };
  outboundStatus = (id: string) => ({
    dataRoot,
    id,
    digest: durable.get(id)?.digest,
    status: "absent",
  });
  machines.push(machine("one"), machine("two"));
  nextSnapshots = [snapshot([remote("peer-B")]), snapshot([remote("peer-C")])];

  await list(f.runtime, f.context);

  assert.deepEqual(acceptedEnvelopes, [
    first.envelope("peer-B-generation"),
    later.envelope("peer-C-generation"),
  ]);
  assert.equal(outboundListCalls, 1);
});

test("later machine skips outbound removed during earlier machine processing", async (t) => {
  const f = fixture();
  t.after(f.close);
  const makeOutbound = (id: string, machineId: string, recipient: string) => {
    const record = {
      build: support.HERDSMAN_BUILD,
      messagingProtocol: 1,
      id,
      fromSessionId: self,
      toSessionId: recipient,
      peerSource: { role: "manager" },
    };
    const digest = realTransport.peerPayloadDigest({ record, attachments: [] });
    const envelope = JSON.stringify({
      record,
      attachments: [],
      recipientClaimId: `${recipient}-generation`,
      correspondence: {
        messagingProtocol: 1,
        role: "manager",
        originSession: self,
        recipientSession: recipient,
        recipientGeneration: `${recipient}-generation`,
      },
    });
    return {
      id,
      machine: machine(machineId),
      dataRoot,
      session: self,
      claimId: `${recipient}-claim`,
      recipientSession: recipient,
      digest,
      envelope,
    };
  };
  const first = makeOutbound("55555555-5555-4555-8555-555555555555", "one", "peer-B");
  const later = makeOutbound("66666666-6666-4666-8666-666666666666", "two", "peer-C");
  const durable = new Map([
    [first.id, { ...first }],
    [later.id, { ...later }],
  ]);
  // Keep the cached inventory independent from current durable records.
  outboundInventory = [{ ...first }, { ...later }];
  currentOutbound = (id) => durable.get(id);
  onEndpointCall = (action) => {
    if (action === "status") durable.delete(later.id);
  };
  outboundStatus = (id: string) => ({
    dataRoot,
    id,
    digest: durable.get(id)?.digest,
    status: "absent",
  });
  machines.push(machine("one"), machine("two"));
  nextSnapshots = [snapshot([remote("peer-B")]), snapshot([remote("peer-C")])];

  await list(f.runtime, f.context);

  assert.deepEqual(
    endpointCalls.filter((call) => call.action === "status").map((call) => call.recipientSession),
    ["peer-B"],
  );
  assert.deepEqual(deliveries, [first.id]);
  assert.equal(outboundReadCalls, 2);
  assert.equal(outboundListCalls, 1);
});

test("removed outbound candidates are ignored after the delivery claim", async (t) => {
  const f = fixture();
  t.after(f.close);
  outboundInventory = [
    {
      id: "44444444-4444-4444-8444-444444444444",
      machine: machine("one"),
      dataRoot,
      session: self,
      claimId: "claim",
      recipientSession: "peer-B",
      digest: "a".repeat(64),
      envelope: "{}",
    },
  ];
  currentOutbound = () => undefined;
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-B")])];

  await list(f.runtime, f.context);

  assert.equal(outboundReadCalls, 1);
  assert.equal(
    endpointCalls.some((call) => call.action === "status"),
    false,
  );
});

test("background reconciliation skips discovery for empty and unrelated durable inventories", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));

  await f.runtime.reconcileRemotePeers(f.context);
  outboundInventory = [{ session: "another-session" }];
  correspondences.push(
    { originSession: "another-session", recipientSession: "peer-B" },
    { originSession: self, recipientSession: "peer-B", finalized: true },
    { originSession: self, recipientSession: "peer-B", role: "lead" },
  );
  await f.runtime.reconcileRemotePeers(f.context);

  assert.equal(outboundListCalls, 2);
  assert.equal(correspondenceListCalls, 2);
  assert.equal(peerPresenceListCalls, 0);
  assert.equal(localInventoryCalls, 0);
  assert.equal(machineListCalls, 0);
  assert.equal(probeCalls, 0);
});

test("recipient-only obligation repairs the local generation without remote discovery", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  correspondences.push({
    id: "recipient-correspondence",
    originSession: "peer-B",
    recipientSession: self,
    recipientGeneration: "old-local-generation",
  });

  await f.runtime.reconcileRemotePeers(f.context);

  assert.equal(correspondences[0].recipientGeneration, claim.id);
  assert.equal(peerPresenceListCalls, 1);
  assert.equal(localInventoryCalls, 0);
  assert.equal(machineListCalls, 0);
  assert.equal(probeCalls, 0);
});

test("background reconciliation polls without publishing routes or target bindings", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  probeImpl = async () => snapshot([remote("peer-C")]);
  correspondences.push({
    id: "active-correspondence",
    capability: "capability",
    originSession: self,
    originGeneration: "before-restart",
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
  });
  const entries = f.context.sessionManager.getEntries();
  const before = entries.slice();

  await f.runtime.reconcileRemotePeers(f.context);
  await f.runtime.reconcileRemotePeers(f.context);
  assert.deepEqual(
    endpointCalls.map((call) => call.action),
    ["recover", "poll", "ack", "poll"],
  );
  assert.equal(correspondences[0].originGeneration, claim.id);
  assert.deepEqual(
    deliveredReplies.map((reply) => reply.id),
    [cReply.id],
  );

  pendingCReply = { ...cReply, id: "later-reply-C", createdAt: 2 };
  await f.runtime.reconcileRemotePeers(f.context);
  assert.deepEqual(
    deliveredReplies.map((reply) => reply.id),
    [cReply.id, pendingCReply.id],
  );
  assert.ok(acknowledgedReplies.has(pendingCReply.id));
  assert.equal(localInventoryCalls, 0);
  assert.equal(machineListCalls, 3);
  assert.equal(probeCalls, 3);
  assert.deepEqual(entries, before);
  await assert.rejects(send(f.runtime, f.context, "peer-C"), /no_authorized_target/u);
  assert.equal(probeCalls, 3, "background observation did not publish a sendable route");
  const visible = await list(f.runtime, f.context);
  assert.equal(visible.details.peers[0]?.target, coordinatorTarget("manager", "peer-C"));
});

test("background reconciliation stops on opt-out and preserves the pending correspondence", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"), machine("two"));
  const record = {
    id: "active-correspondence",
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
  };
  correspondences.push({ ...record });
  probeImpl = async () => {
    updateConfig("peerFederationEnabled", false);
    return snapshot([remote("peer-C")]);
  };

  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(probeCalls, 1);
  assert.deepEqual(endpointCalls, []);
  assert.deepEqual(correspondences, [record]);
  updateConfig("peerFederationEnabled", true);
});

test("background refusal invalidates a route without letting overlapping discovery restore it", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"), machine("two"));
  nextSnapshots = [snapshot([remote("peer-C")]), snapshot([])];
  await list(f.runtime, f.context);
  correspondences.push({
    id: "active-correspondence",
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
  });

  const probing = gate<void>();
  const response = gate<Snapshot>();
  probeImpl = async (item) => {
    if (item.id === "one") return snapshot([remote("peer-C"), remote("never-bound")]);
    probing.resolve();
    return response.promise;
  };
  const discovering = list(f.runtime, f.context);
  await probing.promise;

  probeImpl = async (item) => {
    if (item.id === "one") throw new realTransport.PeerFederationDisabledError();
    return snapshot([]);
  };
  await f.runtime.reconcileRemotePeers(f.context);
  response.resolve(snapshot([remote("healthy-peer")]));
  const discovered = await discovering;
  const healthyTarget = coordinatorTarget("manager", "healthy-peer");
  assert.deepEqual(
    discovered.details.peers.map((peer) => peer.target),
    [healthyTarget],
  );
  assert.deepEqual(
    JSON.parse(discovered.content[0].text).peers.map((peer: { target: string }) => peer.target),
    [healthyTarget],
  );
  const boundSessions = f.context.sessionManager
    .getEntries()
    .filter((entry: any) => entry.customType === "pi-herdsman-coordinator-target-v1")
    .map((entry: any) => entry.data.sessionId);
  assert.deepEqual(boundSessions, ["peer-C", "healthy-peer"]);
  probeImpl = async () => snapshot([remote("healthy-peer")]);
  assert.equal((await send(f.runtime, f.context, "healthy-peer")).details.accepted, true);
  await assert.rejects(send(f.runtime, f.context, "peer-C"), /no_authorized_target/u);
  assert.deepEqual(diagnostics, []);
});

test("Lead rejects a bound remote peer that becomes managed", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  const peer = {
    ...remote("remote-lead"),
    role: "lead" as const,
    sessionKind: "ordinary" as const,
  };
  probeImpl = async () => ({
    ...snapshot([peer]),
    ordinaryLeadsComplete: true,
  });
  const discovered = await list(f.runtime, f.context);
  const discoveredPeer = discovered.details.peers[0];
  if (!discoveredPeer || !("target" in discoveredPeer))
    throw new Error("list_peers did not return a peer target");
  const target = discoveredPeer.target;
  probeImpl = async () => ({
    ...snapshot([{ ...peer, sessionKind: "managed" as const }]),
    ordinaryLeadsComplete: true,
  });
  await assert.rejects(
    f.runtime.peerMessage(
      "send",
      { action: "message", target, message: "test" },
      undefined,
      undefined,
      f.context,
    ),
    /Remote Manager changed/u,
  );
  assert.deepEqual(deliveries, []);
});

test("Lead send reports failed authorization predicates without rejecting a valid route", async (t) => {
  const unauthorized = fixture("lead");
  t.after(unauthorized.close);
  await assert.rejects(
    send(unauthorized.runtime, unauthorized.context, "missing-peer"),
    /\[no_authorized_target\]$/u,
  );

  const changed = fixture("lead");
  t.after(changed.close);
  changed.sender.role = "manager";
  await assert.rejects(
    send(changed.runtime, changed.context, "missing-peer"),
    /\[sender_role_changed\]$/u,
  );

  const valid = fixture("lead");
  t.after(valid.close);
  machines.push(machine("one"));
  const remoteLead = {
    ...remote("remote-lead"),
    role: "lead",
    sessionKind: "ordinary" as const,
  };
  nextSnapshots = [
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
  ];
  await list(valid.runtime, valid.context);
  assert.equal((await send(valid.runtime, valid.context, "remote-lead")).details?.accepted, true);
});

test("ambiguous remote routes are excluded and report route_ambiguous", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"), machine("two"));
  const remoteLead = {
    ...remote("ambiguous-peer"),
    role: "lead",
    sessionKind: "ordinary" as const,
  };
  nextSnapshots = [
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
  ];

  const peers = await list(f.runtime, f.context);
  assert.deepEqual(peers.details?.peers, []);
  assert.doesNotMatch(peers.content[0].text, /ambiguous-peer/u);
  await assert.rejects(send(f.runtime, f.context, "ambiguous-peer"), /\[route_ambiguous\]$/u);
});

test("published route remains sendable during refresh and a stale discovery cannot overwrite newer routes", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-old")])];
  await list(f.runtime, f.context);

  const held = gate<Snapshot>();
  const probeEntered = gate<void>();
  let refreshProbe = true;
  probeImpl = async () => {
    if (refreshProbe) {
      refreshProbe = false;
      probeEntered.resolve();
      return held.promise;
    }
    return snapshot([remote("peer-old")]);
  };
  const refreshing = list(f.runtime, f.context);
  await probeEntered.promise;
  const sent = await send(f.runtime, f.context, "peer-old");
  assert.equal(sent.details?.accepted, true);
  assert.deepEqual(correspondences[0].originDisplay, {
    name: "Local Research Manager",
    workspaceLabel: "project-alpha/main",
  });
  held.resolve(snapshot([remote("peer-old")]));
  await refreshing;

  const older = gate<Snapshot>();
  const newer = gate<Snapshot>();
  let calls = 0;
  probeImpl = async () => (calls++ === 0 ? older.promise : newer.promise);
  const oldDiscovery = list(f.runtime, f.context);
  const newDiscovery = list(f.runtime, f.context);
  newer.resolve(snapshot([remote("peer-newer")]));
  await newDiscovery;
  older.resolve(snapshot([remote("peer-stale")]));
  await oldDiscovery;
  assert.equal((await send(f.runtime, f.context, "peer-newer")).details?.accepted, true);
  await assert.rejects(send(f.runtime, f.context, "peer-stale"), /not found|unavailable/);
});

test("a rejected preflight does not supersede eligible discovery", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  const probing = gate<void>();
  const response = gate<Snapshot>();
  probeImpl = async () => {
    probing.resolve();
    return response.promise;
  };
  const valid = list(f.runtime, f.context);
  await probing.promise;

  await assert.rejects(list(f.runtime, f.context, AbortSignal.abort()), /no longer current/);
  response.resolve(snapshot([remote("healthy-peer")]));
  await valid;
  assert.equal(probeCalls, 1);
  assert.equal((await send(f.runtime, f.context, "healthy-peer")).details.accepted, true);
});

test("outbound correspondence merges newly captured partial origin metadata", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-old")]), snapshot([remote("peer-old")])];
  await list(f.runtime, f.context);
  const correspondence = realCorrespondence.createPeerCorrespondence({
    messagingProtocol: 1,
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-old",
    recipientGeneration: "peer-old-generation",
    acceptanceId: "acceptance-existing",
    originDisplay: { workspaceLabel: "remembered workspace" },
  });
  correspondences.push(correspondence);
  f.sender.workspaceLabel = "";
  const sent = await send(f.runtime, f.context, "peer-old");
  assert.equal(sent.details?.accepted, true);
  assert.deepEqual(outboundCorrespondence.originDisplay, {
    workspaceLabel: "remembered workspace",
    name: "Local Research Manager",
  });
});

test("Lead send does not reuse a Manager correspondence for the same remote session", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  const remoteLead = {
    ...remote("peer-old"),
    role: "lead",
    sessionKind: "ordinary" as const,
  };
  nextSnapshots = [
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
    { ...snapshot([remoteLead]), ordinaryLeadsComplete: true },
  ];
  await list(f.runtime, f.context);
  const managerCorrespondence = realCorrespondence.createPeerCorrespondence({
    originSession: self,
    originGeneration: claim.id,
    recipientSession: "peer-old",
    recipientGeneration: "peer-old-generation",
    acceptanceId: "manager-acceptance",
  });
  delete managerCorrespondence.role;
  correspondences.push(managerCorrespondence);

  const sent = await send(f.runtime, f.context, "peer-old");

  assert.equal(sent.details?.accepted, true);
  assert.equal(outboundCorrespondence.role, "lead");
  assert.equal(correspondences.length, 2);
  assert.equal(correspondences[0].role, undefined);
  assert.equal(correspondences[0].acceptanceId, "manager-acceptance");
});

test("reply receipt names the originating Lead correspondence role", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  correspondences.push({
    id: "lead-correspondence",
    role: "lead",
    originSession: "peer-old",
    originGeneration: "peer-old-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    replies: [],
  });

  const sent = await send(f.runtime, f.context, "peer-old");

  assert.match(
    sent.content?.[0]?.text ?? "",
    new RegExp(
      `^Reply queued for originating Lead ${coordinatorTarget("lead", "peer-old")} \\([0-9a-f-]+\\)\\.$`,
      "u",
    ),
  );
});

test("Manager reply enqueue avoids assignment authority lock while Lead still requires it", async (t) => {
  let managerLock: ReturnType<typeof acquireProcessLock> | undefined;
  const managerEntered = gate<void>();
  const manager = fixture("manager", async () => {
    managerLock = acquireProcessLock(supervision.projectAssignmentAuthorityLockPath());
    managerEntered.resolve();
    return { inline: { bytes: 10000 }, mailbox: { bytes: 10000 } };
  });
  t.after(manager.close);
  correspondences.push({
    id: "manager-lock-return",
    originSession: "origin-manager",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    finalized: false,
    replies: [],
  });
  const managerSending = send(manager.runtime, manager.context, "origin-manager");
  await managerEntered.promise;
  try {
    const sent = await managerSending;
    assert.equal(sent.details?.queued, true);
    assert.equal(queuedReplies.length, 1);
  } finally {
    managerLock?.release();
  }

  correspondences.length = 0;
  let leadLock: ReturnType<typeof acquireProcessLock> | undefined;
  const leadEntered = gate<void>();
  const lead = fixture("lead", async () => {
    leadLock = acquireProcessLock(supervision.projectAssignmentAuthorityLockPath());
    leadEntered.resolve();
    return { inline: { bytes: 10000 }, mailbox: { bytes: 10000 } };
  });
  t.after(lead.close);
  lead.sender.sessionKind = "ordinary";
  lead.sender.workspaceId = "route-test-workspace";
  lead.sender.socket = "/test-route-refresh.sock";
  lead.sender.group = {
    repoKey: assignment.repoKey,
    primaryWorkspaceId: "route-test-workspace",
  };
  correspondences.push({
    id: "lead-lock-return",
    originSession: "origin-lead",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    role: "lead",
    finalized: false,
    replies: [],
  });
  const leadSending = send(lead.runtime, lead.context, "origin-lead");
  await leadEntered.promise;
  try {
    await assert.rejects(leadSending, /Project assignment authority is in progress/u);
    assert.equal(queuedReplies.length, 0);
  } finally {
    leadLock?.release();
  }
});

test("list_peers projects exact reply-only correspondence targets without exposing capabilities", async (t) => {
  const f = fixture();
  t.after(f.close);
  const correspondence = {
    id: "corr-origin",
    capability: "secret-capability",
    originSession: "origin-manager",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    acceptanceId: "acceptance-id",
    originDisplay: {
      name: "Research Manager",
      workspaceLabel: "project-alpha/main",
    },
    finalized: false,
    replies: [],
  };
  correspondences.push(correspondence);

  const result = await list(f.runtime, f.context);
  assert.deepEqual(result.details?.peers, []);
  const expected = [
    {
      target: coordinatorTarget("manager", "origin-manager"),
      name: "Research Manager",
      workspace_label: "project-alpha/main",
    },
  ];
  assert.deepEqual(result.details?.reply_only, expected);
  assert.deepEqual(JSON.parse(result.content[0].text).reply_only, [...expected]);
  assert.doesNotMatch(result.content[0].text, /secret-capability|corr-origin/);
  assert.doesNotMatch(JSON.stringify(result.details), /secret-capability|corr-origin/);

  const sent = await send(f.runtime, f.context, "origin-manager");
  assert.equal(sent.details?.target, coordinatorTarget("manager", "origin-manager"));
  assert.equal(sent.details?.queued, true);
  assert.equal(queuedReplies.length, 1);
  assert.equal(queuedReplies[0][0].id, "corr-origin");

  for (const invalid of [
    { ...correspondence, finalized: true },
    { ...correspondence, recipientSession: "another-manager" },
    { ...correspondence, id: "corr-duplicate" },
  ]) {
    correspondences.length = 0;
    correspondences.push(invalid, ...(invalid.id === "corr-duplicate" ? [correspondence] : []));
    const excluded = await list(f.runtime, f.context);
    assert.equal(excluded.details?.reply_only, undefined);
    assert.equal(JSON.parse(excluded.content[0].text).reply_only, undefined);
  }

  correspondences.length = 0;
  correspondences.push({
    ...correspondence,
    recipientGeneration: "old-generation",
  });
  const recovered = await list(f.runtime, f.context);
  assert.deepEqual(recovered.details?.reply_only, [...expected]);
  assert.equal(correspondences[0].recipientGeneration, claim.id);
});

test("a discovered Manager is not duplicated in reply_only", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("origin-manager")])];
  correspondences.push({
    id: "corr-discovered-origin",
    capability: "secret-capability",
    originSession: "origin-manager",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    acceptanceId: "acceptance-id",
    finalized: false,
    replies: [],
  });
  const result = await list(f.runtime, f.context);
  assert.ok(
    result.details?.peers.some(
      (peer: any) => peer.target === coordinatorTarget("manager", "origin-manager"),
    ),
  );
  assert.equal(result.details?.reply_only, undefined);
});

test("a correspondence failure is isolated, deduplicated, and retried", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-B", "generation-1"), remote("peer-C", "generation-C")])];
  await list(f.runtime, f.context);

  correspondences.push(
    {
      id: "correspondence-B",
      capability: "capability-B",
      originSession: self,
      originGeneration: claim.id,
      recipientSession: "peer-B",
      recipientGeneration: "generation-1",
      finalized: false,
    },
    {
      id: "correspondence-C",
      capability: "capability-C",
      originSession: self,
      originGeneration: claim.id,
      recipientSession: "peer-C",
      recipientGeneration: "generation-C",
      finalized: false,
    },
  );
  failRecoveryForB = true;
  failNextDiagnosticAppend = true;
  probeImpl = async () =>
    snapshot([remote("peer-B", "generation-2"), remote("peer-C", "generation-C")]);
  const first = await list(f.runtime, f.context);
  assert.equal(first.details?.remote_diagnostics, undefined);
  assert.equal(diagnostics.length, 0, "failed diagnostic append is contained");
  assert.equal(deliveredReplies.length, 1);
  assert.equal(deliveredReplies[0].id, cReply.id);
  assert.ok(
    endpointCalls.some((call) => call.action === "poll" && call.recipientSession === "peer-C"),
  );
  assert.ok(
    endpointCalls.some((call) => call.action === "ack" && call.recipientSession === "peer-C"),
  );

  await list(f.runtime, f.context);
  assert.equal(diagnostics.length, 1, "recovery error is reported after append succeeds");
  assert.match(String(diagnostics[0]), /injected recipient recovery failure/);
  await list(f.runtime, f.context);
  assert.equal(diagnostics.length, 1, "same B recovery error is reported once");
  assert.equal(diagnosticAttempts, 2, "failed append is retried once, then deduplicated");
  assert.equal(deliveredReplies.length, 1, "C's acknowledged reply is not redelivered");

  failRecoveryForB = false;
  await list(f.runtime, f.context);
  assert.equal(correspondences[0].recipientGeneration, "generation-2");
  assert.equal(diagnostics.length, 1);
  assert.ok(
    endpointCalls.some(
      (call) => call.action === "recover-recipient" && call.recipientSession === "peer-B",
    ),
  );
  const sent = await send(f.runtime, f.context, "peer-B");
  assert.equal(sent.details?.accepted, true);
});

test("aborted correspondence recovery stops later correspondence processing", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("peer-B", "generation-1"), remote("peer-C", "generation-C")])];
  await list(f.runtime, f.context);
  correspondences.push(
    {
      id: "correspondence-B",
      capability: "capability-B",
      originSession: self,
      originGeneration: claim.id,
      recipientSession: "peer-B",
      recipientGeneration: "generation-1",
      finalized: false,
    },
    {
      id: "correspondence-C",
      capability: "capability-C",
      originSession: self,
      originGeneration: claim.id,
      recipientSession: "peer-C",
      recipientGeneration: "generation-C",
      finalized: false,
    },
  );

  const controller = new AbortController();
  failRecoveryForB = true;
  abortRecoveryForB = () => controller.abort();
  probeImpl = async () =>
    snapshot([remote("peer-B", "generation-2"), remote("peer-C", "generation-C")]);
  const result = await list(f.runtime, f.context, controller.signal);

  assert.equal(controller.signal.aborted, true);
  assert.equal(result.details?.remote_diagnostics, undefined);
  assert.deepEqual(diagnostics, []);
  assert.ok(
    endpointCalls.some(
      (call) => call.action === "recover-recipient" && call.recipientSession === "peer-B",
    ),
  );
  assert.equal(
    endpointCalls.some((call) => call.recipientSession === "peer-C"),
    false,
  );
  assert.deepEqual(deliveredReplies, []);
});

test("reachability and probe failures have distinct remote diagnostics", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("unreachable", false), machine("probe-failed"));
  probeImpl = async (item) => {
    if (item.id === "probe-failed") throw new Error("injected probe failure");
    return snapshot([]);
  };
  const result = await list(f.runtime, f.context);
  assert.deepEqual(result.details?.remote_diagnostics, [
    { machine: "unreachable", reason: "herdr_not_reachable" },
    { machine: "probe-failed", reason: "probe_failed" },
  ]);
  assert.deepEqual(
    JSON.parse(result.content[0].text).remote_diagnostics,
    result.details?.remote_diagnostics,
  );
  assert.doesNotMatch(JSON.stringify(result.details?.remote_diagnostics), /\.example|injected/u);
});

test("machine-list failures are reported without exposing transport details", async (t) => {
  const f = fixture();
  t.after(f.close);
  listMachinesImpl = async () => {
    throw new Error("ssh://user:secret@private-target");
  };
  const result = await list(f.runtime, f.context);
  assert.deepEqual(result.details?.remote_diagnostics, [{ reason: "machine_list_failed" }]);
  assert.doesNotMatch(result.content[0].text, /secret|private-target|ssh:/u);
});

test("build diagnostics exclude unverified and incompatible peers but retain compatible peers", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  const mismatchedBuild = {
    ...support.OTHER_HERDSMAN_BUILD,
    version: "0.34.0\nuntrusted",
  };
  probeImpl = async () =>
    snapshot([
      {
        ...remote("old-peer"),
        name: "Old worker",
        build: mismatchedBuild,
        messagingProtocol: undefined,
      },
      { ...remote("missing-build"), name: "Missing build", build: undefined },
      {
        ...remote("invalid-build"),
        name: "Invalid build",
        build: { version: "x", sha256: "bad" },
      },
      { ...remote("unsupported-peer"), name: "Unsupported peer", messagingProtocol: 2 },
      { ...remote("malformed-peer"), name: "Malformed peer", messagingProtocol: 0 },
      remote("compatible-peer", undefined, mismatchedBuild),
    ]);
  const result = await list(f.runtime, f.context);
  assert.deepEqual(
    result.details?.peers.map((peer: any) => peer.target),
    [coordinatorTarget("manager", "compatible-peer")],
  );
  assert.deepEqual(result.details?.remote_diagnostics, [
    {
      machine: "one",
      reason: "messaging_protocol_unverified",
      peer: "Old worker",
    },
    { machine: "one", reason: "messaging_protocol_unverified", peer: "Missing build" },
    { machine: "one", reason: "messaging_protocol_unverified", peer: "Invalid build" },
    { machine: "one", reason: "messaging_protocol_unsupported", peer: "Unsupported peer" },
    { machine: "one", reason: "messaging_protocol_unverified", peer: "Malformed peer" },
  ]);
  assert.deepEqual(
    JSON.parse(result.content[0].text).remote_diagnostics,
    result.details?.remote_diagnostics,
  );
  assert.equal("unavailable_machines" in result.details!, false);
});

test("remote diagnostics are capped and report the omitted count in both result projections", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  probeImpl = async () =>
    snapshot(
      Array.from({ length: 25 }, (_, index) => ({
        ...remote(`missing-build-${index}`),
        build: undefined,
      })),
    );

  const result = await list(f.runtime, f.context);

  assert.equal(result.details?.remote_diagnostics?.length, 20);
  assert.equal(result.details?.remote_diagnostics_omitted, 5);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    self: { role: "manager" },
    peers: [],
    remote_diagnostics: result.details?.remote_diagnostics,
    remote_diagnostics_omitted: 5,
  });
});

test("incomplete ordinary-Lead scans are diagnosed and complete empty scans are quiet", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  const remoteLead = {
    ...remote("unverified-lead"),
    role: "lead",
    sessionKind: "ordinary" as const,
  };
  probeImpl = async () => ({
    ...snapshot([remoteLead]),
    ordinaryLeadsComplete: false,
  });
  const incomplete = await list(f.runtime, f.context);
  assert.deepEqual(incomplete.details?.peers, []);
  assert.deepEqual(incomplete.details?.remote_diagnostics, [
    { machine: "one", reason: "eligibility_unverified" },
  ]);

  probeImpl = async () => ({ ...snapshot([]), ordinaryLeadsComplete: true });
  const complete = await list(f.runtime, f.context);
  assert.equal(complete.details?.remote_diagnostics, undefined);
});

test("incomplete ordinary-Lead scans retain prior verified routes", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  const remoteLead = {
    ...remote("previously-verified-peer"),
    role: "lead",
    sessionKind: "ordinary" as const,
  };
  probeImpl = async () => ({
    ...snapshot([remoteLead]),
    ordinaryLeadsComplete: true,
  });
  const complete = await list(f.runtime, f.context);
  assert.deepEqual(
    complete.details?.peers.map((peer: any) => peer.target),
    [coordinatorTarget("lead", "previously-verified-peer")],
  );

  probeImpl = async () => ({
    ...snapshot([remoteLead]),
    ordinaryLeadsComplete: false,
  });
  const incomplete = await list(f.runtime, f.context);
  assert.deepEqual(incomplete.details?.peers, []);
  assert.deepEqual(incomplete.details?.remote_diagnostics, [
    { machine: "one", reason: "eligibility_unverified" },
  ]);
  await assert.rejects(
    send(f.runtime, f.context, "previously-verified-peer"),
    /Remote Manager changed/u,
  );

  probeImpl = async () => ({
    ...snapshot([remoteLead]),
    ordinaryLeadsComplete: true,
  });
  assert.equal(
    (await send(f.runtime, f.context, "previously-verified-peer")).details?.accepted,
    true,
  );
});

test("managed assigned local Leads do not discover or probe remote peers", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([])];
  supervision.writeProjectAssignment(supervision.supervisionRuntime(), assignment);
  t.after(() =>
    supervision.removeProjectAssignment(
      supervision.supervisionRuntime(),
      assignment.repoKey,
      assignment.branch,
    ),
  );
  f.sender.sessionKind = "managed";
  f.sender.workspaceId = "route-test-workspace";
  f.sender.socket = "/test-route-refresh.sock";
  f.sender.group = {
    repoKey: assignment.repoKey,
    primaryWorkspaceId: "route-test-workspace",
  };

  await list(f.runtime, f.context);
  assert.equal(nextSnapshots.length, 1, "managed Lead skips remote probe");

  assert.equal(
    supervision.globalProjectAssignmentSnapshot().get(self)?.length,
    1,
    "managed Lead is assigned in the authoritative snapshot",
  );
});

test("ordinary assigned local Leads do not discover or probe remote peers", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([])];
  supervision.writeProjectAssignment(supervision.supervisionRuntime(), assignment);
  t.after(() =>
    supervision.removeProjectAssignment(
      supervision.supervisionRuntime(),
      assignment.repoKey,
      assignment.branch,
    ),
  );

  assert.equal(f.sender.sessionKind, "ordinary");
  await assert.rejects(list(f.runtime, f.context), /eligibility could not be verified/);

  assert.equal(nextSnapshots.length, 1, "assigned ordinary Lead skips remote probe");
  assert.equal(
    supervision.globalProjectAssignmentSnapshot().get(self)?.length,
    1,
    "ordinary Lead has a nonempty authoritative assignment",
  );
  correspondences.push({
    id: "assigned-lead-return",
    capability: "secret",
    originSession: "origin-lead",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    role: "lead",
    finalized: false,
    replies: [],
  });
  await assert.rejects(send(f.runtime, f.context, "origin-lead"));
  assert.equal(queuedReplies.length, 0);
});

test("Lead reply is rejected when assignment changes during async preparation", async (t) => {
  const entered = gate<void>();
  const preparation = gate<any>();
  const f = fixture("lead", async () => {
    entered.resolve();
    return preparation.promise;
  });
  t.after(f.close);
  f.sender.sessionKind = "ordinary";
  f.sender.workspaceId = "route-test-workspace";
  f.sender.socket = "/test-route-refresh.sock";
  f.sender.group = {
    repoKey: assignment.repoKey,
    primaryWorkspaceId: "route-test-workspace",
  };
  correspondences.push({
    id: "ordinary-lead-return",
    capability: "secret",
    originSession: "origin-lead",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: claim.id,
    role: "lead",
    finalized: false,
    replies: [],
  });

  const replying = send(f.runtime, f.context, "origin-lead");
  await entered.promise;
  supervision.writeProjectAssignment(supervision.supervisionRuntime(), assignment);
  t.after(() =>
    supervision.removeProjectAssignment(
      supervision.supervisionRuntime(),
      assignment.repoKey,
      assignment.branch,
    ),
  );
  preparation.resolve({ inline: { bytes: 10000 }, mailbox: { bytes: 10000 } });

  await assert.rejects(replying, /authority changed/);
  assert.equal(queuedReplies.length, 0);
});

test("cross-role correspondences cannot recover generations, become reply-only, or poll and ACK", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  machines.push(machine("one"));
  nextSnapshots = [snapshot([remote("cross-role-peer")])];
  const localRecipient = {
    id: "manager-correspondence-to-local",
    capability: "local-capability",
    role: "manager",
    originSession: "manager-origin",
    originGeneration: "origin-generation",
    recipientSession: self,
    recipientGeneration: "old-local-generation",
    finalized: false,
    replies: [],
  };
  const localOrigin = {
    id: "manager-correspondence-from-local",
    capability: "remote-capability",
    role: "manager",
    originSession: self,
    originGeneration: "old-local-generation",
    recipientSession: "cross-role-peer",
    recipientGeneration: "old-remote-generation",
    finalized: false,
    replies: [],
  };
  correspondences.push(localRecipient, localOrigin);

  const result = await list(f.runtime, f.context);

  assert.equal(localRecipient.recipientGeneration, "old-local-generation");
  assert.equal(localOrigin.originGeneration, "old-local-generation");
  assert.equal(localOrigin.recipientGeneration, "old-remote-generation");
  assert.equal(result.details?.reply_only, undefined);
  assert.equal(
    endpointCalls.some((call) =>
      ["recover", "recover-recipient", "poll", "ack"].includes(call.action),
    ),
    false,
  );
});

test("partial discovery refreshes healthy routes, retains unavailable routes, and fails closed on conflicts", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("healthy"), machine("offline"));
  nextSnapshots = [
    snapshot([remote("healthy-peer", "old-healthy")]),
    snapshot([remote("offline-peer", "offline-generation")]),
  ];
  await list(f.runtime, f.context);
  machines[1] = machine("offline", false);

  const changed = snapshot([
    remote("healthy-peer", "new-healthy"),
    remote("offline-peer", "offline-generation"),
  ]);
  probeImpl = async (item) =>
    item.id === "healthy" ? changed : Promise.reject(new Error("offline"));
  const partial = await list(f.runtime, f.context);
  assert.deepEqual(partial.details?.remote_diagnostics, [
    { machine: "offline", reason: "herdr_not_reachable" },
  ]);
  assert.equal((await send(f.runtime, f.context, "healthy-peer")).details?.accepted, true);

  probeImpl = async (item) =>
    item.id === "healthy"
      ? snapshot([remote("offline-peer", "offline-generation")])
      : Promise.reject(new Error("offline"));
  await list(f.runtime, f.context);
  await assert.rejects(send(f.runtime, f.context, "offline-peer"), /not found|ambiguous/);
});

test("fresh send-time probe rechecks both bridge and peer protocol before writing", async (t) => {
  const f = fixture();
  t.after(f.close);
  machines.push(machine("one"));
  const peer = { ...remote("peer"), messagingProtocol: undefined };
  const bridged = {
    ...snapshot([peer]),
    build: support.OTHER_HERDSMAN_BUILD,
  };
  nextSnapshots = [bridged];
  assert.deepEqual(
    (await list(f.runtime, f.context)).details.peers.map((entry: any) => entry.target),
    [coordinatorTarget("manager", "peer")],
  );
  for (const changed of [
    { ...bridged, peers: [{ ...peer, build: support.OTHER_HERDSMAN_BUILD }] },
    { ...bridged, peers: [{ ...peer, messagingProtocol: 2 }] },
    { ...bridged, messagingProtocol: 2 },
  ]) {
    probeImpl = async () => changed;
    await assert.rejects(send(f.runtime, f.context, "peer"), /messaging protocol/i);
  }
  assert.equal(acceptedEnvelopes.length, 0);
  probeImpl = async () => bridged;
  await send(f.runtime, f.context, "peer");
  assert.equal(JSON.parse(acceptedEnvelopes[0]!).record.messagingProtocol, 1);
});

const writeSelfCoordinationState = (f: ReturnType<typeof fixture>, role: "lead" | "manager") => {
  supervision.writeLeadCoordinationState(supervision.supervisionRuntime(f.sender.socket), {
    version: 1,
    build: support.HERDSMAN_BUILD,
    role,
    piSessionId: self,
    instanceId: f.sender.instanceId,
    updatedAt: 1,
  });
};

const activateSelfManager = (f: ReturnType<typeof fixture>) => {
  writeSelfCoordinationState(f, "manager");
  const lease = supervision.claimManagerLease(
    {
      build: support.HERDSMAN_BUILD,
      piSessionId: self,
      paneId: f.sender.paneId,
      tabId: f.sender.tabId,
      workspaceId: f.sender.workspaceId,
      repoKey: assignment.repoKey,
      canonicalRepoKey: assignment.repoKey,
    },
    supervision.supervisionRuntime(f.sender.socket),
  );
  Object.assign(f.manager, lease.descriptor);
  return lease;
};

test("mixed federated discovery and send from Manager to verified independent Lead", async (t) => {
  const f = fixture("manager");
  t.after(f.close);
  const lease = activateSelfManager(f);
  t.after(() => {
    try {
      lease.release();
    } catch {}
  });
  machines.push(machine("one"));
  const snap = {
    ...snapshot([
      {
        role: "lead",
        piSessionId: "remote-lead",
        claim: { id: "remote-lead-generation" },
        build: support.HERDSMAN_BUILD,
        sessionKind: "ordinary" as const,
        workspaceId: "remote-ws",
        independentLead: true,
      },
    ]),
    ordinaryLeadsComplete: true,
  };
  nextSnapshots = [snap, snap];
  const listed = await list(f.runtime, f.context);
  assert.equal(listed.details.peers.length, 1);
  assert.match(listed.details.peers[0]!.target, /^lead:/u);
  const result: any = await f.runtime.peerMessage(
    "send",
    { action: "message", target: listed.details.peers[0]!.target, message: "hello lead" },
    undefined,
    undefined,
    f.context,
  );
  assert.equal(result.details.accepted, true);
  const envelope = JSON.parse(acceptedEnvelopes[0]!);
  assert.equal(envelope.record.peerSource.role, "manager");
  assert.equal(envelope.record.recipientRole, "lead");
  assert.equal(envelope.correspondence.originRole, "manager");
  assert.equal(envelope.correspondence.recipientRole, "lead");
});

test("mixed federated discovery and send from independent Lead to active Manager", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  writeSelfCoordinationState(f, "lead");
  machines.push(machine("one"));
  const snap = snapshot([
    {
      role: "manager",
      piSessionId: "remote-manager",
      claim: { id: "remote-manager-generation" },
      build: support.HERDSMAN_BUILD,
      workspaceId: "remote-ws",
      activeManager: true,
    },
  ]);
  nextSnapshots = [snap, snap];
  const listed = await list(f.runtime, f.context);
  assert.equal(listed.details.peers.length, 1);
  assert.match(listed.details.peers[0]!.target, /^manager:/u);
  const result: any = await f.runtime.peerMessage(
    "send",
    { action: "message", target: listed.details.peers[0]!.target, message: "hello manager" },
    undefined,
    undefined,
    f.context,
  );
  assert.equal(result.details.accepted, true);
  const envelope = JSON.parse(acceptedEnvelopes[0]!);
  assert.deepEqual(envelope.record.peerSource, { role: "lead", remoteOrdinary: true });
  assert.equal(envelope.record.recipientRole, "manager");
  assert.equal(envelope.correspondence.originRole, "lead");
  assert.equal(envelope.correspondence.recipientRole, "manager");
});

test("mixed federated peers without verified endpoint flags are not discovered", async (t) => {
  const f = fixture("manager");
  t.after(f.close);
  const lease = activateSelfManager(f);
  t.after(() => {
    try {
      lease.release();
    } catch {}
  });
  machines.push(machine("one"));
  nextSnapshots = [
    {
      ...snapshot([
        {
          role: "lead",
          piSessionId: "remote-lead",
          claim: { id: "remote-lead-generation" },
          build: support.HERDSMAN_BUILD,
          sessionKind: "ordinary" as const,
          workspaceId: "remote-ws",
        },
      ]),
      ordinaryLeadsComplete: true,
    },
  ];
  assert.deepEqual((await list(f.runtime, f.context)).details.peers, []);

  const f2 = fixture("lead");
  t.after(f2.close);
  writeSelfCoordinationState(f2, "lead");
  machines.push(machine("one"));
  nextSnapshots = [
    snapshot([
      {
        role: "manager",
        piSessionId: "remote-manager",
        claim: { id: "remote-manager-generation" },
        build: support.HERDSMAN_BUILD,
        workspaceId: "remote-ws",
      },
    ]),
  ];
  assert.deepEqual((await list(f2.runtime, f2.context)).details.peers, []);
});

const claimRevokingManagerLease = (f: ReturnType<typeof fixture>) =>
  supervision.claimManagerLease(
    {
      build: support.HERDSMAN_BUILD,
      piSessionId: randomUUID(),
      paneId: "revoking-pane",
      tabId: "revoking-tab",
      workspaceId: "route-test-workspace",
      repoKey: assignment.repoKey,
      canonicalRepoKey: assignment.repoKey,
    },
    supervision.supervisionRuntime(f.sender.socket),
  );

test("reconciliation does not retransmit a queued mixed request after origin revocation", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  writeSelfCoordinationState(f, "lead");
  updateConfig("peerFederationEnabled", true);
  machines.push(machine("one"));
  const id = "44444444-4444-4444-8444-444444444444";
  const record = {
    version: 2 as const,
    build: support.HERDSMAN_BUILD,
    id,
    leaseId: "local-generation",
    kind: "peer_message" as const,
    fromSessionId: self,
    toSessionId: "peer-mgr",
    leadSessionId: self,
    peerSource: { role: "lead" as const, remoteOrdinary: true as const },
    recipientRole: "manager" as const,
    text: "queued while independent",
    createdAt: 1,
  };
  const digest = realTransport.peerPayloadDigest({ record, attachments: [] });
  const envelope = JSON.stringify({
    record,
    attachments: [],
    recipientClaimId: "peer-mgr-generation",
    correspondence: {
      id: "55555555-5555-4555-8555-555555555555",
      capability: "f".repeat(64),
      originRole: "lead",
      recipientRole: "manager",
      originSession: self,
      originGeneration: "local-generation",
      recipientSession: "peer-mgr",
      recipientGeneration: "peer-mgr-generation",
      acceptanceId: id,
      replies: [],
    },
  });
  const candidate = {
    id,
    machine: machine("one"),
    dataRoot,
    session: self,
    claimId: "local-generation",
    recipientSession: "peer-mgr",
    digest,
    envelope,
  };
  realTransport.persistRemotePeerOutbound(candidate);
  outboundInventory = [candidate];
  currentOutbound = () => candidate;
  outboundStatus = { dataRoot, id, digest, status: "absent" };
  const snapMgr = snapshot([
    {
      role: "manager",
      piSessionId: "peer-mgr",
      claim: { id: "peer-mgr-generation" },
      build: support.HERDSMAN_BUILD,
      workspaceId: "remote-ws",
      activeManager: true,
    },
  ]);
  const revoking = claimRevokingManagerLease(f);
  t.after(() => {
    try {
      revoking.release();
    } catch {}
  });
  try {
    nextSnapshots = [snapMgr];
    await f.runtime.reconcileRemotePeers(f.context);
    assert.deepEqual(acceptedEnvelopes, [], "revoked origin must not retransmit");
    assert.ok(realTransport.readRemotePeerOutbound(id), "pending outbound is preserved");
    outboundStatus = { dataRoot, id, digest, status: "accepted" };
    nextSnapshots = [snapMgr];
    await f.runtime.reconcileRemotePeers(f.context);
    assert.equal(realTransport.readRemotePeerOutbound(id), undefined);
    assert.deepEqual(acceptedEnvelopes, []);
  } finally {
    revoking.release();
  }
  realTransport.persistRemotePeerOutbound(candidate);
  outboundStatus = { dataRoot, id, digest, status: "absent" };
  nextSnapshots = [snapMgr];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.deepEqual(acceptedEnvelopes, [envelope]);
});

test("reconciliation does not poll or commit replies after origin revocation", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  writeSelfCoordinationState(f, "lead");
  machines.push(machine("one"));
  correspondences.push({
    id: "66666666-6666-4666-8666-666666666666",
    capability: "f".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: self,
    originGeneration: "local-generation",
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
    acceptanceId: "77777777-7777-4777-8777-777777777777",
    finalized: false,
    replies: [],
  });
  const snapC = snapshot([
    {
      role: "manager",
      piSessionId: "peer-C",
      claim: { id: "peer-C-generation" },
      build: support.HERDSMAN_BUILD,
      workspaceId: "remote-ws",
      activeManager: true,
    },
  ]);
  const revoking = claimRevokingManagerLease(f);
  t.after(() => {
    try {
      revoking.release();
    } catch {}
  });
  try {
    nextSnapshots = [snapC];
    await f.runtime.reconcileRemotePeers(f.context);
    assert.equal(
      endpointCalls.some((call) => call.action === "poll"),
      false,
    );
    assert.deepEqual(deliveredReplies, []);
  } finally {
    revoking.release();
  }
  nextSnapshots = [snapC];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(deliveredReplies.length, 1);
  assert.equal(
    endpointCalls.some((call) => call.action === "ack"),
    true,
  );
});

test("changed-role recipient generations are not repaired", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  const changedRole = {
    id: "88888888-8888-4888-8888-888888888888",
    capability: "f".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: "other-lead-session",
    originGeneration: "other-generation",
    recipientSession: self,
    recipientGeneration: "stale-gen",
    acceptanceId: "99999999-9999-4999-8999-999999999999",
    finalized: false,
    replies: [],
  };
  correspondences.push(changedRole);
  await list(f.runtime, f.context);
  assert.equal(changedRole.recipientGeneration, "stale-gen");
});

test("incomplete Lead scan is diagnosed for Managers and retains verified routes", async (t) => {
  const f = fixture("manager");
  t.after(f.close);
  const lease = activateSelfManager(f);
  t.after(() => {
    try {
      lease.release();
    } catch {}
  });
  machines.push(machine("one"));
  const leadPeer = {
    role: "lead",
    piSessionId: "peer-lead",
    claim: { id: "peer-lead-generation" },
    build: support.HERDSMAN_BUILD,
    sessionKind: "ordinary" as const,
    workspaceId: "remote-ws",
    independentLead: true,
  };
  const managerPeer = remote("peer-mgr");
  const complete = { ...snapshot([leadPeer, managerPeer]), ordinaryLeadsComplete: true };
  const incomplete = { ...snapshot([leadPeer, managerPeer]), ordinaryLeadsComplete: false };
  probeImpl = async () => complete;
  const first = await list(f.runtime, f.context);
  assert.equal(first.details.peers.length, 2);
  const leadTarget = first.details.peers.find((peer: any) =>
    peer.target.startsWith("lead:"),
  )!.target;
  probeImpl = async () => incomplete;
  const second = await list(f.runtime, f.context);
  assert.deepEqual(
    second.details.peers.map((peer: any) => peer.target),
    [coordinatorTarget("manager", "peer-mgr")],
  );
  assert.ok(
    second.details.remote_diagnostics?.some(
      (diagnostic: any) =>
        diagnostic.machine === "one" && diagnostic.reason === "eligibility_unverified",
    ),
    "incomplete Lead scan is diagnosed for Manager callers",
  );
  probeImpl = async () => complete;
  const leadSend: any = await f.runtime.peerMessage(
    "send",
    { action: "message", target: leadTarget, message: "still verified" },
    undefined,
    undefined,
    f.context,
  );
  assert.equal(leadSend.details.accepted, true);
});

test("revocation during poll writes no reply files, inbox entry, or ACK", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  writeSelfCoordinationState(f, "lead");
  machines.push(machine("one"));
  correspondences.push({
    id: "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    capability: "f".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: self,
    originGeneration: "local-generation",
    recipientSession: "peer-C",
    recipientGeneration: "peer-C-generation",
    acceptanceId: "bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    finalized: false,
    replies: [],
  });
  const attachment = {
    name: "notes.txt",
    marker: "<notes>",
    text: "reply evidence",
    sha256: createHash("sha256").update("reply evidence", "utf8").digest("hex"),
  };
  pendingCReply = {
    id: "reply-with-attachment",
    text: "see <notes>",
    digest: realTransport.peerPayloadDigest({ text: "see <notes>", attachments: [attachment] }),
    attachments: [attachment],
    createdAt: 9,
    acknowledged: false,
  } as never;
  const snapC = snapshot([
    {
      role: "manager",
      piSessionId: "peer-C",
      claim: { id: "peer-C-generation" },
      build: support.HERDSMAN_BUILD,
      workspaceId: "remote-ws",
      activeManager: true,
    },
  ]);
  let revoking: ReturnType<typeof supervision.claimManagerLease> | undefined;
  t.after(() => {
    try {
      revoking?.release();
    } catch {}
  });
  let revokeArmed = true;
  onEndpointCall = (action) => {
    if (action === "poll" && revokeArmed) {
      revokeArmed = false;
      revoking = claimRevokingManagerLease(f);
    }
  };
  nextSnapshots = [snapC];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(existsSync(peerAttachmentPath("notes.txt", "reply evidence")), false);
  assert.deepEqual(deliveredReplies, []);
  assert.equal(
    endpointCalls.some((call) => call.action === "ack"),
    false,
  );
  revoking!.release();
  revoking = undefined;
  nextSnapshots = [snapC];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(existsSync(peerAttachmentPath("notes.txt", "reply evidence")), true);
  assert.equal(deliveredReplies.length, 1);
  assert.equal(
    endpointCalls.some((call) => call.action === "ack"),
    true,
  );
});

test("revocation during async recovery prevents polling", async (t) => {
  const f = fixture("lead");
  t.after(f.close);
  writeSelfCoordinationState(f, "lead");
  machines.push(machine("one"));
  correspondences.push({
    id: "ccccccc3-cccc-4ccc-8ccc-cccccccccccc",
    capability: "f".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: self,
    originGeneration: "local-generation",
    recipientSession: "peer-C",
    recipientGeneration: "stale-generation",
    acceptanceId: "ddddddd4-dddd-4ddd-8ddd-dddddddddddd",
    finalized: false,
    replies: [],
  });
  const snapC = snapshot([
    {
      role: "manager",
      piSessionId: "peer-C",
      claim: { id: "peer-C-generation" },
      build: support.HERDSMAN_BUILD,
      workspaceId: "remote-ws",
      activeManager: true,
    },
  ]);
  let revoking: ReturnType<typeof supervision.claimManagerLease> | undefined;
  t.after(() => {
    try {
      revoking?.release();
    } catch {}
  });
  onEndpointCall = (action) => {
    if (action === "recover-recipient" && !revoking) revoking = claimRevokingManagerLease(f);
  };
  nextSnapshots = [snapC];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(
    endpointCalls.some((call) => call.action === "poll"),
    false,
  );
  assert.deepEqual(deliveredReplies, []);
  revoking!.release();
  revoking = undefined;
  nextSnapshots = [snapC];
  await f.runtime.reconcileRemotePeers(f.context);
  assert.equal(deliveredReplies.length, 1);
});
