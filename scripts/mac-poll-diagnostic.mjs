import { spawn } from "node:child_process";
import { parseCoreProcessSnapshot } from "../extension/herdr-core-process.ts";

const limit = 1024 * 1024 + 8192;

// Cancel locally without waiting for the child or keeping its pipes alive.
function diagnosticOutput(helper, args, signal, maxBytes) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const child = spawn(helper, args, {
      env: {},
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(cancel, 1000);
    timer.unref();
    child.unref();
    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      child.stdout.destroy();
      resolve(value);
    }
    function cancel() {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // The helper may already have exited.
      } finally {
        finish();
      }
    }
    signal.addEventListener("abort", cancel, { once: true });
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) cancel();
      else chunks.push(chunk);
    });
    child.stdout.on("error", cancel);
    child.once("error", () => finish());
    child.once("close", (code) => {
      if (settled || code !== 0 || signal.aborted || bytes > maxBytes) return finish();
      finish(Buffer.concat(chunks));
    });
  });
}

export async function readMacProcess(helper, pid, detail, signal) {
  const output = await diagnosticOutput(helper, [String(pid), detail], signal, limit);
  return output && parseCoreProcessSnapshot(output, detail, "darwin");
}

// One cancellable, metadata-only comparison. Never open or hash argv-selected files.
async function fileIdentities(paths, signal) {
  const result = await diagnosticOutput(
    "/usr/bin/stat",
    ["-L", "-f", "%d:%i", ...paths],
    signal,
    512,
  );
  const ids = result?.toString("ascii").trimEnd().split("\n");
  if (ids?.length === paths.length && ids.every((id) => /^[0-9]+:[0-9]+$/.test(id))) return ids;
}

export async function classifyCandidateArgument(
  { argv, cwd },
  expected,
  otherExtensions,
  signal,
  identify = fileIdentities,
) {
  const paths = new Set();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const assigned = /^(?:--extension|-e)=(.*)$/s.exec(arg);
    if (!assigned && arg !== "--extension" && arg !== "-e") continue;
    const value = assigned ? assigned[1] : argv[++i];
    if (!value || otherExtensions.includes(value)) continue;
    if (value === expected && (assigned || arg === "-e")) return "candidateArgumentAlternateSyntax";
    paths.add(value);
  }
  if (!paths.size) return "candidateArgumentPairAbsent";
  const different = "candidateArgumentDifferentOrUnverifiableFile";
  if (paths.size > 8 || signal.aborted) return different;
  // Preserve path component traversal: collapsing '..' before stat can change symlink semantics.
  const names = [
    expected,
    ...[...paths].map((path) => (path.startsWith("/") ? path : cwd + "/" + path)),
  ];
  if (names.some((path) => !path.startsWith("/") || Buffer.byteLength(path) > 4096))
    return different;
  const ids = await identify(names, signal);
  return ids?.slice(1).includes(ids[0]) ? "candidateArgumentSameFileDifferentSpelling" : different;
}

export function matchesMacStartup({ witness, state, ready, receipt, pane, build, smokeRun }) {
  if (!witness || !state || !ready || !receipt || !pane || !build || !smokeRun) return false;
  return (
    witness.smokeRun === smokeRun &&
    Number.isSafeInteger(witness.pid) &&
    witness.pid > 0 &&
    witness.pid === pane.pid &&
    !!witness.birth &&
    witness.birth === pane.birth &&
    Number.isInteger(witness.uid) &&
    witness.uid === pane.uid &&
    witness.paneId === pane.paneId &&
    ["runId", "paneId", "ownerSessionId", "agentLabel", "workspaceId"].every(
      (key) => witness[key] && witness[key] === state[key] && witness[key] === ready[key],
    ) &&
    state.version === 5 &&
    ready.version === 5 &&
    ready.status === "ready" &&
    [state.build, ready.build].every(
      (actual) => actual?.version === build.version && actual?.sha256 === build.sha256,
    ) &&
    receipt.version === 1 &&
    receipt.action === "delegate" &&
    receipt.owner_session_id === state.ownerSessionId &&
    receipt.agent === state.agentLabel &&
    !!receipt.definition &&
    receipt.definition === state.agentDefinition &&
    !!receipt.session_id &&
    receipt.session_id === state.piSessionId &&
    receipt.session_id === witness.piSessionId &&
    !!receipt.session_path &&
    receipt.session_path === state.piSessionFile &&
    receipt.session_path === witness.piSessionFile &&
    !!receipt.request_id &&
    [state.activeRequestId, state.completedRequestId].includes(receipt.request_id)
  );
}

export function macWitnessGeneration(instance) {
  if (typeof instance !== "string" || instance.length > 512) return;
  const observation = parseCoreProcessSnapshot(Buffer.from(instance), "instance", "darwin");
  if (observation.kind === "present") return observation;
}

// Use a later acceptance poll only if its opening bracket has already arrived.
// A slow observer never asks the poll to wait or initiates a Herdr command.
export function macPollDiagnostic(sample, classify, slots, startupEnabled = false) {
  const abort = new AbortController();
  const panes = new Map();
  const counts = {};
  const session = Array(slots).fill("unavailable");
  const startup = Array.from({ length: slots }, () => ({}));
  function uniqueTarget(paneId, pid) {
    const candidates = startup
      .map(({ target }) => target)
      .filter((target) => target && (target.paneId === paneId || target.pid === pid));
    return candidates.length === 1 && candidates[0].paneId === paneId && candidates[0].pid === pid
      ? candidates[0]
      : undefined;
  }
  let startupCounts;
  function record(kind) {
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  function background(entry, detail, next) {
    setImmediate(async () => {
      if (abort.signal.aborted) return;
      try {
        const result = await sample(entry.pid, detail, abort.signal);
        if (!abort.signal.aborted) await next(result);
      } catch {
        if (!abort.signal.aborted) entry.status = "unavailable";
      }
    }).unref();
  }
  return {
    before(pane) {
      const entry = panes.get(pane);
      if (entry?.status === "armed") return entry;
    },
    noteSession(slot, kind) {
      if (!abort.signal.aborted) session[slot] = kind;
    },
    noteStartup(slot, read) {
      const entry = startup[slot];
      if (!startupEnabled || abort.signal.aborted || entry.reading || entry.target) return;
      entry.reading = true;
      setImmediate(async () => {
        try {
          if (abort.signal.aborted) return;
          const evidence = await read(abort.signal);
          if (!evidence || abort.signal.aborted) return;
          // Target the poll with exact startup/assignment evidence, not pane arrival order.
          const { paneId, pid, birth, uid } = evidence.witness;
          const target = { paneId, pid, birth, uid };
          if (matchesMacStartup({ ...evidence, pane: target })) entry.target = target;
        } catch {
          // Missing or incomplete files are not evidence.
        } finally {
          entry.reading = false;
        }
      }).unref();
    },
    after(pane, bracket, processes) {
      if (abort.signal.aborted) return;
      if (!Array.isArray(processes)) processes = [];
      if (bracket?.status === "armed") {
        if (processes.filter((process) => process?.pid === bracket.pid).length !== 1) {
          bracket.status = "unavailable";
          return;
        }
        bracket.status = "pending";
        background(bracket, "execution", async (after) => {
          const before = bracket.before;
          const status =
            after?.kind === "present" && before.birth === after.birth && before.uid === after.uid
              ? await classify(after.execution, abort.signal)
              : "generationUnverified";
          if (!abort.signal.aborted) {
            bracket.status = status;
            if (status !== "generationUnverified")
              bracket.observed = { birth: after.birth, uid: after.uid };
          }
        });
        return;
      }
      if (panes.has(pane) || panes.size >= slots) return;
      const candidates = processes.filter((process) => {
        const { pid, name, argv, cmdline } = process ?? {};
        return (
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          pid <= 0x7fffffff &&
          (name === "pi" || name === "node") &&
          !Array.isArray(argv) &&
          typeof cmdline !== "string"
        );
      });
      if (candidates?.length !== 1) return;
      const pid = candidates[0].pid;
      const target = startupEnabled ? uniqueTarget(pane, pid) : undefined;
      if (startupEnabled && !target) return;
      const entry = { pid, status: "pending" };
      panes.set(pane, entry);
      background(entry, "instance", (before) => {
        if (before?.kind !== "present") entry.status = "unavailable";
        else if (target && (target.birth !== before.birth || target.uid !== before.uid))
          entry.status = "generationUnverified";
        else {
          entry.before = before;
          entry.status = "armed";
        }
      });
    },
    stop() {
      if (!abort.signal.aborted) {
        abort.abort();
        for (const { status } of panes.values())
          record(status === "armed" || status === "pending" ? "unavailable" : status);
        if (startupEnabled) {
          const joins = [...panes].flatMap(([paneId, pane]) => {
            const target = uniqueTarget(paneId, pane.pid);
            return target &&
              pane.observed?.birth === target.birth &&
              pane.observed.uid === target.uid
              ? [pane]
              : [];
          });
          startupCounts = {
            joined: joins.length,
            joinedCandidateArgumentPairAbsent: joins.filter(
              ({ status }) => status === "candidateArgumentPairAbsent",
            ).length,
          };
        }
        panes.clear();
      }
      const sessionCounts = { unavailable: 0, ambiguous: 0, presentUnjoined: 0 };
      for (const kind of session) sessionCounts[kind]++;
      const result = { observations: { ...counts }, session: sessionCounts };
      if (startupCounts) result.startup = { ...startupCounts };
      return result;
    },
  };
}
