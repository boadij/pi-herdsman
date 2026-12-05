# Start one ordinary Lead in Herdr App (experimental macOS command)

In the trusted Herdsman worktree, use the installed npm dependencies, local Rust 1.96.1, and the cached lockfile dependency (`libc` 0.2.189). Build JavaScript first: `npm run build` replaces `dist/`. Then build the Rust helper and bundle the launcher. This example uses the existing Apple Silicon toolchain binaries directly, not the rustup shims. The helper build uses `--offline --locked` and fails if the cache is missing.

```sh
npm run build
RUST_BIN="$HOME/.rustup/toolchains/1.96.1-aarch64-apple-darwin/bin"
CARGO="$RUST_BIN/cargo" RUSTC="$RUST_BIN/rustc" sh scripts/build-core-a3-observer.sh
```

Only when a live run is authorized, set the paths and select a built-in provider that supports Pi’s `/login` and an exact model ID available to that account:

```sh
node dist/core-app-lead.js \
  --app /absolute/path/to/app-executable \
  --core /absolute/path/to/core-executable \
  --pi /absolute/path/to/pi-executable \
  --provider PROVIDER_ID --model EXACT_MODEL_ID
```

Use a non-root macOS account in a GUI session with Herdr App already running Core 0.1.23, the native Pi 1.8.0 executable, and trusted canonical executable paths (not bundle directories, wrappers, or symlinks). If the App's direct Core client uses a different binary from its Core server, also pass `--core-client /absolute/path/to/client-executable`. The command finds the exact App-linked local Core and refuses if the link or endpoint is ambiguous. It does not accept a socket, token, or RPC input, or attempt to start Core.

The command prints the isolated scratch lane and unique App space. A Core launch reply does not prove Pi or Lead readiness. In the new pane, confirm the Lead started, then use Pi's `/login` for **only** the authorized built-in provider. Confirm the exact model with `/model` before prompting; Pi supports fuzzy lookup, and startup without stored credentials is not a model check. Complete sign-in yourself (including browser authorization if the provider requires it); sign-in and model inference need network access. No existing profile or ambient credentials are copied or passed through, and this command does not prepare custom providers. Keep the lane private: Pi stores the new credential under the scratch `profile/`. If Pi does not reach an interactive pane, sign-in fails, or the exact model is unavailable, stop; do not retry an unconfirmed launch.

This command starts in an empty scratch working directory, not the repository. Pi and the existing Core admission path still verify the exact execution and fresh session. The empty directory keeps arbitrary project settings and Agent overrides out of this first bundled-only path; the existing definition resolver still supplies bundled Agents. For a minimal check, ask the Lead to delegate once to the bundled `scout` for a text marker without altering files, and let the Agent exit naturally.
