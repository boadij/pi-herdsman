#!/bin/sh
# Run after npm run build on the target Mac. Never invoked by the runtime.
set -eu
cd "$(dirname "$0")/.."
test -f dist/index.js
out=dist/core-a3-observer-macos
test ! -d "$out"
tmp=$(mktemp "${out}.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
/usr/bin/clang -std=gnu11 -Wall -Wextra -Werror -O2 extension/core-a3-observer-macos.c -lbsm -o "$tmp"
chmod 755 "$tmp"
mv -f "$tmp" "$out"
