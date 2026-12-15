# Authorization for Git operations and hierarchical shutdown

[Architecture decisions](README.md)

## Effective decision

Settings administration and execution authority are distinct. A human can
administer permissions for a verified current repository independently of an
active Manager; increases require explicit confirmation. Repository content
does not grant authority. Revalidate identity and reject stale changes.

Manager removal requires verified current assignment and checkout authority,
occupancy and cleanliness checks, operation locks and guarded non-forced Herdr
removal. Human confirmation is the default. Explicit repository-scoped
preauthorization waives only the additional confirmation. Without it, a
model request records pending intent and returns without waiting. Pending
intent survives reload of the same active Pi session branch via versioned
request/resolution entries. It never grants deletion authority. Confirm the
exact current request and revalidate all guards; dismissal, cancellation or
explicit Manager leave resolves the matching intent.

Local integration and source finalization require a separate opt-in
permission, disabled by default. Verify committed Git ancestry contains the
exact accepted source revision; command success, Lead completion or checkout
absence are not proof. Only then may guarded cleanup of the exact authorized
source checkout proceed. This is not general removal permission.

Chief may stop a verified supervised hierarchy child-first under its
model-facing scope, optionally requesting its own graceful shutdown after
staff settlement. Human-confirmed role-relative shutdown lets Managers stop
assigned and ordinary supervised Lead subtrees, and Chief stop its verified
staff without requesting its own exit. A Lead remains within its Agent
ownership. This does not broaden model-facing assignment-bound stop authority.
Unknown scope is not absence. Preserve assignments, branches, worktrees,
history and recovery references; shutdown is not project retirement.

**Why:** Authorization must survive neither stale targets nor confused roles.
Independent approval should not suspend unrelated execution. Git integration
evidence and destructive cleanup have different safety requirements.

**Evolution:** 0030 introduced repository preauthorization; 0031 replaced
process-local intent with session-branch durable intent. 0032 introduced the
separate integration permission; 0040 separated settings administration from
execution. 0046 and 0048 establish distinct model and human shutdown scopes.

## Original decisions

- [0020-authorize-confirmed-manager-worktree-removal](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0020-authorize-confirmed-manager-worktree-removal.md)
- [0030-project-scoped-manager-removal-approval](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0030-project-scoped-manager-removal-approval.md)
- [0031-durable-manager-worktree-removal-approval](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0031-durable-manager-worktree-removal-approval.md)
- [0032-authorize-manager-integration-and-finalization](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0032-authorize-manager-integration-and-finalization.md)
- [0040-separate-repository-settings-from-manager-authority](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0040-separate-repository-settings-from-manager-authority.md)
- [0046-authorize-chief-hierarchical-shutdown](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0046-authorize-chief-hierarchical-shutdown.md)
- [0048-authorize-human-role-relative-hierarchy-shutdown](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0048-authorize-human-role-relative-hierarchy-shutdown.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.
