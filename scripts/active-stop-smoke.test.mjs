import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./smoke-faux.mjs";

const marker = "ACTIVE_STOP_CONTINUED_12345678-abcd";
const label = "stop-123456abcdef";
const session = "/tmp/active stop/session.jsonl";
const task = `Work as the assigned Agent and remain active. Do not finish until continued. Remember ${marker}.`;
const user = (content) => ({ role: "user", content });
const response = (...messages) => decide("active-stop", { messages });
const firstText = (message) => message.content[0].text;

test("active-stop faux model delegates once and waits for a result from the exact continuation", () => {
  assert.equal(
    firstText(response(user("Reply exactly PI_HERDSMAN_ACTIVE_STOP_READY"))),
    "PI_HERDSMAN_ACTIVE_STOP_READY",
  );
  const start = user(`Delegate exactly one Agent with label ${label} to do this task: ${task}`);
  const delegated = response(start);
  const delegateCall = delegated.content[0];
  assert.equal(delegateCall.name, "delegate_agent");
  assert.deepEqual(delegateCall.arguments, { definition: "implementer", label, task });
  const accepted = { role: "toolResult", toolName: delegateCall.name, toolCallId: delegateCall.id };
  assert.equal(
    response(start, delegated, accepted, user("Each unresolved unit of work has one executor."))
      .stopReason,
    "stop",
  );

  const prompt = user(
    `Continue the exact Agent saved at ${session}. This task is a continuation, not the original assignment. Return ${marker} exactly.`,
  );
  const resumed = response(start, delegated, accepted, prompt);
  const resumeCall = resumed.content[0];
  assert.equal(resumeCall.name, "resume_agent");
  assert.equal(resumeCall.arguments.session, session);
  assert.notEqual(resumeCall.arguments.task, task);
  assert.equal(firstText(response(user(resumeCall.arguments.task))), marker);

  const continuation = { role: "toolResult", toolName: resumeCall.name, toolCallId: resumeCall.id };
  assert.notEqual(firstText(response(prompt, resumed, continuation)), marker);
  const delivered = user(
    `Agent result · agent=${label} · definition=implementer · status=completed\n\n${marker}\n\nDelegation status: settled`,
  );
  assert.equal(firstText(response(prompt, resumed, continuation, delivered)), marker);
});
