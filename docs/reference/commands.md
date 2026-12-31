# Commands

[Documentation index](../README.md)

`/herdsman` is the recommended human discovery and control command. Individual
fixed actions are registered independently, so Pi's native fuzzy command
palette can discover them without selecting a namespace first. This is separate
from the structured model-facing Agent tools.

Outside Herdr, `/herdsman` shows setup guidance and `/herdsman-version` reports
the loaded extension build. Management menus require a root-controller Pi
session with UI.

## Usage

| Command                                                                 | Purpose                                |
| ----------------------------------------------------------------------- | -------------------------------------- |
| [`/herdsman`](#usage)                                                   | Open controls and settings             |
| [`/herdsman-version`](#herdsman-version)                                | Inspect loaded build                   |
| [`/herdsman-stats`](#herdsman-stats)                                    | Inspect token usage and cost           |
| [`/herdsman-definitions`](#herdsman-definitions)                        | Inspect and edit definitions           |
| [`/herdsman-designer`](#herdsman-designer)                              | Inspect and edit in a browser          |
| [`/herdsman-placement`](#herdsman-placement) `[tab\|subtree\|split]`    | Choose Agent layout                    |
| [`/herdsman-stop`](#herdsman-stop)                                      | Emergency hierarchy stop               |
| [`/lead`, `/lead-flexible`, `/lead-orchestrate`](#lead-mode)            | Switch or refresh Lead profile         |
| [`/manager`, `/manager-refresh`, `/manager-leave`](#manager-activation) | Switch, refresh or leave Manager       |
| [`/manager-remove`](#worktree-removal) `[<branch>]`                     | Review or request worktree removal     |
| [`/manager-removal-confirmation`](#worktree-removal) `[required\|skip]` | Configure removal confirmation         |
| [`/manager-forget`](#worktree-removal) `<branch>`                       | Forget an eligible orphaned assignment |
| [`/chief`, `/chief-refresh`, `/chief-leave`](#chief-activation)         | Switch, refresh or leave Chief         |

Type `/flex` to discover `/lead-flexible`. Type `/leave` to discover Manager
and Chief leave commands. Type `/manager` to discover Manager-related actions,
or `/stats` to discover `/herdsman-stats`. Press Enter to execute a selected
command; use Tab to complete a command before supplying arguments.

This flat palette is an expert-access path, not a replacement for progressive
discovery. New users should start with `/herdsman`.

`/herdsman` opens the native Pi menu titled with the loaded Pi Herdsman version
and the first 12 characters of its SHA-256 fingerprint. Ordinary Coordinator
sessions see `Lead mode`, `Agents & definitions`, `Stop hierarchy…`,
`Project management`, `Chief coordination`, `Settings`, and `Usage & costs`,
including while Manager or Chief is active. Managed Leads do not see `Lead mode`.
Active role state is secondary row metadata; the TUI updates contextual help
for the selected row.

In the TUI, every Herdsman selection menu supports fuzzy filtering. Type to
narrow the current menu by label, visible setting value, or additional search
terms (including provider/model names). Use Up/Down to navigate, Enter to select,
and Escape to return. Clearing the query restores the full list. Filtering is
local to the open menu, not a search across nested settings. Outside the TUI,
Herdsman retains Pi's native selection prompt.

### Lead mode

`Lead mode` opens the same profile selector as `/lead`. Select a profile to
enter Lead mode from Manager or Chief, or to change or refresh the profile
while already a Lead. `/lead-flexible` and `/lead-orchestrate` select their
respective profiles directly. Ordinary profile changes are saved for the
current session.

If the session is bound to a named Lead definition, the selector offers only
that profile. For example, after switching from a bound `release-coordinator`
Lead to Manager, select `release-coordinator` in `/lead` to return to it.
Direct commands that would replace the binding are rejected.

For a Managed Lead, `/lead` shows `managed`, `managed · unavailable`, or
`managed · retired` according to verified assignment evidence, with no ordinary
profile choices. Managed Leads cannot select ordinary profiles or switch to
Manager or Chief, even after retirement. Use native Pi `/fork` or `/clone` for a
new ordinary session with copied history, not a separate Git checkout or
fresh process configuration. Managed Agents do not switch roles.

Selecting `Agents & definitions` opens `Agent definitions` and `Coordinator
profiles`. Select `Stop hierarchy…` in the main menu for emergency shutdown.
Neither menu depends on live Agent discovery or definition resolution to render.

### Settings menu

| Category             | Setting                                      |
| -------------------- | -------------------------------------------- |
| `Sessions & agents`  | `Default Lead mode`                          |
| `Sessions & agents`  | `Automatic session names`                    |
| `Sessions & agents`  | `Finish Agents near context limit`           |
| `Sessions & agents`  | `Message and file limits`                    |
| `Manager`            | `Start Manager automatically`                |
| `Manager`            | `Confirm Git initialization`                 |
| `Manager`            | `Manage Git branches and remotes`            |
| `Manager`            | `Push Git branches`                          |
| `Manager`            | `Merge accepted branches`                    |
| `Manager`            | `Confirm worktree removal`                   |
| `Chief`              | `Projects directory`                         |
| `Chief`              | `Confirm Git initialization`                 |
| `Interface`          | `Agent terminal layout`                      |
| `Interface`          | `Status widget lines`                        |
| `Delegation options` | `Agent nesting limit`                        |
| `Delegation options` | `Delegate Agents to other directories (cwd)` |
| `Delegation options` | `Agent model overrides`                      |
| `Delegation options` | `Allowed override models`                    |
| `Communication`      | `Peer communication`                         |
| `Communication`      | `Peer federation`                            |

#### Working directory and model selection

[`Delegate Agents to other directories (cwd)`](configuration.md#schema-and-defaults)
is a global Off/On setting. It allows Leads to specify a different working
directory using the optional `cwd` parameter in `delegate_agent`. Without it,
Agents start in the Lead's current directory. Changes apply to subsequent
delegations and model turns without `/reload`. Cross-directory delegation is
limited to ordinary Leads. See
[`Peer communication` and `Peer federation`](configuration.md#peer-communication)
in the Configuration reference.

[`Agent model overrides`](configuration.md#agent-model-overrides) is a global
Off/On setting for fresh delegation. It defaults to Off and does not require
`/reload`. Use `Allowed override models` to prepare a custom selection even
while overrides are Off. When inheriting, the picker checks the currently
available models eligible for overrides under this session's Pi scope. An
unrestricted Pi scope does not narrow that list. Saving without changing that
selection preserves inheritance. Unavailable configured models are shown so
they can be removed.

| Input      | Action                                          |
| ---------- | ----------------------------------------------- |
| Type       | Filter by provider, ID, or name                 |
| Arrow keys | Move the highlight                              |
| Enter      | Toggle a model or select `Use Pi scoped models` |
| Ctrl+A     | Select all models, or all filtered models       |
| Ctrl+X     | Uncheck all models, or the filtered models      |
| Ctrl+P     | Toggle all models for the highlighted provider  |
| Ctrl+S     | Save                                            |
| Esc        | Cancel without changing settings                |

Saving an empty custom selection restores inheritance from the calling
controller's Pi scoped models; it does not block all models. To explicitly
restore inheritance, choose `Use Pi scoped models` in the picker or fallback
selector, then save. The fallback selector also lets you toggle models one at
a time and save or cancel.

#### Default Lead and Manager startup

The default Lead mode applies only when a future ordinary Lead session has no
persisted execution choice; changing it does not change the current session.
`Start Manager automatically` and `Finish Agents near context limit` offer global and trusted-project
choices within each setting, plus a [private repository scope](configuration.md#private-repository-preferences)
for trusted Git repositories. Prefer private repository for personal changes
shared by linked worktrees. Current project edits may change Git status.
Inheritance removes the stored property in the chosen scope. Invalid or
untrusted scoped settings do not prevent global controls from being used. [`Manage Git branches and remotes`](configuration.md#manager-git-management)
and `Merge accepted branches` each offer global and verified repository choices.
[`Push Git branches`](configuration.md#manager-git-push) requires a verified repository and separate approval. Repository permissions are stored
in user-level Herdsman authorization, not project settings. They can be managed
without an active Manager when the repository identity is verified; granting
permission requires interactive confirmation.
`Message and file limits` edits the user-wide limits for `Shared file content`
and `Coordination messages`. The Settings row shows exact sizes; detailed
selectors also show rough token equivalents using four UTF-8 bytes per token.
The enforced limits are bytes, not tokens.

## `/herdsman-version`

`/herdsman-version` shows the version, short fingerprint,
full SHA-256 fingerprint, and path of the extension loaded by this Pi process.
It also works outside Herdr with an interactive UI. The fingerprint identifies
the extension file at load time, not a Git commit or a newer artifact installed
since then.

## `/herdsman-stats`

Shows accumulated Pi-native token usage and cost for the current Pi session plus
transitively owned managed-Agent Pi sessions whose exact persisted identity can
be verified. In an active Manager session, it additionally includes the Lead
sessions named by current durable project assignments and each included Lead's
transitively owned managed-Agent sessions. The Manager's directly owned Agents
remain included.

Usage follows Pi's session accounting across the whole session history,
including assistant responses, model-attributed usage entries, tool-result model
usage, compaction, and branch summaries. Input includes cached and uncached
tokens, with cache writes shown within uncached input.

The Models section attributes assistant responses to their response model,
usage entries to their recorded model, and tool/summary usage to
`Tools/summaries`, sorted by cost.

Repeated references to the same Pi session are counted once. Project assignment
identity selects managed Leads; live Herdr topology is not required, and
retiring an assignment removes it from current Manager stats. When exact
persisted Lead session-file evidence is available, Manager stats open only those
assigned sessions and their durable Agent trees. Missing, conflicting, or
identity-mismatched in-scope evidence marks coverage incomplete rather than
triggering global Pi session discovery. Durable Agent ownership determines each
Lead's Agent tree. Manager aggregation uses the scope-specific warning
`Coverage incomplete: some managed project session usage is unavailable.`
Ordinary usage retains its owned-session warning.

## `/herdsman-definitions`

Opens the native `Agents & Coordinators` category menu with `Agent definitions` and
`Coordinator profiles`. Coordinator definitions are distinguished by category.
Project definitions are included when Pi considers the project trusted.
The list shows model and thinking for launch definitions and flags disabled
Agents. Type `bundled`, `global`, `project`, or `private repo` to filter by
named definition sources.

Opening `Coordinator profiles` also lists misplaced Markdown files directly in
`coordinators/` by filename only, without reading them. Place Lead profiles in
`coordinators/leads/` and Manager profiles in `coordinators/managers/`.
Only `chief.md` is a named profile directly under `coordinators/`.

Open a definition to see effective settings. A `shared` marker means a shared
file supplies that field, not the whole definition. Highlight a setting to see
its source and what `Enter` does. Edits apply to the named definition
at the selected scope. A higher-priority source such as `project shared`
can keep the effective value unchanged when you edit global settings.
Use `Shared settings` to edit shared files or expand `Details…` with `Ctrl+O`
to trace the full source chain.

Edits default to the most specific editable named source (private repository,
project, then global). Editing a bundled-only definition creates a global
override. When multiple targets exist, `Edit scope` lets you choose among them.
Project edits affect the current worktree and may be included in a Git commit;
private edits are shared by trusted linked worktrees in the same clone.

Coordinator profiles are not Agents and remain excluded as
delegation targets. Manager/Chief profiles may nevertheless list ordinary
Agent definitions in `agents` to authorize their own direct delegation.
Runtime-only profiles support `Details`; launch definitions expose applicable
launch configuration and `Details` but Coordinator profiles have no `Enabled`
action. Use `/manager-refresh` or `/chief-refresh` to validate and apply the
active role's definition. Definition files are not watched while a profile is
active.

### Inspect effective instructions

The `Details…` action appends a read-only inspection entry to the normal Pi chat
transcript and closes the Definitions menu. The compact entry reports the
inspection context and preview; use Pi's native `Ctrl+O` expansion to reveal
sequential instruction sections rendered with Pi's Markdown component.
Expanded content occupies its natural transcript height and uses ordinary
terminal scrolling. The inspection snapshot, including applicable context
text, is saved with the Pi session but is excluded from model context. The
compact view reports the effective configuration, definition source count,
selected context-file count, execution context, and preview limitation. The
expanded sections follow known prompt-input ordering; source headers identify
instruction files and known runtime contributions. Definition overlays appear
as concise configuration provenance separate from surviving instruction text. `+` and `-` identify added and removed explicit values;
`~` identifies changed values or body operations. Context files follow Pi's
loader order and the Agent's global/project inheritance settings. Configured
skills and extensions are selections, not proof that those resources loaded.
For an active Lead or Manager, the expanded view uses the verified role-contract
producer and current Pi system-prompt options for known context inputs; ordinary
Lead execution profile text is shown separately. Chief uses its instruction
producer, which includes applicable global user instructions and excludes
ordinary project context. At request time, Chief also retains the native model
identity and Codemode discovery for the current tool loadout when available.
Inactive Coordinator profiles are shown prospectively;
current active contracts are not substituted for them. Managed Lead previews place its append-only definition body and shared guidance
before inherited context, followed by the verified runtime role section when
active. Other session-dependent sections are identified as such. The preview
is not an exact provider prompt: role/session runtime inputs and provider-side
transformations may add content.

#### What the preview shows

The details view shows applicable effective metadata:

- name and description;
- configured or inherited model and thinking for launch definitions;
- declared tool policy and expanded instructions;
- named skills and declared direct delegation when supported by the definition;
- overridden/custom state;
- override/custom source path when relevant.

Bundled implementation paths are intentionally hidden from the human overview.

Structured `list_agents` returns the lean capability roster (name, optional
description, normalized tools/skills summaries, and permitted child names)
alongside live Agent records. It omits definition source paths and raw
configuration. Use the Definitions UI for full configuration details and
source paths; explicitly provisioned skill paths remain in the skills summary.

`/herdsman-definitions` does not probe runtime tool availability.

### Edit launch settings

Selecting an ordinary Agent definition opens:

```text
Model
Thinking
Enabled
Details…
```

Model selection refreshes Pi's registry and stores the canonical provider/model
token. `Remove local override` removes the selected field. Unset model and
thinking rows display `inherit · <current session value>` when the current
value is available. Thinking uses Pi's supported levels when the selected
model is known.

Assigned Lead launch profiles expose Model, Thinking and Details without
`Enabled`. Chief-launched Manager profiles also expose applicable launch
configuration. Runtime-only profiles expose Details. See the
[definition schema](agent-definition-schema.md#coordinator-definitions).

#### Model and thinking selection

The definition editor's `Model` selector lists available models from Pi's
refreshed model registry, plus the locally configured model if unavailable. It
does not use the interactive session's scoped-model list, which remains separate
for Pi's interactive model switcher.

Thinking options use the effective model's supported levels when resolvable,
or Pi Herdsman's validated vocabulary when not.

#### Where edits are saved

The command edits only the selected supported top-level `model`, `thinking`,
or `enabled` line in the selected Markdown source. Values reflect the chosen
scope and effective result. Runtime profiles have no editable frontmatter
action. Edits preserve unrelated frontmatter and the complete body.

Details re-resolves the selected definition when opened, so it reflects current
overlays and body references even if the menu remained open while configuration
changed.

The Definitions UI shows configured or inherited launch settings, not the
execution settings of already-running agents. Model, thinking, and enabled
changes apply to future assignments, not already-running agents or the lead Pi
session. Both fresh delegation and continuation inherit the immediate
controller's current settings for fields omitted from the effective Agent
definition.

`Remove local override` removes only that source's field, allowing the next
lower-precedence value to become effective. It does not necessarily inherit
the active session's setting.

## `/herdsman-designer`

Use Herdsman Designer to trace a setting across definition sources. **Effective**
shows the resulting configuration, not the capabilities of a running session.

- In the Pi TUI, run `/herdsman-designer` and choose **This computer** (first),
  **Local network (LAN)** or **Tailscale**. The `--lan` and `--tailscale` shortcuts
  skip this menu, not the route-specific prompts. Pi RPC supports only the
  no-flag loopback link through notifications. Designer uses the session’s
  working directory, project trust and definition access restrictions.
- In an interactive terminal, run `pi-herdsman-designer [--cwd DIR]`. The CLI
  uses the current directory unless you specify another one. It checks Pi’s
  stored trust decision, so trust granted only for a session does not carry
  over. Press Ctrl+C to stop the CLI.

Choose **This computer** to open a loopback link on the same machine.
**Keep the link private:** it grants access to definitions and all permitted edits
for 30 minutes. Reopening Designer in Pi replaces the previous credential.
Switching routes asks before discarding an active draft. Cancel to save or discard
it in the browser first. If you proceed, Designer closes the old listener before
trying the new route; drafts do not carry over.

In the official container, the standard two-file deployment
(`compose.yaml` followed by `compose.tailscale.yaml`) provisions the Tailscale
Designer route without starting a link or publishing Designer ports on the
Docker host. Append `compose.designer.yaml` to add the Docker-host route and
publish ports 18101 and 18102 on `127.0.0.1`. For direct LAN HTTP or an operator HTTPS proxy, append
`compose.designer-lan.yaml` last. See the
[deployment guide](../guides/container-deployment.md#designer-compose-overlays)
for prerequisites and setup, including how to select or digest-pin the same
image for all Herdsman services with `HERDSMAN_IMAGE`.

The web companion enforces `DESIGNER_WEB_ROUTES` (`tailscale` in the two-file
deployment); Pi's `DESIGNER_CONTAINER_ROUTES` is only a hint, not a permission.
In the local Pi TUI, choose **Docker host** for the published loopback ports,
**Local network (LAN)** for the companion LAN route, or **Tailscale** for the
companion Tailscale route. **This computer** stays on loopback inside the
container. The `--tailscale` and `--lan` flags skip the picker and request
their corresponding routes. A disabled or unavailable route does not fall
back to a native remote listener. Pi RPC remains loopback inside the container.

On a **native host or in a container without the Designer companion**, remote
access uses the native prerequisites and behavior below. Designer does not
automatically provision routes or change tailnet settings.

For **Tailscale HTTPS**, select **Tailscale** or run `/herdsman-designer --tailscale`
and confirm in the local Pi TUI, or run `pi-herdsman-designer [--cwd DIR] --tailscale` in
an interactive terminal. **Serve requests a public certificate for the
host’s DNS name. That name can appear in public certificate-transparency
logs.** The private link still grants all permitted edits.

- Host: use a trusted Tailscale CLI on PATH with its daemon running, an online
  node, HTTPS already enabled by the tailnet admin, operator permission and
  a free Serve HTTPS port. Designer prefers port 443, then automatically
  uses 8443, 10000, 9443 or 10443 when earlier ports are already configured;
  existing services on other ports are preserved, and Designer never resets
  them. If every candidate port is occupied, Serve is withheld. Windows is
  unsupported for native Serve. If you run standalone Pi, put
  a trusted Node.js 22.19 or newer on the Pi process’s own PATH. Installing
  Node elsewhere is not enough. If Designer cannot verify a suitable runtime
  there, it reports that Tailscale Serve did not start or lost verification
  and withholds the Serve link.
- Client: use a browser on an authorized tailnet device with MagicDNS resolution.
  Stop on any certificate warning. Live Serve behavior and client compatibility
  have not been verified.
- Tailnet policy may permit only tcp:443 to this node. In that case another
  device may be unable to reach Designer on a nondefault port even though
  Serve is running on the host; prefer 443 where policy allows it.
- Designer starts a temporary foreground Serve proxy to a loopback-only backend
  on the selected port. It checks the private mount before issuing or renewing access, then polls
  every five seconds after each check. Conflicts, Funnel or mount loss revoke
  access when detected, not necessarily immediately. A dispatched save may
  finish after revocation. Reopen explicitly in Pi to renew before expiry.
- The owner bounds normal expiry and parent-death cleanup while the owner
  itself survives: its deadline or parent-pipe EOF triggers teardown of its
  own child. If the owner itself is forcibly killed, **forwarding lifetime
  is not proven bounded**. The CLI child may survive until daemon purge or
  restart. There is no cross-launch cleanup guarantee.
- Only detection, revocation and the cleanup attempt are bounded while the
  parent remains available. Designer revokes data access first, checks for
  disappearance and reports uncertain cleanup for manual recovery. Inspect
  `tailscale serve status` and stop the stale foreground process. The inert
  backend port is released after bounded checks and another process may reuse
  it while still forwarded. Designer never resets other Serve settings.

For **private LAN HTTPS**, use a trusted network and client:

1. Select **Local network (LAN)** or run `/herdsman-designer --lan` in the local Pi TUI and choose the exact
   address and interface, or run `pi-herdsman-designer [--cwd DIR] --lan IPv4`
   in an interactive terminal. Only uniquely assigned private IPv4 addresses
   (10/8, 172.16/12 or 192.168/16) with a usable interface name and MAC are
   offered. USB Ethernet can qualify. This checks local assignment, not who
   can reach that address. Do not forward or proxy the port.
2. Designer then shows one private HTTPS link directly. The self-signed
   certificate is **not automatically trusted** by browsers. **Stop on any
   certificate warning and never bypass it.** Designer cannot detect browser
   trust or prevent a bypass. If the browser warns, stop and use loopback
   or Tailscale Serve instead of LAN.
3. Use the link only in the intended client on that trusted network. Each
   launch issues a new expiring credential, so reopening needs a new link.
   Browser certificate-warning behavior and other client and platform
   combinations remain unverified.

LAN requires POSIX ownership and permissions, an existing local Pi agent
directory and a trusted OpenSSL with `req -addext` support for first use.
Designer keeps a 90-day self-signed certificate for one IP and its private
key in `pi-herdsman/designer/` under that directory (0700; files 0600).
Never share or sync this directory. Redirected or unsafe storage, expired
or mismatched material and changed IPs are refused, not silently replaced.
Designer rechecks interface identity and certificate validity on requests
and every five seconds; loss closes the listener. It does not configure
firewalls, install trust or fall back to plaintext LAN.

To intentionally rotate an invalid, expired or IP-mismatched identity,
stop **every Designer instance** using the shared user-level
`pi-herdsman/designer/` directory, including both Pi and CLI instances.
Stopping just one may leave another using the same identity.
Verify the host, address and storage path out of band. Remove
only that host’s `key.pem` and `cert.pem` from the directory above, then
remove the empty `designer/` directory. Relaunch and inspect the new certificate before use.
Designer never deletes or rotates an existing identity automatically.

Each launch covers one directory. Without confirmed project trust, only bundled
and global sources are available. Bundled files are read-only. In Core, Leads
can edit only named Agents and `agents/_shared.md`; other Core sessions cannot
edit definitions.

Choose a named definition or shared audience, then a scope. Where permitted,
you can create Agents and custom Lead or Manager profiles, override a named
definition, or add, change or remove shared defaults. Chief accepts only a
global override. To disable a bundled Agent, set `enabled: false` in an override.

- Opening or inspecting a source does not create unsaved work. Designer asks
  whether to save, discard, or stay only when you switch sources with unsaved edits.
- Draft one Markdown file at a time. If invalid definitions prevent the full
  inventory from loading, you can still repair an identifiable, authorized
  source as raw Markdown. Discarding a draft leaves the file untouched.
- Preview resolves the draft without writing it. Check the target file, affected
  definitions and any later overrides. Removing an override exposes the remaining
  layers; deleting the last named source removes the definition. Designer blocks
  deletions that would break known references. Global changes may affect other projects,
  and repository-private changes apply across linked worktrees.
- Save rechecks access, trust, the original file and the previewed impact.
  If the target or impact has changed, review the current sources and preview
  again. Each save changes only one file.
- Suggestions include skills from the active Pi profile, home `.agents`,
  and the trusted project. Extension suggestions do not load or run extensions.
  Model suggestions list configured values first; the Pi catalog does not
  imply account access. Thinking-level support is shown as unknown when the
  effective model cannot be identified in the catalog or differs across
  recipients. Manual entry remains available.

## `/herdsman-placement`

Selecting `Settings` → `Interface` → `Agent terminal layout` opens a native selector showing the effective setting.
When unset, the effective setting is `subtree`.
Explicit values continue to set directly:

```text
/herdsman-placement tab
/herdsman-placement subtree
/herdsman-placement split
```

See [Configuration](configuration.md).

## `/herdsman-stop`

Argument-free, human-confirmed emergency shutdown. Also available from
`/herdsman` → `Stop hierarchy…`. The scope comes from the current verified role:

| Role    | What stops                                                                             |
| ------- | -------------------------------------------------------------------------------------- |
| Lead    | Recursively owned Agents.                                                              |
| Manager | Verified assigned and ordinary supervised Lead subtrees, and the Manager's own Agents. |
| Chief   | Verified supervised Manager and Lead subtrees, and the Chief's own Agents.             |

Confirmation warns that active work or pending results may be discarded.
The command aborts the current turn and stops descendants child-first. It
leaves the initiating session open and preserves assignments, worktrees, Git
branches, Pi history, and recovery references. A partial or blocked result
means execution may remain. Use [`stop_agent`](agent.md#stop_agent) for normal
targeted Agent control.

`Project management` offers `Start Manager mode` from Lead or `Switch to Manager`
from Chief. While Manager is active it offers the overview, pending removal
requests, refresh, and leave actions. `Chief coordination` offers the
corresponding Chief role actions. The menus use the same role eligibility and
authority rules as the slash commands.

## Native Pi session names

By default, ordinary Lead sessions are automatically named **Flexible Lead** or
**Orchestrator Lead** according to the effective profile, or use the name of
their bound Lead definition. Verified active Managers and Chiefs use
**Manager** and **Chief**. Herdsman updates names it owns after successful
profile and role changes, including when restoring session state or
reconciling it after tree navigation.

A name set with Pi's `/name <name>` takes precedence, even when it matches the
automatic name. Herdsman also preserves an explicit clear recorded in Pi's
session history. A native fork or clone does not inherit automatic naming
ownership: any name decision Pi copies into the new history is preserved.
Assigned Leads and managed Agents keep their existing naming conventions.

A native name replaces Pi's first-message preview in the resume picker
(`/resume` or `pi -r`), where names make roles and profiles searchable and
available in the named-only view.

Use `/herdsman` → **Settings** → **Sessions & agents** → **Automatic session names**
to turn ordinary session naming Off globally for this Pi profile. Off does
not generate titles; it leaves naming to Pi or other extensions. Turn it
off before starting a fresh session if another tool needs an unnamed
session. Toggling the setting never clears or immediately renames sessions,
so an existing role name can become stale while Off. Turning naming back
On takes effect at the next normal reconciliation and preserves externally
set names.

## Project Manager and Chief

Use the destination command to switch the current eligible Coordinator session:
for example, `/chief` from Manager, `/manager` from Chief in an eligible primary
workspace, or `/lead-orchestrate` from either. No intermediate leave command
or Pi restart is required. Switching preserves the Pi session and durable work.

Herdsman checks destination eligibility before leaving the source role. If it
detects an occupied lease or an invalid profile before departure, the source
role stays active. If activation fails
after departure, Herdsman reports the resulting role: Lead if it can verify
that state, or suspended if it cannot verify safe authority.

### Manager activation

By default, a session starts as a Lead. An ordinary Coordinator session in a
primary Git workspace in Herdr can use `/manager` to claim the exclusive
Manager lease for the physical Git repository and enter the Manager profile. This lease is shared
across local Pi profiles and Herdr sockets under the same OS account; see
[Chief project lifecycle](chief.md#chief-project-lifecycle). No prior chat turn or
existing linked worktree is required; the first project delegation can create
the first linked worktree. Linked-worktree workspaces are ineligible. An
occupied Manager lease blocks the switch. In an eligible non-Git workspace,
explicit Manager activation asks for confirmation naming the exact directory
by default. The global Settings option
**Confirm Git initialization** requires confirmation by default; choosing to skip it requires
confirmation and skips
only this prompt for explicit starts. Either way, initialization creates a local
Git repository and one empty initial commit; existing files remain uncommitted
and absent from new worktrees until separately committed. Automatic startup and
restoration never bootstrap Git.
Declining or a failed initialization leaves the current role unchanged. Role
activation does not abandon the session's directly owned Agent work.

A restored Manager uses the same profile,
supervision UI, context, and applicable ownership/recovery access as explicit
activation. A successfully persisted explicit Manager role (from `/manager`
or Chief startup) saves an exact-session recovery reference once the session
file and authority are verified. Stopping Pi retains that reference in the
originating Pi profile; another profile cannot use it to recover that session. A
restored role must reestablish live authority; conflicting authority can
leave Manager mode suspended rather than grant Manager tools.
`/manager-leave` requires active Manager mode. It preserves project work,
clears only the matching session's recovery reference, relinquishes the
lease, and restores the established ordinary Lead profile and tool baseline.
Invoking `/manager` while already active opens the overview without refreshing
the profile or waiting for the current turn to become idle. `/manager-refresh` revalidates and applies the active
Manager definition after the current turn becomes idle; a failed refresh keeps
the previous profile. Refresh requires active Manager mode.
Manager definitions accept trusted project and global overlays; omitted fields
inherit from lower-precedence definitions. See the
[Agent-definition schema](agent-definition-schema.md#coordinator-definitions)
for the current ordinary-tool defaults and override behavior.

Leaving Manager restores the session's ordinary Lead tool baseline and selected
execution profile. Their `agents` allowlist independently controls fresh direct delegation. See
[Coordination](../concepts/coordination.md) for the role and project boundaries.

### Automatic Manager startup

The effective `Start Manager automatically` setting optionally makes a new session
attempt that same Manager startup when it has no persisted role intent and
starts in the project's primary workspace. A trusted project value can
override the global default. Explicit persisted Lead, Manager, or Chief intent
takes precedence. Ineligible or contended optional startup remains an ordinary
Lead. Successful automatic startup persists Manager role intent only after
verified coordination publication; it does not create a recovery reference at
that optional-startup boundary. Reload or continuation restores the established
role subject to normal verification, even if the preference is later disabled.
Existing Lead sessions and forks are not auto-promoted. At CLI startup, a
session with only initialization metadata and no conversation history,
Herdsman session identity or fork parent is new for this setting.
Changing the preference does not change the running role.
Automatic startup and Manager restoration do not initialize Git or ask for
confirmation; Git initialization is limited to explicit Manager activation.

### Worktree removal

The Manager overview and non-TUI summary include branch-based work alongside
ordinary Leads. The summary shows up to eight entries, with a count of the
rest. A work row represents its assigned Lead once and opens actions with
Enter; it does not offer a peek.

The overview offers resume for paused work and focus or stop for a
live assigned Lead, plus `Remove worktree…` for assigned projects including
paused work. This uses the same explicitly confirmed removal operation as
`/manager-remove <branch>`; it preserves the Git branch and Pi conversation.
Running managed execution may be stopped, and assignment retirement is
reported separately from checkout removal. Manager staff reports include
eligible live Leads in its verified worktree group; exact current assignments
grant project execution and lifecycle authority, not direct supervision.
Project assignments survive Manager replacement and manual
continuation of the exact assigned Pi session. Profile selection is launch
policy, not authority. Successful Herdr worktree removal or verified checkout absence
retires an assignment; failed or ambiguous inventory preserves it. A retired
assignment cannot be resumed, though new work may use the remaining Git branch.

#### Forget an orphaned assignment

For a legacy assignment with no usable checkout provenance, the Manager
overview also offers `Forget orphaned assignment…` for paused work. The direct
command is `/manager-forget <branch>`. This releases Manager authority only; it
does not remove a worktree, stop a process, or change Agent ownership. The
operation requires fresh Git/Herdr observations, no checkout on the branch, no
known live target execution, and typing `forget <branch>` to acknowledge that
unobserved execution cannot be ruled out. Conflicting identity, unavailable
observations, or changed Manager/assignment identity refuses release. This
action is not authorized by worktree-removal preapproval.

#### Remove or review a checkout

An active Manager can remove an assigned project checkout with:

```text
/manager-remove <branch>
```

Use `/manager-remove` without a branch to review a pending model-requested
removal. Pressing Enter on the exact bare command opens review without branch
completion; adding a space begins branch completion. Pending review appears in
native Pi status and survives `/reload` of the same session. Approval still
uses the exact typed word `remove` unless the current repository has been
explicitly preauthorized by a human.

#### Configure removal approval

An interactive user can inspect or change repository-scoped removal approval with
`/manager-removal-confirmation [required|skip]` or `Settings` →
`Manager` → `Confirm worktree removal`, without activating Manager.
A verified repository identity is required. `skip` requests a native confirmation naming the
verified repository; `required` restores per-removal confirmation immediately.
The bare command reports the effective policy. The opt-in waives only the extra
prompt. `Merge accepted branches` also shows the effective policy and its global or
repository source. Granting increased integration
authority, including through inheritance, or creating a positive repository
override requires confirmation.

#### Confirmation and safety

These Manager-specific commands do not activate Manager mode. Argument
completion is advisory: `manager-remove` and `manager-forget` suggest assigned
branch names, and `manager-removal-confirmation` suggests `required` and
`skip`. Suggestions do not authorize execution. Before removal, the shared
operation verifies the exact assignment and linked checkout, checks that the
checkout is clean, and asks for interactive confirmation. Type `remove` to
confirm. Running owned project execution may be stopped and will not be
automatically restarted if a later removal step fails. Herdr removes the
checkout without force; the Git branch and Pi conversation remain, and the
confirmation explains that the assignment is retired only after authoritative
removal is verified. Cancellation makes no changes.

The native multiline confirmation identifies the branch and absolute checkout
path, separates what is removed from what is preserved, and requires the exact
word `remove`. Escape, empty input, or any other response cancels. No operation
lock is held while waiting; authority, target identity, and safety are checked
again under the existing locks after confirmation.

The model-facing `remove_worktree` tool returns immediately with a pending
approval request unless the repository has human preauthorization, in which
case it invokes the same guarded operation without another confirmation.
See [Staff tools](staff.md#remove_worktree) for the result contract.

### Local integration

Local branch integration is exposed to an authorized Herdr TUI Manager through the
`integrate_branch` staff tool, not a `/manager` slash command or Manager overview
action. Its separate opt-in is available in Settings and in the verified
Manager's repository permissions (`Inherit / Off / Fast-forward only /
Conflict-free merges`); grants require native confirmation. The authorization is stored in user-wide Herdsman
configuration. See
[Configuration](configuration.md#manager-local-merge) and
[Staff tools](staff.md#integrate_branch).

### Chief activation

An eligible ordinary Coordinator session can switch to Chief with `/chief`.
Chief requires verified Herdr placement and an exclusive lease for the Herdr
runtime. While Chief, `/chief` opens the overview without refreshing the profile or
waiting for the current turn to become idle. `/chief-refresh` revalidates and
applies the active Chief definition after the current turn becomes idle; a
failed refresh keeps the previous profile. Refresh requires active Chief mode.

The Chief overview lists direct reports and observed Leads under Managers,
including those omitted from the compact widget. Enter focuses a verified
selection. Nested Leads are observational: they have no peek or control actions.
In either overview, Space peeks only when offered for a direct Lead. The peek
distinguishes inspection in progress, unavailable inspection and empty output.
Esc returns to the same overview.

Chief accepts global definition overrides only and defaults to staff
coordination and [Chief project lifecycle tools](chief.md#chief-project-lifecycle).
`/chief-leave` requires active Chief mode and asks for confirmation in the TUI.
It restores the established Lead profile without stopping Managers or changing
project assignments. Chief's staff roster contains active
Managers and ordinary Leads without an active project Manager. Ordinary Leads
in a Manager's verified worktree group appear under that Manager instead. A
Manager's roster contains eligible project-group Leads; exact current
assignments alone grant project execution authority.

### Native role tab names

In Herdr, Herdsman best-effort names an eligible Lead controller's tab by its
current role: `Lead`, `Managed Lead`, `Manager`, or `Chief`. `Managed Lead`
reflects permanent exact-session identity, not current assignment availability. These labels are presentation
only and do not grant or change role authority. Herdsman updates tabs currently
named with their 1-based workspace position or one of those canonical role
labels; other custom names are preserved. Herdr does not record who set a name,
so after Pi restarts a canonical role label may be reclaimed even if a user set
it. Herdsman cannot restore automatic tab numbering. The last role label may
remain after Pi exits or while no eligible role is available to update it.
Independent Pi controllers sharing a tab have no coordinated naming ownership
and can disagree over its label.

## See also

- [Coordination](../concepts/coordination.md)
- [Staff tools](staff.md)
- [Supervisor tools](staff.md#direct-supervisor)
- [Agent tools](agent.md)
- [Configuration](configuration.md)
- [Status widget](status-widget.md)
