# Evidence and result references

[Documentation index](../README.md)

Any coordination operation whose schema accepts `files` uses it as the explicit
evidence channel across session boundaries.

Pass user-supplied or already-available artifacts through `files` when they are
relevant to what the recipient must do or decide, unless the recipient already
inherits the same evidence version as required evidence. Forward changed
versions explicitly. Do not assume the recipient inherits arbitrary
conversation or attachments. Preserve exact
supplied result refs when forwarding them and omit unrelated evidence. `files`
carries evidence, not runtime capability.

**On this page:** [Required evidence](#required-assignment-evidence) · [Files](#coordination-files) · [Deduplication](#canonical-deduplication) · [Definition body](#definition-body-references) · [Results](#result-handoff)

## Share evidence

Ask your delegator to include a relevant file:

```text
Ask reviewer to review the implementation against plan.md.
Pass the plan to the Agent as evidence.
```

The coordination request uses `files`:

```json
{
  "definition": "reviewer",
  "task": "Review the implementation against the approved plan.",
  "files": ["plan.md"]
}
```

| Situation                                 | What to use                                     |
| ----------------------------------------- | ----------------------------------------------- |
| Review against a plan                     | Delegate with `files`                           |
| Establish continuing project requirements | Manager's `delegate_work.files`                 |
| Add continuing requirements               | Eligible operation with `retain: true`          |
| Share a completed result                  | Pass the exact result reference through `files` |

For example, attach `result:implementation#1` rather than guessing its backing
path or mentioning it only in prose. Project reports are summary text, not
attached artifacts. A recipient does not automatically inherit another
session's conversation. Use a definition body `@file` for instructions that
belong in every generation; use `files` for a particular assignment or message.

Use the [retained evidence menu](../guides/project-orchestration.md#give-a-lead-the-required-evidence)
to remove assignment-owned requirements. The sections below specify exact
ownership, limits, receipts and retrieval.

## Required assignment evidence

A verified managed project assignment can retain **required evidence** for
future delegated Agents. The initial `delegate_work` task is preserved
unchanged as `project-brief.md`; files supplied to `delegate_work` also
become required evidence. Later evidence is retained as part of a handoff by
setting `retain: true` on an existing coordination operation:

- A Manager uses `message_staff` to retain the supplied message text and files
  for the target assigned Lead's project assignment.
- An eligible managed Agent uses `delegate_agent` to retain supplied files as
  additions to its local assignment for its own descendants. It cannot modify
  the parent assignment's evidence set.

Every accepted managed-Agent task is separately preserved as immutable local
assignment evidence for its descendants, without `retain` or an explicit file.
This also applies to Agents delegated by an ordinary Lead. The recipient's own
task remains its operative instruction; inherited tasks provide context, not
additional authority.

The Manager alone controls each assignment's requirements; sibling Lead
assignments do not automatically inherit one another's evidence. An active,
verified Manager may read published results rooted in its current project
assignments and retained evidence accepted by them, including evidence under
verified nested-Agent ancestry. This access does not change Agent ownership,
source provenance, or assignment requirements. Root Lead delegation accepts
`files` for the current handoff, without a retention parameter.
Leads can forward findings directly for immediate correction; when findings
should become continuing assignment requirements, send the relevant files or
result references through `message_manager.files` for Manager evaluation.
Ordinary delegation need not wait for that decision.

On operations that support it, omitted or false `retain` leaves files as
evidence for that handoff only.
Retention requires verified assignment authority and eligible evidence;
failure is explicit and never silently downgraded to an ordinary handoff. The
operation persists requirements and performs its normal handoff together. If
retention succeeds but delivery fails, the result reports the partial outcome.
Retention failures or operations that fail before the assignment update may
leave private, unreferenced immutable snapshots; in those cases the
authoritative assignment remains unchanged. Successful retention followed by
delivery failure leaves the assignment updated and is reported as partial
success. This change adds no garbage collection.
See the [staff-tool reference](../reference/staff.md#message_staff) and
[Agent-tool reference](agent.md#delegate_agent).

Each new descendant assignment receives the effective required-evidence set
when that assignment is accepted, merged with explicit `files` for that
handoff and deduplicated by verified version and result binding. The Manager's
latest retained update identifies one current batch for future eligible
descendants; other required entries remain historical and reference-first.
Project descendants inherit assignment requirements; nested descendants also
inherit their Agent parent's task and local additions. Siblings do not inherit
one another's tasks or local additions. An inherited snapshot keeps its original
`sourceAssignmentId`; forwarding inherited evidence does not transfer
ownership. The receiving managed Agent cannot remove inherited requirements
or change the project set. Parent changes do not silently rewrite an
already-running child's accepted evidence set; continuation resumes the saved
assignment evidence, preserves earlier local tasks, and retains its new task;
it still requires valid ownership authority. Retired
project assignments cannot be resumed.

For each managed-Agent assignment, its task comes first. A direct Agent
owner's task is supplied as context, inline when it fits or by an authorized
semantic reference otherwise; older assignment evidence is reference-first.
Current files are presented before historical requirements. A complete Manager-selected current batch is
embedded when it fits the configured limits; if the automatic batch exceeds
capacity, it is presented as semantic references as a whole. Explicit
attachments remain strict: an explicit file that cannot be embedded rejects
the handoff. Previously accepted requirements outside that batch are listed
as semantic references. Selecting an accepted reference through `files`
presents that exact version as a current explicit attachment. All accepted
requirements remain part of the assignment; presentation does not change their
authority or ownership. The initial project brief is delivered as task text
and separately retained for descendants without duplicating it in the initial
message. A managed Agent's own task is likewise not duplicated in its initial
message. A saved Agent continuation keeps the current-batch selection accepted
with that session, even if the Manager later changes the project batch.
Successful Agent delegation and continuation return a receipt of the inline
and referenced evidence in the accepted task. It confirms mailbox acceptance,
not that the Agent read, understood, or applied the evidence.

Retained file evidence is an immutable snapshot of supported UTF-8 text no
larger than 1 MiB. Registration of unsupported, binary, or oversized files
fails explicitly. Explicit current attachments must fit complete-content delivery
limits; they are not replaced with path-only references. Earlier retained evidence is
identified by a stable semantic `evidence:` reference. The authorized
recipient can use `read_evidence` to retrieve bounded content for references
in its accepted evidence set. A verified Manager can read project-assignment
requirements and published results rooted in its current assignments, but a
recipient in another ownership root gains access only when the Manager
explicitly selects the evidence through `files`. If retained text is made a
requirement of a new assignment, it is snapshotted under that destination
assignment; the source snapshot remains unchanged. Immediate handoffs do not
change retention or ownership. Retained evidence remains available throughout
eligible descendant assignments. Agents should inspect evidence relevant to
their task and decisions; they are not expected to read every historical entry.
Agent results preserve their existing semantic
`result:` bindings. Historical references do not grant access by themselves,
and internal snapshot paths are not exposed as evidence identities.
Ordinary files supplied to `message_staff`, `message_manager`,
`message_chief`, or `message_peer` are delivered as complete supported UTF-8 text within the
configured per-file and complete-message budgets; unsupported, changed, or
non-fitting files reject the handoff instead of becoming path-only references.
Other `files` operations retain their existing preparation behavior. In
particular, `await_owner` requires supported UTF-8 text attachments to fit fully
within its per-file and complete-message budgets; rejection does not fall back
to a path-only reference. Ordinary
coordination attachments are per-message evidence unless retained through an
eligible operation with `retain: true`.

This is not general attachment or conversation inheritance. Automatic required
evidence includes accepted managed-Agent tasks and verified project requirements,
not an ordinary Lead's whole session. Evidence
availability does not grant execution or control authority. An unassigned Lead
or unrelated session acquires no project evidence scope. Retained evidence
removal remains an internal exact-ID capability; there is no standalone
model-facing evidence-management tool. Removing a requirement does not erase
prior Pi-session entries or evidence already accepted by an Agent.
For assignment-owned requirements, the Manager uses the assignment's **Retained
evidence** menu. Inherited baseline requirements are protected; removal leaves
snapshots, source files, and evidence already accepted by Agents unchanged.
The menu cannot remove managed-Agent-local additions. See
[Project orchestration](../guides/project-orchestration.md#give-a-lead-the-required-evidence)
for the UI procedure.

Pi Herdsman has two text-file mechanisms with different purposes:

- `files` supplies evidence to the coordination operations that accept it:
  `delegate_agent`, `resume_agent`, `steer_agent`, `interrupt_agent`,
  `reply_agent`, `delegate_work`, `resume_work`, `message_staff`,
  `message_manager`, `message_chief`, `message_peer`, `notify_owner`, and `await_owner`.
- whole-line body `@file` references put definition-owned text into the agent
  system prompt when a new agent generation is built.

Explicit Agent attachments are delivered completely within their configured
limits or rejected; they are not converted to local-path references.
`await_owner` likewise requires complete supported UTF-8 text. Initial project
assignments retain supported text snapshots and can present non-inline content
by its semantic evidence reference. Previously accepted required evidence uses
scoped semantic references, and completed results keep their existing
`result:` references. Managed-Agent mailbox preparation retains its own
operation-specific behavior. See
[Required assignment evidence](#required-assignment-evidence).

## Coordination `files`

Coordination evidence crosses session boundaries explicitly.

- Task or message text and `files` carry evidence relevant to the recipient's
  work or decision.
- The sender's conversation and attachments are not implicitly copied into
  another session.

When the recipient's work or decision depends on a user-supplied or
already-available artifact, pass it through `files`.

Do not attach or mention agent instruction files such as `AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, or equivalents merely because they exist; rely on normal project
or runtime discovery.

Attach an agent instruction file only when the task requires inspecting,
modifying, comparing, or transmitting it, the user explicitly requests it, or
its instructions are required and the target would not otherwise receive them.
Skills are separate: attach a required `SKILL.md` only when the task needs it
and the selected definition does not already provide that skill. Ordinary
relevant source, documentation, configuration, and evidence files remain
attachable.

`files` is the single evidence channel. It accepts ordinary paths, reusable
direct-agent result refs such as `result:researcher#1`, and already-known
canonical result references. Copy the exact result ref shown by a completion
into `files` when later work depends on that result.

Example:

```json
{
  "definition": "reviewer",
  "task": "Review the implementation against the approved plan.",
  "files": ["plan.md"]
}
```

The model-facing representation follows Pi's native `@file` convention:

```xml
<file name="/absolute/canonical/path" bytes="123">
contents
</file>
```

A reference-only file uses a self-closing tag:

```xml
<file name="/absolute/canonical/path" bytes="123" />
```

For an ordinary file, `name` is the canonical absolute path and `bytes` is the
observed file size. For a result reference, an embedded file uses the exact
supplied reference as `name`:

```xml
<file name="result:researcher#1" bytes="123">
contents
</file>
```

A result that is supplied by reference keeps both identities in its
self-closing envelope:

```xml
<file name="result:researcher#1" path="/absolute/canonical/path" bytes="123" />
```

A body means the complete submission-time UTF-8 snapshot was embedded. For an
ordinary file, a self-closing tag carries its canonical path and observed byte
size; for a result reference, it carries the supplied logical result name, the
physical path attribute, and observed byte size. File content remains raw text. This
markup frames evidence for the model and is not a security boundary.

`files` is supported by `delegate_agent`, `resume_agent`, `steer_agent`,
`interrupt_agent`, `reply_agent`, `delegate_work`, `resume_work`, `message_staff`,
`message_manager`, `message_chief`, `message_peer`, `notify_owner`, and `await_owner`. For controller actions,
relative paths resolve from the calling controller's cwd; for `await_owner`, they
resolve from the managed agent's cwd. Accepted ordinary filesystem paths retain
canonical absolute-path names; semantic and canonical result refs retain the
exact supplied reference as the model-facing name.

Supplied paths must resolve to readable regular files. Missing, broken,
unreadable, and non-regular paths reject the whole operation. Canonical
duplicates are represented once, with the first occurrence winning.

For `delegate_agent`, deterministic validation and known-input sizing happen
before mutation. The final durable envelope can be sized only after herdr
returns the authoritative pane ID; if the configured `mailboxPayloadLimitBytes`
is then exceeded, `delegate_agent` returns `invalid_request` without delivering a task and
rolls back the exact startup attempt (`rollbackOccurred: true` when
applicable).

For ordinary coordination messages (`message_staff`, `message_manager`, `message_chief`,
and `message_peer`):

- complete strict UTF-8 text is embedded only when the per-file
  `inlineAttachmentLimitBytes` and complete logical-message
  `mailboxPayloadLimitBytes` both fit;
- unsupported, changed, or non-fitting files reject the handoff explicitly;
- the physical 8 KiB coordination record does not limit message content;
  larger accepted bodies are stored separately and verified before Pi
  delivery.

For other operations that accept `files`, file preparation retains its
operation-specific behavior. In particular, managed-Agent mailbox and initial
project-assignment paths continue to use their existing reference behavior.

For those existing preparation paths, complete strict UTF-8 text without NUL
bytes is embedded when it fits. Initial project-assignment text retained as
required evidence can instead be presented using its semantic reference when
it does not fit inline. Explicit Agent attachments that cannot be delivered
completely are rejected; they do not fall back to local paths. Result
references retain their logical name and existing binding behavior.

The fixed 1 MiB mailbox protocol safety ceiling is a separate read limit for
mailbox records; it does not replace the configured admission limit for new
messages.

No file is partially embedded. Explicit Agent and ordinary coordination
attachments deliver only complete supported strict UTF-8 text within the
applicable per-file and complete-message limits; unsupported or non-fitting
content rejects the operation instead of falling back to a local path. Initial
`delegate_work` text attachments are retained as snapshots, and a snapshot that
does not fit inline is presented by its semantic `evidence:` reference.
Previously accepted required evidence can be forwarded by its authorized
semantic reference; the reference alone does not grant access. An authorized
recipient retrieves bounded content with `read_evidence`. Embedded content is a
submission-time snapshot. `files` supplies content or evidence references, not
tools or runtime capabilities.

Files are read through their canonical `realpath` target. Ordinary file inputs
are rendered with that canonical path; result references retain the exact
supplied name so recipients can pass the same reference through `files` again.

## Canonical deduplication

Within any message's `files`, the first canonical occurrence wins.

These can therefore represent one attachment:

```text
./notes.md
/project/notes.md
./symlink-to-notes.md
```

when they resolve to the same physical canonical path. The same canonical path
in caller-supplied `delegate_agent.files` also takes precedence over a definition body
`@file` reference, including when the caller file is reference-only.

Later duplicates are omitted.

## Definition body references

Definition-owned text is composed into the system prompt, not delivered as
assignment evidence. See [Body file references](agent-definition-schema.md#body-file-references)
for syntax, deduplication and precedence and [Runtime prompt order](agent-definition-schema.md#runtime-prompt-order)
for immutable prompt transport.

## Result handoff

Automatic project reports are summary text with no file attachments. A result
reference mentioned in report text is informational; mentioning it does not
itself make the result available, though the Manager may already have its
binding from an earlier handoff. When asking the reporting Lead to revisit its
own result, a Manager can mention the reference in `message_staff.message`
without attaching it. Use `message_staff.files` to transfer relevant readable
local files or result references resolvable on the current Pi branch. A semantic
result reference is resolvable when the branch contains its direct Agent
completion or an explicitly imported binding; already-supplied canonical result
references may also be passed through. A Lead that needs to provide an artifact
for review or onward delegation explicitly sends the evidence through
`message_manager.files`.

A direct-agent completion that has a reusable persisted result exposes an exact
ref such as `result:global-peer-fix#1`. Pass relevant direct-agent results
through `files` using the exact refs shown by the completions:

```json
{
  "definition": "reviewer",
  "task": "Compare both implementation passes.",
  "files": ["result:global-peer-fix#1", "result:global-peer-fix#2"]
}
```

`result:<agent>#<index>` is a globally unique reusable direct-result ref within
the Herdsman durable data root. A completed result published by an Agent is
available through `read_evidence` to that Agent's verified root controller and
Agents in the same ownership tree, even after the producer's mailbox is
cleaned up. This grants read access only; it does not create an attachment or
make task/report text a binding. Other roots, including supervisors of a
different Lead, need an explicit `files` transfer. Indexes are allocated
globally and are never reused. Semantic refs retain their model-facing
identity while Herdsman resolves the artifact through a hidden canonical
binding.

Pass an exact canonical reference through `files` when it was supplied as file
evidence, especially for a transitive handoff:

```json
{
  "definition": "reviewer",
  "task": "Review the implementation described in the supplied result.",
  "files": ["result:550e8400-e29b-41d4-a716-446655440000"]
}
```

`files` accepts ordinary readable regular local file paths, reusable direct
refs in the form `result:<agent>#<index>`, and canonical
`result:<request-id>` references already supplied as evidence. Semantic refs
resolve against the caller's current Pi branch to a hidden canonical binding.
A result reference mentioned only in message text does not establish a reusable
binding. A semantic result reference can be forwarded through `files` when the
current Pi branch contains either its direct Agent completion or an explicitly
imported result binding.

A managed Agent may select semantic result refs for its eventual completion to
its direct owner with `attach_handoff({ files: ["result:scout#21"] })`. This
non-blocking operation selects evidence for completion; it does not send a
separate message or transfer artifact content. Each successful call replaces
the prior selection, and an empty list clears it. The selected binding and
artifact are revalidated at settlement and again before owner delivery. The
owner's completion inventory names refs that were successfully imported;
mentions in completion prose alone never create bindings.
A canonical result reference resolves internally to the normal private result file under Pi
Herdsman's durable data directory; it is still validated, canonicalized, and
deduplicated like any other file. Preserve the exact reference already supplied
as evidence. Do not guess or reconstruct the underlying path.
Completion results live under Pi's agent data directory
(`~/.pi/agent/pi-herdsman/results` by default, respecting Pi's configured agent
directory) rather than the OS temporary directory, so result handoffs are not
subject to temporary-directory cleanup.

Persisted reusable completions are self-describing. Herdsman prefixes the
agent-authored result with source context containing the logical agent label,
agent definition, assignment cwd, and producing Pi session ID when available:

```text
Agent result source: {"agent":"researcher","definition":"scout","cwd":"/project","piSessionId":"<producing-session-id>"}

<agent-authored result>
```

This context is part of the durable result artifact, so it survives semantic-ref
resolution and transitive forwarding through `files`. For a
reference-only result, the provenance is available with the body when the
referenced artifact is read; it is not separately embedded. The context is
informational model evidence, not authorization: an exact session ID or path
does not authorize `resume_agent` without durable ownership ancestry. The normal
completion shown to the owning session
remains unchanged.

Oversized non-completion registered-tool output may additionally expose
`full_output_path` when overflow persistence succeeds. Model-visible content
remains bounded in both cases.

## See also

- [Agent tools](agent.md)
- [Agent-definition schema](agent-definition-schema.md)
- [Delegation](../concepts/coordination.md#direct-delegation)
- [Practical handoffs](evidence.md#share-evidence)
