#!/usr/bin/env bash
# Rehearse Restore to before migration on a copy of a Vermilian profile (VERM-253, ADR-0015 D10).
#
# Kevin runs this; an agent runs it only on synthetic profiles. It proves, on real local data and
# never on the live directory, that moving the workspaces to this computer and restoring puts
# every file back byte for byte. It opens no window and starts no Vermilian.
#
#   copy --from <data dir> --to <new dir>   with Vermilian quit: copies the eight files a rehearsal
#                                           needs into <new dir>/profile and verifies them
#   run  --copy <dir> [--evidence <new dir>]  rehearses on throwaway copies of that copy, three
#                                           times (uninterrupted, and killed at two points)
#
# WHAT THE COPY HOLDS. The credential stores are not copied, but the settings and database files
# are, and they may hold sensitive information: names, addresses, notes, credential commands and
# paths. Treat <new dir> as private. Everything the rehearsal makes from the profile stays inside
# it (throwaway copies, temporary files, private.log), so removing it removes all of it. The exact
# command is printed. Everything is created owner-only: directories 0700, files 0600.
#
# WHAT IT CANNOT DO. The rehearsal runs in Node with an empty environment, under Node's permission
# model (no command can be started; no file outside <new dir> and the evidence can be read through
# Node), with outgoing connections refused, and in a network namespace without a network. So no
# tracker is contacted and no credential source runs. It checks all of that before using any data.
#
# WHAT IT DOES NOT PROVE. YouTrack's configuration articles are generated ones. It tests the local
# move and recovery, not the migration of the actual remote articles.
#
# Evidence (default ~/evidence/VERM-253/<UTC>-rehearsal/): the commit, file names, row counts and
# results. No content, no checksums. Exit 0: every file identical. Anything else is a failure.
#
# VERMILIAN_FIXTURE_HOME (tests only, under /tmp) stands in for $HOME.
set -euo pipefail
umask 077
ulimit -c 0

die() { echo "ERROR: $*" >&2; exit 1; }
HERE=$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MARKER=.vermilian-rehearsal-copy
SUMS=profile.sha256
FILES=(workspace-config.json active-workspace.json app-config.json workspace-storage.json
       runway-metadata.sqlite vermilian-state.sqlite vermilian-installation.json vermilian-state-initialized.json)
RUNS=(uninterrupted after-app-config.json after-vermilian-state.sqlite)

FIXTURE=${VERMILIAN_FIXTURE_HOME:-}
if [ -n "$FIXTURE" ]; then
  case $FIXTURE in */../*|*/..) die "VERMILIAN_FIXTURE_HOME must be a plain path";; /tmp/*) ;; *) die "VERMILIAN_FIXTURE_HOME must be under /tmp";; esac
  H=$FIXTURE; echo "*** FIXTURE MODE: home is $H ***"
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
# Anything another account could read, write or enter.
not_private() { find "$1" \( -perm -001 -o -perm -002 -o -perm -004 -o -perm -010 -o -perm -020 -o -perm -040 \) ! -type l 2>/dev/null | head -1; }
cleanup_command() { printf 'rm -rf -- %q' "$1"; }

running() {
  if [ -n "$FIXTURE" ]; then [ -e "$H/.vermilian-running" ] && echo fixture; return 0; fi
  pgrep -f -i -- '(\.mount_vermil|/applications/[^ ]*vermilian[^ /]*\.appimage|/usr/lib/vermilian/vermilian|Vermilian\.app/Contents/MacOS)' || true
}

copy() {
  local from="" to="" f s names=()
  while [ $# -gt 0 ]; do case $1 in --from) from=${2:?}; shift 2;; --to) to=${2:?}; shift 2;; *) die "unknown option $1";; esac; done
  [ -n "$from" ] && [ -n "$to" ] || die "copy needs --from and --to"
  from=$(absolute "$from"); to=$(absolute "$to")
  refuse_live "$to"
  [ -z "$(running)" ] || die "Vermilian is running. Quit it from its menu, wait for it to close, and rerun. Nothing was copied."
  [ -d "$from" ] || die "$from is not a directory"
  from=$(cd -P "$from" && pwd)
  [ ! -e "$to" ] && [ ! -L "$to" ] || die "$to already exists. If it is from an earlier rehearsal, remove it first:  $(cleanup_command "$to")"
  mkdir -p "$(dirname "$to")"
  to=$(cd -P "$(dirname "$to")" && pwd)/$(basename "$to")
  refuse_live "$to"
  case "$to/" in "$from"/*) die "the copy may not be inside the profile";; esac
  [ -f "$from/vermilian-state.sqlite" ] || die "$from holds no vermilian-state.sqlite, so it is not a profile this can rehearse"
  if compgen -G "$from/timer-state.json" >/dev/null || compgen -G "$from/timer-recovery-*.json" >/dev/null; then
    die "a timer is running, or a worklog is held or uncertain. Resolve it in Vermilian, quit, and rerun. Nothing was copied."
  fi
  mkdir "$to" "$to/profile"
  echo "To remove everything this rehearsal makes from the profile, at any time:  $(cleanup_command "$to")"
  for f in "${FILES[@]}"; do
    for s in "" -wal -journal; do
      case $f$s in *.json-*) continue;; esac
      [ -e "$from/$f$s" ] || continue
      # A redirection, so the file is owner-only from its first byte whatever the original's mode is.
      cat < "$from/$f$s" > "$to/profile/$f$s"
      names+=("$f$s")
    done
  done
  for f in "${names[@]}"; do
    cmp -s "$from/$f" "$to/profile/$f" || die "$f did not copy exactly, or changed meanwhile. Remove the copy and start again."
  done
  [ -z "$(running)" ] || die "Vermilian was started during the copy. Quit it, remove the copy and start again."
  (cd "$to/profile" && sha "${names[@]}") > "$to/$SUMS"
  [ -z "$(not_private "$to")" ] || die "the copy is not owner-only"
  : > "$to/$MARKER"
  echo "Copied, and verified byte for byte: ${#names[@]} files"
}

run() {
  local copy="" evidence="" name rc=0 network=shared node commit mode="" isolate=()
  while [ $# -gt 0 ]; do case $1 in --copy) copy=${2:?}; shift 2;; --evidence) evidence=${2:?}; shift 2;; *) die "unknown option $1";; esac; done
  [ -n "$copy" ] || die "run needs --copy"
  copy=$(absolute "$copy")
  refuse_live "$copy"
  [ -d "$copy" ] || die "$copy is not a directory"
  copy=$(cd -P "$copy" && pwd)
  refuse_live "$copy"
  [ -e "$copy/$MARKER" ] || die "$copy was not made by this script's copy step. Nothing was done."
  [ -O "$copy" ] && [ -z "$(not_private "$copy")" ] || die "$copy is not owner-only. Make a new copy."
  (cd "$copy/profile" && sha -c "../$SUMS" >/dev/null 2>&1) || die "$copy changed since it was made. Make a new copy."
  [ -d "$HERE/../node_modules" ] || die "dependencies are missing: run pnpm install --frozen-lockfile in $(cd "$HERE/.." && pwd)"
  node=$(node -p process.execPath 2>/dev/null) || die "node is not on PATH"
  commit=$(git -C "$HERE" rev-parse HEAD 2>/dev/null || echo unknown)
  [ -z "$(git -C "$HERE" status --porcelain 2>/dev/null)" ] || commit="$commit with uncommitted changes"

  # No network at all: required for real data. Some test machines do not allow it; the refusals inside Node still apply there.
  if command -v unshare >/dev/null && unshare -rn true 2>/dev/null; then network=none; isolate=(unshare -rn)
  elif [ -z "$FIXTURE" ]; then die "this computer cannot isolate the network (unshare -rn), so the rehearsal does not run"
  fi

  evidence=$(absolute "${evidence:-$H/evidence/VERM-253/$(date -u +%Y%m%dT%H%M%SZ)-rehearsal}")
  case "$evidence/" in "$copy"/*) die "the evidence may not be inside the copy";; esac
  refuse_live "$evidence"
  mkdir -p "$(dirname "$evidence")"
  mkdir "$evidence" || die "$evidence must be a new directory"
  evidence=$(cd -P "$evidence" && pwd)

  WORK=$(mktemp -d "$copy/work-XXXXXX")
  if [ -z "$FIXTURE" ] || [ ! -e "$H/.keep-work" ]; then trap 'rm -rf -- "$WORK"' EXIT; fi
  mkdir "$WORK/tmp" "$WORK/bundle"
  : > "$copy/private.log"
  # Built before any profile data is in reach, from this checkout.
  (cd "$HERE/.." && TMPDIR=$WORK/tmp OUT=$WORK/bundle "$node" --input-type=module -e '
    import { build } from "vite";
    await build({ configFile: false, envFile: false, logLevel: "error", define: { __VERMILIAN_E2E_BUILD__: "false" }, ssr: { noExternal: true },
      build: { ssr: "scripts/rehearse-migration-restore.entry.ts", outDir: process.env.OUT, emptyOutDir: false, target: "node24",
        rollupOptions: { output: { entryFileNames: "rehearsal.mjs", format: "es" } } } });
  ') >> "$copy/private.log" 2>&1 || die "the rehearsal could not be built; see $copy/private.log"
  for name in "${RUNS[@]}"; do
    mkdir "$WORK/run-$name"
    # shellcheck disable=SC2094
    for f in "$copy"/profile/*; do cat < "$f" > "$WORK/run-$name/$(basename "$f")"; done
  done
  if [ -n "$FIXTURE" ] && [ -e "$H/.probe-sandbox" ]; then mode=probe; fi

  echo "Rehearsing on throwaway copies (no window, no network, no commands)…"
  (cd "$WORK" && "${isolate[@]}" env -i HOME="$WORK/tmp" TMPDIR="$WORK/tmp" NODE_NO_WARNINGS=1 "$node" --permission \
    --allow-fs-read="$WORK" --allow-fs-write="$WORK" --allow-fs-read="$evidence" --allow-fs-write="$evidence" \
    "$WORK/bundle/rehearsal.mjs" "$WORK" "$evidence" "$network" "$commit" "$H" "$mode") >> "$copy/private.log" 2>&1 || rc=$?

  (cd "$copy/profile" && sha -c "../$SUMS" >/dev/null 2>&1) || { echo "FAIL  the copy itself changed"; rc=1; }
  # Every summary must exist and say so: a run that did not happen is not a pass.
  for name in "${RUNS[@]}"; do
    if grep -q '^  "pass": true,$' "$evidence/summary-$name.json" 2>/dev/null; then echo "PASS  $name: every file restored byte for byte"
    else echo "FAIL  $name"; rc=1; fi
  done
  [ -z "$(not_private "$copy")$(not_private "$evidence")" ] || { echo "FAIL  something is not owner-only"; rc=1; }
  echo "Evidence (no profile content): $evidence"
  if [ "$rc" -ne 0 ]; then die "the rehearsal failed. The reason is in $copy/private.log, which may quote real data: do not share it."; fi
  echo "REHEARSAL PASSED at commit $commit"
  echo "Remove the copy when you no longer need it:  $(cleanup_command "$copy")"
}

case "${1:-}" in
  copy|run) c=$1; shift; "$c" "$@";;
  *) die "usage: see the comment at the top of $0";;
esac
