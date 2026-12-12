# Smoke testing

[Documentation index](../README.md)

These are maintainer acceptance checks for behavior that benefits from a real
Pi/herdr boundary.

Use disposable agents and exact-ID cleanup. Do not disturb unrelated user
workspaces or agents.

## Automated isolated smoke

Configure the smoke model once for the repository:

```sh
git config --local pi-herdsman.smoke-model \
  'provider/model:thinking'
```

Repository Git configuration is shared by linked worktrees by default, so the
same smoke profile applies when a Lead or managed Agent runs the harness from
another worktree. A user-wide fallback can instead be configured with
`git config --global`.

Override it for one invocation with:

```sh
npm run smoke -- chief-tree --model 'provider/model:thinking'
```

Run the harness from an ordinary repository shell:

```sh
npm run smoke
npm run smoke -- herdr-tui
npm run smoke -- continuation
npm run smoke -- chief-tree
npm run smoke -- chief-manager --simulated
npm run smoke -- manager-bootstrap
npm run smoke -- manager-recovery
npm run smoke -- terminal-failure
```

`npm run smoke` runs the default live `herdr-tui` scenario. The runner builds the
current candidate, creates isolated Herdr and Pi configuration/session state,
starts an owned named headless Herdr server, and creates an owned parent
workspace before launching the disposable nested session. It routes commands
only through that generated named session and removes inherited Herdr routing
and managed-Agent identity variables. An already-running or invoking Herdr
session is not used or modified. The runner cleans up only resources it owns.

The candidate Pi uses `--approve` for this one invocation, trusting
project-local files so project Agent definitions can be discovered. This does
not change the user's project trust setting. Pi's normal extension, skill,
prompt-template, and context-file discovery is disabled; the Pi Agent directory,
session directory, and Herdr XDG configuration/state directories remain isolated.
`chief-tree` additionally loads a disposable, root-only Pi probe extension;
managed descendants do not load the probe.

### Deterministic simulated acceptance

The harness also supports an opt-in Pi-native faux provider for these bounded
scenarios:

```sh
npm run smoke -- herdr-tui --simulated
npm run smoke -- continuation --simulated
npm run smoke -- chief-tree --simulated
npm run smoke -- chief-manager --simulated
npm run smoke -- supervisor-agent --simulated
npm run smoke -- terminal-failure --simulated
npm run smoke -- agent-terminal-failure --simulated
npm run smoke -- manager-handoff --simulated
npm run smoke -- manager-merge --simulated
npm run smoke -- agent-crash-recovery --simulated
npm run smoke -- deep-chain --simulated
```

Simulation supplies model decisions only. Pi still runs its real agent loop and
tools, while Herdsman and Herdr perform and record the actual delegation,
continuation, role transitions, process/session lifecycle, and cleanup. The
provider accepts only expected transcript states and requires actual correlated
tool results before producing completion responses. It cannot produce
successful tool results or directly mutate Herdsman or Herdr state. The
simulated-only scenarios use real Pi, Herdsman, and Herdr; they do not replace
live-model acceptance. `agent-crash-recovery` restarts its isolated Herdr server
and reopens the exact owner session with its pending-child parent safely
blocked or unknown. It resolves the original target through an exact persisted
aborted result or one authorized stop receipt, then waits read-only for the
persisted acknowledgment/absence of active work and physical quiescence before
one exact session continuation. It verifies one correlated completed result
and fails closed on incomplete state or process evidence. An advertised
receiverless parent steer is attempted once and must be rejected. The
process/server lifecycle and controller tools are real; the scenario never
uses the default Herdr server. It does not terminate the accepted target while
retaining its pane and therefore does not verify retained-pane crash recovery.
Herdr exposes no supported host-aware process-signal operation in the CLI;
this scenario must not signal or test liveness of a Herdr-reported PID from the
controller process.
Simulated runs do not require model credentials or inference, but retain runtime
compatibility checks, build, isolation, Herdr setup, and cleanup. They are
integration checks, not replacements for real-model acceptance.

[`herdr-core --simulated`](../../scripts/herdr-core-smoke.md) runs ordinary Pi in a
private native Core server with the pinned installations on macOS or Linux. The companion
`herdr-core-supervision --simulated` scenario checks interactive Manager activation,
exact live authority, and normal release in a fresh repository. It also checks
Chief and Chief-started Manager skill loading and exact Agent settlement, and
refuses project evidence outside the Manager's direct Agent evidence scope.
Ambiguous runs retain the private lane without further authority queries or
terminal input.
The ordinary Herdr Core scenario covers basic,
repeated, overlapping and nested delegation without App or the normal Pi
profile. Real-model mode refuses before launch until the harness can use
credentials without risking writes to the normal profile.

`deep-chain` is a simulated-only scenario for nested delegation beyond the
default depth. Its isolated user-wide config raises `maxAgentDepth` to 4, and the
root delegates a chain `smoke-deep-1` through `smoke-deep-4`. It verifies, with
real Pi, Herdsman, and Herdr, that each of levels 1 through 3 holds the
delegation tool while the level-4 Agent at the limit does not, that each
Agent's completed result reaches its direct owner, and that the leaf's marker
bubbles up through every level to the root's final message. The level-4 Agent
also escalates one `await_owner` to its level-3 owner, which answers with
`reply_agent`, and the scenario asserts both calls. It asserts
completion and result delivery. It also samples the root's rendered status
tree and requires every level to be shown there at some sample before the chain
finishes. That catches a root that learns of Agents it did not launch only on its
10-second refresh: the level-4 leaf is visible for about 4 seconds, so it is
missed unless a refresh happens to fall inside that window. It does not assert
timing, and a level that lives longer than 10 seconds would be shown either way.

`manager-merge` is an independently invoked simulated Manager integration
acceptance scenario; it is deliberately not part of the GitHub validation
workflow or any default/every-PR smoke loop. It uses real Pi, Herdsman tool
registration, Herdr, and an isolated local repository with no remote. The
assigned managed Lead uses Pi's real `bash` tool to commit source work. The
primary checkout then receives an independent target-side commit, making the
histories diverge without a content conflict. The scenario verifies actual
Manager `integrate_branch` calls/results: conflict-free divergent branches
produce a verified two-parent merge. Before generic teardown it
checks that the exact source worktree is gone, its active assignment record is
retired, its Lead workspace is absent, and the primary `main` worktree remains.
Only model decisions are scripted; Git, Pi tools, Herdsman, and Herdr behavior
are real. Merge permission is enabled only in the scenario's isolated
Herdsman configuration.

Nested Agent completions arrive asynchronously through Herdsman's normal
`pi.sendMessage(..., { triggerTurn: true, deliverAs: "steer" })` path. Pi
normalizes these custom results as user messages in the provider transcript.
The faux rules require the exact delivered Agent-result message and its
correlated successful tool call before returning completion markers; the smoke
assertions independently verify the persisted tool and session evidence.
For a separate external Git checkout-absence check, the maintainer-only
`manager-recovery --manager-external-removal` variant reuses the same disposable
lifecycle and passive-notice assertions. It revalidates the exact owned checkout,
branch, workspace, and isolated Git repository before non-forced Git worktree
removal. The default `manager-recovery` invocation retains Herdr removal. These
are separate acceptance invocations; neither adds a production setting or
proves pending retirement delivery across Manager replacement.

`manager-recovery --simulated` remains unsupported and fails immediately.
`manager-bootstrap` is live-only: it starts from a disposable marker-bearing
non-Git workspace, invokes `/manager`, verifies the native confirmation shows
the exact target before approving it, then checks the empty root commit, fresh
same-session Herdr repository identity, and one correlated first project
delegation. It also verifies the marker remains in the primary checkout and is
absent from the resulting linked worktree. It does not use `manager-merge` as a
bootstrap substitute.
`--simulated` cannot be combined with `--model`. Without
`--simulated`, the configured or explicitly selected live model remains in use;
there is no fallback between modes. `terminal-failure` uses the same native
faux fixture for its disposable Lead's controlled partial response and terminal
error, while its Manager remains on the selected live model unless the whole
scenario is explicitly simulated. `agent-terminal-failure` verifies that a
real managed Agent's native Pi terminal execution failure settles as a failed
assignment and reaches its exact owner; partial assistant text is not accepted
as successful assignment content. It does not establish replay guarantees for
arbitrary tool side effects. `manager-handoff` verifies that an assigned Lead's
ordinary project message is retained while the Manager role is absent and
delivered after Manager mode is reentered in a new role generation, without
retiring or changing the project assignment. It does not test complete Pi
session replacement, worktree retirement, or passive retirement notices.
Project-message delivery may be replayed after ambiguous delivery and Manager
replacement as described by [ADR 0016](../adr/0016-consume-project-messages-after-manager-delivery.md);
this scenario does not establish universal exactly-once transport or tool
side effects.

The available scenarios are `herdr-tui` (nested delegation and candidate-extension
propagation), `continuation` (persisted Pi-session continuation across managed
generations), `chief-tree` (current Chief/session_tree behavior),
`chief-manager` (Chief starts and recovers a Manager and shuts down staff),
`supervisor-agent` (Chief direct Agent delegation, completed result delivery,
and role exit), `manager-bootstrap` (real confirmation of Git initialization in
a disposable non-Git primary workspace followed by first delegation and
same-session Herdr verification), `manager-recovery` (Manager delegation, review messaging,
`stop_lead`, verified pause/resume with an intact checkout, Manager turnover
with a pending project message, verified missing-worktree retirement without
recreating the assignment, and refusal to resume retired work),
`agent-terminal-failure` (managed-Agent terminal failure settlement and exact
owner delivery), `manager-handoff` (project-message retention during Manager
absence and delivery after role reentry), `manager-merge` (Manager-driven
no-remote fast-forward, untouched divergence refusal, Lead-driven
reconciliation and validation, and exact automatic assignment/worktree
retirement), `agent-crash-recovery` (full isolated Herdr server restart,
exact owner-session reopen, safe pending-child projection, verified recovery
receipt, and same-session new-generation continuation; it does not exercise
retained-pane crash recovery), and
`terminal-failure` (assigned-Lead terminal failure and project reporting).
`terminal-failure` creates an isolated Manager project and exactly assigned
Lead, selects the isolated native faux `terminal-error` model only for that
Lead, and exhausts Pi's bounded native retry after partial assistant output
followed by a controlled retryable error. It verifies real final error
settlement, one actionable project failure report, and preservation of the
exact Lead, assignment worktree, and session without success handoff or tool
replay. The provider fixture, project definition, retry settings, and evidence
files remain within the smoke isolation. For live acceptance the Manager
continues using the configured smoke model; simulated acceptance scripts only
its intended `delegate_work` action and report acknowledgment. This scenario
is a single acceptance invocation and is never automatically retried.

`chief-tree` records ordinary Lead, Chief, and post-`session_tree` tool
snapshots and verifies Chief differs from Lead while selecting a pre-Chief
branch restores ordinary Lead tools. It does not
replace the broader manual Chief supervision checks below.

`chief-manager` requires `--simulated`: model responses are scripted, but Pi,
Herdsman, Herdr, and Git run for real in isolation. It checks that the model
receives the current workspace snapshot. It prepares a repository without
opening a workspace, opens a Git workspace and a non-Git workspace, verifies
reuse and rename, and checks that `list_environment` reflects the results.
Chief starts an ordinary Lead in the non-Git workspace and starts a Manager
after opening the Manager's primary workspace. Repeating the Manager start
does not create another pane or process. The scenario uses targeted
`stop_hierarchy` to stop that Manager and its assigned Lead while the ordinary
Lead in the non-Git workspace stays running.
It checks that the assignment, worktree, and saved Lead history survive, and
that a mismatched Manager recovery reference blocks both startup and resume.
Exact Manager recovery must reopen the original history under a new PID.
The Manager's human shutdown must stop an ordinary Lead it genuinely supervises
with no Manager-owned Agents, leaving the Manager running. Chief's human shutdown
must stop the resumed Manager, other staff, and owned Agents while leaving Chief
running. After recovering the Manager again, the scenario requests complete
shutdown and checks externally that both Manager and Chief exit. It does not
contact a remote Git host or test interactive Git bootstrap or live-model decisions.

For runtime changes to settlement or tool selection, verify cancellation does
not deliver partial assistant text as a successful result and verify the
explicit tool allowlist excludes a disposable forbidden MCP probe. The
`tool-policy-diagnostic.mjs --provider-tools-check` diagnostic exercises the
provider-tool name extractor, while `--dispatch-check` runs Pi's native agent
loop with a forbidden tool call and verifies it cannot execute. For the full
runtime check, load the diagnostic extension with a disposable
`mcp__policy_probe__forbidden` tool as described in
[Customizing bundled agents](../guides/customizing-agents.md); verify it is
absent from the explicit allowlist's active and provider tool sets and remains
available only when the allowlist is omitted.

Each scenario is one acceptance invocation. Smoke reports immediate failures,
inactivity stalls, and hard timeouts separately. Provider-backed stages allow
longer silence because Pi persists ordinary messages at `message_end`; local
control transitions use a shorter inactivity budget. Read-only observations
may tolerate brief transient failures, but smoke never retries a mutation whose
delivery is ambiguous. Failure diagnostics and cleanup are bounded. A failed
scenario is never automatically rerun and converted into a pass: success means
one successful invocation.

Live smoke requires a configured smoke model or an explicit `--model`
override. Live smoke uses real provider credentials and usage. Live scenarios may fail; running one is not
evidence of a pass. It does not replace or reconfigure the installed
Herdsman, copy normal Pi settings or extensions, or run as part of
`npm run validate`. Run selected scenarios according to the change being
verified; `npm run smoke` defaults to `herdr-tui`.

## Peer federation acceptance

Required peer-federation CI runs the shared core acceptance independently for
real containerized Managers (`manager-core`) and ordinary Leads (`lead-core`).
The Manager core enables the existing native Manager auto-activation before Pi
starts and verifies authoritative Manager identity without submitting
`/manager`. The ordinary Lead core starts one Pi session per machine directly
in each root pane; it starts no Managers and performs no pane splits.

Both phases retain the same authoritative role/session checks, remote peer
discovery, correlated request/reply exchange, durable correspondence,
acknowledgment, autonomous assistant completion, and cleanup. Core startup
omits the comprehensive-only result importer, artifact files, and managed-Lead
and researcher profiles.

The comprehensive ordinary-Lead acceptance remains manually available as the
`delivery` phase; it retains concurrent Managers and Ordinary Leads, explicit
`/manager` activation, pane splits, and its artifact, exclusion, delivery, and
recovery checks. The default comprehensive Manager recovery phase likewise
retains explicit `/manager` activation and its existing lifecycle coverage.
Neither comprehensive scenario is replaced by the focused core gate.

Run the focused phases with
`PEER_SMOKE_PHASE=manager-core node scripts/peer-federation-smoke.mjs` and
`PEER_SMOKE_PHASE=lead-core node scripts/peer-federation-smoke.mjs`.
The comprehensive Manager recovery scenario remains the default and is
manually runnable with
`node scripts/peer-federation-smoke.mjs`. Run comprehensive ordinary-Lead
delivery with
`PEER_SMOKE_PHASE=delivery node scripts/peer-federation-smoke.mjs`.
A failed federation invocation is not retried automatically.

## Runtime preflight

Before allocating the Herdr environment, the harness validates installed Node,
Pi, and Herdr versions against the repository's `package.json` runtime
baselines. The owned server's readiness and client/server compatibility are
then checked before creating the parent workspace. A pre-existing Herdr server
or session is not required.

On failure, the runner reports whether setup, scenario behavior, required
evidence, or cleanup failed. It preserves one bounded, allowlisted JSON result
outside the disposable runtime directory with owner-only permissions; raw
prompts, environment variables, transcripts, and pane text are not included.
The result is retained for diagnosis, while successful runs retain no diagnostic
artifact. A final `PASS` is printed only after owned-resource cleanup succeeds.

For troubleshooting, inspect the host runtime and integration status:

```sh
node --version
pi --version
herdr status --json
herdr integration status
```

These commands help diagnose the environment; integration status is not a
separate version contract.

Run focused tests and other intermediate checks before this smoke suite. Do
not format during smoke testing; complete smoke testing and review before the
final formatting and read-only verification sequence in
[Development validation](validation.md).

## Current mailbox contract

For a current managed run, inspect the persisted state, request, ask, and
result records and verify they use protocol version `5` and contain no lifetime
field. Control prompts use the `__PI_HERDSMAN_AGENT_V5__:` marker prefix.

## One-shot definition and session continuation

Delegate a small deterministic read-only task to the `scout` definition. Record
the returned agent, request, session, and pane identities.

Verify:

- one managed agent starts;
- the task is acknowledged;
- the agent completes with exactly one result reaching the owner;
- the terminal result identifies the exact session;
- cleanup removes the agent, pane, mailbox, and runtime;
- the exact Pi session remains available.

Use the exact returned session ID or path for a follow-up assignment:

```json
{
  "session": "<exact session>",
  "task": "Continue the investigation with one short follow-up."
}
```

Verify:

- the same Pi session and session file are used;
- a new agent generation, run ID, request ID, and pane are created;
- the saved logical label is reused exactly (there is no continuation label override);
- the saved conversation context is available;
- the current effective definition configuration is used, with each omitted
  model or thinking field inherited from the immediate controller;
- exactly one result reaches the owner;
- cleanup removes the second agent, pane, mailbox, and runtime.

While the continuation assignment is active, submit another `continue` request
for the same exact session. Verify it fails with
`agent_busy`, creates no duplicate agent or pane, and leaves the active
assignment unchanged. After both assignments finish, `list_agents` must show
no completed idle agent.

## Historical session continuation

Use an exact saved session path or full UUID.

Verify:

- saved definition and cwd are respected;
- the saved logical label is reused exactly;
- session continuation uses the saved cwd;
- current effective agent override values are used for the new agent
  generation;
- the exact session continues.

## Managed-agent tool policy

Launch a delegating managed agent with an explicit ordinary execution-tool
allowlist and ask it to delegate one bounded scout task. Verify that it retains
those ordinary tools and can call all nine coordination tools plus
`await_owner`, then verify that the spawned scout is a leaf with its normal tools
and `await_owner` but no delegation tools. Also verify that role-required tools
are not removed by `excludeTools`.

For a definition with `tools` omitted, verify that launch does not add a
`--tools` option and Pi's configured/default selection remains in effect.
For an explicit `tools` list, verify that Pi receives the selected ordinary
tools augmented with the agent's required role tools. Use the existing
`scripts/tool-policy-diagnostic.mjs` with a disposable
`mcp__policy_probe__forbidden` tool that the explicit allowlist does not select.
Verify that the probe is not active or provider-visible, an attempted forbidden
dispatch cannot execute it, and an allowed control tool remains callable.
With `tools` omitted, verify that the configured probe remains ambient under
Pi's normal selection. The probe is disposable validation infrastructure only.
Confirm result delivery,
integration, and cleanup for all one-shot agents.

## Body reference expansion

Create a temporary global definition with a whole-line body reference:

```markdown
---
name: generalist
bodyMode: append
---

@../temporary-policy.md
```

Use a distinctive instruction in the referenced file.

Verify the agent obeys that instruction through the expanded private prompt.

Afterward remove the temporary definition and referenced file, confirm discovery
no longer lists the temporary definition, and verify no repository file changed.

## `await_owner` round trip

Owner ask/reply remains manual, unautomated coverage.

Give an agent a task whose correct continuation requires an owner choice.

Verify:

1. agent calls `await_owner` alone;
2. owner receives one question;
3. agent becomes `blocked`;
4. owner replies with exact `reply_agent`;
5. reply continues the same assignment;
6. agent produces exactly one final result;
7. no agent/mailbox leak remains.

## Delegating-agent turn ending

Ask a delegation-enabled controller to delegate required reconnaissance when no
other concrete, necessary independent work is known.

Inspect the actual transcript and verify the delegating agent:

- ends its turn after the assignment when nothing else useful is independently actionable;
- does not repeat the delegated reconnaissance locally;
- does not manufacture adjacent analysis merely to remain active;
- does not delegate substantially overlapping reconnaissance to another agent;
- does not poll `list_agents`;
- does not use `inspect_agent`, `read_agent_transcript`, or `steer_agent` merely to check progress;
- does not send "finish", "status", or equivalent progress nudges to a healthy
  agent;
- does not sleep or use another mechanism to keep the turn alive;
- the agent result resumes the controller session;
- integrates the result into one final delegating agent outcome.

## Useful concurrency

Delegate bounded task A and give the controller concrete, necessary independent
local task B.

Verify:

- B proceeds while A is active;
- B does not repeat A's assigned scope;
- once B is sufficiently complete, the controller reassesses instead of
  manufacturing more work;
- if further useful progress depends on A, the controller ends its turn;
- A's result resumes the controller and is integrated.

Also verify a controller with two already-known independent delegated objectives
may delegate A and B before ending its turn. It must not create a third
assignment merely to increase concurrency.

For real-model acceptance, use a controlled, non-mutating external operation
with observable pending and terminal states. Verify that a capable,
non-delegating Agent assigned to obtain the outcome monitors it and reports
observed evidence. Repeat the concurrency check with external monitoring as
B: it should proceed while A is active without polling A or repeating its
scope. With a tool-restricted Coordinator, verify monitoring is routed to an
eligible authorized executor rather than using unavailable tools or reporting
completion early.

Inspect actual tool calls, results, and handoffs. Distinguish an observed
terminal outcome from timeout or interruption. Simulated delivery and prompt
assertions do not establish real-model interpretation.

## Lead command menus

In a lead session with UI:

### Herdsman menu and native command discovery

Open `/herdsman` in ordinary Lead, Managed Lead, Manager, and Chief sessions.
Verify ordinary Lead, Manager, and Chief sessions see seven destinations:
`Lead mode`, `Agents & definitions`, `Stop hierarchy…`, `Project management`,
`Chief coordination`, `Settings`, and `Usage & costs`. Verify Managed Leads see
the same destinations except `Lead mode`. Verify `/herdsman` opens the same menu,
active role state is secondary metadata, and selected-row contextual help updates
in the TUI. Verify `Agents & definitions` lists only `Agent definitions` and `Coordinator profiles`. Open both editors and verify
cancelling returns to the category. Verify `Settings` has `Sessions & agents`,
`Manager`, `Chief`, `Interface`, `Delegation options`, and `Communication`.
In a disposable profile, skip Git confirmation under `Chief` and verify
`Manager` still requires it. Have Chief initialize a fresh local destination,
then restore `Required` and decline a second initialization. Verify the first
repository has an empty initial commit and the second directory was not created.
Check that `Agent terminal
layout` opens the placement selector under `Interface`, and `Agent nesting limit`
is selected first under `Delegation options`. At a normal terminal width, move
to `Delegate Agents to other directories (cwd)` and check the full label,
effective value, and wrapped help. Open a numeric selector and verify that the
current choice remains marked when moving the cursor. For disposable settings,
verify `Use default` removes an override even if it already equals the default.
In ordinary Lead, Manager, and Chief sessions, verify `Lead mode` and `/lead`
open the same selector: `flexible` and `orchestrate`, or the sole bound
profile for a session with a custom Lead definition. Verify selecting a profile
from Manager or Chief enters Lead mode with that profile. For a Managed Lead,
`/lead` shows managed orchestration with no ordinary mode choices. Verify
Managed Leads cannot select ordinary modes or activate Manager/Chief.

Use `npm run smoke -- role-switching --simulated` to exercise slash-command
transitions separately from this manual menu check.

In a disposable Lead session, delegate at least two Agents and verify that
clicking each visible widget row focuses its exact pane. Lower the widget
height so an Agent is omitted. Open Herdr's native Goto picker with the
configured prefix followed by `g`; use the keyboard to find and focus the
omitted Agent. Repeat native keyboard navigation in regular terminal mode.
Select `Stop hierarchy…`, decline confirmation and verify the Agents remain active, then confirm
the stop and verify cleanup. Restore any temporary settings.

Using disposable project data only, fork and clone an assigned Lead and verify
new exact ordinary session IDs, no inherited assignment/Agent ownership or
role/profile policy, and unchanged source identity through tree navigation and
resume. Verify stop/resume preserves assignment and identity. Retire only the
disposable checkout through confirmed Herdr removal; verify managed · retired
and exact-owner recovery without fresh delegation. Exercise unavailable evidence
and verify managed · unavailable denies fresh work. Native history copying does
not create an independent checkout or reset process configuration. Record each
interactive result explicitly; simulated smoke does not prove these checks.
Verify `Default Lead mode` affects a future ordinary session without changing
the current session. Check that `Finish Agents near context limit` and `Start
Manager automatically` show the effective scope and that `Message and file
limits` shows byte sizes without token estimates on the category row.

Navigate to Project management and Chief coordination from the menus. Confirm their
Start, Overview, Refresh profile, and Leave actions use the existing role
behavior. In Pi's command palette, verify `/flex` discovers `/lead-flexible`,
`/orch` discovers `/lead-orchestrate`, `/leave` discovers both role leave
commands, `/stats` discovers `/herdsman-stats`, and `/manager` discovers its
related actions. Enter executes a selected fixed action; Tab completes a command
before its arguments. Verify `/manager-remove` Enter opens pending-removal
review while Tab permits assigned-branch completion. Cancel the confirmation
for `/herdsman-stop` and verify no agent stops. With an active Manager, verify pending-removal review is available. Before
activating Manager, verify repository settings are available for a verified
repository. Using disposable settings, check native grant
confirmation and cancellation for removal and integration permissions, including
inheritance; verify cancellation leaves policy unchanged.

### `/herdsman-definitions`

Verify the native `Agents & Coordinators` menu shows:

- separate `Agent definitions` and `Coordinator profiles` lists, with
  Coordinator profiles distinguished by category;
- contributing source words `bundled`, `global`, `project`, and `private repo`, including
  combinations where multiple sources contribute;
- unpadded definition-name labels, with model, thinking, and provenance as
  secondary metadata, including Unicode names;
- model, thinking, enabled, and details actions for a selected ordinary Agent;
- `Remove local override` for model and thinking;
- selected-row contextual help and width-safe layout in narrow panes.

Coordinator profiles are not Agents. Runtime profiles have Details only;
assigned Lead launch profiles have Model, Thinking, and Details, but no
Enabled action. Runtime-profile definitions reject
launch-only fields such as model, thinking, extensions, skills, and context
inheritance. `/manager-refresh` or `/chief-refresh` refreshes the active profile
after the current turn becomes idle.

Structured `list_agents` should still retain exact deterministic metadata.

Select disposable definitions with bundled, project, global, and private
sources and change their settings. Confirm that project discovery requires Pi
project trust, edits default to the most specific existing source, and users
can choose another existing scope. Missing project/private sources must not be
created. Project edits target worktree files; private edits target clone-shared
files.

Verify unrelated frontmatter and body remain unchanged, `Remove local override`
removes only the selected source's field, fresh definition delegations inherit the
spawning controller's current value, continuations restore the saved session's
value, and running agents are not mutated.

### `/herdsman-placement`

Open the native selector, change to the alternate value, verify, then restore
the original value.

### `/herdsman-stop`

With disposable owned Agents, verify the Lead's owned tree closes while
unrelated execution remains untouched. `active-stop --simulated` also verifies
continuation evidence after the stop. Use `chief-manager --simulated` for
Manager and Chief human shutdown with exact process and session checks.

## Failure diagnostics

Use a disposable invalid resource/launch configuration only when safe.

Verify startup failure:

- settles within the bounded budget;
- reports the stage and best available diagnostic;
- performs exact ownership-safe rollback;
- does not leave a false successful agent.

## Cleanup checklist

After every smoke:

- `list_agents` has no unintended managed agents;
- temporary global definitions are removed;
- temporary prompt/body files are removed;
- disposable herdr resources are closed by exact ID;
- no repository source file changed unless the smoke explicitly required it.

## Project Manager / Chief supervision live matrix

`manager-recovery` is the automated live check for Manager-owned project work,
not for Chief reopening the Manager session. It covers fresh delegation,
project review messaging, pause/resume, Manager
turnover while a project message is pending and its later delivery, missing
worktree retirement without an explicit Herdr removal event, refusal to resume
the retired assignment, exact Pi-session continuity before retirement, and
exact cleanup.

The broader matrix below remains optional exploratory acceptance for supervision
behavior not covered by the automated scenarios. A NOT RUN entry is not a claim
of failure.

The manual checks below are **NOT RUN**, not claims of failure or success.
Automated live scenario results are separate and do not replace these checks.

| Scenario                                                                                                                                                                                                                                                                   | Result  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Ordinary Leads have only their authorized `message_manager` or `message_chief`, managed Leads have `message_manager`, and both have peer tools but not staff tools; Manager has `message_chief` and staff/project tools; Chief has staff and Chief project lifecycle tools | NOT RUN |
| Selecting a pre-Chief Lead branch through `/tree` exits Chief mode and restores ordinary Lead lifecycle/tool state                                                                                                                                                         | NOT RUN |
| Leaving Chief persists `role` plus exact `leadTools`; resume repairs stale restored Chief tools before another model turn                                                                                                                                                  | NOT RUN |
| A legitimate ordinary branch loadout is preserved instead of being overwritten by an older `leadTools` checkpoint                                                                                                                                                          | NOT RUN |
| Persisted Chief resume collision becomes suspended                                                                                                                                                                                                                         | NOT RUN |
| Ordinary losing `/chief` collision remains a lead with its tools and offers Focus/Cancel                                                                                                                                                                                   | NOT RUN |
| Delegating agent and agent retain their current role tools                                                                                                                                                                                                                 | NOT RUN |
| Activate one Chief with `/chief`                                                                                                                                                                                                                                           | NOT RUN |
| Activation refuses a lead with owned or unresolved agent work                                                                                                                                                                                                              | NOT RUN |
| Two exact simultaneous Chief claims have one winner                                                                                                                                                                                                                        | NOT RUN |
| Stale exact lease recovery                                                                                                                                                                                                                                                 | NOT RUN |
| Malformed role, lead state, lease, or descriptor fails closed; coordination publication invalidates stale state and disables actions                                                                                                                                       | NOT RUN |
| Discover leads across multiple workspaces                                                                                                                                                                                                                                  | NOT RUN |
| Exclude managed agents and the active Chief from leads                                                                                                                                                                                                                     | NOT RUN |
| Agent exclusion uses the production validated snapshot and stale/ambiguous generations fail closed                                                                                                                                                                         | NOT RUN |
| Herdr `agent_status` lifecycle normalization is reflected                                                                                                                                                                                                                  | NOT RUN |
| Nested agent aggregation attaches only to the proven lead                                                                                                                                                                                                                  | NOT RUN |
| A blocked agent does not mark its lead `needs you`                                                                                                                                                                                                                         | NOT RUN |
| Duplicate live agents, coordination records, or agent evidence fail closed                                                                                                                                                                                                 | NOT RUN |
| Target disappearance or replacement between list and action is rejected                                                                                                                                                                                                    | NOT RUN |
| Inspect a lead and compare bounded peek evidence                                                                                                                                                                                                                           | NOT RUN |
| Read `read_staff_transcript` when `transcript` is advertised; the action validates the persisted session header, version, and exact Pi session ID; content is bounded and read-only                                                                                        | NOT RUN |
| `inspect_staff` exposes live terminal/process evidence while `read_staff_transcript` exposes persisted conversation/tool evidence                                                                                                                                          | NOT RUN |
| Focus a lead after exact revalidation                                                                                                                                                                                                                                      | NOT RUN |
| Chief `message` to idle, working, or blocked leads                                                                                                                                                                                                                         | NOT RUN |
| Two Chief messages queue and arrive once and in order                                                                                                                                                                                                                      | NOT RUN |
| A quarantined message does not block a new message to the same lead                                                                                                                                                                                                        | NOT RUN |
| Leads retain descendant ownership after a Chief `message`                                                                                                                                                                                                                  | NOT RUN |
| Ordinary Lead `message_chief` reaches the active Chief                                                                                                                                                                                                                     | NOT RUN |
| Managed Lead can use nonblocking `message_manager` for timely Manager coordination before its normal result handoff                                                                                                                                                        | NOT RUN |
| Routine information waits for the automatic result; timely messages and later results are not deduplicated                                                                                                                                                                 | NOT RUN |
| Metadata publication failure does not remove communication eligibility                                                                                                                                                                                                     | NOT RUN |
| Ordinary lead messages leave lead coordination state unchanged                                                                                                                                                                                                             | NOT RUN |
| Downward message_staff to an active direct report uses Pi steering; non-supervisor inbox traffic remains deferred                                                                                                                                                          | NOT RUN |
| Receiver restart delivers each queued message once                                                                                                                                                                                                                         | NOT RUN |
| Accepted-before-delete crash deduplicates without reinjection                                                                                                                                                                                                              | NOT RUN |
| Failed delivery/acceptance retains the queued record                                                                                                                                                                                                                       | NOT RUN |
| Transient authorization lookup failure retains the queued message                                                                                                                                                                                                          | NOT RUN |
| Stale lease, wrong sender/generation, duplicate identity, and malformed records fail closed                                                                                                                                                                                | NOT RUN |
| Lead/Chief messages show bounded direction-aware model-visible sender and target identity                                                                                                                                                                                  | NOT RUN |
| Queued inbox records are ordered by `createdAt`, then ID                                                                                                                                                                                                                   | NOT RUN |
| Resume with a free or occupied lease                                                                                                                                                                                                                                       | NOT RUN |
| Confirm `/chief-leave` without mutating supervised leads                                                                                                                                                                                                                   | NOT RUN |
| Suspended Chief retains no Herdsman authority tools                                                                                                                                                                                                                        | NOT RUN |
| Descendant `working`, `settling`, and `blocked` states remain exact; counts report `active`, `blocked`, and `total`                                                                                                                                                        | NOT RUN |
| Chief rows separate `!` attention from lifecycle: `●` working, `◐` blocked, `?` unknown, and `◉` delegated active descendants                                                                                                                                              | NOT RUN |
| Empty-roster Escape closes the native custom UI                                                                                                                                                                                                                            | NOT RUN |
| Empty-roster Ctrl+C closes the native custom UI                                                                                                                                                                                                                            | NOT RUN |
| Real terminal arrow sequences navigate the visual order                                                                                                                                                                                                                    | NOT RUN |
| Space switches overview to peek and Escape/Space returns without nested custom UI                                                                                                                                                                                          | NOT RUN |
| Ctrl+C closes from peek                                                                                                                                                                                                                                                    | NOT RUN |
| Enter focuses the lead and closes the overview                                                                                                                                                                                                                             | NOT RUN |
| Background refresh redraws the open overview                                                                                                                                                                                                                               | NOT RUN |
| Ambient and overview rendering stay within the supplied width                                                                                                                                                                                                              | NOT RUN |
| Named herdr sockets independently support one Chief each                                                                                                                                                                                                                   | NOT RUN |

Named herdr socket independence remains **NOT RUN** in this manual matrix.
See [Validation](validation.md) for the repository test gate.
