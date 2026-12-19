#!/usr/bin/env bash
set -euo pipefail

version=$(node -p "require('./package.json').piHerdsman.runtime.herdr.version")
gh api "repos/herdrdev/herdr/releases/tags/v${version}" |
  jq -e --slurpfile manifest package.json '
    $manifest[0].piHerdsman.runtime.herdr as $runtime |
    . as $release |
    .tag_name == ("v" + $runtime.version) and
    .draft == false and .prerelease == false and
    all($runtime.sha256 | to_entries[];
      . as $pin |
      [$release.assets[] | select(.name == ("herdr-" + $pin.key)) | .digest]
        == ["sha256:" + $pin.value])
  ' >/dev/null
