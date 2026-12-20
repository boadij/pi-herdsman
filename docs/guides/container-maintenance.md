# Maintain a container deployment

[Documentation index](../README.md) · [Container deployment](container-deployment.md)

Update Pi, Herdsman and the container image separately. Finish active
coordination before changing the runtime or recreating a container.

| What to update   | Command                                                        |
| ---------------- | -------------------------------------------------------------- |
| Pi runtime       | `pi update` inside the container                               |
| Herdsman package | `pi update npm:pi-herdsman` inside the container               |
| Container image  | `docker compose pull`, then `docker compose up -d` on the host |

## Update Pi and Herdsman

To update the Pi runtime inside the container, finish active coordination
first, then run:

```sh
pi update
```

### Runtime selection

Pi downloads the complete official release into an immutable directory under
`~/.local/share/pi-herdsman/pi/releases/` and atomically selects it. New Pi
processes use that release; already-running processes continue using their
original files. The selection survives container restart and recreation and
takes precedence over the Pi bundled in a newer image. Pulling an image does
not replace this persistent selection, so review it separately for Pi security
updates. Forced reinstallations create additional retained release directories;
the container does not prune them.

Pi's `pi update --all` follows upstream behavior: installed packages are
updated before the Pi runtime, so the operation is not transactional. For
operationally significant updates, stop coordination and run the Pi update and
package updates as separate operations.

### Restore the image-bundled Pi

To recover to the image-bundled Pi after stopping work, remove only the
selection symlink:

```sh
rm ~/.local/share/pi-herdsman/pi/current
pi --version
```

Do not delete the release directories or the persistent home. The bundled
runtime remains available at `/opt/pi`.

### Update Herdsman

To update Herdsman or other installed Pi packages, finish active coordination
first, then run:

```sh
pi update npm:pi-herdsman
```

Run `/reload` in each affected Pi session to adopt the update; running sessions
do not adopt it automatically. No container restart is needed. If builds
overlap, incompatible coordination fails closed rather than proceeding.

## Core compatibility

The [interactive Core path](container-deployment.md#try-experimental-herdr-core)
uses the immutable, root-owned image record at
`/usr/local/share/pi-herdsman/image-contract.json`. The image fixes Core at
`/opt/herdr-core/herdr-core` and bundled Pi at `/opt/pi/pi`. An invalid
record or a Core version that differs from the package pin blocks admission.
Update these root-owned files by replacing the image, not by pointing `PATH`
at another installation.

- Only an absent `~/.local/share/pi-herdsman/pi/current` selects bundled Pi.
  Its image version must match the installed Herdsman package's Pi pin.
- A persistent selection must be the updater's symlink to a direct release
  under `releases/` with the exact pinned version and release suffix. Core
  checks the running Pi executable and version, not just the directory name.
  A broken link, redirected executable, untrusted path or version mismatch
  blocks Core without fallback. A normal Pi update can therefore leave TUI
  working but Core unavailable. Check `pi --version` and the selection before
  deciding whether to [restore bundled Pi](#restore-the-image-bundled-pi).
- If the native Core observer is unavailable, check `pi list`. An older
  portable package may lack the executable `dist/herdr-core-observer-linux-x64`
  or `dist/herdr-core-observer-linux-arm64` beside `dist/index.js`. Replacing
  the image does not upgrade a selected package. For an npm selection, choose
  a compatible native release before [updating Herdsman](#update-herdsman).
  Keep user-selected local packages intact; use TUI or a separate fresh home
  with the image seed rather than copying in a helper from another build.

Finish Core work before updating. A server restart changes execution identity,
even if terminals reappear. A container restart also ends running processes.
Neither permits [ordinary Lead restore](herdr-core.md#restore-a-stopped-ordinary-lead)
across server generations.

## Update the container image

To update the image-owned Pi and Herdr runtimes, finish active work first,
then run from the same Compose project directory:

```sh
docker compose config --quiet
docker compose pull
docker compose up -d
```

For optional deployments, the project's `.env` keeps `COMPOSE_FILE` fixed
across these commands. Keep that file and the selected overlays alongside
`compose.yaml`. Existing deployments that used explicit `-f` options should
first record their full selection in `.env`, or continue using **the same**
`-f` list for every operation. Otherwise, a base-only recreation can change
published ports and mounted home data. A Compose-management UI must likewise
use the chosen file list; do not assume it discovers custom overlays.
Container recreation terminates running processes.

Persistent state, including the npm-managed Herdsman version, survives container
replacement. A Herdsman update may require a newer image for a compatible Pi and
Herdr runtime.

## Local development package details

Remove any other conflicting Herdsman package declarations: the SSH peer
launcher requires one selected user-global npm or local package and rejects
distinct selections. It does not resolve project-local, temporary, or Git
package selections. A missing local directory cannot always be identified as
a Herdsman selection at container startup; the peer launcher will not execute
a missing or invalid package. If both local and npm Herdsman sources are selected,
the container keeps SSH available for recovery without changing Pi settings.
Pi and the peer launcher may remain unusable until you remove the conflicting
selection. Other installation validation failures still block container startup.

`pi install .` selects the checkout in place rather than copying it into Pi's
npm package directory. The image-owned `pi-herdsman-peer` command resolves the
bridge from the selected user-global Herdsman package on every invocation. In a
local checkout, `npm run build -- --portable` refreshes both the extension and the bridge — portable real files, because the launcher and entrypoint deliberately reject symlink layouts
without replacing the image. Run `/reload` in each existing Pi session (or
restart it) before resuming coordination. Exact runtime-build compatibility
checks still apply. The local package author is responsible for the checkout
and its installed dependencies.

When the launcher itself changes, recreate the container with an updated image,
preserving the deployment's existing Compose files and persistent volumes.

See [switching to a local checkout](container-deployment.md#use-a-local-development-package)
for the commands to install and switch back.

## Bundled Pi extensions

The Docker image seeds three optional packages only when the Pi agent directory
does not yet exist:

- `pi-web-access` adds web search and browsing to Pi.
- `pi-file` provides `/file` for turning text into Markdown files and Pi context.
  The files are temporary; do not rely on them for durable storage or cross-host access.
- `pi-bots` provides `/bot` for receiving tasks from GitHub.

Existing Pi homes keep their package state. Restarting or replacing a container
with the same home does not add these packages, update them or restore packages
that you removed. Managed Agent and Lead extension discovery is unchanged.

Use Pi to opt in on an existing home, update an installed package or remove it:

```sh
pi install npm:pi-file
pi install npm:pi-bots
pi install npm:pi-web-access
pi update npm:pi-file
pi remove npm:pi-file
```

Use the corresponding `npm:<name>` source when updating or removing another
package. Start a new Pi session or run `/reload` in an existing session to adopt
changed extension resources.

Extensions execute third-party code with the Pi process's permissions. Model
tool restrictions are not an operating-system sandbox.

### Pi Bots

Pi Bots requires GitHub CLI (`gh`) authenticated to GitHub. Installing it does
not start monitoring in a fresh session; explicitly activate it with
`/bot <handle>`. The bundled version receives tasks but does not write to GitHub.
Resuming the same saved Pi session with the extension loaded can restore its
active listener. To pause monitoring and delivery before removing the package,
run `/bot stop` in that session. `pi remove npm:pi-bots` removes the ordinary
package selection; it is not a listener command or a reset of saved bot state.

### Web access

The bundled researcher explicitly requests `npm:pi-web-access` even after
`pi remove npm:pi-web-access`. To opt out of that request, use a
[researcher definition overlay](agent-definitions.md#researcher-web-access) that removes
`npm:pi-web-access` from `extensions`. If the effective definition enables
ordinary extension discovery, also remove the ordinary installation so Pi
does not discover it through that path. Search providers may receive
external requests.

## Install another tool

```sh
mise use -g uv@latest
```

Tools installed with mise persist in the home volume.
