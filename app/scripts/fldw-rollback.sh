#!/usr/bin/env bash
set -euo pipefail
# Guarded rollback of the Fedora (FLDW) Vermilian launcher, with or without restoring local data
# (VERM-250, ADR-0015 D10 item 7). It replaces the per-install ~/tmp/vermilian-preview-rollback-*.sh
# scripts and keeps every check they made (VERM-221 timer guard, verified backup, staged swap that
# keeps the newer data). The person who owns the computer runs it; agents test it on fixtures only.
#
#   bash /path/to/vermilian/app/scripts/fldw-rollback.sh --target <AppImage> --sha256 <hex> [--check]
#       App-only rollback: point ~/Applications/vermilian.AppImage at <AppImage>, keep the data.
#   bash /path/to/vermilian/app/scripts/fldw-rollback.sh --target <AppImage> --sha256 <hex> \
#        --restore-data <backup-dir> --worklogs <record> [--check]
#       Data-restoring rollback: also put back local data from a backup made by an install script.
#   bash /path/to/vermilian/app/scripts/fldw-rollback.sh --worklog-template <backup-dir>
#       Print the worklog reconciliation record to complete for that backup.
#   --check runs every check and changes nothing.
#
# Refuses, changing nothing:
#   - while Vermilian runs; when the target's SHA-256 is not the one given; when the target
#     cannot be identified from this repository (version tag or preview commit);
#   - app-only: when the data's minimum build is unknown or above the target's DATA_BUILD;
#   - while the current data holds any timer file (running timer, held or uncertain worklog;
#     VERM-205/206/207). A target from before VERM-206/207 re-sends held time on its own;
#   - data-restoring, in this order (D10 item 7):
#       1. the backup does not verify (manifest, SQLite integrity_check) or needs a newer build
#          than the target (its minimum build above the target's DATA_BUILD, or unknown);
#       2. the current data holds timer or worklog recovery state;
#       3. the backup holds timer or worklog recovery state;
#       4. the worklogs submitted since the backup are not listed and confirmed (--worklogs);
#       5. any tracker was unreachable or any worklog is unmatched or uncertain.
# A data restore never reverses a worklog already submitted to YouTrack or Jira.
#
# Legacy cache protection: the restored directory holds the backup's verified
# workspace-config.json; the current one (possibly rewritten by an incompatible build after
# migration) stays with the replaced data, kept as Vermilian.preview-<time>, and is never used.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=rollback-compat.sh
source "$HERE/rollback-compat.sh"
umask 077

die() { echo "ERROR: $*" >&2; exit 1; }

if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then
  case $VERMILIAN_FIXTURE_HOME in /tmp/*) ;; *) die "VERMILIAN_FIXTURE_HOME must be under /tmp";; esac
  H=$VERMILIAN_FIXTURE_HOME; echo "*** FIXTURE MODE: all paths under $H ***"
else
  H=$HOME
fi
APPS=$H/Applications
DATA=$H/.config/Vermilian
LAUNCHER=$APPS/vermilian.AppImage
STAMP=$(date +%Y%m%dT%H%M%S)-$$
REPO=${VERMILIAN_FIXTURE_REPO:-$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null)} || die "run it from a clone of the vermilian repository"
[ -n "$REPO" ] || die "run it from a clone of the vermilian repository"

TARGET=""; SHA=""; RESTORE=""; WORKLOGS=""; CHECK=0
while [ $# -gt 0 ]; do
  case $1 in
    --target) TARGET=${2:?}; shift 2;;
    --sha256) SHA=${2:?}; shift 2;;
    --restore-data) RESTORE=${2:?}; RESTORE=${RESTORE%/}; shift 2;;
    --worklogs) WORKLOGS=${2:?}; shift 2;;
    --worklog-template) rc_worklog_template "${2:?}"; exit 0;;
    --check) CHECK=1; shift;;
    *) die "usage: see the comment at the top of $0";;
  esac
done
[ -n "$TARGET" ] && [ -n "$SHA" ] || die "--target and --sha256 are required"

running_pids() {
  if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then [ -e "$H/.vermilian-running" ] && echo fixture; return 0; fi
  local pid exe
  {
    pgrep -f -i -- '(\.mount_vermil|/applications/[^ ]*vermilian[^ /]*\.appimage|/usr/lib/vermilian/vermilian)' || true
    for pid in /proc/[0-9]*; do
      exe=$(readlink "$pid/exe" 2>/dev/null) || continue
      case ${exe##*/} in Vermilian|vermilian) echo "${pid#/proc/}";; esac
    done
  } | sort -un
}
require_not_running() {
  local p; p=$(running_pids)
  [ -z "$p" ] || die "Vermilian is running (PIDs: $(printf "%s " "$p")). Quit it from its menu, wait for it to close, and rerun. Nothing was changed."
}

# Manifest of a data copy, as the FLDW install scripts write it (vermilian-preview-lib.sh).
manifest() {
  ( cd "$1" && find . -mindepth 1 \( -type f -o -type l -o -type d \) -print0 | sort -z |
    while IFS= read -r -d '' p; do
      if [ -L "$p" ]; then printf 'L %s %s\n' "$p" "$(readlink "$p")"
      elif [ -d "$p" ]; then printf 'D %s %s\n' "$p" "$(stat -c %a "$p")"
      else printf 'F %s %s %s %s\n' "$p" "$(stat -c %a "$p")" "$(stat -c %s "$p")" "$(sha256sum < "$p" | cut -d' ' -f1)"
      fi
    done )
}
verify_copy() {  # <manifest> <dir>
  local got f n=0 bad=0
  got=$(mktemp "${TMPDIR:-/tmp}/fldw-rollback-manifest.XXXXXX")
  manifest "$2" > "$got"
  if ! cmp -s "$1" "$got"; then
    echo "  Differs from its manifest (names only):" >&2
    diff "$1" "$got" | grep '^[<>]' | awk '{print "   ", $1, $2, $3}' | head -20 >&2
    rm -f "$got"; return 1
  fi
  rm -f "$got"
  while IFS= read -r -d '' f; do
    [ "$(head -c 15 "$f" 2>/dev/null | tr -d '\0')" = "SQLite format 3" ] || continue
    if [ "$(rc_sqlite_private "$f" 'PRAGMA integrity_check;' 2>/dev/null)" = ok ]; then n=$((n + 1))
    else bad=$((bad + 1)); echo "  SQLite integrity check failed: ${f#"$2"/}" >&2; fi
  done < <(find "$2" -type f ! -name '*-wal' ! -name '*-shm' ! -name '*-journal' -print0)
  echo "  Files match the manifest; SQLite databases checked: $n ok, $bad failed"
  [ "$bad" -eq 0 ]
}

# ---- 0. Preconditions and the target build ---------------------------------------------------------------
echo "== 0. Preconditions"
require_not_running
[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "the target $TARGET is not a build file"
TREAL=$(rc_resolve "$TARGET")
case $TREAL in "$APPS"/vermilian-historical/*) die "the target is a retired build in the historical archive";; esac
got=$(rc_sha256 "$TREAL")
[ "$got" = "$SHA" ] || die "target checksum mismatch: expected $SHA, found $got. Nothing was changed."
[ -x "$TREAL" ] || die "the target is not executable (rollback copies are kept non-executable). After verifying it, run: chmod +x '$TREAL'  Nothing was changed."
[ -L "$LAUNCHER" ] || [ ! -e "$LAUNCHER" ] || die "$LAUNCHER is not a symlink; refusing to replace a real file"
rc_identify "$TREAL" "$REPO"
[ -n "$RC_COMMIT" ] || die "the target cannot be identified from this repository (version tag or preview commit); its DATA_BUILD is unknown. Nothing was changed."
echo "  Target: $TREAL"
echo "          $RC_VERSION, commit ${RC_COMMIT:0:12}, data build $RC_DATA_BUILD, checksum verified"
if [ "$RC_PRE206" != no ] || [ "$RC_PRE207" != no ]; then
  echo "  Note: the target predates VERM-206/207 (pre-206 $RC_PRE206, pre-207 $RC_PRE207): it re-sends held time on its own."
fi
echo "  Launcher currently -> $(readlink "$LAUNCHER" 2>/dev/null || echo '(none)')"

if [ -z "$RESTORE" ]; then
  # ---- App-only rollback ---------------------------------------------------------------------------------
  echo "== 1. App-only compatibility"
  rc_check_app_only "$DATA" "$RC_DATA_BUILD" "$RC_STATE_SCHEMA" || die "app-only rollback refused (above). Nothing was changed."
  echo "== 2. Timer and worklog state"
  live=$(rc_timer_files "$DATA")
  [ -z "$live" ] || die "the current data holds timer or worklog recovery state:
$(printf '%s\n' "$live" | sed 's/^/    /')
  Settle Time not logged / Was this time logged? (or stop the timer) in the current build, quit, and rerun. Nothing was changed."
  echo "  No timer files in $DATA"
else
  # ---- Data-restoring rollback -----------------------------------------------------------------------------
  [ -f "$RESTORE/COMPLETE" ] && [ -f "$RESTORE/MANIFEST" ] && [ -d "$RESTORE/data" ] || die "$RESTORE is not a complete backup made by an install script"
  [ -d "$DATA" ] || die "missing current data directory $DATA"
  echo "== 1. The backup verifies and matches the target"
  verify_copy "$RESTORE/MANIFEST" "$RESTORE/data" || die "the backup no longer matches its manifest. Nothing was changed."
  rc_backup_pairing "$RESTORE/data" "$RC_DATA_BUILD" "$RC_STATE_SCHEMA" || die "data-restoring rollback refused (above). Nothing was changed."
  echo "== 2. Current timer and worklog state"
  live=$(rc_timer_files "$DATA")
  [ -z "$live" ] || die "the current data holds timer or worklog recovery state:
$(printf '%s\n' "$live" | sed 's/^/    /')
  Settle it in the current build first, quit, and rerun. Nothing was changed."
  echo "  None in $DATA"
  echo "== 3. Timer and worklog state inside the backup"
  back=$(rc_timer_files "$RESTORE/data")
  [ -z "$back" ] || die "the backup holds timer or worklog recovery state from when it was made:
$(printf '%s\n' "$back" | sed 's/^/    /')
  Restoring it could submit that time again. Nothing was changed."
  echo "  None in the backup"
  echo "== 4-5. Worklogs submitted since the backup"
  rc_check_worklogs "$RESTORE" "$WORKLOGS" || die "data-restoring rollback refused (above). Restoring local data never removes a submitted worklog. Nothing was changed."
  rc_cache_report "$DATA" "$RESTORE/data"
fi

if [ $CHECK -eq 1 ]; then
  echo "Checks passed. --check: nothing was changed."
  exit 0
fi

if [ -n "$RESTORE" ]; then
  echo "== 6. Stage, verify and swap the data"
  PARENT=$(dirname "$DATA")
  STAGED=$(mktemp -d "$PARENT/.Vermilian.restore-XXXXXX")
  cleanup_stage() { [ -n "${STAGED:-}" ] && [ -d "$STAGED" ] && rm -rf -- "$STAGED"; return 0; }
  trap cleanup_stage EXIT
  rmdir "$STAGED"
  cp -a "$RESTORE/data" "$STAGED"
  verify_copy "$RESTORE/MANIFEST" "$STAGED" || die "the staged copy failed verification. Nothing was changed."
  require_not_running
  ASIDE=$PARENT/Vermilian.preview-$STAMP
  [ ! -e "$ASIDE" ] || die "$ASIDE already exists"
  mv -T "$DATA" "$ASIDE"
  echo "  Replaced data kept at $ASIDE (its workspace-config.json is kept there and not used)"
  if ! mv -T "$STAGED" "$DATA"; then
    if mv -T "$ASIDE" "$DATA"; then die "could not move the restored data into place; the previous data is back. Launcher unchanged."; fi
    trap - EXIT
    die "RECOVERY NEEDED: previous data is at $ASIDE, restored copy at $STAGED. Run: mv -T '$ASIDE' '$DATA'"
  fi
  STAGED=""; trap - EXIT
  rc_cache_restored "$DATA" "$RESTORE/data" || die "the restored data is not the backup's (above); the replaced data is at $ASIDE"
  echo "  Restored data is live at $DATA"
fi

echo "== 7. Launcher"
if [ "$(dirname "$TREAL")" = "$(cd "$APPS" && pwd -P)" ]; then NT=$(basename "$TREAL"); else NT=$TREAL; fi
tmp=$APPS/.vermilian.AppImage.new-$STAMP
ln -s "$NT" "$tmp"
mv -T "$tmp" "$LAUNCHER"
[ "$(rc_resolve "$LAUNCHER")" = "$TREAL" ] || die "the launcher does not resolve to $TREAL"
echo "Launcher now resolves to: $TREAL"
echo "Nothing was deleted: every build, link target and backup is where it was."
