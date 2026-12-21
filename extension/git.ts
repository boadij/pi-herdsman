import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { devNull } from "node:os";
import { sameDirectory } from "./directory-identity.ts";

async function gitPath(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  argument: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await pi.exec("git", ["rev-parse", "--path-format=absolute", argument], {
    cwd,
    signal,
    timeout: 10_000,
  });
  const path = String(result.stdout ?? "").trim();
  if (
    result.code !== 0 ||
    result.killed ||
    result.truncated ||
    result.stderr?.trim() ||
    !isAbsolute(path)
  )
    throw new Error("Git local repository identity is unavailable");
  return realpathSync.native(path);
}

export function gitCommonDirectory(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  return gitPath(pi, cwd, "--git-common-dir", signal);
}

export async function gitRepositoryScope(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  const [checkoutPath, gitDir, commonDir] = await Promise.all([
    gitPath(pi, cwd, "--show-toplevel", signal),
    gitPath(pi, cwd, "--git-dir", signal),
    gitCommonDirectory(pi, cwd, signal),
  ]);
  const isPrimary = sameDirectory(gitDir, commonDir);
  return { checkoutPath, canonicalRepoKey: commonDir, isPrimary };
}

export async function gitManagerRepositoryScope(
  pi: Pick<ExtensionAPI, "exec">,
  cwd: string,
  signal?: AbortSignal,
) {
  const scope = await gitRepositoryScope(pi, cwd, signal);
  if (!scope.isPrimary) throw new Error("Manager activation requires the primary checkout");
  return { ...scope, repoKey: scope.canonicalRepoKey, repoName: basename(scope.checkoutPath) };
}

export const gitInventoryLimit = 100;
export const gitDiscoveryTimeoutMs = 5_000;
export const gitOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// A command can exceed the byte budget before reaching the record limit. In
// that case return no partial records: framing and completeness are unverified.
export function managerGitRunner(cwd: string, signal?: AbortSignal) {
  // Use one checked environment for discovery, validation, and execution.
  const inheritedEnv = { ...process.env };
  const inheritedKeys = new Set(
    Object.keys(inheritedEnv).map((key) =>
      process.platform === "win32" ? key.toUpperCase() : key,
    ),
  );
  if (
    [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_NAMESPACE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_SHALLOW_FILE",
      "GIT_IMPLICIT_WORK_TREE",
      "GIT_GRAFT_FILE",
      "GIT_CONFIG",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_NOSYSTEM",
    ].some((key) => inheritedKeys.has(key))
  ) {
    throw new Error("Manager Git is unavailable with Git repository or configuration overrides");
  }
  return async (args: string[], allowedCodes = [0], mode?: "network" | "capture-stderr") => {
    signal?.throwIfAborted();
    return new Promise<{ stdout: string; stderr?: string; code: number }>((resolve, reject) => {
      const failure = "Git command failed, timed out or was cancelled";
      // On POSIX a separate session also prevents SSH from prompting on Pi's tty.
      const processGroup = process.platform !== "win32";
      const child = spawn("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
        cwd,
        detached: processGroup,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...inheritedEnv,
          LC_ALL: "C",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: devNull,
          SSH_ASKPASS_REQUIRE: "never",
          GCM_INTERACTIVE: "never",
        },
      });
      const output: Buffer[] = [];
      const diagnostics: Buffer[] = [];
      let bytes = 0;
      let hasStderr = false;
      let reason: string | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const kill = (kind: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          if (processGroup) process.kill(-child.pid, kind);
          else child.kill(kind);
        } catch {
          /* The process may already have exited. */
        }
      };
      const stop = (message: string) => {
        if (reason) return;
        reason = message;
        kill("SIGTERM");
        escalation = setTimeout(() => {
          kill("SIGKILL");
          // A helper outside the process group must not hold the pipes open.
          child.stdout.destroy();
          child.stderr.destroy();
        }, 1_000);
      };
      const abort = () => stop(failure);
      const timer = setTimeout(abort, mode === "network" ? 60_000 : 10_000);
      signal?.addEventListener("abort", abort, { once: true });
      const collect = (chunk: Buffer, stderr: boolean) => {
        if (reason) return;
        bytes += chunk.length;
        if (bytes > 256 * 1024) stop("Git output exceeded the byte limit; evidence is unavailable");
        else if (!stderr) output.push(chunk);
        else if (mode === "capture-stderr") diagnostics.push(chunk);
        else if (!mode && chunk.toString().trim()) hasStderr = true;
      };
      child.stdout.on("data", (chunk: Buffer) => collect(chunk, false));
      child.stderr.on("data", (chunk: Buffer) => collect(chunk, true));
      child.on("error", () => stop(failure));
      child.once("close", (code) => {
        clearTimeout(timer);
        clearTimeout(escalation);
        signal?.removeEventListener("abort", abort);
        if (!reason && !hasStderr && code !== null && allowedCodes.includes(code)) {
          resolve({
            stdout: Buffer.concat(output).toString("utf8"),
            code,
            stderr:
              mode === "capture-stderr" ? Buffer.concat(diagnostics).toString("utf8") : undefined,
          });
        } else reject(new Error(reason ?? failure));
      });
    });
  };
}

export type ManagerGitRunner = ReturnType<typeof managerGitRunner>;

export function boundedInventory<T>(items: T[]) {
  return { items: items.slice(0, gitInventoryLimit), truncated: items.length > gitInventoryLimit };
}

export function gitNulRecords(stdout: string) {
  if (!stdout) return [];
  if (!stdout.endsWith("\0")) throw new Error("Git evidence was not correctly framed");
  return stdout.slice(0, -1).split("\0");
}

export async function resolveGitCommit(git: ManagerGitRunner, ref: string) {
  if (!ref || ref.length > 1024 || ref.startsWith("-")) throw new Error("Unsupported Git revision");
  const exact = ref === "HEAD" || gitOid.test(ref);
  const candidates =
    exact || /^refs\/(?:heads|remotes)\//u.test(ref)
      ? [ref]
      : [`refs/heads/${ref}`, `refs/remotes/${ref}`];
  const commits = [];
  for (const candidate of candidates) {
    if (!exact) {
      const { code } = await git(["check-ref-format", candidate], [0, 1]);
      if (code !== 0) throw new Error("Unsupported Git revision");
    }
    const object = exact
      ? candidate
      : (await git(["for-each-ref", "--format=%(refname)%00%(objectname)", "--", candidate])).stdout
          .split("\n")
          .find((record) => record.startsWith(`${candidate}\0`))
          ?.split("\0")[1];
    if (!object) continue;
    if (!exact && !gitOid.test(object)) throw new Error("Git branch evidence is unavailable");
    const result = await git([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${object}^{commit}`,
    ]);
    const sha = result.stdout.trim();
    if (!gitOid.test(sha) || (gitOid.test(ref) && sha !== ref))
      throw new Error("Unsupported Git commit ID");
    commits.push(sha);
  }
  if (commits.length !== 1)
    throw new Error(
      commits.length
        ? "Ambiguous Git branch; use its full ref"
        : "Git commit could not be resolved",
    );
  return { ref, sha: commits[0]! };
}

export function privateRepositoryRoot(projectRoot: string): string | undefined {
  if (
    Object.keys(process.env).some((key) =>
      ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_IMPLICIT_WORK_TREE"].includes(
        process.platform === "win32" ? key.toUpperCase() : key,
      ),
    )
  )
    throw new Error("Cannot resolve private repository settings with Git repository overrides");
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["rev-parse", "--is-inside-work-tree", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: projectRoot,
        // The catch below matches Git's English diagnostic.
        env: { ...process.env, LC_ALL: "C" },
        encoding: "utf8",
        timeout: gitDiscoveryTimeoutMs,
        maxBuffer: 8_192,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch (error) {
    const failure = error as Error & {
      code?: string;
      status?: number | null;
      stderr?: Buffer | string;
    };
    const diagnostic = failure.stderr?.toString() ?? "";
    if (
      failure.code === "ENOENT" ||
      (failure.status === 128 && /not a git repository/u.test(diagnostic))
    )
      return undefined;
    throw new Error(
      `Cannot resolve private repository for ${projectRoot}: ${diagnostic.trimEnd() || failure.message}`,
      { cause: error },
    );
  }
  const [inside, commonDir, ...extra] = output.trimEnd().split(/\r?\n/u);
  if (inside === "false") return undefined;
  if (inside !== "true" || !commonDir || !isAbsolute(commonDir) || extra.length)
    throw new Error(`Invalid Git common-directory result for ${projectRoot}`);
  return join(realpathSync(commonDir), "pi-herdsman");
}
