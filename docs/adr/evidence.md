# Evidence ownership, transfer and result identity

[Architecture decisions](README.md)

## Effective decision

Use explicit `files` for evidence transfer where the operation accepts it.
A recipient does not implicitly inherit a sender's conversation or attachments.
Historical conversation belongs to native Pi continuation/forking. Keep
semantic result references (`result:<agent>#<index>`) model-facing; canonical
storage identity remains internal. A reference identifies evidence, not
permission to access it.

The Manager alone owns project-wide required evidence. Initial project work
retains its brief and explicitly supplied files; authorized retained staff
messages add requirements. Ordinary root Leads cannot retain project evidence
through delegation. Eligible managed Agents may retain local evidence for
their descendants. Immutable accepted versions and ownership survive handoff.
Previously accepted requirements are presented by reference; current task and
explicitly selected files come first. `read_evidence` provides bounded,
authorized retrieval.

A verified Manager may read published results and retained evidence rooted in
its exact current assignments, including verified nested ancestry, without
acquiring Agent ownership. Sibling assignments share nothing implicitly.
Explicit transfer establishes receiving access; retained cross-assignment
snapshots receive new ownership.

Ordinary Chief, staff, supervisor, peer and project messages deliver complete
strict UTF-8 attachments within configured budgets or reject the handoff.
Retain governs future requirements, not immediate delivery. Oversized physical
records use a private immutable integrity-checked payload resolved before Pi
delivery; existing authorization and receipt semantics remain. Managed Agent
mailboxes and initial assignment delivery have their own contracts.

**Why:** Explicit, immutable evidence avoids accidental dependence on another
conversation or mutable file. Semantic references make reuse practical without
granting access merely through naming.

**Evolution:** 0026 corrected project retention authority in 0025; 0028 replaced
automatic embedding of historical requirements with reference-first
presentation. 0036 added narrowly scoped Manager evidence access.

## Original decisions

- [0001-keep-semantic-result-references-model-facing](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0001-keep-semantic-result-references-model-facing.md)
- [0005-use-files-for-explicit-evidence-handoffs](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0005-use-files-for-explicit-evidence-handoffs.md)
- [0025-propagate-explicit-required-assignment-evidence](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0025-propagate-explicit-required-assignment-evidence.md)
- [0026-manager-owns-project-required-evidence](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0026-manager-owns-project-required-evidence.md)
- [0027-deliver-complete-text-in-coordination-messages](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0027-deliver-complete-text-in-coordination-messages.md)
- [0028-reference-historical-assignment-evidence](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0028-reference-historical-assignment-evidence.md)
- [0036-authorize-manager-project-evidence](https://github.com/boadij/pi-herdsman/blob/8abd4475011cd9e9452a3c0017206b767b900ed4/docs/adr/0036-authorize-manager-project-evidence.md)

The original records preserve their full historical rationale and supersession
notes. Public documentation and runtime source describe current behavior.
