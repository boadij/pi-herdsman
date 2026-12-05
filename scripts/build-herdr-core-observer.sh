#!/bin/sh
# Build into an existing distribution on the target Mac. Never invoked by the runtime.
set -eu
cd "$(dirname "$0")/.."
test "$#" -le 1
dist=${1:-dist}
test -f "$dist/index.js"
out="$dist/herdr-core-observer-macos"
test ! -d "$out"
tmp=$(mktemp -d "$dist/.herdr-core-observer.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}" "${CARGO:-cargo}" build --release --offline --locked \
    --manifest-path extension/native/herdr-core-observer/Cargo.toml --target-dir "$tmp"
built="$tmp/release/herdr-core-observer-macos"
chmod 755 "$built"
mv -f "$built" "$out"
