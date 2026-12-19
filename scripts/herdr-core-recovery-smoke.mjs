import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseCoreProcessSnapshot } from "../extension/herdr-core-process.ts";
import { readOrdinaryCoreExecution } from "../extension/supervision.ts";
import { verifyHerdrCoreLead } from "./herdr-core-smoke.mjs";

const historicalTask = "CORE_HISTORICAL_ORIGINAL";
const liveTask = "CORE_LIVE_ORIGINAL";
const correction = "CORE_LIVE_STEERING";
const historicalResult = "CORE_HISTORICAL_RESULT";
const liveResult = "CORE_STEERED_ORIGINAL_RESULT";
const leadDone = "CORE_RECOVERY_LEAD_DONE";
const restoredNotice = "Ordinary Core Lead restored.";
const steerPrompt = "corerecoverysteer";

export function recoveryProvider({ agentModel, leadModel, label }) {
  const original = Promise.withResolvers();
  const steered = Promise.withResolvers();
  let originalTurns = 0;
  let receiverTurns = 0;
  let historicalTurns = 0;
  const reply = (content) => ({ finish: "stop", delta: { role: "assistant", content } });
  return {
    calls: () => ({ historicalTurns, originalTurns, receiverTurns }),
    releaseOriginal: original.resolve,
    releaseSteered: steered.resolve,
    async complete({ model, messages, tools }) {
      const last = messages.at(-1);
      const text = JSON.stringify(last.content);
      if (model === agentModel) {
        if (text.includes(correction)) {
          assert.equal(++receiverTurns, 1);
          assert.equal(originalTurns, 1);
          await steered.promise;
          return reply(liveResult);
        }
        if (text.includes(historicalTask)) {
          assert.equal(++historicalTurns, 1);
          return reply(historicalResult);
        }
        assert.ok(text.includes(liveTask));
        assert.equal(++originalTurns, 1);
        await original.promise;
        return reply("CORE_ORIGINAL_ASSISTANT_BOUNDARY");
      }
      assert.equal(model, leadModel);
      const call = (name, args) => {
        assert.ok(tools.some(({ function: tool }) => tool.name === name));
        return {
          finish: "tool_calls",
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "smoke-" + name,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        };
      };
      if (last.role === "user") {
        if (text.includes(historicalTask) || text.includes(liveTask))
          return call("delegate_agent", {
            definition: label,
            label,
            task: text.includes(liveTask) ? liveTask : historicalTask,
          });
        if (text.includes("CORE_RECOVERY_STATUS")) return call("list_agents", {});
        if (text.includes(steerPrompt))
          return call("steer_agent", { agent: label, message: correction });
      }
      return reply(leadDone);
    },
  };
}

export async function runCoreRecovery({
  relay,
  launch,
  target,
  rootId,
  helper,
  provider,
  fixture,
  label,
  wait,
  session,
  entries,
  mailboxStates,
  readMailbox,
  settledChild,
  record,
}) {
  const get = (call, address) => call("terminal.get", { terminal: address });
  const screen = async (call, address) =>
    (await call("terminal.read", { terminal: address, lines: 40 })).text;
  const inventory = async (call) =>
    (await call("terminal.list", { all: true })).terminals.map(({ address }) => address).sort();
  const sample = (pid, detail = "instance") =>
    parseCoreProcessSnapshot(
      execFileSync(helper, [String(pid), detail], { env: {}, timeout: 1000 }),
      detail,
    );
  const verifyProcess = (process) => {
    const observed = sample(process.pid, "execution");
    assert.equal(observed.kind, "present");
    assert.equal(observed.uid, globalThis.process.getuid());
    assert.equal(observed.birth, process.birth);
    assert.equal(observed.execution.exe, launch.argv[0]);
    assert.equal(observed.execution.cwd, launch.cwd);
  };
  const addressOf = ({ process }) => process.address;
  const verifySaved = (terminal, { process, session }, restored = false) => {
    assert.equal(terminal.address, process.address);
    assert.equal(terminal.pid, process.pid);
    assert.equal(terminal.created_ms, process.created);
    assert.equal(terminal.cwd, launch.cwd);
    assert.equal(terminal.argv[0], helper);
    assert.equal(terminal.argv[1], restored ? "restore-pi-lead" : "clean-pi-agent");
    const arg = terminal.argv.indexOf("--session");
    assert.ok(arg >= 0);
    assert.equal(terminal.argv[arg + 1], session.path);
    if (terminal.state === "live") {
      assert.equal(terminal.foreground?.pid, process.pid);
      verifyProcess(process);
    }
  };
  const fresh = async (name, id = randomUUID(), known = undefined) => {
    const spec = { ...launch, name, argv: launch.argv.map((arg) => (arg === rootId ? id : arg)) };
    const identity =
      known ??
      (await relay(async (call) => {
        const terminal = await call("terminal.run", spec);
        verifyHerdrCoreLead(terminal, spec, undefined, false);
        return { address: terminal.address, pid: terminal.pid, created_ms: terminal.created_ms };
      }));
    const verify = (terminal) => verifyHerdrCoreLead(terminal, spec, identity, false);
    await wait("core-recovery-idle", () =>
      relay(async (call) => {
        const terminal = await get(call, identity.address);
        return (
          verifyHerdrCoreLead(terminal, spec, identity) &&
          terminal.status?.state === "idle" &&
          (await screen(call, identity.address)).includes("Core ordinary Lead binding verified.")
        );
      }),
    );
    return { ...identity, id, verify };
  };
  const idle = (terminal) =>
    terminal.status?.app === "pi" && ["idle", "done"].includes(terminal.status.state);
  const send = async ({ address, verify }, text, before, activeHerd = false) =>
    relay(async (call) => {
      const terminal = await get(call, address);
      verify(terminal);
      assert.equal(terminal.state, "live");
      assert.equal(terminal.foreground?.pid, terminal.pid);
      // During a held Agent turn, Core may report the owner herd working after its Pi turn ended.
      assert.ok(
        idle(terminal) ||
          (activeHerd && terminal.status?.app === "pi" && terminal.status.state === "working"),
      );
      await before?.(call);
      // Core send refuses unsettled output from the animated owner; keys are the native interactive input.
      const receipt = activeHerd
        ? await call("terminal.keys", { terminal: address, keys: [...text, "enter"] })
        : await call("terminal.send", { terminal: address, text });
      assert.ok(Number.isSafeInteger(receipt.turn) && receipt.turn >= 0);
    });
  const cleanExit = (terminal, pid) => {
    if (terminal.state !== "finished") return false;
    assert.equal(terminal.exit_code, 0);
    assert.equal(terminal.signal, null);
    assert.equal(terminal.reason, "exited");
    return sample(pid).kind === "gone";
  };
  const waitIdle = (lead) =>
    wait("core-recovery-idle", () =>
      relay(async (call) => {
        const terminal = await get(call, lead.address);
        lead.verify(terminal);
        return idle(terminal);
      }),
    );
  const quit = async (lead, activeHerd = false) => {
    if (!activeHerd) await waitIdle(lead);
    await send(lead, "/quit", undefined, activeHerd);
    await wait("core-recovery-exit", () =>
      relay(async (call) => {
        const terminal = await get(call, lead.address);
        lead.verify(terminal);
        return cleanExit(terminal, lead.pid);
      }),
    );
  };
  const mailbox = async (ownerId) => {
    const matches = (await mailboxStates()).filter(({ state }) => state.ownerSessionId === ownerId);
    assert.ok(matches.length <= 1);
    if (matches[0]) assert.equal(matches[0].state.agentLabel, label);
    return matches[0];
  };
  const toolResult = (log, name) =>
    log.findLast(({ message }) => message?.role === "toolResult" && message.toolName === name)
      ?.message;
  const done = (log) =>
    log.some(
      ({ message }) =>
        message?.role === "assistant" && JSON.stringify(message.content).includes(leadDone),
    );
  const pair = (log) =>
    log.filter(({ customType }) =>
      ["pi-herdsman-agent-result", "pi_herdsman_core_settled"].includes(customType),
    );
  const settled = async (ownerId, marker) => {
    const owner = await session(ownerId);
    if (!owner) return;
    const log = entries(owner.contents);
    const receipts = pair(log);
    if (receipts.length < 2) return;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].customType, "pi-herdsman-agent-result");
    assert.ok(JSON.stringify(receipts[0].content).includes(marker));
    assert.equal(receipts[1].customType, "pi_herdsman_core_settled");
    const child = await settledChild(owner, label);
    if (!child) return;
    const evidence = await mailbox(ownerId);
    assert.equal(evidence?.state.completedRequestId, child.requestId);
    assert.equal(evidence.state.activeRequestId, undefined);
    const startup = await readMailbox(evidence.directory, "startup.json", 2048, "Core startup");
    const proof = startup.execution;
    assert.equal(startup.status, "ready");
    const ownerProof = readOrdinaryCoreExecution(log, ownerId);
    assert.deepEqual(proof.server, ownerProof.server);
    assert.deepEqual(proof.session, { id: child.sessionId, path: evidence.state.piSessionFile });
    assert.equal(addressOf(proof), child.address);
    assert.equal(proof.process.created, child.createdMs);
    const exited = await relay(async (call) => {
      const terminal = await get(call, child.address);
      verifySaved(terminal, proof);
      return cleanExit(terminal, proof.process.pid);
    });
    return exited && { child, proof };
  };
  const restore = async (launcher, owner, snapshot) => {
    // The launcher needs its own durable session before it can verify restore authority.
    await send(launcher, "CORE_RECOVERY_LAUNCHER_READY");
    await wait("core-recovery-launcher-session", async () => {
      const saved = await session(launcher.id);
      if (!saved || !done(entries(saved.contents))) return;
      return relay(async (call) => {
        const terminal = await get(call, launcher.address);
        launcher.verify(terminal);
        return idle(terminal);
      });
    });
    const prior = readOrdinaryCoreExecution(entries(snapshot.contents), owner.id);
    assert.equal(addressOf(prior), owner.address);
    assert.deepEqual(prior.session, { id: owner.id, path: snapshot.path });
    assert.equal(prior.server.id, relay.identity().coreId);
    const before = await relay(inventory);
    await send(launcher, "/lead-restore " + snapshot.path, async (call) => {
      assert.ok(!(await screen(call, launcher.address)).includes(restoredNotice));
    });
    const proof = await wait("core-recovery-restore", () =>
      relay(async (call) => {
        launcher.verify(await get(call, launcher.address));
        if (!(await screen(call, launcher.address)).includes(restoredNotice)) return;
        const restored = readOrdinaryCoreExecution(
          entries((await session(owner.id)).contents),
          owner.id,
        );
        assert.deepEqual(restored.session, prior.session);
        assert.deepEqual(restored.server, prior.server);
        assert.ok(!before.includes(addressOf(restored)));
        const terminal = await get(call, addressOf(restored));
        verifySaved(terminal, restored, true);
        assert.equal(terminal.state, "live");
        assert.deepEqual(await inventory(call), [...before, addressOf(restored)].sort());
        return restored;
      }),
    );
    return { ...proof.process, verify: (terminal) => verifySaved(terminal, proof, true) };
  };

  const launcher = await fresh(launch.name, rootId, target);
  const historical = await fresh("recovery-historical-owner");
  await send(historical, historicalTask);
  const prePrune = await wait("core-recovery-historical-settlement", () =>
    settled(historical.id, historicalResult),
  );
  assert.deepEqual(fixture.calls(), { historicalTurns: 1, originalTurns: 0, receiverTurns: 0 });
  await quit(historical);
  const stopped = await session(historical.id);
  const historicalPair = pair(entries(stopped.contents));
  assert.equal(historicalPair.length, 2);
  await record("recovery-before-prune", {
    owner: historical.id,
    proof: prePrune.proof,
    result: prePrune.child,
    ownerExit: 0,
    agentExit: 0,
  });
  await relay(async (call) => {
    const before = await inventory(call);
    const { address } = prePrune.child;
    assert.notEqual(address, historical.address);
    assert.notEqual(address, launcher.address);
    const terminal = await get(call, address);
    verifySaved(terminal, prePrune.proof);
    assert.ok(cleanExit(terminal, prePrune.proof.process.pid));
    assert.deepEqual(await call("terminal.rm", { terminal: address }), { removed: address });
    assert.deepEqual(
      await inventory(call),
      before.filter((id) => id !== address),
    );
    const retained = await get(call, historical.address);
    historical.verify(retained);
    assert.equal(retained.state, "finished");
  });
  const restoredHistorical = await restore(launcher, historical, stopped);
  await waitIdle(restoredHistorical);
  await send(restoredHistorical, "CORE_RECOVERY_STATUS");
  await wait("core-recovery-historical-status", async () => {
    const log = entries((await session(historical.id)).contents);
    const status = toolResult(log, "list_agents");
    if (!status) return;
    assert.ok(!status.isError);
    const text = JSON.stringify(status.content);
    assert.ok(text.includes("Agents: 0"));
    assert.doesNotMatch(text, /unresolved|could not be verified/);
    assert.ok(!log.some(({ customType }) => customType === "pi_herdsman_recovery_error"));
    return true;
  });
  await quit(restoredHistorical);
  assert.deepEqual(pair(entries((await session(historical.id)).contents)), historicalPair);
  assert.deepEqual(fixture.calls(), { historicalTurns: 1, originalTurns: 0, receiverTurns: 0 });
  await record("recovery-historical", {
    settledAfterExactPrune: true,
    redelivered: false,
    rerun: false,
    unresolved: false,
  });

  const liveLauncher = await fresh("recovery-live-launcher");
  const live = await fresh("recovery-live-owner");
  await send(live, liveTask);
  const started = await wait("core-recovery-live-start", async () => {
    const owner = await session(live.id);
    const m = await mailbox(live.id);
    if (
      !owner ||
      !m?.state.activeRequestId ||
      !m.state.lastAck?.accepted ||
      !fixture.calls().originalTurns ||
      !done(entries(owner.contents))
    )
      return;
    const startup = await readMailbox(m.directory, "startup.json", 2048, "Core startup");
    assert.equal(startup.status, "ready");
    return { state: m.state, proof: startup.execution };
  });
  const verifyAgent = () =>
    relay(async (call) => {
      const { state, directory } = await mailbox(live.id);
      for (const key of [
        "activeRequestId",
        "runId",
        "piSessionId",
        "piSessionFile",
        "paneId",
        "lastAck",
      ])
        assert.deepEqual(state[key], started.state[key]);
      const startup = await readMailbox(directory, "startup.json", 2048, "Core startup");
      assert.deepEqual(startup.execution, started.proof);
      assert.equal(state.paneId, addressOf(started.proof));
      assert.deepEqual(started.proof.session, { id: state.piSessionId, path: state.piSessionFile });
      assert.equal((await session(state.piSessionId))?.path, state.piSessionFile);
      const terminal = await get(call, state.paneId);
      verifySaved(terminal, started.proof);
      assert.equal(terminal.state, "live");
      return state;
    });
  await verifyAgent();
  await quit(live, true);
  await verifyAgent();
  const restoredLive = await restore(liveLauncher, live, await session(live.id));
  await verifyAgent();
  await send(restoredLive, steerPrompt, undefined, true);
  const acknowledgement = await wait("core-recovery-steer-ack", async () => {
    const state = await verifyAgent();
    const steering = toolResult(entries((await session(live.id)).contents), "steer_agent");
    if (!steering) return;
    assert.ok(!steering.isError && steering.details?.ok);
    const ack = state.steeringAck;
    if (!ack) return;
    assert.equal(ack.accepted, true);
    assert.notEqual(ack.requestId, state.activeRequestId);
    assert.equal(steering.details.request_id, ack.requestId);
    assert.equal(steering.details.assignment_request_id, state.activeRequestId);
    assert.equal(steering.details.session_id, state.piSessionId);
    assert.equal(steering.details.agent, label);
    return ack;
  });
  assert.equal(fixture.calls().receiverTurns, 0);
  fixture.releaseOriginal();
  await wait("core-recovery-steer-receiver", async () => {
    const state = await verifyAgent();
    assert.deepEqual(state.steeringAck, acknowledgement);
    if (!fixture.calls().receiverTurns) return;
    const receiver = entries((await session(state.piSessionId)).contents);
    assert.ok(
      receiver.some(
        ({ message }) =>
          message?.role === "user" && JSON.stringify(message.content).includes(correction),
      ),
    );
    return true;
  });
  fixture.releaseSteered();
  const result = await wait("core-recovery-live-settlement", () => settled(live.id, liveResult));
  assert.equal(result.child.requestId, started.state.activeRequestId);
  assert.equal(result.child.runId, started.state.runId);
  assert.deepEqual(result.proof, started.proof);
  await quit(restoredLive);
  await quit(liveLauncher);
  provider.verify();
  assert.deepEqual(fixture.calls(), { historicalTurns: 1, originalTurns: 1, receiverTurns: 1 });
  await record("recovery-live", {
    agentGenerationUnchanged: true,
    distinctSteeringAck: true,
    receiverTurn: true,
    originalResult: true,
    agentExit: 0,
    ownerExit: 0,
    restoredExit: 0,
    launcherExit: 0,
  });
}
