#!/usr/bin/env bash
# Harness for the rollback compatibility checks, the build inventory and the retirement procedure
# (VERM-250, ADR-0015 D10; AI-151). Every case runs against isolated fixture directories under a
# private temporary directory: fake builds, launcher symlinks, desktop entries, rollback scripts,
# a Dock dump, data directories with timer and worklog states, and a synthetic git history that
# stands in for the vermilian repository (tags, the VERM-206/207 fixes, previews with DATA_BUILD 1
# and 2). Nothing real is read or written: no application, profile, tracker or launcher.
#
# Pass: every refusal is observed with its reason and an unchanged fixture; every allowed path
# produces the expected result; the inventory is read-only; retirement never deletes.
# Run: bash app/scripts/rollback.test.sh   (Linux or macOS; needs git and sqlite3)

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
command -v sqlite3 >/dev/null || { echo "SKIP: sqlite3 not installed"; exit 0; }

ROOT=$(mktemp -d /tmp/vermilian-rollback-test.XXXXXX)
trap 'rm -rf "$ROOT"' EXIT
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; [ -z "${2:-}" ] || printf '%s\n' "$2" | sed 's/^/     /' | head -40; }
check() {  # <name> <condition-exit-status> [detail]
  if [ "$2" -eq 0 ]; then ok "$1"; else bad "$1" "${3:-}"; fi
}
sha() { if command -v sha256sum >/dev/null; then sha256sum < "$1" | cut -d' ' -f1; else shasum -a 256 < "$1" | cut -d' ' -f1; fi; }
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
# Snapshot of a tree: every entry with its type, mode, size/target and content hash.
snap() { ( cd "$1" && find . | LC_ALL=C sort | while IFS= read -r p; do
  if [ -L "$p" ]; then echo "L $p -> $(readlink "$p")"; elif [ -d "$p" ]; then echo "D $p $(mode "$p")"; else echo "F $p $(mode "$p") $(sha "$p")"; fi
done ); }
# Every regular file's hash, as a multiset: retirement may move files, never lose one.
hashes() { find "$1" -type f ! -name 'RETIRED-*.tsv' -print0 | while IFS= read -r -d '' f; do sha "$f"; done | LC_ALL=C sort; }

# ---- Synthetic repository ------------------------------------------------------------------------------
REPO=$ROOT/repo
git init -q "$REPO"
gitc() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git -C "$REPO" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c tag.gpgsign=false "$@"; }
mkdir -p "$REPO/app/src/shared"
commit() {  # <message> [DATA_BUILD]: commit, print the hash
  { echo "// storageActivation.ts fixture"; [ -z "${2:-}" ] || echo "export const DATA_BUILD = $2;"; echo "// $1"; } > "$REPO/app/src/shared/storageActivation.ts"
  gitc add -A >/dev/null; gitc commit -q -m "$1"; git -C "$REPO" rev-parse HEAD
}
commit v1.7.0 >/dev/null;       gitc tag v1.7.0
commit v1.8.1 >/dev/null;       gitc tag v1.8.1
C182=$(commit v1.8.2);           gitc tag v1.8.2
C190=$(commit v1.9.0);           gitc tag v1.9.0
F206=$(commit VERM-206)
F207=$(commit VERM-207)
P0=$(commit preview-0)
P1=$(commit preview-1 1)
P2=$(commit preview-2 2)
commit_state() {  # <message> <DATA_BUILD> <STATE_SCHEMA_VERSION>: a commit whose stateDb.ts names its schema
  mkdir -p "$REPO/app/src/main/services"
  echo "export const STATE_SCHEMA_VERSION = $3;" > "$REPO/app/src/main/services/stateDb.ts"
  commit "$1" "$2"
}
P4=$(commit_state preview-schema4 1 4)
P5=$(commit_state preview-schema5 1 5)
P6=$(commit_state preview-schema-unparsable 1 x)  # its state schema cannot be determined
export VERMILIAN_FIXTURE_REPO=$REPO VERMILIAN_FIXTURE_VERM206=$F206 VERMILIAN_FIXTURE_VERM207=$F207
: "$C182" "$C190"

# shellcheck source=rollback-compat.sh
source "$HERE/rollback-compat.sh"
RC_VERM206=$F206; RC_VERM207=$F207

# ---- Data fixtures -------------------------------------------------------------------------------------
state_db() {  # <dir> <user_version> [minimum|none|bad]
  local db=$1/vermilian-state.sqlite
  sqlite3 "$db" "PRAGMA user_version = $2;"
  if [ "$2" -ge 4 ]; then
    sqlite3 "$db" "CREATE TABLE compatibility (singleton INTEGER PRIMARY KEY, minimum_build, recorded_at TEXT);"
    case ${3:-none} in
      none) ;;
      bad) sqlite3 "$db" "INSERT INTO compatibility VALUES (1, 'x', 'now');";;
      *) sqlite3 "$db" "INSERT INTO compatibility VALUES (1, $3, 'now');";;
    esac
  fi
}
machine_local() { printf '{"schema":2,"mode":"machine-local","operationId":"op-1","minimum_build":%s}\n' "$2" > "$1/workspace-storage.json"; }
legacy() { echo '{"schema":1,"mode":"legacy"}' > "$1/workspace-storage.json"; }
data_dir() {  # <dir>: a legacy (pre-migration) data directory with a tracker and a cache
  mkdir -p "$1"
  echo '{"youtrackUrl":"https://yt.example.invalid/"}' > "$1/app-config.json"
  echo '{"workspaces":[{"id":"w1","jiraConnection":{"siteUrl":"https://jira.example.invalid","email":"e","credentialRef":null}}]}' > "$1/workspace-config.json"
  legacy "$1"; state_db "$1" 3
  sqlite3 "$1/runway-metadata.sqlite" "CREATE TABLE t (a); INSERT INTO t VALUES (1);"
}

# ---- 1. Data minimum ----------------------------------------------------------------------------------
D=$ROOT/min; mkdir -p "$D"
[ "$(rc_data_minimum "$D")" = 0 ]; check "minimum: empty data directory has none (0)" $?
legacy "$D"; [ "$(rc_data_minimum "$D")" = 0 ]; check "minimum: legacy storage file is 0" $?
machine_local "$D" 3; [ "$(rc_data_minimum "$D")" = 3 ]; check "minimum: machine-local minimum_build 3" $?
for v in 0 1.5 '"2"' null; do
  machine_local "$D" "$v"; r=$(rc_data_minimum "$D")
  case $r in unknown:*) ok "minimum: machine-local minimum_build $v is unknown (fails closed)";; *) bad "minimum: machine-local minimum_build $v" "$r";; esac
done
echo '{"schema":2,"mode":"machine-local"}' > "$D/workspace-storage.json"
case $(rc_data_minimum "$D") in unknown:*) ok "minimum: machine-local without minimum_build is unknown";; *) bad "minimum: machine-local without minimum_build";; esac
echo '{not json' > "$D/workspace-storage.json"
case $(rc_data_minimum "$D") in unknown:*) ok "minimum: corrupt storage file is unknown";; *) bad "minimum: corrupt storage file";; esac
legacy "$D"; state_db "$D" 3; [ "$(rc_data_minimum "$D")" = 0 ]; check "minimum: state schema 3 predates the record (0)" $?
rm -f "$D/vermilian-state.sqlite"; state_db "$D" 4 2; [ "$(rc_data_minimum "$D")" = 2 ]; check "minimum: state schema 4 record 2" $?
machine_local "$D" 5; [ "$(rc_data_minimum "$D")" = 5 ]; check "minimum: the higher of the two records" $?
legacy "$D"
for k in none bad; do
  rm -f "$D/vermilian-state.sqlite"; state_db "$D" 4 "$k"
  case $(rc_data_minimum "$D") in unknown:*) ok "minimum: state schema 4 record $k is unknown";; *) bad "minimum: state schema 4 record $k";; esac
done
rm -f "$D/vermilian-state.sqlite"; echo "not a database" > "$D/vermilian-state.sqlite"
case $(rc_data_minimum "$D") in unknown:*) ok "minimum: unreadable state database is unknown";; *) bad "minimum: unreadable state database";; esac

# A minimum held only in an uncheckpointed WAL is seen, and reading changes nothing (no -shm).
rm -f "$D/vermilian-state.sqlite"; state_db "$D" 4 1
( cd "$D" && sqlite3 vermilian-state.sqlite <<'EOF' >/dev/null
PRAGMA journal_mode = WAL;
PRAGMA wal_autocheckpoint = 0;
UPDATE compatibility SET minimum_build = 7;
.system cp vermilian-state.sqlite main.keep
.system cp vermilian-state.sqlite-wal wal.keep
EOF
mv main.keep vermilian-state.sqlite; mv wal.keep vermilian-state.sqlite-wal; rm -f vermilian-state.sqlite-shm )
before=$(snap "$D")
[ "$(sqlite3 "file:$D/vermilian-state.sqlite?immutable=1" 'SELECT minimum_build FROM compatibility')" = 1 ]; check "fixture: main file alone still says 1" $?
[ "$(rc_data_minimum "$D")" = 7 ]; check "minimum: WAL-only record 7 is detected" $?
[ "$before" = "$(snap "$D")" ] && [ ! -e "$D/vermilian-state.sqlite-shm" ]; check "minimum: reading leaves the database, WAL and sidecars untouched" $? "$(diff <(echo "$before") <(snap "$D"))"

# ---- 2. Build identity ---------------------------------------------------------------------------------
B=$ROOT/builds; mkdir -p "$B"
echo v190 > "$B/Vermilian-1.9.0-x64.AppImage"
rc_identify "$B/Vermilian-1.9.0-x64.AppImage" "$REPO"
[ "$RC_VERSION:$RC_DATA_BUILD:$RC_PRE206:$RC_PRE207" = "1.9.0:0:yes:yes" ]; check "identify: v1.9.0 is data build 0 and predates VERM-206/207" $? "$RC_VERSION:$RC_DATA_BUILD:$RC_PRE206:$RC_PRE207"
echo p0 > "$B/Vermilian-preview-${P0:0:7}-x64.AppImage"
rc_identify "$B/Vermilian-preview-${P0:0:7}-x64.AppImage" "$REPO"
[ "$RC_DATA_BUILD:$RC_PRE206:$RC_PRE207" = "0:no:no" ]; check "identify: a preview after VERM-206/207 without DATA_BUILD is 0" $?
echo p1 > "$B/Vermilian-preview-${P1:0:7}-x64.AppImage"
rc_identify "$B/Vermilian-preview-${P1:0:7}-x64.AppImage" "$REPO"
[ "$RC_COMMIT:$RC_DATA_BUILD" = "$P1:1" ]; check "identify: preview with DATA_BUILD 1" $?
echo x > "$B/Vermilian-custom.AppImage"
rc_identify "$B/Vermilian-custom.AppImage" "$REPO"
[ "$RC_DATA_BUILD" = unknown ]; check "identify: an unidentifiable build is unknown" $?
mkapp() {  # <bundle> <version> <commit or ''>
  mkdir -p "$1/Contents/MacOS" "$1/Contents/Resources"
  printf '<plist><dict>\n<key>CFBundleShortVersionString</key>\n<string>%s</string>\n</dict></plist>\n' "$2" > "$1/Contents/Info.plist"
  printf 'asar header 0123456789abcdef0123456789abcdef01234567 %s trailer\n' "$3" > "$1/Contents/Resources/app.asar"
  echo "bin $2 $3" > "$1/Contents/MacOS/Vermilian"; chmod 755 "$1/Contents/MacOS/Vermilian"
}
mkapp "$B/Copy.app" 1.9.0 "$P2"
rc_identify "$B/Copy.app" "$REPO"
[ "$RC_COMMIT:$RC_DATA_BUILD" = "$P2:2" ]; check "identify: a macOS app copy by the commit stamped in app.asar" $? "$RC_COMMIT:$RC_DATA_BUILD"
mkapp "$B/Stable.app" 1.9.0 ""
rc_identify "$B/Stable.app" "$REPO"
[ "$RC_VERSION:$RC_DATA_BUILD" = "1.9.0:0" ]; check "identify: a macOS release by its version tag" $?

# ---- 3. App-only rule ----------------------------------------------------------------------------------
A=$ROOT/apponly; mkdir -p "$A"; machine_local "$A" 1
out=$(rc_check_app_only "$A" 0 2>&1); check "app-only: build 0 refused on data with minimum 1" $(( $? == 0 )) "$out"
grep -q "requires build 1" <<<"$out"; check "app-only: the refusal names the minimum" $? "$out"
rc_check_app_only "$A" 1 >/dev/null 2>&1; check "app-only: build 1 allowed" $?
rc_check_app_only "$A" unknown >/dev/null 2>&1; check "app-only: an unidentified target refused" $(( $? == 0 ))
machine_local "$A" '"x"'; rc_check_app_only "$A" 9 >/dev/null 2>&1; check "app-only: an unknown data minimum refused" $(( $? == 0 ))

# ---- 3b. State-database schema (VERM-146: v5 is refused by schema-4 builds at the same minimum) ----------
echo p4 > "$B/Vermilian-preview-${P4:0:7}-x64.AppImage"; rc_identify "$B/Vermilian-preview-${P4:0:7}-x64.AppImage" "$REPO"
[ "$RC_DATA_BUILD:$RC_STATE_SCHEMA" = "1:4" ]; check "identify: a schema-4 preview reads state schema 4" $? "$RC_DATA_BUILD:$RC_STATE_SCHEMA"
echo p5 > "$B/Vermilian-preview-${P5:0:7}-x64.AppImage"; rc_identify "$B/Vermilian-preview-${P5:0:7}-x64.AppImage" "$REPO"
[ "$RC_DATA_BUILD:$RC_STATE_SCHEMA" = "1:5" ]; check "identify: a schema-5 preview reads state schema 5" $? "$RC_DATA_BUILD:$RC_STATE_SCHEMA"
rc_identify "$B/Vermilian-preview-${P1:0:7}-x64.AppImage" "$REPO"
[ "$RC_STATE_SCHEMA" = none ]; check "identify: a build from before the state database has none" $? "$RC_STATE_SCHEMA"
rc_identify "$B/Vermilian-custom.AppImage" "$REPO"
[ "$RC_STATE_SCHEMA" = cannot-be-determined ]; check "identify: an unidentifiable build's state schema cannot be determined" $?
S5=$ROOT/schema5; mkdir -p "$S5"; machine_local "$S5" 1; state_db "$S5" 5 1
[ "$(rc_state_schema "$S5")" = 5 ]; check "state schema: read from user_version" $?
before=$(snap "$S5")
out=$(rc_check_app_only "$S5" 1 4 2>&1); [ $? -ne 0 ] && grep -q "state database is schema 5" <<<"$out"; check "app-only: a schema-4 build is refused on schema-5 data at the same minimum build" $? "$out"
[ "$before" = "$(snap "$S5")" ]; check "app-only: the schema refusal leaves the data untouched" $?
rc_check_app_only "$S5" 1 5 >/dev/null 2>&1; check "app-only: a schema-5 build is allowed" $?
rc_check_app_only "$S5" 1 none >/dev/null 2>&1; check "app-only: a build without a state database is not refused for its schema" $?
rc_check_app_only "$S5" 1 unknown >/dev/null 2>&1; check "app-only: an unknown target schema is refused" $(( $? == 0 ))
echo "not a database" > "$ROOT/schema5bad.sqlite"; S5B=$ROOT/schema5bad; mkdir -p "$S5B"; machine_local "$S5B" 1; mv "$ROOT/schema5bad.sqlite" "$S5B/vermilian-state.sqlite"
rc_check_state_schema "$S5B" 5 data >/dev/null 2>&1; check "state schema: an unreadable state database is refused" $(( $? == 0 ))
S4=$ROOT/schema4; mkdir -p "$S4"; machine_local "$S4" 1; state_db "$S4" 4 1
rc_backup_pairing "$S4" 1 4 >/dev/null 2>&1; check "pairing: a schema-4 backup with a schema-4 build" $?
out=$(rc_backup_pairing "$S5" 1 4 2>&1); [ $? -ne 0 ] && grep -q "backup's state database is schema 5" <<<"$out"; check "pairing: a schema-5 backup is refused for a schema-4 build" $? "$out"

# ---- 4. FLDW rollback ----------------------------------------------------------------------------------
fmanifest() { ( cd "$1" && find . -mindepth 1 \( -type f -o -type l -o -type d \) -print0 | sort -z |
  while IFS= read -r -d '' p; do
    if [ -L "$p" ]; then printf 'L %s %s\n' "$p" "$(readlink "$p")"
    elif [ -d "$p" ]; then printf 'D %s %s\n' "$p" "$(mode "$p")"
    else printf 'F %s %s %s %s\n' "$p" "$(mode "$p")" "$(wc -c < "$p" | tr -d ' ')" "$(sha "$p")"; fi
  done ); }
fldw_home() {  # <home>: launcher layout like the FLDW's, current data machine-local (minimum 1), a pre-migration backup
  local h=$1
  rm -rf "$h"; mkdir -p "$h/Applications" "$h/.config" "$h/.local/share/vermilian-preview/backups"
  for n in Vermilian-1.9.0-x64.AppImage "Vermilian-preview-${P0:0:7}-x64.AppImage" "Vermilian-preview-${P1:0:7}-x64.AppImage"; do echo "$n" > "$h/Applications/$n"; chmod 755 "$h/Applications/$n"; done
  ln -s "Vermilian-preview-${P1:0:7}-x64.AppImage" "$h/Applications/vermilian-preview.AppImage"
  ln -s vermilian-preview.AppImage "$h/Applications/vermilian.AppImage"
  BK=$h/.local/share/vermilian-preview/backups/userdata-20261201T000000-1
  mkdir -p "$BK"; data_dir "$BK/data"
  fmanifest "$BK/data" > "$BK/MANIFEST"; echo "2026-12-01 00:00:00 -0500" > "$BK/COMPLETE"
  cp -a "$BK/data" "$h/.config/Vermilian"
  machine_local "$h/.config/Vermilian" 1
  echo '{"workspaces":[{"id":"w1","changed":"by v1.9.0 after migration"}]}' > "$h/.config/Vermilian/workspace-config.json"
  WL=$h/worklogs.txt
  { echo "backup $(basename "$BK")"; echo "since 2026-12-01"; echo "connection youtrack https://yt.example.invalid listed"
    echo "connection jira https://jira.example.invalid listed"; echo "worklog youtrack ABC-1 2026-12-02 30m confirmed"; echo "confirmed-by Owner"; } > "$WL"
}
FH=$ROOT/fldw
fl() { VERMILIAN_FIXTURE_HOME=$FH bash "$HERE/fldw-rollback.sh" "$@" 2>&1; }
T190=$FH/Applications/Vermilian-1.9.0-x64.AppImage
TP0=$FH/Applications/Vermilian-preview-${P0:0:7}-x64.AppImage
TP1=$FH/Applications/Vermilian-preview-${P1:0:7}-x64.AppImage
refused() {  # <name> <expected text> -- args: runs fldw-rollback, expects refusal and an unchanged home
  local name=$1 want=$2 before out rc; shift 2
  before=$(snap "$FH"); out=$(fl "$@"); rc=$?
  if [ $rc -ne 0 ] && grep -q -- "$want" <<<"$out" && [ "$before" = "$(snap "$FH")" ]; then ok "fldw: $name"
  else bad "fldw: $name" "rc=$rc; want '$want'; $out$( [ "$before" = "$(snap "$FH")" ] || echo; [ "$before" = "$(snap "$FH")" ] || echo CHANGED)"; fi
}
fldw_home "$FH"
refused "checksum mismatch refused" "checksum mismatch" --target "$T190" --sha256 0000
refused "app-only below minimum_build refused" "requires build 1" --target "$T190" --sha256 "$(sha "$T190")"
refused "app-only preview without DATA_BUILD refused" "requires build 1" --target "$TP0" --sha256 "$(sha "$TP0")"
machine_local "$FH/.config/Vermilian" '"bad"'
refused "app-only with unknown data minimum refused" "cannot be established" --target "$TP1" --sha256 "$(sha "$TP1")"
machine_local "$FH/.config/Vermilian" 1
echo '{}' > "$FH/.config/Vermilian/timer-recovery-a1.json"
refused "app-only over held or uncertain worklog state refused" "timer-recovery-a1.json" --target "$TP1" --sha256 "$(sha "$TP1")"
rm "$FH/.config/Vermilian/timer-recovery-a1.json"
touch "$FH/.vermilian-running"
refused "refused while Vermilian runs" "is running" --target "$TP1" --sha256 "$(sha "$TP1")"
rm "$FH/.vermilian-running"
chmod 644 "$TP1"; refused "non-executable rollback copy refused with the chmod to run" "chmod +x" --target "$TP1" --sha256 "$(sha "$TP1")"; chmod 755 "$TP1"
mv "$FH/Applications/vermilian-preview.AppImage" "$ROOT/keep-link"; ln -s "$T190" "$FH/Applications/vermilian-preview.AppImage"
out=$(fl --target "$TP1" --sha256 "$(sha "$TP1")" --check); rc=$?
[ $rc -eq 0 ] && grep -q "nothing was changed" <<<"$out" && [ "$(readlink "$FH/Applications/vermilian.AppImage")" = vermilian-preview.AppImage ]; check "fldw: --check passes and changes nothing" $? "$out"
data_before=$(snap "$FH/.config/Vermilian")
out=$(fl --target "$TP1" --sha256 "$(sha "$TP1")"); rc=$?
[ $rc -eq 0 ] && [ "$(rc_resolve "$FH/Applications/vermilian.AppImage")" = "$(rc_resolve "$TP1")" ] && [ "$data_before" = "$(snap "$FH/.config/Vermilian")" ]
check "fldw: compatible app-only rollback repoints the launcher and keeps the data" $? "$out"

# Data-restoring rollback (to v1.9.0 with its pre-migration backup).
fldw_home "$FH"
R=(--target "$T190" --sha256 "$(sha "$T190")" --restore-data "$BK" --worklogs "$WL")
echo tamper >> "$BK/data/app-config.json"
refused "restore: a backup that no longer verifies is refused" "no longer matches" "${R[@]}"
fldw_home "$FH"
machine_local "$BK/data" 1; fmanifest "$BK/data" > "$BK/MANIFEST"
refused "restore: a backup needing a newer build than the target is refused (check 1)" "backup requires build 1" "${R[@]}"
fldw_home "$FH"
echo '{}' > "$FH/.config/Vermilian/timer-state.json"
refused "restore: a running timer in the current data is refused (check 2)" "timer-state.json" "${R[@]}"
rm "$FH/.config/Vermilian/timer-state.json"; echo '{"phase":"held"}' > "$FH/.config/Vermilian/timer-recovery-h.claimed-1.json"
refused "restore: a held worklog in the current data is refused (check 2)" "timer-recovery-h.claimed-1.json" "${R[@]}"
fldw_home "$FH"
echo '{"phase":"held"}' > "$BK/data/timer-recovery-b.json"; fmanifest "$BK/data" > "$BK/MANIFEST"
refused "restore: a held worklog inside the backup is refused (check 3)" "backup holds timer or worklog" "${R[@]}"
fldw_home "$FH"
refused "restore: no worklog record is refused (check 4)" "no worklog reconciliation record" --target "$T190" --sha256 "$(sha "$T190")" --restore-data "$BK"
fl --worklog-template "$BK" > "$FH/template.txt"
grep -q "^connection youtrack https://yt.example.invalid TODO" "$FH/template.txt" && grep -q "^connection jira https://jira.example.invalid TODO" "$FH/template.txt"
check "fldw: the template lists the backup's tracker connections" $? "$(cat "$FH/template.txt")"
refused "restore: an unedited template is refused (check 4)" "TODO" --target "$T190" --sha256 "$(sha "$T190")" --restore-data "$BK" --worklogs "$FH/template.txt"
sed -i.b 's/^worklog youtrack ABC-1 2026-12-02 30m confirmed/worklog youtrack ABC-1 2026-12-02 30m unmatched/' "$WL"
refused "restore: an unmatched worklog is refused (check 5)" "is unmatched" "${R[@]}"
sed -i.b 's/unmatched$/uncertain/' "$WL"
refused "restore: an uncertain worklog is refused (check 5)" "is uncertain" "${R[@]}"
fldw_home "$FH"
sed -i.b 's/^connection jira https:\/\/jira.example.invalid listed/connection jira https:\/\/jira.example.invalid unreachable/' "$WL"
refused "restore: an unreachable tracker is refused (check 5)" "unreachable" "${R[@]}"
fldw_home "$FH"
sed -i.b '/^connection jira/d' "$WL"
refused "restore: a tracker connection missing from the record is refused (check 4)" "does not list tracker jira" "${R[@]}"
fldw_home "$FH"
sed -i.b 's/^confirmed-by Owner$//' "$WL"
refused "restore: a record without confirmed-by is refused" "confirmed-by" "${R[@]}"
fldw_home "$FH"
sed -i.b 's/^confirmed-by Owner$/confirmed-by TODO/' "$WL"
refused "restore: a record with a TODO left is refused" "TODO" "${R[@]}"
fldw_home "$FH"
sed -i.b 's/^backup .*/backup userdata-other/' "$WL"
refused "restore: a record for another backup is refused" "different backup" "${R[@]}"
# Order: with checks 1 and 2 both failing, check 1 is reported.
fldw_home "$FH"; machine_local "$BK/data" 1; fmanifest "$BK/data" > "$BK/MANIFEST"; echo '{}' > "$FH/.config/Vermilian/timer-state.json"
out=$(fl "${R[@]}"); grep -q "backup requires build 1" <<<"$out" && ! grep -q "timer-state.json" <<<"$out"; check "fldw: checks run in D10 order (1 before 2)" $? "$out"

fldw_home "$FH"
modified=$(sha "$FH/.config/Vermilian/workspace-config.json")
out=$(fl "${R[@]}"); rc=$?
aside=$(find "$FH/.config" -maxdepth 1 -name 'Vermilian.preview-*' | head -1)
[ $rc -eq 0 ] && [ "$(fmanifest "$FH/.config/Vermilian")" = "$(cat "$BK/MANIFEST")" ]; check "fldw: data-restoring rollback restores the verified backup" $? "$out"
[ "$(sha "$FH/.config/Vermilian/workspace-config.json")" = "$(sha "$BK/data/workspace-config.json")" ]; check "fldw: legacy cache: the restored cache is the backup's verified copy" $?
[ -n "$aside" ] && [ "$(sha "$aside/workspace-config.json")" = "$modified" ] && [ -f "$aside/workspace-storage.json" ]; check "fldw: legacy cache: the modified cache and the replaced data are preserved, not used" $?
grep -q "changed after migration" <<<"$out" && grep -q "excluded from" <<<"$out"; check "fldw: legacy cache: the report names the modified cache as excluded" $? "$out"
[ "$(rc_resolve "$FH/Applications/vermilian.AppImage")" = "$(rc_resolve "$T190")" ]; check "fldw: the launcher points at the target after the restore" $?

# ---- 5. Inventory --------------------------------------------------------------------------------------
IH=$ROOT/inv
inv_home() {
  rm -rf "$IH"; mkdir -p "$IH/Applications" "$IH/.local/share/applications" "$IH/tmp"
  for n in Vermilian-1.8.2-x64.AppImage Vermilian-1.9.0-x64.AppImage "Vermilian-preview-${P0:0:7}-x64.AppImage" "Vermilian-preview-${P1:0:7}-x64.AppImage" "Vermilian-preview-${P2:0:7}-x64.AppImage"; do
    echo "$n" > "$IH/Applications/$n"; chmod 755 "$IH/Applications/$n"; done
  ln -s Vermilian-1.9.0-x64.AppImage "$IH/Applications/vermilian-stable.AppImage"
  ln -s "Vermilian-preview-${P0:0:7}-x64.AppImage" "$IH/Applications/vermilian-preview-previous.AppImage"
  ln -s "Vermilian-preview-${P2:0:7}-x64.AppImage" "$IH/Applications/vermilian-preview.AppImage"
  ln -s vermilian-preview.AppImage "$IH/Applications/vermilian.AppImage"
  printf '[Desktop Entry]\nType=Application\nName=Vermilian\nExec=%s %%U\n' "$IH/Applications/vermilian.AppImage" > "$IH/.local/share/applications/vermilian.desktop"
  for v in 1.7.0 1.8.1; do mkdir -p "$IH/.local/share/vermilian-rollback/$v"; echo "$v" > "$IH/.local/share/vermilian-rollback/$v/Vermilian-$v-x64.AppImage"
    chmod 644 "$IH/.local/share/vermilian-rollback/$v/Vermilian-$v-x64.AppImage"; echo "sum  Vermilian-$v-x64.AppImage" > "$IH/.local/share/vermilian-rollback/$v/checksums.txt"; done
  printf '#!/usr/bin/env bash\nreadonly PREV=Vermilian-preview-%s-x64.AppImage\n' "${P0:0:7}" > "$IH/tmp/vermilian-preview-rollback-to-${P0:0:7}.sh"
  mkdir -p "$IH/.config/Vermilian"; machine_local "$IH/.config/Vermilian" 1
}
inv() { VERMILIAN_FIXTURE_HOME=$IH VERMILIAN_FIXTURE_PLATFORM=linux bash "$HERE/vermilian-inventory.sh" "$@" 2>&1; }
inv_home
before=$(snap "$IH"); out=$(inv --tsv "$ROOT/inv.tsv"); rc=$?
[ $rc -eq 3 ]; check "inventory: exit 3 while a launcher resolves to an incompatible build" $? "$out"
[ "$before" = "$(snap "$IH")" ]; check "inventory: read-only (fixture tree unchanged)" $?
grep -q "required build 1" <<<"$out"; check "inventory: required build from the data minimum" $? "$out"
row() { awk -F'\t' -v p="$1" '$1 == "build" && $2 ~ p' "$ROOT/inv.tsv"; }
r=$(row 'Vermilian-1.9.0-x64'); [ "$(cut -f3,6,7,8,9,10 <<<"$r")" = "1.9.0	0	yes	yes	no	launcher-dir" ] && [ "$(cut -f5 <<<"$r")" = "$(sha "$IH/Applications/Vermilian-1.9.0-x64.AppImage")" ] && [ "$(cut -f4 <<<"$r")" = "$C190" ]
check "inventory: v1.9.0 path, version, commit, checksum, data build, pre-206/207, incompatible" $? "$r"
r=$(row "preview-${P2:0:7}"); [ "$(cut -f6,7,8,9 <<<"$r")" = "2	no	no	yes" ]; check "inventory: preview with DATA_BUILD 2 is compatible" $? "$r"
r=$(row 'vermilian-rollback/1.7.0'); [ "$(cut -f9,10 <<<"$r")" = "no	rollback-dir" ]; check "inventory: rollback copies are listed as rollback-path builds" $? "$r"
lrow() { awk -F'\t' -v k="$1" -v p="$2" '$1 == "launcher" && $2 == k && $3 ~ p { print $5 }' "$ROOT/inv.tsv"; }
[ "$(lrow symlink vermilian-stable)" = no ] && [ "$(lrow symlink 'vermilian.AppImage$')" = yes ] && [ "$(lrow desktop-entry vermilian.desktop)" = yes ] && [ "$(lrow rollback-script rollback-to)" = no ]
check "inventory: symlinks, desktop entry and rollback script resolved and classified" $? "$(grep launcher "$ROOT/inv.tsv")"
out=$(inv --required-build 0); check "inventory: with required build 0 everything is compatible (exit 0)" $? "$out"

# macOS layout: /Applications copy, ~/Applications previews and link, Dock item.
MH=$ROOT/mac; MS=$ROOT/mac-system
rm -rf "$MH" "$MS"; mkdir -p "$MH/Applications" "$MS"
mkapp "$MS/Vermilian.app" 1.9.0 "$P0"
mkapp "$MH/Applications/Vermilian-preview-${P2:0:7}/Vermilian.app" 1.9.0 "$P2"
mkapp "$MH/Applications/Vermilian-preview-${P0:0:7}/Vermilian.app" 1.9.0 "$P0"
ln -s "Vermilian-preview-${P2:0:7}/Vermilian.app" "$MH/Applications/Vermilian Preview.app"
printf '    {\n        "tile-data" = {\n            "file-data" = {\n                "_CFURLString" = "file://%s/Vermilian.app/";\n            };\n        };\n    }\n' "$MS" > "$ROOT/dock.txt"
minv() { VERMILIAN_FIXTURE_HOME=$MH VERMILIAN_FIXTURE_PLATFORM=darwin VERMILIAN_FIXTURE_SYSTEM_APPS=$MS VERMILIAN_FIXTURE_DOCK=$ROOT/dock.txt bash "$HERE/vermilian-inventory.sh" --required-build 1 --tsv "$ROOT/minv.tsv" "$@" 2>&1; }
before=$(snap "$MH"); out=$(minv); rc=$?
[ $rc -eq 3 ] && [ "$(awk -F'\t' '$2 == "dock" { print $5 }' "$ROOT/minv.tsv")" = no ] && [ "$(awk -F'\t' '$2 == "applications-copy" { print $5 }' "$ROOT/minv.tsv")" = no ] \
  && [ "$(awk -F'\t' '$2 == "symlink" { print $5 }' "$ROOT/minv.tsv")" = yes ] && [ "$before" = "$(snap "$MH")" ]
check "inventory (macOS): Applications copy and Dock item incompatible, preview link compatible, read-only" $? "$out"

# ---- 5b. Inventory and retirement agree with rollback on the state schema (VERM-146 review) ------------
for c in "4 5 no" "5 5 yes" "6 5 yes" "none 5 yes" "cannot-be-determined 5 unknown" "5 unknown:unreadable unknown" "4 0 yes"; do
  set -- $c; [ "$(rc_schema_compatible "$1" "$2")" = "$3" ]; check "rc_schema_compatible: build reads $1, data $2 -> $3" $?
done
for c in "1 1 4 5 no" "0 1 5 5 no" "1 1 5 5 yes" "unknown 1 5 5 unknown" "1 1 unknown 5 unknown" "0 1 unknown 5 no" "1 1 4 unknown:x unknown"; do
  set -- $c; [ "$(rc_build_compatible "$1" "$2" "$3" "$4")" = "$5" ]; check "rc_build_compatible: data build $1, required $2, reads $3, data $4 -> $5" $?
done
SH=$ROOT/inv-schema
schema_home() {  # <state user_version>: previews of schema 4, 5 and an unparsable one, all at minimum build 1
  rm -rf "$SH"; mkdir -p "$SH/Applications" "$SH/.config/Vermilian"
  for c in "$P4" "$P5" "$P6"; do n="Vermilian-preview-${c:0:7}-x64.AppImage"; echo "$n" > "$SH/Applications/$n"; chmod 755 "$SH/Applications/$n"; done
  ln -s "Vermilian-preview-${P5:0:7}-x64.AppImage" "$SH/Applications/vermilian-preview.AppImage"
  ln -s "Vermilian-preview-${P4:0:7}-x64.AppImage" "$SH/Applications/vermilian-preview-previous.AppImage"
  machine_local "$SH/.config/Vermilian" 1; state_db "$SH/.config/Vermilian" "$1" 1
}
sinv() { VERMILIAN_FIXTURE_HOME=$SH VERMILIAN_FIXTURE_PLATFORM=linux bash "$HERE/vermilian-inventory.sh" --tsv "$ROOT/sinv.tsv" "$@" 2>&1; }
srow() { awk -F'\t' -v p="$1" '$1 == "build" && $2 ~ p { print $9 "\t" $11 }' "$ROOT/sinv.tsv"; }
slrow() { awk -F'\t' -v p="$1" '$1 == "launcher" && $3 ~ p { print $5 }' "$ROOT/sinv.tsv"; }
schema_home 5; before=$(snap "$SH"); out=$(sinv); rc=$?
[ $rc -eq 3 ] && grep -q "required build 1, state schema 5," <<<"$out" && [ "$(srow "${P4:0:7}")" = "no	4" ] && [ "$(srow "${P5:0:7}")" = "yes	5" ] \
  && [ "$(srow "${P6:0:7}")" = "unknown	cannot-be-determined" ] && [ "$(slrow vermilian-preview-previous)" = no ] && [ "$(slrow 'vermilian-preview.AppImage')" = yes ] && [ "$before" = "$(snap "$SH")" ]
check "inventory: schema-4 build INCOMPATIBLE with schema-5 data at the same minimum build; schema cannot be determined is UNIDENTIFIED; exit 3" $? "$out"
grep -q "INCOMPATIBLE *data-build 1 *state-schema 4" <<<"$out"; check "inventory: the report shows the state schema each build reads" $? "$out"
schema_home 4; out=$(sinv); rc=$?
[ $rc -eq 0 ] && [ "$(srow "${P4:0:7}")" = "yes	4" ]; check "inventory: the same schema-4 build is compatible with schema-4 data" $? "$out"
schema_home 5; out=$(sinv --state-schema 4); rc=$?
[ $rc -eq 0 ] && [ "$(srow "${P4:0:7}")" = "yes	4" ]; check "inventory: --state-schema overrides the data's schema" $? "$out"
schema_home 5; echo "not a database" > "$SH/.config/Vermilian/vermilian-state.sqlite"; before=$(snap "$SH"); out=$(sinv --required-build 1); rc=$?
[ $rc -eq 2 ] && grep -q "state-database schema cannot be determined" <<<"$out" && [ "$before" = "$(snap "$SH")" ]
check "inventory: an unreadable state database stops it (exit 2), never a guess" $? "$out"
sret() { VERMILIAN_FIXTURE_HOME=$SH VERMILIAN_FIXTURE_PLATFORM=linux bash "$HERE/retire-builds.sh" "$@" 2>&1; }
schema_home 5; S4=$SH/Applications/Vermilian-preview-${P4:0:7}-x64.AppImage; S5=$SH/Applications/Vermilian-preview-${P5:0:7}-x64.AppImage; S6=$SH/Applications/Vermilian-preview-${P6:0:7}-x64.AppImage
before=$(snap "$SH"); out=$(sret --recovery "$S4" --recovery-sha256 "$(sha "$S4")" --apply); rc=$?
[ $rc -ne 0 ] && grep -q "reads state schema 4) is not compatible with required build 1 and state schema 5" <<<"$out" && [ "$before" = "$(snap "$SH")" ]
check "retire: a schema-4 recovery build is refused for schema-5 data although its minimum build passes; nothing changed" $? "$out"
out=$(sret --recovery "$S6" --recovery-sha256 "$(sha "$S6")" --apply); rc=$?
[ $rc -ne 0 ] && grep -q "compatibility cannot be determined" <<<"$out" && [ "$before" = "$(snap "$SH")" ]
check "retire: a recovery build whose state schema cannot be determined is refused; nothing changed" $? "$out"
# --state-schema plans, but never weakens --apply: the actual schema governs (VERM-146 review B).
out=$(sret --recovery "$S4" --recovery-sha256 "$(sha "$S4")" --state-schema 4); rc=$?
[ $rc -eq 0 ] && grep -q "Plan only" <<<"$out" && grep -q "state schema 4 (data 4)" <<<"$out" && [ "$before" = "$(snap "$SH")" ]
check "retire: --state-schema 4 still plans read-only against schema-5 data; nothing changed" $? "$out"
out=$(sret --recovery "$S4" --recovery-sha256 "$(sha "$S4")" --state-schema 4 --apply); rc=$?
[ $rc -ne 0 ] && grep -q "below the data's actual schema 5" <<<"$out" && grep -q "reads state schema 4) is not compatible with required build 1 and state schema 5. Nothing changed." <<<"$out" \
  && [ "$before" = "$(snap "$SH")" ] && [ ! -e "$SH/Applications/vermilian-historical" ]
check "retire: --state-schema 4 --apply cannot select a schema-4 recovery build for actual schema-5 data; files and launchers unchanged" $? "$out"
out=$(sret --recovery "$S5" --recovery-sha256 "$(sha "$S5")" --state-schema 6 --apply); rc=$?
[ $rc -ne 0 ] && grep -q "applying with the stricter 6" <<<"$out" && grep -q "not compatible with required build 1 and state schema 6" <<<"$out" && [ "$before" = "$(snap "$SH")" ]
check "retire: a higher --state-schema makes --apply stricter, never weaker; nothing changed" $? "$out"
cp "$SH/.config/Vermilian/vermilian-state.sqlite" "$ROOT/sh-state.keep"; echo "not a database" > "$SH/.config/Vermilian/vermilian-state.sqlite"; b3=$(snap "$SH")
out=$(sret --recovery "$S5" --recovery-sha256 "$(sha "$S5")" --required-build 1 --state-schema 5 --apply); rc=$?
[ $rc -ne 0 ] && grep -q "actual state-database schema cannot be determined" <<<"$out" && [ "$b3" = "$(snap "$SH")" ] && [ ! -e "$SH/Applications/vermilian-historical" ]
check "retire: --apply is refused when the actual schema cannot be determined, whatever --state-schema says; nothing changed" $? "$out"
out=$(sret --recovery "$S5" --recovery-sha256 "$(sha "$S5")" --required-build 1 --state-schema 5); rc=$?
[ $rc -eq 0 ] && grep -q "Plan only" <<<"$out" && [ "$b3" = "$(snap "$SH")" ]
check "retire: with the actual schema unreadable, --state-schema still plans read-only" $? "$out"
cp "$ROOT/sh-state.keep" "$SH/.config/Vermilian/vermilian-state.sqlite"; [ "$before" = "$(snap "$SH")" ]; check "retire: fixture restored for the apply below" $?
out=$(sret --recovery "$S5" --recovery-sha256 "$(sha "$S5")" --apply); rc=$?
[ $rc -eq 0 ] && [ ! -e "$S4" ] && [ ! -e "$S6" ] && [ -f "$SH/Applications/vermilian-historical/Applications/$(basename "$S4")" ] && [ "$(basename "$(readlink "$SH/Applications/vermilian-preview-previous.AppImage")")" = "$(basename "$S5")" ]
check "retire: the schema-4 and undetermined builds are archived, the previous link repointed to the schema-5 recovery build, verification passes" $? "$out$(cd "$SH" && find . | sort)"

# ---- 6. Retirement -------------------------------------------------------------------------------------
RECOV=$IH/Applications/Vermilian-preview-${P2:0:7}-x64.AppImage
ret() { VERMILIAN_FIXTURE_HOME=$IH VERMILIAN_FIXTURE_PLATFORM=linux bash "$HERE/retire-builds.sh" "$@" 2>&1; }
inv_home
before=$(snap "$IH"); out=$(ret --recovery "$RECOV" --recovery-sha256 "$(sha "$RECOV")"); rc=$?
[ $rc -eq 0 ] && [ "$before" = "$(snap "$IH")" ] && grep -q "Plan only" <<<"$out"; check "retire: the plan changes nothing" $? "$out"
grep -q "vermilian-stable.AppImage -> Vermilian-preview-${P2:0:7}" <<<"$out"; check "retire: the plan repoints vermilian-stable to the recovery build" $? "$out"
out=$(ret --recovery "$RECOV" --recovery-sha256 00 --apply); [ $? -ne 0 ] && [ "$before" = "$(snap "$IH")" ]; check "retire: a recovery build with the wrong checksum is refused" $? "$out"
INC=$IH/Applications/Vermilian-preview-${P0:0:7}-x64.AppImage
out=$(ret --recovery "$INC" --recovery-sha256 "$(sha "$INC")" --apply); [ $? -ne 0 ] && grep -q "not compatible" <<<"$out" && [ "$before" = "$(snap "$IH")" ]; check "retire: an incompatible recovery build is refused" $? "$out"
touch "$IH/.vermilian-running"; out=$(ret --recovery "$RECOV" --recovery-sha256 "$(sha "$RECOV")" --apply); rc=$?; rm "$IH/.vermilian-running"
[ $rc -ne 0 ] && [ "$before" = "$(snap "$IH")" ]; check "retire: refused while Vermilian runs" $? "$out"
mkdir -p "$IH/Applications/vermilian-historical/Applications"; echo other > "$IH/Applications/vermilian-historical/Applications/Vermilian-1.8.2-x64.AppImage"
b2=$(snap "$IH"); out=$(ret --recovery "$RECOV" --recovery-sha256 "$(sha "$RECOV")" --apply); rc=$?
[ $rc -ne 0 ] && grep -q "refusing to overwrite" <<<"$out" && [ "$(cat "$IH/Applications/vermilian-historical/Applications/Vermilian-1.8.2-x64.AppImage")" = other ]
check "retire: never overwrites an archive entry" $? "$out"
: "$b2"

inv_home
modes_before=$(find "$IH" -type f -name '*.AppImage' -exec sh -c 'for f; do printf "%s %s\n" "$(basename "$f")" "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; done' _ {} + | LC_ALL=C sort)
all_before=$(hashes "$IH")
out=$(ret --recovery "$RECOV" --recovery-sha256 "$(sha "$RECOV")" --apply); rc=$?
check "retire: apply succeeds and the inventory verifies (exit 0)" $rc "$out"
[ "$all_before" = "$(hashes "$IH")" ]; check "retire: nothing deleted (every file's content still present)" $?
modes_after=$(find "$IH" -type f -name '*.AppImage' -exec sh -c 'for f; do printf "%s %s\n" "$(basename "$f")" "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"; done' _ {} + | LC_ALL=C sort)
[ "$modes_before" = "$modes_after" ]; check "retire: names and permissions kept" $? "$(diff <(echo "$modes_before") <(echo "$modes_after"))"
A=$IH/Applications/vermilian-historical
[ -f "$A/Applications/Vermilian-1.9.0-x64.AppImage" ] && [ -f "$A/Applications/Vermilian-preview-${P0:0:7}-x64.AppImage" ] && [ ! -e "$IH/Applications/Vermilian-1.9.0-x64.AppImage" ] \
  && [ -f "$A/vermilian-rollback/1.8.1/checksums.txt" ] && [ ! -e "$IH/.local/share/vermilian-rollback/1.8.1" ] && [ -f "$A/rollback-scripts/vermilian-preview-rollback-to-${P0:0:7}.sh" ]
check "retire: incompatible builds, rollback copies (with checksums.txt) and rollback scripts archived" $? "$(cd "$IH" && find . | sort)"
[ "$(readlink "$IH/Applications/vermilian-stable.AppImage")" = "Vermilian-preview-${P2:0:7}-x64.AppImage" ] && [ "$(readlink "$IH/Applications/vermilian-preview-previous.AppImage")" = "Vermilian-preview-${P2:0:7}-x64.AppImage" ]
check "retire: vermilian-stable and vermilian-preview-previous repointed to the recovery build" $?
[ -f "$RECOV" ] && [ -f "$IH/Applications/Vermilian-preview-${P1:0:7}-x64.AppImage" ]; check "retire: compatible builds stay in place" $?
log=$(ls "$A"/RETIRED-*.tsv); grep -q "$(sha "$A/Applications/Vermilian-1.9.0-x64.AppImage")" "$log"; check "retire: the record lists each move with its checksum" $? "$(cat "$log")"

# A desktop entry naming an incompatible build directly cannot be fixed safely: manual, verify fails.
inv_home
printf '[Desktop Entry]\nExec=%s\n' "$IH/Applications/Vermilian-1.9.0-x64.AppImage" > "$IH/.local/share/applications/old.desktop"
cp -p "$IH/Applications/Vermilian-1.9.0-x64.AppImage" "$IH/Vermilian-1.9.0-elsewhere.AppImage"
printf '[Desktop Entry]\nExec=%s\n' "$IH/Vermilian-1.9.0-elsewhere.AppImage" > "$IH/.local/share/applications/elsewhere.desktop"
out=$(ret --recovery "$RECOV" --recovery-sha256 "$(sha "$RECOV")" --apply); rc=$?
[ $rc -eq 3 ] && grep -q "MANUAL   edit the desktop entry .*elsewhere.desktop" <<<"$out" && grep -q "Still to do by hand" <<<"$out"
check "retire: a desktop entry naming an incompatible build outside the scanned paths is a manual step and keeps verification failing" $? "$out"

# macOS: /Applications needs root, so it is only planned; the Dock item is manual.
MAPPLY=$(VERMILIAN_FIXTURE_HOME=$MH VERMILIAN_FIXTURE_PLATFORM=darwin VERMILIAN_FIXTURE_SYSTEM_APPS=$MS VERMILIAN_FIXTURE_DOCK=$ROOT/dock.txt \
  bash "$HERE/retire-builds.sh" --recovery "$MH/Applications/Vermilian-preview-${P2:0:7}/Vermilian.app" \
  --recovery-sha256 "$(rc_build_sha256 "$MH/Applications/Vermilian-preview-${P2:0:7}/Vermilian.app")" --required-build 1 --apply 2>&1); rc=$?
[ $rc -eq 3 ] && [ -d "$MS/Vermilian.app" ] && [ -d "$MH/.vermilian-historical/Applications/Vermilian-preview-${P0:0:7}/Vermilian.app" ] \
  && grep -q "as an administrator: .*mv -n \"$MS/Vermilian.app\"" <<<"$MAPPLY" && grep -q "Remove from Dock" <<<"$MAPPLY"
check "retire (macOS): preview archived; /Applications copy and Dock item left as manual steps; verification fails until done" $? "$MAPPLY"

# ---- 7. mac-preview.sh --restore-data and --rollback-check (fixture home; Linux or macOS) ---------------
MPH=$ROOT/mp; MPS=$ROOT/mp-system
mp() { VERMILIAN_FIXTURE_HOME=$MPH VERMILIAN_FIXTURE_SYSTEM_APPS=$MPS bash "$HERE/mac-preview.sh" "$@" 2>&1; }
mmanifest() { ( cd "$1" && find . | LC_ALL=C sort | while IFS= read -r p; do
  if [ -L "$p" ]; then printf 'l %s %s -> %s\n' "$(mode "$p")" "$p" "$(readlink "$p")"
  elif [ -d "$p" ]; then printf 'd %s %s\n' "$(mode "$p")" "$p"
  elif [ -f "$p" ]; then printf 'f %s %s %s\n' "$(mode "$p")" "$p" "$(sha "$p")"
  else printf 'o %s\n' "$p"; fi; done ); }
mp_home() {  # <system app commit>
  rm -rf "$MPH" "$MPS"; mkdir -p "$MPH/Library/Application Support" "$MPS"
  mkapp "$MPS/Vermilian.app" 1.9.0 "$1"
  MBK="$MPH/Library/Application Support/vermilian-preview/backups/userdata-20261201T000000Z-1"
  mkdir -p "$MBK"; data_dir "$MBK/data"; mmanifest "$MBK/data" > "$MBK/MANIFEST"; echo "2026-12-01" > "$MBK/COMPLETE"
  LIVE="$MPH/Library/Application Support/Vermilian"
  cp -Rp "$MBK/data" "$LIVE"; machine_local "$LIVE" 1
  echo '{"changed":"after migration"}' > "$LIVE/workspace-config.json"
  MWL=$MPH/worklogs.txt
  { echo "backup $(basename "$MBK")"; echo "connection youtrack https://yt.example.invalid listed"; echo "connection jira https://jira.example.invalid listed"; echo "confirmed-by Owner"; } > "$MWL"
}
mp_home "$P0"
out=$(mp --rollback-check); [ $? -ne 0 ] && grep -q "requires build 1" <<<"$out"; check "mac-preview: --rollback-check refuses an app below minimum_build" $? "$out"
mp_home "$P1"
out=$(mp --rollback-check); check "mac-preview: --rollback-check accepts a compatible app" $? "$out"
mp_home "$P0"
before=$(snap "$MPH"); out=$(mp --restore-data "$MBK"); rc=$?
[ $rc -ne 0 ] && grep -q "no worklog reconciliation record" <<<"$out" && [ "$before" = "$(snap "$MPH")" ]; check "mac-preview: --restore-data without a worklog record is refused, unchanged" $? "$out"
machine_local "$MBK/data" 1; mmanifest "$MBK/data" > "$MBK/MANIFEST"
before=$(snap "$MPH"); out=$(mp --restore-data "$MBK" --worklogs "$MWL"); rc=$?
[ $rc -ne 0 ] && grep -q "backup requires build 1" <<<"$out" && [ "$before" = "$(snap "$MPH")" ]; check "mac-preview: --restore-data of a backup needing a newer build than the target is refused" $? "$out"
mp_home "$P0"
modified=$(sha "$LIVE/workspace-config.json")
out=$(mp --restore-data "$MBK" --worklogs "$MWL"); rc=$?
aside=$(find "$MPH/Library/Application Support" -maxdepth 1 -name 'Vermilian.preview-*' | head -1)
[ $rc -eq 0 ] && [ "$(mmanifest "$LIVE")" = "$(cat "$MBK/MANIFEST")" ] && [ "$(sha "$aside/workspace-config.json")" = "$modified" ]
check "mac-preview: --restore-data restores the backup; the modified cache is kept aside, not used" $? "$out"

# The restore-guard regression test still passes with the new checks.
out=$(bash "$HERE/mac-preview-restore-guard.test.sh" 2>&1); check "mac-preview-restore-guard.test.sh still passes" $? "$out"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
