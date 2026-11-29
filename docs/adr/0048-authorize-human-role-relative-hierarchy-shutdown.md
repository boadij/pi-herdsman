# Authorize human-confirmed role-relative hierarchy shutdown

## Status

Accepted

## Context

[ADR 0046](0046-authorize-chief-hierarchical-shutdown.md) authorizes Chief to
stop verified staff execution without transferring ownership or changing
project state. An Agent-only emergency command cannot settle a Manager's
project execution when the Manager has no directly owned Agents.

## Decision

An explicit human confirmation authorizes shutdown of the initiating
session's currently verified descendant execution. A Manager may stop both
assigned and ordinary supervised Lead subtrees. This does not transfer
Agent ownership, grant project-assignment authority, or expand the model's
assignment-bound `stop_lead` authority. A Chief's human command uses the same
staff authority as ADR 0046 but never requests exit of the initiating session.
A Lead stays within its existing exact Agent ownership.

Reuse ADR 0046's child-first settlement and admission boundaries for
Coordinator shutdown; a Lead's Agent-only shutdown does not need Coordinator
admission. Unknown or changed scope is not proof of absence. Read-only
discovery must not reconcile assignments. Preserve project state, histories,
and recovery references.

This supersedes only the supervision-stop limit of
[ADR 0021](0021-unify-direct-supervision-authority.md) for the
human-confirmed Manager command. All other assignment, ownership, and
project-lifecycle boundaries remain in force.

## Consequences

- The initiating Pi session remains open for all human scopes. Only Chief's
  explicit model-facing `all` scope requests graceful exit.
- A missing or suspended supervisory lease cannot silently reduce the scope
  to the session's Agent tree.
- Confirmation is not a durable pause or a change to model-tool authority.
