import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { sameDirectory } from "./directory-identity.ts";
import { gitRepositoryScope } from "./git.ts";
import {
  ensurePrimaryWorkspace,
  findPrimaryWorkspace,
  herdrSessionSnapshot,
  lockLifecycleForWorkspace,
  runHerdr,
  type HerdrRecord,
  type HerdrSessionSnapshot,
} from "./herdr.ts";
import { resolveLocalRepositoryPath, verifyLocalRepositoryPath } from "./repository.ts";
import { hasControls } from "./repository-path.ts";

export interface OpenWorkspaceParams {
  path: string;
  label?: string;
}

export interface RenameWorkspaceParams {
  workspace: string;
  label: string;
}

function workspaceLabel(value: string): string {
  if (!value.trim() || hasControls(value)) throw new Error("Invalid workspace label");
  return value.trim();
}

function exactWorkspace(snapshot: HerdrSessionSnapshot, id: unknown): HerdrRecord {
  if (typeof id !== "string" || !id) throw new Error("Herdr did not return a workspace ID");
  const matches = snapshot.workspaces.filter((item) => item?.workspace_id === id);
  if (matches.length !== 1)
    throw new Error(`Workspace ${JSON.stringify(id)} is missing or ambiguous in Herdr`);
  return matches[0]!;
}

function isDirectoryAt(observed: unknown, expected: string): boolean {
  return typeof observed === "string" && isAbsolute(observed) && sameDirectory(observed, expected);
}

function withinCheckout(observed: unknown, checkout: string): boolean {
  if (typeof observed !== "string" || !isAbsolute(observed)) return false;
  try {
    const fromRoot = relative(checkout, realpathSync.native(observed));
    return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
  } catch {
    return false;
  }
}

function checkoutCandidate(
  snapshot: HerdrSessionSnapshot,
  path: string,
  allowCheckoutSubdirectory = false,
): HerdrRecord | undefined {
  const matches = snapshot.workspaces.filter((item) =>
    item?.worktree != null
      ? isDirectoryAt(item.worktree.checkout_path, path)
      : snapshot.panes.some(
          (pane) =>
            pane?.workspace_id === item?.workspace_id &&
            (isDirectoryAt(pane?.cwd, path) ||
              (allowCheckoutSubdirectory && withinCheckout(pane?.cwd, path))),
        ),
  );
  if (matches.length > 1)
    throw new Error(
      `Ambiguous workspace placement: ${matches.map((item) => JSON.stringify(item.workspace_id)).join(", ")}`,
    );
  return matches.length ? exactWorkspace(snapshot, matches[0]!.workspace_id) : undefined;
}

async function workspaceRepository(pi: ExtensionAPI, path: string, signal?: AbortSignal) {
  const probe = await pi.exec("git", ["rev-parse", "--show-toplevel"], {
    cwd: path,
    signal,
    timeout: 10_000,
  });
  signal?.throwIfAborted();
  if (
    probe.code === 128 &&
    !probe.killed &&
    !probe.truncated &&
    !probe.stdout.trim() &&
    /^fatal: not a git repository(?:\s|$)/iu.test(probe.stderr) &&
    !lstatSync(join(path, ".git"), { throwIfNoEntry: false })
  )
    return undefined;
  const repository = await gitRepositoryScope(pi, path, signal);
  if (!sameDirectory(repository.checkoutPath, path))
    throw new Error("Select the exact Git checkout root to open a workspace");
  return repository;
}

export async function openWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: OpenWorkspaceParams,
  assertCurrentAuthority: () => Promise<void>,
): Promise<{ workspaceId: string; path: string; reused: boolean }> {
  await assertCurrentAuthority();
  const { signal } = ctx;
  const label = params.label === undefined ? undefined : workspaceLabel(params.label);
  const selected = resolveLocalRepositoryPath(params.path);
  if (!selected.exists) throw new Error("Workspace path must be an existing directory");
  const { path } = selected;
  const repository = await workspaceRepository(pi, path, signal);
  const release = await lockLifecycleForWorkspace(
    `workspace-open:${repository?.canonicalRepoKey ?? path}`,
    signal,
  );
  const authorize = async () => {
    await assertCurrentAuthority();
    signal?.throwIfAborted();
    verifyLocalRepositoryPath(selected);
  };
  try {
    if (repository?.isPrimary) {
      const opened = await ensurePrimaryWorkspace(pi, ctx, {
        repository,
        signal,
        assertCurrentAuthority: authorize,
        ...(label === undefined ? {} : { workspaceLabel: label }),
      });
      return {
        workspaceId: opened.workspaceId,
        path: opened.checkoutPath,
        reused: !opened.created,
      };
    }

    if (repository) {
      const before = await herdrSessionSnapshot(pi, ctx, signal);
      const existing = checkoutCandidate(before, path, true);
      const topology = await runHerdr(pi, ctx, ["worktree", "list", "--cwd", path], { signal });
      const primary = topology?.source?.source_checkout_path;
      if (
        typeof primary !== "string" ||
        !isAbsolute(primary) ||
        !isDirectoryAt(topology?.source?.repo_key, repository.canonicalRepoKey) ||
        !Array.isArray(topology?.worktrees) ||
        topology.worktrees.filter(
          (tree: HerdrRecord) =>
            tree?.is_linked_worktree === true && isDirectoryAt(tree.path, path),
        ).length !== 1
      )
        throw new Error("Herdr did not verify the linked checkout and its primary source");

      const primaryId = await findPrimaryWorkspace(pi, ctx, {
        repository: { checkoutPath: primary, canonicalRepoKey: repository.canonicalRepoKey },
        signal,
        assertCurrentAuthority: authorize,
      });
      const live = await gitRepositoryScope(pi, path, signal);
      if (
        live.isPrimary ||
        !sameDirectory(live.checkoutPath, path) ||
        !sameDirectory(live.canonicalRepoKey, repository.canonicalRepoKey) ||
        (existing?.worktree != null &&
          (existing.worktree.is_linked_worktree !== true ||
            !isDirectoryAt(existing.worktree.repo_key, repository.canonicalRepoKey)))
      )
        throw new Error("Linked workspace checkout identity conflicts with Git");

      await authorize();
      // Herdr 0.9.5 can apply --label even when reusing a workspace. Omit it
      // here and only label a verified newly opened workspace afterwards.
      const opened = await runHerdr(
        pi,
        ctx,
        [
          "worktree",
          "open",
          ...(primaryId ? ["--workspace", primaryId] : ["--cwd", primary]),
          "--path",
          path,
          "--no-focus",
        ],
        { signal },
      );
      const workspaceId = opened?.workspace?.workspace_id;
      const after = await herdrSessionSnapshot(pi, ctx, signal);
      const candidate = checkoutCandidate(after, path, true);
      if (
        !candidate ||
        candidate.workspace_id !== workspaceId ||
        (existing && existing.workspace_id !== workspaceId) ||
        candidate.worktree?.is_linked_worktree !== true ||
        !isDirectoryAt(candidate.worktree.repo_key, repository.canonicalRepoKey) ||
        typeof opened?.already_open !== "boolean"
      )
        throw new Error(`Could not verify linked workspace ${JSON.stringify(workspaceId)}`);
      if (!opened.already_open && label !== undefined)
        await renameWorkspace(pi, ctx, { workspace: workspaceId, label }, authorize);
      return { workspaceId, path, reused: opened.already_open };
    }

    const verifyOrdinary = (snapshot: HerdrSessionSnapshot, candidate: HerdrRecord) => {
      const panes = snapshot.panes.filter((pane) => pane?.workspace_id === candidate.workspace_id);
      if (
        candidate.worktree != null ||
        !panes.length ||
        !panes.every((pane) => isDirectoryAt(pane.cwd, path))
      )
        throw new Error(
          `Directory association is ambiguous for ${JSON.stringify(candidate.workspace_id)}`,
        );
      return candidate.workspace_id as string;
    };
    if (await workspaceRepository(pi, path, signal))
      throw new Error("Workspace directory became a Git checkout");
    await authorize();
    // A native snapshot is point-in-time; take it after the asynchronous
    // preflight so reuse or creation does not rely on earlier placement.
    const current = await herdrSessionSnapshot(pi, ctx, signal);
    signal?.throwIfAborted();
    verifyLocalRepositoryPath(selected);
    const existing = checkoutCandidate(current, path);
    if (existing) return { workspaceId: verifyOrdinary(current, existing), path, reused: true };

    const opened = await runHerdr(
      pi,
      ctx,
      [
        "workspace",
        "create",
        "--cwd",
        path,
        "--no-focus",
        ...(label === undefined ? [] : ["--label", label]),
      ],
      { signal },
    );
    const workspaceId = opened?.workspace?.workspace_id;
    const after = await herdrSessionSnapshot(pi, ctx, signal);
    const candidate = checkoutCandidate(after, path);
    if (!candidate || candidate.workspace_id !== workspaceId)
      throw new Error(`Could not verify created workspace ${JSON.stringify(workspaceId)}`);
    return { workspaceId: verifyOrdinary(after, candidate), path, reused: false };
  } finally {
    release();
  }
}

export async function renameWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: RenameWorkspaceParams,
  assertCurrentAuthority: () => Promise<void>,
): Promise<{ workspaceId: string; label: string }> {
  await assertCurrentAuthority();
  const { signal } = ctx;
  const { workspace: workspaceId } = params;
  const label = workspaceLabel(params.label);
  exactWorkspace(await herdrSessionSnapshot(pi, ctx, signal), workspaceId);
  await assertCurrentAuthority();
  signal?.throwIfAborted();
  await runHerdr(pi, ctx, ["workspace", "rename", workspaceId, label], { signal });
  const current = exactWorkspace(await herdrSessionSnapshot(pi, ctx, signal), workspaceId);
  if (current.label !== label)
    throw new Error(`Could not verify updated label for workspace ${JSON.stringify(workspaceId)}`);
  return { workspaceId, label: current.label };
}
