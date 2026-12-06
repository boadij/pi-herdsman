# Isolated Core smoke

On non-root macOS with the supported user installations of Pi 1.8.0 and Herdr
Core 0.1.23 and the normal build’s Rust toolchain, run:

```sh
npm run smoke -- core-app --simulated
```

This starts a private native Core server and an ordinary interactive Pi Lead
using the standard immutable development build. It does not connect to an
existing Core or App. The scripted smoke
decisions run via a per-run loopback-only provider configured in the disposable
Pi profile; no managed provider extension or real model credential is needed.

The same Lead delegates twice independently, then starts overlapping Agents,
then delegates through an intermediate parent. The harness correlates the
assignment, exact native Pi sessions, owner receipts and clean native exits.
The nested leaf must settle to its parent, not the root. On success it quits the
verified Lead and stops only the isolated Core. After an ambiguous dispatch or
failure it preserves the private lane and makes no further terminal mutations.
The reported lane contains native/transcript evidence, not a public artifact.

`npm run smoke -- core-app` currently refuses before build or launch. The
ordinary managed environment does not forward arbitrary auth variables, and the
existing `auth.json` symlink fallback is not read-only: Pi may refresh persisted
OAuth credentials during inference. A passing simulated run does not establish
real-model, normal-profile, or Herdr App GUI acceptance. The legacy `core`
scenario still tests Herdr, not native Core.

## Native Core Manager smoke

On the same supported macOS setup, run:

```sh
npm run smoke -- core-manager-tui --simulated
```

This scenario creates a fresh primary repository and verifies it has no Manager
authority. It checks ordinary Core admission and the exact Pi session with a
settled READY turn, then sends `/manager` once through the Pi TUI. Activation
requires both TUI confirmation and a matching live repository, session, and
Core process descriptor. Only then does it send `/manager-leave` once and
verify the authority is absent. On failure or ambiguity it retains the private
lane without further authority queries, input, or terminal/server cleanup.
