# Start one ordinary Lead in Herdr App (experimental macOS command)

In the trusted Herdsman worktree, use the installed npm dependencies, local Rust 1.96.1, and the cached lockfile dependency (`libc` 0.2.189). Build JavaScript first: `npm run build` replaces `dist/`. Then build the Rust helper and bundle the launcher. This example uses the existing Apple Silicon toolchain binaries directly, not the rustup shims. The helper build uses `--offline --locked` and fails if the cache is missing.

```sh
npm run build
RUST_BIN="$HOME/.rustup/toolchains/1.96.1-aarch64-apple-darwin/bin"
CARGO="$RUST_BIN/cargo" RUSTC="$RUST_BIN/rustc" sh scripts/build-core-a3-observer.sh
```

If only the launcher changed and the extension and helper are current, use
`sh scripts/build-core-a3-observer.sh --launcher-only`.

When a live launch is authorized, run:

```sh
npm run core:lead
```

The command requires a non-root macOS GUI session, Herdr App in `/Applications`, and the native user installations selected by `~/.local/share/herdr-core/current` and `~/.local/share/pi/current`. It verifies the installed App's exact live link to Core 0.1.23 and uses Pi 1.8.0. It refuses ambiguous links; it does not probe a default socket, accept socket or auth input, or start Core.

The worktree must have one effective `pi-herdsman.smoke-model` Git setting in `provider/model:thinking` form. Before dispatch, Pi checks the model and auth in the clean scratch environment and verifies an exact model match in its native model list. Like live smoke, the launcher can link the existing Pi profile's `auth.json` into scratch; it does not copy the auth file or load the rest of that profile, and does not forward credential environment variables. Only run this with authorization to use the configured provider and that credential file. The native auth check does not refresh credentials; live inference may refresh them. Keep the lane private, and do not retry an unconfirmed dispatch.

The command prints the isolated scratch lane and unique App space once dispatch is attempted. A Core launch reply does not prove Pi or Lead readiness. Confirm the Lead binding notice and exact model and thinking level in the new App pane before prompting.

This command starts in an empty scratch working directory, not the repository. Pi and the existing Core admission path still verify the exact execution and fresh session. The empty directory keeps arbitrary project settings and Agent overrides out of this first bundled-only path; the existing definition resolver still supplies bundled Agents. To verify startup alone, check for the ordinary Flexible Lead binding notice and confirm the exact provider, model and thinking level in the new pane; there is no need to delegate.
