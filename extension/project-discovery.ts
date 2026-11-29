import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { readConfig } from "./config.ts";
import { OperationError } from "./errors.ts";
import {
  gitRepositoryScope,
  herdrSessionSnapshot,
  runHerdr,
  worktreeGroupScopeFromTopology,
  sameDirectory,
  type HerdrSessionSnapshot,
} from "./herdr.ts";
import { parseGitWorktreeInventory } from "./lead/project.ts";
import { readProcessLockStatus } from "./lock.ts";
import { requireNoLiveLegacyManager } from "./manager-git.ts";
import { readSavedManagerSession } from "./manager-recovery.ts";
import { resolveLocalRepositoryPath } from "./repository.ts";
import {
  listManagerRecoveryReferences,
  managerDescriptorPath,
  readManagerDescriptorStatus,
  readManagerRecoveryReference,
  sameManagerDescriptor,
  type ManagerDescriptor,
  type ManagerRecoveryReference,
  type SupervisionRuntime,
} from "./supervision.ts";

type Repository = Awaited<ReturnType<typeof gitRepositoryScope>>;
type Workspace = {
  workspaceId: string;
  checkoutPath: string;
  isPrimary: boolean;
};
type Project = {
  canonicalRepoKey: string;
  primaryCheckoutPath?: string;
  linkedCheckoutPaths?: string[];
  workspaces: Workspace[];
  managerStatus: "running" | "recoverable" | "none" | "unknown";
};
type NativeWorkspace = {
  workspaceId: string;
  label?: string;
  current: boolean;
  path?: string;
  paneDirectory?: string;
  canonicalRepoKey?: string;
};

export type EnvironmentObservation = {
  projectsDirectory: string;
  workspaces: NativeWorkspace[];
  projectFolders: string[];
  workspaceInventoryAvailable: boolean;
  projects: Project[];
  complete: boolean;
  diagnostics: string[];
};

const MAX_PROJECTS = 200;
const MAX_DIRECTORIES = 2_000;
const MAX_DIRECTORY_ENTRIES = 20_000;
const MAX_DEPTH = 12;
const MAX_SHALLOW_DIRECTORIES = 41; // Configured root plus up to 40 children.
const MAX_SHALLOW_ENTRIES = 128;
const MAX_WORKSPACE_PATHS = 400;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;

function validPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

export async function discoverEnvironment(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: {
    runtime: SupervisionRuntime;
    projectInventory?: "shallow" | "full";
    signal?: AbortSignal;
    inventory?: HerdrSessionSnapshot | null;
    verifyRunningManager(
      repository: Repository,
      descriptor: ManagerDescriptor,
      signal: AbortSignal,
    ): Promise<void>;
  },
): Promise<EnvironmentObservation> {
  const { runtime } = options;
  const callerSignal = options.signal ?? ctx.signal;
  const deadline = AbortSignal.timeout(options.projectInventory === "full" ? 30_000 : 5_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  const diagnostics = new Set<string>();
  let projectsDirectory = readConfig().projectsDirectory;
  const workspaces = new Map<string, NativeWorkspace>();
  const projectFolders: string[] = [];
  let workspaceInventoryAvailable = false;
  let workspaceInventoryCovered = false;
  const unresolvedCheckouts = new Set<string>();
  const projects = new Map<string, Project>();
  const scopes = new Map<string, Promise<Repository>>();
  const recoveryResults = new Map<string, { path: string; id: string; valid: boolean }>();

  const scope = (path: string) => {
    signal.throwIfAborted();
    const prior = scopes.get(path);
    if (prior) return prior;
    const pending = gitRepositoryScope(pi, path, signal);
    scopes.set(path, pending);
    return pending;
  };
  const add = (repository: Repository, workspaceId?: string) => {
    const key = repository.canonicalRepoKey;
    let project = projects.get(key);
    if (!project) {
      if (projects.size >= MAX_PROJECTS) {
        diagnostics.add("Project observation limit reached");
        return;
      }
      project = {
        canonicalRepoKey: key,
        workspaces: [],
        managerStatus: "unknown",
      };
      projects.set(key, project);
    }
    if (repository.isPrimary) project.primaryCheckoutPath = repository.checkoutPath;
    else {
      const linked = (project.linkedCheckoutPaths ??= []);
      if (!linked.includes(repository.checkoutPath)) linked.push(repository.checkoutPath);
    }
    if (
      workspaceId &&
      !project.workspaces.some(
        (placement) =>
          placement.workspaceId === workspaceId &&
          placement.checkoutPath === repository.checkoutPath,
      )
    ) {
      project.workspaces.push({
        workspaceId,
        checkoutPath: repository.checkoutPath,
        isPrimary: repository.isPrimary,
      });
    }
  };

  async function observeWorkspaces(inventory: HerdrSessionSnapshot) {
    let covered = true;
    const ids = new Set<string>();
    const current = process.env.HERDR_WORKSPACE_ID;
    const panePaths = new Map<string, Set<string>>();
    for (const item of inventory.workspaces) {
      signal.throwIfAborted();
      const id = item?.workspace_id;
      if (typeof id !== "string" || !id || id.includes("\0")) {
        covered = false;
        diagnostics.add("Herdr workspace identity could not be verified");
        continue;
      }
      if (workspaces.has(id)) {
        ids.delete(id);
        const workspace = workspaces.get(id)!;
        delete workspace.label;
        covered = false;
        diagnostics.add("Herdr workspace identity is ambiguous");
        continue;
      }
      if (workspaces.size >= MAX_WORKSPACE_PATHS && id !== current) {
        covered = false;
        diagnostics.add("Herdr workspace inventory limit reached");
        continue;
      }
      ids.add(id);
      workspaces.set(id, {
        workspaceId: id,
        label: typeof item.label === "string" ? item.label : undefined,
        current: id === current,
      });
    }
    for (const pane of inventory.panes) {
      signal.throwIfAborted();
      if (!ids.has(pane?.workspace_id) || !validPath(pane?.cwd)) continue;
      const paths = panePaths.get(pane.workspace_id) ?? new Set<string>();
      paths.add(pane.cwd);
      panePaths.set(pane.workspace_id, paths);
    }
    let observations = 0;
    for (const item of inventory.workspaces) {
      signal.throwIfAborted();
      const id = item?.workspace_id;
      if (!ids.has(id)) continue;
      const workspace = workspaces.get(id)!;
      const directories = new Set<string>();
      const membership = item.worktree;
      let verified: Repository | undefined;
      let checkout = membership?.checkout_path;
      let repoKey = membership?.repo_key;
      try {
        if (membership == null) {
          const topology = await runHerdr(pi, ctx, ["worktree", "list", "--workspace", id], {
            signal,
          });
          const group = worktreeGroupScopeFromTopology(id, topology);
          if (group.primaryWorkspaceId !== id) throw new Error("Not the primary workspace");
          checkout = topology.source.source_checkout_path;
          repoKey = group.repoKey;
        }
        if (!validPath(checkout) || !validPath(repoKey)) throw new Error("Invalid native checkout");
        const repository = await scope(checkout);
        if (
          !sameDirectory(checkout, repository.checkoutPath) ||
          !sameDirectory(repoKey, repository.canonicalRepoKey) ||
          (membership == null
            ? !repository.isPrimary
            : membership.is_linked_worktree !== !repository.isPrimary)
        )
          throw new Error("Herdr checkout identity disagrees with Git");
        verified = repository;
      } catch (error) {
        signal.throwIfAborted();
        if (validPath(checkout)) unresolvedCheckouts.add(checkout);
        if (validPath(repoKey)) unresolvedCheckouts.add(repoKey);
        const nonGit =
          membership == null &&
          error instanceof OperationError &&
          error.detail.operation === "herdr worktree list" &&
          error.detail.details?.herdrCode === "not_git_worktree" &&
          error.detail.details.killed === false;
        if (!nonGit) diagnostics.add("Some Herdr checkout placements could not be verified");
      }
      if (verified) {
        workspace.path = verified.checkoutPath;
        workspace.canonicalRepoKey = verified.canonicalRepoKey;
        add(verified, id);
        continue;
      }
      if (membership != null) continue;
      let gitHint = false;
      for (const path of panePaths.get(id) ?? []) {
        if (++observations > MAX_WORKSPACE_PATHS) {
          diagnostics.add("Herdr workspace observation limit reached");
          return false;
        }
        try {
          const directory = realpathSync.native(path);
          if (!statSync(directory).isDirectory()) throw new Error("Not a directory");
          directories.add(directory);
          if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false })) {
            gitHint = true;
            const repository = await scope(directory);
            if (!sameDirectory(directory, repository.checkoutPath))
              throw new Error("Pane does not identify an exact Git checkout");
            add(repository);
            unresolvedCheckouts.add(repository.canonicalRepoKey);
          }
        } catch {
          signal.throwIfAborted();
          unresolvedCheckouts.add(path);
          diagnostics.add("Some Herdr pane directories could not be verified");
        }
      }
      if (directories.size === 1) [workspace.paneDirectory] = directories;
      if (gitHint || directories.size !== 1)
        diagnostics.add("Some Herdr workspace paths were unavailable or ambiguous");
    }
    return covered;
  }

  async function observeRecovery(reference: ManagerRecoveryReference): Promise<boolean> {
    let valid = false;
    try {
      signal.throwIfAborted();
      const saved = readSavedManagerSession(
        { id: reference.piSessionId, path: reference.piSessionFile },
        { maxBytes: MAX_SESSION_BYTES },
      );
      const repository = await scope(saved.checkoutPath);
      if (
        repository.canonicalRepoKey === reference.canonicalRepoKey &&
        repository.isPrimary &&
        sameDirectory(saved.checkoutPath, repository.checkoutPath)
      ) {
        add(repository);
        valid = saved.role === "manager";
      }
    } catch {
      signal.throwIfAborted();
    }
    if (!valid) diagnostics.add("Some saved Manager sessions could not be verified");
    recoveryResults.set(reference.canonicalRepoKey, {
      path: reference.piSessionFile,
      id: reference.piSessionId,
      valid,
    });
    return valid;
  }

  async function observeProjectsDirectory() {
    const shallow = options.projectInventory === "shallow";
    const root = resolveLocalRepositoryPath(projectsDirectory);
    projectsDirectory = root.path;
    if (!root.exists) return;
    const pending = [{ path: root.path, depth: 0 }];
    let visited = 0;
    let entries = 0;
    let entryLimitReached = false;
    while (pending.length) {
      signal.throwIfAborted();
      if (
        ++visited > (shallow ? MAX_SHALLOW_DIRECTORIES : MAX_DIRECTORIES) ||
        projects.size >= MAX_PROJECTS
      ) {
        diagnostics.add("Projects directory observation limit reached");
        return;
      }
      const { path, depth } = pending.pop()!;
      try {
        // Recheck the path component chain before opening a queued directory.
        const directory = resolveLocalRepositoryPath(path);
        if (!directory.exists || directory.path !== path)
          throw new Error("Projects directory changed during observation");
        const marker = lstatSync(join(path, ".git"), { throwIfNoEntry: false });
        if (marker) {
          if (!marker.isDirectory() && !marker.isFile()) throw new Error("Unsupported Git marker");
          const repository = await scope(path);
          if (!sameDirectory(repository.checkoutPath, path))
            throw new Error("Git checkout root does not match discovery candidate");
          add(repository);
          continue;
        }
        if (depth === 1) {
          if (projectFolders.length < MAX_PROJECTS) projectFolders.push(path);
          else diagnostics.add("Project folder observation limit reached");
        }
        if (entryLimitReached || (shallow && depth === 1)) continue;
        const children = await opendir(path);
        for await (const entry of children) {
          signal.throwIfAborted();
          if (++entries > (shallow ? MAX_SHALLOW_ENTRIES : MAX_DIRECTORY_ENTRIES)) {
            diagnostics.add("Projects directory entry limit reached");
            entryLimitReached = true;
            break;
          }
          if (!entry.isDirectory() || entry.name === ".git") continue;
          if (depth >= MAX_DEPTH) {
            diagnostics.add("Projects directory depth limit reached");
            break;
          }
          pending.push({ path: join(path, entry.name), depth: depth + 1 });
        }
      } catch {
        signal.throwIfAborted();
        diagnostics.add("Some projects directory locations could not be verified");
      }
    }
  }

  async function observeManager(project: Project) {
    const key = project.canonicalRepoKey;
    try {
      signal.throwIfAborted();
      const status = readManagerDescriptorStatus(runtime, key);
      if (status?.live) {
        const checkout = project.primaryCheckoutPath;
        if (
          !checkout ||
          !project.workspaces.some(
            (workspace) =>
              workspace.workspaceId === status.descriptor.workspaceId &&
              workspace.checkoutPath === checkout &&
              workspace.isPrimary,
          )
        )
          throw new Error("Manager workspace not verified");
        await options.verifyRunningManager(
          { checkoutPath: checkout, canonicalRepoKey: key, isPrimary: true },
          status.descriptor,
          signal,
        );
        signal.throwIfAborted();
        const confirmed = readManagerDescriptorStatus(runtime, key);
        if (!confirmed?.live || !sameManagerDescriptor(confirmed.descriptor, status.descriptor))
          throw new Error("Manager lease changed during observation");
        project.managerStatus = "running";
        return;
      }
      if (
        !workspaceInventoryCovered ||
        unresolvedCheckouts.has(key) ||
        (project.primaryCheckoutPath && unresolvedCheckouts.has(project.primaryCheckoutPath))
      )
        throw new Error("Herdr workspace observation incomplete for this repository");
      const checkNoPendingLaunch = () => {
        const path = managerDescriptorPath(runtime, key);
        if (
          lstatSync(`${path}.unsettled`, { throwIfNoEntry: false }) ||
          (lstatSync(`${path}.startup.lock`, { throwIfNoEntry: false }) &&
            readProcessLockStatus(`${path}.startup.lock`).live)
        )
          throw new Error("Manager launch is unsettled or in progress");
      };
      checkNoPendingLaunch();
      const workspaceId = project.workspaces.find((workspace) => workspace.isPrimary)?.workspaceId;
      await requireNoLiveLegacyManager(pi, runtime, key, workspaceId, signal);
      signal.throwIfAborted();
      const reference = readManagerRecoveryReference(runtime, key);
      const known = recoveryResults.get(key);
      const valid =
        reference &&
        (known?.path === reference.piSessionFile && known.id === reference.piSessionId
          ? known.valid
          : await observeRecovery(reference));
      checkNoPendingLaunch();
      if (readManagerDescriptorStatus(runtime, key)?.live)
        throw new Error("Manager lease changed during observation");
      if (reference && !valid) return;
      project.managerStatus = reference ? "recoverable" : "none";
    } catch {
      signal.throwIfAborted();
      diagnostics.add("Some Manager authority or readiness observations were inconclusive");
    }
  }

  let remainingWorktrees = MAX_WORKSPACE_PATHS;
  async function observeWorktrees(project: Project) {
    signal.throwIfAborted();
    if (remainingWorktrees < 0) return;
    const cwd = project.primaryCheckoutPath ?? project.linkedCheckoutPaths?.[0];
    if (!cwd) return;
    try {
      const result = await pi.exec("git", ["worktree", "list", "--porcelain", "-z"], {
        cwd,
        signal,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
      signal.throwIfAborted();
      const inventory =
        !result.code &&
        !result.killed &&
        !result.truncated &&
        parseGitWorktreeInventory(result.stdout);
      if (!inventory) throw new Error("Git worktree inventory unavailable");
      for (const worktree of inventory) {
        signal.throwIfAborted();
        if (--remainingWorktrees < 0) {
          diagnostics.add("Git worktree observation limit reached");
          return;
        }
        if (
          !worktree.head ||
          worktree.prunable ||
          worktree.path === project.primaryCheckoutPath ||
          project.linkedCheckoutPaths?.includes(worktree.path)
        )
          continue;
        try {
          const repository = await scope(worktree.path);
          if (
            repository.canonicalRepoKey !== project.canonicalRepoKey ||
            !sameDirectory(worktree.path, repository.checkoutPath)
          )
            throw new Error("Git worktree identity changed");
          add(repository);
        } catch {
          signal.throwIfAborted();
          diagnostics.add("Some Git linked checkouts could not be verified");
        }
      }
    } catch {
      signal.throwIfAborted();
      diagnostics.add("Some Git worktree inventories were unavailable");
    }
  }

  try {
    signal.throwIfAborted();
    try {
      const inventory =
        options.inventory === undefined
          ? await herdrSessionSnapshot(pi, ctx, signal)
          : options.inventory;
      if (!inventory) throw new Error("Herdr workspace observation unavailable");
      workspaceInventoryAvailable = true;
      workspaceInventoryCovered = await observeWorkspaces(inventory);
    } catch {
      signal.throwIfAborted();
      diagnostics.add("Herdr workspace observation unavailable");
    }
    const { references, complete } = listManagerRecoveryReferences(runtime, signal);
    if (!complete) diagnostics.add("Manager recovery record observation incomplete");
    for (const reference of references) {
      if (recoveryResults.size >= MAX_PROJECTS) {
        diagnostics.add("Manager recovery observation limit reached");
        break;
      }
      await observeRecovery(reference);
    }
    if (options.projectInventory) {
      try {
        await observeProjectsDirectory();
      } catch {
        signal.throwIfAborted();
        diagnostics.add("Configured projects directory observation unavailable");
      }
    }
    const observedWorktrees = new Set<Project>();
    for (const project of projects.values()) {
      // A linked checkout can reveal its primary checkout without assuming
      // that every common directory lives inside the primary checkout.
      if (!project.primaryCheckoutPath) {
        const possiblePrimary = dirname(project.canonicalRepoKey);
        if (join(possiblePrimary, ".git") === project.canonicalRepoKey) {
          try {
            const repository = await scope(possiblePrimary);
            if (repository.canonicalRepoKey === project.canonicalRepoKey && repository.isPrimary)
              add(repository);
          } catch {
            signal.throwIfAborted();
          }
        }
      }
      if (!project.primaryCheckoutPath) {
        await observeWorktrees(project);
        observedWorktrees.add(project);
      }
      await observeManager(project);
    }
    for (const project of projects.values())
      if (!observedWorktrees.has(project)) await observeWorktrees(project);
  } catch (error) {
    callerSignal?.throwIfAborted();
    if (!deadline.aborted) throw error;
    diagnostics.add("Environment observation time limit reached");
  }
  callerSignal?.throwIfAborted();
  for (const project of projects.values()) project.linkedCheckoutPaths?.sort();
  return {
    projectsDirectory,
    workspaces: [...workspaces.values()].sort(
      (a, b) => Number(b.current) - Number(a.current) || a.workspaceId.localeCompare(b.workspaceId),
    ),
    projectFolders: projectFolders.sort(),
    workspaceInventoryAvailable,
    projects: [...projects.values()].sort((a, b) =>
      a.canonicalRepoKey.localeCompare(b.canonicalRepoKey),
    ),
    complete: diagnostics.size === 0,
    diagnostics: [...diagnostics],
  };
}
