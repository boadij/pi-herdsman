#!/usr/bin/env bash
set -euo pipefail

image=${1:?expected a built Herdsman image}
tmp=$(mktemp -d)
container=
volume=
cleanup() {
  local status=$?
  if [[ -n "$container" ]]; then
    if (( status != 0 )); then docker logs --tail 80 "$container" >&2; fi
    docker rm -fv "$container" >/dev/null || status=1
  fi
  if [[ -n "$volume" ]]; then docker volume rm "$volume" >/dev/null || status=1; fi
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
ssh-keygen -q -t ed25519 -N '' -f "$tmp/id"
volume=$(docker volume create)
# Exercise a mapped UID/GID with a correctly owned volume, not entrypoint repairs.
docker run --rm --network none --entrypoint chown -v "$volume:/mnt" "$image" 12345:23456 /mnt
container=$(docker run -d --mount "source=$volume,target=/home/herdsman,volume-nocopy" \
  -e PUID=12345 -e PGID=23456 -e SSH_AUTHORIZED_KEYS="$(<"$tmp/id.pub")" "$image")

# sshd is the entrypoint's final exec, after npm seeding and integration setup.
ready() {
  if ! docker exec "$container" timeout 90 sh -ec 'until pgrep -x sshd >/dev/null; do sleep 1; done'; then
    echo 'image startup did not reach SSH' >&2
    return 1
  fi
}
user() {
  docker exec -i --user herdsman -e HOME=/home/herdsman "$container" "$@"
}
prepared() {
  user sh -ec '
    test "$(id -u):$(id -g)" = 12345:23456
    test "$(stat -c %u:%g:%a /run/pi-herdsman)" = 0:0:755
    test "$(stat -c %u:%g:%a /run/pi-herdsman/12345)" = 12345:23456:700
    test "$(stat -c %u:%g:%a ~/.pi/agent/sessions)" = 12345:23456:700
    test "$(stat -c %u:%a:%s /usr/local/share/pi-herdsman/runtime-dir-v1)" = 0:444:0
  '
  user node <<'NODE'
const assert = require("node:assert/strict");
const { optionalPackages } = require("/opt/pi-herdsman-bundled-extensions.cjs");
const { packages } = require(process.env.HOME + "/.pi/agent/settings.json");
for (const { name } of [{ name: "pi-herdsman" }, ...optionalPackages]) {
  assert.equal(packages.filter((entry) => entry === "npm:" + name).length, 1);
  assert.equal(require(process.env.HOME + "/.pi/agent/npm/node_modules/" + name + "/package.json").name, name);
}
NODE
}

ready
prepared
# Only the driver needs checkout modules. No dist, host dependencies or native builds.
user mkdir -m 0700 /tmp/core-smoke
# Keep both client and server off external networking during the connector tests.
# The client uses its own state and real SSH to loopback in the container namespace.
upload() { user sh -ec 'umask 077; cat > "$1"' sh "$1"; }
upload /tmp/core-smoke/id < "$tmp/id"
docker exec "$container" ssh-keygen -y -f /var/lib/herdsman/ssh/ssh_host_ed25519_key |
  user sh -ec 'read -r key; printf "127.0.0.1 %s\n" "$key" > /tmp/core-smoke/known_hosts'
tar --no-xattrs -cf - --exclude='*.test.*' --exclude=extension/index.ts \
  package.json package-lock.json scripts/*.mjs scripts/*.ts extension/*.ts |
  user tar -xf - -C /tmp/core-smoke
user timeout -k 10 300 sh -ec 'cd /tmp/core-smoke && npm ci --ignore-scripts --no-audit --no-fund'

accept() {
  echo "stage: seeded Core with $1"
  user timeout -k 15 600 bash -eu -s -- "$1" <<'BASH'
cd /tmp/core-smoke
export PI_HERDSMAN_SMOKE_INSTALLED_PACKAGE_DIR="$HOME/.pi/agent/npm/node_modules/pi-herdsman"
node --input-type=module - "$1" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { herdrCoreExecutables, installedHerdrCoreSmokeArtifacts } from './scripts/herdr-core-smoke.mjs';
const { pi } = await herdrCoreExecutables();
assert.equal(pi, process.argv[2]);
const { helper } = await installedHerdrCoreSmokeArtifacts(process.env.PI_HERDSMAN_SMOKE_INSTALLED_PACKAGE_DIR);
const seed = join('/opt/pi-herdsman-npm-seed/node_modules/pi-herdsman/dist', basename(helper));
assert.equal(statSync(seed).mode & 0o7777, 0o755);
assert.equal(statSync(helper).mode, statSync(seed).mode);
assert.ok(readFileSync(helper).equals(readFileSync(seed)), 'installed observer differs from seed');
NODE
exec npm run smoke -- herdr-core --simulated
BASH
}

remote() {
  user timeout -k 10 180 node /tmp/core-smoke/scripts/container-core-remote-smoke.mjs "$@"
}
docker network disconnect bridge "$container"
remote /opt/pi/pi full
accept /opt/pi/pi
docker network connect bridge "$container"
pin=$(user jq -er .piHerdsman.runtime.pi /tmp/core-smoke/package.json)
user timeout -k 10 300 pi-container-update "$pin"
root=/home/herdsman/.local/share/pi-herdsman/pi
selected=$(user readlink -e "$root/current/pi")
[[ "$selected" == "$root/releases/$pin-"*/pi ]]
docker restart "$container" >/dev/null
ready
prepared
docker network disconnect bridge "$container"
remote "$selected" restart
accept "$selected"

echo 'stage: runtime-directory recovery with a redirected leaf'
docker exec "$container" sh -ec '
  mv /run/pi-herdsman/12345 /run/pi-herdsman/saved
  mkdir -m 0700 /run/runtime-sentinel
  printf untouched > /run/runtime-sentinel/marker
  ln -s /run/runtime-sentinel /run/pi-herdsman/12345
'
docker restart "$container" >/dev/null
ready
docker logs "$container" 2>&1 | grep -F 'SSH recovery remains available' >/dev/null
remote "$selected" damaged
docker exec "$container" sh -ec '
  test "$(readlink /run/pi-herdsman/12345)" = /run/runtime-sentinel
  test "$(stat -c %u:%g:%a /run/runtime-sentinel)" = 0:0:700
  test "$(find /run/runtime-sentinel -type f -printf "%f\n")" = marker
  test "$(cat /run/runtime-sentinel/marker)" = untouched
'
