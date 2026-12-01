---
name: herdsman-upgrade
description: Inspect, upgrade, migrate, or recover Pi Herdsman installations when builds change or configuration and workflows may need adaptation.
---

# Herdsman upgrade and recovery

A build-change notice does not mean migration is required. A successful
startup does not establish that customizations still take effect.

For migrations, we recommend a capable agentic coding model rather than a
weaker model.

## Phase 1: Inspect and plan (read-only)

Inspect the whole relevant configuration before proposing any changes. Use
read-only tools; where you can select tools at Pi launch, use
`--tools read,grep,find,ls`. See the [standalone inspection procedure](../../docs/guides/recovery.md#migration-after-a-build-change)
if the current session is unsuitable. Make no migration writes in this phase.

- Distinguish inspection, configuration migration, package upgrade, and recovery.
- Identify the actual package source and installed version, the running
  build, the intended target, and the affected configuration scopes.
  Treat the reported previous build as evidence, not proof of the current
  configuration or its migration history.
- Read applicable changes in [the changelog](../../CHANGELOG.md). For
  missing details or development builds, verify relevant Git revisions
  and inspect the corresponding diffs, commits, PRs, or releases. A
  runtime build hash is not a Git commit.
- Use the target build's [configuration reference](../../docs/reference/configuration.md)
  and [definition schema](../../docs/reference/agent-definition-schema.md).
  These links are relative to this skill directory; if inspecting another
  target, use that target's corresponding documentation.
- If the previous version is unknown, inspect what actually exists and
  investigate relevant changes without guessing a baseline. Historical
  instructions are evidence, not authorization to execute them.
- Inventory custom settings, definitions, instructions, and workflows across
  applicable scopes. Use the [agent-definitions skill](../agent-definitions/SKILL.md)
  to identify definition layers and canonical destinations under the target's
  contract. Inspect each affected source and destination, their assets, and
  the original resolved target of any symlink to be relocated. If the selected
  tools cannot verify a needed detail, request that observation from the operator.
- Present one plan covering all affected customizations: what stays, what
  changes, how each conflict is resolved, what to back up, what to verify,
  and whether any source is to be retired. Preserve definition identity,
  configuration scope and precedence, trust, and unrelated customizations.

**Stop the entire migration if any conflict is unresolved.** Report the
conflicts and decisions needed; do not make a backup, stage changes, or carry
out even the unconflicted parts. If evidence is insufficient, report the gap
instead of guessing. If already compatible, report that no changes are needed.
Otherwise, present the resolved plan and obtain explicit authorization before
creating a backup or executing migration changes.

## Phase 2: Execute and verify the authorized plan

Begin only with a resolved plan. If the inspected state has changed, return
to read-only inspection and planning.

- Coordinate affected sessions and shared resources before replacing a build
  or editing shared configuration. Settle work or arrange safe handoffs before crossing
  compatibility boundaries, and avoid competing writers.
- Before any migration writes, use native tools to make a complete backup of
  the affected configuration at the planned location, preserving symlinks.
  Independently verify the backup against the untouched source: check the exact
  layout, full inventory, file bytes, and literal symlink targets. Stop without
  migrating if any check fails or cannot be performed.
- Proceed with migration only after backup verification passes and with explicit
  execution authorization. Use the existing installation or deployment mechanism.
  See [Container maintenance](../../docs/guides/container-maintenance.md)
  for container deployments. Apply only authorized changes in dependency
  order. After an interruption, reinspect actual state before continuing.
- Preserve runtime persistence, session identities, and assignment
  ownership records. Work within existing role, tool, and trust policies.
- Keep any source slated for retirement in place while preparing its
  destination. Independently verify the result rather than relying on write
  tool success: inspect the actual filesystem paths on disk and use the
  target build's resolver to confirm the intended effective configuration,
  including preferences from both sides of a merge. Resolve relative assets
  from the directory of the definition that declares them, and verify any
  relocated symlink resolves to its original target.
- Retire a source only after validation passes and only if retirement is
  explicitly authorized. After retirement, recheck the exact paths and rerun
  the target resolver. If a check fails or cannot be performed, stop and
  report the limitation; do not claim success or retire an unvalidated source.
- Reload, refresh, or recover affected sessions using the documented
  lifecycle mechanisms in [Recovery](../../docs/guides/recovery.md).
  Verify the target installation, running build, and affected behavior, and
  check runtime compatibility before resuming coordination.
- Report changes, verification evidence, and remaining limitations or
  recovery work. If Herdsman cannot initialize or the current session
  lacks the needed capabilities, follow the standalone Pi procedure in
  the recovery guide or coordinate with an authorized executor. This
  skill requires no Herdsman tools and grants no additional capabilities.
