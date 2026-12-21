# Execution definitions, profiles and configuration boundaries

[Architecture decisions](README.md)

## Effective decision

Identify definitions by category and frontmatter name. Agents and Coordinator
profiles share the Markdown format and overlay engine, not authority or
delegability. Applicable paths at each scope are `agents/`,
`coordinators/leads/`, `coordinators/managers/` and
`coordinators/chief.md`. Chief is bundled/global only. Layers are bundled,
global, trusted project, then trusted private repository (Git common
directory). Match identity within category; unmatched names are standalone.
Unsupported paths are not compatibility sources.

Only named sources establish identities. Within each scope, apply nameless
`_shared.md` settings from the scope root, category and applicable Coordinator
subcategory, then the matching named source. Scope outranks specificity so
local policy can specialize even a global named definition. Use one resolver
for both backends and inspection. Explain unsupported shared fields per
recipient; invalid settings and policy violations remain errors. The first
named body follows surviving shared instructions. For shared sources and
later named overrides, empty bodies inherit and nonempty bodies replace
unless that source explicitly selects append.

Keep shared provenance separate from named edit paths. Retain contributing
scopes for directory authorization even when later sources replace their
values. Allow source repair independently of inventory discovery, without
widening write authority: Core can edit only Agent-specific shared files.

Ordinary Flexible and Orchestrate Lead profiles are independent strategies,
not roles. Flexible preserves ordinary Pi execution by default; Orchestrate
defaults to coordination-only ordinary tools. A project assignment selects a
named Lead launch profile (default managed-lead); the exact managed session
binds that established launch profile immutably. Profiles configure execution
but do not grant role, ownership or assignment authority. Resolve target
worktree trust and applicable overlays for managed launch.

Specific Coordinator resolution validates matching definitions independently;
invalid identity, duplicates and applicable namespace violations fail closed.
Full inventory remains strict. An ordinary unbound Flexible Lead may resolve
its own profile separately from external Agent references; fresh delegation
still requires valid Agent discovery and applicable references.

Trusted project and private repository settings may override only documented
orchestration preferences (autoActivateManager and contextRetirement), not
execution authority. Private settings take precedence and are shared across
linked worktrees. User-wide opt-in permits fresh ordinary Lead delegation to a
different directory with caller roster, no project/private definition sources
and no target-trust substitution. Protect verified managed checkouts and
revalidate directory and authority before launch.

Authorized fresh delegation may opt into assignment-scoped model and thinking
overrides under current user policy; continuation has no such inputs.
Pi owns model resolution and thinking capabilities.

**Why:** The definition format should be composable without confusing launch
policy with authority. Project trust and private overrides let users customize
without silently expanding access or changing session identity.

**Evolution:** precedence changed from 0015 through 0037 and 0038; namespaces
changed through 0034, 0039 and 0045. 0047 narrowed discovery to current
category paths and preserved independent ordinary Flexible execution.

## Original decisions

- [0015-use-reserved-definition-for-managed-project-leads](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0015-use-reserved-definition-for-managed-project-leads.md)
- [0018-use-standalone-lead-execution-profiles](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0018-use-standalone-lead-execution-profiles.md)
- [0024-support-trusted-project-orchestration-preferences](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0024-support-trusted-project-orchestration-preferences.md)
- [0034-separate-definition-namespaces](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0034-separate-definition-namespaces.md)
- [0037-prioritize-project-definition-overlays](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0037-prioritize-project-definition-overlays.md)
- [0038-private-repository-definition-overlays](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0038-private-repository-definition-overlays.md)
- [0039-use-coordinator-profile-directories](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0039-use-coordinator-profile-directories.md)
- [0041-allow-opt-in-working-directory-delegation](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0041-allow-opt-in-working-directory-delegation.md)
- [0042-keep-execution-overrides-assignment-scoped](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0042-keep-execution-overrides-assignment-scoped.md)
- [0045-categorize-execution-definitions-and-bind-assigned-lead-profiles](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0045-categorize-execution-definitions-and-bind-assigned-lead-profiles.md)
- [0047-isolate-coordinator-resolution-and-preserve-flexible-lead-execution](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0047-isolate-coordinator-resolution-and-preserve-flexible-lead-execution.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.
