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

Run `/reload` in each affected Pi session to adopt a package-only update;
running sessions do not adopt it automatically. No container restart is needed
for that update. For a change that adopts the container runtime layout, follow
the [rollout precautions below](#update-the-container-image) instead of
reloading participants while old ones are still active.

## Core compatibility

Both [experimental Core paths](container-deployment.md#try-experimental-herdr-core)
use the immutable, root-owned image record at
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

### Container runtime directory

The root-owned marker `/usr/local/share/pi-herdsman/runtime-dir-v1`
(mode `0444`) advertises the runtime layout. It is separate from the Core
version record. After applying `PUID` and `PGID`, the image prepares
`/run/pi-herdsman` (root:root, mode `0755`) and `/run/pi-herdsman/<uid>`
(the mapped numeric UID and group, mode `0700`). Do not mount
this directory as shared persistent state. Startup validates existing paths;
it does not follow links, repair ownership or permissions, or clear locks.
If the advertised layout is invalid or missing, SSH remains available for
recovery, but Herdsman operations that need the runtime directory refuse to
use it or fall back elsewhere. Check the startup logs and correct the image
or mount configuration rather than setting `TMPDIR` to bypass the error.

With a package that recognizes the marker, TUI, Core and the SSH peer bridge
use the same coordination root, `/run/pi-herdsman/<uid>/pi-herdsman-<uid>`,
regardless of inherited `TMPDIR`. Managed Core children receive the private
base `/run/pi-herdsman/<uid>` as `TMPDIR`; the image does not export it for
ordinary shells or Pi. An ordinary Pi process can still report `/tmp`.
Native hosts and older images without the capability keep OS temporary-directory
behavior; on an older image, direct Core setup still requires preparing a
private, canonical temporary directory shared by the cooperating processes.

The image creates a missing default `~/.pi/agent/sessions` as `herdsman`
with mode `0700` when the default profile and its ancestors are safe. It
leaves safe existing directories (including mode `0755`) and package
selections in place. In an existing home, check the effective profile and
session directory: Core requires canonical directories owned by the login
user and not writable by group or others. If you override Pi's profile or
session location, prepare and validate the actual directories yourself. The
image skips unsafe paths and does not repair mounted home permissions or
prepare custom session paths.

### Diagnose a remote Core connection

A relay EOF alone does not establish an executable mismatch. Check the SSH
connection and look for the actual listener on the Core endpoint the client
uses. If you have a Core terminal shell, `HC_TERMINAL_SOCKET` indicates the
endpoint to inspect, not proof of the listener's identity.
Noninteractive SSH's `command -v herdr-core` should report
`/opt/herdr-core/herdr-core`; that checks lookup for new startup only.
Inside the container, use `ss -xlpn` to identify the process listening on
that exact Unix socket. Inspect its `/proc/<pid>/exe` target and compare its
device and inode with the image executable. Core verification requires both
the image path and the same executable file; a matching version or identical
bytes in the home directory are not enough.

If the listener is stale or incompatible, get its owners' consent and let
active sessions and Agents settle before stopping that exact server or
replacing the image. For an image server you started directly, after confirming
its identity on the default endpoint and that nobody still needs it, run
`timeout 10s /opt/herdr-core/herdr-core server stop` from the original shell.
Verify the old process and listener are gone before reconnecting. A disconnect
or stop timeout is not proof of shutdown. A refused binding does not stop or
replace the listener or retry against another executable. A server restart
changes execution identity even if terminals reappear; [ordinary Lead restore](herdr-core.md#restore-a-stopped-ordinary-lead)
does not cross server generations.

## Update the container image

Before changing the image or package, coordinate with the owners and finish
active work. When adopting the runtime layout, stop all old Herdsman
participants using the writable home before starting any with the new layout.
Do not run old and new lock namespaces concurrently or copy locks between
them. Validate the selected package, Pi runtime and effective directories
before resuming coordination.

To update the image-owned Pi and Herdr runtimes, run from the same Compose
project directory:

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

Pi's user-global settings are the only selection record. Keep one distinct
Herdsman source: npm or a local checkout. Project-local, temporary and Git
selections do not configure the SSH peer launcher. `pi install .` selects the
checkout in place. The launcher resolves the bridge on every invocation;
reload or restart existing Pi sessions after a rebuild or switch. Exact
runtime-build compatibility checks still apply.

For portable builds, both `dist/index.js` and `dist/peer-bridge.js` must be
regular files. For native builds, both must link directly to their matching
files in the same `.core-build/normal-<suffix>` directory using the relative
links created by the build. Keep the checkout, build directories and target
files owned by the container user or root and not writable by group or others.
These checks validate layout, not the trustworthiness of the code.

### Recover a local selection over SSH

If Herdsman sources conflict or a selected checkout fails validation, startup
logs the problem and leaves SSH available without changing the selection or
substituting npm. If no Herdsman source is identifiable, even an unrelated
local package with a missing or unreadable manifest can defer automatic npm
installation. The peer launcher refuses to run without one valid selection.

Check the container logs, then connect over SSH and inspect the package
entries in `~/.pi/agent/settings.json`. Restore a missing mount or manifest,
finish or repeat an incomplete build, or remove conflicting selections before
starting Pi. Restart the container to retry startup integration. These recovery
rules do not bypass SSH, profile or npm installation safety checks.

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
