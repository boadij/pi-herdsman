import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { RequestRecord } from "./mailbox.ts";

const realLock = await import("./lock.ts");
const realMailbox = await import("./mailbox.ts");
const assignmentClaims = new Map<string, { id: string; released: boolean }[]>();
let assignmentMailbox: string | undefined;

const trackClaim = (mailbox: string, release: () => void): (() => void) => {
  const id = realLock.readLiveProcessLock(
    realLock.assignmentLockPath(mailbox),
    "test assignment lock",
  ).id;
  const claim = { id, released: false };
  const claims = assignmentClaims.get(mailbox) ?? [];
  claims.push(claim);
  assignmentClaims.set(mailbox, claims);
  return () => {
    claim.released = true;
    release();
  };
};

mock.module("./lock.ts", {
  namedExports: {
    ...realLock,
    claimAssignmentLock(mailbox: string) {
      return trackClaim(mailbox, realLock.claimAssignmentLock(mailbox));
    },
    tryClaimAssignmentLock(mailbox: string) {
      const release = realLock.tryClaimAssignmentLock(mailbox);
      return release ? trackClaim(mailbox, release) : undefined;
    },
    async waitForAssignmentLock(mailbox: string, signal?: AbortSignal) {
      const release = await realLock.waitForAssignmentLock(mailbox, signal);
      return release ? trackClaim(mailbox, release) : undefined;
    },
  },
});
mock.module("./mailbox.ts", {
  namedExports: {
    ...realMailbox,
    writeRequest(mailbox: string, request: RequestRecord) {
      if (mailbox === assignmentMailbox) {
        const claims = assignmentClaims.get(mailbox) ?? [];
        assert.equal(
          claims.length,
          1,
          "publication must use one acquisition, not release and reacquire",
        );
        assert.equal(
          claims[0]!.released,
          false,
          "the acquired lock must remain held at request publication",
        );
        assert.equal(
          realLock.readLiveProcessLock(realLock.assignmentLockPath(mailbox)).id,
          claims[0]!.id,
          "publication must hold the exact lock claim acquired for submission",
        );
      }
      realMailbox.writeRequest(mailbox, request);
    },
  },
});

const realCore = await import("./core-a3.ts");
let coreSession: { id: string; path: string } | undefined;
let coreUncertain: { sessionDir: string; attempts: number; retained: string[] } | undefined;
mock.module("./core-a3.ts", {
  namedExports: {
    ...realCore,
    assertCoreA3LaunchSupported() {
      if (!coreUncertain) realCore.assertCoreA3LaunchSupported();
    },
    coreA3SessionDirectory() {
      assert.ok(coreUncertain);
      return coreUncertain.sessionDir;
    },
    async launchCoreA3(
      _owner: unknown,
      reservation: { id: string; path: string },
      runId: string,
      _ext: string,
      args: string[],
      env: string[],
    ) {
      assert.ok(coreUncertain);
      const buildFlag = args.indexOf("--herdsman-expected-build");
      assert.notEqual(buildFlag, -1);
      assert.deepEqual(JSON.parse(args[buildFlag + 1]!), support.HERDSMAN_BUILD);
      coreUncertain.attempts++;
      coreUncertain.retained = [
        reservation.path,
        ...args.filter(
          (arg, index) =>
            (args[index - 1] === "--append-system-prompt" ||
              args[index - 1] === "--system-prompt") &&
            support.realFs.existsSync(arg),
        ),
      ];
      assert.ok(coreUncertain.retained.length > 1, "expected launch prompt evidence");
      const mailboxPath = env
        .filter((entry) => entry.startsWith("PI_HERDSMAN_MAILBOX="))
        .at(-1)
        ?.split("=")
        .slice(1)
        .join("=");
      assert.ok(mailboxPath);
      const envValue = (key: string) =>
        env
          .filter((entry) => entry.startsWith(key + "="))
          .at(-1)!
          .slice(key.length + 1);
      const label = envValue("PI_HERDSMAN_LABEL");
      if (label === "core-bound") {
        realMailbox.writeAgentStartupOutcome(mailboxPath, {
          version: 5,
          build: support.HERDSMAN_BUILD,
          status: "failed",
          stage: "definition",
          error: "definition failed",
          agentLabel: label,
          ownerSessionId: envValue("PI_HERDSMAN_OWNER_SESSION_ID"),
          workspaceId: envValue("PI_HERDSMAN_WORKSPACE_ID"),
          runId,
          paneId: "t2",
        });
        return { session: reservation, process: { address: "t2" } };
      }
      const mailboxEvidence = mailboxPath + "/synthetic-launch-evidence";
      support.realFs.writeFileSync(mailboxEvidence, "already-starting child");
      coreUncertain.retained.push(mailboxEvidence);
      throw new realCore.CoreA3LaunchUnverified(
        "Core A3 launch outcome unverified; preserve reservation and do not retry",
      );
    },
    async observeCoreA3Session() {
      assert.ok(coreSession, "unexpected Core observation");
      return { session: coreSession, server: { id: "scratch" }, process: { address: "t1" } };
    },
  },
});
const support = await import("./support.ts");
const { COORDINATOR_LAUNCH_FLAG } = await import("./coordinator-startup.ts");

test("Core scratch Lead startup takes only the exact session lock and rejects Coordinator intent", async (t) => {
  support.setLeadEnvironment();
  const previous = process.env.PI_HERDSMAN_CORE_A3;
  process.env.PI_HERDSMAN_CORE_A3 = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HERDSMAN_CORE_A3;
    else process.env.PI_HERDSMAN_CORE_A3 = previous;
    coreSession = undefined;
  });
  const sessionPath = join(support.testTmpRoot, "scratch-lead.jsonl");
  const lock = realLock.sessionActivationLockPath(sessionPath);
  const ctx = support.fakeContext();
  const notices: string[] = [];
  ctx.ui.notify = (message) => {
    notices.push(message);
  };
  const exec = async () => assert.fail("unexpected external command");
  const supervised = support.fakePi({
    exec,
    flagValues: new Map([[COORDINATOR_LAUNCH_FLAG, "intent"]]),
  });
  support.registerExtension!(supervised.pi as never);
  await supervised.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  assert.match(notices.at(-1)!, /does not support supervised Coordinator startup/);
  assert.equal(support.realFs.existsSync(lock), false);

  coreSession = { id: ctx.sessionManager.getSessionId(), path: sessionPath };
  const lead = support.fakePi({ exec });
  support.registerExtension!(lead.pi as never);
  const locks = () =>
    support.realFs
      .readdirSync(support.testTmpRoot, { recursive: true })
      .filter((entry) => entry.includes("coordinator-admission-"));
  const before = locks();
  try {
    await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
    assert.match(notices.at(-1)!, /ordinary Flexible Lead binding verified/);
    assert.equal(support.realFs.existsSync(lock), true);
    assert.deepEqual(locks(), before);
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    for (const handler of lead.events.get("before_agent_start")!) await handler(event, ctx);
    assert.match(event.systemPromptOptions.sections.agent_definitions!, /"name":"scout"/);
    assert.ok(event.systemPromptOptions.sections.pi_herdsman_lead_execution);
    assert.deepEqual(
      lead.tools.map((tool) => tool.name),
      ["delegate_agent"],
    );
  } finally {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
  }
  assert.equal(support.realFs.existsSync(lock), false);
});

test("Core launch refusal leaves no delegation locks, mailbox, evidence or reserved session", async (t) => {
  support.setLeadEnvironment();
  const previous = process.env.PI_HERDSMAN_CORE_A3;
  process.env.PI_HERDSMAN_CORE_A3 = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HERDSMAN_CORE_A3;
    else process.env.PI_HERDSMAN_CORE_A3 = previous;
  });
  const pi = support.fakePi({ exec: async () => assert.fail("unexpected external command") });
  support.registerExtension!(pi.pi as never);
  const delegate = pi.tools.find((tool) => tool.name === "delegate_agent");
  assert.ok(delegate);
  const durablePaths = () =>
    [support.testTmpRoot, support.PI_AGENT_ROOT].map((root) =>
      support.realFs.readdirSync(root, { recursive: true }).sort(),
    );
  const before = durablePaths();
  const result = await delegate.execute(
    "core-refusal",
    { definition: "scout", label: "core-refusal", task: "Read the assignment." },
    undefined,
    undefined,
    support.fakeContext(),
  );
  assert.equal(result.details.ok, false);
  assert.match(result.details.error.message, /native launch transport unavailable/);
  assert.deepEqual(durablePaths(), before);
});

test("a bound Core failure reserves its own label; an unverified dispatch fences further launches", async (t) => {
  support.setLeadEnvironment();
  const previous = process.env.PI_HERDSMAN_CORE_A3;
  process.env.PI_HERDSMAN_CORE_A3 = "1";
  const ctx = { ...support.fakeContext(), cwd: support.testTmpRoot };
  const sessionDir = support.realFs.mkdtempSync(join(ctx.cwd, "core-uncertain-"));
  coreSession = { id: ctx.sessionManager.getSessionId(), path: join(sessionDir, "lead.jsonl") };
  coreUncertain = { sessionDir, attempts: 0, retained: [] };
  const lead = support.fakePi({ exec: async () => assert.fail("unexpected external command") });
  support.registerExtension!(lead.pi as never);
  t.after(async () => {
    await lead.events.get("session_shutdown")![0]!({}, ctx);
    if (previous === undefined) delete process.env.PI_HERDSMAN_CORE_A3;
    else process.env.PI_HERDSMAN_CORE_A3 = previous;
    coreUncertain = undefined;
    coreSession = undefined;
  });
  await lead.events.get("session_start")![0]!({ reason: "startup" }, ctx);
  const tool = lead.tools.find((item) => item.name === "delegate_agent")!;
  const delegate = (label: string) =>
    tool.execute(
      label,
      { definition: "scout", label, task: "Test only." },
      undefined,
      undefined,
      ctx,
    );
  const boundFailure = await delegate("core-bound");
  assert.match(boundFailure.details.error.message, /initialization failed: definition failed/);
  assert.match((await delegate("core-bound")).details.error.message, /label already exists/);
  assert.equal(coreUncertain.attempts, 1);
  const result = await delegate("core-uncertain");
  assert.match(result.details.error.message, /preserving lane evidence.*launch outcome unverified/);
  for (const [index, path] of coreUncertain.retained.entries())
    assert.equal(support.realFs.existsSync(path), true, "retained launch input " + index);
  const retry = await delegate("core-uncertain-retry");
  assert.match(retry.details.error.message, /unverified launch.*do not retry/);
  assert.equal(coreUncertain.attempts, 2);
});

test("startup hands one held assignment-lock claim through task publication", async (t) => {
  support.setLeadEnvironment();
  const label = "deterministic-startup-lock";
  const startup = support.startupExecutor(label, () => support.DEFAULT_PI_SESSION_ID);
  assignmentMailbox = startup.mailbox;
  let releaseChildLock: (() => void) | undefined;
  let agentGetCount = 0;
  const pi = support.fakePi({
    exec: async (command, args, options) => {
      const result = await startup.exec(command, args, options);
      if (command === "herdr" && args[0] === "agent" && args[1] === "start") {
        assignmentClaims.delete(startup.mailbox);
        releaseChildLock = realLock.claimProcessLock(realLock.assignmentLockPath(startup.mailbox));
      }
      if (command === "herdr" && args[0] === "agent" && args[1] === "get") agentGetCount++;
      return result;
    },
  });
  const context = support.fakeContext();
  support.registerExtension!(pi.pi as never);
  const sessionStart = pi.events.get("session_start")?.[0];
  assert.ok(sessionStart, "session_start handler was not registered");
  await sessionStart(undefined, context);
  try {
    const resultPromise = pi.tools
      .find((tool) => tool.name === "delegate_agent")!
      .execute(
        "id",
        { definition: "agent", label, task: "publish under retained lock" },
        undefined,
        undefined,
        context,
      );

    await t.waitFor(() => {
      assert.ok(releaseChildLock, "child did not hold its startup lock");
      assert.ok(
        agentGetCount >= 2,
        "initial submission must finish integration validation while the child lock is held",
      );
    });
    assert.throws(() => realLock.claimProcessLock(realLock.assignmentLockPath(startup.mailbox)));
    const release = releaseChildLock;
    assert.ok(release, "child lock release was not captured");
    release();
    releaseChildLock = undefined;

    const result = await resultPromise;
    assert.equal(result.details.ok, true, JSON.stringify(result.details));
  } finally {
    releaseChildLock?.();
    pi.events.get("session_shutdown")?.[0]();
    startup.stopMailboxConsumer();
    support.resetAgentMailbox(startup.mailbox);
    assignmentClaims.delete(startup.mailbox);
    assignmentMailbox = undefined;
  }
});
