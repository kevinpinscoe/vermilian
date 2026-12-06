#!/usr/bin/env bash
# Regression test for mac-preview.sh's preview-link step (VERM-216).
#
# A second install must replace "Vermilian Preview.app" (a link to the previous bundle) so it
# points at the new bundle. macOS `mv -f` follows a destination that is a link to a directory
# and moves the new link *inside* the old bundle instead; mac-preview.sh uses `mv -fh`.
#
# Everything happens in a temporary directory with stand-in bundles: no app is built, and
# ~/Applications and /Applications are never read or written. macOS only (BSD mv); it skips
# elsewhere. Run: bash app/scripts/mac-preview.test.sh

set -euo pipefail

if [ "$(uname -s)" != Darwin ]; then
  echo "SKIP: mac-preview.sh is macOS only (BSD mv); run this test on a Mac"
  exit 0
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=mac-preview.sh
source "$HERE/mac-preview.sh"   # defines replace_link, then returns before doing anything
set +e                           # the cases below check exit codes themselves

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APPS="$WORK/Applications"
LINK="$APPS/Vermilian Preview.app"

pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/     /'; }

bundle() {  # <commit>: a stand-in Vermilian-preview-<commit>/Vermilian.app
  local d="$APPS/Vermilian-preview-$1/Vermilian.app/Contents/MacOS"
  mkdir -p "$d"
  printf 'stand-in %s\n' "$1" > "$d/Vermilian"
  chmod 755 "$d/Vermilian"
}

# One line per entry (type, mode, path, content hash or link target), as mac-preview.sh's
# manifest does, so any change inside a bundle shows.
snapshot() {
  ( cd "$1" && find . | LC_ALL=C sort | while IFS= read -r p; do
      if [ -L "$p" ]; then printf 'l %s -> %s\n' "$p" "$(readlink "$p")"
      elif [ -d "$p" ]; then printf 'd %s %s\n' "$(stat -f '%Lp' "$p")" "$p"
      else printf 'f %s %s %s\n' "$(stat -f '%Lp' "$p")" "$p" "$(shasum -a 256 < "$p" | cut -d' ' -f1)"
      fi
    done )
}

strays() { find "$APPS" -name 'Vermilian Preview.app.tmp-*' -print; }

mkdir -p "$APPS"
bundle aaaaaaa
bundle bbbbbbb

# 1. First install: no link yet.
out=$( (replace_link "Vermilian-preview-aaaaaaa/Vermilian.app" "$LINK") 2>&1 ); rc=$?
if [ $rc -eq 0 ] && [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "Vermilian-preview-aaaaaaa/Vermilian.app" ]; then
  ok "first install creates the link"
else
  bad "first install creates the link" "rc=$rc $out"
fi

# 2. Second install over an existing link to a directory: the VERM-216 case.
before_old=$(snapshot "$APPS/Vermilian-preview-aaaaaaa")
before_new=$(snapshot "$APPS/Vermilian-preview-bbbbbbb")
out=$( (replace_link "Vermilian-preview-bbbbbbb/Vermilian.app" "$LINK") 2>&1 ); rc=$?
[ $rc -eq 0 ] && ok "second install succeeds" || bad "second install succeeds" "rc=$rc $out"
target=$(readlink "$LINK" || true)
[ "$target" = "Vermilian-preview-bbbbbbb/Vermilian.app" ] \
  && ok "the link points at the new bundle" \
  || bad "the link points at the new bundle" "readlink: $target"
[ -L "$LINK" ] && ok "the link is still a link" || bad "the link is still a link"
[ "$(snapshot "$APPS/Vermilian-preview-aaaaaaa")" = "$before_old" ] \
  && ok "the old bundle is unchanged" \
  || bad "the old bundle is unchanged" "$(diff <(echo "$before_old") <(snapshot "$APPS/Vermilian-preview-aaaaaaa"))"
[ "$(snapshot "$APPS/Vermilian-preview-bbbbbbb")" = "$before_new" ] \
  && ok "the new bundle is unchanged" \
  || bad "the new bundle is unchanged"
s=$(strays)
[ -z "$s" ] && ok "no temporary link is left anywhere" || bad "no temporary link is left anywhere" "$s"

# 3. The guard: a stray temporary link inside a bundle is reported, not passed over.
ln -s "Vermilian-preview-bbbbbbb/Vermilian.app" "$APPS/Vermilian-preview-aaaaaaa/Vermilian.app/Vermilian Preview.app.tmp-1"
out=$( (replace_link "Vermilian-preview-bbbbbbb/Vermilian.app" "$LINK") 2>&1 ); rc=$?
if [ $rc -ne 0 ] && grep -q 'temporary link was left inside a bundle' <<<"$out"; then
  ok "a stray temporary link inside a bundle is refused"
else
  bad "a stray temporary link inside a bundle is refused" "rc=$rc $out"
fi
rm "$APPS/Vermilian-preview-aaaaaaa/Vermilian.app/Vermilian Preview.app.tmp-1"

# 4. Nothing outside the temporary directory was involved.
case "$(cd "$APPS" && pwd -P)" in
  "$(cd "$WORK" && pwd -P)"/*) ok "all paths are inside the temporary directory" ;;
  *) bad "all paths are inside the temporary directory" ;;
esac

echo
echo "mac-preview link test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
