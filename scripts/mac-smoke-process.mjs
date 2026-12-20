import { parseCoreProcessSnapshot } from "../extension/herdr-core-process.ts";

// A wire response cannot set this flag. Only the smoke observer can join a process to startup.
export const verifiedMacStartup = Symbol("verified-mac-startup");

export function macCandidate(info, paneId) {
  const processes = info?.foreground_processes;
  if (info?.pane_id !== paneId || !Array.isArray(processes)) return;
  const candidates = processes.filter((p) => p?.name === "node" || p?.name === "pi");
  const [proc] = candidates;
  if (
    candidates.length === 1 &&
    Number.isSafeInteger(proc.pid) &&
    proc.pid > 0 &&
    proc.argv == null &&
    proc.cmdline == null
  )
    return proc;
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
}) {
  if (
    !witness ||
    !pane ||
    !build ||
    !smokeRun ||
    !Array.isArray(agents) ||
    typeof witness.instance !== "string" ||
    witness.instance.length > 512
  )
    return false;
  const generation = parseCoreProcessSnapshot(Buffer.from(witness.instance), "instance", "darwin");
  const rows = agents.filter(
    ({ pane_id, agent_session }) =>
      pane_id === pane.paneId ||
      agent_session?.value === witness.piSessionFile ||
      agent_session?.value === witness.piSessionId,
  );
  const agent = rows[0];
  const session = agent?.agent_session;
  if (
    witness.smokeRun !== smokeRun ||
    witness.sha256 !== build.sha256 ||
    witness.pid !== pane.pid ||
    witness.paneId !== pane.paneId ||
    !witness.piSessionId ||
    !witness.piSessionFile ||
    rows.length !== 1 ||
    agent.pane_id !== pane.paneId ||
    session?.kind !== "path" ||
    session.value !== witness.piSessionFile ||
    generation.kind !== "present" ||
    live?.kind !== "present" ||
    generation.birth !== live.birth ||
    generation.uid !== live.uid ||
    live.uid !== uid ||
    // Herdr launches managed Pi via /usr/bin/env node; only the root pins the driver binary.
    !live.execution ||
    live.execution.exe !== (managed ? witness.node : node) ||
    live.execution.argv[0] !== "pi" ||
    live.execution.argv.slice(1).some(Boolean)
  )
    return false;
  if (!managed) return !witness.runId && !witness.mailbox;
  if (!state || !ready || !receipt) return false;
  return (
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
