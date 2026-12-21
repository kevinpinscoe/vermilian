#!/usr/bin/env bash
# Rehearse Restore to before migration on a copy of a Vermilian profile (VERM-253, ADR-0015 D10).
#
# Kevin runs this; an agent runs it only on synthetic profiles. It proves, on real local data and
# never on the live directory, that moving the workspaces to this computer and restoring puts
# every file back byte for byte. It opens no window, starts no Vermilian, contacts no tracker and
# reads no credential: YouTrack's configuration articles are replaced by generated ones.
#
#   copy --from <data dir> --to <new dir>   with Vermilian quit: copies the eight files a rehearsal
#                                           needs (never credentials) and verifies the copies
#   run  --copy <dir> [--evidence <dir>]    rehearses on throwaway copies of that copy, three times
#                                           (uninterrupted, and killed at two points), then removes
#                                           them. The copy itself is left unchanged.
#
# `run` accepts only a directory made by `copy`, and neither accepts a live profile as its target.
# Evidence (default ~/evidence/VERM-253/<UTC>-rehearsal/): file names, sizes, SHA-256 sums and row
# counts, no content. Exit 0: every file identical. Anything else is a failure, with the reason.
#
# VERMILIAN_FIXTURE_HOME (tests only, under /tmp) stands in for $HOME.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }
HERE=$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MARKER=.vermilian-rehearsal-copy
SUMS=rehearsal-copy.sha256
FILES=(workspace-config.json active-workspace.json app-config.json workspace-storage.json
       runway-metadata.sqlite vermilian-state.sqlite vermilian-installation.json vermilian-state-initialized.json)

if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then
  case $VERMILIAN_FIXTURE_HOME in /tmp/*) ;; *) die "VERMILIAN_FIXTURE_HOME must be under /tmp";; esac
  H=$VERMILIAN_FIXTURE_HOME; echo "*** FIXTURE MODE: home is $H ***"
else
  H=$HOME
fi
sha() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

# By name alone, before anything in the directory is looked at.
refuse_live() {
  case "$1/" in
    */.config/[Vv]ermilian*/*|*"/Application Support/"[Vv]ermilian*/*) die "$1 is a live Vermilian profile. Nothing was done.";;
  esac
}
absolute() { case $1 in /*) printf '%s' "${1%/}";; *) printf '%s/%s' "$PWD" "${1%/}";; esac; }

running() {
  if [ -n "${VERMILIAN_FIXTURE_HOME:-}" ]; then [ -e "$H/.vermilian-running" ] && echo fixture; return 0; fi
  pgrep -f -i -- '(\.mount_vermil|/applications/[^ ]*vermilian[^ /]*\.appimage|/usr/lib/vermilian/vermilian|Vermilian\.app/Contents/MacOS)' || true
}

copy() {
  local from="" to="" f s
  while [ $# -gt 0 ]; do case $1 in --from) from=${2:?}; shift 2;; --to) to=${2:?}; shift 2;; *) die "unknown option $1";; esac; done
  [ -n "$from" ] && [ -n "$to" ] || die "copy needs --from and --to"
  from=$(absolute "$from"); to=$(absolute "$to")
  refuse_live "$to"
  [ -z "$(running)" ] || die "Vermilian is running. Quit it from its menu, wait for it to close, and rerun. Nothing was copied."
  [ -d "$from" ] || die "$from is not a directory"
  from=$(cd -P "$from" && pwd)
  [ ! -e "$to" ] || die "$to already exists. Name a new directory."
  mkdir -p "$(dirname "$to")"
  to=$(cd -P "$(dirname "$to")" && pwd)/$(basename "$to")
  refuse_live "$to"
  case "$to/" in "$from"/*) die "the copy may not be inside the profile";; esac
  [ -f "$from/vermilian-state.sqlite" ] || die "$from holds no vermilian-state.sqlite, so it is not a profile this can rehearse"
  if compgen -G "$from/timer-state.json" >/dev/null || compgen -G "$from/timer-recovery-*.json" >/dev/null; then
    die "a timer is running, or a worklog is held or uncertain. Resolve it in Vermilian, quit, and rerun. Nothing was copied."
  fi
  (umask 077 && mkdir "$to")
  for f in "${FILES[@]}"; do
    for s in "" -wal -journal; do
      case $f$s in *.sqlite-*|*.sqlite|*.json) ;; *) continue;; esac
      [ -e "$from/$f$s" ] || continue
      cp -p "$from/$f$s" "$to/$f$s"
      cmp -s "$from/$f$s" "$to/$f$s" || die "$f$s did not copy exactly; $to is incomplete"
    done
  done
  (cd "$to" && sha ./* > "../.$(basename "$to").sums" && mv "../.$(basename "$to").sums" "$SUMS")
  : > "$to/$MARKER"
  echo "Copied and verified: $to"
}

run() {
  local copy="" evidence="" point work rc=0 f
  while [ $# -gt 0 ]; do case $1 in --copy) copy=${2:?}; shift 2;; --evidence) evidence=${2:?}; shift 2;; *) die "unknown option $1";; esac; done
  [ -n "$copy" ] || die "run needs --copy"
  copy=$(absolute "$copy")
  refuse_live "$copy"
  [ -d "$copy" ] || die "$copy is not a directory"
  copy=$(cd -P "$copy" && pwd)
  refuse_live "$copy"
  [ -e "$copy/$MARKER" ] || die "$copy was not made by this script's copy step. Nothing was done."
  (cd "$copy" && sha -c "$SUMS" >/dev/null 2>&1) || die "$copy changed since it was made. Make a new copy."
  [ -d "$HERE/../node_modules" ] || die "dependencies are missing: run pnpm install --frozen-lockfile in $(cd "$HERE/.." && pwd)"
  command -v pnpm >/dev/null || die "pnpm is not on PATH"
  evidence=${evidence:-$H/evidence/VERM-253/$(date -u +%Y%m%dT%H%M%SZ)-rehearsal}
  mkdir -p "$evidence"; evidence=$(cd -P "$evidence" && pwd)

  work=$(mktemp -d "$copy.work-XXXXXX")
  # shellcheck disable=SC2064
  trap "rm -rf -- '$work'" EXIT
  for point in uninterrupted after-app-config.json after-vermilian-state.sqlite; do
    mkdir "$work/run-$point"
    for f in "$copy"/*; do [ "$(basename "$f")" = "$SUMS" ] || cp -p "$f" "$work/run-$point/"; done
  done
  echo "Rehearsing on throwaway copies (no window, no tracker)…"
  (cd "$HERE/.." && VERMILIAN_REHEARSAL_DIR=$work VERMILIAN_REHEARSAL_EVIDENCE=$evidence \
    pnpm vitest run src/main/services/migrationRestore.test.ts -t 'rehearsal on a copied profile') > "$evidence/rehearsal.log" 2>&1 || rc=$?
  cp "$copy/$SUMS" "$evidence/"
  (cd "$copy" && sha -c "$SUMS" >/dev/null 2>&1) || { echo "FAIL: the copy itself changed"; rc=1; }
  # Every summary must exist and say so: a run that skipped its tests is not a pass.
  for point in uninterrupted after-app-config.json after-vermilian-state.sqlite; do
    if grep -q '^  "pass": true,$' "$evidence/summary-$point.json" 2>/dev/null; then echo "PASS  $point: every file restored byte for byte"
    else echo "FAIL  $point"; rc=1; fi
  done
  echo "Evidence: $evidence"
  if [ "$rc" -ne 0 ]; then tail -40 "$evidence/rehearsal.log"; die "the rehearsal failed"; fi
  echo "REHEARSAL PASSED"
}

case "${1:-}" in
  copy|run) c=$1; shift; "$c" "$@";;
  *) die "usage: see the comment at the top of $0";;
esac
