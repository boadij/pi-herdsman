#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "Unsupported native runtime OS" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  aarch64|arm64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  *) echo "Unsupported native runtime architecture" >&2; exit 1 ;;
esac
platform="$os-$arch"

staging=$(mktemp -d "$RUNNER_TEMP/native-runtime.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
fetch_archive() {
  local base=$1 version=$2 pin=$3 name sha
  name=$(jq -er '.name | select(test("^[a-zA-Z0-9._-]+[.]tar[.]gz$"))' <<< "$pin")
  sha=$(jq -er '.sha256 | select(test("^[a-f0-9]{64}$"))' <<< "$pin")
  curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 \
    "$base/$version/$name" -o "$staging/$name"
  if [[ "$os" == darwin ]]; then
    printf '%s  %s\n' "$sha" "$name" | (cd "$staging" && shasum -a 256 -c -)
  else
    printf '%s  %s\n' "$sha" "$name" | (cd "$staging" && sha256sum -c -)
  fi
  tar -xzf "$staging/$name" -C "$staging"
}

pi_version=$(jq -er '.piHerdsman.runtime.pi | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' package.json)
core_version=$(jq -er '.piHerdsman.runtime.herdrCore.version | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' package.json)
pi_pin=$(jq -ec --arg platform "$platform" '.piHerdsman.runtime.piArchives[$platform]' package.json)
core_pin=$(jq -ec --arg platform "$platform" '.piHerdsman.runtime.herdrCore.archives[$platform]' package.json)

fetch_archive https://github.com/earendil-works/pi/releases/download "v$pi_version" "$pi_pin"
fetch_archive https://releases.herdr.dev/core "$core_version" "$core_pin"

require_absent() {
  if [[ -e "$1" || -L "$1" ]]; then
    printf 'Refusing to overwrite an existing native runtime path: %s\n' "$1" >&2
    exit 1
  fi
}

pi_home="$HOME/.local/share/pi"
require_absent "$pi_home/versions/$pi_version"
require_absent "$pi_home/current"
if [[ "$os" == darwin ]]; then
  core_home="$HOME/.local/share/herdr-core"
  require_absent "$core_home/Herdr Core.app"
  require_absent "$core_home/current"
else
  require_absent "$HOME/.local/bin/herdr-core"
fi

mkdir -p "$pi_home/versions"
mv "$staging/pi" "$staging/$pi_version"
mv -n "$staging/$pi_version" "$pi_home/versions/"
test ! -e "$staging/$pi_version"
test ! -L "$staging/$pi_version"
ln -s "versions/$pi_version" "$pi_home/current"

if [[ "$os" == darwin ]]; then
  mkdir -p "$core_home"
  mv -n "$staging/Herdr Core.app" "$core_home/"
  test ! -e "$staging/Herdr Core.app"
  test ! -L "$staging/Herdr Core.app"
  ln -s 'Herdr Core.app' "$core_home/current"
  core_bin="$core_home/current/Contents/MacOS/herdr-core"
else
  core_bin="$HOME/.local/bin/herdr-core"
  mkdir -p "$(dirname "$core_bin")"
  install -m 0755 "$staging/herdr-core" "$core_bin"
fi

node --input-type=module -e '
  import { resolveTrustedCoreInstallations } from "./extension/core-installation.ts";
  resolveTrustedCoreInstallations({
    home: process.env.HOME, uid: process.getuid(), platform: process.platform, piVersion: process.argv[1],
  });
' "$pi_version"
test "$("$pi_home/current/pi" --version)" = "$pi_version"
test "$("$core_bin" --version)" = "hc $core_version"
