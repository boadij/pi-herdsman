# Pi Herdsman repository

Herdsman coordinates Pi sessions through native Herdr and Git capabilities.
Follow [product philosophy](docs/development/product-philosophy.md) and prefer
deletion, reuse and native contracts. Trace affected callers and verify findings
before changing behavior. Fix the root cause; do not optimize for diagnostic
counts, coverage or line counts. Record verified material follow-up only after
checking existing reports.

## Public disclosure safety

Before publishing to GitHub or another public destination, inspect the exact
outgoing material, including commits (diffs, messages, and metadata), issues,
pull requests, comments, reviews, releases, logs, artifacts, and attachments.

Publish only necessary, authorized information. Omit secrets, confidential
material, private personal details, and private infrastructure information.
Redact sensitive details in diagnostic output, paths, screenshots, and examples
using non-reconstructable placeholders without distorting technical evidence.

Preserve legitimate public attribution and record integrity: Git author and
committer identities, co-author credits, and release acknowledgments are not
inherently sensitive merely because they identify people. Do not silently
anonymize contributors, change Git identities, falsify evidence, or rewrite
history as a privacy precaution.

If private information cannot be withheld without altering an authoritative
record, withhold publication and seek authorization for a correction. Access
to private material is not authorization to publish it. Do not assume another
agent, reviewer, or scanner has already checked the outgoing content.

If a disclosure occurs, do not repeat the sensitive material publicly.
Revoke or rotate exposed credentials and coordinate remediation privately;
edits and deletion may not remove already published copies.

## Architecture and documentation

- Never infer identity, ownership, authority or completion from visibility,
  naming, placement or incomplete observations. Preserve exact-session
  ownership, durable intent, explicit evidence and recoverability.
- Runtime contracts define operational semantics and remain sufficient without
  optional skills. Update the authoritative contract first, then affected
  projections; remove obsolete reinforcement. Do not build prompt synchronization
  infrastructure.
- Inspect [effective architecture decisions](docs/adr/README.md) before
  changing durable invariants. Do not contradict active decisions without
  updating them; preserve historical rationale and provenance.
- Document verified current behavior in its canonical home. Keep removed
  contracts and migration guidance in release history, not current guides.
  See [documentation policy](CONTRIBUTING.md#documentation).

## Code map

Paths are relative to `extension/` unless stated otherwise.

| Area                             | Entry points                                                                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Extension and role selection     | `index.ts`, `lead-runtime.ts`                                                                                                           |
| Agent execution and recovery     | `agent-controller.ts`, `managed-agent-runtime.ts`                                                                                       |
| Pi session identity parsing      | `pi-session-identity.ts`                                                                                                                |
| Coordinator startup and recovery | `chief-project.ts`, `pi-session.ts`, `coordinator-session.ts`, `coordinator-startup.ts`, `coordinator-target.ts`, `manager-recovery.ts` |
| Project discovery and work       | `project-discovery.ts`, `workspace-lifecycle.ts`, `lead/project.ts`, `lead/shutdown.ts`                                                 |
| Authority and assignment state   | `supervision.ts`, `lock.ts`                                                                                                             |
| Definitions and config           | `agent-definitions.ts`, `definition-identity.ts`, `config.ts`, `agents/`, `coordinators/`                                               |
| Herdsman Designer                | `designer/runtime.ts`, `designer/server.ts`, `designer/inventory.ts`, `designer/catalog.ts`, `designer/browser/`, `../bin/designer.ts`  |
| Designer companion core          | `designer/companion.ts`, `designer/channel.ts`                                                                                          |
| Designer editing                 | `designer/edit-session.ts`, `designer/source-patch.ts`, `agent-definitions.ts`                                                          |
| Herdr and Git                    | `herdr.ts`, `directory-identity.ts`, `git.ts`, `git-worktree.ts`, `manager-git.ts`, `repository.ts`, `repository-path.ts`               |
| Durable handoff and evidence     | `mailbox.ts`, `storage.ts`, `core.ts`                                                                                                   |
| Communication                    | `lead/coordination.ts`, `peer-transport.ts`, `peer-correspondence.ts`, `../bin/peer-bridge.ts`                                          |
| Presentation and commands        | `presentation.ts`, `lead/commands.ts`, `lead/shared-markdown.ts`                                                                        |
| Runtime compatibility            | `compatibility.ts`, `upgrade-notice.ts`, `errors.ts`                                                                                    |
| Tests                            | `*.test.ts`, `lead/*.test.ts`, `support.ts`, `../bin/*.test.ts`, `../scripts/*.test.mjs`                                                |

Core execution: `terminal-backend.ts`, `herdr-core-execution.ts`, `herdr-core.ts`,
`herdr-core-process.ts`, `core-installation.ts`, `native/herdr-core-observer/`.
Native packaging: `scripts/build.mjs`, `scripts/package-observers.mjs`,
`scripts/package-audit.mjs`, `.github/workflows/npm-prepare.yml`.

Update affected map entries when responsibilities or paths change.

## GitHub issue creation

Before creating or substantially revising a GitHub issue, follow the
[issue guidance](CONTRIBUTING.md#issues), including its AI-assisted issue
creation rules. Evaluate the proposal against relevant evidence, explain
material inconsistencies to the user, and seek their decision before
changing the intended scope or outcome. Preserve uncertainty and review
the exact outgoing content under the public disclosure policy above.

## GitHub workflow

- Work on a feature branch, either in this repository or a fork, depending
  on write access. Open pull requests against upstream `main`.
- Never push directly to upstream `main` or bypass branch protection.
- Use Conventional Commit PR titles (see `CONTRIBUTING.md`). Pull requests
  are squash-merged.
- Before merging, required CI checks must pass and the branch must be up
  to date with upstream `main`.

For explicitly authorized native GitHub stacks rooted at upstream `main`,
the PR target and freshness rules above apply to each layer's actual parent
branch, with the bottom layer targeting `main`. Required checks and reviews
must cover the exact material being merged. The Manager coordinates stack
topology and worktree ownership. The Ship Agent performs only separately
authorized delivery operations.

Upstream skill examples do not override these safeguards. Do not install
extensions, change Git configuration, force-push, rewrite another Lead's
branch, or combine unauthorized writes. Inspect the complete affected stack
and command side effects before any mutation. Stop if the stack operation
cannot preserve worktree ownership, separate authorization, matching-head
merge guards, required CI, or squash-merge policy.

## Development and validation

Follow [Development validation](docs/development/validation.md). An explicit
human decision may authorize a scoped local verification exception, never
waive required CI or merge safeguards. Report incomplete or failed checks.

During implementation run the smallest relevant test:

```sh
npm test -- extension/<area>.test.ts
```

Test meaningful behavior at its lowest authoritative layer. Integration tests
prove wiring and boundaries, not repeated lower-layer matrices. Use existing
node:test and fixtures; add no test without a realistic uncovered regression.
See the [testing skill](.agents/skills/testing/SKILL.md) for detailed guidance.

For real Pi/Herdr boundaries use relevant simulated smoke when it proves the
contract. Use live-model smoke for actual model behavior or uncovered provider
semantics; `manager-recovery` is live-only. Smoke is opt-in. See
[Smoke testing](docs/development/smoke-testing.md).

Complete implementation, focused tests, relevant smoke, review and
`npm run typecheck`, `npm run lint -- --deny-warnings`, `npm run check`
before formatting. Run `npm run format` as the final pre-commit source
mutation; then only `npm run format:check` and `git diff --check` before
staging or committing. If later changes are needed, repeat affected pre-format
checks before formatting again.

Use the [simplification audit](.agents/skills/simplification-audit/SKILL.md)
for repository-wide investigations.
