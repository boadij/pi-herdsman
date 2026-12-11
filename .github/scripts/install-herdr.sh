#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target=linux-x86_64 ;;
  Linux:aarch64) target=linux-aarch64 ;;
  Darwin:x86_64) target=macos-x86_64 ;;
  Darwin:arm64) target=macos-aarch64 ;;
  *) echo "Unsupported Herdr TUI host" >&2; exit 1 ;;
esac
version=$(jq -er '.piHerdsman.runtime.herdr.version | select(test("^[0-9]+[.][0-9]+[.][0-9]+$"))' package.json)
sha=$(jq -er --arg target "$target" '.piHerdsman.runtime.herdr.sha256[$target] | select(test("^[a-f0-9]{64}$"))' package.json)

curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 \
  "https://github.com/herdrdev/herdr/releases/download/v${version}/herdr-$target" \
  -o "$RUNNER_TEMP/herdr"

printf '%s  %s\n' "$sha" "$RUNNER_TEMP/herdr" |
  shasum -a 256 -c -

chmod 0755 "$RUNNER_TEMP/herdr"
test "$("$RUNNER_TEMP/herdr" --version)" = "herdr $version"
echo "$RUNNER_TEMP" >> "$GITHUB_PATH"
