import assert from "node:assert/strict";
import childProcess, { type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateConfig } from "./config.ts";
import { herdsmanConfigPath, herdsmanDataRoot } from "./storage.ts";
import {
  listRemotePeerOutbounds,
  listSavedPeerMachines,
  PEER_TRANSPORT_FRAME_LIMIT_BYTES,
  PeerFederationDisabledError,
  readRemotePeerOutbound,
  parsePeerSshTarget,
  peerRecoveryRequest,
  persistRemotePeerOutbound,
  peerPayloadDigest as transportPayloadDigest,
  removeRemotePeerOutbound,
  resolveRemotePeerOutboundRetry,
  tryClaimRemotePeerOutbound,
  runPeerEndpoint,
  tryPollPeerReplies,
} from "./peer-transport.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  acknowledgePeerReply,
  assertPeerDataRoot,
  createPeerCorrespondence,
  preparePeerCorrespondence,
  storePeerCorrespondence,
  listPeerCorrespondences,
  pollPeerReplies,
  peerPayloadDigest,
  queuePeerReply,
  resolvePeerResultBindings,
  removePeerCorrespondence,
  updatePeerRecipientGeneration,
} from "./peer-correspondence.ts";

test("saved SSH targets preserve URI ports and SSH config aliases", () => {
  assert.deepEqual(parsePeerSshTarget("ssh://buildbox:2222"), {
    host: "buildbox",
    port: "2222",
  });
  assert.deepEqual(parsePeerSshTarget("ssh://user@buildbox:2222"), {
    host: "user@buildbox",
    port: "2222",
  });
  assert.deepEqual(parsePeerSshTarget("herdsman@buildbox"), {
    host: "herdsman@buildbox",
  });
  assert.deepEqual(parsePeerSshTarget("buildbox"), { host: "buildbox" });
});

test("remote peer outbox survives until acknowledged delivery", () => {
  const id = randomUUID();
  const outbound = {
    id,
    machine: {
      id: "test-machine",
      label: "test-machine",
      target: "ssh://test-machine:2222",
      reachable: true,
    },
    dataRoot: "/test/agent/pi-herdsman",
    session: randomUUID(),
    claimId: randomUUID(),
    recipientSession: randomUUID(),
    digest: "a".repeat(64),
    envelope: JSON.stringify({ record: { id } }),
  };
  persistRemotePeerOutbound(outbound);
  const claim = tryClaimRemotePeerOutbound(id);
  assert.ok(claim);
  assert.equal(tryClaimRemotePeerOutbound(id), undefined);
  claim();
  assert.deepEqual(
    listRemotePeerOutbounds().find((item) => item.id === id),
    outbound,
  );
  assert.deepEqual(readRemotePeerOutbound(id), outbound);
  assert.equal(readRemotePeerOutbound("not-a-uuid"), undefined);

  const directory = join(herdsmanDataRoot(), "runtime", "peers-v2", "remote-outbound");
  const symlinkId = randomUUID();
  const oversizedId = randomUUID();
  const recordPath = join(directory, `${id}.json`);
  const symlinkPath = join(directory, `${symlinkId}.json`);
  const oversizedPath = join(directory, `${oversizedId}.json`);
  symlinkSync(recordPath, symlinkPath);
  writeFileSync(oversizedPath, " ".repeat(12 * 1024 * 1024 + 1));
  try {
    assert.equal(readRemotePeerOutbound(symlinkId), undefined);
    assert.equal(readRemotePeerOutbound(oversizedId), undefined);
  } finally {
    unlinkSync(symlinkPath);
    unlinkSync(oversizedPath);
  }

  updateConfig("peerFederationEnabled", false);
  try {
    assert.throws(
      () => persistRemotePeerOutbound({ ...outbound, id: randomUUID() }),
      PeerFederationDisabledError,
    );
    assert.deepEqual(listRemotePeerOutbounds(), [outbound]);
  } finally {
    unlinkSync(herdsmanConfigPath());
  }

  removeRemotePeerOutbound(id);
  assert.equal(readRemotePeerOutbound(id), undefined);
  assert.equal(
    listRemotePeerOutbounds().some((item) => item.id === id),
    false,
  );
});

test("an authorized outbound commit completes both writes if federation changes after correspondence storage", (t) => {
  const id = randomUUID();
  const correspondence = preparePeerCorrespondence({
    originSession: randomUUID(),
    originGeneration: randomUUID(),
    recipientSession: randomUUID(),
    recipientGeneration: randomUUID(),
    acceptanceId: id,
  });
  t.after(() => {
    updateConfig("peerFederationEnabled", undefined);
    removeRemotePeerOutbound(id);
    removePeerCorrespondence(correspondence.id);
  });
  const outbound = {
    id,
    machine: {
      id: "test-machine",
      label: "test-machine",
      target: "ssh://test-machine:2222",
      reachable: true,
    },
    dataRoot: "/test/agent/pi-herdsman",
    session: correspondence.originSession,
    claimId: correspondence.originGeneration,
    recipientSession: correspondence.recipientSession,
    digest: "a".repeat(64),
    envelope: JSON.stringify({ record: { id }, correspondence }),
  };

  persistRemotePeerOutbound(outbound, () => {
    storePeerCorrespondence(correspondence);
    updateConfig("peerFederationEnabled", false);
  });
  assert.deepEqual(readRemotePeerOutbound(id), outbound);
  assert.deepEqual(
    listPeerCorrespondences().find((item) => item.id === correspondence.id),
    correspondence,
  );
  assert.throws(
    () => persistRemotePeerOutbound({ ...outbound, id: randomUUID() }),
    PeerFederationDisabledError,
  );
});

test("targeted outbound read does not initialize its directory", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "herdsman-peer-outbound-read-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    assert.equal(readRemotePeerOutbound(randomUUID()), undefined);
    assert.equal(
      existsSync(join(agentDir, "pi-herdsman", "runtime", "peers-v2", "remote-outbound")),
      false,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("queued transfer retries only after definitive absence and exact-session generation proof", () => {
  const id = randomUUID();
  const origin = randomUUID();
  const recipient = randomUUID();
  const oldGeneration = randomUUID();
  const newGeneration = randomUUID();
  const record = {
    id,
    fromSessionId: origin,
    toSessionId: recipient,
    peerSource: { role: "manager" },
  };
  const attachments: unknown[] = [];
  const digest = transportPayloadDigest({ record, attachments });
  const outbound = {
    id,
    machine: {
      id: "test-machine",
      label: "test-machine",
      target: "test-machine",
      reachable: true,
    },
    dataRoot: "/test/root",
    session: origin,
    claimId: randomUUID(),
    recipientSession: recipient,
    digest,
    envelope: JSON.stringify({
      record,
      recipientClaimId: oldGeneration,
      attachments,
      correspondence: {
        originSession: origin,
        recipientSession: recipient,
        recipientGeneration: oldGeneration,
      },
    }),
  };
  const snapshot = {
    dataRoot: outbound.dataRoot,
    peers: [{ role: "manager", piSessionId: recipient, claim: { id: newGeneration } }],
  };
  const absent = { dataRoot: outbound.dataRoot, id, digest, status: "absent" };
  const retry = resolveRemotePeerOutboundRetry(outbound, absent, snapshot);
  assert.equal(retry.kind, "retry");
  if (retry.kind !== "retry") return;
  const updated = JSON.parse(retry.envelope);
  assert.equal(updated.record.id, id);
  assert.equal(updated.recipientClaimId, newGeneration);
  assert.equal(updated.correspondence.recipientGeneration, newGeneration);
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, { ...absent, status: "accepted" }, snapshot),
    { kind: "accepted" },
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, absent, {
      ...snapshot,
      peers: [
        {
          role: "manager",
          piSessionId: randomUUID(),
          claim: { id: newGeneration },
        },
      ],
    }),
    { kind: "pending" },
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, { ...absent, status: "pending" }, snapshot),
    { kind: "pending" },
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, { ...absent, digest: "f".repeat(64) }, snapshot),
    { kind: "pending" },
  );
});

test("ordinary Lead retry requires complete snapshot and exact ordinary Lead role", () => {
  const id = randomUUID();
  const origin = randomUUID();
  const recipient = randomUUID();
  const generation = randomUUID();
  const record = {
    id,
    fromSessionId: origin,
    toSessionId: recipient,
    peerSource: { role: "lead", remoteOrdinary: true },
  };
  const attachments: unknown[] = [];
  const digest = transportPayloadDigest({ record, attachments });
  const outbound = {
    id,
    machine: { id: "m", label: "m", target: "m", reachable: true },
    dataRoot: "/test/root",
    session: origin,
    claimId: randomUUID(),
    recipientSession: recipient,
    digest,
    envelope: JSON.stringify({
      record,
      recipientClaimId: generation,
      attachments,
      correspondence: {
        role: "lead",
        originSession: origin,
        recipientSession: recipient,
        recipientGeneration: generation,
      },
    }),
  };
  const status = { dataRoot: outbound.dataRoot, id, digest, status: "absent" };
  const peer = {
    role: "lead",
    sessionKind: "ordinary" as const,
    piSessionId: recipient,
    claim: { id: generation },
  };
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, status, {
      dataRoot: outbound.dataRoot,
      peers: [peer],
    }),
    { kind: "pending" },
  );
  assert.equal(
    resolveRemotePeerOutboundRetry(outbound, status, {
      dataRoot: outbound.dataRoot,
      ordinaryLeadsComplete: true,
      peers: [peer],
    }).kind,
    "retry",
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(outbound, status, {
      dataRoot: outbound.dataRoot,
      ordinaryLeadsComplete: true,
      peers: [{ ...peer, sessionKind: "managed" }],
    }),
    { kind: "pending" },
  );
});

test("mixed-role retries bind origin and recipient roles separately", () => {
  const outboundFor = (
    recordExtra: Record<string, unknown>,
    correspondenceExtra: Record<string, unknown>,
    origin: string,
    recipient: string,
    recipientGeneration: string,
  ) => {
    const messageId = randomUUID();
    const record = { id: messageId, fromSessionId: origin, toSessionId: recipient, ...recordExtra };
    const correspondence = {
      originSession: origin,
      recipientSession: recipient,
      recipientGeneration,
      ...correspondenceExtra,
    };
    return {
      id: messageId,
      machine: { id: "m", label: "m", target: "m", reachable: true },
      dataRoot: "/test/root",
      session: origin,
      claimId: randomUUID(),
      recipientSession: recipient,
      digest: transportPayloadDigest({ record, attachments: [] }),
      envelope: JSON.stringify({
        record,
        recipientClaimId: recipientGeneration,
        attachments: [],
        correspondence,
      }),
    };
  };
  const absentFor = (o: { id: string; dataRoot: string; digest: string }) => ({
    dataRoot: o.dataRoot,
    id: o.id,
    digest: o.digest,
    status: "absent",
  });
  // Manager origin -> ordinary Lead recipient requires a complete ordinary-Lead snapshot.
  const managerOrigin = randomUUID();
  const leadRecipient = randomUUID();
  const leadGeneration = randomUUID();
  const managerToLead = outboundFor(
    { peerSource: { role: "manager" }, recipientRole: "lead" },
    { originRole: "manager", recipientRole: "lead" },
    managerOrigin,
    leadRecipient,
    leadGeneration,
  );
  const leadPeer = {
    role: "lead",
    sessionKind: "ordinary" as const,
    piSessionId: leadRecipient,
    claim: { id: leadGeneration },
    independentLead: true,
  };
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(managerToLead as never, absentFor(managerToLead), {
      dataRoot: "/test/root",
      peers: [leadPeer],
    }),
    { kind: "pending" },
  );
  const leadRetry = resolveRemotePeerOutboundRetry(
    managerToLead as never,
    absentFor(managerToLead),
    { dataRoot: "/test/root", ordinaryLeadsComplete: true, peers: [leadPeer] },
  );
  assert.equal(leadRetry.kind, "retry");
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(managerToLead as never, absentFor(managerToLead), {
      dataRoot: "/test/root",
      ordinaryLeadsComplete: true,
      peers: [{ ...leadPeer, independentLead: undefined }],
    }),
    { kind: "pending" },
  );
  if (leadRetry.kind === "retry") {
    const updated = JSON.parse(leadRetry.envelope);
    assert.equal(updated.correspondence.originRole, "manager");
    assert.equal(updated.correspondence.recipientRole, "lead");
    assert.equal(updated.record.recipientRole, "lead");
  }
  // Same session with the wrong recipient role never retries.
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(managerToLead as never, absentFor(managerToLead), {
      dataRoot: "/test/root",
      ordinaryLeadsComplete: true,
      peers: [{ ...leadPeer, role: "manager" }],
    }),
    { kind: "pending" },
  );
  // Lead origin (remote ordinary) -> Manager recipient needs no Lead snapshot.
  const leadOrigin = randomUUID();
  const managerRecipient = randomUUID();
  const managerGeneration = randomUUID();
  const leadToManager = outboundFor(
    { peerSource: { role: "lead", remoteOrdinary: true }, recipientRole: "manager" },
    { originRole: "lead", recipientRole: "manager" },
    leadOrigin,
    managerRecipient,
    managerGeneration,
  );
  const managerPeer = {
    role: "manager",
    piSessionId: managerRecipient,
    claim: { id: managerGeneration },
    activeManager: true,
  };
  assert.equal(
    resolveRemotePeerOutboundRetry(leadToManager as never, absentFor(leadToManager), {
      dataRoot: "/test/root",
      peers: [managerPeer],
    }).kind,
    "retry",
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(leadToManager as never, absentFor(leadToManager), {
      dataRoot: "/test/root",
      peers: [{ ...managerPeer, activeManager: undefined }],
    }),
    { kind: "pending" },
  );
  assert.deepEqual(
    resolveRemotePeerOutboundRetry(leadToManager as never, absentFor(leadToManager), {
      dataRoot: "/test/root",
      peers: [{ ...managerPeer, role: "lead", sessionKind: "ordinary" }],
    }),
    { kind: "pending" },
  );
  // Record/correspondence binding disagreement, partial bindings, and a
  // conflicting legacy role all stay pending even for the exact recipient.
  for (const [recordExtra, correspondenceExtra] of [
    [
      { peerSource: { role: "manager" }, recipientRole: "lead" },
      { originRole: "manager", recipientRole: "manager" },
    ],
    [{ peerSource: { role: "manager" } }, { originRole: "manager", recipientRole: "lead" }],
    [{ peerSource: { role: "manager" }, recipientRole: "lead" }, { originRole: "manager" }],
    [
      { peerSource: { role: "manager" }, recipientRole: "lead" },
      { originRole: "manager", recipientRole: "lead", role: "manager" },
    ],
  ] as const) {
    const outbound = outboundFor(
      recordExtra as Record<string, unknown>,
      correspondenceExtra as Record<string, unknown>,
      managerOrigin,
      leadRecipient,
      leadGeneration,
    );
    assert.deepEqual(
      resolveRemotePeerOutboundRetry(outbound as never, absentFor(outbound), {
        dataRoot: "/test/root",
        ordinaryLeadsComplete: true,
        peers: [leadPeer],
      }),
      { kind: "pending" },
    );
  }
});
test("remote transport reads live policy and distinguishes bridge denial from SSH errors", async (t) => {
  if (process.platform === "win32") return t.skip("uses a POSIX fake ssh executable");
  const directory = mkdtempSync(join(tmpdir(), "herdsman-peer-policy-"));
  const invoked = join(directory, "invoked");
  const oldPath = process.env.PATH;
  process.env.PATH = `${directory}:${oldPath ?? ""}`;
  try {
    writeFileSync(
      join(directory, "ssh"),
      "#!/bin/sh\ntouch " +
        JSON.stringify(invoked) +
        "\ncat >/dev/null\nprintf '%s\\n' 'Peer federation is disabled' >&2\nexit 1\n",
      { mode: 0o700 },
    );
    const machine = {
      id: "fixture",
      label: "fixture",
      target: "fixture",
      reachable: true,
    };
    updateConfig("peerFederationEnabled", false);
    await assert.rejects(listSavedPeerMachines(), PeerFederationDisabledError);
    for (const action of [
      "probe",
      "accept",
      "status",
      "poll",
      "ack",
      "finalize",
      "recover",
      "recover-recipient",
    ] as const) {
      await assert.rejects(runPeerEndpoint(machine, action), PeerFederationDisabledError);
    }
    assert.equal(existsSync(invoked), false);
    updateConfig("peerFederationEnabled", true);
    await assert.rejects(
      tryPollPeerReplies(() => runPeerEndpoint(machine, "poll", "{}")),
      PeerFederationDisabledError,
    );
    assert.equal(existsSync(invoked), true);
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(herdsmanConfigPath(), { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

test("peer transport preserves split UTF-8 and enforces the combined raw-byte limit", async (t) => {
  const machine = { id: "fixture", label: "fixture", target: "fixture", reachable: true };
  const kills: NodeJS.Signals[] = [];
  let child: ChildProcessWithoutNullStreams;
  const start = () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: (signal: NodeJS.Signals) => {
        kills.push(signal);
        return true;
      },
    });
    child = fakeChild as unknown as ChildProcessWithoutNullStreams;
    return { child: fakeChild, output: runPeerEndpoint(machine, "probe") };
  };

  t.mock.method(childProcess, "spawn", () => child);
  syncBuiltinESMExports();
  try {
    updateConfig("peerFederationEnabled", true);
    const bytes = Buffer.from("€", "utf8");
    const first = bytes.subarray(0, 1);
    const rest = bytes.subarray(1);
    const padding = Buffer.alloc(PEER_TRANSPORT_FRAME_LIMIT_BYTES - bytes.length, "a");
    bytes.copy(padding); // Keep the byte total fixed while reducing the character count.

    const success = start();
    success.child.stdout.emit("data", first);
    success.child.stderr.emit("data", padding);
    success.child.stdout.emit("data", rest);
    success.child.emit("close", 0);
    assert.equal(await success.output, "€");
    assert.deepEqual(kills, []);

    const failure = start();
    const failed = assert.rejects(failure.output, { message: "€", exitCode: 7 });
    failure.child.stderr.emit("data", first);
    failure.child.stdout.emit("data", first);
    failure.child.stderr.emit("data", rest);
    failure.child.emit("close", 7);
    await failed;

    const overflow = start();
    const rejected = assert.rejects(overflow.output, /Peer transport output exceeds byte limit/);
    overflow.child.stdout.emit("data", bytes);
    overflow.child.stderr.emit("data", padding);
    overflow.child.stderr.emit("data", first);
    assert.deepEqual(kills, ["SIGKILL"]);
    overflow.child.stdout.emit("data", rest);
    overflow.child.emit("close", 0);
    await rejected;
    assert.deepEqual(kills, ["SIGKILL"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    updateConfig("peerFederationEnabled", undefined);
  }
});

test("SSH stdin EPIPE rejects the transport without an uncaught process error", async (t) => {
  if (process.platform === "win32") return t.skip("uses a POSIX fake ssh executable");
  const directory = mkdtempSync(join(tmpdir(), "herdsman-peer-ePIPE-"));
  const ssh = join(directory, "ssh");
  writeFileSync(ssh, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  chmodSync(ssh, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = `${directory}:${oldPath ?? ""}`;
  try {
    await assert.rejects(
      runPeerEndpoint(
        { id: "fixture", label: "fixture", target: "fixture", reachable: true },
        "accept",
        "x".repeat(4 * 1024 * 1024),
      ),
    );
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("saved SSH targets reject URI paths and option-shaped aliases", () => {
  for (const target of [
    "ssh://buildbox/path",
    "ssh://buildbox?option=value",
    "ssh://buildbox#fragment",
    "ssh://user%20name@buildbox",
    "ssh://-oProxyCommand=evil@buildbox",
    "ssh://%2DoProxyCommand%3Devil@buildbox",
    "-oProxyCommand=evil",
    "buildbox with args",
  ])
    assert.throws(() => parsePeerSshTarget(target), /Unsupported saved SSH target/);
});

test("peer recovery carries the verified endpoint root and rejects mismatches", () => {
  const expectedDataRoot = "/test/agent/pi-herdsman";
  const request = JSON.parse(
    peerRecoveryRequest(
      {
        id: randomUUID(),
        capability: "a".repeat(64),
        originSession: randomUUID(),
        originGeneration: randomUUID(),
        previousOriginGeneration: randomUUID(),
        recipientSession: randomUUID(),
        recipientGeneration: randomUUID(),
      },
      expectedDataRoot,
    ),
  );
  assert.equal(request.expectedDataRoot, expectedDataRoot);
  assert.doesNotThrow(() => assertPeerDataRoot(expectedDataRoot, request.expectedDataRoot));
  assert.throws(() => assertPeerDataRoot("/different/root", request.expectedDataRoot), /data root/);
});

test("failed reply polls retain correspondence for a later exactly-once reply", async () => {
  const c = createPeerCorrespondence({
    originSession: randomUUID(),
    originGeneration: randomUUID(),
    recipientSession: randomUUID(),
    recipientGeneration: randomUUID(),
    acceptanceId: randomUUID(),
  });
  const actions: string[] = [];
  assert.equal(
    await tryPollPeerReplies(async () => {
      actions.push("poll");
      throw new Error("transient endpoint failure");
    }),
    undefined,
  );
  assert.deepEqual(actions, ["poll"]);
  assert.equal(listPeerCorrespondences().find((item) => item.id === c.id)?.finalized, undefined);

  const replyId = randomUUID();
  assert.equal(queuePeerReply(c, replyId, "reply after the outage"), "queued");
  const laterPoll = await tryPollPeerReplies(async () => {
    actions.push("poll");
    return JSON.stringify(
      pollPeerReplies(
        c.id,
        c.capability,
        c.originSession,
        c.originGeneration,
        c.recipientSession,
        c.recipientGeneration,
      ),
    );
  });
  const replies = JSON.parse(laterPoll!) as Array<{ id: string; text: string }>;
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.id, replyId);
  assert.equal(replies[0]?.text, "reply after the outage");
  actions.push("ack");
  acknowledgePeerReply(
    c.id,
    c.capability,
    replyId,
    c.originSession,
    c.originGeneration,
    c.recipientSession,
    c.recipientGeneration,
  );
  assert.deepEqual(
    pollPeerReplies(
      c.id,
      c.capability,
      c.originSession,
      c.originGeneration,
      c.recipientSession,
      c.recipientGeneration,
    ),
    [],
  );
  assert.deepEqual(actions, ["poll", "poll", "ack"]);
  removePeerCorrespondence(c.id);
});

test("one Manager-pair route supports multiple requests and progress/final replies", () => {
  const originSession = randomUUID();
  const recipientSession = randomUUID();
  const c = createPeerCorrespondence({
    originSession,
    originGeneration: randomUUID(),
    recipientSession,
    recipientGeneration: randomUUID(),
    acceptanceId: randomUUID(),
  });
  const secondRequestId = randomUUID();
  assert.notEqual(c.acceptanceId, secondRequestId);
  const progressId = randomUUID();
  const completionId = randomUUID();
  assert.equal(queuePeerReply(c, progressId, "progress"), "queued");
  acknowledgePeerReply(
    c.id,
    c.capability,
    progressId,
    c.originSession,
    c.originGeneration,
    c.recipientSession,
    c.recipientGeneration,
  );
  assert.equal(
    queuePeerReply(
      listPeerCorrespondences().find((item) => item.id === c.id)!,
      completionId,
      "complete",
    ),
    "queued",
  );
  assert.deepEqual(
    pollPeerReplies(
      c.id,
      c.capability,
      c.originSession,
      c.originGeneration,
      c.recipientSession,
      c.recipientGeneration,
    ).map((reply) => reply.id),
    [completionId],
  );
  assert.equal(listPeerCorrespondences().find((item) => item.id === c.id)?.finalized, undefined);
  removePeerCorrespondence(c.id);
});

test("replies retain portable attachments and semantic result bindings", () => {
  const c = createPeerCorrespondence({
    originSession: randomUUID(),
    originGeneration: randomUUID(),
    recipientSession: randomUUID(),
    recipientGeneration: randomUUID(),
    acceptanceId: randomUUID(),
  });
  const text = "reply body with a marker";
  const fileText = "portable reply artifact";
  const evidence = {
    attachments: [
      {
        name: "result:researcher#1",
        ref: "result:researcher#1",
        marker: "pi-herdsman-peer-test-marker",
        text: fileText,
        sha256: createHash("sha256").update(fileText).digest("hex"),
      },
    ],
    resultBindings: [
      {
        ref: "result:researcher#1",
        canonicalRef: `result:${randomUUID()}`,
      },
    ],
  };
  const replyId = randomUUID();
  assert.equal(queuePeerReply(c, replyId, text, evidence), "queued");
  const [reply] = pollPeerReplies(
    c.id,
    c.capability,
    c.originSession,
    c.originGeneration,
    c.recipientSession,
    c.recipientGeneration,
  );
  assert.equal(reply?.text, text);
  assert.deepEqual(reply?.attachments, evidence.attachments);
  assert.deepEqual(reply?.resultBindings, evidence.resultBindings);
  assert.equal(reply?.digest, peerPayloadDigest({ text, ...evidence }));
  removePeerCorrespondence(c.id);
});

test("recipient generation recovers only for the exact same session and route", () => {
  const recipientSession = randomUUID();
  const oldGeneration = randomUUID();
  const nextGeneration = randomUUID();
  const c = createPeerCorrespondence({
    originSession: randomUUID(),
    originGeneration: randomUUID(),
    recipientSession,
    recipientGeneration: oldGeneration,
    acceptanceId: randomUUID(),
  });
  updatePeerRecipientGeneration(
    c.id,
    c.capability,
    recipientSession,
    oldGeneration,
    nextGeneration,
  );
  assert.equal(
    listPeerCorrespondences().find((item) => item.id === c.id)?.recipientGeneration,
    nextGeneration,
  );
  assert.throws(
    () =>
      updatePeerRecipientGeneration(c.id, c.capability, randomUUID(), nextGeneration, randomUUID()),
    /recipient recovery rejected/,
  );
  removePeerCorrespondence(c.id);
});

test("semantic collisions retain a canonical fallback instead of importing a misbinding", () => {
  const conflicting = {
    ref: "result:researcher#1",
    canonicalRef: `result:${randomUUID()}`,
  };
  const unambiguous = {
    ref: "result:researcher#2",
    canonicalRef: `result:${randomUUID()}`,
  };
  const resolution = resolvePeerResultBindings(
    [conflicting, unambiguous],
    (ref) => new Set(ref === conflicting.ref ? [`result:${randomUUID()}`] : []),
  );
  assert.deepEqual(resolution.bindings, [unambiguous]);
  assert.deepEqual(resolution.conflicts, [conflicting]);
  assert.match(conflicting.canonicalRef, /^result:[0-9a-f-]{36}$/u);
});
