#!/bin/sh
# Build into an existing distribution on the target Mac. Never invoked by the runtime.
set -eu
cd "$(dirname "$0")/.."
test "$#" -le 1
dist=${1:-dist}
test -f "$dist/index.js"
out="$dist/core-a3-observer-macos"
test ! -d "$out"
tmp=$(mktemp -d "$dist/.core-a3-observer.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}" "${CARGO:-cargo}" build --release --offline --locked \
    --manifest-path extension/native/core-a3-observer/Cargo.toml --target-dir "$tmp"
built="$tmp/release/core-a3-observer-macos"
chmod 755 "$built"
mv -f "$built" "$out"
# Local-only operator entry; not built by npm prepack.
node_modules/.bin/esbuild bin/core-app-lead.ts --bundle --platform=node --format=esm --target=node22 \
    --outfile="$dist/core-app-lead.js"
