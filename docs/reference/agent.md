# Agent tools

[Documentation index](../README.md) · [Coordination](../concepts/coordination.md)

Managed-agent operations are exposed as distinct tools:

```text
list_agents
delegate_agent
resume_agent
steer_agent
interrupt_agent
reply_agent
stop_agent
inspect_agent
read_agent_transcript
read_evidence
attach_handoff
notify_owner
```

Each tool accepts only its operation's fields. Schemas require necessary fields
and reject unrelated properties; runtime authorization and fresh lifecycle
checks remain authoritative. These tools are registered for root controllers
and authorized delegating-agent controllers. Root fresh-delegation eligibility
follows the active role: Leads retain their existing policy, while Manager and
Chief are limited to their effective `agents` allowlist. Existing ownership
controls remain available for the root session's own Agents when fresh
delegation is disabled. `attach_handoff` is available only to managed Agents.

**On this page:** [Handoff](#attach_handoff) · [Delegate](#delegate_agent) · [Resume](#resume_agent) · [List](#list_agents) · [Health](#health-attention) · [Inspect](#inspect_agent) · [Transcript](#read_agent_transcript) · [Read evidence](#read_evidence) · [Files](#files) · [Steer](#steer_agent) · [Interrupt](#interrupt_agent) · [Notify](#notify_owner) · [Reply](#reply_agent) · [Stop](#stop_agent) · [Native Pi restoration](#native-pi-restoration) · [Results and errors](#result-delivery-and-errors)

## `attach_handoff`

```json
{
  "files": ["result:scout#21"]
}
```

A managed Agent can use `attach_handoff` to select exact semantic result refs
for its eventual completion to its direct owner. This is a non-blocking
completion selection, not a separate message or evidence-transfer channel; the
ordinary completion still carries the Agent's final text. Only verified
semantic result refs available on the current Pi branch are accepted, and
their artifacts are revalidated when the assignment settles. A successful
call replaces the prior selection; `files: []` clears it. A ref mentioned only
in completion text is not selected or made forwardable. The owner receives a
short inventory of successfully imported refs, not embedded artifact contents.

## `delegate_agent`

```json
{
  "definition": "implementer",
  "label": "approved-change",
  "task": "Implement the approved change",
  "files": ["result:reviewer#2"]
}
```

Call `delegate_agent` with `definition`, `task`, and optional `label` and `files`.
Choose the most focused eligible definition capable of completing the entire
bounded task. A general-purpose definition fits when broader capabilities are
needed or no focused definition suffices. Prefer a concise, task-specific `label`
without sensitive details; when omitted, Herdsman chooses a definition-based label.
The optional `label` must match `^[a-z][a-z0-9_-]{0,31}$` and sets the requested
logical agent label; an existing live-label collision fails.
The definition is resolved from the effective roster and delegating agent
controllers may use only their allowlisted definitions. Project definitions
still require trusted project approval. A fresh delegation starts a new Pi
session.

Fresh delegation runs in the calling controller's working directory unless
you supply `cwd`. The global
[`allowAgentCwdOverride` setting](configuration.md#schema-and-defaults) controls
whether root controllers advertise this optional field. The schema refreshes
before a new model run and at the end of each turn when the setting changes.
Nested Agent controllers do not accept `cwd`. Disabling the setting rejects
explicit `cwd` even before the schema is refreshed.

An explicit `cwd` must be a non-empty path without control characters and
resolve to an existing, accessible directory. Relative paths resolve against
the calling controller's working directory; aliases of that directory count
as the same directory. Only an ordinary Lead can select a different directory,
including a subdirectory. For a different directory, the definition still
comes from the caller's roster and cannot have a project or private-repository
source. Before creating a pane and again before starting Pi, Herdsman rechecks
the setting and target. It rejects a cross-directory target at or below a
checkout path recorded in local Manager assignment authority, even when the
assigned Lead is not running. If the assignment lacks a recorded checkout
path, Herdsman can also match its exact saved Pi session's directory when
Herdr confirms it is a linked checkout of the assigned repository. Herdsman
does not infer a checkout from a branch name or match assignments without
usable path or session evidence. It rejects the override if assignment
authority or a relevant checkout topology cannot be verified. This check
does not discover other writers or reserve the directory.

For a different directory, Pi starts with `--no-approve`: trust-gated project
resources are not loaded, but ordinary context files such as `AGENTS.md` can
still apply. This is not a sandbox or a guarantee of exclusive access. The
override changes the execution directory, not the owner or Herdr workspace.
Relative `files` paths still resolve against the calling controller's directory.
Successful fresh delegation reports the effective directory.
[`resume_agent`](#resume_agent) restores the saved directory and has no
`cwd` override. The fresh cross-directory launch's `--no-approve` flag is not
carried forward; Pi's normal project trust behavior applies on continuation.

Each accepted definition delegation creates one agent generation for one
assignment. The terminal result is delivered once and the agent is cleaned up.
The tool returns after the assignment is accepted, not when its work completes;
the eventual result arrives through Herdsman's normal result-delivery mechanism.
Root controllers do not expose or accept `retain`, including `retain: false`.
Project-wide requirements are controlled by the Manager.

Eligible managed-Agent controllers additionally accept optional boolean
`retain`, defaulting to `false`. Omitted or false means `files` apply only
to this handoff. With `retain: true`, supplied files become required evidence
in the Agent's local assignment for its own descendants only. Each accepted
managed-Agent task is automatically retained for its descendants, independently
of `retain`. Inherited assignment requirements cannot be removed or changed by a
managed Agent. Retention validates assignment authority and evidence and fails
explicitly rather than falling back to ordinary delegation; if retention is
persisted but delivery fails, the result reports that partial outcome.

### Task-scoped model and thinking

When [Agent model overrides](configuration.md#agent-model-overrides) are
enabled, any controller already authorized to delegate can include `model`,
`thinking`, or both on a fresh `delegate_agent` request. The fields are
omitted from the tool schema when disabled and rejected if supplied. The
schema updates on subsequent model turns without `/reload`.

| Request         | Model                         | Thinking                                                                               |
| --------------- | ----------------------------- | -------------------------------------------------------------------------------------- |
| Neither         | Definition or inherited model | Definition or inherited level                                                          |
| `model` only    | Requested model               | Pi chooses for that model; the definition and inherited thinking levels are not passed |
| `thinking` only | Definition or inherited model | Requested level                                                                        |
| Both            | Requested model               | Requested level                                                                        |

If supplying `model`, use an exact `provider/model` ID from the current
[`list_agents` catalog](#list_agents). An explicit thinking level must be
supported by the effective model. A thinking-only request does not require
that model to be in the override catalog, but fails if the model cannot be
resolved unambiguously. If the definition's model is ambiguous, use an exact
permitted `provider/model` ID. Herdsman checks the opt-in and any requested
model again before launching the child.

The delegation result reports explicitly requested choices, not confirmation
of the Agent's runtime settings. Use the Agent's reported model and thinking
once its runtime metadata is available. Overrides do not change definitions
or grant additional delegation authority.

## Managed-agent bootstrap extension contract

Extensions that are already loaded in both the delegating controller and a
child may participate in fresh initialization through Pi's event bus channel
`pi-herdsman:managed-agent-bootstrap`. The protocol version is `1`. This is
available only for fresh `delegate_agent`; continuation never prepares,
initializes, or commits bootstrap participants.

During synchronous `prepare` event dispatch, listeners may synchronously call
`register(id, prepare)`. IDs must be unique within a spawn and match
`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`. Herdsman then sequentially awaits each
registered callback. Return `undefined` to opt out, or return an opaque string
payload and optional parent-side commit callback. A participant that needs the
child's native Pi session ID may call `reserveChildSessionId()` during
preparation:

```ts
pi.events.on("pi-herdsman:managed-agent-bootstrap", (value) => {
  const event = value as any;
  if (event.protocol !== 1 || event.phase !== "prepare") return;
  event.register("example/session-aware", async () => {
    const childSessionId = event.reserveChildSessionId();
    return {
      payload: JSON.stringify({ childSessionId }),
      commit: async () => {
        // Optional parent-side finalization after child readiness.
      },
    };
  });
});
```

The reservation is generated by Herdsman, is valid only during preparation,
and all participants in that delegation receive the same ID. It applies only
to a fresh child; continuation does not prepare, reserve, initialize, or commit
bootstrap participants. A reservation is used only if at least one participant
returns payload data. Herdsman transports opaque data without interpreting
extension-owned semantics. Preparation must be safe to abandon if launch fails;
durable parent-side finalization belongs in the optional commit callback.

Each prepared participant must implement a matching child `initialize`
listener and validate its own payload. Exactly one matching child extension
must synchronously call `accept(initialize)` during event dispatch. Herdsman
invokes and awaits initializers sequentially after all Pi `session_start`
handlers have completed, but before publishing managed state or readiness.
Bootstrap storage is transient and removed before readiness. The participant
owns payload serialization, compatibility, and interpretation. The aggregate
bootstrap sidecar is limited to 64 KiB.

A missing or duplicate initializer, a rejected or throwing initializer, a
build/identity mismatch, invalid participant data, or an oversized payload
fails startup. No task is delivered and the existing startup rollback applies.
After normal child readiness and identity/integration validation, Herdsman
awaits parent commit callbacks before it delivers the first assignment. With no
participant data, delegation follows its ordinary startup path.

The child publishes a transient startup outcome only after initialization and
request observation are complete. The parent requires a matching ready outcome
and valid state before submitting an assignment; the assignment still requires
its own acknowledgement. Startup outcomes do not establish continuing
liveness.

## `resume_agent`

```json
{
  "session": "<result:<agent>#<index>, exact .jsonl path, or full UUID>",
  "task": "Continue the investigation"
}
```

Call `resume_agent` with `session`, `task`, and optional `files`. It does
not accept task-scoped `model` or `thinking` overrides. The session selector
accepts a semantic result reference, exact saved session path, or full UUID.
A semantic reference resolves only a completed result directly owned by
the caller on its active Pi branch; readable or forwarded result evidence does
not grant continuation authority. It selects the saved session that produced
that result, not an earlier checkpoint. Exact paths and UUIDs remain available
for recovery, including clean stops without a completed result. The resolved
saved session supplies its cwd, definition identity, and historical Pi context.
Continuation always creates a new agent generation for
one assignment with a live label; it never assigns work to an existing agent.
The cwd comes from the saved session. The saved definition is resolved again
from current configuration and must currently be enabled and authorized; its
current effective configuration is used for the new generation. As with fresh
delegation, each omitted effective model or thinking field inherits from the
immediate controller, and each explicit field takes precedence.
After normal mailbox cleanup, scoped historical continuation is allowed only
when the saved assignment's persisted terminal provenance matches its accepted
evidence, or a verified clean close/stop receipt matches the accepted request,
exact session, and direct owner on the active Pi branch, and the current project
assignment still authorizes the work. A clean stop can preserve a versioned
receipt in the owner's history for a later explicit continuation; stop never
automatically restarts unfinished work. Missing acceptance, partial/unknown
closure, conflicting provenance, or unavailable current project authorization
fails closed. Receipt persistence for a foreign owner requires shutdown,
quiescence/exclusion, and history revalidation, and may be unavailable even
when cleanup succeeds. Persistence is not crash-atomic. A root controller may
access a recursively owned descendant only when complete durable ancestry is
proven, with matching active-branch acceptance or closure evidence at every
owner edge. This does not give a Manager supervising a Lead ownership of the
Lead's Agents; physical cleanup alone does not prove nested continuation
eligibility.
Concurrent or otherwise conflicting managed representations of the exact
session fail closed. The controller's own active Pi session cannot be continued
to itself.

When `contextRetirement` is enabled, `resume_agent` is rejected for a retired
managed-agent session; delegate a fresh agent and pass the previous
handoff/result and relevant files instead. Retired results explicitly instruct
the controller to delegate a fresh agent when follow-up work remains, before
the result text. The model-facing result omits the historical session selector
when retirement is confirmed or cannot be verified. When retirement is
verified as disabled or the session is not retired, a suitable semantic result
reference is the preferred selector; otherwise the exact session UUID remains
available. Structured result details continue to retain full session
provenance.

Fresh delegate assignments receive an automatically chosen logical label when
no label is supplied. The saved session's logical label is inherited exactly
for the continued generation; if that label is occupied, continuation fails
with `agent_label_exists`.

Successful delegate and continue results preserve their respective action
names. They include `agent`, `definition`, request, session, and startup
evidence where available. All return after atomic
recording for controller restart recovery, not completion. A terminal result
makes the exact session identity
prominent for a later `resume_agent` call.

## `list_agents`

`list_agents` request:

```json
{}
```

No selectors or other fields are accepted. A successful result includes the
effective `agent_definitions` roster and visible agent records.

When Agent model overrides are enabled, the result also includes
`agent_models`: entries with the exact `model` ID and its supported `thinking`
levels. The catalog lists permitted choices available to the controller; it
does not guarantee that each model is available under every child's
[extension policy](agent-definition-schema.md#fields).
An eligible delegator receives an advisory catalog when overrides first become
available in its session. Disabling overrides hides the catalog; re-enabling them
restores the same snapshot even if settings or Pi scope have changed. Use
`list_agents` for current choices. Launch checks remain authoritative.

`agent_definitions` is an enabled-only runtime capability summary, not a
configuration-management interface. Each entry identifies the effective
definition by exact name and exposes its effective description, configured
ordinary-tool policy, explicit skills and native-skill-discovery status, and
permitted direct child names only when delegation is supported. It omits
disabled definitions, reserved role profiles, definitions with unavailable
required children, and configuration-only details such as source paths,
extension configuration and raw policy switches.
Each entry includes configured `model` and `thinking` launch preferences when
set, even with overrides disabled. Each omitted field independently inherits
the immediate controller's current value from `execution_inheritance` beside
the roster (`null` means unavailable). Explicit `thinking: false` appears as
`off`, not inheritance. These are preferences, not observed Agent settings:
Pi resolves model selectors and may clamp thinking at launch.

Configured tool policy does not establish which tools are installed or
callable. Explicit skills are separate from Pi native skill discovery.

Each valid durable generation in the controller's proven ownership projection
remains visible, including physically unresolved `unknown` and proven `lost`
records.

The definition summary's configured ordinary-tool policy is not the live
Agent's `available_tools` snapshot below. That field reports currently
eligible callable coordination tools for the active record.

Each actionable live agent record includes:

| Field                                                           | Meaning                                                                                                                                                                                                         |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                                                         | Exact live logical agent identity to pass to the applicable `inspect_agent`, `read_agent_transcript`, `steer_agent`, `interrupt_agent`, `reply_agent`, or `stop_agent` tool. It is not a continuation identity. |
| `state`                                                         | Safe lifecycle state for observability.                                                                                                                                                                         |
| `available_tools`                                               | Snapshot of currently eligible callable tools, using their exact names.                                                                                                                                         |
| `workspace_id`, `pane_id`, `tab_id`, `tab_label`                | Herdr identity evidence.                                                                                                                                                                                        |
| `cwd`, `pi_session_id`, `pi_session_path`                       | Agent location and Pi session evidence.                                                                                                                                                                         |
| `owner_session_id`                                              | Exact direct owner Pi session.                                                                                                                                                                                  |
| `model`, `thinking`                                             | Last reported Pi runtime model ID and thinking level, each optional.                                                                                                                                            |
| `agent_definition`                                              | Effective definition name.                                                                                                                                                                                      |
| `active_request_id`, `last_activity_at`, `stale`, `inactive_ms` | Assignment and advisory activity evidence.                                                                                                                                                                      |
| `parent_label`                                                  | Durable parent assignment when the parent is visible.                                                                                                                                                           |
| `cleanup_error`, `result_error`, `diagnostic`, `tokens`         | Bounded recovery and presentation evidence when present.                                                                                                                                                        |

`model` and `thinking` describe the last settings Pi reported for a verified
live Agent, not its configured defaults or requested overrides. Each field
is omitted when its observation is unavailable, which can occur during
startup or recovery. Reporting does not depend on whether Agent model overrides
are enabled; `agent_models` is the separate catalog of permitted choices.

`available_tools` is authoritative model guidance for the current snapshot.
Do not infer eligibility from `state`.
`stop_agent` is listed only when the current snapshot passes the applicable stop
preflight. For a delegating agent owned by any controller, that preflight
covers the complete owned descendant cascade at every depth because closing the
parent closes that cascade child-first. Invocation always reacquires current evidence and revalidates
identity, ownership, mailbox state, durable results, and lifecycle before
mutation. Active work may list `steer_agent`; a valid correlated pending
`await_owner` may list `reply_agent`. A currently working agent may list
`interrupt_agent`; a delegating agent blocked while waiting on children may
still list `steer_agent` but not `interrupt_agent`.
Neither control is available while an interrupt is unresolved. Inspection
and stop remain subject to their usual eligibility checks.
`available_tools` never lists `delegate_agent` or `resume_agent`: these are
controller tools, not controls on an already-live agent. An agent cannot
receive a second assignment. Directly owned live agents may expose the
applicable live controls; directly owned live or proven `lost` records expose
`read_agent_transcript` when their materialized persisted Pi session file exists. Directly
owned live or proven `lost` records may expose `stop_agent` when the applicable stop
preflight currently succeeds. Unknown records and non-direct descendants expose
no mutation actions. Every operation rechecks identity, ownership, mailbox
state, and lifecycle immediately before mutation.
The public record does not expose `steerable`.

The session-start instructions include the same scoped `agent_definitions`
capability projection as `list_agents`; it is a stable startup snapshot.
The inheritance values following it reflect the controller's current Pi
settings on each turn without rediscovering definitions.
`list_agents` refreshes definition discovery and live agent records after
configuration changes. Neither is a complete configuration view: inspect
bundled, trusted project, and global Markdown layers to identify contributing
files and resolve effective configuration. Use frontmatter `name` as the
definition identity, never a filename. Disabled definitions, definitions with
unavailable required children, and reserved role profiles require direct
configuration inspection.

Root controllers see enabled definitions available under their current
delegation policy and agents whose durable ownership chain resolves to their
exact Pi session. Manager/Chief definition discovery is filtered by the
effective `agents` allowlist. Delegating agents see only
allowed enabled definitions, projected as leaf or delegating according to
their children's depth, and their direct agents; an agent that has reached
`maxAgentDepth` sees no definitions. A root controller's `list_agents` nests
deeper ownership chains under their owners; only a record whose parent is not
visible is listed as unmatched ancestry. Live records are
separate from definition availability: an already-active Agent may still appear
after its definition is disabled, with its current ownership, lifecycle,
available actions, and recovery evidence. Unrooted, ambiguous, or cyclic
durable ancestry is not attributed to the current controller. Unknown mailbox
diagnostics remain non-actionable.

## Health attention

Health reconciliation is event-driven with a 30-second fallback scan. Status
can show current advisories while the owner is busy. Model-facing attention
goes only to the exact direct owner while idle, after the condition is checked
again. Resolved advisories are not queued for later delivery. The
`available_tools` included in an attention event is an advisory snapshot of
current authority; every later
`steer_agent`, `interrupt_agent`, `reply_agent`, or `stop_agent` call revalidates identity, ownership,
mailbox state, and lifecycle.

When several attention conditions are due in one scan, Herdsman submits their
original, independently identifiable messages together, with one triggering
message to wake the idle owner. Collection is limited by the existing
recipient fan-in message and byte budgets; overflow remains eligible for a
later scan. This scan-local budget is separate from the subsequent startup
fan-in budget. Submission is best-effort and does not prove that the owner
received or acted on a message.

Persistent actionable attention may repeat while the same condition remains
unresolved. Reminder timing is process-local and advisory, not a mailbox API;
restarting may cause an unresolved condition to be reminded again. The normal
cadence for other repeatable conditions is approximately `5m → 2m30s → 1m15s → 1m`.
The first stale advisory remains eligible after ten minutes without qualifying
execution progress; unchanged stale episodes repeat approximately every five
minutes, subject to 30-second scan granularity.

Stale messages include assignment and activity metadata, not terminal captures.

Generic attention reasons are:

- `result_error`: a terminal result could not be durably persisted after bounded
  retries. The condition retains the run, request, owner, Agent and failure
  category, marks retry unsafe and exact-owner cleanup safe. The stored recovery
  details and `nextAction` identify the persistence problem and cleanup path.
  The exact owner resolves persistence and closes the affected Agent before
  delegating new work;
- `blocked`: the live Herdr runtime is blocked without a pending `await_owner`
  question;
- `handoff`: an old durable request remains unacknowledged; do not duplicate or
  resubmit it because non-acknowledgement does not prove non-delivery;
- `unknown`: physical identity is ambiguous and remains fail-closed, with no
  mutation actions and at most one attention event per episode.

Stale and lost assignments, and delivered `await_owner` questions, retain their
dedicated message types. Stale attention is advisory and does not by itself
justify intervention. `settling` alone does not generate generic attention.
The public `blocked` projection can also mean that a delegating parent is
waiting for direct children; that progress-capable parent state is distinct
from a live Herdr runtime reporting `blocked`.

Initial attention eligibility is: stale after ten minutes without qualifying
progress; interrupt recovery after 60 seconds in the current pending phase
(see [Interrupt recovery](agent-states.md#interrupt-recovery)); lost,
`result_error`, live runtime `blocked`, and physical `unknown`
immediately; an old retained handoff after ten minutes; and a delivered
`await_owner` reminder approximately five minutes after health reconciliation
first observes that the original ask was successfully delivered. The reminder
path never duplicates first ask delivery. Unknown is the exception to repeated
attention: it is one notification per unresolved physical-identity episode.

If diagnosis would change your decision, use an available diagnostic tool:
read_agent_transcript for persisted conversation and tool history, or
inspect_agent for live terminal and process evidence. Do not repeat a read
solely because the same advisory recurs. A queued steer does not preempt
current work. Use interrupt_agent only when the current operation must be
abandoned and the assignment should continue; use stop_agent only when
abandoning the assignment is intended. Staleness alone warrants neither.

## `inspect_agent`

```json
{ "agent": "implementer-1" }
```

`inspect_agent` accepts only the exact live agent label. It is available
only to that agent's direct owner, and only when the agent is a current,
unambiguous managed identity. The result is read-only live terminal/process
evidence only: it contains the exact session/pane identity, Herdr's up to 80
recent-unwrapped terminal lines, and advisory foreground process evidence when
available. Herdsman applies a local 16 KiB byte cap to the captured terminal
output. The public `recent_output_truncated` boolean is true only when that
local byte cap truncates the output and false otherwise; process evidence has
separate bounds. The result does not expose persisted Pi session-message
history. Its model-facing text includes the agent, session, pane, useful
foreground commands, and recent activity; raw process and recent-output
evidence remains in the structured result details.
The identity is checked again after capture; if the pane or Pi session was
replaced, inspection fails closed. Inspection does not change agent state,
mailbox records, lifecycle, or available controls.

## `read_agent_transcript`

```json
{ "agent": "implementer-1" }
```

`read_agent_transcript` accepts only the exact agent label. It is available only to
the exact direct owner when `available_tools` includes `read_agent_transcript`.
It reads the exact persisted Pi session through Pi's native compaction-aware
session context and returns user text, visible assistant text, tool calls,
textual tool results, and persisted compaction/branch summaries. It does not
expose raw assistant reasoning, system messages, extension custom entries or
messages, model/provider metadata, images, or live terminal/process state.

Pi can assign a session ID and future session path before creating the JSONL
file. During that brief interval `read_agent_transcript` is not listed in
`available_tools`; this is normal startup behavior. A materialized session
file must be non-empty before `read_agent_transcript` is advertised. Output is tail-bounded
to 16 KiB. Individual textual tool results larger than 4 KiB preserve their
beginning and end and replace their middle with an omission marker. The
`transcript_truncated` field is true when an individual tool result or the final
transcript was bounded. A finalized assistant tool call is
persisted before the tool starts, so a currently executing tool may appear
without a corresponding tool result. That absence does not itself prove that
the tool is still running. `inspect_agent` remains the live terminal/process
observation path. Transcript is read-only and does not change agent state.

## `read_evidence`

```json
{
  "ref": "evidence:accepted-plan#1",
  "offset": 1,
  "limit": 200,
  "byteOffset": 0
}
```

`read_evidence` is available to managed Agents and root controllers. It reads
exact accepted assignment evidence and completed results published to the
requester's verified ownership tree. An active verified Manager can also read
published results rooted in its current project assignments and retained
evidence accepted by those assignments, including verified nested-Agent
evidence. A reference itself grants no authorization, and access does not
expand Agent ownership or project authority. Cross-root delivery still requires
an explicit `files` transfer. `ref` is required. `offset` is
an optional 1-based line number (default `1`), `limit` is an optional positive
line count (default `200`, maximum `200`), and `byteOffset` is an optional
non-negative byte offset within the selected line (default `0`), for resuming a
long line. The result contains `content` and, when more content remains,
`nextOffset` and `nextByteOffset`; pass those values back as `offset` and
`byteOffset` to continue. Pages are capped at 16 KiB and 200 lines. Long-line
continuation offsets preserve UTF-8 boundaries. Unavailable, stale, foreign,
ambiguous, or invalid references fail closed with a generic error that does
not disclose storage paths.

## `files`

`files` is valid on `delegate_agent`, `resume_agent`, `steer_agent`,
`interrupt_agent`, and `reply_agent`; it is not valid on `list_agents`,
`stop_agent`, `inspect_agent`, or `read_agent_transcript`. It accepts
ordinary paths,
reusable direct-agent refs such as `result:researcher#1`, and canonical
`result:<request-id>` refs already supplied as evidence. Semantic refs use the
exact direct-agent label and index shown in a completion and resolve against the
calling Pi session's current branch before ordinary file preparation; see
[Result handoff](evidence.md).
Ordinary paths are resolved from the controller cwd, checked as readable regular
files, and canonicalized with `realpath`. Path inputs that fit the exact message
limit are embedded; only operations that permit reference delivery may retain
oversized ordinary paths as canonical references. Fresh `delegate_agent`
assignments require current attachments to fit the complete inline-content
limits; oversized attachments are rejected, never replaced with path-only
references. Semantic direct refs resolve against the current branch and remain
reusable in the receiving branch through a hidden binding; canonical
`result:<request-id>` refs remain logical result references when explicitly
supplied as evidence. `files` remains a `string[]` for all three forms.

`files` remains explicit per-message evidence; arbitrary caller conversation
and attachments are not inherited. A managed Agent automatically inherits its
parent Agent's accepted task as context, with older authorized assignments
available by semantic evidence reference. Its own task remains operative and
inherited context grants no additional authority. This applies to ordinary
Lead-owned Agent trees as well as managed projects. A fresh managed Agent in a
verified project assignment also receives that assignment's required evidence.
That received set is fixed for the accepted assignment: later parent changes do
not silently rewrite it. For an eligible managed Agent,
`delegate_agent` with `retain: true` adds only local requirements for its
descendants; inherited evidence remains owned by its source assignment.
`resume_agent` resumes the
exact saved managed-agent Pi history and its verified assignment evidence. It
retains the new task for descendants while preserving earlier task snapshots as
historical evidence.
Files supplied explicitly on a `resume_agent` call are a separate handoff for
that message; they do not become required evidence for the continued
assignment.
The Manager's project-assignment **Required evidence** menu is limited to
project-owned requirements; it does not remove an Agent's local additions.
Assigned Leads have no project-evidence retention or removal capability. Managed Agents likewise have no separate
model-facing evidence-removal tool or UI; local-addition removal remains an
internal capability.

Startup uses Herdsman's default timeout budget; it is unrelated to managed-agent
Pi shell execution. Direct calls from a managed agent to the Pi built-in
`bash` or `powershell` tool receive a default 600-second timeout when the call
omits `timeout`; an explicit timeout is kept unchanged. Current message limits
are governed by the Herdsman config file and its defaults, plus the fixed
mailbox protocol ceiling. Managed mailbox records use protocol V5 in the
`mailboxes-v5` namespace, and control requests use the marker prefix
`__PI_HERDSMAN_AGENT_V5__:`.

Do not attach or mention agent instruction files such as `AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, or equivalents merely because they exist. Rely on normal project or
runtime discovery. Attach one only when the task requires inspecting,
modifying, comparing, or transmitting it, the user requests it, or its required
instructions would not otherwise reach the target. Attach a required `SKILL.md`
only when the task needs it and the selected definition does not already provide
that skill. Ordinary relevant source, documentation, configuration, and
evidence files remain attachable.

## `steer_agent`

```json
{
  "agent": "implementer-1",
  "message": "Also update the focused regression.",
  "files": ["review.md", "result:reviewer#1"]
}
```

Call `steer_agent` only when `available_tools` lists it. Steering changes the
current assignment and does not create another final result.

`steer_agent` changes the current assignment without cancelling the current Pi
operation. While Pi is executing a model or tool operation, steering may remain
queued until that operation reaches a safe boundary. Steering cannot stop a
wedged tool.

Steering is at-least-once at the Agent boundary: an Agent may apply a steer
before its acknowledgement is recorded; retry can apply it again. Acceptance
does not mean the current operation has observed the instruction.

## `interrupt_agent`

```json
{
  "agent": "implementer-1",
  "message": "Stop the hanging command and continue with a different approach."
}
```

`interrupt_agent` accepts the exact live `agent` and a required non-empty
`message`, and optional `files`. It is available only to the exact direct owner
while the agent has a currently working Pi operation.

Interrupt is preemptive: it requests Pi cancellation of the current operation,
superseding earlier steering Pi has not yet delivered. An accepted
acknowledgment confirms that the Agent recorded the request, not that the
original operation settled or the replacement started. After settlement, the
Agent submits the replacement at most once to continue the same assignment
in the same generation. It confirms continuation only when a new Pi run
starts with that replacement. A durable final result takes precedence over
the pending interrupt. Previous Pi-queued steering/follow-up input is
removed from execution by Pi's native abort behavior and is not retained in the
child editor.

Cancellation uses Pi's native abort mechanism. Non-cooperative third-party
tools may not stop immediately. An acknowledgment timeout leaves delivery
indeterminate; do not resend the request. If the exact direct owner chooses
to abandon the assignment, `stop_agent` still requires the usual result and
descendant preflight. After verified teardown, an eligible [resume](#resume_agent)
starts a new bounded assignment; restoration or resume does not replay the
pending replacement.

## `notify_owner`

`notify_owner` sends material information to a managed Agent's exact direct
owner without blocking the assignment or requiring a reply.

### Availability and request

Every valid managed Agent receives the tool, including leaf Agents and
Agents with active child work. It is available through direct Pi tool dispatch.

```json
{
  "message": "The upstream API changed; I am adapting the implementation.",
  "files": ["findings.md"]
}
```

`message` must contain non-whitespace text. Optional `files` use the same
strict UTF-8 and result-binding rules as managed-Agent handoffs. File content
is resolved and snapshotted before the notification is accepted.

### Acceptance and delivery

Acceptance requires a valid active assignment that is not settling. Herdsman
atomically stores the notification in the Agent mailbox before reporting
success. At most eight undelivered notifications may be outstanding for one
Agent; a rejected call does not remove previously accepted records.

The notification goes only to the exact direct owner. Pi's persisted owner
session history confirms receipt. A successful message submission is not
confirmation; unresolved records remain durable and are reconciled after
restart. Because Pi message submission is asynchronous, recovery may replay a
notification if interruption occurred before its receipt became visible.
Delivery is therefore recoverable and may be at-least-once, not exactly-once.
Accepted notifications can be delivered and reconciled while the Agent is still
working, including after the owner restarts on a different build, when both
implementations support the same mailbox contract. This does not relax exact-
build requirements for live execution or control. A shared mailbox version does
not guarantee compatibility with every historical implementation; unsupported
records are preserved and reported rather than discarded.

Notifications do not set `pendingAskId`, block completion, or create a reply
obligation. The owner may use `steer_agent` when that operation is eligible.
Ordinary Agent cleanup waits until accepted notifications have confirmed
receipts. Explicit `stop_agent` retains its intentional abandonment behavior.

### Choosing the owner tool

Use `notify_owner` when your direct owner needs material information but you
can continue working. Use `await_owner` only when your assignment cannot
proceed without the owner's answer. After an accepted `await_owner` call, end
your turn; Herdsman retains the blocked assignment until the owner replies.

See [`await_owner`](#await_owner) for the blocking, correlated request
contract and [`steer_agent`](#steer_agent).

## `await_owner`

`await_owner` is mandatory managed agent infrastructure for necessary input
from the direct owner that is required to continue the current assignment.
This may be an unresolved decision, authorization, or specific information the
owner must supply. It can also be a specific future readiness signal when the
owner is the designated coordination point for providing it; the single pending
question remains open until the owner can provide that signal.

Agents should complete independently safe work first and must not use
`await_owner` for progress polling or repeat a pending request without materially
new evidence. It is not a generic messaging channel, arbitrary external wait,
or event-subscription API.

### Availability

Every valid managed agent receives the `await_owner` tool at launch.

Normal definition `tools`, `excludeTools`, and `noTools` policy cannot remove
this infrastructure capability.

### Request

```json
{
  "question": "Should I use option A or option B?",
  "files": ["options.md", "result:researcher#1"]
}
```

`question` must contain non-whitespace text describing the required owner
input. When that input depends on a future condition, ask for the specific
readiness information rather than requesting an immediate acknowledgment.
`files` supplies supporting evidence using the same rules as `agent`: ordinary
paths, exact reusable direct-agent refs such as `result:researcher#1`, and
canonical `result:<request-id>` refs already supplied as evidence are accepted.
Explicit attachments must be supported UTF-8 text fully embedded within the
applicable per-file and complete-message budgets. Otherwise the request is
rejected with a diagnostic; rejected files are not sent as path-only
references. A direct-result ref is
resolved against the calling managed agent's current Pi branch and remains
reusable by the owner through a hidden binding. Relative paths use the agent's
working directory. This does not weaken the sole-final-tool-call rule.

### Turn rule

`await_owner` must be:

- the agent's only tool call in the turn;
- the final tool call of the turn.

Wait for the direct owner's reply only after the tool confirms the question
was sent. If rejected, address the error or report a non-empty blocker.

A call made alongside another tool call is rejected.

### Eligibility

An agent can ask only while it has a valid active assignment and:

- has no outstanding ask;
- has no completed/final result pending;
- has no pending state transition;
- has no unacknowledged owner request;
- has no ordinary unresolved direct-agent work.

For a delegation-enabled agent, direct-agent state adds one gate:

- no unresolved direct-agent work leaves normal `await_owner` eligibility unchanged;
- if unresolved direct agents exist, every unresolved child must have a valid pending `await_owner`;
- ordinary active children, pending results, result errors, or unverifiable child asks block escalation.

### Durable effect

On acceptance, Pi Herdsman creates one correlated ask record and sets
`pendingAskId` while preserving the original active assignment request ID.

The tool result tells the agent that the assignment is blocked and returns
details containing:

```text
askId
assignmentRequestId
```

The agent public state projects as `blocked` after the turn settles.

Final assignment settlement is disabled while the ask remains pending.

### Owner delivery

The exact direct owner receives the question through the existing owner-session
delivery path.

The system does not automatically forward an agent question through an ownership
chain.

If a delegating agent needs a lead decision, it independently calls `await_owner`
on its own direct ownership edge.

### Reply

The direct owner answers through `reply_agent`:

```json
{
  "agent": "<exact agent>",
  "message": "Use option B."
}
```

The reply is correlated to:

- ask ID;
- original assignment request ID;
- run ID;
- owner session;
- workspace;
- agent label;
- pane;
- Pi session.

A mismatched or stale reply fails closed.

The agent clears the pending ask, acknowledges the reply request, and resumes
the same assignment with the owner answer.

### One outstanding question

Only one `await_owner` question may be outstanding per assignment at a time.

There is no ask timeout. A reply should be sent only when the requested input
or an actionable alternative is available. If an external condition is still
unresolved, leave the question pending rather than promising to answer later.

The agent must not guess the owner answer and complete while blocked.

Rejected calls identify the known eligibility reason, such as no active
assignment, an existing owner question, settling state, a pending control
request, or active direct-agent work.

### Close

Closing the agent abandons the pending question as part of agent teardown.

## `reply_agent`

```json
{
  "agent": "implementer-1",
  "message": "Use option B."
}
```

Call `reply_agent` only when `available_tools` lists it for a valid correlated
pending `await_owner` question. The reply continues the same assignment and
contains its request, ask, assignment, and session correlation evidence.

See [`await_owner` API](agent.md#await_owner).

## `stop_agent`

```json
{ "agent": "implementer-1" }
```

Call `stop_agent` with `agent`. Stopping requires exact direct ownership
and a current applicable stop preflight. For a delegating parent, that
preflight covers the complete owned descendant cascade at every depth because
closing the parent closes that cascade child-first. Invocation always reacquires current
evidence and revalidates identity, ownership, mailbox state, durable results,
and lifecycle before mutation. Stopping abandons the unfinished assignment,
including a pending owner question; stopping a delegating agent cascades through
directly owned agents first. Cleanup
remains fail-closed when exact identity or ownership cannot be proved. A direct
owner may also stop a proven `lost` generation after a fresh absence proof when
the applicable close preflight succeeds; `unknown` presence remains
non-actionable.

## Native Pi restoration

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

## Result delivery and errors

An accepted delegated task remains the internal mailbox `kind: "task"` request
and has one correlated final result. Delivery goes to the exact owning Pi
session and occurs exactly once. A persisted reusable completion's
model-visible wording is:

```text
Agent result · agent=<agent> · definition=<definition> · status=completed

Result ref: result:<agent>#<index>

To continue this session, use resume_agent with session="result:<agent>#<index>".
```

Reusable result artifacts persist the source agent label, definition, assignment
cwd, and producing Pi session ID (when available) with the agent-authored result
so later `files` handoffs retain their provenance.

The semantic continuation selector is shown only when the result is completed,
persisted session provenance and its semantic binding are valid, and retirement
is verified as disabled or the session is not retired. Otherwise the exact
session selector is used only when it is eligible to be shown. If retirement is
confirmed or cannot be verified, the header omits continuation selectors and
any retirement guidance precedes the completion text. Details retain durable
session provenance for diagnosis and authorized inspection; a selector is not
authorization, and continuation remains subject to runtime identity,
ownership, freshness, and policy checks.

Details retain durable `agentLabel`, `resultIndex` when present,
`agentDefinition`, `piSessionId`, `piSessionFile`, canonical result references,
elapsed time, context usage, truncation, and persistence-error evidence. The
agent is cleaned up after the terminal result is delivered; the Pi session
remains available for continuation.

A persisted terminal `execution_error` is a failed result, not a successful
assignment; partial assistant text is not completion. When available, bounded
best-effort-redacted cause and provider/model identity are included; redaction
is not a confidentiality guarantee. A completed execution with no result text
is reported as `empty_result`, distinct from cancellation.

Durable notifications, terminal results and exact persisted-receipt
reconciliation use the supported mailbox contract rather than executable-build
equality. They can settle across builds; live execution and control require an
exact build match. Unsupported records are preserved for recovery. An Agent may
remain settling after result delivery while accepted `notify_owner` records await
receipt in the owner's persisted history. Submission alone is not receipt;
normal cleanup retries after the receipt is recorded.

Tool failures return structured details for normal public errors. See
[Errors](errors.md), [agent states](agent-states.md), and
[agents and identity](../concepts/coordination.md#agent-identity).
