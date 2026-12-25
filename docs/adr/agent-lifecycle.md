# Agent identity, ownership and durable lifecycle

[Architecture decisions](README.md)

## Effective decision

Persist durable intent, assignment identity and ancestry. Derive process,
placement and liveness from verified Pi and Herdr evidence. The exact Pi
session owns its durable Agent tree; physical visibility or supervision is
not ownership. Fresh delegation permission and recovery of existing owned
work are distinct. Invalid ancestry or uncertain runtime evidence fails closed.

Fresh delegation and historical continuation are separate operations.
Continuation preserves the saved session identity and established execution
context rather than accepting identity overrides. A managed Agent generation
handles one assignment; a fresh Agent is appropriate for independent work.

Store ordinary durable state and configuration under the resolved Pi agent
directory's Herdsman namespace. Account-wide Manager authority is a deliberate
exception (see [Project authority](project-authority.md)). Temporary prompt
snapshots may use operating-system temporary storage.

When context retirement is enabled, native threshold-compaction interception
retires the managed session, cancels that compaction, and limits the Agent to
finishing or handing off coherent work. Retirement persists; retired sessions
are not eligible for historical continuation under that policy.

The mailbox version governs durable settlement and receipts across builds
supporting the same record semantics. Live execution and control require
matching builds. Preserve unsupported records and report diagnostics.

Only the direct owner receives a terminal result. If cleanup is interrupted,
a verified owning ancestor can finish it deepest-first after proving each
retained completion and notification against its direct owner's session.
A receipt proves delivery, not terminal identity or control authority.

**Why:** A session, process and assignment have different lifetimes. Durable
ownership supports recovery without guessing from current placement. Retirement
preserves the working context for a reliable handoff.

**Rejected:** persisting observations as authority, ownership through physical
visibility, continuation that changes saved identity, and treating live build
compatibility as a prerequisite for all durable settlement.

## Original decisions

- [0002-persist-intent-and-derive-runtime-state](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0002-persist-intent-and-derive-runtime-state.md)
- [0003-use-durable-ownership-for-agent-scope](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0003-use-durable-ownership-for-agent-scope.md)
- [0004-separate-delegation-from-continuation](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0004-separate-delegation-from-continuation.md)
- [0007-store-durable-state-under-pi-agent-data](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0007-store-durable-state-under-pi-agent-data.md)
- [0010-retire-managed-agent-sessions-before-threshold-compaction](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0010-retire-managed-agent-sessions-before-threshold-compaction.md)
- [0043-build-independent-agent-settlement](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0043-build-independent-agent-settlement.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.
