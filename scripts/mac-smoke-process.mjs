import { parseCoreProcessSnapshot } from "../extension/herdr-core-process.ts";

// A wire response cannot set this flag. Only the smoke observer can join a process to startup.
export const verifiedMacStartup = Symbol("verified-mac-startup");

export function macCandidate(info, paneId, trace) {
  const processes = info?.foreground_processes;
  if (info?.pane_id !== paneId || !Array.isArray(processes)) {
    trace?.add("foreground_unavailable");
    return;
  }
  const candidates = processes.filter((p) => p?.name === "node" || p?.name === "pi");
  const [proc] = candidates;
  if (candidates.length !== 1)
    trace?.add(candidates.length ? "foreground_ambiguous" : "foreground_missing");
  else if (!Number.isSafeInteger(proc.pid) || proc.pid <= 0) trace?.add("foreground_invalid_pid");
  else if (proc.argv != null) trace?.add(proc.cmdline == null ? "argv_only" : "argv_and_cmdline");
  else if (proc.cmdline != null) trace?.add("cmdline_only");
  else return proc;
}

export function matchesMacStartup({
  witness,
  state,
  ready,
  receipt,
  pane,
  build,
  smokeRun,
  agents,
  live,
  node,
  uid,
  managed,
  trace,
}) {
  const reject = (reason) => {
    trace?.add(reason);
    return false;
  };
  if (
    !witness ||
    !pane ||
    !build ||
    !smokeRun ||
    !Array.isArray(agents) ||
    typeof witness.instance !== "string" ||
    witness.instance.length > 512
  )
    return reject("startup_invalid");
  const generation = parseCoreProcessSnapshot(Buffer.from(witness.instance), "instance", "darwin");
  const rows = agents.filter(
    ({ pane_id, agent_session }) =>
      pane_id === pane.paneId ||
      agent_session?.value === witness.piSessionFile ||
      agent_session?.value === witness.piSessionId,
  );
  const agent = rows[0];
  const session = agent?.agent_session;
  if (witness.smokeRun !== smokeRun || witness.pid !== pane.pid || witness.paneId !== pane.paneId)
    return reject("startup_identity");
  if (witness.sha256 !== build.sha256) return reject("startup_build");
  if (
    !witness.piSessionId ||
    !witness.piSessionFile ||
    rows.length !== 1 ||
    agent.pane_id !== pane.paneId ||
    session?.kind !== "path" ||
    session.value !== witness.piSessionFile
  )
    return reject("agent_session");
  if (generation.kind !== "present") return reject("generation_unavailable");
  if (live?.kind !== "present")
    return reject(live?.kind === "gone" ? "execution_gone" : "execution_unknown");
  if (generation.birth !== live.birth || generation.uid !== live.uid || live.uid !== uid)
    return reject("generation_mismatch");
  if (!live.execution) return reject("generation_only");
  if (live.execution.exe !== node) return reject("executable");
  if (live.execution.argv[0] !== "pi") return reject("argv_title");
  if (live.execution.argv.slice(1).some(Boolean)) return reject("argv_tail");
  if (!managed) return !witness.runId && !witness.mailbox;
  if (!state) return reject("state_missing");
  if (!ready) return reject("readiness_missing");
  if (!receipt) return reject("receipt_missing");
  if (
    !["runId", "paneId", "ownerSessionId", "agentLabel", "workspaceId"].every(
      (key) => witness[key] && witness[key] === state[key] && witness[key] === ready[key],
    )
  )
    return reject("launch_identity");
  if (state.version !== 5 || ready.version !== 5 || ready.status !== "ready")
    return reject("readiness");
  if (
    ![state.build, ready.build].every(
      (actual) => actual?.version === build.version && actual?.sha256 === build.sha256,
    )
  )
    return reject("installed_build");
  if (
    !receipt.session_id ||
    receipt.session_id !== state.piSessionId ||
    receipt.session_id !== witness.piSessionId ||
    !receipt.session_path ||
    receipt.session_path !== state.piSessionFile ||
    receipt.session_path !== witness.piSessionFile
  )
    return reject("assignment_session");
  return (
    (receipt.version === 1 &&
      receipt.action === "delegate" &&
      receipt.owner_session_id === state.ownerSessionId &&
      receipt.agent === state.agentLabel &&
      !!receipt.definition &&
      receipt.definition === state.agentDefinition &&
      !!receipt.request_id &&
      [state.activeRequestId, state.completedRequestId].includes(receipt.request_id)) ||
    reject("assignment_identity")
  );
}
