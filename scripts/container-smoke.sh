#!/usr/bin/env bash
set -euo pipefail

# Keep Docker's configuration and TLS paths stable when the installer changes HOME and cwd.
docker_config="${DOCKER_CONFIG:-$HOME/.docker}"
[[ "$docker_config" = /* ]] || docker_config="$PWD/$docker_config"
export DOCKER_CONFIG="$docker_config"
if [[ -n "${DOCKER_CERT_PATH:-}" && "$DOCKER_CERT_PATH" != /* ]]; then
  export DOCKER_CERT_PATH="$PWD/$DOCKER_CERT_PATH"
fi

image=pi-herdsman:smoke
replacement_image="${image}-replacement"
name="pi-herdsman-smoke-$$"
home="${name}-home"
ssh_state="${name}-ssh"
custom_volume="${name}-identity-home"
offline_home="${name}-offline-home"
offline_ssh="${name}-offline-ssh"
filtered_home="${name}-filtered-home"
filtered_ssh="${name}-filtered-ssh"
migration_home="${name}-migration-home"
migration_ssh="${name}-migration-ssh"
damaged_home="${name}-damaged-home"
damaged_ssh="${name}-damaged-ssh"
interrupted_home="${name}-interrupted-home"
interrupted_ssh="${name}-interrupted-ssh"
tmp="$(mktemp -d)"
interrupt_fixture="$tmp/interrupt-fixture"
port=
update_home="${name}-pi-update-home"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker image rm -f "$replacement_image" "$name-native" >/dev/null 2>&1 || true
  docker volume rm \
    "$home" "$ssh_state" "$offline_home" "$offline_ssh" "$filtered_home" "$filtered_ssh" \
    "$migration_home" "$migration_ssh" "$damaged_home" "$damaged_ssh" "$update_home" \
    "$interrupted_home" "$interrupted_ssh" "${name}-local-home" "${name}-local-ssh" \
    >/dev/null 2>&1 || true
  if [ -n "${custom_volume:-}" ]; then
    docker volume rm "$custom_volume" >/dev/null 2>&1 || true
  fi
  if [ -d "$tmp/custom-home" ] && docker image inspect "$image" >/dev/null 2>&1; then
    docker run --rm \
      --entrypoint /bin/sh \
      -v "$tmp:/cleanup" \
      "$image" \
      -c 'rm -rf /cleanup/custom-home' >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

ssh-keygen -q -t ed25519 -N '' -f "$tmp/id"
mkdir -m 0755 "$interrupt_fixture"
cat > "$interrupt_fixture/interrupt-npm" <<'SH'
#!/bin/sh
while [ "$1" != --prefix ]; do shift; done
shift
cp -R /opt/pi-herdsman-npm-seed/. "$1/"
if [ "${SEED_TEST_MODE:-}" = interrupt ]; then
  kill -KILL "$PPID"
  exit 1
fi
exit 42
SH
chmod 0644 "$interrupt_fixture/interrupt-npm"

echo 'stage: guided Docker setup'
bash scripts/docker-setup.test.sh

echo 'stage: build'
docker build --platform linux/amd64 -t "$image" .
docker run --rm -i --network none --user herdsman \
  --entrypoint /bin/sh "$image" -s < docker/cli-smoke.sh
bash scripts/container-core-smoke.sh "$image"

# Exercise the actual installer against an isolated Compose project and named volumes.
echo 'stage: real guided Docker setup authorization'
(
  setup_dir="$tmp/installer"
  mkdir "$setup_dir"
  setup_home="$tmp/installer-host"
  mkdir "$setup_home"
  setup_script="$PWD/scripts/docker-setup.sh"
  sed -e "s|ghcr.io/boadij/pi-herdsman:latest|$image|" \
    -e 's|"${HERDSMAN_SSH_PORT:-2222}:22"|"127.0.0.1::22"|' compose.yaml > "$setup_dir/compose.yaml"
  ssh-keygen -q -t ed25519 -N '' -f "$tmp/installer-key1"
  ssh-keygen -q -t ed25519 -N '' -f "$tmp/installer-key2"
  cd "$setup_dir"
  # Only this randomly named project and its volumes are removed by cleanup.
  project="installer-smoke-$(basename "$tmp" | tr '[:upper:].' '[:lower:]-')-$$"
  setup_environment() {
    # Preserve Docker context, endpoint, TLS, proxy and credential-helper environment.
    # Remove deployment selection and interpolation inputs inherited from the caller.
    clean_env=(env)
    local name
    while IFS= read -r name; do
      case "$name" in
        COMPOSE_*|PI_HERDSMAN_DIR|SSH_AUTHORIZED_KEYS|PUID|PGID|HERDSMAN_SSH_PORT|TS_AUTHKEY)
          clean_env+=(-u "$name") ;;
      esac
    done < <(compgen -e)
    clean_env+=("HOME=$setup_home" "COMPOSE_PROJECT_NAME=$project")
  }
  setup_environment
  compose() { "${clean_env[@]}" docker compose "$@"; }
  cleanup_setup() { compose down --volumes --remove-orphans; }
  trap cleanup_setup EXIT
  run_setup() {
    # The installer reads approval from /dev/tty, not redirected stdin.
    printf '%s' "$2" | "${clean_env[@]}" \
      "SSH_AUTHORIZED_KEYS=$1" "SETUP_SCRIPT=$setup_script" \
      python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(["bash", os.environ["SETUP_SCRIPT"]])))'
  }
  check_ssh() {
    local key=$1 port
    port="$(compose port herdsman 22 | awk -F: 'END {print $NF}')"
    ssh -F /dev/null -i "$key" -p "$port" \
      -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none \
      -o ConnectTimeout=5 -o StrictHostKeyChecking=no \
      -o UserKnownHostsFile=/dev/null herdsman@127.0.0.1 true
  }
  wait_for_setup_ssh() {
    local key=$1
    for _ in $(seq 1 60); do
      if check_ssh "$key" 2>/dev/null; then return; fi
      sleep 1
    done
    echo 'installer deployment SSH did not become ready' >&2
    return 1
  }
  check_keys() {
    local contents key1 key2
    contents="$(compose exec -T herdsman cat /home/herdsman/.ssh/authorized_keys)"
    key1="$(awk '{print $2}' "$tmp/installer-key1.pub")"
    key2="$(awk '{print $2}' "$tmp/installer-key2.pub")"
    [ "$(awk -v k="$key1" '$2 == k {n++} END {print n+0}' <<<"$contents")" = 1 ]
    [ "$(awk -v k="$key2" '$2 == k {n++} END {print n+0}' <<<"$contents")" = 1 ]
    [ "$(printf '%s\n' "$contents" | wc -l)" -eq 2 ]
  }

  # Finish key selection, then explicitly approve the first deployment.
  run_setup "$(cat "$tmp/installer-key1.pub")" $'\ny\n'
  wait_for_setup_ssh "$tmp/installer-key1"
  # Verify curl | bash cannot lose the rest of the script to a Compose probe.
  cat "$setup_script" | "${clean_env[@]}" bash >"$tmp/installer-piped.log"
  grep -q 'Herdsman is ready' "$tmp/installer-piped.log"
  grep -q 'Connect with:' "$tmp/installer-piped.log"
  before="$(compose ps -q herdsman)"
  test -n "$before"
  outgoing="$(compose exec -T herdsman sha256sum /home/herdsman/.ssh/id_ed25519 | awk '{print $1}')"
  test -n "$outgoing"
  run_setup "$(cat "$tmp/installer-key2.pub")" $'\n'
  # Repeat with the second key to verify idempotency as well as preservation.
  run_setup "$(cat "$tmp/installer-key2.pub")" $'\n'
  test "$(compose ps -q herdsman)" = "$before"
  check_keys
  check_ssh "$tmp/installer-key1"
  check_ssh "$tmp/installer-key2"
  before="$(compose ps -q herdsman)"
  compose up -d --force-recreate herdsman
  after="$(compose ps -q herdsman)"
  test -n "$before" && test -n "$after" && test "$before" != "$after"
  wait_for_setup_ssh "$tmp/installer-key2"
  check_ssh "$tmp/installer-key1"
  check_ssh "$tmp/installer-key2"
  check_keys
  test "$(compose exec -T herdsman sha256sum /home/herdsman/.ssh/id_ed25519 | awk '{print $1}')" = "$outgoing"
)

default_ids="$(
  docker run --rm --entrypoint /bin/sh "$image" \
    -c 'printf "%s:%s" "$(id -u herdsman)" "$(id -g herdsman)"'
)"

if docker run --rm \
  -e PUID=0 \
  "$image" >"$tmp/invalid-id.log" 2>&1; then
  echo "PUID=0 unexpectedly succeeded" >&2
  exit 1
fi
grep -q 'PUID must be a positive decimal integer' "$tmp/invalid-id.log"

expected_pi="$(node -p 'require("./package.json").piHerdsman.runtime.pi')"
expected_herdr="$(node -p 'require("./package.json").piHerdsman.runtime.herdr.version')"
# Exercise the image-owned updater offline with a deterministic complete-format release fixture.
update_fixture="$tmp/pi-update-fixture"
update_home="${name}-pi-update-home"
mkdir -p "$update_fixture/bin" "$update_fixture/pi/theme" "$update_fixture/pi/assets" \
  "$update_fixture/pi/export-html" "$update_fixture/pi/docs" "$update_fixture/pi/examples" \
  "$update_fixture/pi/native/linux-x64"
printf '%s\n' '{"name":"pi-fixture","version":"9.8.7"}' > "$update_fixture/pi/package.json"
printf '%s\n' '#!/bin/sh' 'test "${1:-}" != --version || { echo 9.8.7; exit; }' 'exit 0' > "$update_fixture/pi/pi"
printf fixture-theme > "$update_fixture/pi/theme/default.md"
printf fixture-asset > "$update_fixture/pi/assets/companion"
printf x64 > "$update_fixture/pi/assets/architecture"
printf wasm-fixture > "$update_fixture/pi/photon_rs_bg.wasm"
chmod 0755 "$update_fixture/pi/pi"
tar -czf "$update_fixture/pi-linux-x64.tar.gz" -C "$update_fixture" pi
printf arm64 > "$update_fixture/pi/assets/architecture"
tar -czf "$update_fixture/pi-linux-arm64.tar.gz" -C "$update_fixture" pi
printf x64 > "$update_fixture/pi/assets/architecture"
cp -R "$update_fixture/pi" "$update_fixture/wrong-pi"
printf '%s\n' '#!/bin/sh' 'test "${1:-}" != --version || { echo 1.0.0; exit; }' 'exit 0' > "$update_fixture/wrong-pi/pi"
chmod 0755 "$update_fixture/wrong-pi/pi"
tar -czf "$update_fixture/pi-linux-x64-wrong.tar.gz" -C "$update_fixture" wrong-pi
(cd "$update_fixture" && sha256sum pi-linux-x64.tar.gz pi-linux-arm64.tar.gz > SHA256SUMS)
(cd "$update_fixture" && sha256sum pi-linux-x64-wrong.tar.gz | sed 's/  pi-linux-x64-wrong.tar.gz/  pi-linux-x64.tar.gz/') > "$update_fixture/WRONG-SHA256SUMS"
printf '%064d  pi-linux-x64.tar.gz\n' 0 > "$update_fixture/BAD-SHA256SUMS"
cat > "$update_fixture/bin/curl" <<'SH'
#!/bin/sh
output=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) output=$2; shift 2 ;;
    *) url=$1; shift ;;
  esac
done
[ "${FAIL_DOWNLOAD:-}" != 1 ] || exit 22
case "$url" in
  */pi-linux-x64.tar.gz)
    case "$url" in
      */v$PI_BUNDLED_VERSION/pi-linux-x64.tar.gz) cp /fixture/pi-official-linux-x64.tar.gz "$output" ;;
      *) if [ "${WRONG_VERSION:-}" = 1 ]; then cp /fixture/pi-linux-x64-wrong.tar.gz "$output"; else cp /fixture/pi-linux-x64.tar.gz "$output"; fi ;;
    esac ;;
  */pi-linux-arm64.tar.gz) cp /fixture/pi-linux-arm64.tar.gz "$output" ;;
  */SHA256SUMS)
    case "$url" in
      */v$PI_BUNDLED_VERSION/SHA256SUMS) cp /fixture/OFFICIAL-SHA256SUMS "$output" ;;
      *) if [ "${BAD_CHECKSUM:-}" = 1 ]; then cp /fixture/BAD-SHA256SUMS "$output"
      elif [ "${WRONG_VERSION:-}" = 1 ]; then cp /fixture/WRONG-SHA256SUMS "$output"
      else cp /fixture/SHA256SUMS "$output"; fi ;;
    esac ;;
  *) exit 22 ;;
esac
SH
chmod 0755 "$update_fixture/bin/curl"
cat > "$update_fixture/bin/pi" <<'SH'
#!/bin/sh
if [ "${POST_VERIFY_FAIL:-}" = 1 ] && [ "${1:-}" = --version ]; then echo 0.0.0; exit 0; fi
exec /usr/local/bin/pi "$@"
SH
cat > "$update_fixture/bin/uname" <<'SH'
#!/bin/sh
if [ "${TEST_ARM:-}" = 1 ]; then echo aarch64; else exec /usr/bin/uname "$@"; fi
SH
cat > "$update_fixture/bin/mv" <<'SH'
#!/bin/sh
if [ "${INTERRUPT_ACTIVATION:-}" = 1 ] && [ "$1" = -Tf ] && [ ! -e "$HOME/.update-interrupted" ]; then
  : > "$HOME/.update-interrupted"
  /usr/bin/mv "$@"
  kill -TERM "$PPID"
  exit 0
fi
exec /usr/bin/mv "$@"
SH
chmod 0755 "$update_fixture/bin/pi" "$update_fixture/bin/uname" "$update_fixture/bin/mv"
docker run --rm --network none -v "$update_fixture:/fixture" --entrypoint /bin/sh "$image" \
  -c 'tar -czf /fixture/pi-official-linux-x64.tar.gz -C /opt pi'
(cd "$update_fixture" && sha256sum pi-official-linux-x64.tar.gz | sed 's/  pi-official-linux-x64.tar.gz/  pi-linux-x64.tar.gz/') > "$update_fixture/OFFICIAL-SHA256SUMS"
docker volume create "$update_home" >/dev/null
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -e PATH=/fixture/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -e PI_BUNDLED_VERSION="$expected_pi" \
  -v "$update_home:/home/herdsman" -v "$update_fixture:/fixture:ro" \
  --entrypoint /bin/sh "$image" -c '
    pi-container-update 9.8.7
    test "$(pi --version)" = 9.8.7
    first=$(readlink -f "$HOME/.local/share/pi-herdsman/pi/current")
    test -f "$first/assets/companion"
    test "$(cat "$first/assets/architecture")" = x64
    if BAD_CHECKSUM=1 pi-container-update 9.8.8; then exit 1; fi
    if WRONG_VERSION=1 pi-container-update 9.8.8; then exit 1; fi
    if FAIL_DOWNLOAD=1 pi-container-update 9.8.9; then exit 1; fi
    test "$(pi --version)" = 9.8.7
    current="$HOME/.local/share/pi-herdsman/pi/current"
    if POST_VERIFY_FAIL=1 pi-container-update 9.8.7; then exit 1; fi
    test "$(readlink -f "$current")" = "$first"
    if INTERRUPT_ACTIVATION=1 pi-container-update 9.8.7; then exit 1; fi
    rm -f "$HOME/.update-interrupted"
    test "$(pi --version)" = 9.8.7
    pi-container-update 9.8.7
    second=$(readlink -f "$current")
    test "$first" != "$second"
    test -f "$second/assets/companion"
    test "$(pi --version)" = 9.8.7
  '
# Test arm64 mapping independently with the fixture uname, and verify persistence on recreation.
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -e PATH=/fixture/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -e TEST_ARM=1 \
  -e PI_BUNDLED_VERSION="$expected_pi" \
  -v "$update_home:/home/herdsman" -v "$update_fixture:/fixture:ro" \
  --entrypoint /bin/sh "$image" -c 'pi-container-update 9.8.7; test -f "$HOME/.local/share/pi-herdsman/pi/current/assets/companion"; test "$(cat "$HOME/.local/share/pi-herdsman/pi/current/assets/architecture")" = arm64'
docker run --rm --network none --user root -v "$update_home:/home/herdsman" \
  --entrypoint /bin/sh "$image" -c 'test "$(/usr/local/bin/pi --version)" = "$1"; if /usr/local/bin/pi-container-update 9.8.7; then exit 1; fi' sh "$expected_pi"
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -v "$update_home:/home/herdsman" --entrypoint /bin/sh "$image" \
  -c 'test "$(pi --version)" = 9.8.7; test -f "$(readlink -f "$HOME/.local/share/pi-herdsman/pi/current")/assets/companion"'
# Malformed state fails explicitly; removing only the test symlink recovers bundled Pi.
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -v "$update_home:/home/herdsman" --entrypoint /bin/sh "$image" -c '
    root="$HOME/.local/share/pi-herdsman/pi"
    rm "$root/current"
    ln -s /tmp/not-a-release "$root/current"
    if pi --version 2>/tmp/pi-error; then exit 1; fi
    grep -q "invalid persistent release selection\\|selected persistent release is unusable" /tmp/pi-error
    rm "$root/current"
    test "$(pi --version)" = "$1"
  ' sh "$expected_pi"
# Repackage the image's complete bundled Pi distribution, install it persistently, and run the real CLI through the launcher.
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -e PATH=/fixture/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -e PI_BUNDLED_VERSION="$expected_pi" \
  -v "$update_home:/home/herdsman" -v "$update_fixture:/fixture:ro" \
  --entrypoint /bin/sh "$image" -c '
    pi-container-update "$PI_BUNDLED_VERSION"
    release=$(readlink -f "$HOME/.local/share/pi-herdsman/pi/current")
    test "$release" != /opt/pi
    test -f "$release/photon_rs_bg.wasm" && test -d "$release/export-html" && test -d "$release/native"
    test "$(pi --version)" = "$PI_BUNDLED_VERSION"
    pi --offline --help >/tmp/pi-persistent-help 2>&1
    if grep -q "Failed to load extension" /tmp/pi-persistent-help; then exit 1; fi
  '
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  -v "$update_home:/home/herdsman" --entrypoint /bin/sh "$image" -c '
    test "$(pi --version)" = "$1"
    pi --offline --help >/tmp/pi-recreated-help 2>&1
    test -f "$(readlink -f "$HOME/.local/share/pi-herdsman/pi/current")/photon_rs_bg.wasm"
  ' sh "$expected_pi"

start_offline() {
  volume="$1"
  ssh_volume="$2"
  container_image="${3:-$image}"
  docker run -d \
    --network none \
    --name "$name" \
    -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
    -e PI_CODING_AGENT_DIR="${4:-}" \
    -v "$volume:/home/herdsman" \
    -v "$ssh_volume:/var/lib/herdsman/ssh" \
    "$container_image" >/dev/null

  for _ in $(seq 1 60); do
    state="$(docker inspect -f '{{.State.Status}}' "$name")"
    if [ "$state" = exited ]; then
      docker logs "$name"
      echo "offline container startup failed" >&2
      return 1
    fi
    if [ "$state" = running ] && docker exec "$name" pgrep -x sshd >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  docker logs "$name"
  echo "offline container did not finish startup" >&2
  return 1
}

verify_optional_packages() {
  docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
    const { execFileSync } = require("node:child_process");
    const fs = require("node:fs");
    const path = require("node:path");
    const { createHash } = require("node:crypto");
    const { optionalPackages, validateOptionalPackage, validateSeedMetadata } =
      require("/opt/pi-herdsman-bundled-extensions.cjs");
    const agent = process.argv[1];
    const npm = path.join(agent, "npm");
    const settings = JSON.parse(fs.readFileSync(path.join(agent, "settings.json"), "utf8"));
    for (const spec of optionalPackages) {
      const { name, version } = spec;
      const source = "npm:" + name;
      const selections = settings.packages.filter((entry) => (typeof entry === "string" ? entry : entry?.source) === source);
      if (selections.length !== 1 || selections[0] !== source) throw new Error(source + " must be declared once as a plain source");
      const installed = path.join(npm, "node_modules", name);
      validateOptionalPackage(installed, spec);
      const bytes = fs.readFileSync(path.join("/opt/pi-herdsman-optional-seed", name + ".tgz"));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const tarball = path.join(agent, ".pi-herdsman-seeds", sha256 + ".tgz");
      if (!fs.lstatSync(tarball).isFile() || !fs.readFileSync(tarball).equals(bytes))
        throw new Error(name + " retained tarball differs from the image seed");
      validateSeedMetadata(npm, spec, tarball);
      if (process.argv[2] === "pristine") {
        const imageSeed = path.join("/opt/pi-herdsman-npm-seed/node_modules", name);
        execFileSync("diff", ["-qr", "--no-dereference", "--", imageSeed, installed], { stdio: "inherit" });
      }
      console.log(source + "@" + version);
    }
  ' "${2:-/home/herdsman/.pi/agent}" "${1:-}"
}

verify_no_optional_packages() {
  docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { optionalPackages } = require("/opt/pi-herdsman-bundled-extensions.cjs");
    const agent = process.argv[1];
    const settingsPath = path.join(agent, "settings.json");
    const packages = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")).packages ?? [] : [];
    for (const { name } of optionalPackages) {
      if (packages.some((entry) => (typeof entry === "string" ? entry : entry?.source) === "npm:" + name) ||
          fs.existsSync(path.join(agent, "npm/node_modules", name)))
        throw new Error(name + " was unexpectedly seeded in " + agent);
    }
  ' "${1:-/home/herdsman/.pi/agent}"
}

verify_seeded_package() {
  docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const agent = path.join(process.env.HOME, ".pi", "agent");
    const settings = JSON.parse(fs.readFileSync(path.join(agent, "settings.json"), "utf8"));
    const sources = settings.packages.map((entry) => typeof entry === "string" ? entry : entry?.source);
    const matches = sources.filter((source) => source === "npm:pi-herdsman");
    if (matches.length !== 1 || sources.includes("/opt/pi-herdsman")) throw new Error(`unexpected package sources: ${JSON.stringify(sources)}`);
    const npm = path.join(agent, "npm");
    const manifest = JSON.parse(fs.readFileSync(path.join(npm, "package.json"), "utf8"));
    const lock = JSON.parse(fs.readFileSync(path.join(npm, "package-lock.json"), "utf8"));
    const installed = JSON.parse(fs.readFileSync(path.join(npm, "node_modules/pi-herdsman/package.json"), "utf8"));
    const entry = lock.packages?.["node_modules/pi-herdsman"];
    if (manifest.dependencies["pi-herdsman"] !== "*" || entry?.version !== installed.version || !entry.resolved.startsWith("file:")) throw new Error("npm package metadata does not match the installed package");
    const tarball = path.resolve(npm, entry.resolved.slice(5));
    const integrity = `sha512-${require("node:crypto").createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;
    const sha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(tarball)).digest("hex");
    if (path.dirname(tarball) !== path.join(agent, ".pi-herdsman-seeds") || path.basename(tarball) !== `${sha256}.tgz` || integrity !== entry.integrity) throw new Error("npm lock retained tarball resolution or integrity is invalid");
    if (!fs.readFileSync(path.join(npm, "node_modules/pi-herdsman/dist/index.js")).equals(fs.readFileSync("/opt/pi-herdsman/dist/index.js"))) throw new Error("installed package differs from the image seed");
    require.resolve("proper-lockfile", { paths: [path.join(npm, "node_modules/pi-herdsman")] });
    console.log(`npm:pi-herdsman@${installed.version}`);
  '
}

seed_state() {
  docker exec "$name" node -e '
    const { execFileSync } = require("node:child_process");
    const path = require("node:path");
    const { optionalPackages } = require("/opt/pi-herdsman-bundled-extensions.cjs");
    const files = ["settings.json", "npm/package.json", "npm/package-lock.json"];
    for (const { name, file } of [{ name: "pi-herdsman", file: "dist/index.js" }, ...optionalPackages]) {
      files.push(path.join("npm/node_modules", name, "package.json"), path.join("npm/node_modules", name, file));
    }
    execFileSync("sha256sum", files.map((file) => path.join(process.argv[1], file)), { stdio: "inherit" });
  ' "${1:-/home/herdsman/.pi/agent}"
}

wait_after_restart() {
  for _ in $(seq 1 60); do
    state="$(docker inspect -f '{{.State.Status}}' "$name")"
    if [ "$state" = exited ]; then
      docker logs "$name"
      echo "container failed during restart" >&2
      return 1
    fi
    if [ "$state" = running ] && docker exec "$name" pgrep -x sshd >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  docker logs "$name"
  echo "container did not finish restart" >&2
  return 1
}

verify_companion_commands() {
  docker exec -i --user herdsman -e HOME=/home/herdsman "$name" node <<'NODE'
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "companion-probe-"));
const calls = path.join(bin, "gh-called");
fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\nprintf called >> "$SMOKE_GH_CALLS"\nexit 1\n', { mode: 0o700 });
const child = spawn("pi", ["--offline", "--mode", "rpc", "--no-session"], {
  env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, SMOKE_GH_CALLS: calls },
});
const id = "companion-commands";
let response;
let stderr = "";
const deadline = setTimeout(() => {
  console.error("Pi RPC command probe timed out");
  process.exitCode = 1;
  child.kill("SIGKILL");
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
}, 20_000);

function reportError(error) {
  console.error(error);
  process.exitCode = 1;
}
child.on("error", reportError);
child.stdin.on("error", reportError);
child.stderr.setEncoding("utf8").on("data", (chunk) => {
  stderr += chunk;
  process.stderr.write(chunk);
});
createInterface({ input: child.stdout }).on("line", (line) => {
  try {
    const message = JSON.parse(line);
    if (message.type !== "response" || message.id !== id || message.command !== "get_commands") return;
    response = message;
    child.stdin.end();
  } catch (error) {
    reportError(error);
    child.kill("SIGKILL");
  }
});
child.on("close", (code, signal) => {
  clearTimeout(deadline);
  const ghCalled = fs.existsSync(calls);
  fs.rmSync(bin, { recursive: true, force: true });
  const commands = response?.success && response.data?.commands;
  if (code !== 0 || stderr.includes("Failed to load extension") || !Array.isArray(commands) ||
      !["file", "bot"].every((name) => commands.some((item) => item.name === name && item.source === "extension"))) {
    reportError({ message: "Pi did not load the expected companion commands", code, signal, response });
  }
  if (ghCalled) reportError("Fresh Pi RPC session invoked gh without explicit bot activation");
  if (!process.exitCode) console.log("Pi registered /file and /bot without invoking gh");
});
child.stdin.write(JSON.stringify({ id, type: "get_commands" }) + "\n");
NODE
}

# A fresh home must seed and load entirely offline, then remain unchanged on restarts/recreation.
echo 'stage: offline seed, restart, and recreation'
start_offline "$offline_home" "$offline_ssh"
verify_seeded_package
verify_optional_packages pristine
client_key_sha="$(docker exec "$name" sha256sum /home/herdsman/.ssh/id_ed25519 | cut -d' ' -f1)"
client_public="$(docker exec "$name" awk '{print $2}' /home/herdsman/.ssh/id_ed25519.pub)"
test -n "$client_public"
test "$(docker exec "$name" stat -c %a /home/herdsman/.ssh/id_ed25519)" = 600
# Recover an absent public key without rotating the persistent private identity.
docker exec --user herdsman "$name" rm /home/herdsman/.ssh/id_ed25519.pub
initial_seed_state="$(seed_state)"
test "$(docker exec "$name" stat -c %u /home/herdsman/.pi/agent/settings.json)" = "$(docker exec "$name" id -u herdsman)"
test "$(docker exec "$name" stat -c %u /home/herdsman/.pi/agent/npm/package-lock.json)" = "$(docker exec "$name" id -u herdsman)"
verify_companion_commands
docker exec --user herdsman "$name" sh -c \
  'for package in pi-herdsman pi-file; do printf persistent-copy > "/home/herdsman/.pi/agent/npm/node_modules/$package/.smoke-preserve" || exit; done'
docker restart "$name" >/dev/null
wait_after_restart
verify_seeded_package
verify_optional_packages
test "$(docker exec "$name" sha256sum /home/herdsman/.ssh/id_ed25519 | cut -d' ' -f1)" = "$client_key_sha"
test "$(docker exec "$name" awk '{print $2}' /home/herdsman/.ssh/id_ed25519.pub)" = "$client_public"
test "$(seed_state)" = "$initial_seed_state"
docker exec --user herdsman "$name" sh -c \
  'for package in pi-herdsman pi-file; do test "$(cat "/home/herdsman/.pi/agent/npm/node_modules/$package/.smoke-preserve")" = persistent-copy || exit; done'
before_recreation="$(seed_state)"
docker rm -f "$name" >/dev/null
start_offline "$offline_home" "$offline_ssh"
verify_seeded_package
verify_optional_packages
test "$(docker exec "$name" sha256sum /home/herdsman/.ssh/id_ed25519 | cut -d' ' -f1)" = "$client_key_sha"
test "$(docker exec "$name" awk '{print $2}' /home/herdsman/.ssh/id_ed25519.pub)" = "$client_public"
test "$(seed_state)" = "$before_recreation"
docker exec --user herdsman "$name" sh -c \
  'for package in pi-herdsman pi-file; do test "$(cat "/home/herdsman/.pi/agent/npm/node_modules/$package/.smoke-preserve")" = persistent-copy || exit; done'
docker exec "$name" sh -c \
  'printf replacement-image-seed > /opt/pi-herdsman-npm-seed/node_modules/pi-herdsman/README.md; mkdir /tmp/replacement-package; tar -xzf /opt/pi-herdsman-seed.tgz -C /tmp/replacement-package; printf replacement >> /tmp/replacement-package/package/README.md; tar -czf /opt/pi-herdsman-seed.tgz -C /tmp/replacement-package package'
docker exec "$name" sh -ec '
  printf replacement-image-seed > /opt/pi-herdsman-npm-seed/node_modules/pi-file/.smoke-preserve
  mkdir /tmp/replacement-companion
  tar -xzf /opt/pi-herdsman-optional-seed/pi-file.tgz -C /tmp/replacement-companion
  printf replacement-image-seed > /tmp/replacement-companion/package/.smoke-preserve
  tar -czf /opt/pi-herdsman-optional-seed/pi-file.tgz -C /tmp/replacement-companion package
'
docker commit "$name" "$replacement_image" >/dev/null
docker rm -f "$name" >/dev/null
start_offline "$offline_home" "$offline_ssh" "$replacement_image"
verify_seeded_package
test "$(seed_state)" = "$before_recreation"
docker exec --user herdsman "$name" sh -c \
  'test "$(cat /opt/pi-herdsman-npm-seed/node_modules/pi-herdsman/README.md)" = replacement-image-seed && test "$(cat /home/herdsman/.pi/agent/npm/node_modules/pi-herdsman/.smoke-preserve)" = persistent-copy && ! grep -q replacement-image-seed /home/herdsman/.pi/agent/npm/node_modules/pi-herdsman/README.md'
docker exec --user herdsman "$name" sh -ec '
  test "$(cat /opt/pi-herdsman-npm-seed/node_modules/pi-file/.smoke-preserve)" = replacement-image-seed
  test "$(cat /home/herdsman/.pi/agent/npm/node_modules/pi-file/.smoke-preserve)" = persistent-copy
'
docker rm -f "$name" >/dev/null

# Explicit removal is persistent across restarts and recreation.
echo 'stage: optional package removal'
start_offline "$offline_home" "$offline_ssh"
docker exec --user herdsman -e HOME=/home/herdsman -e npm_config_offline=true "$name" node -e '
  const { execFileSync } = require("node:child_process");
  const { optionalPackages } = require("/opt/pi-herdsman-bundled-extensions.cjs");
  for (const { name } of optionalPackages) {
    execFileSync("pi", ["remove", "npm:" + name, "--no-approve"], { stdio: "inherit" });
  }
'
verify_no_optional_packages
docker restart "$name" >/dev/null
wait_after_restart
verify_no_optional_packages
verify_seeded_package
docker rm -f "$name" >/dev/null
start_offline "$offline_home" "$offline_ssh"
verify_no_optional_packages
verify_seeded_package
docker rm -f "$name" >/dev/null

# Startup honors the configured Pi agent directory, including on restart.
echo 'stage: custom agent directory'
custom_agent=/home/herdsman/custom-agent
docker volume rm "$damaged_home" "$damaged_ssh" >/dev/null 2>&1 || true
start_offline "$damaged_home" "$damaged_ssh" "$image" "$custom_agent"
verify_optional_packages pristine "$custom_agent"
verify_no_optional_packages
custom_seed_state="$(seed_state "$custom_agent")"
docker exec --user herdsman "$name" sh -ec '
  grep -q npm:pi-herdsman "$1/settings.json"
  test ! -e /home/herdsman/.pi/agent/npm/node_modules/pi-herdsman
' sh "$custom_agent"
docker restart "$name" >/dev/null
wait_after_restart
verify_no_optional_packages
test "$(seed_state "$custom_agent")" = "$custom_seed_state"
docker rm -f "$name" >/dev/null
docker volume rm "$damaged_home" "$damaged_ssh" >/dev/null

# A corrupt optional artifact must not publish a fresh settings file or npm tree.
echo 'stage: malformed optional seed'
docker run -d --network none --name "$name" --entrypoint /bin/sh \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$interrupted_home:/home/herdsman" -v "$interrupted_ssh:/var/lib/herdsman/ssh" "$image" -ec '
    printf malformed > /opt/pi-herdsman-optional-seed/pi-file.tgz
    exec /usr/local/bin/container-entrypoint
  ' >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
docker logs "$name" >"$tmp/malformed-optional.log" 2>&1
grep -q 'pi-file image tarball does not match the npm seed lockfile' "$tmp/malformed-optional.log"
docker rm "$name" >/dev/null
docker run --rm --network none --entrypoint /bin/sh \
  -v "$interrupted_home:/home/herdsman:ro" "$image" -ec '
    agent=/home/herdsman/.pi/agent
    test -s "$agent/.pi-herdsman-seed-attempt.json"
    test ! -e "$agent/settings.json"
    test ! -e "$agent/npm"
  '

# Failed and interrupted npm operations leave the original managed root untouched.
echo 'stage: failed and interrupted npm operations'
for mode in failure interrupt; do
  docker volume rm "$interrupted_home" "$interrupted_ssh" >/dev/null 2>&1 || true
  docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
    --entrypoint /bin/sh -v "$interrupted_home:/home/herdsman" -v "$interrupt_fixture:/fixture:ro" "$image" -c '
      mkdir -p ~/.pi/agent ~/fake-bin
      cp /fixture/interrupt-npm ~/fake-bin/npm; chmod 0755 ~/fake-bin/npm
      printf "%s\n" "{\"packages\":[\"/opt/pi-herdsman\"]}" > ~/.pi/agent/settings.json
    '
  docker run -d --network none --name "$name" \
    -e SEED_TEST_MODE="$mode" \
    -e PATH="/home/herdsman/fake-bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
    -v "$interrupted_home:/home/herdsman" -v "$interrupted_ssh:/var/lib/herdsman/ssh" "$image" >/dev/null
  for _ in $(seq 1 30); do
    [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
    sleep 1
  done
  test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
  if [ "$mode" = failure ]; then docker logs "$name" 2>&1 | grep -F 'offline npm seed install failed with code 42' >/dev/null; fi
  docker rm "$name" >/dev/null
  # A package subsequently created while the marker is stale is never deleted.
  docker run --rm --network none --user herdsman -e HOME=/home/herdsman --entrypoint /bin/sh \
    -v "$interrupted_home:/home/herdsman" "$image" -c '
      test -s ~/.pi/agent/.pi-herdsman-seed-attempt.json
      mkdir -p ~/.pi/agent/npm/node_modules/pi-herdsman
      printf later > ~/.pi/agent/npm/node_modules/pi-herdsman/package.json
    '
  docker run -d --network none --name "$name" -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
    -v "$interrupted_home:/home/herdsman" -v "$interrupted_ssh:/var/lib/herdsman/ssh" "$image" >/dev/null
  for _ in $(seq 1 30); do
    [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
    sleep 1
  done
  test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
  docker logs "$name" 2>&1 | grep -F 'unfinished npm seed' >/dev/null
  docker rm "$name" >/dev/null
  docker run --rm --network none --entrypoint /bin/sh -v "$interrupted_home:/home/herdsman:ro" "$image" -c '
    test "$(cat /home/herdsman/.pi/agent/npm/node_modules/pi-herdsman/package.json)" = later
    grep -q /opt/pi-herdsman /home/herdsman/.pi/agent/settings.json
  '
done

# An established home retains its filtered selections and installed packages byte for byte.
echo 'stage: existing filtered package selection preservation'
docker run --rm --network none --user herdsman -e HOME=/home/herdsman --entrypoint /bin/sh \
  -v "$filtered_home:/home/herdsman" "$image" -ec '
    mkdir -p ~/.pi/agent
    cp -R /opt/pi-herdsman-npm-seed/. ~/.pi/agent/npm/
    node <<"NODE" > ~/.pi/agent/settings.json
const { optionalPackages } = require("/opt/pi-herdsman-bundled-extensions.cjs");
const packages = [{ source: "npm:pi-herdsman" }, ...optionalPackages.map(({ name, extension }) => ({
  source: "npm:" + name, extensions: [extension], skills: [],
}))];
console.log(JSON.stringify({ packages, marker: "preserve-filtered-selections" }));
NODE
    cp ~/.pi/agent/settings.json ~/filtered-settings.before
  '
start_offline "$filtered_home" "$filtered_ssh"
docker exec --user herdsman -e HOME=/home/herdsman "$name" sh -ec '
  cmp ~/filtered-settings.before ~/.pi/agent/settings.json
  diff -qr /opt/pi-herdsman-npm-seed ~/.pi/agent/npm
'
docker rm -f "$name" >/dev/null

# Migrate an object-form legacy declaration while preserving settings and another npm version.
echo 'stage: migration'
docker run --rm --network none \
  --user herdsman -e HOME=/home/herdsman \
  --entrypoint /bin/sh \
  -v "$migration_home:/home/herdsman" \
  "$image" -c '
    mkdir -p ~/.pi/agent/extensions ~/fixture-package
    printf "%s\n" "{\"name\":\"unrelated-fixture\",\"version\":\"2.3.4\",\"main\":\"index.js\",\"dependencies\":{\"proper-lockfile\":\"4.1.2\"}}" > ~/fixture-package/package.json
    printf "%s\n" "module.exports = \"preserved\";" > ~/fixture-package/index.js
    cp -R /opt/pi-herdsman-npm-cache ~/fixture-cache
    npm install --prefix ~/.pi/agent/npm --cache ~/fixture-cache --offline --no-audit --no-fund ~/fixture-package >/dev/null
    printf "%s\n" "{\"marker\":\"keep-this-setting\",\"extensions\":[\"./extensions/user.ts\"],\"packages\":[{\"source\":\"/opt/pi-herdsman\",\"extensions\":[\"./dist/index.js\"],\"skills\":[]},{\"source\":\"npm:unrelated-fixture\",\"extensions\":[],\"prompts\":[\"prompts/custom.md\"]}]}" > ~/.pi/agent/settings.json
    printf preserved-credential > ~/.pi/credential-sentinel
  '
start_offline "$migration_home" "$migration_ssh"
verify_seeded_package
verify_no_optional_packages
docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
  const fs=require("node:fs"); const path=require("node:path"); const home=process.env.HOME; const settings=JSON.parse(fs.readFileSync(path.join(home,".pi/agent/settings.json"),"utf8")); const packages=settings.packages;
  if(settings.marker!=="keep-this-setting" || JSON.stringify(settings.extensions)!==JSON.stringify(["./extensions/user.ts"])) throw Error("unrelated settings were not preserved");
  if(packages.length!==2 || JSON.stringify(packages[0])!==JSON.stringify({source:"npm:pi-herdsman",extensions:["./dist/index.js"],skills:[]}) || JSON.stringify(packages[1])!==JSON.stringify({source:"npm:unrelated-fixture",extensions:[],prompts:["prompts/custom.md"]})) throw Error("object-form package entries were not preserved");
  const root=path.join(home,".pi/agent/npm"); const fixture=JSON.parse(fs.readFileSync(path.join(root,"node_modules/unrelated-fixture/package.json"),"utf8")); const lock=JSON.parse(fs.readFileSync(path.join(root,"package-lock.json"),"utf8")); const link=lock.packages["node_modules/unrelated-fixture"];
  if(fixture.version!=="2.3.4" || !link.link || lock.packages[link.resolved].version!==fixture.version || lock.packages["node_modules/proper-lockfile"]?.version!=="4.1.2") throw Error("existing npm package or dependency changed");
  if(fs.readFileSync(path.join(home,".pi/credential-sentinel"),"utf8")!=="preserved-credential") throw Error("unrelated home state changed");
'
docker rm -f "$name" >/dev/null

# If both sources exist, remove only the legacy entry and keep the selected npm copy untouched.
echo 'stage: existing npm selection'
start_offline "$offline_home" "$offline_ssh"
docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
  const fs=require("node:fs"); const file=process.env.HOME+"/.pi/agent/settings.json"; const settings=JSON.parse(fs.readFileSync(file,"utf8")); settings.packages=[{source:"npm:pi-herdsman",extensions:["./dist/index.js"]},"/opt/pi-herdsman",{source:"npm:unrelated-fixture",extensions:[]}]; settings.userSetting="preserve"; fs.writeFileSync(file,JSON.stringify(settings,null,2)+"\n");
'
docker rm -f "$name" >/dev/null
start_offline "$offline_home" "$offline_ssh"
docker exec --user herdsman -e HOME=/home/herdsman "$name" node -e '
  const fs=require("node:fs"); const path=require("node:path"); const home=process.env.HOME; const settings=JSON.parse(fs.readFileSync(path.join(home,".pi/agent/settings.json"),"utf8"));
  if(settings.packages.length!==2 || settings.packages[0].source!=="npm:pi-herdsman" || JSON.stringify(settings.packages[0].extensions)!==JSON.stringify(["./dist/index.js"]) || settings.packages.some((entry)=>entry==="/opt/pi-herdsman") || settings.userSetting!=="preserve") throw Error("legacy migration did not retain existing npm selection/settings");
  if(fs.readFileSync(path.join(home,".pi/agent/npm/node_modules/pi-herdsman/.smoke-preserve"),"utf8")!=="persistent-copy") throw Error("existing npm package copy was overwritten");
'
docker rm -f "$name" >/dev/null

# A configured but damaged npm copy must fail closed rather than restoring the image seed.
echo 'stage: damaged package'
docker run --rm --network none \
  --user herdsman -e HOME=/home/herdsman \
  --entrypoint /bin/sh \
  -v "$damaged_home:/home/herdsman" \
  "$image" -c '
    mkdir -p ~/.pi/agent/npm
    cp -R /opt/pi-herdsman-npm-seed/. ~/.pi/agent/npm/
    rm ~/.pi/agent/npm/node_modules/pi-herdsman/dist/index.js
    printf "%s\n" "{\"packages\":[\"npm:pi-herdsman\"]}" > ~/.pi/agent/settings.json
  '
docker run -d --network none --name "$name" \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$damaged_home:/home/herdsman" \
  -v "$damaged_ssh:/var/lib/herdsman/ssh" \
  "$image" > /dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
docker logs "$name" 2>&1 | grep -F 'npm:pi-herdsman installation is invalid: missing dist/index.js' >/dev/null
docker rm "$name" >/dev/null
docker run --rm --network none --entrypoint /bin/sh \
  -v "$damaged_home:/home/herdsman:ro" "$image" \
  -c 'test ! -e /home/herdsman/.pi/agent/npm/node_modules/pi-herdsman/dist/index.js'

# Symlinked selected packages or required paths must not escape the managed tree.
echo 'stage: symlink containment'
for target in package index dist bridge manifest npm node_modules; do
  docker volume rm "$damaged_home" "$damaged_ssh" >/dev/null 2>&1 || true
  docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
    --entrypoint /bin/sh -v "$damaged_home:/home/herdsman" "$image" -c '
      mkdir -p ~/.pi/agent/npm
      cp -R /opt/pi-herdsman-npm-seed/. ~/.pi/agent/npm/
      printf "%s\n" "{\"packages\":[\"npm:pi-herdsman\"]}" > ~/.pi/agent/settings.json
      root="$HOME/.pi/agent/npm"; pkg="$root/node_modules/pi-herdsman"
      case "$1" in
        package) path="$pkg" ;;
        index) path="$pkg/dist/index.js" ;;
        dist) path="$pkg/dist" ;;
        bridge) path="$pkg/dist/peer-bridge.js" ;;
        manifest) path="$pkg/package.json" ;;
        npm) path="$root" ;;
        node_modules) path="$root/node_modules" ;;
      esac
      mv "$path" "$HOME/outside"
      ln -s "$HOME/outside" "$path"
    ' sh "$target"
  docker run -d --network none --name "$name" \
    -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
    -v "$damaged_home:/home/herdsman" -v "$damaged_ssh:/var/lib/herdsman/ssh" "$image" >/dev/null
  for _ in $(seq 1 30); do
    [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
    sleep 1
  done
  test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
  docker logs "$name" 2>&1 | grep -F 'npm:pi-herdsman installation is invalid:' >/dev/null
  docker rm "$name" >/dev/null
  docker run --rm --network none --entrypoint /bin/sh \
    -v "$damaged_home:/home/herdsman:ro" "$image" -c 'test -e /home/herdsman/outside'
done

# Even a valid selected package with migrated settings cannot prove marker ownership.
echo 'stage: stale marker'
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  --entrypoint /bin/sh -v "$offline_home:/home/herdsman" "$image" -c '
    printf "completed-looking marker\n" > ~/.pi/agent/.pi-herdsman-seed-attempt.json
  '
docker run -d --network none --name "$name" -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$offline_home:/home/herdsman" -v "$offline_ssh:/var/lib/herdsman/ssh" "$image" >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
docker logs "$name" 2>&1 | grep -F 'unfinished npm seed' >/dev/null
docker rm "$name" >/dev/null
docker run --rm --network none --user herdsman -e HOME=/home/herdsman \
  --entrypoint /bin/sh -v "$offline_home:/home/herdsman" "$image" -c '
    test "$(cat ~/.pi/agent/.pi-herdsman-seed-attempt.json)" = "completed-looking marker"
    test "$(cat ~/.pi/agent/npm/node_modules/pi-herdsman/.smoke-preserve)" = persistent-copy
    rm ~/.pi/agent/.pi-herdsman-seed-attempt.json
  '

start() {
  docker run -d \
    --name "$name" \
    -p 127.0.0.1::22 \
    -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
    -v "$home:/home/herdsman" \
    -v "$ssh_state:/var/lib/herdsman/ssh" \
    "$image" >/dev/null

  pin_host
  wait_for_ssh
}

pin_host() {
  wait_after_restart
  docker exec "$name" ssh-keygen -y -f /var/lib/herdsman/ssh/ssh_host_ed25519_key |
    awk '{print "127.0.0.1", $0}' > "$tmp/known_hosts"
}

wait_for_ssh() {
  for _ in $(seq 1 60); do
    port="$(docker port "$name" 22/tcp | sed 's/.*://')"
    if [ -n "$port" ] && remote true 2>/dev/null; then
      return
    fi
    sleep 1
  done
  docker logs "$name"
  echo "SSH did not become ready" >&2
  return 1
}

remote() {
  ssh -F /dev/null -i "$tmp/id" -p "$port" \
    -o BatchMode=yes -o ConnectTimeout=3 -o IdentitiesOnly=yes -o IdentityAgent=none \
    -o StrictHostKeyChecking=yes -o HostKeyAlias=127.0.0.1 -o GlobalKnownHostsFile=/dev/null \
    -o UserKnownHostsFile="$tmp/known_hosts" herdsman@127.0.0.1 "$@"
}

verify_runtime() {
  remote "set -e; echo 'stage: runtime Pi'; test \"\$(pi --version)\" = '$expected_pi'; \
    test \"\$(readlink -f \"\$(command -v pi)\")\" = /usr/local/bin/pi; \
    test \"\$PI_SELF_UPDATE_COMMAND\" = \"/usr/local/bin/pi-container-update {version}\"; \
    npm_root=\"\$(npm root -g)\"; mkdir -p \"\$npm_root\"; \
    npm_global=\"\$(npm list -g --depth=0 2>/dev/null)\"; \
    if printf '%s\n' \"\$npm_global\" | grep -q '@earendil-works/pi-coding-agent'; then exit 1; fi; \
    echo 'stage: runtime npm'; test \"\$(npm config get update-notifier)\" = false; \
    echo 'stage: runtime Node'; command -v node >/dev/null; node --version | grep -q '^v26\\.'; \
    echo 'stage: runtime Herdr'; command -v herdr >/dev/null; test \"\$(herdr --version | awk '{ print \$NF }')\" = '$expected_herdr'; \
    command -v mise >/dev/null; mise --version >/dev/null; \
    command -v rg >/dev/null; command -v fd >/dev/null; \
    command -v jq >/dev/null; command -v gh >/dev/null; \
    command -v python3 >/dev/null; command -v git >/dev/null; \
    echo 'stage: runtime environment'; test -r /AGENTS.md; \
    grep -q '^# Pi Herdsman container environment$' /AGENTS.md; \
    node -e 'const s=JSON.parse(require(\"fs\").readFileSync(process.env.HOME+\"/.pi/agent/settings.json\"));if(!s.packages.some(p=>p===\"npm:pi-herdsman\"||p?.source===\"npm:pi-herdsman\")||s.packages.some(p=>p===\"/opt/pi-herdsman\"||p?.source===\"/opt/pi-herdsman\"))process.exit(1)'; \
    test -f ~/.pi/agent/extensions/herdr-agent-state.ts; \
    test -f /opt/pi/photon_rs_bg.wasm && test -d /opt/pi/export-html && test -d /opt/pi/native; \
    echo 'stage: runtime offline Pi'; pi --offline --help >/tmp/pi-help 2>&1; \
    echo 'stage: runtime extension load check'; \
    if grep -q 'Failed to load extension' /tmp/pi-help; then exit 1; fi"
}

# Exercise a local selection over SSH in its own persistent home.
echo 'stage: local package selection over SSH'
saved_home="$home"
saved_ssh_state="$ssh_state"
home="${name}-local-home"
ssh_state="${name}-local-ssh"
start
verify_seeded_package
remote 'set -e
  cp -R ~/.pi/agent/npm ~/npm-smoke-backup
  mkdir -p ~/local-herdsman
  cp -R /opt/pi-herdsman/. ~/local-herdsman/
  cp -R /opt/pi-herdsman-npm-seed/node_modules ~/local-herdsman/
  pi remove npm:pi-herdsman
  cd ~/local-herdsman
  pi install .
  node -e '\''
    const fs = require("node:fs");
    const path = require("node:path");
    const agent = path.join(process.env.HOME, ".pi/agent");
    const file = path.join(agent, "settings.json");
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    let matches = 0;
    settings.packages = settings.packages.map(entry => {
      const source = typeof entry === "string" ? entry : entry?.source;
      if (typeof source !== "string" || path.resolve(agent, source) !== process.cwd()) return entry;
      matches++;
      return {
        ...(typeof entry === "object" ? entry : {}),
        source,
        extensions: ["+dist/index.js"],
        skills: ["+skills/agent-definitions/SKILL.md"],
      };
    });
    if (matches !== 1) throw Error("expected exactly one installed local package entry");
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  '\''
  pi list | grep -F local-herdsman'
verify_local_selection() {
  remote 'node -e '\''const fs=require("fs"),path=require("path"); const a=path.join(process.env.HOME,".pi/agent"); const s=JSON.parse(fs.readFileSync(path.join(a,"settings.json"))); const p=s.packages.map(x=>typeof x==="string"?x:x?.source); if(p.some(x=>/^npm:pi-herdsman(@|$)/.test(x)) || p.filter(x=>typeof x==="string" && path.resolve(a,x)===path.join(process.env.HOME,"local-herdsman")).length!==1) process.exit(1)'\'''
  remote 'pi list' | grep -F local-herdsman
}
verify_probe() {
  remote 'timeout 30 pi-herdsman-peer probe' | node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      if (!Array.isArray(JSON.parse(input).peers)) process.exit(1);
    });
  '
}
verify_local_selection
verify_probe
docker restart "$name" >/dev/null
wait_after_restart
wait_for_ssh
verify_local_selection
verify_probe
# Conflicting selections must leave SSH available and preserve settings for manual recovery.
remote 'node -e '\''const fs=require("fs");const p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p));s.packages.push("npm:pi-herdsman");fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n")'\'''
docker restart "$name" >/dev/null
wait_after_restart
wait_for_ssh
# Drain the logs so an early match cannot make Docker fail with SIGPIPE under pipefail.
docker logs "$name" 2>&1 | grep -F 'Pi Herdsman package selection is ambiguous; SSH recovery remains available' >/dev/null
remote 'node -e '\''const fs=require("fs");const p=process.env.HOME+"/.pi/agent/settings.json";const s=JSON.parse(fs.readFileSync(p));if(!s.packages.includes("npm:pi-herdsman"))throw Error("conflict was modified");s.packages=s.packages.filter(e=>(typeof e==="string"?e:e?.source)!=="npm:pi-herdsman");fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n")'\'''
docker restart "$name" >/dev/null
wait_after_restart
wait_for_ssh
verify_local_selection
verify_probe
# Restore the original seeded npm tree and declaration without a network install.
remote 'set -e
  pi remove ~/local-herdsman
  rm -rf ~/.pi/agent/npm
  mv ~/npm-smoke-backup ~/.pi/agent/npm
  node -e '\''const fs=require("fs"); const p=process.env.HOME+"/.pi/agent/settings.json"; const s=JSON.parse(fs.readFileSync(p)); s.packages.push("npm:pi-herdsman"); fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n")'\'''
verify_seeded_package
verify_probe

# Build with the production Dockerfile's cached npm ci, Node, Rust and locked crates.
# Only this disposable stage includes the source diagnostics and the remote driver.
echo 'stage: native checkout build'
native_start=$SECONDS
{
  cat Dockerfile
  cat <<'DOCKER'

FROM observer AS native-smoke
COPY --from=package /usr/local/bin/node /usr/local/bin/node
COPY --from=package /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
COPY --from=package /build/pi-herdsman/ ./
COPY scripts/*.mjs scripts/*.ts ./scripts/
RUN sed -i '2i import { writeFileSync as smokeWrite, realpathSync as smokeReal } from "node:fs"; smokeWrite("/tmp/loaded-" + smokeReal(new URL(import.meta.url)).split("/").pop(), smokeReal(new URL(import.meta.url)));' extension/index.ts bin/peer-bridge.ts \
 && timeout 300 npm run build \
 && test -L dist/index.js && test -L dist/peer-bridge.js
DOCKER
} | docker build --platform linux/amd64 -t "$name-native" -f - .
docker run --rm --network none "$name-native" tar --exclude=.core-build/cargo-target -cf - . |
  remote 'mkdir native-a && tar -xf - -C native-a && cp -a native-a native-b'
echo "stage: native checkout build and transfer took $((SECONDS-native_start))s"

restart_selection() {
  docker restart "$name" >/dev/null
  wait_after_restart
  wait_for_ssh
}
verify_identity() {
  remote 'set -e; rm -f /tmp/loaded-{index,peer-bridge}.js; timeout 60 pi --offline --help >/tmp/pi-help 2>&1; ! grep -F "Failed to load extension" /tmp/pi-help'
  verify_probe
  remote "bash -se -- $1" <<'SH'
for file in index.js peer-bridge.js; do
  test "$(cat /tmp/loaded-$file)" = "$(realpath "$HOME/$1/dist/$file")"
done
test "$(cat ~/.pi/agent/sessions/sentinel)" = preserved
SH
  verify_optional_packages
}
remote 'set -e; echo preserved > ~/.pi/agent/sessions/sentinel; timeout 90 pi remove npm:pi-herdsman'
for checkout in native-a native-b; do
  echo "stage: select $checkout"
  remote "cd ~/$checkout && timeout 90 pi install ."
  remote "node - $checkout" <<'NODE'
const fs = require('node:fs'), path = require('node:path');
const agent = path.join(process.env.HOME, '.pi/agent');
const file = path.join(agent, 'settings.json');
const settings = JSON.parse(fs.readFileSync(file));
const selected = settings.packages.filter(p => path.resolve(agent, p.source ?? p) === path.join(process.env.HOME, process.argv[2]));
if (selected.length !== 1 || settings.packages.some(p => /^npm:pi-herdsman(@|$)/.test(p.source ?? p))) throw Error('unexpected selection');
settings.packages[settings.packages.indexOf(selected[0])] = {source: selected[0].source ?? selected[0], extensions: ['+dist/index.js'], skills: ['+skills/agent-definitions/SKILL.md']};
if (process.argv[2] === 'native-a') settings.userSetting = 'preserve';
else if (settings.userSetting !== 'preserve') throw Error('lost user setting');
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
NODE
  snapshot=$(remote 'sha256sum ~/.pi/agent/settings.json')
  restart_selection
  test "$(remote 'sha256sum ~/.pi/agent/settings.json')" = "$snapshot"
  verify_identity "$checkout"
  if [[ $checkout == native-a ]]; then
    echo 'stage: native plain Pi Core admission over SSH'
    remote 'mkdir -m 700 /tmp/core-smoke && umask 077 && cat > /tmp/core-smoke/id' < "$tmp/id"
    remote 'cat > /tmp/core-smoke/known_hosts' < "$tmp/known_hosts"
    remote 'timeout -k 10 180 node ~/native-a/scripts/container-core-remote-smoke.mjs /opt/pi/pi restart'
  else
    # Break the index target, then hide only the manifest (keep skills and dist).
    target=$(remote 'realpath ~/native-b/dist/index.js')
    for leaf in "$target" package.json; do
      echo "stage: SSH repair of missing $leaf"
      remote "cd ~/native-b && mv '$leaf' /tmp/checkout-leaf"
      restart_selection
      test "$(remote 'sha256sum ~/.pi/agent/settings.json')" = "$snapshot"
      remote 'set -e; test ! -e ~/.pi/agent/npm/node_modules/pi-herdsman
        status=0; timeout 30 pi-herdsman-peer probe || status=$?
        test "$status" = 1'
      remote "cd ~/native-b && mv /tmp/checkout-leaf '$leaf'"
      verify_identity "$checkout"
    done
  fi
  remote "timeout 90 pi remove ~/$checkout"
done

# Give real pi install a loopback npm registry for this exact revision, even
# when it isn't published. Bundle dependencies from the image to stay offline.
echo 'stage: return to npm over SSH'
remote 'timeout 120 bash -se' <<'SH'
cp -R /opt/pi-herdsman ~/registry
cd ~/registry
cp -R /opt/pi-herdsman-npm-seed/node_modules .
npm pkg set 'bundleDependencies[0]=proper-lockfile'
sed -i '2i import { writeFileSync as smokeWrite, realpathSync as smokeReal } from "node:fs"; smokeWrite("/tmp/loaded-" + smokeReal(new URL(import.meta.url)).split("/").pop(), smokeReal(new URL(import.meta.url)));' dist/index.js dist/peer-bridge.js
npm pack --offline --ignore-scripts --silent
cd ~
node <<'NODE'
const {createServer} = require('node:http');
const {spawn} = require('node:child_process');
const pkg = require('./registry/package.json');
const tarball = require('node:fs').readFileSync('./registry/pi-herdsman-' + pkg.version + '.tgz');
const server = createServer((req, res) => {
  if (req.url === '/seed.tgz') return res.end(tarball);
  if (req.url !== '/pi-herdsman') return res.writeHead(404).end();
  res.end(JSON.stringify({name: pkg.name, 'dist-tags': {latest: pkg.version}, versions: {[pkg.version]: pkg}}));
}).listen(0, '127.0.0.1', () => {
  const registry = 'http://127.0.0.1:' + server.address().port;
  pkg.dist = {tarball: registry + '/seed.tgz'};
  spawn('pi', ['install', 'npm:pi-herdsman'], {
    env: {...process.env, npm_config_registry: registry, npm_config_fetch_retries: '0'}, stdio: 'inherit',
  }).on('exit', code => { process.exitCode = code ?? 1; server.close(); });
});
NODE
SH
restart_selection
remote "jq -e '.userSetting == \"preserve\" and (.packages | map(.source? // .) | index(\"npm:pi-herdsman\") != null)' ~/.pi/agent/settings.json"
verify_identity .pi/agent/npm/node_modules/pi-herdsman
echo "stage: native checkout tests including build took $((SECONDS-native_start))s"
docker rm -f "$name" >/dev/null
docker volume rm "$home" "$ssh_state" >/dev/null
home="$saved_home"
ssh_state="$saved_ssh_state"

# Probe the migrated object-form selection through the same SSH boundary.
echo 'stage: migrated package selection over SSH'
home="$migration_home"
ssh_state="$migration_ssh"
start
verify_probe
docker rm -f "$name" >/dev/null
home="$saved_home"
ssh_state="$saved_ssh_state"

echo 'stage: SSH and runtime checks'
docker run -d \
  --name "$name" \
  -v "$home:/home/herdsman" \
  -v "$ssh_state:/var/lib/herdsman/ssh" \
  "$image" >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.ExitCode}}' "$name")" -ne 0
docker logs "$name" 2>&1 | grep -F 'SSH_AUTHORIZED_KEYS is required on first start' >/dev/null
docker rm "$name" >/dev/null

if [ "$(uname -s)" = Darwin ]; then
  # Docker Desktop translates host bind-mount IDs; use a Linux volume for numeric ownership checks.
  docker volume create "$custom_volume" >/dev/null
  custom_home="$custom_volume"
else
  custom_home="$tmp/custom-home"
  mkdir "$custom_home"
fi
docker run --rm \
  --entrypoint /bin/sh \
  -v "$custom_home:/mnt" \
  "$image" \
  -c "chown 12345:23456 /mnt
      chmod 0775 /mnt
      : > /mnt/preserved-owner
      chown $default_ids /mnt/preserved-owner"

if docker run --rm \
  -e PUID=12345 \
  -e PGID=23456 \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$custom_home:/home/herdsman" \
  "$image" >"$tmp/unsafe-home.log" 2>&1; then
  echo "group-writable home unexpectedly succeeded" >&2
  exit 1
fi
grep -Fq \
  '/home/herdsman must be owned by root or UID 12345 and not writable by group or others for SSH public-key authentication (found UID 12345, mode 775)' \
  "$tmp/unsafe-home.log"

docker run --rm \
  --entrypoint chmod \
  -v "$custom_home:/mnt" \
  "$image" \
  go-w /mnt

docker run -d \
  --name "$name" \
  -p 127.0.0.1::22 \
  -e PUID=12345 \
  -e PGID=23456 \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$custom_home:/home/herdsman" \
  "$image" >/dev/null
pin_host
port="$(docker port "$name" 22/tcp | sed 's/.*://')"
for _ in $(seq 1 30); do
  if remote true >/dev/null 2>&1; then
    break
  fi

  if [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ]; then
    docker logs "$name"
    echo "custom UID/GID container exited during startup" >&2
    exit 1
  fi

  sleep 1
done
remote true
test "$(docker exec "$name" id -u herdsman)" = 12345
test "$(docker exec "$name" id -g herdsman)" = 23456
docker exec "$name" \
  runuser -u herdsman -- \
  touch /home/herdsman/custom-owner
test "$(docker run --rm --entrypoint stat -v "$custom_home:/mnt:ro" "$image" -c '%u:%g' /mnt/custom-owner)" = '12345:23456'
test "$(docker run --rm --entrypoint stat -v "$custom_home:/mnt:ro" "$image" -c '%u:%g' /mnt/preserved-owner)" = "$default_ids"
docker rm -f "$name" >/dev/null

start
verify_runtime
docker exec "$name" sh -c 'test "$PI_SELF_UPDATE_COMMAND" = "/usr/local/bin/pi-container-update {version}"'
docker exec --user herdsman "$name" sh -c 'test "$(npm config get update-notifier)" = false'
remote 'sh -se' <<'EOF'
for cmd in gh rg fd fzf jq git-lfs; do
  test "$(command -v "$cmd")" = "/usr/local/bin/$cmd"
  "$cmd" --version
done
mkdir -p "$HOME/.local/bin"
test ! -e "$HOME/.local/bin/gh"
trap 'rm -f "$HOME/.local/bin/gh"' EXIT
printf '%s\n' '#!/bin/sh' 'printf user-gh' > "$HOME/.local/bin/gh"
chmod +x "$HOME/.local/bin/gh"
hash -r
test "$(command -v gh)" = "$HOME/.local/bin/gh"
test "$(gh)" = user-gh
EOF

printf '%s\n' \
  '#!/bin/sh' \
  'printf "%s:%s:%s\n" "$(id -un)" "$HOME" "$PWD" >> /tmp/herdr-autostart' |
  remote 'mkdir -p ~/.local/bin; cat > ~/.local/bin/herdr; chmod +x ~/.local/bin/herdr'

docker exec "$name" rm -f /tmp/herdr-autostart
printf 'exit\n' |
  ssh -tt -F /dev/null -i "$tmp/id" -p "$port" \
    -o BatchMode=yes \
    -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null \
    herdsman@127.0.0.1 >/dev/null 2>&1
docker exec "$name" grep -qx 'herdsman:/home/herdsman:/home/herdsman' /tmp/herdr-autostart

docker exec "$name" rm -f /tmp/herdr-autostart
docker exec --user herdsman \
  "$name" script -qec 'bash -ic exit' /dev/null >/dev/null
docker exec "$name" grep -qx 'herdsman:/home/herdsman:/home/herdsman' /tmp/herdr-autostart

docker exec "$name" rm -f /tmp/herdr-autostart
docker exec --user herdsman -e HERDR_ENV=1 \
  "$name" script -qec 'bash -ic exit' /dev/null >/dev/null
docker exec "$name" test ! -e /tmp/herdr-autostart

remote 'rm -f ~/.local/bin/herdr'
docker exec "$name" rm -f /tmp/herdr-autostart
verify_runtime

if ssh -F /dev/null -i "$tmp/id" -p "$port" \
  -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  root@127.0.0.1 true >/dev/null 2>&1; then
  echo "root SSH unexpectedly succeeded" >&2
  exit 1
fi
if ssh -F /dev/null -p "$port" -o BatchMode=yes \
  -o PreferredAuthentications=password -o PubkeyAuthentication=no \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  herdsman@127.0.0.1 true >/dev/null 2>&1; then
  echo "password SSH unexpectedly succeeded" >&2
  exit 1
fi

host_fingerprint="$(docker exec "$name" ssh-keygen -lf /var/lib/herdsman/ssh/ssh_host_ed25519_key.pub)"
echo 'stage: persistence and host fingerprint'
remote 'mkdir -p ~/persist-package && printf "%s\n" "{\"name\":\"persist-package\",\"version\":\"1.0.0\",\"pi\":{\"extensions\":[\"./index.js\"]}}" > ~/persist-package/package.json && printf "%s\n" "export default function () {}" > ~/persist-package/index.js && pi install ~/persist-package && mkdir -p ~/.local/bin && printf "%s\n" "#!/bin/sh" "printf persisted" > ~/.local/bin/persist-tool && chmod +x ~/.local/bin/persist-tool'

docker rm -f "$name" >/dev/null
start
echo 'stage: runtime after persistence restart'
verify_runtime
echo 'stage: persisted package and tool'
remote 'grep -q persist-package ~/.pi/agent/settings.json && test "$(persist-tool)" = persisted'
echo 'stage: host fingerprint comparison'
test "$host_fingerprint" = "$(docker exec "$name" ssh-keygen -lf /var/lib/herdsman/ssh/ssh_host_ed25519_key.pub)"

echo 'stage: authorized keys symlink protection'
docker exec "$name" sh -c 'printf root-owned-sentinel > /home/herdsman/root-owned-target; chmod 0644 /home/herdsman/root-owned-target'
test "$(docker exec "$name" stat -c %u /home/herdsman/root-owned-target)" = 0
target_before="$(docker exec "$name" stat -c '%u:%a' /home/herdsman/root-owned-target):$(docker exec "$name" cat /home/herdsman/root-owned-target)"
remote 'ln -sf /home/herdsman/root-owned-target ~/.ssh/authorized_keys'
docker rm -f "$name" >/dev/null
docker run -d \
  --name "$name" \
  -e SSH_AUTHORIZED_KEYS="$(cat "$tmp/id.pub")" \
  -v "$home:/home/herdsman" \
  -v "$ssh_state:/var/lib/herdsman/ssh" \
  "$image" >/dev/null
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Status}}' "$name")" = exited ] && break
  sleep 1
done
test "$(docker inspect -f '{{.State.Status}}' "$name")" = exited
test "$(docker inspect -f '{{.State.ExitCode}}' "$name")" -ne 0
target_after="$(docker run --rm --entrypoint /bin/sh -v "$home:/home/herdsman" "$image" -c 'stat -c "%u:%a" /home/herdsman/root-owned-target; cat /home/herdsman/root-owned-target' | tr '\n' ':')"
target_after="${target_after%:}"
test "$target_after" = "$target_before"
test "$(docker run --rm --entrypoint /bin/sh -v "$home:/home/herdsman" "$image" -c 'stat -c %a /home/herdsman/root-owned-target')" = 644
docker rm -f "$name" >/dev/null 2>&1 || true
docker run --rm \
  --user herdsman \
  --entrypoint /bin/sh \
  -v "$home:/home/herdsman" \
  "$image" \
  -c 'rm -f /home/herdsman/.ssh/authorized_keys /home/herdsman/root-owned-target'
start
verify_runtime

echo "Container smoke test passed (Pi $expected_pi)."
