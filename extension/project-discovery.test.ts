import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { discoverEnvironment } from "./project-discovery.ts";
import { herdsmanConfigPath } from "./storage.ts";
import {
  claimManagerLease,
  listManagerRecoveryReferences,
  managerDescriptorPath,
  supervisionRuntime,
  writeManagerRecoveryReference,
} from "./supervision.ts";

const run = promisify(execFile);
const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });

function init(path: string) {
  mkdirSync(path, { recursive: true });
  git("-C", path, "init", "-q");
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "projects-"));
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, homedir: root }));
  const previousProfile = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "pi");
  t.after(() => {
    if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousProfile;
    rmSync(root, { recursive: true, force: true });
  });
  const projectsRoot = join(root, "projects");
  const configFile = herdsmanConfigPath();
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ projectsDirectory: projectsRoot }));
  const runtime = supervisionRuntime(join(root, "socket"));
  const calls: string[] = [];
  const topology = new Map<string, string>();
  const worktreeResults = new Map<string, Awaited<ReturnType<ExtensionAPI["exec"]>>>();
  const pi = {
    exec: async (command, args, options) => {
      if (command === "herdr") {
        assert.deepEqual(args.slice(0, 3), ["worktree", "list", "--workspace"]);
        const workspaceId = args[3];
        const checkout = topology.get(workspaceId);
        if (workspaceId === "ordinary")
          return {
            stdout: JSON.stringify({
              id: "cli:worktree:list",
              error: {
                code: "not_git_worktree",
                message: "Herdr worktree actions require a workspace inside a Git work tree",
              },
            }),
            stderr: "",
            code: 1,
            killed: false,
            truncated: false,
          };
        if (!checkout) throw new Error("No verified topology");
        return {
          stdout: JSON.stringify({
            id: 1,
            result: {
              source: {
                source_workspace_id: workspaceId,
                source_checkout_path: checkout,
                repo_key: join(checkout, ".git"),
                repo_name: "project",
              },
              worktrees: [],
            },
          }),
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        };
      }
      assert.equal(command, "git");
      assert.ok(args[0] === "rev-parse" || args[0] === "worktree");
      if (options?.cwd) {
        calls.push(options.cwd);
        const result = args[0] === "worktree" ? worktreeResults.get(options.cwd) : undefined;
        if (result) return result;
      }
      const result = await run(command, args, {
        cwd: options?.cwd,
        signal: options?.signal,
      });
      return { ...result, code: 0, killed: false, truncated: false };
    },
  } satisfies Pick<ExtensionAPI, "exec">;
  const observe = (options: Partial<Parameters<typeof discoverEnvironment>[2]> = {}) =>
    discoverEnvironment(pi as ExtensionAPI, { cwd: root } as ExtensionContext, {
      runtime,
      inventory: { workspaces: [], panes: [], agents: [] },
      verifyRunningManager: async () => assert.fail("Unexpected Manager readiness check"),
      ...options,
    });
  return { root, projectsRoot, runtime, calls, observe, topology, worktreeResults };
}

test("discovery combines exact workspace placement with bounded nested Git inventory", async (t) => {
  const { root, projectsRoot, calls, observe, topology } = fixture(t);
  const primary = join(projectsRoot, "company", "team", "primary");
  const clone = join(projectsRoot, "another", "clone");
  const linked = join(root, "linked");
  const outside = join(root, "outside");
  init(primary);
  init(outside);
  const plain = join(projectsRoot, "plain");
  const standalone = join(projectsRoot, "standalone");
  init(standalone);
  mkdirSync(plain);
  const ordinary = join(root, "ordinary");
  mkdirSync(ordinary);
  const previousWorkspace = process.env.HERDR_WORKSPACE_ID;
  process.env.HERDR_WORKSPACE_ID = "ordinary";
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.HERDR_WORKSPACE_ID;
    else process.env.HERDR_WORKSPACE_ID = previousWorkspace;
  });
  git(
    "-C",
    primary,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  );
  git("-C", primary, "worktree", "add", "--detach", linked);
  mkdirSync(dirname(clone), { recursive: true });
  git("clone", "-q", primary, clone);
  symlinkSync(outside, join(projectsRoot, "ignored-link"), "junction");
  const inventory = {
    workspaces: [
      { workspace_id: "primary", label: "Primary" },
      { workspace_id: "ordinary", label: "Notebook" },
      {
        workspace_id: "linked",
        worktree: {
          checkout_path: linked,
          repo_key: join(primary, ".git"),
          is_linked_worktree: true,
        },
      },
    ],
    panes: [
      { workspace_id: "primary", cwd: primary },
      { workspace_id: "ordinary", cwd: ordinary },
    ],
    agents: [],
  };
  topology.set("primary", primary);
  const overview = await observe({ inventory, projectInventory: "shallow" });
  assert.equal(overview.projectsDirectory, projectsRoot);
  assert.deepEqual(overview.projectFolders, [
    join(projectsRoot, "another"),
    join(projectsRoot, "company"),
    plain,
  ]);
  assert.deepEqual(overview.workspaces[0], {
    workspaceId: "ordinary",
    label: "Notebook",
    current: true,
    paneDirectory: ordinary,
  });
  assert.deepEqual(
    overview.workspaces.find((workspace) => workspace.workspaceId === "linked"),
    {
      workspaceId: "linked",
      label: undefined,
      current: false,
      path: linked,
      canonicalRepoKey: join(primary, ".git"),
    },
  );
  assert.equal(overview.complete, true);
  assert.deepEqual(overview.projects, [
    {
      canonicalRepoKey: join(primary, ".git"),
      primaryCheckoutPath: primary,
      linkedCheckoutPaths: [linked],
      workspaces: [
        { workspaceId: "primary", checkoutPath: primary, isPrimary: true },
        { workspaceId: "linked", checkoutPath: linked, isPrimary: false },
      ],
      managerStatus: "none",
    },
    {
      canonicalRepoKey: join(standalone, ".git"),
      primaryCheckoutPath: standalone,
      workspaces: [],
      managerStatus: "none",
    },
  ]);
  assert.ok(!calls.includes(clone));
  const explicit = await observe({ inventory, projectInventory: "full" });
  assert.equal(explicit.complete, true);
  assert.deepEqual(
    explicit.projects.map((project) => project.primaryCheckoutPath),
    [clone, primary, standalone],
  );
  const ambiguous = await observe({
    inventory: {
      ...inventory,
      panes: [...inventory.panes, { workspace_id: "ordinary", cwd: plain }],
    },
  });
  assert.equal(ambiguous.complete, false);
  assert.equal(ambiguous.workspaces[0].workspaceId, "ordinary");
  assert.equal(ambiguous.workspaces[0].path, undefined);
  assert.equal(ambiguous.workspaces[0].canonicalRepoKey, undefined);
  assert.ok(!calls.includes(outside));
  topology.delete("primary");
  const nested = join(primary, "nested");
  mkdirSync(nested);
  for (const cwd of [primary, nested]) {
    const failedProbe = await observe({
      inventory: {
        ...inventory,
        panes: [{ workspace_id: "primary", cwd }, inventory.panes[1]],
      },
    });
    assert.equal(failedProbe.complete, false);
    const workspace = failedProbe.workspaces.find((item) => item.workspaceId === "primary");
    assert.equal(workspace?.paneDirectory, cwd);
    assert.equal(workspace?.path, undefined);
    assert.equal(workspace?.canonicalRepoKey, undefined);
    assert.ok(
      !failedProbe.projects.some((project) =>
        project.workspaces.some((item) => item.workspaceId === "primary"),
      ),
    );
  }
  topology.set("primary", outside);
  const mixed = await observe({
    inventory: {
      ...inventory,
      panes: [...inventory.panes, { workspace_id: "primary", cwd: plain }],
    },
  });
  assert.equal(
    mixed.workspaces.find((workspace) => workspace.workspaceId === "primary")?.path,
    outside,
  );
  topology.set("primary", primary);
  inventory.workspaces.pop(); // Close the linked workspace, not the Git checkout.
  for (const projectInventory of ["shallow", "full"] as const) {
    const closed = await observe({ inventory, projectInventory });
    const project = closed.projects.find((project) => project.primaryCheckoutPath === primary);
    assert.deepEqual(project?.linkedCheckoutPaths, [linked]);
    assert.ok(!closed.workspaces.some((workspace) => workspace.workspaceId === "linked"));
  }
  inventory.workspaces[0].label = "Renamed";
  inventory.workspaces.splice(1, 1);
  const refreshed = await observe({ inventory });
  assert.equal(
    refreshed.workspaces.find((workspace) => workspace.workspaceId === "primary")?.label,
    "Renamed",
  );
  assert.ok(!refreshed.workspaces.some((workspace) => workspace.workspaceId === "ordinary"));
  assert.ok(!calls.includes(join(projectsRoot, "ignored-link")));
});

test("an inventory primary candidate is accepted only when Git verifies the same repository", async (t) => {
  const { root, observe, worktreeResults } = fixture(t);
  const primary = join(root, "primary");
  const metadata = join(root, "metadata");
  const linked = join(root, "linked");
  git("init", "-q", "--separate-git-dir", metadata, primary);
  git(
    "-C",
    primary,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  );
  git("-C", primary, "worktree", "add", "--detach", linked);
  const output = git("-C", linked, "worktree", "list", "--porcelain", "-z").toString();
  const other = join(root, "other");
  init(other);
  const inventory = {
    workspaces: [
      {
        workspace_id: "linked",
        worktree: { checkout_path: linked, repo_key: metadata, is_linked_worktree: true },
      },
    ],
    panes: [],
    agents: [],
  };
  const completeInventory = {
    stdout: output,
    stderr: "warning",
    code: 0,
    killed: false,
    truncated: false,
  };
  // Git can list the metadata directory instead of the checkout. Exercise both
  // a legitimate candidate and an unrelated path returned by the inventory.
  for (const [candidate, accepted] of [
    [primary, true],
    [other, false],
  ] as const) {
    worktreeResults.set(linked, {
      ...completeInventory,
      stdout: output.replace(/^worktree [^\0]+/u, `worktree ${candidate}`),
    });
    const result = await observe({ inventory });
    assert.equal(result.projects[0]?.primaryCheckoutPath, accepted ? primary : undefined);
    assert.equal(result.complete, accepted);
  }
  const verifiedOutput = output.replace(/^worktree [^\0]+/u, `worktree ${primary}`);
  for (const failure of [
    { stdout: verifiedOutput.slice(0, -1) },
    { truncated: true },
    { code: 1 },
  ]) {
    worktreeResults.set(linked, { ...completeInventory, stdout: verifiedOutput, ...failure });
    const result = await observe({ inventory });
    assert.equal(result.projects[0]?.primaryCheckoutPath, undefined);
    assert.equal(result.complete, false);
    assert.ok(result.diagnostics.includes("Some Git worktree inventories were unavailable"));
  }
});

test("only exact persisted Manager sessions make closed projects recoverable", async (t) => {
  const { root, runtime, observe } = fixture(t);
  const checkout = join(root, "closed");
  const canonicalRepoKey = join(checkout, ".git");
  const piSessionFile = join(root, "saved.jsonl");
  init(checkout);
  const saved = SessionManager.open(piSessionFile, root, checkout);
  const piSessionId = saved.getSessionId();
  saved.appendCustomEntry("pi-herdsman-role", {
    sessionId: piSessionId,
    role: "manager",
    leadTools: [],
  });
  saved.appendMessage({
    role: "user",
    content: "private conversation",
    timestamp: Date.now(),
  });
  writeManagerRecoveryReference(runtime, {
    version: 1,
    canonicalRepoKey,
    piSessionId,
    piSessionFile,
  });
  const initial = readFileSync(piSessionFile);
  const historicalManagers = join(dirname(runtime.managerRecovery), "managers");
  const historicalGuard = join(
    historicalManagers,
    createHash("sha256").update(canonicalRepoKey).digest("hex") + ".json.unsettled",
  );
  mkdirSync(historicalManagers, { recursive: true });
  writeFileSync(historicalGuard, "retained reservation");
  const discovery = await observe();
  assert.equal(discovery.complete, true);
  assert.deepEqual(discovery.projects, [
    {
      canonicalRepoKey,
      primaryCheckoutPath: checkout,
      workspaces: [],
      managerStatus: "recoverable",
    },
  ]);
  assert.deepEqual(readFileSync(piSessionFile), initial);
  assert.equal(readFileSync(historicalGuard, "utf8"), "retained reservation");
  assert.ok(!JSON.stringify(discovery).includes(piSessionFile));

  const inventory = { workspaces: [{ workspace_id: "unrelated" }], panes: [], agents: [] };
  const partial = await observe({ inventory });
  assert.equal(partial.complete, false);
  assert.equal(partial.projects[0]?.managerStatus, "recoverable");

  const related = await observe({
    inventory: { ...inventory, panes: [{ workspace_id: "unrelated", cwd: checkout }] },
  });
  assert.equal(related.complete, false);
  assert.equal(related.projects[0]?.managerStatus, "unknown");

  const incomplete = await observe({ inventory: null });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.workspaceInventoryAvailable, false);
  assert.deepEqual(incomplete.projects, [
    {
      canonicalRepoKey,
      primaryCheckoutPath: checkout,
      workspaces: [],
      managerStatus: "unknown",
    },
  ]);

  const managerPath = managerDescriptorPath(canonicalRepoKey, true);
  writeFileSync(`${managerPath}.unsettled`, "{}");
  const unsettled = await observe({ inventory });
  assert.equal(unsettled.complete, false);
  assert.equal(unsettled.projects[0]?.managerStatus, "unknown");
  rmSync(`${managerPath}.unsettled`);

  saved.appendCustomEntry("pi-herdsman-role", {
    sessionId: piSessionId,
    role: "lead",
    leadTools: [],
  });
  const invalid = await observe();
  assert.equal(invalid.complete, false);
  assert.equal(invalid.projects[0]?.managerStatus, "unknown");
  rmSync(checkout, { recursive: true });
  assert.deepEqual((await observe()).projects, []);
});

test("discovery does not infer running from a lease alone or expose foreign authority", async (t) => {
  const { root, runtime, observe, topology } = fixture(t);
  const checkout = join(root, "open");
  const key = join(checkout, ".git");
  init(checkout);
  const workspaceId = "workspace";
  const subdirectory = join(checkout, "subdirectory");
  mkdirSync(subdirectory);
  topology.set(workspaceId, checkout);
  const inventory = {
    workspaces: [{ workspace_id: workspaceId }],
    panes: [{ workspace_id: workspaceId, cwd: subdirectory }],
    agents: [],
  };
  const unrelated = await observe({
    inventory: {
      ...inventory,
      workspaces: [...inventory.workspaces, { workspace_id: "unrelated" }],
    },
  });
  assert.equal(unrelated.complete, false);
  assert.equal(unrelated.projects[0]?.managerStatus, "none");

  const incomplete = await observe({
    inventory: {
      ...inventory,
      workspaces: [
        ...inventory.workspaces,
        { workspace_id: "incomplete", worktree: { repo_key: key } },
      ],
    },
  });
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.projects[0]?.managerStatus, "unknown");
  assert.equal(
    incomplete.workspaces.find((workspace) => workspace.workspaceId === "incomplete")?.path,
    undefined,
  );

  const identity = {
    build: { version: "test", sha256: "a".repeat(64) },
    piSessionId: randomUUID(),
    repoKey: key,
    canonicalRepoKey: key,
    paneId: "pane",
    tabId: "tab",
    workspaceId,
  };
  const alias = join(root, ".pi");
  const original = join(root, "original-pi");
  if (process.platform !== "win32") {
    mkdirSync(original);
    symlinkSync(original, alias);
  }
  const local = claimManagerLease(identity, runtime);
  try {
    const unready = await observe({
      inventory,
      verifyRunningManager: async () => {
        throw new Error("not ready");
      },
    });
    assert.equal(unready.complete, false);
    assert.equal(unready.projects[0]?.managerStatus, "unknown");
    let verified = 0;
    const running = await observe({
      inventory,
      verifyRunningManager: async (repository, descriptor, signal) => {
        verified++;
        assert.equal(repository.checkoutPath, checkout);
        assert.equal(descriptor.piSessionId, identity.piSessionId);
        assert.equal(signal.aborted, false);
      },
    });
    assert.equal(verified, 1);
    assert.equal(running.complete, true);
    assert.equal(running.projects[0]?.managerStatus, "running");

    if (process.platform !== "win32") {
      const replacement = join(root, "replacement-pi");
      // Matching lease evidence in the replacement must not confirm the original observation.
      cpSync(original, replacement, { recursive: true });
      const retarget = (target: string) => {
        rmSync(alias);
        symlinkSync(target, alias);
      };
      try {
        const changed = await observe({
          inventory,
          verifyRunningManager: async () => {
            verified++;
            retarget(replacement);
          },
        });
        assert.equal(verified, 2);
        assert.equal(changed.complete, false);
        assert.equal(changed.projects[0]?.managerStatus, "unknown");
        assert.ok(
          changed.diagnostics.includes(
            "Some Manager authority or readiness observations were inconclusive",
          ),
        );
      } finally {
        retarget(original);
      }
    }
  } finally {
    local.release();
  }

  const foreign = claimManagerLease(identity, {
    ...runtime,
    root: join(root, "foreign-socket"),
  });
  try {
    const conflicting = await observe({ inventory });
    assert.equal(conflicting.complete, false);
    assert.equal(conflicting.projects[0]?.managerStatus, "unknown");
    assert.ok(!JSON.stringify(conflicting).includes(identity.piSessionId));
  } finally {
    foreign.release();
  }
});

test("recovery enumeration checks filenames and file type without following symlinks", (t) => {
  const { root, runtime } = fixture(t);
  const reference = {
    version: 1 as const,
    canonicalRepoKey: join(root, "repository", ".git"),
    piSessionId: randomUUID(),
    piSessionFile: join(root, "saved.jsonl"),
  };
  writeManagerRecoveryReference(runtime, reference);
  const [filename] = readdirSync(runtime.managerRecovery);
  assert.ok(filename);
  const recordPath = join(runtime.managerRecovery, filename);
  writeFileSync(join(runtime.managerRecovery, ".DS_Store"), "");
  assert.deepEqual(listManagerRecoveryReferences(runtime), {
    references: [reference],
    complete: true,
  });
  writeFileSync(join(runtime.managerRecovery, `${"a".repeat(64)}.json`), readFileSync(recordPath));
  mkdirSync(join(runtime.managerRecovery, `${"b".repeat(64)}.json`));
  if (process.platform !== "win32")
    symlinkSync(recordPath, join(runtime.managerRecovery, `${"c".repeat(64)}.json`));
  assert.deepEqual(listManagerRecoveryReferences(runtime), {
    references: [reference],
    complete: false,
  });
});

test("directory discovery reports depth truncation and honors cancellation", async (t) => {
  const { projectsRoot, calls, observe } = fixture(t);
  init(join(projectsRoot, ...Array.from({ length: 13 }, () => "namespace")));
  const result = await observe({ projectInventory: "full" });
  assert.equal(result.complete, false);
  assert.match(result.diagnostics.join(" "), /depth limit/);
  assert.deepEqual(result.projects, []);
  assert.deepEqual(calls, []);
  for (let index = 0; index < 41; index++) mkdirSync(join(projectsRoot, `folder-${index}`));
  const shallow = await observe({ projectInventory: "shallow" });
  assert.equal(shallow.complete, false);
  assert.match(shallow.diagnostics.join(" "), /directory observation limit/);
  assert.equal(shallow.projectFolders.length, 40);
  assert.deepEqual(shallow.projects, []);
  const signal = AbortSignal.abort(new Error("discovery canceled"));
  await assert.rejects(observe({ projectInventory: "full", signal }), /discovery canceled/);
});
