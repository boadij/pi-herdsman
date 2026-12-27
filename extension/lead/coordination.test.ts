import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { updateConfig } from "../config.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fakeContext, HERDSMAN_BUILD, testTmpRoot } from "../support.ts";
import {
  chiefMessageBytes,
  claimManagerLease,
  claimManagerStartupLock,
  hasCurrentCoordinatorPresence,
  peerLeadLockPath,
  peerRuntime,
  readLeadCoordinationState,
  readPeerLeadRecord,
  removeProjectAssignment,
  sameManagerDescriptor,
  samePeerLeadGeneration,
  samePeerLeadRecord,
  supervisionRuntime,
  writeLeadCoordinationState,
  writePeerLeadRecord,
  writeProjectAssignment,
  writeProjectMessage,
  type CoordinatorPresence,
} from "../supervision.ts";
import { acquireProcessLock } from "../lock.ts";
import { OperationError } from "../errors.ts";
import { requireCompatibleBuild, sameRuntimeBuild } from "../compatibility.ts";
import { samePeerLeadAuthority } from "../supervision.ts";
import { readPeerCorrespondence, storePeerCorrespondence } from "../peer-correspondence.ts";
import { rememberCoordinatorTarget } from "../coordinator-target.ts";
import { createLeadCoordinationRuntime } from "./coordination.ts";

test("scoped peer presence follows the live master setting", async (t) => {
  t.after(() => updateConfig("peerCommunicationEnabled", undefined));
  const sessionId = randomUUID();
  const repoKey = "a".repeat(64);
  const records: any[] = [];
  let provenanceStarted!: () => void;
  const groupedRecordWritten = new Promise<void>((resolve) => {
    provenanceStarted = resolve;
  });
  const entries: SessionEntry[] = [
    {
      type: "custom",
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-herdsman-session-kind",
      data: { version: 1, sessionId, kind: "ordinary" },
    },
  ];
  const context = fakeContext(entries) as any;
  context.sessionManager.getSessionId = () => sessionId;
  const root = join(testTmpRoot, randomUUID());
  const runtime = createLeadCoordinationRuntime(
    new Proxy(
      {
        pi: { getSessionName: () => undefined },
        leadRuntime: { chiefMode: "inactive", roleSuspended: false },
        processRole: "lead",
        leadInstanceId: () => sessionId,
        controllerScope: { kind: "root" },
        HERDSMAN_BUILD,
        activeRole: () => "lead",
        supervisionRuntime: () => ({ assignments: join(root, "assignments") }),
        peerRuntime: () => ({}),
        peerLeadLockPath: () => "peer-lock",
        acquireProcessLock: () => ({ claim: {}, release: () => undefined }),
        currentWorktreeScope: async () => ({
          repoKey,
          primaryWorkspaceId: "primary-workspace",
        }),
        writePeerLeadRecord: (_runtime: unknown, record: unknown) => records.push(record),
        readPeerLeadRecord: () => records.at(-1),
        removePeerLeadRecord: () => {
          records.length = 0;
        },
        samePeerLeadGeneration: () => true,
        samePeerLeadRecord: () => true,
        workspacePresentationProvenance: async () => {
          provenanceStarted();
          return new Map();
        },
        basename: (path: string) => path,
      },
      {
        get(target, key: string) {
          return key in target ? target[key as keyof typeof target] : () => undefined;
        },
      },
    ) as any,
  );

  const env = {
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    HERDR_TAB_ID: process.env.HERDR_TAB_ID,
    HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
    HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
  };
  process.env.HERDR_PANE_ID = "pane";
  process.env.HERDR_TAB_ID = "tab";
  process.env.HERDR_WORKSPACE_ID = "workspace";
  process.env.HERDR_SOCKET_PATH = "socket";
  try {
    updateConfig("peerCommunicationEnabled", false);
    await runtime.scheduleCoordinatorPresence(context);
    assert.ok(records.length > 0);
    await groupedRecordWritten;
    assert.ok(
      records.some(
        (record) =>
          record.group?.repoKey === repoKey &&
          record.group.primaryWorkspaceId === "primary-workspace",
      ),
    );
    updateConfig("peerCommunicationEnabled", false);
    await runtime.reconcileRemotePeers(context);
    assert.ok(records.length > 0);
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    runtime.removeCoordinatorPresence();
  }
});

test("empty project-message drain skips assignment listing", async () => {
  let assignmentLists = 0;
  const socket = `/tmp/empty-project-message-drain-${randomUUID()}.sock`;
  const host = new Proxy(
    {
      pi: {},
      leadRuntime: {
        chiefMode: "inactive",
        roleSuspended: false,
        managerLease: { descriptor: { repoKey: "empty-repo" } },
      },
      processRole: "lead",
      controllerScope: { kind: "root" },
      activeRole: () => "manager",
      supervisionRuntime: () => supervisionRuntime(socket),
      listProjectAssignments: () => {
        assignmentLists++;
        return [];
      },
    },
    {
      get(target, key: string) {
        return key in target ? target[key as keyof typeof target] : () => undefined;
      },
    },
  ) as any;
  const runtime = createLeadCoordinationRuntime(host);

  assert.equal(await runtime.drainProjectMessages(fakeContext() as any), 0);
  assert.equal(assignmentLists, 0);
});

test("Manager shutdown defers an in-flight project-message drain before importing bindings", async () => {
  const manager = { repoKey: "repo", createdAt: 10 };
  const assignment = { id: "lead-session", branch: "branch" };
  const record = {
    version: 2 as const,
    id: randomUUID(),
    repoKey: manager.repoKey,
    branch: assignment.branch,
    fromSessionId: assignment.id,
    kind: "direct_response" as const,
    text: "pending handoff",
    createdAt: 20,
  };
  const storage = supervisionRuntime(join(testTmpRoot, `defer-${randomUUID()}`, "sock"));
  writeProjectMessage(record, storage);
  let blocked = false;
  let calls = 0;
  let markWaiting!: () => void;
  let resumeDrain!: () => void;
  const waiting = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    resumeDrain = resolve;
  });
  const effects: string[] = [];
  const runtime = createLeadCoordinationRuntime({
    pi: { sendMessage: () => effects.push("send") },
    leadRuntime: { managerLease: { descriptor: manager } },
    activeRole: () => "manager",
    supervisionRuntime: () => storage,
    executionDeliveryBlocked: () => blocked,
    mightHaveProjectMessages: () => true,
    currentManager: async () => {
      if (++calls === 2) {
        markWaiting();
        await resume;
      }
      return manager;
    },
    sameManagerDescriptor: () => true,
    listProjectAssignments: () => [assignment],
    listProjectMessageHeaders: () => [record],
    readProjectAssignment: () => assignment,
    readProjectMessage: () => record,
    importResultBindings: () => effects.push("import"),
    removeProjectMessage: () => effects.push("remove"),
  } as any);
  const ctx = fakeContext();
  const drain = runtime.drainProjectMessages(ctx);
  await waiting;
  blocked = true;
  resumeDrain();
  assert.equal(await drain, 0);
  assert.deepEqual(effects, []);
  blocked = false;
  assert.equal(await runtime.drainProjectMessages(ctx), 1);
  assert.deepEqual(effects, ["import", "send"]);
});

test("Manager startup fan-in submits every ready project handoff non-triggeringly", async () => {
  const sessionId = randomUUID();
  const manager = { id: "manager-generation", repoKey: "repo", createdAt: 10 };
  const assignment = { id: "lead-session", branch: "branch" };
  const records = [1, 2, 3].map((index) => ({
    version: 2 as const,
    id: randomUUID(),
    repoKey: manager.repoKey,
    branch: assignment.branch,
    fromSessionId: assignment.id,
    kind: "direct_response" as const,
    text: `handoff ${index}`,
    createdAt: 20 + index,
  }));
  const sent: any[] = [];
  const storage = supervisionRuntime(join(testTmpRoot, `fan-in-${randomUUID()}`, "sock"));
  for (const record of records) writeProjectMessage(record, storage);
  const context = fakeContext() as any;
  context.isIdle = () => true;
  context.sessionManager.getSessionId = () => sessionId;
  const runtime = createLeadCoordinationRuntime(
    new Proxy(
      {
        pi: {
          sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
        },
        leadRuntime: {
          chiefMode: "inactive",
          roleSuspended: false,
          managerLease: { descriptor: manager },
        },
        processRole: "lead",
        controllerScope: { kind: "root" },
        activeRole: () => "manager",
        supervisionRuntime: () => storage,
        mightHaveProjectMessages: () => true,
        currentManager: async () => manager,
        sameManagerDescriptor: () => true,
        listProjectAssignments: () => [assignment],
        listProjectMessageHeaders: () => records,
        readProjectAssignment: () => assignment,
        readProjectMessage: (_runtime: unknown, _repo: string, _branch: string, id: string) =>
          records.find((record) => record.id === id),
        importResultBindings: () => {},
        removeProjectMessage: () => {},
        appendDurableError: () => {},
      },
      {
        get(target, key: string) {
          return key in target ? target[key as keyof typeof target] : () => undefined;
        },
      },
    ) as any,
  );
  const budget = { count: 0, bytes: 0 };
  runtime.beginProjectMessageStartup(context);
  context.isIdle = () => false;

  assert.equal(await runtime.drainProjectMessages(context, "startup", budget), 3);
  assert.equal(sent.length, 3);
  assert.deepEqual(
    sent.map(({ message, options }) => [message.details.id, options.triggerTurn]),
    records.map(({ id }) => [id, false]),
  );
  assert.equal(budget.count, 3);
});

test("Managed supervisor messages never fall through when the active role is not Lead", async () => {
  let ordinaryRoutingCalls = 0;
  let assignmentLookups = 0;
  let projectPublications = 0;
  const host = new Proxy(
    {
      pi: {},
      leadRuntime: { chiefMode: "inactive" },
      processRole: "lead",
      controllerScope: { kind: "root" },
      activeRole: () => "manager",
      currentSupervisor: async () => {
        ordinaryRoutingCalls++;
        return undefined;
      },
      currentProjectAssignment: async () => {
        assignmentLookups++;
        return undefined;
      },
      publishProjectMessage: async () => {
        projectPublications++;
        return undefined;
      },
    },
    {
      get(target, key: string) {
        return key in target ? target[key as keyof typeof target] : () => undefined;
      },
    },
  ) as any;
  const runtime = createLeadCoordinationRuntime(host);
  const sessionId = randomUUID();
  const entries: SessionEntry[] = [
    {
      type: "custom",
      id: randomUUID(),
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "pi-herdsman-session-kind",
      data: {
        version: 1,
        sessionId,
        kind: "managed",
        repoKey: "repo-key",
        branch: "managed-branch",
      },
    },
  ];
  const context = fakeContext(entries) as any;
  context.sessionManager.getSessionId = () => sessionId;

  await assert.rejects(
    runtime.supervisorMessage(
      "chief",
      "message",
      { message: "must not route through Chief" },
      undefined,
      undefined,
      context,
    ),
    /Managed Lead cannot use ordinary supervisor routing/,
  );
  assert.equal(ordinaryRoutingCalls, 0);
  assert.equal(assignmentLookups, 0);
  assert.equal(projectPublications, 0);
});

test("supervisor message authority and transitions", async (t) => {
  for (const scenario of [
    "manager",
    "lead",
    "recipient-changed",
    "manager-preparation",
    "chief-preparation",
    "role-preparation",
    "manager-queue",
    "failure-report",
  ] as const) {
    await t.test(scenario, async () => {
      const managerLeaseId = randomUUID();
      const chiefLeaseId = randomUUID();
      const sessionId = randomUUID();
      const chiefSessionId = randomUUID();
      let role = scenario === "lead" || scenario === "recipient-changed" ? "lead" : "manager";
      let manager = { leaseId: managerLeaseId };
      let chief = { leaseId: chiefLeaseId, piSessionId: chiefSessionId, build: HERDSMAN_BUILD };
      let currentRecipient = chief;
      const prepared: any[] = [];
      const written: any[] = [];
      const context = fakeContext([
        {
          type: "custom",
          id: randomUUID(),
          parentId: null,
          timestamp: new Date().toISOString(),
          customType: "pi-herdsman-session-kind",
          data: { version: 1, sessionId, kind: "ordinary" },
        },
      ] as SessionEntry[]) as any;
      context.sessionManager.getSessionId = () => sessionId;
      const leadRuntime = {
        chiefMode: "inactive",
        controllerRole: role,
        managerLease: { descriptor: manager },
      };
      let supervisorCalls = 0;
      const host = new Proxy(
        {
          pi: {},
          leadRuntime,
          controllerScope: { kind: "root" },
          activeRole: () => role,
          currentSupervisor: async () => {
            supervisorCalls++;
            if (scenario === "manager-queue" && supervisorCalls === 3) {
              manager = { leaseId: randomUUID() };
              leadRuntime.managerLease.descriptor = manager;
            }
            if (scenario === "recipient-changed" && supervisorCalls === 2)
              currentRecipient = {
                leaseId: randomUUID(),
                piSessionId: randomUUID(),
                build: HERDSMAN_BUILD,
              };
            return currentRecipient;
          },
          workspaceId: () => "workspace",
          resolveEffectiveSupervisor: async () => {
            if (role === "manager") return { kind: "none" as const };
            const resolvedChief = chief;
            return { kind: "chief" as const, chief: resolvedChief };
          },
          currentManager: async () => manager,
          supervisionRuntime: () => ({}),
          leadInstanceId: () => "instance",
          readLeadCoordinationState: () => ({
            instanceId: "instance",
            piSessionId: sessionId,
            build: HERDSMAN_BUILD,
            role,
          }),
          sameRuntimeBuild: () => true,
          HERDSMAN_BUILD,
          resolveMessageFiles: () => [],
          messageLimits: async () => {
            if (scenario === "manager-preparation") {
              manager = { leaseId: randomUUID() };
              leadRuntime.managerLease.descriptor = manager;
            }
            if (scenario === "chief-preparation") {
              chief = { leaseId: randomUUID(), piSessionId: randomUUID(), build: HERDSMAN_BUILD };
              currentRecipient = chief;
            }
            if (scenario === "role-preparation") role = "lead";
            return { inline: { bytes: 100000 }, mailbox: { bytes: 100000 } };
          },
          chiefMessageBytes: (record: unknown) => {
            prepared.push(record);
            return 1;
          },
          writeChiefMessage: (record: unknown) => written.push(record),
        },
        {
          get(target, key: string) {
            return key in target ? target[key as keyof typeof target] : () => undefined;
          },
        },
      ) as any;
      const runtime = createLeadCoordinationRuntime(host);
      const reportId = randomUUID();
      const operation =
        scenario === "failure-report"
          ? runtime.queueChiefRecord(
              "manager_message",
              "failure",
              context,
              reportId,
              undefined,
              undefined,
              undefined,
              [],
              undefined,
              null,
            )
          : runtime.supervisorMessage(
              "chief",
              "message",
              { message: "hello" },
              undefined,
              undefined,
              context,
            );
      if (
        scenario.includes("preparation") ||
        scenario === "manager-queue" ||
        scenario === "recipient-changed"
      ) {
        await assert.rejects(
          operation,
          /lease is no longer active|Supervisor authority is no longer active|Coordinator role changed|Supervisor relationship changed/,
        );
        assert.equal(written.length, 0);
        return;
      }
      const result = await operation;
      assert.equal(written.length, 1);
      assert.equal(written[0].kind, scenario === "lead" ? "lead_message" : "manager_message");
      assert.equal(written[0].leaseId, scenario === "lead" ? chiefLeaseId : managerLeaseId);
      assert.equal(written[0].toSessionId, chiefSessionId);
      if (scenario === "failure-report") assert.equal(written[0].id, reportId);
      else {
        assert.equal(prepared[0].kind, written[0].kind);
        assert.equal(prepared[0].leaseId, written[0].leaseId);
        assert.ok("content" in result);
        assert.match(result.content[0].text, /Message queued for chief/);
      }
    });
  }
});

function mixedPeerFixture(options?: {
  crossSocket?: boolean;
  primaryLead?: boolean;
  mixedBuilds?: boolean;
}) {
  const root = join(testTmpRoot, `mixed-${randomUUID()}`);
  const sharedSocket = join(root, "herdr.sock");
  const managerSocket = options?.crossSocket ? join(root, "manager.sock") : sharedSocket;
  const leadSocket = options?.crossSocket ? join(root, "lead.sock") : sharedSocket;
  const socket = managerSocket;
  const useSocket = (side: "manager" | "lead") => {
    process.env.HERDR_SOCKET_PATH = side === "manager" ? managerSocket : leadSocket;
  };
  const previous = {
    data: process.env.PI_CODING_AGENT_DIR,
    socket: process.env.HERDR_SOCKET_PATH,
  };
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.HERDR_SOCKET_PATH = socket;
  updateConfig("peerCommunicationEnabled", true);
  updateConfig("peerFederationEnabled", false);
  const managerRepo = join(root, "manager-repo");
  const leadRepo = join(root, "lead-repo");
  const managerId = randomUUID();
  const leadId = randomUUID();
  const leadBuild = options?.mixedBuilds
    ? { version: "0.1.0", sha256: "f".repeat(64) }
    : HERDSMAN_BUILD;
  const claims: Array<ReturnType<typeof acquireProcessLock>> = [];
  const addPresence = (
    sessionId: string,
    role: "lead" | "manager",
    workspaceId: string,
    group: CoordinatorPresence["group"],
    paneId: string,
    socketPath: string,
  ) => {
    const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
      name: "mixed peer fixture",
    });
    claims.push(claim);
    const record: CoordinatorPresence = {
      version: 2,
      build: role === "lead" ? leadBuild : HERDSMAN_BUILD,
      ...(options?.mixedBuilds ? { messagingProtocol: 1 } : {}),
      role,
      instanceId: randomUUID(),
      sessionKind: "ordinary",
      piSessionId: sessionId,
      paneId,
      tabId: `tab-${sessionId.slice(0, 8)}`,
      workspaceId,
      socket: socketPath,
      group,
      claim: claim.claim,
      updatedAt: Date.now(),
      name: `${role} peer`,
      cwd: "/tmp",
      workspaceLabel: workspaceId,
    };
    writeLeadCoordinationState(supervisionRuntime(socketPath), {
      version: 1,
      build: role === "lead" ? leadBuild : HERDSMAN_BUILD,
      ...(options?.mixedBuilds ? { messagingProtocol: 1 } : {}),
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
    managerSocket,
  );
  const leadPresence = addPresence(
    leadId,
    "lead",
    "lead-ws",
    options?.primaryLead ? { repoKey: leadRepo, primaryWorkspaceId: "lead-ws" } : null,
    "lead-pane",
    leadSocket,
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
    supervisionRuntime(managerSocket),
  );
  const presences = [managerPresence, leadPresence];
  const written: any[] = [];
  let managerNonGitTopology = false;
  let topologyFailure = false;
  const makeRuntime = (selfRole: "lead" | "manager") => {
    const selfId = selfRole === "manager" ? managerId : leadId;
    const entries: any[] = [
      {
        type: "custom",
        id: randomUUID(),
        parentId: null,
        timestamp: 1,
        customType: "pi-herdsman-session-kind",
        data: { version: 1, sessionId: selfId, kind: "ordinary" },
      },
    ];
    const pi: any = {
      getSessionName: () => undefined,
      appendEntry: (customType: string, data: unknown) =>
        entries.push({ type: "custom", customType, data }),
      exec: async () => ({ code: 1, stdout: "", stderr: "not a repo", killed: false }),
      sendMessage: () => {},
    };
    const ctx: any = fakeContext(entries);
    ctx.sessionManager.getSessionId = () => selfId;
    ctx.cwd = "/tmp";
    const leadRuntime: any = {
      chiefMode: "inactive",
      roleSuspended: false,
      controllerRole: selfRole,
      leadContext: ctx,
      ...(selfRole === "manager" ? { managerLease: { descriptor: managerLease.descriptor } } : {}),
    };
    const host: any = {
      pi,
      leadRuntime,
      processRole: "lead",
      controllerScope: { kind: "root" },
      activeRole: () => selfRole,
      HERDSMAN_BUILD: selfRole === "lead" ? leadBuild : HERDSMAN_BUILD,
      leadInstanceId: () => "33333333-3333-4333-8333-333333333333",
      supervisionRuntime: () =>
        supervisionRuntime(selfRole === "manager" ? managerSocket : leadSocket),
      peerRuntime: () => peerRuntime(),
      readPeerLeadRecord: (runtime: unknown, id: string) => readPeerLeadRecord(runtime as any, id),
      listPeerLeadRecords: () =>
        presences.filter((presence) => {
          try {
            return !!readPeerLeadRecord(peerRuntime(), presence.piSessionId);
          } catch {
            return false;
          }
        }),
      hasCurrentCoordinatorPresence,
      samePeerLeadGeneration,
      samePeerLeadRecord,
      samePeerLeadAuthority,
      writePeerLeadRecord: (runtime: unknown, record: any) =>
        writePeerLeadRecord(runtime as any, record),
      readLeadCoordinationState: (runtime: unknown, id: string) =>
        readLeadCoordinationState(runtime as any, id),
      writeLeadCoordinationState: (runtime: unknown, state: any) =>
        writeLeadCoordinationState(runtime as any, state),
      acquireProcessLock,
      peerLeadLockPath,
      workspacePresentationProvenance: async () => new Map(),
      basename,
      invalidateLeadCoordinationState: () => {},
      removePeerLeadRecord: () => {},
      runHerdr: async () => ({
        agents: presences.map((presence) => ({
          agent_session: {
            source: "herdr:pi",
            agent: "pi",
            kind: "id",
            value: presence.piSessionId,
          },
          pane_id: presence.paneId,
          tab_id: presence.tabId,
          workspace_id: presence.workspaceId,
        })),
      }),
      currentManager: async () => (selfRole === "manager" ? managerLease.descriptor : undefined),
      currentWorktreeScope: async () => {
        if (topologyFailure) throw new Error("herdr topology unavailable");
        if (selfRole === "manager" && managerNonGitTopology) return null;
        return selfRole === "manager"
          ? {
              repoKey: managerRepo,
              repoName: "manager",
              primaryWorkspaceId: "manager-ws",
              workspaceIds: ["manager-ws"],
            }
          : options?.primaryLead
            ? {
                repoKey: leadRepo,
                repoName: "lead",
                primaryWorkspaceId: "lead-ws",
                workspaceIds: ["lead-ws"],
              }
            : null;
      },
      worktreeGroupScope: async (_pi: unknown, _ctx: unknown, workspaceId: string) => {
        // Simulate each socket's own Herdr topology: a workspace id that
        // belongs to the other socket resolves to that socket's unrelated
        // same-id workspace (here: non-Git), never to the owner's topology.
        if (topologyFailure) throw new Error("herdr topology unavailable");
        const actingSocket = process.env.HERDR_SOCKET_PATH;
        const notGitHere = () =>
          new OperationError({
            category: "invalid_request",
            message: "workspace is not a git worktree",
            operation: "worktreeList",
            rollbackOccurred: false,
            retryAttempted: false,
            details: { herdrCode: "not_git_worktree" },
          });
        if (workspaceId === "manager-ws" && actingSocket !== managerSocket) throw notGitHere();
        if (workspaceId === "lead-ws" && actingSocket !== leadSocket) throw notGitHere();
        if (workspaceId === "manager-ws")
          return {
            repoKey: managerRepo,
            repoName: "manager",
            primaryWorkspaceId: "manager-ws",
            workspaceIds: ["manager-ws"],
          };
        if (workspaceId === "lead-ws") {
          if (options?.primaryLead)
            return {
              repoKey: leadRepo,
              repoName: "lead",
              primaryWorkspaceId: "lead-ws",
              workspaceIds: ["lead-ws"],
            };
          throw new OperationError({
            category: "invalid_request",
            message: "workspace is not a git worktree",
            operation: "worktreeList",
            rollbackOccurred: false,
            retryAttempted: false,
            details: { herdrCode: "not_git_worktree" },
          });
        }
        throw new Error("unknown workspace");
      },
      appendDurableError: () => {},
      writeCoordinationMessage: (record: any) => {
        written.push(record);
        return record.id;
      },
      writeChiefMessage: () => {},
      removeChiefMessage: () => {},
      quarantineChiefMessage: () => {},
      messageLimits: async () => ({ inline: { bytes: 100000 }, mailbox: { bytes: 1000000 } }),
      chiefMessageBytes,
      resolveMessageFiles: () => [],
      requireCompatibleBuild,
      sameRuntimeBuild,
      sameManagerDescriptor,
      importResultBindings: () => {},
    };
    const proxied = new Proxy(host, {
      get(target, key: string) {
        return key in target ? (target as any)[key] : () => undefined;
      },
    });
    return { runtime: createLeadCoordinationRuntime(proxied as any), ctx, pi, entries, selfId };
  };
  const managerSide = makeRuntime("manager");
  const leadSide = makeRuntime("lead");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      managerLease.release();
    } catch {}
    for (const claim of claims) {
      try {
        claim.release();
      } catch {}
    }
    updateConfig("peerCommunicationEnabled", undefined);
    updateConfig("peerFederationEnabled", undefined);
    if (previous.data === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.data;
    if (previous.socket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previous.socket;
    rmSync(root, { recursive: true, force: true });
  };
  return {
    root,
    socket,
    managerSocket,
    leadSocket,
    useSocket,
    managerId,
    leadId,
    managerRepo,
    leadRepo,
    managerPresence,
    leadPresence,
    claims,
    managerSide,
    leadSide,
    written,
    setTopologyFailure: (value: boolean) => {
      topologyFailure = value;
    },
    setManagerNonGitTopology: (value: boolean) => {
      managerNonGitTopology = value;
    },
    close,
  };
}

const listMixedPeers = async (side: ReturnType<typeof mixedPeerFixture>["managerSide"]) => {
  const result: any = await side.runtime.peerMessage(
    "list",
    { action: "list" },
    undefined,
    undefined,
    side.ctx,
  );
  assert.equal(result.details.peers.length, 1);
  return result.details.peers[0];
};

test("mixed-role local messaging interoperates across builds in both directions", async (t) => {
  const fixture = mixedPeerFixture({ mixedBuilds: true });
  t.after(fixture.close);
  const listedLead = await listMixedPeers(fixture.managerSide);
  assert.match(listedLead.target, /^lead:/u);
  await fixture.managerSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedLead.target, message: "manager to lead" },
    undefined,
    undefined,
    fixture.managerSide.ctx,
  );
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.written[0].messagingProtocol, 1);
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(fixture.written[0], fixture.leadSide.ctx),
    true,
  );
  assert.equal(fixture.written[0].fromSessionId, fixture.managerId);
  assert.equal(fixture.written[0].toSessionId, fixture.leadId);
  assert.equal(fixture.written[0].recipientRole, "lead");
  assert.deepEqual(fixture.written[0].peerSource, { role: "manager" });

  const listedManager = await listMixedPeers(fixture.leadSide);
  assert.match(listedManager.target, /^manager:/u);
  await fixture.leadSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedManager.target, message: "lead to manager" },
    undefined,
    undefined,
    fixture.leadSide.ctx,
  );
  assert.equal(fixture.written.length, 2);
  assert.notDeepEqual(fixture.written[0].build, fixture.written[1].build);
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(
      fixture.written[1],
      fixture.managerSide.ctx,
    ),
    true,
  );
  assert.equal(fixture.written[1].fromSessionId, fixture.leadId);
  assert.equal(fixture.written[1].toSessionId, fixture.managerId);
  assert.equal(fixture.written[1].recipientRole, "manager");
  assert.deepEqual(fixture.written[1].peerSource, {
    role: "lead",
    socket: fixture.socket,
    group: null,
    managed: false,
  });
});

test("mixed queueing is revoked when the Lead is assigned after listing", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  const listed = await listMixedPeers(fixture.managerSide);
  const runtime = supervisionRuntime(fixture.socket);
  writeProjectAssignment(runtime, {
    version: 2,
    id: fixture.leadId,
    repoKey: fixture.leadRepo,
    branch: "feature",
    text: "assigned work",
  });
  try {
    await assert.rejects(
      fixture.managerSide.runtime.peerMessage(
        "send",
        { action: "message", target: listed.target, message: "revoked" },
        undefined,
        undefined,
        fixture.managerSide.ctx,
      ),
      /list_peers/u,
    );
    assert.deepEqual(fixture.written, []);
  } finally {
    removeProjectAssignment(runtime, fixture.leadRepo, "feature");
  }
});

test("mixed delivery rechecks live, offline-retained, and revoked facts", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  const listedLead = await listMixedPeers(fixture.managerSide);
  await fixture.managerSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedLead.target, message: "manager to lead" },
    undefined,
    undefined,
    fixture.managerSide.ctx,
  );
  const managerToLead = fixture.written[0];
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(managerToLead, fixture.leadSide.ctx),
    true,
  );
  const runtime = supervisionRuntime(fixture.socket);
  writeProjectAssignment(runtime, {
    version: 2,
    id: fixture.leadId,
    repoKey: fixture.leadRepo,
    branch: "feature",
    text: "assigned work",
  });
  try {
    // Revoked recipient eligibility is a definitive current fact.
    assert.equal(
      await fixture.leadSide.runtime.authorizePeerRecord(managerToLead, fixture.leadSide.ctx),
      false,
    );
  } finally {
    removeProjectAssignment(runtime, fixture.leadRepo, "feature");
  }
  // Accepted sender offline: delivery matches the retained authorized source
  // plus current recipient facts instead of requiring the sender to be live.
  fixture.claims[0]!.release();
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(managerToLead, fixture.leadSide.ctx),
    true,
  );
  writeProjectAssignment(runtime, {
    version: 2,
    id: fixture.leadId,
    repoKey: fixture.leadRepo,
    branch: "feature",
    text: "assigned work",
  });
  try {
    assert.equal(
      await fixture.leadSide.runtime.authorizePeerRecord(managerToLead, fixture.leadSide.ctx),
      false,
    );
  } finally {
    removeProjectAssignment(runtime, fixture.leadRepo, "feature");
  }
});

test("mixed lead-to-manager delivery rejects a sender assigned after queueing", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  const listedManager = await listMixedPeers(fixture.leadSide);
  await fixture.leadSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedManager.target, message: "lead to manager" },
    undefined,
    undefined,
    fixture.leadSide.ctx,
  );
  const record = fixture.written[0];
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
    true,
  );
  const runtime = supervisionRuntime(fixture.socket);
  writeProjectAssignment(runtime, {
    version: 2,
    id: fixture.leadId,
    repoKey: fixture.leadRepo,
    branch: "feature",
    text: "assigned work",
  });
  try {
    assert.equal(
      await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
      false,
    );
  } finally {
    removeProjectAssignment(runtime, fixture.leadRepo, "feature");
  }
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
    true,
  );
  fixture.claims[1]!.release();
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
    true,
  );
});

test("mixed one-way reply queues only against the exact correspondence", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  updateConfig("peerFederationEnabled", true);
  const correspondenceId = randomUUID();
  storePeerCorrespondence({
    id: correspondenceId,
    capability: "a".repeat(64),
    originRole: "manager",
    recipientRole: "lead",
    originSession: fixture.managerId,
    originGeneration: fixture.managerPresence.claim.id,
    recipientSession: fixture.leadId,
    recipientGeneration: fixture.leadPresence.claim.id,
    acceptanceId: randomUUID(),
    originDisplay: { name: "Manager peer", workspaceLabel: "manager-ws" },
    replies: [],
  } as any);
  const target = rememberCoordinatorTarget(
    fixture.leadSide.pi,
    fixture.leadSide.ctx,
    "manager",
    fixture.managerId,
  );
  assert.match(target, /^manager:/u);
  const result: any = await fixture.leadSide.runtime.peerMessage(
    "send",
    { action: "message", target, message: "reply from lead" },
    undefined,
    undefined,
    fixture.leadSide.ctx,
  );
  assert.equal(result.details.queued, true);
  assert.deepEqual(fixture.written, []);
  assert.equal(readPeerCorrespondence(correspondenceId)?.replies[0]?.text, "reply from lead");
  const runtime = supervisionRuntime(fixture.socket);
  writeProjectAssignment(runtime, {
    version: 2,
    id: fixture.leadId,
    repoKey: fixture.leadRepo,
    branch: "feature",
    text: "assigned work",
  });
  try {
    await assert.rejects(
      fixture.leadSide.runtime.peerMessage(
        "send",
        { action: "message", target, message: "revoked reply" },
        undefined,
        undefined,
        fixture.leadSide.ctx,
      ),
      /Peer is unavailable or outside the permitted project scope/u,
    );
    assert.equal(readPeerCorrespondence(correspondenceId)?.replies.length, 1);
  } finally {
    removeProjectAssignment(runtime, fixture.leadRepo, "feature");
  }
});

test("mixed cross-socket discovery, queueing and delivery work in both directions", async (t) => {
  const fixture = mixedPeerFixture({ crossSocket: true, primaryLead: true });
  t.after(fixture.close);
  // Manager (socket A) discovers and queues to the primary-checkout Lead
  // (socket B), whose eligibility is proven by provenance plus the absence
  // scan in the Lead socket's own runtime.
  fixture.useSocket("manager");
  const listedLead = await listMixedPeers(fixture.managerSide);
  assert.match(listedLead.target, /^lead:/u);
  await fixture.managerSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedLead.target, message: "cross-socket manager to lead" },
    undefined,
    undefined,
    fixture.managerSide.ctx,
  );
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.written[0].fromSessionId, fixture.managerId);
  assert.equal(fixture.written[0].toSessionId, fixture.leadId);
  assert.equal(fixture.written[0].recipientRole, "lead");
  assert.deepEqual(fixture.written[0].peerSource, { role: "manager" });
  fixture.useSocket("lead");
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(fixture.written[0], fixture.leadSide.ctx),
    true,
  );
  // Lead (socket B) discovers and queues to the Manager (socket A), whose
  // active authority is bound in the Manager socket's runtime.
  const listedManager = await listMixedPeers(fixture.leadSide);
  assert.match(listedManager.target, /^manager:/u);
  await fixture.leadSide.runtime.peerMessage(
    "send",
    { action: "message", target: listedManager.target, message: "cross-socket lead to manager" },
    undefined,
    undefined,
    fixture.leadSide.ctx,
  );
  assert.equal(fixture.written.length, 2);
  assert.equal(fixture.written[1].fromSessionId, fixture.leadId);
  assert.equal(fixture.written[1].toSessionId, fixture.managerId);
  assert.equal(fixture.written[1].recipientRole, "manager");
  assert.deepEqual(fixture.written[1].peerSource, {
    role: "lead",
    socket: fixture.leadSocket,
    group: { repoKey: fixture.leadRepo, primaryWorkspaceId: "lead-ws" },
    managed: false,
  });
  fixture.useSocket("manager");
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(
      fixture.written[1],
      fixture.managerSide.ctx,
    ),
    true,
  );
});

test("cross-socket mixed eligibility follows the Lead socket owner", async (t) => {
  const fixture = mixedPeerFixture({ crossSocket: true, primaryLead: true });
  t.after(fixture.close);
  fixture.useSocket("manager");
  assert.equal((await listMixedPeers(fixture.managerSide)).target.startsWith("lead:"), true);
  // A Manager descriptor for the Lead's repository issued in the Lead
  // socket's runtime supervises the Lead; neither side may discover the
  // mixed pair while it is live.
  const supervisingLease = claimManagerLease(
    {
      build: HERDSMAN_BUILD,
      piSessionId: randomUUID(),
      paneId: "supervising-pane",
      tabId: "supervising-tab",
      workspaceId: "lead-ws",
      repoKey: fixture.leadRepo,
      canonicalRepoKey: fixture.leadRepo,
    },
    supervisionRuntime(fixture.leadSocket),
  );
  try {
    fixture.useSocket("manager");
    const managerList: any = await fixture.managerSide.runtime.peerMessage(
      "list",
      { action: "list" },
      undefined,
      undefined,
      fixture.managerSide.ctx,
    );
    assert.deepEqual(managerList.details.peers, []);
    fixture.useSocket("lead");
    const leadList: any = await fixture.leadSide.runtime.peerMessage(
      "list",
      { action: "list" },
      undefined,
      undefined,
      fixture.leadSide.ctx,
    );
    assert.deepEqual(leadList.details.peers, []);
  } finally {
    supervisingLease.release();
  }
  fixture.useSocket("manager");
  assert.equal((await listMixedPeers(fixture.managerSide)).target.startsWith("lead:"), true);
});

test("pulled one-way reply authorizes against the manager-origin correspondence", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  // Manager originated the exchange; the Lead's reply is pulled back by the
  // Manager. The correspondence remains Manager-origin -> Lead-recipient,
  // so delivery must bind the reversed (reply) direction, not drop it.
  storePeerCorrespondence({
    id: randomUUID(),
    capability: "b".repeat(64),
    originRole: "manager",
    recipientRole: "lead",
    originSession: fixture.managerId,
    originGeneration: fixture.managerPresence.claim.id,
    recipientSession: fixture.leadId,
    recipientGeneration: fixture.leadPresence.claim.id,
    acceptanceId: randomUUID(),
    replies: [],
  } as any);
  const pulledReply = {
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
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(
      pulledReply as any,
      fixture.managerSide.ctx,
    ),
    true,
  );
  // The incoming-request direction (Lead originated) still binds directly.
  storePeerCorrespondence({
    id: randomUUID(),
    capability: "c".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: fixture.leadId,
    originGeneration: fixture.leadPresence.claim.id,
    recipientSession: fixture.managerId,
    recipientGeneration: fixture.managerPresence.claim.id,
    acceptanceId: randomUUID(),
    replies: [],
  } as any);
  const incomingRequest = {
    ...pulledReply,
    id: randomUUID(),
    text: "incoming lead request",
  };
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(
      incomingRequest as any,
      fixture.managerSide.ctx,
    ),
    true,
  );
});

test("failed same-socket topology lookup defers mixed delivery and withholds discovery", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  const listed = await listMixedPeers(fixture.managerSide);
  await fixture.managerSide.runtime.peerMessage(
    "send",
    { action: "message", target: listed.target, message: "before outage" },
    undefined,
    undefined,
    fixture.managerSide.ctx,
  );
  const record = fixture.written[0];
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(record, fixture.leadSide.ctx),
    true,
  );
  fixture.setTopologyFailure(true);
  try {
    // Live same-socket evidence is unavailable: defer (throw), never
    // authorize from stale published provenance and never reject as
    // definitively ineligible (which would quarantine the inbox item).
    await assert.rejects(
      fixture.leadSide.runtime.authorizePeerRecord(record, fixture.leadSide.ctx),
      /temporarily unavailable/i,
    );
    const withheld: any = await fixture.managerSide.runtime.peerMessage(
      "list",
      { action: "list" },
      undefined,
      undefined,
      fixture.managerSide.ctx,
    );
    assert.deepEqual(withheld.details.peers, []);
  } finally {
    fixture.setTopologyFailure(false);
  }
  // Recovery: the pending item authorizes again once lookup succeeds.
  assert.equal(
    await fixture.leadSide.runtime.authorizePeerRecord(record, fixture.leadSide.ctx),
    true,
  );
});

test("pending Manager publication defers mixed delivery instead of rejecting it", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  const listed = await listMixedPeers(fixture.leadSide);
  await fixture.leadSide.runtime.peerMessage(
    "send",
    { action: "message", target: listed.target, message: "lead to manager" },
    undefined,
    undefined,
    fixture.leadSide.ctx,
  );
  const record = fixture.written[0];
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
    true,
  );
  const startup = claimManagerStartupLock(fixture.managerRepo);
  try {
    await assert.rejects(
      fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
      /temporarily unavailable/i,
    );
  } finally {
    startup.release();
  }
  assert.equal(
    await fixture.managerSide.runtime.authorizePeerRecord(record, fixture.managerSide.ctx),
    true,
  );
});

test("mixed Manager reply requires live topology evidence", async (t) => {
  const fixture = mixedPeerFixture();
  t.after(fixture.close);
  updateConfig("peerFederationEnabled", true);
  const correspondenceId = randomUUID();
  storePeerCorrespondence({
    id: correspondenceId,
    capability: "e".repeat(64),
    originRole: "lead",
    recipientRole: "manager",
    originSession: fixture.leadId,
    originGeneration: fixture.leadPresence.claim.id,
    recipientSession: fixture.managerId,
    recipientGeneration: fixture.managerPresence.claim.id,
    acceptanceId: randomUUID(),
    replies: [],
  } as any);
  const target = rememberCoordinatorTarget(
    fixture.managerSide.pi,
    fixture.managerSide.ctx,
    "lead",
    fixture.leadId,
  );
  const reply = () =>
    fixture.managerSide.runtime.peerMessage(
      "send",
      { action: "message", target, message: "manager reply" },
      undefined,
      undefined,
      fixture.managerSide.ctx,
    );
  await reply();
  assert.equal(readPeerCorrespondence(correspondenceId)?.replies.length, 1);
  fixture.setManagerNonGitTopology(true);
  try {
    await assert.rejects(reply(), /Peer correspondence authority changed/u);
    assert.equal(readPeerCorrespondence(correspondenceId)?.replies.length, 1);
  } finally {
    fixture.setManagerNonGitTopology(false);
  }
  fixture.setTopologyFailure(true);
  try {
    await assert.rejects(reply(), /temporarily unavailable/i);
    assert.equal(readPeerCorrespondence(correspondenceId)?.replies.length, 1);
  } finally {
    fixture.setTopologyFailure(false);
  }
  await reply();
  assert.equal(readPeerCorrespondence(correspondenceId)?.replies.length, 2);
});
