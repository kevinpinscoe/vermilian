#!/usr/bin/env bash
# Fetches the released older builds the direct-launch harness runs (VERM-249,
# ADR-0015 D10, R1): each version's x64 AppImage and checksums.txt from its
# GitHub release, verified against checksums.txt, then extracted. Nothing on
# this computer's launcher paths (~/Applications) is read or changed: the
# builds live in their own cache directory.
#
# Usage: fetch-older-builds.sh [VERSION...]   (default: 1.9.0 1.8.2)
# Prints one line per version: <version> <absolute path of the executable>.
set -euo pipefail

REPO="kevinpinscoe/vermilian"
CACHE="${VERMILIAN_OLDER_BUILDS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/vermilian-older-builds}"
[ "$(uname -s)" = Linux ] || { echo "fetch-older-builds: Linux only (the harness runs in Xvfb)" >&2; exit 2; }
[ "$(uname -m)" = x86_64 ] || { echo "fetch-older-builds: x64 only" >&2; exit 2; }
versions=("$@")
[ ${#versions[@]} -gt 0 ] || versions=(1.9.0 1.8.2)

for v in "${versions[@]}"; do
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "fetch-older-builds: not a version: $v" >&2; exit 2; }
  dir="$CACHE/$v"
  image="Vermilian-$v-x64.AppImage"
  exe="$dir/squashfs-root/usr/lib/vermilian/Vermilian"
  mkdir -p "$dir"
  if [ ! -x "$exe" ]; then
    base="https://github.com/$REPO/releases/download/v$v"
    curl -fsSL --retry 3 -o "$dir/checksums.txt.part" "$base/checksums.txt"
    mv "$dir/checksums.txt.part" "$dir/checksums.txt"
    if [ ! -f "$dir/$image" ]; then
      curl -fsSL --retry 3 -o "$dir/$image.part" "$base/$image"
      mv "$dir/$image.part" "$dir/$image"
    fi
    want=$(awk -v f="$image" '$2 == f || $2 == "*"f { print $1 }' "$dir/checksums.txt")
    [ -n "$want" ] || { echo "fetch-older-builds: $image is not listed in v$v checksums.txt" >&2; exit 1; }
    got=$(sha256sum "$dir/$image" | awk '{ print $1 }')
    if [ "$want" != "$got" ]; then
      rm -f "$dir/$image"
      echo "fetch-older-builds: $image checksum mismatch (want $want, got $got); removed" >&2
      exit 1
    fi
    chmod 0755 "$dir/$image"
    rm -rf "$dir/squashfs-root"
    # The AppImage runtime unpacks itself; no window is opened.
    (cd "$dir" && "./$image" --appimage-extract >/dev/null)
    [ -x "$exe" ] || { echo "fetch-older-builds: no executable at $exe after extraction" >&2; exit 1; }
    echo "$want  $image" > "$dir/verified.sha256"
  fi
  echo "$v $exe"
done
