# Configuration

[Documentation index](../README.md)

Pi Herdsman keeps its defaults and general configuration in one flat,
user-wide file:

```text
<Pi agent directory>/pi-herdsman/config.json
```

## Pi agent directory

The default location is `~/.pi/agent/pi-herdsman/config.json`. Herdsman uses
Pi's resolved agent directory (`getAgentDir()`), not a separate profile setting.
Pi's `--agent-dir` takes precedence over `PI_CODING_AGENT_DIR`, which takes
precedence over the default. Configuration, definitions and profile-local
durable state use the resolved directory. For Herdr integration installation and
standalone processes that use the environment, set `PI_CODING_AGENT_DIR` to the
same directory.
See [Getting started](../getting-started.md) for installation.

## Account-wide Manager authority

Every local Pi profile and Herdr socket under the same OS account shares one
Manager authority store at
`<canonical OS account home>/.pi/agent/pi-herdsman/account/manager-authority-v1/managers`.
The Pi agent directory setting, shell `HOME`, and XDG variables do not change
this location. Manager recovery references and Pi session history remain
profile-local.

On POSIX, the account home's `.pi` entry can be a real directory or an
account-owned symlink to an existing directory strictly inside that home, for
example `.pi -> .config/pi`. Absolute in-home targets also work. A link is
rejected if it dangles, uses a literal `..` component, or resolves through any
other symlink. Non-directories, directories owned by another user, and group-
or other-writable directories on the target path are rejected. No redirects
are allowed in the authority path below `.pi`, starting at `agent`. Windows does
not support this alias; symlinks and junctions are rejected.

A custom Pi profile does not eliminate the `.pi` requirement. If the entry
is absent, Herdsman creates a real, private `.pi` directory when needed for
an authority write. Reads do not create it.
Do not move the authority directory or retarget `.pi` while Managers,
Chiefs, or launch execution are active in any local profile or socket. For an
offline relocation, verify account-wide quiescence and use the
[upgrade skill](../../skills/herdsman-upgrade/SKILL.md) to verify the transfer
and preserve unresolved launch records. Herdsman does not transfer them
or look for an old location automatically.

## Trusted project preferences

Two preferences can be overridden for a trusted project in Pi's
`<project>/.pi/settings.json`:

```json
{
  "piHerdsman": {
    "autoActivateManager": true,
    "contextRetirement": false
  }
}
```

Only `autoActivateManager` and `contextRetirement` are project-overridable.
Built-in defaults are overlaid by the global configuration, then by explicitly
set project values. An omitted project property inherits the global value;
explicit `false` overrides global `true`. Project overrides apply only when Pi
considers the current project trusted. An untrusted project or an absent
project override inherits the global value; malformed trusted project settings
raise a configuration error instead of falling back. The rest of
`.pi/settings.json` remains Pi-owned. Agent definitions are separate and
continue to use the bundled, project-local, and user agent-definition
locations described in the
[agent-definition guide](../guides/agent-definitions.md).

## Private repository preferences

For personal repository-specific settings, prefer **Private repository** in
the Settings selector. The same two preferences can be stored as flat JSON in
`<git-common-dir>/pi-herdsman/config.json`, beside private Agent and Coordinator
definitions:

```json
{
  "autoActivateManager": true,
  "contextRetirement": false
}
```

Find the common directory using `git rev-parse --path-format=absolute --git-common-dir`.
The private layer is shared by trusted linked worktrees of one local clone,
takes precedence over project settings, and does not change checkout files.
Omitted properties inherit project or global values. The last private override
can be removed without touching Pi's project settings. Independent clones do
not inherit private files. A non-Git or untrusted context has no private layer.
Malformed applicable configuration is reported rather than silently ignored.

Use **Current project** for intentionally shared or branch-specific
preferences; editing it may change Git status. Existing project preferences
are not automatically migrated. Git management, integration, publication and
worktree removal permissions remain user-owned, never project or private
repository preferences.

## Schema and defaults

The file contains only explicitly configured overrides. The accepted flat
schema is:

```json
{
  "statusWidgetMaxRows": 8,
  "maxAgentDepth": 2,
  "allowAgentCwdOverride": false,
  "allowAgentModelOverrides": false,
  "allowedAgentModels": [],
  "defaultLeadExecution": "flexible",
  "automaticSessionNames": true,
  "spawnPlacement": "subtree",
  "contextRetirement": true,
  "autoActivateManager": false,
  "projectsDirectory": "~/Projects",
  "peerCommunicationEnabled": true,
  "peerFederationEnabled": true,
  "managerGitBootstrapWithoutConfirmation": false,
  "chiefGitBootstrapWithoutConfirmation": false,
  "inlineAttachmentLimitBytes": 131072,
  "mailboxPayloadLimitBytes": 131072,
  "worktreeRemovalPreapprovedRepos": ["/verified/repository"],
  "managerGitManagementEnabled": false,
  "managerGitManagementOverrides": {},
  "managerGitPushPreapprovedRepos": [],
  "managerMergeEnabled": false,
  "managerMergeOverrides": { "/verified/repository": true }
}
```

An absent file means these defaults:

| Field                                    |            Default | Allowed values                                                                |
| ---------------------------------------- | -----------------: | ----------------------------------------------------------------------------- |
| `statusWidgetMaxRows`                    |                `8` | integer from 1 through 100; global-only                                       |
| `maxAgentDepth`                          |                `2` | positive integer; global-only; maximum agent nesting depth                    |
| `allowAgentCwdOverride`                  |              false | boolean; global-only                                                          |
| `allowAgentModelOverrides`               |              false | boolean; global-only                                                          |
| `allowedAgentModels`                     |               `[]` | array of unique, nonempty model IDs; global-only                              |
| `defaultLeadExecution`                   |         `flexible` | `flexible`, `orchestrate`                                                     |
| `automaticSessionNames`                  |             `true` | Boolean; name ordinary sessions by role or profile                            |
| `spawnPlacement`                         |          `subtree` | `tab`, `subtree`, `split`                                                     |
| `contextRetirement`                      |               true | boolean                                                                       |
| `autoActivateManager`                    |              false | boolean                                                                       |
| `projectsDirectory`                      |       `~/Projects` | safe absolute or home-relative path; global-only                              |
| `peerCommunicationEnabled`               |               true | boolean; global-only                                                          |
| `peerFederationEnabled`                  |               true | boolean; global-only                                                          |
| `managerGitBootstrapWithoutConfirmation` |              false | boolean; global-only, skips Git confirmation for `/manager` only              |
| `chiefGitBootstrapWithoutConfirmation`   |              false | boolean; global-only, skips Git confirmation for local Chief initialization   |
| `inlineAttachmentLimitBytes`             | `131072` (128 KiB) | integer from 1024 (1 KiB) through 1048576 (1 MiB)                             |
| `mailboxPayloadLimitBytes`               | `131072` (128 KiB) | integer from 1024 (1 KiB) through 1048576 (1 MiB)                             |
| `worktreeRemovalPreapprovedRepos`        |               `[]` | exact verified repository identities explicitly opted in by an active Manager |
| `managerGitManagementEnabled`            |            `false` | `false`, `true` (switch/fetch), or `"full"` (also branch/merge)               |
| `managerGitManagementOverrides`          |               `{}` | map of verified repository identities to the same Git management settings     |
| `managerGitPushPreapprovedRepos`         |               `[]` | exact verified repository identities approved for Git push                    |
| `managerMergeEnabled`                    |            `false` | `false`, `true` (fast-forward only), or `"divergent"`                         |
| `managerMergeOverrides`                  |               `{}` | map of verified repository identities to the same three policy values         |

Malformed JSON, a non-object root, unknown fields, and invalid known values
are errors. Reads do not create the directory or file. Herdsman's human
configuration controls update this single file atomically.

`statusWidgetMaxRows` limits the total rendered lines in the ambient status
widget, including its header and any overflow line. In Settings, `Status widget
lines`, `Agent nesting limit`, and both `Message and file limits` selectors
provide presets, `Custom…`, and `Use default`. `Use default` removes the
stored override even when the current value already equals the default.
This global-only display preference does not limit authoritative snapshots or
expanded inspection. See [Status widget](status-widget.md) for layout details.

`maxAgentDepth` bounds agent nesting. Agents are numbered by generation below
the root controller: an agent started by a Lead, Manager, or Chief has depth 1
and its direct agents have depth 2. An agent whose depth equals
`maxAgentDepth` is a leaf, so `1` means agents never delegate, `2` (the
default) allows one delegating level, and `4` allows chains of four agents.
The setting is read from this user-wide file only and cannot be overridden by
project settings, so deeper nesting is always an explicit user-level opt-in. It
is also available under `/herdsman` → `Settings` → `Delegation options` →
`Agent nesting limit`.

The limit is read when `delegate_agent` or `resume_agent` prepares a launch
and checked again immediately before the agent starts; a launch whose limit
changed in between is rejected and can be retried. `PI_HERDSMAN_DEPTH`, which
the launching controller sets in an agent's environment, is only a startup
hint: before an agent delegates, its depth is verified against the durable
ownership records, which must lead from the agent to its verified root
session without a gap or an ambiguous record. A disagreement, a gap, or an
ambiguous chain refuses the launch with an error naming the cause.
The definition roster shown to an agent is advisory (it uses the hint); the
launch check is authoritative.
Running agents keep their capabilities when the limit is lowered
and stay listable, inspectable, stoppable, and recoverable; an agent already at
or beyond the lowered limit is refused further delegation with an error naming
`maxAgentDepth`. Each agent still needs `agents` in its definition to
delegate.

`allowAgentCwdOverride` is a user-wide opt-in for the optional
[`delegate_agent` working-directory override](agent.md#delegate_agent).
Change it under `/herdsman` → `Settings` → `Delegation options` →
`Delegate Agents to other directories (cwd)`. Running sessions reread the
setting before a new model run and at the end of each turn, so changes made in
another session are picked up at the same boundaries without `/reload`.
Disabling the setting rejects launches using an explicit `cwd` even if a model
request still advertised it. Project settings cannot enable it.

`defaultLeadExecution` selects the initial profile only for a future ordinary
Lead session that has no persisted execution choice. Its values select
`flexible-lead` or `orchestrator-lead`; it does not change a running session,
and an existing session choice takes precedence. Manager-created assigned Leads
use their assigned launch profile instead.

`automaticSessionNames` is global to the Pi profile and defaults to `true`.
Change it in `/herdsman` → **Settings** → **Sessions & agents** → **Automatic session names**.
Off leaves naming to Pi or other extensions; Herdsman generates no ordinary
session titles and does not clear or immediately rename existing sessions.
Assigned Leads and managed Agents are unaffected. See [Native Pi session names](commands.md#native-pi-session-names)
for the tradeoff in Pi’s resume picker.

`inlineAttachmentLimitBytes` applies per file. In ordinary coordination
messages, supported complete strict UTF-8 text is delivered only when both
this per-file limit and the complete logical-message budget fit; unsupported
or non-fitting attachments reject the handoff instead of remaining as
references. `mailboxPayloadLimitBytes` also limits new managed-Agent request
and ask payloads and new Manager project assignments. Chief, staff, supervisor,
peer, and project coordination messages use this configured logical-message
limit. Their compact physical inbox records remain bounded at 8 KiB; larger
accepted message bodies are stored separately and verified before Pi delivery.

When the effective `contextRetirement` preference is enabled, automatic
context pressure retires a managed-agent session. Herdsman suppresses
preventive threshold compaction while the assignment finalizes and leaves Pi's
overflow recovery available. The session receives a finalization instruction,
and its result requires a fresh agent for follow-up. Disabling the preference
bypasses retirement, including enforcement of existing retirement markers,
and leaves Pi's native compaction and session reuse behavior untouched. The
preference is evaluated at retirement and continuation checks, so a trusted
project setting can change how an existing marker is enforced. The policy is
applied in the applicable project context; a caller's project override cannot
bypass a retired marker for an Agent from another project when that target
project's applicable opt-out cannot be verified. In that case, continue from
the original trusted project context or create a fresh Agent.

`autoActivateManager` controls optional startup for new eligible sessions.
Changing it does not change the running role or an established Manager session's
saved intent. See [Automatic Manager startup](commands.md#automatic-manager-startup)
for eligibility, persistence and restoration behavior.

`projectsDirectory` sets the default local root for repositories the Chief
clones from a remote. It defaults to `~/Projects` and cannot be overridden in
project settings. Use a fully absolute path for the host platform or a path
starting with `~/`. Other relative paths are not resolved against the Chief's
working directory. An explicit `destination` specifies the clone path for that
call instead, without changing the global setting.

`managerGitBootstrapWithoutConfirmation` is a global-only preference, off by
default. When enabled, it skips Git initialization confirmation only for the
human `/manager` command. Automatic startup and session restoration do not use
this preference to initialize Git. Existing files remain uncommitted and
absent from new worktrees until separately committed.

`chiefGitBootstrapWithoutConfirmation` is an independent global-only preference,
off by default. In `Settings` → `Chief` → `Confirm Git initialization`,
skipping confirmation requires explicit approval. It applies to subsequent
local initializations at any valid destination, including creating missing
directories outside the projects directory. Existing files are not committed;
path, authority, and Git safety checks still apply. The Manager preference
does not grant Chief permission, or vice versa.

The Settings menu places global and trusted-project choices within `Start Manager
automatically` and `Finish Agents near context limit`. Choose `Use global setting`, On, or Off for
the project; inheritance removes the stored project property. An explicit
project value takes precedence over the global value. Untrusted projects cannot
be read or edited through this menu, but global controls remain available.
Changes follow the existing preference evaluation lifecycle and do not
retroactively change an already-running role or operation.

`Settings` → `Manager` provides `Confirm worktree removal`
and `Merge accepted branches` independently of Manager activation and project
trust, when repository identity is verified. These permissions are stored in
user-level Herdsman configuration, not `.pi/settings.json`. Skipping removal
approval requires native confirmation and waives only the extra per-removal
prompt, never the guarded removal checks. Integration grants, including effective
escalation through inheritance and new positive repository overrides, require
confirmation. Repository identity and relevant state are revalidated before
changes are stored.
Updates to an existing project settings file coordinate with Pi's settings
lock. When `.pi/settings.json` does not exist yet, concurrent independent
writers can still race: Pi checks for the missing file before acquiring the
lock for its creation.

### Agent model overrides

`allowAgentModelOverrides` is a user-wide opt-in for task-specific
[`model` and `thinking` choices on fresh delegation](agent.md#task-scoped-model-and-thinking).
It is off by default. Project settings cannot enable it or change the selection.

When enabled, an empty `allowedAgentModels` list follows the calling
controller's current Pi scoped models. An unrestricted Pi scope permits all
models currently available to that controller. An explicit nonempty list
instead permits only its exact `provider/model` IDs, independent of Pi scope.
Unavailable IDs stay in the list but cannot be selected for delegation. An
empty list means inheritance, not denial of all models.

Manage both settings under [Delegation options](commands.md#settings-menu).
Changes apply to new requests without `/reload` and do not affect running
Agents. Controllers can have different Pi scopes; Herdsman does not synchronize
them.

### Peer communication

In `/herdsman` → Settings → Communication, **Peer communication** controls
horizontal peer messaging, and **Peer federation** controls its cross-machine
subset. Both are on by default, including when their keys are omitted from
the global file. Neither setting can be overridden by a project.

| Peer communication | Peer federation | Effective scope        |
| ------------------ | --------------- | ---------------------- |
| On                 | On              | Local and remote peers |
| On                 | Off             | Local peers only       |
| Off                | On              | No peer communication  |
| Off                | Off             | No peer communication  |

These settings affect communication between peers, not hierarchical
supervision. Turning off peer communication does not hide eligible Leads
from their Manager or eligible Managers from their Chief. Agent delegation
is unaffected.

Turning off peer communication leaves the saved federation preference intact;
the menu shows federation as inactive. Running sessions check the current
settings at subsequent peer communication boundaries without `/reload`.
These settings do not change Herdr machine pairing or enablement.
See [Peer reference](peer.md#communication-controls) for how the settings
affect discovery, delivery, and pending messages.

### Manager Git management

In Manager settings, **Manage Git branches and remotes** controls whether a
verified Herdr TUI Manager may use [`git_manage`](staff.md#git_manage).
It defaults to off (`false`). Switch and fetch only (`true`) permits switching to existing
local branches and refreshing configured remote-tracking refs. Full local
Git management (`"full"`) also allows branch creation and fast-forward
merges from the current branch's remote-tracking counterpart. A user-owned
`managerGitManagementOverrides` entry for the verified repository takes
precedence over `managerGitManagementEnabled`; remove the entry to inherit the
global setting. Increasing authority in the settings UI requires interactive
confirmation. Existing switch/fetch grants do not authorize branch creation
or merge until full management is explicitly enabled. Project
`.pi/settings.json` cannot grant this permission; assignment integration and
publication are separately controlled. Read-only Git inspection does not
require this permission.

### Manager Git push

**Push Git branches** in Manager settings is an independent, default-off
repository grant for Herdr TUI Managers. It authorizes non-force publication
of the exact committed tip of the current primary branch to a configured remote.
Approval is stored in
the user-owned `managerGitPushPreapprovedRepos` list, never in project settings.
Enabling it requires interactive confirmation for the verified repository;
there is no global push grant. Full local Git management and assignment
integration permissions do not authorize push.

### Manager local merge

Manager local-merge permission is stored only in this user-wide Herdsman
configuration, not in project `.pi/settings.json`, Agent-modifiable project
settings, or Manager definition overlays. It is disabled by default. The
global `managerMergeEnabled` value applies unless the exact verified repository
identity has an entry in `managerMergeOverrides`; `false` denies, `true` allows
fast-forward only, and `"divergent"` also allows clean divergent merges.
Removing an entry restores inheritance from the global value. Existing `true`
values remain fast-forward-only. This policy is separate from
`worktreeRemovalPreapprovedRepos`: enabling local merge does not authorize
general worktree-removal requests.

The permission covers the selected integration mode and the operation's narrowly
scoped guarded cleanup of an integrated source checkout; it does not grant
arbitrary removal authority. Settings provides `Off / Fast-forward only /
Conflict-free merges` globally, and the verified repository setting provides
`Use global setting / Off / Fast-forward only / Conflict-free merges` controls for that
repository. Increasing effective authority or creating a positive repository
override requires native confirmation. The policy is persisted
in user-wide Herdsman configuration, not project settings. `cleanup_pending`
means integration succeeded but checkout removal and/or assignment retirement
is incomplete. `integrate_branch` always requires the intended `target_branch`
and full `expected_target_head`. A new merge requires the exact target tip.
With permission still enabled, guarded cleanup can be retried after that tip
advances, provided the same intended branch is checked out in the primary
checkout and contains the accepted source commit. An already-absent checkout
also requires verified assignment and checkout provenance.

Placement affects future starts, not existing agents. `tab` uses one lead-owned
agents tab, `subtree` gives each lead-direct agent its own tab, and `split`
splits from the caller's pane. Nested delegation always splits in its owner's
current tab.

## Reset

To reset preferences without removing runtime state, stop the affected Pi
processes and remove only the profile's `config.json`.

A full reset of the default Herdsman data directory also removes Manager
authority for **all** local Pi profiles under the OS account, including custom
profiles. Do not remove it while Managers or unresolved launches exist. Before
a full reset of that directory, verify quiescence across profiles and Herdr
sockets, including Chief processes and outstanding launch execution.

Stop active Pi and Herdsman processes first; running processes may recreate
runtime state. Then delete the complete Herdsman directory at this canonical
location:

```text
<resolved Pi agent directory>/pi-herdsman/
```

`<resolved Pi agent directory>` means the result of Pi's native
`getAgentDir()`. Pi resolves its selected directory before appending
`pi-herdsman`; use the [resolved location](#pi-agent-directory), not the raw
environment variable. Use the
native file-management operation for the current platform to delete that
directory.

The next process starts with the defaults and recreates only the runtime state
it needs.

## See also

- [`/herdsman` commands](commands.md)
- [Getting started](../getting-started.md)
