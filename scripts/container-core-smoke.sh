#!/usr/bin/env bash
set -euo pipefail

image=${1:?expected a built Herdsman image}
tmp=$(mktemp -d)
home="herdsman-core-${tmp##*/}"
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
  docker volume rm "$home" >/dev/null
  rm -rf "$tmp"
}
ssh-keygen -q -t ed25519 -N '' -f "$tmp/id"
docker volume create "$home" >/dev/null
trap cleanup EXIT
container=$(docker run -d -v "$home:/home/herdsman" \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" "$image")

# sshd is the entrypoint's final exec, after npm seeding and integration setup.
ready() {
  if ! docker exec "$container" timeout 90 sh -ec 'until pgrep -x sshd >/dev/null; do sleep 1; done'; then
    docker logs "$container" >&2
    return 1
  fi
}
user() {
  docker exec -i --user herdsman -e HOME=/home/herdsman "$container" "$@"
}

ready
# Only the driver needs checkout modules. No dist, host dependencies or native builds.
user mkdir /tmp/core-smoke
tar -cf - --exclude='*.test.*' --exclude=extension/index.ts \
  package.json package-lock.json scripts/*.mjs scripts/*.ts extension/*.ts |
  user tar -xf - -C /tmp/core-smoke
user timeout -k 10 300 sh -ec 'cd /tmp/core-smoke && npm ci --ignore-scripts --no-audit --no-fund'

accept() {
  echo "stage: seeded Core with $1"
  # Registry and updater downloads need the bridge; the simulated provider needs only loopback.
  docker network disconnect bridge "$container"
  user timeout -k 15 600 bash -eu -s -- "$1" <<'BASH'
umask 077
mkdir -p "$HOME/.pi/agent/sessions"
TMPDIR=$(mktemp -d "$HOME/.hc.XXXXXX")
export TMPDIR
for dir in "$HOME/.pi/agent/sessions" "$TMPDIR"; do
  test "$(stat -c %u:%a "$dir")" = "$(id -u):700"
done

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

accept /opt/pi/pi
docker network connect bridge "$container"
pin=$(user jq -er .piHerdsman.runtime.pi /tmp/core-smoke/package.json)
user timeout -k 10 300 pi-container-update "$pin"
root=/home/herdsman/.local/share/pi-herdsman/pi
selected=$(user readlink -e "$root/current/pi")
[[ "$selected" == "$root/releases/$pin-"*/pi ]]
docker restart "$container" >/dev/null
ready
accept "$selected"
