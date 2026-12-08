#!/bin/sh
set -eu

test "$(id -un)" = herdsman
for notice in cli-go-NOTICES.txt cli-rust-NOTICES.txt fd-jemalloc-COPYING.txt rg-PCRE2-LICENCE.md jq-Oniguruma-COPYING; do
  test -s "/usr/share/doc/pi-herdsman/third-party/$notice"
done
test -s /usr/share/common-licenses/Apache-2.0
test -s /usr/share/common-licenses/MPL-2.0
for cmd in gh rg fd fzf jq git-lfs; do
  test "$(command -v "$cmd")" = "/usr/local/bin/$cmd"
  target=$(realpath -e "/usr/local/bin/$cmd")
  case "$target" in
    /usr/local/share/mise/installs/*) ;;
    *) echo "Unexpected image CLI location: $target" >&2; exit 1 ;;
  esac
  test -x "$target"
  resolved=$(cd /opt/pi-herdsman-cli && MISE_TRUSTED_CONFIG_PATHS=/opt/pi-herdsman-cli mise which "$cmd")
  test "$(realpath -e "$resolved")" = "$target"
  "$cmd" --version
done

help=$(gh issue edit --help)
for flag in --add-blocked-by --add-sub-issue; do
  printf '%s\n' "$help" | grep -q -- "^ *$flag "
done
help=$(gh issue create --help)
for flag in --parent --blocked-by --blocking; do
  printf '%s\n' "$help" | grep -q -- "^ *$flag "
done
help=$(gh search issues --help)
printf '%s\n' "$help" | grep -q -- '^ *--search-type '

test "$(git config --system --get filter.lfs.clean)" = 'git-lfs clean -- %f'
test "$(git config --system --get filter.lfs.smudge)" = 'git-lfs smudge -- %f'
test "$(git config --system --get filter.lfs.process)" = 'git-lfs filter-process'
test "$(git config --system --get filter.lfs.required)" = true
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf '%s\n' known > "$dir/probe.txt"
test "$(rg '^known$' "$dir/probe.txt")" = known
test "$(cd "$dir" && fd '^probe\.txt$')" = probe.txt
test "$(printf 'one\ntwo\n' | fzf --filter two)" = two
printf '{"ok":true}\n' | jq -e .ok >/dev/null
test "$(git lfs version)" = "$(git-lfs --version)"
