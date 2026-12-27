# Smoke testing

[Documentation index](../README.md) · [Development validation](validation.md)

Use smoke when a change crosses the real Pi/Herdr boundary. The harness builds
the candidate and starts disposable Pi and Herdr state in an owned named
headless server. It does not modify the invoking Herdr server or the installed
Herdsman. Cleanup targets only owned resources.

## Choose a scenario

Prefer simulated acceptance when the relevant guarantee is a runtime contract.
Simulation scripts only model decisions; Pi, Herdsman, Herdr and Git perform
the real operations. Use a live model for model behavior, instruction
adherence, provider behavior or gaps not covered by simulation.

```sh
npm run smoke -- herdr-tui --simulated
npm run smoke -- continuation --simulated
npm run smoke -- chief-tree --simulated
npm run smoke -- chief-manager --simulated
npm run smoke -- manager-recovery
```

| Scenario                             | Meaningful evidence                                                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `herdr-tui`                          | Nested delegation, candidate extension propagation and result delivery.                                                           |
| `continuation`                       | Exact persisted Pi-session continuation across Agent generations.                                                                 |
| `chief-tree`                         | Chief activation and native session-tree restoration of Lead tools.                                                               |
| `chief-manager --simulated`          | Chief workspace/project preparation, Coordinator startup, exact Manager recovery, hierarchy shutdown and preserved work.          |
| `supervisor-agent --simulated`       | Chief-owned Agent delegation, result delivery and role exit.                                                                      |
| `manager-bootstrap`                  | Live-only confirmed Git initialization and first assignment from a non-Git primary workspace.                                     |
| `manager-recovery`                   | Live-only delegation, review, stop/resume, turnover and pending messages, verified retirement and refusal to resume retired work. |
| `manager-handoff --simulated`        | Durable pending project message across Manager absence and role reentry.                                                          |
| `manager-merge --simulated`          | Actual Git integration, divergence handling and exact source-worktree/assignment retirement. Not an every-PR gate.                |
| `agent-crash-recovery --simulated`   | Isolated Herdr restart, exact owner reopen, recovery receipt and new-generation continuation.                                     |
| `terminal-failure`                   | Assigned-Lead controlled terminal failure with partial output, preserved assignment and actionable report.                        |
| `agent-terminal-failure --simulated` | Managed-Agent terminal failure reaches its exact owner without accepting partial text as success.                                 |
| `deep-chain --simulated`             | Four nested Agent levels, depth policy, direct owner questions, results and rendered visibility.                                  |
| `role-switching --simulated`         | Native role transitions, separate from interactive menu rendering.                                                                |
| `active-stop --simulated`            | Exact owned Agent stop and continuation evidence.                                                                                 |

The default `npm run smoke` uses the real configured model for `herdr-tui`; it is
not an automatic part of `npm run validate`. Configure live inference once:

```sh
git config --local pi-herdsman.smoke-model 'provider/model:thinking'
npm run smoke -- chief-tree --model 'provider/model:thinking'
```

Git configuration is shared by linked worktrees. A global fallback is
available. Live runs require credentials and use provider resources.
`--simulated` cannot be combined with `--model`; there is no fallback.

For external checkout-absence acceptance, use
`npm run smoke -- manager-recovery --manager-external-removal`; this replaces
Herdr removal with verified non-forced Git worktree removal in the isolated
repository. It does not prove retirement notice delivery across Manager
replacement.

The crash scenario does not establish retained-pane crash recovery or
arbitrary tool-side-effect replay. Never signal a Herdr-reported PID from the
controller: Herdr does not expose a supported host-aware signal operation.
The handoff scenario is role reentry, not complete session replacement.
A successful simulated run is not evidence that a real model follows the
same strategy.

## Native Herdr Core acceptance

[`herdr-core --simulated`](../../scripts/herdr-core-smoke.md) runs ordinary Pi in a
private native Core server with pinned installations on macOS or Linux. The companion
`herdr-core-supervision --simulated` scenario checks interactive Manager activation,
exact live authority, and normal release in a fresh repository. It also checks
Chief and Chief-started Manager skill loading and exact Agent settlement, and
refuses project evidence outside the Manager's direct Agent evidence scope.
Ambiguous runs retain the private lane without further authority queries or
terminal input.

The ordinary Herdr Core scenario covers basic, repeated, overlapping and nested
delegation without App or the normal Pi profile. Real-model mode refuses before
launch until the harness can use credentials without risking writes to the normal
profile.

## Peer federation acceptance

Required peer-federation CI runs the shared core acceptance independently for
real containerized Managers (`manager-core`) and ordinary Leads (`lead-core`).
The Manager core enables the existing native Manager auto-activation before Pi
starts and verifies authoritative Manager identity without submitting
`/manager`. The ordinary Lead core starts one Pi session per machine directly
in each root pane; it starts no Managers and performs no pane splits.

Both phases retain the same authoritative role/session checks, remote peer
discovery, correlated request/reply exchange, durable correspondence,
acknowledgment, autonomous assistant completion, and cleanup. Core startup
omits the comprehensive-only result importer, artifact files, and managed-Lead
and researcher profiles.

The comprehensive ordinary-Lead acceptance remains manually available as the
`delivery` phase; it retains concurrent Managers and Ordinary Leads, explicit
`/manager` activation, pane splits, and its artifact, exclusion, delivery, and
recovery checks. Delivery uses distinct same-version fingerprints for the
loaded sender, installed bridge and running recipient. It verifies those
identities at probe, drops the accept acknowledgment, then replaces the bridge
before releasing status reconciliation against the unchanged recipient. The
default comprehensive Manager recovery phase likewise
retains explicit `/manager` activation and its existing lifecycle coverage.
Neither comprehensive scenario is replaced by the focused core gate.

The mixed-role core phase (`mixed-core`) runs one active Manager on machine
A against one ordinary, unassigned Lead in a primary checkout on machine B;
each side runs its own Herdr server and socket, so the exchange also proves
separate-socket endpoints over the federated transport. It proves Manager to
Lead initiation and the Lead's reply returned without a reverse saved
machine (origin pull over the Manager-to-Lead SSH route), a post-list
revocation on the Lead (the Manager is listed, federation is then disabled
on the Lead, and the queued send must be rejected and restored), and
independent Lead to Manager initiation with the Manager's reply. The
existing same-role `manager-core` and `lead-core` phases remain unchanged
and are the same-role preservation proof; local same-host separate-socket
mixed-role eligibility is covered by the focused coordination tests rather
than duplicated here.

Run the focused phases with
`PEER_SMOKE_PHASE=manager-core node scripts/peer-federation-smoke.mjs`,
`PEER_SMOKE_PHASE=lead-core node scripts/peer-federation-smoke.mjs`, and
`PEER_SMOKE_PHASE=mixed-core node scripts/peer-federation-smoke.mjs`.
The mixed phase requires Docker and the repository's Node, Pi, and Herdr
runtime baselines (see Runtime preflight below).
The comprehensive Manager recovery scenario remains the default and is
manually runnable with
`node scripts/peer-federation-smoke.mjs`. Run comprehensive ordinary-Lead
delivery with
`PEER_SMOKE_PHASE=delivery node scripts/peer-federation-smoke.mjs`.
A failed federation invocation is not retried automatically.

Run `HERDSMAN_SMOKE_MIXED_DOWNLINK=1 npm run smoke -- chief-manager --simulated`
for the focused mixed-build Chief-to-Manager downlink. The fixture starts the
Manager independently with a distinct bundle fingerprint and verifies one
ordinary staff message in its already-running session. Without the flag,
`chief-manager` runs the full supervision lifecycle scenario.

## Runtime preflight

Before allocating the Herdr environment, the harness validates installed Node,
Pi, and Herdr versions against the repository's `package.json` runtime
baselines. The owned server's readiness and client/server compatibility are
then checked before creating the parent workspace. A pre-existing Herdr server
or session is not required.

On failure, the runner reports whether setup, scenario behavior, required
evidence, or cleanup failed. It preserves one bounded, allowlisted JSON result
outside the disposable runtime directory with owner-only permissions; raw
prompts, environment variables, transcripts, and pane text are not included.
The result is retained for diagnosis, while successful runs retain no diagnostic
artifact. A final `PASS` is printed only after owned-resource cleanup succeeds.

For troubleshooting, inspect the host runtime and integration status:

```sh
node --version
pi --version
herdr status --json
herdr integration status
```

These commands help diagnose the environment; integration status is not a
separate version contract.

Run focused tests and other intermediate checks before this smoke suite. Do
not format during smoke testing; complete smoke testing and review before the
final formatting and read-only verification sequence in
[Development validation](validation.md).

## Interactive acceptance

Run only checks affected by the change and not adequately covered by a
scripted scenario or focused test. Use disposable profiles, sessions and
checkouts. Record actual outcomes; this is not a permanent NOT RUN matrix.

| Area                     | Check when affected                                                                                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Menus and navigation     | Compare visible controls with [Commands](../reference/commands.md); test cancellation, defaults, help, narrow widths and exact pane focus.                                                         |
| Definitions and settings | Inspect effective sources and edits in the correct scope. Verify trust, unchanged unrelated fields, removal of only the selected override, and effects on fresh versus continued/running sessions. |
| Session identity         | Fork, clone, restore and navigate disposable assigned Leads; verify no copied authority, preserved exact source identity, and correct unavailable/retired recovery.                                |
| Tool policy              | Check a disposable forbidden MCP tool in provider and active tool sets; verify actual dispatch denial.                                                                                             |
| Model behavior           | Exercise the actual instruction or capability being changed, including questions, dependent work and independent continuation.                                                                     |
| Supervision and recovery | Exercise an uncovered role/lease collision, exact restore, peer/supervisor boundary, retained-pane failure or distinct socket scope if that is the changed behavior.                               |
| UI presentation          | Verify real widget layout, selected rows, navigation, refresh and visible status at representative terminal widths.                                                                                |

For a targeted tool-policy check, use
`scripts/tool-policy-diagnostic.mjs --provider-tools-check` or
`--dispatch-check` as appropriate; see [Development validation](validation.md#inspect-tool-policy).
For live MCP acceptance use the disposable probe described in
[Agent definitions](../guides/agent-definitions.md#local-tools-skills-and-extensions).

## Failure diagnostics

Use a disposable invalid resource/launch configuration only when safe.

Verify startup failure:

- settles within the bounded budget;
- reports the stage and best available diagnostic;
- performs exact ownership-safe rollback;
- does not leave a false successful agent.

## Cleanup checklist

After every smoke:

- `list_agents` has no unintended managed agents;
- temporary global definitions are removed;
- temporary prompt/body files are removed;
- disposable herdr resources are closed by exact ID;
- no repository source file changed unless the smoke explicitly required it.

A scenario passes only when one invocation verifies its required evidence and
owned cleanup. Do not retry an ambiguous mutation or rerun a failed acceptance
until the cause is understood. Preserve bounded diagnostics; report failed or
unrun verification accurately.
