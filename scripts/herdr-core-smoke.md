# Isolated Herdr Core smoke

Use a non-root macOS or Linux account with the pinned native Pi and Herdr Core
installations declared in `package.json`, and the Rust toolchain for the native
build. Linux requires kernel support for `SO_PEERPIDFD`; the verifier does not
fall back to a weaker check. Run:

```sh
npm run smoke -- herdr-core --simulated
```

This starts a private native Core server and an ordinary interactive Pi Lead
using an immutable build produced by `npm run build -- --core`. It does not
connect to an existing Core or App. On Linux the fixture lives in a fresh private
directory under the canonical account home. The harness requires its Unix socket
path to fit the platform limit. Scripted decisions use a per-run loopback-only
provider and disposable Pi profile, with no real model credentials.

On Intel Macs, the experimental Core smoke can fail intermittently when the
provider request lacks `delegate_agent`. The cause remains unknown; a passing
run does not rule out recurrence.

The same Lead delegates twice independently, then starts overlapping Agents,
then delegates through an intermediate parent. The harness correlates the
assignment, exact native Pi sessions, owner receipts and clean native exits.
The nested leaf must settle to its parent, not the root. On success it quits the
verified Lead and stops only the isolated Core. After an ambiguous dispatch or
failure it preserves the private lane and makes no further terminal mutations.
The reported lane contains native/transcript evidence, not a public artifact.

`npm run smoke -- herdr-core` currently refuses before build or launch. The
ordinary managed environment does not forward arbitrary auth variables, and the
existing `auth.json` symlink fallback is not read-only: Pi may refresh persisted
OAuth credentials during inference. A passing simulated run does not establish
real-model, normal-profile, or Herdr App GUI acceptance. The `herdr-tui` scenario
exercises the separate Herdr TUI integration.

## Native Core Manager smoke

With the same native prerequisites, run:

```sh
npm run smoke -- herdr-core-supervision --simulated
```

This scenario creates a fresh primary repository and verifies it has no Manager
authority. It checks ordinary Core admission, activates and releases Chief
authority, and activates Manager authority before the first conversation. It
checks the exact live descriptor without a session file, then verifies Pi
creates the session on the first normal turn and Herdsman publishes the matching
recovery reference. It checks normal Manager release, then uses Chief to start
a named Manager and checks provider-visible instructions for both Managers.
On success the harness verifies exact Manager exit and authority release before
quitting the verified Lead and stopping the isolated server. On failure or
ambiguity it retains the private lane without further authority queries, input,
or terminal/server cleanup.

## Ordinary Core Lead recovery smoke

Run `npm run smoke -- herdr-core-recovery --simulated` with the same native
prerequisites. After the owner exits normally, the scenario removes only the
exact settled Agent terminal record and restores the original Lead with the real
`/lead-restore` command. It verifies no rerun, redelivery, or unresolved Agent.
A second restore keeps an Agent live across owner exit and verifies a distinct
steering acknowledgment, the receiver turn, and settlement of the original
assignment. Both cases use fresh command readback and retain ambiguous lanes.

## Public success summaries

Set `PI_HERDSMAN_SMOKE_PUBLIC_SUMMARY_DIR` to an existing absolute, canonical
output directory owned by the current account and not writable by others. Use a
fresh directory: each successful scenario writes its own JSON file (maximum
4 KiB, mode 0600) without overwriting existing files. Tracked sources must be
clean at start and finish; untracked fixture and build outputs are allowed.
Reports contain only the source SHA, verified runtime versions, platform,
scenario, expected and observed behavior, and cleanup status. Evidence is not
uploaded by the harness. A requested summary that cannot be written fails smoke.
Private failure logs and session evidence are not public artifacts.
