#!/usr/bin/env bash
# Regression test for mac-preview.sh's restore guard (VERM-221).
#
# `--restore-data` must refuse, changing nothing, when the current data or the backup holds a
# timer file (timer-state.json or timer-recovery-*.json): restoring an older copy can log time
# twice, and a build from before VERM-206/207 re-sends held time (RUNBOOK.md, "Timer recovery").
#
# Exercises the guard functions in a temporary directory; no app data is read or written. Runs on
# Linux and macOS. Run: bash app/scripts/mac-preview-restore-guard.test.sh

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=mac-preview.sh
source "$HERE/mac-preview.sh"   # defines the functions, then returns before doing anything
set +e

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/     /'; }

fresh() { rm -rf "$WORK/live" "$WORK/backup"; mkdir -p "$WORK/live" "$WORK/backup"; echo '{}' > "$WORK/live/app-config.json"; echo '{}' > "$WORK/backup/app-config.json"; }
guard() { ( refuse_restore_over_timer_time "$WORK/live" "$WORK/backup" ) 2>&1; }

fresh
out=$(guard); rc=$?
[ $rc -eq 0 ] && ok "no timer files: restore allowed" || bad "no timer files: restore allowed" "rc=$rc $out"

for f in timer-state.json timer-recovery-abc.json timer-recovery-abc.claimed-123.json; do
  fresh; echo '{"phase":"held"}' > "$WORK/live/$f"
  out=$(guard); rc=$?
  { [ $rc -ne 0 ] && grep -q "not resolved yet" <<<"$out" && grep -q "$f" <<<"$out"; } \
    && ok "live $f: refused and named" || bad "live $f: refused and named" "rc=$rc $out"
  fresh; echo '{}' > "$WORK/backup/$f"
  out=$(guard); rc=$?
  { [ $rc -ne 0 ] && grep -q "backup holds timer time" <<<"$out" && grep -q "$f" <<<"$out"; } \
    && ok "backup $f: refused and named" || bad "backup $f: refused and named" "rc=$rc $out"
done

fresh; mkdir -p "$WORK/live/sub"; echo '{}' > "$WORK/live/sub/timer-state.json"; echo '{}' > "$WORK/live/timer-notes.json"
out=$(guard); rc=$?
[ $rc -eq 0 ] && ok "only top-level timer files count" || bad "only top-level timer files count" "rc=$rc $out"

fresh; out=$( ( refuse_restore_over_timer_time "$WORK/missing" "$WORK/backup" ) 2>&1 ); rc=$?
[ $rc -eq 0 ] && ok "missing live directory: allowed" || bad "missing live directory: allowed" "rc=$rc $out"

# The restore path calls the guard before it stages or moves anything.
g=$(grep -n 'refuse_restore_over_timer_time "\$APP_DATA"' "$HERE/mac-preview.sh" | cut -d: -f1)
s=$(grep -n 'STAGED="\$PARENT/.Vermilian.restore' "$HERE/mac-preview.sh" | cut -d: -f1)
{ [ -n "$g" ] && [ -n "$s" ] && [ "$g" -lt "$s" ]; } && ok "restore checks before staging" || bad "restore checks before staging" "guard line=$g staging line=$s"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
