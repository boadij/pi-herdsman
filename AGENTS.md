# Repository Project-Local AGENTS.md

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

## Repository documentation

Product, guide, reference, and maintainer documentation describes verified
current extension behavior. Historical ADRs instead preserve decisions made
at the time, including rejected alternatives and later supersession; they do
not redefine current runtime semantics.

- Keep `docs/reference/`, `docs/guides/`, and other current-behavior
  documentation current-version-only.
- Do not add historical release, migration, legacy-name, or compatibility
  guidance for removed behavior to current-behavior documentation.
- Document only verified current semantics and known limitations in those pages.

## Product philosophy

Repository changes must follow the scope and ownership principles in
[Product philosophy](docs/development/product-philosophy.md).

Keep Herdsman focused on the orchestration problems it owns. Prefer the
smallest integration-agnostic capability supported by demonstrated need, and
leave provider-, model-, extension-, tool-, storage-, and service-specific
semantics to their owners.

## Evidence-gated simplification

Treat compiler diagnostics, static analysis, audit findings, and review
suggestions as evidence to investigate, not automatic change requests.

Before acting on a finding:

1. Trace affected callers, consumers, runtime reachability, and the
   authoritative contract.
2. Identify the root cause; group cascading or duplicate diagnostics.
3. Prefer deletion, reuse, consolidation, and native capabilities over new
   code, dependencies, tooling, or configuration.
4. Make changes only when they demonstrably improve correctness, safety,
   simplicity, or maintainability; preserve existing behavior and safeguards.
5. Validate the affected contract using the smallest meaningful existing check.

Do not optimize for diagnostic counts, coverage percentages, or line counts.
Do not add abstractions, suppressions, or tooling merely to satisfy an analyzer.
If no worthwhile improvement is demonstrated, make no change.

When discovering a material issue during work:

- Verify the finding and check for existing reports.
- Report available reproduction steps, expected and observed behavior, impact,
  evidence, and whether it blocks the current task.
- Record a new issue when follow-up is needed; do not create speculative or
  duplicate reports.
- Include the tracking reference when one exists.

For occasional repository-wide investigations, use the
[simplification-audit skill](.agents/skills/simplification-audit/SKILL.md).

## Instruction and interface design

Repository changes must follow the principles in
[Instruction and interface design](docs/development/instruction-interface-design.md).

Apply them across runtime behavior, model-facing instructions, tools, schemas,
state, validation, documentation, tests, and public interfaces.

## Runtime instruction authority

Runtime behavior and authoritative runtime contracts define Herdsman's
operational semantics. Documentation, specialized skills, examples, and tests
must reflect these semantics rather than redefine them.

The runtime contract must remain sufficient without loading any optional skill.
Bundled skills provide task-specific guidance, not another operational contract.

When changing an invariant:

1. change its authoritative source first;
2. update only affected projections;
3. remove obsolete or overlapping reinforcement;
4. verify that all remaining representations preserve the same meaning.

A behavioral invariant may be reinforced at multiple model-facing decision
points when timing or salience materially affects reliability. Those projections
must preserve one meaning and must not evolve into independent rules.

Do not add runtime skill loading, generated prompt files, a prompt registry, or
another synchronization subsystem merely to keep prose copies aligned.

## Architecture decisions

Before making a durable architectural change, inspect relevant records in
`docs/adr/`. Do not contradict an active ADR without superseding it in the
same change. Record only durable, non-obvious architectural decisions; keep
local implementation facts in code or comments and agent operating instructions
in `AGENTS.md`.

## Code map

This is a curated guide to significant architectural entry points, not an
exhaustive file inventory. The agent making a structural change updates affected
entries in the same PR when paths or responsibilities change or important
components are added or removed. When an entry is found to be stale or missing,
verify the relevant source and correct it. Reviewers check affected entries.
Group routine tests by area rather than enumerating every test file.

- `extension/index.ts`: Pi extension composition, shared registration (including Chief project tools), and runtime selection.
- `extension/chief-project.ts`: Chief repository preparation, legacy workspace startup and exact Manager recovery, and fresh Core Manager startup and retained readiness settlement under repository-scoped launch guards.
- `extension/pi-session.ts`: Native exact Pi session reservation before dispatch.
- `extension/coordinator-session.ts`: Coordinator session directory and assigned Lead definition binding before dispatch.
- `extension/coordinator-startup.ts`: Coordinator invocation flag codec, shared startup evidence reconciliation, exact readiness/absence checks, and authorized settlement.
- `extension/workspace-lifecycle.ts`: Chief workspace opening, verified reuse, and native renaming.
- `extension/project-discovery.ts`: Shared read-only Chief environment discovery for the ambient snapshot and explicit tool, including verified checkout associations and Manager status.
- `extension/manager-recovery.ts`: Shared read-only validation of saved Manager Pi sessions for exact recovery and discovery.
- `extension/agent-controller.ts`: Shared owner-side Agent delegation, control, recovery, and result lifecycle.
- `extension/managed-agent-runtime.ts`: Managed-Agent request, result, context, metadata, and nested-delegation runtime.
- `extension/lead-runtime.ts`: Shared legacy and Core Lead initialization, profile, and lifecycle; role composition, project integration wiring, and legacy supervisory activation and restoration.
- `extension/lead/commands.ts`: Lead command menus, settings UI, and command dispatch.
- `extension/lead/shutdown.ts`: Verified role-relative hierarchy shutdown, admission exclusion, child-first traversal, and settlement reporting.
- `extension/git.ts`: Bounded Manager Git command runner.
- `extension/git-worktree.ts`: Bounded native Git worktree inventory observation, NUL-framed parsing, and caller-directed linked-worktree provisioning with exact checkout verification.
- `extension/lead/project.ts`: Managed project work operations, explicit-target integration and guarded finalization, exact child-first Coordinator stop, and Git worktree inspection.
- `extension/lead/coordination.ts`: Lead coordination, peer messaging, and session discovery.
- `extension/agent-definitions.ts`: Category-aware definition discovery, layering, validation, edit targets, and launch arguments.
- `extension/definition-identity.ts`: Pure definition-name and reserved-category validation shared with standalone peer supervision.
- `extension/agents/`: Bundled delegable Agent definitions.
- `extension/coordinators/`: Bundled Coordinator profiles in `leads/`, `managers/`, and `chief.md`.
- `extension/coordinator-target.ts`: Coordinator target identity and session bindings.
- `extension/herdr.ts`: Herdr topology, verified Git checkout identity, workspace and pane preparation, and process launch and ownership.
- `extension/terminal-backend.ts`: Prepared Agent invocation and execution verification contracts.
- `extension/herdr-core-execution.ts`: Experimental Core adapter for fresh-owner execution, managed admission, supervised Coordinator launch, and exact readiness settlement for supervised launches and ordinary Lead restore.
- `extension/herdr-core.ts`: Experimental Herdr Core admission, exact Pi session binding, Agent launch, and natural settlement verification.
- `extension/herdr-core-process.ts`: TypeScript adapter for native process observations and Core RPC over the helper’s verified connection.
- `extension/core-installation.ts`: Shared resolution and trust checks for installed native Pi and Herdr Core executables.
- `extension/native/herdr-core-observer/`: Rust helper with macOS and Linux implementations for process identity and socket peer verification, plus shared clean Pi exec and same-connection RPC relay.
- `scripts/build.mjs`: Portable package build and private immutable Core development builds that bundle the platform-native observer.
- `.github/workflows/npm-prepare.yml`, `scripts/package-observers.mjs`, and `scripts/package-audit.mjs`: Shared npm preparation and installed acceptance, native observer provenance and assembly, and portable/native package audits.
- `extension/manager-git.ts`: Manager Git bootstrap, checkout verification, inspection, and constrained native Git mutations.
- `extension/repository.ts`: Repository source validation, local directory preparation, and native Git clone verification.
- `extension/repository-path.ts`: Safe clone destination path and segment validation.
- `extension/mailbox.ts`: Durable mailbox protocol and record persistence.
- `extension/peer-transport.ts`: Remote peer transport, delivery, and retry handling.
- `extension/peer-correspondence.ts`: Durable peer correspondence, replies, and evidence exchange.
- `bin/peer-bridge.ts`: Remote peer bridge protocol and durable acceptance.
- `extension/storage.ts`: Persistent results, evidence artifacts, and data-root paths.
- `extension/upgrade-notice.ts`: Advisory interactive build-change notification and profile-scoped observation.
- `extension/compatibility.ts`: Runtime build identity and compatibility validation.
- `extension/core.ts`: Shared lifecycle and message-preparation logic.
- `extension/errors.ts`: Structured extension error categories.
- `extension/lock.ts`: Process-lock ownership, exact-session activation, and profile/socket-scoped Coordinator admission.
- `extension/presentation.ts`: Model, TUI, and status presentation.
- `extension/config.ts`: Flat Pi Herdsman configuration.
- `extension/supervision.ts`: Chief, Manager, and Lead authority, leases, live Coordinator presence, supervision state, and staff tool contracts; exact-session Coordinator definition bindings, validated account-wide Manager authority storage, and profile-local Manager recovery references.
- `extension/support.ts`: Shared extension integration-test mocks and fixtures.
- `extension/*.test.ts`, `extension/lead/*.test.ts`: Extension runtime, command, and integration tests.
- `bin/*.test.ts`, `scripts/*.test.mjs`: Peer bridge and development tooling tests.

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

## Development loop

Follow the documented development workflow by default. An explicit human
decision may authorize a scoped exception to local workflow requirements
within applicable authority and security boundaries. Complete unaffected
checks and report incomplete or failed verification accurately. Such an
exception does not waive required CI or merge safeguards.

During implementation, run the smallest relevant test file first:

```sh
npm test -- extension/<area>.test.ts
```

Narrow further when useful:

```sh
npm test -- --test-name-pattern="<pattern>" extension/<area>.test.ts
```

Focused tests provide development feedback. Complete implementation,
focused tests, smoke testing, review, and checks that may require source fixes
before formatting. Resolve `npm run typecheck`,
`npm run lint -- --deny-warnings`, and `npm run check` failures while code
retains its working layout. Follow the order in
[Development validation](docs/development/validation.md): run `npm run format`
as the final pre-commit source mutation, after those checks pass or an applicable
human-authorized exception permits proceeding. Then run only `npm run format:check`
and `git diff --check` before staging or committing.
If a subsequent failure requires edits, repeat the relevant pre-format checks
before formatting again.

For changes crossing the real Pi/Herdr runtime boundary, prefer the relevant
simulated smoke scenario first when it covers the behavior. Pi, Herdsman, and
Herdr still run for real; only model decisions are scripted:

```sh
npm run smoke -- herdr-tui --simulated
npm run smoke -- continuation --simulated
npm run smoke -- chief-tree --simulated
npm run smoke -- terminal-failure --simulated
```

Use real-model smoke (omit `--simulated`) when validating model decisions,
instruction adherence, provider behavior, or coverage simulation cannot prove.
`manager-recovery` is live-only (`npm run smoke -- manager-recovery`).
Run only relevant scenarios. Smoke is opt-in, and plain `npm run smoke`
still uses the configured real model. Complete smoke before final
formatting/validation; see [Smoke testing](docs/development/smoke-testing.md).

### Testing architecture

- Test behavior at its lowest authoritative layer.
- Integration tests prove wiring and layer crossings, not duplicate lower-layer matrices.
- Table-drive variants of one invariant.
- Keep separate test files only for source boundaries or required process/module-mock isolation.
- Add no dependency or fixture abstraction when `node:test` and a few lines suffice.

## Validation

- Follow the detailed validation order in [Development validation](docs/development/validation.md).
