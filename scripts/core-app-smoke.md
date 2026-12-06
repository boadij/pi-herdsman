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
npm run smoke -- core-manager --simulated
```

This scenario creates a unique primary test repository, verifies its exact
Manager status through the shared read-only authority reader, then launches real
Pi 1.8.0 in documented RPC mode inside the private Core terminal. It verifies
`get_commands` registers both extension commands and correlates the exact RPC
session and native Core admission before invoking `/manager` once with `prompt`.
Prompt acceptance is not activation: shared status must show the exact live
descriptor, including Core/session/process binding, and the Manager status
projection must expose only `message_chief`. The same exact session invokes
`/manager-leave` once, after which shared status must confirm release. This
exercises RPC-mode extension command invocation, not TUI interaction; command/menu
projection remains covered separately. Ambiguous runs retain the lane and do not
retry, leave, or clean up.
