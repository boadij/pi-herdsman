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
**Chief**, then select **Projects directory**.
Changing it does not move or create repositories. The projects directory is
not a filesystem permission boundary.

Observed Manager status is not proof that no Manager exists.

## Prepare a repository, open a workspace, and start a Manager

```text
Open a workspace for the primary checkout at ~/Projects/example, then start
a Manager in that workspace.
```

These are separate operations. Ask Chief to initialize or clone a repository
if you need a checkout, and to open a workspace only when you want one.
Repository preparation does not open a workspace or launch Pi. If Chief
needs to initialize Git, it asks you to confirm the exact path by default.
To preauthorize future local initializations, choose **Settings > Chief > Confirm Git initialization**,
select **Skip confirmation**, and confirm. This applies to any valid local
path, including creating a missing directory outside the projects directory.
Existing files are not committed, and the Manager setting is independent.
Choose **Require confirmation** to restore prompting for future operations.
Pi applies target project trust; Chief's trust is not inherited.

To clone a known project into a separate checkout, specify the new destination.
Chief can use the discovered checkout's configured remote; uncommitted
changes and local-only branches are not cloned.

Chief can open an existing primary checkout, linked checkout, or non-Git
directory. To change a workspace's display label, ask Chief to rename it.
Renaming preserves its native ID and does not change supervision.

A new Manager requires a verified primary Git workspace. To select its launch
profile, specify an optional Manager definition. See
[Coordinator customization](customizing-coordinators.md#named-manager-launch-profiles)
and [Chief project lifecycle](../reference/staff.md#chief-project-lifecycle).

## Start an ordinary Lead

Ask Chief to start a Lead in an existing verified workspace when a project
assignment is unnecessary. For example, open an independent inspection
session in a known workspace. Chief uses the workspace ID, not its display
label; it does not initialize Git or create a Manager assignment.

An eligible Lead in a Manager's project becomes supervised by that Manager,
not by Chief. Chief cannot attach an initial message to a launch it will not
directly supervise. See [Chief project lifecycle](../reference/staff.md#chief-project-lifecycle).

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

If Chief reports `resume_required`, ask it to resume in the project's primary
workspace in the same Pi profile that saved the session. If that workspace
is not open, ask Chief to open it first. Recovery reopens the exact
conversation in a new process and preserves assignments and worktrees. It
does not automatically restart subordinate execution.

If a Manager is already running in the current scope, Chief reuses it
instead of launching another. Another Pi profile or Herdr socket can hold
the same physical repository's exclusive Manager authority without being
visible as a supervised report. Do not start a replacement when identity or
launch evidence is uncertain.

If the account authority store cannot be inspected, Chief cannot confirm
that no competing launch exists. For a storage transition diagnostic, see
[Offline Manager authority transition](recovery.md#offline-manager-authority-transition).

If cloning partially fails, inspect the reported destination
before retrying. For an unsettled launch or recovery mismatch, inspect the
exact session and pane where available. See
[Chief project lifecycle](../reference/staff.md#chief-project-lifecycle).

## Stop supervised execution

Ask Chief to stop a verified, directly supervised Manager or ordinary Lead
subtree, or all supervised staff, only when that is your intent. Chief
requires explicit interactive confirmation for every shutdown scope,
including when you also ask it to exit. Shutdown preserves assignments,
Git branches, worktrees and saved conversations. It does not retire project
work or prove that all execution stopped when the result is partial or blocked.

See [Hierarchical shutdown](../reference/staff.md#hierarchical-shutdown)
for scope and outcome details. Use `/chief-leave` to leave Chief mode
without requesting hierarchical shutdown.

## Close a workspace

Chief does not offer workspace closure. Herdr's native close can terminate
processes, and Herdr 0.9.5 cannot make closure conditional on the process
state or worktree-group membership that was inspected. If you intend to close
a workspace yourself in Herdr, first settle supervised execution and check
for other work and any linked workspaces in the closure scope. A workspace
disappearing from discovery does not prove that execution stopped gracefully.

## Reference

- [Commands](../reference/commands.md#project-manager-and-chief)
- [Staff tools](../reference/staff.md)
- [Coordination](../concepts/coordination.md)
