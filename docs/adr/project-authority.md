# Project assignments, supervision and Manager recovery

[Architecture decisions](README.md)

## Effective decision

A project assignment represents durable managed work. Its original branch-scoped
handle, exact immutable managed Pi session, verified physical checkout and
currently checked-out branch are distinct. Branch switching alone neither
transfers authority nor retires work.

Verified direct supervision grants bounded observation and communication,
including cooperative steering, for eligible assigned and ordinary Leads.
Only an exact current assignment grants managed project execution authority.
Agent ownership remains exact-session scoped. See [Destructive operation
authority](operation-authority.md) for shutdown exceptions.

Stopping execution, closing a workspace, changing Managers, and Lead settlement
do not resolve an assignment. Verified successful worktree removal or complete
trustworthy evidence of checkout absence retires it. Incomplete inventory,
unavailable topology or ambiguous provenance is not absence. The narrowly
scoped human-confirmed legacy release can relinquish an exact assignment with
unavailable provenance without claiming physical deletion.

Retirement commits authority removal before cleanup. Verified worktree
retirement moves the assignment outside the active namespace to pending
Manager context; clean up only matching assignment messages. Delivery is
repository-role scoped, without waking or interrupting the Manager for the
retirement notice. Exact receipt in Pi history proves delivery; recover
interrupted cleanup without restoring authority. Pending project messages also
survive Manager turnover until verified delivery. A retired managed session
never becomes an ordinary session.

A single live Manager lease is keyed by verified canonical Git common directory
across local Pi profiles and Herdr sockets for the OS account. Separate clones
are independent. Linked worktrees are not eligible primary Manager checkouts.
Local placement and staff discovery remain profile/socket scoped; an external
lease blocks competing activation but grants no local supervision. Manager
recovery uses the exact saved Pi session and verified launch readiness, not a
replacement conversation.

Account-wide Manager authority and launch reservations use the canonical OS
account home's default Pi data directory, under
`~/.pi/agent/pi-herdsman/account/manager-authority-v1/managers` (where `~`
means that canonical account home). Recovery references and ordinary data
remain profile-local. Reject redirected or invalid authority paths; on POSIX
require account ownership and no group/other write bits. Read-only inspection
does not create or repair the store.

**Why:** Physical topology changes independently of work and session identity.
Separating durable assignments from supervision and checkout observations
supports recovery without transferring control. The account-wide lease
prevents two local profiles from independently claiming the same checkout.

**Evolution:** explicit completion/discard (0012) gave way to worktree-based
retirement (0013), verified absence (0019), immutable managed session identity
(0029) and exact physical checkout provenance (0035). Pending Manager delivery
replaced permanent message history (0016); retirement context and cleanup
ordering were refined in 0022 and 0023. 0044 established cross-profile lease
scope; 0049 established its account-wide storage boundary.

## Original decisions

- [0012-manager-owns-project-assignment-resolution](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0012-manager-owns-project-assignment-resolution.md)
- [0013-use-herdr-worktree-removal-for-project-retirement](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0013-use-herdr-worktree-removal-for-project-retirement.md)
- [0016-consume-project-messages-after-manager-delivery](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0016-consume-project-messages-after-manager-delivery.md)
- [0017-use-project-assignments-for-managed-lead-authority](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0017-use-project-assignments-for-managed-lead-authority.md)
- [0019-retire-project-assignments-when-worktrees-are-absent](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0019-retire-project-assignments-when-worktrees-are-absent.md)
- [0021-unify-direct-supervision-authority](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0021-unify-direct-supervision-authority.md)
- [0022-commit-project-retirement-before-message-cleanup](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0022-commit-project-retirement-before-message-cleanup.md)
- [0023-deliver-worktree-retirement-through-pending-manager-context](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0023-deliver-worktree-retirement-through-pending-manager-context.md)
- [0029-use-immutable-managed-lead-session-identity](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0029-use-immutable-managed-lead-session-identity.md)
- [0033-allow-human-confirmed-legacy-assignment-release](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0033-allow-human-confirmed-legacy-assignment-release.md)
- [0035-separate-assignment-handle-from-checked-out-branch](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0035-separate-assignment-handle-from-checked-out-branch.md)
- [0044-recover-managers-by-exact-pi-session](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0044-recover-managers-by-exact-pi-session.md)
- [0049-store-manager-authority-under-default-pi-data](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0049-store-manager-authority-under-default-pi-data.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.

## Ordinary coordinator messages do not confer project authority

Verified direct staff and eligible peers can exchange ordinary messages across
runtime builds on the same supported messaging protocol. A message with strict
effects (such as retained assignment evidence) binds the exact-build
requirement in its durable record even when it shares a transport and kind
with ordinary messages. The protocol is separate from the loaded build and the
persisted schema version; it does not change assignment, lease, startup,
execution, or live control authority.
