# Recovery

[Documentation index](../README.md)

Most problems can be resolved from the Pi session that owns the affected work.
The status widget and error message help you decide whether to wait, answer a
question, repair configuration or recover an existing assignment.

## Find the right recovery path

| What you see                                | Where to start                                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Pi works but cannot delegate                | [Configuration and profile errors](#configuration-and-profile-errors)                                                            |
| Agent asks a question                       | [Blocked](#agent-is-blocked)                                                                                                     |
| Agent finished but remains visible          | [Settling](#agent-is-settling)                                                                                                   |
| Agent seems stuck                           | [Health attention](#health-attention)                                                                                            |
| Agent cannot be identified or disappeared   | [Unknown](#agent-is-unknown) or [lost](#agent-is-lost)                                                                           |
| Provider or model error                     | [Model execution failed](#model-execution-failed)                                                                                |
| Agent fails to start                        | [Startup failure](#startup-failure)                                                                                              |
| Lead stopped or Manager disappeared         | [Resume assigned work](project-orchestration.md#pause-and-resume) or [recover a Manager](chief-supervision.md#recover-a-manager) |
| Running Coordinator missing after an update | [Refresh Coordinator discovery](#coordinator-is-missing)                                                                         |
| Clicking a staff entry fails                | [Refresh Coordinator discovery](#coordinator-is-missing)                                                                         |
| Staff target rejected after a fork          | Ask your Manager or Chief to rediscover staff in the new session.                                                                |

## Configuration and profile errors

Open `/herdsman-definitions` and inspect the affected definition and its
source layers. Repair the reported configuration problem, then reapply the
appropriate profile:

| Profile                    | Command             |
| -------------------------- | ------------------- |
| Flexible Lead              | `/lead-flexible`    |
| Orchestration-focused Lead | `/lead-orchestrate` |
| Active Manager             | `/manager-refresh`  |
| Active Chief               | `/chief-refresh`    |

An ordinary Flexible Lead may still work directly in Pi when delegation is
unavailable. If its optional profile could not load, only the saved native
Pi tool selection is available; intended profile exclusions may not apply.
A failed explicit refresh retains the previous valid policy. Assigned and
supervisory sessions have stricter recovery boundaries.

See [Coordinator definitions](../reference/agent-definition-schema.md#coordinator-definitions)
for exact resolution behavior.

For configuration problems following a build change, see
[Migration after a build change](#migration-after-a-build-change).

## Migration after a build change

After a build-change notice, run `/skill:herdsman-upgrade` for an automatic,
read-only assessment of relevant changes and their impact on your installation.
The notice is advisory; unknown build history does not prevent useful inspection.

Ask the agent to carry out any recommended changes, or give it a specific task
such as "migrate my configuration" or "fix this Manager startup error". Your
request authorizes the ordinary work needed to complete it. The agent takes
reasonable precautions, explains consequential risks, respects your decisions,
and verifies the result. See the [upgrade skill](../../skills/herdsman-upgrade/SKILL.md)
for its maintenance guidance.

After updating, use [`/herdsman-version`](../reference/commands.md#herdsman-version)
to verify the loaded build. That identity tells you what Pi is running, not
what is installed on disk. A successful `/reload` can still leave Pi running
the old build when the extension was replaced at the same path. If the loaded
build is not the intended one after reload, finish or safely pause affected
work, restart the Pi process, and verify the loaded build again.

If the skill is unavailable, the current role lacks the tools for maintenance,
or Herdsman cannot initialize, open a standalone Pi session. Use `pi list`
and the configured package source to locate the actual installation directory
for your Pi profile. Substitute that directory for `$PACKAGE_ROOT` below;
it is a placeholder, not a Pi or Herdsman setting.

```sh
pi --no-extensions --no-mcp --skill "$PACKAGE_ROOT/skills/herdsman-upgrade/SKILL.md"
```

Run `/skill:herdsman-upgrade` to assess the installation or ask for the
specific repair. This session uses native Pi tools and does not require
Herdsman to start. For inspection only, optionally add
`--tools read,grep,find,ls` at launch. Tool selection is not a filesystem
sandbox. Use standalone maintenance only with appropriate access; it does not
expand the authority of an existing restricted role. If Pi itself cannot
start, use Pi's own installation and recovery procedures first.

## Offline Manager authority transition

Manager authority is shared by all local Pi profiles and Herdr sockets under
one OS account. Herdsman refuses to use the account store if the old authority
subtree exists (even if empty) or its absence cannot be verified. Herdsman
does not move the store on startup. If the old subtree is verifiably absent,
there is nothing to transfer; a safe empty old parent alone is not a blocker.

1. Resolve the canonical home of the actual OS account, not an overridden
   shell `HOME`. Inspect the types, ownership, permissions, and contents of the
   source and destination and their ancestors without following redirects:
   - Source: `<OS account home>/.pi-herdsman/manager-authority-v1`
   - Destination: `<OS account home>/.pi/agent/pi-herdsman/account/manager-authority-v1`
2. Stop all Chief and Manager processes and outstanding launch execution
   under that account, across every local profile and socket. Prevent older
   builds from relaunching and ensure every participating profile will load the
   new build before operations resume. Explain any remaining uncertainty about
   writers and agree with the user how to keep affected operations inactive.
   Idle sessions that cannot write during the transfer need not be closed.
   User confirmation can help establish a maintenance window, but does not
   make known competing writers safe. A durable reservation may remain
   unsettled even when no execution is running; preserve it rather than
   deleting it based on age.
3. Require an absent destination and safe target ancestors. On POSIX, the
   directories must be account-owned and not group- or other-writable; a mode
   such as `0755` is acceptable. The store path must use real directories, not
   symlinks or junctions. Reconcile unexpected or unsafe contents before
   proceeding. Prefer a verified backup outside both active namespaces,
   preserving the source inventory, file bytes, metadata and literal symlink
   targets. Prepare any missing destination parents privately. A requested
   transfer authorizes these ordinary precautions; if a backup is impractical,
   explain the risk and offer a way to keep the original recoverable.
4. While quiescent, prefer renaming the whole `manager-authority-v1` subtree
   on the same filesystem. Do not overwrite or nest it in an existing
   destination. Across filesystems, copy to a non-active staging path, verify
   it, then publish to the absent destination. Verify the published store
   before retiring the source. If verification or retirement is uncertain,
   stop and preserve both copies; the old subtree blocks startup. Preserve
   keys, launch origins, profile identities, locks, and `.unsettled` records unchanged.
5. Confirm the destination matches the verified source, paths and permissions
   are valid, and the old subtree is absent. If desired, remove the old
   `.pi-herdsman` parent only with an empty-directory removal such as `rmdir`;
   leave unrelated files alone. Restart only the intended build, verify the
   loaded build in each participating profile, and resume exact sessions using
   the existing recovery and launch reconciliation checks.

If both stores exist or a transition was interrupted, inspect and reconcile
the evidence before continuing. Do not automatically merge or overwrite either
store. Downgrading across this storage boundary requires a reverse offline
transition with all writers stopped and evidence verified
against the older build's contract. The guard cannot prevent an older binary
from recreating the old store later; mixed-version operation is unsupported.

## Coordinator is missing

An eligible Lead or Manager can appear in its supervisor's overview before
its first prompt. If an expected Coordinator is missing:

1. Check that the session is still running and has initialized successfully.
2. After a Herdsman update, [verify the loaded build](#migration-after-a-build-change)
   and restart Pi if reload did not adopt the intended build.
3. Reopen the Manager or Chief overview to check the current staff.

If clicking a staff entry fails, the session may have changed since the
widget was rendered. Reopen the overview and select the current entry. See
[Status widget navigation](../reference/status-widget.md#navigation).

You do not need to enable peer communication for Manager or Chief supervision.
A missing live Lead does not mean its project assignment is gone. Check the
existing assignment before starting replacement work.

## Health attention

Herdsman notifies the owning session when work needs attention. You can ask
your Lead to explain the notification and check the evidence.

| Situation                            | What you can ask for                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| Long-running work is making progress | Let it finish.                                                                  |
| The direction needs to change        | Ask the Lead to steer the Agent.                                                |
| The current operation needs to stop  | Ask the Lead to interrupt it and continue the assignment with new instructions. |
| You want to abandon the assignment   | Ask the Lead to stop the Agent.                                                 |

A stale notification is not proof of a hang. Repeated notifications may
reflect the same unresolved condition, not a new failure. Steering may
remain queued until the running operation reaches a safe boundary.

For example, "Check why the validator is taking so long. If it is still
running the expected build, leave it alone."

See [Health attention](../reference/agent.md#health-attention) for timing,
diagnostic evidence and available controls.

## Agent is `blocked`

An Agent may be waiting for an answer, its own Agents, or an external
condition. If you see a question in the owning conversation, answer it
there. The same assignment can then continue.

If there is no question, ask the owner to explain what the Agent is waiting
for. Starting another assignment is not a way to unblock it.

## Agent is `settling`

The Agent's result or cleanup is still being processed. Normally you can
continue other work while Herdsman finishes automatically.

If an error persists:

- A result artifact may no longer be accessible. Restoring access to the
  same artifact allows delivery to retry.
- A `result_error` means the result could not be durably saved. Follow the
  reported recovery action before starting replacement work.

See [Settling](../reference/agent-states.md#settling) for the exact state
and persistence behavior.

## Model execution failed

A provider or model error is not successful completion, even if some
response text is visible. Cancellation is a separate outcome.

1. Open the affected conversation or its owner's failure report.
2. Check whether edits, commands or external actions already took effect.
3. Repair the underlying problem, such as authentication or model access.
4. Ask the owner to continue existing work where recovery is available.

For assigned Leads, use the Manager to continue live work or resume the
paused assignment. Herdsman does not automatically replay tools or restart
failed work. See [Assignment reports](../reference/staff.md#assignment-reports)
and [Agent results](../reference/agent.md#result-delivery-and-errors).

## Agent is `unknown`

Herdsman cannot establish the Agent's exact identity or current control state.
This can happen after an interrupted launch, process changes or incomplete
session evidence.

The Agent is protected from control operations until its identity can be
verified. A quiet terminal or missing pane is not enough to establish that
execution has ended.

Ask the owning session to refresh its observations and explain the reported
error. Avoid manually removing panes or deleting state to bypass the check.

### Continuing assigned work with an unresolved Agent

You can still ask your Lead to continue unrelated work if it can establish
that the unresolved Agent cannot conflict with it. For example, an unknown
implementation Agent should not be replaced by another writer in the same
scope, but independent documentation work may still be safe.

See [Unknown state](../reference/agent-states.md#unknown) for the exact
ownership and control boundaries.

## Agent is `lost`

Herdsman has verified that the expected execution is gone, but the
assignment is still unresolved.

Ask the direct owner to close the lost generation safely. Once the stop is
verified, the owner may continue the saved Pi session if eligible or start
new work as appropriate. A lost Agent is not a completed assignment, and
Herdsman never automatically restarts it.

See [Lost and unknown states](../reference/agent-states.md#unknown) and
[Session continuation](../reference/agent.md#resume_agent).

## Inactivity advisory

A working Agent may be marked stale after two minutes without qualifying
progress in its last observed assistant response, or ten minutes without
qualifying progress in ordinary execution. Long tool operations can
legitimately take longer.
See [Health attention](#health-attention) for the recovery options.

## Interrupt is still pending

An accepted interrupt does not mean the original operation has stopped or the
replacement has started. Check whether it is waiting for acknowledgment,
settlement, or continuation. The status widget can show the advisory while the
owner is busy; model-facing attention waits until the direct owner is idle.
After 60 seconds in a phase, the interrupt is overdue. This does not trigger
another interrupt, stop, or restart. An acknowledgment timeout does not prove
the request was undelivered.

Use available inspection evidence instead of sending another interrupt or
steer. If you intend to abandon the assignment, ask the exact direct owner to
stop it. Stop requires the usual checks and closes any applicable descendant
cascade child first. After verified teardown, an eligible resume starts a new
bounded assignment; it does not replay the pending replacement.

If the direct owner's session is frozen or absent, its own scanner cannot
report or act. For a managed Agent owner, that Agent's direct owner can observe
and act on it under the normal ownership rules. For an unavailable Coordinator
owner, use existing supervision or human focus and recovery paths. A Manager
supervising a Lead does not acquire access to that Lead's Agent details or
controls. There is no independent watchdog if all relevant sessions are frozen.

## Startup failure

Check the error message and any reported launch stage or terminal evidence.
If it mentions extension loading, inspect the effective Pi package and
extension configuration. If it mentions Herdr readiness, check shell startup.

A timeout does not establish that Pi has exited. Herdsman only removes
startup resources it can identify safely.

## Coordinator startup recovery

An explicit supervisor launch must match its current launch authorization,
exact Pi session, and Herdr placement. A failed authorization check does not
fall back to native restoration. Restarting Pi in an existing session is not
an explicit launch: a retained startup record does not authorize the restarted
process. After an update or restart, verify the loaded build and refresh
Coordinator discovery. Restoration still depends on verified session identity,
role, placement, and current authority, with no unresolved competing execution.
Manager recovery also checks repository-scoped authority and launch state.

Use the existing operation through the responsible supervisor: `resume_work`
for an assigned Lead, `resume_manager` for a saved Manager session, or
`start_coordinator` for a Chief-launched ordinary Lead. A retry can reuse the
exact Coordinator if it can verify current readiness and the requested
operation permits reuse. Recovery preserves the existing assignment and exact
Agent ownership. It does not stop, transfer, or relaunch a managed Agent just
because its owner restarted, and it does not bypass build compatibility checks
for managed execution or messaging.

Herdsman can set aside validated startup evidence that cannot conflict with
the operation, leaving its record unchanged. Unknown scope is not proof that
a record is unrelated. To retire an absent launch, Herdsman must verify in
fresh Herdr observations that the original pane is absent and no matching
execution appears elsewhere, and rule out dispatch by the previous launcher.
During native Lead restoration in a different pane, the current Pi process
does not count as a conflict if Herdr reports its exact saved session and
placement and verifies that Pi leads that pane's foreground process group.
If the Herdr server cannot provide that process evidence in Pi's PID namespace,
or has not registered the current session, restoration preserves the record
and refuses. This exception does not apply to supervisor recovery or a restart
in the original pane.
Settlement requires current authority and an unchanged record. A timeout,
reported failure, expired record, incompatible build, or missing Agent listing
does not by itself prove absence or justify deleting the record.

If a surviving pane's execution cannot be verified, even in the same pane
after a restart, Herdsman preserves the evidence and does not stop the occupant
or launch a replacement. Ask the responsible supervisor or operator to inspect
the exact session and pane in the initiating Herdr runtime, establish ownership,
and resolve the conflict before retrying. Do not delete startup records to
force a retry.

## `pane_not_ready`

Herdr panes need to reach a shell prompt without interactive setup questions.
For example, an automatic shell-update prompt can prevent an Agent from
starting.

With Oh My Zsh, add this before sourcing Oh My Zsh:

```zsh
[[ ${HERDR_ENV:-} == 1 ]] && zstyle ':omz:update' mode disabled
```

This disables automatic update checks inside Herdr only. You can still run
`omz update` manually.

If startup still fails, inspect the reported `pane_readiness` stage and
terminal diagnostic. Fix the underlying startup problem rather than adding
delays or automatically answering prompts.

## Cleanup or rollback failure

The error may report both the original failure and a cleanup problem.
Keep both when reporting the issue. The `nextAction` field may identify
what needs to be resolved before another attempt.

See [Rollback](../reference/errors.md#rollback) for details.

## Emergency shutdown and stop failures

Ask the owning session to explain the failed stop. Herdsman may preserve
an Agent or its parent when it cannot safely close all affected execution.

For emergency cleanup, run [`/herdsman-stop`](../reference/commands.md#herdsman-stop)
and review the confirmation. Lead stops its owned Agents; Manager stops its
verified project Lead subtrees and owned Agents; Chief stops its verified
staff subtrees and owned Agents. Your session stays open, and project
assignments, checkouts, branches, history, and recovery references remain.
If settlement is partial or blocked, inspect the listed remaining execution
before retrying.

> [!WARNING]
> This can discard active work or pending results. A successful stop does
> not guarantee that the saved conversation can be continued.

See [Stop Agent](../reference/agent.md#stop_agent) and
[Session continuation](../reference/agent.md#resume_agent).

## Historical session failure

Ask the original owner to continue a saved Agent session. When a completed
result offers a reusable continuation reference, you can refer to that
result in your request.

The saved session must still be eligible: its definition, ownership and
current assignment authority are checked. A conflicting active generation
must finish or be safely stopped first. Recovery preserves the saved
conversation, but does not replay unfinished work.

See [resume_agent](../reference/agent.md#resume_agent) for supported
selectors and eligibility.

## Native Pi restoration of a managed Agent

Opening a managed Agent's saved conversation using Pi alone does not
restore Herdsman's managed execution environment. In a Herdr-hosted Lead
session, Herdsman quarantines such a restored transcript.

Return to the original Lead to recover the work. History and working-tree
changes remain available. If you want to disable Herdr's automatic Agent
restoration globally, set `resume_agents_on_restore = false` in Herdr.

See [Native Pi restoration](../reference/agent.md#native-pi-restoration)
for scope and limitations.

## Before retrying

When asking your Lead for help or reporting a reproducible problem, include
the error category, operation, affected Agent or session, startup stage,
primary and cleanup causes, and any reported `nextAction`. Remove
credentials and other private details before sharing logs.

## See also

- [Status widget](../reference/status-widget.md)
- [Agent states](../reference/agent-states.md)
- [Errors](../reference/errors.md)
