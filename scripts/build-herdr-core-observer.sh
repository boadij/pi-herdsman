#!/bin/sh
# Build into an existing distribution on the target host. Never invoked by the runtime.
set -eu
cd "$(dirname "$0")/.."
test "$#" -le 2
dist=${1:-dist}
test -f "$dist/index.js"
case "$(uname -s)" in
    Darwin)
        platform=darwin
        export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"
        ;;
    Linux) platform=linux ;;
    *) echo "Unsupported Core observer operating system" >&2; exit 1 ;;
esac
case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) echo "Unsupported Core observer architecture" >&2; exit 1 ;;
esac
out="$dist/herdr-core-observer-$platform-$arch"
test ! -d "$out"
if [ "$#" -eq 2 ]; then
    target=$2
else
    target=$(mktemp -d "$dist/.herdr-core-observer.XXXXXXXX")
    trap 'rm -rf "$target"' EXIT
fi
"${CARGO:-cargo}" build --release --offline --locked \
    --manifest-path extension/native/herdr-core-observer/Cargo.toml --target-dir "$target"
built="$target/release/herdr-core-observer"
cp "$built" "$out"
chmod 755 "$out"
