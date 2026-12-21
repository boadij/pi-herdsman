# Agent-definition schema

[Documentation index](../README.md)

This page is the canonical public schema for Markdown Agent definitions and
Coordinator profiles.

**On this page:** [Format](#file-format) · [Sources](#sources-and-precedence) · [Coordinator profiles](#coordinator-definitions) · [Execution settings](#execution-settings) · [Fields](#fields) · [Skills](#session-skill-loading) · [Context inheritance](#automatic-pi-context-inheritance) · [Tool policy](#managed-agent-coordination-tools) · [Body and prompt](#body-composition)

## File format

A source requires frontmatter beginning on the first line and a closing
frontmatter delimiter. For example, put this in `<agentDir>/agents/_shared.md`
to add instructions to all Agents:

```markdown
---
bodyMode: append
---

Cite sources.
```

A named definition also declares its identity:

```markdown
---
name: scout
thinking: medium
tools: ["read", "bash"]
---

Prompt body.
```

Agent definitions use YAML frontmatter. Array fields accept normal YAML flow or
block sequences.

For example, block sequences are valid for array fields:

```yaml
---
name: reviewer
tools:
  - read
  - grep
skills:
  - "/absolute/path/to/code-review/SKILL.md"
---
```

Unknown frontmatter fields fail validation.

Array fields (`tools`, `excludeTools`, `skills`, `extensions`, and
`agents`) replace the inherited array when they contain only plain values.
An empty array explicitly clears the inherited values. A list containing
`+name` or `-name` entries modifies an inherited array: additions are
appended once, removals delete matching values, and removing a missing value is
a no-op. In a mixed list, plain values form the replacement base before the
modifiers are applied. Tool entries continue to accept comma-separated names;
the other array fields treat each item as one complete path or name.

For example, a matching Agent overlay can add a skill without copying inherited
skills:

```yaml
skills: ["+/absolute/path/to/review/SKILL.md"]
```

A modifier-only `tools` list with no explicit inherited tool list remains
relative to Pi's normal or active tool selection. It does not create a closed
allowlist. Explicit removals are enforced at dispatch, including nested Code
Mode calls; `excludeTools` remains an additional exclusion policy. Tool
modifiers require exact names (no wildcards). Use a plain `tools` list for a
closed allowlist, and `excludeTools` for wildcard exclusions.

An omitted `agents` field retains each profile's default. Leads remain
unrestricted when omitted, so a modifier-only `agents` overlay requires an
explicit inherited allowlist; Manager, Chief, and ordinary Agents default to no
direct Agent delegation and can add names from that empty default.

Bundled Agents and the managed Lead enable Pi's native `codemode` by default.
Bundled definitions that specify `noExtensions: true` explicitly load
`builtin:codemode`. The bundled researcher also explicitly loads
`npm:pi-web-access`. A higher-precedence overlay can remove `codemode` or its
extension. Runtime role profiles cannot configure
extensions, so the `codemode` tool is available there only when Pi has loaded
its built-in extension. The Flexible Lead adds `codemode` when registered while
preserving the user's ordinary Pi tool selection.

Code Mode does not add `bash`, `edit`, or `write` to a role's tool policy.
Ordinary Lead profiles with explicit tools also enforce that policy during
nested tool execution. `await_owner` remains model-only and cannot be called from
Code Mode scripts. `delegate_agent` and `resume_agent` are direct tools when
active for the role; they return after acceptance, while completion arrives
through the normal result-delivery mechanism. Other extensions may have
different execution permissions; the bundled default applies only to
Pi's native `codemode`.

Malformed files fail discovery; Pi Herdsman does not silently drop one invalid
definition and return a partial roster.

## Sources and precedence

Bundled definitions:

```text
dist/agents/
```

Each scope has an Agent directory and a Coordinator root:

| Scope              | Agent directory                        | Coordinator root                             |
| ------------------ | -------------------------------------- | -------------------------------------------- |
| Bundled package    | `dist/agents/`                         | `dist/coordinators/`                         |
| Global             | `<agentDir>/agents/`                   | `<agentDir>/coordinators/`                   |
| Trusted project    | `<cwd>/.pi/agents/`                    | `<cwd>/.pi/coordinators/`                    |
| Private repository | `<git-common-dir>/pi-herdsman/agents/` | `<git-common-dir>/pi-herdsman/coordinators/` |

Under each applicable Coordinator root, Lead profiles go in `leads/`,
Manager profiles in `managers/`, and Chief uses `chief.md` directly under
the root. Chief is bundled and global only.

The bundled Coordinator layout is:

```text
coordinators/
├── leads/
│   ├── flexible-lead.md
│   ├── managed-lead.md
│   └── orchestrator-lead.md
├── managers/
│   └── manager.md
└── chief.md
```

The directory determines the category; there is no YAML `role` field.
Identity is the category and frontmatter `name`. Only matching named sources
layer together. The same custom name can be used in different categories;
reserved names remain specific to their categories.

Global definitions by default:

```text
~/.pi/agent/agents/
```

Apply scopes in order: `bundled < global < trusted project < trusted private repository`.
The first named source for each identity is standalone. Project definitions
are loaded from `<cwd>/.pi/agents/` when Pi considers the project trusted.
Private Agent definitions are loaded from
`<git-common-dir>/pi-herdsman/agents/` only when a trusted project root is
available and is a Git worktree. Find the common directory from the worktree
with `git rev-parse --path-format=absolute --git-common-dir`. Linked worktrees
use a `.git` file, not a directory. A missing private directory or non-Git
workspace adds no private layer; private files are local to one clone, not
independent clones. Referenced skills and scripts need their own accessible
paths and are not synchronized.
Global definitions provide reusable defaults, not non-overridable policy: a
trusted project may replace `enabled`, `tools`, `agents`, and the opaque
`permission` mapping; private definitions can specialize the project layer.
Herdsman-owned authority and required coordination tools
remain protected by runtime policy.

### Shared settings

Within each scope, start at the parent of the Agent and Coordinator directories
in the table above. Apply these files in order, then the named source:

| Relative path                      | Applies to               |
| ---------------------------------- | ------------------------ |
| `_shared.md`                       | All eligible definitions |
| `agents/_shared.md`                | Agents                   |
| `coordinators/_shared.md`          | Coordinators             |
| `coordinators/leads/_shared.md`    | Leads                    |
| `coordinators/managers/_shared.md` | Managers                 |

There is no parent search. Chief reads only bundled and global root and
Coordinator settings. Project and private shared settings never target Chief.
Untrusted project and private sources are not read.

Shared files omit `name`. They contribute to existing and future identities
without creating any. The filename `_shared.md` is reserved, including for
case-insensitive filename collisions. Rename a named file at that path,
keeping its frontmatter name. Move misplaced shared files to a listed path.

Scope wins over specificity. A project's root `thinking: medium` overrides a
global named Manager's `thinking: high`. A project named Manager can override
it again. Omitted settings inherit; supplied scalars replace. The same array
rules apply to shared and named sources.

Validate shared fields and values before applying the table under
[Coordinator definitions](#coordinator-definitions). For example, shared
`thinking` skips the ordinary reserved Lead modes and Chief. A Manager cannot
accept `systemPromptMode: replace`: the field applies but that value is illegal.
Unknown fields, invalid combinations and mandatory-tool violations are errors,
not skips. Named sources must use only fields supported by their recipient.

Inspect a named definition for effective values, source paths and audiences,
skipped fields and reasons, and surviving body fragments. Project and private
shared contributions count for the same working-directory restrictions as
named sources, even when later settings replace them.

In **Shared settings**, choose a scope and audience to see local declarations,
not a merged definition. Quick settings change individual declarations;
unsetting one removes it. Full Markdown repair and separately confirmed removal
are available even when invalid files block inventory. Core can edit only
`agents/_shared.md`; inspect read-only paths for manual repair. New shared
files created in the menu include `bodyMode: append` even for quick settings.
Editing an existing file does not add it automatically. Confirm a nonempty
replacement before saving. Saving does not reconfigure running sessions.

### Concurrent edits

Herdsman checks named and shared files against a snapshot without locking them.
If it detects a change, reopen the file before editing again. Another writer
can still change the file between the final check and replacement or deletion.

### Discovery and validation

All effective Agent definitions are sorted and validated together, including
every `agents` reference. Only the canonical directories above participate in
Coordinator discovery. Resolving one Coordinator validates and composes only
the requested identity, so identifiable unrelated definitions do not need
execution-field or body-asset validation for that operation. Invalid or
unidentifiable YAML still fails conservatively, and full Coordinator inventory
discovery validates every applicable definition. Namespace checks and the
global-only Chief rule apply to targeted resolution as well.

A selected Coordinator profile's `agents` allowlist is validated against the
current effective Agent roster before fresh delegation is authorized. Invalid
Agent discovery or references deny fresh delegation; they do not invalidate a
verified ordinary Flexible Lead's otherwise valid execution policy. Assigned,
bound, Manager, and Chief profile resolution remains strict.

### Coordinator definitions

| Settings                                                                       | Agents            | Reserved ordinary Lead modes and Chief | Assigned or named Lead, Manager launch definitions |
| ------------------------------------------------------------------------------ | ----------------- | -------------------------------------- | -------------------------------------------------- |
| Instructions, `tools`, `excludeTools`, `agents`                                | Yes               | Yes                                    | Yes                                                |
| Model, thinking, launch tool switches, skills, extensions, context inheritance | Yes               | No                                     | Yes, at launch                                     |
| `systemPromptMode`                                                             | Append or replace | Not applicable                         | Append only                                        |
| `enabled`, `permission`                                                        | Yes               | No                                     | No                                                 |

A launch-capable definition can also supply runtime policy. Launch fields apply
only to an operation that actually constructs a Pi process; in-place role
activation does not reconfigure Pi's launch settings. The reserved ordinary
Lead modes are `flexible-lead` and `orchestrator-lead`.

Coordinator profiles cannot be delegated to or disabled. An `agents`
allowlist resolves names only in the Agent category. The
`Agents & Coordinators` menu separates them from Agents. Assigned Lead
launch profiles offer Model, Thinking, and Details; Chief-launched Manager
profiles also offer launch configuration and Details.

Ordinary unbound Leads use their persisted execution choice: `flexible`
selects `flexible-lead` and `orchestrate` selects `orchestrator-lead`. Without
a saved choice, an ordinary Lead uses the user-wide `defaultLeadExecution`
setting. A custom ordinary Lead launched by Chief keeps its selected session
profile; see [Chief project lifecycle](chief.md#chief-project-lifecycle).
Assigned Leads use the profile selected for their assignment,
independently of ordinary execution choice. Only the current exact
`ProjectAssignment` establishes assignment authority.

Ordinary reserved Lead profiles and the Chief profile configure runtime
behavior, not Pi launch settings. Chief-launched Managers may select a named Manager
definition; its launch settings apply when the exact Pi session starts, while
its body is applied by the runtime profile. Runtime-only Manager behavior
includes `name`, `description`, `body`, `bodyMode` on overlays,
`tools`, `excludeTools`, and `agents` as the direct-delegation allowlist.
Manager launch settings include `model`, `thinking`, tools and capability
policy, skills, extensions, and context inheritance. The launch prompt must
remain append-only. `enabled` and `permission` are not supported. Chief profiles remain runtime-only and reject
launch settings. See [body composition](#body-composition) for `bodyMode`.

An omitted `tools` field inherits the value from lower-precedence definition
layers. The bundled Flexible Lead selects `tools: [+codemode]`,
preserving the ordinary Lead baseline while adding Code Mode when registered.
While that relative ordinary Lead projection is active, observed changes to
Pi's active ordinary tools update the saved baseline before subsequent role
reconciliation. Explicit allowlists and `excludeTools` remain authoritative,
and restrictive roles do not supply the ordinary baseline. The bundled
Orchestrate Lead, Manager, and Chief select `tools: [codemode]`. Code Mode is
available only when Pi has loaded its built-in extension. Explicit effective
allowlists select matching registered ordinary tools; required coordination
tools and [session skill loading](#session-skill-loading) are independent of
that selection. `excludeTools` is applied after the ordinary allowlist.
Herdsman's coordination tools cannot be activated through this policy;
role-required coordination tools are restored after filtering and cannot be
excluded. Unregistered configured tools remain unavailable rather than widening
the selected policy. Manager overlays can be global, trusted project or
private repository; Chief accepts global overlays only because Chief is workspace-neutral.
A project-local `chief` definition is rejected with guidance to configure it
globally instead. Manager and Chief profiles resolve when activated or restored,
and `/manager-refresh` or `/chief-refresh` refreshes the active profile after
the current turn becomes idle. Invalid
configuration blocks explicit activation; an invalid profile during verified
role restoration retains authority but restricts tools to mandatory role tools
and uses the runtime-owned role contract without configurable instructions.

If an optional Flexible Lead execution profile cannot be resolved during
ordinary startup or branch restoration, a verified ordinary, unbound Flexible
Lead keeps its saved native Pi tool baseline rather than disabling ordinary
execution. Only tools already in that selected baseline remain available;
configured additions and exclusions are not applied. Fresh Agent delegation
is denied, while verified controls for already-owned Agents remain available.
This deliberate fallback can expose a native tool that the unreadable profile
intended to exclude, because that policy cannot be enforced when it cannot be
read. It does not apply to assigned or exact-session-bound profiles, managed
sessions, supervisory roles, failed identity or persisted-state validation, or
quarantine.

If the Flexible profile is valid but its `agents` references or current Agent
roster are invalid, its valid tool restrictions still apply while fresh
delegation is denied. A failed explicit `/lead-flexible` refresh retains the
previous valid execution policy and tool selection. Repair the configuration
and run `/lead-flexible` again to reapply it.

An assigned Lead uses a full launch definition: `managed-lead` by default or
a named Lead profile. Applicable layers are resolved for the verified target
checkout. An unmatched named profile is standalone; it does not inherit from
`managed-lead` or either ordinary Lead profile. Changing definition files
does not hot-reconfigure a running Lead. Native extension/session
reinitialization may resolve the selected delegation policy again.

Assigned Lead profiles use the launch-policy fields below except for
`enabled` and `permission`. The `agents` field is runtime-enforced
delegation policy, not a Pi launch argument. Its system prompt must use
`append`; an override that selects `replace` is rejected so project or global
policy cannot remove the Lead runtime contract. Herdsman always preserves the
Lead coordination tools required by the runtime role even when an explicit tool
allowlist or exclusion policy is used.

Managed Lead project assignment handoff and settlement behavior is described
in [Project orchestration](../guides/project-orchestration.md). Runtime
profiles modify execution instructions, ordinary tool projection, and direct
Agent delegation policy;
reserved runtime profiles are independent and do not compose or inherit (see
[ADR 0018](https://github.com/boadij/pi-herdsman/blob/main/docs/adr/0018-use-standalone-lead-execution-profiles.md)).

## Execution settings

`model` and `thinking` are independent optional overrides. An omitted field is
inherited according to this precedence:

| Operation                                       | Omitted `model` or `thinking`          |
| ----------------------------------------------- | -------------------------------------- |
| fresh `delegate_agent`                          | current spawning controller session    |
| nested fresh `delegate_agent`                   | current spawning managed-agent session |
| `resume_agent`                                  | current spawning controller session    |
| fresh managed Lead from `delegate_work`         | current Manager session                |
| restarted managed Lead from `resume_work`       | saved Pi session                       |
| any operation with an explicit definition field | explicit definition value              |

Model and thinking resolve independently, so either field can be explicit while
the other inherits. Removing a local override first reveals any lower-precedence
value; only an omitted effective Agent field inherits. A nested Agent inherits
from its immediate managed parent, not the root Lead. Pi clamps a thinking level
to the selected model's capabilities.

Fresh and resumed Agent settings are snapshotted at launch; changing the
controller does not change an active Agent. Resuming preserves the saved Pi
conversation. An explicit definition model is passed to Pi as written. If
neither a model override nor a controller model is available, model selection
is left to Pi.

When a Manager restarts an assigned managed Lead whose profile has no explicit
model override, the Lead verifies the restored model before activating its inbox
or preparing work; unresolved or mismatched restoration fails startup. A fresh,
session- and generation-bound startup result is required for Manager readiness.
An explicit profile model override takes precedence over the saved selection.
With no saved model, there is no saved-model comparison to perform.

`enabled` controls Agent-definition availability. A disabled definition remains
visible in the `/herdsman-definitions` UI so it can be enabled again, but it is
omitted from the runtime `agent_definitions` capability summary. A definition
that requires a disabled or otherwise unavailable child is also omitted from
that summary. `delegate_agent` and `resume_agent` reject disabled definitions. An already
active agent may finish and remains controllable according to its current
available actions; disabling a definition does not mutate that assignment.
Runtime discovery is not a complete view of definition configuration: inspect
Markdown layers to resolve effective fields and source provenance.
Coordinator profiles do not support `enabled`.

## Fields

| Field                    | Accepted value                                                        | Omitted/default behavior                                          | Runtime/composition behavior                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | non-empty string                                                      | required for named sources                                        | Required for named sources; forbidden in shared files.                                                                                                                                                  |
| `enabled`                | boolean                                                               | `true`                                                            | `false` makes `delegate_agent` and `resume_agent` unavailable; it does not mutate an active agent.                                                                                                      |
| `description`            | string                                                                | absent                                                            | Display/selection description.                                                                                                                                                                          |
| `model`                  | non-empty string                                                      | immediate controller for `delegate_agent` and `resume_agent`      | Explicit value is passed as Pi model selection.                                                                                                                                                         |
| `thinking`               | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `false` | immediate controller for `delegate_agent` and `resume_agent`      | Explicit value wins; `false` launches as `off`.                                                                                                                                                         |
| `systemPromptMode`       | `append` or `replace`                                                 | `append`                                                          | Controls whether the effective body is appended to or replaces Pi's base system prompt. `replace` is an explicit escape hatch for ordinary custom definitions; assigned Lead launch profiles reject it. |
| `bodyMode`               | `append` or `replace`                                                 | `replace` for non-empty overlay body                              | Shared sources and matching named overrides only; consumed at that layer.                                                                                                                               |
| `noTools`                | boolean                                                               | Pi normal tool policy                                             | `true` emits `--no-tools`; managed `await_owner` and `notify_owner` remain infrastructure.                                                                                                              |
| `noBuiltinTools`         | boolean                                                               | Pi normal built-in tool policy                                    | `true` emits `--no-builtin-tools`.                                                                                                                                                                      |
| `tools`                  | array of non-empty strings                                            | no explicit allowlist                                             | Passed to Pi as a source-agnostic tool-name allowlist; matching overlay replaces whole array.                                                                                                           |
| `excludeTools`           | array of non-empty strings                                            | no explicit exclusions                                            | Passed to Pi as source-agnostic tool-name exclusions; matching override replaces whole array.                                                                                                           |
| `permission`             | mapping                                                               | absent                                                            | Opaque interoperability policy for permission-aware extensions; Pi Herdsman does not evaluate it.                                                                                                       |
| `noSkills`               | boolean                                                               | skills disabled unless `inheritSkills: true`                      | Controls Pi native skill discovery; explicit `skills` values are still passed separately.                                                                                                               |
| `inheritSkills`          | boolean                                                               | does not enable by itself unless `true`                           | `true` changes omitted `noSkills` default so native skills remain available. Explicit `noSkills` wins.                                                                                                  |
| `skills`                 | array of non-empty strings                                            | no explicit skill arguments                                       | Each value is passed unchanged as a Pi skill path/resource.                                                                                                                                             |
| `noExtensions`           | boolean                                                               | Pi normal extension policy                                        | `true` emits `--no-extensions`; `false` leaves ordinary Pi discovery enabled.                                                                                                                           |
| `extensions`             | array of non-empty strings                                            | no extra extension arguments                                      | Each value is passed unchanged to Pi.                                                                                                                                                                   |
| `agents`                 | array of unique non-empty definition names                            | all available Agents for Leads; no direct agents for other owners | Fresh-delegation allowlist for direct Agent children.                                                                                                                                                   |
| `inheritProjectContext`  | boolean                                                               | `true` only for definition name `delegate`; otherwise `false`     | Controls context files at or below the execution project boundary.                                                                                                                                      |
| `inheritGlobalContext`   | boolean                                                               | follows effective `inheritProjectContext`                         | Controls context files from Pi's agent directory.                                                                                                                                                       |
| `inheritAncestorContext` | boolean                                                               | follows effective `inheritProjectContext`                         | Controls discovered context files above the execution project boundary.                                                                                                                                 |

`permission` is reserved for compatible permission extensions. Pi Herdsman
accepts and preserves the mapping but does not validate its internal policy
schema or make authorization decisions from it.

## Session skill loading

Herdsman provides `load_skill` automatically in authorized Agent and
Coordinator sessions when Pi has resolved eligible skills and neither native
`read` nor native `bash` is active. Native readers available through Code Mode
also count; a third-party tool with the same name does not. If no eligible
skills exist, the loader is hidden and cannot load a skill.

The loader accepts the exact name of a skill Pi resolved for the current
session and allows the model to invoke. In Chief sessions, the loader is
limited to user-scoped skills. `noSkills: true` disables automatic discovery,
not explicit `skills` selections. The loader supports direct invocation and
native Pi Code Mode; its presentation follows Pi's configured Code Mode mode.
Skill discovery and loading remain subject to the same session eligibility,
role scope, and tool authorization regardless of invocation mechanism. For
example, a Code Mode script can load an eligible skill with
`text(await tools.load_skill({ name: "gh" }));`. Loading a skill does not
expand execution permissions or grant general filesystem access.

No `tools` entry is needed: `tools: []` and `noTools: true` restrict ordinary
tools without disabling skill access. A definition cannot remove the loader
with `tools: [-load_skill]` or an `excludeTools` pattern that matches
`load_skill`; those exclusions are invalid. This does not override Pi's own
launch restrictions: if an independent Pi launch excludes the loader from
registration, Herdsman cannot make it available. Sessions restricted to
mandatory coordination tools after an authorization or profile failure do
not gain skill access through the loader.

## Automatic Pi context inheritance

For managed Agent and managed-Lead launches, Pi Herdsman uses Pi's context
discovery and applies the effective `inheritGlobalContext`,
`inheritAncestorContext`, and `inheritProjectContext` scopes. The project
boundary is the Git worktree root containing the execution `cwd` (including a
linked worktree); for a non-Git directory, `cwd` itself is the boundary.
Project context is discovered at and below that boundary, ancestor context is
discovered above it, and global context comes from Pi's agent directory.
When all three scopes are enabled Pi's native discovery remains active;
otherwise Herdsman selectively appends only enabled scopes.

The bundled Agents and the bundled `managed-lead` select project-only
inheritance: global and ancestor scopes are disabled, project scope is enabled.
These are defaults, not restrictions. Matching higher-precedence definition
overrides can enable or disable any scope; omitted values inherit the effective
lower-precedence value. For custom definitions, omitted project inheritance
defaults to `true` only for `delegate` and otherwise `false`, while omitted
global and ancestor flags follow the effective project value.

This policy concerns automatically discovered Pi context files only. Explicit
instructions in a definition body, body-file references, task handoffs, and
other launch inputs are not filtered by these flags. Context inheritance is not
a security boundary: available filesystem tools and explicitly supplied
instructions remain independent. Runtime-only Lead, Manager, and Chief
profiles are not launch definitions and do not gain these inheritance fields.

Managed-Agent child references must be enabled: a delegating Agent that
references a disabled child is omitted from runtime definition discovery and
rejected during assignment or fresh startup with an explicit disabled-agent
error. Role allowlists reject missing or reserved target names; a
listed disabled Agent simply remains unavailable for discovery or assignment
until enabled. Omitted `agents` permits all available targets for Leads but no
fresh delegation for Manager, Chief, or managed Agents. An explicit empty list
denies fresh delegation for every owner. Fresh delegation includes new
assignments and continuations, not management of already-owned Agents. A
Lead with no fresh delegation retains applicable controls for owned Agents;
otherwise Agent coordination tools are not advertised. Role policy is independent
of `tools` and `excludeTools`; managed Agents retain their existing tool eligibility rules.

Skill and extension paths are passed to Pi unchanged. herdr does not resolve
them relative to the definition file.

Tool names and `*` patterns are governed by Pi's native name-based policy on
the Pi 1.0.4 baseline, regardless of
whether a tool is built in, registered by an extension, or supplied as a
custom/SDK tool or supplied through MCP. Both `tools` and `excludeTools`
accept these selectors; only `*` is special and matches any characters.
When both fields apply, an exclusion wins over an allowlist.
Names do not need to exist when a definition is discovered: unknown names are
accepted and can match a tool registered later. Pi Herdsman does not provide
source-qualified permissions, such as an extension path plus tool name.
Managed definitions use `agent` as a delegation-policy sentinel instead; it is
not passed as a callable tool name, and leaf projection removes it from
explicit `tools`.

An explicit `tools` allowlist takes precedence over the default-selection
switches `noTools` and `noBuiltinTools`; `excludeTools` removes matching
ordinary tool names. Managed Agents and managed project Leads retain their
applicable role-required coordination tools, which are protected from
exclusions and subject to delegation policy. When `tools` is omitted and
`noTools` is not set to `true`, Herdsman leaves Pi's default selection in place.
An explicit allowlist is closed across Pi callable tool sources and augmented
with the role's mandatory tools and intrinsic skill loader. Unselected tools
do not become callable merely because additional MCP servers, extensions, or
custom tools are configured. An explicit empty policy disables ordinary tools.
`noBuiltinTools: true` alone does not close the policy; other normal Pi tool
sources remain available. Exact exclusions naming mandatory coordination tools
are ignored. Wildcard exclusions matching a mandatory Herdsman tool are
invalid: Pi exclusions cannot express everything matching a pattern except
required infrastructure.
Unmanaged Pi launches do not receive these managed-role exceptions.
[Session skill loading](#session-skill-loading) has separate exclusion rules.

Loading extension code and exposing its tools are separate concerns. An
extension listed in `extensions` is loaded, while its registered tools still
must pass `tools` and `excludeTools` to be model-callable. Tool filtering is
not extension sandboxing: loaded extensions may still run handlers, commands,
shortcuts, providers, initialization, and other non-tool behavior.

Pi's native tool policy governs native Pi direct and nested tool execution.
It does not guarantee that a provider or conversion integration will hide
ineligible tools from its own discovery or presentation layer, or restrict an
independent runtime that executes tools outside Pi's native dispatch. Provider-
visible descriptions are not a Pi Herdsman permission registry, and tool
filtering does not sandbox loaded extension code.

Tools with the same name are not independently permissionable by source, and
the winner for a name collision is not a supported ordering contract.

For managed Agents and managed Leads, the effective definition's
`noExtensions: true` disables ordinary Pi extension discovery independently
of model selection. Explicit `extensions` entries are passed to Pi unchanged,
and launcher-injected Herdsman and Herdr-state extensions remain mandatory.
If a selected model requires an extension, explicitly select that extension
or deliberately enable ordinary discovery with `noExtensions: false`.
Ordinary discovery follows Pi's normal policy and may load other configured
extensions as well.

## Managed-agent coordination tools

A managed agent must have a non-empty effective `agents` list to be
delegation-enabled. That condition is necessary but not sufficient: delegation
is disabled when `excludeTools` contains `agent`, when `noTools: true` unless
the explicit `tools` list contains `agent`, or when `tools` is explicitly
empty. Otherwise, a non-empty `agents` list enables all nine coordination
tools: `list_agents`, `delegate_agent`, `resume_agent`, `steer_agent`,
`interrupt_agent`, `reply_agent`, `stop_agent`, `inspect_agent`, and
`read_agent_transcript`. Thus omitted `tools` permits delegation, and explicit
ordinary tools permit it unless one of those opt-outs applies. An omitted or
empty `agents` list always makes the agent a leaf, as does reaching the
configured `maxAgentDepth` (see [Configuration](configuration.md)); the depth
limit applies even to a definition that lists `agents`. Every managed agent
receives `await_owner` and `notify_owner`.

The tool name `agent` is configuration-policy evidence only; it is not
registered or callable. In `tools`, it opts into delegation when `noTools: true`
is set. `excludeTools: [agent]` opts out. When a definition is projected as a
leaf, `agent` is removed from its `tools` list.

`tools` and `excludeTools` configure ordinary execution tools, not this
mandatory role infrastructure. They cannot remove required coordination tools
or `await_owner` and `notify_owner`. An explicit `tools` allowlist does not
include the configuration-only `agent` name.

## Body composition

The body is text after the closing `---`, trimmed at its outer boundaries.

The first named source cannot declare `bodyMode`. Its body follows any
surviving shared text, separated by a blank line. For example, with the global
Agent example above, a new project Auditor with “Check permissions” gets both
“Cite sources” and “Check permissions”. The same project body for an existing
Scout replaces earlier instructions unless it explicitly selects append.

For every shared source and every subsequent named source, independently:

```text
empty overlay body
    → lower-layer body

non-empty overlay body, bodyMode omitted/replace
    → overlay body

non-empty overlay body, bodyMode append
    → lower-layer body + "\n\n" + overlay body
```

`bodyMode` never carries forward or changes `systemPromptMode`.

## Body file references

A body line is a reference only when the complete trimmed line matches:

```text
@./relative/path
@../relative/path
@/absolute/path
@~/home-relative/path
```

On Windows, native backslash forms are also accepted, including `@.\relative`,
`@..\relative`, `@~\home-relative`, rooted paths, drive-rooted paths, and UNC
paths. References use the host platform's native path classification and
resolution rules.

Relative references resolve from the shared or named file that declared them.
Only surviving fragments are expanded.

When a new agent generation is constructed:

1. references are processed in body order; `~/` (or `~\` on Windows) is
   resolved beneath the current user's home directory;
2. targets are canonicalized with `realpath`;
3. each canonical file is included once;
4. a caller `delegate_agent.files` canonical overlap wins and removes the body copy,
   including a reference-only caller attachment; the first occurrence in each
   mechanism wins;
5. each accepted source must be a bounded readable regular UTF-8 file without
   NUL bytes;
6. included text replaces that reference line;
7. included text is not recursively expanded.

Other forms such as `@alice`, `@~user/file.md`, `@$HOME/file.md`, and inline
mentions like `Use @./policy.md` remain literal text.

Every new agent generation expands the effective body and its file references
once at launch. Session continuation preserves the Pi session history while
using the current effective definition configuration; model and thinking follow
the execution-settings precedence above.

## Runtime prompt order

For a newly constructed managed agent, the effective launch composition is:

```text
Pi base system prompt
    ↓ effective body via systemPromptMode
selected global, ancestor, or project context-file additions
    ↓
shared herdr agent guidance
    ↓
<active_agent name="<definition>"/>
    ↓ generic identity signal for compatible extensions
<pi_herdsman_agent>
identity: <definition>:<label>
direct_owner: lead | <owner-definition>:<owner-label>
direct_owner_session: <verified Pi session ID>
</pi_herdsman_agent>
```

Omitting `systemPromptMode` defaults to `append`, preserving Pi's normal system
prompt and runtime/tool guidance alongside the role-specific body. Ordinary
custom Agent definitions may explicitly select `replace`; assigned Lead launch
profiles are append-only.

The effective body is expanded before lifecycle mutation. It and shared herdr
Agent guidance are delivered through private temporary prompt snapshots
(`0600` files under private `0700` directories), passed to Pi and removed after
the delegation attempt. Original source paths are not passed as system-prompt
paths. Managed agents retain the generic literal
`<active_agent name="<definition>"/>` interoperability signal for compatible
extensions. Separately, the managed-Agent runtime supplies a structured
`pi_herdsman_agent` section with the current semantic identity and direct owner.
`direct_owner` and `direct_owner_session` are model-facing context only; exact ownership and routing continue to use internally validated Pi session identity. The session ID identifies the direct owner but does not prove exclusive execution. A continued generation
recomputes its direct owner from the current caller rather than restoring the
historical owner.

## Complete override example

```markdown
---
name: reviewer
description: Review implementation changes
model: openai-codex/gpt-5.6-luna
thinking: high
bodyMode: append
systemPromptMode: replace
noTools: false
noBuiltinTools: false
tools: ["read", "bash"]
excludeTools: []
noSkills: false
inheritSkills: true
skills: ["/absolute/path/to/code-review/SKILL.md"]
noExtensions: false
extensions: ["/absolute/path/to/local-extension.ts"]
agents: ["scout"]
inheritProjectContext: true
inheritGlobalContext: false
inheritAncestorContext: false
---

Additional local review instructions.

@./prompts/review-policy.md
```

Because `agents` is non-empty, and none of the delegation opt-outs apply, this
managed agent receives all nine coordination tools and `await_owner` and
`notify_owner`, in addition to the explicitly selected ordinary tools.

To disable a bundled role without copying its definition, use a minimal global
override:

```markdown
---
name: reviewer
enabled: false
---
```

The `/herdsman-definitions` menu exposes the same enable and disable operations.
Removing the `enabled` line inherits the preceding value; when no source declares
the field, the effective value is `true`.

## See also

- [Customizing bundled agents](../guides/agent-definitions.md#customize-a-bundled-agent)
- [Handoffs and files](evidence.md#share-evidence)
- [Delegation](../concepts/coordination.md#direct-delegation)
