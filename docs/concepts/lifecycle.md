# Lifecycle

[Documentation index](../README.md)

The public lifecycle is assignment-centric. It deliberately does not mirror raw
herdr process states one-for-one.

## Assignment flow

A normal assignment moves conceptually through:

```text
accepted
  ↓
working
  ↓
agent completes without cancellation
  ↓
settling
  ↓ result delivered once
cleanup
  ↓
gone
```

If the expected execution is proven gone from coherent Herdr evidence before
a durable result resolves the assignment, the assignment projects as `lost`.
Usually the expected pane, Pi session, and run-scoped alias are all absent. In
the narrow retained-pane case, paired launch-time terminal/shell identity plus
repeated fresh Herdr observations can prove that the original pane remains as a
settled shell with no registered Agent or matching Pi session. A shell prompt
alone or incomplete process information does not establish loss. The mailbox
remains the durable owner of that generation until the direct owner explicitly
closes it; physical disappearance does not mean completion or task failure.
Moved, conflicting, or incomplete evidence remains `unknown`. A retained-pane
stop revalidates and closes that exact original pane.

The authoritative final result is correlated to the accepted assignment request
ID.

An Agent may send nonblocking material information to its exact owner with
`notify_owner`; this does not alter assignment completion eligibility. An
accepted notification remains in the mailbox until the owner's persisted
session history confirms receipt, and cleanup waits for that confirmation.

An aborted Pi execution is not successful assignment completion, even when the
conversation contains assistant text. The assignment remains active when an
accepted interrupt replacement continues the work; otherwise its terminal
result records cancellation as a failure.

## Clarification flow

An agent that requires an owner decision stays on the same assignment:

```text
working
  ↓ await_owner
blocked
  ↓ owner reply
working
  ↓ completion
settling
  ↓ result delivery
cleanup → gone
```

`reply_agent` is not a new assignment and does not create another final result.

## Public state is a safe-control projection

The public states are:

- `working`
- `blocked`
- `settling`
- `unknown`
- `lost`

See [Agent states](../reference/agent-states.md) for their exact control
meaning.

Raw herdr lifecycle alone is insufficient. Mailbox handoff, pending result
delivery, pending owner questions, and cleanup may make an agent unsafe to
control until convergence is complete.

## Asynchronous orchestration

When you delegate a task, the Agent runs independently in its own Pi session.
Your Lead remains available for conversation and other useful work. The
delegation is recorded before acceptance returns, so the owner can recover it
after a restart.

```text
delegate independent work
          ↓
 Agent runs      Lead remains available
          ↓                ↓
 result or attention resumes owner
          ↓
    integrate and reassess
```

The Agent owns execution of its delegated scope until the assignment resolves.
The owner retains control and responsibility for acceptance. When no useful
independent work remains, the owner's turn ends and normal event delivery
resumes it. That is why Herdsman does not need routine progress polling,
duplicate assignments or invented side work to keep a conversation active.

External dependencies, such as CI or a build, may still need monitoring by
the executor that owns the work.

### When work needs attention

Herdsman reconciles live and durable state and notifies the exact owner when
an assignment requires attention. An advisory does not automatically
authorize a control action. The owner evaluates available evidence before
steering, interrupting or stopping work.

For what to do when you see an advisory, read [Recovery](../guides/recovery.md).
For event timing, diagnostic limits and action eligibility, see
[Health attention](../reference/agent.md#health-attention) and
[Agent states](../reference/agent-states.md).

## Exactly-once assignment result

Each accepted task request maps to one final assignment result. Each managed
agent generation receives exactly one assignment; a completed agent is not
available for another task.

Result publication and cleanup are separate convergence steps. An agent may
therefore appear `settling` after its model has finished. Cleanup follows
exactly-once delivery for both completed and failed terminal results.

## Session continuation

When an Agent finishes or is safely stopped, its Pi conversation can remain
available for future work. Continuing it creates a new generation and a new
assignment using the saved conversation, cwd, definition identity and label.

Continuation does not automatically replay unfinished work, restore the old
Herdr tab or grant ownership to another session. A clean stop may preserve
the evidence needed for continuation, but successful cleanup alone does not
guarantee eligibility. The current definition and project authority still apply.

See [resume_agent](../reference/agent.md#resume_agent) for exact continuation
selectors, ownership, receipt and model-selection rules.

## Steering and interruption

`steer_agent` queues a cooperative change to the current assignment. It does not
create another result or cancel the current Pi operation. Pi delivers steering
after the current assistant turn and its tool calls reach the steering boundary.
Acceptance by Herdsman therefore does not mean the current operation has
observed the steering message.

`interrupt_agent` changes the same active assignment preemptively. It requests
cancellation of the current Pi operation, supersedes earlier steering that Pi
has not yet delivered, and supplies the replacement instruction that continues
the same assignment. The generation, active task
request, ownership, Pi session, and final-result obligation remain unchanged.

Neither action creates another assignment. `stop_agent` abandons the Agent's
unfinished assignment and managed generation. By contrast, `stop_lead` stops a
Manager-assigned Lead while preserving the project assignment, Pi session,
branch, and worktree.

Steering is at-least-once at the agent boundary: an agent can apply a steer
before its acknowledgement write is recorded. If that acknowledgement write
fails, retrying the same request may apply the steer again.

Steering is available only when the current Agent record advertises it.

## Delegating agent completion

Direct agent work is a completion gate for a delegating agent.

A delegating agent cannot publish its own final result while:

- a direct agent has ordinary active work; or
- a completed direct-agent result has not yet been delivered to the delegating agent.

This completion gate does not create a separate public delegating-agent state.
The delegating agent's own state projection remains authoritative.

## Restart and recovery

Atomic mailbox state allows exact managed agents to be reconstructed after a
controller restart. Live metadata can be rebuilt only when exact herdr and Pi
identity still match; this does not claim explicit power-loss durability.

Unknown evidence remains `unknown`; recovery never rebinds stale metadata to a
different agent generation.

## See also

- [Coordination](coordination.md) for supervision and ownership boundaries.
- [Agents and identity](agents.md)
- [Agent states](../reference/agent-states.md)
- [Recovery](../guides/recovery.md)
