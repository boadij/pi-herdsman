# Container networking and storage

[Documentation index](../README.md) · [Container deployment](container-deployment.md)

The default deployment uses Docker-managed volumes and a published SSH port.
Choose optional networking or storage before the first start where possible.

**On this page:** [Tailscale](#use-tailscale) · [Host bind mount](#use-a-host-bind-mount) · [Installer behavior](#guided-setup-behavior)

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
