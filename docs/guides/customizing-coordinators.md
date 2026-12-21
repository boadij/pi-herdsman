# Customizing Coordinators

[Documentation index](../README.md) · [Agent-definition schema](../reference/agent-definition-schema.md)

Coordinator profiles configure how a Lead, Manager or Chief works. They share
the Agent definition format but are not delegable Agents and do not grant role
or assignment authority.

## Choose a profile

| Goal                                      | Profile                                                 |
| ----------------------------------------- | ------------------------------------------------------- |
| Ordinary Pi work with optional delegation | `leads/flexible-lead.md`                                |
| Orchestration-focused ordinary Lead       | `leads/orchestrator-lead.md`                            |
| Manager-assigned project work             | `leads/managed-lead.md` or a named Lead launch profile  |
| Project Manager                           | `managers/manager.md` or a named Manager launch profile |
| Cross-project Chief                       | `chief.md` (global only)                                |

Paths are relative to the applicable `coordinators/` root. A global
override uses `<agentDir>/coordinators/`; a trusted project uses
`.pi/coordinators/`. See [canonical locations](../reference/agent-definition-schema.md#sources-and-precedence)
for all layers and applicability.

## Share settings across profiles

To add instructions for Leads and Managers in a trusted project, create
`.pi/coordinators/_shared.md`:

```markdown
---
thinking: medium
bodyMode: append
---

Include the checks performed in each handoff.
```

The instructions apply to ordinary Leads too, but their reserved profiles
skip `thinking`. For a Manager launch, this project value overrides even a
global named profile's `thinking: high`. Narrow the rule to Managers with
`.pi/coordinators/managers/_shared.md` or override it for one Manager in a
project named profile.

Within each scope, apply root, Coordinator, then Lead or Manager shared files
before the named profile. Chief reads only bundled and global root and
Coordinator settings. Shared files never create profiles. A first named body
follows surviving shared text; omit `bodyMode` there. Nonempty shared and
subsequent named bodies replace by default; append applies only in the file
that declares it. Empty bodies inherit.

## Lead execution profiles

For example, to restrict ordinary Orchestrate Lead delegation, create
`<agentDir>/coordinators/leads/orchestrator-lead.md`:

```yaml
---
name: orchestrator-lead
agents: [scout, reviewer]
---
```

Use `/lead-orchestrate` to apply the selected mode and profile.
`flexible-lead` and `orchestrator-lead` are independent runtime profiles;
they do not layer over each other. Model, thinking and other Pi launch-only
settings are not supported by these reserved ordinary profiles.

Omitting `agents` preserves the ordinary Lead's unrestricted default when
no lower-layer allowlist exists; `agents: []` denies new delegation. Existing
owned Agents remain subject to exact ownership controls. See
[Coordinator definitions](../reference/agent-definition-schema.md#coordinator-definitions).

A valid Flexible Lead can retain ordinary execution when Agent discovery
fails. For configuration errors and the limited native-tools fallback, see
[Recovery](recovery.md#configuration-and-profile-errors).

## Manager and Chief profiles

To allow a project Manager to delegate directly to selected Agents, use a
matching `coordinators/managers/manager.md` override:

```yaml
---
name: manager
agents: [scout, reviewer]
---
```

Manager and Chief default to no fresh direct Agent delegation when their
effective `agents` field is absent. Their ordinary tool policy is independent
of mandatory coordination tools and Agent authority. For example, a global
Chief override at `<agentDir>/coordinators/chief.md` can add instructions and
select ordinary tools:

```markdown
---
name: chief
tools: [read]
bodyMode: append
---

Read local artifacts when needed for a supervised decision.
```

Chief only supports global overlays. Use `/manager-refresh` or
`/chief-refresh` to reapply an active role's profile; a failed refresh retains
the previous valid policy. A replacement body cannot remove the role's
mandatory runtime contract.

## Managed project Lead

Manager uses `managed-lead` by default for assigned work, independently of
ordinary Lead mode. A project can override the existing profile in
`.pi/coordinators/leads/managed-lead.md`:

```markdown
---
name: managed-lead
bodyMode: append
---

Include the team's branch-validation checklist in the final handoff.
```

Use a named Lead profile when independent work needs a different launch
policy. For example, create `coordinators/leads/implementation-lead.md` in an
applicable scope, with `name: implementation-lead`, and ask Manager to use it
when assigning work. An unmatched name is standalone, not an overlay of
`managed-lead`.

Assigned Lead launch profiles support applicable model, thinking, tools,
skills, extensions and context settings. Their prompt mode must remain
append; `enabled` and `permission` are not supported. The Manager's
effective trust determines applicable target worktree layers; see
[delegate_work](../reference/staff.md#delegate_work).

An existing assignment resumes its saved definition identity. Edits to
launch settings take effect on a later launch, not by hot-reconfiguring a
running Lead. Pause and resume the exact assignment when a restart is
needed. For ordinary named Leads launched by Chief, see
[Chief project lifecycle](../reference/chief.md#chief-project-lifecycle).

## Named Manager launch profiles

For a Chief-launched Manager, create a named definition in
`coordinators/managers/` and ask Chief to start a Manager using that profile.
The default is `manager`. Launch settings apply at process startup and the
profile body is applied through the runtime role. Recovery preserves the
exact selected identity, not a replacement profile.

See [Chief supervision](chief-supervision.md) and
[Chief project lifecycle](../reference/chief.md#chief-project-lifecycle).

## Context and launch settings

Bundled Agents and `managed-lead` inherit project context by default, not
global or filesystem ancestor context. Adjust the applicable launch
definition's context fields when needed. This is not a filesystem isolation
boundary. See [Automatic Pi context inheritance](../reference/agent-definition-schema.md#automatic-pi-context-inheritance)
for precise scope and defaults.

## Inspect and validate

Use `/herdsman-definitions` and choose **Coordinator profiles** to inspect
effective definitions. Launch definitions expose applicable launch settings;
runtime profiles expose Details. Validate the specific profile through the
appropriate operation. Full inventory discovery remains strict. If a shared
file blocks discovery, use [Shared settings](agent-definitions.md#edit-or-repair-shared-settings)
to locate and repair the source. Core cannot edit Coordinator or root files.

The [definition schema](../reference/agent-definition-schema.md) owns exact
field applicability, resolution, tool policy and composition rules.
