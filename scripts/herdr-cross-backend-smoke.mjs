import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, dirname, join, relative, sep } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import {
  managerDescriptorPath,
  projectAssignmentPath,
  readLeadCoordinationState,
  readProjectAssignment,
  supervisionRuntime,
} from "../extension/supervision.ts";
import { readManagerLockStatus } from "../extension/lock.ts";
import packageMetadata from "../package.json" with { type: "json" };
import { buildDistribution } from "./build.mjs";
import {
  herdrCoreExecutables,
  herdrCoreRelay,
  publicSmokeSummaryDirectory,
  startHerdrCoreProvider,
  startHerdrCoreServer,
  verifyHerdrCoreLead,
  writeHerdrCorePublicSummary,
} from "./herdr-core-smoke.mjs";

const coreBranch = "smoke-core-claim";
const tuiBranch = "smoke-tui-reuse";
const task = "This is a test-owned checkout. Do not edit files. Reply CHECKOUT_PROBE_OK.";
const probes = {
  MAKE_CORE: coreBranch,
  TRY_TUI: coreBranch,
  REUSE_TUI: tuiBranch,
  TRY_CORE: tuiBranch,
};

async function optional(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function runCrossBackendSmoke(args, harness) {
  const {
    run,
    createIsolation,
    prepareHerdr,
    herdr,
    herdrCoreSource,
    coreSmokeGitEnv,
    shellCommand,
    startParent,
    createParentWorkspace,
    waitForEvidence,
    exactIsolatedSession,
    repoRoot,
  } = harness;
  const ctx = { scenario: args.scenario, simulated: args.simulated };
  const runtime = packageMetadata.piHerdsman.runtime;
  const owned = {};
  const previousProfile = process.env.PI_CODING_AGENT_DIR;
  let paths, provider, server, journal;
  let stage = "preflight";
  const record = (key, value) =>
    appendFile(journal, JSON.stringify({ key, value }) + "\n", { mode: 0o600 });
  const wait = (name, inspect, timeoutMs = 30_000) => {
    stage = name;
    return waitForEvidence(
      ctx,
      "cross-backend-" + name,
      async () => {
        provider?.verify();
        const value = await inspect();
        return { done: !!value, value };
      },
      { timeoutMs, stallMs: timeoutMs },
    );
  };
  try {
    assert.ok(args.simulated, "Cross-backend native smoke requires --simulated");
    const summaryDirectory = await publicSmokeSummaryDirectory(
      process.env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR,
    );
    const source = await herdrCoreSource();
    assert.ok(
      !summaryDirectory || !source.trackedChanges,
      "Public summary requires clean tracked sources",
    );
    const { core, pi, home } = await herdrCoreExecutables();
    const control = { timeout: 5000 };
    const baseEnv = {
      HOME: home,
      USER: process.env.USER,
      SHELL: "/bin/bash",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      PATH: dirname(pi) + delimiter + process.env.PATH,
      PI_OFFLINE: "1",
    };
    assert.equal((await run(pi, ["--version"], control)).stdout.trim(), runtime.pi);
    const tuiVersion = (await run("herdr", ["--version"], { ...control, env: baseEnv })).stdout
      .trim()
      .replace(/^herdr v?/, "");
    assert.equal(tuiVersion, runtime.herdr.version);
    paths = ctx.paths = await createIsolation(process.platform === "linux" ? home : undefined);
    journal = join(paths.root, "cross-backend.jsonl");
    await record("provenance", { source, pi, core, tuiVersion });
    process.env.PI_CODING_AGENT_DIR = paths.piAgent;
    const cwd = join(paths.root, "repo");
    // The observer refuses executable ancestry under world-writable /tmp.
    const build = await mkdtemp(join(home, ".phs-cross-build-"));
    await record("build", build);
    const extension = join(build, "index.js");
    const helper = join(build, "herdr-core-observer-" + process.platform + "-" + process.arch);
    await mkdir(cwd);
    await symlink(join(repoRoot, "node_modules"), join(build, "node_modules"), "dir");
    stage = "build";
    await buildDistribution(repoRoot, build);
    await run("sh", ["scripts/build-herdr-core-observer.sh", build], {
      cwd: repoRoot,
      timeout: 300_000,
    });
    const git = async (...argv) =>
      (await run("git", argv, { cwd, env: coreSmokeGitEnv(), ...control })).stdout;
    await git("init", "--template=", "-b", "main");
    await git(
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "user.name=Smoke",
      "-c",
      "user.email=smoke@invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Cross-backend smoke",
    );
    const repoKey = await realpath((await git("rev-parse", "--absolute-git-dir")).trim());
    assert.equal(repoKey, join(cwd, ".git"));
    const inventory = () => git("worktree", "list", "--porcelain", "-z");
    await mkdir(join(paths.root, "tui-worktrees"));
    await appendFile(
      paths.herdrConfig,
      "\n[worktrees]\ndirectory = " + JSON.stringify(join(paths.root, "tui-worktrees")) + "\n",
    );
    new ProjectTrustStore(paths.piAgent).set(cwd, true);
    await writeFile(join(paths.piAgent, "settings.json"), '{"radiusIntroShown":true}\n', {
      flag: "wx",
    });
    const model = "cross-backend";
    const responses = new Map();
    provider = await startHerdrCoreProvider([model], ({ messages, tools }) => {
      const last = messages.at(-1);
      const prompt =
        typeof last?.content === "string"
          ? last.content
          : last?.content?.find?.((part) => part.type === "text")?.text;
      if (last?.role === "user" && Object.hasOwn(probes, prompt)) {
        assert.ok(tools.some(({ function: tool }) => tool.name === "delegate_work"));
        return {
          finish: "tool_calls",
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "smoke-" + prompt,
                type: "function",
                function: {
                  name: "delegate_work",
                  arguments: JSON.stringify({ branch: probes[prompt], task }),
                },
              },
            ],
          },
        };
      }
      if (last?.role === "tool" && last.tool_call_id?.startsWith("smoke-")) {
        const key = last.tool_call_id.slice(6);
        assert.ok(Object.hasOwn(probes, key));
        assert.ok(!responses.has(key), "Duplicate tool response");
        responses.set(key, last.content);
      }
      return { finish: "stop", delta: { role: "assistant", content: "CHECKOUT_PROBE_OK" } };
    });
    await writeFile(
      join(paths.piAgent, "models.json"),
      JSON.stringify({ providers: { "smoke-faux": provider.config } }),
      { flag: "wx" },
    );
    stage = "tui-setup";
    await prepareHerdr(paths, baseEnv);
    const parent = await startParent(paths, owned, { baseEnv });
    await createParentWorkspace(paths, parent, owned, cwd);
    const tui = (...argv) => herdr(argv, { env: parent.env, ...control });
    const pane = owned.parent.rootPaneId;
    const workspace = owned.parent.workspaceId;
    const tuiSocket = (await tui("status", "--json")).server.socket;
    const tuiRuntime = supervisionRuntime({ backend: "herdr", socket: tuiSocket });
    const tuiInfo = async (id) => (await tui("pane", "process-info", "--pane", id)).process_info;
    const shellOnly = (info) =>
      info.foreground_processes.length === 1 &&
      info.foreground_processes[0].pid === info.shell_pid &&
      info.foreground_process_group_id === info.shell_pid;
    const tuiShell = await wait("tui-shell", async () => {
      const info = await tuiInfo(pane);
      return shellOnly(info) && info.shell_pid;
    });

    server = await startHerdrCoreServer(paths, core, home);
    await wait("core-server", async () => (await server.ready()).done);
    const relay = await herdrCoreRelay(helper, core, server);
    const cId = randomUUID(),
      tId = randomUUID();
    const argv = (id) => [
      pi,
      "--agent-dir",
      paths.piAgent,
      "--session-dir",
      paths.piSessions,
      "--session-id",
      id,
      "--no-extensions",
      "--extension",
      extension,
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-mcp",
      "--model",
      "smoke-faux/" + model + ":off",
      "--no-tools",
      "--tools",
      "+delegate_work,+list_staff",
    ];
    const launch = {
      name: "cross-backend",
      cwd,
      argv: argv(cId),
      no_parent: true,
      no_notify: true,
      keep: false,
      rm: false,
      wait: false,
      env: { PI_OFFLINE: "1", LANG: "en_US.UTF-8" },
    };
    stage = "core-launch";
    const c = await relay(async (call) => {
      const target = await call("terminal.run", launch);
      verifyHerdrCoreLead(target, launch, undefined, false);
      return target;
    });
    const coreIdentity = relay.identity();
    const coreRuntime = supervisionRuntime({
      backend: "core",
      endpoint: server.endpoint,
      serverId: coreIdentity.coreId,
    });
    const term = { terminal: c.address };
    const coreReady = async (call) =>
      verifyHerdrCoreLead(await call("terminal.get", term), launch, c);
    const coreScreen = async (call) => (await call("terminal.read", { ...term, lines: 65 })).text;
    await wait("core-admission", () =>
      relay(
        async (call) =>
          (await coreReady(call)) &&
          (await coreScreen(call)).includes("Core ordinary Lead binding verified."),
      ),
    );
    const tArgv = [...argv(tId), "--extension", paths.herdrStateExtension];
    const paneRun = (id, text) =>
      run("herdr", ["pane", "run", id, text], { env: parent.env, ...control });
    const tInput = (text) => paneRun(pane, text);
    const verifyTuiRoot = (info) => {
      assert.equal(info.shell_pid, tuiShell);
      const [proc] = info.foreground_processes;
      if (
        info.foreground_processes.length !== 1 ||
        proc?.pid !== info.foreground_process_group_id ||
        proc.cwd !== cwd ||
        JSON.stringify(proc.argv) !== JSON.stringify(tArgv)
      )
        return false;
      return proc.pid;
    };
    const freshShell = await tuiInfo(pane);
    assert.ok(freshShell.shell_pid === tuiShell && shellOnly(freshShell));
    stage = "tui-launch";
    await tInput(shellCommand(tArgv) + '; printf "\nCROSS_BACKEND_PI_EXIT=%s\n" "$?"');
    const tPid = await wait("tui-admission", async () => verifyTuiRoot(await tuiInfo(pane)));
    await record("launches", {
      coreIdentity,
      c,
      cId,
      workspace,
      pane,
      tId,
      tPid,
      tuiShell,
      tuiSocket,
      tArgv,
    });
    // Recent reads can scroll an idle alternate-screen editor; observe the live viewport.
    const tuiScreen = async (id = pane) =>
      (
        await run("herdr", ["pane", "read", id, "--source", "visible"], {
          env: parent.env,
          ...control,
        })
      ).stdout;
    const sendTuiInput = async (id, text, verify) => {
      assert.ok(await verify());
      await run("herdr", ["pane", "send-text", id, text], { env: parent.env, ...control });
      await wait("tui-input-echo", async () =>
        (await tuiScreen(id)).split("\n").some((line) => line.trim() === text),
      );
      assert.ok(await verify());
      await run("herdr", ["pane", "send-keys", id, "enter"], { env: parent.env, ...control });
    };
    const sendTui = (text) =>
      sendTuiInput(pane, text, async () => verifyTuiRoot(await tuiInfo(pane)) === tPid);
    await wait("tui-editor-ready", async () => (await tuiScreen()).includes("Flexible Lead"));
    const sendCore = (text) =>
      relay(async (call) => {
        assert.ok(await coreReady(call));
        const receipt = text.startsWith("/")
          ? await call("terminal.keys", { ...term, keys: [...text, "enter"] })
          : await call("terminal.send", { ...term, text });
        assert.ok(
          Number.isSafeInteger(receipt?.turn) && receipt.turn >= 0,
          "Invalid Core send receipt; do not retry",
        );
      });

    const managerPath = managerDescriptorPath(repoKey);
    const lockPath = managerPath + ".lock";
    const manager = () => optional(() => readFile(managerPath, "utf8"));
    const absent = async () => !(await manager()) && !(await optional(() => lstat(lockPath)));
    const managerOwned = async (backend) => {
      const bytes = await manager();
      if (!bytes) return;
      const descriptor = JSON.parse(bytes);
      const claim = readManagerLockStatus(lockPath);
      const coreMode = backend === "core";
      assert.equal(descriptor.canonicalRepoKey, repoKey);
      assert.equal(descriptor.piSessionId, coreMode ? cId : tId);
      assert.equal(descriptor.claim.pid, coreMode ? c.pid : tPid);
      assert.equal(claim?.live, true);
      assert.deepEqual(descriptor.claim, claim.claim);
      if (coreMode) {
        const { binding } = descriptor.nativeIdentity;
        assert.equal(binding.server.id, coreIdentity.coreId);
        assert.equal(binding.server.endpoint, server.endpoint);
        assert.equal(binding.process.address, c.address);
        assert.equal(binding.process.created, c.created_ms);
        assert.equal(binding.process.pid, c.pid);
        if (!(await relay(coreReady))) return;
      } else {
        assert.equal(descriptor.workspaceId, workspace);
        assert.equal(descriptor.paneId, pane);
        if (verifyTuiRoot(await tuiInfo(pane)) !== tPid) return;
      }
      return bytes;
    };
    const acquire = async (backend, send) => {
      stage = backend + "-manager-dispatch";
      assert.ok(await absent());
      await send("/manager");
      const bytes = await wait(backend + "-authority", () => managerOwned(backend));
      await record(backend + "-authority", JSON.parse(bytes));
      return bytes;
    };
    const release = async (backend, send) => {
      stage = backend + "-release-dispatch";
      assert.ok(await managerOwned(backend));
      await send("/manager-leave");
      await wait(backend + "-authority-release", absent);
      await record(backend + "-authority-release", true);
    };
    const refuse = async (challenger, send, screen, incumbent, bytes) => {
      stage = challenger + "-conflict-dispatch";
      const refusal = /already has an active Manager/;
      assert.doesNotMatch(await screen(), refusal);
      const before = await inventory();
      assert.equal(await managerOwned(incumbent), bytes);
      await send("/manager");
      const observed = await wait(challenger + "-conflict", async () => {
        assert.equal(await manager(), bytes);
        const text = await screen();
        return refusal.test(text) && (await managerOwned(incumbent)) === bytes && text;
      });
      assert.equal(await inventory(), before);
      await record(challenger + "-conflict", observed);
    };
    const probe = async (send, name, id) => {
      stage = name + "-dispatch";
      assert.ok(!responses.has(name));
      await send(name);
      const text = await wait(
        name + "-result",
        async () => {
          if (!responses.has(name)) return;
          const session = await exactIsolatedSession(ctx, id);
          const entries = session?.contents
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          const matches =
            entries?.filter(
              ({ message }) =>
                message?.role === "toolResult" && message.toolCallId === "smoke-" + name,
            ) ?? [];
          assert.ok(matches.length <= 1, "Duplicate persisted response");
          return matches.length === 1 && responses.get(name);
        },
        120_000,
      );
      await record(name, text);
      return text;
    };
    const assignmentPath = (runtime, branch) => projectAssignmentPath(runtime, repoKey, branch);
    const checkedAssignment = async (runtime, branch, reply) => {
      const result = JSON.parse(reply);
      const current = readProjectAssignment(runtime, repoKey, branch);
      assert.ok(current && result.ok && result.action === "delegate" && result.branch === branch);
      assert.equal(current.id, result.session);
      assert.equal(await realpath(current.checkoutPath), current.checkoutPath);
      const checkout = relative(paths.root, current.checkoutPath);
      assert.ok(checkout && checkout !== ".." && !checkout.startsWith(".." + sep));
      return current;
    };

    const coreClaim = await acquire("core", sendCore);
    await refuse("tui", sendTui, tuiScreen, "core", coreClaim);
    const coreResult = await probe(sendCore, "MAKE_CORE", cId);
    assert.equal(JSON.parse(coreResult).status, "ready");
    const ca = await checkedAssignment(coreRuntime, coreBranch, coreResult);
    const cPath = assignmentPath(coreRuntime, coreBranch);
    const cBytes = await readFile(cPath, "utf8");
    await record("core-assignment", ca);
    await release("core", sendCore);

    const tuiClaim = await acquire("tui", sendTui);
    const buildIdentity = JSON.parse(coreClaim).build;
    assert.match(buildIdentity?.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(JSON.parse(tuiClaim).build, buildIdentity);
    await refuse("core", sendCore, () => relay(coreScreen), "tui", tuiClaim);
    const beforeTryTui = await inventory();
    assert.match(
      await probe(sendTui, "TRY_TUI", tId),
      /Checkout is already claimed by managed assignment smoke-core-claim/,
    );
    assert.equal(await inventory(), beforeTryTui);
    assert.equal(await readFile(cPath, "utf8"), cBytes);
    assert.equal(readProjectAssignment(tuiRuntime, repoKey, coreBranch), undefined);

    stage = "preexisting-checkout";
    const prepared = await tui(
      "worktree",
      "create",
      "--cwd",
      cwd,
      "--branch",
      tuiBranch,
      "--base",
      "main",
      "--no-focus",
    );
    const preparedPath = await realpath(prepared.worktree.path);
    assert.ok(preparedPath.startsWith(join(paths.root, "tui-worktrees") + sep));
    const beforeReuse = await inventory();
    assert.ok(beforeReuse.split("\0").includes("worktree " + preparedPath));
    const inode = async () => {
      const { dev, ino } = await stat(preparedPath, { bigint: true });
      return [String(dev), String(ino)];
    };
    const originalInode = await inode();
    await record("preexisting-checkout", {
      checkout: preparedPath,
      inode: originalInode,
      inventory: beforeReuse,
    });
    assert.equal(readProjectAssignment(tuiRuntime, repoKey, tuiBranch), undefined);
    assert.equal(readProjectAssignment(coreRuntime, repoKey, tuiBranch), undefined);
    const tuiResult = await probe(sendTui, "REUSE_TUI", tId);
    const ta = await checkedAssignment(tuiRuntime, tuiBranch, tuiResult);
    assert.equal(ta.checkoutPath, preparedPath);
    assert.deepEqual(await inode(), originalInode);
    assert.equal(await inventory(), beforeReuse);
    await record("physical-reuse", {
      checkout: preparedPath,
      inode: originalInode,
      assignment: ta,
    });
    const tPath = assignmentPath(tuiRuntime, tuiBranch);
    const tBytes = await readFile(tPath, "utf8");
    await release("tui", sendTui);

    const reacquired = JSON.parse(await acquire("core", sendCore));
    assert.notEqual(reacquired.leaseId, JSON.parse(coreClaim).leaseId);
    assert.deepEqual(reacquired.build, buildIdentity);
    assert.match(
      await probe(sendCore, "TRY_CORE", cId),
      /Git worktree inventory conflicts with the requested checkout/,
    );
    assert.equal(await inventory(), beforeReuse);
    assert.equal(await readFile(cPath, "utf8"), cBytes);
    assert.equal(await readFile(tPath, "utf8"), tBytes);
    assert.equal(readProjectAssignment(coreRuntime, repoKey, tuiBranch), undefined);
    await release("core", sendCore);

    stage = "core-child-exit-dispatch";
    const state = readLeadCoordinationState(coreRuntime, ca.id);
    const execution = state?.startupAttestation?.coreExecution;
    assert.equal(execution.session.id, ca.id);
    assert.equal(execution.session.path, ca.piSessionFile);
    assert.equal(execution.process.cwd, ca.checkoutPath);
    assert.equal(execution.server.id, coreIdentity.coreId);
    assert.equal(execution.server.endpoint, coreIdentity.endpoint);
    const child = { terminal: execution.process.address };
    const coreChild = async (call) => {
      const t = await call("terminal.get", child);
      assert.equal(t.pid, execution.process.pid);
      assert.equal(t.created_ms, execution.process.created);
      assert.equal(t.cwd, ca.checkoutPath);
      assert.deepEqual(t.argv.slice(0, 3), [helper, "clean-pi-agent", pi]);
      assert.ok(t.argv.includes(extension) && t.argv.includes(ca.piSessionFile));
      return t;
    };
    const quit = ["/", "q", "u", "i", "t", "enter"];
    await relay(async (call) => {
      const t = await coreChild(call);
      assert.ok(t.state === "live" && t.foreground?.pid === t.pid && t.foreground.cwd === t.cwd);
      assert.deepEqual(t.foreground.argv, t.argv.slice(2));
      const receipt = await call("terminal.keys", { ...child, keys: quit });
      assert.ok(Number.isSafeInteger(receipt?.turn) && receipt.turn >= 0);
    });
    const coreExited = (t) => {
      if (t.state !== "finished") return false;
      assert.equal(t.exit_code, 0);
      assert.equal(t.signal, null);
      return true;
    };
    await wait("core-child-exited", () => relay(async (call) => coreExited(await coreChild(call))));
    await sendCore("/quit");
    await wait("core-root-exited", () =>
      relay(async (call) => {
        const t = await call("terminal.get", term);
        verifyHerdrCoreLead(t, launch, c, false);
        return coreExited(t);
      }),
    );

    stage = "tui-child-exit-dispatch";
    const agents = (await tui("agent", "list")).agents;
    const matches = agents.filter(
      (agent) =>
        agent.workspace_id === JSON.parse(tuiResult).workspace_id &&
        agent.agent_session?.kind === "path" &&
        agent.agent_session.value === ta.piSessionFile,
    );
    assert.equal(matches.length, 1);
    const tChild = matches[0].pane_id;
    assert.notEqual(tChild, pane);
    const info = await tuiInfo(tChild);
    const [tc] = info.foreground_processes;
    assert.ok(
      info.foreground_processes.length === 1 &&
        tc.pid === info.foreground_process_group_id &&
        tc.cwd === ta.checkoutPath &&
        tc.argv.includes(extension) &&
        tc.argv.includes(ta.piSessionFile),
    );
    await sendTuiInput(tChild, "/quit", async () => {
      const current = await tuiInfo(tChild);
      return (
        current.shell_pid === info.shell_pid &&
        current.foreground_process_group_id === tc.pid &&
        current.foreground_processes.length === 1 &&
        JSON.stringify(current.foreground_processes[0]) === JSON.stringify(tc)
      );
    });
    await wait("tui-child-exited", async () => {
      const current = await tuiInfo(tChild);
      return current.shell_pid === info.shell_pid && shellOnly(current);
    });
    await sendTui("/quit");
    await wait("tui-root-exited", async () => {
      const current = await tuiInfo(pane);
      return (
        current.shell_pid === tuiShell &&
        shellOnly(current) &&
        /^CROSS_BACKEND_PI_EXIT=0$/m.test(await tuiScreen())
      );
    });
    assert.ok(await absent());
    assert.equal(await readFile(cPath, "utf8"), cBytes);
    assert.equal(await readFile(tPath, "utf8"), tBytes);
    stage = "server-stop";
    assert.equal((await tui("status", "--json")).server.socket, tuiSocket);
    assert.equal(owned.parent.server.exitCode, null);
    await run("herdr", ["server", "stop"], { env: parent.env, ...control });
    await relay((call) => call("server.stop"));
    await wait(
      "servers-exited",
      async () =>
        owned.parent.server.exitCode === 0 &&
        server.child.exitCode === 0 &&
        !(await optional(() => lstat(tuiSocket))) &&
        !(await optional(() => lstat(server.endpoint))),
    );
    await record("cleanup", { terminalsExited: true, serversExited: true, socketsAbsent: true });
    if (summaryDirectory) {
      stage = "summary";
      const finalSource = await herdrCoreSource();
      assert.deepEqual(finalSource, source);
      await writeHerdrCorePublicSummary(summaryDirectory, {
        scenario: args.scenario,
        revision: source.head,
        pi: runtime.pi,
        core: coreIdentity.version,
        tui: tuiVersion,
      });
    }
    console.log("smoke " + args.scenario + ": PASS");
  } catch (error) {
    if (journal)
      await record("failure", {
        stage,
        error: String(error.stack ?? error),
        stdout: error.stdout,
        stderr: error.stderr,
      }).catch(() => {});
    console.error(
      "smoke " +
        args.scenario +
        ": FAIL at " +
        stage +
        " (private diagnostics retained when isolation exists)",
    );
    process.exitCode = 1;
  } finally {
    if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousProfile;
    provider?.close();
    // Do not stop or retry a launch with ambiguous settlement.
    server?.child.unref();
    owned.parent?.server.stderr.destroy();
    owned.parent?.server.unref();
    if (paths && process.env.PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR === undefined)
      console.log("private cross-backend smoke evidence retained at " + paths.root);
  }
}
