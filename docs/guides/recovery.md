# Recovery

[Documentation index](../README.md)

Recovery is identity-safe and conservative. Use the public state and returned
structured error before attempting another mutation.

## Find the right recovery path

| Symptom | First action |
| --- | --- |
| Flexible Lead works but cannot delegate | Check [definition discovery](#configuration-and-profile-errors). |
| Profile failed to load or refresh | Repair configuration; see [profile errors](#configuration-and-profile-errors). |
| Staff target rejected after a fork | Rediscover in the current session; see [Staff tools](../reference/staff.md). |
| Agent is blocked | [Resolve the owner question](#agent-is-blocked). |
| Agent is settling | [Wait for result delivery](#agent-is-settling). |
| Agent is unknown or lost | [Unknown](#agent-is-unknown) or [lost](#agent-is-lost) recovery. |
| Lead stopped or Manager disappeared | [Resume assigned work](project-orchestration.md#pause-and-resume) or [recover Manager](chief-supervision.md#recover-a-manager). |
| Startup failed | [Startup failure](#startup-failure). |

## Configuration and profile errors

If new Agent delegation is unavailable, inspect the definition error and
effective `agents` policy before retrying. `list_agents` validates the Agent
roster, not all Coordinator profiles. The Definitions UI is the full inventory.

For an eligible ordinary unbound Flexible Lead, invalid Agent references can
deny fresh delegation without discarding valid execution restrictions. An
unreadable optional profile at startup or branch restoration can leave the
saved native Pi tools available without applying the profile's additions or
exclusions. This is not a security sandbox: an unknown exclusion cannot be
enforced. Do not assume the same fallback for assigned or supervisory sessions.

Repair the selected definition and run `/lead-flexible` to reapply it.
A failed explicit refresh retains the previous valid policy. For active Manager
or Chief profiles, use their respective refresh commands after repair.
See the [exact resolution and failure contract](../reference/agent-definition-schema.md#coordinator-definitions).

## Health attention

Health attention is sent to the exact direct owner after fresh reconciliation
of mailbox and Herdr state. It is event-driven with a 30-second fallback scan,
and it is published only when the owner is idle. Read the exact condition and
the event's current `available_tools` before acting; the eventual action
rechecks identity, ownership, mailbox state, and lifecycle.

For stale attention, use this decision sequence:

1. Read the bounded evidence supplied with the first stale attention.
2. If that evidence is absent or insufficient, use one bounded diagnostic read:
   `read_agent_transcript` for persisted history or `inspect_agent` for live terminal/process
   state.
3. Keep waiting while evidence positively supports legitimate long-running work.
4. Use `steer_agent` to queue a cooperative correction when the current operation
   can safely finish first.
5. If the same stale episode repeats, treat the extra elapsed time as additional
   evidence. No qualifying execution boundary occurred, so steering queued
   during that episode has not taken effect. Do not repeat reads solely because
   of the reminder.
6. Keep waiting only while existing evidence still justifies the operation;
   otherwise use `interrupt_agent` to abandon it and continue the same assignment.
   Interrupt supersedes earlier undelivered steering.
7. Use `stop_agent` only when abandoning the assignment is intended.

Other persistent actionable conditions may repeat approximately `5m → 2m30s →
1m15s → 1m`; stale episodes repeat approximately every five minutes after the
first advisory at ten minutes, with 30-second scan granularity. Reminder state is process-local
and advisory, not durable mailbox state. Health attention is direct-owner-only;
do not poll, add a second delivery path, or keep a turn alive solely to wait.
Do not intervene solely because a stale threshold was reached.

The generic attention reasons are `result_error`, live runtime `blocked`, old
unacknowledged `handoff`, and physical `unknown`. Stale, lost, and delivered
`await_owner` conditions retain their dedicated message types. A retained
unacknowledged request must not be duplicated or resubmitted: timeout or lack
of acknowledgement does not prove non-delivery. `settling` alone does not
generate generic attention.

Durable notifications, terminal results, and exact persisted-receipt
reconciliation use the supported mailbox contract rather than executable-build
equality. They can settle across builds, including notifications during active
work. Live execution and control still require an exact build match. Unsupported
records remain preserved and are surfaced through existing recovery diagnostics;
a shared version does not establish compatibility with every historical build.

An Agent may remain `settling` after its result is delivered while accepted
`notify_owner` records await receipt in the owner's persisted session history.
Do not treat a successful Pi message submission as confirmation or close the
Agent; normal cleanup retries after the receipt is recorded.

## Agent is `blocked`

A blocked agent still has an active assignment.

If the agent is waiting for an owner answer, use `reply_agent` with its exact agent.

Otherwise inspect the reported external/runtime condition and resolve it using
only the currently listed actions. A live Herdr runtime reported as `blocked`
may generate health attention when no `await_owner` question exists. This is
different from a delegating parent whose public projection is `blocked` while
it waits for direct child work; parent waiting is not, by itself, evidence of
an externally blocked runtime. Do not delegate a new task to a blocked agent.

## Agent is `settling`

`settling` means assignment convergence is incomplete. Typical causes include:

- task handoff acknowledgement;
- result delivery;
- bounded result-persistence recovery;
- delegating-agent/agent completion gating;
- launch handoff;
- one-shot cleanup.

If owner-side revalidation or import of an explicitly forwarded result artifact
fails, the durable completion remains pending and undelivered; delivery retries
automatically and fails closed. While the state is `settling`, inspect the
current error in `list_agents` as `cleanup_error`. Restoring access to the same
artifact permits delivery. Do not substitute evidence or acknowledge success.
There is no permanent-loss classification, retry limit, timeout, or automatic
escalation for this condition.

Do not delegate another task yet.

If nothing independent remains, end the turn normally and let result/attention
delivery returns attention to the owner. Refresh with `list_agents` only when there is a reason to take
another control action.

If `list_agents` reports `result_error`, the agent's result could not be persisted
after bounded retries. The condition retains the run, request, owner, agent,
and failure category. Do not delegate over it: resolve the mailbox persistence
problem, then close the exact agent before delegating new work. The condition
marks retry as unsafe and exact-owner cleanup as safe. It may also produce
direct-owner `result_error` attention; use its stored recovery details and
`nextAction` rather than inventing a separate persistence recovery.

## Model execution failed

A terminal model execution failure is not a completed assignment. Managed Agents
report a failed result (`execution_error`) to their exact direct owner; partial
assistant text is not a successful result. When supplied by the failed assistant,
its cause and provider/model identity are included in a bounded, best-effort-redacted
message; redaction is not a confidentiality guarantee. A completed execution with no result
text is reported separately as `empty_result`. Cancellation remains distinct
from execution failure. These results do not by themselves close the assignment
or release its ownership; inspect the exact assignment, child work, and durable
result before deciding what to do next.

Assigned Lead failures are reported to the Manager through the existing project
message path. A failure received while the Manager is absent remains a project
message; when the exact current Manager returns idle, an unreceived execution
failure is actionable and can trigger a turn. Historical ordinary reports do
not trigger turns, and received messages are not replayed. A Lead with no
project assignment, or a Manager, reports to a currently verified Chief when
available. Chief's own Pi execution errors remain visible in its Pi session.

Failure reporting does not retry the model run, replay tools, stop child Agents,
or complete project work. Continue only the same exact authorized session or
assignment after inspecting whether prior tools or external actions may have
taken effect. Use the existing authorized coordination path to ask a live,
idle Lead to continue; use `resume_work` with a required fresh instruction for
a deliberately stopped assigned Lead. Its durable queue acceptance does not
confirm delivery. If recovery is unverified after queueing, inspect state before
resuming or resending. Do not start a second process or blindly repeat an
operation. Cancellation
does not automatically resume.

Reports to Chief require current exact Chief authority. When no Chief can be
verified, the failure remains inspectable in the originating Pi session; there
is no durable future-Chief role inbox. Conflicting or missing identity evidence
fails closed rather than selecting a likely recipient or session.

## Agent is `unknown`

`unknown` means the system cannot prove a safe control state from current exact
evidence.

Do not guess from pane IDs, process appearance, elapsed time, or stale metadata.

Physical `unknown` remains fail-closed: it has no mutation actions and receives
at most one generic attention event for an unresolved episode. Do not infer
loss, guess a pane or process, or use `await_owner` as a generic escalation path.
Refresh with `list_agents` and resolve the identity/lifecycle condition when new exact
evidence is available. If a cleanup or recovery error is present, inspect its
exact details.

### Continuing assigned work with an unresolved Agent

Keep three questions separate:

1. Is the Agent controllable under its exact identity and ownership?
2. Does current evidence establish, exclude within the supported observation
   boundary, or leave unresolved potentially competing execution?
3. Is the work still within the Lead's own execution scope, or does it belong
   to the unresolved Agent?

An unknown identity remains unmodifiable and does not by itself establish a
currently active competing writer. Use available current evidence for a
concrete decision and at most one bounded diagnostic read when needed; do not
repeat an unchanged identity investigation. A current Herdr inventory and
relevant pane process information can help assess competing execution, but
cannot establish ownership or prove that arbitrary background OS writers are
absent. If a potentially conflicting execution cannot be excluded, preserve
that scope and report the specific missing evidence or external action.
Continue only independently authorized work with no unresolved execution
conflict, and do not take over the unresolved Agent's assignment.

For example, if `agent-amber` becomes unknown after an interruption while its
Lead still has independent `agent-blue` work, the Lead preserves the amber
assignment and does not try to control or replace it. The Lead may assess
current competing execution once for a necessary decision, then continue
blue's authorized scope if evidence permits; the Manager coordinates through
the Lead rather than reconstructing amber's historical identity. An externally
stopped process is a reason to refresh current observations, not to close the
unknown Agent automatically.

## Agent is `lost`

`lost` means the expected physical execution is proven gone before a durable
terminal result resolved the assignment. The durable mailbox remains owned and
the assignment remains unresolved; loss is not completion or task failure. In
the narrow retained-pane case, the original pane may remain: Herdsman classifies
it as lost only when paired launch-time terminal/shell identity matches and
fresh, repeated Herdr observations prove the pane is the original settled shell
with no registered Agent or matching Pi session. A shell prompt or incomplete
process observation alone never proves loss. The owner attention identifies
this case, and `stop_agent` revalidates and closes that exact pane.
Only the direct owner may use `stop_agent` to abandon the lost generation. When
`stop_agent` is listed, use it before replacing it or continuing its saved
session.
If `stop_agent` is absent, resolve the condition blocking its stop preflight first.
Herdsman never redelegates or continues it automatically. Moved,
conflicting, or incomplete evidence is `unknown`, not `lost`, and remains
fail-closed.
After a verified clean Agent stop, the direct owner may explicitly continue the exact
saved session. A verified `/herdsman-stop` can also preserve a versioned receipt
in the owner's history for that explicit continuation. Stop never auto-restarts
work. Continuation starts a new generation and does not replay the abandoned
assignment; an idle restored Pi conversation alone remains `unknown` until its
managed execution identity or absence is proved. A clean stop without a safely
persisted receipt may still leave the session ineligible for continuation.

## Inactivity advisory

A `working` agent with an exact active assignment can become advisory `stale`
after ten minutes without qualifying execution progress. Model streaming,
turn/message boundaries, and tool execution start/end boundaries count;
streaming tool updates alone do not reset progress.

Possible list fields:

- `stale: true`
- `inactive_ms`
- `last_activity_at`

This is not proof that the agent is hung, dead, safe to terminate, or safe to
replace.

Do not close or interrupt solely because of inactivity. Use the decision sequence
above: a repeated unchanged episode adds evidence without proving a hang.

Proven lost work remains unresolved and may receive repeated direct-owner
attention until it is resolved or the exact owner closes it. Physical
disappearance is not completion.

## Startup failure

Fresh delegation and historical-session continuation startup is bounded.

When herdr returns a structured failure, Pi Herdsman preserves it. For a
structured Herdr startup timeout, it also attempts one bounded exact-pane
diagnostic snapshot within the startup budget. Empty or malformed startup
output likewise triggers a snapshot when no better structured error is
available.

A timeout does not establish that Pi exited or that an extension failed. Any
terminal diagnostic is evidence only; it does not establish ownership or make a
failed Agent safe to remove. If the diagnostic reports an extension conflict,
inspect the effective Pi package and extension configuration.

Failures report the known stage and identities when available.

Ownership-safe rollback removes only resources whose identity can be proved.
If ownership cannot be proved, cleanup intentionally fails closed and preserves
evidence.

Do not "fix" this by manually deleting guessed panes or mailboxes.

## `pane_not_ready`

A pane-readiness failure means the managed agent did not reach the required
safe startup boundary.

The normal response is to inspect the returned stage/diagnostic and the current
herdr environment. Do not add client-side polling or arbitrary sleeps as an
operator workaround.

Managed Herdr panes must be able to reach their interactive shell prompt
without requiring human input. Shell startup that waits for a question,
confirmation, first-run wizard, credential prompt, or similar interaction can
prevent agent startup.

Herdr sets `HERDR_ENV=1` in pane processes, so shell configuration can use that
marker to disable interactive startup behavior only inside Herdr.

For example, with Oh My Zsh, place this before sourcing Oh My Zsh:

```zsh
[[ ${HERDR_ENV:-} == 1 ]] && zstyle ':omz:update' mode disabled
```

Normal terminals keep their configured update behavior; Herdr panes skip
automatic Oh My Zsh update checks. Run `omz update` manually when desired.

If startup still fails, inspect the returned `pane_readiness` stage and bounded
pane diagnostic rather than adding arbitrary sleeps or automatically answering
terminal prompts.

## Cleanup or rollback failure

A `rollback_failure` can contain both:

- the primary launch/control failure;
- the cleanup failure.

Preserve both. The `nextAction` field may direct you to inspect cleanup evidence
before retrying.

A later attempt should not reuse a label or resource whose ownership is still
uncertain.

## Agent stop failure

`stop_agent` targets one exact directly owned live agent or a directly
owned generation proven `lost` by fresh absence evidence. Unknown presence
fails closed.

Stopping a delegating agent cascades through its owned agents first. If an
agent cannot be proved or stopped safely, the delegating agent remains rather
than being destructively guessed away.

For lead-only human emergency cleanup, `/herdsman-stop` operates on the proven
owned tree and reports discarded active work or durable pending results. It is
not the normal model orchestration interface.

A verified stop may preserve continuation evidence only when the exact accepted
request, session, and direct owner match and the receipt is on that owner's
active Pi branch. For a foreign owner, persistence requires owner shutdown,
quiescence/exclusion, and history revalidation; if that boundary cannot be
established, cleanup may succeed without continuation proof. Partial, unknown,
or conflicting provenance fails closed. The operation is not crash-atomic, so a
crash between cleanup and receipt persistence can leave no proof. A root
controller may access a recursively owned descendant only when complete durable
ancestry is proven, with matching active-branch acceptance or closure evidence
at every owner edge. This does not give a Manager supervising a Lead ownership
of the Lead's Agents. Do not infer nested continuation eligibility from
physical cleanup alone; unknown or partial ancestry remains ineligible.

## Historical session failure

For a completed result delivered directly to this controller on its current Pi
branch, `resume_agent` also accepts its semantic reference
(`result:<agent>#<index>`). Otherwise, use the exact saved session path or full
UUID; these exact selectors remain available for recovery and recursively owned
descendants. A semantic reference selects the producing session's current saved
history, not an earlier checkpoint.

The saved session header must contain a non-empty working directory. Session
continuation uses that saved cwd and does not accept a caller-supplied `cwd`.

The saved agent-definition name and logical label are restored from the managed
session identity. If the definition no longer exists, continuation fails instead
of guessing a replacement; a missing or malformed session identity also fails
closed. The definition must also be enabled and authorized for the current
controller, and its current effective configuration is used for the new agent
generation. Omitted model and thinking fields restore the saved session
settings; explicit definition fields override them. Continuation cannot
override or regenerate its saved label.

An exact session that is already represented by active or unresolved managed
work cannot be activated concurrently. The session-start exclusion applies to
the canonical session path, so an exact UUID and its exact path identify the
same target. Wait for the existing assignment to finish and clean up, or use
`stop_agent` to abandon its exact live Agent, then retry. Do not delegate another
task through an agent label.

## Native Pi restoration of a managed Agent

Pi's native session restore can reopen a managed Agent's transcript without
restoring its managed launch environment. Quarantine applies when Herdsman's
extension is loaded in a Herdr-hosted root Lead process. There, such a transcript
cannot run tools or assume an ordinary Lead role. Return to the original Lead
to reconcile the saved assignment; only its proven direct owner may use the
existing recovery and continuation controls. Transcript history and
working-tree changes are preserved, and the interrupted assignment is not
replayed automatically.

A process that is otherwise unmanaged (for example, one launched outside Herdr
without a valid managed-Agent environment) does not receive the root Lead
quarantine. If Pi is launched without Herdsman's extension, Herdsman cannot
enforce tool restrictions at all. Separately, when the extension detects an
invalid partial managed-Agent environment, its fail-closed hooks disable tools
and block tool calls even though normal role registration is skipped. Until
selective Herdr restoration is supported and verified, operators who need to
prevent Agent restoration before process launch can set Herdr's global
`resume_agents_on_restore = false` setting. This disables restoration globally,
not only for the affected Agent.

## Before retrying

Check:

1. exact error category;
2. operation;
3. agent identity;
4. known pane/session IDs;
5. startup stage when present;
6. primary cause;
7. cleanup cause;
8. `rollbackOccurred`;
9. `nextAction`;
10. current `list_agents`.

## See also

- [Errors](../reference/errors.md)
- [Agent states](../reference/agent-states.md)
- [Agents and identity](../concepts/agents.md)
