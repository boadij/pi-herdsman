# Chief supervision

[Documentation index](../README.md) · [Project orchestration](project-orchestration.md)

Use Chief to coordinate multiple projects in the current Herdr runtime. Chief
supervises Managers and eligible ordinary Leads without an active project
Manager. It does not directly control assigned Leads or their Agents.

## Start Chief and discover projects

Run `/chief` in an eligible ordinary Pi session. Chief receives a fresh,
bounded snapshot of open workspaces, projects, and observed Manager status
when a run starts. Ask Chief for more detailed discovery when needed:

```text
List my workspaces and project folders, and show which Managers are active.
```

To change the scan and default clone root, open **Settings**, choose
**Manager & repositories**, then select **Projects directory**.
Changing it does not move or create repositories.

Observed Manager status is not proof that no Manager exists.

## Open a project

```text
Start a Manager for ~/Projects/example.
```

Chief can also clone an explicit HTTPS or SSH repository and prepare its
primary workspace. Ask to clone only if you do not want Pi to start yet.
Review any initialization confirmation for the exact path. Pi applies target
project trust; Chief's trust is not inherited.

To run work in an independent clone of a known project, specify the new
destination. Chief can use the discovered checkout's configured remote;
uncommitted changes and local-only branches are not cloned.

The optional Manager definition selects the launch policy for the new exact
session. See [Coordinator customization](customizing-coordinators.md#named-manager-launch-profiles)
and [Chief project lifecycle](../reference/staff.md#chief-project-lifecycle).

## Start an ordinary Lead

Ask Chief to start a Lead in an existing verified workspace when a project
assignment is unnecessary. For example, open an independent inspection
session in a known workspace. Chief uses the workspace ID, not its display
label; it does not initialize Git or create a Manager assignment.

An eligible Lead in a Manager's project becomes supervised by that Manager,
not by Chief. Chief cannot attach an initial message to a launch it will not
directly supervise. See [start_lead](../reference/staff.md#chief-project-lifecycle).

## Coordinate across projects

```text
Ask each project's Manager to report readiness for the shared API change.
Have eligible Managers coordinate interface dependencies directly.
```

Chief resolves cross-project priorities and decisions. Managers retain
project-level scope and acceptance; Leads retain technical decisions.
Use the normal reports and delivery paths rather than polling them for
progress. For exact targets and authority, see
[Direct-report projection](../reference/staff.md#direct-report-projection).

## Recover a Manager

If Chief reports `resume_required`, ask it to resume using the reported
local checkout in the same Pi profile that saved the session. Recovery
reopens the exact conversation in a new process and preserves assignments
and worktrees. It does not automatically restart subordinate execution.

If a Manager is already running in the current scope, Chief reuses it
instead of launching another. Another Pi profile or Herdr socket can hold
the same physical repository's exclusive Manager authority without being
visible as a supervised report. Do not start a replacement when identity or
launch evidence is uncertain.

If cloning partially fails, inspect the reported checkout and workspace
before retrying. For an unsettled launch or recovery mismatch, inspect the
exact session and pane where available. See
[Chief project lifecycle](../reference/staff.md#chief-project-lifecycle).

## Stop supervised execution

Ask Chief to stop a verified Manager subtree or its supervised staff only
when that is your intent. Shutdown preserves assignments, Git branches,
worktrees and saved conversations. It does not retire project work or prove
that all execution stopped when the result is partial or blocked.

See [Hierarchical shutdown](../reference/staff.md#hierarchical-shutdown)
for scope and outcome details. Use `/chief-leave` to leave Chief mode
without requesting hierarchical shutdown.

## Reference

- [Commands](../reference/commands.md#project-manager-and-chief)
- [Staff tools](../reference/staff.md)
- [Coordination](../concepts/coordination.md)
