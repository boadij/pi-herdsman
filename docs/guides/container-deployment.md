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

SSH remains normal OpenSSH over the tailnet.

### Designer Compose overlays

The standard Tailscale deployment uses two files, in this order:

```dotenv
COMPOSE_FILE=compose.yaml:compose.tailscale.yaml
```

These files provision the Designer companion and helper for Tailscale only.
They do not start a Designer link or publish Designer ports on the Docker host.
For Docker-host loopback publications, append
[`compose.designer.yaml`](../../compose.designer.yaml) after those two files.
It adds ports 18101 and 18102 on `127.0.0.1` and expands the configured route
list to include `host`. Compose merges these entries into the existing services.
Use Docker Engine 28 or later with Linux containers: older engines can allow
clients on the same local network to reach localhost-published ports. The web
companion alone joins a dedicated bridge whose address range Docker assigns per
project. Separate projects have separate bridges and socket volumes, but
identical host publications cannot run concurrently on one host.

In the local Pi TUI, use [`/herdsman-designer`](../reference/commands.md#herdsman-designer)
without flags to open the picker. **This computer** stays on container loopback.
The Compose route hint controls which provisioned choices to show: **Docker host**
(picker only), **Local network (LAN)**, and **Tailscale**. The `--lan` and
`--tailscale` shortcuts skip the picker and use the companion when its IPC is
configured. Only one route is active per session.

For Tailscale, the sidecar must be signed in and the tailnet must already have
MagicDNS and HTTPS certificates enabled. The phone must be on the tailnet and
its ACL or grant must allow TCP access to the node on the selected port.
Designer uses the first available port from 443, 8443, 10000, 9443 and 10443.
The TUI discloses before activation that certificate issuance can reveal the
node's DNS name in public certificate-transparency logs. The first browser
connection may be slow if Tailscale needs to obtain a certificate.

The coding service shares only the read-only Designer IPC mount. It does not
mount the daemon socket, helper control socket, Tailscale backend, TLS keys or
sidecar state. The Tailscale LocalAPI grants operator write access by peer UID,
with no Serve-only capability; a read-only mount would not restrict API calls.
Only the sidecar and the separate UID-0 helper mount the daemon socket; the web
companion runs as a non-root user. The helper can administer
the Tailscale node through that socket, but has no external network interface
or published ports, a read-only root filesystem and no Linux capabilities.
`HERDSMAN_IMAGE` selects one image for the coding, web and helper services.
It defaults to `ghcr.io/boadij/pi-herdsman:latest`. Set it in `.env` to an image
name, a tag, or a verified `name@sha256:<digest>` reference; use a digest to pin
immutable content. From a source checkout, set a local tag (for example
`HERDSMAN_IMAGE=herdsman-local:designer`) and use `docker compose build herdsman`
to build that image once for all three services.

If you add your own Compose override, check the selected files before starting
the deployment. This comparison prints only a Boolean and exits nonzero if
the three references differ or a service is missing:

```sh
docker compose config --format json | jq -e '
  [.services.herdsman.image, .services["designer-web"].image,
   .services["designer-helper"].image] |
  all(type == "string" and length > 0) and (unique | length == 1)
'
```

Do not start a deployment with mixed references. Designer rejects incompatible
private protocol messages rather than falling back to another route. For an existing deployment,
`docker compose images` also lets you compare the image IDs of the three
containers; equal mutable tags in a render do not prove equal running images.

For opt-in direct LAN HTTP, append
[`compose.designer-lan.yaml`](../../compose.designer-lan.yaml) **last**, after the
Docker-host overlay, and set `DESIGNER_LAN_ADDRESS` to the stable private IPv4
address on the Docker host. The shipped direct mappings use equal host and
container ports. Designer advertises the host address, not the bridge address.

**HTTP is plaintext.** Docker-host and direct LAN requests, including their
bearer credentials, are not encrypted. On Docker Desktop, other local
containers can reach active companion HTTP listeners across bridges; a
loopback publication is not a network ACL. The bearer gates Designer data and
edits, but does not encrypt traffic. Enable these routes only on networks and
Docker hosts you trust.

For an operator-managed HTTPS reverse proxy, set
`DESIGNER_LAN_EXTERNAL_AUTHORITY` to the exact HTTPS origin the browser uses,
for example `https://lan.example:9443` (no path, query, fragment, or userinfo).
The proxy terminates TLS and must preserve the browser's `Host` and `Origin`
headers when forwarding over HTTP to the first LAN slot (container port
8443 in the shipped overlay). The browser port need not equal the internal
port. One external origin serves only that first slot: a second LAN request,
or a request while another route occupies the first slot, returns busy. No
direct HTTP fallback is issued. Designer ignores forwarded headers and does
not manage proxy certificates or browser trust.

| Setting or publication           | Purpose                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DESIGNER_WEB_ROUTES`            | Companion route allowlist set by the selected overlays: `tailscale`, `tailscale,host`, or `tailscale,host,lan`. |
| `DESIGNER_CONTAINER_ROUTES`      | Matching route hint for Pi; it cannot enable a route not permitted by the companion.                            |
| `DESIGNER_COMPANION_IPC`         | Internal Unix socket path set by the overlay; leave unchanged.                                                  |
| `PUID` / `PGID`                  | Coding and web UID/GID (default `1000:1000`); also used for socket volume access.                               |
| `127.0.0.1:18101–18102`          | Docker-host loopback publications, not the SSH client's loopback.                                               |
| `DESIGNER_LAN_ADDRESS:8443–8444` | Publications on the configured host address, only with the LAN overlay.                                         |

Each link is a bearer credential: anyone who can reach the route and obtain
the link can perform the permitted operations until it expires (at most
30 minutes) or is revoked. The Tailscale deployment lets agents request their
own links on provisioned routes under the operator's policy; it is not device
pairing or independent approval. A same-UID process can request its own lease
or occupy both slots and block other requests. Each lease is bound to the
stream that requested it, not to the UID; a separate connection does not take
over another lease or receive its link or operations.

Tailscale forwarding runs in the foreground for each lease. Designer does not
set `TS_SERVE_CONFIG` or install persistent background forwarding. Run
`docker compose down` with the same file selection to remove the services and
publications; the helper's foreground sessions die with the stack. After
bringing the stack down, omit the optional Designer overlays to remove the
host and LAN publications on the next start. The two-file Tailscale deployment
still provisions the Tailscale Designer route.

Disposable acceptance testing verified the Docker-host loopback mappings.
It did not verify publication on a LAN interface or access on a live tailnet.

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
