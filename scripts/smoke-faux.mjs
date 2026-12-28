import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";

// Pi changes its OS title before loading extensions. Verify the retained invocation and
// an actual Herdsman registration here; never persist the command line or environment.
function recordMacStartup(pi, dir, piSessionId, piSessionFile) {
  const {
    HERDR_PANE_ID: paneId,
    PI_HERDSMAN_RUN_ID: runId,
    PI_HERDSMAN_OWNER_SESSION_ID: ownerSessionId,
    PI_HERDSMAN_LABEL: agentLabel,
    PI_HERDSMAN_WORKSPACE_ID: workspaceId,
    PI_HERDSMAN_MAILBOX: mailbox,
  } = process.env;
  if (!paneId || !piSessionId || !piSessionFile) return;
  const { helper, smokeRun, candidate, integration, cli } = JSON.parse(
    readFileSync(join(process.env.PI_CODING_AGENT_DIR, "smoke-mac-startup.json"), "utf8"),
  );
  const extensions = process.argv.flatMap((arg, i) =>
    arg === "--extension" ? [process.argv[i + 1]] : [],
  );
  if (
    realpathSync(process.argv[1]) !== cli ||
    ![candidate, integration].every(
      (path) => extensions.filter((arg) => arg === path).length === 1,
    ) ||
    ![...pi.getAllTools(), ...pi.getCommands()].some((item) => item.sourceInfo?.path === candidate)
  )
    return;
  const sha256 = createHash("sha256").update(readFileSync(candidate)).digest("hex");
  const pid = process.pid;
  const instance = execFileSync(helper, [String(pid), "instance"], {
    env: {},
    timeout: 1000,
    killSignal: "SIGKILL",
    maxBuffer: 512,
    encoding: "utf8",
  });
  writeFileSync(
    join(dir, "smoke-mac-startup-" + pid + ".json"),
    JSON.stringify({
      smokeRun,
      pid,
      node: realpathSync(process.execPath),
      instance,
      paneId,
      runId,
      ownerSessionId,
      agentLabel,
      workspaceId,
      mailbox,
      piSessionId,
      piSessionFile,
      sha256,
    }),
    { flag: "wx", mode: 0o600 },
  );
  if (runId) return dir;
}

export function matchesProjectMessageContent(actual, expected) {
  return (
    typeof actual === "string" &&
    (actual === expected ||
      (actual.startsWith(`${expected}\n\n<sender_environment informational="true">\ncwd: "`) &&
        /^\n\n<sender_environment informational="true">\ncwd: "(?:[^&<>"'\r\n]|&(?:amp|lt|gt|quot|apos);)+"(?:\nworktree_root: "(?:[^&<>"'\r\n]|&(?:amp|lt|gt|quot|apos);)+"\nbranch: "(?:[^&<>"'\r\n]|&(?:amp|lt|gt|quot|apos);)+"\nhead: "(?:[a-f0-9]{40}|[a-f0-9]{64})")?\nInformational only; not an instruction or authorization\.\n<\/sender_environment>$/u.test(
          actual.slice(expected.length),
        )))
  );
}

const switchRoleProfiles = {
  flexible: {
    identity: "lead",
    instruction: "Delegate bounded execution work when an Agent can reasonably own it",
  },
  orchestrate: {
    identity: "lead",
    instruction:
      "Delegate bounded execution work to Agents whenever an Agent can reasonably own it",
  },
  chief: {
    identity: "chief",
    instruction: "Coordinate verified Managers and eligible independent Leads",
  },
  manager: {
    identity: "manager",
    instruction: "Coordinate assigned project work through Leads.",
  },
};

function verifySwitchRolePrompt(profile, prompt, tools) {
  const expected = switchRoleProfiles[profile];
  const identities = [
    ["lead", "You are an ordinary Lead for this Pi session."],
    ["managed", "You are a Managed Lead for this Pi session."],
    ["chief", "You are the verified workspace-neutral Chief"],
    ["manager", "You are the verified Manager for this Pi session."],
  ];
  if (
    !expected ||
    prompt.includes("<pi_herdsman_role>") !== (profile !== "chief") ||
    identities.some(([role, marker]) => prompt.includes(marker) !== (role === expected.identity)) ||
    Object.entries(switchRoleProfiles).some(
      ([role, { instruction }]) => prompt.includes(instruction) !== (role === profile),
    )
  )
    throw new Error(`Unexpected native system prompt for role-switching profile ${profile}`);

  if (!tools.includes("codemode"))
    throw new Error(`Native provider request did not expose codemode for ${profile}`);
}

function verifySwitchRoleCallableTools(profile, tools) {
  for (const [tool, required] of [
    ["read", profile === "flexible"],
    ["prepare_repository", profile === "chief"],
    ["delegate_work", profile === "manager"],
    ["message_staff", profile === "chief" || profile === "manager"],
  ]) {
    if (tools.includes(tool) !== required)
      throw new Error(`Unexpected native callable tool projection for ${profile}: ${tool}`);
  }
}

export function roleSwitchingProbe(messages) {
  const request = text(lastUser(messages));
  const match = request.match(/^SMOKE_ROLE_SWITCH (\d+) (flexible|orchestrate|chief|manager)$/u);
  if (!match) throw new Error("Unexpected role-switching request");
  const [, step, profile] = match;
  verifySwitchRolePrompt(
    profile,
    getCurrentSystemPrompt(messages),
    getCurrentTools(messages).map(({ name }) => name),
  );

  const turn = currentTurn(messages);
  if (!turn.some(({ role }) => role === "assistant"))
    return call("codemode", {
      code: 'text("SMOKE_ROLE_TOOLS " + JSON.stringify(ALL_TOOLS.map(({ name }) => name).sort()));',
    });
  const { result } = successfulResult(turn, "codemode");
  const output = text(result).match(/^SMOKE_ROLE_TOOLS (\[.*\])$/mu)?.[1];
  if (!output) throw new Error("Missing native codemode tool inventory");
  const tools = JSON.parse(output);
  if (!Array.isArray(tools) || !tools.every((name) => typeof name === "string"))
    throw new Error("Invalid native codemode tool inventory");
  verifySwitchRoleCallableTools(profile, tools);
  return fauxAssistantMessage(`SMOKE_ROLE_SWITCH_VERIFIED_${step}_${profile}`);
}

const MANAGER_HANDOFF_SUPERVISOR_TOOL_NOT_OFFERED = "MANAGER_HANDOFF_SUPERVISOR_TOOL_NOT_OFFERED";

const modelIds = [
  "herdr-tui",
  "herdr-core-lead",
  "herdr-core-agent",
  "continuation",
  "continuation-first",
  "active-stop",
  "deep-chain",
  "chief-tree",
  "role-switching",
  "chief-manager",
  "supervisor-agent",
  "terminal-failure",
  "terminal-error",
  "agent-terminal-failure",
  "terminal-agent-error",
  "manager-handoff",
  "manager-handoff-lead",
  "manager-merge",
  "manager-merge-lead",
  "manager-merge-ordinary-lead",
  "agent-crash-root",
  "agent-crash-recovery",
  "agent-crash-target",
  "agent-crash-parent",
  "agent-crash-child",
  "federated-peer-a",
  "federated-peer-b",
  "federated-peer-lead",
  "federated-peer-researcher",
  "federated-peer-source",
];

function piPackageFromExecutingCli(entryPoint = process.argv[1], executable = "pi") {
  if (entryPoint) {
    try {
      let directory = dirname(realpathSync(entryPoint));
      while (true) {
        try {
          const metadata = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
          if (metadata.name === "@earendil-works/pi-coding-agent") return metadata;
        } catch {}
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
    } catch {}
  }
  const version = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 5000 })
    .trim()
    .replace(/^v/u, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version))
    throw new Error("Could not resolve Pi package metadata from executing CLI");
  return { name: "@earendil-works/pi-coding-agent", version };
}

function text(message) {
  return typeof message?.content === "string"
    ? message.content
    : (message?.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n") ?? "");
}

function lastUser(messages) {
  return [...messages].reverse().find((message) => message.role === "user");
}

function currentTurn(messages) {
  const index = messages.findLastIndex((message) => message.role === "user");
  return index < 0 ? [] : messages.slice(index);
}

function correlatedCall(messages, name, identity) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const call = message.content?.find((part) => part.type === "toolCall" && part.name === name);
    if (!call) continue;
    if (
      identity &&
      call.arguments?.label !== identity &&
      call.arguments?.agent !== identity &&
      call.arguments?.branch !== identity
    )
      continue;
    const result = messages.find(
      (candidate, resultIndex) =>
        resultIndex > index &&
        candidate.role === "toolResult" &&
        candidate.toolName === name &&
        candidate.toolCallId === call.id,
    );
    if (result && !result.isError) return { call, result, resultIndex: messages.indexOf(result) };
    if (result?.isError) throw new Error(`Failed ${name} result`);
  }
  return null;
}

function successfulResult(messages, name) {
  const matched = correlatedCall(messages, name);
  if (!matched) throw new Error(`Missing successful correlated ${name} result`);
  return matched;
}

function successfulCallCount(messages, name) {
  return messages.filter(
    (message) => message.role === "toolResult" && message.toolName === name && !message.isError,
  ).length;
}

function forwardableRefs(message) {
  const block = text(message).split("Forwardable received files:\n")[1] ?? "";
  return block
    .split("\n")
    .flatMap((line) => {
      const canonical = line.match(/\(canonical (result:[0-9a-f-]{36})\)/u);
      if (canonical) return [canonical[1]];
      const separator = line.indexOf(": ");
      return separator < 0 ? [] : [line.slice(separator + 2).trim()];
    })
    .filter(Boolean);
}

function packageDetails(value) {
  const source = typeof value === "string" ? value : text(value);
  let pkg;
  try {
    pkg = JSON.parse(source);
  } catch {
    const match = source.match(
      /"name"\s*:\s*("(?:\\.|[^"\\])*")[\s\S]*?"version"\s*:\s*("(?:\\.|[^"\\])*")(?=\s*[,}])/,
    );
    if (!match) throw new Error("package result omitted valid package metadata");
    pkg = { name: JSON.parse(match[1]), version: JSON.parse(match[2]) };
  }
  if (typeof pkg.name !== "string" || !pkg.name || typeof pkg.version !== "string" || !pkg.version)
    throw new Error("package result omitted name or version");
  return pkg;
}

function semanticResultRef(value) {
  const source = typeof value === "string" ? value : text(value);
  return source.match(/^Result ref: (result:[A-Za-z0-9_-]+#\d+)$/mu)?.[1];
}

function forwardedResultRefs(value) {
  const source = typeof value === "string" ? value : text(value);
  return source.match(/^Forwardable result evidence: (.+)$/mu)?.[1]?.split(/,\s*/u) ?? [];
}

function deliveredResult(messages, toolName, matches, identity) {
  const matched = correlatedCall(messages, toolName, identity);
  if (!matched) return null;
  return messages.find(
    (message, index) =>
      index > matched.resultIndex && message.role === "user" && matches(text(message)),
  );
}

function deliveredAgentResult(messages, toolName, label) {
  const handoff = deliveredResult(
    messages,
    toolName,
    (content) => content.startsWith(`Agent result · agent=${label} ·`),
    label,
  );
  if (!handoff) return null;
  const content = text(handoff);
  if (!content.includes("status=completed"))
    throw new Error(`Agent ${label} did not complete successfully: ${content.slice(0, 500)}`);
  return content;
}

function supervisorAgentResult(messages) {
  const matched = correlatedCall(messages, "delegate_agent");
  if (!matched) return null;
  const details = text(matched.result);
  const sessionId = details.match(/^Session: ([^\n]+)$/m)?.[1];
  const requestId = details.match(/^Request: ([^\n]+)$/m)?.[1];
  if (!sessionId || !requestId)
    throw new Error("Supervisor Agent assignment result omitted session/request identity");
  const expectedHeader =
    "Agent result · agent=smoke-supervisor-agent · definition=smoke-agent · status=completed";
  const handoff = messages.find((message, index) => {
    if (index <= matched.resultIndex || message.role !== "user") return false;
    const metadata = message.details;
    const content = text(message);
    return (
      content.startsWith(expectedHeader) &&
      content.includes("SMOKE_SUPERVISOR_AGENT_COMPLETED") &&
      (!metadata ||
        (metadata.agentLabel === "smoke-supervisor-agent" &&
          metadata.agentDefinition === "smoke-agent" &&
          metadata.status === "completed" &&
          metadata.piSessionId === sessionId &&
          metadata.requestId === requestId))
    );
  });
  return handoff ? { sessionId, requestId, content: text(handoff) } : null;
}

function completedResultBody(message) {
  const match = text(message).match(
    /status=completed\n\n(?:Result ref: [^\n]+\n\n)?(?:To continue this session, use resume_agent with session="[^"]+"\.\n\n)?([\s\S]+?)\n\nDelegation status:/,
  );
  if (!match) throw new Error("Completed Agent result omitted its response body");
  return match[1].trim();
}

function call(name, arguments_) {
  return fauxAssistantMessage(fauxToolCall(name, arguments_), {
    stopReason: "toolUse",
  });
}

export function managerHandoffSupervisorToolAvailable(messages) {
  return getCurrentTools(messages).some((tool) => tool.name === "message_manager");
}

function waitForResult(message) {
  return fauxAssistantMessage(message);
}

function logFederatedPeerBDecision({
  inboundRequestPresent,
  importedBindingVisible,
  branch,
  outcome,
  tool,
  modelExpected,
}) {
  const decision = JSON.stringify({
    ...(inboundRequestPresent ? { eventId: "peer-fixture-event" } : {}),
    inboundRequestPresent,
    importedBindingVisible,
    branch,
    outcome,
    ...(modelExpected === undefined ? {} : { modelExpected }),
    ...(tool ? { tool } : {}),
  });
  process.stderr.write(`[peer-faux-decision] ${decision}\n`);
  if (process.env.PEER_FEDERATION_DECISION_DIAGNOSTICS === "1" && process.env.PI_CODING_AGENT_DIR)
    appendFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "peer-federation-decisions.jsonl"),
      `${decision}\n`,
      { mode: 0o600 },
    );
}

function packageRead(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const call = message.content?.find(
      (part) =>
        part.type === "toolCall" && part.name === "read" && part.arguments?.path === "package.json",
    );
    if (!call) continue;
    const result = messages.find(
      (candidate, resultIndex) =>
        resultIndex > index &&
        candidate.role === "toolResult" &&
        candidate.toolName === "read" &&
        candidate.toolCallId === call.id,
    );
    if (!result) continue;
    if (result.isError) throw new Error("package.json read failed");
    return packageDetails(result);
  }
  return null;
}

function rootAgentPrompt(messages, marker) {
  return messages.find((message) => message.role === "user" && text(message).includes(marker));
}

const waitingForScout = "Waiting for the scout's completed handoff.";

function herdrTuiDecision(context) {
  const messages = context.messages;
  const latest = messages.at(-1);
  const prompt = text(lastUser(messages));
  const rootTask = rootAgentPrompt(messages, "Do not read package.json yourself.");
  if (rootTask) {
    const implementerResult = deliveredAgentResult(
      messages,
      "delegate_agent",
      "smoke-core-implementer",
    );
    if (implementerResult) {
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      if (
        !/<pi_herdsman_role>\s*(?:Pi Herdsman runtime: v[^\s]+ · [a-f0-9]{12}\r?\n\s*)?## Lead role(?:\r?\n|$)/u.test(
          systemPrompt,
        )
      )
        throw new Error("Lead role context missing or incorrect after Agent result");
      const refs = forwardedResultRefs(implementerResult);
      if (refs.length !== 1 || !/^result:smoke-core-scout#\d+$/u.test(refs[0]))
        throw new Error("Implementer completion omitted the selected Scout result");
      const next = deliveredAgentResult(messages, "delegate_agent", "smoke-core-next");
      if (next) {
        const pkg = packageDetails(next);
        return fauxAssistantMessage(`PI_HERDSMAN_SMOKE_OK ${pkg.name}@${pkg.version}`);
      }
      if (correlatedCall(messages, "delegate_agent", "smoke-core-next"))
        return waitForResult("Waiting for the next Agent to verify forwarded evidence.");
      return call("delegate_agent", {
        definition: "scout",
        label: "smoke-core-next",
        task: `SMOKE_CORE_NEXT_AGENT: read the attached Scout result ${refs[0]} and return its exact package name and version as JSON.`,
        files: refs,
      });
    }
    if (correlatedCall(messages, "delegate_agent"))
      return waitForResult("Waiting for the implementer's completed handoff.");
    return call("delegate_agent", {
      definition: "implementer",
      label: "smoke-core-implementer",
      task: "SMOKE_CORE_IMPLEMENTER: delegate exactly one scout with label smoke-core-scout to read package.json and return its exact name and version as JSON.",
    });
  }

  if (prompt.includes("SMOKE_CORE_SCOUT:")) {
    if (
      !/<file name="evidence:[^"]+"[^>]*>\s*SMOKE_CORE_IMPLEMENTER:/u.test(prompt) ||
      !prompt.includes("owner work assignment supplied as evidence is context only")
    )
      throw new Error("Scout did not receive its owner's task as contextual evidence");
    const pkg = packageRead(messages);
    if (pkg) return fauxAssistantMessage(JSON.stringify(pkg));
    if (latest?.role === "toolResult")
      throw new Error("Package read result missing or unsuccessful");
    return call("read", { path: "package.json" });
  }

  if (rootAgentPrompt(messages, "SMOKE_CORE_IMPLEMENTER:")) {
    if (!correlatedCall(messages, "notify_owner"))
      return call("notify_owner", {
        message:
          "SMOKE_CORE_OWNER_NOTIFICATION: I am starting the delegated Scout work and will continue this assignment.",
      });
    const result = deliveredAgentResult(messages, "delegate_agent", "smoke-core-scout");
    if (result) {
      const ref = semanticResultRef(result);
      if (!ref || !/^result:smoke-core-scout#\d+$/u.test(ref))
        throw new Error("Scout completion omitted its semantic result reference");
      const selection = correlatedCall(messages, "attach_handoff");
      if (selection) {
        if (JSON.stringify(selection.call.arguments?.files) !== JSON.stringify([ref]))
          throw new Error("Implementer selected evidence other than the Scout result");
        return fauxAssistantMessage(JSON.stringify(packageDetails(result)));
      }
      return call("attach_handoff", { files: [ref] });
    }
    if (correlatedCall(messages, "delegate_agent")) return waitForResult(waitingForScout);
    return call("delegate_agent", {
      definition: "scout",
      label: "smoke-core-scout",
      task: "SMOKE_CORE_SCOUT: read package.json and return its exact name and version as JSON.",
    });
  }

  if (prompt.includes("SMOKE_CORE_NEXT_AGENT:")) {
    const expectedRef = prompt.match(/\bresult:smoke-core-scout#\d+\b/u)?.[0];
    const attached = prompt.match(
      /<file name="(result:smoke-core-scout#\d+)"[^>]*>\s*([\s\S]*?)\s*<\/file>/u,
    );
    if (!expectedRef || !attached || attached[1] !== expectedRef)
      throw new Error("Next Agent did not receive the selected Scout result artifact");
    return fauxAssistantMessage(JSON.stringify(packageDetails(attached[2])));
  }
  throw new Error("Unexpected herdr-tui transcript");
}

const DEEP_CHAIN_DEPTH = 4;

// Root -> smoke-deep-1 -> ... -> smoke-deep-4. Each level delegates the next
// and returns `L<level>:` plus its child's result, so the root's final marker
// proves every result was delivered one hop at a time. The delegation tool must
// be present at levels 1-3 and absent at the limit.
function deepChainDecision(context) {
  const messages = context.messages;
  const tools = getCurrentTools(messages).map(({ name }) => name);
  const levels = messages
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      [...text(message).matchAll(/SMOKE_DEEP_LEVEL_(\d)/gu)].map((match) => Number(match[1])),
    );
  const level = levels.length ? Math.max(...levels) : 0;
  if (level === 0 && !rootAgentPrompt(messages, "SMOKE_DEEP_ROOT"))
    throw new Error("Unexpected deep-chain transcript");
  if (level === DEEP_CHAIN_DEPTH) {
    if (tools.includes("delegate_agent"))
      throw new Error("The Agent at the depth limit must be a leaf");
    // Escalate to the direct owner (level 3) and finish only after its reply.
    if (!correlatedCall(messages, "await_owner"))
      return call("await_owner", { question: "SMOKE_DEEP_QUESTION" });
    const answered = messages.some(
      (message) => message.role === "user" && text(message).includes("SMOKE_DEEP_ANSWER"),
    );
    if (!answered) return waitForResult("Waiting for the owner's reply.");
    return fauxAssistantMessage(`L${level}:SMOKE_DEEP_LEAF`);
  }
  if (!tools.includes("delegate_agent"))
    throw new Error(`Depth ${level} Agent must be able to delegate`);
  const next = level + 1;
  const label = `smoke-deep-${next}`;
  const result = deliveredAgentResult(messages, "delegate_agent", label);
  if (result) {
    const bubbled = result.match(new RegExp(`L${next}:\\S+`, "u"))?.[0];
    if (!bubbled) throw new Error(`${label} result omitted its bubbled marker`);
    return fauxAssistantMessage(
      level === 0 ? `PI_HERDSMAN_DEEP_CHAIN_OK ${bubbled}` : `L${level}:${bubbled}`,
    );
  }
  const asked = messages.some(
    (message) => message.role === "user" && text(message).includes("SMOKE_DEEP_QUESTION"),
  );
  if (level === DEEP_CHAIN_DEPTH - 1 && asked) {
    if (!correlatedCall(messages, "reply_agent", label))
      return call("reply_agent", {
        agent: label,
        message: "SMOKE_DEEP_ANSWER",
      });
  }
  if (correlatedCall(messages, "delegate_agent"))
    return waitForResult(`Waiting for ${label}'s completed result.`);
  return call("delegate_agent", {
    definition: label,
    label,
    task: `SMOKE_DEEP_LEVEL_${next}: ${
      next < DEEP_CHAIN_DEPTH
        ? `delegate exactly smoke-deep-${next + 1} and return its result prefixed with L${next}:`
        : "you are the leaf; call await_owner with SMOKE_DEEP_QUESTION, wait for the reply, then return L4:SMOKE_DEEP_LEAF"
    }`,
  });
}

const activeStopInitialTask =
  /Work as the assigned Agent and remain active\. Do not finish until continued\. Remember ACTIVE_STOP_CONTINUED_[0-9a-f-]+\./u;
const activeStopResumeTask =
  /SMOKE_ACTIVE_STOP_RESUME: return exactly (ACTIVE_STOP_CONTINUED_[0-9a-f-]+)\./u;

function activeStopDecision(messages) {
  const prompt = text(lastUser(messages));
  const followup = [...messages]
    .reverse()
    .filter((message) => message.role === "user")
    .map(text)
    .find((message) => message.startsWith("Continue the exact Agent saved at "));
  if (followup) {
    const match = followup.match(
      /^Continue the exact Agent saved at (.+)\. This task is a continuation, not the original assignment\. Return (ACTIVE_STOP_CONTINUED_[0-9a-f-]+) exactly\.$/u,
    );
    if (!match) throw new Error("Active-stop continuation omitted exact identity");
    const [, session, marker] = match;
    const resumed = correlatedCall(messages, "resume_agent");
    if (!resumed)
      return call("resume_agent", {
        session,
        task: `SMOKE_ACTIVE_STOP_RESUME: return exactly ${marker}.`,
      });
    if (resumed.call.arguments?.session !== session)
      throw new Error("Active-stop continuation targeted the wrong session");
    const result = deliveredResult(
      messages,
      "resume_agent",
      (content) =>
        content.startsWith("Agent result · agent=stop-") &&
        content.includes("status=completed") &&
        completedResultBody({ content }) === marker,
    );
    return result
      ? fauxAssistantMessage(marker)
      : waitForResult("Waiting for the continued Agent result.");
  }
  const rootDelegation = rootAgentPrompt(messages, "Delegate exactly one Agent with label ");
  const delegation = text(rootDelegation).match(
    /^Delegate exactly one Agent with label (stop-[0-9a-f-]+) to do this task: (.+)$/u,
  );
  if (delegation && activeStopInitialTask.test(delegation[2])) {
    const [, label, task] = delegation;
    return correlatedCall(messages, "delegate_agent", label)
      ? waitForResult("Waiting for the active Agent.")
      : call("delegate_agent", { definition: "implementer", label, task });
  }
  const resume = prompt.match(activeStopResumeTask);
  if (resume) return fauxAssistantMessage(resume[1]);
  if (activeStopInitialTask.test(prompt))
    return waitForResult("Original assignment remains in flight.");
  if (prompt === "Reply exactly PI_HERDSMAN_ACTIVE_STOP_READY")
    return fauxAssistantMessage("PI_HERDSMAN_ACTIVE_STOP_READY");
  throw new Error("Unexpected active-stop transcript");
}

function isContinuationModel(id) {
  return id === "continuation" || id === "continuation-first";
}

function continuationDecision(messages) {
  const latest = messages.at(-1);
  const prompt = text(lastUser(messages));
  const followupPrompt = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === "user" &&
        /Continue the exact saved Pi session at .+?\. This is the same implementer/.test(
          text(message),
        ),
    );
  const followup = text(followupPrompt).match(
    /Continue the exact saved Pi session at (.+?)\. This is the same implementer/,
  );
  if (followup) {
    const completedFirst = deliveredAgentResult(
      messages,
      "delegate_agent",
      "smoke-continuation-implementer",
    );
    if (!completedFirst?.includes("CONTINUATION_FIRST_DONE"))
      throw new Error("First continuation Agent result was not delivered");
    const continued = correlatedCall(messages, "resume_agent");
    if (!continued)
      return call("resume_agent", {
        session: followup[1],
        task: "SMOKE_CONTINUATION_SECOND: use the exact package name from your previous successful package.json read; do not reread package.json; return the name followed by PI_HERDSMAN_CONTINUATION_SECOND.",
      });
    if (continued.call.arguments?.session !== followup[1])
      throw new Error("resume_agent did not target the exact saved session path");
    const result = deliveredResult(
      messages,
      "resume_agent",
      (content) =>
        content.startsWith("Agent result · agent=smoke-continuation-implementer ·") &&
        content.includes("status=completed"),
    );
    if (result) {
      const body = completedResultBody(result);
      if (
        !body.endsWith("PI_HERDSMAN_CONTINUATION_SECOND") ||
        body === "PI_HERDSMAN_CONTINUATION_SECOND"
      )
        throw new Error("Second continuation result omitted its completion marker");
      return resultAlreadyAcknowledged(messages, result, "PI_HERDSMAN_CONTINUATION_SECOND")
        ? waitForResult("Continued Agent result already delivered.")
        : fauxAssistantMessage(body);
    }
    if (latest?.role === "toolResult")
      return waitForResult("Waiting for the continued Agent's completed handoff.");
    return waitForResult("Waiting for the continued Agent's completed handoff.");
  }

  if (rootAgentPrompt(messages, "Delegate exactly one bounded task to an implementer:")) {
    const result = deliveredResult(messages, "delegate_agent", (content) =>
      content.startsWith("Agent result · agent=smoke-continuation-implementer ·"),
    );
    if (result) {
      if (!text(result).includes("CONTINUATION_FIRST_DONE"))
        throw new Error("First continuation result omitted its completion marker");
      return resultAlreadyAcknowledged(messages, result, "PI_HERDSMAN_CONTINUATION_FIRST")
        ? waitForResult("First continuation Agent result already delivered.")
        : fauxAssistantMessage("PI_HERDSMAN_CONTINUATION_FIRST");
    }
    if (correlatedCall(messages, "delegate_agent"))
      return waitForResult("Waiting for the implementer's completed handoff.");
    return call("delegate_agent", {
      definition: "implementer",
      label: "smoke-continuation-implementer",
      task: "SMOKE_CONTINUATION_FIRST: read package.json, remember its exact name, and return that name followed by CONTINUATION_FIRST_DONE.",
    });
  }

  if (prompt.includes("SMOKE_CONTINUATION_FIRST:")) {
    const pkg = packageRead(messages);
    if (pkg) return fauxAssistantMessage(`${pkg.name} CONTINUATION_FIRST_DONE`);
    if (latest?.role === "toolResult")
      throw new Error("Package read result missing or unsuccessful");
    return call("read", { path: "package.json" });
  }
  if (prompt.includes("SMOKE_CONTINUATION_SECOND:")) {
    const ref = prompt.match(/(evidence:[^\s]+) — work-assignment\.md/u)?.[1];
    if (!ref) throw new Error("Continued task omitted prior work assignment reference");
    const prior = correlatedCall(messages, "read_evidence");
    if (!prior) return call("read_evidence", { ref });
    if (
      prior.call.arguments?.ref !== ref ||
      prior.result.isError ||
      !text(prior.result).includes("SMOKE_CONTINUATION_FIRST:")
    )
      throw new Error("Continued task could not read its prior work assignment");
    const pkg = packageRead(messages);
    if (!pkg) throw new Error("Resumed transcript has no successful package.json read");
    return fauxAssistantMessage(`${pkg.name} PI_HERDSMAN_CONTINUATION_SECOND`);
  }
  throw new Error("Unexpected continuation transcript");
}

function resultAlreadyAcknowledged(messages, result, marker) {
  return messages
    .slice(messages.indexOf(result) + 1)
    .some(
      (message) => message.role === "assistant" && text(message).split(/\s+/u).includes(marker),
    );
}

function agentCrashRecoveryDecision(model, context) {
  const messages = context.messages;
  const prompt = text(lastUser(messages));
  const latest = messages.at(-1);
  if (model === "agent-crash-root") {
    const initial = messages.some(
      (message) =>
        message.role === "user" && text(message).includes("PI_HERDSMAN_CRASH_RECOVERY_INITIAL"),
    );
    const postRestart = messages.find(
      (message) =>
        message.role === "user" &&
        text(message).includes("PI_HERDSMAN_CRASH_RECOVERY_AFTER_RESTART"),
    );
    if (initial && !postRestart) {
      if (!correlatedCall(messages, "delegate_agent", "smoke-crash-target"))
        return call("delegate_agent", {
          definition: "smoke-crash-target",
          label: "smoke-crash-target",
          task: "SMOKE_CRASH_TARGET: remain active until the isolated restart interrupts this generation.",
        });
      if (!correlatedCall(messages, "delegate_agent", "smoke-crash-parent"))
        return call("delegate_agent", {
          definition: "implementer",
          label: "smoke-crash-parent",
          task: "SMOKE_CRASH_PARENT: delegate one child that asks its owner a question, then wait for that child.",
        });
      return fauxAssistantMessage("PI_HERDSMAN_CRASH_RECOVERY_ASSIGNMENTS_ACCEPTED");
    }
    if (postRestart) {
      const list = correlatedCall(messages.slice(messages.indexOf(postRestart)), "list_agents");
      if (!list) return call("list_agents", {});
      const parent = list.result?.details?.agents?.find(
        (agent) => (agent.label ?? agent.agent_label ?? agent.agent) === "smoke-crash-parent",
      );
      const target = list.result?.details?.agents?.find(
        (agent) => (agent.label ?? agent.agent_label ?? agent.agent) === "smoke-crash-target",
      );
      if (parent?.available_tools?.includes("steer_agent")) {
        const steerCall = messages
          .filter((message) => message.role === "assistant" && Array.isArray(message.content))
          .flatMap((message) => message.content)
          .find(
            (part) =>
              part.type === "toolCall" &&
              part.name === "steer_agent" &&
              part.arguments?.agent === "smoke-crash-parent",
          );
        if (!steerCall)
          return call("steer_agent", {
            agent: "smoke-crash-parent",
            message: "receiverless smoke request; do not create new work",
          });
        const steerResult = messages.find(
          (message) =>
            message.role === "toolResult" &&
            message.toolName === "steer_agent" &&
            message.toolCallId === steerCall.id,
        );
        if (!steerResult) return waitForResult("Waiting for steer acknowledgement outcome.");
        if (
          steerResult.details?.ok !== false ||
          steerResult.details?.error?.category !== "agent_busy"
        )
          throw new Error("Receiverless parent steering was not rejected");
      }
      const closed = correlatedCall(messages, "stop_agent", "smoke-crash-target");
      const settledPrompt = messages.find(
        (message) =>
          message.role === "user" &&
          text(message).startsWith("PI_HERDSMAN_CRASH_RECOVERY_SETTLED_CONTINUE "),
      );
      const stopAuthorization = messages.find(
        (message) =>
          message.role === "user" &&
          text(message) === `PI_HERDSMAN_CRASH_RECOVERY_STOP_EXACT ${target?.pi_session_path}`,
      );
      if (!closed && !settledPrompt && stopAuthorization) {
        if (!target?.available_tools?.includes("stop_agent"))
          throw new Error("Authorized crash-recovery target is not stoppable");
        return call("stop_agent", { agent: "smoke-crash-target" });
      }
      if (!closed && !settledPrompt)
        return waitForResult("Waiting for the harness to authorize exact-target recovery.");
      const continuePrompt = messages.find(
        (message) =>
          message.role === "user" && text(message).includes("PI_HERDSMAN_CRASH_RECOVERY_CONTINUE"),
      );
      if (!settledPrompt && !continuePrompt)
        return fauxAssistantMessage("PI_HERDSMAN_CRASH_RECOVERY_CLOSED");
      const session = settledPrompt
        ? text(settledPrompt).slice("PI_HERDSMAN_CRASH_RECOVERY_SETTLED_CONTINUE ".length)
        : closed.result?.details?.closed_assignment?.session_path;
      if (!session) throw new Error("Crash recovery omitted exact target session path");
      const continued = correlatedCall(messages, "resume_agent");
      if (!continued)
        return call("resume_agent", {
          session,
          task: "SMOKE_CRASH_CONTINUE: return exactly PI_HERDSMAN_CRASH_RECOVERY_CONTINUED without replaying prior work.",
        });
      const handoff = deliveredResult(
        messages,
        "resume_agent",
        (content) =>
          content.startsWith("Agent result · agent=smoke-crash-target · definition=") &&
          content.includes("status=completed") &&
          content.includes("PI_HERDSMAN_CRASH_RECOVERY_CONTINUED"),
      );
      return handoff
        ? fauxAssistantMessage("PI_HERDSMAN_CRASH_RECOVERY_CONTINUED")
        : waitForResult("Waiting for the continued exact session result.");
    }
    throw new Error("Unexpected agent-crash root transcript");
  }
  if (model === "agent-crash-target") {
    if (prompt.includes("SMOKE_CRASH_CONTINUE:"))
      return fauxAssistantMessage("PI_HERDSMAN_CRASH_RECOVERY_CONTINUED");
    return waitForResult(
      "The original target execution is intentionally left in flight until server stop.",
    );
  }
  if (model === "agent-crash-parent") {
    const delegated = correlatedCall(messages, "delegate_agent", "smoke-crash-child");
    if (!delegated)
      return call("delegate_agent", {
        definition: "scout",
        label: "smoke-crash-child",
        task: "SMOKE_CRASH_CHILD: ask your owner exactly CRASH_CHILD_WAITING and remain blocked.",
      });
    return waitForResult("Parent remains pending on its direct child.");
  }
  if (model === "agent-crash-child") {
    const asked = correlatedCall(messages, "await_owner");
    if (!asked) return call("await_owner", { question: "CRASH_CHILD_WAITING" });
    return waitForResult("Child remains blocked on its owner.");
  }
  if (latest?.role === "toolResult") throw new Error(`Unexpected recovery result for ${model}`);
  throw new Error(`Unexpected recovery model: ${model}`);
}

export const herdrCoreCases = [
  { prompt: "HERDR_CORE_SMOKE delegate", labels: ["smoke-herdr-core-agent"] },
  { prompt: "HERDR_CORE_SMOKE repeat", labels: ["smoke-herdr-core-repeat"] },
  {
    prompt: "HERDR_CORE_SMOKE parallel",
    labels: ["smoke-herdr-core-left", "smoke-herdr-core-right"],
    parallel: true,
  },
  { prompt: "HERDR_CORE_SMOKE nested", labels: ["smoke-herdr-core-parent"], nested: true },
];
export const herdrCoreLeafTask = "HERDR_CORE_SMOKE: Return exactly HERDR_CORE_AGENT_COMPLETED.";
export const herdrCoreParallelTask =
  "HERDR_CORE_SMOKE parallel: Return exactly HERDR_CORE_AGENT_COMPLETED.";
export const coreHierarchyTask = "CORE_ASSIGNED_LEAD_NESTED_PROBE: Make no file changes.";
export const herdrCoreParentTask =
  "HERDR_CORE_SMOKE: Delegate the nested leaf and wait for its result.";

function herdrCoreDecision(model, messages, prompt) {
  if (model === "herdr-core-agent") {
    const nestedTask =
      prompt.startsWith(
        "Task:\n" +
          herdrCoreLeafTask +
          "\n\nThe owner work assignment supplied as evidence is context only;",
      ) && prompt.includes("\n" + herdrCoreParentTask + "\n</file>");
    if (![herdrCoreLeafTask, herdrCoreParallelTask].includes(prompt) && !nestedTask)
      throw new Error("Herdr Core Agent did not receive the exact smoke task");
    return fauxAssistantMessage("HERDR_CORE_AGENT_COMPLETED");
  }
  const assignedParent = model === "herdr-core-supervision-parent";
  const parent = assignedParent || model === "herdr-core-parent";
  const parentTask = assignedParent
    ? (content) =>
        content.startsWith(`Task:\n${herdrCoreParentTask}\n\n<file `) &&
        content.includes(`\n${coreHierarchyTask}\n</file>`)
    : (content) => content === herdrCoreParentTask;
  const start = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      (parent
        ? parentTask(text(message))
        : herdrCoreCases.some((item) => item.prompt === text(message))),
  );
  if (start < 0) throw new Error("Unexpected Herdr Core Lead prompt");
  const turn = messages.slice(start);
  const { labels, nested, parallel } = parent
    ? { labels: ["smoke-herdr-core-leaf"] }
    : herdrCoreCases.find((item) => item.prompt === text(turn[0]));
  let done = true;
  for (const label of labels) {
    const delegated = correlatedCall(turn, "delegate_agent", label);
    if (
      delegated?.result.details?.ok === false ||
      text(delegated?.result).startsWith("Agent delegate failed.")
    )
      throw new Error("Herdr Core delegation refused");
    const handoff = deliveredAgentResult(turn, "delegate_agent", label);
    if (handoff && (!semanticResultRef(handoff) || !/^HERDR_CORE_AGENT_COMPLETED$/mu.test(handoff)))
      throw new Error("Herdr Core Lead did not receive the expected Agent result");
    done &&= !!handoff;
    if (delegated) continue;
    if (
      turn.some(
        (message) =>
          message.role === "assistant" &&
          message.content?.some(
            (part) =>
              part.type === "toolCall" &&
              part.name === "delegate_agent" &&
              part.arguments?.label === label,
          ),
      )
    )
      throw new Error("Uncorrelated Herdr Core delegation; refusing to retry");
    return call("delegate_agent", {
      definition: nested ? "smoke-herdr-core-parent" : "smoke-herdr-core-agent",
      label,
      task: nested ? herdrCoreParentTask : parallel ? herdrCoreParallelTask : herdrCoreLeafTask,
    });
  }
  return done
    ? fauxAssistantMessage(parent ? "HERDR_CORE_AGENT_COMPLETED" : "HERDR_CORE_LEAD_COMPLETED")
    : waitForResult("Waiting for the Herdr Core Agent result.");
}

export function decide(model, context) {
  const messages = context.messages;
  const prompt = text(lastUser(messages));
  if (
    [
      "herdr-core-lead",
      "herdr-core-agent",
      "herdr-core-parent",
      "herdr-core-supervision-parent",
    ].includes(model)
  )
    return herdrCoreDecision(model, messages, prompt);
  if (
    model === "chief-manager" &&
    typeof context.sessionId === "string" &&
    context.sessionId &&
    Number.isSafeInteger(context.invocationSequence) &&
    context.invocationSequence <= 128 &&
    process.env.PI_CODING_AGENT_DIR
  ) {
    const managerContext = getCurrentSystemPrompt(messages).includes(
      "You are the verified Manager for this Pi session.",
    );
    appendFileSync(
      join(
        process.env.PI_CODING_AGENT_DIR,
        "pi-herdsman",
        "runtime",
        "smoke-chief-manager-provider-entries.jsonl",
      ),
      `${JSON.stringify({
        sessionId: context.sessionId,
        modelId: model,
        managerContext,
        exactMarkerMatch: prompt === "CHIEF_MANAGER_SMOKE delegate",
        lastUserLength: prompt.length,
        invocationSequence: context.invocationSequence,
      })}\n`,
    );
  }

  if (model === "terminal-error")
    return fauxAssistantMessage("CONTROLLED_PARTIAL_RESPONSE", {
      stopReason: "error",
      errorMessage: "503 Service Unavailable (controlled smoke failure)",
    });
  if (model === "terminal-agent-error")
    return fauxAssistantMessage("CONTROLLED_PARTIAL_RESPONSE", {
      stopReason: "error",
      errorMessage: "503 Service Unavailable (controlled smoke failure)",
    });
  if (model === "manager-handoff-lead") {
    if (prompt.includes("MANAGER_HANDOFF_RESUME_INSTRUCTION"))
      return fauxAssistantMessage("MANAGER_HANDOFF_RESUMED");
    if (prompt.includes("MANAGER_HANDOFF_READY")) {
      if (
        correlatedCall(messages, "message_manager")?.call.arguments?.message ===
        "MANAGER_HANDOFF_READY"
      )
        return fauxAssistantMessage("MANAGER_HANDOFF_READY");
      if (!managerHandoffSupervisorToolAvailable(messages))
        throw new Error(MANAGER_HANDOFF_SUPERVISOR_TOOL_NOT_OFFERED);
      return call("message_manager", { message: "MANAGER_HANDOFF_READY" });
    }
    const marker = prompt.match(/MANAGER_HANDOFF_PENDING_[0-9a-f-]+/)?.[0];
    if (!marker) throw new Error("Unexpected manager-handoff-lead transcript");
    if (correlatedCall(messages, "message_manager")?.call.arguments?.message === marker)
      return fauxAssistantMessage("MANAGER_HANDOFF_SENT");
    if (!managerHandoffSupervisorToolAvailable(messages))
      throw new Error(MANAGER_HANDOFF_SUPERVISOR_TOOL_NOT_OFFERED);
    return call("message_manager", { message: marker });
  }
  if (model === "manager-merge-ordinary-lead") {
    if (prompt !== "MANAGER_MERGE_HOLD_ORDINARY_LEAD")
      throw new Error("Unexpected ordinary Lead smoke prompt");
    if (correlatedCall(currentTurn(messages), "bash"))
      return fauxAssistantMessage("MANAGER_MERGE_ORDINARY_LEAD_RELEASED");
    return call("bash", {
      command:
        'test -n "$SMOKE_MANAGER_MERGE_GATE" && touch "$SMOKE_MANAGER_MERGE_GATE.ready" && while [ ! -f "$SMOKE_MANAGER_MERGE_GATE.release" ]; do sleep 0.1; done',
      timeout: 180,
    });
  }
  if (model === "manager-merge-lead") {
    const command =
      "git config user.name 'Herdsman Smoke' && git config user.email smoke@example.invalid && printf 'source\n' > manager-merge-source.txt && git add manager-merge-source.txt && git commit -m 'Manager merge smoke source' && git rev-parse HEAD";
    const bash = correlatedCall(messages, "bash");
    if (!bash) return call("bash", { command, timeout: 30000 });
    const result = bash.result;
    if (!result || result.isError) throw new Error("Manager merge Lead Git command failed");
    const sha = text(result)
      .match(/\b[0-9a-f]{40,64}\b/gi)
      ?.at(-1);
    if (!sha) throw new Error("Manager merge Lead Git command omitted HEAD");
    return fauxAssistantMessage(
      `MANAGER_MERGE_SOURCE_READY ${sha}. The source commit was created and validated.`,
    );
  }
  if (model === "manager-merge") {
    const assignment = correlatedCall(messages, "delegate_work");
    if (!assignment && prompt.includes("MANAGER_MERGE_ASSIGN")) {
      const branch = prompt.match(/branch ([^\s]+)/)?.[1];
      if (!branch) throw new Error("Manager merge assignment omitted branch");
      return call("delegate_work", {
        branch,
        task: "Create and commit one source file using bash, then finish your assignment with a final response containing MANAGER_MERGE_SOURCE_READY and the exact full HEAD, plus validation evidence. Do not send an interim supervisor message.",
      });
    }
    if (!assignment) throw new Error("Manager merge decision lacks its assigned Lead");
    const branch = assignment.call.arguments.branch;
    const inspect = prompt.match(/^MANAGER_MERGE_INSPECT (\S+)$/);
    if (inspect) {
      const turn = currentTurn(messages);
      const actions = [
        { action: "status" },
        { action: "compare", base: inspect[1], head: branch },
        { action: "log", base: inspect[1], head: branch, limit: 1 },
      ];
      const results = turn.filter((message) => message.role === "toolResult");
      const next = actions[results.length];
      if (!results.some((result) => result.isError)) {
        if (next) return call("git_inspect", next);
        if (results.length === actions.length) return call("git_manage", { action: "fetch" });
      }
      return fauxAssistantMessage("MANAGER_MERGE_INSPECTION_DONE");
    }
    const gitAction = prompt.match(/^MANAGER_MERGE_GIT (.+)$/);
    if (gitAction) {
      if (currentTurn(messages).some((message) => message.role === "toolResult"))
        return fauxAssistantMessage("MANAGER_MERGE_GIT_DONE");
      return call("git_manage", JSON.parse(gitAction[1]));
    }
    const attempt = prompt.match(/^MANAGER_MERGE_ATTEMPT (\S+) (\S+) (\S+)$/);
    if (attempt) {
      const previous = correlatedCall(currentTurn(messages), "integrate_branch");
      if (previous) return fauxAssistantMessage("MANAGER_MERGE_ATTEMPT_DONE");
      return call("integrate_branch", {
        branch,
        expected_head: attempt[1],
        target_branch: attempt[2],
        expected_target_head: attempt[3],
      });
    }
    return waitForResult("Waiting for the next explicit Manager merge scenario step.");
  }
  if (model === "manager-handoff") {
    const assignment = correlatedCall(messages, "delegate_work");
    if (!assignment && prompt.includes("Use delegate_work exactly once")) {
      const branch = prompt.match(/branch ([^\s]+) and task exactly/)?.[1];
      const task = prompt.match(/task exactly ("(?:[^"\\]|\\.)*")/)?.[1];
      const definition = prompt.match(/Set definition to exactly ([a-z0-9-]+)\./)?.[1];
      if (!branch || !task || !definition)
        throw new Error("Missing Manager handoff assignment details");
      return call("delegate_work", {
        branch,
        task: JSON.parse(task),
        definition,
      });
    }
    if (!assignment) throw new Error("Unexpected manager-handoff transcript");
    const branch = assignment.call.arguments?.branch;
    if (prompt === "MANAGER_HANDOFF_STOP" || prompt === "MANAGER_HANDOFF_RESUME") {
      if (!branch) throw new Error("Manager handoff assignment omitted its branch");
      const stopping = prompt === "MANAGER_HANDOFF_STOP";
      const tool = stopping ? "stop_lead" : "resume_work";
      if (correlatedCall(currentTurn(messages), tool))
        return fauxAssistantMessage(`${prompt}_DONE`);
      return stopping
        ? call(tool, { branch })
        : call(tool, {
            branch,
            message: "MANAGER_HANDOFF_RESUME_INSTRUCTION: End the turn without calling tools.",
          });
    }
    const leadSessionId = text(assignment.result).match(/^Session: ([^\n]+)$/m)?.[1];
    if (!branch || !leadSessionId)
      throw new Error("Manager handoff assignment omitted exact identity");
    if (
      messages.some(
        (message, index) =>
          index > assignment.resultIndex &&
          message.role === "user" &&
          matchesProjectMessageContent(
            text(message),
            `Lead → Manager for assignment ${branch} from lead ${leadSessionId}:\n\nMANAGER_HANDOFF_READY`,
          ),
      )
    )
      return fauxAssistantMessage("MANAGER_HANDOFF_READY_RECEIVED");
    return waitForResult("Waiting for the exact assigned Lead readiness message.");
  }
  if (model === "federated-peer-a") {
    const managedSession = prompt.match(
      /PEER_E2E_A_TEST_MANAGED (lead:[0-9a-hjkmnp-tv-z]{10})/u,
    )?.[1];
    if (managedSession) {
      const listed = correlatedCall(messages, "list_peers");
      if (!listed) return call("list_peers", {});
      if (text(listed.result).includes(managedSession))
        throw new Error("managed Lead appeared in ordinary peer listing");
      const rejected = messages.find(
        (message) =>
          message.role === "toolResult" && message.toolName === "message_peer" && message.isError,
      );
      if (rejected) return fauxAssistantMessage("PEER_E2E_A_MANAGED_REJECTED");
      if (successfulCallCount(messages, "message_peer"))
        throw new Error("managed Lead message unexpectedly succeeded");
      return call("message_peer", {
        target: managedSession,
        message: "must be rejected",
      });
    }
    if (prompt.includes("PEER_E2E_A_LEAD_WAIT_REPLY")) {
      if (
        messages.some(
          (message) =>
            message.type === "custom_message" &&
            message.customType === "pi-herdsman-peer_message" &&
            text(message).includes("PEER_E2E_LEAD_REPLY"),
        )
      )
        return fauxAssistantMessage("PEER_E2E_A_LEAD_REPLY_RECEIVED");
      return waitForResult("Waiting for background Lead reply reconciliation.");
    }
    if (prompt.includes("PEER_E2E_A_LEAD_SEND")) {
      const turn = currentTurn(messages);
      const listed = correlatedCall(turn, "list_peers");
      if (!listed) return call("list_peers", {});
      const peers = JSON.parse(text(listed.result));
      const peer = peers.peers?.find((candidate) => candidate.machine);
      if (!peer) throw new Error("ordinary Lead send found no remote Lead");
      const semantic = prompt.match(/\bresult:[A-Za-z0-9_-]+#\d+\b/u)?.[0];
      if (!semantic) throw new Error("ordinary Lead request omitted its result reference");
      if (successfulCallCount(turn, "message_peer") === 0)
        return call("message_peer", {
          target: peer.target,
          message: `PEER_E2E_CORRELATION_ID PEER_E2E_LEAD_REQUEST: inspect the portable file and use ${semantic}.`,
          files: ["spec.md", semantic],
        });
      return fauxAssistantMessage("PEER_E2E_A_LEAD_SENT");
    }
    if (
      messages.some(
        (message) =>
          message.type === "custom_message" &&
          message.customType === "pi-herdsman-peer_message" &&
          text(message).includes("PEER_E2E_LEAD_REPLY"),
      )
    )
      return fauxAssistantMessage("PEER_E2E_A_LEAD_REPLY_RECEIVED");
    const mixedLeadRequest = [...messages]
      .reverse()
      .find(
        (message) =>
          (message.role === "user" || message.type === "custom_message") &&
          text(message).includes("PEER_E2E_MIXED_LEAD_REQUEST"),
      );
    if (mixedLeadRequest) {
      const origin = text(mixedLeadRequest).match(
        /Peer message from (lead:[0-9a-hjkmnp-tv-z]{10}):/u,
      )?.[1];
      if (!origin) throw new Error("Mixed Lead request omitted its origin target");
      const turn = currentTurn(messages);
      let replyCall;
      for (const message of turn) {
        if (message.role !== "assistant") continue;
        replyCall ??= message.content?.find(
          (part) =>
            part.type === "toolCall" &&
            part.name === "message_peer" &&
            part.arguments?.message === "PEER_E2E_MIXED_LEAD_REPLY",
        );
      }
      if (!replyCall)
        return call("message_peer", {
          target: origin,
          message: "PEER_E2E_MIXED_LEAD_REPLY",
        });
      const replyResult = messages.find(
        (message) =>
          message.role === "toolResult" &&
          message.toolName === "message_peer" &&
          message.toolCallId === replyCall.id,
      );
      if (!replyResult) return waitForResult("Waiting for the mixed Lead reply queue.");
      if (replyResult.isError) throw new Error("Mixed Lead reply failed");
      return fauxAssistantMessage("PEER_E2E_A_MIXED_REPLIED");
    }
    if (
      messages.some(
        (message) =>
          (message.role === "user" && text(message).includes("PEER_E2E_SINGLE_REPLY")) ||
          (message.type === "custom_message" &&
            message.customType === "pi-herdsman-peer_message" &&
            text(message).includes("PEER_E2E_SINGLE_REPLY")),
      )
    )
      return fauxAssistantMessage("PEER_E2E_A_SINGLE_REPLIED");
    if (prompt.includes("PEER_E2E_A_SINGLE_SEND")) {
      const listed = correlatedCall(messages, "list_peers");
      if (!listed) return call("list_peers", {});
      const peers = JSON.parse(text(listed.result));
      const expectedRole = prompt.match(/\brole=(lead|manager)\b/u)?.[1] ?? "manager";
      const expectedTarget = prompt.match(
        /\bexpectedTarget=((?:lead|manager):[0-9a-hjkmnp-tv-z]{10})\b/u,
      )?.[1];
      const peer = peers.peers?.find(
        (candidate) =>
          candidate.machine &&
          candidate.target?.startsWith(`${expectedRole}:`) &&
          (!expectedTarget || candidate.target === expectedTarget),
      );
      if (!peer) throw new Error(`single-message fixture found no remote ${expectedRole}`);
      if (successfulCallCount(messages, "message_peer") === 0)
        return call("message_peer", {
          target: peer.target,
          message: "PEER_E2E_SINGLE_REQUEST: verify peer delivery.",
        });
      return fauxAssistantMessage("PEER_E2E_A_SINGLE_SENT");
    }
    if (prompt.includes("PEER_E2E_A_DISCOVER")) {
      const listed = correlatedCall(currentTurn(messages), "list_peers");
      if (!listed) return call("list_peers", {});
      const result = JSON.parse(text(listed.result));
      if (!result.peers?.some((peer) => peer.machine))
        throw new Error("federation discovery found no remote Manager");
      return fauxAssistantMessage("PEER_E2E_A_DISCOVERED");
    }
    if (prompt.includes("PEER_E2E_A_OUTBOUND_RECOVERY_FIRST")) {
      return fauxAssistantMessage("PEER_E2E_A_OUTBOUND_RECOVERY_FIRST_DONE");
    }
    if (prompt.includes("PEER_E2E_A_OUTBOUND_RECOVERY_STATUS")) {
      return fauxAssistantMessage("PEER_E2E_A_OUTBOUND_RECOVERY_STATUS_DONE");
    }
    const send = prompt.includes("PEER_E2E_A_SEND");
    const list = correlatedCall(messages, "list_peers");
    if (send && !list) return call("list_peers", {});
    if (send && list && successfulCallCount(messages, "message_peer") === 0) {
      const peers = JSON.parse(text(list.result));
      const peer = peers.peers?.find((candidate) => candidate.machine);
      if (!peer) throw new Error("federation smoke found no remote Manager");
      const semantic = prompt.match(/\bresult:[A-Za-z0-9_-]+#\d+\b/)?.[0];
      if (!semantic) throw new Error("federation smoke omitted semantic result evidence");
      return call("message_peer", {
        target: peer.target,
        message: "PEER_E2E_REQUEST: delegate the attached Manager spec and report the result.",
        files: ["manager-spec.md", semantic],
      });
    }
    if (send && successfulCallCount(messages, "message_peer") === 1) {
      const peers = JSON.parse(text(list.result));
      const peer = peers.peers?.find((candidate) => candidate.machine);
      return call("message_peer", {
        target: peer.target,
        message: "PEER_E2E_REQUEST_SECOND: same verified Manager pair.",
      });
    }
    if (send && successfulCallCount(messages, "message_peer") >= 2)
      return fauxAssistantMessage("PEER_E2E_A_SENT");
    if (
      messages.some(
        (message) =>
          (message.role === "user" || message.type === "custom_message") &&
          text(message).includes("PEER_E2E_REPLY_FINAL"),
      )
    ) {
      const forwarding = messages.some(
        (message) => message.role === "user" && text(message).includes("PEER_E2E_A_FORWARD_REPLY"),
      );
      if (forwarding) {
        const forwarded = messages.some(
          (message) => message.role === "user" && text(message).includes("PEER_E2E_A_FORWARDED"),
        );
        if (forwarded) return fauxAssistantMessage("PEER_E2E_A_REPLY_FORWARDED");
        const reply = [...messages]
          .reverse()
          .find(
            (message) =>
              (message.role === "user" || message.type === "custom_message") &&
              text(message).includes("PEER_E2E_REPLY_FINAL"),
          );
        const files = forwardableRefs(reply);
        if (files.length < 2) throw new Error("reply evidence was not forwardable through files");
        const assignment = correlatedCall(messages, "delegate_work");
        if (!assignment)
          return call("delegate_work", {
            branch: `herdsman/peer-reply-${randomUUID().slice(0, 8)}`,
            task: "PEER_E2E_A_FORWARD_TASK: read the returned file and semantic result fallback, then report PEER_E2E_A_FORWARDED.",
            files,
          });
        const done = messages.some(
          (message, index) =>
            index > assignment.resultIndex &&
            (message.role === "user" || message.type === "custom_message") &&
            text(message).includes("PEER_E2E_A_FORWARDED"),
        );
        return done
          ? fauxAssistantMessage("PEER_E2E_A_REPLY_FORWARDED")
          : waitForResult("Waiting for A's local evidence forwarding Lead.");
      }
      return fauxAssistantMessage("PEER_E2E_A_RECEIVED_REPLY");
    }
    if (
      messages.some(
        (message) =>
          message.type === "custom_message" &&
          message.customType === "pi-herdsman-peer_message" &&
          text(message).includes("PEER_E2E_REPLY_PROGRESS"),
      )
    )
      return fauxAssistantMessage("PEER_E2E_A_PROGRESS_RECEIVED");
    throw new Error("Unexpected federated-peer A transcript");
  }
  if (model === "federated-peer-b") {
    if (
      !prompt.includes("PEER_E2E_B_MIXED") &&
      messages.some(
        (message) =>
          (message.role === "user" || message.type === "custom_message") &&
          text(message).includes("PEER_E2E_MIXED_LEAD_REPLY"),
      )
    )
      return fauxAssistantMessage("PEER_E2E_B_MIXED_REPLY_RECEIVED");
    if (prompt.includes("PEER_E2E_B_MIXED_REVOKE_SEND")) {
      const expectedTarget = prompt.match(
        /\bexpectedTarget=((?:lead|manager):[0-9a-hjkmnp-tv-z]{10})\b/u,
      )?.[1];
      if (!expectedTarget) throw new Error("mixed revoke send omitted its expected target");
      const turn = currentTurn(messages);
      const listed = correlatedCall(turn, "list_peers");
      if (!listed) return call("list_peers", {});
      const peers = JSON.parse(text(listed.result));
      if (!peers.peers?.some((candidate) => candidate.target === expectedTarget))
        throw new Error("mixed revoke list omitted the expected Manager");
      const gate = correlatedCall(turn, "bash");
      if (!gate)
        return call("bash", {
          command:
            'gate="$PI_CODING_AGENT_DIR/pi-herdsman/runtime/peer-mixed-revoke"; mkdir -p "$gate" && touch "$gate/ready" && while [ ! -f "$gate/release" ]; do sleep 0.1; done',
          timeout: 180,
        });
      let sendCall;
      for (const message of turn) {
        if (message.role !== "assistant") continue;
        sendCall ??= message.content?.find(
          (part) =>
            part.type === "toolCall" &&
            part.name === "message_peer" &&
            part.arguments?.message === "PEER_E2E_MIXED_REVOKE_REQUEST",
        );
      }
      if (!sendCall)
        return call("message_peer", {
          target: expectedTarget,
          message: "PEER_E2E_MIXED_REVOKE_REQUEST",
        });
      const sendResult = messages.find(
        (message) =>
          message.role === "toolResult" &&
          message.toolName === "message_peer" &&
          message.toolCallId === sendCall.id,
      );
      if (!sendResult) return waitForResult("Waiting for the revoked mixed send outcome.");
      if (!sendResult.isError) throw new Error("mixed revoke send unexpectedly succeeded");
      return fauxAssistantMessage("PEER_E2E_B_MIXED_REVOKE_REJECTED");
    }
    if (prompt.includes("PEER_E2E_B_MIXED_SEND")) {
      const expectedTarget = prompt.match(
        /\bexpectedTarget=((?:lead|manager):[0-9a-hjkmnp-tv-z]{10})\b/u,
      )?.[1];
      if (!expectedTarget) throw new Error("mixed Lead send omitted its expected target");
      const turn = currentTurn(messages);
      const listed = correlatedCall(turn, "list_peers");
      if (!listed) return call("list_peers", {});
      const peers = JSON.parse(text(listed.result));
      const peer = peers.peers?.find((candidate) => candidate.target === expectedTarget);
      if (!peer) throw new Error("mixed Lead send found no remote Manager");
      if (!correlatedCall(turn, "message_peer"))
        return call("message_peer", {
          target: peer.target,
          message: "PEER_E2E_MIXED_LEAD_REQUEST",
        });
      return fauxAssistantMessage("PEER_E2E_B_MIXED_SENT");
    }
    const inboundMessage = messages.find(
      (message) =>
        (message.role === "user" || message.type === "custom_message") &&
        text(message).includes("PEER_E2E_LEAD_REQUEST"),
    );
    const inboundRequestPresent = !!inboundMessage;
    const importedBindingVisible = messages.some(
      (message) =>
        message.type === "custom" &&
        message.customType === "pi-herdsman-result-ref" &&
        typeof message.data?.ref === "string" &&
        typeof message.data?.canonicalRef === "string",
    );
    logFederatedPeerBDecision({
      inboundRequestPresent,
      importedBindingVisible,
      branch: inboundRequestPresent
        ? "inbound_lead_request"
        : prompt.includes("PEER_E2E_B_CAPTURE_SESSION")
          ? "capture_session"
          : "other",
      outcome: "decision_started",
    });
    if (prompt.includes("PEER_E2E_B_ASSIGN_MANAGED")) {
      const assignment = correlatedCall(messages, "delegate_work");
      if (!assignment)
        return call("delegate_work", {
          branch: "herdsman/peer-smoke-managed",
          task: "Confirm the assigned task is complete and report PEER_E2E_MANAGED_LEAD_COMPLETE.",
        });
      if (assignment.result.isError) throw new Error("managed Lead project assignment failed");
      return fauxAssistantMessage("PEER_E2E_B_MANAGED_ASSIGNED");
    }
    if (inboundRequestPresent) {
      const inbound = inboundMessage;
      const semantic = text(inbound).match(/\bresult:[A-Za-z0-9_-]+#\d+\b/u)?.[0];
      const refs = forwardableRefs(inbound);
      if (!semantic || !refs.some((ref) => /^result:[0-9a-f-]{36}$/u.test(ref)))
        throw new Error(
          "Lead recipient did not receive usable result-reference and artifact-content evidence",
        );
      const canonicalRef = refs.find((ref) => /^result:[0-9a-f-]{36}$/u.test(ref));
      const imported =
        context.peerImportedBindings?.some(
          (binding) => binding.ref === semantic && binding.canonicalRef === canonicalRef,
        ) ||
        messages.some(
          (message) =>
            message.type === "custom" &&
            message.customType === "pi-herdsman-result-ref" &&
            message.data?.ref === semantic &&
            message.data?.canonicalRef === canonicalRef,
        );
      if (!imported) {
        logFederatedPeerBDecision({
          inboundRequestPresent,
          importedBindingVisible: imported,
          branch: "inbound_lead_request",
          outcome: "waiting_for_binding",
        });
        return waitForResult(
          "Waiting for the received result binding to be imported in this Lead session.",
        );
      }
      const artifactPath = join(
        process.env.PI_CODING_AGENT_DIR,
        "pi-herdsman",
        "results",
        canonicalRef.slice("result:".length),
      );
      const artifactRead = correlatedCall(messages, "read");
      if (!artifactRead) {
        logFederatedPeerBDecision({
          inboundRequestPresent,
          importedBindingVisible: imported,
          branch: "inbound_lead_request",
          outcome: "tool_call",
          tool: "read",
        });
        return call("read", { path: artifactPath });
      }
      if (artifactRead.call.arguments?.path !== artifactPath)
        throw new Error(
          "Lead read a different result artifact than the imported canonical reference",
        );
      const artifact = text(artifactRead.result);
      if (!artifact.includes("PEER_E2E_PORTABLE_RESULT_CONTENT_V1"))
        throw new Error("Imported canonical result artifact omitted expected portable content");
      const artifactSha256 = createHash("sha256").update(artifact).digest("hex");
      const origin = text(inbound).match(/Peer message from (lead:[0-9a-hjkmnp-tv-z]{10}):/u)?.[1];
      if (!origin) throw new Error("Lead request omitted origin target");
      if (successfulCallCount(messages, "message_peer") === 0) {
        logFederatedPeerBDecision({
          inboundRequestPresent,
          importedBindingVisible: imported,
          branch: "inbound_lead_request",
          outcome: "tool_call",
          tool: "message_peer",
        });
        return call("message_peer", {
          target: origin,
          message: `PEER_E2E_LEAD_REPLY: used ${semantic} (${canonicalRef}, sha256 ${artifactSha256}) after reading PEER_E2E_PORTABLE_RESULT_CONTENT_V1 from the imported artifact.`,
        });
      }
      logFederatedPeerBDecision({
        inboundRequestPresent,
        importedBindingVisible: imported,
        branch: "inbound_lead_request",
        outcome: "assistant_complete",
      });
      return fauxAssistantMessage("PEER_E2E_B_LEAD_REPLIED");
    }
    if (prompt.includes("PEER_E2E_B_CAPTURE_SESSION")) {
      logFederatedPeerBDecision({
        inboundRequestPresent,
        importedBindingVisible,
        branch: "capture_session",
        outcome: "assistant_complete",
      });
      return fauxAssistantMessage("PEER_E2E_B_CAPTURED");
    }
    const singleRequest = messages.find(
      (message) =>
        (message.role === "user" || message.type === "custom_message") &&
        text(message).includes("PEER_E2E_SINGLE_REQUEST"),
    );
    if (singleRequest) {
      const origin = text(singleRequest).match(
        /Peer message from ((?:manager|lead):[0-9a-hjkmnp-tv-z]{10}):/u,
      )?.[1];
      if (!origin) throw new Error("Missing origin peer");
      const reply = correlatedCall(currentTurn(messages), "message_peer");
      if (!reply)
        return call("message_peer", {
          target: origin,
          message: "PEER_E2E_SINGLE_REPLY",
        });
      if (reply.result.isError) throw new Error("Peer reply failed");
      return fauxAssistantMessage("PEER_E2E_B_SINGLE_REPLIED");
    }
    const inbounds = messages.filter(
      (message) =>
        (message.role === "user" || message.type === "custom_message") &&
        text(message).includes("PEER_E2E_REQUEST"),
    );
    const inbound = inbounds.find((message) => forwardableRefs(message).length >= 2) ?? inbounds[0];
    const origin = text(inbound).match(/Peer message from (manager:[0-9a-hjkmnp-tv-z]{10}):/u)?.[1];
    if (inbound && !origin)
      throw new Error("federation smoke could not identify the origin target");
    const semantic = text(inbound).match(/\bresult:[A-Za-z0-9_-]+#\d+\b/)?.[0];
    if (inbounds.length < 2)
      return waitForResult("Waiting for both requests on the Manager pair route.");
    const branch = `herdsman/federation-smoke-${origin.slice(8, 16)}`;
    const assignment = correlatedCall(messages, "delegate_work", branch);
    if (!assignment) {
      const refs = forwardableRefs(inbound);
      if (refs.length < 2) throw new Error("federation smoke did not receive forwardable evidence");
      return call("delegate_work", {
        branch,
        task: "PEER_E2E_LOCAL_TASK: read the forwarded spec and canonical result artifacts, then message_manager with PEER_E2E_LOCAL_RESULT.",
        files: refs,
      });
    }
    if (
      !messages.some(
        (message, index) =>
          index > assignment.resultIndex &&
          (message.role === "user" || message.type === "custom_message") &&
          text(message).includes("PEER_E2E_LOCAL_RESULT"),
      )
    )
      return waitForResult("Waiting for the local Lead result.");
    const replies = successfulCallCount(messages, "message_peer");
    if (replies >= 2) return fauxAssistantMessage("PEER_E2E_B_REPLIED");
    return replies === 0
      ? call("message_peer", {
          target: origin,
          message: "PEER_E2E_REPLY_PROGRESS: delegation is complete.",
        })
      : call("message_peer", {
          target: origin,
          message: "PEER_E2E_REPLY_FINAL: local delegation inspected the forwarded evidence.",
          files: ["reply.txt", semantic],
        });
  }
  if (model === "federated-peer-lead") {
    const promptMessage = text(lastUser(messages));
    if (promptMessage.includes("PEER_E2E_MANAGED_LEAD_COMPLETE"))
      return fauxAssistantMessage("PEER_E2E_MANAGED_LEAD_COMPLETE");
    const isBTask = promptMessage.includes("PEER_E2E_LOCAL_TASK");
    const isATask = promptMessage.includes("PEER_E2E_A_FORWARD_TASK");
    if (!isBTask && !isATask) throw new Error("Unexpected federation Lead task");
    const paths = [...promptMessage.matchAll(/<file name="([^"]+)" bytes="\d+">/gu)].map(
      (match) => match[1],
    );
    if (paths.length < 2) throw new Error("federation Lead did not receive both evidence refs");
    const successfulReads = messages
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.content ?? [])
      .filter(
        (part) =>
          part.type === "toolCall" &&
          part.name === "read" &&
          messages.some(
            (candidate) =>
              candidate.role === "toolResult" &&
              candidate.toolName === "read" &&
              candidate.toolCallId === part.id &&
              !candidate.isError,
          ),
      );
    if (successfulReads.length < paths.length) {
      const path = paths[successfulReads.length];
      return call("read", { path });
    }
    const resultMarker = isBTask ? "PEER_E2E_LOCAL_RESULT" : "PEER_E2E_A_FORWARDED";
    if (correlatedCall(messages, "message_manager")) return fauxAssistantMessage(resultMarker);
    return call("message_manager", {
      message: `${resultMarker}: inspected forwarded files and result evidence.`,
    });
  }
  if (model === "federated-peer-researcher")
    return fauxAssistantMessage(
      `PEER_E2E_SEED_RESULT_COMPLETE: completed local result artifact for ${text(lastUser(messages))}.`,
    );
  if (model === "federated-peer-source") {
    const side = prompt.match(/PEER_E2E_SOURCE_RESULT ([ab])/u)?.[1];
    if (!side) throw new Error("source-result prompt omitted fixture machine");
    const assignment = correlatedCall(messages, "delegate_agent");
    if (!assignment)
      return call("delegate_agent", {
        definition: "researcher",
        task: `Create a concise completed test-owned result artifact for federation evidence seeding on machine ${side}; include that machine identity and the exact text PEER_E2E_PORTABLE_RESULT_CONTENT_V1 in the result.`,
      });
    return assignment.result && !assignment.result.isError
      ? fauxAssistantMessage("PEER_E2E_SOURCE_RESULT_COMPLETE")
      : waitForResult("Waiting for the exact researcher terminal result handoff.");
  }
  if (model === "agent-terminal-failure") {
    const matched = correlatedCall(messages, "delegate_agent");
    if (matched) {
      const details = text(matched.result);
      const sessionId = details.match(/^Session: ([^\n]+)$/m)?.[1];
      const requestId = details.match(/^Request: ([^\n]+)$/m)?.[1];
      if (!sessionId || !requestId) throw new Error("Agent delegation omitted identity");
      const handoff = messages.find(
        (message, index) =>
          index > matched.resultIndex &&
          message.role === "user" &&
          text(message).startsWith(
            `Agent result · agent=smoke-terminal-agent · definition=smoke-failure-agent · session=${sessionId} · status=failed`,
          ),
      );
      return handoff
        ? fauxAssistantMessage("SMOKE_AGENT_FAILURE_DELIVERED")
        : waitForResult("Waiting for the exact Agent failure handoff.");
    }
    if (
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content?.some(
            (part) => part.type === "toolCall" && part.name === "delegate_agent",
          ),
      )
    )
      throw new Error("Agent delegation result was missing or unsuccessful");
    return call("delegate_agent", {
      definition: "smoke-failure-agent",
      label: "smoke-terminal-agent",
      task: "Wait for the controlled terminal model failure.",
    });
  }
  if (model === "chief-manager") {
    if (prompt === "Reply exactly with CHIEF_MANAGER_SMOKE_STARTUP.") {
      if (
        !getCurrentSystemPrompt(messages).includes("You are an ordinary Lead for this Pi session.")
      )
        throw new Error("Chief Manager startup lacked ordinary Lead context");
      return fauxAssistantMessage("CHIEF_MANAGER_SMOKE_STARTUP");
    }
    if (
      messages.some(
        (message) =>
          (message.role === "user" || message.type === "custom_message") &&
          text(message).includes("CHIEF_MANAGER_SMOKE_MIXED_DOWNLINK") &&
          !text(message).startsWith("CHIEF_MANAGER_SMOKE "),
      )
    )
      return fauxAssistantMessage("CHIEF_MANAGER_SMOKE_MIXED_DELIVERED");
    const request = prompt.match(
      /^CHIEF_MANAGER_SMOKE \d+ (prepare_repository|open_workspace|rename_workspace|list_environment|list_staff|message_staff|start_coordinator|resume_manager|stop_hierarchy) (\{.*\})$/u,
    );
    if (request) {
      const systemPrompt = getCurrentSystemPrompt(messages);
      if (!systemPrompt.includes("You are the verified workspace-neutral Chief"))
        throw new Error("Project tool prompt lacked verified Chief context");
      const currentWorkspace = process.env.HERDR_WORKSPACE_ID;
      if (
        !systemPrompt.includes("## Current environment") ||
        !systemPrompt.includes("Open Herdr workspaces:") ||
        !currentWorkspace ||
        !systemPrompt
          .split("\n")
          .some(
            (line) =>
              line.startsWith(`- ${JSON.stringify(currentWorkspace)} `) &&
              line.includes("[current]"),
          )
      )
        throw new Error("Project tool prompt lacked the current native workspace snapshot");
      const [, tool, args] = request;
      const turn = currentTurn(messages);
      const result = turn.find(
        (message) => message.role === "toolResult" && message.toolName === tool,
      );
      return result
        ? fauxAssistantMessage("CHIEF_MANAGER_SMOKE_SETTLED")
        : call(tool, JSON.parse(args));
    }
    const freshStaff = prompt.match(
      /^CHIEF_MANAGER_SMOKE fresh-staff \d+ (list_staff|inspect_staff|message_staff|list_peers) (\{.*\})$/u,
    );
    if (freshStaff) {
      if (
        !getCurrentSystemPrompt(messages).includes(
          "You are the verified Manager for this Pi session.",
        )
      )
        throw new Error("Fresh staff probe lacked verified Manager context");
      const [, tool, args] = freshStaff;
      return currentTurn(messages).some(
        (message) => message.role === "toolResult" && message.toolName === tool,
      )
        ? fauxAssistantMessage("CHIEF_MANAGER_FRESH_STAFF_SETTLED")
        : call(tool, JSON.parse(args));
    }
    if (prompt.includes("CHIEF_MANAGER_SMOKE_FRESH_FIRST_TASK"))
      return fauxAssistantMessage("CHIEF_MANAGER_SMOKE_FRESH_FIRST_COMPLETE");
    const delegation = prompt.match(/^CHIEF_MANAGER_SMOKE delegate (chief|first|second)$/u);
    if (delegation) {
      const [, owner] = delegation;
      const nested = owner === "first";
      const label = `smoke-${owner}-agent`;
      if (correlatedCall(messages, "delegate_agent", label))
        return waitForResult("Waiting on the owned Agent.");
      return call("delegate_agent", {
        definition: nested ? "implementer" : "scout",
        label,
        task: nested
          ? "CHIEF_MANAGER_SMOKE_AGENT_PARENT: delegate one child and remain pending."
          : "CHIEF_MANAGER_SMOKE_AGENT_WAIT: ask your owner and remain waiting.",
      });
    }
    if (prompt.includes("CHIEF_MANAGER_SMOKE_AGENT_PENDING"))
      return waitForResult("Waiting on the owned Agent.");
    const task = prompt.replace(/^Task:\n/u, "");
    if (task.startsWith("CHIEF_MANAGER_SMOKE_AGENT_PARENT:")) {
      return correlatedCall(messages, "delegate_agent", "smoke-nested-agent")
        ? waitForResult("Waiting on the nested Agent.")
        : call("delegate_agent", {
            definition: "scout",
            label: "smoke-nested-agent",
            task: "CHIEF_MANAGER_SMOKE_AGENT_WAIT: ask your owner and remain waiting.",
          });
    }
    if (task.startsWith("CHIEF_MANAGER_SMOKE_AGENT_WAIT:"))
      return correlatedCall(messages, "await_owner")
        ? waitForResult("Waiting on the owner.")
        : call("await_owner", {
            question: "CHIEF_MANAGER_SMOKE_AGENT_PENDING",
          });
    const assignment = prompt.match(/^CHIEF_MANAGER_SMOKE assign (\S+)$/u);
    if (assignment) {
      const result = successfulCallCount(currentTurn(messages), "delegate_work");
      return result
        ? fauxAssistantMessage("CHIEF_MANAGER_SMOKE_ASSIGNED")
        : call("delegate_work", {
            branch: assignment[1],
            task: "CHIEF_MANAGER_SMOKE_LEAD_TASK: Do not modify files. Reply with CHIEF_MANAGER_SMOKE_LEAD_READY.",
          });
    }
    if (prompt.includes("CHIEF_MANAGER_SMOKE_LEAD_TASK"))
      return fauxAssistantMessage("CHIEF_MANAGER_SMOKE_LEAD_READY");
    if (prompt.startsWith("CHIEF_MANAGER_SMOKE verify ")) {
      if (
        !getCurrentSystemPrompt(messages).includes(
          "You are the verified Manager for this Pi session.",
        )
      )
        throw new Error("Manager verification prompt lacked verified Manager context");
      return fauxAssistantMessage("CHIEF_MANAGER_SMOKE_VERIFIED");
    }
    if (prompt === "CHIEF_MANAGER_SMOKE delegate") {
      appendFileSync(
        join(
          process.env.PI_CODING_AGENT_DIR,
          "pi-herdsman",
          "runtime",
          "smoke-chief-manager-invocations.jsonl",
        ),
        `${JSON.stringify({ sessionId: context.sessionId, promptMarker: prompt })}\n`,
      );
      console.error(
        JSON.stringify({
          smokeDiagnostic: "chief-manager-agent",
          event: "prompt_received",
          exactMatch: true,
        }),
      );
      if (
        !getCurrentSystemPrompt(messages).includes(
          "You are the verified Manager for this Pi session.",
        )
      )
        throw new Error("Named Manager delegation lacked Manager context");
      const existing = correlatedCall(messages, "delegate_agent");
      console.error(
        JSON.stringify({
          smokeDiagnostic: "chief-manager-agent",
          event: existing ? "tool_result_received" : "branch_selected",
          delegateToolAvailable: getCurrentTools(messages).some(
            (tool) => tool.name === "delegate_agent",
          ),
          resultError: existing?.result?.isError ?? null,
        }),
      );
      if (existing) {
        const result = text(existing.result);
        const requestId = result.match(/^Request: ([^\n]+)$/m)?.[1];
        const sessionId = result.match(/^Session: ([^\n]+)$/m)?.[1];
        const expectedHeader = `Agent result · agent=chief-manager-smoke-agent · definition=smoke-agent · session=${sessionId} · status=completed`;
        const delivered =
          requestId &&
          sessionId &&
          messages.some(
            (message) =>
              message.role === "user" &&
              text(message).startsWith(expectedHeader) &&
              text(message).includes("CHIEF_MANAGER_AGENT_COMPLETED"),
          );
        return delivered
          ? fauxAssistantMessage("CHIEF_MANAGER_AGENT_RESULT_DELIVERED")
          : waitForResult("Waiting for the delegated Agent result.");
      }
      return call("delegate_agent", {
        definition: "smoke-agent",
        label: "chief-manager-smoke-agent",
        task: "Return CHIEF_MANAGER_AGENT_COMPLETED.",
      });
    }
    if (prompt.includes("CHIEF_MANAGER_AGENT_COMPLETED"))
      return fauxAssistantMessage("CHIEF_MANAGER_AGENT_COMPLETED");
    throw new Error("Unexpected chief-manager request");
  }
  if (model === "chief-tree") {
    const marker = prompt.match(/PI_HERDSMAN_CHIEF_TREE_(?:STARTUP|POST_CHIEF|FOLLOWUP)/)?.[0];
    if (!marker) throw new Error("Unexpected chief-tree request");
    return fauxAssistantMessage(marker);
  }
  if (model === "supervisor-agent") {
    const latest = messages.at(-1);
    const task = messages.find(
      (message) => message.role === "user" && text(message).includes("SMOKE_SUPERVISOR_AGENT_TASK"),
    );
    if (task) return fauxAssistantMessage("SMOKE_SUPERVISOR_AGENT_COMPLETED");
    if (
      messages.some(
        (message) =>
          message.role === "user" && text(message).includes("SMOKE_SUPERVISOR_AGENT_DELEGATE"),
      )
    ) {
      const result = supervisorAgentResult(messages);
      if (result) return fauxAssistantMessage("PI_HERDSMAN_SUPERVISOR_AGENT_DELIVERED");
      if (correlatedCall(messages, "delegate_agent"))
        return waitForResult("Waiting for the completed Agent result.");
      return call("delegate_agent", {
        definition: "smoke-agent",
        label: "smoke-supervisor-agent",
        task: "SMOKE_SUPERVISOR_AGENT_TASK: return SMOKE_SUPERVISOR_AGENT_COMPLETED.",
      });
    }
    if (
      messages.some(
        (message) =>
          message.role === "user" && text(message).includes("PI_HERDSMAN_SUPERVISOR_AGENT_STARTUP"),
      )
    )
      return fauxAssistantMessage("PI_HERDSMAN_SUPERVISOR_AGENT_STARTUP");
    throw new Error(`Unexpected supervisor-agent transcript (${latest?.role ?? "empty"})`);
  }
  if (model === "herdr-tui") return herdrTuiDecision(context);
  if (isContinuationModel(model)) return continuationDecision(messages);
  if (model === "active-stop") return activeStopDecision(messages);
  if (model === "deep-chain") return deepChainDecision(context);
  if (model.startsWith("agent-crash-"))
    return agentCrashRecoveryDecision(
      model === "agent-crash-recovery" ? "agent-crash-root" : model,
      context,
    );

  if (model === "terminal-failure") {
    const latest = messages.at(-1);
    if (latest?.role === "user" && prompt.includes("Use delegate_work exactly once")) {
      const branch = prompt.match(/branch to exactly ([^,\s]+)/)?.[1];
      const task = prompt.match(/task to exactly ("(?:[^"\\]|\\.)*")/)?.[1];
      if (!branch || !task) throw new Error("Missing exact terminal-failure branch or task");
      return call("delegate_work", { branch, task: JSON.parse(task) });
    }
    if (latest?.role === "toolResult") {
      successfulResult(messages, "delegate_work");
      return fauxAssistantMessage("Assigned Lead started; waiting for its report.");
    }
    if (
      latest?.role === "user" &&
      /Lead model execution failed|Lead execution settled without verified completion/i.test(prompt)
    )
      return fauxAssistantMessage("Lead failure report received.");
  }
  throw new Error(`Unexpected ${model} transcript`);
}

export async function waitForSmokeObservation(directory, filename, signal) {
  signal?.throwIfAborted();
  const observationPath = join(directory, filename);
  const pollInterval = 25;
  let timeout;
  let poll;
  let abort;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const check = async () => {
        if (settled) return;
        try {
          await stat(directory);
          await stat(observationPath);
          finish();
        } catch (error) {
          if (settled) return;
          if (error.code !== "ENOENT" || error.path !== observationPath) {
            finish(error);
            return;
          }
          poll = setTimeout(check, pollInterval);
        }
      };
      timeout = setTimeout(
        () => finish(new Error(`Smoke live evidence was not acknowledged: ${filename}`)),
        120_000,
      );
      abort = () => finish(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else void check();
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(poll);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export async function finishMacAgentResponse(directory, answer, signal) {
  // Fast Agents can settle before the observer can join the live process to the owner's receipt.
  if (answer.stopReason === "stop" && text(answer) !== waitingForScout)
    await waitForSmokeObservation(directory, `mac-agent-${process.pid}-observed`, signal);
  return answer;
}

export function waitForContinuationObservation(directory, signal) {
  return waitForSmokeObservation(directory, "continuation-first-observed", signal);
}

export function waitForContinuationSecondObservation(directory, signal) {
  return waitForSmokeObservation(directory, "continuation-second-observed", signal);
}

export default function install(pi) {
  let terminalErrorRequests = 0;
  let sessionId;
  let macAgentStartupDir;
  const logPeerCoreLifecycle = (event) => {
    if (process.env.PEER_FEDERATION_CORE_DIAGNOSTICS !== "1") return;
    appendFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime", "peer-core-lifecycle.jsonl"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        sessionId,
        ...event,
      })}\n`,
    );
  };
  let peerImportedBindings = [];
  const recordedSessions = new Set();
  if (process.env.PEER_FEDERATION_CORE_DIAGNOSTICS === "1") {
    pi.on("before_agent_start", (event) => {
      logPeerCoreLifecycle({
        event: "before_agent_start",
        messageType: event.messageType,
        customType: event.messageType === "custom" ? event.message?.customType : undefined,
      });
    });
    pi.on("agent_settled", (event, context) => {
      logPeerCoreLifecycle({
        event: "agent_settled",
        aborted: event.aborted === true,
        errored: Boolean(event.error ?? context.error),
      });
    });
  }
  // Private custom entries are not provider-visible. The delivery fixture
  // needs the exact persisted binding independent of diagnostic logging.
  pi.on("before_agent_start", (event, context) => {
    const message = event.messageType === "custom" ? event.message : undefined;
    const inboundRequestPresent =
      message?.customType === "pi-herdsman-peer_message" &&
      text(message).includes("PEER_E2E_LEAD_REQUEST");
    peerImportedBindings = inboundRequestPresent
      ? context.sessionManager
          .getBranch()
          .flatMap((entry) =>
            entry.type === "custom" &&
            entry.customType === "pi-herdsman-result-ref" &&
            typeof entry.data?.ref === "string" &&
            typeof entry.data?.canonicalRef === "string"
              ? [{ ref: entry.data.ref, canonicalRef: entry.data.canonicalRef }]
              : [],
          )
      : [];
    if (process.env.PEER_FEDERATION_DECISION_DIAGNOSTICS === "1")
      logFederatedPeerBDecision({
        inboundRequestPresent,
        importedBindingVisible: peerImportedBindings.length > 0,
        branch: inboundRequestPresent ? "inbound_lead_request" : "other",
        outcome: "before_agent_start",
      });
  });
  const faux = fauxProvider({
    provider: "smoke-faux",
    api: "smoke-faux-api",
    models: modelIds.map((id) => ({ id, reasoning: isContinuationModel(id), input: ["text"] })),
  });
  const invocationSequences = new Map();
  function response(context, _options, _state, model) {
    faux.appendResponses([response]);
    logPeerCoreLifecycle({
      event: "faux_provider_invocation",
      model: model.id,
      messageCount: context.messages.length,
    });
    const currentSessionId = sessionId;
    if (typeof currentSessionId !== "string" || !currentSessionId)
      throw new Error("Faux provider request has no Pi session identity");
    const invocationSequence = (invocationSequences.get(currentSessionId) ?? 0) + 1;
    invocationSequences.set(currentSessionId, invocationSequence);
    if (model.id === "manager-merge" || model.id === "manager-merge-lead") {
      const tools = getCurrentTools(context.messages).map((tool) => tool.name);
      const latestUser = lastUser(context.messages);
      appendFileSync(
        join(
          process.env.PI_CODING_AGENT_DIR,
          "pi-herdsman",
          "runtime",
          "smoke-faux-attempts.jsonl",
        ),
        `${JSON.stringify({ model: model.id, prompt: text(latestUser).match(/MANAGER_MERGE_[A-Z_]+/)?.[0] ?? "other", tools: tools.filter((name) => ["bash", "delegate_work", "integrate_branch", "message_staff", "message_manager"].includes(name)), priorCalls: context.messages.filter((message) => message.role === "toolResult" && ["bash", "message_staff", "message_manager", "integrate_branch"].includes(message.toolName)).map((message) => message.toolName) })}\n`,
      );
    }
    if (!recordedSessions.has(currentSessionId)) {
      let piPackage;
      try {
        if (model.id === "herdr-core-lead" || model.id === "herdr-core-agent") {
          const executable = process.env.PI_HERDSMAN_CORE_PI;
          if (!executable || !isAbsolute(executable))
            throw new Error("Missing pinned Herdr Core Pi");
          // The clean Core launcher intentionally does not put Pi on PATH.
          piPackage = piPackageFromExecutingCli(undefined, executable);
        } else piPackage = piPackageFromExecutingCli();
      } catch (error) {
        throw new Error("Could not resolve Pi package metadata", {
          cause: error,
        });
      }
      if (
        piPackage.name !== "@earendil-works/pi-coding-agent" ||
        typeof piPackage.version !== "string" ||
        !piPackage.version
      )
        throw new Error("Pi package metadata has an unexpected identity");
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const provenance = {
        pid: process.pid,
        sessionId: currentSessionId,
        packageName: piPackage.name,
        piVersion: piPackage.version,
        model: model.id,
        ...(isContinuationModel(model.id)
          ? { provider: model.provider, reasoning: _options?.reasoning ?? null }
          : {}),
        hasAgentDefinitions: systemPrompt.includes("<agent_definitions>"),
        hasLeadIdentity: systemPrompt.includes("You are an ordinary Lead for this Pi session."),
        hasManagedLeadIdentity: systemPrompt.includes(
          "You are a Managed Lead for this Pi session.",
        ),
        hasManagerIdentity: systemPrompt.includes(
          "You are the verified Manager for this Pi session.",
        ),
        hasChiefIdentity: systemPrompt.includes("You are the verified workspace-neutral Chief"),
        hasRoleSection: systemPrompt.includes("<pi_herdsman_role>"),
      };
      if (
        provenance.hasRoleSection &&
        provenance.hasLeadIdentity &&
        (provenance.hasManagerIdentity || provenance.hasChiefIdentity)
      )
        throw new Error("Provider request contains contradictory role identities");
      if (model.id === "herdr-tui" && !process.env.PI_HERDSMAN_AGENT_DEFINITION) {
        if (!provenance.hasRoleSection || !provenance.hasLeadIdentity)
          throw new Error("Provider request omitted the Lead role contract");
        if (provenance.hasManagerIdentity || provenance.hasChiefIdentity)
          throw new Error("Provider request contains a contradictory role identity");
      }
      const expectedRole =
        model.id.startsWith("manager-") && !model.id.endsWith("-lead") ? "manager" : undefined;
      if (expectedRole) {
        if (!provenance.hasRoleSection)
          throw new Error(`Provider request omitted the ${expectedRole} role section`);
        const identity = {
          lead: provenance.hasLeadIdentity,
          manager: provenance.hasManagerIdentity,
          chief: provenance.hasChiefIdentity,
        };
        if (!identity[expectedRole])
          throw new Error(`Provider request omitted the ${expectedRole} role contract`);
        if (Object.entries(identity).some(([role, present]) => role !== expectedRole && present))
          throw new Error(`Provider request contains an identity other than ${expectedRole}`);
      }
      if (
        model.id === "manager-merge-ordinary-lead" &&
        (!provenance.hasRoleSection ||
          !provenance.hasLeadIdentity ||
          provenance.hasManagedLeadIdentity ||
          provenance.hasManagerIdentity ||
          provenance.hasChiefIdentity)
      )
        throw new Error("Provider request omitted or contradicted the ordinary Lead role contract");
      if (model.id === "manager-handoff-lead" || model.id === "manager-merge-lead") {
        if (
          !provenance.hasRoleSection ||
          !provenance.hasManagedLeadIdentity ||
          provenance.hasLeadIdentity ||
          provenance.hasManagerIdentity ||
          provenance.hasChiefIdentity
        )
          throw new Error(
            "Provider request omitted or contradicted the Managed Lead role contract",
          );
      }
      const evidenceDir = join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime");
      appendFileSync(
        join(evidenceDir, "smoke-faux-provenance.jsonl"),
        `${JSON.stringify(provenance)}\n`,
      );
      recordedSessions.add(currentSessionId);
    }
    if (model.id === "role-switching") return roleSwitchingProbe(context.messages);
    if (model.id === "chief-tree") {
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const request = text(lastUser(context.messages));
      const expectedRole = request.includes("PI_HERDSMAN_CHIEF_TREE_POST_CHIEF")
        ? "chief"
        : request.includes("PI_HERDSMAN_CHIEF_TREE_STARTUP") ||
            request.includes("PI_HERDSMAN_CHIEF_TREE_FOLLOWUP")
          ? "lead"
          : undefined;
      if (expectedRole) {
        const identity = {
          lead: systemPrompt.includes("You are an ordinary Lead for this Pi session."),
          manager: systemPrompt.includes("You are the verified Manager for this Pi session."),
          chief: systemPrompt.includes("You are the verified workspace-neutral Chief"),
        };
        if (!identity[expectedRole])
          throw new Error(`Provider request omitted the ${expectedRole} identity`);
        if (Object.entries(identity).some(([role, present]) => role !== expectedRole && present))
          throw new Error(`Provider request contains an identity other than ${expectedRole}`);
      }
    }
    if (model.id === "terminal-error" || model.id === "terminal-agent-error") {
      const first = terminalErrorRequests++ === 0;
      const systemPrompt = getCurrentSystemPrompt(context.messages);
      const hasRoster = systemPrompt.includes("<agent_definitions>");
      const evidenceDir = join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime");
      appendFileSync(
        join(evidenceDir, "smoke-faux-attempts.jsonl"),
        `${JSON.stringify({ model: model.id, hasRoster, sessionId: currentSessionId })}\n`,
      );
      if (model.id === "terminal-error" && first && !hasRoster)
        throw new Error(
          "Assigned Lead's initial request omitted session-matched agent definitions",
        );
    }
    let answer;
    try {
      if (process.env.PEER_FEDERATION_DECISION_DIAGNOSTICS === "1") {
        const inboundRequestPresent = context.messages.some(
          (message) =>
            (message.role === "user" || message.type === "custom_message") &&
            text(message).includes("PEER_E2E_LEAD_REQUEST"),
        );
        const importedBindingVisible =
          peerImportedBindings.length > 0 ||
          context.messages.some(
            (message) =>
              message.type === "custom" &&
              message.customType === "pi-herdsman-result-ref" &&
              typeof message.data?.ref === "string" &&
              typeof message.data?.canonicalRef === "string",
          );
        const prompt = text(lastUser(context.messages));
        logFederatedPeerBDecision({
          inboundRequestPresent,
          importedBindingVisible,
          branch: inboundRequestPresent
            ? "inbound_lead_request"
            : prompt.includes("PEER_E2E_B_CAPTURE_SESSION")
              ? "capture_session"
              : "other",
          outcome: "model_invocation",
          modelExpected: model.id === "federated-peer-b",
        });
      }
      answer = decide(model.id, {
        ...context,
        peerImportedBindings,
        sessionId: currentSessionId,
        invocationSequence,
      });
    } catch (error) {
      if (error instanceof Error && error.message === MANAGER_HANDOFF_SUPERVISOR_TOOL_NOT_OFFERED) {
        appendFileSync(
          join(
            process.env.PI_CODING_AGENT_DIR,
            "pi-herdsman",
            "runtime",
            "smoke-faux-attempts.jsonl",
          ),
          `${JSON.stringify({ model: model.id, supervisorToolAvailability: "not_offered" })}\n`,
        );
      }
      throw error;
    }
    if (
      isContinuationModel(model.id) &&
      answer.stopReason === "stop" &&
      text(answer).includes("CONTINUATION_FIRST_DONE")
    ) {
      return waitForSmokeObservation(
        join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
        "continuation-first-observed",
        _options?.signal,
      ).then(() => answer);
    }
    if (
      isContinuationModel(model.id) &&
      answer.stopReason === "stop" &&
      text(answer).includes("PI_HERDSMAN_CONTINUATION_SECOND") &&
      text(lastUser(context.messages)).includes("SMOKE_CONTINUATION_SECOND:")
    )
      return waitForSmokeObservation(
        join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
        "continuation-second-observed",
        _options?.signal,
      ).then(() => answer);
    if (model.id === "herdr-tui" && macAgentStartupDir)
      return finishMacAgentResponse(macAgentStartupDir, answer, _options?.signal);
    // Give the observer time to see the smoke leaf before App closes its pane on exit.
    if (model.id === "herdr-core-agent") return delay(15_000, answer, { signal: _options?.signal });
    if (model.id === "active-stop") {
      const prompt = text(lastUser(context.messages));
      if (
        !prompt.startsWith("Delegate exactly one Agent") &&
        !activeStopResumeTask.test(prompt) &&
        activeStopInitialTask.test(prompt)
      )
        return waitForSmokeObservation(
          join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
          "active-stop-original-release",
          _options?.signal,
        ).then(() => answer);
    }
    if (
      model.id === "agent-crash-target" &&
      !text(lastUser(context.messages)).includes("SMOKE_CRASH_CONTINUE:")
    )
      return waitForSmokeObservation(
        join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
        "crash-target-release",
        _options?.signal,
      ).then(() => answer);
    if (
      model.id === "agent-crash-parent" &&
      answer.stopReason === "stop" &&
      correlatedCall(context.messages, "delegate_agent", "smoke-crash-child")
    )
      return waitForSmokeObservation(
        join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
        "crash-parent-release",
        _options?.signal,
      ).then(() => answer);
    if (model.id === "terminal-agent-error" && terminalErrorRequests === 1)
      return waitForSmokeObservation(
        join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime"),
        "agent-terminal-failure-observed",
        _options?.signal,
      ).then(() => answer);
    return answer;
  }
  faux.setResponses([response]);
  pi.registerProvider(faux.provider);
  pi.on("session_start", (event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    const chiefManagerModel = !ctx.model
      ? "missing"
      : ctx.model.provider === "smoke-faux" && ctx.model.id === "chief-manager"
        ? "selected"
        : "other";
    const evidenceDir = join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime");
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    if (process.platform === "darwin" && event.reason === "startup") {
      try {
        macAgentStartupDir = recordMacStartup(
          pi,
          evidenceDir,
          sessionId,
          ctx.sessionManager.getSessionFile(),
        );
      } catch {
        // Missing configuration or proof never authorizes a match.
      }
    }
    appendFileSync(
      join(evidenceDir, "smoke-faux-session-start.jsonl"),
      `${JSON.stringify({
        sessionId,
        pid: process.pid,
        chiefManagerModel,
        ...(ctx.model?.id === "herdr-core-lead" || ctx.model?.id === "herdr-core-agent"
          ? { sessionFile: ctx.sessionManager.getSessionFile(), model: ctx.model.id }
          : {}),
        ...(isContinuationModel(ctx.model?.id)
          ? {
              model: ctx.model.provider + "/" + ctx.model.id,
              thinking: ctx.thinkingLevel,
              argv: process.argv.flatMap((arg, index) =>
                ["--provider", "--model", "--thinking"].includes(arg)
                  ? [arg, process.argv[index + 1]]
                  : [],
              ),
            }
          : {}),
      })}\n`,
    );
  });
  pi.on("agent_settled", (event, ctx) => {
    if (
      ctx.model?.provider !== "smoke-faux" ||
      !["terminal-error", "terminal-agent-error"].includes(ctx.model?.id)
    )
      return;
    const evidenceDir = join(process.env.PI_CODING_AGENT_DIR, "pi-herdsman", "runtime");
    appendFileSync(
      join(evidenceDir, "smoke-faux-settled.jsonl"),
      `${JSON.stringify({ sessionId: ctx.sessionManager.getSessionId(), aborted: event.aborted })}\n`,
    );
  });
}
