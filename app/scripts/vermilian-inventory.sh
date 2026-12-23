#!/usr/bin/env bash
set -euo pipefail
# Read-only inventory of every Vermilian build on this computer and every launcher that can start
# one (VERM-250, ADR-0015 D10 item 5). It changes nothing: it reads files, symlinks, desktop
# entries, rollback scripts and the Dock list, and runs no build.
#
#   bash /path/to/vermilian/app/scripts/vermilian-inventory.sh [--required-build N] [--data <dir>] [--tsv <file>]
#
# For each build: path, version, commit, checksum, DATA_BUILD, whether it predates VERM-206
# (cc76362) and VERM-207 (dcf881a), whether it is compatible, where it lives (a launcher
# directory, a rollback directory, or the historical archive) and the state-database schema it
# reads. A build is compatible only when DATA_BUILD >= the required build AND it reads the data's
# state-database schema (rollback-compat.sh rc_build_compatible, the rule the rollback scripts
# and the application apply): a build that reads state schema 4 is incompatible with schema 5
# data whatever its DATA_BUILD. Either check that cannot be determined makes it UNIDENTIFIED.
# For each launcher: what it resolves to, and whether that build is compatible.
#
# The required build is --required-build, or else the higher of 1 (the minimum the ADR-0015
# migration publishes) and the data minimum of --data (default: this computer's data directory,
# read on private copies only). The data's state schema is --state-schema, or else the
# vermilian-state.sqlite user_version in --data (0 when it has none); when it cannot be read the
# inventory stops (exit 2) rather than guess. Builds are identified from the repository this
# script is in (tags v1.x and preview commits), so the clone must have its tags.
#
# Exit status: 0 when no launcher or rollback-script target resolves to an incompatible or
# unidentified build; 3 when one does (the retirement procedure's verification); 2 on error.
#
# Locations (Fedora / macOS):
#   builds:    ~/Applications/*.AppImage, ~/.local/share/vermilian-rollback/*/*.AppImage
#              /Applications/Vermilian*.app, ~/Applications/Vermilian-*/Vermilian.app,
#              ~/Applications/Vermilian*.app, ~/tmp/vermilian-app-backups/*.app
#   archive:   ~/Applications/vermilian-historical/ (Fedora), ~/.vermilian-historical/ (macOS)
#   launchers: symlinks in ~/Applications and ~/.local/bin, desktop entries, the rollback
#              scripts' targets (~/tmp/vermilian-preview-rollback*.sh), /Applications/Vermilian*.app,
#              and the Dock (macOS)
# Tests point these at a fixture tree with VERMILIAN_FIXTURE_HOME, VERMILIAN_FIXTURE_SYSTEM_APPS,
# VERMILIAN_FIXTURE_PLATFORM (linux|darwin) and VERMILIAN_FIXTURE_DOCK (a `defaults read
# com.apple.dock persistent-apps` dump).

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=rollback-compat.sh
source "$HERE/rollback-compat.sh"

die() { echo "ERROR: $*" >&2; exit 2; }

H=${VERMILIAN_FIXTURE_HOME:-$HOME}
SYS=${VERMILIAN_FIXTURE_SYSTEM_APPS:-/Applications}
case ${VERMILIAN_FIXTURE_PLATFORM:-$(uname -s)} in
  linux|Linux) PLATFORM=linux;;
  darwin|Darwin) PLATFORM=darwin;;
  *) die "unsupported platform";;
esac
if [ "$PLATFORM" = linux ]; then
  ARCHIVE=$H/Applications/vermilian-historical
  DATA_DEFAULT=$H/.config/Vermilian
else
  ARCHIVE=$H/.vermilian-historical
  DATA_DEFAULT="$H/Library/Application Support/Vermilian"
fi
REPO=${VERMILIAN_FIXTURE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null)} || die "run it from a clone of the vermilian repository"
[ -n "$REPO" ] || die "run it from a clone of the vermilian repository"

REQUIRED=""; DATA=$DATA_DEFAULT; TSV=""; SCHEMA=""
while [ $# -gt 0 ]; do
  case $1 in
    --required-build) REQUIRED=${2:?}; shift 2;;
    --state-schema) SCHEMA=${2:?}; shift 2;;
    --data) DATA=${2:?}; shift 2;;
    --tsv) TSV=${2:?}; shift 2;;
    *) die "usage: $0 [--required-build N] [--state-schema N] [--data <dir>] [--tsv <file>]";;
  esac
done
if [ -z "$REQUIRED" ]; then
  min=$(rc_data_minimum "$DATA")
  case $min in unknown:*) die "the data minimum cannot be established (${min#unknown:}); pass --required-build";; esac
  REQUIRED=$(( min > 1 ? min : 1 ))
fi
case $REQUIRED in ''|*[!0-9]*) die "--required-build must be a whole number";; esac
if [ -z "$SCHEMA" ]; then
  SCHEMA=$(rc_state_schema "$DATA")
  case $SCHEMA in unknown:*) die "the data's state-database schema cannot be determined (${SCHEMA#unknown:}); pass --state-schema";; esac
fi
case $SCHEMA in ''|*[!0-9]*) die "--state-schema must be a whole number";; esac

OUT=$(mktemp "${TMPDIR:-/tmp}/vermilian-inventory.XXXXXX")
trap 'rm -f "$OUT"' EXIT

# ---- Builds ------------------------------------------------------------------------------------------
build_paths() {
  local f
  if [ "$PLATFORM" = linux ]; then
    for f in "$H"/Applications/*.AppImage; do [ -f "$f" ] && [ ! -L "$f" ] && echo "launcher-dir	$f"; done
    for f in "$H"/.local/share/vermilian-rollback/*/*.AppImage; do [ -f "$f" ] && [ ! -L "$f" ] && echo "rollback-dir	$f"; done
    [ -d "$ARCHIVE" ] && find "$ARCHIVE" -type f -name '*.AppImage' | LC_ALL=C sort | sed 's/^/archive	/'
  else
    for f in "$SYS"/Vermilian*.app "$H"/Applications/Vermilian*.app "$H"/Applications/Vermilian-*/Vermilian.app; do
      [ -d "$f" ] && [ ! -L "$f" ] && echo "launcher-dir	$f"
    done
    for f in "$H"/tmp/vermilian-app-backups/*.app; do [ -d "$f" ] && [ ! -L "$f" ] && echo "rollback-dir	$f"; done
    [ -d "$ARCHIVE" ] && find "$ARCHIVE" -type d -name '*.app' -prune | LC_ALL=C sort | sed 's/^/archive	/'
  fi
  return 0
}

COMPAT_OF=$(mktemp "${TMPDIR:-/tmp}/vermilian-inventory-compat.XXXXXX")
trap 'rm -f "$OUT" "$COMPAT_OF"' EXIT
while IFS='	' read -r where path; do
  [ -n "$path" ] || continue
  rc_identify "$path" "$REPO"
  compat=$(rc_build_compatible "$RC_DATA_BUILD" "$REQUIRED" "$RC_STATE_SCHEMA" "$SCHEMA")
  real=$(rc_resolve "$path")
  printf 'build\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$path" "$RC_VERSION" "${RC_COMMIT:-unknown}" "$(rc_build_sha256 "$path")" \
    "$RC_DATA_BUILD" "$RC_PRE206" "$RC_PRE207" "$compat" "$where" "$RC_STATE_SCHEMA" >> "$OUT"
  printf '%s\t%s\n' "$real" "$compat" >> "$COMPAT_OF"
done <<EOF
$(build_paths)
EOF

compat_of() {  # <resolved path>: yes/no/unknown, or `not-a-build`
  local c
  c=$(awk -F'\t' -v p="$1" '$1 == p { print $2; exit }' "$COMPAT_OF")
  if [ -n "$c" ]; then echo "$c"; return; fi
  # A launcher may point inside a bundle (the executable) or at a build outside the scanned paths.
  case $1 in
    */Contents/MacOS/*) compat_of "${1%%/Contents/MacOS/*}";;
    *) echo not-a-build;;
  esac
}

# ---- Launchers ---------------------------------------------------------------------------------------
launcher() {  # <kind> <path> <target as written>
  local kind=$1 path=$2 target=$3 real c
  case $target in /*) ;; *) target=$(dirname "$path")/$target;; esac
  if real=$(rc_resolve "$target"); then c=$(compat_of "$real")
    # A resolved file that is not a scanned build is still identified, so nothing escapes the check.
    if [ "$c" = not-a-build ]; then rc_identify "$real" "$REPO"; c=$(rc_build_compatible "$RC_DATA_BUILD" "$REQUIRED" "$RC_STATE_SCHEMA" "$SCHEMA")
      case $(basename "$real") in *[Vv]ermilian*) ;; *) c=not-a-build;; esac
    fi
  else real=DANGLING; c=none
  fi
  printf 'launcher\t%s\t%s\t%s\t%s\n' "$kind" "$path" "$real" "$c" >> "$OUT"
}

for f in "$H"/Applications/* "$H"/.local/bin/*; do
  [ -L "$f" ] || continue
  case $(basename "$f" | tr '[:upper:]' '[:lower:]') in *vermilian*) launcher symlink "$f" "$(readlink "$f")";; esac
done
for f in "$H"/.local/share/applications/*.desktop "$H"/Desktop/*.desktop; do
  [ -f "$f" ] || continue
  exe=$(sed -n 's/^Exec=//p' "$f" | head -1 | sed 's/^"\([^"]*\)".*/\1/; s/^\([^ ]*\).*/\1/')
  case $(printf '%s' "$exe" | tr '[:upper:]' '[:lower:]') in *vermilian*) launcher desktop-entry "$f" "$exe";; esac
done
for f in "$H"/tmp/vermilian-preview-rollback*.sh; do
  [ -f "$f" ] || continue
  prev=$(sed -n 's/^readonly PREV=\([^ ]*\).*/\1/p' "$f" | head -1)
  [ -n "$prev" ] && launcher rollback-script "$f" "$H/Applications/$prev"
done
if [ "$PLATFORM" = darwin ]; then
  for f in "$SYS"/Vermilian*.app; do [ -e "$f" ] && launcher applications-copy "$f" "$f"; done
  dock=""
  if [ -n "${VERMILIAN_FIXTURE_DOCK:-}" ]; then dock=$(cat "$VERMILIAN_FIXTURE_DOCK")
  elif command -v defaults >/dev/null 2>&1; then dock=$(defaults read com.apple.dock persistent-apps 2>/dev/null || true)
  fi
  printf '%s\n' "$dock" | sed -n 's/.*"_CFURLString" = "file:\/\/\([^"]*[Vv]ermilian[^"]*\)".*/\1/p' | while IFS= read -r u; do
    p=$(printf '%s' "${u%/}" | sed 's/%20/ /g'); launcher dock "$p" "$p"
  done
fi

# ---- Report ------------------------------------------------------------------------------------------
echo "Vermilian inventory ($PLATFORM), required build $REQUIRED, state schema $SCHEMA, repository $(git -C "$REPO" rev-parse --short HEAD)"
echo
echo "Builds:"
awk -F'\t' '$1 == "build" { printf "  %-12s %-12s data-build %-7s state-schema %-7s pre-206 %-7s pre-207 %-7s %s\n      %s\n      commit %s  sha256 %s\n", $10, ($9 == "yes" ? "ok" : $9 == "no" ? "INCOMPATIBLE" : "UNIDENTIFIED"), $6, $11, $7, $8, $3, $2, $4, $5 }' "$OUT"
echo
echo "Launchers:"
awk -F'\t' '$1 == "launcher" { printf "  %-16s %s\n                   -> %s  [%s]\n", $2, $3, $4, ($5 == "yes" ? "compatible" : $5 == "none" ? "dangling: starts nothing" : $5 == "not-a-build" ? "not a Vermilian build" : "INCOMPATIBLE") }' "$OUT"
[ -z "$TSV" ] || cp "$OUT" "$TSV"

bad=$(awk -F'\t' '$1 == "launcher" && ($5 == "no" || $5 == "unknown") { n++ } END { print n + 0 }' "$OUT")
echo
if [ "$bad" -gt 0 ]; then
  echo "RESULT: $bad launcher(s) or rollback target(s) resolve to an incompatible or unidentified build."
  exit 3
fi
echo "RESULT: no launcher or rollback target resolves to an incompatible build."
