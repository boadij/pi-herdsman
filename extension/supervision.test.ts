import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import support, { PI_AGENT_ROOT, realFs } from "./support.ts";
import {
  acquireCoordinatorAdmission,
  acquireProcessLock,
  ProcessLockOccupiedError,
  readManagerLockStatus,
} from "./lock.ts";
import { test } from "node:test";
import { readPeerPolicy, updateConfig } from "./config.ts";
const {
  chiefMessagePath,
  chiefMessageBytes,
  COORDINATION_INBOX_SCAN_LIMIT,
  COORDINATION_MESSAGE_MAX_BYTES,
  COORDINATION_MESSAGE_KINDS,
  chiefMessageQuarantined,
  chiefLeaseIsHeld,
  claimChiefLease,
  claimManagerLease,
  claimManagerStartupLock,
  writeCoordinatorStartAttempt,
  readCoordinatorStartAttempt,
  getPendingCoordinatorStartAttempt,
  claimCoordinatorStartAttempt,
  reportCoordinatorStartupFailure,
  settleCoordinatorStartAttempt,
  listCoordinatorStartupRecords,
  readCoordinatorStartupRecord,
  settleCoordinatorStartupRecord,
  matchesStartupAttestation,
  writeManagerRecoveryReference,
  readManagerRecoveryReference,
  removeManagerRecoveryReference,
  managerAuthorityDirectory,
  managerDescriptorPath,
  readManagerDescriptor,
  readManagerDescriptorStatus,
  listManagerDescriptors,
  hasAccountManagerSession,
  sameChiefDescriptor,
  sameManagerDescriptor,
  writeProjectAssignment,
  writeProjectAssignmentAfter,
  readProjectAssignment,
  listProjectAssignments,
  removeProjectAssignment,
  retireProjectAssignment,
  listPendingRetirements,
  removePendingRetirement,
  removeProjectMessagesForAssignment,
  recoverStaleProjectMessages,
  projectAssignmentPath,
  projectWorkSnapshot,
  projectMessageBytes,
  writeProjectMessage,
  listProjectMessages,
  listProjectMessageHeaders,
  mightHaveProjectMessages,
  readProjectMessage,
  findProjectAssignmentBySession,
  globalProjectAssignmentSnapshot,
  withProjectAssignmentAuthority,
  withProjectAssignmentAuthorityWait,
  withCurrentProjectAssignment,
  projectAssignmentAuthorityLockPath,
  samePeerLeadAuthority,
  canMessagePeer,
  isRemoteOrdinaryLead,
  resolveLeadIndependence,
  resolveActiveManagerPresence,
  peerEndpointContextSync,
  peerDeliveryEligibleSync,
  leadPeerContextFromIndependence,
  managerPeerContextFromPresence,
  scopedPeerWorkspace,
  PROJECT_ASSIGNMENT_MAX_BYTES,
  projectAssignmentBytes,
  coordinationMessageBytes,
  coordinationMessageDigest,
  peerMessageOriginRole,
  peerMessageRecipientRole,
  normalizePeerMessageRecord,
  coordinationMessagePath,
  drainCoordinationInbox,
  listCoordinationMessagePaths,
  listPeerLeadRecords,
  coordinatorPresenceState,
  hasCurrentCoordinatorPresence,
  samePeerLeadGeneration,
  peerLeadLockPath,
  peerLeadRecordPath,
  peerRuntime,
  readCoordinationMessage,
  readPeerLeadRecord,
  hasPeerDeliveryReceipt,
  writePeerDeliveryReceipt,
  removePeerLeadRecord,
  removeCoordinationMessage,
  supervisionRuntime,
  leadCoordinationStatePath,
  invalidateLeadCoordinationState,
  listChiefMessagePaths,
  normalizeHerdrLifecycleState,
  projectSupervision,
  quarantineChiefMessage,
  readChiefMessage,
  readLeadCoordinationState,
  readChiefDescriptor,
  serializeSupervision,
  sessionLeadRoleState: readLeadRoleState,
  readSessionKind,
  writeChiefMessage,
  writeCoordinationMessage,
  writePeerLeadRecord,
  removeChiefMessage,
  writeLeadCoordinationState,
  validSenderEnvironment,
  senderEnvironmentAnnotation,
} = await import("./supervision.ts");
import type {
  ChiefInboxDrainOptions,
  CoordinatorStartAttempt,
  HistoricalCoordinatorStartIntent,
  GlobalProjectAssignment,
  LiveAgent,
  LeadCoordinationState,
  OpenProjectWorkspace,
  CoordinatorPresence,
  ProjectMessage,
  ChiefMessageRecord,
} from "./supervision.ts";

const socket = () => join(mkdtempSync(join(tmpdir(), "supervision-test-")), "sock");
const id = () => randomUUID();
const BUILD = { version: "0.18.0", sha256: "a".repeat(64) } as const;

test("Core supervision requires exact native identity; legacy still requires and hashes its Herdr socket", () => {
  const previous = process.env.HERDR_SOCKET_PATH;
  delete process.env.HERDR_SOCKET_PATH;
  try {
    const coreIdentity = {
      backend: "core" as const,
      endpoint: "/verified/core/socket",
      serverId: "a".repeat(32),
    };
    assert.doesNotThrow(() => supervisionRuntime(coreIdentity));
    assert.throws(() => supervisionRuntime(), /HERDR_SOCKET_PATH is required/);
    assert.throws(() =>
      supervisionRuntime({ backend: "core", endpoint: "", serverId: "a".repeat(32) }),
    );
    assert.throws(() =>
      supervisionRuntime({
        backend: "core",
        endpoint: "/verified/core/socket",
        serverId: "unverified",
      }),
    );
    assert.throws(() =>
      supervisionRuntime({
        backend: "core",
        endpoint: "/verified/core/socket",
        serverId: "a".repeat(32),
        extra: true,
      } as any),
    );
  } finally {
    if (previous === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previous;
  }
  const socket = "/verified/herdr/socket";
  process.env.HERDR_SOCKET_PATH = socket;
  try {
    const legacy = supervisionRuntime();
    assert.equal(legacy.root, supervisionRuntime(socket).root);
    assert.equal(legacy.root, supervisionRuntime({ backend: "herdr", socket }).root);
    assert.notEqual(
      legacy.root,
      supervisionRuntime({ backend: "herdr", socket: `${socket}-other` }).root,
    );
    assert.notEqual(
      supervisionRuntime({
        backend: "core",
        endpoint: "/verified/core/socket",
        serverId: "a".repeat(32),
      }).root,
      legacy.root,
    );
  } finally {
    if (previous === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previous;
  }
});

test("sender environment validation and annotation reject malformed metadata and escape controls", () => {
  const environment = {
    cwd: "/repo/<x>\n",
    git: { worktreeRoot: "/repo", branch: null, head: "a".repeat(40) },
  };
  assert.equal(validSenderEnvironment(environment), true);
  assert.equal(validSenderEnvironment({ ...environment, extra: true }), false);
  assert.equal(
    validSenderEnvironment({
      cwd: "/repo",
      git: { ...environment.git, head: "bad" },
    }),
    false,
  );
  const annotation = senderEnvironmentAnnotation(environment);
  assert.match(annotation, /&lt;x&gt;�/);
  assert.match(annotation, /branch: "detached"/);
  assert.doesNotMatch(annotation, /<x>/);
});

test("peer delivery receipts bind exact session, ID, and content durably", () => {
  const runtime = supervisionRuntime(socket());
  const record = message({
    kind: "peer_message",
    peerSource: { role: "manager" },
  });
  const digest = coordinationMessageDigest(record);
  assert.equal(
    coordinationMessageDigest(
      Object.fromEntries(Object.entries(record).reverse()) as ChiefMessageRecord,
    ),
    digest,
  );
  assert.equal(hasPeerDeliveryReceipt(runtime, record.toSessionId, record.id, digest), false);
  writePeerDeliveryReceipt(runtime, record);
  assert.equal(hasPeerDeliveryReceipt(runtime, record.toSessionId, record.id, digest), true);
  assert.throws(
    () => hasPeerDeliveryReceipt(runtime, record.toSessionId, record.id, "0".repeat(64)),
    /Conflicting peer delivery receipt/,
  );
  assert.equal(hasPeerDeliveryReceipt(runtime, "other-session", record.id, digest), false);
});

for (const disableAt of ["before drain", "during authorization"]) {
  test(`peer inbox pauses ${disableAt} without blocking supervision`, async (t) => {
    t.after(() => updateConfig("peerCommunicationEnabled", undefined));
    const runtime = supervisionRuntime(socket());
    const peer = message({ kind: "peer_message", createdAt: 1 });
    const hierarchy = message({
      toSessionId: peer.toSessionId,
      createdAt: 2,
    });
    const peerPath = writeCoordinationMessage(peer, runtime);
    writeCoordinationMessage(hierarchy, runtime);
    const delivered = new Set<string>();
    let disableDuringAuthorization = disableAt === "during authorization";
    if (!disableDuringAuthorization) updateConfig("peerCommunicationEnabled", false);
    const options = {
      runtime,
      sessionId: peer.toSessionId,
      isAuthorized: async (record: ChiefMessageRecord) => {
        if (record.id === peer.id && disableDuringAuthorization) {
          disableDuringAuthorization = false;
          updateConfig("peerCommunicationEnabled", false);
        }
        return true;
      },
      isPeerDeliveryEnabled: () => readPeerPolicy().local,
      isDelivered: (id: string) => delivered.has(id),
      sendMessage: (_payload: unknown, _options: unknown, record: ChiefMessageRecord) => {
        assert.ok(!delivered.has(record.id), "duplicate delivery");
        delivered.add(record.id);
      },
    };
    assert.equal(await drainCoordinationInbox(options), 1);
    assert.deepEqual([...delivered], [hierarchy.id]);
    assert.deepEqual(readCoordinationMessage(peerPath), peer);
    updateConfig("peerCommunicationEnabled", true);
    assert.equal(await drainCoordinationInbox(options), 1);
    assert.deepEqual([...delivered], [hierarchy.id, peer.id]);
    assert.equal(await drainCoordinationInbox(options), 0);
  });
}

test("verified Pi-history delivery persists peer receipt before inbox removal", async () => {
  const runtime = peerRuntime(socket());
  const record = message({
    kind: "peer_message",
    peerSource: { role: "manager" },
  });
  const path = writeCoordinationMessage(record, runtime);
  let submitted = 0;
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => true,
    sendMessage: () => {
      submitted++;
    },
    accepted: (delivered) => writePeerDeliveryReceipt(runtime, delivered),
  });
  assert.equal(submitted, 0);
  assert.equal(existsSync(path), false);
  assert.equal(
    hasPeerDeliveryReceipt(
      runtime,
      record.toSessionId,
      record.id,
      coordinationMessageDigest(record),
    ),
    true,
  );
});

test("peer Pi-history entries carry the exact inbox-content digest", async () => {
  const runtime = peerRuntime(socket());
  const record = message({
    kind: "peer_message",
    peerSource: { role: "manager" },
  });
  writeCoordinationMessage(record, runtime);
  let delivered = false;
  let details: Record<string, unknown> | undefined;
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => delivered,
    sendMessage: (message) => {
      details = (message as { details?: Record<string, unknown> }).details;
      delivered = true;
    },
  });
  assert.equal(details?.digest, coordinationMessageDigest(record));
});

test("resume inbox submits assignment without triggering before replacement-lease instructions", async () => {
  const runtime = supervisionRuntime(socket());
  const sessionId = id();
  const replacementLeaseId = id();
  const assignment = message({
    id: sessionId,
    leaseId: replacementLeaseId,
    kind: "project_assignment",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    text: "Original feature assignment",
    createdAt: 1,
  });
  const instruction = message({
    leaseId: replacementLeaseId,
    kind: "manager_message",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    text: "Changed priority: investigate the regression first",
    createdAt: 2,
  });
  writeChiefMessage(assignment, runtime);
  writeChiefMessage(instruction, runtime);

  const context: string[] = [];
  let firstTriggeredContext: string[] | undefined;
  const triggerOptions: boolean[] = [];
  const deliveredIds = new Set<string>();
  await drainCoordinationInbox({
    runtime,
    sessionId,
    isAuthorized: (record) => record.leaseId === replacementLeaseId,
    isDelivered: (recordId) => deliveredIds.has(recordId),
    sendMessage: (payload, options, record) => {
      context.push((payload as { content: string }).content);
      deliveredIds.add(record.id);
      triggerOptions.push(options.triggerTurn);
      if (options.triggerTurn && !firstTriggeredContext) firstTriggeredContext = [...context];
    },
  });

  assert.deepEqual(triggerOptions, [false, true]);
  assert.deepEqual(firstTriggeredContext, [
    "Project assignment for branch feature/resume:\n\nOriginal feature assignment",
    "From Manager: Changed priority: investigate the regression first",
  ]);
});

test("running resume handoff delivers only the fresh instruction", async () => {
  const runtime = supervisionRuntime(socket());
  const sessionId = id();
  const leaseId = id();
  const instruction = message({
    leaseId,
    kind: "manager_message",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    text: "Changed priority: investigate the regression first",
    createdAt: 2,
  });
  const context: string[] = [];
  const triggered: string[][] = [];
  const delivered = new Set<string>();
  const drain = () =>
    drainCoordinationInbox({
      runtime,
      sessionId,
      isAuthorized: (record) => record.leaseId === leaseId,
      isDelivered: (recordId) => delivered.has(recordId),
      sendMessage: (payload, options, record) => {
        context.push((payload as { content: string }).content);
        delivered.add(record.id);
        if (options.triggerTurn) triggered.push([...context]);
      },
    });

  // An already-running Lead receives only the fresh manager_message.
  writeChiefMessage(instruction, runtime);
  await drain();
  assert.equal(triggered.length, 1);
  assert.deepEqual(triggered[0], [
    "From Manager: Changed priority: investigate the regression first",
  ]);

  await drain();
  assert.equal(triggered.length, 1);
  assert.deepEqual(context, ["From Manager: Changed priority: investigate the regression first"]);
});

test("paired assignment waits when resume instruction authorization is transient", async () => {
  const runtime = supervisionRuntime(socket());
  const sessionId = id();
  const leaseId = id();
  const assignment = message({
    leaseId,
    kind: "project_assignment",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    createdAt: 1,
  });
  const instruction = message({
    leaseId,
    kind: "manager_message",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    createdAt: 2,
    text: "Changed priority",
  });
  writeChiefMessage(assignment, runtime);
  writeChiefMessage(instruction, runtime);
  const delivered = new Set<string>();
  const triggered: string[] = [];
  let instructionAuthorizationAttempts = 0;
  const drain = () =>
    drainCoordinationInbox({
      runtime,
      sessionId,
      isAuthorized: (record) => {
        if (record.id === instruction.id && ++instructionAuthorizationAttempts === 1)
          throw new Error("temporary authorization failure");
        return record.leaseId === leaseId;
      },
      isDelivered: (recordId) => delivered.has(recordId),
      sendMessage: (_payload, options, record) => {
        delivered.add(record.id);
        if (options.triggerTurn) triggered.push(record.kind);
      },
    });

  await drain();
  assert.deepEqual(triggered, []);
  assert.deepEqual([...delivered], []);

  await drain();
  assert.deepEqual(triggered, ["manager_message"]);
  assert.deepEqual([...delivered], [assignment.id, instruction.id]);
});

test("same-route unauthorized or quarantined Manager messages do not suppress assignments", async () => {
  for (const state of ["unauthorized", "quarantined"] as const) {
    const runtime = supervisionRuntime(socket());
    const sessionId = id();
    const leaseId = id();
    const assignment = message({
      leaseId,
      kind: "project_assignment",
      toSessionId: sessionId,
      leadSessionId: sessionId,
      branch: "feature/resume",
      createdAt: 1,
    });
    const instruction = message({
      leaseId,
      kind: "manager_message",
      toSessionId: sessionId,
      leadSessionId: sessionId,
      branch: "feature/resume",
      createdAt: 2,
      text: "unrelated instruction",
    });
    writeChiefMessage(assignment, runtime);
    writeChiefMessage(instruction, runtime);
    if (state === "quarantined") quarantineChiefMessage(runtime, sessionId, instruction.id);

    const triggerOptions: boolean[] = [];
    const delivered = new Set<string>();
    await drainCoordinationInbox({
      runtime,
      sessionId,
      isAuthorized: (record) => state !== "unauthorized" || record.id === assignment.id,
      isDelivered: (recordId) => delivered.has(recordId),
      sendMessage: (_payload, options, record) => {
        triggerOptions.push(options.triggerTurn);
        delivered.add(record.id);
      },
    });
    assert.deepEqual(triggerOptions, [true], state);
  }
});

test("same-route unpaired Manager messages do not suppress assignments", async () => {
  const runtime = supervisionRuntime(socket());
  const sessionId = id();
  const leaseId = id();
  const assignment = message({
    leaseId,
    kind: "project_assignment",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    createdAt: 10,
  });
  const unrelatedMessage = message({
    leaseId,
    kind: "manager_message",
    fromSessionId: "replacement-manager",
    toSessionId: sessionId,
    leadSessionId: sessionId,
    branch: "feature/resume",
    createdAt: 12,
    text: "An unrelated same-route instruction",
  });
  writeChiefMessage(assignment, runtime);
  writeChiefMessage(unrelatedMessage, runtime);

  const triggerOptions: boolean[] = [];
  const delivered = new Set<string>();
  await drainCoordinationInbox({
    runtime,
    sessionId,
    isAuthorized: () => true,
    isDelivered: (recordId) => delivered.has(recordId),
    sendMessage: (_payload, options, record) => {
      triggerOptions.push(options.triggerTurn);
      delivered.add(record.id);
    },
  });

  assert.deepEqual(triggerOptions, [true, true]);
});

test("peer eligibility preserves global ordinary and Manager behavior while scoping managed Leads", () => {
  const groupA = { repoKey: "repo", primaryWorkspaceId: "primary" };
  const groupB = { repoKey: "repo", primaryWorkspaceId: "other-primary" };
  const ordinaryA = {
    role: "lead" as const,
    socket: "/socket-a",
    group: groupA,
    managed: false,
  };
  const ordinaryOtherSocket = {
    ...ordinaryA,
    socket: "/socket-b",
  };
  const managedA = { ...ordinaryA, managed: true };
  const managedB = { ...managedA, group: groupB };
  const manager = { role: "manager" as const };
  const cases = [
    [ordinaryA, ordinaryOtherSocket, true],
    [managedA, { ...managedA, group: { ...groupA } }, true],
    [managedA, ordinaryA, true],
    [ordinaryA, managedA, true],
    [managedA, managedB, false],
    [ordinaryOtherSocket, managedA, false],
    [manager, manager, true],
    [ordinaryA, manager, false],
  ] as const;
  for (const [sender, recipient, expected] of cases)
    assert.equal(canMessagePeer(sender, recipient), expected);
});

test("remote Lead eligibility requires an ordinary Lead with no assignments", () => {
  const runtime = peerRuntime(socket());
  const fixture = peerRecord(runtime, "remote-ordinary-lead", { role: "lead" });
  const assigned = new Map<string, GlobalProjectAssignment[]>([
    [fixture.record.piSessionId, [{} as GlobalProjectAssignment]],
  ]);
  try {
    assert.equal(isRemoteOrdinaryLead(fixture.record, new Map()), true);
    assert.equal(
      isRemoteOrdinaryLead(fixture.record, new Map([[fixture.record.piSessionId, []]])),
      true,
    );
    assert.equal(isRemoteOrdinaryLead(fixture.record, assigned), false);
    assert.equal(
      isRemoteOrdinaryLead(
        fixture.record,
        new Map([[fixture.record.piSessionId, [{}, {}] as GlobalProjectAssignment[]]]),
      ),
      false,
    );
    assert.equal(
      isRemoteOrdinaryLead({ ...fixture.record, sessionKind: "managed" }, new Map()),
      false,
    );
    assert.equal(isRemoteOrdinaryLead({ ...fixture.record, role: "manager" }, new Map()), false);
    assert.equal(isRemoteOrdinaryLead({ ...fixture.record, role: undefined }, new Map()), false);
  } finally {
    removePeerLeadRecord(runtime, fixture.record.piSessionId, fixture.record);
    fixture.release();
  }
});
test("mixed peer decision requires verified independent Lead and active Manager in distinct scopes", () => {
  const lead = {
    role: "lead" as const,
    socket: "/socket-a",
    group: { repoKey: "repo", primaryWorkspaceId: "ws-lead" },
    managed: false,
    independentLead: true,
    sessionId: "lead-session",
    instanceId: "lead-instance",
    workspaceScope: scopedPeerWorkspace("local:/socket-a", "ws-lead"),
  };
  const manager = {
    role: "manager" as const,
    activeManager: true,
    sessionId: "manager-session",
    instanceId: "manager-instance",
    workspaceScope: scopedPeerWorkspace("local:/socket-b", "ws-manager"),
  };
  assert.equal(canMessagePeer(lead, manager), true);
  assert.equal(canMessagePeer(manager, lead), true);
  assert.equal(canMessagePeer({ ...lead, independentLead: undefined }, manager), false);
  assert.equal(canMessagePeer(lead, { ...manager, activeManager: undefined }), false);
  assert.equal(canMessagePeer(lead, { ...manager, workspaceScope: lead.workspaceScope }), false);
  assert.equal(canMessagePeer(lead, { ...manager, sessionId: lead.sessionId }), false);
  assert.equal(canMessagePeer({ ...lead, managed: true }, manager), false);

  const plainLead = { role: "lead" as const, socket: "/socket-a", group: null, managed: false };
  const plainManager = { role: "manager" as const };
  assert.equal(canMessagePeer(plainLead, plainManager), false);
  assert.equal(canMessagePeer(plainManager, plainLead), false);
  assert.equal(canMessagePeer(plainManager, manager), true);
  assert.equal(canMessagePeer(lead, lead), true);
});

test("owner Lead independence resolves non-Git, primary, linked, supervised, pending, and unknown exactly", () => {
  const releases: Array<() => void> = [];
  const fixture = (extra: Partial<CoordinatorPresence> = {}, writeState = true) => {
    const created = peerRecord(peerRuntime(socket()), undefined, { role: "lead", ...extra });
    releases.push(created.release);
    if (writeState)
      writeLeadCoordinationState(supervisionRuntime(created.record.socket), {
        version: 1,
        build: BUILD,
        role: created.record.role ?? "lead",
        piSessionId: created.record.piSessionId,
        instanceId: created.record.instanceId,
        updatedAt: 1,
      });
    return created.record;
  };
  const empty = new Map<string, GlobalProjectAssignment[]>();
  const primaryRepo = join(tmpdir(), "independence-" + id());
  try {
    const nonGit = fixture({ group: null });
    const nonGitResult = resolveLeadIndependence(nonGit, empty);
    assert.equal(nonGitResult.kind, "independent");
    if (nonGitResult.kind === "independent") assert.equal(nonGitResult.topology, "non_git");
    assert.equal(leadPeerContextFromIndependence(nonGitResult)?.independentLead, true);
    const primary = fixture({
      workspaceId: "ws-primary",
      group: { repoKey: primaryRepo, primaryWorkspaceId: "ws-primary" },
    });
    const primaryResult = resolveLeadIndependence(primary, empty);
    assert.equal(primaryResult.kind, "independent");
    if (primaryResult.kind === "independent") assert.equal(primaryResult.topology, "primary");
    const linked = fixture({
      workspaceId: "ws-linked",
      group: { repoKey: primaryRepo, primaryWorkspaceId: "ws-primary" },
    });
    assert.deepEqual(resolveLeadIndependence(linked, empty), {
      kind: "ineligible",
      sessionId: linked.piSessionId,
      reason: "linked_worktree",
    });
    const unknownTopology = fixture();
    assert.equal(resolveLeadIndependence(unknownTopology, empty).kind, "unknown");
    assert.equal(
      resolveLeadIndependence(unknownTopology, empty, { topology: { kind: "non_git" } }).kind,
      "independent",
    );
    assert.equal(
      resolveLeadIndependence(nonGit, empty, {
        topology: { kind: "git", repoKey: primaryRepo, primaryWorkspaceId: "ws-primary" },
      }).kind,
      "unknown",
    );
    const assigned = fixture({ group: null });
    assert.deepEqual(
      resolveLeadIndependence(
        assigned,
        new Map([[assigned.piSessionId, [{} as GlobalProjectAssignment]]]),
      ),
      { kind: "supervised", sessionId: assigned.piSessionId, reason: "assigned" },
    );
    const managed = fixture({ group: null, sessionKind: "managed" });
    assert.equal(resolveLeadIndependence(managed, empty).kind, "ineligible");
    const managerRecord = fixture({ role: "manager", group: null });
    assert.equal(resolveLeadIndependence(managerRecord, empty).kind, "ineligible");
    const stale = fixture({ group: null }, false);
    assert.equal(resolveLeadIndependence(stale, empty).kind, "unknown");
    const primaryRepo2 = join(tmpdir(), "supervised-" + id());
    const supervisedLead = fixture({
      workspaceId: "ws-primary",
      group: { repoKey: primaryRepo2, primaryWorkspaceId: "ws-primary" },
    });
    const lease = claimManagerLease(
      {
        build: BUILD,
        piSessionId: id(),
        paneId: "pane",
        tabId: "tab",
        workspaceId: "ws-primary",
        repoKey: primaryRepo2,
        canonicalRepoKey: primaryRepo2,
      },
      supervisionRuntime(supervisedLead.socket),
    );
    try {
      assert.deepEqual(resolveLeadIndependence(supervisedLead, empty), {
        kind: "supervised",
        sessionId: supervisedLead.piSessionId,
        reason: "manager_descriptor",
      });
    } finally {
      lease.release();
    }
    assert.equal(resolveLeadIndependence(supervisedLead, empty).kind, "independent");
    // A descriptor whose canonical key differs from the Herdr repoKey still
    // supervises the Lead: absence is proven by scan, not by derived path.
    const aliasRepo = join(tmpdir(), "alias-" + id());
    const aliasLead = fixture({
      workspaceId: "ws-primary",
      group: { repoKey: primaryRepo2, primaryWorkspaceId: "ws-primary" },
    });
    const aliasLease = claimManagerLease(
      {
        build: BUILD,
        piSessionId: id(),
        paneId: "pane",
        tabId: "tab",
        workspaceId: "ws-primary",
        repoKey: primaryRepo2,
        canonicalRepoKey: aliasRepo,
      },
      supervisionRuntime(aliasLead.socket),
    );
    try {
      assert.deepEqual(resolveLeadIndependence(aliasLead, empty), {
        kind: "supervised",
        sessionId: aliasLead.piSessionId,
        reason: "manager_descriptor",
      });
    } finally {
      aliasLease.release();
    }
    const primaryRepo3 = join(tmpdir(), "pending-" + id());
    const pendingLead = fixture({
      workspaceId: "ws-primary",
      group: { repoKey: primaryRepo3, primaryWorkspaceId: "ws-primary" },
    });
    const startup = claimManagerStartupLock(primaryRepo3);
    try {
      const pending = resolveLeadIndependence(pendingLead, empty);
      assert.equal(pending.kind, "unknown");
      if (pending.kind === "unknown") assert.equal(pending.reason, "manager_startup_pending");
    } finally {
      startup.release();
    }
    const primaryRepo4 = join(tmpdir(), "unsettled-" + id());
    const unsettledLead = fixture({
      workspaceId: "ws-primary",
      group: { repoKey: primaryRepo4, primaryWorkspaceId: "ws-primary" },
    });
    const unsettledPath = managerDescriptorPath(primaryRepo4, true) + ".unsettled";
    writeFileSync(unsettledPath, "{}\n");
    try {
      const unsettled = resolveLeadIndependence(unsettledLead, empty);
      assert.equal(unsettled.kind, "unknown");
      if (unsettled.kind === "unknown") assert.equal(unsettled.reason, "manager_launch_unsettled");
    } finally {
      rmSync(unsettledPath, { force: true });
    }
  } finally {
    for (const release of releases) release();
  }
});

test("owner Manager presence is active only for the exact primary generation", () => {
  const releases: Array<() => void> = [];
  const fixture = (extra: Partial<CoordinatorPresence> = {}, writeState = true) => {
    const created = peerRecord(peerRuntime(socket()), undefined, { role: "manager", ...extra });
    releases.push(created.release);
    if (writeState)
      writeLeadCoordinationState(supervisionRuntime(created.record.socket), {
        version: 1,
        build: BUILD,
        role: created.record.role ?? "lead",
        piSessionId: created.record.piSessionId,
        instanceId: created.record.instanceId,
        updatedAt: 1,
      });
    return created.record;
  };
  const repo = join(tmpdir(), "manager-presence-" + id());
  const group = { repoKey: repo, primaryWorkspaceId: "ws-primary" };
  try {
    const active = fixture({ workspaceId: "ws-primary", group });
    // Presence alone never proves Manager authority: without the bound live
    // descriptor the exact generation is unknown, not active.
    assert.equal(resolveActiveManagerPresence(active).kind, "unknown");
    const lease = claimManagerLease(
      {
        build: BUILD,
        piSessionId: active.piSessionId,
        paneId: active.paneId,
        tabId: active.tabId,
        workspaceId: active.workspaceId,
        repoKey: repo,
        canonicalRepoKey: repo,
      },
      supervisionRuntime(active.socket),
    );
    const result = resolveActiveManagerPresence(active);
    assert.equal(result.kind, "active");
    if (result.kind === "active") assert.equal(result.descriptor.leaseId, lease.descriptor.leaseId);
    // A live descriptor for a different session does not bind this presence.
    const unbound = fixture({ workspaceId: "ws-primary", group });
    assert.equal(resolveActiveManagerPresence(unbound).kind, "unknown");
    lease.release();
    assert.equal(resolveActiveManagerPresence(active).kind, "unknown");
    assert.equal(managerPeerContextFromPresence(result)?.activeManager, true);
    assert.equal(
      canMessagePeer(
        {
          role: "lead",
          socket: "/a",
          group: null,
          managed: false,
          independentLead: true,
          sessionId: "l",
          instanceId: "li",
          workspaceScope: scopedPeerWorkspace("local:/a", "ws"),
        },
        managerPeerContextFromPresence(result)!,
      ),
      true,
    );
    const linked = fixture({ workspaceId: "ws-linked", group });
    assert.equal(resolveActiveManagerPresence(linked).kind, "ineligible");
    const nonGit = fixture({ group: null });
    assert.equal(resolveActiveManagerPresence(nonGit).kind, "unknown");
    const leadRecord = fixture({ role: "lead", workspaceId: "ws-primary", group });
    assert.equal(resolveActiveManagerPresence(leadRecord).kind, "ineligible");
    const stale = fixture({ workspaceId: "ws-primary", group }, false);
    assert.equal(resolveActiveManagerPresence(stale).kind, "unknown");
  } finally {
    for (const release of releases) release();
  }
});

const state = (
  piSessionId: string,
  extra: Partial<LeadCoordinationState> = {},
): LeadCoordinationState => ({
  version: 1,
  build: BUILD,
  instanceId: id(),
  piSessionId,
  updatedAt: 1,
  ...extra,
});
const message = (extra: Partial<ChiefMessageRecord> = {}): ChiefMessageRecord => {
  const peerSource =
    extra.kind === "peer_message"
      ? (extra.peerSource ?? {
          role: "lead" as const,
          socket: "/sock",
          group: { repoKey: "repo", primaryWorkspaceId: "workspace" },
          managed: false,
        })
      : undefined;
  return {
    version: 2,
    build: BUILD,
    id: id(),
    leaseId: id(),
    kind: "lead_message",
    fromSessionId: "lead",
    toSessionId: "chief",
    leadSessionId: "lead",
    text: "hello",
    ...(peerSource ? { peerSource, recipientRole: peerSource.role } : {}),
    createdAt: 1,
    ...extra,
  } as ChiefMessageRecord;
};

function assertPosixMode(path: string, expected: number): void {
  const actual = statSync(path).mode & 0o777;
  if (process.platform !== "win32") assert.equal(actual, expected);
}

function peerRecord(
  runtime: ReturnType<typeof peerRuntime>,
  piSessionId = `lead-${id()}`,
  extra: Partial<CoordinatorPresence> = {},
): { record: CoordinatorPresence; release: () => void } {
  const lease = acquireProcessLock(peerLeadLockPath(runtime, piSessionId), {
    name: "Lead peer presence",
  });
  return {
    record: {
      version: 2,
      build: BUILD,
      instanceId: randomUUID(),
      sessionKind: "ordinary",
      piSessionId,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket: socket(),
      claim: lease.claim,
      updatedAt: 1,
      ...extra,
    },
    release: lease.release,
  };
}

test("message writes recover a stale crash-held lock", () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = chiefMessagePath(runtime, record.toSessionId, record.id);
  const lock = `${path}.lock`;
  const staleId = id();
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(lock, `2147483647-${staleId}`),
    JSON.stringify({ pid: 2147483647, id: staleId }),
  );

  writeChiefMessage(record, runtime);
  assert.deepEqual(readChiefMessage(path), record);
  assert.throws(() => statSync(lock), /ENOENT/);
});

test("Chief message writes accept identical replay and reject conflicting payloads", () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);

  assert.equal(writeChiefMessage({ ...record }, runtime), path);
  assert.throws(
    () => writeChiefMessage({ ...record, text: "different" }, runtime),
    /already exists with a different payload/,
  );
  assert.deepEqual(readChiefMessage(path), record);
});

test("message locks fail closed for live and malformed owners", () => {
  for (const owner of [`${process.pid}-${id()}`, "not-an-owner"]) {
    const runtime = supervisionRuntime(socket());
    const record = message();
    const lock = `${chiefMessagePath(runtime, record.toSessionId, record.id)}.lock`;
    mkdirSync(lock, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(lock, owner),
      owner === "not-an-owner"
        ? "not-json"
        : JSON.stringify({
            pid: process.pid,
            id: owner.slice(`${process.pid}-`.length),
          }),
    );

    assert.throws(() => writeChiefMessage(record, runtime), /in progress|verify/);
    assert.deepEqual(readdirSync(lock), [owner]);
  }
});

test("chief message sizing is the exact serialized UTF-8 record size", () => {
  const record = message({ text: "héllo" });
  assert.equal(chiefMessageBytes(record), Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8"));
});

test("chief messages keep compact records while storing large bodies", () => {
  const runtime = supervisionRuntime(socket());
  const prefix = "é\t".repeat(32);
  const recordFor = (suffix: string) => message({ text: prefix + suffix });
  let low = 0;
  let high = COORDINATION_MESSAGE_MAX_BYTES;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (chiefMessageBytes(recordFor("x".repeat(middle))) <= COORDINATION_MESSAGE_MAX_BYTES)
      low = middle;
    else high = middle - 1;
  }
  const exact = recordFor("x".repeat(low));
  const over = {
    ...recordFor("x".repeat(low + 1)),
    resultBindings: [{ ref: "result:reviewer#1", canonicalRef: `result:${id()}` }],
  };
  assert.equal(chiefMessageBytes(exact), COORDINATION_MESSAGE_MAX_BYTES);
  assert.ok(chiefMessageBytes(over) > COORDINATION_MESSAGE_MAX_BYTES);
  writeChiefMessage(exact, runtime);
  const path = writeChiefMessage(over, runtime);
  assert.ok(statSync(path).size <= COORDINATION_MESSAGE_MAX_BYTES);
  assert.deepEqual(readChiefMessage(path), over);
  assert.equal(existsSync(`${path}.body`), true);
  removeCoordinationMessage(runtime, over.toSessionId, over.id, over);
  assert.equal(existsSync(`${path}.body`), false);
});

test("missing or corrupt Chief overflow bodies are retained without Pi submission", async () => {
  for (const failure of ["missing", "corrupt"] as const) {
    const runtime = supervisionRuntime(socket());
    const record = message({ text: "complete body ".repeat(2_000) });
    const path = writeChiefMessage(record, runtime);
    const unrelated = message({ text: "unrelated delivery" });
    writeChiefMessage(unrelated, runtime);
    if (failure === "missing") unlinkSync(`${path}.body`);
    else writeFileSync(`${path}.body`, "corrupt", "utf8");
    const submitted: string[] = [];
    const reported: unknown[] = [];
    await drainCoordinationInbox({
      runtime,
      sessionId: record.toSessionId,
      isAuthorized: () => true,
      isDelivered: () => false,
      sendMessage: (_message, _options, delivered) => {
        submitted.push(delivered.id);
      },
      cleanupError: (error) => {
        reported.push(error);
      },
    });
    assert.deepEqual(submitted, [unrelated.id], failure);
    assert.equal(reported.length, 1, failure);
    assert.match(String(reported[0]), /Unable to read overflow body/);
    assert.equal(existsSync(path), true, failure);
  }
});

test("inbox receipt and rejection cleanup do not require overflow bodies", async () => {
  for (const delivered of [true, false]) {
    const runtime = supervisionRuntime(socket());
    const record = message({ text: "complete body ".repeat(2_000) });
    const path = writeChiefMessage(record, runtime);
    writeFileSync(`${path}.body`, "corrupt", "utf8");
    let sent = 0;
    await drainCoordinationInbox({
      runtime,
      sessionId: record.toSessionId,
      isAuthorized: () => delivered,
      isDelivered: () => delivered,
      sendMessage: () => {
        sent++;
      },
    });
    assert.equal(sent, 0);
    assert.equal(existsSync(path), false);
  }
});

test("unreadable overflow messages do not consume the bounded delivery window", async () => {
  const runtime = supervisionRuntime(socket());
  for (let i = 0; i < COORDINATION_INBOX_SCAN_LIMIT; i++) {
    const record = message({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      createdAt: i,
      text: "overflow body ".repeat(2_000),
    });
    const path = writeChiefMessage(record, runtime);
    unlinkSync(`${path}.body`);
  }
  const valid = message({
    id: "00000000-0000-4000-8000-000000000033",
    createdAt: COORDINATION_INBOX_SCAN_LIMIT,
  });
  writeChiefMessage(valid, runtime);
  const sent: string[] = [];
  await drainCoordinationInbox({
    runtime,
    sessionId: valid.toSessionId,
    isAuthorized: () => true,
    isDelivered: (id) => sent.includes(id),
    sendMessage: (_message, _options, record) => {
      sent.push(record.id);
    },
  });
  assert.deepEqual(sent, [valid.id]);
  assert.equal(existsSync(chiefMessagePath(runtime, valid.toSessionId, valid.id)), false);
});

test("overflow body reads reject FIFOs without blocking", async (t) => {
  if (process.platform === "win32") return t.skip("FIFOs are POSIX-only");
  const runtime = supervisionRuntime(socket());
  const record = message({ text: "overflow body ".repeat(2_000) });
  const path = writeChiefMessage(record, runtime);
  unlinkSync(`${path}.body`);
  const fifo = spawnSync("mkfifo", [`${path}.body`]);
  if (fifo.status !== 0) return t.skip("mkfifo is unavailable");
  assert.throws(() => writeChiefMessage(record, runtime));
  const reported: unknown[] = [];
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: () => assert.fail("FIFO body must not be delivered"),
    cleanupError: (error) => {
      reported.push(error);
    },
  });
  assert.equal(reported.length, 1);
  assert.equal(existsSync(path), true);
});

test("coordination records bind branch only for project and assigned Manager messages", () => {
  const runtime = supervisionRuntime(socket());
  const kinds = [
    "chief_message",
    "lead_message",
    "manager_message",
    "project_assignment",
    "peer_message",
  ] as const;
  assert.deepEqual(COORDINATION_MESSAGE_KINDS, kinds);
  for (const kind of kinds) {
    const projectMessage = kind === "project_assignment";
    const managerProjectMessage = kind === "manager_message";
    const record = message({
      kind,
      ...(projectMessage || managerProjectMessage ? { branch: "feat/bootstrap" } : {}),
    });
    const path = writeCoordinationMessage(record, runtime);
    assert.deepEqual(readCoordinationMessage(path), record, kind);
    for (const branch of projectMessage
      ? [undefined, "", " ", "x".repeat(513), 1, null]
      : managerProjectMessage
        ? ["", " ", "x".repeat(513), 1, null]
        : ["feat/bootstrap", "", null]) {
      assert.throws(
        () => writeCoordinationMessage({ ...record, id: randomUUID(), branch } as never, runtime),
        /Invalid Chief message record/,
        `${kind}: ${String(branch)}`,
      );
    }
    assert.throws(
      () => writeCoordinationMessage({ ...record, unknown: true } as never, runtime),
      /Invalid Chief message record/,
    );
  }
  for (const kind of ["lead_ask", "chief_reply", "manager_ask", "manager_reply", "report_result"])
    assert.throws(
      () => writeCoordinationMessage(message({ kind } as never), runtime),
      /Invalid Chief message record/,
      kind,
    );
  assert.throws(
    () => writeCoordinationMessage({ ...message(), askId: id() } as never, runtime),
    /Invalid Chief message record/,
  );
});

test("peer lead presence requires a live generation and excludes corruption", () => {
  const runtime = peerRuntime(socket());
  const fixture = peerRecord(runtime, "lead-presence", {
    expectedSessionPath: join(runtime.root, "untouched-session.jsonl"),
  });
  const path = join(
    runtime.peers,
    `${createHash("sha256").update("lead-presence").digest("hex")}.json`,
  );
  try {
    assert.equal(writePeerLeadRecord(runtime, fixture.record), path);
    assert.deepEqual(readPeerLeadRecord(runtime, "lead-presence"), fixture.record);
    assert.deepEqual(listPeerLeadRecords(runtime), [fixture.record]);
    assertPosixMode(path, 0o600);
    assert.throws(
      () =>
        writePeerLeadRecord(runtime, {
          ...fixture.record,
          expectedSessionPath: "relative.jsonl",
        }),
      /Invalid peer lead record/,
    );
    const state = {
      version: 1 as const,
      build: fixture.record.build,
      role: "lead" as const,
      piSessionId: fixture.record.piSessionId,
      instanceId: fixture.record.instanceId,
      updatedAt: Date.now(),
    };
    const supervision = supervisionRuntime(fixture.record.socket);
    writeLeadCoordinationState(supervision, state);
    assert.deepEqual(coordinatorPresenceState(fixture.record), state);
    assert.equal(hasCurrentCoordinatorPresence(fixture.record), true);
    const sessionPath = fixture.record.expectedSessionPath!;
    try {
      writeFileSync(sessionPath, JSON.stringify({ type: "session", id: randomUUID() }) + "\n");
      assert.equal(hasCurrentCoordinatorPresence(fixture.record), false);
    } finally {
      unlinkSync(sessionPath);
    }
    const replacement = { ...state, instanceId: randomUUID() };
    writeLeadCoordinationState(supervision, replacement);
    assert.equal(coordinatorPresenceState(fixture.record), undefined);
    assert.equal(
      samePeerLeadGeneration(fixture.record, { ...fixture.record, ...replacement, version: 2 }),
      false,
    );

    writeFileSync(path, "not-json", "utf8");
    assert.throws(
      () => readPeerLeadRecord(runtime, "lead-presence"),
      /Unable to read peer lead record/,
    );
    assert.deepEqual(listPeerLeadRecords(runtime), []);
  } finally {
    unlinkSync(path);
    fixture.release();
  }
});

test("peer lead presence rejects a changed or missing process-lock generation", () => {
  const runtime = peerRuntime(socket());
  const fixture = peerRecord(runtime, "lead-generation");
  writePeerLeadRecord(runtime, fixture.record);
  fixture.release();
  assert.throws(
    () => readPeerLeadRecord(runtime, "lead-generation"),
    /Unable to (read peer lead record|verify process lock)/,
  );
  assert.deepEqual(listPeerLeadRecords(runtime), []);
  unlinkSync(
    join(runtime.peers, `${createHash("sha256").update("lead-generation").digest("hex")}.json`),
  );
});

test("peer authority comparison rejects provenance changes but ignores presentation metadata", () => {
  const fixture = peerRecord(peerRuntime(socket()), "peer-authority");
  try {
    const expected = fixture.record;
    assert.equal(samePeerLeadAuthority(expected, expected), true);
    for (const changed of [
      { role: "manager" as const },
      { socket: `${expected.socket}-other` },
      { workspaceId: `${expected.workspaceId}-other` },
      { group: { repoKey: "other-repo", primaryWorkspaceId: "other" } },
    ])
      assert.equal(samePeerLeadAuthority({ ...expected, ...changed }, expected), false);
    assert.equal(
      samePeerLeadAuthority(
        { ...expected, name: "renamed", cwd: "/other", branch: "other" },
        expected,
      ),
      true,
    );
  } finally {
    fixture.release();
  }
});

test("peer presence requires an explicit immutable session kind", () => {
  const runtime = peerRuntime(socket());
  const fixture = peerRecord(runtime);
  try {
    assert.throws(
      () =>
        writePeerLeadRecord(runtime, {
          ...fixture.record,
          sessionKind: undefined,
        } as never),
      /Invalid peer lead record/,
    );
    assert.throws(
      () =>
        writePeerLeadRecord(runtime, {
          ...fixture.record,
          sessionKind: "unknown",
        } as never),
      /Invalid peer lead record/,
    );
  } finally {
    fixture.release();
  }
});

test("record publication failures remove temporary files", () => {
  const peers = peerRuntime(socket());
  const fixture = peerRecord(peers, "publication-failure-peer");
  const peerPath = peerLeadRecordPath(peers, fixture.record.piSessionId);
  const supervision = supervisionRuntime(socket());
  const leadState = state("publication-failure-lead");
  const statePath = leadCoordinationStatePath(supervision, leadState.piSessionId);

  const assertNoTemporaryFile = (path: string) => {
    assert.deepEqual(
      readdirSync(dirname(path)).filter(
        (name) => name.startsWith(`.${basename(path)}.`) && name.endsWith(".tmp"),
      ),
      [],
    );
  };

  try {
    mkdirSync(peerPath);
    assert.throws(
      () => writePeerLeadRecord(peers, fixture.record),
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string",
    );
    assertNoTemporaryFile(peerPath);

    mkdirSync(dirname(statePath), { recursive: true });
    mkdirSync(statePath);
    assert.throws(
      () => writeLeadCoordinationState(supervision, leadState),
      (error) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string",
    );
    assertNoTemporaryFile(statePath);
  } finally {
    rmSync(peerPath, { recursive: true, force: true });
    rmSync(statePath, { recursive: true, force: true });
    fixture.release();
  }
});

test("peer lead enumeration excludes arbitrary and duplicate JSON", () => {
  const runtime = peerRuntime(socket());
  const fixture = peerRecord(runtime, "lead-enumeration");
  const arbitraryPath = join(runtime.peers, "arbitrary.json");
  const duplicatePath = join(
    runtime.peers,
    `${createHash("sha256").update("duplicate-name").digest("hex")}.json`,
  );
  try {
    writePeerLeadRecord(runtime, fixture.record);
    writeFileSync(arbitraryPath, JSON.stringify(fixture.record));
    writeFileSync(duplicatePath, JSON.stringify(fixture.record));
    assert.deepEqual(listPeerLeadRecords(runtime), [fixture.record]);
  } finally {
    removePeerLeadRecord(runtime, fixture.record.piSessionId, fixture.record);
    fixture.release();
    unlinkSync(arbitraryPath);
    unlinkSync(duplicatePath);
  }
});

test("peer lead enumeration scans every canonical record before liveness filtering", () => {
  const runtime = peerRuntime(socket());
  const fixtures = Array.from({ length: COORDINATION_INBOX_SCAN_LIMIT + 1 }, (_, index) =>
    peerRecord(runtime, `lead-enumeration-${index}`),
  );
  const malformedPath = join(runtime.peers, `${"0".repeat(64)}.json`);
  const dead = peerRecord(runtime, "dead-0");
  const deadFilename = `${createHash("sha256").update(dead.record.piSessionId).digest("hex")}.json`;
  try {
    for (const fixture of fixtures) writePeerLeadRecord(runtime, fixture.record);
    writeFileSync(malformedPath, "not-json", "utf8");
    writePeerLeadRecord(runtime, dead.record);
    dead.release();

    const records = listPeerLeadRecords(runtime);
    const expected = fixtures
      .map((fixture) => ({
        filename: `${createHash("sha256").update(fixture.record.piSessionId).digest("hex")}.json`,
        record: fixture.record,
      }))
      .sort((a, b) => a.filename.localeCompare(b.filename))
      .map(({ record }) => record);
    assert.equal(records.length, fixtures.length);
    assert.deepEqual(records, expected);
    assert.ok(
      deadFilename < `${createHash("sha256").update(expected[0]!.piSessionId).digest("hex")}.json`,
    );
    assert.ok(records.some((record) => record.piSessionId === fixtures.at(-1)!.record.piSessionId));
  } finally {
    for (const fixture of fixtures) {
      removePeerLeadRecord(runtime, fixture.record.piSessionId, fixture.record);
      fixture.release();
    }
    removePeerLeadRecord(runtime, dead.record.piSessionId);
    unlinkSync(malformedPath);
  }
});

test("message peer records use strict validation and the shared UTF-8 bound", () => {
  const runtime = supervisionRuntime(socket());
  const record = message({
    kind: "peer_message",
    fromSessionId: "lead-a",
    toSessionId: "lead-b",
    leadSessionId: "lead-a",
    text: "peer update",
  });
  const path = writeCoordinationMessage(record, runtime);
  assert.deepEqual(readCoordinationMessage(path), record);
  const remoteRecord = {
    ...record,
    id: id(),
    peerSource: { role: "lead" as const, remoteOrdinary: true as const },
  };
  const remotePath = writeCoordinationMessage(remoteRecord, runtime);
  assert.deepEqual(readCoordinationMessage(remotePath), remoteRecord);
  assert.equal(coordinationMessagePath(runtime, record.toSessionId, record.id), path);
  assert.equal(coordinationMessageBytes(record), chiefMessageBytes(record));
  assert.throws(
    () => writeCoordinationMessage({ ...record, kind: "peer" } as never, runtime),
    /Invalid Chief message record/,
  );
  for (const peerSource of [
    { role: "lead", remoteOrdinary: false },
    { role: "lead", remoteOrdinary: true, socket: "/sock" },
    {
      role: "lead",
      remoteOrdinary: true,
      socket: "/sock",
      group: null,
      managed: false,
    },
    { role: "manager", remoteOrdinary: true },
    { role: "lead", remoteOrdinary: true, extra: "field" },
  ]) {
    assert.throws(
      () => writeCoordinationMessage({ ...record, id: id(), peerSource } as never, runtime),
      /Invalid Chief message record/,
    );
  }
  assert.throws(
    () => writeCoordinationMessage({ ...record, unsupportedField: true } as never, runtime),
    /Invalid Chief message record/,
  );
  const ordinaryNoGroup = {
    ...record,
    id: id(),
    peerSource: {
      role: "lead" as const,
      socket: "/sock",
      group: null,
      managed: false,
    },
  };
  writeCoordinationMessage(ordinaryNoGroup, runtime);
  assert.deepEqual(
    readCoordinationMessage(
      coordinationMessagePath(runtime, record.toSessionId, ordinaryNoGroup.id),
    ),
    ordinaryNoGroup,
  );
  assert.throws(
    () =>
      writeCoordinationMessage(
        {
          ...record,
          resultBindings: [{ ref: "result:implementation#01", canonicalRef: `result:${id()}` }],
        },
        runtime,
      ),
    /Invalid Chief message record/,
  );

  const prefix = "é\t".repeat(32);
  const recordFor = (suffix: string) => message({ kind: "peer_message", text: prefix + suffix });
  let low = 0;
  let high = COORDINATION_MESSAGE_MAX_BYTES;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (coordinationMessageBytes(recordFor("x".repeat(middle))) <= COORDINATION_MESSAGE_MAX_BYTES)
      low = middle;
    else high = middle - 1;
  }
  const exact = recordFor("x".repeat(low));
  const over = recordFor("x".repeat(low + 1));
  assert.equal(coordinationMessageBytes(exact), COORDINATION_MESSAGE_MAX_BYTES);
  assert.equal(coordinationMessageBytes(over), COORDINATION_MESSAGE_MAX_BYTES + 1);
  writeCoordinationMessage(exact, runtime);
  const overPath = writeCoordinationMessage(over, runtime);
  assert.ok(statSync(overPath).size <= COORDINATION_MESSAGE_MAX_BYTES);
  assert.deepEqual(readCoordinationMessage(overPath), over);
});

test("peer recipient role binds durably with legacy same-role normalization and preserved digest", () => {
  const runtime = supervisionRuntime(socket());
  const base = message({
    kind: "peer_message",
    fromSessionId: "lead-a",
    toSessionId: "lead-b",
    leadSessionId: "lead-a",
  });
  const legacy = { ...base } as Record<string, unknown>;
  delete legacy.recipientRole;
  const legacyRecord = legacy as unknown as ChiefMessageRecord;
  const path = writeCoordinationMessage(legacyRecord, runtime);
  const read = readCoordinationMessage(path);
  assert.equal(read.recipientRole, "lead");
  assert.equal(peerMessageOriginRole(read), "lead");
  assert.equal(peerMessageRecipientRole(read), "lead");
  assert.equal(peerMessageRecipientRole(legacyRecord), "lead");
  // Rewriting the legacy-shaped record deduplicates against the normalized durable record.
  assert.equal(writeCoordinationMessage({ ...legacyRecord }, runtime), path);
  // Digest/receipt semantics for legacy and explicit same-role records are unchanged.
  assert.equal(coordinationMessageDigest(read), coordinationMessageDigest(legacyRecord));
  writePeerDeliveryReceipt(runtime, legacyRecord);
  assert.equal(
    hasPeerDeliveryReceipt(runtime, read.toSessionId, read.id, coordinationMessageDigest(read)),
    true,
  );
  const advertised = { ...read, messagingProtocol: 1 };
  assert.notEqual(coordinationMessageDigest(advertised), coordinationMessageDigest(read));
  assert.notEqual(
    coordinationMessageDigest({ ...advertised, exactBuildRequired: true }),
    coordinationMessageDigest(advertised),
  );
  for (const invalid of [0, -1, 1.5, "1"])
    assert.throws(() =>
      writeCoordinationMessage(
        { ...read, messagingProtocol: invalid } as ChiefMessageRecord,
        runtime,
      ),
    );
  const mixed = { ...read, id: id(), recipientRole: "manager" as const };
  assert.notEqual(coordinationMessageDigest(mixed), coordinationMessageDigest(read));
  assert.equal(peerMessageRecipientRole(mixed), "manager");
  assert.equal(normalizePeerMessageRecord(mixed).recipientRole, "manager");
  const mixedPath = writeCoordinationMessage(mixed, runtime);
  assert.equal(readCoordinationMessage(mixedPath).recipientRole, "manager");
  // Removal accepts the pre-normalization expected record.
  removeChiefMessage(runtime, read.toSessionId, read.id, legacyRecord);
  assert.deepEqual(listCoordinationMessagePaths(runtime, "lead-b"), [mixedPath]);
  for (const bad of [
    { ...base, id: id(), recipientRole: "chief" },
    { ...message({}), id: id(), recipientRole: "lead" },
    { ...base, id: id(), peerSource: undefined },
  ]) {
    assert.throws(
      () => writeCoordinationMessage(bad as never, runtime),
      /Invalid Chief message record/,
    );
  }
});
test("generic coordination transport orders and renders message peers", async () => {
  const runtime = supervisionRuntime(socket());
  const older = message({
    id: id(),
    kind: "peer_message",
    fromSessionId: "lead-a",
    toSessionId: "lead-b",
    leadSessionId: "lead-a",
    text: "older",
    createdAt: 1,
  });
  const newer = { ...older, id: id(), text: "newer", createdAt: 2 };
  writeCoordinationMessage(newer, runtime);
  writeCoordinationMessage(older, runtime);
  const sent: any[] = [];
  const receipts = new Set<string>();
  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: "lead-b",
      isAuthorized: (candidate) => candidate.kind === "peer_message",
      isDelivered: (messageId) => receipts.has(messageId),
      sendMessage: (value) => {
        sent.push(value);
        receipts.add((value as any).details.id);
      },
    }),
    2,
  );
  assert.deepEqual(
    sent.map((value) => value.details.id),
    [older.id, newer.id],
  );
  assert.match(sent[0].content, /^Peer message: older$/);
  assert.doesNotMatch(sent[0].content, /to lead lead-b/);
  assert.deepEqual(listCoordinationMessagePaths(runtime, "lead-b"), []);
  assert.equal(removeCoordinationMessage, removeChiefMessage);
});

test("peer inbox defers transient topology failures and delivers after recovery", async () => {
  const runtime = peerRuntime(socket());
  const record = message({
    kind: "peer_message",
    fromSessionId: "lead-a",
    toSessionId: "lead-b",
    leadSessionId: "lead-a",
    text: "retry after topology recovers",
  });
  writeCoordinationMessage(record, runtime);
  const paths = () => listCoordinationMessagePaths(runtime, "lead-b");
  const delivered: unknown[] = [];
  let receipt = false;

  await drainCoordinationInbox({
    runtime,
    sessionId: "lead-b",
    isAuthorized: () => {
      throw new Error("Herdr topology temporarily unavailable");
    },
    isDelivered: () => receipt,
    sendMessage: (payload) => {
      delivered.push(payload);
      receipt = true;
    },
  });
  assert.equal(paths().length, 1);
  assert.deepEqual([...delivered], []);

  await drainCoordinationInbox({
    runtime,
    sessionId: "lead-b",
    isAuthorized: (candidate) =>
      candidate.peerSource?.role === "lead" &&
      "managed" in candidate.peerSource &&
      !candidate.peerSource.managed,
    isDelivered: () => receipt,
    sendMessage: (payload) => {
      delivered.push(payload);
      receipt = true;
    },
  });
  assert.equal(delivered.length, 1);
  await drainCoordinationInbox({
    runtime,
    sessionId: "lead-b",
    isAuthorized: () => true,
    isDelivered: () => receipt,
    sendMessage: () => assert.fail("receipt must prevent replay"),
  });
  assert.deepEqual(paths(), []);
});

test("peer inbox removes a definitively ineligible message without replay", async () => {
  const runtime = peerRuntime(socket());
  const record = message({
    kind: "peer_message",
    fromSessionId: "lead-a",
    toSessionId: "lead-b",
    leadSessionId: "lead-a",
    text: "recipient moved groups",
  });
  writeCoordinationMessage(record, runtime);
  let sends = 0;

  await drainCoordinationInbox({
    runtime,
    sessionId: "lead-b",
    isAuthorized: () => false,
    isDelivered: () => false,
    sendMessage: () => {
      sends++;
    },
  });
  assert.deepEqual(listCoordinationMessagePaths(runtime, "lead-b"), []);

  await drainCoordinationInbox({
    runtime,
    sessionId: "lead-b",
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: () => {
      sends++;
    },
  });
  assert.equal(sends, 0);
});

test("peer presence and inbox transport are shared across socket runtimes", async () => {
  const socketA = socket();
  const socketB = socket();
  const runtimeA = supervisionRuntime(socketA);
  const runtimeB = supervisionRuntime(socketB);
  const peersA = peerRuntime(socketA);
  const peersB = peerRuntime(socketB);
  const peerA = peerRecord(peersA, "lead-a");
  const peerB = peerRecord(peersB, "lead-b");
  try {
    assert.notEqual(runtimeA.root, runtimeB.root);
    assert.equal(peersA.root, peersB.root);
    writePeerLeadRecord(peersA, peerA.record);
    writePeerLeadRecord(peersB, peerB.record);
    assert.deepEqual(
      listPeerLeadRecords(peersB)
        .map((record) => record.piSessionId)
        .sort(),
      ["lead-a", "lead-b"],
    );

    const chiefRecord = message({ toSessionId: "chief-b" });
    writeChiefMessage(chiefRecord, runtimeA);
    assert.deepEqual(listChiefMessagePaths(runtimeB, "chief-b"), []);
    assert.deepEqual(listChiefMessagePaths(runtimeA, "chief-b"), [
      chiefMessagePath(runtimeA, "chief-b", chiefRecord.id),
    ]);

    const record = message({
      kind: "peer_message",
      fromSessionId: "lead-a",
      toSessionId: "lead-b",
      leadSessionId: "lead-a",
      leaseId: peerA.record.claim.id,
      text: "shared peer inbox",
    });
    writeCoordinationMessage(record, peersA);
    const sent: any[] = [];
    let delivered = false;
    assert.equal(
      await drainCoordinationInbox({
        runtime: peersB,
        sessionId: "lead-b",
        isAuthorized: (candidate) =>
          candidate.kind === "peer_message" &&
          candidate.fromSessionId === "lead-a" &&
          candidate.toSessionId === "lead-b",
        isDelivered: () => delivered,
        sendMessage: (value) => {
          sent.push(value);
          delivered = true;
        },
      }),
      1,
    );
    assert.equal(sent[0].details.id, record.id);
    assert.match(sent[0].content, /^Peer message: shared peer inbox$/);
    assert.doesNotMatch(sent[0].content, /to lead lead-b/);
    assert.deepEqual(listCoordinationMessagePaths(peersA, "lead-b"), []);
  } finally {
    removePeerLeadRecord(peersA, peerA.record.piSessionId, peerA.record);
    removePeerLeadRecord(peersB, peerB.record.piSessionId, peerB.record);
    peerA.release();
    peerB.release();
  }
});

test("peer receiver authorization rejects a self-addressed record", async () => {
  const runtime = peerRuntime(socket());
  const record = message({
    kind: "peer_message",
    fromSessionId: "lead-self",
    toSessionId: "lead-self",
    leadSessionId: "lead-self",
  });
  writeCoordinationMessage(record, runtime);
  const sent: any[] = [];
  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: "lead-self",
      isAuthorized: (candidate) =>
        candidate.kind === "peer_message" &&
        candidate.toSessionId === "lead-self" &&
        candidate.fromSessionId !== candidate.toSessionId &&
        candidate.leadSessionId === candidate.fromSessionId,
      isDelivered: () => false,
      sendMessage: (value) => {
        sent.push(value);
      },
    }),
    0,
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(listCoordinationMessagePaths(runtime, "lead-self"), []);
});

test("ordinary Lead coordination works when Manager account authority is unavailable", (t) => {
  const account = os.userInfo();
  const lookup = t.mock.method(os, "userInfo", () => ({
    ...account,
    homedir: "not-an-absolute-account-home",
  }));
  const runtime = supervisionRuntime(socket());
  const value = state("lead");
  writeLeadCoordinationState(runtime, value);
  assert.deepEqual(readLeadCoordinationState(runtime, "lead"), value);
  assert.equal(lookup.mock.callCount(), 0);

  const repo = join(tmpdir(), "manager-repository");
  const unavailable = /Unable to verify the OS account home for Manager authority/;
  assert.throws(() => readManagerDescriptorStatus(runtime, repo), unavailable);
  assert.throws(() => claimManagerStartupLock(repo), unavailable);
  assert.throws(() => listManagerDescriptors(runtime), unavailable);
});

test("lead coordination state is strict, private, bounded, and atomic", () => {
  const runtime = supervisionRuntime(socket());
  const value = state("lead");
  const path = writeLeadCoordinationState(runtime, value);
  assert.deepEqual(readLeadCoordinationState(runtime, "lead"), value);
  assert.deepEqual(Object.keys(value).sort(), [
    "build",
    "instanceId",
    "piSessionId",
    "updatedAt",
    "version",
  ]);
  assert.match(path.split(sep).join("/"), /coordinators\/[0-9a-f]{64}\.json$/);
  assertPosixMode(path, 0o600);
  assertPosixMode(runtime.leads, 0o700);
  assert.throws(() => writeLeadCoordinationState(runtime, { ...value, version: 2 } as never));
  assert.throws(() =>
    writeLeadCoordinationState(runtime, {
      ...value,
      availability: "ready",
    } as never),
  );
  const attested = {
    ...value,
    startupAttestation: {
      kind: "model_restore" as const,
      assignmentId: value.piSessionId,
      generation: value.instanceId,
      result: "verified" as const,
    },
  };
  writeLeadCoordinationState(runtime, attested);
  assert.deepEqual(readLeadCoordinationState(runtime, "lead"), attested);
  assert.throws(() =>
    writeLeadCoordinationState(runtime, {
      ...attested,
      startupAttestation: {
        ...attested.startupAttestation,
        generation: randomUUID(),
      },
    } as never),
  );
  writeFileSync(path, JSON.stringify({ ...value, piSessionId: "other" }));
  assert.throws(() => readLeadCoordinationState(runtime, "lead"), /Unable to read/);
});

test("Core Manager readiness binds native proof to the configured session", () => {
  const runtime = supervisionRuntime(socket());
  const sessionId = id();
  const value = {
    ...state(sessionId),
    role: "manager" as const,
    startupAttestation: {
      kind: "model_restore" as const,
      assignmentId: sessionId,
      generation: "",
      result: "verified" as const,
      launchId: id(),
      launchConfiguration: "a".repeat(64),
      coreExecution: {
        server: {
          endpoint: socket(),
          id: "a".repeat(32),
          socket: "file",
          pid: 1,
          birth: "birth",
          peer: "peer",
        },
        process: { address: "t1", birth: "birth", created: 1, cwd: tmpdir(), pid: 2 },
        session: { id: sessionId, path: join(tmpdir(), "session.jsonl") },
      },
    },
  };
  value.startupAttestation.generation = value.instanceId;
  writeLeadCoordinationState(runtime, value);
  assert.deepEqual(readLeadCoordinationState(runtime, sessionId), value);
  const { coreExecution } = value.startupAttestation;
  for (const invalid of [
    { ...value.startupAttestation, launchConfiguration: undefined },
    {
      ...value.startupAttestation,
      coreExecution: { ...coreExecution, session: { ...coreExecution.session, id: id() } },
    },
  ]) {
    assert.throws(
      () => writeLeadCoordinationState(runtime, { ...value, startupAttestation: invalid }),
      /Invalid lead coordination state/,
    );
    assert.deepEqual(readLeadCoordinationState(runtime, sessionId), value);
  }
});

test("Coordinator startup authorization is one-shot and exact; readiness matches only the claimed launch", (t) => {
  const originalSocket = process.env.HERDR_SOCKET_PATH;
  const socketPath = socket();
  process.env.HERDR_SOCKET_PATH = socketPath;
  t.after(() => {
    if (originalSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = originalSocket;
  });
  const runtime = supervisionRuntime();
  const admission = acquireCoordinatorAdmission();
  try {
    const attempt = {
      version: 2,
      sessionId: id(),
      role: "lead",
      checkoutPath: join(dirname(socketPath), "checkout"),
      workspaceId: "workspace",
      tabId: "tab",
      paneId: "pane",
      terminalId: "terminal",
      createdAt: Date.now(),
      admission: admission.claim,
      launchId: id(),
      sessionFile: join(dirname(socketPath), "sessions", "exact.jsonl"),
      phase: "pending",
    } satisfies Extract<CoordinatorStartAttempt, { phase: "pending" }>;
    const failure = { stage: "execution", message: "Execution profile invalid" } as const;
    const ready = {
      ...state(attempt.sessionId),
      role: "lead" as const,
    };
    const attested = {
      ...ready,
      startupAttestation: {
        kind: "model_restore" as const,
        assignmentId: attempt.sessionId,
        generation: ready.instanceId,
        result: "verified" as const,
        launchId: attempt.launchId,
      },
    };
    for (const invalid of [
      { ...attempt, launchId: attempt.sessionId },
      { ...attempt, launchId: "not-a-uuid" },
      { ...attempt, sessionFile: [dirname(attempt.sessionFile), "..", "exact.jsonl"].join(sep) },
      { ...attempt, terminalId: "" },
      { ...attempt, tabId: undefined },
      { ...attempt, admission: undefined },
      { ...attempt, failure },
    ])
      assert.throws(
        () => writeCoordinatorStartAttempt(runtime, invalid as typeof attempt),
        /Invalid pending/,
      );

    assert.equal(readCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
    writeCoordinatorStartAttempt(runtime, { ...attempt, definition: undefined });
    assert.throws(() => writeCoordinatorStartAttempt(runtime, attempt), /already exists/);
    assert.deepEqual(getPendingCoordinatorStartAttempt(runtime, attempt.sessionId), attempt);
    const changed = { ...attempt, terminalId: "other" };
    assert.throws(() => claimCoordinatorStartAttempt(runtime, changed), /changed before claim/);
    assert.throws(
      () => reportCoordinatorStartupFailure(runtime, changed, failure),
      /changed before failure/,
    );
    assert.throws(
      () => settleCoordinatorStartAttempt(runtime, changed),
      /changed before settlement/,
    );

    const claimed = claimCoordinatorStartAttempt(runtime, { ...attempt, definition: undefined });
    assert.deepEqual(readCoordinatorStartAttempt(runtime, attempt.sessionId), claimed);
    assert.equal(getPendingCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
    assert.throws(() => claimCoordinatorStartAttempt(runtime, attempt), /changed before claim/);
    assert.throws(
      () => settleCoordinatorStartAttempt(runtime, attempt),
      /changed before settlement/,
    );

    writeLeadCoordinationState(runtime, attested);
    assert.deepEqual(readLeadCoordinationState(runtime, attempt.sessionId), attested);
    assert.equal(matchesStartupAttestation(attested, claimed, BUILD), true);
    assert.equal(matchesStartupAttestation(attested, attempt, BUILD), false);
    assert.equal(matchesStartupAttestation(ready, claimed, BUILD), false);
    assert.equal(
      matchesStartupAttestation(attested, claimed, { ...BUILD, sha256: "b".repeat(64) }),
      false,
    );
    assert.equal(
      matchesStartupAttestation({ ...attested, role: "manager" }, claimed, BUILD),
      false,
    );
    assert.equal(
      matchesStartupAttestation({ ...attested, instanceId: id() }, claimed, BUILD),
      false,
    );
    assert.throws(() =>
      writeLeadCoordinationState(runtime, {
        ...attested,
        startupAttestation: { ...attested.startupAttestation, launchId: "invalid" },
      }),
    );

    for (const message of ["", "invalid\nline", "é".repeat(513)])
      assert.throws(
        () => reportCoordinatorStartupFailure(runtime, claimed, { ...failure, message }),
        /Invalid.*diagnostic/,
      );
    const failed = reportCoordinatorStartupFailure(runtime, claimed, failure);
    assert.deepEqual(listCoordinatorStartupRecords(runtime), { records: [failed], problems: [] });
    assert.equal(matchesStartupAttestation(attested, failed, BUILD), false);
    assert.throws(
      () => reportCoordinatorStartupFailure(runtime, claimed, failure),
      /changed before failure/,
    );
    assert.equal(settleCoordinatorStartAttempt(runtime, failed), true);
    assert.equal(settleCoordinatorStartAttempt(runtime, failed), false);

    const next = { ...attempt, launchId: id() };
    writeCoordinatorStartAttempt(runtime, next);
    assert.throws(() => claimCoordinatorStartAttempt(runtime, attempt), /changed before claim/);
    assert.throws(
      () => reportCoordinatorStartupFailure(runtime, claimed, failure),
      /changed before failure/,
    );
    assert.throws(
      () => settleCoordinatorStartAttempt(runtime, failed),
      /changed before settlement/,
    );
    assert.equal(matchesStartupAttestation(attested, { ...next, phase: "claimed" }, BUILD), false);
    const preClaimFailure = reportCoordinatorStartupFailure(runtime, next, {
      stage: "identity",
      message: "Assignment scope could not be verified",
    });
    assert.equal(settleCoordinatorStartAttempt(runtime, preClaimFailure), true);
  } finally {
    admission.release();
  }
});

test("Coordinator startup inventory retains expired attempts and separates historical evidence from authorization", (t) => {
  const originalSocket = process.env.HERDR_SOCKET_PATH;
  const socketPath = socket();
  process.env.HERDR_SOCKET_PATH = socketPath;
  t.after(() => {
    if (originalSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = originalSocket;
  });
  const runtime = supervisionRuntime();
  const admission = acquireCoordinatorAdmission();
  const attempt = {
    version: 2,
    sessionId: id(),
    role: "manager",
    checkoutPath: join(dirname(socketPath), "checkout"),
    canonicalRepoKey: join(dirname(socketPath), "checkout", ".git"),
    workspaceId: "workspace",
    tabId: "tab",
    paneId: "pane",
    terminalId: "terminal",
    createdAt: Date.now(),
    admission: admission.claim,
    launchId: id(),
    sessionFile: join(dirname(socketPath), "sessions", "exact.jsonl"),
    phase: "pending",
  } satisfies Extract<CoordinatorStartAttempt, { phase: "pending" }>;
  try {
    assert.throws(
      () =>
        writeCoordinatorStartAttempt(runtime, {
          ...attempt,
          recoverySessionFile: join(dirname(attempt.sessionFile), "other.jsonl"),
        }),
      /Invalid pending/,
    );
    writeCoordinatorStartAttempt(runtime, attempt);
    const clock = t.mock.method(Date, "now", () => attempt.createdAt + 11 * 60 * 1000);
    try {
      assert.equal(getPendingCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
      assert.throws(
        () => claimCoordinatorStartAttempt(runtime, attempt),
        /no longer has current admission/,
      );
      assert.deepEqual(listCoordinatorStartupRecords(runtime), {
        records: [attempt],
        problems: [],
      });
    } finally {
      clock.mock.restore();
    }
  } finally {
    admission.release();
  }
  assert.equal(getPendingCoordinatorStartAttempt(runtime, attempt.sessionId), undefined);
  assert.throws(
    () => claimCoordinatorStartAttempt(runtime, attempt),
    /no longer has current admission/,
  );

  const directory = join(runtime.root, "manager-start-intents");
  const historical = {
    version: 1,
    sessionId: id(),
    canonicalRepoKey: attempt.canonicalRepoKey,
    checkoutPath: attempt.checkoutPath,
    workspaceId: "unrelated-workspace",
    paneId: attempt.paneId,
    tabId: attempt.tabId,
    role: "assigned-lead",
    assignmentRepoKey: "assignment-repository",
    branch: "feature/work",
    createdAt: 0,
    admission: attempt.admission,
  } satisfies HistoricalCoordinatorStartIntent;
  const path = join(directory, startupRecordName(historical.sessionId));
  const legacyRecord = JSON.stringify(historical);
  writeFileSync(path, legacyRecord);
  assert.deepEqual(readCoordinatorStartupRecord(runtime, historical.sessionId), historical);
  assert.throws(() => readCoordinatorStartAttempt(runtime, historical.sessionId), /Incompatible/);
  assert.throws(
    () => getPendingCoordinatorStartAttempt(runtime, historical.sessionId),
    /Incompatible/,
  );
  assert.throws(
    () => writeCoordinatorStartAttempt(runtime, { ...attempt, sessionId: historical.sessionId }),
    /already exists/,
  );
  const inventory = listCoordinatorStartupRecords(runtime);
  assert.deepEqual(inventory.problems, []);
  assert.deepEqual(new Set(inventory.records), new Set([attempt, historical]));

  const replaced = { ...historical, paneId: "replacement-pane" };
  writeFileSync(path, JSON.stringify(replaced));
  assert.throws(
    () => settleCoordinatorStartupRecord(runtime, historical),
    /changed before settlement/,
  );
  assert.deepEqual(readCoordinatorStartupRecord(runtime, historical.sessionId), replaced);

  writeFileSync(path, JSON.stringify({ ...attempt, sessionId: historical.sessionId }));
  assert.throws(
    () => settleCoordinatorStartupRecord(runtime, replaced),
    /changed before settlement/,
  );
  assert.equal(
    readCoordinatorStartAttempt(runtime, historical.sessionId)?.launchId,
    attempt.launchId,
  );

  writeFileSync(path, legacyRecord);
  assert.equal(
    settleCoordinatorStartupRecord(runtime, { ...historical, definition: undefined }),
    true,
  );
  assert.equal(settleCoordinatorStartupRecord(runtime, historical), false);
  assert.equal(readCoordinatorStartupRecord(runtime, historical.sessionId), undefined);
  assert.deepEqual(listCoordinatorStartupRecords(runtime), { records: [attempt], problems: [] });
  assert.equal(settleCoordinatorStartAttempt(runtime, attempt), true);
});

function startupRecordName(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex") + ".json";
}

test("Coordinator startup inventory classifies untrusted observations without accepting their scope", (t) => {
  const runtime = supervisionRuntime(socket());
  const directory = join(runtime.root, "manager-start-intents");
  assert.deepEqual(listCoordinatorStartupRecords(runtime), { records: [], problems: [] });
  mkdirSync(directory, { recursive: true });
  const sessionId = id();
  const recordName = startupRecordName(sessionId);
  const path = join(directory, recordName);
  const historical = {
    version: 1,
    sessionId,
    canonicalRepoKey: join(runtime.root, "checkout", ".git"),
    checkoutPath: join(runtime.root, "checkout"),
    workspaceId: "workspace",
    paneId: "pane",
    createdAt: 0,
  } satisfies HistoricalCoordinatorStartIntent;
  writeFileSync(path, JSON.stringify(historical));
  assert.deepEqual(readCoordinatorStartupRecord(runtime, sessionId), historical);
  for (const [content, reason] of [
    ["{", "invalid"],
    [JSON.stringify({ ...historical, version: 3 }), "unsupported_version"],
    [JSON.stringify({ ...historical, version: "1" }), "invalid"],
    [JSON.stringify({ ...historical, sessionId: id() }), "invalid"],
    [JSON.stringify({ ...historical, role: "assigned-lead" }), "invalid"],
    [JSON.stringify({ ...historical, recoverySessionFile: historical.checkoutPath }), "invalid"],
    [JSON.stringify({ ...historical, launchId: id() }), "invalid"],
    [" ".repeat(8193), "unsafe_record"],
  ] as const) {
    writeFileSync(path, content);
    assert.deepEqual(listCoordinatorStartupRecords(runtime), {
      records: [],
      problems: [{ reason, recordName }],
    });
    assert.throws(() => readCoordinatorStartupRecord(runtime, sessionId));
  }
  unlinkSync(path);
  mkdirSync(path);
  assert.deepEqual(listCoordinatorStartupRecords(runtime), {
    records: [],
    problems: [{ reason: "unsafe_record", recordName }],
  });
  assert.throws(() => readCoordinatorStartupRecord(runtime, sessionId));
  rmSync(path, { recursive: true });
  if (process.platform !== "win32") {
    const target = join(directory, "ignored-target");
    writeFileSync(target, JSON.stringify(historical));
    symlinkSync(target, path);
    assert.deepEqual(listCoordinatorStartupRecords(runtime), {
      records: [],
      problems: [{ reason: "unsafe_record", recordName }],
    });
    assert.throws(() => readCoordinatorStartupRecord(runtime, sessionId));
    unlinkSync(path);
    unlinkSync(target);
  }
  for (let i = 0; i < 2_001; i++) writeFileSync(join(directory, "ignored-" + i), "");
  assert.deepEqual(listCoordinatorStartupRecords(runtime), {
    records: [],
    problems: [{ reason: "incomplete_scan" }],
  });
  rmSync(directory, { recursive: true });
  writeFileSync(directory, "not a directory");
  t.after(() => unlinkSync(directory));
  assert.deepEqual(listCoordinatorStartupRecords(runtime), {
    records: [],
    problems: [{ reason: "unsafe_record" }],
  });
  assert.throws(() => readCoordinatorStartupRecord(runtime, sessionId), /Unsafe.*directory/);
});

test("lead coordination reader ignores only the retired pendingAsk field", () => {
  const runtime = supervisionRuntime(socket());
  const current = state("legacy-lead");
  const path = writeLeadCoordinationState(runtime, current);
  writeFileSync(path, JSON.stringify({ ...current, pendingAsk: { malformed: "ignored" } }));

  const loaded = readLeadCoordinationState(runtime, current.piSessionId)!;
  assert.deepEqual(loaded, current);
  assert.equal("pendingAsk" in loaded, false);
  const projected = projectSupervision({
    agents: [
      {
        sessionId: current.piSessionId,
        sessionKind: "id",
        workspaceId: "workspace",
        paneId: "pane",
        tabId: "tab",
      },
    ],
    managedAgents: [],
    coordinationStates: [loaded],
  });
  assert.equal("pendingAsk" in projected.leads[0], false);

  for (const invalid of [
    { ...current, pendingAsk: {}, unexpected: true },
    { ...current, pendingAsk: {}, instanceId: "invalid" },
  ]) {
    writeFileSync(path, JSON.stringify(invalid));
    assert.throws(() => readLeadCoordinationState(runtime, current.piSessionId), /Unable to read/);
  }
});

test("live supervision records validate optional build evidence and require it for writes", () => {
  const runtime = supervisionRuntime(socket());
  const value = state("legacy-live");
  const path = writeLeadCoordinationState(runtime, value);
  const legacy = { ...value } as Record<string, unknown>;
  delete legacy.build;
  writeFileSync(path, JSON.stringify(legacy));
  assert.deepEqual(readLeadCoordinationState(runtime, value.piSessionId), legacy);
  assert.throws(
    () =>
      writeLeadCoordinationState(runtime, {
        ...value,
        build: { version: "v", sha256: "bad" },
      } as never),
    /Invalid lead coordination state/,
  );
  assert.throws(
    () =>
      writeLeadCoordinationState(runtime, {
        ...value,
        build: undefined,
      } as never),
    /Invalid lead coordination state/,
  );

  const record = message();
  assert.throws(
    () => writeChiefMessage({ ...record, build: undefined } as never, runtime),
    /build identity is required/,
  );
  assert.throws(
    () =>
      writeChiefMessage({ ...record, build: { version: "v", sha256: "bad" } } as never, runtime),
    /Invalid Chief message record/,
  );

  const peers = peerRuntime();
  const peer = peerRecord(peers);
  try {
    assert.throws(
      () =>
        writePeerLeadRecord(peers, {
          ...peer.record,
          build: undefined,
        } as never),
      /build identity is required/,
    );
    assert.throws(
      () =>
        writePeerLeadRecord(peers, {
          ...peer.record,
          build: { version: "v", sha256: "bad" },
        } as never),
      /Invalid peer lead record/,
    );
  } finally {
    peer.release();
  }
});

test("Chief message records reject removed coordination fields", () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  writeFileSync(path, JSON.stringify({ ...record, availability: "ready" }));
  assert.throws(() => readChiefMessage(path), /Invalid Chief message record/);
});

test("queued traffic remains correlated to the exact lead session after restart", async () => {
  const runtime = supervisionRuntime(socket());
  const original = message({ leadSessionId: "lead", fromSessionId: "lead" });
  writeChiefMessage(original, runtime);
  let delivered = 0;
  let receipt = false;
  await drainCoordinationInbox({
    runtime,
    sessionId: original.toSessionId,
    isAuthorized: (record) => record.leadSessionId === "lead" && record.fromSessionId === "lead",
    isDelivered: () => receipt,
    sendMessage: () => {
      delivered++;
      receipt = true;
    },
  });
  assert.equal(delivered, 1);
  assert.deepEqual(listChiefMessagePaths(runtime, original.toSessionId), []);
});

test("role state selects only current-session branch records and rejects malformed matching records", () => {
  const record = (data: unknown) => ({
    type: "custom",
    customType: "pi-herdsman-role",
    data,
  });
  const valid = { sessionId: "session", role: "lead", leadTools: ["read"] };
  assert.equal(
    readLeadRoleState(
      [record({ role: "chief", leadTools: [] }), record({ ...valid, sessionId: "foreign" })],
      "session",
    ),
    undefined,
  );
  assert.deepEqual(readLeadRoleState([record(valid)], "session"), {
    role: "lead",
    leadTools: ["read"],
  });
  for (const data of [
    { ...valid, role: "invalid" },
    { ...valid, leadTools: ["read", "read"] },
    { ...valid, extra: true },
  ])
    assert.throws(
      () => readLeadRoleState([record(valid), record(data)], "session"),
      /invalid pi-herdsman-role/,
    );
});

test("session identity is exact, session-wide, immutable and strict", () => {
  const record = (data: unknown) => ({
    type: "custom",
    customType: "pi-herdsman-session-kind",
    data,
  });
  const ordinary = {
    version: 1 as const,
    sessionId: "session",
    kind: "ordinary" as const,
  };
  const managed = {
    ...ordinary,
    kind: "managed" as const,
    repoKey: "repo",
    branch: "branch",
  };
  assert.equal(readSessionKind([record(managed)], "fork"), undefined);
  assert.deepEqual(readSessionKind([record(managed), record(managed)], "session"), managed);
  assert.deepEqual(readSessionKind([record(ordinary)], "session"), ordinary);
  assert.throws(
    () => readSessionKind([record(ordinary), record(managed)], "session"),
    /conflicting/,
  );
  for (const data of [
    { ...managed, branch: "" },
    { ...ordinary, version: 2 },
    { ...ordinary, extra: true },
    { ...ordinary, kind: "invalid" },
  ])
    assert.throws(() => readSessionKind([record(data)], "session"), /invalid/);
});

test("supervision authority is coordinator state, not metadata", () => {
  const piSessionId = "11111111-1111-4111-8111-111111111111";
  const lead = {
    sessionId: piSessionId,
    sessionKind: "id" as const,
    workspaceId: "api",
    paneId: "pane",
    tabId: "tab",
    displayName: "backend",
    runtimeState: "idle" as const,
    tokens: {
      pi_herdsman_name: "lead",
      pi_herdsman_herd_run_started_at: "1700000000000",
      pi_herdsman_context_percent: "61",
    },
  };
  const snapshot = projectSupervision({
    agents: [lead],
    managedAgents: [],
    coordinationStates: [state(piSessionId)],
  });
  assert.deepEqual(snapshot.leads[0].availableActions, ["inspect", "message"]);
  const serialized = serializeSupervision(snapshot).leads[0];
  assert.equal(snapshot.leads[0].lead, piSessionId);
  assert.equal(serialized.session, piSessionId);
  assert.equal("lead" in serialized, false);
  assert.deepEqual(serialized.available_tools, ["inspect_staff", "message_staff"]);
  assert.equal(snapshot.leads[0].displayName, "api/lead");
  assert.equal("display_name" in snapshot.leads[0], false);
  assert.equal(serialized.runtime_state, "idle");
  assert.equal(serialized.display_name, "api/lead");
  assert.equal(snapshot.leads[0]?.herdRunStartedAt, 1_700_000_000_000);
  assert.equal(snapshot.leads[0]?.contextPercent, 61);
  assert.equal("herdRunStartedAt" in serialized, false);
  assert.equal("contextPercent" in serialized, false);
  assert.equal("pending_ask_question" in serialized, false);
  assert.equal("needs_you" in serialized, false);

  const malformed = projectSupervision({
    agents: [
      {
        ...lead,
        tokens: {
          pi_herdsman_name: "lead",
          pi_herdsman_herd_run_started_at: "NaN",
          pi_herdsman_context_percent: "61%",
        },
      },
    ],
    managedAgents: [],
    coordinationStates: [state(piSessionId)],
  }).leads[0]!;
  assert.equal("herdRunStartedAt" in malformed, false);
  assert.equal("contextPercent" in malformed, false);
});

test("Lead supervision separates exact-build mismatches from actionable reports", () => {
  const incompatibleId = id();
  const compatibleId = id();
  const differentSha = { version: BUILD.version, sha256: "b".repeat(64) };
  const incompatibleState = state(incompatibleId, {
    role: "lead",
    build: differentSha,
  });
  const snapshot = projectSupervision({
    agents: [
      {
        sessionId: incompatibleId,
        sessionKind: "id",
        workspaceId: "workspace-a",
        paneId: "pane-a",
        tabId: "tab-a",
        herdrName: "Older Lead",
      },
      {
        sessionId: compatibleId,
        sessionKind: "id",
        workspaceId: "workspace-b",
        paneId: "pane-b",
        tabId: "tab-b",
      },
    ],
    managedAgents: [],
    coordinationStates: [incompatibleState, state(compatibleId, { role: "lead", build: BUILD })],
    localBuild: BUILD,
  });
  assert.deepEqual(
    snapshot.leads.map((report) => report.lead),
    [compatibleId],
  );
  assert.deepEqual(
    snapshot.incompatible?.map((report) => report.session),
    [incompatibleId],
  );
  assert.deepEqual(
    snapshot.incompatible?.[0] && {
      instanceId: snapshot.incompatible[0].instanceId,
      paneId: snapshot.incompatible[0].paneId,
      tabId: snapshot.incompatible[0].tabId,
      workspaceId: snapshot.incompatible[0].workspaceId,
    },
    {
      instanceId: incompatibleState.instanceId,
      paneId: "pane-a",
      tabId: "tab-a",
      workspaceId: "workspace-a",
    },
  );
  assert.equal(snapshot.incompatible?.[0]?.build.sha256, differentSha.sha256);
});

test("Lead without legacy coordination build is not actionable when build verification is requested", () => {
  const sessionId = id();
  const legacyState = state(sessionId, { role: "lead" }) as any;
  delete legacyState.build;
  const snapshot = projectSupervision({
    agents: [
      {
        sessionId,
        sessionKind: "id",
        workspaceId: "workspace-legacy",
        paneId: "pane-legacy",
        tabId: "tab-legacy",
      },
    ],
    managedAgents: [],
    coordinationStates: [legacyState],
    localBuild: BUILD,
  });
  assert.deepEqual(snapshot.leads, []);
  assert.equal(snapshot.incompatible?.length ?? 0, 0);
});

test("Manager supervision snapshot carries only its derived open workspaces", () => {
  const openWorkspaces: OpenProjectWorkspace[] = [
    {
      workspaceId: "root",
      branch: "feat/manager-supervision",
      path: "/repo",
      linked: false,
    },
    {
      workspaceId: "child",
      branch: "fix/manager-release-boundaries",
      path: "/repo-wt",
      linked: true,
    },
  ] as const;
  const snapshot = projectSupervision({
    agents: [],
    managedAgents: [],
    coordinationStates: [],
    openWorkspaces,
  });
  assert.deepEqual(snapshot.openWorkspaces, openWorkspaces);
  assert.deepEqual(
    snapshot.openWorkspaces?.map(({ workspaceId }) => workspaceId),
    ["root", "child"],
  );
  assert.equal(
    "openWorkspaces" in
      projectSupervision({
        agents: [],
        managedAgents: [],
        coordinationStates: [],
      }),
    false,
  );
});

test("live lead actions advertise transcript for persisted session candidates", () => {
  const agent = {
    sessionId: "lead",
    sessionKind: "id" as const,
    workspaceId: "workspace",
    paneId: "pane",
    tabId: "tab",
  };
  for (const piSessionFile of [undefined, "/tmp/lead.jsonl"]) {
    const snapshot = projectSupervision({
      agents: [{ ...agent, piSessionFile }],
      managedAgents: [],
      coordinationStates: [state("lead")],
    });
    assert.deepEqual(snapshot.leads[0]?.availableActions, [
      "inspect",
      ...(piSessionFile ? ["transcript"] : []),
      "message",
    ]);
    assert.equal(snapshot.leads[0]?.piSessionFile, piSessionFile);
    const serializedLead = serializeSupervision(snapshot).leads[0];
    assert.equal(serializedLead.session, "lead");
    assert.equal("lead" in serializedLead, false);
    assert.deepEqual(serializedLead.available_tools, [
      "inspect_staff",
      ...(piSessionFile ? ["read_staff_transcript"] : []),
      "message_staff",
    ]);
    const serialized = JSON.stringify(serializeSupervision(snapshot));
    assert.equal(serialized.includes("piSessionFile"), false);
    assert.equal(serialized.includes("/tmp/lead.jsonl"), false);
  }
});

test("supervision presentation preserves provenance and naming fallbacks", () => {
  const namedSession = "11111111-1111-4111-8111-111111111111";
  const unnamedSessionA = "22222222-2222-4222-8222-222222222222";
  const unnamedSessionB = "33333333-3333-4333-8333-333333333333";
  const base = (sessionId: string) => ({
    sessionId,
    sessionKind: "id" as const,
    workspaceId: "workspace",
    paneId: `pane-${sessionId}`,
    tabId: `tab-${sessionId}`,
  });
  const snapshot = projectSupervision({
    agents: [
      {
        ...base(namedSession),
        herdrName: "opaque_0123456789abcdef",
        tabLabel: "tab label",
        tokens: { pi_herdsman_name: "pi-session" },
        display_agent: "mac-system-theme",
      },
      base(unnamedSessionA),
      base(unnamedSessionB),
    ] as any,
    managedAgents: [],
    coordinationStates: [state(namedSession), state(unnamedSessionA), state(unnamedSessionB)],
    workspaceProvenance: new Map([
      [
        "workspace",
        {
          repoName: "pi-herdsman",
          branch: "feat/supervision",
          workspaceLabel: "wrong-workspace-label",
        },
      ],
    ]),
  });
  assert.equal(
    snapshot.leads.find((lead) => lead.lead === namedSession)!.displayName,
    "pi-herdsman/feat/supervision/pi-session",
  );
  assert.equal(snapshot.leads[0]!.branch, "feat/supervision");
  assert.equal(
    snapshot.leads.some((lead) => lead.displayName.includes("mac-system-theme")),
    false,
  );
  assert.deepEqual(
    snapshot.leads.map((lead) => lead.lead),
    [unnamedSessionA, unnamedSessionB, namedSession],
  );
  assert.deepEqual(
    snapshot.leads.filter((lead) => lead.lead !== namedSession).map((lead) => lead.displayName),
    ["pi-herdsman/feat/supervision/lead-22222222", "pi-herdsman/feat/supervision/lead-33333333"],
  );
  {
    const sessions = [
      "77777777-7777-4777-8777-777777777777",
      "88888888-8888-4888-8888-888888888888",
      "99999999-9999-4999-8999-999999999999",
    ];
    const agents: LiveAgent[] = sessions.map((sessionId) => ({
      sessionId,
      sessionKind: "id" as const,
      workspaceId: "workspace",
      paneId: `pane-${sessionId}`,
      tabId: `tab-${sessionId}`,
      herdrName: "unstable-herdr-name",
      tabLabel: "unstable tab label",
    }));
    agents[1]!.tokens = { pi_herdsman_name: "none" };
    agents[2]!.tokens = { pi_herdsman_name: "meaningful token" };
    const snapshot = projectSupervision({
      agents,
      managedAgents: [],
      coordinationStates: sessions.map((sessionId) => state(sessionId)),
      workspaceProvenance: new Map([["workspace", { workspaceLabel: "project" }]]),
    });
    assert.deepEqual(
      snapshot.leads.map((lead) => lead.displayName),
      ["project/meaningful token", "project/none", "project/unstable-herdr-name"],
    );
  }
  {
    const makeAgent = (sessionId: string, workspaceId: string) => ({
      sessionId,
      sessionKind: "id" as const,
      workspaceId,
      paneId: `${workspaceId}-pane`,
      tabId: `${workspaceId}-tab`,
    });
    const sessions = [
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
    ];
    const snapshot = projectSupervision({
      agents: [
        makeAgent(sessions[0]!, "explicit"),
        makeAgent(sessions[1]!, "cwd"),
        makeAgent(sessions[2]!, "id"),
      ],
      managedAgents: [],
      coordinationStates: sessions.map((sessionId) => state(sessionId)),
      workspaceProvenance: new Map([
        ["explicit", { workspaceLabel: "my-workspace" }],
        ["cwd", { workspaceCwd: "/tmp/project" }],
      ]),
    });
    assert.deepEqual(
      new Set(snapshot.leads.map((lead) => lead.displayName)),
      new Set(["my-workspace/lead-44444444", "project/lead-55555555", "id/lead-66666666"]),
    );
  }
});

test("supervision fails closed on invalid live identities and coordination records", () => {
  const lead = {
    sessionId: "lead",
    sessionKind: "id" as const,
    workspaceId: "w",
    paneId: "p",
    tabId: "t",
  };
  const valid = {
    sessionId: "lead",
    sessionKind: "id" as const,
    workspaceId: "w",
    paneId: "p",
    tabId: "t",
  };
  assert.deepEqual(
    projectSupervision({
      agents: [lead, { ...lead, paneId: "other" }],
      coordinationStates: [state("lead"), state("lead")],
      managedAgents: [],
    }).leads,
    [],
  );
  assert.equal(
    projectSupervision({
      agents: [{ ...valid, paneId: "" }, valid],
      managedAgents: [],
      coordinationStates: [state("lead")],
    }).leads.length,
    1,
  );
  assert.deepEqual(
    projectSupervision({
      agents: [valid, { ...valid, sessionId: "other" }],
      managedAgents: [],
      coordinationStates: [state("lead"), state("other")],
    }).leads,
    [],
  );
});

test("lead session binds queued traffic and invalidation removes authority", () => {
  const runtime = supervisionRuntime(socket());
  const old = state("lead", { instanceId: id() });
  writeLeadCoordinationState(runtime, old);
  const record = message({ leadSessionId: "lead", fromSessionId: "lead" });
  writeChiefMessage(record, runtime);
  const current = state("lead", { instanceId: id() });
  writeLeadCoordinationState(runtime, current);
  let delivered = false;
  return drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: (candidate) => candidate.leadSessionId === "lead",
    isDelivered: () => delivered,
    sendMessage: () => {
      delivered = true;
    },
  }).then(() => {
    assert.equal(delivered, true);
    assert.equal(listChiefMessagePaths(runtime, "chief").length, 0);
    invalidateLeadCoordinationState(runtime, "lead");
    assert.equal(readLeadCoordinationState(runtime, "lead"), undefined);
  });
});

test("stale lead invalidation preserves a replacement generation", () => {
  const runtime = supervisionRuntime(socket());
  const generationA = state("lead", { instanceId: id() });
  const generationB = state("lead", { instanceId: id() });
  writeLeadCoordinationState(runtime, generationA);
  writeLeadCoordinationState(runtime, generationB);
  invalidateLeadCoordinationState(runtime, "lead", generationA.instanceId);
  assert.deepEqual(readLeadCoordinationState(runtime, "lead"), generationB);
});

test("supervision serializes nested lifecycle evidence and counts only active states", () => {
  const states = [
    "idle",
    "working",
    "blocked",
    "settling",
    "starting",
    "done",
    "unknown",
    "lost",
  ] as const;
  const snapshot = projectSupervision({
    agents: [
      {
        sessionId: "lead",
        sessionKind: "id",
        workspaceId: "w",
        paneId: "p",
        tabId: "t",
        runtimeState: "idle",
      },
    ],
    coordinationStates: [state("lead")],
    managedAgents: states.map((runtimeState, i) => ({
      piSessionId: String(i),
      ownerSessionId: i === 0 ? "lead" : String(i - 1),
      workspaceId: "w",
      paneId: String(i),
      runtimeState,
    })),
  });
  const serialized = serializeSupervision(snapshot).leads[0];
  assert.equal(serialized.runtime_state, "idle");
  assert.deepEqual(serialized.agent_counts, { active: 3, blocked: 1, total: 8 });
  assert.deepEqual(
    serialized.agents,
    states.map((state, i) => ({ id: String(i), label: String(i), state })),
  );
});

test("supervision excludes descendants of ambiguous agent owners", () => {
  const lead = {
    sessionId: "lead",
    sessionKind: "id" as const,
    workspaceId: "w",
    paneId: "p",
    tabId: "t",
  };
  const snapshot = projectSupervision({
    agents: [lead],
    coordinationStates: [state("lead")],
    managedAgents: [
      {
        piSessionId: "parent",
        ownerSessionId: "lead",
        workspaceId: "w",
        paneId: "a",
        runtimeState: "working",
      },
      {
        piSessionId: "parent",
        ownerSessionId: "other-lead",
        workspaceId: "w",
        paneId: "b",
        runtimeState: "working",
      },
      {
        piSessionId: "child",
        ownerSessionId: "parent",
        workspaceId: "w",
        paneId: "c",
        runtimeState: "working",
      },
    ],
  });
  assert.deepEqual(snapshot.leads[0].agentCounts, {
    active: 0,
    blocked: 0,
    total: 0,
  });
});

test("terminal malformed inbox files do not gate a later send", () => {
  const runtime = supervisionRuntime(socket());
  const malformedId = id();
  const malformedPath = chiefMessagePath(runtime, "lead", malformedId);
  mkdirSync(malformedPath.slice(0, malformedPath.lastIndexOf("/")), {
    recursive: true,
  });
  writeFileSync(malformedPath, "{ truncated", "utf8");
  assert.equal(readFileSync(malformedPath, "utf8"), "{ truncated");
  assert.equal(chiefMessageQuarantined(runtime, "lead", malformedId), false);
});

test("quarantined queued messages are excluded and non-blocking", () => {
  for (const kind of ["excluded", "new-message"] as const) {
    const runtime = supervisionRuntime(socket());
    if (kind === "excluded") {
      const record = message({ kind: "lead_message" });
      writeChiefMessage(record, runtime);
      quarantineChiefMessage(runtime, record.toSessionId, record.id);
      assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
      assert.equal(listChiefMessagePaths(runtime, record.toSessionId).length, 1);
    } else if (kind === "new-message") {
      const first = message({ kind: "chief_message", toSessionId: "lead" });
      const second = message({ kind: "chief_message", toSessionId: "lead" });
      writeChiefMessage(first, runtime);
      quarantineChiefMessage(runtime, first.toSessionId, first.id);
      writeChiefMessage(second, runtime);
      assert.equal(listChiefMessagePaths(runtime, "lead").length, 2);
    }
  }
});

test("removing a chief message removes its quarantine marker", () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  writeChiefMessage(record, runtime);
  quarantineChiefMessage(runtime, record.toSessionId, record.id);
  removeChiefMessage(runtime, record.toSessionId, record.id);
  assert.throws(() => readChiefMessage(chiefMessagePath(runtime, "chief", record.id)));
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), false);
  removeChiefMessage(runtime, record.toSessionId, record.id);
  quarantineChiefMessage(runtime, record.toSessionId, record.id);
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
  removeChiefMessage(runtime, record.toSessionId, record.id);
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), false);
});

test("re-quarantining a message accepts an existing marker", () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  writeChiefMessage(record, runtime);
  quarantineChiefMessage(runtime, record.toSessionId, record.id);
  assert.doesNotThrow(() => quarantineChiefMessage(runtime, record.toSessionId, record.id));
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
});

test("inbox draining skips quarantined messages and retains the record", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  quarantineChiefMessage(runtime, record.toSessionId, record.id);
  let authorized = 0;
  let sent = false;
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => {
      authorized += 1;
      return true;
    },
    isDelivered: () => false,
    sendMessage: () => {
      sent = true;
    },
  });
  assert.equal(sent, false);
  assert.equal(authorized, 0);
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
  assert.deepEqual(listChiefMessagePaths(runtime, record.toSessionId), [path]);
  assert.equal(readChiefMessage(path).id, record.id);
});

test("inbox rechecks quarantine immediately before delivery", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  writeChiefMessage(record, runtime);
  let sent = false;
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: () => {
      sent = true;
    },
    transaction: {
      begin: () => ({}),
      revalidate: (_token, phase) => {
        if (phase === "before-send") quarantineChiefMessage(runtime, record.toSessionId, record.id);
      },
      clear: () => {},
    },
  });
  assert.equal(sent, false);
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
  assert.equal(
    readChiefMessage(chiefMessagePath(runtime, record.toSessionId, record.id)).id,
    record.id,
  );
});

test("inbox does not send when its transaction token is stale or forged", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  const storedToken = { id: record.id, record };
  let sent = false;
  let delivered = false;

  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => delivered,
    sendMessage: () => {
      sent = true;
    },
    transaction: {
      begin: () => ({ ...storedToken, record: { ...record } }),
      revalidate: (token) => {
        if (token !== storedToken || (token as typeof storedToken).record !== record)
          throw new Error("Stale inbox transaction");
      },
      clear: () => {},
    },
  });

  assert.equal(sent, false);
  assert.equal(delivered, false);
  assert.deepEqual(listChiefMessagePaths(runtime, record.toSessionId), [path]);
  assert.equal(readChiefMessage(path).id, record.id);
});

test("inbox rechecks quarantine before accepting an already-delivered record", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  writeChiefMessage(record, runtime);
  let accepted = false;
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => true,
    sendMessage: () => {},
    accepted: () => {
      accepted = true;
    },
    transaction: {
      begin: () => ({}),
      revalidate: (_token, phase) => {
        if (phase === "already-delivered")
          quarantineChiefMessage(runtime, record.toSessionId, record.id);
      },
      clear: () => {},
    },
  });
  assert.equal(accepted, false);
  assert.equal(chiefMessageQuarantined(runtime, record.toSessionId, record.id), true);
});

test("deferred inbox records remain pending without authorization", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);

  let begun = 0;
  let authorized = 0;
  let sent = 0;

  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: record.toSessionId,
      deliveryMode: () => undefined,
      transaction: {
        begin: () => {
          begun++;
        },
        revalidate: () => {},
        clear: () => {},
      },
      isAuthorized: () => {
        authorized++;
        return true;
      },
      isDelivered: () => false,
      sendMessage: () => {
        sent++;
      },
    }),
    0,
  );

  assert.equal(begun, 1);
  assert.equal(authorized, 0);
  assert.equal(sent, 0);
  assert.deepEqual(listChiefMessagePaths(runtime, record.toSessionId), [path]);
});

test("boundary inbox delivery is non-triggering, bounded, and keeps exact records", async () => {
  const runtime = supervisionRuntime(socket());
  const first = message({ createdAt: 1 });
  const second = message({ createdAt: 2 });
  writeChiefMessage(first, runtime);
  const secondPath = writeChiefMessage(second, runtime);
  const delivered = new Set<string>();
  const options: ChiefInboxDrainOptions = {
    runtime,
    sessionId: first.toSessionId,
    isAuthorized: () => true,
    isDelivered: (id) => delivered.has(id),
    forceNonTriggering: true,
    maxDeliveries: 1,
    sendMessage: (_message, delivery, record) => {
      assert.equal(delivery.triggerTurn, false);
      delivered.add(record.id);
    },
  };

  assert.equal(await drainCoordinationInbox(options), 1);
  assert.equal(delivered.size, 1);
  assert.deepEqual(listChiefMessagePaths(runtime, first.toSessionId), [secondPath]);
});

test("a rejected delivery policy leaves its record pending and drains later records", async () => {
  const runtime = supervisionRuntime(socket());
  const rejected = message({ text: "reject policy", createdAt: 1 });
  const accepted = message({ text: "deliver normally", createdAt: 2 });
  const rejectedPath = writeChiefMessage(rejected, runtime);
  writeChiefMessage(accepted, runtime);
  const delivered = new Set<string>();

  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: rejected.toSessionId,
      deliveryMode: async (record): Promise<"followUp"> => {
        if (record.id === rejected.id) throw new Error("authority changed during delivery policy");
        return "followUp";
      },
      isAuthorized: () => true,
      isDelivered: (id) => delivered.has(id),
      sendMessage: (_payload, _options, record) => {
        delivered.add(record.id);
      },
    }),
    1,
  );

  assert.equal(delivered.has(accepted.id), true);
  assert.equal(existsSync(rejectedPath), true);
  assert.deepEqual(listChiefMessagePaths(runtime, rejected.toSessionId), [rejectedPath]);
});

test("Pi send return is not a receipt; later exact receipt enables safe cleanup", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  let persisted = false;
  let accepted = 0;
  const options = {
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => persisted,
    sendMessage: () => {},
    accepted: () => {
      accepted++;
    },
  };

  assert.equal(await drainCoordinationInbox(options), 0);
  assert.equal(existsSync(path), true);
  assert.equal(accepted, 0);

  persisted = true;
  assert.equal(
    await drainCoordinationInbox({
      ...options,
      deliveryMode: () => undefined,
    }),
    0,
  );
  assert.equal(existsSync(path), false);
  assert.equal(accepted, 1);
});

test("receipt arriving during authorization prevents a duplicate submission", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  let persisted = false;
  let sent = 0;
  let accepted = 0;

  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: record.toSessionId,
      isAuthorized: async () => {
        persisted = true;
        return true;
      },
      isDelivered: () => persisted,
      sendMessage: () => {
        sent++;
      },
      accepted: () => {
        accepted++;
      },
    }),
    1,
  );

  assert.equal(sent, 0);
  assert.equal(accepted, 1);
  assert.equal(existsSync(path), false);
});

test("synchronous Pi submission failure retains the inbox record", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  await drainCoordinationInbox({
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: () => {
      throw new Error("submission failed");
    },
  });
  assert.equal(existsSync(path), true);
});

test("sender binding failure defers delivery without losing the inbox record", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  const path = writeChiefMessage(record, runtime);
  let persisted = false;
  type SentMessage = Parameters<ChiefInboxDrainOptions["sendMessage"]>[0];
  const sent: SentMessage[] = [];
  const getSentMessage = (): SentMessage | undefined => sent.at(0);
  const options = {
    runtime,
    sessionId: record.toSessionId,
    isAuthorized: () => true,
    isDelivered: () => persisted,
    sendMessage: (payload: SentMessage) => {
      sent.push(payload);
      persisted = true;
    },
  };
  assert.equal(
    await drainCoordinationInbox({
      ...options,
      senderTarget: () => {
        throw new Error("binding failed");
      },
    }),
    0,
  );
  assert.deepEqual(sent, []);
  assert.equal(existsSync(path), true);
  assert.equal(
    await drainCoordinationInbox({
      ...options,
      senderTarget: () => "lead:0123456789",
    }),
    1,
  );
  const sentMessage = getSentMessage();
  assert.ok(sentMessage);
  assert.match(sentMessage.content, /^From Lead lead:0123456789: /);
  assert.equal(sentMessage.details.fromSessionId, record.fromSessionId);
  assert.equal(existsSync(path), false);
});

test("inbox orders valid records by createdAt and retains transient failures", async () => {
  const runtime = supervisionRuntime(socket());
  const records = [
    message({ createdAt: 20, text: "twenty" }),
    message({ createdAt: 10, text: "ten" }),
    message({ createdAt: 30, text: "thirty" }),
  ];
  for (const record of records) writeChiefMessage(record, runtime);
  assert.equal(listChiefMessagePaths(runtime, "chief").length, 3);
  const seen: string[] = [];
  const cleared: string[] = [];
  await drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: () => {
      throw new Error("temporary");
    },
    isDelivered: () => false,
    sendMessage: () => {},
    transaction: {
      begin: (record) => record.id,
      revalidate: () => {},
      clear: (token) => {
        cleared.push(token as string);
      },
    },
  });
  assert.equal(listChiefMessagePaths(runtime, "chief").length, 3);
  assert.equal(cleared.length, 3);
  await drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: (payload) => {
      seen.push((payload as any).content);
    },
  });
  assert.deepEqual(seen, ["From Lead: ten", "From Lead: twenty", "From Lead: thirty"]);
});

test("inbox ordering parses beyond the filename batch bound", () => {
  const runtime = supervisionRuntime(socket());
  for (let i = 0; i < 40; i++)
    writeChiefMessage(
      message({
        id: `00000000-0000-4000-8000-${String(40 - i).padStart(12, "0")}`,
        createdAt: i,
      }),
      runtime,
    );
  const paths = listChiefMessagePaths(runtime, "chief");
  assert.equal(paths.length, 32);
  assert.equal(readChiefMessage(paths[0]).createdAt, 0);
  assert.equal(readChiefMessage(paths[31]).createdAt, 31);
});

test("terminal authorization rejection deletes, and sender is model-visible", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message({
    fromSessionId: "api/backend",
    leadSessionId: "api/backend",
  });
  writeChiefMessage(record, runtime);
  let content = "";
  await drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: () => true,
    isDelivered: () => false,
    sendMessage: (payload) => {
      content = (payload as any).content;
    },
  });
  assert.equal(content, "From Lead: hello");
  assert.doesNotMatch(content, /api\/backend/);
  const rejected = message();
  writeChiefMessage(rejected, runtime);
  await drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: () => false,
    isDelivered: () => false,
    sendMessage: () => {},
  });
  assert.equal(listChiefMessagePaths(runtime, "chief").length, 0);
});

test("in-flight authorization cleanup becomes a no-op after invalidation", async () => {
  const runtime = supervisionRuntime(socket());
  const record = message();
  writeChiefMessage(record, runtime);
  let rejected = false;
  await drainCoordinationInbox({
    runtime,
    sessionId: "chief",
    isAuthorized: () => false,
    isDelivered: () => false,
    sendMessage: () => {},
    rejected: () => {
      rejected = true;
    },
    transaction: {
      begin: () => ({ valid: true }),
      revalidate: (_token, phase) => {
        if (phase === "before-rejection") throw new Error("shutdown");
      },
      clear: () => {},
    },
  });
  assert.equal(rejected, false);
  assert.equal(listChiefMessagePaths(runtime, "chief").length, 1);
});

test("coordination envelopes identify senders without claiming recipient roles", async () => {
  const runtime = supervisionRuntime(socket());
  const routes = [
    {
      name: "Lead -> Chief",
      kind: "lead_message",
      senderRole: "lead",
      fromSessionId: "lead-session",
      recipientRole: "chief",
      toSessionId: "chief-from-lead",
      leadSessionId: "lead-session",
    },
    {
      name: "Lead -> Manager",
      kind: "lead_message",
      senderRole: "lead",
      fromSessionId: "lead-session",
      recipientRole: "manager",
      toSessionId: "manager-from-lead",
      leadSessionId: "lead-session",
    },
    {
      name: "Manager -> Chief",
      kind: "manager_message",
      senderRole: "manager",
      fromSessionId: "manager-session",
      recipientRole: "chief",
      toSessionId: "chief-from-manager",
      leadSessionId: "manager-session",
    },
    {
      name: "Chief -> Lead",
      kind: "chief_message",
      senderRole: "chief",
      fromSessionId: "chief-session",
      recipientRole: "lead",
      toSessionId: "lead-from-chief",
      leadSessionId: "lead-session",
    },
    {
      name: "Chief -> Manager",
      kind: "chief_message",
      senderRole: "chief",
      fromSessionId: "chief-session",
      recipientRole: "manager",
      toSessionId: "manager-from-chief",
      leadSessionId: "manager-session",
    },
  ] as const;
  const traffic = routes.map((route) => {
    const record = message({
      kind: route.kind,
      fromSessionId: route.fromSessionId,
      toSessionId: route.toSessionId,
      leadSessionId: route.leadSessionId,
      text: "Which credential should I use?",
    });
    writeChiefMessage(record, runtime);
    return { route, record };
  });
  const delivered: { id: string; content: string }[] = [];
  for (const { route, record } of traffic) {
    let receipt = false;
    assert.equal(
      await drainCoordinationInbox({
        runtime,
        sessionId: route.toSessionId,
        isAuthorized: (candidate) => candidate.id === record.id,
        isDelivered: () => receipt,
        sendMessage: (payload) => {
          delivered.push({
            id: (payload as any).details.id,
            content: (payload as any).content,
          });
          receipt = true;
        },
      }),
      1,
      route.name,
    );
  }
  for (const [index, { route, record }] of traffic.entries()) {
    assert.equal(delivered[index]!.id, record.id, route.name);
    const senderPrefix =
      route.senderRole === "chief"
        ? "From your Chief: "
        : route.senderRole === "manager"
          ? "From Manager: "
          : "From Lead: ";
    assert.equal(delivered[index]!.content, `${senderPrefix}${record.text}`, route.name);
    assert.doesNotMatch(
      delivered[index]!.content,
      new RegExp(`\\bto ${route.recipientRole}\\b`),
      route.name,
    );
  }
  assert.ok(delivered.every(({ content }) => Buffer.byteLength(content, "utf8") <= 8 * 1024));
});

test("lifecycle normalization uses current Herdr fields and fails closed", () => {
  for (const [fields, expected] of [
    [{ agent_status: "working", status: "idle" }, "working"],
    [{ status: "blocked" }, "unknown"],
    [{ state: "working" }, "unknown"],
  ] as const) {
    assert.equal(normalizeHerdrLifecycleState(fields), expected);
  }
});

const chiefIdentity = () => ({
  build: BUILD,
  piSessionId: id(),
  paneId: "pane",
  workspaceId: "workspace",
});

test("Chief lease authority rejects strict malformed lock claims", () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket();
  try {
    for (const malformed of ["id", "pid", "missing", "unexpected"] as const) {
      const lease = claimChiefLease(chiefIdentity());
      const descriptor = readChiefDescriptor(lease.runtime.descriptor);
      if (malformed === "unexpected") {
        const owner = readdirSync(lease.runtime.lock)[0]!;
        writeFileSync(
          join(lease.runtime.lock, owner),
          JSON.stringify({ ...descriptor.claim, unexpected: true }),
        );
      } else {
        writeFileSync(
          lease.runtime.descriptor,
          JSON.stringify({
            ...descriptor,
            claim:
              malformed === "id"
                ? { ...descriptor.claim, id: id() }
                : malformed === "pid"
                  ? { ...descriptor.claim, pid: descriptor.claim.pid + 1 }
                  : { pid: descriptor.claim.pid },
          }),
        );
      }
      assert.equal(chiefLeaseIsHeld(lease.runtime), false);
      if (malformed === "unexpected") {
        assert.throws(() => lease.release(), /Unable to verify Chief supervision lease ownership/);
        rmSync(lease.runtime.lock, { recursive: true, force: true });
      } else {
        lease.release();
      }
      if (malformed === "missing") {
        assert.equal(readFileSync(lease.runtime.descriptor, "utf8").length > 0, true);
      }
      rmSync(lease.runtime.descriptor, { force: true });
    }
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Chief release does not remove a valid replacement retaining the lease ID", () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket();
  try {
    const lease = claimChiefLease(chiefIdentity());
    const replacement = {
      ...lease.descriptor,
      piSessionId: id(),
      paneId: "replacement-pane",
    };
    writeFileSync(lease.runtime.descriptor, JSON.stringify(replacement));
    lease.release();
    assert.deepEqual(readChiefDescriptor(lease.runtime.descriptor), replacement);
    rmSync(lease.runtime.descriptor, { force: true });
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Chief lease recovers an empty canonical claim directory", () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket();
  try {
    const runtime = supervisionRuntime();
    mkdirSync(runtime.root, { recursive: true });
    mkdirSync(runtime.lock, 0o700);
    const lease = claimChiefLease(chiefIdentity());
    assert.equal(readdirSync(runtime.lock).length, 1);
    lease.release();
    rmSync(runtime.lock, { recursive: true, force: true });
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Chief lease reclaims a stale claim and publishes a matching new pair", () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket();
  try {
    const runtime = supervisionRuntime();
    mkdirSync(runtime.root, { recursive: true });
    mkdirSync(runtime.lock, 0o700);
    const staleId = id();
    writeFileSync(
      join(runtime.lock, `2147483647-${staleId}`),
      JSON.stringify({ pid: 2147483647, id: staleId }),
    );
    const lease = claimChiefLease({
      ...chiefIdentity(),
      piSessionFile: "/tmp/chief-session.jsonl",
    });
    assert.equal(chiefLeaseIsHeld(runtime), true);
    assert.deepEqual(readChiefDescriptor(runtime.descriptor), lease.descriptor);
    assert.equal(lease.descriptor.piSessionFile, "/tmp/chief-session.jsonl");
    assert.equal(
      sameChiefDescriptor(lease.descriptor, {
        ...lease.descriptor,
        piSessionFile: "/tmp/other-session.jsonl",
      }),
      false,
    );
    lease.release();
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Chief descriptor write failure releases the lock for recovery", () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket();
  try {
    const runtime = supervisionRuntime();
    mkdirSync(runtime.root, { recursive: true });
    mkdirSync(runtime.descriptor, 0o700);
    assert.throws(() => claimChiefLease(chiefIdentity()));
    rmSync(runtime.descriptor, { recursive: true, force: true });
    const lease = claimChiefLease(chiefIdentity());
    assert.equal(chiefLeaseIsHeld(runtime), true);
    lease.release();
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Chief lead projection supports fallback without dual-reporting Manager reports", () => {
  const makeLead = (sessionId: string) => ({
    sessionId,
    sessionKind: "id" as const,
    workspaceId: "workspace",
    paneId: `pane-${sessionId}`,
    tabId: `tab-${sessionId}`,
  });
  const agents = [makeLead("fallback-lead"), makeLead("manager-lead")];
  const coordinationStates = agents.map(({ sessionId }) => state(sessionId));
  const chiefFallback = projectSupervision({
    agents,
    managedAgents: [],
    coordinationStates,
    chiefSessionId: "chief",
  });
  assert.deepEqual(
    chiefFallback.leads.map(({ lead }) => lead),
    ["fallback-lead", "manager-lead"],
  );
  const managerHierarchy = projectSupervision({
    agents,
    managedAgents: [],
    coordinationStates,
    chiefSessionId: "chief",
    managerSupervisedLeadSessionIds: new Set(["manager-lead"]),
  });
  assert.deepEqual(
    managerHierarchy.leads.map(({ lead }) => lead),
    ["fallback-lead"],
  );
});

test("coordinator state and peer presence admit only Lead or Manager roles", () => {
  const runtime = supervisionRuntime(socket());
  for (const role of ["lead", "manager"] as const) {
    const value = state(`session-${role}`, { role });
    writeLeadCoordinationState(runtime, value);
    assert.deepEqual(readLeadCoordinationState(runtime, value.piSessionId), value);
  }
  assert.throws(() =>
    writeLeadCoordinationState(runtime, state("chief", { role: "chief" as never })),
  );
  const unknownStateFields: Partial<LeadCoordinationState> & {
    unknown: boolean;
  } = { role: "lead", unknown: true };
  assert.throws(() => writeLeadCoordinationState(runtime, state("bad", unknownStateFields)));
  const peers = peerRuntime();
  const manager = peerRecord(peers, `manager-${id()}`, { role: "manager" });
  try {
    writePeerLeadRecord(peers, manager.record);
    assert.deepEqual(readPeerLeadRecord(peers, manager.record.piSessionId), manager.record);
    assert.throws(() => writePeerLeadRecord(peers, { ...manager.record, role: "chief" } as never));
  } finally {
    manager.release();
  }
});

test("Manager authority and startup serialize across local sockets; discovery stays socket scoped", () => {
  const local = supervisionRuntime(socket());
  const foreign = supervisionRuntime(socket());
  const canonicalRepoKey = join(tmpdir(), id());
  const otherRepoKey = join(tmpdir(), id());
  const identity = {
    build: BUILD,
    piSessionId: id(),
    piSessionFile: join(tmpdir(), "manager-session.jsonl"),
    paneId: "owner-pane",
    tabId: "owner-tab",
    workspaceId: "owner-workspace\n\u001b\u0085\u2028\u2029",
    repoKey: "same-repo-key",
    canonicalRepoKey,
  };
  const authorityRoot = join(
    realFs.realpathSync.native(PI_AGENT_ROOT),
    ".pi",
    "agent",
    "pi-herdsman",
    "account",
    "manager-authority-v1",
  );
  const key = createHash("sha256").update(canonicalRepoKey).digest("hex");
  const path = join(authorityRoot, "managers", key + ".json");
  assert.notEqual(local.root, foreign.root);
  assert.equal(managerDescriptorPath(canonicalRepoKey), path);
  const startup = claimManagerStartupLock(canonicalRepoKey);
  const lease = claimManagerLease(identity, local);
  assert.deepEqual(readManagerDescriptor(local, canonicalRepoKey), lease.descriptor);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, "utf8")), "nativeIdentity"), false);
  const otherStartup = claimManagerStartupLock(otherRepoKey);
  const other = claimManagerLease({ ...identity, canonicalRepoKey: otherRepoKey }, foreign);
  const recovery = {
    version: 1 as const,
    canonicalRepoKey,
    piSessionId: identity.piSessionId,
    piSessionFile: identity.piSessionFile,
  };
  try {
    assert.ok(statSync(path).isFile());
    assert.ok(statSync(path + ".lock").isDirectory());
    assert.ok(statSync(path + ".startup.lock").isDirectory());
    assert.throws(() => claimManagerLease(identity, foreign), ProcessLockOccupiedError);
    assert.throws(() => claimManagerStartupLock(canonicalRepoKey), ProcessLockOccupiedError);
    assert.throws(
      () => readManagerDescriptorStatus(foreign, canonicalRepoKey),
      ({ message }: Error) => {
        assert.match(
          message,
          /^This repository already has an active Manager on another Herdr socket/,
        );
        assert.ok(
          message.includes(String.raw`Workspace: owner-workspace\n\u001b\u0085\u2028\u2029`),
        );
        assert.match(message, /Tab: owner-tab .*Pane: owner-pane/);
        assert.ok(message.includes(`Lease PID: ${lease.descriptor.claim.pid}`));
        assert.ok(message.includes(`Pi session: ${identity.piSessionId}`));
        assert.ok(
          message.includes(
            `Descriptor created: ${new Date(lease.descriptor.createdAt).toISOString()}`,
          ),
        );
        assert.ok(message.includes(`Herdsman: ${BUILD.version}`));
        assert.ok(!message.includes(BUILD.sha256));
        assert.match(message, /Return to .*Herdr socket .*\/manager-leave there/);
        return true;
      },
    );
    assert.deepEqual(listManagerDescriptors(local, true), [lease.descriptor]);
    assert.deepEqual(listManagerDescriptors(foreign, true), [other.descriptor]);
    writeManagerRecoveryReference(local, recovery);
    assert.ok(statSync(join(local.managerRecovery, key + ".json")).isFile());
    assert.deepEqual(readManagerRecoveryReference(foreign, canonicalRepoKey), recovery);
  } finally {
    removeManagerRecoveryReference(foreign, recovery);
    other.release();
    otherStartup.release();
    lease.release();
    startup.release();
  }
  assert.equal(readManagerDescriptorStatus(foreign, canonicalRepoKey), undefined);
});

test("Manager leases preserve legacy descriptors and validate Core native identity without Herdr fields", () => {
  const canonicalRepoKey = join(tmpdir(), id());
  const binding = {
    server: {
      endpoint: join(tmpdir(), "core.sock"),
      id: "a".repeat(32),
      socket: "1:2",
      pid: 123,
      birth: "server-birth",
      peer: "123:456",
    },
    process: {
      address: "t1",
      created: 1,
      pid: 456,
      birth: "process-birth",
      cwd: tmpdir(),
    },
    session: { id: id(), path: join(tmpdir(), "session.jsonl") },
  };
  const runtime = supervisionRuntime({
    backend: "core",
    endpoint: binding.server.endpoint,
    serverId: binding.server.id,
  });
  const identity = {
    build: BUILD,
    piSessionId: binding.session.id,
    piSessionFile: binding.session.path,
    nativeIdentity: { backend: "core" as const, binding },
    repoKey: canonicalRepoKey,
    canonicalRepoKey,
  };
  assert.throws(
    () =>
      claimManagerLease(
        {
          ...identity,
          nativeIdentity: {
            backend: "core",
            binding: { ...binding, process: { ...binding.process, pid: 0 } },
          },
        },
        runtime,
      ),
    /Invalid Manager identity/,
  );
  assert.throws(
    () => claimManagerLease({ ...identity, piSessionId: id() }, runtime),
    /Invalid Manager identity/,
  );
  const argvBearingIdentity = {
    ...identity,
    nativeIdentity: {
      ...identity.nativeIdentity,
      binding: { ...binding, process: { ...binding.process, argv: ["pi"] } },
    },
  };
  assert.throws(() => claimManagerLease(argvBearingIdentity, runtime), /Invalid Manager identity/);
  const lease = claimManagerLease(identity, runtime);
  try {
    assert.deepEqual(lease.descriptor.nativeIdentity, { backend: "core", binding });
    assert.equal("paneId" in lease.descriptor, false);
    assert.equal("tabId" in lease.descriptor, false);
    assert.equal("workspaceId" in lease.descriptor, false);
    assert.deepEqual(readManagerDescriptor(runtime, canonicalRepoKey), lease.descriptor);
    assert.ok(sameManagerDescriptor(lease.descriptor, { ...lease.descriptor }));
    assert.equal(
      sameManagerDescriptor(lease.descriptor, {
        ...lease.descriptor,
        nativeIdentity: {
          ...lease.descriptor.nativeIdentity,
          binding: { ...binding, process: { ...binding.process, pid: 999 } },
        },
      }),
      false,
    );
    assert.deepEqual(listManagerDescriptors(runtime), [lease.descriptor]);
    const path = managerDescriptorPath(canonicalRepoKey);
    const original = readFileSync(path, "utf8");
    try {
      const descriptor = JSON.parse(original);
      assert.equal(Object.hasOwn(descriptor.nativeIdentity.binding.process, "argv"), false);
      descriptor.nativeIdentity.binding.process.argv = ["pi", "synthetic private argument"];
      writeFileSync(path, JSON.stringify(descriptor));
      assert.equal(readManagerDescriptorStatus(runtime, canonicalRepoKey)?.live, true);
      assert.equal(hasAccountManagerSession(identity.piSessionId, identity.piSessionFile), true);
      delete descriptor.build;
      descriptor.createdAt = Number.MAX_SAFE_INTEGER;
      writeFileSync(path, JSON.stringify(descriptor));
      assert.throws(
        () => readManagerDescriptorStatus(supervisionRuntime(socket()), canonicalRepoKey),
        ({ message }: Error) => {
          assert.match(
            message,
            /^This repository already has an active Manager on another terminal runtime/,
          );
          assert.match(message, /Herdr Core address: t1\b/);
          assert.ok(message.includes(`Lease PID: ${lease.descriptor.claim.pid}`));
          assert.ok(message.includes(`Pi session: ${binding.session.id}`));
          assert.match(message, /Descriptor created: 9007199254740991 ms since epoch/);
          assert.match(message, /Return to that Pi session .*\/manager-leave there/);
          assert.doesNotMatch(message, /socket|pane|Herdsman:|synthetic private argument/i);
          assert.ok(!message.includes(binding.session.path));
          assert.ok(!message.includes(binding.server.endpoint));
          return true;
        },
      );
      descriptor.nativeIdentity.binding.process.pid = 0;
      writeFileSync(path, JSON.stringify(descriptor));
      assert.throws(
        () => readManagerDescriptorStatus(runtime, canonicalRepoKey),
        /Unable to verify Manager descriptor/,
      );
    } finally {
      writeFileSync(path, original);
    }
  } finally {
    lease.release();
  }
});

test("Manager authority spans profiles and repository aliases, but discovery and recovery stay profile scoped", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "manager-profiles-"));
  const env = [
    "PI_CODING_AGENT_DIR",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
  ] as const;
  const home = realFs.realpathSync.native(directory);
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  const piRoot = process.platform === "win32" ? join(home, ".pi") : join(home, ".config", "pi");
  if (process.platform !== "win32") {
    mkdirSync(piRoot, { recursive: true, mode: 0o700 });
    symlinkSync(".config/pi", join(home, ".pi"));
  }
  const before = env.map((key) => process.env[key]);
  t.after(() => {
    env.forEach((key, index) => {
      const value = before[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });
  const sharedSocket = socket();
  const profile = (name: string) => {
    const path = join(directory, name);
    mkdirSync(path);
    for (const key of env) process.env[key] = path;
    return supervisionRuntime(sharedSocket);
  };
  const first = profile("first");
  const second = profile("second");
  const repository = (name: string) => {
    const checkout = join(directory, name);
    mkdirSync(checkout);
    const git = spawnSync("git", ["init", "--quiet"], {
      cwd: checkout,
      encoding: "utf8",
    });
    assert.equal(git.status, 0, git.stderr);
    return checkout;
  };
  const checkout = repository("repo");
  const alias = join(directory, "repo-alias");
  symlinkSync(checkout, alias, process.platform === "win32" ? "junction" : "dir");
  const { gitRepositoryScope } = await import("./git.ts");
  const pi: Parameters<typeof gitRepositoryScope>[0] = {
    async exec(command, args, options) {
      const result = spawnSync(command, args, {
        cwd: options?.cwd,
        encoding: "utf8",
      });
      return {
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        code: result.status ?? -1,
        killed: !!result.signal,
        truncated: false,
      };
    },
  };
  const { canonicalRepoKey } = await gitRepositoryScope(pi, checkout);
  const { canonicalRepoKey: aliasKey } = await gitRepositoryScope(pi, alias);
  const { canonicalRepoKey: otherKey } = await gitRepositoryScope(pi, repository("other-repo"));
  assert.equal(canonicalRepoKey, realFs.realpathSync.native(join(checkout, ".git")));
  assert.equal(aliasKey, canonicalRepoKey);
  const identity = {
    build: BUILD,
    canonicalRepoKey,
    repoKey: canonicalRepoKey,
    piSessionId: id(),
    piSessionFile: join(directory, "first", "session.jsonl"),
    workspaceId: "workspace",
    paneId: "pane",
    tabId: "tab",
  };
  const descriptor = managerDescriptorPath(canonicalRepoKey);
  assert.equal(descriptor, managerDescriptorPath(aliasKey));
  assert.equal(
    dirname(descriptor),
    join(piRoot, "agent", "pi-herdsman", "account", "manager-authority-v1", "managers"),
  );
  for (const key of env) process.env[key] = join(directory, "first");
  assert.equal(managerDescriptorPath(canonicalRepoKey), descriptor);
  assert.throws(() => managerDescriptorPath("relative", true), /Invalid Manager repository key/);
  assert.equal(existsSync(join(piRoot, "agent")), false);
  const startup = claimManagerStartupLock(canonicalRepoKey);
  assert.equal(startup.descriptorPath, descriptor);
  startup.assertCurrent();
  t.after(startup.release);
  const lease = claimManagerLease(identity, first);
  t.after(lease.release);
  assert.throws(
    () => claimManagerLease(identity, supervisionRuntime(socket())),
    ProcessLockOccupiedError,
  );
  for (const key of env) process.env[key] = join(directory, "second");
  assert.equal(managerDescriptorPath(aliasKey), descriptor);
  assert.throws(() => claimManagerStartupLock(aliasKey), ProcessLockOccupiedError);
  assert.throws(
    () => claimManagerLease({ ...identity, canonicalRepoKey: aliasKey }, second),
    ProcessLockOccupiedError,
  );
  assert.throws(() => readManagerDescriptorStatus(second, canonicalRepoKey), /another Pi profile/);
  assert.throws(
    () => readManagerDescriptorStatus(supervisionRuntime(socket()), canonicalRepoKey),
    ({ message }: Error) => {
      assert.match(message, /active Manager in another Pi profile/);
      assert.ok(message.includes(`Pi session: ${identity.piSessionId}`));
      assert.match(message, /Return to .*Herdr socket .*\/manager-leave there/);
      return true;
    },
  );
  assert.deepEqual(listManagerDescriptors(second, true), []);
  assert.equal(hasAccountManagerSession(identity.piSessionId, "/not-the-same-path"), true);
  assert.equal(hasAccountManagerSession(id(), identity.piSessionFile), true);
  assert.equal(hasAccountManagerSession(id(), "/not-the-same-path"), false);
  const other = claimManagerLease({ ...identity, canonicalRepoKey: otherKey }, second);
  t.after(other.release);
  const otherStartup = claimManagerStartupLock(otherKey);
  t.after(otherStartup.release);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(listManagerDescriptors(first, true), [lease.descriptor]);
  assert.deepEqual(listManagerDescriptors(second, true), [other.descriptor]);
  const reference = {
    version: 1 as const,
    canonicalRepoKey,
    piSessionId: identity.piSessionId,
    piSessionFile: identity.piSessionFile,
  };
  writeManagerRecoveryReference(first, reference);
  assert.equal(readManagerRecoveryReference(second, canonicalRepoKey), undefined);
  assert.equal(removeManagerRecoveryReference(second, reference), false);
  assert.deepEqual(readManagerRecoveryReference(first, canonicalRepoKey), reference);
});

test("Manager Pi root alias validates the literal target and uses only the physical store", async (t) => {
  const posix = process.platform !== "win32";
  for (const [scenario, reason] of posix
    ? ([
        ["relative", undefined],
        ["absolute", undefined],
        ["dangling", /Missing Manager Pi root target/],
        ["foreign link", /owned by UID .* expected UID/],
        ["foreign target", /owned by UID .* expected UID/],
        ["writable ancestor", /writable by other users/],
        ["outside", /inside the account home/],
        ["sibling prefix", /inside the account home/],
        ["account home", /inside the account home/],
        ["target file", /not a directory/],
        ["intermediate link", /refusing to follow/],
        ["cycle", /refusing to follow/],
        ["traversal", /target traversal/],
        ["nested redirect", /refusing to follow/],
      ] as const)
    : ([["junction", /symlink or junction/]] as const)) {
    await t.test(scenario, (t) => {
      const fixture = realFs.realpathSync.native(mkdtempSync(join(tmpdir(), "manager-pi-root-")));
      const home = join(fixture, "home");
      const target = join(home, ".config", "pi");
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const account = os.userInfo();
      t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
      t.after(() => {
        support.statOwnerOverride = undefined;
        rmSync(fixture, { recursive: true, force: true });
      });
      const link = join(home, ".pi");
      let raw = target;
      switch (scenario) {
        case "relative":
          raw = "./.config/./pi/";
          break;
        case "dangling":
          raw = ".config/missing";
          break;
        case "foreign link":
          support.statOwnerOverride = { path: link, uid: account.uid + 1 };
          break;
        case "foreign target":
          support.statOwnerOverride = { path: target, uid: account.uid + 1 };
          break;
        case "writable ancestor":
          chmodSync(dirname(target), 0o775);
          break;
        case "outside":
          raw = fixture;
          break;
        case "sibling prefix":
          raw = join(fixture, "home-sibling");
          mkdirSync(raw);
          break;
        case "account home":
          raw = home;
          break;
        case "target file":
          raw = join(home, "file");
          writeFileSync(raw, "not a directory");
          break;
        case "intermediate link":
          symlinkSync(".config", join(home, "redirect"));
          raw = "redirect/pi";
          break;
        case "cycle":
          raw = ".pi";
          break;
        case "traversal":
          raw = ".config/missing/../pi";
          break;
        case "nested redirect":
          symlinkSync(fixture, join(target, "agent"));
          break;
      }
      symlinkSync(raw, link, posix ? "dir" : "junction");
      if (reason) {
        assert.throws(() => managerAuthorityDirectory(), reason);
        assert.throws(() => managerAuthorityDirectory(true), reason);
        assert.deepEqual(readdirSync(target), scenario === "nested redirect" ? ["agent"] : []);
        return;
      }
      const segments = ["agent", "pi-herdsman", "account", "manager-authority-v1", "managers"];
      assert.equal(managerAuthorityDirectory(), join(target, ...segments));
      assert.deepEqual(readdirSync(target), []);
      assert.equal(managerAuthorityDirectory(true), join(target, ...segments));
      for (const [index] of segments.entries())
        assert.equal(statSync(join(target, ...segments.slice(0, index + 1))).mode & 0o777, 0o700);
    });
  }
});

test("Manager account authority validates the entire path", async (t) => {
  const segments = [".pi", "agent", "pi-herdsman", "account", "manager-authority-v1", "managers"];
  const posix = process.platform !== "win32";
  for (const scenario of [
    "fresh",
    "owned",
    "redirect",
    "file",
    ...(posix ? ["writable ancestor", "writable leaf", "foreign owner"] : []),
    ...(posix && process.getuid?.() !== 0 ? ["inaccessible"] : []),
  ]) {
    await t.test(scenario, (t) => {
      const home = realFs.realpathSync.native(mkdtempSync(join(tmpdir(), "manager-home-")));
      const account = os.userInfo();
      t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
      t.after(() => {
        if (scenario === "inaccessible") chmodSync(join(home, ".pi"), 0o700);
        rmSync(home, { recursive: true, force: true });
      });
      const runtime = supervisionRuntime(socket());
      const directory = join(home, ...segments);
      const repo = join(home, "repo", ".git");
      const identity = {
        build: BUILD,
        piSessionId: id(),
        paneId: "pane",
        tabId: "tab",
        workspaceId: "workspace",
        repoKey: "repo",
        canonicalRepoKey: repo,
      };
      if (scenario === "fresh" || scenario === "owned") {
        if (scenario === "owned") {
          for (const [i, segment] of segments.entries()) {
            const path = join(home, ...segments.slice(0, i), segment);
            mkdirSync(path);
            if (posix) chmodSync(path, i % 2 ? 0o750 : 0o755);
          }
        }
        assert.throws(
          () => managerDescriptorPath("relative", true),
          /Invalid Manager repository key/,
        );
        assert.equal(managerAuthorityDirectory(), directory);
        if (scenario === "fresh") assert.deepEqual(readdirSync(home), []);
        assert.deepEqual(listManagerDescriptors(runtime), []);
        const lease = claimManagerLease(identity, runtime);
        try {
          if (posix) {
            for (const [i] of segments.entries()) {
              const mode: number =
                scenario === "fresh" || i === segments.length - 1 ? 0o700 : i % 2 ? 0o750 : 0o755;
              assert.equal(statSync(join(home, ...segments.slice(0, i + 1))).mode & 0o777, mode);
            }
            assert.equal(statSync(managerDescriptorPath(repo)).mode & 0o777, 0o600);
          }
        } finally {
          lease.release();
        }
        return;
      }
      let path = join(home, ".pi");
      let reason: RegExp;
      switch (scenario) {
        case "redirect": {
          mkdirSync(path);
          path = join(path, "agent");
          const target = join(home, "target");
          mkdirSync(target);
          symlinkSync(target, path, posix ? "dir" : "junction");
          reason = /refusing to follow/;
          break;
        }
        case "file":
          writeFileSync(path, "not a directory");
          reason = /not a directory/;
          break;
        case "foreign owner":
          mkdirSync(path);
          support.statOwnerOverride = { path, uid: account.uid + 1 };
          t.after(() => {
            support.statOwnerOverride = undefined;
          });
          reason = /owned by UID .* expected UID/;
          break;
        case "inaccessible":
          mkdirSync(path, { mode: 0o600 });
          reason = /EACCES/;
          break;
        default:
          if (scenario === "writable leaf") path = directory;
          mkdirSync(path, { recursive: true, mode: 0o700 });
          chmodSync(path, 0o775);
          reason = /writable by other users \(mode 0775\)/;
      }
      const expected = (error: Error) => error.message.includes(path) && reason.test(error.message);
      assert.throws(() => claimManagerStartupLock(repo), expected);
      assert.throws(() => claimManagerLease(identity, runtime), expected);
      assert.throws(() => listManagerDescriptors(runtime), expected);
      if (scenario.includes("redirect")) assert.deepEqual(readdirSync(join(home, "target")), []);
    });
  }
});

test("Manager account authority ignores retained historical stores", (t) => {
  const home = realFs.realpathSync.native(mkdtempSync(join(tmpdir(), "manager-home-")));
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = supervisionRuntime(socket());
  const canonicalRepoKey = join(home, "repo", ".git");
  const path = managerDescriptorPath(canonicalRepoKey);
  const historical = [
    join(home, ".pi-herdsman", "manager-authority-v1", "managers"),
    join(home, ".pi", "agent", "pi-herdsman", "runtime", "manager-authority-v1", "managers"),
  ].map((directory) => join(directory, basename(path) + ".unsettled"));
  for (const [i, file] of historical.entries()) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, "retained reservation " + i);
  }
  assert.equal(readManagerDescriptorStatus(runtime, canonicalRepoKey), undefined);
  assert.deepEqual(listManagerDescriptors(runtime, true), []);
  assert.equal(existsSync(dirname(path)), false);

  const acquire = () =>
    claimManagerLease(
      {
        build: BUILD,
        piSessionId: id(),
        paneId: "pane",
        tabId: "tab",
        workspaceId: "workspace",
        repoKey: "repo",
        canonicalRepoKey,
      },
      runtime,
    );
  const lease = acquire();
  try {
    assert.deepEqual(listManagerDescriptors(runtime, true), [lease.descriptor]);
    assert.throws(acquire, ProcessLockOccupiedError);
  } finally {
    lease.release();
  }
  assert.deepEqual(readdirSync(dirname(path)), []);
  for (const [i, file] of historical.entries()) {
    assert.deepEqual(readdirSync(dirname(file)), [basename(file)]);
    assert.equal(readFileSync(file, "utf8"), "retained reservation " + i);
  }
});

test(
  "Manager descriptor readers reject writable retained evidence without removing it",
  {
    skip: process.platform === "win32",
  },
  () => {
    const runtime = supervisionRuntime(socket());
    const repo = join(tmpdir(), id());
    const lease = claimManagerLease(
      {
        build: BUILD,
        piSessionId: id(),
        paneId: "pane",
        tabId: "tab",
        workspaceId: "workspace",
        repoKey: "repo",
        canonicalRepoKey: repo,
      },
      runtime,
    );
    const path = managerDescriptorPath(repo);
    const original = readFileSync(path, "utf8");
    try {
      chmodSync(dirname(path), 0o755);
      chmodSync(path, 0o666);
      assert.throws(
        () => readManagerDescriptorStatus(runtime, repo),
        (error: Error) =>
          error.message === "Unable to verify Manager descriptor" &&
          error.cause instanceof Error &&
          /unsafe ownership or write permissions/.test(error.cause.message),
      );
      assert.throws(
        () => listManagerDescriptors(runtime, true),
        /unsafe ownership or write permissions/,
      );
      assert.deepEqual(listManagerDescriptors(runtime), []);
      lease.release();
      assert.equal(readFileSync(path, "utf8"), original);
      assert.equal(statSync(path).mode & 0o777, 0o666);
    } finally {
      lease.release();
      rmSync(path, { force: true });
      chmodSync(dirname(path), 0o700);
    }
  },
);

test("Manager releases validate captured ancestors and permit cleanup after repair", async (t) => {
  for (const startup of [false, true]) {
    for (const alias of process.platform === "win32" ? [false] : [false, true]) {
      await t.test(
        `${startup ? "startup lock" : "Manager lease"} with ${alias ? "aliased" : "real"} Pi root`,
        (t) => {
          const home = realFs.realpathSync.native(
            mkdtempSync(join(tmpdir(), "manager-release-home-")),
          );
          const ancestor = join(home, ".pi");
          const piRoot = alias ? join(home, "first") : ancestor;
          if (alias) {
            mkdirSync(piRoot);
            symlinkSync(piRoot, ancestor);
          }
          t.after(() => rmSync(home, { recursive: true, force: true }));
          const account = os.userInfo();
          t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
          const repo = join(home, "repo", ".git");
          const runtime = supervisionRuntime(socket());
          const identity = {
            build: BUILD,
            piSessionId: id(),
            paneId: "pane",
            tabId: "tab",
            workspaceId: "workspace",
            repoKey: "repo",
            canonicalRepoKey: repo,
          };
          const claim = startup
            ? claimManagerStartupLock(repo)
            : claimManagerLease(identity, runtime);
          const descriptor = managerDescriptorPath(repo);
          const lock = descriptor + (startup ? ".startup.lock" : ".lock");
          const [owner] = readdirSync(lock);
          const ownerPath = join(lock, owner!);
          const ownerBytes = readFileSync(ownerPath);
          const descriptorBytes = startup ? undefined : readFileSync(descriptor);
          const checkUnchanged = () => {
            assert.deepEqual(readdirSync(lock), [owner]);
            assert.deepEqual(readFileSync(ownerPath), ownerBytes);
            if (descriptorBytes) assert.deepEqual(readFileSync(descriptor), descriptorBytes);
          };
          if (process.platform !== "win32") {
            chmodSync(piRoot, 0o775);
            assert.throws(claim.release, /writable by other users/);
            checkUnchanged();
            chmodSync(piRoot, 0o755);
          }
          if (alias) {
            const relocated = join(home, "replacement");
            mkdirSync(relocated);
            unlinkSync(ancestor);
            assert.throws(claim.release, /authority directory changed/);
            symlinkSync(relocated, ancestor);
            const replacementDirectory = managerAuthorityDirectory(true);
            if ("assertCurrent" in claim)
              assert.throws(claim.assertCurrent, /authority directory changed/);
            assert.throws(claim.release, /authority directory changed/);
            assert.deepEqual(readdirSync(replacementDirectory), []);
            checkUnchanged();
            unlinkSync(ancestor);
            symlinkSync(piRoot, ancestor);
          } else {
            const relocated = join(home, "relocated");
            renameSync(ancestor, relocated);
            symlinkSync(relocated, ancestor, process.platform === "win32" ? "junction" : "dir");
            assert.throws(
              claim.release,
              process.platform === "win32" ? /symlink or junction/ : /authority directory changed/,
            );
            rmSync(ancestor);
            renameSync(relocated, ancestor);
          }
          const directory = dirname(descriptor);
          const hidden = join(home, "hidden");
          renameSync(directory, hidden);
          assert.throws(claim.release, /authority directory is missing/);
          renameSync(hidden, directory);
          checkUnchanged();
          if ("assertCurrent" in claim) claim.assertCurrent();

          claim.release();
          assert.equal(existsSync(lock), false);
          assert.equal(existsSync(descriptor), false);
          claim.release();
          assert.equal(existsSync(lock), false, "release remains idempotent");
          if (startup) {
            const competing = claimManagerStartupLock(repo);
            competing.release();
          } else {
            const competing = claimManagerLease({ ...identity, piSessionId: id() }, runtime);
            assert.notEqual(competing.descriptor.leaseId, "");
            competing.release();
            assert.equal(existsSync(lock), false);
            assert.equal(existsSync(descriptor), false);
          }
        },
      );
    }
  }
});

test("Manager locks refuse unsafe retained metadata without changing evidence", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permissions");
  for (const startup of [false, true]) {
    for (const writableDirectory of [false, true]) {
      await t.test(
        `${startup ? "startup" : "lease"} ${writableDirectory ? "directory" : "owner"}`,
        () => {
          const runtime = supervisionRuntime(socket());
          const repo = join(tmpdir(), id());
          const identity = {
            build: BUILD,
            piSessionId: id(),
            paneId: "pane",
            tabId: "tab",
            workspaceId: "workspace",
            repoKey: "repo",
            canonicalRepoKey: repo,
          };
          const acquire = () =>
            startup ? claimManagerStartupLock(repo) : claimManagerLease(identity, runtime);
          const lease = acquire();
          const descriptor = managerDescriptorPath(repo);
          const lock = descriptor + (startup ? ".startup.lock" : ".lock");
          const [owner] = readdirSync(lock);
          const ownerPath = join(lock, owner!);
          const original = readFileSync(ownerPath);
          const originalDescriptor = startup ? undefined : readFileSync(descriptor);
          const exposed = writableDirectory ? lock : ownerPath;
          const unsafeMode = writableDirectory ? 0o775 : 0o666;
          const verifyError = (error: Error) => {
            let cause: unknown = error;
            while (cause instanceof Error) {
              if (cause.message.includes("Unsafe process lock") && cause.message.includes(exposed))
                return true;
              cause = cause.cause;
            }
            return false;
          };
          try {
            chmodSync(dirname(lock), 0o755);
            chmodSync(lock, 0o755);
            chmodSync(exposed, unsafeMode);
            if (startup) assert.throws(() => readManagerLockStatus(lock), verifyError);
            else assert.throws(() => readManagerDescriptorStatus(runtime, repo), verifyError);
            assert.throws(acquire, verifyError);
            assert.throws(lease.release, verifyError);
            assert.deepEqual(readdirSync(lock), [owner]);
            assert.deepEqual(readFileSync(ownerPath), original);
            assert.equal(statSync(exposed).mode & 0o777, unsafeMode);
            if (originalDescriptor) assert.deepEqual(readFileSync(descriptor), originalDescriptor);
          } finally {
            chmodSync(exposed, writableDirectory ? 0o700 : 0o600);
            chmodSync(lock, 0o700);
            lease.release();
          }
          assert.equal(existsSync(lock), false);
          if (!startup) assert.equal(existsSync(descriptor), false);
        },
      );
    }
  }
});

test("Manager leases are exclusive per physical repository and fail closed on stale descriptor generations", () => {
  const runtime = supervisionRuntime(socket());
  const identity = {
    build: BUILD,
    piSessionId: id(),
    piSessionFile: "/tmp/manager-session.jsonl",
    paneId: "pane",
    tabId: "tab",
    workspaceId: "root",
    repoKey: "repo",
    canonicalRepoKey: join(tmpdir(), "repo"),
  };
  const first = claimManagerLease(identity, runtime);
  const second = claimManagerLease(
    {
      ...identity,
      workspaceId: "other",
      canonicalRepoKey: join(tmpdir(), "other"),
    },
    runtime,
  );
  try {
    assert.throws(() =>
      claimManagerLease({ ...identity, workspaceId: "third", piSessionId: id() }, runtime),
    );
    assert.deepEqual(
      new Set(
        listManagerDescriptors(runtime)
          .filter((record) => "workspaceId" in record)
          .map((record) => record.workspaceId),
      ),
      new Set(["root", "other"]),
    );
    assert.deepEqual(readManagerDescriptor(runtime, identity.canonicalRepoKey), first.descriptor);
    assert.equal(first.descriptor.piSessionFile, identity.piSessionFile);
    const path = managerDescriptorPath(identity.canonicalRepoKey);
    writeFileSync(
      path,
      JSON.stringify({
        ...first.descriptor,
        claim: { ...first.descriptor.claim, id: id() },
      }),
    );
    assert.throws(
      () => readManagerDescriptor(runtime, identity.canonicalRepoKey),
      /generation changed/,
    );
    assert.equal(
      listManagerDescriptors(runtime).some(
        (record) => "workspaceId" in record && record.workspaceId === "root",
      ),
      false,
    );
    assert.throws(() => listManagerDescriptors(runtime, true), /generation changed/);
    first.release();
    assert.equal(statSync(path).isFile(), true, "do not remove a changed descriptor generation");
    const replacement = claimManagerLease({ ...identity, piSessionId: id() }, runtime);
    try {
      assert.deepEqual(
        readManagerDescriptor(runtime, identity.canonicalRepoKey),
        replacement.descriptor,
      );
    } finally {
      replacement.release();
    }
    assert.equal(existsSync(path), false);
    assert.equal(
      sameManagerDescriptor(first.descriptor, {
        ...first.descriptor,
        leaseId: id(),
      }),
      false,
    );
    assert.equal(
      sameManagerDescriptor(first.descriptor, {
        ...first.descriptor,
        piSessionFile: "/tmp/other-session.jsonl",
      }),
      false,
    );
  } finally {
    first.release();
    second.release();
  }
});

test("Manager descriptor status distinguishes live, incomplete, and absent authority", () => {
  const runtime = supervisionRuntime(socket());
  const workspaceId = "root";
  const canonicalRepoKey = join(tmpdir(), "repo");
  assert.equal(readManagerDescriptorStatus(runtime, canonicalRepoKey), undefined);
  const lease = claimManagerLease(
    {
      build: BUILD,
      piSessionId: id(),
      paneId: "pane",
      tabId: "tab",
      workspaceId,
      canonicalRepoKey,
      repoKey: "repo",
    },
    runtime,
  );
  try {
    assert.deepEqual(readManagerDescriptorStatus(runtime, canonicalRepoKey), {
      descriptor: lease.descriptor,
      live: true,
    });
    const path = managerDescriptorPath(canonicalRepoKey);
    for (const change of [
      { canonicalRepoKey: undefined },
      { socketKey: undefined },
      { profileKey: undefined },
      { unexpected: true },
    ]) {
      writeFileSync(path, JSON.stringify({ ...lease.descriptor, ...change }));
      assert.throws(
        () => readManagerDescriptorStatus(runtime, canonicalRepoKey),
        /Unable to verify Manager descriptor/,
      );
    }
    unlinkSync(path);
    assert.throws(() => readManagerDescriptorStatus(runtime, canonicalRepoKey), {
      message: "Unable to verify Manager descriptor",
      reason: "manager-descriptor-missing-live-lease",
    });
  } finally {
    lease.release();
  }
  assert.equal(readManagerDescriptorStatus(runtime, canonicalRepoKey), undefined);
  try {
    writeFileSync(managerDescriptorPath(canonicalRepoKey), JSON.stringify(lease.descriptor), {
      mode: 0o600,
    });
    assert.throws(() => readManagerDescriptorStatus(runtime, canonicalRepoKey), {
      message: "Unable to verify Manager descriptor",
      reason: "manager-descriptor-present-lease-missing",
    });
  } finally {
    unlinkSync(managerDescriptorPath(canonicalRepoKey));
  }
});

test("project assignments are scoped by repository and branch, strict, and removable", () => {
  const runtime = supervisionRuntime(socket());
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "repo-A",
    branch: "herdsman/test",
    text: "task",
  };
  assert.throws(
    () =>
      writeProjectAssignment(runtime, assignment, () => {
        throw new Error("stale evidence authority");
      }),
    /stale evidence authority/,
  );
  assert.equal(readProjectAssignment(runtime, assignment.repoKey, assignment.branch), undefined);
  writeProjectAssignment(runtime, assignment);
  const path = projectAssignmentPath(runtime, assignment.repoKey, assignment.branch);
  assert.equal(
    path,
    join(
      runtime.assignments,
      createHash("sha256").update(assignment.repoKey).digest("hex"),
      `${createHash("sha256").update(assignment.branch).digest("hex")}.json`,
    ),
  );
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(path, "utf8"))).sort(),
    ["version", "id", "repoKey", "branch", "text"].sort(),
  );
  assertPosixMode(path, 0o600);
  assertPosixMode(dirname(path), 0o700);
  assert.deepEqual(listProjectAssignments(runtime, assignment.repoKey), [assignment]);
  assert.deepEqual(
    readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    assignment,
  );
  const withEvidence = {
    ...assignment,
    gitBaselineSha: "a".repeat(64),
    requiredEvidence: [
      {
        id: id(),
        name: "plan.md",
        sourceAssignmentId: assignment.id,
        path: "/private/evidence/snapshot",
        sha256: "a".repeat(64),
      },
    ],
  };
  writeProjectAssignment(runtime, withEvidence);
  const persistedWithEvidence = readProjectAssignment(
    runtime,
    assignment.repoKey,
    assignment.branch,
  )!;
  assert.deepEqual(persistedWithEvidence, {
    ...withEvidence,
    requiredEvidence: [
      {
        ...withEvidence.requiredEvidence[0],
        ref: "evidence:plan#1",
      },
    ],
  });
  assert.deepEqual(
    {
      id: persistedWithEvidence.requiredEvidence![0].id,
      name: persistedWithEvidence.requiredEvidence![0].name,
      sourceAssignmentId: persistedWithEvidence.requiredEvidence![0].sourceAssignmentId,
      path: persistedWithEvidence.requiredEvidence![0].path,
      sha256: persistedWithEvidence.requiredEvidence![0].sha256,
    },
    withEvidence.requiredEvidence[0],
  );
  assert.equal(persistedWithEvidence.requiredEvidence![0].ref, "evidence:plan#1");
  writeProjectAssignment(runtime, assignment);
  assert.equal(
    findProjectAssignmentBySession(runtime, assignment.repoKey, assignment.id)[0]?.branch,
    assignment.branch,
  );
  assert.deepEqual(findProjectAssignmentBySession(runtime, assignment.repoKey, "elsewhere"), []);
  const withCheckoutPath = {
    ...assignment,
    checkoutPath: join(tmpdir(), `checkout-${id()}`),
  };
  writeProjectAssignment(runtime, withCheckoutPath);
  assert.equal(
    readProjectAssignment(runtime, assignment.repoKey, assignment.branch)?.checkoutPath,
    withCheckoutPath.checkoutPath,
  );
  for (const invalid of [
    { branch: undefined },
    { checkoutPath: "relative" },
    { checkoutPath: `${tmpdir()}${sep}..${sep}invalid-checkout` },
    { checkoutPath: `${tmpdir()}${sep}invalid\0checkout` },
    { piSessionFile: 42 },
    { piSessionFile: "" },
    { gitBaselineSha: "not-a-commit" },
    { gitBaselineSha: "A".repeat(40) },
    {
      requiredEvidence: [
        {
          id: "../bad",
          name: "plan",
          sourceAssignmentId: assignment.id,
          path: "/tmp/x",
          sha256: "a".repeat(64),
        },
      ],
    },
    {
      requiredEvidence: [
        {
          id: id(),
          name: "plan",
          sourceAssignmentId: assignment.id,
          path: "/tmp/x",
          sha256: "bad",
        },
      ],
    },
    {
      requiredEvidence: [
        {
          id: id(),
          name: "plan",
          sourceAssignmentId: id(),
          path: "/tmp/x",
          sha256: "a".repeat(64),
        },
      ],
    },
    {
      resultBindings: [{ ref: "result:implementation#01", canonicalRef: `result:${id()}` }],
    },
    ...["phase", "paneId", "tabId", "updatedAt", "base"].map((key) => ({
      [key]: "old",
    })),
  ])
    assert.throws(
      () =>
        writeProjectAssignment(runtime, {
          ...assignment,
          ...invalid,
        } as never),
      /Invalid project assignment|invalid required evidence/,
    );
  assert.throws(() =>
    writeProjectAssignment(runtime, {
      ...assignment,
      extra: true,
    } as never),
  );
  const largerAssignment = {
    ...assignment,
    text: "é".repeat(9 * 1024),
  };
  assert.ok(projectAssignmentBytes(largerAssignment) > 16 * 1024);
  assert.equal(
    projectAssignmentBytes(largerAssignment),
    Buffer.byteLength(`${JSON.stringify(largerAssignment)}\n`, "utf8"),
  );
  assert.equal(
    projectAssignmentBytes({ ...assignment, gitBaselineSha: "f".repeat(64) }) -
      projectAssignmentBytes(assignment),
    Buffer.byteLength(`,"gitBaselineSha":"${"f".repeat(64)}"`),
  );
  writeProjectAssignment(runtime, largerAssignment);
  assert.deepEqual(
    readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    largerAssignment,
  );
  const nearLimitAssignment = {
    ...assignment,
    text: "x".repeat(PROJECT_ASSIGNMENT_MAX_BYTES - 512),
  };
  assert.ok(projectAssignmentBytes(nearLimitAssignment) < PROJECT_ASSIGNMENT_MAX_BYTES);
  assert.equal(
    projectAssignmentBytes({
      ...nearLimitAssignment,
      piSessionFile: "/custom/pi/sessions/lead.jsonl",
    }),
    projectAssignmentBytes(nearLimitAssignment),
  );
  const exactLimitAssignment = {
    ...assignment,
    text: "x".repeat(
      PROJECT_ASSIGNMENT_MAX_BYTES - projectAssignmentBytes({ ...assignment, text: "" }),
    ),
  };
  assert.equal(projectAssignmentBytes(exactLimitAssignment), PROJECT_ASSIGNMENT_MAX_BYTES);
  const exactLimitWithCheckout = {
    ...exactLimitAssignment,
    checkoutPath: join(tmpdir(), `checkout-${id()}`),
  };
  writeProjectAssignment(runtime, exactLimitWithCheckout);
  assert.equal(
    readProjectAssignment(runtime, assignment.repoKey, assignment.branch)?.checkoutPath,
    exactLimitWithCheckout.checkoutPath,
  );
  writeProjectAssignment(runtime, {
    ...nearLimitAssignment,
    piSessionFile: "/custom/pi/sessions/lead.jsonl",
  });
  assert.equal(
    readProjectAssignment(runtime, assignment.repoKey, assignment.branch)?.piSessionFile,
    "/custom/pi/sessions/lead.jsonl",
  );
  assert.throws(
    () =>
      writeProjectAssignment(runtime, {
        ...assignment,
        piSessionFile: "p".repeat(PROJECT_ASSIGNMENT_MAX_BYTES * 2),
      }),
    /Project assignment is too large/,
  );
  assert.throws(
    () =>
      writeProjectAssignment(runtime, {
        ...assignment,
        text: "é".repeat(PROJECT_ASSIGNMENT_MAX_BYTES),
      }),
    /Project assignment is too large/,
  );
  const oversizedPersistedAssignment = {
    ...assignment,
    text: "x".repeat(PROJECT_ASSIGNMENT_MAX_BYTES),
    piSessionFile: "/custom/pi/sessions/lead.jsonl",
  };
  const oversizedPersistedContent = `${JSON.stringify(oversizedPersistedAssignment)}\n`;
  assert.ok(
    Buffer.byteLength(oversizedPersistedContent, "utf8") < PROJECT_ASSIGNMENT_MAX_BYTES * 2,
  );
  writeFileSync(path, oversizedPersistedContent);
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: assignment payload is too large`));
      return true;
    },
  );
  writeFileSync(path, JSON.stringify({ ...assignment, repoKey: "repo", unknown: 1 }));
  assert.throws(
    () => listProjectAssignments(runtime, assignment.repoKey),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: invalid assignment schema`));
      assert.doesNotMatch(error.message, /task/);
      return true;
    },
  );
  writeFileSync(path, JSON.stringify({ ...assignment, repoKey: "repo-B" }));
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: assignment identity mismatch`));
      return true;
    },
  );
  writeFileSync(path, JSON.stringify({ ...assignment, phase: "active" }));
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    /invalid assignment schema/,
  );
  writeFileSync(path, '{"text":"private task details"');
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: invalid JSON`));
      assert.doesNotMatch(error.message, /private task details/);
      return true;
    },
  );
  writeFileSync(
    path,
    JSON.stringify({
      ...assignment,
      branch: "other",
      text: "private task details",
    }),
  );
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: assignment identity mismatch`));
      assert.doesNotMatch(error.message, /private task details/);
      return true;
    },
  );
  writeFileSync(path, "x".repeat(PROJECT_ASSIGNMENT_MAX_BYTES * 2 + 1));
  assert.throws(
    () => readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
    (error) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`${path}: file is too large`));
      return true;
    },
  );
  writeProjectAssignment(runtime, assignment);
  const second = { ...assignment, branch: "herdsman/second" };
  writeProjectAssignment(runtime, second);
  assert.deepEqual(findProjectAssignmentBySession(runtime, assignment.repoKey, assignment.id), [
    second,
    assignment,
  ]);
  assert.deepEqual(listProjectAssignments(runtime, assignment.repoKey), [second, assignment]);
  const draftPath = join(dirname(path), `${assignment.id}.json`);
  writeFileSync(draftPath, "draft");
  assert.deepEqual(listProjectAssignments(runtime, assignment.repoKey), [second, assignment]);
  unlinkSync(draftPath);
  writeFileSync(
    projectAssignmentPath(runtime, assignment.repoKey, "wrong"),
    JSON.stringify(assignment),
  );
  assert.throws(
    () => listProjectAssignments(runtime, assignment.repoKey),
    /assignment identity mismatch/,
  );
  removeProjectAssignment(runtime, assignment.repoKey, "wrong");
  removeProjectAssignment(runtime, assignment.repoKey, second.branch);
  removeProjectAssignment(runtime, assignment.repoKey, assignment.branch);
  assert.equal(readProjectAssignment(runtime, assignment.repoKey, assignment.branch), undefined);

  const otherRepo = { ...assignment, repoKey: "repo-B" };
  writeProjectAssignment(runtime, assignment);
  writeProjectAssignment(runtime, otherRepo);
  assert.notEqual(
    projectAssignmentPath(runtime, assignment.repoKey, assignment.branch),
    projectAssignmentPath(runtime, otherRepo.repoKey, otherRepo.branch),
  );
  assert.deepEqual(listProjectAssignments(runtime, assignment.repoKey), [assignment]);
  assert.deepEqual(listProjectAssignments(runtime, otherRepo.repoKey), [otherRepo]);
  assert.deepEqual(
    readProjectAssignment(runtime, assignment.repoKey, "herdsman/unassigned"),
    undefined,
  );
  assert.deepEqual(readProjectAssignment(runtime, otherRepo.repoKey, otherRepo.branch), otherRepo);
  assert.deepEqual(findProjectAssignmentBySession(runtime, otherRepo.repoKey, assignment.id), [
    otherRepo,
  ]);
  removeProjectAssignment(runtime, otherRepo.repoKey, otherRepo.branch);
  assert.deepEqual(listProjectAssignments(runtime, assignment.repoKey), [assignment]);
});

test("global assignment authority finds cross-socket matches and serializes the final callback", () => {
  const assignmentId = id();
  const one = supervisionRuntime(socket());
  const two = supervisionRuntime(socket());
  const assignment = (repoKey: string, branch: string) => ({
    version: 2 as const,
    id: assignmentId,
    repoKey,
    branch,
    text: "task",
  });
  writeProjectAssignment(one, assignment("repo-one", "main"));
  try {
    assert.equal(globalProjectAssignmentSnapshot().get(assignmentId)?.length, 1);
    writeProjectAssignment(two, assignment("repo-two", "main"));
    assert.equal(globalProjectAssignmentSnapshot().get(assignmentId)?.length, 2);
    let called = false;
    const observed = withProjectAssignmentAuthority((snapshot) => {
      called = true;
      assert.equal(snapshot.get(assignmentId)?.length, 2);
      assert.throws(
        () =>
          writeProjectAssignment(two, {
            ...assignment("repo-two", "racing"),
            id: id(),
          }),
        /project assignment authority is in progress/i,
      );
      const lockPath = projectAssignmentAuthorityLockPath();
      const lockModule = pathToFileURL(join(process.cwd(), "extension/lock.ts"));
      const child = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `import { acquireCoordinatorAdmission, acquireProcessLock, ProcessLockOccupiedError } from ${JSON.stringify(lockModule.href)}; try { const lease = acquireProcessLock(process.argv[1], { name: "project assignment authority" }); lease.release(); console.log("acquired"); } catch (error) { console.log(error.message); }`,
          lockPath,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /project assignment authority is in progress/i);
      return 42;
    });
    assert.equal(called, true);
    assert.equal(observed, 42);
  } finally {
    removeProjectAssignment(one, "repo-one", "main");
    removeProjectAssignment(two, "repo-two", "main");
    removeProjectAssignment(two, "repo-two", "racing");
  }
  assert.equal(globalProjectAssignmentSnapshot().get(assignmentId), undefined);
});

test("fresh assignment publication protects physical checkouts across runtimes", async (t) => {
  for (const [first, second, incomplete] of [
    ["core", "herdr", false],
    ["herdr", "core", false],
    ["core", "herdr", true],
  ] as const) {
    const name = incomplete ? "incomplete foreign inventory" : `${first} → ${second}`;
    await t.test(name, async (t) => {
      const directory = mkdtempSync(join(tmpdir(), "assignment-checkouts-"));
      process.env.PI_CODING_AGENT_DIR = join(directory, "profile");
      t.after(() => {
        process.env.PI_CODING_AGENT_DIR = PI_AGENT_ROOT;
        rmSync(directory, { recursive: true, force: true });
      });
      const endpoint = join(directory, "sock");
      const runtimes = {
        core: supervisionRuntime({ backend: "core", endpoint, serverId: "a".repeat(32) }),
        herdr: supervisionRuntime({ backend: "herdr", socket: endpoint }),
      };
      assert.notEqual(runtimes.core.root, runtimes.herdr.root);
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync("git", args, { cwd, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      };
      git(directory, "init", "--quiet");
      git(
        directory,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "initial",
      );
      const repoKey = realFs.realpathSync.native(join(directory, ".git"));
      const assignment = (branch: string) => {
        const checkoutPath = join(dirname(repoKey), branch);
        git(directory, "worktree", "add", "--quiet", "-b", branch, checkoutPath);
        return {
          version: 2 as const,
          id: id(),
          repoKey,
          canonicalRepoKey: repoKey,
          branch,
          checkoutPath,
          text: "task",
        };
      };
      const incumbent = assignment("original");
      const unrelated = assignment("independent");
      await writeProjectAssignmentAfter(runtimes[first], undefined, incumbent);
      const removedRepo = join(dirname(repoKey), "removed-repo");
      mkdirSync(removedRepo);
      git(removedRepo, "init", "--quiet");
      const historicalRepoKey = realFs.realpathSync.native(join(removedRepo, ".git"));
      const historical = {
        ...incumbent,
        id: id(),
        repoKey: historicalRepoKey,
        canonicalRepoKey: historicalRepoKey,
        checkoutPath: removedRepo,
      };
      await writeProjectAssignmentAfter(runtimes[first], undefined, historical);
      const historicalPath = projectAssignmentPath(
        runtimes[first],
        historical.repoKey,
        historical.branch,
      );
      const historicalBytes = readFileSync(historicalPath);
      rmSync(removedRepo, { recursive: true });

      await writeProjectAssignmentAfter(runtimes[second], undefined, unrelated);
      assert.deepEqual(
        readProjectAssignment(runtimes[second], repoKey, unrelated.branch),
        unrelated,
      );
      await assert.rejects(
        writeProjectAssignmentAfter(runtimes[first], undefined, { ...incumbent, id: id() }),
        /resume it with resume_work/,
      );

      const incumbentPath = projectAssignmentPath(runtimes[first], repoKey, incumbent.branch);
      const unrelatedPath = projectAssignmentPath(runtimes[second], repoKey, unrelated.branch);
      const incumbentBytes = readFileSync(incumbentPath);
      const unrelatedBytes = readFileSync(unrelatedPath);
      if (incomplete) {
        const unclaimed = assignment("unclaimed");
        symlinkSync(
          join(directory, "missing-target"),
          removedRepo,
          process.platform === "win32" ? "junction" : "dir",
        );
        // The dangling historical record belongs to another repository, so it
        // is discriminated out by identity and never dereferenced here.
        await writeProjectAssignmentAfter(runtimes[second], undefined, unclaimed);
        removeProjectAssignment(runtimes[second], repoKey, unclaimed.branch);
        unlinkSync(removedRepo);
        const broken = projectAssignmentPath(runtimes[first], repoKey, unclaimed.branch);
        writeProjectAssignment(runtimes[first], { ...unclaimed, checkoutPath: undefined });
        await assert.rejects(
          writeProjectAssignmentAfter(runtimes[second], undefined, unclaimed),
          /Project assignment directory is unavailable/,
        );
        writeFileSync(broken, "{broken", "utf8");
        await assert.rejects(
          writeProjectAssignmentAfter(runtimes[second], undefined, unclaimed),
          /Unable to read project assignment/,
        );
        assert.equal(readFileSync(broken, "utf8"), "{broken");
        assert.equal(readProjectAssignment(runtimes[second], repoKey, unclaimed.branch), undefined);
      } else {
        const alias = join(dirname(repoKey), "alias");
        symlinkSync(
          incumbent.checkoutPath,
          alias,
          process.platform === "win32" ? "junction" : "dir",
        );
        git(incumbent.checkoutPath, "branch", "-m", "renamed");
        const repoAlias = join(dirname(repoKey), "git-alias");
        symlinkSync(repoKey, repoAlias, process.platform === "win32" ? "junction" : "dir");
        const challenger = {
          ...incumbent,
          id: id(),
          repoKey: repoAlias,
          branch: "renamed",
          checkoutPath: alias,
        };
        await assert.rejects(
          writeProjectAssignmentAfter(runtimes[second], undefined, challenger),
          /Checkout is already claimed by managed assignment original/,
        );
        assert.equal(
          readProjectAssignment(runtimes[second], repoAlias, challenger.branch),
          undefined,
        );
      }
      assert.deepEqual(readFileSync(incumbentPath), incumbentBytes);
      assert.deepEqual(readFileSync(unrelatedPath), unrelatedBytes);
      assert.deepEqual(readFileSync(historicalPath), historicalBytes);
    });
  }
});

test("fresh publication ignores an unrelated record with a non-path repoKey", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "assignment-unrelated-record-"));
  process.env.PI_CODING_AGENT_DIR = join(directory, "profile");
  t.after(() => {
    process.env.PI_CODING_AGENT_DIR = PI_AGENT_ROOT;
    rmSync(directory, { recursive: true, force: true });
  });
  const runtime = supervisionRuntime({ backend: "herdr", socket: join(directory, "sock") });
  const repoKey = join(directory, "repo", ".git");
  const checkoutPath = join(directory, "checkout");
  mkdirSync(repoKey, { recursive: true });
  mkdirSync(checkoutPath);
  // A legacy/test record from another repository whose repoKey is not a path.
  // It must be discriminated out by identity, never dereferenced.
  writeProjectAssignment(runtime, {
    version: 2,
    id: id(),
    repoKey: "race",
    branch: "race",
    text: "task",
  });
  const candidate = {
    version: 2 as const,
    id: id(),
    repoKey,
    canonicalRepoKey: repoKey,
    branch: "feature",
    checkoutPath,
    text: "task",
  };
  await writeProjectAssignmentAfter(runtime, undefined, candidate);
  assert.deepEqual(readProjectAssignment(runtime, repoKey, "feature"), candidate);
});

test("final assignment publication serializes replacement and rejects prior invalidation", () => {
  const runtime = supervisionRuntime(socket());
  const evidence = () => ({
    id: id(),
    name: "evidence",
    result: { ref: "result:reviewer#1", canonicalRef: `result:${id()}` },
  });
  const original = {
    version: 2 as const,
    id: id(),
    repoKey: "publication",
    branch: "main",
    text: "task",
    requiredEvidence: [evidence()],
  };
  const replacement = { ...original, id: id() };
  writeProjectAssignment(runtime, original);
  let publications = 0;
  try {
    withCurrentProjectAssignment(runtime, original.repoKey, original.branch, (current) => {
      assert.equal(current?.id, original.id);
      assert.throws(
        () => writeProjectAssignment(runtime, replacement),
        /project assignment authority is in progress/i,
      );
      assert.throws(
        () => removeProjectAssignment(runtime, original.repoKey, original.branch),
        /project assignment authority is in progress/i,
      );
      publications++;
    });
    assert.equal(publications, 1);
    assert.equal(
      readProjectAssignment(runtime, original.repoKey, original.branch)?.id,
      original.id,
      "replacement cannot interleave with final validation and publication",
    );

    const rejectInvalidated = () =>
      withCurrentProjectAssignment(runtime, original.repoKey, original.branch, (current) => {
        if (!current || current.id !== original.id) throw new Error("assignment invalidated");
        publications++;
      });
    writeProjectAssignment(runtime, replacement);
    assert.throws(rejectInvalidated, /assignment invalidated/);
    const sameIdEvidenceChange = {
      ...original,
      requiredEvidence: [evidence()],
    };
    writeProjectAssignment(runtime, sameIdEvidenceChange);
    assert.throws(
      () =>
        withCurrentProjectAssignment(runtime, original.repoKey, original.branch, (current) => {
          if (
            !current ||
            current.id !== original.id ||
            JSON.stringify(current.requiredEvidence) !== JSON.stringify(original.requiredEvidence)
          )
            throw new Error("evidence changed");
          publications++;
        }),
      /evidence changed/,
    );
    removeProjectAssignment(runtime, original.repoKey, original.branch);
    writeProjectAssignment(runtime, original);
    removeProjectAssignment(runtime, original.repoKey, original.branch);
    assert.throws(rejectInvalidated, /assignment invalidated/);
  } finally {
    removeProjectAssignment(runtime, original.repoKey, original.branch);
  }
  assert.equal(publications, 1, "invalidated authority publishes nothing");
});

test("global assignment scan ignores only regular incidental metadata", () => {
  const runtime = supervisionRuntime(socket());
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "metadata-repo",
    branch: "main",
    text: "task",
  };
  writeProjectAssignment(runtime, assignment);
  const recordPath = projectAssignmentPath(runtime, assignment.repoKey, "main");
  const repositoryDirectory = dirname(recordPath);
  const assignmentsDirectory = dirname(repositoryDirectory);
  const socketDirectory = dirname(assignmentsDirectory);
  const directories = [dirname(socketDirectory), assignmentsDirectory, repositoryDirectory];
  const metadataNames = [".DS_Store", "desktop.ini", "Thumbs.db", ".directory"];
  const metadata = directories.flatMap((directory) =>
    metadataNames.map((name) => join(directory, name)),
  );
  try {
    for (const path of metadata) writeFileSync(path, "metadata", "utf8");
    unlinkSync(join(directories[0]!, "desktop.ini"));
    writeFileSync(join(directories[0]!, "DESKTOP.INI"), "metadata", "utf8");
    assert.deepEqual(globalProjectAssignmentSnapshot().get(assignment.id), [
      { socketHash: basename(socketDirectory), assignment },
    ]);

    unlinkSync(join(directories[0]!, "DESKTOP.INI"));
    for (const path of metadata) {
      if (path !== join(directories[0]!, "desktop.ini")) unlinkSync(path);
    }
    for (const directory of directories) {
      for (const name of metadataNames) {
        const path = join(directory, name);
        mkdirSync(path);
        assert.throws(() => globalProjectAssignmentSnapshot());
        rmSync(path, { recursive: true });

        const target = join(directory, "metadata-target");
        writeFileSync(target, "metadata", "utf8");
        realFs.symlinkSync(target, path);
        assert.throws(() => globalProjectAssignmentSnapshot());
        unlinkSync(path);
        unlinkSync(target);
      }
    }

    const unexpected = join(repositoryDirectory, "unrelated-file");
    writeFileSync(unexpected, "metadata", "utf8");
    assert.throws(() => globalProjectAssignmentSnapshot(), /Unexpected project assignment record/);
    unlinkSync(unexpected);
  } finally {
    for (const path of metadata) rmSync(path, { recursive: true, force: true });
    removeProjectAssignment(runtime, assignment.repoKey, assignment.branch);
  }
});

test("global assignment scan recognizes canonical project-message directories", () => {
  const runtime = supervisionRuntime(socket());
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "message-scan-repo",
    branch: "main",
    text: "task",
  };
  const message: ProjectMessage = {
    version: 2,
    id: id(),
    repoKey: assignment.repoKey,
    branch: assignment.branch,
    fromSessionId: assignment.id,
    text: "handoff",
    createdAt: 1,
  };
  const path = projectAssignmentPath(runtime, assignment.repoKey, assignment.branch);
  const directory = dirname(path);
  const messages = join(directory, `${basename(path, ".json")}.messages`);
  const unknown = join(directory, "unknown.messages");
  writeProjectAssignment(runtime, assignment);
  try {
    writeProjectMessage(message, runtime);
    assert.deepEqual(
      globalProjectAssignmentSnapshot()
        .get(assignment.id)
        ?.map((entry) => entry.assignment),
      [assignment],
    );
    assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), [
      message,
    ]);

    // Pending message storage alone does not grant authority.
    removeProjectAssignment(runtime, assignment.repoKey, assignment.branch);
    assert.equal(globalProjectAssignmentSnapshot().get(assignment.id), undefined);
    rmSync(
      projectAssignmentPath(runtime, assignment.repoKey, assignment.branch).replace(
        /\.json$/,
        ".messages",
      ),
      { recursive: true, force: true },
    );

    // A canonical name with the wrong type remains invalid.
    writeFileSync(messages, "not a directory");
    assert.throws(() => globalProjectAssignmentSnapshot(), /Invalid project message directory/);
    unlinkSync(messages);
    realFs.symlinkSync(directory, messages, "dir");
    assert.throws(() => globalProjectAssignmentSnapshot(), /Invalid project message directory/);
    unlinkSync(messages);

    // Arbitrary neighboring directories remain forbidden.
    mkdirSync(unknown);
    assert.throws(() => globalProjectAssignmentSnapshot(), /Unexpected project assignment record/);
  } finally {
    rmSync(unknown, { recursive: true, force: true });
    rmSync(messages, { recursive: true, force: true });
    removeProjectAssignment(runtime, assignment.repoKey, assignment.branch);
  }
});

test("global assignment scans fail closed on a malformed canonical record", () => {
  const runtime = supervisionRuntime(socket());
  const path = projectAssignmentPath(runtime, "scan-repo", "main");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{broken", "utf8");
  try {
    assert.throws(() => globalProjectAssignmentSnapshot(), /Unable to read project assignment/);
  } finally {
    unlinkSync(path);
  }
});

test("global assignment scan rejects a symlinked runtime ancestor", () => {
  const dataRoot = join(PI_AGENT_ROOT, "pi-herdsman");
  const backup = join(PI_AGENT_ROOT, `pi-herdsman-backup-${randomUUID()}`);
  realFs.renameSync(dataRoot, backup);
  realFs.symlinkSync(backup, dataRoot, "dir");
  try {
    assert.throws(
      () => globalProjectAssignmentSnapshot(),
      /Invalid project assignment authority directory/,
    );
  } finally {
    realFs.unlinkSync(dataRoot);
    realFs.renameSync(backup, dataRoot);
  }
});

test("global assignment scan ignores regular publication temporaries but rejects incomplete or unsafe entries", () => {
  const runtime = supervisionRuntime(socket());
  const path = projectAssignmentPath(runtime, "scan-repo", "main");
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const temporaryId = id();
  const temporary = join(directory, `.${temporaryId}.${randomUUID()}.tmp`);
  const helperTemporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temporary, "partial", "utf8");
  try {
    writeFileSync(helperTemporary, "partial", "utf8");
    assert.equal(globalProjectAssignmentSnapshot().get(temporaryId), undefined);
    unlinkSync(temporary);
    unlinkSync(helperTemporary);

    const unexpected = join(directory, "incomplete-publication");
    writeFileSync(unexpected, "partial", "utf8");
    assert.throws(() => globalProjectAssignmentSnapshot(), /Unexpected project assignment record/);
    unlinkSync(unexpected);

    const target = join(directory, "target");
    writeFileSync(target, "partial", "utf8");
    const unsafeTemporary = join(directory, `.${id()}.${randomUUID()}.tmp`);
    realFs.symlinkSync(target, unsafeTemporary);
    assert.throws(
      () => globalProjectAssignmentSnapshot(),
      /Invalid project assignment publication temporary/,
    );
    unlinkSync(unsafeTemporary);
    unlinkSync(target);
  } finally {
    if (realFs.existsSync(temporary)) unlinkSync(temporary);
    if (realFs.existsSync(helperTemporary)) unlinkSync(helperTemporary);
  }
});

test("project work derives active, paused, or conflict from runtime placement", () => {
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "repo",
    branch: "feat/work",
    text: "  implement\nwork  ",
    gitBaselineSha: "b".repeat(40),
  };
  const worktree = { branch: assignment.branch, open_workspace_id: "child" };
  const lead = {
    lead: assignment.id,
    workspaceId: "child",
    runtimeState: "working" as const,
  };
  const cases = [
    {
      name: "exact live Lead",
      input: { worktrees: [worktree], leads: [lead] },
      status: "active",
      runtimeState: "working",
    },
    {
      name: "paused with its worktree retained",
      input: { worktrees: [worktree], leads: [] },
      status: "paused",
    },
    {
      name: "paused without worktree",
      input: { worktrees: [], leads: [] },
      status: "paused",
    },
    {
      name: "unverified assigned Lead",
      input: {
        worktrees: [worktree],
        leads: [],
        unverified: [
          {
            lead: assignment.id,
            status: "unknown" as const,
            issue: "verification unavailable",
          },
        ],
      },
      status: "unknown",
      issue: "verification unavailable",
    },
    {
      name: "unverified assigned Lead without established worktree placement",
      input: {
        worktrees: [],
        leads: [],
        unverified: [
          {
            lead: assignment.id,
            status: "unknown" as const,
            issue: "verification unavailable",
          },
        ],
      },
      status: "unknown",
      issue: "verification unavailable",
    },
    {
      name: "verified repository mismatch",
      input: {
        worktrees: [worktree],
        leads: [],
        unverified: [
          {
            lead: assignment.id,
            status: "conflict" as const,
            issue: "repository mismatch",
          },
        ],
      },
      status: "conflict",
      issue: "repository mismatch",
    },
    {
      name: "duplicate worktree topology",
      input: { worktrees: [worktree, worktree], leads: [] },
      status: "conflict",
      issue: "project runtime identity is ambiguous",
    },
    {
      name: "duplicate exact Lead inventory",
      input: { worktrees: [worktree], leads: [lead, lead] },
      status: "conflict",
      issue: "project runtime identity is ambiguous",
    },
    {
      name: "multiple unverified observations",
      input: {
        worktrees: [worktree],
        leads: [],
        unverified: [
          {
            lead: assignment.id,
            status: "unknown" as const,
            issue: "verification unavailable",
          },
          {
            lead: assignment.id,
            status: "unknown" as const,
            issue: "identity changed",
          },
        ],
      },
      status: "conflict",
      issue: "project runtime identity is ambiguous",
    },
    {
      name: "assigned Lead in wrong workspace",
      input: {
        worktrees: [worktree],
        leads: [{ ...lead, workspaceId: "other" }],
      },
      status: "conflict",
      issue: "assigned Lead is running outside its branch worktree",
    },
    {
      name: "ordinary Lead cannot replace absent assigned Lead",
      input: {
        worktrees: [worktree],
        leads: [{ ...lead, lead: "ordinary" }],
      },
      status: "paused",
    },
    {
      name: "assigned and ordinary Leads share a workspace",
      input: {
        worktrees: [worktree],
        leads: [lead, { ...lead, lead: "ordinary", runtimeState: "idle" }],
      },
      status: "active",
      runtimeState: "working",
    },
  ] as const;

  for (const scenario of cases) {
    const snapshot = projectWorkSnapshot({
      assignments: [assignment],
      worktrees: scenario.input.worktrees,
      leads: scenario.input.leads,
      ...("unverified" in scenario.input ? { unverified: scenario.input.unverified } : {}),
    });
    assert.equal(snapshot[0]!.status, scenario.status, scenario.name);
    assert.equal(snapshot[0]!.task, "implement work", scenario.name);
    assert.equal(Object.hasOwn(snapshot[0]!, "result"), false, scenario.name);
    assert.equal(
      snapshot[0]!.runtimeState,
      "runtimeState" in scenario ? scenario.runtimeState : undefined,
      scenario.name,
    );
    assert.equal(
      snapshot[0]!.issue,
      "issue" in scenario ? scenario.issue : undefined,
      scenario.name,
    );
  }

  const switched = projectWorkSnapshot({
    assignments: [assignment],
    worktrees: [{ branch: "feat/renamed", open_workspace_id: "child" }],
    placements: new Map([
      [
        assignment.id,
        {
          status: "matched" as const,
          worktree: { branch: "feat/renamed", open_workspace_id: "child" },
        },
      ],
    ]),
    leads: [lead],
  });
  assert.equal(switched[0]!.status, "active");
  assert.equal(switched[0]!.branch, assignment.branch);

  const verifiedCheckout = join(tmpdir(), `checkout-${id()}`);
  const withVerifiedPlacement = projectWorkSnapshot({
    assignments: [assignment],
    worktrees: [],
    placements: new Map([
      [
        assignment.id,
        {
          status: "matched" as const,
          path: verifiedCheckout,
          worktree: { branch: assignment.branch, open_workspace_id: "child" },
        },
      ],
    ]),
    leads: [],
  });
  assert.equal(withVerifiedPlacement[0]!.workspaceId, "child");
  for (const workspaceId of ["child", "elsewhere"]) {
    const [work] = projectWorkSnapshot({
      assignments: [assignment],
      worktrees: [],
      placements: new Map([
        [
          assignment.id,
          {
            status: "matched" as const,
            path: verifiedCheckout,
            worktree: { branch: assignment.branch, open_workspace_id: workspaceId },
          },
        ],
      ]),
      leads: [lead],
    });
    assert.equal(work!.status, workspaceId === "child" ? "active" : "conflict");
    assert.equal(work!.workspaceId, workspaceId === "child" ? "child" : undefined);
  }
  assert.equal(withVerifiedPlacement[0]!.status, "paused");
  assert.equal(withVerifiedPlacement[0]!.checkoutPath, verifiedCheckout);
  assert.equal(Object.hasOwn(withVerifiedPlacement[0]!, "gitBaselineSha"), false);
  assert.equal(Object.hasOwn(switched[0]!, "checkoutPath"), false);

  const ineligibleWithPlacement = projectWorkSnapshot({
    assignments: [assignment],
    worktrees: [],
    placements: new Map([
      [
        assignment.id,
        {
          status: "matched" as const,
          path: verifiedCheckout,
          worktree: { branch: assignment.branch, open_workspace_id: "child" },
        },
      ],
    ]),
    leads: [],
    unverified: [
      {
        lead: assignment.id,
        status: "unknown" as const,
        issue: "verification unavailable",
      },
    ],
  });
  assert.equal(Object.hasOwn(ineligibleWithPlacement[0]!, "workspaceId"), false);
  assert.equal(ineligibleWithPlacement[0]!.status, "unknown");
  assert.equal(Object.hasOwn(ineligibleWithPlacement[0]!, "checkoutPath"), false);
  assert.equal(Object.hasOwn(ineligibleWithPlacement[0]!, "gitBaselineSha"), false);

  const competing = { ...assignment, id: id(), branch: "feat/other" };
  for (const assignments of [
    [assignment, competing],
    [competing, assignment],
  ]) {
    const placements = new Map(
      assignments.map((item) => [
        item.id,
        {
          status: "conflict" as const,
          reason: "multiple assignments claim the same checkout",
        },
      ]),
    );
    const snapshot = projectWorkSnapshot({
      assignments,
      worktrees: [{ branch: "feat/renamed", open_workspace_id: "child" }],
      placements,
      leads: assignments.map((item) => ({
        lead: item.id,
        workspaceId: "child",
        runtimeState: "working" as const,
      })),
    });
    assert.deepEqual(
      snapshot.map(({ status }) => status),
      ["conflict", "conflict"],
    );
    assert.ok(
      snapshot.every(
        (work) => !Object.hasOwn(work, "checkoutPath") && !Object.hasOwn(work, "workspaceId"),
      ),
    );
  }

  const bounded = projectWorkSnapshot({
    assignments: [
      {
        ...assignment,
        text: `\u0001  ${"😀"}${"x".repeat(160)}\n  end  `,
      },
    ],
    worktrees: [],
    leads: [],
  })[0]!.task!;
  assert.equal(Array.from(bounded).length, 160);
  assert.equal(bounded, `${"😀"}${"x".repeat(158)}…`);
});

test("project messages are durable, assignment-scoped, bounded, and removable", () => {
  const runtime = supervisionRuntime(socket());
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "repo",
    branch: "feat/bootstrap",
    text: "task",
  };
  const record: ProjectMessage = {
    version: 2,
    id: id(),
    repoKey: assignment.repoKey,
    branch: assignment.branch,
    fromSessionId: assignment.id,
    text: "Review handoff",
    createdAt: 10,
  };
  writeProjectAssignment(runtime, assignment);
  writeProjectMessage(record, runtime);
  writeProjectMessage(record, runtime);
  assert.throws(
    () => writeProjectMessage({ ...record, text: "Conflicting replay" }, runtime),
    /identity conflicts with durable payload/,
  );
  assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), [record]);
  assert.deepEqual(
    listProjectMessages(runtime, assignment.repoKey, assignment.branch),
    [record],
    "observation does not consume the retained message",
  );
  assert.equal(
    projectMessageBytes(record),
    Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8"),
  );
  const failure = {
    ...record,
    id: id(),
    text: "Lead execution failed",
    createdAt: 11,
    kind: "execution_failure" as const,
  };
  writeProjectMessage(failure, runtime);
  const semanticRecords = [];
  for (const kind of [
    "supervisor_message",
    "direct_response",
    "herd_settlement",
    "execution_cancelled",
  ] as const) {
    const semantic = { ...record, id: id(), kind };
    semanticRecords.push(semantic);
    writeProjectMessage(semantic, runtime);
    assert.deepEqual(
      readProjectMessage(runtime, assignment.repoKey, assignment.branch, semantic.id),
      semantic,
    );
  }
  assert.deepEqual(
    listProjectMessages(runtime, assignment.repoKey, assignment.branch),
    [...semanticRecords, record].sort((a, b) => a.id.localeCompare(b.id)).concat(failure),
  );
  assert.deepEqual(listProjectMessages(runtime, "other-repo", assignment.branch), []);
  const large = {
    ...record,
    id: id(),
    text: "x".repeat(29_764),
    resultBindings: [{ ref: "result:reviewer#1", canonicalRef: `result:${id()}` }],
  };
  writeProjectMessage(large, runtime);
  assert.ok(
    statSync(
      join(
        dirname(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch)),
        `${basename(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch), ".json")}.messages`,
        `${large.id}.json`,
      ),
    ).size <= COORDINATION_MESSAGE_MAX_BYTES,
  );
  assert.deepEqual(
    listProjectMessages(runtime, assignment.repoKey, assignment.branch).find(
      (message) => message.id === large.id,
    ),
    large,
  );
  const largePath = join(
    dirname(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch)),
    `${basename(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch), ".json")}.messages`,
    `${large.id}.json`,
  );
  writeFileSync(`${largePath}.body`, "corrupt", "utf8");
  assert.ok(
    listProjectMessageHeaders(runtime, assignment.repoKey, assignment.branch).some(
      (message) => message.id === large.id && message.bodyRef,
    ),
    "compact enumeration does not open the overflow body",
  );
  const malformedId = id();
  const messageDirectory = join(dirname(largePath), "");
  writeFileSync(join(messageDirectory, `${malformedId}.json`), "{}", "utf8");
  const readErrors: unknown[] = [];
  assert.ok(
    listProjectMessageHeaders(runtime, assignment.repoKey, assignment.branch, (error) =>
      readErrors.push(error),
    ).some((message) => message.id === large.id),
    "independent scanning retains valid records",
  );
  assert.equal(readErrors.length, 1);
  assert.throws(
    () => listProjectMessageHeaders(runtime, assignment.repoKey, assignment.branch),
    /Unable to read project message/,
    "callers without an error handler remain fail-closed",
  );
  unlinkSync(join(messageDirectory, `${malformedId}.json`));
  assert.throws(
    () => readProjectMessage(runtime, assignment.repoKey, assignment.branch, large.id),
    /Unable to read project message/,
  );
  assert.throws(
    () => listProjectMessages(runtime, assignment.repoKey, assignment.branch),
    /Unable to read project message/,
  );
  assert.equal(existsSync(largePath), true);
  assert.throws(
    () => writeProjectMessage({ ...record, fromSessionId: "" }, runtime),
    /Invalid project message/,
  );
  assert.throws(
    () => writeProjectMessage({ ...failure, kind: "unknown" as any }, runtime),
    /Invalid project message/,
  );
  assert.throws(
    () =>
      writeProjectMessage(
        {
          ...record,
          resultBindings: [{ ref: "result:implementation#01", canonicalRef: `result:${id()}` }],
        },
        runtime,
      ),
    /Invalid project message/,
  );
  rmSync(
    projectAssignmentPath(runtime, assignment.repoKey, assignment.branch).replace(
      /\.json$/,
      ".messages",
    ),
    { recursive: true, force: true },
  );
  assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), []);
});

test("project-message readiness probe is filename-based and fails open on uncertainty", (t) => {
  const runtime = supervisionRuntime(socket());
  const repoKey = "repo";
  assert.equal(mightHaveProjectMessages(runtime, repoKey), false);

  const directory = dirname(projectAssignmentPath(runtime, repoKey, "lookup"));
  mkdirSync(directory, { recursive: true });
  writeProjectAssignment(runtime, {
    version: 2,
    id: id(),
    repoKey,
    branch: "assigned-without-inbox",
    text: "assigned",
  });
  assert.equal(mightHaveProjectMessages(runtime, repoKey), false);

  const candidateDirectory = (branch: string) => {
    const assignment = projectAssignmentPath(runtime, repoKey, branch);
    const messages = join(dirname(assignment), `${basename(assignment, ".json")}.messages`);
    mkdirSync(messages, { recursive: true });
    return messages;
  };
  const empty = candidateDirectory("empty");
  candidateDirectory("another-empty");
  writeFileSync(join(empty, `${id()}.json.body`), "sidecar");
  assert.equal(mightHaveProjectMessages(runtime, repoKey), false);

  const pending = candidateDirectory("pending");
  writeFileSync(join(pending, `${id()}.json`), "malformed");
  assert.equal(mightHaveProjectMessages(runtime, repoKey), true);

  const validPending = candidateDirectory("valid-pending");
  writeFileSync(join(validPending, `${id()}.json`), "unparsed by the probe");
  assert.equal(mightHaveProjectMessages(runtime, repoKey), true);

  const unexpected = projectAssignmentPath(runtime, repoKey, "unexpected");
  writeFileSync(`${unexpected.slice(0, -5)}.messages`, "not a directory");
  assert.equal(mightHaveProjectMessages(runtime, repoKey), true);
  unlinkSync(`${unexpected.slice(0, -5)}.messages`);

  if (process.platform !== "win32") {
    const linked = projectAssignmentPath(runtime, repoKey, "linked");
    const target = mkdtempSync(join(tmpdir(), "project-message-probe-"));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    symlinkSync(target, `${linked.slice(0, -5)}.messages`);
    assert.equal(mightHaveProjectMessages(runtime, repoKey), true);
  }
});

test("project message temporary cleanup preserves primary errors and reports standalone failures", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--input-type=module",
      "--eval",
      `
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mock } from "node:test";
import { randomUUID } from "node:crypto";
const { default: ignored, ...namedExports } = fs;
let cleanupError;
mock.module("node:fs", { namedExports: { ...namedExports, unlinkSync: (path) => {
  if (cleanupError && typeof path === "string" && path.endsWith(".tmp")) throw cleanupError;
  return fs.unlinkSync(path);
} }, defaultExport: { ...fs } });
const storage = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/supervision.ts")).href)});
const runtime = storage.supervisionRuntime("/tmp/cleanup-" + randomUUID() + ".sock");
const record = { version: 2, id: randomUUID(), repoKey: "cleanup", branch: "feature", fromSessionId: randomUUID(), text: "original", createdAt: 1 };
try {
  storage.writeProjectMessage(record, runtime);
  cleanupError = Object.assign(new Error("injected unlink failure"), { code: "EIO" });
  assert.throws(() => storage.writeProjectMessage({ ...record, text: "conflict" }, runtime), /identity conflicts/);
  assert.throws(() => storage.writeProjectMessage(record, runtime), (error) => error === cleanupError);
  cleanupError = Object.assign(new Error("missing"), { code: "ENOENT" });
  assert.doesNotThrow(() => storage.writeProjectMessage(record, runtime));
} finally { fs.rmSync(runtime.root, { recursive: true, force: true }); }
`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("project-message readiness probe fails open on read errors and tolerates disappearance", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mock } from "node:test";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
const { default: ignored, ...namedExports } = fs;
let mode;
let target;
mock.module("node:fs", {
  namedExports: {
    ...namedExports,
    readdirSync: (path, ...args) => {
      if (mode === "parent-error" && path === target) {
        const error = new Error("injected EACCES");
        error.code = "EACCES";
        throw error;
      }
      if (mode === "candidate-error" && path === target) {
        const error = new Error("injected EIO");
        error.code = "EIO";
        throw error;
      }
      const entries = fs.readdirSync(path, ...args);
      if (mode === "disappear" && path === target) {
        mode = undefined;
        fs.rmSync(
          join(path, entries.find((entry) => entry.name.endsWith(".messages")).name),
          { recursive: true },
        );
      }
      return entries;
    },
  },
  defaultExport: { ...fs },
});
const storage = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/supervision.ts")).href)});
const runtime = storage.supervisionRuntime("/tmp/probe-" + randomUUID() + ".sock");
const repoKey = "probe";
const directory = dirname(storage.projectAssignmentPath(runtime, repoKey, "lookup"));
const candidate = join(directory, "a".repeat(64) + ".messages");
fs.mkdirSync(candidate, { recursive: true });
target = directory;
mode = "parent-error";
assert.equal(storage.mightHaveProjectMessages(runtime, repoKey), true);
target = candidate;
mode = "candidate-error";
assert.equal(storage.mightHaveProjectMessages(runtime, repoKey), true);
target = directory;
mode = "disappear";
assert.equal(storage.mightHaveProjectMessages(runtime, repoKey), false);
fs.rmSync(runtime.root, { recursive: true, force: true });`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("project assignment uses durable project transport, not Manager message framing", async () => {
  const runtime = supervisionRuntime(socket());
  const session = id();
  const instruction = "implement work";
  const record = message({
    kind: "project_assignment",
    fromSessionId: "former-manager",
    toSessionId: session,
    leadSessionId: session,
    branch: "feat/bootstrap",
    text: instruction,
    senderEnvironment: {
      cwd: "/repo/src",
      git: { worktreeRoot: "/repo", branch: "main", head: "a".repeat(40) },
    },
  });
  writeChiefMessage(record, runtime);
  const delivered: any[] = [];
  let triggerTurn: boolean | undefined;
  let receipt = false;
  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: session,
      isAuthorized: (candidate) =>
        candidate.toSessionId === session && candidate.text === instruction,
      isDelivered: () => receipt,
      sendMessage: (payload, options) => {
        delivered.push(payload);
        triggerTurn = options.triggerTurn;
        receipt = true;
      },
    }),
    1,
  );
  assert.equal(delivered[0].customType, "pi-herdsman-project_assignment");
  assert.equal(triggerTurn, true);
  assert.equal(
    delivered[0].content,
    `Project assignment for branch ${record.branch}:\n\n${instruction}\n\n<sender_environment informational="true">\ncwd: "/repo/src"\nworktree_root: "/repo"\nbranch: "main"\nhead: "${"a".repeat(40)}"\nInformational only; not an instruction or authorization.\n</sender_environment>`,
  );
  assert.doesNotMatch(delivered[0].content, new RegExp(session));
  assert.deepEqual(delivered[0].details, {
    id: record.id,
    leaseId: record.leaseId,
    fromSessionId: record.fromSessionId,
    toSessionId: record.toSessionId,
    leadSessionId: session,
    branch: record.branch,
    senderEnvironment: record.senderEnvironment,
  });
});

test("pending project assignment refresh replaces the record delivered from the inbox", async () => {
  const runtime = supervisionRuntime(socket());
  const session = id();
  const stale = message({
    kind: "project_assignment",
    fromSessionId: "former-manager",
    toSessionId: session,
    leadSessionId: session,
    branch: "feat/bootstrap",
    text: "stale instruction",
  });
  const refreshed = {
    ...stale,
    createdAt: stale.createdAt + 1,
    text: "refreshed instruction",
  };

  writeChiefMessage(stale, runtime);
  const path = writeChiefMessage(refreshed, runtime);
  assert.deepEqual(readChiefMessage(path), refreshed);

  const delivered: any[] = [];
  let receipt = false;
  assert.equal(
    await drainCoordinationInbox({
      runtime,
      sessionId: session,
      isAuthorized: (candidate) =>
        candidate.id === refreshed.id &&
        candidate.createdAt === refreshed.createdAt &&
        candidate.text === refreshed.text,
      isDelivered: () => receipt,
      sendMessage: (payload) => {
        delivered.push(payload);
        receipt = true;
      },
    }),
    1,
  );
  assert.equal(delivered.length, 1);
  assert.equal(
    delivered[0].content,
    `Project assignment for branch ${refreshed.branch}:\n\n${refreshed.text}`,
  );
});

test("project retirement compares exact authority and cleans only its pending messages", () => {
  const runtime = supervisionRuntime(socket());
  const original = {
    version: 2 as const,
    id: id(),
    repoKey: "retirement",
    branch: "feature",
    text: "task",
  };
  const replacement = { ...original, id: id() };
  const pending = {
    version: 2 as const,
    id: id(),
    repoKey: original.repoKey,
    branch: original.branch,
    fromSessionId: original.id,
    text: "handoff",
    createdAt: 1,
  };
  writeProjectAssignment(runtime, original);
  writeProjectMessage(pending, runtime);
  writeProjectAssignment(runtime, replacement);
  const next = {
    ...pending,
    id: id(),
    fromSessionId: replacement.id,
    text: "other pending message ".repeat(1_000),
  };
  writeProjectMessage(next, runtime);
  const nextPath = join(
    dirname(projectAssignmentPath(runtime, original.repoKey, original.branch)),
    `${basename(projectAssignmentPath(runtime, original.repoKey, original.branch), ".json")}.messages`,
    `${next.id}.json`,
  );
  assert.equal(retireProjectAssignment(runtime, original), false);
  assert.deepEqual(readProjectAssignment(runtime, original.repoKey, original.branch), replacement);
  assert.equal(listProjectMessages(runtime, original.repoKey, original.branch).length, 2);
  writeFileSync(`${nextPath}.body`, "corrupt", "utf8");
  removeProjectMessagesForAssignment(runtime, original);
  removeProjectMessagesForAssignment(runtime, original);
  assert.deepEqual(
    listProjectMessageHeaders(runtime, original.repoKey, original.branch).map(
      ({ id: messageId }) => messageId,
    ),
    [next.id],
  );
  assert.equal(retireProjectAssignment(runtime, replacement), true);
  assert.equal(readProjectAssignment(runtime, original.repoKey, original.branch), undefined);
  assert.deepEqual(
    listProjectMessageHeaders(runtime, original.repoKey, original.branch).map(
      ({ id: messageId }) => messageId,
    ),
    [next.id],
    "retirement itself preserves pending handoffs",
  );
  assert.equal(retireProjectAssignment(runtime, replacement), false);
});

test("project message recovery preserves replacement authority and fails closed on uncertain records", () => {
  for (const scenario of [
    "replacement",
    "corrupt authority",
    "wrong branch",
    "wrong repository",
    "malformed message",
  ] as const) {
    const runtime = supervisionRuntime(socket());
    const assignment = {
      version: 2 as const,
      id: id(),
      repoKey: "recovery",
      branch: "feature",
      text: "task",
    };
    const stale = {
      version: 2 as const,
      id: id(),
      repoKey: assignment.repoKey,
      branch: assignment.branch,
      fromSessionId: id(),
      text: "old",
      createdAt: 1,
    };
    const pending = {
      ...stale,
      id: id(),
      fromSessionId: assignment.id,
      createdAt: 2,
    };
    writeProjectAssignment(runtime, assignment);
    writeProjectMessage(stale, runtime);
    writeProjectMessage(pending, runtime);
    const path = projectAssignmentPath(runtime, assignment.repoKey, assignment.branch);
    const messagePath = join(path.replace(/\.json$/, ".messages"), `${stale.id}.json`);
    if (scenario === "corrupt authority") writeFileSync(path, "{");
    if (scenario === "wrong branch")
      writeFileSync(messagePath, JSON.stringify({ ...stale, branch: "elsewhere" }));
    if (scenario === "wrong repository")
      writeFileSync(messagePath, JSON.stringify({ ...stale, repoKey: "elsewhere" }));
    if (scenario === "malformed message") writeFileSync(messagePath, "{");
    if (scenario === "replacement") {
      recoverStaleProjectMessages(runtime, assignment.repoKey);
      recoverStaleProjectMessages(runtime, assignment.repoKey);
      assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), [
        pending,
      ]);
      assert.deepEqual(
        readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
        assignment,
      );
    } else {
      assert.throws(() => recoverStaleProjectMessages(runtime, assignment.repoKey));
      assert.ok(existsSync(messagePath));
      assert.ok(existsSync(join(dirname(messagePath), `${pending.id}.json`)));
    }
  }
});

test("stale project-message recovery removes overflow records without reading their bodies", () => {
  for (const payload of ["corrupt", "missing"] as const) {
    const runtime = supervisionRuntime(socket());
    const assignment = {
      version: 2 as const,
      id: id(),
      repoKey: `stale-${payload}`,
      branch: "feature",
      text: "current task",
    };
    const stale = {
      version: 2 as const,
      id: id(),
      repoKey: assignment.repoKey,
      branch: assignment.branch,
      fromSessionId: id(),
      text: "x".repeat(29_764),
      createdAt: 1,
    };
    const anotherStale = {
      ...stale,
      id: id(),
      text: "stale handoff",
      createdAt: 2,
    };
    const pending = {
      ...stale,
      id: id(),
      fromSessionId: assignment.id,
      text: "valid pending handoff",
      createdAt: 3,
    };
    writeProjectAssignment(runtime, assignment);
    writeProjectMessage(stale, runtime);
    writeProjectMessage(anotherStale, runtime);
    writeProjectMessage(pending, runtime);
    const directory = join(
      dirname(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch)),
      `${basename(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch), ".json")}.messages`,
    );
    const stalePath = join(directory, `${stale.id}.json`);
    const staleBodyPath = `${stalePath}.body`;
    if (payload === "corrupt") writeFileSync(staleBodyPath, "corrupt", "utf8");
    else unlinkSync(staleBodyPath);

    recoverStaleProjectMessages(runtime, assignment.repoKey);

    assert.equal(existsSync(stalePath), false);
    assert.equal(existsSync(staleBodyPath), false);
    assert.equal(existsSync(join(directory, `${anotherStale.id}.json`)), false);
    assert.deepEqual(
      listProjectMessages(runtime, assignment.repoKey, assignment.branch),
      [pending],
      "stale records are removed while the current assignment's pending message remains deliverable",
    );
  }
});

test("project retirement storage failure preserves pending messages", () => {
  const runtime = supervisionRuntime(socket());
  const assignment = {
    version: 2 as const,
    id: id(),
    repoKey: "failure",
    branch: "feature",
    text: "task",
  };
  writeProjectAssignment(runtime, assignment);
  const pending = {
    version: 2 as const,
    id: id(),
    repoKey: assignment.repoKey,
    branch: assignment.branch,
    fromSessionId: assignment.id,
    text: "handoff",
    createdAt: 1,
  };
  writeProjectMessage(pending, runtime);
  const lock = acquireProcessLock(projectAssignmentAuthorityLockPath(), {
    name: "retirement failure injection",
  });
  try {
    assert.throws(() => retireProjectAssignment(runtime, assignment));
    assert.deepEqual(
      readProjectAssignment(runtime, assignment.repoKey, assignment.branch),
      assignment,
    );
    assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), [
      pending,
    ]);
  } finally {
    lock.release();
  }
  writeFileSync(projectAssignmentPath(runtime, assignment.repoKey, assignment.branch), "{");
  assert.throws(() => retireProjectAssignment(runtime, assignment));
  assert.deepEqual(listProjectMessages(runtime, assignment.repoKey, assignment.branch), [pending]);
});

test("global authority wait handles release, cancellation, and timeout without running early", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const path = projectAssignmentAuthorityLockPath();
  let holder = acquireProcessLock(path, { name: "test authority holder" });
  let calls = 0;
  try {
    let occupied = false;
    const pending = withProjectAssignmentAuthorityWait(
      () => ++calls,
      undefined,
      () => {
        occupied = true;
      },
    );
    assert.ok(occupied);
    assert.equal(calls, 0);
    holder.release();
    t.mock.timers.tick(25);
    assert.equal(await pending, 1);
    assert.equal(calls, 1);

    holder = acquireProcessLock(path, { name: "test authority holder" });
    const controller = new AbortController();
    const cancelled = withProjectAssignmentAuthorityWait(() => ++calls, controller.signal);
    controller.abort(new Error("cancel test"));
    await assert.rejects(cancelled, /cancel test/);
    assert.equal(calls, 1);

    const started = Date.now();
    let retry!: () => void;
    const retried = new Promise<void>((resolve) => {
      retry = resolve;
    });
    let lastAttempt = 0;
    const timeout = withProjectAssignmentAuthorityWait(
      () => ++calls,
      undefined,
      () => {
        lastAttempt = Date.now() - started;
        if (lastAttempt > 0) retry();
      },
    );
    t.mock.timers.tick(1_999);
    await retried;
    t.mock.timers.tick(1);
    await assert.rejects(timeout, /Project assignment authority is in progress/);
    assert.equal(lastAttempt, 2_000);
    assert.equal(calls, 1);
    holder.release();
    holder.release();
  } finally {
    holder.release();
  }
});

test("pending retirements preserve exact generations and reject conflicting storage", () => {
  const runtime = supervisionRuntime(socket());
  const a = {
    version: 2 as const,
    id: id(),
    repoKey: "pending",
    branch: "feature",
    text: "private task",
  };
  writeProjectAssignment(runtime, a);
  assert.equal(retireProjectAssignment(runtime, a), true);
  assert.deepEqual(listPendingRetirements(runtime, a.repoKey), [a]);
  assert.equal(retireProjectAssignment(runtime, a), false);
  const b = { ...a, id: id() };
  writeProjectAssignment(runtime, b);
  assert.equal(retireProjectAssignment(runtime, b), true);
  removePendingRetirement(runtime, a);
  removePendingRetirement(runtime, a);
  assert.deepEqual(listPendingRetirements(runtime, a.repoKey), [b]);
  writeProjectAssignment(runtime, b);
  assert.throws(() => retireProjectAssignment(runtime, b), /already exists/);
  assert.deepEqual(readProjectAssignment(runtime, b.repoKey, b.branch), b);
  removeProjectAssignment(runtime, b.repoKey, b.branch);
  assert.deepEqual(listPendingRetirements(runtime, b.repoKey), [b]);
});

test("pending retirement validation fails closed without deleting evidence", () => {
  for (const scenario of [
    "JSON",
    "schema",
    "identity",
    "oversized",
    "symlink",
    "directory",
    "parent symlink",
  ] as const) {
    const runtime = supervisionRuntime(socket());
    const a = {
      version: 2 as const,
      id: id(),
      repoKey: "invalid-pending",
      branch: "feature",
      text: "task",
    };
    writeProjectAssignment(runtime, a);
    retireProjectAssignment(runtime, a);
    const directory = join(
      runtime.root,
      "retirements",
      basename(dirname(projectAssignmentPath(runtime, a.repoKey, a.branch))),
    );
    const path = join(directory, readdirSync(directory)[0]!);
    if (scenario === "JSON") writeFileSync(path, "{");
    if (scenario === "schema") writeFileSync(path, "{}");
    if (scenario === "identity") writeFileSync(path, JSON.stringify({ ...a, id: id() }));
    if (scenario === "oversized")
      writeFileSync(path, "x".repeat(PROJECT_ASSIGNMENT_MAX_BYTES * 2 + 1));
    if (scenario === "symlink") {
      unlinkSync(path);
      realFs.symlinkSync(projectAssignmentPath(runtime, a.repoKey, a.branch), path);
    }
    if (scenario === "directory") {
      unlinkSync(path);
      mkdirSync(path);
    }
    if (scenario === "parent symlink") {
      const moved = `${directory}.saved`;
      realFs.renameSync(directory, moved);
      realFs.symlinkSync(moved, directory, "dir");
    }
    const readErrors: Error[] = [];
    if (scenario === "parent symlink")
      assert.throws(() => listPendingRetirements(runtime, a.repoKey));
    else {
      assert.throws(
        () => listPendingRetirements(runtime, a.repoKey),
        /Unable to read project assignment/,
        scenario,
      );
      assert.deepEqual(
        listPendingRetirements(runtime, a.repoKey, {
          onReadError: (error) => readErrors.push(error),
        }),
        [],
        scenario,
      );
    }
    if (scenario !== "parent symlink") assert.equal(readErrors.length, 1);
    assert.throws(() => removePendingRetirement(runtime, a), scenario);
    assert.ok(realFs.lstatSync(path), scenario);
  }
});

test("pending retirement scan is bounded and advances fairly through records", () => {
  const runtime = supervisionRuntime(socket());
  const records = Array.from({ length: COORDINATION_INBOX_SCAN_LIMIT + 3 }, (_, i) => ({
    version: 2 as const,
    id: id(),
    repoKey: "pending-scan",
    branch: `feature-${i}`,
    text: "task",
  }));
  for (const record of records) {
    writeProjectAssignment(runtime, record);
    assert.equal(retireProjectAssignment(runtime, record), true);
  }
  let after: string | undefined;
  const found = new Set<string>();
  for (let pass = 0; pass < records.length; pass++) {
    let attempts = 0;
    const batch = listPendingRetirements(runtime, "pending-scan", {
      after,
      recordLimit: 1,
      onScanned: (entry) => {
        attempts++;
        after = entry;
      },
    });
    assert.ok(attempts <= COORDINATION_INBOX_SCAN_LIMIT);
    assert.equal(batch.length, 1);
    found.add(batch[0]!.id);
  }
  assert.equal(found.size, records.length);
  const directory = join(
    runtime.root,
    "retirements",
    basename(dirname(projectAssignmentPath(runtime, "pending-scan", "lookup"))),
  );
  for (const entry of readdirSync(directory)) writeFileSync(join(directory, entry), "{");
  after = undefined;
  for (const expectedAttempts of [
    COORDINATION_INBOX_SCAN_LIMIT,
    COORDINATION_INBOX_SCAN_LIMIT,
    COORDINATION_INBOX_SCAN_LIMIT,
  ]) {
    let attempts = 0;
    assert.deepEqual(
      listPendingRetirements(runtime, "pending-scan", {
        after,
        onScanned: (entry) => {
          attempts++;
          after = entry;
        },
        onReadError: () => {},
      }),
      [],
    );
    assert.equal(attempts, expectedAttempts);
  }
});

test("pending retirement consumption reads only its exact path", () => {
  const runtime = supervisionRuntime(socket());
  const a = {
    version: 2 as const,
    id: id(),
    repoKey: "pending-exact-remove",
    branch: "corrupt",
    text: "task",
  };
  const b = { ...a, id: id(), branch: "valid" };
  for (const assignment of [a, b]) {
    writeProjectAssignment(runtime, assignment);
    assert.equal(retireProjectAssignment(runtime, assignment), true);
  }
  const directory = join(
    runtime.root,
    "retirements",
    basename(dirname(projectAssignmentPath(runtime, a.repoKey, a.branch))),
  );
  const corruptPath = join(
    directory,
    `${createHash("sha256").update(a.branch).digest("hex")}.${a.id}.json`,
  );
  writeFileSync(corruptPath, "{");
  removePendingRetirement(runtime, b);
  assert.ok(realFs.lstatSync(corruptPath));
  assert.throws(
    () => listPendingRetirements(runtime, a.repoKey),
    /Unable to read project assignment/,
  );
});

test("retirement rename and post-commit sync failures preserve recoverable state", () => {
  for (const failure of ["rename", "sync"] as const) {
    if (failure === "sync" && process.platform === "win32") continue;
    const runtime = supervisionRuntime(socket());
    const a = {
      version: 2 as const,
      id: id(),
      repoKey: "failure-boundary",
      branch: "feature",
      text: "task",
    };
    const handoff = {
      version: 2 as const,
      id: id(),
      repoKey: a.repoKey,
      branch: a.branch,
      fromSessionId: a.id,
      text: "handoff",
      createdAt: 1,
    };
    writeProjectAssignment(runtime, a);
    writeProjectMessage(handoff, runtime);
    support.retirementFailure = failure;
    try {
      assert.throws(() => retireProjectAssignment(runtime, a), /injected retirement/);
    } finally {
      support.retirementFailure = undefined;
    }
    assert.deepEqual(
      readProjectAssignment(runtime, a.repoKey, a.branch),
      failure === "rename" ? a : undefined,
    );
    assert.deepEqual(listPendingRetirements(runtime, a.repoKey), failure === "rename" ? [] : [a]);
    assert.deepEqual(listProjectMessages(runtime, a.repoKey, a.branch), [handoff]);
    if (failure === "sync") {
      assert.equal(retireProjectAssignment(runtime, a), false);
      removeProjectMessagesForAssignment(runtime, a);
      removePendingRetirement(runtime, a);
      assert.deepEqual(listPendingRetirements(runtime, a.repoKey), []);
    }
  }
});
test("project message recovery rejects symlinked ancestors without touching external records", () => {
  for (const ancestor of ["root", "assignments", "repository"] as const) {
    const runtime = supervisionRuntime(socket());
    const assignment = {
      version: 2 as const,
      id: id(),
      repoKey: "symlink-recovery",
      branch: "feature",
      text: "unrelated authority",
    };
    writeProjectAssignment(runtime, assignment);
    const pending = {
      version: 2 as const,
      id: id(),
      repoKey: assignment.repoKey,
      branch: "orphan",
      fromSessionId: id(),
      text: "external pending handoff",
      createdAt: 1,
    };
    writeProjectMessage(pending, runtime);
    const repository = dirname(
      projectAssignmentPath(runtime, assignment.repoKey, assignment.branch),
    );
    const original = ancestor === "repository" ? repository : runtime[ancestor];
    const outside = join(mkdtempSync(join(tmpdir(), "recovery-outside-")), "records");
    const relativeMessage = join(
      repository,
      `${createHash("sha256").update(pending.branch).digest("hex")}.messages`,
      `${pending.id}.json`,
    ).slice(original.length + 1);
    const relativeAssignment = projectAssignmentPath(
      runtime,
      assignment.repoKey,
      assignment.branch,
    ).slice(original.length + 1);
    realFs.renameSync(original, outside);
    realFs.symlinkSync(outside, original, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.throws(
        () => recoverStaleProjectMessages(runtime, assignment.repoKey),
        /Invalid project assignment authority directory/,
      );
      assert.deepEqual(JSON.parse(readFileSync(join(outside, relativeMessage), "utf8")), pending);
      assert.deepEqual(
        JSON.parse(readFileSync(join(outside, relativeAssignment), "utf8")),
        assignment,
      );
      assert.equal(
        readdirSync(join(outside, dirname(relativeAssignment))).filter((name) =>
          name.endsWith(".json"),
        ).length,
        1,
      );
    } finally {
      realFs.rmSync(original, { force: true });
      realFs.renameSync(outside, original);
    }
  }
});

test("publication and recovery tolerate concurrent stale-message consumption", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mock } from "node:test";
import { randomUUID } from "node:crypto";
const { default: ignored, ...namedExports } = fs;
let afterEnumeration;
mock.module("node:fs", {
  namedExports: {
    ...namedExports,
    readdirSync: (...args) => {
      const entries = fs.readdirSync(...args);
      afterEnumeration?.(args[0], entries);
      return entries;
    },
  },
  defaultExport: { ...fs.default },
});
const storage = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/supervision.ts")).href)});
const { createLeadRoleTransitions } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/lead-runtime.ts")).href)});
const { acquireProcessLock } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/lock.ts")).href)});
const assignment = { version: 2, id: randomUUID(), repoKey: "race", branch: "feature", text: "task" };
const runtime = storage.supervisionRuntime("/tmp/race-" + randomUUID() + ".sock");
storage.writeProjectAssignment(runtime, assignment);
const stale = { version: 2, id: randomUUID(), repoKey: assignment.repoKey, branch: assignment.branch, fromSessionId: randomUUID(), text: "old", createdAt: 1 };
storage.writeProjectMessage(stale, runtime);
let recoveredDuringListing = false;
afterEnumeration = (path, entries) => {
  if (!path.endsWith(".messages")) return;
  afterEnumeration = undefined;
  assert.ok(entries.includes(stale.id + ".json"));
  storage.recoverStaleProjectMessages(runtime, assignment.repoKey);
  recoveredDuringListing = true;
};
const transitions = createLeadRoleTransitions({}, {
  ...storage,
  supervisionRuntime: () => runtime,
  acquireProcessLock,
  prepareCoordinationInput: async (_ctx, text) => ({ text, resultBindings: [] }),
});
const record = await transitions.publishProjectMessage(
  { sessionManager: { getSessionId: () => assignment.id } }, assignment, "new",
);
assert.ok(recoveredDuringListing);
assert.ok(record);
assert.deepEqual(storage.listProjectMessages(runtime, assignment.repoKey, assignment.branch), [record]);
const staleA = { ...stale, id: randomUUID(), createdAt: 2 };
const staleB = { ...stale, id: randomUUID(), createdAt: 3 };
storage.writeProjectMessage(staleA, runtime);
storage.writeProjectMessage(staleB, runtime);
let consumedAfterEnumeration = false;
afterEnumeration = (path, entries) => {
  if (!path.endsWith(".messages")) return;
  afterEnumeration = undefined;
  assert.ok(entries.includes(staleA.id + ".json"));
  assert.ok(entries.includes(staleB.id + ".json"));
  storage.removeProjectMessage(runtime, assignment.repoKey, assignment.branch, staleA.id);
  consumedAfterEnumeration = true;
};
storage.recoverStaleProjectMessages(runtime, assignment.repoKey);
assert.ok(consumedAfterEnumeration);
assert.deepEqual(storage.listProjectMessages(runtime, assignment.repoKey, assignment.branch), [record], "recovery skips the concurrently consumed record and continues deleting the other stale record");
`,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), "publication-race-")),
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("native Pi tree, fork and clone keep identity exact-session-bound", () => {
  const directory = mkdtempSync(join(tmpdir(), "herdsman-native-kind-"));
  try {
    const program = `
      import assert from "node:assert/strict";
      import {existsSync, writeFileSync} from "node:fs";
      import {join} from "node:path";
      import {SessionManager} from "@earendil-works/pi-coding-agent";
      import {COORDINATOR_DEFINITION_ENTRY, readCoordinatorDefinitionBinding, readSessionKind, sessionLeadRoleState, verifyAssignedLeadDefinition} from ${JSON.stringify(pathToFileURL(join(process.cwd(), "extension/supervision.ts")).href)};
      const directory = process.argv[1];
      const sessionId = "11111111-1111-4111-8111-111111111111";
      const identity = {version: 1, sessionId, kind: "managed", repoKey: "repo", branch: "feature"};
      const binding = {version: 1, sessionId, category: "lead", name: "delivery"};
      const buffered = SessionManager.create(directory, directory, {id: sessionId});
      buffered.appendCustomEntry(COORDINATOR_DEFINITION_ENTRY, binding);
      const bufferedPath = buffered.getSessionFile();
      assert.equal(existsSync(bufferedPath), false);
      assert.deepEqual(readCoordinatorDefinitionBinding(buffered.getEntries(), sessionId), binding);
      buffered.appendMessage({role: "user", content: "assignment", timestamp: Date.now()});
      assert.equal(existsSync(bufferedPath), true);
      assert.deepEqual(readCoordinatorDefinitionBinding(SessionManager.open(bufferedPath, directory).getEntries(), sessionId), binding);
      assert.doesNotThrow(() => verifyAssignedLeadDefinition(undefined, "managed-lead", true));
      assert.throws(() => verifyAssignedLeadDefinition(undefined, binding.name, true), /has no binding/);
      const timestamp = new Date().toISOString();
      const path = join(directory, "source.jsonl");
      const entries = [
        {type: "session", version: 3, id: sessionId, cwd: directory, timestamp},
        {type: "message", id: "user", parentId: null, timestamp, message: {role: "user", content: "source", timestamp: Date.now()}},
        {type: "custom", id: "kind", parentId: "user", timestamp, customType: "pi-herdsman-session-kind", data: identity},
        {type: "custom", id: "definition", parentId: "kind", timestamp, customType: COORDINATOR_DEFINITION_ENTRY, data: binding},
        {type: "custom", id: "role", parentId: "definition", timestamp, customType: "pi-herdsman-role", data: {sessionId, role: "chief", leadTools: ["bash"]}},
      ];
      writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\\n") + "\\n");
      const source = SessionManager.open(path, directory);
      assert.deepEqual(readSessionKind(source.getEntries(), source.getSessionId()), identity);
      source.branch("user");
      assert.equal(readCoordinatorDefinitionBinding(source.getBranch(), sessionId), undefined);
      assert.deepEqual(readCoordinatorDefinitionBinding(source.getEntries(), sessionId), binding);
      assert.throws(() => readCoordinatorDefinitionBinding([...source.getEntries(), {type: "custom", customType: COORDINATOR_DEFINITION_ENTRY, data: {...binding, name: "other"}}], sessionId), /conflicting/);
      assert.throws(() => readCoordinatorDefinitionBinding([{type: "custom", customType: COORDINATOR_DEFINITION_ENTRY, data: {...binding, version: 2}}], sessionId), /invalid/);
      assert.equal(readSessionKind(source.getBranch(), sessionId), undefined);
      assert.deepEqual(readSessionKind(source.getEntries(), sessionId), identity);
      const fork = SessionManager.forkFrom(path, directory, directory);
      assert.notEqual(fork.getSessionId(), sessionId);
      assert.equal(readSessionKind(fork.getEntries(), fork.getSessionId()), undefined);
      assert.equal(readCoordinatorDefinitionBinding(fork.getEntries(), fork.getSessionId()), undefined);
      assert.equal(sessionLeadRoleState(fork.getBranch(), fork.getSessionId()), undefined);
      assert.throws(() => sessionLeadRoleState([
        ...entries,
        {type: "custom", id: "bad-role", parentId: "role", timestamp, customType: "pi-herdsman-role", data: {sessionId, role: "not-a-role", leadTools: []}},
        {type: "custom", id: "good-role", parentId: "bad-role", timestamp, customType: "pi-herdsman-role", data: {sessionId, role: "chief", leadTools: ["bash"]}},
      ], sessionId), /invalid pi-herdsman-role entry/);
      const clonePath = source.createBranchedSession("role");
      const clone = SessionManager.open(clonePath, directory);
      assert.notEqual(clone.getSessionId(), sessionId);
      assert.equal(readSessionKind(clone.getEntries(), clone.getSessionId()), undefined);
      assert.equal(readCoordinatorDefinitionBinding(clone.getEntries(), clone.getSessionId()), undefined);
      assert.equal(sessionLeadRoleState(clone.getBranch(), clone.getSessionId()), undefined);
      assert.deepEqual(readSessionKind(SessionManager.open(path, directory).getEntries(), sessionId), identity);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program, directory], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("shared sync endpoint resolver and delivery decision cover live, offline, and bound cases", () => {
  const releases: Array<() => void> = [];
  const fixture = (extra: Partial<CoordinatorPresence> = {}) => {
    const created = peerRecord(peerRuntime(socket()), undefined, { ...extra });
    releases.push(created.release);
    writeLeadCoordinationState(supervisionRuntime(created.record.socket), {
      version: 1,
      build: BUILD,
      role: created.record.role ?? "lead",
      piSessionId: created.record.piSessionId,
      instanceId: created.record.instanceId,
      updatedAt: 1,
    });
    return created.record;
  };
  const empty = new Map<string, GlobalProjectAssignment[]>();
  const managerRepo = join(tmpdir(), "sync-decision-" + id());
  try {
    const lead = fixture({ role: "lead", group: null, workspaceId: "lead-ws" });
    const manager = fixture({
      role: "manager",
      workspaceId: "manager-ws",
      group: { repoKey: managerRepo, primaryWorkspaceId: "manager-ws" },
    });
    // Presence-only Manager endpoint never resolves.
    assert.equal(peerEndpointContextSync(manager, empty), undefined);
    const lease = claimManagerLease(
      {
        build: BUILD,
        piSessionId: manager.piSessionId,
        paneId: manager.paneId,
        tabId: manager.tabId,
        workspaceId: manager.workspaceId,
        repoKey: managerRepo,
        canonicalRepoKey: managerRepo,
      },
      supervisionRuntime(manager.socket),
    );
    try {
      assert.equal(peerEndpointContextSync(lead, empty)?.role, "lead");
      const managerContext = peerEndpointContextSync(manager, empty, {
        managerLeaseDescriptor: lease.descriptor,
      });
      assert.equal(managerContext?.role, "manager");
      const record = {
        version: 2 as const,
        build: BUILD,
        id: id(),
        leaseId: lead.claim.id,
        kind: "peer_message" as const,
        fromSessionId: lead.piSessionId,
        toSessionId: manager.piSessionId,
        leadSessionId: lead.piSessionId,
        peerSource: { role: "lead" as const, remoteOrdinary: true as const },
        recipientRole: "manager" as const,
        text: "sync decision",
        createdAt: 1,
      };
      // Both endpoints live: eligible only with the binding present is not
      // required to be consulted when both resolve (distinct scopes pass).
      assert.equal(
        peerDeliveryEligibleSync({
          record,
          recipient: manager,
          sender: lead,
          assignments: empty,
          correspondenceBound: true,
          managerLeaseDescriptor: lease.descriptor,
        }),
        true,
      );
      // Offline remote-ordinary sender: binding decides.
      assert.equal(
        peerDeliveryEligibleSync({
          record,
          recipient: manager,
          assignments: empty,
          correspondenceBound: true,
          managerLeaseDescriptor: lease.descriptor,
        }),
        true,
      );
      assert.equal(
        peerDeliveryEligibleSync({
          record,
          recipient: manager,
          assignments: empty,
          correspondenceBound: false,
          managerLeaseDescriptor: lease.descriptor,
        }),
        false,
      );
      // Wrong self-lease descriptor fails the present Manager endpoint.
      assert.equal(
        peerDeliveryEligibleSync({
          record,
          recipient: manager,
          sender: lead,
          assignments: empty,
          correspondenceBound: true,
          managerLeaseDescriptor: { ...lease.descriptor, leaseId: id() },
        }),
        false,
      );
      // Offline local Lead sender: retained source plus assignment snapshot.
      const localRecord = {
        ...record,
        peerSource: {
          role: "lead" as const,
          socket: lead.socket,
          group: null,
          managed: false,
        },
      };
      assert.equal(
        peerDeliveryEligibleSync({
          record: localRecord,
          recipient: manager,
          assignments: empty,
          correspondenceBound: false,
          managerLeaseDescriptor: lease.descriptor,
        }),
        true,
      );
      assert.equal(
        peerDeliveryEligibleSync({
          record: localRecord,
          recipient: manager,
          assignments: new Map([[lead.piSessionId, [{} as GlobalProjectAssignment]]]),
          correspondenceBound: false,
          managerLeaseDescriptor: lease.descriptor,
        }),
        false,
      );
      // Same-role deliveries pass here; structural checks remain callers'.
      assert.equal(
        peerDeliveryEligibleSync({
          record: { ...record, recipientRole: "lead" as const, toSessionId: lead.piSessionId },
          recipient: lead,
          assignments: empty,
          correspondenceBound: false,
        }),
        true,
      );
    } finally {
      lease.release();
    }
  } finally {
    for (const release of releases) release();
  }
});
