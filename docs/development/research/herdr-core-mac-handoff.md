# Herdr Core compatibility: Mac handoff for #812

This is a continuation of the evidence investigation in [#812][issue], not a
production integration or a rerun of the Linux campaign. Keep [PR #1217][pr]
and its [reviewed Campaign I report][report] unchanged. Keep new Mac notes
separate pending consolidation. Transfer only this handoff as standalone text
for the Mac run; keep the private consolidation draft separate. This handoff
does not authorize publication.

## Retrieve the handoff without switching the Mac checkout

Use the standalone text, or, only after the transfer ref has been separately
approved and published, run this from the existing Mac checkout. Replace the
placeholder with the full commit SHA supplied by the reviewer. This fetches
only the named ref into `FETCH_HEAD` (plus required Git objects), not a local
branch or remote-tracking ref. It leaves the checkout and index unchanged.
Stop if the ref is missing or the SHA differs; do not substitute another ref.

```sh
(
  set -eu
  expected='REPLACE_WITH_APPROVED_FULL_COMMIT_SHA'
  git fetch --no-tags --no-recurse-submodules --no-auto-maintenance --refmap= \
    https://github.com/boadij/pi-herdsman.git refs/heads/research/812-mac-handoff
  test "$(git rev-parse --verify FETCH_HEAD)" = "$expected"
  git show "${expected}:docs/development/research/herdr-core-mac-handoff.md"
)
```

## Target and startup

Expected, not yet verified by this handoff: Apple Silicon (`arm64`), macOS
27.2.1, Pi 1.8.0, Herdr Core 0.1.23, Herdr App 0.1.20, and an existing
Pi Herdsman checkout at `83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40`.
The Mac is the main user's normal account, **not an isolated OS account**.
Do not switch revisions or install or update anything to match these pins.

In a normal macOS terminal, not inside a test Core terminal, run the following.
Replace the checkout placeholder before pasting. Use already trusted local Pi
and Core executables; inspect their resolved paths locally without sharing them.
The checks run in a subshell so a failed check does not exit the parent shell.

```sh
(
  set -eu
  cd '/path/to/existing/pi-herdsman-checkout'
  test "$(git rev-parse --show-prefix)" = ''
  test "$(git rev-parse HEAD)" = 83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40
  test "$(uname -m)" = arm64
  test "$(sw_vers -productVersion)" = 27.2.1
  command -v pi
  command -v hc
  pi --version
  hc --version
)
```

Compare the version output with the pins. Verify the exact App bundle's
version and build with Finder **Get Info** or its bundle metadata, without
opening App. Stop on any mismatch or unresolved executable identity. Do not
use `hc schema` as an offline check: it has started Core in prior experiments.

For an optional Pi planning session after the checks pass, run the following
and paste the prompt below. This Pi is not a GUI fixture. The command creates
only a disposable profile and gives Pi read-only file tools, not shell or edit
tools. Use an already authorized provider only if available without copying
credentials, modifying the main profile, signing in, or approving project
resources. Otherwise use the prompt as a manual checklist. Do not print or
share profile contents or paths.

```sh
(
  set -eu
  cd '/path/to/existing/pi-herdsman-checkout'
  test "$(git rev-parse HEAD)" = 83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40
  umask 077
  profile=$(mktemp -d "${TMPDIR:-/tmp}/pi-812.XXXXXXXX")
  pi --agent-dir "$profile" --no-session --no-approve --no-extensions \
    --no-mcp --no-skills --no-context-files --no-prompt-templates \
    --tools read,grep,find,ls
)
```

### Initial prompt

```text
Continue #812 on Apple Silicon using this pasted brief; no local handoff file
or private draft is required. Expected pins: arm64, macOS 27.2.1, Pi 1.8.0,
Herdr Core 0.1.23, Herdr App 0.1.20, and Pi Herdsman checkout HEAD
83ac7a89379a3ef9e7b76a2fb090b9f39b0d2a40. This is my main user account,
not an isolated OS account. Start with read-only version, checkout, and
exact-release contract checks; ask me for sanitized confirmation as needed.
Do not use hc schema as an offline check or read user profiles or private
state. Do not infer App 0.1.20 behavior from 0.1.18 source.

The only optional live test is benign GUI adoption. I will perform it manually
only after verifying that App and Core use fresh, separate disposable state,
a unique Core session and private endpoint, and the pinned Core executable,
with no reuse of or fallback to the normal App or Core. Confirm an empty
inventory through a verified non-autostarting query to the private endpoint.
Use one labeled scratch shell with keep=false, no Pi or Herdsman, and observe
its grouping and any keep change on the same terminal and process. If the
isolation, endpoint, or normal fixture exit is not verifiable, stop and
report the missing prerequisite. Never operate on existing App/Core state.

Keep Linux results and PR #1217 unchanged. Scoped Linux G2, continuation and
local presence passed; broader G3–G5 are open. Do not repeat them here. No
Manager or managed workflow, writer contention, removal, forced stop, fault
injection, or restart/recovery. No installs, source changes, Git writes,
heavy checks, or publication. Report only sanitized observations, whether
source-only or live, limitations and prerequisites. Do not request or attach
raw logs, state, screenshots, credentials or bundles.
```

## Read-only first; disposable GUI check only if verified

1. Start at the official [App release manifest][app-manifest] and
   [App upstream repository][app-source]. Match App **0.1.20**, the installed
   bundle build and the macOS arm64 artifact to versioned release metadata
   (use the artifact checksum if the original archive is available). If the
   latest manifest lists another version, look for the exact release in the
   official release history, not the default branch. Follow the exact
   release's source tag or revision and inspect its README, security/setup
   docs and changelog. Trace state-root selection, how a second instance is
   handled, Core binary precedence, and endpoint and environment forwarding
   in that revision if the docs are incomplete. Compare the Core side with
   the [0.1.23 source and docs][core-source]. Record the version, linked
   revision and which guarantees are actually documented. Older source
   indicating adoption can enable `keep` is a hypothesis, not a 0.1.20 contract.
   Do not inspect private layout files or existing runtime inventory. If
   there is no reliable exact-release match or the isolation behavior remains
   unclear, report that prerequisite and stop before launch.
2. Before any launch, verify a supported route to a fresh private App state
   root and separate Core config/state roots, a unique session, and an
   explicit private endpoint using the pinned executable. Verify the App
   launch will inherit the selection, cannot reuse or hand off to the normal
   App instance, and cannot fall back to the main user's Core or state, or
   install or update Core. Confirm a bounded observation and a normal fixture
   exit path without removal or forced cleanup. A different socket does not
   relocate state; a different `HOME`, Pi profile, or checkout does not isolate
   account-level authority. If any of this is ambiguous, **do not launch**.
3. Only if the above is verified, use the exact-release documented commands
   to start the disposable Core. Before launching App or a fixture, recheck
   its executable, process instance, Core identity, protocol, private socket
   and empty disposable inventory through a verified non-autostarting query.
   Do not query the default endpoint. With test App closed, launch one benign
   shell fixture in scratch space, with no Pi, Herdsman, credentials or host
   checkout. Give it disposable `herdr.space` and `herdr.tab` labels and
   `keep=false`. Record its live identity and metadata before opening only the
   isolated App instance. Verify the connected endpoint before interaction.
4. Observe whether that exact fixture appears in the intended grouping and
   whether Core reports a `keep` change on the same terminal and process
   instance. Record the before/after values and distinguish UI observation
   from Core observations. Do not exercise pane/tab/space close, parking,
   restore, restart, or replacement. End the fixture normally if still
   verified. On a timeout, mismatch or ambiguous ownership, stop interaction;
   leave ambiguous resources untouched and report what remains. Do not delete
   App/Core state or terminal records or attempt forced cleanup.

## Linux evidence to carry forward, not repeat

- On Linux, released Core 0.1.23 (protocol generation 1) and real Pi 1.7.0
  passed native interactive execution with simulated model decisions. The
  headless probe observed same-tab placement labels, native child metadata
  and Pi OSC 7501 `idle` and `done` (not `working`). App was not run.
- Scoped G2 was accepted: the experimental candidate delivered a managed
  assignment and durable result; a separate synthetic receipt test refused a
  generation mismatch before delivery. One settled leaf continued its exact
  session under the same Lead/Core, and a separate local presence-only
  `/new` transition passed. These were bounded Linux experiments, not Mac,
  production, cross-runtime single-writer, or Manager verification.
- A4 exercised one real Lead → managed Agent → managed leaf chain with
  simulated model decisions. The role allowlist refused an unauthorized
  definition before any terminal or mailbox was created; durable results
  went to each direct owner and natural settlement proceeded leaf-first.
  This did not verify stop authority or Coordinator supervision.
- In a scoped loss-reconciliation run, the durable result survived the
  leaf's natural exit and exact finished-record removal. A related live
  fixture deferred reconciliation and blocked exact continuation. After it
  exited and its finished record was removed, the owner recorded one loss
  receipt, without mailbox changes, a clean-settlement receipt, or a new
  launch. This did not verify forced termination, restart, or recovery.
- A released Core planned stop/start probe showed native OSC 7577 resume but
  also showed that Pi used the literal path when the prompt snapshot was
  missing. Exact session resumption did not prove prompt fidelity or managed
  admission. App 0.1.18 source observations about adoption and `keep` are not
  evidence of live behavior on App 0.1.20.
- Broader G3–G5 remain open: managed lifecycle and exact-generation stop,
  assigned-Lead recognition, cross-runtime authority, guarded worktree
  lifecycle, and essential App behavior. Manager/cross-runtime writer tests
  need a separately authorized, truly isolated account or VM. This Mac
  handoff cannot settle those gates.

Report the actual versions and checkout, what was tried or skipped, whether
observations were source-only or live, sanitized before/after metadata if any,
and disposition of any fixture. Omit private paths, identifiers, raw output,
state, screenshots and bundles. If the GUI check is blocked, report the exact
missing contract or isolation prerequisite, not a compatibility verdict.

[app-manifest]: https://releases.herdr.dev/app/latest.json
[app-source]: https://github.com/herdrdev/herdr-app
[core-source]: https://github.com/herdrdev/herdr-core/tree/v0.1.23
[issue]: https://github.com/boadij/pi-herdsman/issues/812
[pr]: https://github.com/boadij/pi-herdsman/pull/1217
[report]: https://github.com/boadij/pi-herdsman/blob/0b11daeedc90337c25e1a50ee3035ac10065f305/docs/development/research/herdr-core-compatibility.md
