# Container deployment

[Documentation index](../README.md)

Run Pi Herdsman in a portable SSH-accessible environment with Pi, Herdr,
developer tools and persistent storage.

## Quick start

Requires Docker Compose v2 (Docker Desktop on Windows).

**Linux/macOS**

```sh
curl -fsSL https://raw.githubusercontent.com/boadij/pi-herdsman/main/scripts/docker-setup.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/boadij/pi-herdsman/main/scripts/docker-setup.ps1 | iex
```

The guided installer prepares a fresh deployment or preserves an existing
configuration. Authorize your workstation's SSH public key when prompted.
Windows guided setup supports standard Docker with named volumes.
See [guided setup behavior](container-deployment.md#guided-setup-behavior)
for existing installations, key handling and sudo.

### Direct Compose setup

If you prefer manual setup, download [compose.yaml](../../compose.yaml):

```sh
mkdir -p pi-herdsman && cd pi-herdsman
curl -fsSLO https://raw.githubusercontent.com/boadij/pi-herdsman/main/compose.yaml
SSH_AUTHORIZED_KEYS="$(cat ~/.ssh/id_ed25519.pub)" docker compose up -d
```

Choose optional networking or storage before starting if needed.

### Connect

```sh
ssh -p 2222 herdsman@localhost
```

Replace `localhost` with the Docker host's address when connecting remotely.
The default SSH port is exposed on the host's network interfaces; restrict
network access appropriately. Authentication uses SSH keys, not passwords.

An ordinary interactive SSH connection with a TTY opens Herdr TUI
if available. Select a workspace, run `pi` and use `/login` if
model-provider authentication is needed. This does not start Herdr Core.

## Try experimental Herdr Core

Core is opt-in. The image does not start a Core server at boot. The steps
below assume an image with the [container runtime directory](container-maintenance.md#container-runtime-directory)
and a [compatible native Herdsman package and Pi runtime](container-maintenance.md#core-compatibility).
The server, remote terminal, Pi and native observer run as `herdsman` in
the same container and PID namespace. Use one active runtime per writable
home. The Linux kernel running Docker must support `SO_PEERPIDFD` and allow
peer and process inspection. Do not forward a host socket, add capabilities
or use privileged mode.

### Connect from Herdr App

Configure the container as a remote machine in Herdr App using its SSH
address, port and authorized key. Verify the SSH host key. Connect without
installing Core into the remote home; use the image's pinned binary.
The image puts `/opt/herdr-core` ahead of mise and `~/.local/bin` in
noninteractive SSH and system Bash startup, so a new server uses the image
executable. Core can reuse an existing listener; changing `PATH` does not
replace it.

Open a new terminal with the default interactive Bash shell. Bash skips TUI
autostart if `HERDR_ENV=1` or either Core marker (`HC_TERMINAL_ID` or
`HC_TERMINAL_SOCKET`) is present, even if empty or invalid. This only prevents
nesting; incomplete or conflicting markers do not grant Herdsman admission.
In a trusted project, type `pi` to start a fresh session with the installed
package. Look for **Core ordinary Lead binding verified** before delegating.
If the connection or binding fails, see [Diagnose a remote Core connection](container-maintenance.md#diagnose-a-remote-core-connection).

### Attach directly without the App

From the Compose project on the host, open a separate interactive shell
without the usual TUI startup:

```sh
docker compose exec -u herdsman -w /home/herdsman -e HOME=/home/herdsman herdsman /bin/bash --noprofile --norc
```

After confirming that no server is listening on the default Core socket,
start a shell and attach to it:

```sh
/opt/herdr-core/herdr-core run --bg --name lead -- /bin/bash --noprofile --norc
/opt/herdr-core/herdr-core attach lead
```

In the attached terminal, change to a trusted project and run
`/usr/local/bin/pi` to start a fresh session. As with the App path, verify
ordinary Lead binding before delegating. Neither path needs a per-shell
`TMPDIR`; the image prepares the default runtime and session directories.
Check the [profile and directory requirements](container-maintenance.md#container-runtime-directory)
if you use an existing home or override Pi's paths.

See [Experimental Herdr Core](herdr-core.md) for available operations. Let
Agents settle before quitting Pi. To retire the server, follow the
[listener checks and shutdown precautions](container-maintenance.md#diagnose-a-remote-core-connection).

## Choose a deployment option

| If you want to...                    | Read                                                       |
| ------------------------------------ | ---------------------------------------------------------- |
| Connect privately over a tailnet     | [Tailscale](#use-tailscale)                                |
| Store the home directory on the host | [Host bind mount](#use-a-host-bind-mount)                  |
| Update Pi, Herdsman or the image     | [Maintenance](#update)                                     |
| Manage web access or extra tools     | [Web access](#web-access) · [Tools](#install-another-tool) |

## Use Tailscale

If you downloaded only the base Compose file, also download the
[Tailscale overlay](../../compose.tailscale.yaml) into the same directory:

```sh
curl -fsSLO https://raw.githubusercontent.com/boadij/pi-herdsman/main/compose.tailscale.yaml
```

In the same directory, set the selected Compose files and tailnet hostname in
`.env` (create it if needed):

```dotenv
COMPOSE_FILE=compose.yaml:compose.tailscale.yaml
TAILSCALE_HOSTNAME=pi-herdsman
```

`COMPOSE_FILE` is a native Docker Compose setting: plain `docker compose`
commands now include the Tailscale overlay automatically. If you also want a
[bind-mounted home](#use-a-host-bind-mount), use this **single** `COMPOSE_FILE`
value instead:

```dotenv
COMPOSE_FILE=compose.yaml:compose.tailscale.yaml:compose.bind-mount.yaml
```

Keep any other `.env` settings when editing it. The `:` separator applies on
Linux and macOS; use `;` on Windows. Shell-level `COMPOSE_FILE` and explicit
`-f` arguments can override this selection. Setting `COMPOSE_FILE` also
disables automatic `compose.override.yaml` discovery: if an existing stack
uses that file, either keep the default discovery behavior or include it
explicitly in the selected file list.

### Authenticate Tailscale

Tailscale needs `/dev/net/tun` and the networking capabilities declared in
the overlay. Nested containers (for example, Proxmox LXC) may require host-side
TUN passthrough first. Configure that on the host; Herdsman does not do it.
Create a non-ephemeral auth key in your Tailscale admin console. In a
**Bash** shell, enter the key without echoing it or including it in command
history (other shells need their own hidden-input equivalent):

```bash
printf 'Tailscale auth key: '
IFS= read -rs TS_AUTHKEY
printf '\n'
export TS_AUTHKEY
SSH_AUTHORIZED_KEYS="$(cat ~/.ssh/id_ed25519.pub)" docker compose up -d
```

Verify Tailscale has authenticated:

```sh
docker compose exec tailscale tailscale status
```

After successful registration, stop passing the bootstrap key and apply the
key-free configuration:

```sh
unset TS_AUTHKEY
docker compose up -d
```

The sidecar persists `/var/lib/tailscale` and uses `TS_AUTH_ONCE=true` to
reuse its identity on subsequent starts. If you saved `TS_AUTHKEY` in `.env`
instead, remove it after registration and apply the configuration again. Do
not share `docker compose config` output while a key is configured: it can
expose container environment values. The key-free recreate does not erase
copies of credentials previously stored outside the active container.

### Check DNS and connect

The Tailscale overlay accepts tailnet DNS settings by default
(`TS_ACCEPT_DNS=true`). With MagicDNS enabled in the tailnet, processes
inside Herdsman can resolve other tailnet machines by hostname. This also
makes DNS behavior follow the tailnet configuration instead of Docker's
defaults, which may affect Docker service-name resolution.

From the Docker host, verify both tailnet and public DNS (replace
`other-host` with another machine on your tailnet):

```sh
docker compose exec herdsman getent hosts other-host
docker compose exec herdsman getent hosts github.com
```

Connect (with Tailscale and MagicDNS working on the client):

```sh
ssh herdsman@pi-herdsman
```

For a different hostname, set `TAILSCALE_HOSTNAME` in `.env`, and connect
to that name. Add the machine to Herdr with:

```sh
herdr machine add ssh://herdsman@pi-herdsman --label my-herd
```

Tailscale provides networking only. SSH remains normal OpenSSH.

### Designer browser access

The container overlay does not provide Designer’s Tailscale route. The pinned
Tailscale v1.106.6 LocalAPI grants operator write access by peer UID, with no
Serve-only capability. Granting it to Designer would give arbitrary commands
running as the same `herdsman` UID full node-operator authority. Mounting the
socket read-only would not restrict API calls.

Existing loopback and LAN behavior is unchanged. Designer does not detect
container setups or change Tailscale settings. See the
[Designer command reference](../reference/commands.md#herdsman-designer) for
Serve prerequisites and cleanup limits on supported hosts.

## Use a host bind mount

The default Docker-managed volume needs no manual permission setup. Configure
a bind mount before first start if you want to avoid later state migration.
The [optional bind-mount overlay](../../compose.bind-mount.yaml) replaces only
Herdsman's home mount; SSH host identity remains in a named volume.

If you downloaded only the base Compose file, get the overlay:

```sh
curl -fsSLO https://raw.githubusercontent.com/boadij/pi-herdsman/main/compose.bind-mount.yaml
```

For the fresh Linux Tailscale plus bind-mount option, the Bash installer creates
`data/herdsman-home` with `1000:1000` ownership, regardless of the user running
setup. It changes ownership only when it created the directory, and requires an
existing home to have `1000:1000` ownership and compatible permissions. It never
recursively re-owns existing data or infers custom IDs. Configure custom `PUID`
and `PGID` explicitly when needed. Windows setup does not initialize bind homes;
prepare any custom bind home safely before starting an existing configuration.

### Prepare the host directory manually

For a manually configured Linux or NAS bind mount, prepare the directory for
the positive UID/GID the container will use:

```sh
PUID=1035
PGID=65537

mkdir -p ./data/herdsman-home
sudo chown "$PUID:$PGID" ./data/herdsman-home
sudo chmod go-w ./data/herdsman-home
```

### Select the overlay

Use the same IDs and persistent file selection in the project-local `.env`:

```dotenv
PUID=1035
PGID=65537
COMPOSE_FILE=compose.yaml:compose.bind-mount.yaml
```

For Tailscale **and** a bind-mounted home, select all three files instead:

```dotenv
COMPOSE_FILE=compose.yaml:compose.tailscale.yaml:compose.bind-mount.yaml
```

Keep only one `COMPOSE_FILE` setting. Then start with the normal command:

```sh
SSH_AUTHORIZED_KEYS="$(cat ~/.ssh/id_ed25519.pub)" docker compose up -d
```

OpenSSH requires the home directory to be owned by root or the login user and
not writable by group or others. The container validates this at startup but
does not change ownership or permissions of host bind mounts. Changing from
an existing named volume to a bind mount is a separate data migration, not an
automatic conversion.

## Add it to Herdr

```sh
herdr machine add ssh://herdsman@your-host:2222 --label my-herd
```

With an existing `~/.ssh/config` host:

```sh
herdr machine add my-herd --label my-herd
```

The remote machine then appears alongside Local in Herdr.

For authorized SSH onboarding or reciprocal Herdsman peer setup, use the
bundled [machine-pairing skill](../../skills/machine-pairing/SKILL.md).

## Forward your SSH agent

For private Git repositories:

```sh
ssh -A -p 2222 herdsman@your-host
```

### Authorize outbound SSH

On first start, the container also generates a passphrase-free Ed25519 SSH
**client** key if no client key pair exists. The private key stays in the
persistent `/home/herdsman/.ssh` directory and is never regenerated on
restarts. To authorize outbound SSH access on another machine, obtain the
public key from the Docker host:

```sh
docker compose exec herdsman cat /home/herdsman/.ssh/id_ed25519.pub
```

Add that key to the destination's `authorized_keys`. Never copy the private
key. The container recovers a missing public key from an existing unencrypted
private key, but does not overwrite incomplete or unusable identities. Protect
the persistent home volume because the client private key has no passphrase.

## Update

See [Maintain a container deployment](container-maintenance.md) for the
separate Pi, package and image update procedures. Finish active work before
recreation; running processes do not survive it.

### Use a local development package

Finish active work first. If your image predates native checkout support,
[update and recreate the container](container-maintenance.md#update-the-container-image)
once with the same Compose files and persistent volumes. Subsequent switches
and rebuilds need no image change.

Keep each trusted checkout under the persistent home. Build before switching,
using Node.js 22.19 or newer and npm. For native builds, provide Rust and Cargo
(the runtime image does not bundle them) and build on Linux matching the
container architecture. For Herdr TUI without Rust, replace the Cargo and
build commands below with `npm run build -- --portable`.

```sh
cd ~/path/to/pi-herdsman
npm ci
cargo fetch --locked --manifest-path extension/native/herdr-core-observer/Cargo.toml
npm run build
```

If building elsewhere, preserve the dependencies, hidden `.core-build` directory
and symlinks when transferring the native checkout. Inside the container,
switch from npm to the built checkout:

```sh
cd ~/path/to/pi-herdsman
pi remove npm:pi-herdsman
pi install .
pi list
```

To switch checkouts, build the next one first, remove the current selection
using its path from `pi list` and run `pi install .` from the new root. To return
to npm instead:

```sh
pi remove ~/path/to/pi-herdsman
pi install npm:pi-herdsman
pi list
```

After switching or rebuilding, run `/reload` in each affected Pi session or
restart it before coordinating. Native builds still need to meet the
[Core compatibility requirements](container-maintenance.md#core-compatibility)
to use Core.

See [local package details](container-maintenance.md#local-development-package-details)
for package-selection conflicts, peer launcher behavior and build updates.

## Web access

See [Bundled Pi extensions](container-maintenance.md#bundled-pi-extensions) for
fresh-home seeding and package management. See
[Web access](container-maintenance.md#web-access) for researcher-specific configuration.

## Install another tool

See [Install another tool](container-maintenance.md#install-another-tool).

## What persists?

| Path                    | Contents                                                                          |
| ----------------------- | --------------------------------------------------------------------------------- |
| `/home/herdsman`        | Pi and Herdr state, repositories, config, credentials, SSH state, installed tools |
| `/var/lib/herdsman/ssh` | SSH server identity                                                               |

Running processes do not survive a container restart. Named volumes survive
`docker compose down`, but `docker compose down -v` deletes them; do not use
`-v` when retaining state.

Do not concurrently share a writable Herdsman home or profile between host
Pi and container Pi or between independent containers, even via bind mounts.
Linux lock recovery checks process identity in the current PID namespace.
A live holder in another namespace can appear dead, so another runtime can
reclaim its lock, risking duplicate activation. Stop the old runtime
completely before reuse or use separate writable homes. Existing Linux
locks without process identity are recovered only when their recorded PID is
absent; an occupied PID remains ambiguous and must be resolved after its
original process has exited.

## Guided setup behavior

### Existing deployments

Setup uses the current directory unless `PI_HERDSMAN_DIR` selects another.
Both installers recognize standard Compose filenames, native override discovery
and explicit `COMPOSE_FILE` selection.

| Existing state                                 | Setup behavior                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| New deployment                                 | Downloads official files and guides initial startup.                                   |
| Configuration exists, no containers            | Preserves settings and requests startup confirmation.                                  |
| Running containers                             | Preserves configuration and does not recreate them.                                    |
| Stopped containers                             | Can start them without recreation.                                                     |
| Project containers belong to another directory | Stops to avoid changing that deployment.                                               |
| Only a Tailscale sidecar exists                | Bash setup asks before completing deployment; authentication may recreate the sidecar. |

Setup does not repair or migrate custom mounts or apply changed configuration
to existing containers.

### SSH authorization

Guided setup can offer to authorize an existing host public key with your
explicit consent, and accepts additional public keys from trusted machines.
It does not generate a private key on the Docker host. Existing authorization
is preserved; a fresh deployment needs at least one authorized key. For
initial startup, public keys can be supplied in `SSH_AUTHORIZED_KEYS`. Windows
setup uses that fallback only when no key was selected and the home is empty;
select a key interactively for an initialized home. To add keys to an existing
running deployment, use the interactive prompts. If setup runs on a remote
Docker host, authorize your workstation's public key to connect from the
workstation. Setup checks selected public keys' OpenSSH wire structure and uses
the container's `ssh-keygen` to check and compare keys before updating
authorization. The guided Windows flow currently offers
standard Docker with named volumes only.

### Tailscale setup and recovery

For Tailscale, existing installations reuse their persistent identity. Bash setup checks registration on repeat runs
and stops with recovery guidance if status is unavailable or not running; network
repair requires explicit Docker or Tailscale operations. Bash setup rejects a key
in `.env` and uses a
temporary key for initial authentication, then restores a key-free sidecar and
Herdsman network namespace.

If key-free restoration or verification fails,
setup attempts to stop the sidecar. A stopped container may still contain the
credential; recreate it without `TS_AUTHKEY` and restore the Herdsman network
namespace manually. If stopping fails, stop it immediately. On repeat runs,
Bash setup also attempts to stop a sidecar if a retained credential is found or
its credential state cannot be inspected. Windows setup does not bootstrap
Tailscale.

### Docker access with sudo

When Bash setup needs sudo, it preserves selected Compose settings and exported
interpolation variables identified by Compose. This requires Compose support
for `config --variables` and a sudo policy allowing the requested environment
names. Docker engine selection variables are not preserved under sudo; configure
them for the sudo environment or use direct Docker access. All subsequent
installer Docker operations use the selected engine.

## Defaults

| Setting            | Default       |
| ------------------ | ------------- |
| SSH port           | `2222`        |
| User               | `herdsman`    |
| Tailscale hostname | `pi-herdsman` |
| Password login     | disabled      |
| Root SSH login     | disabled      |

For direct Compose deployments, `SSH_AUTHORIZED_KEYS` initializes authorization
on first start; it does not add keys to an existing nonempty `authorized_keys`.
Guided setup can add explicitly supplied public keys while preserving existing
authorization.

Pi sessions automatically receive the container environment context from `/AGENTS.md`.

See the [Herdr machine documentation](https://herdr.dev/docs/connecting-machines/) for machine and SSH configuration.
