import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { devNull, tmpdir } from "node:os";
import { trustedHelper } from "./herdr-core-process.ts";

export const gitInventoryLimit = 100;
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

export class RepositoryDiscoveryError extends Error {
  readonly reason:
    | "git-overrides"
    | "git-output"
    | "git-timeout"
    | "git-timeout-sample-launcher"
    | "git-timeout-sample-git"
    | "git-timeout-sample-unknown"
    | "git-buffer"
    | "git-signal"
    | "git-exit"
    | "git-spawn"
    | "git-unknown";

  constructor(message: string, reason: RepositoryDiscoveryError["reason"], options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

function closeDiscoveryTrace(fd: number | undefined) {
  try {
    if (fd !== undefined) closeSync(fd);
  } catch {
    // Diagnostic cleanup must not replace the real Git result.
  }
}

// Temporary macOS smoke probe. A unique unlinked vnode binds one synchronous
// discovery child (read-only fd 3) to one trusted observer (stdout).
function observeDiscovery() {
  const helper = trustedHelper();
  if (!helper) return;
  let result: number | undefined;
  let marker: number | undefined;
  try {
    const path = join(tmpdir(), "herdsman-sample-" + randomUUID());
    result = openSync(path, "wx+", 0o600);
    try {
      marker = openSync(path, "r");
    } finally {
      unlinkSync(path);
    }
    const child = spawn(helper, ["sample-discovery"], {
      env: {},
      stdio: ["pipe", result, "ignore"],
    });
    child.on("error", () => {
      // A failed observation is not a Git failure.
    });
    return { result, marker, child };
  } catch {
    closeDiscoveryTrace(marker);
    closeDiscoveryTrace(result);
    return;
  }
}

function timeoutReason(fd: number | undefined): RepositoryDiscoveryError["reason"] {
  if (fd === undefined) return "git-timeout";
  try {
    const buffer = Buffer.alloc(2);
    if (readSync(fd, buffer, 0, 2, 0) === 1) {
      if (buffer[0] === "L".charCodeAt(0)) return "git-timeout-sample-launcher";
      if (buffer[0] === "G".charCodeAt(0)) return "git-timeout-sample-git";
    }
  } catch {
    // Missing or incomplete observations cannot locate the stall.
  }
  return "git-timeout-sample-unknown";
}

export function privateRepositoryRoot(projectRoot: string, traceGit = false): string | undefined {
  if (
    Object.keys(process.env).some((key) =>
      ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_IMPLICIT_WORK_TREE"].includes(
        process.platform === "win32" ? key.toUpperCase() : key,
      ),
    )
  )
    throw new RepositoryDiscoveryError(
      "Cannot resolve private repository settings with Git repository overrides",
      "git-overrides",
    );
  const trace = traceGit ? observeDiscovery() : undefined;
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["rev-parse", "--is-inside-work-tree", "--path-format=absolute", "--git-common-dir"],
      {
        cwd: projectRoot,
        // The catch below matches Git's English diagnostic.
        env: {
          ...process.env,
          LC_ALL: "C",
        },
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 8_192,
        stdio:
          trace === undefined
            ? ["ignore", "pipe", "pipe"]
            : ["ignore", "pipe", "pipe", trace.marker],
        windowsHide: true,
      },
    );
  } catch (error) {
    const failure = error as Error & {
      code?: string;
      status?: number | null;
      signal?: string | null;
      stderr?: Buffer | string;
    };
    const diagnostic = failure.stderr?.toString() ?? "";
    if (
      failure.code === "ENOENT" ||
      (failure.status === 128 && /not a git repository/u.test(diagnostic))
    )
      return undefined;
    let reason: RepositoryDiscoveryError["reason"] = "git-unknown";
    if (failure.code === "ETIMEDOUT") reason = timeoutReason(trace?.result);
    else if (failure.code === "ENOBUFS") reason = "git-buffer";
    else if (failure.signal) reason = "git-signal";
    else if (typeof failure.status === "number") reason = "git-exit";
    else if (
      failure.code &&
      ["EACCES", "EPERM", "EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "E2BIG", "ENOEXEC"].includes(
        failure.code,
      )
    )
      reason = "git-spawn";
    throw new RepositoryDiscoveryError(
      `Cannot resolve private repository for ${projectRoot}: ${diagnostic.trimEnd() || failure.message}`,
      reason,
      { cause: error },
    );
  } finally {
    trace?.child.stdin?.destroy();
    closeDiscoveryTrace(trace?.marker);
    closeDiscoveryTrace(trace?.result);
  }
  const [inside, commonDir, ...extra] = output.trimEnd().split(/\r?\n/u);
  if (inside === "false") return undefined;
  if (inside !== "true" || !commonDir || !isAbsolute(commonDir) || extra.length)
    throw new RepositoryDiscoveryError(
      `Invalid Git common-directory result for ${projectRoot}`,
      "git-output",
    );
  return join(realpathSync(commonDir), "pi-herdsman");
}
