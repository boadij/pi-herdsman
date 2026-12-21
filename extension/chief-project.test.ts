import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createChiefProjectRuntime, listUnsettledManagerLaunches } from "./chief-project.ts";
import { runtimeBuild } from "./compatibility.ts";
import { OperationError } from "./errors.ts";
import { reserveCoordinatorSession } from "./coordinator-session.ts";
import { sameDirectory } from "./directory-identity.ts";
import { sameObservedSessionPath } from "./herdr.ts";
import { acquireProcessLock, readProcessLockStatus } from "./lock.ts";
import { updateConfig } from "./config.ts";
import { AGENT_COORDINATION_TOOLS } from "./agent-definitions.ts";
import {
  COORDINATOR_LAUNCH_FLAG,
  decodeCoordinatorLaunchEnvelope,
  validateCoordinatorLaunch,
} from "./coordinator-startup.ts";
import { fakeContext, PI_AGENT_ROOT } from "./support.ts";
import {
  COORDINATOR_DEFINITION_ENTRY,
  claimManagerLease,
  readCoordinatorStartAttempt,
  readCoordinatorStartupRecord,
  claimCoordinatorStartAttempt,
  managerDescriptorPath,
  peerLeadLockPath,
  peerRuntime,
  readCoordinatorDefinitionBinding,
  readManagerDescriptorStatus,
  readLeadCoordinationState,
  type ManagerLease,
  supervisionRuntime,
  writeLeadCoordinationState,
  writeManagerRecoveryReference,
  writePeerLeadRecord,
} from "./supervision.ts";

test.before(() => {
  process.env.HERDR_SOCKET_PATH = join(PI_AGENT_ROOT, "test-herdr.sock");
});

test("unsettled Manager inventory distinguishes absent storage from invalid storage", (t) => {
  const home = mkdtempSync(join(tmpdir(), "manager-inventory-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: home }));
  const runtime = supervisionRuntime();
  const result = () => listUnsettledManagerLaunches(runtime);
  assert.deepEqual(result(), { complete: true, sessions: [] });
  assert.deepEqual(readdirSync(home), []);
  writeFileSync(join(home, ".pi"), "not a directory");
  assert.deepEqual(result(), { complete: false, sessions: [] });
});

test("native Coordinator reservation persists exact Lead identity before conversation", (t) => {
  const checkout = realpathSync.native(mkdtempSync(join(tmpdir(), "coordinator-session-")));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const sessionDir = join(checkout, "sessions");
  const id = randomUUID();
  const session = reserveCoordinatorSession(checkout, sessionDir, id, "named-lead");
  const saved = SessionManager.open(session.path);
  assert.equal(saved.getSessionId(), id);
  assert.ok(sameDirectory(saved.getCwd(), checkout));
  const discovered = SessionManager.findById(checkout, id, sessionDir);
  assert.ok(discovered && sameObservedSessionPath(discovered, session.path));
  assert.deepEqual(
    saved.getEntries().map((entry) => entry.type),
    ["custom"],
  );
  assert.deepEqual(readCoordinatorDefinitionBinding(saved.getEntries(), id), {
    version: 1,
    sessionId: id,
    category: "lead",
    name: "named-lead",
  });
  if (process.platform !== "win32") assert.equal(statSync(session.path).mode & 0o777, 0o600);
});

test("Chief prepares Git independently and preserves existing files and repositories", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chief-prepare-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, "pre-commit"),
    "#!/bin/sh\nprintf ran > hook-ran\ngit add -- keep.txt\n",
    { mode: 0o755 },
  );
  const git = (args: string[], cwd: string) => {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: hooks,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.test",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.test",
      },
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  let authorizations = 0;
  updateConfig("chiefGitBootstrapWithoutConfirmation", true);
  t.after(() => updateConfig("chiefGitBootstrapWithoutConfirmation", undefined));
  const ctx = fakeContext();
  ctx.hasUI = false;
  ctx.ui.confirm = async () => assert.fail("unexpected Git initialization prompt");
  const source = "https://example.test/owner/project.git";
  const cloned = join(root, "clone");
  const chief = createChiefProjectRuntime(
    {
      exec: async (command: string, args: string[], { cwd }: { cwd: string }) => {
        assert.equal(command, "git", "repository preparation must not call Herdr");
        if (args[0] === "clone") {
          assert.deepEqual(args, ["clone", "--", source, cloned]);
          return git(["init", "--initial-branch=main"], cloned);
        }
        return git(args, cwd);
      },
    } as unknown as ExtensionAPI,
    {
      assertChief: async () => {
        authorizations++;
      },
      remoteIdentity: async () => undefined,
      runtime: () => assert.fail("repository preparation must not require runtime state"),
      build: { version: "test", sha256: "a".repeat(64) },
      extensionPath: "/extension.ts",
    },
  );
  const existing = join(root, "existing");
  mkdirSync(existing);
  writeFileSync(join(existing, "keep.txt"), "untouched");
  for (const destination of [existing, join(root, "new", "project")]) {
    assert.deepEqual(await chief.prepareRepository({ destination }, ctx), {
      status: "prepared",
      repository: destination,
    });
    assert.equal(git(["ls-tree", "-r", "HEAD"], destination).stdout, "");
    assert.equal(git(["rev-list", "--count", "HEAD"], destination).stdout.trim(), "1");
  }
  assert.equal(existsSync(join(existing, "hook-ran")), false);
  assert.equal(readFileSync(join(existing, "keep.txt"), "utf8"), "untouched");
  assert.equal(git(["ls-files"], existing).stdout, "");

  assert.deepEqual(await chief.prepareRepository({ source, destination: cloned }, ctx), {
    status: "prepared",
    repository: cloned,
  });
  assert.deepEqual(await chief.prepareRepository({ destination: cloned }, ctx), {
    status: "prepared",
    repository: cloned,
  });
  assert.equal(git(["rev-parse", "--verify", "HEAD"], cloned).code, 128);
  const nested = join(existing, "nested", "project");
  await assert.rejects(chief.prepareRepository({ destination: nested }, ctx), /enclosing Git/);
  assert.equal(existsSync(dirname(nested)), false);

  assert.ok(authorizations >= 4);

  updateConfig("chiefGitBootstrapWithoutConfirmation", false);
  const revoked = join(root, "revoked");
  await assert.rejects(
    chief.prepareRepository({ destination: revoked }, ctx),
    /requires interactive confirmation/,
  );
  assert.equal(existsSync(revoked), false);

  const concurrent = join(root, "concurrent");
  ctx.hasUI = true;
  mkdirSync(concurrent);
  ctx.ui.confirm = async () => {
    assert.equal(git(["init", "--initial-branch=main"], concurrent).code, 0);
    return true;
  };
  assert.deepEqual(await chief.prepareRepository({ destination: concurrent }, ctx), {
    status: "prepared",
    repository: concurrent,
  });
  assert.equal(git(["rev-parse", "--verify", "HEAD"], concurrent).code, 128);
});

test("Chief Git initialization requires approval for the exact target despite Manager opt-in", async (t) => {
  updateConfig("managerGitBootstrapWithoutConfirmation", true);
  t.after(() => updateConfig("managerGitBootstrapWithoutConfirmation", undefined));
  for (const change of [
    "existing",
    "missing ancestor",
    "missing symlink",
    "declined",
    "headless",
    "preauthorized target change",
  ] as const) {
    await t.test(change, async (t) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chief-approval-")));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const anchor = join(root, "selected");
      const retired = join(root, "retired");
      const replacement = join(root, "replacement");
      mkdirSync(anchor);
      mkdirSync(replacement);
      const target = change === "existing" ? anchor : join(anchor, "missing", "project");
      let confirmations = 0;
      const context = fakeContext();
      const preauthorized = change === "preauthorized target change";
      if (preauthorized) {
        updateConfig("chiefGitBootstrapWithoutConfirmation", true);
        t.after(() => updateConfig("chiefGitBootstrapWithoutConfirmation", undefined));
      }
      context.hasUI = change !== "headless" && !preauthorized;
      context.ui.confirm = async (_title, message) => {
        confirmations++;
        assert.ok(message.includes(target));
        if (change === "declined") return false;
        renameSync(anchor, retired);
        if (change === "missing symlink") symlinkSync(replacement, anchor, "junction");
        else mkdirSync(anchor);
        return true;
      };
      const chief = createChiefProjectRuntime(
        {
          exec: async (command: string, args: string[]) => {
            assert.equal(command, "git");
            assert.equal(args[0], "rev-parse", "no mutating Git command");
            if (preauthorized && !existsSync(retired)) {
              renameSync(anchor, retired);
              mkdirSync(anchor);
            }
            return { code: 128, stdout: "", stderr: "" };
          },
        } as unknown as ExtensionAPI,
        {
          assertChief: async () => {},
          remoteIdentity: async () => undefined,
          runtime: () => {
            throw new Error("Unexpected startup");
          },
          build: { version: "test", sha256: "a".repeat(64) },
          extensionPath: "/extension.ts",
        },
      );
      const prepare = () => chief.prepareRepository({ destination: target }, context);
      if (change === "headless") {
        await assert.rejects(prepare(), /requires interactive confirmation/);
      } else if (change === "declined") {
        assert.deepEqual(await prepare(), {
          status: "cancelled",
          repository: target,
        });
      } else {
        await assert.rejects(prepare(), /changed|symlink/);
      }
      assert.equal(confirmations, change === "headless" || preauthorized ? 0 : 1);
      for (const path of [anchor, retired, replacement])
        assert.equal(existsSync(join(path, ".git")), false);
      if (change !== "existing") assert.equal(existsSync(dirname(target)), false);
    });
  }
});

test("Chief lifecycle uses one exact Pi conversation and preserves uncertain startup", async (t) => {
  for (const scenario of [
    "lifecycle",
    "subdirectory pane",
    "mixed pane directories",
    "unrelated workspace pane at checkout root",
    "clone from running project",
    "clone origin mismatch",
    "uncertain",
    "uncertain resume",
    "authority retarget before dispatch",
    "authority retarget during readiness",
    "authority retarget after definite refusal",
    "artifact replacement after Manager guard publication",
    "artifact replacement with failed Manager guard cleanup",
    "ordinary Lead late readiness",
    "legacy guarded Manager",
    "unrelated legacy evidence",
    "safe refusal",
    "missing integration",
    "missing workspace",
    "ambiguous workspace",
    "conflicting Git topology",
    "linked workspace",
    "non-Git workspace",
    "denied",
    "optional",
    "pending",
    "old generation",
    "malformed",
    "foreign",
    "named",
    "conflicting configuration",
  ] as const) {
    const retarget = scenario.startsWith("authority retarget");
    const skip = retarget && process.platform === "win32";
    await t.test(scenario, { skip }, async (t) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "chief-project-")));
      const prior = process.env.PI_CODING_AGENT_DIR;
      const agentDir = join(root, "pi");
      const hook = join("extensions", "herdr-agent-state.ts");
      process.env.PI_CODING_AGENT_DIR = agentDir;
      if (scenario !== "missing integration" && scenario !== "optional") {
        mkdirSync(join(agentDir, "extensions"), { recursive: true });
        writeFileSync(join(agentDir, hook), readFileSync(join(PI_AGENT_ROOT, hook)));
      }
      const namedDefinition = join(agentDir, "coordinators", "managers", "custom-manager.md");
      const writeNamedDefinition = (toolPolicy: string) =>
        writeFileSync(
          namedDefinition,
          `---\nname: custom-manager\nmodel: test-provider/test-model\nthinking: high\n${toolPolicy}\n---\nCustom manager profile body`,
        );
      if (scenario === "named") {
        mkdirSync(dirname(namedDefinition), { recursive: true });
        writeNamedDefinition("tools: [codemode]\nagents: [scout]");
      }
      const originMismatch = scenario === "clone origin mismatch";
      const cloneFromCheckout = scenario === "clone from running project" || originMismatch;
      const sourceCheckout = join(root, "source");
      const sourceKey = join(sourceCheckout, ".git");
      const origin = "https://example.test/owner/project.git";
      const gitDirectory = join(root, "project", ".git");
      if (!cloneFromCheckout) mkdirSync(gitDirectory, { recursive: true });
      const unrelated = scenario === "unrelated workspace pane at checkout root";
      if (scenario === "linked workspace" || unrelated) mkdirSync(sourceKey, { recursive: true });
      const repository = dirname(gitDirectory);
      const canonicalRepoKey = gitDirectory;
      const nativeOnly = scenario === "subdirectory pane" || scenario === "mixed pane directories";
      const subdirectory = join(repository, "src");
      if (nativeOnly) mkdirSync(subdirectory);
      const priorSocket = process.env.HERDR_SOCKET_PATH;
      process.env.HERDR_SOCKET_PATH = join(root, "socket");
      const account = os.userInfo();
      t.mock.method(os, "userInfo", () => ({ ...account, homedir: root }));
      const alias = join(root, ".pi");
      const originalAuthority = join(root, "original-pi");
      const replacementAuthority = join(root, "replacement-pi");
      const pointAliasAt = (path: string) => {
        rmSync(alias, { force: true });
        symlinkSync(path, alias, "dir");
      };
      if (retarget) {
        mkdirSync(originalAuthority, { mode: 0o700 });
        mkdirSync(replacementAuthority, { mode: 0o700 });
        pointAliasAt(originalAuthority);
      }
      let guardBeforeRetarget: string | undefined;
      const runtime = supervisionRuntime();
      let currentRuntime = runtime;
      const extensionPath = join(root, "extension.ts");
      writeFileSync(extensionPath, "export {};");
      const build = runtimeBuild("test", extensionPath);
      let manager: ManagerLease | undefined;
      let sourceManager: ManagerLease | undefined;
      let presenceLease: ReturnType<typeof acquireProcessLock> | undefined;
      t.after(() => {
        if (retarget) pointAliasAt(originalAuthority);
        if (manager && !managerPublished && ["malformed", "foreign"].includes(scenario))
          renameSync(delayedDescriptor, descriptorPath);
        manager?.release();
        sourceManager?.release();
        presenceLease?.release();
        rmSync(guardPath, { force: true });
        if (priorSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
        else process.env.HERDR_SOCKET_PATH = priorSocket;
        if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prior;
        rmSync(root, { force: true, recursive: true });
      });
      let tabCreated = false;
      let launchConfiguration: string | undefined;
      const cloneCalls: string[] = [];
      const placementCalls: string[] = [];
      let denyChief = false;
      let retargetOnWaitOutput = scenario === "authority retarget before dispatch";
      let retainedStartupClaimId: string | undefined;
      let retriedStartupClaimId: string | undefined;
      let paneAbsentForRetargetRetry = false;
      let paneAbsentObservations = 0;
      let observedPid = process.pid;
      let launches = 0;
      let initialReadinessSamples = 0;
      let file: string | undefined;
      let id: string | undefined;
      let managerPublished = false;
      let expectedHistoryAtLaunch: string | undefined;
      const descriptorPath = managerDescriptorPath(canonicalRepoKey);
      const delayedDescriptor = descriptorPath + ".delayed";
      const guardPath = descriptorPath + ".unsettled";
      const intents = join(runtime.root, "manager-start-intents");
      const remainingIntents = () => (existsSync(intents) ? readdirSync(intents) : []);
      const retain = <T extends { sessionId: string }>(record: T) => {
        mkdirSync(intents, { recursive: true });
        const name = createHash("sha256").update(record.sessionId).digest("hex") + ".json";
        writeFileSync(join(intents, name), JSON.stringify(record));
        assert.equal(readCoordinatorStartupRecord(runtime, record.sessionId)?.version, 1);
        return join(intents, name);
      };
      const unrelatedRecord = {
        version: 1,
        sessionId: randomUUID(),
        checkoutPath: sourceCheckout,
        canonicalRepoKey: sourceKey,
        workspaceId: "unrelated-workspace",
        paneId: "unrelated-pane",
        tabId: "unrelated-tab",
        createdAt: 0,
        role: "assigned-lead",
        assignmentRepoKey: sourceKey,
        branch: "legacy-assignment",
      };
      let lostAcknowledgement = false;
      const workspace = {
        workspace_id: "manager-workspace",
        worktree:
          scenario === "non-Git workspace" || nativeOnly
            ? null
            : {
                checkout_path: repository,
                is_linked_worktree: scenario === "linked workspace",
                repo_key: scenario === "linked workspace" ? sourceKey : canonicalRepoKey,
              },
      };
      const pane = {
        pane_id: "manager-pane",
        tab_id: "manager-tab",
        workspace_id: workspace.workspace_id,
        terminal_id: "manager-terminal",
        cwd: repository,
      };
      const unrelatedWorkspace = { workspace_id: "unrelated-workspace" };
      const unrelatedPane = {
        ...pane,
        workspace_id: unrelatedWorkspace.workspace_id,
        pane_id: "unrelated-pane",
        tab_id: "unrelated-tab",
      };
      const existingPanes: (typeof pane)[] = [];
      if (nativeOnly) {
        existingPanes.push({
          ...pane,
          pane_id: "shell-pane",
          tab_id: "shell-tab",
          cwd: subdirectory,
        });
        if (scenario === "mixed pane directories")
          existingPanes.push({
            ...pane,
            pane_id: "other-shell-pane",
            tab_id: "other-shell-tab",
            cwd: root,
          });
      }
      if (unrelated) existingPanes.push(unrelatedPane);
      if (scenario === "non-Git workspace") existingPanes.push(pane);
      let launchId: string | undefined;
      const ordinary = scenario === "ordinary Lead late readiness";
      let ordinaryAgent: Record<string, unknown> | undefined;
      const publishPresence = (
        role: "manager" | "lead",
        piSessionId: string,
        expectedSessionPath: string,
        instanceId: string,
      ) => {
        const peers = peerRuntime();
        presenceLease?.release();
        presenceLease = acquireProcessLock(peerLeadLockPath(peers, piSessionId));
        writePeerLeadRecord(peers, {
          version: 2,
          build,
          role,
          sessionKind: "ordinary",
          piSessionId,
          expectedSessionPath,
          instanceId,
          workspaceId: pane.workspace_id,
          tabId: pane.tab_id,
          paneId: pane.pane_id,
          socket: process.env.HERDR_SOCKET_PATH!,
          claim: presenceLease.claim,
          updatedAt: Date.now(),
        });
      };
      function activate(piSessionId: string, piSessionFile?: string) {
        manager = claimManagerLease(
          {
            build,
            canonicalRepoKey,
            repoKey: canonicalRepoKey,
            workspaceId: pane.workspace_id,
            tabId: pane.tab_id,
            paneId: pane.pane_id,
            piSessionId,
            piSessionFile,
          },
          runtime,
        );
        const instanceId = randomUUID();
        writeLeadCoordinationState(runtime, {
          version: 1,
          role: "manager",
          piSessionId,
          build,
          instanceId,
          updatedAt: Date.now(),
          ...(launchConfiguration
            ? {
                startupAttestation: {
                  kind: "model_restore",
                  launchId: readCoordinatorStartAttempt(runtime, piSessionId)?.launchId,
                  assignmentId: piSessionId,
                  generation: instanceId,
                  result: scenario === "named" ? "definition_override" : "no_saved_model",
                  launchConfiguration:
                    scenario === "conflicting configuration" ? "0".repeat(64) : launchConfiguration,
                },
              }
            : {}),
        });
        if (piSessionFile) publishPresence("manager", piSessionId, piSessionFile, instanceId);
        return instanceId;
      }
      const response = (result: unknown) => ({
        code: 0,
        stdout: JSON.stringify({ id: 1, result }),
        stderr: "",
      });
      const pi = {
        exec: async (command: string, args: string[], options?: { cwd?: string }) => {
          if (command === "git") {
            const cwd = options?.cwd;
            let stdout = "";
            if (args[0] === "rev-parse") {
              if (scenario === "non-Git workspace")
                return { code: 128, stdout: "", stderr: "not a git repository" };
              assert.ok(
                cwd === repository ||
                  cwd === subdirectory ||
                  (cloneFromCheckout && cwd === sourceCheckout),
              );
              const checkout = cwd === subdirectory ? repository : cwd;
              stdout =
                args.at(-1) === "--show-toplevel"
                  ? checkout
                  : scenario === "linked workspace" && args.at(-1) === "--git-common-dir"
                    ? sourceKey
                    : join(checkout, ".git");
            } else {
              assert.ok(cloneFromCheckout);
              if (args[0] === "remote" && args[1] === "get-url") {
                assert.deepEqual(args, ["remote", "get-url", "--all", "origin"]);
                assert.ok(cwd === sourceCheckout || cwd === repository);
                cloneCalls.push(cwd === sourceCheckout ? "read origin" : "verify origin");
                stdout =
                  cwd === repository && originMismatch
                    ? "https://different.test/repo.git\n"
                    : origin + "\n";
              } else if (args.includes("clone")) {
                const alias = args[8];
                const nonce = new URL(alias).hostname.replace(/\.invalid$/, "");
                assert.equal(cwd, root);
                assert.deepEqual(args, [
                  "-c",
                  `remote.herdsman-${nonce}.url=${origin}`,
                  "-c",
                  `url.${origin}.insteadOf=${alias}`,
                  "clone",
                  "--origin",
                  "origin",
                  "--",
                  alias,
                  repository,
                ]);
                assert.notEqual(alias, origin);
                assert.ok(statSync(repository).isDirectory());
                cloneCalls.push("git clone");
                mkdirSync(canonicalRepoKey);
              } else {
                assert.equal(cwd, repository);
                assert.deepEqual(args, ["remote", "set-url", "--", "origin", origin]);
                cloneCalls.push("record origin");
              }
            }
            return {
              code: 0,
              stdout,
              stderr: "",
            };
          }
          const operation = args.slice(0, 2).join(" ");
          if (["workspace create", "tab create", "agent start"].includes(operation))
            placementCalls.push(operation);
          switch (operation) {
            case "api snapshot":
              return response({
                snapshot: {
                  agents: ordinaryAgent ? [ordinaryAgent] : [],
                  panes: tabCreated ? [...existingPanes, pane] : existingPanes,
                  workspaces:
                    scenario === "missing workspace" || cloneFromCheckout
                      ? []
                      : scenario === "ambiguous workspace"
                        ? [workspace, workspace]
                        : unrelated
                          ? [workspace, unrelatedWorkspace]
                          : [workspace],
                },
              });
            case "workspace get":
              return response({ workspace });
            case "worktree list":
              if (args[3] === unrelatedWorkspace.workspace_id)
                return response({
                  source: {
                    repo_key: sourceKey,
                    repo_name: "source",
                    source_workspace_id: unrelatedWorkspace.workspace_id,
                    source_checkout_path: sourceCheckout,
                  },
                  worktrees: [],
                });
              if (scenario === "non-Git workspace")
                return {
                  code: 1,
                  stdout: JSON.stringify({
                    error: {
                      code: "not_git_worktree",
                      message: "Herdr worktree actions require a workspace inside a Git work tree",
                    },
                  }),
                  stderr: "",
                };
              return response({
                source: {
                  repo_key: scenario === "conflicting Git topology" ? root : canonicalRepoKey,
                  repo_name: "project",
                  source_workspace_id:
                    scenario === "linked workspace" ? "primary" : workspace.workspace_id,
                  source_checkout_path: repository,
                },
                worktrees:
                  scenario === "linked workspace"
                    ? [{ open_workspace_id: workspace.workspace_id }]
                    : [],
              });
            case "tab create":
              assert.equal(args[args.indexOf("--cwd") + 1], repository);
              assert.deepEqual(
                args.flatMap((arg, index) => (arg === "--env" ? [args[index + 1]] : [])),
                [`PI_CODING_AGENT_DIR=${agentDir}`],
              );
              tabCreated = true;
              return response({
                tab: { tab_id: pane.tab_id },
                root_pane: pane,
              });
            case "tab list":
              return response({
                tabs: tabCreated ? [{ workspace_id: pane.workspace_id, tab_id: pane.tab_id }] : [],
              });
            case "pane list":
              return response({ panes: tabCreated ? [pane] : [] });
            case "agent list":
              return response({ agents: [] });
            case "pane process-info":
              if (args.includes("legacy-pane"))
                return {
                  code: 1,
                  stdout: "",
                  stderr: JSON.stringify({
                    error: { code: "pane_not_found", message: "Pane is absent" },
                  }),
                };
              if (paneAbsentForRetargetRetry && args.includes(pane.pane_id)) {
                paneAbsentObservations++;
                if (paneAbsentObservations === 2) paneAbsentForRetargetRetry = false;
                return {
                  code: 1,
                  stdout: "",
                  stderr: JSON.stringify({
                    error: { code: "pane_not_found", message: "Pane is absent" },
                  }),
                };
              }
              if (
                manager &&
                !managerPublished &&
                (scenario === "pending" || scenario === "old generation")
              ) {
                renameSync(delayedDescriptor, descriptorPath);
                managerPublished = true;
              }
              if (!launches) assert.ok(!existsSync(guardPath), "Readiness must not commit launch");
              if (
                scenario === "authority retarget before dispatch" &&
                launches > 0 &&
                retainedStartupClaimId
              ) {
                assert.ok(id);
                const attempt = readCoordinatorStartAttempt(runtime, id);
                assert.equal(attempt?.phase, "claimed");
                assert.equal(attempt?.launchId, launchId);
                const current = readProcessLockStatus(
                  descriptorPath + ".startup.lock",
                  "Manager startup lock",
                  true,
                );
                assert.equal(current.live, true);
                assert.notEqual(current.claim.id, retainedStartupClaimId);
                retriedStartupClaimId = current.claim.id;
              }
              return response({
                process_info: {
                  pane_id: pane.pane_id,
                  shell_pid: 12,
                  foreground_process_group_id: 12,
                  foreground_processes:
                    manager || ordinaryAgent
                      ? [{ pid: observedPid }]
                      : [
                          { pid: 12, argv0: "/bin/sh" },
                          ...(scenario === "lifecycle" && initialReadinessSamples++ === 0
                            ? [{ pid: 99 }]
                            : []),
                        ],
                },
              });
            case "pane run":
              assert.ok(!existsSync(guardPath), "Marker must precede launch commitment");
              return response({});
            case "pane wait-output":
              if (scenario === "denied") denyChief = true;
              if (retargetOnWaitOutput) {
                retargetOnWaitOutput = false;
                await Promise.resolve();
                pointAliasAt(replacementAuthority);
              }
              return response({});
            case "pane get":
              return response({ pane });
            case "agent start": {
              launches++;
              assert.ok(args.includes(join(agentDir, hook)));
              const prefix = `--${COORDINATOR_LAUNCH_FLAG}=`;
              const flags = args.filter((arg) => arg.startsWith(prefix));
              assert.equal(flags.length, 1);
              const launch = validateCoordinatorLaunch(
                decodeCoordinatorLaunchEnvelope(flags[0]!.slice(prefix.length)),
                ordinary ? "lead" : "manager",
              );
              assert.ok("configuration" in launch);
              assert.deepEqual(launch.build, build);
              ({ launchId, configuration: launchConfiguration } = launch);
              if (ordinary) {
                file = args[args.indexOf("--session") + 1]!;
                const saved = SessionManager.open(file);
                id = saved.getSessionId();
                const attempt = readCoordinatorStartAttempt(runtime, id);
                assert.ok(attempt?.phase === "pending");
                assert.equal(attempt.role, "lead");
                assert.equal(attempt.launchId, launchId);
                assert.equal(attempt.sessionFile, file);
                assert.ok(!existsSync(guardPath));
                claimCoordinatorStartAttempt(runtime, attempt);
                throw new Error("lost launch acknowledgement");
              }
              if (scenario === "named") {
                assert.ok(args.includes("--model"), JSON.stringify(args));
                assert.ok(args.includes("test-provider/test-model"));
                assert.ok(args.includes("--thinking"));
                assert.ok(args.includes("high"));
                const tools = args[args.indexOf("--tools") + 1]?.split(",") ?? [];
                for (const name of [...AGENT_COORDINATION_TOOLS, "delegate_work"])
                  assert.ok(tools.includes(name), name);
                assert.equal(tools.includes("codemode"), launches === 1);
                assert.equal(args.includes("--no-tools"), launches === 2);
              }
              assert.ok(!args.includes("--no-skills"));
              assert.ok(!args.includes("--no-context-files"));
              if (scenario !== "named") {
                const tools = args[args.indexOf("--tools") + 1]?.split(",") ?? [];
                assert.ok(tools.includes("delegate_work"), JSON.stringify(args));
              }
              assert.equal(args.at(-2), "--session");
              assert.ok(!args.some((arg) => arg.includes("--trust")));
              const path = args.at(-1)!;
              if (expectedHistoryAtLaunch !== undefined)
                assert.equal(readFileSync(path, "utf8"), expectedHistoryAtLaunch);
              const saved = SessionManager.open(path);
              assert.ok(existsSync(guardPath), "Guard must be published before Herdr launch");
              if (!file) {
                file = path;
                id = saved.getSessionId();
                assert.equal(saved.getCwd(), repository);
                assert.equal(saved.getEntries().length, 0);
                assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1);
                if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
                assert.equal(readCoordinatorStartAttempt(runtime, id)?.paneId, pane.pane_id);
                assert.equal(
                  readCoordinatorStartAttempt(runtime, id)?.definition,
                  scenario === "named" ? "custom-manager" : "manager",
                );
                if (
                  (scenario === "safe refusal" && launches === 1) ||
                  scenario === "authority retarget after definite refusal"
                ) {
                  if (scenario === "safe refusal") {
                    file = undefined;
                    id = undefined;
                    denyChief = true;
                  } else {
                    guardBeforeRetarget = readFileSync(guardPath, "utf8");
                    pointAliasAt(replacementAuthority);
                  }
                  return {
                    code: 1,
                    stdout: "",
                    stderr: JSON.stringify({
                      error: {
                        code: "agent_pane_busy",
                        message: "Pane launch refused",
                      },
                    }),
                  };
                }
                if (scenario !== "uncertain")
                  saved.appendCustomEntry("pi-herdsman-role", {
                    sessionId: id,
                    role: "manager",
                    leadTools: [],
                  });
                if (scenario === "named")
                  saved.appendCustomEntry(COORDINATOR_DEFINITION_ENTRY, {
                    version: 1,
                    sessionId: id,
                    category: "manager",
                    name: "custom-manager",
                  });
              } else {
                assert.equal(path, file);
                assert.equal(saved.getSessionId(), id);
                const intent = readCoordinatorStartAttempt(runtime, saved.getSessionId());
                assert.equal(intent?.recoverySessionFile, path);
                assert.equal(intent?.paneId, pane.pane_id);
                assert.ok(intent?.admission);
              }
              const attempt = readCoordinatorStartAttempt(runtime, saved.getSessionId());
              assert.equal(attempt?.phase, "pending");
              assert.ok(attempt?.phase === "pending");
              assert.equal(attempt.launchId, launchId);
              claimCoordinatorStartAttempt(runtime, attempt);
              if (
                (scenario === "uncertain" || scenario === "uncertain resume") &&
                !lostAcknowledgement
              ) {
                lostAcknowledgement = true;
                throw new Error("lost launch acknowledgement");
              }
              const piSessionId = saved.getSessionId();
              activate(piSessionId, path);
              if (["pending", "old generation", "malformed", "foreign"].includes(scenario)) {
                renameSync(descriptorPath, delayedDescriptor);
                if (scenario === "old generation")
                  writeFileSync(
                    descriptorPath,
                    JSON.stringify({
                      ...manager!.descriptor,
                      claim: { ...manager!.descriptor.claim, id: randomUUID() },
                    }),
                  );
                if (scenario === "malformed") writeFileSync(descriptorPath, "{}");
                if (scenario === "foreign") observedPid++;
                assert.throws(() => readManagerDescriptorStatus(runtime, canonicalRepoKey));
              }
              writeManagerRecoveryReference(runtime, {
                version: 1,
                canonicalRepoKey,
                piSessionId,
                piSessionFile: path,
              });
              return response({ agent: { name: args[2] } });
            }
            default:
              throw new Error(`unexpected Herdr call: ${args.join(" ")}`);
          }
        },
      } as unknown as ExtensionAPI;
      const chief = createChiefProjectRuntime(pi, {
        assertChief: async () => {
          if (denyChief) throw new Error("Chief authority lost");
        },
        remoteIdentity: async () => {
          if (scenario === "authority retarget during readiness" && !guardBeforeRetarget) {
            guardBeforeRetarget = readFileSync(guardPath, "utf8");
            await Promise.resolve();
            pointAliasAt(replacementAuthority);
          }
          return ordinaryAgent ?? manager;
        },
        runtime: () => currentRuntime,
        build,
        extensionPath,
        managerTools: ["delegate_work"],
      });
      const ctx = fakeContext();
      if (scenario === "named") {
        await assert.rejects(
          chief.startCoordinator(
            { role: "lead", workspace: "workspace", definition: "managed-lead" },
            ctx,
          ),
          /managed-lead is reserved for assigned Leads/,
        );
        assert.deepEqual(placementCalls, []);
        assert.deepEqual(remainingIntents(), []);
      }
      if (ordinary) {
        const startLead = () =>
          chief.startCoordinator({ role: "lead", workspace: workspace.workspace_id }, ctx);
        writeFileSync(extensionPath, "// replaced artifact");
        const refusal = await startLead();
        assert.ok(refusal.status === "partial_failure");
        assert.match(refusal.reason, /no longer matches the loaded build/);
        assert.equal(refusal.error?.category, "incompatible_build");
        assert.equal(refusal.error?.operation, "start_coordinator");
        assert.deepEqual(placementCalls, []);
        assert.deepEqual(remainingIntents(), []);
        writeFileSync(extensionPath, "export {};");
        const foreignPath = retain(unrelatedRecord);
        const historical = {
          version: 1,
          sessionId: randomUUID(),
          checkoutPath: repository,
          workspaceId: workspace.workspace_id,
          paneId: "legacy-pane",
          tabId: "legacy-tab",
          createdAt: 0,
          role: "lead",
          admission: { pid: process.pid, id: randomUUID() },
        };
        const historicalPath = retain(historical);
        const blocked = await startLead();
        assert.ok("reason" in blocked && blocked.reason.includes("recorded launcher"));
        assert.equal(launches, 0);
        assert.ok(existsSync(historicalPath));
        retain({ ...historical, admission: { ...historical.admission, pid: 0x7fffffff } });
        assert.equal((await startLead()).status, "partial_failure");
        assert.ok(!existsSync(historicalPath));
        assert.equal(readFileSync(foreignPath, "utf8"), JSON.stringify(unrelatedRecord));
        assert.ok(id && file && launchId && launchConfiguration);
        assert.equal((await startLead()).status, "partial_failure");
        assert.equal(launches, 1);
        ordinaryAgent = {
          ...pane,
          agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: file },
        };
        const instanceId = randomUUID();
        writeLeadCoordinationState(runtime, {
          version: 1,
          role: "lead",
          piSessionId: id,
          build,
          instanceId,
          updatedAt: Date.now(),
          startupAttestation: {
            kind: "model_restore",
            assignmentId: id,
            generation: instanceId,
            launchId,
            launchConfiguration,
            result: "verified",
          },
        });
        // Same saved session and native placement, but a different live Pi generation.
        publishPresence("lead", id, file, randomUUID());
        const stale = await startLead();
        assert.ok("reason" in stale && stale.reason.includes("remains unsettled"));
        assert.equal(launches, 1);
        assert.equal(readCoordinatorStartAttempt(runtime, id)?.launchId, launchId);
        publishPresence("lead", id, file, instanceId);
        writeFileSync(extensionPath, "// replaced artifact");
        const ready = await startLead();
        if (process.platform !== "linux") {
          assert.ok("reason" in ready && ready.reason.includes("remains unsettled"));
          assert.equal(launches, 1);
          assert.equal(readCoordinatorStartAttempt(runtime, id)?.launchId, launchId);
          return;
        }
        assert.equal(ready.status, "lead_started", JSON.stringify(ready));
        assert.ok("session" in ready && ready.session?.id === id);
        assert.ok("reused" in ready && ready.reused);
        assert.equal(launches, 1);
        assert.equal(readCoordinatorStartAttempt(runtime, id), undefined);
        return;
      }
      const start = () =>
        chief.startCoordinator(
          {
            role: "manager",
            workspace: workspace.workspace_id,
            ...(scenario === "named" ? { definition: "custom-manager" } : {}),
          },
          ctx,
        );
      const resume = () => chief.resumeManager({ workspace: workspace.workspace_id }, ctx);
      if (scenario.startsWith("artifact replacement")) {
        const failCleanup = scenario === "artifact replacement with failed Manager guard cleanup";
        let published: { session: { id: string; path: string } } | undefined;
        const read = t.mock.method(
          fs,
          "readFileSync",
          new Proxy(fs.readFileSync, {
            apply(target, thisArg, args) {
              if (args[0] === extensionPath && existsSync(guardPath)) {
                published = JSON.parse(String(Reflect.apply(target, thisArg, [guardPath])));
                writeFileSync(extensionPath, "// replaced after guard publication");
              }
              return Reflect.apply(target, thisArg, args);
            },
          }),
        );
        const unlinkOriginal = fs.unlinkSync;
        const unlink = t.mock.method(
          fs,
          "unlinkSync",
          (path: Parameters<typeof fs.unlinkSync>[0]) => {
            if (failCleanup && path === guardPath)
              throw new Error("injected guard cleanup failure");
            unlinkOriginal(path);
          },
        );
        syncBuiltinESMExports();
        try {
          const result = await start();
          assert.ok(published, "replacement must follow publication of the real guard");
          assert.equal(result.status, "partial_failure");
          assert.equal(result.stage, "agent_start");
          assert.equal(result.error?.category, "incompatible_build");
          assert.match(result.reason, /no longer matches the loaded build/);
          assert.deepEqual(result.placement, {
            workspaceId: pane.workspace_id,
            tabId: pane.tab_id,
            paneId: pane.pane_id,
          });
          assert.deepEqual(placementCalls, ["tab create"]);
          assert.equal(launches, 0);
          assert.equal(existsSync(published.session.path), true);
          assert.equal(existsSync(guardPath), failCleanup);
          assert.equal(!!readCoordinatorStartAttempt(runtime, published.session.id), failCleanup);
          if (failCleanup) {
            assert.match(result.error?.cleanup?.message ?? "", /injected guard cleanup failure/);
            assert.match(result.reason, /unused Manager launch guard could not be cleared/);
          }
        } finally {
          unlink.mock.restore();
          read.mock.restore();
          syncBuiltinESMExports();
        }
        return;
      }
      if (scenario === "lifecycle") {
        writeFileSync(extensionPath, "// replaced artifact");
        await assert.rejects(
          start(),
          (error: unknown) =>
            error instanceof OperationError &&
            error.detail.category === "incompatible_build" &&
            error.detail.operation === "start_coordinator",
        );
        assert.equal(launches, 0);
        assert.deepEqual(placementCalls, []);
        assert.deepEqual(remainingIntents(), []);
        writeFileSync(extensionPath, "export {};");
      }
      if (cloneFromCheckout) {
        mkdirSync(sourceKey, { recursive: true });
        const sourceFile = join(sourceCheckout, "uncommitted.txt");
        writeFileSync(sourceFile, "source-only changes");
        const sourceStat = statSync(sourceCheckout);
        sourceManager = claimManagerLease(
          {
            build,
            canonicalRepoKey: sourceKey,
            repoKey: sourceKey,
            workspaceId: "source-workspace",
            tabId: "source-tab",
            paneId: "source-pane",
            piSessionId: randomUUID(),
          },
          runtime,
        );
        const prepare = () =>
          chief.prepareRepository({ source: sourceCheckout, destination: repository }, ctx);
        const result = await prepare();
        assert.deepEqual(cloneCalls, [
          "read origin",
          "git clone",
          "record origin",
          "verify origin",
        ]);
        if (originMismatch) {
          assert.equal(result.status, "partial_failure");
          assert.ok("stage" in result && result.stage === "verification");
          assert.equal(result.repository, repository);
          assert.ok(!result.reason.includes("different.test"));
          assert.ok(statSync(canonicalRepoKey).isDirectory());
          assert.deepEqual(placementCalls, []);
          return;
        }
        assert.deepEqual(result, {
          status: "prepared",
          repository,
        });
        assert.deepEqual(placementCalls, []);
        assert.equal(launches, 0);
        assert.equal(readManagerDescriptorStatus(runtime, canonicalRepoKey), undefined);

        const destinationFile = join(repository, "keep.txt");
        writeFileSync(destinationFile, "existing destination");
        await assert.rejects(prepare(), /Clone destination already exists/);
        assert.deepEqual(cloneCalls, [
          "read origin",
          "git clone",
          "record origin",
          "verify origin",
          "read origin",
        ]);
        assert.deepEqual(placementCalls, []);
        assert.equal(readFileSync(destinationFile, "utf8"), "existing destination");
        assert.equal(statSync(sourceCheckout).ino, sourceStat.ino);
        assert.equal(readFileSync(sourceFile, "utf8"), "source-only changes");
        assert.ok(!existsSync(join(repository, "uncommitted.txt")));
        const source = readManagerDescriptorStatus(runtime, sourceKey);
        assert.ok(source?.live);
        assert.deepEqual(source.descriptor, sourceManager.descriptor);
        return;
      }
      if (
        scenario === "missing workspace" ||
        scenario === "ambiguous workspace" ||
        scenario === "conflicting Git topology" ||
        scenario === "linked workspace" ||
        scenario === "non-Git workspace"
      ) {
        const reason =
          scenario === "missing workspace" || scenario === "ambiguous workspace"
            ? /missing or ambiguous/
            : scenario === "conflicting Git topology"
              ? /Herdr repository does not match/
              : scenario === "non-Git workspace"
                ? /require a workspace inside a Git work tree/
                : /existing primary Git workspace/;
        await assert.rejects(start(), reason);
        await assert.rejects(resume(), reason);
        assert.deepEqual(placementCalls, []);
        return;
      }
      if (scenario === "missing integration") {
        await assert.rejects(start(), /Required Herdr Pi integration is missing/);
        assert.deepEqual(placementCalls, []);
        return;
      }
      if (scenario === "optional") {
        writeFileSync(extensionPath, "// replaced artifact");
        activate(randomUUID(), join(repository, "not-flushed.jsonl"));
        assert.deepEqual(await start(), {
          status: "already_running",
          repository,
        });
        const result = await resume();
        assert.equal(result.status, "partial_failure");
        assert.ok("stage" in result && result.stage === "recovery");
        assert.equal(launches, 0);
        assert.equal(tabCreated, false);
        return;
      }
      if (scenario === "uncertain resume") {
        const saved = SessionManager.create(repository);
        file = saved.getSessionFile()!;
        id = saved.getSessionId();
        saved.appendCustomEntry("pi-herdsman-role", {
          sessionId: id,
          role: "manager",
          leadTools: [],
        });
        saved.appendMessage({
          role: "user",
          content: "Previous Manager conversation",
          timestamp: Date.now(),
        });
        writeManagerRecoveryReference(runtime, {
          version: 1,
          canonicalRepoKey,
          piSessionId: id,
          piSessionFile: file,
        });
      }
      if (scenario === "unrelated legacy evidence") {
        const path = retain(unrelatedRecord);
        const unknownPath = join(intents, "a".repeat(64) + ".json");
        writeFileSync(unknownPath, JSON.stringify({ ...unrelatedRecord, version: 3 }));
        await assert.rejects(start(), /unknown scope/);
        assert.equal(launches, 0);
        assert.ok(existsSync(unknownPath));
        rmSync(unknownPath);
        assert.deepEqual(await start(), { status: "started", repository, definition: "manager" });
        assert.equal(readFileSync(path, "utf8"), JSON.stringify(unrelatedRecord));
        return;
      }
      if (scenario === "legacy guarded Manager") {
        const saved = reserveCoordinatorSession(repository, join(repository, "sessions"));
        const record = {
          version: 1,
          sessionId: saved.id,
          canonicalRepoKey,
          checkoutPath: repository,
          workspaceId: workspace.workspace_id,
          paneId: "legacy-pane",
          createdAt: 0,
          admission: { pid: 0x7fffffff, id: randomUUID() },
        };
        const path = retain(record);
        mkdirSync(dirname(guardPath), { recursive: true });
        const guard = {
          version: 1,
          chiefRoot: runtime.root,
          action: "start",
          session: saved,
          workspaceId: workspace.workspace_id,
          paneId: "mismatched-pane",
          tabId: "legacy-tab",
          terminalId: "legacy-terminal",
        };
        writeFileSync(guardPath, JSON.stringify(guard));
        const blocked = await start();
        assert.ok("reason" in blocked && blocked.reason.includes("does not match"));
        assert.equal(launches, 0);
        assert.equal(readFileSync(guardPath, "utf8"), JSON.stringify(guard));
        assert.equal(readFileSync(path, "utf8"), JSON.stringify(record));
        const matchingGuard = JSON.stringify({ ...guard, paneId: record.paneId });
        writeFileSync(guardPath, matchingGuard);
        const liveLauncher = { ...record, admission: { ...record.admission, pid: process.pid } };
        retain(liveLauncher);
        const uncertain = await start();
        assert.ok("stage" in uncertain && uncertain.stage === "unsettled_launch");
        assert.equal(launches, 0);
        assert.equal(readFileSync(guardPath, "utf8"), matchingGuard);
        assert.equal(readFileSync(path, "utf8"), JSON.stringify(liveLauncher));
        retain(record);
        assert.deepEqual(await start(), { status: "started", repository, definition: "manager" });
        assert.equal(launches, 1);
        assert.ok(!existsSync(path));
        assert.ok(!existsSync(guardPath));
        return;
      }
      const first = await (scenario === "uncertain resume" ? resume() : start());
      if (scenario === "denied") {
        assert.equal(first.status, "partial_failure");
        assert.equal(launches, 0);
        assert.ok(!existsSync(guardPath));
        assert.deepEqual(remainingIntents(), []);
        return;
      }
      if (retarget) {
        const requested = scenario !== "authority retarget before dispatch";
        assert.equal(first.status, "partial_failure");
        assert.match(first.reason, /authority.*changed/i);
        assert.match(first.reason, /startup lock could not be released/);
        assert.equal(launches, requested ? 1 : 0);
        assert.equal(existsSync(descriptorPath + ".startup.lock"), true);
        assert.deepEqual(readdirSync(replacementAuthority), []);
        assert.equal(remainingIntents().length, 1);
        if (requested) {
          assert.ok(guardBeforeRetarget);
          if (scenario === "authority retarget during readiness") {
            assert.equal(first.stage, "readiness");
            // Read-only reconciliation must likewise reject a redirect during verification.
            pointAliasAt(originalAuthority);
            const instanceId = readLeadCoordinationState(runtime, id!)!.instanceId;
            guardBeforeRetarget = undefined;
            await assert.rejects(
              chief.reconcileReadyManagerLaunch(
                ctx,
                {
                  sessionId: id!,
                  workspaceId: workspace.workspace_id,
                  tabId: pane.tab_id,
                  paneId: pane.pane_id,
                  instanceId,
                },
                false,
              ),
              /authority location changed/,
            );
          } else {
            assert.match(first.reason, /unused Manager launch guard could not be cleared/);
          }
          assert.equal(readFileSync(guardPath, "utf8"), guardBeforeRetarget);
          assert.equal(readCoordinatorStartAttempt(runtime, id!)?.paneId, pane.pane_id);
        } else {
          assert.equal(existsSync(guardPath), false);
          assert.match(first.reason, /unused Manager startup intent could not be removed/);
        }
        pointAliasAt(join(root, "missing-pi"));
        assert.deepEqual(listUnsettledManagerLaunches(runtime), { complete: false, sessions: [] });
        if (scenario === "authority retarget before dispatch") {
          const startupLockPath = descriptorPath + ".startup.lock";
          const retained = readProcessLockStatus(startupLockPath, "Manager startup lock", true);
          assert.equal(retained.live, true);
          assert.equal(retained.claim.pid, process.pid);
          retainedStartupClaimId = retained.claim.id;
          const unresolvedSessionId = JSON.parse(
            readFileSync(join(intents, remainingIntents()[0]!), "utf8"),
          ).sessionId as string;
          const unresolved = readCoordinatorStartAttempt(runtime, unresolvedSessionId);
          assert.equal(unresolved?.phase, "pending");
          assert.equal(unresolved?.canonicalRepoKey, canonicalRepoKey);
          assert.equal(unresolved?.paneId, pane.pane_id);

          // Reconcile only after native evidence proves the old pane absent, then retry normally.
          tabCreated = false;
          paneAbsentForRetargetRetry = true;
          pointAliasAt(originalAuthority);
          const retried = await start();
          assert.deepEqual(retried, { status: "started", repository, definition: "manager" });
          assert.ok(retriedStartupClaimId);
          assert.notEqual(retriedStartupClaimId, retainedStartupClaimId);
          assert.equal(existsSync(startupLockPath), false);
          assert.equal(readCoordinatorStartAttempt(runtime, id!), undefined);
          assert.equal(existsSync(guardPath), false);
          assert.equal(launches, 1);
          assert.deepEqual(readdirSync(replacementAuthority), []);
        }
        return;
      }
      assert.equal(launches, 1, JSON.stringify(first));
      if (scenario === "safe refusal") {
        assert.equal(first.status, "partial_failure");
        assert.equal(existsSync(guardPath), false);
        assert.deepEqual(remainingIntents(), []);
        denyChief = false;
        tabCreated = false;
        assert.deepEqual(await start(), {
          status: "started",
          repository,
          definition: "manager",
        });
        assert.equal(launches, 2);
        assert.equal(existsSync(guardPath), false);
        return;
      }
      assert.ok(file && id);
      if (scenario === "conflicting configuration") {
        assert.equal(first.status, "partial_failure");
        assert.ok("stage" in first && first.stage === "readiness");
        assert.match(first.reason, /different launch configuration/);
        assert.ok(existsSync(guardPath));
        return;
      }
      if (scenario === "uncertain" || scenario === "uncertain resume") {
        assert.equal(first.status, "partial_failure");
        assert.equal(existsSync(guardPath), true);
        if (scenario === "uncertain")
          assert.equal(readCoordinatorStartAttempt(runtime, id)?.paneId, pane.pane_id);
        const guardBefore = readFileSync(guardPath, "utf8");
        assert.deepEqual(listUnsettledManagerLaunches(runtime), { complete: true, sessions: [id] });
        if (scenario === "uncertain") {
          if (process.platform !== "win32") {
            chmodSync(dirname(guardPath), 0o755);
            chmodSync(guardPath, 0o666);
            assert.deepEqual(listUnsettledManagerLaunches(runtime), {
              complete: false,
              sessions: [],
            });
            const blocked = await start();
            assert.ok("stage" in blocked && blocked.stage === "unsettled_launch");
            assert.equal(launches, 1);
            assert.equal(readFileSync(guardPath, "utf8"), guardBefore);
            assert.equal(statSync(guardPath).mode & 0o777, 0o666);
            chmodSync(guardPath, 0o600);
          }
        }
        process.env.PI_CODING_AGENT_DIR = join(root, "other-profile");
        currentRuntime = supervisionRuntime(join(root, "socket"));
        try {
          assert.equal(managerDescriptorPath(canonicalRepoKey) + ".unsettled", guardPath);
          assert.deepEqual(listUnsettledManagerLaunches(currentRuntime), {
            complete: true,
            sessions: [],
          });
          for (const retry of [start, resume]) {
            const blocked = await retry();
            assert.ok("stage" in blocked && blocked.stage === "unsettled_launch");
            assert.match(blocked.reason, /another Pi profile/);
            assert.ok(!blocked.reason.includes(id));
          }
          assert.equal(launches, 1);
          assert.equal(readFileSync(guardPath, "utf8"), guardBefore);
        } finally {
          currentRuntime = runtime;
          process.env.PI_CODING_AGENT_DIR = join(root, "pi");
        }
        for (const retry of [start, resume]) {
          const blocked = await retry();
          assert.equal(blocked.status, "partial_failure");
          assert.ok("stage" in blocked && blocked.stage === "unsettled_launch");
          assert.match(blocked.reason, /Inspect that exact session and pane/);
          assert.equal(launches, 1);
        }
        if (scenario === "uncertain") {
          const guard = readFileSync(guardPath, "utf8");
          writeFileSync(guardPath, "{");
          const blocked = await start();
          assert.ok("stage" in blocked && blocked.stage === "unsettled_launch");
          assert.equal(launches, 1);
          assert.equal(readFileSync(guardPath, "utf8"), "{");
          writeFileSync(guardPath, guard);
        }
        if (scenario === "uncertain")
          SessionManager.open(file).appendCustomEntry("pi-herdsman-role", {
            sessionId: id,
            role: "manager",
            leadTools: [],
          });
        const instance = activate(id, file);
        writeManagerRecoveryReference(runtime, {
          version: 1,
          canonicalRepoKey,
          piSessionId: id,
          piSessionFile: file,
        });
        publishPresence("manager", id, file, randomUUID());
        const stale = await resume();
        assert.ok("stage" in stale && stale.stage === "unsettled_launch");
        assert.ok(existsSync(guardPath));
        assert.ok(readCoordinatorStartAttempt(runtime, id));
        assert.equal(launches, 1);
        publishPresence("manager", id, file, instance);
        const ready = await resume();
        if (process.platform !== "linux") {
          assert.ok("stage" in ready && ready.stage === "unsettled_launch");
          assert.ok(existsSync(guardPath));
          assert.ok(readCoordinatorStartAttempt(runtime, id));
          assert.equal(launches, 1);
          return;
        }
        assert.deepEqual(ready, {
          status: "already_running",
          repository,
        });
        assert.equal(launches, 1);
        assert.equal(existsSync(guardPath), false);
        assert.equal(readCoordinatorStartAttempt(runtime, id), undefined);
        return;
      }
      if (scenario === "malformed" || scenario === "foreign") {
        assert.equal(first.status, "partial_failure");
        assert.ok("stage" in first && first.stage === "readiness");
        assert.match(
          first.reason,
          scenario === "malformed"
            ? /Unable to verify Manager descriptor/
            : /exact running Herdr pane process/,
        );
        return;
      }
      assert.deepEqual(first, {
        status: "started",
        repository,
        definition: scenario === "named" ? "custom-manager" : "manager",
      });
      assert.equal(existsSync(guardPath), false);
      if (scenario === "pending" || scenario === "old generation") {
        assert.equal(managerPublished, true);
        return;
      }
      assert.equal(readCoordinatorStartAttempt(runtime, id), undefined);
      assert.deepEqual(await start(), {
        status: "already_running",
        repository,
      });
      observedPid++;
      await assert.rejects(start(), /exact running Herdr pane process/);
      observedPid--;
      manager!.release();
      manager = undefined;
      tabCreated = false;

      const recovery = {
        version: 1 as const,
        canonicalRepoKey,
        piSessionFile: file,
      };
      writeManagerRecoveryReference(runtime, {
        ...recovery,
        piSessionId: randomUUID(),
      });
      for (const operation of [start, resume]) {
        const result = await operation();
        assert.equal(result.status, "partial_failure");
        assert.ok("stage" in result);
        assert.equal(result.stage, "recovery");
        assert.equal(launches, 1);
        assert.equal(tabCreated, false);
      }
      writeManagerRecoveryReference(runtime, { ...recovery, piSessionId: id });
      const history = readFileSync(file, "utf8");
      // A v2 header would be rewritten by SessionManager.open, but not Chief's inspection.
      const [header, ...rest] = history.split("\n");
      expectedHistoryAtLaunch = [
        JSON.stringify({ ...JSON.parse(header), version: 2 }),
        ...rest,
      ].join("\n");
      writeFileSync(file, expectedHistoryAtLaunch);
      assert.deepEqual(await start(), {
        status: "resume_required",
        repository,
        ...(scenario === "named" ? { definition: "custom-manager" } : {}),
      });
      assert.equal(readFileSync(file, "utf8"), expectedHistoryAtLaunch);
      if (scenario === "lifecycle") {
        const placementsBefore = placementCalls.length;
        writeFileSync(extensionPath, "// replaced artifact");
        await assert.rejects(
          resume(),
          (error: unknown) =>
            error instanceof OperationError &&
            error.detail.category === "incompatible_build" &&
            error.detail.operation === "resume_manager",
        );
        assert.equal(launches, 1);
        assert.equal(placementCalls.length, placementsBefore);
        assert.equal(readFileSync(file, "utf8"), expectedHistoryAtLaunch);
        writeFileSync(extensionPath, "export {};");
      }
      if (scenario === "named") writeNamedDefinition("tools: []\nagents: []");
      assert.deepEqual(await resume(), {
        status: "resumed",
        repository,
        definition: scenario === "named" ? "custom-manager" : "manager",
      });
      assert.equal(launches, 2);
      assert.ok(!placementCalls.includes("workspace create"));
      assert.equal(existsSync(guardPath), false);
      assert.deepEqual(remainingIntents(), []);
      assert.equal(readFileSync(file, "utf8"), history);
    });
  }
});
