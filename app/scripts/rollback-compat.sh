# shellcheck shell=bash disable=SC2034
# Rollback compatibility checks shared by the rollback, inventory and retirement scripts
# (VERM-250, ADR-0015 D10). Sourced, never run. Portable: Linux and macOS, bash 3.2 or later,
# using only sqlite3 (with its JSON functions and readfile), git and the coreutils/BSD tools both
# systems have.
#
# Nothing here changes application data, a build or the network. Every SQLite read happens on a
# private copy of the database and its persistent sidecars (-wal, -journal; never -shm), so a
# check never checkpoints, rolls back or otherwise modifies what it examines (the VERM-249 rule).
#
# What it answers:
#   - the data minimum: the lowest DATA_BUILD that may open a data directory, from
#     workspace-storage.json (machine-local `minimum_build`) and vermilian-state.sqlite (schema 4
#     `compatibility` row). Data from before machine-local workspaces has none: 0. A missing,
#     unreadable or invalid record where the format requires one is `unknown`, which every check
#     refuses (fails closed, as the application does).
#   - a build's identity: version, commit, DATA_BUILD and the state-database schema it reads
#     (STATE_SCHEMA_VERSION; both read from the repository at that commit), and whether it predates
#     VERM-206 (cc76362) and VERM-207 (dcf881a).
#   - the state-database schema of a data directory (PRAGMA user_version). A build refuses a state
#     database newer than its own schema (VERM-146: schema 5 is refused by every schema-4 build
#     although its minimum_build is unchanged), so an app-only rollback or a backup pairing with an
#     older schema is refused as well.
#   - the timer files, the worklog reconciliation record and the legacy workspace-config.json
#     cache comparison used by a data-restoring rollback.

# Tests substitute a synthetic history (VERMILIAN_FIXTURE_*); never set them otherwise.
RC_VERM206=${VERMILIAN_FIXTURE_VERM206:-cc76362}
RC_VERM207=${VERMILIAN_FIXTURE_VERM207:-dcf881a}

rc_sha256() {  # <file>
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | cut -d' ' -f1
  else shasum -a 256 < "$1" | cut -d' ' -f1
  fi
}

rc_mode() {  # <path>: permission bits, e.g. 755
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

# Checksum of a build: the file's SHA-256, or for a macOS .app bundle the SHA-256 of its sorted
# per-file list (relative path, mode, SHA-256), so any change inside the bundle shows.
rc_build_sha256() {  # <path>
  if [ -d "$1" ]; then
    ( cd "$1" && find . -type f | LC_ALL=C sort | while IFS= read -r p; do
        printf '%s %s %s\n' "$p" "$(rc_mode "$p")" "$(rc_sha256 "$p")"
      done ) | { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; } | cut -d' ' -f1
  else
    rc_sha256 "$1"
  fi
}

# Absolute path with every symlink resolved (portable `readlink -f`). Prints nothing and returns 1
# when the chain dangles or loops.
rc_resolve() {  # <path>
  local p=$1 n=0 dir target
  while [ -L "$p" ]; do
    n=$((n + 1)); [ $n -le 40 ] || return 1
    target=$(readlink "$p")
    case $target in /*) p=$target;; *) p=$(dirname "$p")/$target;; esac
  done
  [ -e "$p" ] || return 1
  dir=$(cd "$(dirname "$p")" 2>/dev/null && pwd -P) || return 1
  printf '%s/%s\n' "$dir" "$(basename "$p")"
}

# ---- Timer and worklog state (VERM-205/206/207, VERM-221) -----------------------------------------
# The running timer's checkpoint and every recovery file (posting, uncertain, held, claimed).
rc_timer_files() {  # <data-dir>: names, one per line
  [ -d "$1" ] || return 0
  find "$1" -maxdepth 1 -type f \( -name 'timer-state.json' -o -name 'timer-recovery-*.json' \) -exec basename {} \; | LC_ALL=C sort
}

# ---- SQLite on a private copy ----------------------------------------------------------------------
# rc_sqlite_private <db> <sql>: run read-only SQL against a private copy of <db> plus its -wal and
# -journal (records held only in an uncheckpointed WAL count; a hot journal is rolled back on the
# copy, as SQLite would). The original files are only read. Returns non-zero when the copy cannot
# be made or the SQL fails.
rc_sqlite_private() {
  local db=$1 sql=$2 tmp out rc
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/rc-sqlite.XXXXXX") || return 2
  if ! cp -p "$db" "$tmp/db" \
    || { [ -f "$db-wal" ] && ! cp -p "$db-wal" "$tmp/db-wal"; } \
    || { [ -f "$db-journal" ] && ! cp -p "$db-journal" "$tmp/db-journal"; }; then
    rm -rf "$tmp"; return 2
  fi
  out=$(sqlite3 -batch -noheader "$tmp/db" "$sql" 2>&1); rc=$?
  rm -rf "$tmp"
  printf '%s\n' "$out"
  return $rc
}

# rc_json <file> <select-expression using j>: evaluate SQLite JSON SQL against a copy of <file>.
# Prints `invalid` when the file is not valid JSON.
rc_json() {
  local tmp out rc q
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/rc-json.XXXXXX") || return 2
  cp "$1" "$tmp/f.json" || { rm -rf "$tmp"; return 2; }
  q=$(printf '%s' "$tmp/f.json" | sed "s/'/''/g")
  out=$(sqlite3 -batch -noheader :memory: \
    "WITH s(j) AS (SELECT CAST(readfile('$q') AS TEXT)) SELECT CASE WHEN json_valid(j) THEN ($2) ELSE 'invalid' END FROM s;" 2>&1); rc=$?
  rm -rf "$tmp"
  printf '%s\n' "$out"
  return $rc
}

# ---- Data minimum (R1 records; VERM-249) -------------------------------------------------------------
# Each prints an integer (0 = no requirement: data from before machine-local workspaces) or
# `unknown:<reason>`.
rc_storage_minimum() {  # <data-dir>
  local f=$1/workspace-storage.json out
  [ -e "$f" ] || { echo 0; return 0; }
  out=$(rc_json "$f" "CASE
      WHEN json_type(j,'\$.schema') IN ('integer','real') AND json_extract(j,'\$.schema') = 2
           AND json_extract(j,'\$.mode') = 'machine-local' THEN
        CASE WHEN json_type(j,'\$.minimum_build') IN ('integer','real')
                  AND json_extract(j,'\$.minimum_build') = CAST(json_extract(j,'\$.minimum_build') AS INTEGER)
                  AND json_extract(j,'\$.minimum_build') >= 1
             THEN 'min ' || CAST(json_extract(j,'\$.minimum_build') AS INTEGER)
             ELSE 'bad-minimum' END
      WHEN json_type(j,'\$.schema') IN ('integer','real') AND json_extract(j,'\$.schema') = 1
           AND json_extract(j,'\$.mode') IN ('legacy','per-workspace') THEN 'legacy'
      ELSE 'unrecognised' END") || { echo "unknown:workspace-storage.json could not be read"; return 0; }
  case $out in
    "min "*) echo "${out#min }";;
    legacy) echo 0;;
    invalid) echo "unknown:workspace-storage.json is not valid JSON";;
    bad-minimum) echo "unknown:workspace-storage.json is machine-local without a valid minimum_build";;
    *) echo "unknown:workspace-storage.json has an unrecognised format";;
  esac
}

rc_state_minimum() {  # <data-dir>
  local f=$1/vermilian-state.sqlite uv row v
  [ -e "$f" ] || { echo 0; return 0; }
  uv=$(rc_sqlite_private "$f" 'PRAGMA user_version;') || { echo "unknown:vermilian-state.sqlite could not be read"; return 0; }
  case $uv in ''|*[!0-9]*) echo "unknown:vermilian-state.sqlite could not be read"; return 0;; esac
  [ "$uv" -ge 4 ] || { echo 0; return 0; }   # schemas 1-3 predate the record (legitimately older)
  row=$(rc_sqlite_private "$f" "SELECT typeof(minimum_build) || ' ' || minimum_build FROM compatibility WHERE singleton = 1 LIMIT 1;") \
    || { echo "unknown:vermilian-state.sqlite schema $uv has no readable minimum-build record"; return 0; }
  case $row in
    "integer "*) v=${row#integer }
      case $v in ''|*[!0-9]*) ;; *) if [ "$v" -ge 1 ]; then echo "$v"; return 0; fi;; esac;;
  esac
  echo "unknown:vermilian-state.sqlite schema $uv has a missing or invalid minimum-build record"
}

# The state-database schema of a data directory: its user_version, 0 when it has none, or
# unknown:<reason> when it cannot be read.
rc_state_schema() {  # <data-dir>
  local f=$1/vermilian-state.sqlite uv
  [ -e "$f" ] || { echo 0; return 0; }
  uv=$(rc_sqlite_private "$f" 'PRAGMA user_version;') || { echo "unknown:vermilian-state.sqlite could not be read"; return 0; }
  case $uv in ''|*[!0-9]*) echo "unknown:vermilian-state.sqlite could not be read";; *) echo "$uv";; esac
}

# rc_check_state_schema <data-dir> <target-state-schema> <what>: refuses (non-zero, reason on
# stderr) when the target build reads an older state schema than the data holds, or either is
# unknown. A target of `none` (a build from before the state database) never opens it.
rc_check_state_schema() {
  local have
  [ "$2" = none ] && return 0
  have=$(rc_state_schema "$1")
  case $have in unknown:*) echo "refused: the $3's state-database schema cannot be determined (${have#unknown:})" >&2; return 1;; esac
  case $(rc_schema_compatible "$2" "$have") in
    yes) echo "  State schema: $3 schema $have, target reads $2: ok";;
    no) echo "refused: the $3's state database is schema $have; the target build reads schema $2 or older and refuses it" >&2; return 1;;
    *) echo "refused: the target build's state-database schema cannot be determined (unidentified build)" >&2; return 1;;
  esac
}

# rc_schema_compatible <build-state-schema> <data-state-schema>: yes, no or unknown. The one
# rule every tool applies (rollback, inventory, retirement, as the application does on open): a
# build opens state-database schemas up to its own and refuses a newer one. A build from before
# the state database (`none`) never opens it. A schema that is not a whole number (`unknown`,
# `unknown:<reason>`) is unknown, never compatible.
rc_schema_compatible() {
  case $1 in none) echo yes; return 0;; ''|*[!0-9]*) echo unknown; return 0;; esac
  case $2 in ''|*[!0-9]*) echo unknown; return 0;; esac
  if [ "$1" -ge "$2" ]; then echo yes; else echo no; fi
}

# rc_build_compatible <build-data-build> <required-build> <build-state-schema> <data-state-schema>:
# yes only when the build meets the data's minimum build and reads its state schema; no when
# either check fails; unknown when neither fails but one cannot be determined.
rc_build_compatible() {
  local m s
  m=$(rc_compatible "$1" "$2"); s=$(rc_schema_compatible "$3" "$4")
  if [ "$m" = no ] || [ "$s" = no ]; then echo no
  elif [ "$m" = yes ] && [ "$s" = yes ]; then echo yes
  else echo unknown
  fi
}

# The data minimum of a data directory: the higher of the two records, or unknown if either is.
rc_data_minimum() {  # <data-dir>
  local a b
  [ -d "$1" ] || { echo 0; return 0; }
  a=$(rc_storage_minimum "$1"); b=$(rc_state_minimum "$1")
  case $a in unknown:*) echo "$a"; return 0;; esac
  case $b in unknown:*) echo "$b"; return 0;; esac
  if [ "$a" -ge "$b" ]; then echo "$a"; else echo "$b"; fi
}

# ---- Build identity --------------------------------------------------------------------------------
# rc_identify <build-path> <repo>: sets RC_VERSION, RC_COMMIT (full, or empty), RC_DATA_BUILD
# (integer or `unknown`), RC_STATE_SCHEMA (integer, `none` before the state database, or
# `cannot-be-determined`), RC_PRE206 and RC_PRE207 (yes, no or unknown). Never runs the build.
rc_identify() {
  local path=$1 repo=$2 base hex ver plist asar cands c found=""
  RC_VERSION=unknown; RC_COMMIT=""; RC_DATA_BUILD=unknown; RC_STATE_SCHEMA=cannot-be-determined; RC_PRE206=unknown; RC_PRE207=unknown
  base=$(basename "$path")
  [ "$base" = Vermilian.app ] && base=$(basename "$(dirname "$path")")/$base
  case $base in
    Vermilian-preview-*)
      hex=${base#Vermilian-preview-}; hex=${hex%%[!0-9a-f]*}; RC_VERSION=preview-$hex
      [ ${#hex} -ge 7 ] && RC_COMMIT=$(git -C "$repo" rev-parse -q --verify "$hex^{commit}" 2>/dev/null) || RC_COMMIT="";;
    Vermilian-[0-9]*.AppImage)
      ver=${base#Vermilian-}; ver=${ver%%-*}; RC_VERSION=$ver
      RC_COMMIT=$(git -C "$repo" rev-parse -q --verify "v$ver^{commit}" 2>/dev/null) || RC_COMMIT="";;
    *.app)
      plist=$path/Contents/Info.plist
      if [ -f "$plist" ]; then
        ver=$(sed -n '/<key>CFBundleShortVersionString<\/key>/{n;s/.*<string>\(.*\)<\/string>.*/\1/p;}' "$plist" | head -1)
        [ -n "$ver" ] && RC_VERSION=$ver
      fi
      # A preview carries its commit in app.asar (make:preview stamps it): take the one 40-hex
      # string there that is a commit of this repository's main line.
      asar=$path/Contents/Resources/app.asar
      if [ -f "$asar" ]; then
        cands=$(LC_ALL=C grep -aoE '[0-9a-f]{40}' "$asar" | LC_ALL=C sort -u)
        for c in $cands; do
          git -C "$repo" cat-file -e "$c^{commit}" 2>/dev/null || continue
          if [ -n "$found" ] && [ "$found" != "$c" ]; then found=ambiguous; break; fi
          found=$c
        done
      fi
      if [ -n "$found" ] && [ "$found" != ambiguous ]; then RC_COMMIT=$found; RC_VERSION="$RC_VERSION (commit ${found:0:7})"
      elif [ "$RC_VERSION" != unknown ] && [ -z "$found" ]; then
        RC_COMMIT=$(git -C "$repo" rev-parse -q --verify "v$RC_VERSION^{commit}" 2>/dev/null) || RC_COMMIT=""
      fi;;
  esac
  [ -n "$RC_COMMIT" ] || return 0
  # DATA_BUILD as that commit's source defines it; a commit from before it has none (0).
  local src
  if src=$(git -C "$repo" show "$RC_COMMIT:app/src/shared/storageActivation.ts" 2>/dev/null); then
    RC_DATA_BUILD=$(printf '%s\n' "$src" | sed -n 's/^export const DATA_BUILD = \([0-9][0-9]*\);.*/\1/p' | head -1)
    [ -n "$RC_DATA_BUILD" ] || RC_DATA_BUILD=0
  else
    RC_DATA_BUILD=0
  fi
  # The state-database schema that commit reads; a commit from before the state database has none.
  if src=$(git -C "$repo" show "$RC_COMMIT:app/src/main/services/stateDb.ts" 2>/dev/null); then
    RC_STATE_SCHEMA=$(printf '%s\n' "$src" | sed -n 's/^export const STATE_SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' | head -1)
    [ -n "$RC_STATE_SCHEMA" ] || RC_STATE_SCHEMA=cannot-be-determined
  else
    RC_STATE_SCHEMA=none
  fi
  RC_PRE206=$(rc_predates "$repo" "$RC_VERM206" "$RC_COMMIT")
  RC_PRE207=$(rc_predates "$repo" "$RC_VERM207" "$RC_COMMIT")
}

rc_predates() {  # <repo> <fix-commit> <commit>: yes, no or unknown
  git -C "$1" merge-base --is-ancestor "$2" "$3" 2>/dev/null
  case $? in 0) echo no;; 1) echo yes;; *) echo unknown;; esac
}

# rc_compatible <data-build> <required>: yes, no or unknown.
rc_compatible() {
  case $1:$2 in
    unknown:*|*:unknown*) echo unknown;;
    *) if [ "$1" -ge "$2" ]; then echo yes; else echo no; fi;;
  esac
}

# ---- App-only rollback (keep data, older binary) -------------------------------------------------------
# rc_check_app_only <data-dir> <target-data-build> [<target-state-schema>]: refuses (non-zero,
# reason on stderr) when the data minimum is unknown or above the target, or (given the target's
# state schema) when the data's state database is newer than the target reads.
rc_check_app_only() {
  local min
  min=$(rc_data_minimum "$1")
  case $min in
    unknown:*) echo "refused: the data's minimum build cannot be established (${min#unknown:}); an app-only rollback is not possible" >&2; return 1;;
  esac
  case $2 in
    unknown) echo "refused: the target build's DATA_BUILD cannot be established (unidentified build)" >&2; return 1;;
  esac
  if [ "$2" -lt "$min" ]; then
    echo "refused: this data requires build $min or later; the target is build $2 (an app-only rollback below minimum_build)" >&2
    return 1
  fi
  if [ $# -ge 3 ]; then rc_check_state_schema "$1" "$3" data || return 1; fi
  echo "  App-only compatibility: data minimum $min, target build $2: ok"
}

# ---- Data-restoring rollback ------------------------------------------------------------------------
# rc_backup_pairing <backup-data-dir> <target-data-build> [<target-state-schema>]: check 1 (the
# backup matches the target, its state schema included when given).
# The caller verifies checksums and integrity_check first.
rc_backup_pairing() {
  local min
  min=$(rc_data_minimum "$1")
  case $min in unknown:*) echo "refused: the backup's minimum build cannot be established (${min#unknown:})" >&2; return 1;; esac
  case $2 in unknown) echo "refused: the target build's DATA_BUILD cannot be established (unidentified build)" >&2; return 1;; esac
  if [ "$2" -lt "$min" ]; then
    echo "refused: the backup requires build $min or later; the target is build $2" >&2; return 1
  fi
  if [ $# -ge 3 ]; then rc_check_state_schema "$1" "$3" backup || return 1; fi
  echo "  Backup matches the target: backup minimum $min, target build $2"
}

# The tracker connections a backup's worklogs could have been submitted on: the YouTrack server
# in app-config.json and every Jira site in the cached workspace configuration.
rc_backup_connections() {  # <backup-data-dir>: "youtrack <url>" / "jira <url>" lines
  local d=$1 out
  if [ -f "$d/app-config.json" ]; then
    out=$(rc_json "$d/app-config.json" "ifnull(json_extract(j,'\$.youtrackUrl'),'')") || out=""
    case $out in ''|invalid) ;; *) echo "youtrack ${out%/}";; esac
  fi
  if [ -f "$d/workspace-config.json" ]; then
    rc_json "$d/workspace-config.json" "(SELECT group_concat(v, char(10)) FROM (SELECT DISTINCT rtrim(value,'/') AS v FROM json_tree(j) WHERE key = 'siteUrl' AND type = 'text' AND value <> '' ORDER BY 1))" 2>/dev/null \
      | grep -v '^invalid$' | sed -n 's/^\(..*\)$/jira \1/p'
  fi
}

# rc_worklog_template <backup-root>: a reconciliation record for the owner to complete. Every status
# starts as TODO, which rc_check_worklogs refuses, so an unedited template never passes.
rc_worklog_template() {
  local root=${1%/} since
  since=$(head -1 "$root/COMPLETE" 2>/dev/null || echo unknown)
  cat <<EOF
# Worklog reconciliation for a data-restoring rollback (VERM-250, ADR-0015 D10 check 4-5).
# List the worklogs you logged on each tracker connection since the backup was made, from the
# tracker itself (YouTrack: "work author: me work date: <since> .. Today"; Jira: worklogs by you
# updated since <since>). Restoring local data never removes a submitted worklog; this record is
# so the restored state is understood, not undone.
#   connection <tracker> <url> listed|unreachable     (listed: you read the tracker's worklogs)
#   worklog <tracker> <issue> <date> <duration> confirmed|unmatched|uncertain
#   confirmed-by <your name>                          (when every line is resolved)
# The rollback refuses any TODO, unreachable, unmatched or uncertain line, and any connection
# below that is missing.
backup $(basename "$root")
since $since
EOF
  rc_backup_connections "$root/data" | while read -r t u; do echo "connection $t $u TODO"; done
  echo "# worklog youtrack ABC-1 2026-01-01 30m confirmed"
  echo "confirmed-by TODO"
}

# rc_check_worklogs <backup-root> <record>: checks 4 and 5.
rc_check_worklogs() {
  local root=${1%/} rec=$2 kind t u s need bad=0 n=0
  [ -n "$rec" ] && [ -f "$rec" ] || {
    echo "refused: no worklog reconciliation record. Worklogs submitted since the backup must be listed from the trackers and confirmed first (--worklog-template)." >&2; return 1; }
  if [ "$(sed -n 's/^backup //p' "$rec" | head -1)" != "$(basename "$root")" ]; then
    echo "refused: the worklog record is for a different backup (expected: backup $(basename "$root"))" >&2; return 1
  fi
  if grep -v '^#' "$rec" | grep -q 'TODO'; then echo "refused: the worklog record still has TODO entries" >&2; return 1; fi
  local w1 w2 w3 w4 w5 w6
  while read -r w1 w2 w3 w4 w5 w6; do
    case $w1 in
      connection) t=$w2; u=${w3%/}; s=$w4
        [ "$s" = listed ] || { echo "refused: tracker $t $u is ${s:-not marked}; reconcile before restoring" >&2; bad=1; };;
      worklog) n=$((n + 1)); s=$w6
        [ "$s" = confirmed ] || { echo "refused: worklog $w3 $w4 $w5 on $w2 is ${s:-unconfirmed}" >&2; bad=1; };;
    esac
  done < "$rec"
  while read -r kind need; do
    [ -n "$kind" ] || continue
    awk -v k="$kind" -v u="${need%/}" '$1 == "connection" && $2 == k { sub(/\/$/, "", $3); if ($3 == u && $4 == "listed") f = 1 } END { exit !f }' "$rec" || { echo "refused: the record does not list tracker $kind $need" >&2; bad=1; }
  done <<EOF
$(rc_backup_connections "$root/data")
EOF
  grep -qE '^confirmed-by [^ ]' "$rec" || { echo "refused: the record has no confirmed-by line" >&2; bad=1; }
  [ "$bad" -eq 0 ] || return 1
  echo "  Worklogs since the backup: $n listed and confirmed; every tracker connection read"
}

# ---- Legacy workspace-config.json cache (VERM-250, VERM-249 finding) -----------------------------------
# An incompatible binary launched after migration rewrites its workspace-config.json cache. A
# data-restoring rollback puts back the backup's verified cache; the current cache is kept with the
# replaced data as evidence and is never carried into the restored directory.
rc_cache_report() {  # <live-dir> <backup-data-dir>
  local live=$1/workspace-config.json back=$2/workspace-config.json mode
  mode=$(rc_storage_minimum "$1")
  if [ ! -f "$live" ]; then echo "  Workspace cache: none in the current data"; return 0; fi
  if [ -f "$back" ] && [ "$(rc_sha256 "$live")" = "$(rc_sha256 "$back")" ]; then
    echo "  Workspace cache: identical to the backup's verified copy"; return 0
  fi
  case $mode in 0) ;; *) echo "  Workspace cache: the current data is machine-local, so its workspace-config.json was changed after migration (by an incompatible build)";; esac
  echo "  Workspace cache: the current workspace-config.json differs from the backup's; it is excluded from"
  echo "  fallback use and kept with the replaced data. The restored cache is the backup's verified copy."
}

# rc_cache_restored <restored-dir> <backup-data-dir>: after the swap, the live cache must be the
# backup's, byte for byte (or absent when the backup had none).
rc_cache_restored() {
  local live=$1/workspace-config.json back=$2/workspace-config.json
  if [ -f "$back" ]; then
    [ -f "$live" ] && [ "$(rc_sha256 "$live")" = "$(rc_sha256 "$back")" ] || { echo "restored workspace-config.json is not the backup's verified copy" >&2; return 1; }
  else
    [ ! -e "$live" ] || { echo "a workspace-config.json the backup does not hold is present after the restore" >&2; return 1; }
  fi
  echo "  Workspace cache after restore: the backup's verified copy"
}
