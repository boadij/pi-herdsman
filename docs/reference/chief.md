# Chief tools

[Documentation index](../README.md) · [Chief supervision](../guides/chief-supervision.md)

Chief operates on verified repositories, workspaces and its supervised hierarchy.
For shared observation, targeting and messaging, see [Staff tools](staff.md).

## Chief project lifecycle

These sequential tools require current, verified Chief authority when called.

The table describes Herdr TUI placement. With [experimental Herdr Core](../guides/herdr-core.md),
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
placement, not staff. Use [`list_staff`](staff.md#list_staff) for actionable staff targets.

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
