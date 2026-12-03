import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { validCowSeedPaths } from "./config.ts";
import { readGitWorktreeInventory, WORKTREE_PROVISIONING_LOCK_REASON } from "./git-worktree.ts";
import { nodeOnlyAgentDir } from "./storage.ts";

const CLONE = constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL;
const MAX_OUTPUT = 8 * 1024 * 1024;
const PREPARATION_MS = 180_000;
const indexConfig = ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];

type Options = {
  repository: string;
  canonicalRepoKey: string;
  branch: string;
  base: string;
  directory: string;
  seedPaths: readonly string[];
  signal?: AbortSignal;
  revalidate: () => Promise<void>;
};
type Entry = { mode: string; oid: string; path: string };
type SeedEntry = { path: string; info: BigIntStats; link?: string };

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function unsupportedClone(error: unknown) {
  return ["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(errorCode(error) ?? "");
}

async function inspect(path: string) {
  try {
    return await fs.lstat(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

function sameEntry(a: BigIntStats | undefined, b: BigIntStats) {
  return a?.ino === b.ino && a.dev === b.dev && b.ino > 0n;
}

function within(root: string, path: string) {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith("../") && !isAbsolute(child);
}

function safeText(value: string) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || code === 0xfffd) return false;
  }
  return true;
}

function records(value: string) {
  if (!value) return [];
  if (!value.endsWith("\0")) throw new Error("Git returned an incomplete NUL-framed listing");
  return value.slice(0, -1).split("\0");
}

function gitLine(value: string) {
  const line = value.slice(0, -1);
  if (!value.endsWith("\n") || !line || !safeText(line))
    throw new Error("Git returned an invalid identity");
  return line;
}

function* batches(paths: readonly string[]) {
  // Bound both the argument count and argv bytes, without interpreting paths as patterns.
  const byteLimit = 48 * 1024;
  let batch: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 1;
    if (batch.length === 64 || bytes + size > byteLimit) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length) yield batch;
}

async function physicalDirectory(path: string): Promise<string> {
  try {
    return await fs.realpath(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT" || (await inspect(path))) throw error;
    return join(await physicalDirectory(dirname(path)), relative(dirname(path), path));
  }
}

async function prepareRoot(path: string, uid: number): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await prepareRoot(parent, uid);
  let info = await inspect(path);
  if (!info) {
    await fs.mkdir(path, { mode: 0o700 });
    info = await inspect(path);
  }
  if (
    !info?.isDirectory() ||
    (info.uid !== 0n && info.uid !== BigInt(uid)) ||
    ((info.mode & 0o022n) !== 0n && (info.mode & 0o1000n) === 0n)
  )
    throw new Error("CoW root has an unowned or writable directory ancestor");
}

async function safeParents(root: string, path: string) {
  if (!within(root, path)) return false;
  for (let current = dirname(path); ; current = dirname(current)) {
    if (!(await inspect(current))?.isDirectory() || (await fs.realpath(current)) !== current)
      return false;
    if (current === root) return true;
  }
}

async function rawOid(path: string, algorithm: "sha1" | "sha256", signal?: AbortSignal) {
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error("Cloned destination is not a regular file");
    const hash = createHash(algorithm).update("blob " + info.size + "\0");
    let size = 0n;
    for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
      hash.update(chunk);
      size += BigInt(chunk.length);
    }
    if (size !== info.size) throw new Error("Cloned file changed size during verification");
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

async function strictCopy(src: string, dest: string) {
  try {
    await fs.copyFile(src, dest, CLONE);
  } catch (error) {
    // Node attempts to remove a partial copy after a copy error; do not assume residue is ours.
    if (unsupportedClone(error) && !(await inspect(dest))) return;
    throw error;
  }
  const info = await inspect(dest);
  if (!info?.isFile() || info.nlink !== 1n) throw new Error("Strict copy destination changed");
  return info;
}

async function removeCreated(path: string, original: BigIntStats) {
  const current = await inspect(path);
  if (!sameEntry(current, original)) throw new Error("CoW cleanup target identity changed");
  if (original.isDirectory()) await fs.rmdir(path);
  else await fs.unlink(path);
}

// Refuse direct selections of known secret/config names. Approved directory contents are
// not generally identifiable as secrets and are not represented as sanitized.
function sensitiveSeed(path: string) {
  return path
    .split("/")
    .some((part) =>
      /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.config|\.pi|\.herdr|\.gitconfig|\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|\.docker|\.kube|credentials|secrets?|id_[^/]+|.*\.(?:pem|key|p12|pfx))$/i.test(
        part,
      ),
    );
}

async function scanSeed(
  source: string,
  path: string,
  device: bigint,
  mounts: Set<string>,
  signal?: AbortSignal,
) {
  const root = join(source, path);
  if (!(await safeParents(source, root))) return;
  // Include same-device bind mounts, which st_dev by itself cannot detect.
  for (const mount of mounts)
    if (within(source, mount) && (within(root, mount) || within(mount, root))) return;
  const entries: SeedEntry[] = [];
  async function visit(name: string): Promise<boolean> {
    signal?.throwIfAborted();
    const src = join(source, name);
    const info = await inspect(src);
    if (!info || info.dev !== device || (info.mode & 0o6000n) !== 0n) return false;
    if (info.isFile()) entries.push({ path: name, info });
    else if (info.isDirectory()) {
      entries.push({ path: name, info });
      for (const child of await fs.readdir(src)) {
        if (
          !safeText(child) ||
          /^(?:\.git|\.gitmodules)$/i.test(child) ||
          child.includes("\\") ||
          !(await visit(name + "/" + child))
        )
          return false;
      }
    } else if (info.isSymbolicLink() && name !== path) {
      const link = await fs.readlink(src);
      if (!safeText(link) || isAbsolute(link) || !within(root, resolve(dirname(src), link)))
        return false;
      try {
        if (!within(root, await fs.realpath(src))) return false;
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes(errorCode(error) ?? "")) return false;
        throw error;
      }
      entries.push({ path: name, info, link });
    } else return false;
    return true;
  }
  if (await visit(path)) return entries;
}

async function linuxMounts() {
  const mountInfo = await fs.readFile("/proc/self/mountinfo", "utf8");
  const paths = mountInfo
    .trimEnd()
    .split("\n")
    .map((line) =>
      line
        .split(" ")[4]
        ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))),
    );
  if (paths.some((path) => !path?.startsWith("/")))
    throw new Error("Cannot verify Linux mount boundaries");
  return new Set(paths as string[]);
}

function fallback(reason: string): undefined {
  console.info("CoW worktree: using classic creation (" + reason + ")");
}

export async function provisionCowWorktree(
  pi: Pick<ExtensionAPI, "exec">,
  options: Options,
): Promise<string | undefined> {
  const { signal, branch, base } = options;
  signal?.throwIfAborted();
  if (process.platform !== "linux" || !process.getuid) return fallback("platform not verified");
  // Pi exec inherits the environment. Do not silently sanitize variables that ordinary Git
  // creation would receive, or let repository/attribute/config overrides redirect commands.
  if (
    Object.keys(process.env).some((key) =>
      /^(?:GIT_(?:DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|SHALLOW_FILE|GRAFT_FILE|PREFIX|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|CONFIG(?:_COUNT|_PARAMETERS)?|ATTR_SOURCE|NAMESPACE|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS|TEST_.*)|GIT_CONFIG_KEY_.*|GIT_CONFIG_VALUE_.*)$/.test(
        key,
      ),
    )
  )
    return fallback("Git environment overrides repository state");
  if (
    ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"].some((key) => {
      const value = process.env[key];
      return !!value && !isAbsolute(value);
    })
  )
    return fallback("relative Git configuration location");
  const seedPaths = [...options.seedPaths];
  if (!validCowSeedPaths(seedPaths)) throw new Error("Invalid CoW seed paths");
  if (!branch || branch.startsWith("-") || !safeText(branch))
    throw new Error("Invalid CoW branch name");
  const source = await fs.realpath(options.repository);
  const common = options.canonicalRepoKey;
  if (!safeText(source) || !safeText(common)) return fallback("repository path encoding");
  const run = async (cwd: string, args: string[], allowed = [0], timeout = 10_000) => {
    signal?.throwIfAborted();
    const result = await pi.exec("git", args, { cwd, timeout, signal, maxBuffer: MAX_OUTPUT });
    signal?.throwIfAborted();
    if (result.killed || result.truncated || !allowed.includes(result.code))
      throw new Error(
        "Git command failed or returned incomplete output: " + args[0] + " (" + result.code + ")",
      );
    return result;
  };
  const output = async (cwd: string, args: string[]) => {
    const result = await run(cwd, args);
    if (result.stderr.trim())
      throw new Error("Git command returned uncertain evidence: " + args[0]);
    return result.stdout;
  };
  const line = async (cwd: string, args: string[]) => gitLine(await output(cwd, args));
  const revPath = (cwd: string, ...args: string[]) =>
    line(cwd, ["rev-parse", "--path-format=absolute", ...args]);
  const inventory = async () => {
    const items = await readGitWorktreeInventory(pi, {
      cwd: source,
      signal,
      timeout: 10_000,
      maxBuffer: MAX_OUTPUT,
    });
    signal?.throwIfAborted();
    if (!items) throw new Error("Exact Git worktree inventory unavailable");
    return items;
  };
  const version = /^git version (\d+)\.(\d+)\./.exec(await output(source, ["--version"]));
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 47))
    return fallback("Git worktree contract requires Git 2.47 or newer");
  const verifyPrimary = async () => {
    if (
      (await fs.realpath(await revPath(source, "--show-toplevel"))) !== source ||
      (await fs.realpath(await revPath(source, "--git-common-dir"))) !== common ||
      (await fs.realpath(await revPath(source, "--git-dir"))) !== common
    )
      throw new Error("CoW primary repository identity changed");
  };
  await verifyPrimary();
  if (common !== join(source, ".git") || !(await inspect(common))?.isDirectory())
    return fallback("unsupported primary Git directory layout");
  const coreConfig = async (cwd: string) => {
    const config = new Map<string, string>();
    for (const record of records(await output(cwd, ["config", "--includes", "--null", "--list"]))) {
      const i = record.indexOf("\n");
      const name = (i === -1 ? record : record.slice(0, i)).toLowerCase();
      config.set(name, i === -1 ? "true" : record.slice(i + 1));
    }
    return config;
  };
  const unsafeConfig = (config: Map<string, string>) =>
    [
      "core.worktree",
      "core.sparsecheckout",
      "index.sparse",
      "core.ignorestat",
      "core.splitindex",
      "core.ignorecase",
      "extensions.worktreeconfig",
    ].some(
      (key) =>
        config.has(key) &&
        (key === "core.worktree" || !/^(?:false|no|off|0|)$/i.test(config.get(key)!)),
    ) || [...config.keys()].some((key) => key.startsWith("includeif.") || key.startsWith("hook."));
  // Separate checkout-index invocations need not preserve a filter process's state.
  // Decline even unreferenced drivers rather than infer which configuration is active.
  const hasCustomFilters = (config: Map<string, string>) =>
    [...config.keys()].some((key) => key.startsWith("filter."));
  const canCloneRaw = (config: Map<string, string>) =>
    /^(?:false|no|off|0|)$/i.test(config.get("core.autocrlf") ?? "") &&
    /^(?:lf|native|)$/i.test(config.get("core.eol") ?? "");
  const noCheckoutHooks = async (cwd: string, config: Map<string, string>) => {
    const configured = config.get("core.hookspath");
    // Destination-relative paths can come into existence during checkout or seeding.
    if (configured !== undefined && (!isAbsolute(configured) || !safeText(configured)))
      return false;
    if (configured === "/dev/null" && (await inspect(configured))?.isCharacterDevice()) return true;
    for (const hook of ["post-checkout", "post-index-change"]) {
      const path = await revPath(cwd, "--git-path", "hooks/" + hook);
      if (!isAbsolute(path) || (await inspect(path))) return false;
    }
    return true;
  };
  const config = await coreConfig(source);
  if (hasCustomFilters(config)) return fallback("custom Git filter configuration");
  if (unsafeConfig(config)) return fallback("sparse checkout or unsupported Git configuration");
  // On Git 2.47 native worktree add clears GIT_DIR for post-checkout while git hook
  // run in a linked worktree may export its absolute administrative directory.
  if (!(await noCheckoutHooks(source, config)))
    return fallback("native checkout hook parity is not established");
  const hookUsage = await run(source, ["hook", "run", "-h"], [129]);
  if (!(hookUsage.stdout + hookUsage.stderr).includes("--ignore-missing"))
    return fallback("native Git hook runner unavailable");
  if ((await line(source, ["check-ref-format", "--branch", branch])) !== branch)
    throw new Error("CoW branch must be a literal local branch name");
  const ref = "refs/heads/" + branch;
  const resolveOid = (cwd: string, value: string) =>
    line(cwd, ["rev-parse", "--verify", "--end-of-options", value]);
  const algorithm = await line(source, ["rev-parse", "--show-object-format"]);
  if (algorithm !== "sha1" && algorithm !== "sha256") return fallback("Git object format");
  const oidPattern = algorithm === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
  const reference = async () =>
    (await run(source, ["show-ref", "--exists", ref], [0, 2])).code === 0;
  const existing = await reference();
  const oid = await resolveOid(source, (existing ? ref : base) + "^{commit}");
  const tree = await resolveOid(source, oid + "^{tree}");
  if (!oidPattern.test(oid) || !oidPattern.test(tree))
    throw new Error("Invalid pinned Git object identity");
  const head = () => resolveOid(source, "HEAD^{commit}");
  if ((await head()) !== oid) return fallback("primary and target commits differ");
  const status = (cwd: string, untracked: boolean) =>
    output(cwd, [
      "--no-optional-locks",
      ...indexConfig,
      "status",
      "--porcelain=v1",
      "-z",
      untracked ? "--untracked-files=all" : "--untracked-files=no",
      "--ignore-submodules=none",
    ]);
  const ordinaryIndex = async (cwd: string) =>
    records(await output(cwd, ["ls-files", "-v", "-z"])).every((entry) => entry.startsWith("H "));
  if (!(await ordinaryIndex(source)) || (await status(source, false)))
    return fallback("primary tracked checkout is not clean and complete");
  if (await output(source, ["for-each-ref", "--format=%(refname)", "refs/replace/"]))
    return fallback("Git replacement objects are configured");
  const attributedPaths = async (cwd: string, paths: readonly string[]) => {
    const attributed = new Map<string, string[]>();
    for (const batch of batches(paths)) {
      const attrs = records(
        await output(cwd, ["check-attr", "--cached", "-z", "--all", "--", ...batch]),
      );
      if (attrs.length % 3 !== 0) throw new Error("Malformed Git attribute output");
      for (let i = 0; i < attrs.length; i += 3) {
        if (!batch.includes(attrs[i]!) || !attrs[i + 1])
          throw new Error("Unexpected Git attribute record");
        const path = attrs[i]!;
        const values = attributed.get(path) ?? [];
        values.push(JSON.stringify([attrs[i + 1], attrs[i + 2]]));
        attributed.set(path, values);
      }
    }
    return attributed;
  };
  const entries: Entry[] = [];
  const paths = new Set<string>();
  for (const item of records(await output(source, ["ls-tree", "-r", "-z", "--full-tree", oid]))) {
    const tab = item.indexOf("\t");
    const match = /^(100644|100755|120000) blob ([a-f0-9]+)$/.exec(item.slice(0, tab));
    const path = item.slice(tab + 1);
    if (
      tab < 0 ||
      !match ||
      !oidPattern.test(match[2]!) ||
      !safeText(path) ||
      Buffer.byteLength(path) >= 4096 ||
      !validCowSeedPaths([path]) ||
      paths.has(path)
    )
      return fallback("unsupported Git tree entry");
    paths.add(path);
    entries.push({ mode: match[1]!, oid: match[2]!, path });
  }
  const root = await physicalDirectory(resolve(options.directory));
  const assertSeparateRoot = async (items: Awaited<ReturnType<typeof inventory>>) => {
    const ancestors: BigIntStats[] = [];
    for (let path = root; ; path = dirname(path)) {
      const info = await inspect(path);
      if (info) ancestors.push(info);
      if (dirname(path) === path) break;
    }
    for (const item of items) {
      const checkout = await physicalDirectory(item.path);
      const info = await inspect(checkout);
      if (
        within(checkout, root) ||
        (info && ancestors.some((ancestor) => sameEntry(ancestor, info)))
      )
        throw new Error("CoW root overlaps a Git checkout");
    }
  };
  const initialInventory = await inventory();
  if (initialInventory.some((entry) => entry.branch === branch))
    throw new Error("Target branch already has a Git worktree");
  await assertSeparateRoot(initialInventory);
  if (!safeText(root)) return fallback("unsupported CoW root path");
  const ignore = async (cwd: string, path: string, directory: boolean) => {
    const result = await run(
      cwd,
      ["check-ignore", "--quiet", "--", "./" + path + (directory ? "/" : "")],
      [0, 1],
    );
    if (result.stderr.trim()) throw new Error("Git ignore evidence unavailable");
    return result.code === 0;
  };
  const sourceInfo = await inspect(source);
  const commonInfo = await inspect(common);
  if (!sourceInfo?.isDirectory() || !commonInfo?.isDirectory())
    throw new Error("CoW source or common directory changed");
  const agentDir = seedPaths.length
    ? await physicalDirectory(resolve(nodeOnlyAgentDir()))
    : undefined;
  const mounts = seedPaths.length ? await linuxMounts() : new Set<string>();
  const seeds: string[] = [];
  let ignoredRepresentative: string | undefined;
  for (const path of seedPaths) {
    const selected = join(source, path);
    if (
      sensitiveSeed(path) ||
      (agentDir && (within(selected, agentDir) || within(agentDir, selected))) ||
      initialInventory.some(
        (item) =>
          item.path !== source && (within(selected, item.path) || within(item.path, selected)),
      ) ||
      entries.some(
        (entry) =>
          within(selected, join(source, entry.path)) || within(join(source, entry.path), selected),
      )
    )
      continue;
    const seed = await scanSeed(source, path, sourceInfo.dev, mounts, signal);
    if (seed && (await ignore(source, path, seed[0]!.info.isDirectory()))) {
      seeds.push(path);
      ignoredRepresentative ??= seed.find(
        (entry) => entry.info.isFile() && entry.info.size > 0n,
      )?.path;
    }
  }
  let trackedRepresentative: string | undefined;
  if (canCloneRaw(config)) {
    const sourceAttrs = await attributedPaths(
      source,
      entries.map((entry) => entry.path),
    );
    for (const entry of entries) {
      if (
        entry.mode === "120000" ||
        sourceAttrs.has(entry.path) ||
        !(await safeParents(source, join(source, entry.path)))
      )
        continue;
      const info = await inspect(join(source, entry.path));
      if (info?.isFile() && info.size > 0n) {
        trackedRepresentative = entry.path;
        break;
      }
    }
  }
  const representative = trackedRepresentative ?? ignoredRepresentative;
  if (!representative) return fallback("no nonempty file for a strict source-to-target probe");
  if (root === dirname(root)) throw new Error("A filesystem root cannot be the CoW directory");
  const uid = process.geteuid?.() ?? process.getuid();
  await prepareRoot(root, uid);
  const rootInfo = (await inspect(root))!;
  if (
    rootInfo.uid !== BigInt(uid) ||
    (rootInfo.mode & 0o022n) !== 0n ||
    (await fs.realpath(root)) !== root
  )
    throw new Error("CoW root is not controlled by the active user");
  const target = await fs.mkdtemp(join(root, "herdsman-"));
  const privateInfo = (await inspect(target))!;
  let stage = "strict reflink probe";
  let attempted = false;
  const verifyPlacement = async () => {
    const info = await inspect(target);
    if (
      !sameEntry(info, privateInfo) ||
      !sameEntry(await inspect(root), rootInfo) ||
      !info?.isDirectory() ||
      info.uid !== BigInt(uid) ||
      (info.mode & 0o077n) !== 0n ||
      (await fs.realpath(target)) !== target
    )
      throw new Error("Private CoW target identity changed");
  };
  const ensureParents = async (
    path: string,
    created?: { path: string; info: BigIntStats }[],
  ): Promise<void> => {
    const parent = dirname(path);
    if (parent === target) return;
    await ensureParents(parent, created);
    const info = await inspect(parent);
    if (!info) {
      await fs.mkdir(parent);
      if (created) created.push({ path: parent, info: (await inspect(parent))! });
    } else if (!info.isDirectory()) throw new Error("CoW destination has unsafe ancestry");
  };
  const verifySource = async () => {
    await verifyPrimary();
    if (
      !sameEntry(await inspect(source), sourceInfo) ||
      !sameEntry(await inspect(common), commonInfo) ||
      (await head()) !== oid
    )
      throw new Error("CoW primary checkout or pinned HEAD changed");
  };
  let admin: string | undefined;
  let adminInfo: BigIntStats | undefined;
  const verifyTarget = async (locked: boolean) => {
    await verifyPlacement();
    const items = await inventory();
    await assertSeparateRoot(items);
    const candidate = items.find((item) => item.path === target);
    if (
      !candidate ||
      candidate.branch !== branch ||
      candidate.head !== oid ||
      candidate.prunable ||
      candidate.detached ||
      !!candidate.locked !== locked ||
      (locked && candidate.lockReason !== WORKTREE_PROVISIONING_LOCK_REASON) ||
      items.filter((item) => item.branch === branch).length !== 1
    )
      throw new Error("Git inventory does not identify a unique expected CoW checkout and lock");
    if (
      !(await inspect(join(target, ".git")))?.isFile() ||
      (await revPath(target, "--show-toplevel")) !== target ||
      (await revPath(target, "--git-common-dir")) !== common ||
      (await line(target, ["symbolic-ref", "HEAD"])) !== ref ||
      (await resolveOid(target, "HEAD")) !== oid
    )
      throw new Error("Linked CoW repository, branch or HEAD changed");
    const dir = await revPath(target, "--git-dir");
    const info = await inspect(dir);
    if (
      dirname(dir) !== join(common, "worktrees") ||
      !info?.isDirectory() ||
      (await fs.realpath(dir)) !== dir ||
      (await revPath(target, "--git-path", "index")) !== join(dir, "index") ||
      (admin !== undefined && (admin !== dir || !sameEntry(info, adminInfo!)))
    )
      throw new Error("CoW Git administrative directory changed");
    admin = dir;
    adminInfo = info;
    const index = await inspect(join(admin, "index"));
    if (index && !index.isFile()) throw new Error("CoW index is not a regular file");
  };
  try {
    await verifyPlacement();
    const probe = join(target, ".reflink-probe");
    const probeSource = join(source, representative);
    if (!(await safeParents(source, probeSource)) || !(await inspect(probeSource))?.isFile())
      throw new Error("Reflink probe source changed");
    if (!trackedRepresentative) {
      await verifySource();
      await options.revalidate();
      signal?.throwIfAborted();
    }
    const copied = await strictCopy(probeSource, probe);
    if (copied) await removeCreated(probe, copied);
    signal?.throwIfAborted();
    if (!copied) return fallback("strict reflink unsupported for the source and destination");
    stage = "revalidation before registration";
    await options.revalidate();
    await verifySource();
    const currentInventory = await inventory();
    await assertSeparateRoot(currentInventory);
    if (
      (await reference()) !== existing ||
      (existing && (await resolveOid(source, ref)) !== oid) ||
      currentInventory.some((item) => item.branch === branch || item.path === target)
    )
      throw new Error("Target branch or registration changed during CoW preflight");
    const currentConfig = await coreConfig(source);
    if (hasCustomFilters(currentConfig)) return fallback("custom Git filter configuration");
    if (unsafeConfig(currentConfig) || !(await noCheckoutHooks(source, currentConfig)))
      return fallback("effective Git configuration changed");
    await verifyPlacement();
    if ((await fs.readdir(target)).length)
      throw new Error("Private registration target is not empty");
    stage = "locked Git registration";
    signal?.throwIfAborted();
    attempted = true;
    await run(
      source,
      [
        "worktree",
        "add",
        "--quiet",
        "--no-checkout",
        "--no-guess-remote",
        "--lock",
        "--reason",
        WORKTREE_PROVISIONING_LOCK_REASON,
        ...(existing ? ["--", target, branch] : ["-b", branch, "--", target, oid]),
      ],
      [0],
      PREPARATION_MS,
    );
    await verifyTarget(true);
    stage = "destination Git configuration and index";
    const destinationConfig = await coreConfig(target);
    if (
      hasCustomFilters(destinationConfig) ||
      unsafeConfig(destinationConfig) ||
      !(await noCheckoutHooks(target, destinationConfig))
    )
      throw new Error("Unsupported destination Git checkout or hook configuration");
    await run(target, [...indexConfig, "read-tree", oid]);
    const raw = canCloneRaw(destinationConfig);
    const trackedPaths = entries.map((entry) => entry.path);
    const attributed = await attributedPaths(target, trackedPaths);
    const checkoutConfig = (config: Map<string, string>) =>
      JSON.stringify(
        [...config]
          .filter(([key]) => key.startsWith("core.") || key.startsWith("extensions."))
          .sort(),
      );
    const attributeEvidence = (attributes: Map<string, string[]>) =>
      JSON.stringify([...attributes].map(([path, values]) => [path, values.sort()]).sort());
    const initialConfig = checkoutConfig(destinationConfig);
    const initialAttributes = attributeEvidence(attributed);
    const verifyCheckoutEvidence = async () => {
      const config = await coreConfig(target);
      if (
        hasCustomFilters(config) ||
        unsafeConfig(config) ||
        checkoutConfig(config) !== initialConfig ||
        attributeEvidence(await attributedPaths(target, trackedPaths)) !== initialAttributes
      )
        throw new Error(
          "Destination Git checkout configuration or attributes changed during provisioning",
        );
      return config;
    };
    stage = "tracked checkout population";
    let cloned = 0;
    const native: string[] = [];
    for (const entry of entries) {
      signal?.throwIfAborted();
      const src = join(source, entry.path);
      const dest = join(target, entry.path);
      if (
        raw &&
        entry.mode !== "120000" &&
        !attributed.has(entry.path) &&
        (await safeParents(source, src)) &&
        (await inspect(src))?.isFile()
      ) {
        await ensureParents(dest);
        if (!(await safeParents(target, dest)))
          throw new Error("Tracked destination ancestry changed");
        const copied = await strictCopy(src, dest);
        if (copied) {
          if ((await rawOid(dest, algorithm, signal)) === entry.oid) {
            if (!sameEntry(await inspect(dest), copied))
              throw new Error("Tracked clone identity changed");
            await fs.chmod(dest, (entry.mode === "100755" ? 0o777 : 0o666) & ~process.umask());
            cloned++;
            continue;
          }
          await removeCreated(dest, copied);
        }
      }
      native.push(entry.path);
    }
    for (const batch of batches(native))
      await run(target, [...indexConfig, "checkout-index", "-u", "--", ...batch]);
    const verifyClean = async () => {
      await verifyTarget(true);
      if (
        !(await ordinaryIndex(target)) ||
        (await line(target, [...indexConfig, "write-tree"])) !== tree ||
        (await status(target, true))
      )
        throw new Error("CoW destination index or checkout is not clean at the pinned tree");
    };
    await verifyCheckoutEvidence();
    await verifyClean();
    stage = "authorized ignored seed population";
    await options.revalidate();
    await verifySource();
    let seeded = 0;
    const sourceStillClean =
      !seeds.length || ((await ordinaryIndex(source)) && !(await status(source, false)));
    for (const seed of sourceStillClean ? seeds : []) {
      const freshMounts = await linuxMounts();
      const refreshed = await scanSeed(source, seed, sourceInfo.dev, freshMounts, signal);
      const selected = join(source, seed);
      const worktrees = await inventory();
      if (
        worktrees.some(
          (item) =>
            item.path !== source && (within(selected, item.path) || within(item.path, selected)),
        )
      )
        continue;
      if (
        !refreshed ||
        !(await ignore(source, seed, refreshed[0]!.info.isDirectory())) ||
        !(await ignore(target, seed, refreshed[0]!.info.isDirectory()))
      )
        continue;
      await verifySource();
      await options.revalidate();
      const created: { path: string; info: BigIntStats }[] = [];
      let complete = true;
      for (const entry of refreshed) {
        signal?.throwIfAborted();
        const src = join(source, entry.path);
        const dest = join(target, entry.path);
        await ensureParents(dest, created);
        if (
          !(await safeParents(source, src)) ||
          !sameEntry(await inspect(src), entry.info) ||
          !(await safeParents(target, dest)) ||
          (await inspect(dest))
        )
          throw new Error("Seed source identity or destination ancestry changed");
        let info: BigIntStats | undefined;
        if (entry.link !== undefined) {
          await fs.symlink(entry.link, dest);
          info = await inspect(dest);
        } else if (entry.info.isDirectory()) {
          await fs.mkdir(dest);
          info = await inspect(dest);
        } else {
          info = await strictCopy(src, dest);
          if (!info) {
            complete = false;
            break;
          }
        }
        if (!info) throw new Error("New seed entry identity unavailable");
        created.push({ path: dest, info });
      }
      if (!complete) {
        await verifyPlacement();
        for (const entry of created.reverse()) await removeCreated(entry.path, entry.info);
        continue;
      }
      // Verify recreated links resolve in the destination (including chains) without escape.
      for (const entry of refreshed) {
        if (
          entry.link !== undefined &&
          !within(join(target, seed), await fs.realpath(join(target, entry.path)))
        )
          throw new Error("Seed symlink escaped its authorized root");
      }
      seeded++;
    }
    await options.revalidate();
    await verifySource();
    stage = "native hook phase";
    const hookConfig = await verifyCheckoutEvidence();
    await verifyClean();
    if (unsafeConfig(hookConfig) || !(await noCheckoutHooks(target, hookConfig)))
      throw new Error("Native post-checkout hook parity is not established");
    await run(
      target,
      ["hook", "run", "--ignore-missing", "post-checkout", "--", "0".repeat(oid.length), oid, "1"],
      [0],
      PREPARATION_MS,
    );
    stage = "ready verification";
    await verifySource();
    await verifyTarget(true);
    if (!(await ordinaryIndex(target)) || !(await inspect(join(admin!, "index")))?.isFile())
      throw new Error("CoW index is missing or no longer ordinary");
    const finalConfig = await verifyCheckoutEvidence();
    if (!(await noCheckoutHooks(target, finalConfig)))
      throw new Error("Native checkout hook configuration changed");
    await options.revalidate();
    signal?.throwIfAborted();
    // Cancellation after Git removes the marker can prevent returning a ready path,
    // but does not roll Git back. Do not retry unlock or try to recreate the lock.
    stage = "Git unlock (outcome must be verified)";
    await run(source, ["worktree", "unlock", "--", target]);
    stage = "post-unlock inventory verification";
    await verifyTarget(false);
    console.info(
      "CoW worktree: " +
        (cloned ? cloned + " tracked files cloned" : "classic tracked population") +
        ", " +
        seeded +
        " ignored roots seeded, " +
        (seedPaths.length - seeded) +
        " skipped",
    );
    return target;
  } catch (error) {
    throw new Error(
      "CoW worktree failed at " +
        stage +
        " for " +
        target +
        (attempted ? "; inspect preserved Git state before any retry" : "") +
        ": " +
        (errorCode(error) ?? (error instanceof Error ? error.message : "operation failed")),
      { cause: error },
    );
  } finally {
    if (!attempted) {
      // Never delete a populated target, even on a failed probe that left ambiguous residue.
      if (sameEntry(await inspect(target), privateInfo) && !(await fs.readdir(target)).length)
        await removeCreated(target, privateInfo);
    }
  }
}
