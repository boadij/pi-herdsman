# Delegation

[Documentation index](../README.md)

Delegation is bounded, direct, and ownership-local.

## Lead

An eligible root Pi session may delegate directly. A Lead with an omitted
`agents` field may use any available effective Agent definition; an explicit
list restricts it to those names, and an empty list disables fresh delegation.
Manager and Chief may use only the definitions listed in their effective
`agents` profile; an omitted or empty list disables fresh direct delegation.
Fresh delegation includes both new assignments and continuations. This policy
applies to direct children only and is independent of
ordinary `tools` and does not grant staff authority. The exact session that
starts an Agent owns it; supervising another session does not confer ownership
of that session's Agents. Existing owners can continue managing their own work
even when fresh delegation is disabled.

The Lead retains architecture, global scope, acceptance, integration, and
final decision authority for its assignment.

## Delegating agent

A managed Agent may delegate to the definitions in its effective
`agents` allowlist only when delegation is enabled by its tool policy. Every
managed agent receives `await_owner` and `notify_owner`; qualifying delegating agents also receive
Agent ownership tools. See the [agent-definition schema](../reference/agent-definition-schema.md#managed-agent-coordination-tools)
for the exact eligibility, exclusion, and mandatory-tool rules.

A delegating agent:

- delegates only to its permitted agent definitions;
- owns only its direct agents;
- integrates direct agent results into its own assignment;
- remains subordinate to the lead's approved objective.

Nesting is bounded by the global `maxAgentDepth` setting (see
[Configuration](../reference/configuration.md)). Agents are numbered by
generation below the root controller: an agent started by a Lead, Manager, or
Chief has depth 1, its direct agents have depth 2, and so on. An agent whose
depth has reached `maxAgentDepth` is a leaf: its effective metadata and launch
policy remove the `agents` allowlist and delegation tools. With the default
`maxAgentDepth` of `2` the structure is:

```text
root controller (Lead, Manager, or Chief)
└── delegating agent        (depth 1)
    └── agent               (depth 2, leaf)
```

A root controller may have many direct agents, and each direct agent below the
limit that is explicitly delegation-enabled may have its own direct agents. A
delegation-capable agent remains an agent at every depth; it is not a separate
public role. `maxAgentDepth: 1` makes every agent a leaf; `maxAgentDepth: 4`
allows chains of four agents. Delegation at every level still requires the
launching agent's definition to list `agents`, and each level may delegate only
to definitions in its own allowlist. When a delegated agent's result is
delivered and cleaned up, any agents it still owns are closed with it, as they
are for a root controller. Questions from `await_owner`, results, stop, and
continuation always go through the direct owner, so each level behaves the
same whatever its depth. Lowering `maxAgentDepth` never removes running
agents: they stay manageable, but agents at the new limit can no longer start
further agents.

Physical placement is presentation only and never determines ownership. A
Lead's placement setting controls direct agents: `tab` shares one tab per lead,
`subtree` gives each direct agent a fresh tab, and `split` stays in the caller's
tab. Manager and Chief launches use their actual session cwd and the existing
definition trust and cwd rules, not an inferred supervised-project placement.
Nested delegation always splits inside the owner's current tab, regardless of
the setting.

For example, the logical ownership tree and a subtree layout are separate:

```text
logical ownership             physical subtree layout

lead                          [lead]
├── implementer        →      [implementer]
│   └── scout                  ├─ implementer
└── reviewer                    │  └─ scout
                               └─ [reviewer]
```

Physical layout never determines ownership; the durable owner/session
relationships do.

## Delegation and parallelism

Delegation and parallelism are separate choices. An Agent can own a task
even when later work depends on its result. Only independent work benefits
from concurrent execution.

| Example                                   | Appropriate arrangement          |
| ----------------------------------------- | -------------------------------- |
| Inspect code and research an upstream API | Two independent Agents           |
| Implement a fix, then review it           | Ordered assignments              |
| Make a small edit                         | Direct work in Flexible mode     |
| Change the same module concurrently       | Separate worktrees or one writer |

Every unresolved task scope has one executor. Delegating it transfers
execution ownership to the Agent; the owner retains coordination and
acceptance. Other work can proceed if it does not overlap or depend on
that assignment. Once the result arrives, the owner can integrate it,
validate it or assign follow-up work.

Assigned Leads report to their Manager after their active herd run settles.
This delivers the result without closing the project assignment.

See [Asynchronous orchestration](lifecycle.md#asynchronous-orchestration) and
[Working with Agents](../guides/working-with-agents.md) for examples.

## Clarification across ownership edges

An agent may notify its exact direct owner without blocking through
`notify_owner`, or request an answer required to proceed through `await_owner`.

A delegating agent with no unresolved direct-agent work follows normal
`await_owner` eligibility. If unresolved direct agents exist, every unresolved
child must itself be validly blocked on an owner question. Ordinary active work
or an undelivered result still blocks escalation. Questions are not
automatically forwarded through an ownership chain.

## Closing

Closing a delegating agent cascades through its directly owned agents first.
Cleanup remains ownership-safe: if a required agent cannot be proved or
closed, the delegating agent is preserved rather than destructively guessing.

## See also

- [`await_owner` API](../reference/await-owner.md)
- [`notify_owner` API](../reference/notify-owner.md)
- [Lifecycle](lifecycle.md)
- [Handoffs and files](../guides/handoffs.md)
