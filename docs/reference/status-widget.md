# Status widget

[Documentation index](../README.md)

The TUI status widget shows work and attention states. It is advisory, not
assignment or control authority.

```text
● manager · example-project
├─ ● feat/api
└─ ◫ fix/docs
```

| Marker | Meaning                                    |
| ------ | ------------------------------------------ |
| `●`    | Working                                    |
| `◐`    | Blocked                                    |
| `◌`    | Starting or settling (rows)                |
| `○`    | Idle or done                               |
| `◉`    | Idle or done with ongoing delegated work   |
| `?`    | Unknown                                    |
| `×`    | Lost                                       |
| `◫`    | Paused project work                        |
| `!`    | Conflict or build mismatch (see row label) |
| `>`    | Selected (not a lifecycle state)           |

See [Navigation](#navigation) to focus sessions, [Height limit](#height-limit)
to configure the display, and [Git indicators](#manager-git-indicators) to
interpret branch statistics.

**On this page:** [Role and ownership](#role-and-ownership-presentation) · [Height](#height-limit) · [Supervision](#supervision-rows) · [Git indicators](#manager-git-indicators) · [Navigation](#navigation) · [Lead execution](#lead-execution) · [Agent rows](#agent-rows) · [Refresh](#refresh)

## Role and ownership presentation

The widget is a local, display-only projection of exact managed agents plus
controller-local transient starting assignments.

The header's leading symbol is an advisory activity indicator: `●` means local
Pi execution is working, `◐` means it is blocked on a UI prompt, `○` means it
is idle, and `?` means local execution could not be observed. `◉` means the
local session is idle while a fresh, verified owned Agent or supervised staff
member is working, starting, settling, or blocked, directly or below a report.
A blocked Lead keeps its own `◐` while its idle Manager shows `◉`. A count of sessions
alone, stale data, or incompatible evidence cannot trigger `◉`. The marker
updates on Pi lifecycle events and does not authorize actions or change
assignment status. Existing Agent lifecycle, freshness, project-work, and
navigation indicators remain separate.

It does not replace mailbox assignment/result authority.

An active Chief's supervision widget shows its current direct reports
(Managers and ordinary Leads without an active project Manager). An active
Manager's widget shows a work-centric branch projection. Both can append an
`Agents` subtree for the current session's own Agent hierarchy, using the same
Agent rows as the ordinary Lead widget. Supervised staff and their Agents do
not become owned Agents of the supervisor. Chief's complete overview, peek,
and focus behavior is documented in the [command reference](commands.md#project-manager-and-chief).

The `Agents` group appears when owned Agent rows exist or their observation is
stale or unavailable. A fresh empty Agent snapshot leaves the supervision view
unchanged. The group preserves nested Agent ownership and is a presentation
label, not a navigation target. Agent observation and supervision observation
have independent freshness: failure of one does not discard the other's view.

Chief shows live observations, not the Manager's durable assignments. Under
each Manager, two or more compatible Leads observed in the same verified
workspace share a heading. Singletons, incompatible Leads and observations
without certain placement stay separate. A heading uses a shared workspace
label, a unanimously observed branch, or the workspace ID. Neither a branch
nor a path establishes membership. Live Lead counts exclude incompatible
reports; Agent totals include the Manager's own Agents and the compatible
Leads' descendants. These children do not become Chief control targets.

```text
● chief · 1 manager
└─ ◉ repo · 2 live leads · 4 agents incl. descendants
   └─ feat/x · 2 live leads · observed
      ├─ ◉ lead · Build
      └─ ○ lead · Research
```

Selection and lifecycle remain separate: `>` means
selected, `●` means working, `◐` means blocked,
`◌` means settling or starting, `○` means idle or done, `?` means unknown, and
`×` means lost. An idle or done Lead with ongoing delegated work uses
`◉` in accent styling. Lifecycle labels use success for working, accent for
starting and settling, warning for blocked and unknown, error for lost, and
muted for idle and done. The current session's role is
rendered in the theme's normal text color and bold; context and ancestor
breadcrumb segments remain muted.

## Height limit

The global `statusWidgetMaxRows` preference bounds the total ambient widget
height, including the header and any overflow line. It defaults to 8 and
accepts integers from 1 through 100; change it in Settings or the global
[configuration](configuration.md). A limit of 1 shows only the header. When
rows are omitted and at least two lines are available, a non-interactive
overflow line indicates that more content exists.

Manager and Chief share one budget across supervision and owned Agents. A
scoped line such as `└─ … 3 more · /manager` counts omitted work and sessions
(including Agents), not workspace or Agent headings. It uses `├─` before a
following Agents group and shortens at narrow widths. When space is tight,
limits of 2 or 3 favor supervision. From 4 lines, the widget reserves space
for the Agents heading and its first Agent together when present. A workspace
heading never appears without a visible child.

The limit changes presentation only: complete snapshots, ownership, focus
authorization, refresh cadence, expanded overviews, and model-facing context
are unaffected. Only displayed eligible rows can be clicked. A changed setting
is picked up through the existing render and reconciliation lifecycle; it does
not introduce immediate cross-process synchronization.

## Supervision rows

Chief's header shows only nonzero categories (`manager`, `direct lead`), or
`no reports`. Manager's header shows the project name and lists managed
branches as work, including work without live Leads.

### When Coordinators appear

An eligible Lead or Manager can appear in its supervisor's widget as soon as
its live session has initialized. For example, an ordinary Lead opened in a
Manager's project can appear before its first prompt. Starting a conversation
does not create a second entry for that session.

When a Coordinator exits, its live entry disappears. An existing project
assignment stays recorded and can appear as paused work when a successful
observation finds no matching live Lead. An uncertain observation is not
enough to mark work as paused.

Turning off peer communication does not hide supervised Coordinators. See
[Communication settings](configuration.md#peer-communication) and
[Staff tools](staff.md).

### Different builds and build mismatch

A different build does not by itself hide verified direct staff. Inspection
and native focus depend on independently verified identity; ordinary messages
additionally require a compatible messaging protocol. Control still requires
an exact build match. The staff tools and supervision context show the
available actions separately from build and messaging information.

Observation-only build-mismatch rows may still appear as `!` and `build
mismatch` when staff authority is not verified for an action. Ambiguous or
conflicting evidence is not a confirmed build mismatch. Nested Leads never
become direct staff targets through visibility. See [Navigation](#navigation)
for the separate requirements for focus.

### Manager work and telemetry

The Manager represents a managed Lead once, on its assignment row. Ordinary
Leads sharing the verified workspace of exactly one active or paused assignment
appear beneath it, with their own activity and focus targets. The Manager's
own workspace sessions appear at Manager indentation. Other or uncertain
sessions stay flat. Conflicting claims remain separate. Paused assignments
follow current work and flat sessions, with their own children.

```text
◉ manager · repo  ⎇ main
├─ ◉ feat/x  9m 0s  32%  +721 -92
│  └─ ○ lead · Research
└─ ◫ fix/y
○ lead · Planning
```

When available, managed work rows can append the Lead's active herd-run elapsed
time and Pi's current context percentage:

```text
● manager · pi-herdsman
├─ ● feat/foo  14m  61%
└─ ◫ fix/other
```

Elapsed time is the same active herd-run interval shown by the ordinary Lead
widget; context is Pi's current context percentage. Both are best-effort
presentation metadata and unavailable values are omitted. Under width pressure,
elapsed is dropped before context. Manager work status remains distinct from
the live Lead's runtime state. Chief rows receive matching theme styling but do
not show these telemetry columns. A stale Manager snapshot suppresses elapsed
telemetry while retaining other available metadata such as context percentage.

### Row labels

Routine Manager work is symbol-only: active work uses the verified Lead's
lifecycle marker, or muted `·` when no verified Lead is present; paused work
uses muted `◫`, distinct from an idle/done Lead's `○`. Exceptional states keep
their complete labels: blocked, unknown, and lost describe the verified Lead's
runtime state; project unknown and conflict use `?` and warning-colored `!`;
independently verified build incompatibility uses `!` and `build mismatch`.
These concise labels are presentation only and do not change work status or
focus eligibility. Role labels are lowercase; user names keep their case.
Ordinary rows use `lead · name`, omit context percentages and remove only a
known workspace label prefix. Duplicate names receive session suffixes.
Flat sessions without a workspace heading or Manager workspace anchor, including
Chief singleton children, show the observed branch first (`feat/x · lead · Research`).
Without a branch they use the workspace label, or just `lead · name` if neither
is known. This context does not determine grouping or focus.

Chief direct and nested Leads likewise use one marker before the identity;
only blocked, unknown, lost, and incompatible-build rows add explanatory text.
The ordinary Lead Agent widget retains a single animated/static lifecycle
marker. It adds aligned text only for blocked, unknown, and lost Agents, while
its ambient header summarizes nonzero working, blocked, transitioning,
unknown, and lost categories as `● N  ◐ N  ◌ N  ? N  × N` (starting and settling share
`◌`). If no Agent needs an attention label, the state-text column disappears;
when attention is present, routine rows keep its blank alignment. Consequential
confirmations continue to use descriptive lifecycle counts.
Ordinary Leads supervised by the Manager are shown separately from project
work, with a supervised label; they are not treated as managed work. A Manager
can inspect an eligible direct report through the overview, independently of
mouse focus/navigation. Branches are display handles; exact session identity is
revalidated for control actions.

### Manager Git indicators

Eligible Manager work rows can show net tracked textual additions and
deletions from the unique merge base of the local Manager and Lead revisions to
the Lead's current worktree contents. Additions use the theme's success color
and deletions its error color; zero values remain muted. These local PR-style
comparisons are advisory and may differ from GitHub's PR diff when bases differ.
The comparison includes committed, staged, and unstaged tracked changes without
double-counting them; untracked files do not contribute numeric totals. `*`
means the assigned checkout is dirty, including untracked changes. Thus `±0*`
means the verified comparison found no net tracked differences but the checkout
is dirty; `±0` means it found no net tracked differences and the checkout is
clean. A changed-file count such as `2f` is used when files changed without
textual line counts, such as binary-only changes. These are net worktree
contents, not cumulative effort or proof of merge readiness.

#### Comparison base

For an attached branch, both Manager rows and verified managed Lead headers
first use the repository-local `branch.<name>.herdsman-base` target when it
contains exactly one valid `refs/heads/...` or `refs/remotes/...` ref. The
target is resolved at each sample, so parent advances, rebases, and local
retargeting take effect without changing assignment identity. If the setting
is absent, Manager comparisons use the observed primary-checkout revision and
managed Lead comparisons use `main-worktree/HEAD`; detached HEAD uses the same
defaults. A configured target that is malformed, duplicated, self-referencing,
missing, or otherwise unavailable suppresses numeric totals rather than
falling back. Branch and dirty-state indicators remain available. This
comparison metadata is advisory and never controls integration or removal.

#### Branch changes and missing statistics

Unavailable or ambiguous ancestry suppresses numeric totals. If a Lead switches
branches in its assigned worktree, `↪` followed
by the checked-out branch distinguishes that mutable Git branch from the
original assignment branch shown as the row's clickable handle. Branch-switch
metadata and Git suffixes are not clickable; the assignment handle continues to
target the same exact managed Lead. Git statistics (including the dirty marker)
are anchored at the right edge of Manager work rows when available; branch,
elapsed time, and context percentage flow naturally on the left.

No Git suffix means the optional observation is unavailable or has not yet
been sampled; it does not mean the checkout is clean. Sampling is best-effort,
with a minimum interval of about 30 seconds between attempts. Under width
pressure, Manager work rows prioritize complete available Git statistics over
context percentage and excess branch-name width. The assigned branch is
truncated as needed while preserving a recognizable clickable fragment. If the
complete Git summary cannot fit alongside essential identity information, it
is omitted rather than partially displayed; other optional metadata may use the
released space. The branch remains the navigation target; its suffix is not
clickable. Git indicators are advisory display values only and do not
establish project status, authority, or integration readiness.

#### Manager's own checkout

The Manager header independently shows the Manager's own checkout branch and
dirty state next to the project name when space permits, for example `⎇ main*`. This observation does not
depend on having managed worktree rows; it is separate from the branch and
comparison values shown on those rows. Header and worktree observations share
the existing sampling pass. A stale or unavailable supervision snapshot hides
the suffix. The optional header suffix is omitted or its branch shortened when
the terminal is too narrow; complete numeric totals take priority over the
branch when both are available.

### Set a stacked branch comparison

When work is created from an explicit branch base, Herdsman can set its
comparison target automatically (see [delegate_work](staff.md#delegate_work)).
To set, inspect or clear the advisory target manually:

```sh
git config --local --replace-all \
  branch.feat/child.herdsman-base \
  refs/heads/feat/parent
git config --local --get-all branch.feat/child.herdsman-base
git config --local --unset-all branch.feat/child.herdsman-base
```

Hosted pull-request retargeting does not update this setting. An unavailable
configured parent suppresses numeric totals; the comparison does not establish
hosted PR intent or integration readiness.

### Lead Git indicators

Ordinary Leads show their checkout's current branch and dirty state without
numeric diff totals, for example `⎇ main` or `⎇ feat/x*`. Untracked files make
the checkout dirty; ignored files do not. Detached `HEAD` is shown as
`⎇ detached`, and an unborn named branch such as `main` remains visible even
before its first commit. If Git cannot provide a valid observation, the suffix
is omitted.

An assigned managed Lead can show its checked-out branch alongside the local
PR-style comparison in its header, for example `⎇ feat/x +245 -52*`. Numeric
totals remain available only while the exact managed session has a currently
verified assignment; without that evidence, independently observed branch and
dirty state can still be shown without numeric totals. A branch switch changes
the displayed Git branch, not assignment identity. A verified clean zero diff
is `±0`; an ordinary Lead never shows `±0` because no comparison is made.

The suffix is right-aligned, advisory, and non-clickable. Sampling uses the
existing minimum interval of about 30 seconds. Stale or unavailable status
snapshots hide it. Under width pressure, complete managed totals are preserved
before attempting a recognizable truncated branch; the optional suffix is
omitted if it cannot fit without displacing required header information.

Manager and managed Lead widgets share the same branch-specific target
resolution, merge-base, and net working-tree comparison semantics, but sample
independently in their own processes. Their
separate caches and schedules may therefore show temporarily different
observations. Lead sampling is triggered by the existing status reconciliation
and has a minimum interval of 30 seconds; it adds no timer or filesystem
watcher. Agents and Chief headers do not receive these indicators.

## Installation

The widget is installed only when the current session has a valid supported
herdr/Pi identity and Pi is in TUI mode.

A root Lead receives the ordinary owned-Agent widget. A Manager or Chief sees
its exact owned hierarchy in the supervision widget, including proven nested
Agent descendants; staff supervision never adds a Lead's Agent tree.

A valid managed leaf can receive an identity-only header.

A delegation-enabled agent can receive its direct-agent counts and rows.

Unmanaged or invalid agent environments do not receive the managed widget.

## Refresh

Ordinary status refreshes on explicit requests and controller or Herdr
invalidations, with a 10-second reconciliation while its TUI presentation is active.
Herdr events invalidate the view; presentation-only events refresh status but
do not trigger health scans.

Full Chief/Manager supervision observation is event- and local-invalidation-
driven, with a 10-second reconciliation while active TUI supervision is
enabled. The Manager elapsed-time widget redraws every two seconds for
presentation, without acquiring a new authoritative snapshot.

## Navigation

In Pi's fullscreen TUI, click a visible Agent or supervision-tree row to focus
its current live pane. Click a visible ancestor segment in an Agent breadcrumb
to focus that exact Lead or Agent; the current identity segment is not a
navigation target. On a managed Lead, click `managed` to focus the Manager
currently assigned to the exact project. On an ordinary Lead, click `flexible`
or `orchestrate` to focus its verified Manager, or the Chief if there is no
Manager. An ambiguous or unverifiable Manager never redirects to Chief.
Click the Manager's `manager` header label to focus the active Chief. Chief
has no parent. These actions require a backend with Herdr pane focus; the
ordinary Core widget does not offer them. They are also unavailable
in regular terminal/scrollback mode, which retains normal terminal selection.
For keyboard navigation, regular terminal mode, or Agents omitted by the
widget's height limit, use Herdr's native Goto picker (`prefix+g`, with
`Ctrl+B` as the default prefix) or its existing pane navigation. The
`/chief` and `/manager` overviews remain available in their respective roles.

### When navigation is unavailable

Navigation does not grant coordination authority. Agent targets are checked
against the caller's durable ownership ancestry; Manager targets for project
control require the Lead's current exact project assignment. Direct-report
inspection and messaging use their own fresh supervision authorization;
focus/navigation alone grants neither. Chief-visible nested Leads do not grant
staff actions. A visible truncated Manager project-work branch can focus its
exact verified Lead only for a fresh, active row; only the rendered branch
segment is clickable, not its status suffix. See [Build mismatch](#build-mismatch)
for focus on incompatible rows. Paused or conflicted project
work, lost or unresolved sessions, stale projections, omitted entries, and
targets without a uniquely verified live Herdr pane are inert.

When you click a staff row, Herdsman checks that the selected Coordinator still
matches the live session and placement shown in the widget. If the session
has changed or cannot be verified, Herdsman rejects navigation rather than
focusing a different process. Reopen the Manager or Chief overview and select
the current entry.

In a combined widget, Agent and staff rows use their respective verification
paths and independent freshness checks. An Agent row requires a fresh,
available Agent snapshot, a unique Agent session, and a fresh exact-owned
live-pane verification on click. Agent rows remain clickable when their labels
are truncated at narrow widths. Starting, unknown, and lost Agent rows and the
`Agents` group heading are inert. Stale supervision does not by
itself disable an otherwise eligible owned-Agent target, or vice versa.

Headless mode has no UI-only periodic supervision observation. Explicit and
model-context refreshes still acquire fresh state. A refresh failure never
mutates mailbox/control eligibility.

## Lead execution

An ordinary Lead's header may include its verified effective execution mode:
`· flexible` or `· orchestrate`. Dedicated Managed Lead sessions show
`managed`, `managed · unavailable`, or `managed · retired` according to current
verified authority, retaining their identity when assignment evidence is missing.
For example:

```text
● lead · managed
```

The execution label is presentation only, not authority. Ordinary modes are
shown only for initialized ordinary sessions with a valid selected profile.
Managed uncertainty is displayed as unavailable, never as an ordinary mode. The label appears separately from Agent ownership ancestry; a Lead with
descendants retains an ownership breadcrumb such as `lead → implementer` and
renders execution as contextual metadata, never as an added breadcrumb segment.
The complete label is omitted when it cannot fit rather than being partially
truncated. A manually continued exact assigned session remains marked managed;
the selected launch definition is not used to derive the marker.

Example:

```text
● lead → implementer → scout
```

The breadcrumb uses validated definition/agent ancestry. Its root uses the
verified current owner role (for example, `lead`, `manager`, or `chief`); when
role evidence is unavailable or ambiguous, managed-Agent ancestry shows `?`
rather than guessing. Other owner/controller displays may use a neutral label.

Delegating-agent and leaf panes can append a compact summary of their current
Pi active tools as muted bracketed metadata after the current identity.
Ordinary tool names retain Pi's order. Multiple Agent ownership coordination
tools are collapsed into one Agent-tools display token. This is presentation
only: `ownTools` and Pi's active-tool state remain exact.

When width is limited, complete metadata items are omitted before breadcrumb
identity is shortened; tool names are not rendered as partial fragments.
Operational header state has priority over tool metadata. Lead Pi sessions do
not show this metadata.

If an ancestor cannot be proved, it is shown explicitly as `?` rather than
guessed:

```text
● ? → scout
```

## Header counts

Example:

```text
● lead  2 working · 1 blocked · 1 settling
```

The header reports exact non-zero lifecycle states in the order `working`,
`blocked`, `settling`, `starting`, `unknown`, and `lost`. `starting` is a
presentation-only count for controller-local assignments that have begun
startup but have not yet become active or terminal. It is not mailbox state,
or control authority.

Before the first successful refresh, the header says `unavailable`.

After a later refresh failure, the widget retains the last valid snapshot and
marks the header `stale`.

Header refresh staleness is not agent inactivity.
Stale and unavailable labels use warning styling. Freshness is prioritized
over counts and optional metadata: when width permits, the identity is
shortened to retain the freshness label. At extremely narrow widths, the label
may itself be truncated. Identity-only Agent headers retain freshness without
Agent counts. Stale Agent herd-run and row elapsed values use the snapshot's
observation time (`refreshedAt`), and are omitted when `refreshedAt` is absent.
Agent inactivity metadata remains independently reported.

## Agent rows

Every visible agent is rendered in a stable tree. Siblings are sorted by
logical label and use Pi's `├─`, `└─`, and `│` connectors.
The row shows the agent definition and its exact logical agent label
separately. The tree contains only agents in the controller's proven ownership
projection; unrooted, ambiguous, or cyclic durable ancestry is not attributed to
the herd.

### Row columns

Rows share globally aligned columns for state, elapsed time, compact model,
thinking, context percentage, and optional inactivity. Context is shown as a
percentage without a `ctx` prefix. Responsive layouts drop the task first,
then elapsed time, then context percentage; the same column choice is used for
every row. The task is the rightmost elastic field and is kept only when it has
useful room before it is truncated.

Lifecycle labels and static activity glyphs use the canonical markers and
semantic theme colors described above. The fixed-width Agent activity column
animates only working and starting rows, and only for a fresh, available
snapshot; settling is static, as are blocked, unknown, lost, and every row in a
stale or unavailable snapshot. A stale snapshot continues to show its last
observed lifecycle state, but elapsed values do not advance past that
observation.
While a controller-local start remains pending, an authoritative `settling`
row is presented as `starting` so launch and request handoff remain visually
continuous. A fresh, available snapshot can also show `starting` for an
authoritative `unknown` row during a verified handoff. The live Agent must
match the pending launch generation, and any registered runtime must match
its identity. Herdr can report work before an active request is recorded, or
idle while the exact pending request is active. Before runtime registration
and request activation, Herdr can also report the exact Pi session while its
native lifecycle is still `unknown` and interactive readiness has not been
reported. This changes only the display, not the authoritative state or
available actions. Unverified identity, stale observations, request mismatches,
and unresolved errors do not qualify for this override. The pending start ends
when the exact request is observed working or blocked, or reaches terminal
completion. A verified stop with
successful cleanup, startup failure or rollback, session restart, and
shutdown also clear transient startup state.

### Unresolved Agents

The normal widget retains owned `lost` and fail-closed `unknown` rows because
they represent durable unresolved generations whose physical state is either
proven gone or not safely provable. A terminal result is followed by cleanup;
the widget does not retain an idle completed agent.

## Optional metadata

Rows can include best-effort:

- task;
- elapsed time;
- compact model;
- thinking;
- context percentage;
- agent type/display metadata.

These fields are not control authority.

The renderer preserves identity/state information before truncating task text
and bounds every output line by visible Unicode width.

The widget is a compact projection of active-tool state, not an authoritative
or exhaustive tool inventory.

## Agent inactivity

A `working` agent can expose an advisory inactivity marker based on durable
Pi-observed activity, after ten minutes without qualifying progress.

This is distinct from header `stale`, which means the widget failed to refresh
its latest snapshot.

Neither kind of staleness changes agent control state. For an unresolved
interrupt, the Agent row can show the pending phase and whether it is overdue
instead of the ordinary inactivity advisory. Status can update while the owner
is busy; model-facing attention waits until the direct owner is idle and the
condition is rechecked. Descendant visibility does not grant direct control.

See [Interrupt recovery](agent-states.md#interrupt-recovery) for phase timing.

## See also

- [Agent states](agent-states.md)
- [`/herdsman-definitions`](commands.md#herdsman-definitions)
- [Recovery](../guides/recovery.md)
