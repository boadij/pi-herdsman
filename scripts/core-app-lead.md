# Start one ordinary Lead in Herdr App (experimental macOS command)

In the trusted Herdsman worktree, install the npm dependencies and make the local Rust 1.96.1 toolchain available. If needed, set `CARGO` and `RUSTC` to the installed toolchain binaries. The Rust build uses `--offline --locked` and needs the cached lockfile dependency (`libc` 0.2.189).

When a live launch is authorized, run:

```sh
npm run core:lead
```

The command builds missing or stale artifacts in `.core-lead/` and reuses the current build otherwise. It never writes to `dist/`; `npm run build` does not replace these artifacts. Keep old build directories while any Lead or its descendants may still use them. The command does not prune them.

The command requires a non-root macOS GUI session, Herdr App in `/Applications`, and the native user installations selected by `~/.local/share/herdr-core/current` and `~/.local/share/pi/current`. It verifies the installed App's exact live link to Core 0.1.23 and uses Pi 1.8.0. It refuses ambiguous links; it does not probe a default socket, accept socket or auth input, or start Core.

The worktree must have an effective `pi-herdsman.smoke-model` Git setting (repository-local takes precedence over the global fallback) in `provider/model:thinking` form. Before dispatch, Pi checks the model and auth in the clean scratch environment and verifies an exact model match in its native model list. Like live smoke, the launcher can link the existing Pi profile's `auth.json` into scratch; it does not copy the auth file or load the rest of that profile, and does not forward credential environment variables. Only run this with authorization to use the configured provider and that credential file. The native auth check does not refresh credentials; live inference may refresh them. Keep the lane private, and do not retry an unconfirmed dispatch.

The command prints the isolated scratch lane and unique App space once dispatch is attempted. A Core launch reply does not prove Pi or Lead readiness. Confirm the Lead binding notice and exact model and thinking level in the new App pane before prompting.

The ordinary Lead status widget is available in Pi. It shows verified live assignments, settlement and the nested hierarchy; unproven execution is shown as unknown. Widget rows do not navigate App terminals. `/herdsman` opens the ordinary menu with the supported widget-line and Agent-nesting settings. Coordinator modes, recovery, and destructive hierarchy actions are unavailable in this lane.

Exact `tab`, `subtree` and `split` placement is unavailable. The [App 0.1.20 command contract](https://github.com/herdrdev/herdr-app/blob/v0.1.20/docs/commands.md#L135-L145) accepts a terminal and a generic new tab or a split next to the focused pane, not a destination tab/space or an exact caller. The [Core 0.1.23 released API](https://github.com/herdrdev/herdr-core/blob/v0.1.23/schema/released.openrpc.json) has no App layout operation. App controls its default layout; optional display labels are not placement or execution proof. `/herdsman-placement` explains the limitation and does not change the legacy preference.

This command starts in an empty scratch working directory, not the repository. Pi and the existing Core admission path still verify the exact execution and fresh session. The empty directory keeps arbitrary project settings and Agent overrides out of this first bundled-only path; the existing definition resolver still supplies bundled Agents. To verify startup alone, check for the ordinary Flexible Lead binding notice and confirm the exact provider, model and thinking level in the new pane; there is no need to delegate.

## Ordinary interactive admission checkpoint

On the supported macOS App/Core pair, a local development build can verify a fresh Pi session started from an App shell. In a new shell in the trusted checkout, run:

```sh
npm run build
pi -ne -e .
```

From a macOS Core terminal, the development build prepares the locked native observer alongside a new bundle in a private concrete generation. Later builds change the development entry point without replacing an earlier generation. Package preparation remains portable and does not include that helper.

The startup notice confirms exact native Core, foreground Pi process, and fresh session admission. Pi uses its normal profile and creates the session file only when it normally would. An admitted ordinary Lead can delegate when the exact session authority, project trust and managed launch checks pass. Independent ordinary sessions may share a checkout, but do not inherit another session’s assignment authority. Core delegation still runs only in the current directory. Recovery and Coordinator authority are unavailable. Managed launches load the effective Agent definition’s explicit Pi extensions, with ambient extension discovery disabled. Pi resolves those selections as it does for legacy explicit launches; Herdsman verifies the invocation, not the contents of third-party packages. External managed bootstrap participants remain unsupported. The isolated launcher above keeps its existing behavior.
