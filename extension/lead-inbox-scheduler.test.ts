import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createLeadInboxRuntime, createLeadRoleTransitions } from "./lead-runtime.ts";
import { requireCompatibleBuild, sameRuntimeBuild } from "./compatibility.ts";
import {
  chiefLeaseIsHeld,
  claimChiefLease,
  claimManagerLease,
  drainCoordinationInbox,
  listChiefMessagePaths,
  peerLeadLockPath,
  peerRuntime,
  readChiefDescriptor,
  readChiefMessage,
  scopedPeerWorkspace,
  supervisionRuntime,
  writeChiefMessage,
  writeLeadCoordinationState,
  writePeerLeadRecord,
  type CoordinatorPresence,
} from "./supervision.ts";
import { acquireProcessLock } from "./lock.ts";
import { storePeerCorrespondence } from "./peer-correspondence.ts";
import { updateConfig } from "./config.ts";
import { fakeContext, HERDSMAN_BUILD } from "./support.ts";

test("managed peer inbox cleanup removes messages only for a verified scope mismatch", async () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const socket = join(mkdtempSync(join(tmpdir(), "lead-inbox-cleanup-")), "sock");
  process.env.HERDR_SOCKET_PATH = socket;
  const entries: SessionEntry[] = [
    {
      type: "custom",
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-herdsman-session-kind",
      data: {
        version: 1,
        sessionId: "lead-session",
        kind: "managed",
        repoKey: "assigned-repo",
        branch: "feature",
      },
    },
  ];
  const context = fakeContext(entries);
  context.sessionManager.getSessionId = () => "lead-session";
  const peerInboxRuntime = supervisionRuntime(socket);
  const record = {
    version: 2 as const,
    build: { version: "0.18.0", sha256: "a".repeat(64) },
    id: randomUUID(),
    leaseId: randomUUID(),
    kind: "peer_message" as const,
    fromSessionId: "sender",
    toSessionId: "lead-session",
    leadSessionId: "lead-session",
    text: "stale",
    peerSource: {
      role: "lead" as const,
      socket,
      group: { repoKey: "assigned-repo", primaryWorkspaceId: "workspace" },
      managed: true,
    },
    createdAt: 1,
  };
  let currentScope: any = {
    repoKey: "current-repo",
    repoName: "current",
    primaryWorkspaceId: "workspace",
    workspaceIds: ["workspace"],
  };
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    peerRuntime: () => peerInboxRuntime,
    listChiefMessagePaths,
    currentWorktreeScope: async (_ctx: unknown) => currentScope,
  } as any);

  try {
    writeChiefMessage(record, peerInboxRuntime);
    await runtime.cleanupManagedPeerInbox(context);
    assert.deepEqual(listChiefMessagePaths(peerInboxRuntime, "lead-session"), []);

    for (const scope of [
      {
        repoKey: "assigned-repo",
        repoName: "assigned",
        primaryWorkspaceId: "workspace",
        workspaceIds: ["workspace"],
      },
      undefined,
    ]) {
      const retained = { ...record, id: randomUUID() };
      writeChiefMessage(retained, peerInboxRuntime);
      currentScope = scope;
      await runtime.cleanupManagedPeerInbox(context);
      assert.equal(
        listChiefMessagePaths(peerInboxRuntime, "lead-session").some(
          (path) => readChiefMessage(path).id === retained.id,
        ),
        true,
      );
    }
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

test("scheduled peer inbox drains independently of lazy presence diagnostics", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-scheduler-test-socket";

  try {
    for (const { enabled, exhausted, valid } of [
      { enabled: false, exhausted: false, valid: false },
      { enabled: true, exhausted: true, valid: true },
      { enabled: true, exhausted: false, valid: false },
      { enabled: true, exhausted: false, valid: true },
    ]) {
      let peerDrains = 0;
      let presenceChecks = 0;
      let candidateScans = 0;
      const emitted = new Map<string, Record<string, unknown>>();
      const managerDiagnosticEnabled = (event: string) =>
        enabled &&
        !exhausted &&
        !emitted.has(event) &&
        (event === "inbox_peer_presence" || event === "inbox_candidates");
      const peerRuntime = {};
      const context = fakeContext();
      const runtime = createLeadInboxRuntime({
        leadRuntime: {
          chiefMode: "inactive",
          sessionGeneration: 0,
          chiefModeGeneration: 0,
        },
        activeRole: () => "lead",
        controllerScope: { kind: "root" },
        supervisionRuntime: () => ({}),
        peerRuntime: () => peerRuntime,
        pi: {},
        managerDiagnostic: (event: string, details: Record<string, unknown>) => {
          if (managerDiagnosticEnabled(event)) emitted.set(event, details);
        },
        managerDiagnosticEnabled,
        listChiefMessagePaths: () => {
          candidateScans++;
          return [];
        },
        drainCoordinationInbox: async (options: { runtime: unknown }) => {
          if (options.runtime === peerRuntime) peerDrains++;
          return 0;
        },
        currentPeerPresenceValid: async () => {
          presenceChecks++;
          return valid;
        },
        drainProjectMessages: async () => 0,
      } as any);

      try {
        runtime.beginSession();
        runtime.start(context as any);
        await flush();
        const expectedChecks = enabled && !exhausted ? 1 : 0;
        assert.equal(peerDrains, 1);
        assert.equal(presenceChecks, expectedChecks);
        assert.equal(candidateScans, expectedChecks);
        assert.deepEqual(
          emitted.get("inbox_peer_presence"),
          expectedChecks ? { reason: valid ? "pass" : "missing" } : undefined,
        );
        t.mock.timers.tick(500);
        await flush();
        assert.equal(peerDrains, 2);
        assert.equal(presenceChecks, expectedChecks);
        assert.equal(candidateScans, expectedChecks);
      } finally {
        runtime.beginShutdown();
        runtime.shutdown();
      }
    }
  } finally {
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Manager departure invalidates an inbox drain paused in final authorization", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lead-inbox-role-switch-"));
  const socket = join(directory, "sock");
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = socket;
  const storage = supervisionRuntime(socket);
  const context = fakeContext();
  const sessionId = context.sessionManager.getSessionId();
  const build = { version: "0.57.0", sha256: "a".repeat(64) };
  const authority = { piSessionId: randomUUID(), leaseId: randomUUID(), build };
  const parked = deferred<void>();
  const resume = deferred<void>();
  const state = {
    chiefMode: "inactive",
    roleSuspended: false,
    sessionGeneration: 0,
    chiefModeGeneration: 0,
    managerModeGeneration: 1,
  };
  let role = "manager";
  let authorityChecks = 0;
  const effects: string[] = [];
  const runtime = createLeadInboxRuntime({
    leadRuntime: state,
    leadInstanceId: () => "same-instance",
    activeRole: () => role,
    controllerScope: { kind: "root" },
    supervisionRuntime: () => storage,
    peerRuntime: () => supervisionRuntime(join(directory, "peer.sock")),
    pi: { getSessionName: () => undefined, sendMessage: () => effects.push("submit") },
    HERDSMAN_BUILD: build,
    sameRuntimeBuild: () => true,
    coordinationHealthy: () => true,
    assertCurrentLeadCoordination: () => {},
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths,
    drainCoordinationInbox,
    currentChiefAuthority: async () => {
      if (++authorityChecks === 3) {
        parked.resolve();
        await resume.promise;
      }
      return authority;
    },
    currentPeerPresenceValid: async () => true,
    drainProjectMessages: async () => 0,
    importResultBindings: () => effects.push("import"),
  } as any);
  t.after(() => {
    resume.resolve();
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    rmSync(directory, { recursive: true, force: true });
  });

  runtime.beginSession();
  runtime.start(context);
  await flush();
  const record = {
    version: 2 as const,
    build,
    id: randomUUID(),
    leaseId: authority.leaseId,
    kind: "chief_message" as const,
    fromSessionId: authority.piSessionId,
    toSessionId: sessionId,
    leadSessionId: sessionId,
    text: "For the current Manager",
    createdAt: Date.now(),
  };
  writeChiefMessage(record, storage);
  const draining = runtime.drainBoundary(context, "turn", { count: 0, bytes: 0 });
  await Promise.race([
    parked.promise,
    draining.then(() => assert.fail("Drain finished before final authorization")),
  ]);
  // Manager departure changes neither the session identity nor Chief mode.
  state.managerModeGeneration++;
  role = "lead";
  resume.resolve();
  await draining;

  assert.deepEqual(effects, []);
  assert.deepEqual(listChiefMessagePaths(storage, sessionId).map(readChiefMessage), [record]);
});

test("active Manager boundary drains deliver an ordinary message from a different-build Chief exactly once", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lead-inbox-chief-message-"));
  const socket = join(directory, "sock");
  const storage = supervisionRuntime(socket);
  const peerStorage = supervisionRuntime(join(directory, "peer.sock"));
  const entries: SessionEntry[] = [];
  const ctx = fakeContext(entries);
  const sessionId = ctx.sessionManager.getSessionId();
  const chief = claimChiefLease(
    {
      piSessionId: randomUUID(),
      paneId: "chief-pane",
      tabId: "chief-tab",
      workspaceId: "chief-workspace",
      build: { ...HERDSMAN_BUILD, sha256: "b".repeat(64) },
    },
    storage,
  );
  const state = {
    chiefMode: "inactive",
    controllerRole: "manager",
    roleSuspended: false,
    sessionGeneration: 0,
    chiefModeGeneration: 0,
    managerModeGeneration: 1,
    managerLease: { descriptor: { messagingProtocol: 1 } },
  } as any;
  const { currentChiefAuthority } = createLeadRoleTransitions(state, {
    statSync,
    build: HERDSMAN_BUILD,
    requireCompatibleBuild,
    supervisionRuntime: () => storage,
    readChiefDescriptor,
    chiefLeaseIsHeld,
    remoteChiefAgent: async (_ctx: unknown, observed: typeof chief.descriptor) =>
      observed.piSessionId === chief.descriptor.piSessionId &&
      observed.paneId === chief.descriptor.paneId
        ? { pane_id: observed.paneId }
        : undefined,
  } as any);
  const received: string[] = [];
  const runtime = createLeadInboxRuntime({
    leadRuntime: state,
    leadInstanceId: () => "manager-instance",
    activeRole: () => "manager",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => storage,
    peerRuntime: () => peerStorage,
    pi: {
      getSessionName: () => undefined,
      sendMessage: (message: { details: { id: string } }) => {
        received.push(message.details.id);
        entries.push(message as unknown as SessionEntry);
      },
    },
    HERDSMAN_BUILD,
    sameRuntimeBuild,
    coordinationHealthy: () => true,
    assertCurrentLeadCoordination: () => {},
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths,
    drainCoordinationInbox,
    currentChiefAuthority,
    currentPeerPresenceValid: async () => true,
    drainProjectMessages: async () => 0,
    importResultBindings: () => {},
  } as any);
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  t.after(() => {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    chief.release();
    rmSync(directory, { recursive: true, force: true });
  });
  process.env.HERDR_SOCKET_PATH = socket;
  runtime.beginSession();
  runtime.start(ctx);
  await flush();

  const ordinary = {
    version: 2 as const,
    build: chief.descriptor.build,
    messagingProtocol: 1,
    id: randomUUID(),
    leaseId: chief.descriptor.leaseId,
    kind: "chief_message" as const,
    fromSessionId: chief.descriptor.piSessionId,
    toSessionId: sessionId,
    leadSessionId: sessionId,
    text: "Ordinary message for the Manager",
    createdAt: Date.now(),
  };
  const conflicting = { ...ordinary, id: randomUUID(), leaseId: randomUUID() };
  const strict = { ...ordinary, id: randomUUID(), exactBuildRequired: true as const };
  for (const record of [ordinary, conflicting, strict]) writeChiefMessage(record, storage);
  await runtime.drainBoundary(ctx, "turn", { count: 0, bytes: 0 });
  await runtime.drainBoundary(ctx, "turn", { count: 0, bytes: 0 });

  assert.deepEqual(received, [ordinary.id]);
  const pending = listChiefMessagePaths(storage, sessionId).map(readChiefMessage);
  assert.ok(pending.some((record) => record.id === strict.id));
});

test("recipient boundary drains preserve steering eligibility and disable extra triggers", async () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-boundary-drain-test-socket";
  const context = fakeContext();
  let captured: any;
  const peerRuntime = {};
  const phases: string[] = [];
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      roleSuspended: false,
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    leadInstanceId: () => "lead-instance",
    activeRole: () => "manager",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => ({}),
    peerRuntime: () => peerRuntime,
    pi: {},
    coordinationHealthy: () => true,
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async (options: any) => {
      if (options.runtime === peerRuntime) captured = options;
      return 0;
    },
    currentPeerPresenceValid: async () => true,
    drainProjectMessages: async (_ctx: unknown, phase: string) => {
      phases.push(phase);
      return 0;
    },
  } as any);

  try {
    runtime.beginSession();
    runtime.start(context as any);
    await flush();
    await runtime.drainBoundary(context as any, "turn", { count: 0, bytes: 0 });
    assert.equal(captured.forceNonTriggering, true);
    assert.equal(captured.maxDeliveries, 32);
    assert.equal(await captured.deliveryMode({ kind: "chief_message" }), "steer");
    assert.deepEqual(phases, ["idle", "turn"]);
  } finally {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("busy polling preserves safe supervisor and peer boundary delivery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-busy-inbox-test-socket";
  const context = fakeContext();
  context.isIdle = () => false;
  const messages = [
    { id: "first", kind: "chief_message" },
    { id: "second", kind: "chief_message" },
    {
      id: "busy-peer-reply",
      kind: "peer_message",
      peerSource: { role: "manager" },
    },
  ];
  const submissions: { id: string; mode: unknown; triggerTurn: unknown }[] = [];
  const peerRuntime = {};
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      roleSuspended: false,
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    leadInstanceId: () => "manager-instance",
    activeRole: () => "manager",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => ({}),
    peerRuntime: () => peerRuntime,
    pi: {},
    coordinationHealthy: () => true,
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async (options: any) => {
      const candidates =
        options.runtime === peerRuntime
          ? messages.filter((record) => record.kind === "peer_message")
          : messages.filter((record) => record.kind !== "peer_message");
      for (const record of candidates) {
        const mode = await options.deliveryMode(record);
        if (mode)
          submissions.push({
            id: record.id,
            mode,
            triggerTurn: options.forceNonTriggering ? false : true,
          });
      }
      return 0;
    },
    currentPeerPresenceValid: async () => true,
    drainProjectMessages: async () => 0,
  } as any);

  try {
    runtime.beginSession();
    runtime.start(context as any);
    await flush();
    assert.deepEqual(submissions, []);
    t.mock.timers.tick(500);
    await flush();
    assert.deepEqual(submissions, []);

    await runtime.drainBoundary(context as any, "turn", { count: 0, bytes: 0 });
    assert.deepEqual(submissions, [
      { id: "first", mode: "steer", triggerTurn: false },
      { id: "second", mode: "steer", triggerTurn: false },
    ]);
  } finally {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("peer send boundary rejects unavailable local presence", async () => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-peer-send-test-socket";
  const context = fakeContext();
  const peerInboxRuntime = {};
  const sent: unknown[] = [];
  let peerOptions: any;
  let presenceChecks = 0;
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      roleSuspended: false,
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    leadInstanceId: () => "lead-instance",
    activeRole: () => "manager",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => ({}),
    peerRuntime: () => peerInboxRuntime,
    pi: { sendMessage: (message: unknown) => sent.push(message) },
    coordinationHealthy: () => true,
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async (options: any) => {
      if (options.runtime === peerInboxRuntime) peerOptions = options;
      return 0;
    },
    authorizePeerRecord: async () => true,
    livePeerLead: async () => ({ piSessionId: "recipient", role: "manager" }),
    peerContext: async () => ({ role: "manager" }),
    currentPeerPresenceValid: async () => {
      presenceChecks++;
      return false;
    },
    drainProjectMessages: async () => 0,
  } as any);

  try {
    runtime.beginSession();
    runtime.start(context as any);
    await flush();
    assert.ok(peerOptions, "peer inbox options were passed to the drain");
    assert.equal(presenceChecks, 0);
    await assert.rejects(
      peerOptions.sendMessage(
        "queued peer",
        { triggerTurn: false },
        {
          id: "queued-peer",
          kind: "peer_message",
          fromSessionId: "sender",
          toSessionId: "recipient",
          peerSource: { role: "manager" },
        },
      ),
      /Peer presence is unavailable before delivery/,
    );
    assert.equal(presenceChecks, 1);
    assert.deepEqual(sent, []);
  } finally {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("ordinary Lead peer reconciliation starts automatically", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-scheduler-test-socket";

  let attempts = 0;
  const context = fakeContext();
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    activeRole: () => "lead",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => ({}),
    peerRuntime: () => ({}),
    pi: {},
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async () => 0,
    currentPeerPresenceValid: async () => false,
    drainProjectMessages: async () => 0,
    reconcileRemotePeers: () => {
      attempts++;
    },
  } as any);

  try {
    runtime.beginSession();
    runtime.start(context as any);
    await flush();
    t.mock.timers.tick(500);
    await flush();
    assert.equal(attempts, 1, "Lead starts reconciliation without list_peers");
  } finally {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

test("Manager peer reconciliation is automatic, fixed-cadence, and single-flight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = "/unused-scheduler-test-socket";

  let attempts = 0;
  let activeReconciliations = 0;
  let maxActiveReconciliations = 0;
  let abortedReconciliations = 0;
  const diagnostics: unknown[] = [];
  const pending: ReturnType<typeof deferred<unknown>>[] = [];
  const context = fakeContext();
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      sessionGeneration: 0,
      chiefModeGeneration: 0,
    },
    activeRole: () => "manager",
    controllerScope: { kind: "root" },
    supervisionRuntime: () => ({}),
    peerRuntime: () => ({}),
    pi: {},
    managerDiagnostic: (...args: unknown[]) => diagnostics.push(args),
    managerDiagnosticEnabled: () => false,
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async () => 0,
    currentPeerPresenceValid: async () => false,
    drainProjectMessages: async () => 0,
    reconcileRemotePeers: (_ctx: unknown, signal?: AbortSignal) => {
      attempts++;
      if (attempts === 1)
        return Promise.resolve({
          details: {
            remote_diagnostics: [{ machine: "offline-peer", reason: "herdr_not_reachable" }],
          },
        });
      const request = deferred<unknown>();
      pending.push(request);
      activeReconciliations++;
      maxActiveReconciliations = Math.max(maxActiveReconciliations, activeReconciliations);
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (complete: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", abort);
          activeReconciliations--;
          complete();
        };
        const abort = () => {
          abortedReconciliations++;
          finish(() => reject(signal?.reason ?? new Error("aborted")));
        };
        signal?.addEventListener("abort", abort, { once: true });
        request.promise.then(
          (value) => finish(() => resolve(value)),
          (error) => finish(() => reject(error)),
        );
      });
    },
  } as any);

  const start = async () => {
    runtime.start(context as any);
    await flush();
  };
  const tick = async (ms: number) => {
    while (ms > 0) {
      const step = Math.min(ms, 500);
      t.mock.timers.tick(step);
      await flush();
      ms -= step;
    }
  };

  try {
    runtime.beginSession();
    await start();
    await tick(500);
    assert.equal(attempts, 1, "Manager starts reconciliation without list_peers");
    await flush();
    await tick(9_500);
    assert.equal(attempts, 1, "partial unavailable discovery is not a failure backoff");
    await tick(500);
    assert.equal(attempts, 2, "the next attempt follows the fixed 10-second cadence");

    // Keep the second attempt in flight past its nominal deadline. Timer ticks
    // must neither overlap it nor start its successor before completion+10s.
    await tick(20_000);
    assert.equal(attempts, 2, "a long reconciliation remains single-flight");
    const failedAt = Date.now();
    pending[0]!.reject(new Error("temporary SSH failure"));
    await flush();
    assert.ok(
      diagnostics.some((entry) => JSON.stringify(entry).includes("remote_reconciliation")),
      "genuine failures retain their diagnostic",
    );
    await tick(9_500);
    assert.equal(attempts, 2);
    await tick(500);
    assert.equal(attempts, 3, "an exception retries after 10 seconds, not exponential backoff");

    // A slow successful request sets its deadline from settlement, not start.
    await tick(20_000);
    assert.equal(attempts, 3);
    const completedAt = Date.now();
    pending[1]!.resolve({
      details: {
        remote_diagnostics: [{ machine: "still-offline", reason: "herdr_not_reachable" }],
      },
    });
    await flush();
    assert.ok(Date.now() - failedAt >= 20_000);
    await tick(9_999);
    assert.equal(attempts, 3);
    await tick(1);
    assert.equal(attempts, 4, "next attempt starts exactly 10 seconds after completion");
    assert.ok(Date.now() - completedAt >= 10_000);

    // Completing an attempt creates a future deadline. A new session must
    // discard it and poll on its first timer tick.
    await tick(500);
    assert.equal(attempts, 4);
    pending[2]!.resolve({});
    await flush();
    runtime.beginSession();
    await start();
    await tick(500);
    assert.equal(attempts, 5, "a new session ignores the old future deadline");

    // A replacement session aborts the old operation. It must settle before
    // the replacement's first timer tick can start another reconciliation.
    runtime.beginSession();
    await flush();
    assert.equal(abortedReconciliations, 1, "old reconciliation observes abort");
    assert.equal(activeReconciliations, 0, "aborted operation has settled");
    await start();
    await tick(500);
    assert.equal(attempts, 6, "replacement reconciles on its first timer tick");
    assert.equal(maxActiveReconciliations, 1, "external reconciliation stays single-flight");
  } finally {
    runtime.beginShutdown();
    runtime.shutdown();
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
});

// Shared local fixture for the two mixed-role cases below. The caller picks
// the local role (which binds the context session, worktree scope, and the
// Manager lease descriptor) and any correspondence seeded after the Manager
// lease is claimed; each case keeps only its discriminating assertions.
const createMixedPeerFixture = (fixtureOptions: {
  rootPrefix: string;
  lockName: string;
  activeRole: "lead" | "manager";
  leadInstanceId: string;
  afterManagerLease?: (seed: {
    managerId: string;
    leadId: string;
    managerPresence: CoordinatorPresence;
    leadPresence: CoordinatorPresence;
  }) => void;
}) => {
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const root = mkdtempSync(join(tmpdir(), fixtureOptions.rootPrefix));
  const socket = join(root, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.HERDR_SOCKET_PATH = socket;
  const managerRepo = join(root, "manager-repo");
  const leadRepo = join(root, "lead-repo");
  const managerId = randomUUID();
  const leadId = randomUUID();
  const claims: Array<ReturnType<typeof acquireProcessLock>> = [];
  const addPresence = (
    sessionId: string,
    role: "lead" | "manager",
    workspaceId: string,
    group: CoordinatorPresence["group"],
    paneId: string,
  ) => {
    const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
      name: fixtureOptions.lockName,
    });
    claims.push(claim);
    const record: CoordinatorPresence = {
      version: 2,
      build: HERDSMAN_BUILD,
      role,
      instanceId: randomUUID(),
      sessionKind: "ordinary",
      piSessionId: sessionId,
      paneId,
      tabId: `tab-${sessionId.slice(0, 8)}`,
      workspaceId,
      socket,
      group,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writeLeadCoordinationState(supervisionRuntime(socket), {
      version: 1,
      build: HERDSMAN_BUILD,
      role,
      piSessionId: sessionId,
      instanceId: record.instanceId,
      updatedAt: 1,
    });
    writePeerLeadRecord(peerRuntime(), record);
    return record;
  };
  const managerPresence = addPresence(
    managerId,
    "manager",
    "manager-ws",
    { repoKey: managerRepo, primaryWorkspaceId: "manager-ws" },
    "manager-pane",
  );
  const leadPresence = addPresence(
    leadId,
    "lead",
    "lead-ws",
    { repoKey: leadRepo, primaryWorkspaceId: "lead-ws" },
    "lead-pane",
  );
  const managerLease = claimManagerLease(
    {
      build: HERDSMAN_BUILD,
      piSessionId: managerId,
      paneId: "manager-pane",
      tabId: managerPresence.tabId,
      workspaceId: "manager-ws",
      repoKey: managerRepo,
      canonicalRepoKey: managerRepo,
    },
    supervisionRuntime(socket),
  );
  fixtureOptions.afterManagerLease?.({ managerId, leadId, managerPresence, leadPresence });
  let revokingLease: ReturnType<typeof claimManagerLease> | undefined;
  const entries: any[] = [];
  const context = fakeContext(entries);
  context.sessionManager.getSessionId = () =>
    fixtureOptions.activeRole === "lead" ? leadId : managerId;
  const sent: unknown[] = [];
  let peerOptions: any;
  const peerInboxRuntime = peerRuntime();
  const runtime = createLeadInboxRuntime({
    leadRuntime: {
      chiefMode: "inactive",
      roleSuspended: false,
      sessionGeneration: 0,
      chiefModeGeneration: 0,
      managerModeGeneration: 0,
      ...(fixtureOptions.activeRole === "manager"
        ? { managerLease: { descriptor: managerLease.descriptor } }
        : {}),
    },
    leadInstanceId: () => fixtureOptions.leadInstanceId,
    activeRole: () => fixtureOptions.activeRole,
    controllerScope: { kind: "root" },
    supervisionRuntime: () => supervisionRuntime(socket),
    peerRuntime: () => peerInboxRuntime,
    pi: {
      sendMessage: (message: unknown) => sent.push(message),
      appendEntry: (customType: string, data: unknown) =>
        entries.push({ type: "custom", customType, data }),
      getSessionName: () => undefined,
    },
    coordinationHealthy: () => true,
    assertCurrentLeadCoordination: () => {},
    managerDiagnostic: () => {},
    managerDiagnosticEnabled: () => false,
    appendDurableError: () => {},
    listChiefMessagePaths: () => [],
    drainCoordinationInbox: async (options: any) => {
      if (options.runtime === peerInboxRuntime) peerOptions = options;
      return 0;
    },
    authorizePeerRecord: async () => true,
    livePeerLead: async (_ctx: unknown, id: string) =>
      id === leadId ? leadPresence : managerPresence,
    peerContext: async (record: CoordinatorPresence) =>
      record.piSessionId === leadId
        ? {
            role: "lead" as const,
            socket,
            group: leadPresence.group,
            managed: false,
            independentLead: true,
            sessionId: leadId,
            instanceId: leadPresence.instanceId,
            workspaceScope: scopedPeerWorkspace("local:" + socket, "lead-ws"),
          }
        : {
            role: "manager" as const,
            activeManager: true,
            sessionId: managerId,
            instanceId: managerPresence.instanceId,
            workspaceScope: scopedPeerWorkspace("local:" + socket, "manager-ws"),
          },
    currentPeerPresenceValid: async () => true,
    resolvePeerResultBindings: (_ctx: unknown, bindings: unknown[]) => ({
      bindings,
      conflicts: [],
    }),
    describePeerResultConflicts: () => "",
    importResultBindings: () => {},
    currentWorktreeScope: async () =>
      fixtureOptions.activeRole === "lead"
        ? {
            repoKey: leadRepo,
            repoName: "lead",
            primaryWorkspaceId: "lead-ws",
            workspaceIds: ["lead-ws"],
          }
        : {
            repoKey: managerRepo,
            repoName: "manager",
            primaryWorkspaceId: "manager-ws",
            workspaceIds: ["manager-ws"],
          },
    drainProjectMessages: async () => 0,
  } as any);
  return {
    managerId,
    leadId,
    claims,
    managerPresence,
    leadPresence,
    sent,
    get peerOptions() {
      return peerOptions;
    },
    start: async () => {
      updateConfig("peerCommunicationEnabled", true);
      runtime.beginSession();
      runtime.start(context as any);
      await flush();
      assert.ok(peerOptions, "peer inbox options were passed to the drain");
    },
    send: async <T extends { text: string }>(messageRecord: T) => {
      const token = peerOptions.transaction.begin(messageRecord);
      try {
        await peerOptions.sendMessage(messageRecord.text, { triggerTurn: false }, messageRecord);
      } finally {
        peerOptions.transaction.clear(token);
      }
    },
    claimRevokingLease: () => {
      revokingLease = claimManagerLease(
        {
          build: HERDSMAN_BUILD,
          piSessionId: randomUUID(),
          paneId: "revoking-pane",
          tabId: "revoking-tab",
          workspaceId: "lead-ws",
          repoKey: leadRepo,
          canonicalRepoKey: leadRepo,
        },
        supervisionRuntime(socket),
      );
      return revokingLease;
    },
    releaseRevokingLease: () => {
      revokingLease?.release();
      revokingLease = undefined;
    },
    cleanup: () => {
      try {
        revokingLease?.release();
      } catch {}
      try {
        managerLease.release();
      } catch {}
      for (const claim of claims) {
        try {
          claim.release();
        } catch {}
      }
      runtime.beginShutdown();
      runtime.shutdown();
      updateConfig("peerCommunicationEnabled", undefined);
      if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = previousSocket;
      if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousData;
      rmSync(root, { recursive: true, force: true });
    },
  };
};

test("mixed peer delivery re-resolves eligibility at submission and senderTarget binds actual roles", async () => {
  const fixture = createMixedPeerFixture({
    rootPrefix: "lead-inbox-mixed-",
    lockName: "mixed delivery fixture",
    activeRole: "lead",
    leadInstanceId: "44444444-4444-4444-8444-444444444444",
  });
  const record = {
    version: 2 as const,
    build: HERDSMAN_BUILD,
    id: randomUUID(),
    leaseId: fixture.managerPresence.claim.id,
    kind: "peer_message" as const,
    fromSessionId: fixture.managerId,
    toSessionId: fixture.leadId,
    leadSessionId: fixture.managerId,
    peerSource: { role: "manager" as const },
    recipientRole: "lead" as const,
    text: "mixed hello",
    createdAt: Date.now(),
  };
  try {
    await fixture.start();
    // senderTarget binds the actual origin role and requires the expected
    // recipient role to be this Lead.
    assert.match(fixture.peerOptions.senderTarget(record), /^manager:/u);
    assert.throws(
      () => fixture.peerOptions.senderTarget({ ...record, recipientRole: "manager" }),
      /Peer sender role is unavailable/u,
    );
    await fixture.send(record);
    assert.deepEqual(fixture.sent, ["mixed hello"]);
    // A Manager descriptor for the Lead's repository revokes independence
    // between authorization and the locked submission.
    fixture.claimRevokingLease();
    await assert.rejects(
      fixture.send({ ...record, id: randomUUID() }),
      /Peer eligibility changed before delivery/u,
    );
    assert.deepEqual(fixture.sent, ["mixed hello"]);
    fixture.releaseRevokingLease();
    // Accepted sender offline: the retained manager source still resolves
    // against the current assignment snapshot and recipient facts.
    fixture.claims[0]!.release();
    await fixture.send({ ...record, id: randomUUID() });
    assert.deepEqual(fixture.sent, ["mixed hello", "mixed hello"]);
  } finally {
    fixture.cleanup();
  }
});

test("Manager receives a pulled one-way Lead reply through Pi submission", async () => {
  const fixture = createMixedPeerFixture({
    rootPrefix: "lead-inbox-pulled-reply-",
    lockName: "pulled reply fixture",
    activeRole: "manager",
    leadInstanceId: "55555555-5555-4555-8555-555555555555",
    afterManagerLease: ({ managerId, leadId, managerPresence, leadPresence }) => {
      // The sole correspondence is Manager-origin -> Lead-recipient; the Lead's
      // pulled reply travels in the reverse direction over the same binding.
      storePeerCorrespondence({
        id: randomUUID(),
        capability: "d".repeat(64),
        originRole: "manager",
        recipientRole: "lead",
        originSession: managerId,
        originGeneration: managerPresence.claim.id,
        recipientSession: leadId,
        recipientGeneration: leadPresence.claim.id,
        acceptanceId: randomUUID(),
        replies: [],
      } as any);
    },
  });
  const record = {
    version: 2 as const,
    build: HERDSMAN_BUILD,
    id: randomUUID(),
    leaseId: fixture.leadPresence.claim.id,
    kind: "peer_message" as const,
    fromSessionId: fixture.leadId,
    toSessionId: fixture.managerId,
    leadSessionId: fixture.leadId,
    peerSource: { role: "lead" as const, remoteOrdinary: true as const },
    recipientRole: "manager" as const,
    text: "pulled lead reply",
    createdAt: Date.now(),
  };
  try {
    await fixture.start();
    assert.match(fixture.peerOptions.senderTarget(record), /^lead:/u);
    await fixture.send(record);
    assert.deepEqual(fixture.sent, ["pulled lead reply"]);
  } finally {
    fixture.cleanup();
  }
});
