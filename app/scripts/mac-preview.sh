#!/usr/bin/env bash
set -euo pipefail
# Build and install a local Vermilian preview on a Mac (VERM-210).
#
# The person who owns the Mac runs this, from any directory, by its absolute path in a clone: it builds from a commit
# already merged into origin/main and installs the result for daily use. It publishes nothing,
# tags nothing and never reads, restores or overwrites the shared YouTrack configuration.
#
#   bash /path/to/vermilian/app/scripts/mac-preview.sh            build origin/main, check it, back up data, install
#   bash /path/to/vermilian/app/scripts/mac-preview.sh --check    preconditions only; changes nothing
#
# Steps, each verified before the next:
#   0. Preconditions: macOS on Apple silicon, Node 24.15.0 and pnpm 11.5.0, the commit is on
#      origin/main, Vermilian is not running, disk space.
#   1. Build in a temporary detached worktree, with an empty private pnpm store and pnpm's
#      side-effects cache off, so nothing built earlier can hide a native build (VERM-195).
#      `pnpm make:preview` stamps channel `preview` and the commit into the app.
#   2. Checks: inspect-package.mjs --require-no-native-build (no node-gyp run, no Node headers
#      download, no native addon, no node-tar in the package) and inspect-macos-zip.mjs (the ZIP
#      unpacks to the packaged app exactly); the commit is in the app bundle.
#   3. Backup of ~/Library/Application Support/Vermilian, verified file by file (type, mode,
#      SHA-256) with every SQLite database passing PRAGMA integrity_check.
#   4. Install: ~/Applications/Vermilian-preview-<commit>/Vermilian.app, and the link
#      ~/Applications/Vermilian Preview.app pointing at it. /Applications/Vermilian.app (the
#      Homebrew Cask, stable) is left exactly as it is.
#
# Both apps use the same data directory. Run one of them at a time. The workspace
# configuration is edited on one computer at a time (VERM-208): while the preview runs here,
# make no workspace changes on the other computer.
#
# Rollback: quit the preview and start /Applications/Vermilian.app. Check first that it can open
# the current data (VERM-250: refused when the data's minimum build is above the app's DATA_BUILD,
# or unknown):
#   bash /path/to/vermilian/app/scripts/mac-preview.sh --rollback-check [--target <app>]
# To put the local data back as it was, quit Vermilian, complete a worklog reconciliation record
# (print one with --worklog-template <backup-dir>) and run:
#   bash /path/to/vermilian/app/scripts/mac-preview.sh --restore-data <backup-dir> --worklogs <record> [--target <app>]
# The target is the app that will open the restored data (default /Applications/Vermilian.app).
# The restore refuses, changing nothing, in this order (ADR-0015 D10): the backup does not verify
# or needs a newer build than the target; the current data holds any timer file (VERM-221); the
# backup does; the worklogs submitted since the backup are not listed from the trackers and
# confirmed in the record; a tracker was unreachable or a worklog is unmatched or uncertain.
# Before going back to a build without VERM-206/207, settle every Time not logged and Was this
# time logged? entry in the preview: an older build re-sends held time on its own. Restoring data
# never reverses a worklog already submitted. The restored directory holds the backup's verified
# workspace-config.json; the current one stays with the replaced data and is not used.
#
# Every command the script prints for you to run uses its own absolute path, so it works from
# whatever directory your shell is in (VERM-212).
# The stable build reads a shared-membership configuration but cannot save changes to it.

# Fixture mode (tests only): every path under VERMILIAN_FIXTURE_HOME, which must be under /tmp.
if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then
  case $VERMILIAN_FIXTURE_HOME in /tmp/*) HOME=$VERMILIAN_FIXTURE_HOME;; *) echo "ERROR: VERMILIAN_FIXTURE_HOME must be under /tmp" >&2; exit 1;; esac
fi
SYSTEM_APP="${VERMILIAN_FIXTURE_SYSTEM_APPS:-/Applications}/Vermilian.app"
# shellcheck source=rollback-compat.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/rollback-compat.sh"
APP_DATA="$HOME/Library/Application Support/Vermilian"
STATE="$HOME/Library/Application Support/vermilian-preview"
APPS="$HOME/Applications"
LINK="$APPS/Vermilian Preview.app"
WANT_NODE=v24.15.0
WANT_PNPM=11.5.0
STAMP=$(date -u +%Y%m%dT%H%M%SZ)-$$

die() { echo "ERROR: $*" >&2; exit 1; }
# Absolute path of this script, for the commands it prints (they must work from any directory).
SELF="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"
say() { echo "== $*"; }

# Point the link <link> at <target> (relative to the link's directory), replacing an existing
# link, and check the result: the link names the target, and no temporary link was left behind
# inside a bundle beside it (VERM-216).
replace_link() {  # <target> <link>
  local target=$1 link=$2 tmp="$2.tmp-$$" stray
  ln -sfn "$target" "$tmp"
  # -h: when <link> is already a link to a directory (every install after the first), replace
  # it. Without -h, macOS mv follows it and moves the new link inside the old bundle.
  mv -fh "$tmp" "$link"
  [ "$(readlink "$link")" = "$target" ] || die "the preview link is wrong: $(readlink "$link")"
  stray=$(find "$(dirname "$link")" -mindepth 2 -maxdepth 3 -name "$(basename "$link").tmp-*" -print -quit)
  [ -z "$stray" ] || die "a temporary link was left inside a bundle: $stray"
}

# Timer files in data directory <dir>: the running timer's checkpoint and recovery files, held or
# awaiting "Was this time logged?" (RUNBOOK.md, "Timer recovery"). Prints their names, one per line.
timer_files() {  # <dir>
  [ -d "$1" ] || return 0
  find "$1" -maxdepth 1 -type f \( -name 'timer-state.json' -o -name 'timer-recovery-*.json' \) -exec basename {} \; | LC_ALL=C sort
}

# A restore must not put timer time back, or replace time that is still unresolved: an older copy
# can log time twice, and a build from before VERM-206/207 re-sends held time on its own
# (RUNBOOK.md, "Downgrading while held time ... is unsafe"). Refuses, changing nothing, when the
# current data or the backup holds any timer file.
refuse_restore_over_timer_time() {  # <current-data-dir> <backup-data-dir>
  local live backup
  live=$(timer_files "$1"); backup=$(timer_files "$2")
  if [ -n "$live" ]; then
    die "the current data holds timer time that is not resolved yet:
$(printf '%s\n' "$live" | sed 's/^/    /')
  Start the preview and settle it first (Time not logged / Was this time logged?, or stop the timer),
  quit, and rerun. Nothing was changed."
  fi
  if [ -n "$backup" ]; then
    die "the backup holds timer time from when it was made:
$(printf '%s\n' "$backup" | sed 's/^/    /')
  Restoring it could log that time again if it has been logged since. Nothing was changed."
  fi
}

# Sourced (by app/scripts/mac-preview.test.sh): define the functions above and stop here.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

MODE=install
RESTORE=""; WORKLOGS=""; TARGET=$SYSTEM_APP
USAGE="usage: bash \"$SELF\" [--check | --rollback-check [--target <app>] | --worklog-template <backup-dir> | --restore-data <backup-dir> --worklogs <record> [--target <app>]]"
while [ $# -gt 0 ]; do
  case $1 in
    --check) MODE=check; shift;;
    --rollback-check) MODE=rollback-check; shift;;
    --worklog-template) rc_worklog_template "${2:?$USAGE}"; exit 0;;
    --restore-data) MODE=restore; RESTORE=${2:?$USAGE}; RESTORE=${RESTORE%/}; shift 2;;
    --worklogs) WORKLOGS=${2:?$USAGE}; shift 2;;
    --target) TARGET=${2:?$USAGE}; TARGET=${TARGET%/}; shift 2;;
    *) die "$USAGE";;
  esac
done

require_not_running() {
  if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then
    [ ! -e "$HOME/.vermilian-running" ] || die "Vermilian is running (fixture). Nothing was changed."
    return 0
  fi
  if pgrep -x Vermilian >/dev/null 2>&1; then
    die "Vermilian is running. Quit it from its menu (Vermilian > Quit), wait for it to close, then rerun. Nothing was changed."
  fi
}

# One line per entry: type, permission bits, path, and the SHA-256 (files) or target (links).
manifest() {
  local root=$1
  ( cd "$root" && find . | LC_ALL=C sort | while IFS= read -r p; do
      if [ -L "$p" ]; then printf 'l %s %s -> %s\n' "$(rc_mode "$p")" "$p" "$(readlink "$p")"
      elif [ -d "$p" ]; then printf 'd %s %s\n' "$(rc_mode "$p")" "$p"
      elif [ -f "$p" ]; then printf 'f %s %s %s\n' "$(rc_mode "$p")" "$p" "$(rc_sha256 "$p")"
      else printf 'o %s\n' "$p"
      fi
    done )
}

verify_copy() {  # <manifest-file> <dir>
  local tmp; tmp=$(mktemp)
  manifest "$2" > "$tmp"
  if ! cmp -s "$1" "$tmp"; then
    diff "$1" "$tmp" | head -20 >&2
    rm -f "$tmp"; return 1
  fi
  rm -f "$tmp"
  local n=0 bad=0 db
  while IFS= read -r -d '' db; do
    n=$((n + 1))
    [ "$(sqlite3 -readonly "$db" 'PRAGMA integrity_check;' 2>&1)" = "ok" ] || { echo "  SQLite check failed: $db" >&2; bad=$((bad + 1)); }
  done < <(find "$2" -type f \( -name '*.sqlite' -o -name '*.db' \) -print0)
  echo "  Files match the manifest; SQLite databases checked: $n ok=$((n - bad)) failed=$bad"
  [ "$bad" -eq 0 ]
}

# The app that will open the data: identified from this repository, never run (VERM-250).
target_build() {  # <app>
  [ -d "$1" ] || die "the target app $1 does not exist"
  local repo; repo=${VERMILIAN_FIXTURE_REPO:-$(git -C "$(dirname "$SELF")" rev-parse --show-toplevel 2>/dev/null)} || die "run it from a clone of the vermilian repository"
  rc_identify "$(rc_resolve "$1")" "$repo"
  echo "  Target: $1 ($RC_VERSION, data build $RC_DATA_BUILD, pre-206 $RC_PRE206, pre-207 $RC_PRE207)"
  [ "$RC_DATA_BUILD" != unknown ] || die "the target app cannot be identified from this repository, so its compatibility is unknown; nothing changed"
}

# ---- App-only rollback check ---------------------------------------------------------------------
if [ "$MODE" = rollback-check ]; then
  say "Rollback check: can $TARGET open the current data?"
  target_build "$TARGET"
  rc_check_app_only "$APP_DATA" "$RC_DATA_BUILD" "$RC_STATE_SCHEMA" || die "do not start $TARGET on this data"
  live=$(timer_files "$APP_DATA")
  [ -z "$live" ] || die "the current data holds timer time that is not resolved yet; settle it in the preview first:
$(printf '%s\n' "$live" | sed 's/^/    /')"
  echo "OK: $TARGET can open the current data. Nothing was changed."
  exit 0
fi

# ---- Restore ------------------------------------------------------------------------------------
if [ "$MODE" = restore ]; then
  say "Restore local data from $RESTORE"
  require_not_running
  [ -f "$RESTORE/COMPLETE" ] && [ -f "$RESTORE/MANIFEST" ] && [ -d "$RESTORE/data" ] || die "$RESTORE is not a complete backup made by this script"
  # D10 data-restoring rollback checks, in order (VERM-250).
  verify_copy "$RESTORE/MANIFEST" "$RESTORE/data" || die "the backup no longer matches its manifest; nothing changed"
  target_build "$TARGET"
  rc_backup_pairing "$RESTORE/data" "$RC_DATA_BUILD" "$RC_STATE_SCHEMA" || die "restore refused (above); nothing changed"
  refuse_restore_over_timer_time "$APP_DATA" "$RESTORE/data"
  rc_check_worklogs "$RESTORE" "$WORKLOGS" || die "restore refused (above). Restoring local data never removes a submitted worklog; nothing changed"
  rc_cache_report "$APP_DATA" "$RESTORE/data"
  PARENT=$(dirname "$APP_DATA")
  STAGED="$PARENT/.Vermilian.restore-$STAMP"
  cp -Rp "$RESTORE/data" "$STAGED"
  verify_copy "$RESTORE/MANIFEST" "$STAGED" || { rm -rf "$STAGED"; die "the staged copy failed verification; nothing changed"; }
  require_not_running
  ASIDE="$PARENT/Vermilian.preview-$STAMP"
  [ ! -e "$ASIDE" ] || die "$ASIDE already exists"
  [ ! -e "$APP_DATA" ] || mv "$APP_DATA" "$ASIDE"
  if ! mv "$STAGED" "$APP_DATA"; then
    [ ! -e "$ASIDE" ] || mv "$ASIDE" "$APP_DATA"
    die "could not move the restored data into place; the previous data is back"
  fi
  rc_cache_restored "$APP_DATA" "$RESTORE/data" || die "the restored data is not the backup's (above); the data it replaced is at $ASIDE"
  echo "Restored. The data it replaced is kept at: $ASIDE (its workspace-config.json is not used)"
  exit 0
fi

# ---- 0. Preconditions ---------------------------------------------------------------------------
say "0. Preconditions"
[ "$(uname -s)" = Darwin ] || die "this script is for macOS"
[ "$(uname -m)" = arm64 ] || die "this script builds for Apple silicon (arm64)"
REPO=$(git -C "$(dirname "$SELF")" rev-parse --show-toplevel 2>/dev/null) || die "run it from a clone of the vermilian repository"
cd "$REPO"
RUN() { if command -v mise >/dev/null 2>&1 && [ -f "$REPO/mise.toml" ]; then mise exec -- "$@"; else "$@"; fi; }
[ "$(RUN node -v)" = "$WANT_NODE" ] || die "Node $WANT_NODE is required (found $(RUN node -v 2>/dev/null || echo none)); mise.toml pins it"
[ "$(RUN pnpm -v)" = "$WANT_PNPM" ] || die "pnpm $WANT_PNPM is required (found $(RUN pnpm -v 2>/dev/null || echo none)); mise.toml pins it"
command -v sqlite3 >/dev/null || die "sqlite3 is required (part of macOS)"
git fetch -q origin main || die "could not fetch origin/main"
COMMIT=$(git rev-parse origin/main)
SHORT=${COMMIT:0:7}
echo "  Building origin/main: $COMMIT"
require_not_running
[ -d "$APP_DATA" ] && echo "  Data directory: $APP_DATA ($(du -sh "$APP_DATA" | cut -f1))" || echo "  No data directory yet (first run)"
[ -e "$APPS/Vermilian-preview-$SHORT" ] && die "$APPS/Vermilian-preview-$SHORT already exists; this commit is installed already (move it aside to reinstall)"
FREE_KB=$(df -k "$HOME" | awk 'NR==2 {print $4}')
[ "$FREE_KB" -gt 4000000 ] || die "need about 4 GB free in your home volume (have $((FREE_KB / 1024)) MB)"
if [ -L "$LINK" ]; then echo "  Current preview link: $(readlink "$LINK")"; fi
[ ! -e "$LINK" ] || [ -L "$LINK" ] || die "$LINK exists and is not a link; refusing to replace it"
if [ "$MODE" = check ]; then
  echo "Preconditions OK. Nothing was changed."
  echo "To build and install:  bash \"$SELF\""
  exit 0
fi

mkdir -p "$STATE" && chmod 700 "$STATE"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/vermilian-preview.XXXXXX")
cleanup() { git -C "$REPO" worktree remove --force "$WORK/src" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
REPORT="$STATE/$SHORT"
mkdir -p "$REPORT" && chmod 700 "$REPORT"

# ---- 1. Build -----------------------------------------------------------------------------------
say "1. Build $SHORT (several minutes)"
git worktree add -q --detach "$WORK/src" "$COMMIT"
cd "$WORK/src/app"
RUN pnpm install --frozen-lockfile --config.side-effects-cache=false --store-dir "$WORK/store" 2>&1 | tee "$REPORT/pnpm-install.log" | tail -3
RUN pnpm make:preview 2>&1 | tee "$REPORT/make.log" | tail -3

# ---- 2. Checks ----------------------------------------------------------------------------------
say "2. Checks"
RUN node scripts/inspect-package.mjs --out "$REPORT" --install-log "$REPORT/pnpm-install.log" --require-no-native-build \
  || die "package inspection failed (see $REPORT/package-inspection.md); nothing installed"
ZIP=$(ls out/make/zip/darwin/arm64/Vermilian-darwin-arm64-*.zip)
APPDIR=$(ls -d out/Vermilian-darwin-arm64/Vermilian.app)
RUN node scripts/inspect-macos-zip.mjs --zip "$ZIP" --app "$APPDIR" --out "$REPORT" \
  || die "ZIP inspection failed (see $REPORT/macos-zip-inspection.md); nothing installed"
grep -q "$COMMIT" "$APPDIR/Contents/Resources/app.asar" || die "the app is not stamped with $COMMIT; nothing installed"
grep -q '"preview"' "$APPDIR/Contents/Resources/app.asar" || die "the app is not stamped channel preview; nothing installed"
SHA=$(shasum -a 256 < "$ZIP" | cut -d' ' -f1)
cp "$ZIP" "$REPORT/Vermilian-preview-$SHORT-darwin-arm64.zip"
chmod 600 "$REPORT"/*
echo "  No native build, no Node headers download, no node-tar in the package; ZIP matches the app"
echo "  Stamped: channel preview, commit $COMMIT"
echo "  ZIP SHA-256: $SHA"

# ---- 3. Backup ----------------------------------------------------------------------------------
say "3. Backup of local data"
require_not_running
BACKUP=""
if [ -d "$APP_DATA" ]; then
  mkdir -p "$STATE/backups" && chmod 700 "$STATE/backups"
  BACKUP="$STATE/backups/userdata-$STAMP"
  mkdir -m 700 "$BACKUP"
  manifest "$APP_DATA" > "$BACKUP/MANIFEST"
  cp -Rp "$APP_DATA" "$BACKUP/data"
  require_not_running
  verify_copy "$BACKUP/MANIFEST" "$BACKUP/data" || die "backup verification failed; nothing installed. Backup left at $BACKUP"
  date '+%Y-%m-%d %H:%M:%S %z' > "$BACKUP/COMPLETE"
  chmod 600 "$BACKUP/MANIFEST" "$BACKUP/COMPLETE"
  echo "  Backup verified: $BACKUP"
else
  echo "  No local data to back up"
fi

# ---- 4. Install ---------------------------------------------------------------------------------
say "4. Install"
mkdir -p "$APPS"
DEST="$APPS/Vermilian-preview-$SHORT"
STAGE=$(mktemp -d "$APPS/.Vermilian-preview-$SHORT.XXXXXX")
ditto -x -k "$REPORT/Vermilian-preview-$SHORT-darwin-arm64.zip" "$STAGE"
[ -x "$STAGE/Vermilian.app/Contents/MacOS/Vermilian" ] || { rm -rf "$STAGE"; die "unpacked app is incomplete; nothing installed"; }
mv "$STAGE" "$DEST"
replace_link "Vermilian-preview-$SHORT/Vermilian.app" "$LINK"
echo "  Installed: $DEST/Vermilian.app"
echo "  Link: $LINK -> Vermilian-preview-$SHORT/Vermilian.app"
echo "  Stable app untouched: /Applications/Vermilian.app"

echo
echo "Done. Start the preview with:  open \"$LINK\""
echo "Vermilian > About shows channel preview and commit $SHORT."
echo "Run one Vermilian at a time. Edit workspace configuration on one computer at a time."
echo "Build reports: $REPORT"
[ -z "$BACKUP" ] || echo "Data backup: $BACKUP"
[ -z "$BACKUP" ] || echo "  To restore it: bash \"$SELF\" --worklog-template \"$BACKUP\" > worklogs.txt, complete it, then"
[ -z "$BACKUP" ] || echo "  bash \"$SELF\" --restore-data \"$BACKUP\" --worklogs worklogs.txt"
