# Agent states

[Documentation index](../README.md)

The public state is a safe-control projection built from live lifecycle and
durable assignment/convergence evidence. It is not a raw herdr lifecycle string.

| State      | Meaning                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `working`  | An assignment is active; `stale` remains an advisory field on this state.                                                                                    |
| `blocked`  | Active assignment waits for an owner answer or another condition.                                                                                            |
| `settling` | Assignment handoff, completion/result delivery, launch, direct-agent gate, or cleanup is converging.                                                         |
| `unknown`  | Exact safe control state cannot be proved, including an idle restored conversation with an unresolved active request.                                        |
| `lost`     | Physical execution is proven absent before a durable terminal result; the assignment remains unresolved, even if its verified original settled pane remains. |

## Assignment flow

```text
accepted → working → settling → result delivered → cleanup
             ↕
          blocked (owner answer)
```

Each accepted assignment has one correlated terminal result. A generation
cannot accept another assignment. Publishing a result, delivering it and
cleaning up are distinct; a completed model turn can still be settling.
A failed or cancelled assignment follows the terminal result path; aborted
assistant text is not successful completion. An accepted interrupt replacement
continues the same assignment.

An owner reply resolves the existing question and resumes the assignment,
not a new task. Nonblocking owner notifications do not resolve the assignment;
cleanup waits for confirmed receipt of accepted notifications.

After restart, an owning ancestor can finish cleanup of nested results
already delivered to their direct owners. It checks the saved owner sessions
without relaunching Agents or replaying results. Missing or conflicting
receipts, newer work or uncertain terminal identity block cleanup. The
affected labels remain occupied until cleanup succeeds.

A delegating Agent cannot publish a final result while ordinary direct-Agent
work or undelivered child results remain. Stopping cascades through verified
owned descendants first; unresolved identity prevents destructive guessing.

Restart recovery reconstructs exact owned generations from durable mailbox
records and current matching Herdr/Pi evidence. It does not claim explicit
power-loss durability. Unknown identity never authorizes rebinding an
assignment to another generation.

## `available_tools` is authoritative

A live agent record in `list_agents` includes an `available_tools` snapshot.
Use only tools currently listed there; do not infer control eligibility
from `state` alone. `steer_agent` means active work accepts cooperative steering,
`interrupt_agent` means a currently working Pi operation may be preempted,
superseding earlier undelivered steering with replacement direction,
`reply_agent` means a correlated pending `await_owner` is valid, and
`stop_agent` means exact direct ownership and the current applicable stop
preflight permit teardown. For a
Lead-owned parent, that preflight includes its owned descendant cascade.
`available_tools` never includes `delegate_agent`; an agent generation handles one assignment only. Every operation
revalidates identity, ownership, mailbox state, and lifecycle immediately before
mutation.

A delegating agent may be blocked while direct agent work is pending. That
projection alone does not prove the parent execution is live: an idle restored
parent may be offered `steer_agent` when its physical presence is live and the
parent assignment and direct-child wait are verified, but steering succeeds
only if that exact managed receiver acknowledges the request. The listing is
therefore an attempt eligibility snapshot, not proof of receiver readiness.
`interrupt_agent` still requires a currently working Pi operation. Stale or
inactive fields are advisory and do not automatically authorize or recommend
interrupt. Descendant visibility does not imply authority;
records outside the controller's direct ownership can have an empty action list.
Directly owned live records may expose the applicable live controls; directly
owned live or proven `lost` records may expose `stop_agent` when the applicable stop
preflight currently succeeds. They may also expose the read-only `read_agent_transcript`
action when a materialized persisted Pi session file exists. Unknown records and
non-direct descendants remain fail-closed with no actions.

## `blocked` and owner questions

An agent waiting on a valid `await_owner` reply projects as `blocked` after its ask
turn settles. Answer through the exact direct owner using `reply_agent` with the exact `agent` identity.

A delegating parent can also project as `blocked` while it waits for direct
children. This records the durable dependency, not proof that the parent process
is currently making progress. A directly owned live parent with verified child
work may advertise `steer_agent` while remaining `blocked`; only the managed
receiver's acknowledgement confirms acceptance. It does not advertise
`interrupt_agent` unless a Pi operation is working. Recovery attention for
`blocked` is reserved for a live Herdr runtime that reports `blocked` while an
active request exists and no `await_owner` question is pending.

## `settling`

Examples include an uncompleted task handoff, pending final result delivery,
direct-agent gating, terminal cleanup, result persistence recovery, and startup
or integration handoff. Do not assign another task to a settling agent.

If owner-side revalidation or import of an explicitly forwarded result artifact
fails, the durable completion remains pending and undelivered; delivery retries
automatically and fails closed. While the state is `settling`, `list_agents`
exposes the current error as `cleanup_error`. Restoring access to the same
artifact permits delivery. Do not substitute evidence or acknowledge success.
There is no permanent-loss classification, retry limit, timeout, or automatic
escalation for this condition.

`settling` alone is not timeout-worthy and does not generate generic health
attention. A durable `result_error` within settling may still produce direct
owner attention so the stored persistence recovery can be handled.
An idle Pi lifecycle with an active request is not evidence of a pending
completion or a live managed execution; it projects as `unknown` unless an
explicit handoff, completion, or recovery operation is pending. A restored Pi
conversation preserves history, not the identity or liveness of its former
managed execution.

## `unknown`

Unknown is intentional fail-closed behavior. Unreadable, oversized, malformed,
or validation-failing mailbox state is reported with a bounded diagnostic and an
empty `available_tools` list. Pane idleness, elapsed time, model metadata, missing activity and guessed or
historical session identity cannot substitute for exact current evidence.

When physical identity is ambiguous for an otherwise valid direct-owned record,
Herdsman may emit one generic `unknown` attention event for that unresolved
episode. It does not add mutation actions, prove loss, or broaden `await_owner`.
When exact physical evidence changes, re-evaluate the record from fresh state.

`lost` is different: a coherent Herdr inventory proves the expected execution
is gone. Usually the expected pane, session, and run-scoped alias are absent.
A narrow retained-pane case also qualifies when paired launch-time terminal and
shell identity matches, repeated fresh Herdr observations show the original pane
contains its settled shell, and no Agent or matching Pi session remains
registered. A shell prompt alone or incomplete process information never proves
loss. The direct owner may use `stop_agent` to abandon the unresolved generation
when the applicable stop preflight succeeds; for a retained pane, stop
revalidates and closes that exact pane. Lost attention may repeat for the direct
owner while the assignment remains unresolved.

### Independent work during unresolved identity

An unknown Agent is unmodifiable, but does not by itself establish active
competing execution. Three facts remain separate: exact control eligibility,
possible competing execution, and the ownership of the proposed work. A current
Herdr inventory and relevant pane process evidence may help assess conflicts;
they do not establish ownership or prove arbitrary OS background writers absent.
A decision may use one bounded diagnostic read when necessary, not repeated
unchanged investigations. If competing execution cannot be excluded, its scope
remains reserved. Independently authorized, nonconflicting work may continue;
the unresolved assignment cannot be taken over or replaced. External process
termination is grounds to refresh observations, not automatic closure.

## Result precedence and actions

A durable terminal result or `result_error` takes precedence over physical
absence and projects as `settling` while delivery or recovery converges. A
failed inventory never proves `lost`; relocated or conflicting evidence is
`unknown`.

| Record    | Direct-owner actions                                                                                                                                              |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live`    | `inspect_agent`, eligible `read_agent_transcript`, `steer_agent`, `interrupt_agent`, `reply_agent`, and `stop_agent` when the applicable stop preflight succeeds. |
| `lost`    | eligible `read_agent_transcript` and `stop_agent` when the applicable stop preflight succeeds.                                                                    |
| `unknown` | None.                                                                                                                                                             |

Owned descendants remain visible through proven durable ancestry but do not gain
direct control from that visibility.

## Inactivity fields

A qualifying `working` agent may also report `stale`, `inactive_ms`, and
`last_activity_at`. Qualifying progress includes model streaming and tool
execution boundaries (`tool_execution_start` and `tool_execution_end`), along
with the surrounding turn and message boundaries. Streaming tool updates alone
do not advance `last_activity_at`. This advisory does not change the state or
prove a hang. The first stale attention is eligible after ten minutes without qualifying
progress; unchanged stale episodes may repeat approximately every five minutes,
subject to the 30-second health scan. See [Health attention](agent.md#health-attention)
for other reminder intervals.
Healthy or legitimately long-running work does not require intervention.
`read_agent_transcript` provides persisted evidence; `inspect_agent` provides
live evidence. Stale alone does not justify interruption or stopping.
The stale episode is defined by its active request and last qualifying activity.
The scanner does not capture terminal output; inspection is explicit.

## Interrupt recovery

An unresolved interrupt is reported separately from the lifecycle state. It
can be waiting for acknowledgment (since publication), for the original Pi
operation to settle (since acceptance), or for the replacement run to start
(since settlement). Acceptance does not prove settlement, and submission of
the replacement does not prove it started.

A phase becomes overdue after 60 seconds. This is a reporting threshold,
not permission to abort again, stop, or restart. An overdue interrupt takes
precedence over ordinary inactivity for the same assignment. Durable results,
verified loss, and unresolved identity take precedence over interrupt recovery.
See [Health attention](agent.md#health-attention).

## See also

- [Lifecycle](agent-states.md#assignment-flow)
- [Recovery](../guides/recovery.md)
- [Agent tools](agent.md)
