# Development validation

[Documentation index](../README.md)

The documented validation order is the default. Explicit human authorization
may permit proceeding with an identified local verification limitation within
applicable authority and security boundaries. Preserve the actual results,
complete unaffected checks, and disclose any incomplete or failed verification.
Required CI and merge conditions remain unchanged. Formatting remains the final
pre-commit source mutation.

## Validation order

Complete implementation, focused tests, smoke testing, review, and all checks
that may require source fixes before formatting. Fix failures and rerun affected
checks while the code retains its working layout. Use this pre-commit sequence:

```sh
# Resolve any failures before formatting.
npm run typecheck
npm run lint -- --deny-warnings
npm run check

# Final pre-commit source mutation.
npm run format

# Read-only verification before staging or committing.
npm run format:check
git diff --check
```

Do not format during implementation, review, or corrective validation. After
formatting, do not rerun typechecking, linting, or tests as part of the normal
pre-commit sequence. If final verification fails or another change is needed,
fix it, repeat the relevant pre-format checks, and format again after those
checks pass or an applicable human-authorized exception permits proceeding.

TypeScript typechecking (`npm run typecheck`) and warning-free Oxlint
(`npm run lint -- --deny-warnings`) are normally required local checks and
remain required CI checks when the changed inputs can affect static quality.
`npm run validate` runs formatting verification, typechecking, warning-free
linting, tests, build, and package audit. `npm run format` applies formatting;
`npm run format:check` verifies it without changing files. Both use the locally
installed Oxfmt version pinned by the lockfile. Repository formatting is configured in `.oxfmtrc.json`. Oxfmt uses a 100-character print width, sorts `package.json` fields without sorting scripts, and leaves import order unchanged. Generated changelogs, vendored upstream material (`vendor/github-cli/SKILL.md`, `vendor/github-cli/references/`, `vendor/gh-stack/SKILL.md`, and `vendor/gh-stack/references/`) and npm lockfiles remain outside formatter ownership. `npm run check` runs the
bounded behavioral test suite, and `git diff --check` checks Git whitespace.

When reviewing staged work, also run as appropriate:

```sh
git diff HEAD --check
```

## npm package preparation

The prepack hook, validation build, and container seed are portable and Rust-free.
`npm run build` includes the native observer on supported Darwin and Linux hosts,
independently of the terminal backend. It requires Rust and cached locked dependencies
(`cargo fetch --locked --manifest-path extension/native/herdr-core-observer/Cargo.toml`).
Use `npm run build -- --portable` for a Rust-free development build. Native builds
reuse a worktree-local Cargo target directory and copy the executable into each
immutable generation.
The shared Validate, Release and Preview preparation workflow builds the four
native observers on Darwin and Linux arm64 and x64 with locked Rust dependencies.
It checks out the same exact Git commit for the JavaScript build and every
observer. Preview changes only the package version and adds `previewSourceSha`.

Preparation verifies the observer filename, executable header, SHA-256, source
commit and mode, restores mode `0755` after artifact transport, and assembles one
`pi-herdsman` tarball with lifecycle scripts disabled. The native audit verifies the
tarball itself; the portable audit rejects native output. The workflow summary
records the Git SHA, observer records, compressed tarball bytes, and npm SHA-512
integrity. Prepare jobs do not publish or move registry tags.

Shared preparation verifies the SHA-512 integrity on each runner, installs that
exact tarball into an isolated prefix and checks its contents, Pi extension
discovery and skills. Supported native runners also
exercise Herdr TUI and Core against the installed package with pinned runtimes.
Native Release and Preview require that matrix to pass and recheck the same
integrity before publishing. The installed smoke lanes do not build or load the
checkout bundle. Windows checks package compatibility without executing any of the observers. Report
hosted execution separately from build and inspection. The Linux hosts use GNU
libc; this is not evidence for musl or older Linux distributions.

## What `npm run check` does

The repository check command runs the complete Node test set in one isolated
process tree with a bounded suite deadline. Node's native TypeScript support
strips types while loading the source, and the test runner discovers the
`.test.ts` files automatically.

CI can partition the suite with Node's native `--test-shard=index/total` option
via `npm run check -- --test-shard=index/total`. macOS and Windows each run
two shards on independent runners. Each shard has the same 360-second watchdog,
progress reporting, and cleanup behavior as the full check. A single shard is
partial verification; every required shard must pass the aggregate CI gate.

The test runner uses:

```text
--experimental-test-module-mocks
--import=./scripts/test-env.mjs
--test
```

The check keeps Node's detailed spec reporter on a terminal and TAP when piped.
A secondary reporter writes best-effort file-worker starts and completions
to stderr using repository-relative paths. An unmatched start means no
completion was observed; it does not establish that a process is still alive.
Checks and cleanup do not depend on this attribution.

## Process containment

On POSIX systems the test runner runs in a detached process group. On Windows
it runs as a normal child process and uses the native `taskkill.exe /PID <pid>
/T /F` process-tree operation for timeout cleanup. The suite deadline is
360 seconds on all three platforms.

On POSIX suite deadline, the runner attempts:

1. `SIGTERM`;
2. a bounded grace period;
3. `SIGKILL` when required;
4. bounded proof that the process tree disappeared.

On Windows, at the suite deadline the harness immediately attempts
`taskkill.exe /PID <pid> /T /F` and checks for runner disappearance and closure.
File-worker starts and completions already emitted by the native Node reporter
provide best-effort execution attribution. Runner disappearance does not verify
descendant cleanup, which remains explicitly unverified.

A test runner that leaks descendants after normal exit is reported as a failure
on POSIX and cleaned through the same process-group boundary. Windows timeout
cleanup attempts to terminate the runner tree, but detached descendants can
survive; reliable containment and post-parent leak accounting are not implemented.

## Inspect tool policy

For an integration-level smoke check, load the repository's
`scripts/tool-policy-diagnostic.mjs` extension and set `POLICY_EVIDENCE`,
`POLICY_LAUNCH`, `POLICY_FORBIDDEN`, and (for closed mode) `POLICY_ACTIVE` to
the expected tool-name sets before launching Pi with the same `--tools` and
extension arguments as the target agent. For ambient mode, leave
`POLICY_LAUNCH` empty, omit `POLICY_ACTIVE`, and set
`POLICY_FORBIDDEN_MODE=present`; closed mode defaults to `absent`. The
diagnostic records active and provider-visible tool names plus tool-call
outcomes, checks that the disposable probe is absent or present as selected,
and can verify an allowed control with
`POLICY_CONTROL`; it does not capture prompts or secrets. The hook observes
Pi's provider-request payload, not a provider's final HTTP or WebSocket
serialization.

The same diagnostic's no-network negative probe can be run with
`node scripts/tool-policy-diagnostic.mjs --dispatch-check`; it emits a
deterministic forbidden `exec_command` call into an empty tool context and
asserts Pi returns `Tool exec_command not found` without execution.

## Focused tests

During implementation, use Node's direct test runner through the normal npm
interface:

```sh
# all tests
npm test

# one test file
npm test -- extension/<area>.test.ts

# one test name within a selected file
npm test -- --test-name-pattern="<pattern>" extension/<area>.test.ts
```

For supervision changes, useful focused examples are:

```sh
npm test -- extension/supervision.test.ts
npm test -- --test-name-pattern="lease" extension/supervision.test.ts
npm test -- --test-name-pattern="inspect" extension/controller-api.test.ts
```

These are command examples, not recorded results. Live Pi/herdr acceptance is
tracked separately in [Smoke testing](smoke-testing.md).

File selection is the primary focusing mechanism. A name pattern narrows the
tests within the selected file; it does not select which files Node loads.

After focused tests, smoke testing, review, and intermediate checks are
complete, run the final pre-commit sequence above. The full repository check is
the read-only verification step:

```sh
npm run check
```

`npm run check` remains the bounded full check, including platform-appropriate
process-tree cleanup when the test runner times out or leaks descendants.

## Node compatibility target

`package.json` `engines.node` defines the minimum supported Node.js version.
Compatibility CI jobs and esbuild derive their targets from it; `@types/node`
must use the same major version. The Unix and Windows installers check the
published package requirement. Release/Preview tooling and the Docker image
may deliberately use newer Node versions.

## Dependency availability

A fresh worktree may not contain `node_modules`.

Before running local validation, ensure dependencies are installed in that
worktree. If `node_modules` is absent, run `npm ci` from that checkout.

On macOS, the native Core observer test also uses Cargo to build locked Rust
fixtures. Cargo can fetch missing dependencies by default. To use an existing
cache without network access, set `CARGO_NET_OFFLINE=true` when running the
tests. Set `CARGO` and `RUSTC` to absolute paths to an installed toolchain to
bypass toolchain shims.

### Optional setup for newly created worktrees

The repository includes a `post-checkout` hook that runs `npm ci` synchronously
when Git creates a new linked worktree. It is not enabled automatically.

For a fresh trusted clone, run this from the **primary checkout** (not a linked
worktree):

```sh
npm run setup
```

This configures the hook and installs dependencies. If dependencies are already
installed, `npm run setup:hooks` enables only the hook. Setup is idempotent.
When a repository folder is copied with its `.git` directory, setup repairs a
repository-local `core.hooksPath` pointing to an old `.githooks` directory
if that directory is missing or its hook files match the current checkout.
Unrelated hook managers, global settings, and executable default hooks are
not overridden. Inspect the current hook configuration and its origin with:

```sh
git config --show-origin --get core.hooksPath
```

If an existing hook configuration or hook manager would be displaced, retain
it or integrate `.githooks/post-checkout` manually; the repository does not
install a dispatcher. `core.hooksPath` selects the whole hooks directory, so
changing it can disable other hooks.

When newly configured, this local, optional setting affects only this
repository. Its absolute path
deliberately points all linked worktrees to the same trusted script; ordinary
worktrees share the repository's common Git configuration. Enabling it is an
explicit developer trust decision: creating a new linked worktree in this
repository will run `npm ci`, which may execute dependency lifecycle scripts.
This authorization comes from the developer, not Pi's Agent approval system.
Only enable it for a repository and branches whose code you trust. Do not treat
externally supplied branches as implicitly safe, disable Pi authorization, or
load secrets from the primary checkout into worktrees. npm must also be
available in the environment of the Git process that creates the worktree (for
example, a long-lived Herdr server), not merely in an interactive shell.

The hook applies only to newly created linked worktrees. It does not prepare
existing worktrees, and an installation failure may leave the new checkout in
place even though Git reports failure. Inspect that checkout, resolve the
installation cause, run `npm ci` successfully in it, then retry delegation on
the existing branch. Do not assume failed creation removed the checkout.

## Failed or non-converging check

Record:

- exact command;
- exit/result classification;
- process evidence when relevant;
- cleanup result;
- whether failure is source-related or environment-related.

Do not claim a passing full check from a partial focused run.

## Container CLI updates

When reviewing Renovate updates to the container CLI manifest or lockfile,
check both locked Linux artifacts for changes to bundled libraries and their
license, copyright, notice, or corresponding-source obligations. Keep upstream
notices and Debian common license texts where applicable. Update the container
supplements under `docker/` only when the distribution obligations change;
`docker/mise.toml` and its lock remain the version and artifact authorities.

## CI runtime smoke

GitHub Actions runs selected simulated Pi/Herdr smoke scenarios for changes
affecting the runtime, its dependencies, build, smoke harness, or validation
workflow. The existing required `CI` check fails when required
smoke does not succeed. Documentation-only and test-only changes normally skip
it.

The `Validate` workflow classifies formatting, static quality, Node tests,
package, container, simulated smoke, peer federation, and Windows bootstrap
acceptance independently against the candidate merge tree.
Contributor-only Markdown avoids static quality, package, and runtime checks.
Vendored snapshot changes verify Git entry modes, recorded upstream commits,
licenses, and exact snapshot contents in the scope job without installing npm
dependencies or selecting unrelated jobs. Isolated Oxfmt/Oxlint updates select
formatting and static quality only when the complete manifest and lockfile
comparison confirms the approved development-tool metadata changes. Synchronized
release-version-only changes select the bounded release test group, package audit,
and container acceptance (the version is part of the installed seed). Other
dependency changes retain broad validation. Isolated vendored-updater changes use
the bounded vendored test group on all supported platforms. These focused groups
are partial validation, not substitutes for the full local check:

```sh
npm run check -- --focus=vendored
npm run check -- --focus=release
```

Published docs
and skills still require the package audit, including its private-material
screening; Docker runtime instructions remain container inputs. Non-formatable
assets skip formatting verification, and installer and release workflow edits select their
existing tests. Federation acceptance exercises the actual containerized
Pi/Herdr integration in separate Manager, ordinary Lead, and mixed
Manager–Lead phases. Unknown changes select conservative checks. A skipped
conditional job is valid only when the classifier says it is not required;
the aggregate `CI` check fails closed for missing or unsuccessful required
jobs. Local `npm run validate`
remains unchanged and does not replace hosted integration acceptance.

Simulated acceptance uses real Pi, Herdsman, and Herdr processes without model
credentials. It does not verify real-model decisions. The Herdr TUI job runs
`herdr-tui`, `continuation`, `chief-tree`, `supervisor-agent`, `terminal-failure`,
`agent-terminal-failure`, `manager-handoff`, `agent-crash-recovery`, and `deep-chain`.
The separate Herdr Core job runs `herdr-core`, `herdr-core-supervision`,
`herdr-cross-backend`, and `herdr-core-recovery` and uploads only their bounded
[public success summaries](../../scripts/herdr-core-smoke.md).
`manager-merge` is also supported but deliberately opt-in, not part of CI.

`npm run validate` remains unchanged and does not run smoke. Manual/live smoke
remains separate and opt-in. For cross-process Pi/Herdr behavior outside the CI
acceptance, choose an isolated smoke scenario according to the change:

```sh
npm run smoke
npm run smoke -- herdr-tui
npm run smoke -- continuation
npm run smoke -- chief-tree
npm run smoke -- supervisor-agent
npm run smoke -- manager-recovery
npm run smoke -- terminal-failure
```

The opt-in `--simulated` mode uses Pi's native faux provider without remote
inference credentials. It retains the real Pi/Herdr runtime checks and does not
replace live-model acceptance. `manager-recovery` remains live-only and rejects
`--simulated`. Asynchronous Agent results are delivered as user messages to the
real Pi transcript; the simulated scenarios require those delivered results
and correlated tool evidence. Without that flag, smoke remains live-model
acceptance and uses the configured `pi-herdsman.smoke-model` or a one-run
`--model` override.
`npm run smoke` defaults to live `herdr-tui`. The runner creates its own isolated
Herdr server and workspace, so smoke can run from an ordinary repository
shell, including one already inside Herdr. See [Smoke testing](smoke-testing.md)
for setup, scope, and isolation. Smoke is opt-in and not part of
`npm run validate`.
