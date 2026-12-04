# Herdr Core compatibility: macOS graphical evidence for #812

**Accepted scope:** One scratch shell appeared in an already-running Herdr App
on Apple Silicon and exited normally. This is not a general compatibility
verdict or evidence that App changed `keep` from false to true.

## Versions and provenance

| Component | Verified |
| --- | --- |
| Host | Apple Silicon (arm64), macOS 27.2.1 |
| Pi | 1.8.0 installed package metadata; native arm64 executable resolved |
| Herdr Core | 0.1.23 bundle version and build; running Core reported 0.1.23, protocol generation 1 |
| Herdr App | Native arm64 bundle, version and build 0.1.20 |
| Pi Herdsman checkout | `83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40` |

The [published handoff][handoff] was retrieved by HTTPS before local preflight.
Pi and Core CLI version commands were not used for preflight; Pi's embedded CLI
performs managed-install cleanup and initializes settings before the version
exit. The [official App release manifest][manifest] listed the macOS arm64
0.1.20 artifact and its SHA-256; the original installed archive was not
checksum-verified. The exact [App tag][app] resolves to
`4db83ff8e282aa4fb2fbfb35b7b3b9b302dd525e` and the exact [Core tag][core]
resolves to `d21484342a1431b018f41e753b328ad049983649`.

## What was observed

1. The original disposable second-instance plan was not run. App documents a
   separate app home, but its macOS startup can create or replace a CLI link
   outside that home. A supported isolated launch contract was not established.
2. Under separately approved scope, operating-system process and socket
   observations matched the existing App's direct Core client to the running
   Core. Bounded direct Unix-socket RPC verified the exact endpoint and current
   holder without going through an autostart-capable CLI command. No existing
   terminal inventory or content was queried.
3. Exactly one local scratch shell was requested with unique space/tab labels,
   no parent, a neutral working directory, and `keep=false`. The human saw the
   new pane and its unique scratch prompt in App. Read-only Core lookups matched
   the fixture's unique name, labels, working directory and shell command, then
   verified the same live record by Core address. That live record reported
   `keep=true`. No pane was manipulated to obtain this reading.
4. The human typed `exit 0` in the verified pane. Exact Core lookup then
   confirmed a retained record with state `finished`, reason `exited`, exit
   code 0, no signal, and a finish timestamp. The retained record still reported
   `keep=true`. No cleanup or second fixture was attempted.

## Verifier error and evidence limit

The original spawn verifier incorrectly required the terminal's `holder` and
`program_started_ms` in the public spawn response. Core's [public terminal
serializer][terminal-record] explicitly strips both fields. The [spawn result
schema][run-result] flattens that same public record; a later public
`terminal.get` cannot recover those fields either. The initial result was
rejected and its spawn-time `keep` value was not retained as evidence. The
requested `keep=false` is an input, not a verified observation. Because App
was already running, a separate read after creation was not guaranteed to
precede adoption. The exact [App reconciliation source][adoption] shows that
App can set `keep=true` before placing an eligible labeled terminal. That
explains a possible path, not a measured transition or proof of the writer.

This confirms graphical appearance and ordinary exit for one benign shell on
one running macOS configuration. It does not validate forced stop, restart,
restore, parking, managed Pi/Herdsman execution, Manager or assigned-Lead
recognition, cross-runtime writer authority, or worktree lifecycle. Broader
G3–G5 remain open. Linux evidence and [PR #1217][linux] are unchanged. No
further live tests or implementation are part of this report.

[handoff]: https://github.com/boadij/pi-herdsman/blob/11327be111f74333cbcc1433723b3fb349a3bec7/docs/development/research/herdr-core-mac-handoff.md
[manifest]: https://releases.herdr.dev/app/latest.json
[app]: https://github.com/herdrdev/herdr-app/tree/v0.1.20
[core]: https://github.com/herdrdev/herdr-core/tree/v0.1.23
[terminal-record]: https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/terminals.rs
[run-result]: https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/api/types.rs
[adoption]: https://github.com/herdrdev/herdr-app/blob/v0.1.20/src/window.rs
[linux]: https://github.com/boadij/pi-herdsman/pull/1217
