export function matchesChiefManagerHandoff(entry, requestId, childSessionId) {
  return (
    entry?.customType === "pi-herdsman-agent-result" &&
    entry.details?.requestId === requestId &&
    entry.details?.piSessionId === childSessionId &&
    entry.details?.status === "completed" &&
    typeof entry.content === "string" &&
    entry.content.includes("CHIEF_MANAGER_AGENT_COMPLETED")
  );
}

export function chiefManagerSuccessEvidence(progress = {}) {
  return {
    managerDefinition: "smoke-manager",
    agentDefinition: "smoke-agent",
    delegationToolCallObserved: progress.toolCallObserved === true,
    successfulCorrelatedDelegationResultObserved:
      progress.toolResultObserved === true &&
      progress.toolResultError === false &&
      typeof progress.requestId === "string" &&
      typeof progress.childSessionId === "string",
    completedAgentResultReceiptCorrelated:
      progress.handoffObserved === true &&
      progress.handoffStatus === "completed" &&
      progress.completionMarkerObserved === true,
  };
}

const statuses = (value, allowed) => (allowed.includes(value) ? value : "not_observed");

export function ownerMessageEvidence(progress) {
  const terminalOutcome = statuses(progress.terminalOutcome, ["completed", "failed"]);
  const rejectedTool = statuses(progress.rejectedTool, ["await_owner", "notify_owner"]);
  return {
    terminalOutcome,
    ...(terminalOutcome === "failed"
      ? {
          receiptErrorCode: [
            "empty_result",
            "execution_error",
            "result_too_large",
            "write_failure",
            "aborted",
          ].includes(progress.receiptErrorCode)
            ? progress.receiptErrorCode
            : "unknown",
        }
      : {}),
    historicalSession: statuses(progress.historicalSession, ["observed", "observation_failed"]),
    rejectedTool,
    rejectionReason:
      rejectedTool === "not_observed"
        ? "not_observed"
        : statuses(progress.rejectionReason, ["assignment_lock_busy", "other"]),
  };
}

export function ownedAgentReadinessEvidence(progress = {}) {
  return {
    assignmentAccepted: progress.assignmentAccepted === true,
    childSessionObserved: progress.childSessionObserved === true,
    exactMailboxObserved: progress.exactMailboxObserved === true,
    activeRequestMatched: progress.activeRequestMatched === true,
    herdrRegistrationObserved: progress.herdrRegistrationObserved === true,
    sessionStartObserved: progress.sessionStartObserved === true,
    providerRequestObserved: progress.providerRequestObserved === true,
    exactProcessObserved: progress.exactProcessObserved === true,
    waitingToolResult: statuses(progress.waitingToolResult, [
      "pending",
      "success",
      "historical_success",
      "rejected",
      "mismatch",
      "conflict",
      "not_applicable",
    ]),
    questionMismatch: statuses(progress.questionMismatch, [
      "result_status",
      "assignment_request",
      "ask_id_missing",
      "ask_id_conflict",
      "ask_version",
      "ask_identity",
      "ask_question",
      "ask_context",
    ]),
    pendingQuestionMatched: progress.pendingQuestionMatched === true,
    nestedAssignment: statuses(progress.nestedAssignment, [
      "not_applicable",
      "pending",
      "accepted",
    ]),
    ...ownerMessageEvidence(progress),
  };
}

export async function readOwnedAgentSnapshots(readSession, readMailbox) {
  // await_owner persists the question before returning the transcript result.
  const session = await readSession();
  const mailbox = session ? await readMailbox() : undefined;
  return { session, mailbox };
}

function correlatedToolResult(entries, toolName, matchesArgs) {
  const calls = entries.flatMap((entry, index) =>
    entry.type === "message" && entry.message?.role === "assistant"
      ? (entry.message.content ?? [])
          .filter((part) => part.type === "toolCall" && part.name === toolName)
          .map((call) => ({ call, index }))
      : [],
  );
  const selected = calls.findLast(({ call }) => matchesArgs(call.arguments));
  if (!selected) return { status: "not_observed" };
  const { call, index } = selected;
  if (
    typeof call.id !== "string" ||
    !call.id ||
    calls.some((candidate) => candidate !== selected && candidate.call.id === call.id)
  )
    return { status: "conflict" };
  const results = entries
    .slice(index + 1)
    .filter(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === "toolResult" &&
        entry.message.toolName === toolName &&
        entry.message.toolCallId === call.id,
    );
  if (!results.length) return { status: "pending" };
  if (results.length !== 1) return { status: "conflict" };
  return { result: results[0].message };
}

const pendingQuestion = "CHIEF_MANAGER_SMOKE_AGENT_PENDING";
const coreNotification =
  "SMOKE_CORE_OWNER_NOTIFICATION: I am starting the delegated Scout work and will continue this assignment.";

export function correlatedOwnerMessage(entries, toolName, requestId) {
  const { result, status } = correlatedToolResult(entries, toolName, (args) =>
    toolName === "await_owner"
      ? args?.question === pendingQuestion
      : toolName === "notify_owner" && args?.message === coreNotification,
  );
  if (!result) return { status };
  const recordedRequestId = result.details?.assignmentRequestId;
  if (
    (recordedRequestId !== undefined && recordedRequestId !== requestId) ||
    (result.isError === false && toolName === "await_owner" && recordedRequestId !== requestId)
  )
    return { status: "mismatch", reason: "assignment_request" };
  if (result.isError === true) {
    const content =
      typeof result.content === "string"
        ? result.content
        : Array.isArray(result.content)
          ? result.content
              .filter((block) => block?.type === "text")
              .map(({ text }) => text)
              .join("\n")
          : "";
    return {
      status: "rejected",
      rejectedTool: toolName,
      rejectionReason:
        content === "Managed assignment is already changing" ? "assignment_lock_busy" : "other",
    };
  }
  if (result.isError !== false) return { status: "mismatch", reason: "result_status" };
  const askId = result.details?.askId;
  if (toolName === "await_owner" && typeof askId !== "string")
    return { status: "mismatch", reason: "ask_id_missing" };
  return { status: "success", askId };
}

export function correlatedOwnedAgentQuestion(entries, identity, state, ask) {
  const observed = correlatedOwnerMessage(entries, "await_owner", identity.requestId);
  if (observed.status !== "success") return observed;
  const { askId } = observed;
  if (state?.pendingAskId !== askId || ask?.askId !== askId)
    return { status: "mismatch", reason: "ask_id_conflict" };
  if (ask?.version !== 5) return { status: "mismatch", reason: "ask_version" };
  if (
    ask?.requestId !== identity.requestId ||
    ask?.ownerSessionId !== identity.ownerSessionId ||
    ask?.piSessionId !== identity.piSessionId
  )
    return { status: "mismatch", reason: "ask_identity" };
  if (ask?.question !== pendingQuestion) return { status: "mismatch", reason: "ask_question" };
  if (
    ask?.runId !== state?.runId ||
    ask?.workspaceId !== state?.workspaceId ||
    ask?.agentLabel !== state?.agentLabel ||
    ask?.paneId !== state?.paneId
  )
    return { status: "mismatch", reason: "ask_context" };
  return { status: "success", askId };
}
