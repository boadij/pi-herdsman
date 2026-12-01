# Herdr Core compatibility: feasibility report

Evidence for [Herdsman #812](https://github.com/boadij/pi-herdsman/issues/812). This is a
research report, not current product guidance. **NO-GO for an integrated candidate on the
available evidence.** None of the eight full gates passed. Partial native evidence is credited
below; this verdict does not rule out a future integration.

## Baseline

The campaign checkout was Herdsman 0.57.0 at
`b3c9df2c89d098174d1c2202f30835742230981b`. The running harness separately reported
`v0.57.0 · b34b48398530`; that is not the checkout revision.

The preflight host was Debian 13, Linux x86-64, unprivileged, with Node
26.13.1, npm 11.20.0, and Git 2.47.3.

| Component    | Release pin and binary evidence                                                                                                                                                                                                                                                                                                                                                                          | Development comparison (source only)                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Pi           | Direct executable: 1.7.0; SHA-256 `6c00bc2a92f8a5ffdd6f29e4ee2b311d7e932f71e9c9056da5d5781346480fc9`. The preflight wrapper also reported 1.7.0 but selects by OS user, not `HOME`; a separate binary reported 1.6.1.                                                                                                                                                                                    | Not examined.                                                                                 |
| Legacy Herdr | 0.9.5; SHA-256 `14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d`. Version check only.                                                                                                                                                                                                                                                                                                   | Not examined.                                                                                 |
| Herdr Core   | 0.1.22, protocol generation 1 in the [release manifest](https://releases.herdr.dev/core/latest.json); tag `6e2984629fcd600b0165f69b2e5b0bda5985ec1c`. Release readiness verified archive SHA-256 `3054ec3992ce80c5715d721caa9dcefa6056721d15dc113f4750afce763ba5df` and extracted executable SHA-256 `b8a6ed378e1c8be04452aa23cf12ddec87f1479627d6b4f9ed7ab65abe8f619f`; `hc --version` reported 0.1.22. | `9b1208b513ec9390d7007a186767121cdbe996fb`. Source still says 0.1.22; no executable verified. |
| Herdr App    | 0.1.18, Core minimum 0.1.11 in the [release manifest](https://releases.herdr.dev/app/latest.json); tag `9a9ae13d998e6ed74c76e8eb13bdeb2e1420f50c`. No local executable verified.                                                                                                                                                                                                                         | `256acfa1f618e4833be95bef020afd964c1b428d`; no executable verified.                           |

## Requirements

Preserve exact execution and Pi session identity, owner/run and assignment authorization,
launch restrictions, supervision and child-first shutdown, durable results and continuation,
and safe Git checkout and writer checks. Headless orchestration must not depend on the App;
any essential UI difference needs explicit product acceptance. Core support must not weaken
legacy Herdr's guarantees or allow competing managed writers across runtimes.

## Methodology and observed findings

The host preflight verified version commands, private directories, and a scrubbed environment
before Core was available. Later evidence comes from two release readiness attempts in A,
separate release readiness checks and native probes from B and C, and pinned source analysis.
The initial absence of a Core binary and the later verified release artifact reflect different
stages, not conflicting observations.

For the initial A readiness attempt, use a fresh mode-700 root (`$R`) on an unprivileged
account, a clean `env -i` environment with private `HOME` and XDG config/data/state/runtime
roots, `HC_SESSION=lane-a`, and `HC_SOCKET=$R/run/a.sock`. Give each lane its own Pi profile,
session directory and disposable repository; do not inherit campaign routing or assignment
variables. With the verified executable at `$R/herdr-core`, the readiness step was:

```sh
"$R/herdr-core" schema > "$R/binary-schema.json"
test ! -e "$R/run/a.sock"
```

The schema output was structurally identical to the released OpenRPC JSON. **The socket
assertion failed:** `hc schema` had already started Core before the planned explicit start.
The disposable socket and `$R/state/herdr-core/lane-a/core.json` existed, with an empty
terminal registry. No `hello` or separate `rpc.discover` corroborated live identity. The lane
stopped; peer credentials, executable/cwd/environment and empty inventory identified the exact
disposable process for cleanup. It exited and the socket disappeared. This was readiness
cleanup, not a lifecycle fault test.

On the one authorized rerun, offline release pins matched, the socket was absent and state
was empty before explicit `$R/herdr-core server start`. Startup reported Core 0.1.22 and zero
terminals; the startup log's Core ID matched the persisted ID. The next step,
`python3 "$R/rpc.py" hello`, failed before connecting with
`SyntaxError: unterminated string literal` because the generated client had a malformed newline
delimiter. Neither `hello` nor `rpc.discover` ran, so live endpoint identity and schema checks
did not pass. **Readiness was blocked by the probe harness, not a Core defect.** Peer credentials
and process inspection verified the disposable endpoint owner; cleanup confirmed process exit
and socket removal with no terminal executions present.

No further A retry is planned. A1–A3, A5, A8 and A9 did not run, and the supplied A evidence
establishes no runtime identity acceptance criterion. Remaining readiness checks should not
assume `hc schema` is offline. No graphical, account-authority, or integrated tests were run.
B exercised native shell transitions only; no Pi or Herdsman fault tests were run.

### C: released Core readiness passed; launch blocked

In a separate fresh mode-700 root, C ran the same verified release executable with
`./herdr-core serve` under a clean environment with private HOME, XDG and Pi profile/session
directories, a unique `HC_SESSION` and an absolute `HC_SOCKET`. The client passed offline
syntax and private mock-socket checks first. On the final attempt, `hello {generation:1}`,
`server.status` and `core.json` agreed on Core identity. The status PID matched the recorded
process and executable, and `core.lock` recorded the exact socket. Live `rpc.discover`
matched the pinned release schema (36 methods); status showed no terminals or holders. The
recorded process and socket listener were gone before terminal launch, for an unknown reason.
**C2 was blocked, not evidence of a Core defect.** No Pi terminal, model turn, or Herdsman
assignment started. The recorded processes and listeners were absent at cleanup; ambiguous
leftover paths were left in disposable storage. This pass is for C's readiness only; it does
not change A's blocked readiness disposition or establish the A1 acceptance criterion.

## Identity model — source evidence

The [released Core schema](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/released.openrpc.json)
describes endpoint discovery via `hello` and a Core ID tied to persisted state. Core's terminal
address identifies a terminal on that Core, not its process generation or its Pi session.
`terminal.run` accepts direct argv, cwd and environment; inventory exposes process observations
but does not report an exact Pi session. [Pi 1.7.0](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/extensions.md)
can observe the native session ID and file in process. Neither observation alone joins current
execution to session and assignment. [Core PR #373](https://github.com/herdrdev/herdr-core/pull/373)
was open at lookup; proposed terminal caller attribution is not access control or Pi session proof.

[Current Herdsman role selection](../../../extension/index.ts) and
[managed startup](../../../extension/managed-agent-runtime.ts) use legacy Herdr integration.
Existing startup correlates owner/run/workspace/pane with durable mailbox state and separately
checks a reserved session where applicable. Managed Agents disallow session switching;
[ordinary Coordinators](../../../extension/lead/coordination.ts) guard live presence with the
current session and process instance. Both bindings to Core remain **unproven, not impossible**.
A discriminator is whether supported current terminal/process evidence can be correlated with
existing native Pi and Herdsman evidence at startup, after ordinary Coordinator navigation, and
after replacement, without accepting unrelated or stale observations.

## Lifecycle model

### B: observed release lifecycle, native shell fixtures only

B verified the same release archive and executable, and matched CLI schema and live
`rpc.discover` to the pinned release. Here `hc schema` auto-started Core; before lifecycle
requests B verified peer UID, executable and launch environment, lock/socket and state placement,
and matching Core IDs from `hello` and disk. Initial terminal and machine inventories were empty.
This was a separate readiness pass, not an A result.

| Case                    | Observed disposition                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1 normal exit          | Shell exit 7 remained inspectable as `finished`, `reason=exited`, with exit code 7.                                                                                                                                                                                                                                             |
| B2 parent exit          | Default child finished as killed (signal 1); the `outlive_parent=true` child stayed live. No Herdsman owner settlement exercised.                                                                                                                                                                                               |
| B3 abrupt exit          | Shell output file persisted; Core reported `finished`, `reason=exited`, signal 9 and no exit code. The reason alone did not distinguish normal exit from signal exit. This was not a durable Herdsman result.                                                                                                                   |
| B4–B6                   | Core restart, Core loss, and holder loss not run.                                                                                                                                                                                                                                                                               |
| B7 kept replacement     | **Partial.** The same address first showed `live` with null PID after signal 9. The client incorrectly accepted null as a replacement PID and aborted. Read-only cleanup inventory later showed a different non-null PID at the same address. Replacement argv, exact generation binding, and resumed policy were not verified. |
| B8 kill during recovery | Not run. The later exact-address cleanup kill of the replacement is not B8 evidence.                                                                                                                                                                                                                                            |
| B9 reconnect            | A terminal was killed while the filtered subscription was disconnected. Fresh subscription showed the same address finished at sequence 12 (previously 11), agreeing with `terminal.get`.                                                                                                                                       |
| B10–B12                 | No managed result/continuation or App adoption runtime coverage.                                                                                                                                                                                                                                                                |

B revalidated the exact disposable Core, settled the remaining fixture, and stopped that Core;
the socket disappeared and persisted holder metadata was null. No development executable was
run. These results establish native state observations, not managed recovery.

#### B fixture and RPC reproduction

Use the verified Linux x86-64 Core 0.1.22 executable and a fresh private directory **R**
with a disposable Git repo at **R/repo**. The retained launcher ran from that repo under
`env -i` with `PATH=/usr/bin:/bin`, `LANG=C`, `umask 077`, private HOME, XDG and temp
directories under **R**, `HC_SESSION` set to the root basename, and `HC_SOCKET` set to
**R/run/core.sock**. In B, `herdr-core schema` under that launcher auto-started Core.
Before running fixtures, verify the disposable endpoint as above: `hello` with
`{"generation":1}`, `rpc.discover` with `{}`, and `terminal.list` with `{"all":true}`.

The probe sent one JSON-RPC 2.0 request per line on the Unix socket, for example:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "terminal.get", "params": { "terminal": "t1" } }
```

The sequences below compact the retained client calls, not a wire capture. Include
`{"cwd":"<R>/repo","no_notify":true,"rm":false,"wait":false}` in every `terminal.run`
parameter object, replacing `<R>` with the absolute lane path. `run`, `get`, `kill` and `subscribe`
below stand for `terminal.run`, `terminal.get`, `terminal.kill` and `events.subscribe`. Use the
addresses returned by `run`; the `tN` values below are from B. Each call opens a fresh
connection; the subscription connection is held until the initial result is read.
Where polling was used, the probe retried `get` every 75 ms within a 9-second window.

- **B1:** `run {"argv":["/bin/sh","-c","exit 7"],"no_parent":true,"keep":false}`; poll
  `get {"terminal":"t1"}` for `finished`.
- **B2:** Remove `gate` if present. `run` the parent with `no_parent:true`, `keep:false`,
  and argv `["/bin/sh","-c","while [ ! -f gate ]; do sleep .05; done"]`. Then send:

  ```text
  run {"argv":["/bin/sleep","60"],"parent":"t2","keep":false,"outlive_parent":false}
  run {"argv":["/bin/sleep","60"],"parent":"t2","keep":false,"outlive_parent":true}
  ```

  `touch gate` in the repo, poll `get` for `t2` and `t3` to finish, then `get {"terminal":"t4"}`.
  After rechecking Core identity, the probe sent `kill {"terminal":"t4"}` for cleanup.

- **B3:** `run` with `no_parent:true`, `keep:false`, and argv
  `["/bin/sh","-c","printf durable > crash-marker; kill -KILL $$"]`. Poll
  `get {"terminal":"t5"}` for `finished`, then check that `crash-marker` contains exactly `durable`.
- **B9** (before B7): `run {"argv":["/bin/sleep","60"],"no_parent":true,"keep":false}`.
  Send `subscribe {"terminal":"t6"}` and close the connection after the first result. Recheck
  Core identity, send `kill {"terminal":"t6"}` and poll `get {"terminal":"t6"}` for `finished`.
  Send the same `subscribe` on a fresh connection and compare its initial snapshot with `get`.
- **B7:** With no `recover` file in the fresh repo, `run` with `no_parent:true`, `keep:true`,
  and argv `["/bin/sh","-c","while [ ! -f recover ]; do sleep .05; done; kill -KILL $$"]`.
  Record the initial PID and its `/proc` start time, then `touch recover`. The poll of
  `get {"terminal":"t7"}` stopped on `state == 'live' and pid != original_pid`. It lacked a
  non-null check; subsequent lookup of `/proc/None/stat` aborted the probe. The later
  read-only `terminal.list` with `{"all":true}` showed `t7` live with a different non-null PID
  (paraphrase; numeric PIDs omitted). This was not a verified replacement generation.

Selected **verbatim fragments of retained probe stdout** follow. The probe printed Python
projections of decoded results (including `None` for null); full on-wire responses, including
kill reply bodies, were not retained in the inspected artifacts. Case labels below identify
which stdout line each quoted fragment came from.

- B1: `'exit_code': 7, 'signal': None, 'reason': 'exited'`
- B2 parent: `'exit_code': 0, 'signal': None, 'reason': 'exited'`
- B2 default child: `'exit_code': None, 'signal': 1, 'reason': 'killed'`;
  `'parent': 't2', 'die_with_parent': True`
- B2 outliving child: `'address': 't4', 'state': 'live'`;
  `'parent': 't2', 'die_with_parent': False`
- B3: `'exit_code': None, 'signal': 9, 'reason': 'exited'`
- B9: `B9 [(11, [('t6', 'live')]), (12, [('t6', 'finished')])]`; the inventory line included
  `'address': 't6', 'state': 'finished'`.
- B7 transient poll: `'address': 't7', 'state': 'live', 'pid': None, 'exit_code': None, 'signal': 9, 'reason': 'signaled'`

### Lifecycle and stop contracts — source evidence

Core source distinguishes normal finish from lost execution and separates Core restart from
holder/process loss. A parent relationship is not an assignment lifetime policy. Reconnect
requires a fresh inventory; event sequences do not establish persistent process generations.
[Released recovery](https://github.com/herdrdev/herdr-core/blob/v0.1.22/crates/herdr-core/src/kept.rs)
can replace a lost kept program with a shell. The
[pinned development implementation](https://github.com/herdrdev/herdr-core/blob/9b1208b513ec9390d7007a186767121cdbe996fb/crates/herdr-core/src/kept.rs)
can instead use an eligible OSC 7577 resume command, with shell fallback. The development schema
still has the release version string but differs materially in recovery semantics; merged
[Core PR #429](https://github.com/herdrdev/herdr-core/pull/429) does not make that capability
part of the pinned release or make a resumed session an authorized managed execution.

Native [terminal.kill](https://github.com/herdrdev/herdr-core/blob/v0.1.22/crates/herdr-core/src/api.rs)
has **no execution-generation precondition**. A terminal can retain its
address across replacement; a fresh `terminal.get` before kill does not make the pair atomic.
Dedicated-terminal ownership remains **unproven, not impossible**: it requires exclusive
assignment ownership across the entire terminal lifecycle, including replacement, and stop
authority for that lifecycle, not just for the previous process.

[Existing Herdsman lifecycle](../../concepts/lifecycle.md) separates physical loss from durable
result settlement. Core recovery does not prove that effective restrictions, exact session,
launch resources (including deleted temporary prompt snapshots), result precedence, or current
assignment admission survive. Normal exit, loss, restoration, and continuation are distinct
verification needs.

## App compatibility — source evidence; GUI not run

The [release](https://github.com/herdrdev/herdr-app/blob/v0.1.18/src/window.rs) and
[development](https://github.com/herdrdev/herdr-app/blob/256acfa1f618e4833be95bef020afd964c1b428d/src/window.rs)
App sources show that labeled adoption via `herdr.space` and `herdr.tab` enables Core `keep`.
That is a lifecycle side effect, not merely placement, and means `keep: false` at launch is
not evidence it stays false after adoption. It is not evidence that any restored execution
is authorized. The source also shows unnamed entries for unknown space/tab IDs and a split
when release adoption targets an existing tab. Neither labels nor the App's internal document
are execution or assignment authority.

C passed headless Core readiness, not Pi launch or Herdsman orchestration. Actual headless
Pi launch, disconnect, hidden child interaction, last-terminal workspace persistence, shared tabs,
layout edits and multiple-client behavior remain unverified.
The preflight did not have a verified isolated graphical session. Do not waive placement,
navigation, usable workspace, or visible-Agent requirements based on source analysis alone.

## Worktrees and coexistence

**Observed (C1 passed):** In a disposable headless fixture, native `git worktree add` and
`git worktree list --porcelain -z` plus the repository's exact identity helper bodies verified
distinct checkout roots, a shared canonical Git common directory, symlink canonicalization,
and unique inventory entries matching both branches and their starting commit. A non-forced
`git worktree remove` removed only the verified clean linked checkout and its inventory entry,
preserving primary HEAD and the linked branch. **C10 passed only for that native Git subset**;
there was no writer to settle. C9, guarded C10, and C12 were not run.

**Source and implications:**

Git is authoritative for repo and checkout identity. Compare canonical checkout and Git common
directory with native worktree inventory and the durable assignment; the existing
[Git scope logic](../../../extension/herdr.ts) is a starting point. The
[App worktree mod](https://github.com/herdrdev/herdr-app/blob/v0.1.18/defaults/mods/worktree/main.js)
waits on terminals from its presentation view, not a complete cross-runtime writer inventory.
An empty inventory from either runtime cannot authorize removal by itself.

[Session locks](../../../extension/lock.ts) support cooperating callers that take the same
canonical-session admission lock, not arbitrary same-user processes or all lifetime writers.
The [Manager authority store](../../../extension/supervision.ts) uses the OS account home;
changing `HOME` does not isolate it. No separate unprivileged account or container was verified
for authority writes, and no account-level coexistence tests were run. Shared repository authority
and duplicate managed-session prevention across Core and legacy Herdr remain unproven.

## Architecture and costs

The smallest direction worth evaluating under [ADR 0008](../../adr/0008-prefer-native-pi-and-herdr-contracts.md)
is to preserve legacy Herdr and reuse native Pi session evidence, Git identity, and existing
Herdsman ownership, supervision and durable settlement policy. Consider only narrow native
Core operations after the affected guarantees are proven. Keep presentation separate from
authority and fail closed on ambiguous identity. This is a boundary to evaluate, not a selected architecture or a production plan;
there is no evidence for a generic backend framework or emulating legacy session fields.

If feasible, the work would include runtime selection and protocol validation, execution/session
binding, reconciliation on loss and reconnect, and worktree/adoption verification. Maintenance
would include a pinned Core/App contract matrix, cross-runtime regression checks and separate
headless and graphical verification. The cost and scope of a safe recovery/stop path cannot yet
be estimated from the evidence; there is no justified implementation split.

## Blockers, verdict and confidence

- **Confirmed contract gap:** Generation-conditional kill is absent at the inspected pins.
  This blocks exact-generation cleanup through that operation; it does not rule out a proven
  dedicated-terminal model.
- **Unresolved guarantees:** Managed and ordinary Coordinator bindings, dedicated-terminal
  ownership, restoration admission, duplicate activation, and cross-runtime worktree writer
  safety are not established. Neither headless Herdsman orchestration nor essential UI behavior
  has been demonstrated. No UI requirement has been accepted as optional.
- **Remaining verification:** A's readiness rerun stayed blocked; there is no further A retry
  planned. B and C passed release readiness on separate fixtures, but development recovery,
  managed workflow verification, and graphical and account-authority checks remain unrun.
  Any follow-up requires separate authorization.

### Decision gates

| Full gate                                     | Evidence and remaining discriminator                                                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact managed execution identity              | **Unresolved.** Correlate supported current Core process evidence with native Pi session/file and Herdsman owner/run evidence; reject unrelated or stale observations.                   |
| Ordinary Coordinator session identity         | **Unresolved.** Prove an independently started Coordinator's live binding and its invalidation on session switch.                                                                        |
| Safe execution termination                    | **Unresolved.** No generation-conditional kill; prove exclusive dedicated-terminal ownership across replacement or require a supported conditional operation.                            |
| Authorized recovery                           | **Unresolved.** Native shell replacement and source-level OSC 7577 support do not prove managed admission, launch restrictions, or durable result precedence.                            |
| Duplicate managed-session prevention          | **Unresolved.** Demonstrate both cooperating runtime paths using the same admission contract and preventing competing live writers.                                                      |
| Safe worktree removal                         | **Unresolved.** C1 and native removal passed, but guarded removal must preserve a checkout with live or unknown writers in either runtime and remove only the settled assigned checkout. |
| Headless orchestration independent of App     | **Unresolved.** C readiness passed; C2 blocked before Pi launch. A native launch and a real assignment/settlement are distinct gates within this workflow.                               |
| Essential UI differences resolved or accepted | **Unresolved.** Adoption behavior is source-only; no GUI checks and no differences accepted as optional.                                                                                 |

**Verdict: NO-GO for an integrated candidate (0/8 full gates passed).** Confidence is **9/10**
that withholding authorization is justified on this evidence, not that Core support is impossible. The native readiness, lifecycle, and Git results narrow the remaining questions
but do not establish safe managed orchestration. Preserve legacy operation; do not authorize
an integrated candidate or production implementation from these partial results.
