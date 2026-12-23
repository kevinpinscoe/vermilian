#!/usr/bin/env bash
# shellcheck disable=SC2129
set -euo pipefail
# Retire incompatible Vermilian builds from every launcher and rollback path (VERM-250, ADR-0015
# D10 item 5). The person who owns the computer runs it, as part of the M5 (Fedora) and M7 (macOS) install tickets, after the
# compatible recovery build is installed, checksum-verified and test-launched on an isolated copy
# of the data. Agents prepare and test it on fixtures only.
#
#   bash /path/to/vermilian/app/scripts/retire-builds.sh --recovery <build> --recovery-sha256 <hex> [--required-build N] [--state-schema N]
#       Plan: print every step. Changes nothing.
#   bash /path/to/vermilian/app/scripts/retire-builds.sh --recovery <build> --recovery-sha256 <hex> [--required-build N] [--state-schema N] --apply
#       Do it, then verify by re-running the inventory.
#
# Compatibility is the inventory's (rollback-compat.sh rc_build_compatible): a build must meet the
# data's minimum build and read its state-database schema. The recovery build must be compatible
# by both checks, or nothing is planned; a build whose compatibility cannot be determined is
# retired like an incompatible one.
#
# --state-schema is for planning only. With --apply the data's actual state-database schema is read
# from this computer's data directory first; when it cannot be read, nothing is done. The schema
# applied is the actual one, or a higher --state-schema: an override can make the check stricter,
# never weaker, so a recovery build that cannot read the actual data is never selected.
#
# What it does, with --apply:
#   1. Moves every incompatible or unidentified build out of the launcher and rollback directories
#      into the historical archive (~/Applications/vermilian-historical/ on Fedora,
#      ~/.vermilian-historical/ on macOS), keeping its name, permissions and contents; a rollback
#      copy moves with its version directory, so its checksums.txt goes with it. Each move is
#      checked (same checksum and mode at the new path, nothing left behind) and recorded in
#      RETIRED-<time>.tsv in the archive.
#   2. Repoints every launcher symlink that resolves to an incompatible build (vermilian-stable,
#      vermilian-preview-previous, ...) at the recovery build.
#   3. Moves rollback scripts whose target is incompatible into the archive (rollback-scripts/).
#   4. Re-runs the inventory: exit 0 only when no launcher or rollback target resolves to an
#      incompatible build.
#
# Never deletes anything: permanent deletion of historical binaries is not authorized. It refuses
# to overwrite an existing archive entry. Steps it cannot do safely are printed for the owner and keep
# the verification failing until done: a desktop entry that names an incompatible build directly,
# /Applications/Vermilian.app on macOS (needs root), and a Dock item.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=rollback-compat.sh
source "$HERE/rollback-compat.sh"

die() { echo "ERROR: $*" >&2; exit 2; }

H=${VERMILIAN_FIXTURE_HOME:-$HOME}
SYS=${VERMILIAN_FIXTURE_SYSTEM_APPS:-/Applications}
case ${VERMILIAN_FIXTURE_PLATFORM:-$(uname -s)} in
  linux|Linux) PLATFORM=linux; ARCHIVE=$H/Applications/vermilian-historical; DATA=$H/.config/Vermilian;;
  darwin|Darwin) PLATFORM=darwin; ARCHIVE=$H/.vermilian-historical; DATA="$H/Library/Application Support/Vermilian";;
  *) die "unsupported platform";;
esac
REPO=${VERMILIAN_FIXTURE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null)} || die "run it from a clone of the vermilian repository"
[ -n "$REPO" ] || die "run it from a clone of the vermilian repository"

RECOVERY=""; RSHA=""; REQUIRED=""; SCHEMA=""; APPLY=0
USAGE="usage: $0 --recovery <build> --recovery-sha256 <hex> [--required-build N] [--state-schema N] [--apply]"
while [ $# -gt 0 ]; do
  case $1 in
    --recovery) RECOVERY=${2:?}; shift 2;;
    --recovery-sha256) RSHA=${2:?}; shift 2;;
    --required-build) REQUIRED=${2:?}; shift 2;;
    --state-schema) SCHEMA=${2:?}; shift 2;;
    --apply) APPLY=1; shift;;
    *) die "$USAGE";;
  esac
done
[ -n "$RECOVERY" ] && [ -n "$RSHA" ] || die "$USAGE"
[ -z "$SCHEMA" ] || case $SCHEMA in *[!0-9]*) die "--state-schema must be a whole number";; esac

# With --apply, the actual state schema governs (the override may only raise it).
if [ $APPLY -eq 1 ]; then
  ACTUAL=$(rc_state_schema "$DATA")
  case $ACTUAL in
    unknown:*) die "the data's actual state-database schema cannot be determined (${ACTUAL#unknown:}); --apply needs it, and --state-schema is for planning only. Nothing changed.";;
    ''|*[!0-9]*) die "the data's actual state-database schema cannot be determined; nothing changed.";;
  esac
  if [ -n "$SCHEMA" ] && [ "$SCHEMA" -ne "$ACTUAL" ]; then
    if [ "$SCHEMA" -lt "$ACTUAL" ]; then
      echo "  --state-schema $SCHEMA is below the data's actual schema $ACTUAL; applying with $ACTUAL."
      SCHEMA=$ACTUAL
    else
      echo "  --state-schema $SCHEMA is above the data's actual schema $ACTUAL; applying with the stricter $SCHEMA."
    fi
  else
    SCHEMA=$ACTUAL
  fi
fi

inventory() {  # <tsv-out>: runs the inventory; 0 or 3 are both results, anything else an error
  local rc=0 args=(--tsv "$1")
  [ -z "$REQUIRED" ] || args+=(--required-build "$REQUIRED")
  [ -z "$SCHEMA" ] || args+=(--state-schema "$SCHEMA")
  bash "$HERE/vermilian-inventory.sh" "${args[@]}" || rc=$?
  return $rc
}

running() {
  if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then [ -e "$H/.vermilian-running" ]; return; fi
  if [ "$PLATFORM" = darwin ]; then pgrep -x Vermilian >/dev/null 2>&1; return; fi
  pgrep -f -i -- '(\.mount_vermil|/applications/[^ ]*vermilian[^ /]*\.appimage|/usr/lib/vermilian/vermilian)' >/dev/null 2>&1
}

# ---- 0. The recovery build -----------------------------------------------------------------------------
echo "== 0. Recovery build"
RREAL=$(rc_resolve "$RECOVERY") || die "recovery build $RECOVERY does not exist"
case $RREAL in "$ARCHIVE"/*) die "the recovery build is in the historical archive";; esac
got=$(rc_build_sha256 "$RREAL")
[ "$got" = "$RSHA" ] || die "recovery build checksum mismatch: expected $RSHA, found $got. Nothing changed."
rc_identify "$RREAL" "$REPO"
TSV=$(mktemp "${TMPDIR:-/tmp}/retire-inventory.XXXXXX")
REPORT=$(mktemp "${TMPDIR:-/tmp}/retire-report.XXXXXX")
trap 'rm -f "$TSV" "$REPORT"' EXIT
irc=0; inventory "$TSV" > "$REPORT" || irc=$?
[ $irc -eq 0 ] || [ $irc -eq 3 ] || die "the inventory failed; nothing changed"
REQ=$(sed -n '1s/.*required build \([0-9][0-9]*\),.*/\1/p' "$REPORT")
[ -n "$REQ" ] || die "the required build cannot be determined; pass --required-build"
DSCHEMA=$(sed -n '1s/.*, state schema \([0-9][0-9]*\),.*/\1/p' "$REPORT")
[ -n "$DSCHEMA" ] || die "the data's state-database schema cannot be determined; pass --state-schema"
case $(rc_build_compatible "$RC_DATA_BUILD" "$REQ" "$RC_STATE_SCHEMA" "$DSCHEMA") in
  yes) ;;
  no) die "the recovery build ($RC_VERSION, data build $RC_DATA_BUILD, reads state schema $RC_STATE_SCHEMA) is not compatible with required build $REQ and state schema $DSCHEMA. Nothing changed.";;
  *) die "the recovery build's compatibility cannot be determined ($RC_VERSION, data build $RC_DATA_BUILD, reads state schema $RC_STATE_SCHEMA; required build $REQ, state schema $DSCHEMA). Nothing changed.";;
esac
echo "  $RREAL"
echo "  $RC_VERSION, commit ${RC_COMMIT:-unknown}, data build $RC_DATA_BUILD (required $REQ), state schema $RC_STATE_SCHEMA (data $DSCHEMA), checksum verified"

if [ $APPLY -eq 1 ] && running; then
  die "Vermilian is running. Quit it, then rerun. Nothing changed."
fi

# ---- Plan ----------------------------------------------------------------------------------------------
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
PLAN=$(mktemp "${TMPDIR:-/tmp}/retire-plan.XXXXXX")
trap 'rm -f "$TSV" "$REPORT" "$PLAN"' EXIT
unit_and_label() {  # <build path> <where>: prints "<unit>\t<archive label>"
  local p=$1 where=$2
  case $where:$PLATFORM in
    rollback-dir:linux) printf '%s\tvermilian-rollback\n' "$(dirname "$p")";;
    rollback-dir:darwin) printf '%s\tapp-backups\n' "$p";;
    launcher-dir:darwin)
      case $p in "$SYS"/*) printf '%s\tsystem-Applications\n' "$p";;
        */Vermilian-*/Vermilian.app) printf '%s\tApplications\n' "$(dirname "$p")";;
        *) printf '%s\tApplications\n' "$p";; esac;;
    *) printf '%s\tApplications\n' "$p";;
  esac
}

# Builds to move (one line per unit; a version directory may hold one build only).
awk -F'\t' '$1 == "build" && $10 != "archive" && $9 != "yes" { print $2 "\t" $10 "\t" $5 }' "$TSV" | while IFS='	' read -r p where sha; do
  ul=$(unit_and_label "$p" "$where"); unit=${ul%%	*}; label=${ul#*	}
  case $unit in "$RREAL"|"$RREAL"/*) continue;; esac
  dest=$ARCHIVE/$label/$(basename "$unit")
  if [ "$label" = system-Applications ]; then
    # /Applications needs root: never moved by this script, only planned for the owner.
    printf 'manual\tas an administrator: mkdir -p "%s" && mv -n "%s" "%s" (keep it; never delete)\n' "$(dirname "$dest")" "$unit" "$dest"
  else
    printf 'move\t%s\t%s\t%s\t%s\n' "$unit" "$dest" "$p" "$sha"
  fi
done | LC_ALL=C sort -u >> "$PLAN"

# Symlinks resolving to an incompatible build: repoint the link whose own target is the build.
awk -F'\t' '$1 == "launcher" && $2 == "symlink" && ($5 == "no" || $5 == "unknown") { print $3 }' "$TSV" | while IFS= read -r l; do
  t=$(readlink "$l"); case $t in /*) ;; *) t=$(dirname "$l")/$t;; esac
  [ -L "$t" ] && continue   # an intermediate link: the last link in the chain is repointed
  if [ "$(cd "$(dirname "$l")" && pwd -P)" = "$(dirname "$RREAL")" ]; then nt=$(basename "$RREAL"); else nt=$RREAL; fi
  printf 'relink\t%s\t%s\n' "$l" "$nt"
done >> "$PLAN"

awk -F'\t' '$1 == "launcher" && $2 == "rollback-script" && $5 != "yes" { print $3 }' "$TSV" | while IFS= read -r s; do
  printf 'move-script\t%s\t%s\n' "$s" "$ARCHIVE/rollback-scripts/$(basename "$s")"
done >> "$PLAN"

awk -F'\t' '$1 == "launcher" && $2 == "desktop-entry" && ($5 == "no" || $5 == "unknown") { print "manual\tedit the desktop entry " $3 " so its Exec names a compatible build or launcher link (it names " $4 ")" }
            $1 == "launcher" && $2 == "dock" && ($5 == "no" || $5 == "unknown") { print "manual\tremove the Dock item for " $3 " (Options > Remove from Dock), then add the recovery build if wanted" }' "$TSV" >> "$PLAN"
echo "== Plan"
if [ ! -s "$PLAN" ]; then echo "  Nothing to retire."; fi
while IFS='	' read -r a x y _; do
  case $a in
    move) echo "  archive  $x"; echo "        -> $y";;
    relink) echo "  relink   $x -> $y";;
    move-script) echo "  archive  $x (rollback script)"; echo "        -> $y";;
    manual) echo "  MANUAL   $x";;
  esac
done < "$PLAN"
echo "  Nothing is deleted. Archive: $ARCHIVE"

if [ $APPLY -eq 0 ]; then
  echo "Plan only; nothing changed. Rerun with --apply to retire."
  exit 0
fi

# ---- Apply ---------------------------------------------------------------------------------------------
echo "== Apply"
mkdir -p "$ARCHIVE"
LOG=$ARCHIVE/RETIRED-$STAMP.tsv
[ ! -e "$LOG" ] || die "$LOG already exists"
printf 'action\tfrom\tto\tsha256\tmode\n' > "$LOG"
while IFS='	' read -r a x y build sha; do
  case $a in
    move|move-script)
      [ -e "$x" ] || [ -L "$x" ] || die "$x is gone; stopping (see $LOG for what was done)"
      [ ! -e "$y" ] && [ ! -L "$y" ] || die "$y already exists in the archive; refusing to overwrite (see $LOG)"
      mode=$(rc_mode "$x")
      if [ "$a" = move ]; then before=$sha; rel=${build#"$x"}; else before=$(rc_sha256 "$x"); rel=""; fi
      mkdir -p "$(dirname "$y")"
      mv -n "$x" "$y"
      [ ! -e "$x" ] && [ -e "$y" ] || die "move of $x did not complete; stopping (see $LOG)"
      if [ "$a" = move ]; then after=$(rc_build_sha256 "$y$rel"); else after=$(rc_sha256 "$y"); fi
      [ "$after" = "$before" ] && [ "$(rc_mode "$y")" = "$mode" ] || die "archived $y does not match what was moved; stopping (see $LOG)"
      printf '%s\t%s\t%s\t%s\t%s\n' "$a" "$x" "$y" "$before" "$mode" >> "$LOG"
      echo "  archived $x";;
    relink)
      tmp=$(dirname "$x")/.$(basename "$x").retire-$$
      ln -s "$y" "$tmp"
      if ! mv -fh "$tmp" "$x" 2>/dev/null; then mv -fT "$tmp" "$x"; fi
      [ "$(readlink "$x")" = "$y" ] || die "relink of $x failed"
      printf 'relink\t%s\t%s\t\t\n' "$x" "$y" >> "$LOG"
      echo "  relinked $x -> $y";;
  esac
done < "$PLAN"
echo "  Record: $LOG"

# ---- Verify --------------------------------------------------------------------------------------------
echo "== Verify (inventory)"
rc=0
vargs=(--state-schema "$SCHEMA")
[ -z "$REQUIRED" ] || vargs+=(--required-build "$REQUIRED")
bash "$HERE/vermilian-inventory.sh" "${vargs[@]}" || rc=$?
if grep -q $'^manual\t' "$PLAN"; then
  echo "Still to do by hand, then rerun the inventory:"
  sed -n 's/^manual\t/  - /p' "$PLAN"
fi
exit $rc
