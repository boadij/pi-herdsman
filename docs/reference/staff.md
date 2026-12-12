# Staff tools

[Documentation index](../README.md) · [Coordination](../concepts/coordination.md)

Staff tools are available to active Chief and Manager sessions. Under legacy Herdr, both roles can
use `list_staff`, `inspect_staff`, and `message_staff`; `read_staff_transcript`
requires valid saved conversation history. An initialized Coordinator can be
listed, inspected, and messaged by its supervisor before its first prompt.
The status widget uses the same live roster. Disabling peer communication
does not affect staff discovery or hierarchical messaging. Manager and Chief
have the same direct-report observation and communication capabilities.
The legacy Herdr Manager additionally has
the branch-based project operations `delegate_work`, `resume_work`,
`stop_lead`, `remove_worktree`, and `integrate_branch`, plus the repository Git
tools `git_inspect` and `git_manage`. Chief instead has
[repository, workspace, and Coordinator lifecycle tools](#chief-project-lifecycle),
which grant no control over a Manager's assigned Leads or owned Agents.
Core Manager project tools are limited to `list_staff` and fresh `delegate_work`.

Managers select assigned Leads by the original assignment `branch`; ordinary
supervised Leads and Chief's actionable direct reports use the stable `target`
discovered in the current supervision context or `list_staff`. Assignment-only
project actions use the original assignment branch. Exact session and verified
physical checkout are established independently; the checked-out branch may
differ and is observed Git state, not an alternate selector or authority. A
target resolves to an exact coordinator identity, but is not authorization:
every action revalidates current identity and direct-report authority.

Target bindings are scoped to the caller's current Pi-session history. If a
target cannot be resolved in the current history, the operation rejects it;
rediscover the report with `list_staff` or the supervision context before
acting. Forking a Pi conversation does not transfer target bindings; rediscover
reports from the new session before acting. Do the same when identity or
eligibility is uncertain. Presentation labels are not targets.

**On this page:** [Chief project lifecycle](#chief-project-lifecycle) · [Shutdown](#hierarchical-shutdown) · [Reports and targeting](#direct-report-projection) · [List](#list_staff) · [Inspect](#inspect_staff) · [Transcript](#read_staff_transcript) · [Message](#message_staff) · [Delegate](#delegate_work) · [Resume](#resume_work) · [Stop](#stop_lead) · [Remove](#remove_worktree) · [Inspect Git](#git_inspect) · [Manage Git](#git_manage) · [Integrate](#integrate_branch) · [Assignment reports](#assignment-reports) · [Retirement](#assignment-retirement)

## Chief project lifecycle

These sequential tools require current, verified Chief authority when called.

The table below describes legacy Herdr placement. With [experimental Herdr Core](../guides/herdr-core.md),
Chief can use `start_coordinator` with `role: "manager"`, the exact canonical
primary Git `checkout` path (trusted in the current Pi profile), and optional
`definition`. A Core Chief can list and message its verified Core Managers;
workspace operations, ordinary Lead startup, and Manager recovery are not available.

| Tool                 | Parameters                                                                                  | Behavior                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `list_environment`   | None                                                                                        | Discover workspaces, checkouts, project folders, and observed Manager status.   |
| `prepare_repository` | `destination` to initialize; `source` with optional `destination` to clone                  | Return the verified repository path without opening a workspace or starting Pi. |
| `open_workspace`     | `path`, optional `label`                                                                    | Open or reuse a workspace for an existing directory or checkout.                |
| `rename_workspace`   | `workspace`, `label`                                                                        | Rename an exact native workspace without changing its identity.                 |
| `start_coordinator`  | `role` (`manager` or `lead`), `workspace`, optional `definition`; `message` for `lead` only | Start a new Coordinator in an existing workspace.                               |
| `resume_manager`     | `workspace`                                                                                 | Reopen the exact saved Manager Pi session in an existing primary Git workspace. |
| `stop_hierarchy`     | `scope`; `target` required for `target` scope only                                          | Stop verified execution; see [Hierarchical shutdown](#hierarchical-shutdown).   |

To clone an independent copy of a discovered project, pass its exact checkout
path as `source` and the new clone path as `destination`. Chief resolves the
checkout's configured `origin` fetch URL; it does not copy uncommitted changes,
local-only branches, or worktrees. If `origin` does not resolve to exactly
one supported fetch URL, supply an explicit remote URL instead.

`open_workspace` requires the checkout root for a Git directory. It returns
the native workspace ID, verified path, and whether the workspace was reused.
It reports ambiguity rather than choosing between eligible workspaces. A new
workspace is opened without taking focus; the optional label does not rename a
reused workspace. Opening a linked checkout preserves native worktree-group
membership and may also open the primary workspace. Opening does not create a
checkout, initialize Git, grant Pi trust, or start a Coordinator.

`start_coordinator`, `resume_manager`, and `rename_workspace` use exact native
workspace IDs, not display labels. Manager startup and recovery require a
verified primary Git workspace; neither creates a repository or workspace.
Managers default to the `manager` definition. Named Manager definitions use the `coordinators/managers/` category. The selected definition
is bound to the exact new Pi session and restored with that session; a saved
Manager session cannot be replaced with another definition. Definition launch
settings apply at process startup, while its body is composed by the Manager
runtime profile rather than injected a second time as a startup prompt.

For ordinary Leads, an omitted definition uses the configured ordinary Lead
mode. `flexible-lead` and `orchestrator-lead` select their respective initial
modes, while a custom
Lead definition remains the saved session profile. An ordinary Lead can use
an eligible Git or non-Git workspace with an unambiguous directory association.
Startup creates neither a Manager nor a project assignment. Leads supervised
by an active project Manager are not Chief direct reports, so a combined initial
message is rejected before launch. If supervision changes after startup, the
Lead is preserved and the result reports whether the message was queued.

`list_environment` observes native Herdr workspaces, verified Git checkouts,
ordinary folders immediately under the configured projects directory, and Manager
recovery records in the active Pi profile. Its bounded Git scan also checks
nested project locations. Git worktree inventory can reveal linked checkouts
without an open workspace. Checkouts are grouped by physical Git common
directory; separate clones of the same remote remain separate projects. A
workspace is visible even if no Git checkout or directory can be verified for
it. A pane directory is an observation, not a verified workspace path. Check the completeness flag and diagnostics before relying on omissions.

At the start of each Chief run, including user prompts, Pi gets a fresh
environment snapshot with a shallower scan of the projects directory and a
shorter display. It replaces the prior effective snapshot. Use it for routine
orientation and call `list_environment` for more detail. Observed Manager
status is not proof of global absence or authority to act. Workspace IDs select
placement, not staff. Use `list_staff` for actionable staff targets.

Local paths must be absolute or start with `~/`. Remote sources support
`https://`, `ssh://`, and SSH `user@host:path` forms. A clone destination must be safe and unoccupied.
See [Configuration](configuration.md) for the default clone root. Native Git handles
authentication and host verification; Pi applies its own project trust to the
target checkout. Chief's trust does not carry over.

Preparing an existing verified primary checkout without a source leaves Git
unchanged. By default Chief requires interactive confirmation naming the exact
path before creating the directory or initializing Git. Declining returns
`cancelled` without creating the directory or initializing Git. The independent
global Chief preference can preauthorize valid local destinations; see
[Configuration](configuration.md#schema-and-defaults). New repositories get an
empty initial commit; existing user files are not staged or committed.

The Manager lease and Chief launch serialization are shared across local Pi
profiles and Herdr sockets under the same OS account, keyed by the verified
physical repository's canonical Git common directory. Separate clones of the
same remote are independent; linked worktrees share authority but cannot host
Manager mode. This coordination does not extend across OS accounts or hosts.

Recovery stays private to the Pi profile that saved the Manager session.
Workspace placement and supervision are scoped to the current profile and
Herdr socket. A detected conflict blocks a competing launch; Chief does not
adopt another profile's session history or supervise its Manager.

Manager start and recovery use a dedicated tab. `started` and `resumed` require
verified readiness. `already_running` does not launch another Pi process.
`resume_required` means a verified saved Manager session exists in the active
Pi profile; use `resume_manager` with the primary workspace ID to recover it.
Missing, invalid, or mismatched recovery evidence blocks resume rather than
creating a replacement conversation.

### Supervised Coordinator startup

Herdsman reserves an exact Pi session before launching a new supervised
Coordinator. For an assigned Lead, the Manager saves the immutable definition
binding and exact session reference before dispatch. An attempt authorizes
initialization only once, but its evidence remains until reconciliation.
Readiness is published for that exact attempt after role authority, execution
profile, model settings, and required delivery are verified. Pi process
presence or model selection alone does not establish readiness.

A `partial_failure` identifies the affected path, stage, and reason. A partial
clone can leave its destination, and a failed launch can leave Herdr resources.
On retry, Herdsman can reuse the exact Coordinator if it verifies late readiness. Otherwise, an unresolved attempt
blocks replacement until Herdr confirms that the launch pane is gone and
fresh pane and Agent inventories show no matching session or pane. A surviving
pane is not automatically stopped. Manager startup also retains its
repository-scoped launch reservation across profiles and sockets; reconciliation
stays with the initiating profile and Herdr runtime.

See [Coordinator startup recovery](../guides/recovery.md#coordinator-startup-recovery)
for what to do when startup remains unsettled.

## Hierarchical shutdown

The human [`/herdsman-stop`](commands.md#herdsman-stop) command stops descendants
of the current verified Lead, Manager, or Chief and keeps that session open.
A Manager may confirm shutdown of verified ordinary supervised Lead subtrees.
This neither transfers Agent ownership nor grants project-assignment authority:
the model's `stop_lead` tool remains assignment-bound.

`stop_hierarchy` is Chief-only and requires an explicit discriminated request:

```json
{"scope":"target","target":"<current staff target>"}
{"scope":"staff"}
{"scope":"all"}
```

Use a stable target from current staff discovery to select a verified direct
Manager or ordinary Lead. The `staff` and `all` scopes reject a target.
All three scopes require explicit interactive human confirmation. Herdsman
revalidates the confirmed scope before stopping execution; this is not an
atomic Herdr operation. Shutdown stops verified children
before their owning Coordinator, including each Coordinator's own Agent tree.
Chief may stop an eligible ordinary Lead only as a current direct report or
within the selected verified Manager subtree; this does not make Chief the
Lead's assignment authority or Agent owner. Assigned Leads without current
verified Manager authority do not become Chief targets.

Results distinguish `complete`, `partial`, `blocked`, and
`shutdown_requested`. Partial or blocked results mean selected execution may
remain; an unknown report, unsettled startup, or incompatible identity is not
proof of absence. Stopping preserves assignments, Git branches, worktrees,
Pi session history, and Manager recovery references. It does not restart
execution or remove project data. `all` uses Pi's graceful `ctx.shutdown()`
only after descendants settle. Its result records the request, not external
confirmation that Chief's process exited; Pi may defer exit until queued work
and the active operation finish. Print mode is rejected because its native
shutdown call is a no-op.

Coordinator startup/recovery, role activation, and staff delegation/recovery
share a profile-and-socket-scoped admission lock. It can temporarily block
unrelated Coordinator launches in the same runtime but does not stop or
otherwise mutate unrelated running work. Agent delegation and continuation use
per-owner locks; shutdown holds those locks through cleanup of the selected
Agent trees. Chief cannot start or continue its own Agents during `staff` or
`all` shutdown, including while its graceful exit is pending. Excluded
admissions return busy rather than being queued.

## Direct-report projection

Chief sees active Managers and ordinary Leads without an active project
Manager. Assigned Leads are never Chief targets. A Manager's nested assigned
and ordinary supervised Leads may be summarized for Chief but are not Chief
targets. Manager sees eligible Leads throughout its verified project worktree
group. A current `ProjectAssignment` marks an assigned report; an ordinary
report is derived supervision, not project ownership. Both assigned and
ordinary Manager reports allow inspection, transcript access when valid
persisted evidence is available, and messaging. Project lifecycle operations
remain assignment-bound.
Ordinary Manager-supervised Leads are excluded from Chief's actionable roster.
Ambiguous duplicate assignments or unverified topology do not produce an
actionable report.

An actionable target-bearing direct-report record exposes a stable `target`,
presentation-only `display_name`, runtime state, Agent counts,
`available_tools`, and optional branch provenance. Assigned Lead reports use
their original assignment `branch` instead of a target. Both automatic Manager
context and `list_staff` show the report's `relationship` (`assigned` or
`supervised`) when available. Use the assigned report's `branch` or the ordinary
report's `target`, never `display_name` or a workspace label. A matching checkout
branch does not establish assignment authority. The automatic supervision
snapshot is bounded state, not terminal or transcript evidence. Use `list_staff`
when a fresh complete roster is materially needed.

## `list_staff`

```json
{}
```

Returns a fresh direct-report projection and fresh `available_tools`.
`self.build` identifies the caller's loaded Herdsman build with its `version`
and full `sha256` fingerprint. Each active Herdsman role also receives its own
loaded version and short fingerprint in its system prompt.

For Manager, `work` lists durable project assignments by their original branch
handle with derived status and a bounded task summary. Status is `active`,
`paused`, `unknown`, or `conflict`; active work may include the live Lead's
separate `runtime_state`. When exposed, the checked-out branch is observed
state, not the assignment selector.
`paused` means no matching Lead appeared in the successfully collected
observation. `unknown` means a matching candidate was observed but could not
currently be verified. Neither `unknown` nor `conflict` authorizes staff
actions. Verified checkout absence retires the assignment; unavailable or
ambiguous Git inventory preserves it. Work items do not expose assignment
session IDs, workspace IDs, or pane IDs.

For Manager, `open_workspaces` separately reports current Herdr topology. It is
not assignment ownership. An assigned report's branch is the handle for its
live Lead actions.

When a live staff session is independently identified but its validated
Herdsman build differs from the local build, `list_staff` includes an
observation with `compatibility: "incompatible"`, its validated build, and an
empty `available_tools` list. Nested incompatible Leads likewise retain their
`build` when available; the automatic supervision snapshot shows the short
fingerprint and version. Nested observations without build evidence remain
incompatible without a reported build. Build observations never grant
coordination authority, and incompatible rows are not eligible for staff actions.
The result warns that the affected Pi session must reload a matching
Herdsman build. The warning clears after a successful fresh observation
verifies matching builds; uncertain identity or conflicting build evidence
does not produce a confidently identified mismatch row.

Do not call `list_staff` merely to poll progress.

## `inspect_staff`

```json
{ "target": "lead:7k3mp9qd2f" }
```

For an assigned Lead, Manager uses `{ "branch": "feat/example" }` instead.
Supply exactly one of `target` or `branch`. Read-only. Requires a current
eligible direct report. Returns bounded live terminal/process evidence. It does
not expose persisted Pi conversation history. Use it only when live
terminal/process evidence materially matters.

## `read_staff_transcript`

```json
{ "target": "lead:7k3mp9qd2f" }
```

Chief can use the verified staff target of a direct-report Manager when that
report advertises transcript availability. For an assigned Lead, Manager uses
`{ "branch": "feat/example" }` instead.
Supply exactly one of `target` or `branch`. Read-only. Requires a current
eligible direct report and revalidates its persisted Pi session before
returning bounded visible conversation and tool evidence. Reasoning, system
messages, extension entries, and control markers are excluded; the internal
session-file path is not returned.

## `message_staff`

```json
{
  "branch": "feat/example",
  "message": "Please revise the error handling.",
  "files": ["/tmp/review.md", "result:implementation#1"],
  "retain": true
}
```

Use exactly one of `branch` (assigned Lead) or `target` (ordinary supervised
Lead or Chief direct report). Sends an asynchronous durable message to the
exact current direct report. The
message is queued by Herdsman before submission; queue acceptance does not mean
delivery. If current target verification fails, no message is queued. If an assigned report is
actively running, supervisor direction uses Pi's cooperative steering lane;
steering does not abort the current operation or interrupt an in-flight tool
call. Authorized Manager messages to ordinary Leads use the same cooperative
steering behavior, whether the Lead is active or idle.
`files` accepts ordinary paths, reusable direct Agent refs, and canonical
result refs already supplied as evidence. An active verified Manager may select
published results and accepted retained evidence from its current project
assignments, including verified nested-Agent evidence, even when they are not
bound in its own session; `files` explicitly delivers the selected evidence to
this recipient and does not grant access to other project evidence. Supported
UTF-8 text must fit both
configured per-file and complete-message limits or the handoff fails. The
compact coordination record carries the prepared message body separately when
needed, along with hidden semantic-result bindings for the recipient to
forward.
`retain` is optional and defaults to `false`. Set it to `true` only when the
message text and supplied files should become continuing required evidence
for the target's verified project assignment. The target must be an assigned
project Lead; ordinary supervised Leads have no assignment evidence scope.
Retention validates authority and evidence and fails explicitly when either is
unavailable; it is never silently treated as an ordinary message. Retention
and message delivery are one logical operation, but if persistence succeeds
and delivery fails, the outcome reports that partial success rather than
claiming the handoff completed. Initial `delegate_work.files` are required
as well. See [Handoffs and files](evidence.md#required-assignment-evidence).

### Manage assignment required evidence

Each assignment's required evidence is Manager-owned; sibling Lead assignments
do not automatically share it. The assignment's **Retained evidence** menu shows
requirement IDs, names, and origins and allows removal of assignment-owned
entries. Inherited baseline entries are protected, and
removal leaves snapshots, source files, and evidence already accepted by
Agents unchanged. Managed-Agent-local additions have no independent UI or
model-facing removal tool. See [Project orchestration](../guides/project-orchestration.md#give-a-lead-the-required-evidence)
for the procedure; assigned Leads use delegation `files` for recipient-specific
evidence.

For an active assigned Lead, use its `branch` even when its current runtime
state is idle or done. Active describes the assignment, not whether the Lead is
currently executing; `message_staff` does not perform lifecycle recovery.

## `delegate_work`

Manager only. Start new project work with a required `task` and optional
`branch`, `base`, `files`, and `definition`:

```json
{ "task": "Improve Agent selection guidance", "branch": "feat/agent-selection" }
```

For new work, prefer a concise, task-specific branch following repository
conventions without exposing sensitive details. `branch` remains optional;
Herdsman generates one when omitted.

`definition` selects an assigned Lead launch profile by name. Omit it to use
`managed-lead`. Named Lead profiles use the
[Coordinator definition paths](agent-definition-schema.md#sources-and-precedence).
The ordinary Lead defaults, `flexible-lead` and `orchestrator-lead`, cannot be
used for assigned work.

An existing assignment on that branch is rejected; use `resume_work` to
continue it. An unoccupied existing Herdr worktree may still be reused for new
work. A different live Lead occupying that worktree prevents another managed
writer.

When Herdsman creates a genuinely new branch from an explicit named local or
remote-tracking branch base, it initializes the branch's repository-local Git
comparison target to that base. A full pinned commit ID also initializes the
target when exactly one local branch points to that commit at creation time.
Existing branches, reused worktrees, omitted bases, and ambiguous or unmatched
commit bases do not initialize or overwrite this advisory setting.
Initialization failure does not prevent otherwise successful delegation; the
result includes a `comparison_warning`. `resume_work` never changes comparison
metadata.

For new work, `files` uses the same configured attachment sizing policy as
Agent delegation: `inlineAttachmentLimitBytes` controls per-file embedding and
`mailboxPayloadLimitBytes` bounds the durable project assignment. Explicitly
supplied files are registered as required evidence for the assignment. Durable
registration requires supported UTF-8 text no larger than 1 MiB; unsupported,
binary, or oversized files fail instead of becoming required evidence. A
supported snapshot that does not fit inline is delivered by reference to the
preserved snapshot.

Herdsman-managed Leads inherit the Manager's effective Pi project-trust
decision when launched into a verified linked worktree. A trusted Manager
authorizes project and private-repository definitions in that worktree, even
if a separate saved decision for the worktree differs. An untrusted Manager
launches the Lead restricted. The decision applies to the managed process and
does not modify Pi's persistent trust store. Same-worktree delegated Agents
inherit their parent's effective trust. Already-running Leads are not
reconfigured. Trust controls configuration access; it is not an
operating-system sandbox.

## `resume_work`

Manager only. Recover paused existing project work using its original
assignment branch handle and a required fresh instruction:

```json
{
  "branch": "feat/example",
  "message": "Continue the existing work and prioritize the startup regression.",
  "files": ["startup.log"],
  "retain": false
}
```

`files` is optional and defaults to no attachments; it accepts the same
Manager-accessible paths and evidence references as `message_staff`. Complete
supported UTF-8 text and semantic result bindings are included in the queued
instruction. `retain` is optional and defaults to `false`. When `true`, the
message text and supplied files are added to the existing assignment's required
evidence; the original task is unchanged. Retention requires verified Manager
authority and eligible evidence. Retained snapshots are also used for the
immediate handoff. If retention succeeds but message preparation, enqueue, or
recovery later fails, the result reports confirmed retention separately from
whether the message was queued or the Lead recovered. `message_queued` means
durable enqueue acceptance, not delivery or acknowledgment.

Resume restores the saved profile selection. An optional `definition` is an
assertion, not a switch: it must match the saved name. A mismatch is rejected
before adding evidence or queueing the instruction. Recovery of an established
named session fails if its exact Pi session binding is missing or conflicts
with the assignment.

The assignment must already exist; resume does not create or replace it. The
message adds direction within the assignment without changing its saved task.
It is queued as a separate Manager message through the normal authorized,
durable channel; queueing does not guarantee receipt. If state changes and the
exact Lead is already running when resume executes, it safely queues the
instruction without relaunching it. A
stopped Lead is relaunched with the same exact session in its existing verified
checkout, with the assignment notification and instruction queued before the
controlled launch. If recovery fails after queueing, the result reports that
the instruction remains queued; inspect state before resuming or sending it
again. Resume does not recover the Lead's Agents or refresh its progress; use
`message_staff` for ordinary communication with known running Leads. If the
result reports `message_queued: true`, do not send the same instruction again
merely because the Lead was already running; queue acceptance does not prove
delivery.
`resume_work` is not a general progress-refresh mechanism. The current branch
is not reset to the assignment handle.
Verified checkout absence retires the assignment rather than recreating it. A
retired assignment cannot be resumed; new work may use `delegate_work` with the
remaining branch.

## `stop_lead`

```json
{ "branch": "feat/example" }
```

Stops only an exact currently assigned project Lead and its owned Agent
execution tree. The assignment, Pi session, linked checkout, and its current
Git state are preserved. Resume the work with
`resume_work` using its branch and a fresh instruction. An unassigned Lead is not a Manager staff-stop
target. Failed or ambiguous cleanup does not retire an assignment. Successful
Herdr worktree removal or verified checkout absence retires the assignment and
removes pending project messages. Failed or ambiguous inventory preserves the
assignment. Retirement preserves the exact session’s Managed Lead identity and
Agent ownership. It grants no ordinary execution or fresh delegation authority;
exact-owner recovery remains independently authorized.

## `remove_worktree`

Manager only. Remove the exact verified linked checkout of an explicitly
requested assignment, or register an actionable approval request:

```json
{ "branch": "feat/example" }
```

Use this only for an explicitly requested checkout removal, never as an
inference from task completion, review, or inactivity. Herdsman requires the
active Manager's exact current assignment and matching linked checkout and
checks clean state and occupants. Without preauthorization, a valid request
returns promptly with `confirmation_required: true`, `pending: true`, and
`ok: false`, plus a correlated `request_id`. No removal, execution shutdown, or
operation lock occurs. Review it with `/manager-remove`; unanswered requests do
not block coordination. Pi keeps the request on the active session branch, so
it remains reviewable after reloading that same session. A persistent native
status indicator points to the review command. A human preauthorization for
this exact repository skips only the extra prompt.

Pending intent never authorizes deletion by itself. Duplicate requests for the
same current target reuse the request identity; changed assignment or checkout
replaces it. Requests from another session branch do not carry over. Each human
approval validates current authority and the exact recorded target afresh.

Both human entry points share one confirmed destructive operation. It requires the
active Manager's exact current assignment and matching linked checkout, refuses
ambiguous or dirty targets, and never forces removal. If the assigned Lead is
running, its proven owned execution is stopped before removal; a paused Lead is
not restarted. If a later removal step fails, the Lead can remain stopped; it is
not automatically restarted. A closed Herdr workspace may be reopened to
address its verified checkout. Herdr remains responsible for removing the
worktree.

The confirmation identifies the assignment handle and exact project checkout,
including its current checked-out branch when different. The assignment
branch is not proof that a checkout currently has that branch checked out. It
explains that managed execution may be stopped, and says the Git branch and Pi
conversation remain while the assignment will be retired only after verified
checkout removal. Type the exact word `remove`; cancellation or any other response has
no destructive effect. Successful checkout removal is followed by
the existing assignment reconciliation, which retires the matching assignment
and pending project messages when authoritative checkout absence is verified.
The human removal outcome includes checkout state (`removed`, `present`, or `unknown`) and an
`assignment_retired` status. It is true only when checkout absence and
assignment retirement are both confirmed; when checkout state is `unknown`, a
false value is not proof that the assignment remains. Overall success requires
both checkout absence and assignment retirement to be confirmed. Removal never
deletes the Git branch or Pi conversation.

## `git_inspect`

Legacy Herdr Manager only. Read bounded Git evidence from the verified primary checkout.

| Action    | Arguments                                                                       | Evidence                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`  | None                                                                            | Checkout branch and HEAD, dirtiness, upstream and ahead/behind counts when available, plus local refs, remote-tracking refs, configured remote names, and worktrees. |
| `compare` | Required `base` and `head`                                                      | Resolved commit IDs, ancestry and divergence evidence, and change statistics from the merge base to `head` when available.                                           |
| `log`     | Optional `head` (default `HEAD`), `base`, and `limit` (default 20, range 1–100) | Commit IDs, dates, and subjects reachable from `head`, excluding commits reachable from `base` when supplied.                                                        |

Remote-tracking refs are local observations, not proof of the remote's current
state. Unavailable or truncated evidence is not proof of absence. Inspection
does not fetch or authorize a later mutation.

## `git_manage`

Legacy Herdr Manager only. `switch` and `fetch` require the default-off, user-owned
[Manager Git management permission](configuration.md#manager-git-management).
`branch` and `merge` require its full local management level; `push` requires
[separate repository publication permission](configuration.md#manager-git-push).

| Action   | Arguments                                            | Native behavior                                                                                                   |
| -------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `branch` | `branch`, optional `start_point` (default `HEAD`)    | Create a local branch at a resolved commit without switching or replacing an existing branch.                     |
| `switch` | `branch`                                             | Switch to an existing local branch in the clean primary checkout.                                                 |
| `fetch`  | Optional configured `remote`                         | Refresh constrained remote-tracking refs.                                                                         |
| `merge`  | `commit`                                             | Fast-forward only from the current branch's remote-tracking counterpart.                                          |
| `push`   | `remote`, `branch`, `expected_head` (full commit ID) | Publish the current branch's exact committed tip to the same branch name on the configured remote, without force. |

For `{ "action": "switch", "branch": "main" }`, Herdsman runs native Git in
the Manager’s verified primary checkout and verifies the result. Specify an
existing local branch name. Herdsman verifies that the checkout is clean before
switching and refuses to carry dirty edits across branches. Native Git still
refuses if the destination branch is checked out in another worktree or the
switch would overwrite ignored files. Herdsman does not force the switch,
reset, stash, or stop unrelated sessions. See the [shared-checkout policy](#integrate_branch)
below. The result reports `switched` and the requested `branch`, with
`previous` and `current` checkout observations (branch and
HEAD) on success. On refusal or incomplete verification it reports a reason
and any available observations. A false `switched` value does not by itself
prove the checkout was unchanged.

For `fetch`, pass a configured remote name as `remote`, not a URL or refspec. If omitted,
Herdsman uses the checked-out branch's configured remote or the sole configured
remote; if neither can be selected, specify one explicitly.

Fetch updates only the selected remote's branch-tracking refs and downloads
Git objects. It does not prune refs, update tags or local branches, or change
the checkout. Successful fetch is not proof that every retained tracking ref
still exists on the remote.

For `branch`, specify a new local branch name and optionally a revision such as
`main` or `origin/main`. Git refuses an existing branch; the operation does
not switch the checkout or configure an upstream.

For `merge`, specify the current branch's configured remote-tracking upstream
or, if no upstream is configured, its same-named counterpart on a configured
remote (for example `origin/main` when on `main`). A clean named primary checkout
and no unfinished Git operation are required. Git fast-forwards or reports the
already-contained revision without creating a merge commit. Divergence is refused.
Use `integrate_branch` for accepted assigned Lead work instead.

For `push`, specify a configured remote name, the current local branch and its
exact expected full commit ID. A separate repository grant is required even if
full local management is enabled. Git publishes only that commit to the same
remote branch; it may create a missing remote branch. Native pre-push hooks and
remote protections remain in effect. Force-push, implicit tags, remote deletion,
arbitrary refspecs, recursive submodule pushes and multiple push destinations
are not supported. Dirty working files are not included. Configured tracking
mappings must remain within the selected remote's branch-tracking namespace;
symbolic destinations and filesystem aliases are refused. No upstream
configuration is changed. A result with `status: "unknown"` means publication
could not be verified and may already have occurred; inspect remote state before
retrying. A native rejection is reported separately.

## `integrate_branch`

Manager only. Use the assignment branch to select work, then integrate the
actual named source branch at its verified checkout into the verified primary
branch using fast-forward Git or an explicitly authorized clean divergent merge:

```json
{
  "branch": "feat/example",
  "expected_head": "<full source commit ID>",
  "target_branch": "main",
  "expected_target_head": "<full target commit ID>"
}
```

`expected_head` is the exact source revision the Manager accepted after
validation; the actual source branch must still point to it and may differ from
the assignment handle. Both target fields are required: `target_branch` must
name the branch already checked out in the verified primary checkout, and
`expected_target_head` must match its current commit before a new merge. The
tool does not switch branches. New integration requires clean source and
target worktrees.

Branch creation, switching, fast-forward merges, publication and integration
share a repository mutation lock that serializes cooperating Manager operations.
The presence or activity of other Leads or Agents in the primary workspace does
not itself block these operations. The lock does not grant exclusive filesystem access or prevent
writes from other sessions, shells, or processes. The Manager is responsible
for coordinating with competing writers before mutating a shared checkout.

This operation is separately controlled by the Manager
local-merge policy (see
[Configuration](configuration.md#manager-local-merge)). It does not fetch,
push, or delete the Git branch. Clean divergent histories may create a verified
two-parent merge commit only with explicit authorization. Actual conflicts
return `needs_update` before stopping the Lead or mutating either checkout;
preflight unavailable on older Git returns `blocked`. Git success does not
prove tests or semantic acceptance; obtain required combined validation before
acceptance.

New integration requires a matching completed Lead handoff for the accepted
source revision and no unresolved assigned execution. A visible Git SHA, idle
status, or interim supervisor message is insufficient. If completion evidence
is missing or stale, wait for the normal handoff or request a fresh completion
report; do not poll staff or integration tools. A completed handoff confirms
the report boundary, not that tests passed or requirements were met.

The structured result reports `status`, `integrated`, `checkout_removed`, and
`assignment_retired` independently. `needs_update` leaves both checkouts
untouched. Successful integration triggers guarded cleanup of the exact
assigned checkout, followed by assignment reconciliation; `complete` requires
both cleanup facts. If either is incomplete, `cleanup_pending` reports the
partial result without claiming finalization. An authorized retry with the
same accepted source commit and target branch rechecks the exact assignment
and policy and retries guarded cleanup. Both target fields are still required.
The checked-out target branch must match, but its tip need not equal the
original `expected_target_head` once fresh Git evidence proves that the
target contains the accepted source commit. If the source checkout is already
absent, reconciliation still requires that ancestry proof, checkout provenance,
and exact-assignment checks. Absence alone never proves integration. An already-integrated accepted SHA follows
this existing cleanup-recovery path rather than requiring a new completion
handoff. Other validation or Git-state uncertainty fails closed; a `blocked`
result may require inspecting the primary checkout before retrying.

## Assignment reports

While a Lead remains assigned, Herdsman automatically returns every completed
direct Lead response to the Manager role. If no Manager is available, the
handoff remains pending until a Manager can receive it. When managed Agent work
is active, the herd run owns that handoff until it settles; the response
summarizes outcome, validation, and important unresolved points. These nonterminal handoffs do not
close project work: assignments remain open through
review and requested corrections. Routine information that can wait should go
through the automatic result handoff. A managed Lead may use nonblocking
`message_manager` for a timely question, clarification, warning, or other
information the Manager needs before that boundary. Continue independently
safe work while a reply is pending. Defer only steps that genuinely require the
response; when no actionable work remains, end the turn and rely on normal
message delivery rather than polling internal coordination. This does not preclude authorized monitoring of an external operation. A later automatic result may repeat
some information; separate messages and results are not deduplicated.

Reports are summary text, not file transfers. See
[Result handoff](evidence.md#result-handoff) for explicit artifacts.

Only a Lead turn with a verified current Pi `completed` outcome contributes a
successful response; text alone does not prove completion. On a model execution
failure, Herdsman publishes a factual, nonterminal execution-failure report,
including partial response text only as explicitly incomplete context. A failed
Lead run does not stop its Agents, integrate their work, or complete the project
assignment. Child completion later does not turn that failure into a successful
handoff. A restored unfinished herd run has no verified prior summary and is
reported as unresolved unless a later Lead execution completes successfully.
Cancellation is reported separately as a factual, nonterminal message without
partial assistant output.

Manager-bound Lead messages are labeled by source: explicit `message_manager`
messages, completed direct responses, settled herd runs, execution failures, and
cancellations have distinct headings. These labels describe the message only;
they do not imply assignment acceptance, review readiness, integration, or
retirement.

An assigned Lead reports an execution failure to its Manager through the
durable project-message path. If the Manager is absent, the report remains
pending; when the exact current Manager returns idle, an unreceived failure
backlog message can trigger one follow-up turn. Historical ordinary reports
remain non-triggering, and a receipt in that Manager session prevents
redelivery. A Manager or an unassigned Lead reports failures to a currently
verified Chief. Chief's own Pi execution failure is exposed in its session. If
no Chief is verifiable, local Pi session evidence is retained; there is no
durable future-Chief inbox.

Treat execution failure and unresolved project work as separate facts. Do not
retry the model run or replay tool calls automatically. Before continuing the
same assigned session, inspect its transcript and any external effects because
a failed execution may have partially acted. Send an authorized message to the
exact live, idle Lead to continue; resume a deliberately stopped Lead with
`resume_work` on its branch and a required fresh instruction. Do not create a second writer or treat
cancellation as a request to resume. Missing or conflicting runtime identity
fails closed; verify current assignment and supervisor authority before acting.
Managers should treat routine results as informational and act when useful
coordination is needed.

Use the current supervision state rather than repeatedly listing or inspecting
reports to poll for progress. Inspect live terminal or persisted transcript
evidence only when it materially matters.

## Assignment retirement

Verified worktree retirement atomically removes the exact assignment from active
authority and preserves it as pending context for the repository's Manager role.
The next verified Manager receives a factual, hidden Pi context message without
starting a turn or interrupting active work. Pre-turn reconciliation delivers
newly discovered retirement before the first model request; background delivery
waits for idle. Pre-turn processing is bounded; excess backlog remains pending
for later inbox passes. The notice does not establish completion, acceptance, merge, or
discard, and preserves the Git branch and Pi conversation.

Pending context survives Manager replacement. After assignment-scoped handoff
cleanup succeeds and Pi history proves delivery, it is consumed rather than
kept as a retirement log. An exact successful removal tool result in the receiving
Manager's history also proves awareness; a UI-only notification does not.
A crash between delivery and consumption can replay context to a replacement
Manager. Cleanup failures preserve pending evidence for a later inbox pass.

Successful Herdr worktree removal or verified checkout absence retires the
matching project assignment and any still-pending messages; the Git branch
remains. Failed or ambiguous inventory does not imply absence, so the
assignment is preserved until authoritative evidence is available. Settlement,
review, and user interaction do not release an assignment.

### Dedicated sessions and independent continuation

A Managed Lead keeps its immutable identity for its exact Pi session. Its
execution state is `managed` with a current exact assignment,
`managed · unavailable` when evidence is insufficient or contradictory, and
`managed · retired` when authoritative evidence confirms retirement or
replacement. Missing assignment evidence alone is not proof of retirement.
Neither inactive state allows fresh delegation, continued Agent work, ordinary
execution profiles, Manager/Chief activation, or ordinary global peer access.
History and independently authorized exact-owner Agent recovery remain available.
Retirement does not stop a live Pi process or imply Agent completion.

Use native Pi `/fork` or `/clone` to continue independently in a new ordinary
session with copied conversation history. The new exact session inherits
neither project authority nor Agent ownership, supervisory roles, or saved
execution policy. `/new` also starts a distinct ordinary session; `/resume`
preserves the selected session identity, and `/tree` cannot change it.
Copying history does not create a separate Git checkout, relaunch Pi, or reset
process-level model, extensions, skills, or filesystem environment. Choose a
separate checkout or process independently when needed; avoid overlapping writers.

A Lead with a verified project assignment receives a native Pi session name
from its branch. Existing names, including names explicitly cleared in Pi, are
preserved; use Pi's `/name` command to choose or change a name.

## See also

- [Project orchestration](../guides/project-orchestration.md)
- [Chief supervision](../guides/chief-supervision.md)
- [Supervisor tools](supervisor.md)
- [Commands](commands.md)
- [Status widget](status-widget.md)
